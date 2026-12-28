// The read cache the three readers of one query run share.
//
// One view of a file asks it the same question more than once: the rows of the
// copy, the shapes the map draws, and the rows a resume adds on top. Each of
// them used to scan the tested columns of the file for itself, so a 9 MB
// partition moved about 27 MB for one view. The transport bounds and coalesces
// the ranges of one read (see utils/parquetTransport.js), but it cannot join
// two reads that ask the same question a second apart.
//
// This module joins them. Three stores, each with a different lifetime:
//
//   - **Footers**, by file URL. A footer is parsed once and the parse is kept,
//     so the second and third reader of a partition pay no footer read and no
//     schema walk. The handle is not kept: a handle carries the abort signal of
//     the run that opened it, and a run that ends must not leave a dead handle
//     behind for the next one.
//   - **Row-group matches**, by file URL, row-group span and query. The
//     positions of the matching rows are kept. A read still in flight is handed
//     to every reader that asks for it, so the rows and the count of one run
//     scan the tested columns once between them.
//   - **Column spans**, in flight only. Two readers that ask for the same
//     columns over the same rows at the same time fetch them once.
//
// Memory is the reason the three differ. Positions are small and worth keeping;
// decoded column values are not, so they live only as long as the read's own
// promise. A reader that joins in flight gets them, and a reader that arrives
// later re-reads the columns it needs. Nothing here grows without a bound.
//
// A shared read carries no abort signal, exactly as the Iceberg read cache does
// (see utils/icebergReadCache.js): one reader's abort must not fail another
// reader's read. Each caller races the shared read against its own signal
// instead, and the scan loops check their signal between row groups, so a
// superseded run still stops asking for groups it no longer needs.

import { abortError } from './parquetShared.js';

/**
 * How long a cached answer serves reads.
 *
 * A published parquet file is immutable in practice, so this is not a
 * correctness bound but a staleness one: a tab left open for an hour over a
 * collection that was republished re-reads the footers rather than describing
 * the file it saw first.
 */
export const PARQUET_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * How many parsed footers are kept. The least recently used goes first.
 *
 * A footer of a wide file is megabytes of parsed thrift, and a partitioned
 * collection can have thousands of files, so this is bounded by count rather
 * than by time alone. Thirty-two covers the partitions one query run holds open
 * together with the handful a reader moves between.
 */
export const FOOTER_CACHE_MAX_FILES = 32;

/** What one remembered row position costs, for the budget below. */
export const MATCH_POSITION_BYTES = 8;

/**
 * What one remembered row group costs besides its positions: its key, its entry
 * and the array that holds it.
 */
export const MATCH_ENTRY_BYTES = 512;

/**
 * The budget the remembered row-group matches share. Past it the least recently
 * used row group is forgotten, which is also what bounds how stale the cache
 * can be: an answer nobody asks for again does not survive the next query.
 */
export const MATCH_CACHE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The budget the decoded tested columns share, charged in the compressed bytes
 * the row group's footer states for them.
 *
 * Decoded values are the one thing in a query run large enough to matter, and
 * their decoded size cannot be measured without walking them, so the compressed
 * size is the proxy and the budget is small. It exists for one case: the rows
 * and the count of a run ask the same row group a moment apart, and the one that
 * arrives second must not read the tested columns again. The caller that passes
 * no size keeps nothing.
 */
export const VALUES_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * A promise with a signal of the caller's own, not of the shared read.
 *
 * The shared read runs to its end whoever abandons it, because its bytes are
 * what the next reader wants. This is how one caller stops waiting for it.
 */
export function raceAbort(promise, signal = null) {
  if (!signal) {return promise;}
  if (signal.aborted) {
    // The shared read carries on, so its rejection must not become an
    // unhandled one on the way out.
    promise.catch(() => {});
    return Promise.reject(abortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

// ---------------------------------------------------------------- footers

/** @type {Map<string, { at: number, promise: Promise<any> }>} */
const footers = new Map();

/**
 * The parsed footer of a file, read once per URL.
 *
 * `read` is called only on a miss. Its promise is cached before it settles, so
 * two readers that open the same partition together parse one footer. A
 * rejection is forgotten, so a retry reads again.
 */
export function cachedFooter(url, read) {
  if (!url) {return read();}
  const now = Date.now();
  const held = footers.get(url);
  if (held && now - held.at < PARQUET_CACHE_TTL_MS) {
    // Touched, so the least recently used entry is the one that goes.
    footers.delete(url);
    footers.set(url, held);
    return held.promise;
  }
  if (held) {footers.delete(url);}
  const promise = read();
  const entry = { at: now, promise };
  footers.set(url, entry);
  promise.catch(() => {
    if (footers.get(url) === entry) {footers.delete(url);}
  });
  while (footers.size > FOOTER_CACHE_MAX_FILES) {
    footers.delete(footers.keys().next().value);
  }
  return promise;
}

// ----------------------------------------------------------- group matches

const groups = new Map();
let groupBytes = 0;
let valueBytes = 0;

/**
 * The identity of one row-group test: the file, the rows of the group and the
 * question. Null when there is no URL to key on, which turns the cache off
 * rather than letting two files share an answer.
 */
export function groupMatchKey({ url, groupStart, groupEnd, tested = [], query = '' }) {
  if (!url) {return null;}
  return `${url}\n${groupStart}-${groupEnd}\n${[...tested].join(',')}\n${query ?? ''}`;
}

function dropValues(entry) {
  if (!entry?.values) {return;}
  valueBytes -= entry.valueBytes;
  entry.values = null;
  entry.valueBytes = 0;
}

function forgetGroup(key) {
  const entry = groups.get(key);
  if (!entry) {return;}
  dropValues(entry);
  groupBytes -= entry.bytes;
  groups.delete(key);
}

// Oldest first, so what goes is what has been waited for longest. A row group
// whose positions alone pass the whole budget is not kept either: the reader
// that asked for it holds them, and the cache stays inside its bound.
function evictGroups() {
  for (const key of [...groups.keys()]) {
    if (groupBytes <= MATCH_CACHE_MAX_BYTES) {return;}
    // A read still in flight is what somebody is waiting for, so it stays.
    if (groups.get(key)?.inflight) {continue;}
    forgetGroup(key);
  }
}

// The decoded columns go before the positions do: they are the expensive half
// and the cheap half is what most readers came for.
function evictValues() {
  for (const key of [...groups.keys()]) {
    if (valueBytes <= VALUES_CACHE_MAX_BYTES) {return;}
    dropValues(groups.get(key));
  }
}

/**
 * The matching rows of one row group, read once per file, group and query.
 *
 * `read` resolves with `{ positions, values }`: the positions of the matching
 * rows, and the tested columns of those rows when the read decoded them.
 * Positions are kept under the match budget; values are kept under the much
 * smaller value budget, charged `bytes`, and a reader that gets
 * `{ positions, values: null }` reads the columns it still needs for itself.
 *
 * @param options.signal The caller's own signal, raced against the shared read.
 * @param options.bytes The compressed size of the tested columns of this row
 *   group. Without it the decoded values are not kept.
 */
export function sharedGroupMatches(key, read, { signal = null, bytes = 0 } = {}) {
  if (!key) {return raceAbort(read(), signal);}
  const now = Date.now();
  const held = groups.get(key);
  if (held && now - held.at < PARQUET_CACHE_TTL_MS) {
    groups.delete(key);
    groups.set(key, held);
    if (held.inflight) {return raceAbort(held.inflight, signal);}
    return raceAbort(Promise.resolve({ positions: held.positions, values: held.values }), signal);
  }
  if (held) {forgetGroup(key);}
  const inflight = read();
  const entry = { at: now, inflight, positions: null, bytes: 0, values: null, valueBytes: 0 };
  groups.set(key, entry);
  inflight.then((result) => {
    if (groups.get(key) !== entry) {return;}
    // Dropping the promise is what lets the decoded rows of the whole group go.
    // What stays is the matching rows alone, and only inside the value budget.
    entry.inflight = null;
    entry.positions = result?.positions ?? [];
    entry.bytes = MATCH_ENTRY_BYTES + entry.positions.length * MATCH_POSITION_BYTES;
    groupBytes += entry.bytes;
    if (result?.values && bytes > 0) {
      entry.values = result.values;
      entry.valueBytes = bytes;
      valueBytes += bytes;
    }
    evictValues();
    evictGroups();
  }, () => {
    if (groups.get(key) === entry) {forgetGroup(key);}
  });
  return raceAbort(inflight, signal);
}

// ------------------------------------------------------------ column spans

/** @type {Map<string, Promise<any>>} */
const spans = new Map();

/** The identity of one span read: the file, the columns and the rows. */
export function spanKey({ url, columns = [], rowStart, rowEnd }) {
  if (!url) {return null;}
  return `${url}\n${[...columns].join(',')}\n${rowStart}-${rowEnd}`;
}

/**
 * One read of some columns over some rows, shared while it is in flight.
 *
 * Nothing is kept once it settles: a span is decoded column values, which is
 * the one thing in a query run large enough to matter. Two readers that ask
 * together still fetch once, which is the case this exists for.
 */
export function sharedSpan(key, read, signal = null) {
  if (!key) {return raceAbort(read(), signal);}
  let held = spans.get(key);
  if (!held) {
    held = read();
    spans.set(key, held);
    const done = () => {
      if (spans.get(key) === held) {spans.delete(key);}
    };
    held.then(done, done);
  }
  return raceAbort(held, signal);
}

// ------------------------------------------------------------------ admin

/** Forget everything. For tests, and for a reader that moves to another asset. */
export function clearParquetReadCache() {
  footers.clear();
  groups.clear();
  spans.clear();
  groupBytes = 0;
  valueBytes = 0;
}

/** What the cache holds. For tests and for a byte budget that must be checked. */
export function parquetReadCacheStats() {
  return {
    footers: footers.size,
    groups: groups.size,
    groupBytes,
    valueBytes,
    values: [...groups.values()].filter(entry => entry.values).length,
    spans: spans.size,
  };
}
