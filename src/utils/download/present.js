// Turning a progress event and a `CnmwError` into things a person can read.
// Pure functions, no i18n: each returns the *kind* of thing to say and the
// numbers to say it with, and the card supplies the sentence.

/**
 * Thousands-separated count, in the reader's own locale.
 *
 * The locale is passed rather than left to the runtime's, exactly as the byte
 * formatters beside this one take it: a page served in German groups with a
 * dot, and a count that ignored that while the sizes next to it did not would
 * read as two different numbers in one sentence.
 */
export function formatCount(count, locale) {
  return Math.round(Number(count) || 0).toLocaleString(locale);
}

/**
 * Two progress events as one, so the counters only ever go up.
 *
 * `download()` emits `{ phase: 'writing', rowsWritten }` per batch written,
 * while an engine emits `{ phase: 'reading', rowsMatched, bytesRead }`
 * cumulatively, and the two interleave. A card that replaces its progress
 * object with each event therefore shows one count, then the other, then the
 * first again, and loses the bytes clause on every writing frame.
 *
 * So: `rowsMatched` and `bytesRead` are cumulative and take the highest seen,
 * `rowsWritten` is per batch and is summed, and `phase` is always the newest
 * event's — the phase is the one field where the latest word is the true one.
 *
 * @param {object|null} previous the merged event so far
 * @param {object|null} next the event that just arrived
 */
export function mergeProgress(previous, next) {
  const merged = { ...(previous ?? {}), ...(next ?? {}) };
  const matched = Math.max(previous?.rowsMatched ?? 0, next?.rowsMatched ?? 0);
  if (matched > 0) {
    merged.rowsMatched = matched;
  }
  const written = (previous?.rowsWritten ?? 0) + (next?.rowsWritten ?? 0);
  if (written > 0) {
    merged.rowsWritten = written;
  }
  const read = Math.max(previous?.bytesRead ?? 0, next?.bytesRead ?? 0);
  if (read > 0) {
    merged.bytesRead = read;
  }
  return merged;
}

/** `SINK_QUOTA_EXCEEDED` -> `sinkQuotaExceeded`. */
export function camelCode(code) {
  return String(code || '')
    .toLowerCase()
    .replace(/_([a-z0-9])/g, (_, char) => char.toUpperCase());
}

// Every code in `@cngeo/spec`'s taxonomy that can reach this widget, plus
// `CANCELLED`. The taxonomy's own rule is that the code is the API and the
// message is for humans and may be reworded — so the widget rewords it,
// into something that says what to do next, and falls back to the thrown
// message for anything not listed.
export const ERROR_CODES = [
  'AREA_INVALID_CRS',
  'AREA_UNSUPPORTED_GEOMETRY',
  'AREA_EMPTY',
  'AREA_VERTEX_CEILING',
  'AREA_ANTIMERIDIAN_CLIP',
  'UPLOAD_TOO_LARGE',
  'INDEX_FETCH_FAILED',
  'INDEX_SCHEMA_MISMATCH',
  'INDEX_VERSION_MISMATCH',
  'INDEX_TOO_LARGE',
  'RANGE_NOT_SUPPORTED',
  'GEOMETRY_NOT_FOUND',
  'DATASET_UNRESOLVED',
  'DATASET_UNSUPPORTED',
  'DATASET_NO_GEOMETRY_COLUMN',
  'DATASET_CRS_UNSUPPORTED',
  'FILTER_UNKNOWN_COLUMN',
  'FILTER_UNSUPPORTED_PREDICATE',
  'FILTER_REQUIRES_ENGINE',
  'CEILING_EXCEEDED',
  'FORMAT_UNAVAILABLE',
  'FORMAT_CAPABILITY',
  // Not in `@cngeo/spec`'s own typedef yet: `registerLazyFormat`'s loader
  // throws it when a format plugin cannot be fetched (E10). Listed here so
  // the card says "that format's writer could not be loaded" instead of
  // printing the code.
  'FORMAT_LOAD_FAILED',
  'SINK_PERMISSION_DENIED',
  'SINK_QUOTA_EXCEEDED',
  'SINK_UNSUPPORTED',
  'NETWORK',
  'CORS',
  'HTTP_STATUS',
  'CANCELLED',
  'INTERNAL',
  'GEOCODER_NOT_LOADED'
];

const KNOWN = new Set(ERROR_CODES);

/**
 * Whether this error is the reader having said no.
 *
 * `showSaveFilePicker` rejects with a DOMException named `AbortError` when the
 * OS save dialog is dismissed, and the sink layer turns a refused handle into
 * `SINK_PERMISSION_DENIED`. Neither is a failure: nobody needs a yellow box
 * telling them the save they just cancelled was not permitted. The caller
 * routes these to the cancelled state instead, which says "Stopped. Nothing
 * was kept." — which is exactly what happened, and what they asked for.
 *
 * @param {unknown} error
 */
export function isDismissal(error) {
  return error?.code === 'SINK_PERMISSION_DENIED' || error?.name === 'AbortError';
}

/**
 * How to say an error: the i18n key for a code in the taxonomy, or null
 * when the thrown message is all there is.
 * @param {unknown} error
 * @returns {{ key: string|null, code: string, message: string, retryable: boolean }}
 */
export function describeError(error) {
  const code = error?.code || '';
  const message = error?.message || String(error ?? '');
  return {
    key: KNOWN.has(code) ? `download.errors.${camelCode(code)}` : null,
    code,
    message,
    retryable: Boolean(error?.retryable)
  };
}
