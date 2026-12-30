// Which engine serves a download, which formats that engine can offer, and
// whether a copy may honestly claim to hold what the reader is looking at.
//
// A decision layer, and deliberately a cheap one: it imports the working
// copy's own coverage tests and nothing else. The table toolbar reads
// `copyDownloadScope` on every keystroke to decide whether its Download button
// is honest, so this module must never pull the extract library into the
// table's chunk — that is why the gate lives here rather than beside
// `createMemoryDataset` in ./memory.js.
//
// Everything else here takes booleans and strings the host has already
// computed and returns booleans and strings, so the rule can be read, tested
// and argued about on its own.

import { coversBbox, coversRing, COVERS_INSIDE } from '../workingCopy.js';

/**
 * The whole copy, written from the rows the browser already holds.
 *
 * `datasetFromCopy` over the copy's own arrays. The reader has narrowed nothing,
 * so the file is the copy, and no filter runs at download time.
 */
/** The copy is short of its own definition, so it is not the whole of anything. */
export const SCOPE_INCOMPLETE = 'incomplete';
/** The copy never held any of the ground the reader is asking about. */
export const SCOPE_OUTSIDE = 'outside';
/** The copy holds part of that ground and not all of it. */
export const SCOPE_PARTIAL = 'partial';
/** There is no copy to download from. */
export const SCOPE_NO_COPY = 'noCopy';

export const SCOPE_WHOLE = 'whole';

/**
 * The reader's current view, written from the rows the browser already holds.
 *
 * `datasetFromCopyView` over the indexes `queryCopy` returned. The file holds
 * exactly the rows on screen, and again no filter runs at download time.
 */
export const SCOPE_COPY = 'copy';

/**
 * The remote source, read again and streamed.
 *
 * There is no copy, or the copy cannot honestly answer for the ground the
 * reader is asking about. The download goes back to the file over the network
 * with an `Area` and a `FilterSpec` of its own, and may be far larger than
 * anything the browser could hold.
 */
export const SCOPE_STREAM = 'stream';

/**
 * Which of the three roles applies.
 *
 * @param options.hasCopy A working copy is loaded.
 * @param options.copyScopeOk The copy honestly covers what the reader is
 *   looking at: `copyDownloadScope(...).ok`.
 * @param options.selectionFitsCopy The live chips narrow the copy, so the host
 *   can hand over `queryCopy` indexes that are a strict part of it. False when
 *   the view is the copy entire and there is nothing to subset.
 *
 * A copy that cannot answer honestly is not a cheaper source, it is the wrong
 * source, so it loses to the network rather than narrowing the offer.
 */
export function chooseScope({ hasCopy = false, copyScopeOk = false, selectionFitsCopy = false } = {}) {
  if (!hasCopy || !copyScopeOk) {return SCOPE_STREAM;}
  return selectionFitsCopy ? SCOPE_COPY : SCOPE_WHOLE;
}

/** A format that buffers its whole output, offered in a scope that streams. */
export const REFUSAL_BUFFERING = 'bufferingNeedsCopy';

/**
 * The format ids a scope may offer.
 *
 * @param scope One of the three roles.
 * @param options.streamingIds Formats that write as the rows arrive and hold
 *   no more than a batch at a time.
 * @param options.bufferingIds Formats that must hold the whole output in memory
 *   before a byte can be written.
 *
 * SCOPE_STREAM offers the streaming formats alone. The reason is a size bound
 * and not a capability: a buffering writer holds the entire output in memory,
 * which is safe over a copy — the copy is already in memory, so the output is
 * bounded by something the browser has demonstrably survived — and is not safe
 * over a streamed subset, which may be several gigabytes of a remote file the
 * browser never held and could not hold.
 */
export function formatsForScope(scope, { streamingIds = [], bufferingIds = [] } = {}) {
  if (scope === SCOPE_STREAM) {return [...streamingIds];}
  return [...new Set([...streamingIds, ...bufferingIds])];
}

/**
 * Why a format is not offerable in a scope, as a bare string the UI maps to a
 * sentence, or null when there is no reason and it is offerable.
 *
 * Ask it only about a format `formatsForScope` left out. `id` is taken so the
 * caller can key its message by format and so a future per-format refusal has
 * somewhere to live; today the only refusal is the size bound above, which
 * applies to every buffering format alike.
 */
export function formatRefusal(scope, id) {
  return scope === SCOPE_STREAM ? REFUSAL_BUFFERING : null;
}

/**
 * Whether a download from this copy can honestly claim to be the whole of what
 * the reader is looking at.
 *
 * @param copy A working copy, or null.
 * @param options.liveAreaShape The whole shape of the enabled area chip —
 *   `conditionGeometry`, holes, islands and all — or null. Never the single
 *   exterior ring: a boundary's far island is ground the copy may never have
 *   held, and the ring of its largest part does not ask about it.
 * @param options.liveExtentBbox The enabled extent chip's lon/lat box, or null.
 * @returns `{ ok, reason }`. `reason` is a bare string the UI maps to a
 *   sentence — `'incomplete'`, `'outside'`, `'partial'` or `'noCopy'` — and
 *   null when `ok`. No i18n here.
 *
 * An incomplete copy is refused first, before any coverage question. Such a
 * copy holds the first rows a budget or a row rail allowed, so it is short of
 * its own definition everywhere, and a download from it would be a file missing
 * rows the reader can see counted in the footer.
 */
export function copyDownloadScope(copy, { liveAreaShape = null, liveExtentBbox = null } = {}) {
  if (!copy) {return { ok: false, reason: SCOPE_NO_COPY };}
  if (copy.provenance?.complete === false) {return { ok: false, reason: SCOPE_INCOMPLETE };}
  if (liveAreaShape) {
    const covers = coversRing(copy, liveAreaShape);
    if (covers !== COVERS_INSIDE) {return { ok: false, reason: covers };}
  } else if (liveExtentBbox) {
    const covers = coversBbox(copy, liveExtentBbox);
    if (covers !== COVERS_INSIDE) {return { ok: false, reason: covers };}
  }
  return { ok: true, reason: null };
}
