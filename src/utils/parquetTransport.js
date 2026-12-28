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
//     behind a timer. It also charges every byte a run receives against
//     MAX_TRANSFER_BYTES, which is the one budget in the read path that a
//     file's own footer cannot understate.
//   - `rangeCheckedFetch` refuses a ranged response that is not a 206 over the
//     range that was asked for, and a body that runs past that range.
//   - `openParquetFile` reads the Parquet trailer first and refuses a footer
//     over MAX_FOOTER_BYTES, so an oversized footer is reported instead of
//     downloaded.
//
// Every failure here carries a `code` from the list below, so a caller can tell
// a budget from a network error without matching on message text.

import { asyncBufferFromUrl } from 'hyparquet';
import {
  PARQUET_BYTE_BUDGET,
  PARQUET_FOOTER_INVALID,
  PARQUET_FOOTER_TOO_LARGE,
  PARQUET_RANGE_IGNORED,
  PARQUET_RANGE_MISMATCH,
  ParquetTransportError,
  WORKING_COPY_MAX_BYTES,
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

/**
 * Never let one fetch cover more than this many bytes.
 *
 * It caps a merged range and a single large one alike: a column chunk of 13 MB
 * is read as sequential sub-ranges under the cap and joined. A 13 MB range on
 * one request is what the Source Cooperative gateway answered with 0 bytes part
 * way through a 58-partition scan of vida/dre-atlas.
 */
export const MAX_MERGED_RANGE = 8 * 1024 * 1024;

/**
 * Most bytes of Parquet metadata footer that may be fetched. A footer over
 * this is a file whose metadata alone costs more than many previews, so the
 * read stops and says so rather than spending the transfer.
 */
export const MAX_FOOTER_BYTES = 16 * 1024 * 1024;

/**
 * Most bytes one read run may actually receive, over every file it opens.
 *
 * Every other byte budget in the read path is denominated in numbers the remote
 * host wrote into the file's own footer: the compressed chunk sizes a scan
 * totals before it fetches anything, and the uncompressed sizes a working copy
 * charges itself for what it keeps. A footer that understates those numbers, or
 * leaves them out, costs the host nothing to write and makes every one of those
 * budgets read as "this read is free" — so a file with honest offsets, real
 * multi-megabyte chunks and no stated uncompressed size is fetched row group by
 * row group with no budget binding at all. This one counts the bytes that
 * arrived, which no footer can talk down.
 *
 * It is a backstop and not the budget a reader meets. The budgets above it are
 * the ones that shape a read: WORKING_COPY_BYTES opens a collection,
 * WORKING_COPY_MAX_BYTES is the most a copy may hold, and
 * WORKING_COPY_MAX_TRANSFER_BYTES is the most a scan may move to find it. Twice
 * WORKING_COPY_MAX_BYTES clears the largest of them with room to spare —
 * a copy at its ceiling plus the scan that found it — so a read that reaches
 * this has been told a lie about its own size rather than asked for too much.
 * Derived from that constant rather than written as a number, so a deployment
 * that raises its copy ceiling does not run into this one.
 */
export const MAX_TRANSFER_BYTES = 2 * WORKING_COPY_MAX_BYTES;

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
 * How many times one range is read again after a short answer.
 *
 * Two: the same range once more, then the range in halves. A gateway that
 * answers a large range with an empty body has answered the same range in full
 * on the next attempt every time it was observed, and the split covers the case
 * where the size of the range is what the host cannot serve.
 */
export const SHORT_BODY_RETRIES = 2;

/** How long to wait before reading a short range again. Doubles per retry. */
export const SHORT_BODY_BACKOFF_MS = 150;

/**
 * How long to wait before sending a ranged request again after fetch itself
 * failed.
 *
 * One retry, and only for a failure below HTTP: a reset connection, a dropped
 * socket or an answer without CORS headers reaches a caller as a bare
 * TypeError ("Failed to fetch") with no status for the checks above to read. A
 * scan of a large file makes hundreds of ranged requests over several minutes,
 * and one such failure ends the whole read; the same range asked again has
 * answered in full. An abort is not a failure of the network and is never
 * retried.
 */
export const NETWORK_RETRY_DELAY_MS = 500;

const abortReason = (signal) => signal?.reason
  ?? new DOMException('The read was aborted.', 'AbortError');

// ---------------------------------------------------------------------------
// What this reader's connection turned out to be
// ---------------------------------------------------------------------------
//
// ESTIMATED_BYTES_PER_SECOND is one number for every reader, and it is
// deliberately pessimistic (see parquetShared.js). A reader on a fast
// connection is then told a four-second read will take twenty, and the opening
// working copy is sized for the slowest plausible line. The transport is the one
// place that knows better: every ranged GET of the session passes through it, so
// the bytes it moved and the time it spent moving them are already in hand.
//
// Time is counted only while a ranged read is in flight. Wall time since the
// page loaded would charge the rate for every second the reader spent looking at
// the map, and a connection measured that way reads as slower the longer the
// reader thinks.
//
// The rate this reports is the aggregate of up to MAX_CONCURRENT_RANGES
// requests, which is faster than the one-row-group-at-a-time pace a scan runs
// at. It is used to size a budget rather than to promise a duration, and
// `fastCopyBudget` clamps what it can do either way.

/** Bytes the transport must have moved before it will state a rate. */
export const BANDWIDTH_MIN_BYTES = 256 * 1024;

/** Seconds of reading the transport must have done before it states a rate. */
export const BANDWIDTH_MIN_SECONDS = 1;

const now = () => (typeof performance?.now === 'function' ? performance.now() : Date.now());

let observedBytes = 0;
let observedMs = 0;
let readingSince = null;
let inFlight = 0;

function transferStarted() {
  if (inFlight === 0) {readingSince = now();}
  inFlight++;
}

function transferFinished(bytes) {
  inFlight = Math.max(0, inFlight - 1);
  if (inFlight === 0 && readingSince !== null) {
    observedMs += now() - readingSince;
    readingSince = null;
  }
  const moved = Number(bytes);
  if (Number.isFinite(moved) && moved > 0) {observedBytes += moved;}
}

/**
 * How fast this reader's connection has answered ranged reads, in bytes per
 * second, or **null** until there is enough of a sample to say.
 *
 * Null is the honest answer at the start of a session and the one a caller must
 * handle: it means "fall back to ESTIMATED_BYTES_PER_SECOND", not "no
 * bandwidth". A sample counts once the transport has moved BANDWIDTH_MIN_BYTES
 * over at least BANDWIDTH_MIN_SECONDS of reading, which one footer pass does not
 * reach and one row group usually does.
 */
export function observedBytesPerSecond() {
  const elapsed = observedMs + (readingSince === null ? 0 : now() - readingSince);
  if (observedBytes < BANDWIDTH_MIN_BYTES || elapsed < BANDWIDTH_MIN_SECONDS * 1000) {return null;}
  return observedBytes / (elapsed / 1000);
}

/**
 * Run one ranged read and count it toward the session's measured rate.
 *
 * The GeoParquet stack measures itself, because every range it asks for goes
 * through `readRange` below. The Iceberg stack does not: icebird brings its own
 * resolver and fetches the data files itself, so its reads would be invisible
 * here and an Iceberg session would size every budget from the pessimistic
 * default. One connection, one measurement — so the Iceberg transport wraps its
 * own reads in this.
 *
 * @param read Returns the bytes, as any ranged read does.
 * @returns Whatever `read` returned, untouched. A read that throws still counts
 *   its time and no bytes, which is the truth about a connection that fails.
 */
export async function measureTransfer(read) {
  transferStarted();
  let buffer = null;
  try {
    buffer = await read();
    return buffer;
  } finally {
    transferFinished(buffer?.byteLength ?? 0);
  }
}

/** Forget what the connection looked like. For tests, and for them alone. */
export function resetObservedBandwidth() {
  observedBytes = 0;
  observedMs = 0;
  readingSince = null;
  inFlight = 0;
}

// A pause the read's own signal cuts short, so a superseded run does not sit in
// a backoff with nothing left to answer.
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    let onAbort = null;
    const timer = setTimeout(() => {
      if (onAbort) {signal?.removeEventListener('abort', onAbort);}
      resolve();
    }, ms);
    onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// The `Range` header of `init`, with a window of its own.
function withRange(init, start, end) {
  const headers = new Headers(init?.headers ?? undefined);
  headers.set('Range', `bytes=${start}-${end}`);
  return { ...init, headers };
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
 * The length of the body is checked against that window too. A correct
 * `Content-Range` and a body of any length at all is the 200 case wearing a
 * 206's clothes: MAX_MERGED_RANGE bounds what is asked for and nothing bounded
 * what arrived, so sixteen such answers at once filled the heap and killed the
 * tab. The body is read in pieces when its length is unstated, so an
 * over-long one is cancelled part way rather than refused once it is all in
 * memory.
 *
 * The body is checked too, and this is the one check that is retried. Under the
 * load of a scan over many partitions, the Source Cooperative gateway answers
 * the occasional 8 MiB range with a correct 206 and an empty body. The same
 * range read on its own always answers in full, so the read is tried again:
 * once as it stands, then as two halves. Only when those are spent does the
 * short answer become a PARQUET_RANGE_MISMATCH. An abort ends the attempts
 * where they are.
 *
 * Requests without a `Range` header (the byte-length HEAD) pass through.
 *
 * @param baseFetch The fetch to call. Defaults to the global one.
 * @returns A fetch with the same contract.
 */
export function rangeCheckedFetch(baseFetch = globalThis.fetch) {
  // One ranged request, sent once more when fetch rejects at the network level.
  // See NETWORK_RETRY_DELAY_MS. An AbortError is the read's own signal and goes
  // straight back; so does anything that carries a status, which the checks
  // below answer for.
  async function sendRange(url, init, signal) {
    try {
      return await baseFetch(url, init);
    } catch (err) {
      const network = err instanceof TypeError || err?.name === 'TypeError';
      if (!network || signal?.aborted || err?.name === 'AbortError') {throw err;}
      await delay(NETWORK_RETRY_DELAY_MS, signal);
      return baseFetch(url, init);
    }
  }

  // The checks on one answer: a host that ignored `Range`, a status that is not
  // 206, and a window other than the one that was asked for.
  async function checkOne(url, init) {
    const asked = requestedRange(init);
    const response = asked
      ? await sendRange(url, init, init?.signal)
      : await baseFetch(url, init);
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
  }

  // A body that runs past the window it answers.
  //
  // PARQUET_RANGE_IGNORED is the right code and not an approximation of one: it
  // exists to stop "the host sent the whole file instead of the part that was
  // asked for", and it caught only the HTTP 200 spelling of that. A 206 with a
  // correct `Content-Range` and a body of any length at all is the same thing
  // in different clothes, and the reader is told the same thing about it.
  const overLongBody = (url, bytes, want) => new ParquetTransportError(
    PARQUET_RANGE_IGNORED,
    `The server answered a ${want} byte range with ${bytes} bytes, `
    + 'which is more than the range asked for.',
    { url: String(url), bytes, expected: want },
  );

  // How many bytes this answer may hold, or null when nothing says.
  //
  // A request that named an end is bound by that end, whatever the answer says
  // about itself. An open-ended range (hyparquet's `slice(start)`) named none,
  // so the bound is the window the 206 declares — which `checkOne` has already
  // required of it.
  function windowOf(response, start, end) {
    if (end !== null) {return end - start + 1;}
    const got = respondedRange(response);
    return got ? got.end - got.start + 1 : null;
  }

  // The body, never more than `want` bytes of it.
  //
  // `arrayBuffer()` buffers whatever the host chooses to send before anyone can
  // measure it, so a host that omits `Content-Length` and streams a gigabyte
  // into a 1 KB window would be refused only once the heap was already spent,
  // and MAX_MERGED_RANGE bounds what is asked for rather than what arrives. So
  // a body of unstated length is read in chunks and the stream is cancelled at
  // the first one that crosses the window. A host that states its length is
  // taken at its word: fetch itself fails a body that disagrees with the
  // `Content-Length` it declared.
  async function readBody(url, response, want) {
    // A missing header is not a length of zero: `Number(null)` is 0, and taking
    // that for a stated length would read every body through `arrayBuffer()`,
    // which is the whole thing this avoids.
    const header = response.headers?.get?.('Content-Length') ?? null;
    const stated = header === null || header === '' ? null : Number(header);
    const known = stated !== null && Number.isFinite(stated);
    if (known && want !== null && stated > want) {
      throw overLongBody(url, stated, want);
    }
    const reader = want === null || known ? null : response.body?.getReader?.();
    if (!reader) {return response.arrayBuffer();}
    const chunks = [];
    let total = 0;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- a stream is a sequence by definition
      const { done, value } = await reader.read();
      if (done) {break;}
      total += value.byteLength;
      if (total > want) {
        // eslint-disable-next-line no-await-in-loop -- the loop ends on this line
        await Promise.resolve(reader.cancel?.()).catch(() => {});
        throw overLongBody(url, total, want);
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.byteLength;
    }
    return out.buffer;
  }

  // One attempt at one window: the checks above, then the bytes.
  //
  // This is also where the session's own bandwidth is measured, because it is
  // the one place a ranged read both starts and finishes. A failed attempt
  // moves no bytes it can account for and so contributes time alone, which is
  // the truth about a connection that drops requests.
  async function readRange(url, init, start, end) {
    transferStarted();
    let buffer = null;
    let want = null;
    try {
      const response = await checkOne(url, init);
      want = windowOf(response, start, end);
      buffer = await readBody(url, response, want);
      // Belt and braces, for a body that arrived whole before it could be
      // measured: a stated length the host did not keep to, or a response with
      // no stream to read in pieces (a test's own `Response`, and hyparquet's
      // when it hands one back).
      if (want !== null && buffer.byteLength > want) {
        throw overLongBody(url, buffer.byteLength, want);
      }
    } finally {
      transferFinished(buffer?.byteLength ?? 0);
    }
    const bound = want === null ? buffer.byteLength : want;
    return { buffer, short: buffer.byteLength < bound, want: bound };
  }

  async function checkedFetch(url, init) {
    const asked = requestedRange(init);
    if (!asked) {return baseFetch(url, init);}
    const { signal } = init ?? {};
    const { start, end } = asked;
    let attempt = 0;
    let last = await readRange(url, init, start, end);
    while (last.short && attempt < SHORT_BODY_RETRIES) {
      if (signal?.aborted) {throw abortReason(signal);}
      // eslint-disable-next-line no-await-in-loop -- the retries are a sequence by definition
      await delay(SHORT_BODY_BACKOFF_MS * 2 ** attempt, signal);
      attempt++;
      const half = end === null ? null : start + Math.floor((end - start) / 2);
      if (attempt < SHORT_BODY_RETRIES || half === null || half >= end) {
        // eslint-disable-next-line no-await-in-loop -- see above
        last = await readRange(url, init, start, end);
        continue;
      }
      // The last attempt asks for the range in halves, in case its size is what
      // the host cannot serve. Sequential, so the pair costs the one slot the
      // limiter granted this range.
      // eslint-disable-next-line no-await-in-loop -- see above
      const first = await readRange(url, withRange(init, start, half), start, half);
      if (signal?.aborted) {throw abortReason(signal);}
      // eslint-disable-next-line no-await-in-loop -- see above
      const second = await readRange(url, withRange(init, half + 1, end), half + 1, end);
      const joined = new Uint8Array(first.buffer.byteLength + second.buffer.byteLength);
      joined.set(new Uint8Array(first.buffer), 0);
      joined.set(new Uint8Array(second.buffer), first.buffer.byteLength);
      last = {
        buffer: joined.buffer,
        short: first.short || second.short,
        want: last.want,
      };
    }
    if (last.short) {
      throw new ParquetTransportError(
        PARQUET_RANGE_MISMATCH,
        `The server answered a ${last.want} byte range with ${last.buffer.byteLength} bytes, `
        + `on ${attempt + 1} attempts.`,
        { url: String(url), bytes: last.buffer.byteLength, expected: last.want },
      );
    }
    // The bytes are in hand, so what goes back carries them rather than a body
    // that has already been read.
    return new Response(last.buffer, {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end ?? start + last.buffer.byteLength - 1}/*` },
    });
  }

  return checkedFetch;
}

/**
 * A request limiter several files can share.
 *
 * One limiter holds one budget of in-flight fetches. Each file it wraps keeps
 * its own queue, because ranges only merge within a file, and the limiter
 * serves the queues in turn. A working set over many partitions therefore
 * stays inside MAX_CONCURRENT_RANGES in total rather than inside it per open
 * file — the difference between 16 outstanding requests and 16 times the
 * number of partitions the reader happens to have opened.
 *
 * `limitConcurrency` is one file on a limiter of its own, which is what a
 * single-file read wants and what every earlier caller got.
 *
 * A wrapped file may carry the `AbortSignal` of the run that opened it. Once
 * that signal aborts, the file's queued ranges are rejected with its abort
 * reason and never fetched, and the file is dropped from the limiter — so a
 * superseded run cannot spend the shared budget on reads nobody awaits, and a
 * long scan over many partitions does not grow the limiter without bound. An
 * abort by one file never touches another: each file has its own queue, and
 * ranges are only ever merged within a file.
 *
 * Every file the limiter wraps under one `signal` also shares one transfer
 * budget, which is what stops a read whose own budgets were priced from a
 * footer that lies. See MAX_TRANSFER_BYTES.
 *
 * @param options.max Most fetches in flight over every wrapped file.
 * @param options.gap Merge ranges this far apart. Defaults to MAX_RANGE_GAP.
 * @param options.maxMerged Cap on one fetch. Defaults to MAX_MERGED_RANGE.
 * @param options.maxTransferBytes Bytes one run may receive. Defaults to
 *   MAX_TRANSFER_BYTES.
 * @returns `{ wrap(file, options), release(handle), size() }`. `wrap` returns
 *   an AsyncBuffer with file's contract.
 */
export function createRangeLimiter({
  max = MAX_CONCURRENT_RANGES,
  gap = MAX_RANGE_GAP,
  maxMerged = MAX_MERGED_RANGE,
  maxTransferBytes = MAX_TRANSFER_BYTES,
} = {}) {
  let active = 0;
  // One entry per wrapped file: its own queue and its own slice. A file is
  // dropped when the caller releases it or its signal aborts, so the list is
  // as long as the number of files still being read.
  const sources = [];
  // The AsyncBuffer handed back by `wrap`, mapped to its entry, so a caller can
  // release a file without holding the internals.
  const handles = new WeakMap();
  let turn = 0;
  // Declared before `pump`, which calls it once a fetch settles.
  let next;

  const abortError = (signal) => signal?.reason
    ?? new DOMException('The read was aborted.', 'AbortError');

  const drop = (source) => {
    const at = sources.indexOf(source);
    if (at !== -1) {sources.splice(at, 1);}
  };

  // What one read run has received so far, against MAX_TRANSFER_BYTES.
  //
  // A run is identified by its own `AbortSignal`, because that is what a run is
  // here: a working set over 58 partitions opens 58 files under one signal and
  // has to meet one ceiling, not 58 of them. A file wrapped without a signal is
  // a run of its own, so a limiter that outlives a single read (ParquetViewer
  // keeps one per asset) cannot add a session's worth of honest reads together
  // into a refusal nobody earned.
  const budgets = new WeakMap();
  const budgetFor = (signal) => {
    if (!signal) {return { spent: 0 };}
    let budget = budgets.get(signal);
    if (!budget) {
      budget = { spent: 0 };
      budgets.set(signal, budget);
    }
    return budget;
  };

  // Reject everything this file still has queued, without fetching any of it.
  const flushAborted = (source) => {
    const err = abortError(source.signal);
    for (const r of source.queue.splice(0)) {r.reject(err);}
  };

  // One fetch of `[from, to)`, in sub-ranges of at most `maxMerged` bytes.
  //
  // A single range over the cap used to go out whole, because the cap was
  // checked only when merging. Reading it in sequential pieces keeps every
  // request inside a size the host is known to serve, and a piece that comes
  // back short is an error rather than bytes read at the wrong offset.
  const readRange = async (source, from, to) => {
    const total = to - from;
    if (total <= 0) {return new ArrayBuffer(0);}
    const expect = (buffer, start, end) => {
      if (buffer.byteLength < end - start) {
        throw new ParquetTransportError(
          PARQUET_RANGE_MISMATCH,
          `The server answered a ${end - start} byte range with ${buffer.byteLength} bytes.`,
          { bytes: buffer.byteLength, expected: end - start },
        );
      }
      return buffer;
    };
    // The run's transfer budget, charged before a request goes out so that a
    // range which would cross the ceiling is never asked for, and settled
    // afterwards with what actually came back. Concurrent ranges may each pass
    // the check before any of them has arrived, so the ceiling can be crossed by
    // at most the requests in flight — bounded, and bounded by the same `max`
    // and `maxMerged` that bound everything else here.
    const { budget } = source;
    const ask = (bytes) => {
      if (budget.spent + bytes <= maxTransferBytes) {return;}
      throw new ParquetTransportError(
        PARQUET_BYTE_BUDGET,
        `This read has received ${budget.spent} bytes and asked for ${bytes} more, `
        + `over its ${maxTransferBytes} byte budget.`,
        { bytes: budget.spent + bytes, maxBytes: maxTransferBytes },
      );
    };
    const received = (buffer) => {
      budget.spent += buffer.byteLength;
      return buffer;
    };
    if (total <= maxMerged) {
      ask(total);
      return received(expect(await source.slice(from, to), from, to));
    }
    const out = new Uint8Array(total);
    for (let at = from; at < to; at += maxMerged) {
      // An abort part way through stops the rest of the pieces, rather than
      // fetching bytes for a read whose caller has already gone.
      if (source.signal?.aborted || source.released) {throw abortError(source.signal);}
      const stop = Math.min(at + maxMerged, to);
      ask(stop - at);
      // Sequential on purpose: the pieces of one range share the slot the
      // limiter already granted, so they must not fan out past the budget.
      // eslint-disable-next-line no-await-in-loop
      const part = received(expect(await source.slice(at, stop), at, stop));
      out.set(new Uint8Array(part, 0, stop - at), at - from);
    }
    return out.buffer;
  };

  // Start one merged fetch from `source`, if it has a range waiting.
  const pump = (source) => {
    if (source.signal?.aborted) {
      flushAborted(source);
      drop(source);
      return false;
    }
    const { queue } = source;
    if (queue.length === 0) {return false;}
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
      .then(() => readRange(source, from, to))
      .then(buffer => {
        for (const r of batch) {r.resolve(buffer.slice(r.start - from, r.end - from));}
      }, err => {
        for (const r of batch) {r.reject(err);}
      })
      .finally(() => {
        active--;
        next();
      });
    return true;
  };

  // Fill one free slot from the next file that has work, in turn, so one busy
  // partition cannot starve another.
  next = () => {
    if (active >= max || sources.length === 0) {return;}
    for (let tried = 0, seen = sources.length; tried < seen; tried++) {
      if (sources.length === 0) {return;}
      const source = sources[turn % sources.length];
      turn = (turn + 1) % sources.length;
      if (pump(source)) {return;}
    }
  };

  // Start fetching one microtask later, once hyparquet has queued every range
  // of its read, so that the first ones can be merged too.
  let scheduled = false;
  const schedule = () => {
    if (scheduled) {return;}
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      for (let free = max - active; free > 0; free--) {next();}
    });
  };

  return {
    /** How many files the limiter is still holding a queue for. */
    size: () => sources.length,

    /**
     * Forget a wrapped file: its queue is dropped and it stops taking turns.
     * Ranges still queued for it are rejected, since nothing will fetch them.
     *
     * Called with no handle, it releases every file the limiter holds, which is
     * what a caller wants when it moves on to a different asset.
     *
     * @param handle The AsyncBuffer `wrap` returned. Anything else is ignored.
     */
    release(handle = null) {
      if (handle === null) {
        for (const source of sources.splice(0)) {
          source.released = true;
          flushAborted(source);
        }
        return;
      }
      const source = handles.get(handle);
      if (!source) {return;}
      handles.delete(handle);
      source.released = true;
      flushAborted(source);
      drop(source);
    },

    /**
     * @param file The AsyncBuffer to read through.
     * @param options.signal The run's signal. Its abort drops this file.
     */
    wrap(file, { signal = null } = {}) {
      const source = {
        queue: [],
        signal,
        released: false,
        budget: budgetFor(signal),
        slice: (start, end) => file.slice(start, end),
      };
      sources.push(source);
      const handle = {
        byteLength: file.byteLength,
        slice(start, end = file.byteLength) {
          return new Promise((resolve, reject) => {
            if (signal?.aborted || source.released) {
              reject(abortError(signal));
              return;
            }
            source.queue.push({ start, end: Math.min(end, file.byteLength), resolve, reject });
            schedule();
          });
        },
      };
      handles.set(handle, source);
      // Drop the file as soon as its run is superseded, rather than leaving its
      // queue to be pumped and its entry to take a turn for the rest of the
      // session. `once` lets the listener go with the signal.
      signal?.addEventListener('abort', () => {
        flushAborted(source);
        drop(source);
      }, { once: true });
      return handle;
    },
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
 * One file on a limiter of its own. Several files that must share one budget
 * go through `createRangeLimiter`.
 *
 * @param file The AsyncBuffer to read through.
 * @param options.max Most fetches in flight. Defaults to MAX_CONCURRENT_RANGES.
 * @param options.gap Merge ranges this far apart. Defaults to MAX_RANGE_GAP.
 * @param options.maxMerged Cap on one fetch. Defaults to MAX_MERGED_RANGE.
 * @param options.maxTransferBytes Bytes this read may receive. Defaults to
 *   MAX_TRANSFER_BYTES.
 * @param options.signal The run's signal, whose abort drops the queue.
 * @returns An AsyncBuffer with the same contract.
 */
export function limitConcurrency(file, { signal = null, ...options } = {}) {
  return createRangeLimiter(options).wrap(file, { signal });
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
 *
 * `window` is how much of the tail to read. It exists so the probe can ask for
 * exactly the window the footer read itself will ask for. A CDN in front of the
 * file may key its cache on the URL alone and answer a wider range with the
 * narrower one it already holds, which the range check then refuses — correctly,
 * because bytes read at the wrong offset are worse than a failure. Reading the
 * same window twice cannot collide, and the second read is a cache hit.
 */
export async function probeFooterSize(file, window = TRAILER_BYTES) {
  const size = file?.byteLength;
  if (!Number.isFinite(size) || size < TRAILER_BYTES + 4) {return null;}
  const want = Math.min(size, Math.max(TRAILER_BYTES, Number(window) || TRAILER_BYTES));
  const tail = await file.slice(size - want, size);
  const full = new Uint8Array(tail);
  if (full.byteLength < TRAILER_BYTES) {return null;}
  const bytes = full.subarray(full.byteLength - TRAILER_BYTES);
  if (!PAR1.every((byte, i) => bytes[4 + i] === byte)) {return null;}
  const footerBytes = new DataView(bytes.buffer, bytes.byteOffset, TRAILER_BYTES).getUint32(0, true);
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
 * @param options.limiter A `createRangeLimiter` several files share. Without
 *   one the file gets a limiter of its own.
 * @param options.byteLength The size of the file, when the caller already knows
 *   it. It saves the HEAD probe, which is the whole cost of opening a file
 *   whose footer is already parsed (see the footer cache in
 *   utils/parquetReadCache.js).
 * @param options.footerChecked The footer of this URL has already been read and
 *   found to fit the budget, so the trailer probe is skipped. Only a caller that
 *   opened the same file before may say so.
 * @returns The AsyncBuffer to hand to hyparquet.
 */
export async function openParquetFile(url, {
  signal, maxFooterBytes = MAX_FOOTER_BYTES, fetch: baseFetch, limiter = null,
  footerWindow = TRAILER_BYTES, byteLength = null, footerChecked = false,
} = {}) {
  // hyparquet spreads `requestInit` into both its byte-length probe and every
  // ranged fetch, so an AbortSignal here cancels the whole download.
  const raw = await asyncBufferFromUrl({
    url,
    fetch: rangeCheckedFetch(baseFetch),
    ...(Number.isFinite(byteLength) ? { byteLength } : {}),
    ...(signal ? { requestInit: { signal } } : {}),
  });
  // The signal goes to the limiter as well as to fetch: a superseded run's
  // queued ranges are then dropped instead of fetched, and the file stops
  // taking a turn in a limiter other runs are still sharing.
  const file = limiter ? limiter.wrap(raw, { signal }) : limitConcurrency(raw, { signal });
  // A file no larger than the budget cannot hold a footer over it, so the
  // common case costs no extra round trip. Larger files are probed through the
  // limiter, so the probe counts against the same budget as every other read.
  const footerBytes = raw.byteLength > maxFooterBytes && !footerChecked
    ? await probeFooterSize(file, footerWindow)
    : null;
  if (footerBytes !== null && footerBytes > maxFooterBytes) {
    throw new ParquetTransportError(
      PARQUET_FOOTER_TOO_LARGE,
      `The file's metadata footer is ${footerBytes} bytes, over the ${maxFooterBytes} byte budget.`,
      { bytes: footerBytes, maxBytes: maxFooterBytes },
    );
  }
  return file;
}
