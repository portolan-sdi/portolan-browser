// The bounded transport every parquet read goes through.
//
// hyparquet asks for the byte ranges it needs all at once, and when the caller
// names the columns (as the table preview does) it fetches each column chunk on
// its own instead of one range per row group. On a wide file (hundreds of
// columns, thousands of row groups) that is thousands of parallel requests for
// a few hundred bytes each; a CDN answers part of such a burst with 503 before
// the origin, without CORS headers, and the browser reports a network or
// cross-origin error.
//
// hyparquet's own AsyncBuffer also treats an HTTP 200 answer to a ranged GET as
// permission to download the whole object and slice locally, so a host that
// ignores `Range` turns a preview of a multi-gigabyte file into a full
// download, silently. And the metadata footer is read on trust: one published
// file in the wild carries a 19 MB footer, fetched before anything is shown.
//
// This module wraps the transport once and gives it budgets:
//
//   - `limitConcurrency` keeps MAX_CONCURRENT_RANGES requests in flight and
//     merges queued ranges that follow each other in the file (gaps up to
//     MAX_RANGE_GAP, merged ranges up to MAX_MERGED_RANGE) into one fetch. It
//     follows `coalescingDataSource` in utils/cogSource.js, which does the same
//     for COG tiles; the difference is that hyparquet queues its whole read
//     synchronously, so the batch is collected in one microtask rather than
//     behind a timer.
//   - `rangeCheckedFetch` refuses a ranged response that is not a 206 over the
//     range that was asked for.
//   - `openParquetFile` reads the Parquet trailer first and refuses a footer
//     over MAX_FOOTER_BYTES, so an oversized footer is reported instead of
//     downloaded.
//
// Every failure here carries a `code` from the list below, so a caller can tell
// a budget from a network error without matching on message text.

import { asyncBufferFromUrl } from 'hyparquet';
import {
  PARQUET_FOOTER_INVALID,
  PARQUET_FOOTER_TOO_LARGE,
  PARQUET_RANGE_IGNORED,
  PARQUET_RANGE_MISMATCH,
  ParquetTransportError,
} from './parquetShared.js';

// The failure codes and the error class live in parquetShared.js, which pulls
// in no reader, so a consumer can tell a budget from a network error without
// loading hyparquet (StacMapLayer imports only that module). Re-exported here
// for callers that already import the transport.
export {
  PARQUET_BYTE_BUDGET,
  PARQUET_FOOTER_INVALID,
  PARQUET_FOOTER_TOO_LARGE,
  PARQUET_RANGE_IGNORED,
  PARQUET_RANGE_MISMATCH,
  ParquetTransportError,
} from './parquetShared.js';

/** Most range requests in flight for one file. */
export const MAX_CONCURRENT_RANGES = 16;

/** Merge two queued ranges when the gap between them is at most this. */
export const MAX_RANGE_GAP = 64 * 1024;

/** Never let a merged range grow past this size. */
export const MAX_MERGED_RANGE = 8 * 1024 * 1024;

/**
 * Most bytes of Parquet metadata footer that may be fetched. A footer over
 * this is a file whose metadata alone costs more than many previews, so the
 * read stops and says so rather than spending the transfer.
 */
export const MAX_FOOTER_BYTES = 16 * 1024 * 1024;

// `Range: bytes=<start>-<end>` as the request carries it, or null when the
// request is not ranged (the byte-length probe is a plain HEAD). `end` is null
// for an open-ended range, which hyparquet sends for `slice(start)`.
function requestedRange(init) {
  const headers = init?.headers;
  if (!headers) {return null;}
  const value = typeof headers.get === 'function'
    ? headers.get('Range')
    : (headers.Range ?? headers.range ?? null);
  if (typeof value !== 'string') {return null;}
  const match = /^bytes=(\d+)-(\d*)$/.exec(value.trim());
  if (!match) {return null;}
  return { start: Number(match[1]), end: match[2] === '' ? null : Number(match[2]) };
}

// `Content-Range: bytes <start>-<end>/<size>` as the response carries it.
function respondedRange(response) {
  const value = response.headers?.get?.('Content-Range');
  if (typeof value !== 'string') {return null;}
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(value.trim());
  if (!match) {return null;}
  return { start: Number(match[1]), end: Number(match[2]) };
}

/**
 * Wrap `fetch` so that a ranged response is checked before it is consumed.
 *
 * A 200 to a ranged GET means the host ignored `Range` and sent the whole
 * object. hyparquet would slice that locally and carry on, which turns a
 * preview into a full download of a file that may be gigabytes; here it is a
 * PARQUET_RANGE_IGNORED error instead. A 206 must carry a `Content-Range` that
 * starts where the request asked and ends no later, so a host that answers with
 * a different window cannot have its bytes read as the requested ones.
 *
 * Requests without a `Range` header (the byte-length HEAD) pass through.
 *
 * @param baseFetch The fetch to call. Defaults to the global one.
 * @returns A fetch with the same contract.
 */
export function rangeCheckedFetch(baseFetch = globalThis.fetch) {
  return async function checkedFetch(url, init) {
    const asked = requestedRange(init);
    const response = await baseFetch(url, init);
    if (!asked) {return response;}
    if (response.status === 200) {
      throw new ParquetTransportError(
        PARQUET_RANGE_IGNORED,
        'The server answered a range request with the whole file (HTTP 200). '
        + 'Reading it would download the file in full.',
        { url: String(url) },
      );
    }
    if (response.status !== 206) {
      if (!response.ok) {return response;}
      throw new ParquetTransportError(
        PARQUET_RANGE_MISMATCH,
        `The server answered a range request with HTTP ${response.status}.`,
        { url: String(url), status: response.status },
      );
    }
    const got = respondedRange(response);
    if (!got) {
      throw new ParquetTransportError(
        PARQUET_RANGE_MISMATCH,
        'The server answered a range request with no Content-Range header.',
        { url: String(url) },
      );
    }
    if (got.start !== asked.start || (asked.end !== null && got.end > asked.end)) {
      throw new ParquetTransportError(
        PARQUET_RANGE_MISMATCH,
        `The server answered the range ${asked.start}-${asked.end ?? ''} `
        + `with the range ${got.start}-${got.end}.`,
        { url: String(url) },
      );
    }
    return response;
  };
}

/**
 * Wrap an AsyncBuffer so its reads are limited and merged.
 *
 * Queued ranges that follow each other in the file become one fetch, and at
 * most `max` fetches are in flight. A slice that comes back short of the bytes
 * it asked for is a PARQUET_RANGE_MISMATCH rather than data read at the wrong
 * offset.
 *
 * @param file The AsyncBuffer to read through.
 * @param options.max Most fetches in flight. Defaults to MAX_CONCURRENT_RANGES.
 * @param options.gap Merge ranges this far apart. Defaults to MAX_RANGE_GAP.
 * @param options.maxMerged Cap on one merged fetch. Defaults to MAX_MERGED_RANGE.
 * @returns An AsyncBuffer with the same contract.
 */
export function limitConcurrency(file, {
  max = MAX_CONCURRENT_RANGES, gap = MAX_RANGE_GAP, maxMerged = MAX_MERGED_RANGE,
} = {}) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) {return;}
    active++;
    // The head, then the queued ranges right after it in file order.
    const batch = [queue.shift()];
    let from = batch[0].start;
    let to = batch[0].end;
    while (queue.length > 0) {
      const r = queue[0];
      if (r.start < from || r.start > to + gap || Math.max(to, r.end) - from > maxMerged) {break;}
      batch.push(queue.shift());
      to = Math.max(to, r.end);
    }
    Promise.resolve()
      .then(() => file.slice(from, to))
      .then(buffer => {
        // A host that answers a range with fewer bytes than it covers would
        // otherwise have its answer sliced at the wrong offsets.
        if (buffer.byteLength < to - from) {
          const err = new ParquetTransportError(
            PARQUET_RANGE_MISMATCH,
            `The server answered a ${to - from} byte range with ${buffer.byteLength} bytes.`,
            { bytes: buffer.byteLength, expected: to - from },
          );
          for (const r of batch) {r.reject(err);}
          return;
        }
        for (const r of batch) {r.resolve(buffer.slice(r.start - from, r.end - from));}
      }, err => {
        for (const r of batch) {r.reject(err);}
      })
      .finally(() => {
        active--;
        next();
      });
  };
  // Start fetching one microtask later, once hyparquet has queued every range
  // of its read, so that the first ones can be merged too.
  let scheduled = false;
  const schedule = () => {
    if (scheduled) {return;}
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      for (let free = max - active; free > 0 && queue.length > 0; free--) {next();}
    });
  };
  return {
    byteLength: file.byteLength,
    slice(start, end = file.byteLength) {
      return new Promise((resolve, reject) => {
        queue.push({ start, end: Math.min(end, file.byteLength), resolve, reject });
        schedule();
      });
    },
  };
}

// The last 8 bytes of a Parquet file: a 4-byte little-endian footer length and
// the `PAR1` magic.
const TRAILER_BYTES = 8;
const PAR1 = [0x50, 0x41, 0x52, 0x31];

/**
 * The size of the file's metadata footer, read from its trailer.
 *
 * Returns null when the question cannot be settled from the trailer: a file too
 * short to hold one, or magic that is not `PAR1` (an encrypted footer writes
 * `PARE`, and hyparquet reports that case itself). Throws
 * PARQUET_FOOTER_INVALID when the declared length does not fit in the file,
 * which no reader can act on.
 */
export async function probeFooterSize(file) {
  const size = file?.byteLength;
  if (!Number.isFinite(size) || size < TRAILER_BYTES + 4) {return null;}
  const tail = await file.slice(size - TRAILER_BYTES, size);
  const bytes = new Uint8Array(tail);
  if (bytes.byteLength < TRAILER_BYTES) {return null;}
  if (!PAR1.every((byte, i) => bytes[4 + i] === byte)) {return null;}
  const footerBytes = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  if (footerBytes + TRAILER_BYTES > size) {
    throw new ParquetTransportError(
      PARQUET_FOOTER_INVALID,
      `The file declares a ${footerBytes} byte metadata footer, which does not fit in ${size} bytes.`,
      { bytes: footerBytes, byteLength: size },
    );
  }
  return footerBytes;
}

/**
 * Open a parquet file for reading: a bounded, range-checked AsyncBuffer whose
 * metadata footer is known to fit the budget.
 *
 * The byte length comes from hyparquet's own HEAD probe. Every ranged read then
 * goes through `rangeCheckedFetch` and is limited and merged by
 * `limitConcurrency`. A file larger than the footer budget has its trailer read
 * before anything else, so an oversized footer is refused
 * (PARQUET_FOOTER_TOO_LARGE) rather than fetched.
 *
 * @param url The file to open.
 * @param options.signal Cancels every fetch, the HEAD probe included.
 * @param options.maxFooterBytes Footer budget. Defaults to MAX_FOOTER_BYTES.
 * @param options.fetch The fetch to read through. Defaults to the global one.
 * @returns The AsyncBuffer to hand to hyparquet.
 */
export async function openParquetFile(url, {
  signal, maxFooterBytes = MAX_FOOTER_BYTES, fetch: baseFetch,
} = {}) {
  // hyparquet spreads `requestInit` into both its byte-length probe and every
  // ranged fetch, so an AbortSignal here cancels the whole download.
  const raw = await asyncBufferFromUrl({
    url,
    fetch: rangeCheckedFetch(baseFetch),
    ...(signal ? { requestInit: { signal } } : {}),
  });
  const file = limitConcurrency(raw);
  // A file no larger than the budget cannot hold a footer over it, so the
  // common case costs no extra round trip. Larger files are probed through the
  // limiter, so the probe counts against the same budget as every other read.
  const footerBytes = raw.byteLength > maxFooterBytes ? await probeFooterSize(file) : null;
  if (footerBytes !== null && footerBytes > maxFooterBytes) {
    throw new ParquetTransportError(
      PARQUET_FOOTER_TOO_LARGE,
      `The file's metadata footer is ${footerBytes} bytes, over the ${maxFooterBytes} byte budget.`,
      { bytes: footerBytes, maxBytes: maxFooterBytes },
    );
  }
  return file;
}
