// Spatial pruning of partitions: the files of a partitioned collection whose
// own extent the reader's area can still touch.
//
// The hive-key prune next door (utils/partitionPrune.js) answers an attribute
// filter from the path alone. A drawn area has no such help: the path of
// `country_iso3=ZWE/part-0.parquet` says nothing a box over Zimbabwe can be
// compared with, so a spatial query used to open all 58 partitions of the
// settlements atlas in file order, spend 40 to 90 seconds, and hit the read cap
// before it reached the country the reader drew on. The answer then covered
// part of the box and the map showed it as the whole.
//
// So each partition is asked for its extent, once, and the partitions whose
// extent misses the query box are never opened at all. The extent comes from
// the file's footer, which is the only part of a parquet file this costs:
//
//   - the GeoParquet `geo` key states the file's own bbox, which is one JSON
//     parse, for a column in lon/lat;
//   - otherwise the union of the row-group covering statistics, which bound
//     every geometry of the file in the column's own units.
//
// Each answer is cached in `localStorage` under a versioned key, so a second
// query over the same collection fetches no footers at all.
//
// Two rules hold the whole module up:
//
//   - **Fail open.** A partition whose extent cannot be read is kept. A wrong
//     skip is a missing row, which nothing downstream can detect; a kept
//     partition only costs time.
//   - **One CRS.** The query box arrives in the data's own CRS, as
//     `projectConditions` builds it, and every extent is read in the data's own
//     CRS too. The one source that could disagree is the `geo` bbox of a file
//     in a projected CRS, because GeoParquet's own wording leaves its units
//     open, so that source is read only for a column in lon/lat.

import { MAP_RENDERABLE_CRS } from './crs.js';
import { abortError, loadParquetMetadata, rowGroupBbox } from './parquet.js';
import { createRangeLimiter } from './parquetTransport.js';

/**
 * The cache key prefix, versioned.
 *
 * The version moves when the meaning of a stored extent changes, so a reader
 * with a stale cache gets fresh footers rather than a box read the old way.
 */
export const EXTENT_CACHE_PREFIX = 'portolan.partitionExtent.v1.';

// How many footers the extent pass has in flight, and how many range requests
// it may make at once.
//
// Two numbers, because a footer costs two round trips: the probe that reads the
// trailer and the read of the footer itself. The pass is all latency and almost
// no bytes — 64 KB a file — so the request budget is twice the file budget and
// the lanes never wait on each other. Measured on the 58 partitions of
// vida/dre-atlas: 24 seconds at eight lanes over one shared 16-request budget,
// and under 10 at these numbers.
export const EXTENT_CONCURRENCY = 16;
export const EXTENT_RANGE_CONCURRENCY = 32;

// The extents read in this page's life, by URL. It is both the first place a
// lookup goes and the fallback when `localStorage` is absent or refuses to
// store: a run then still reads each footer once rather than once per
// partition per query.
const memory = new Map();

function storage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    // A browser that blocks storage for the origin throws on the property
    // itself, not on the call.
    return null;
  }
}

/** Forget every cached extent, in memory and in storage. For tests. */
export function clearExtentCache() {
  memory.clear();
  const store = storage();
  if (!store) {return;}
  try {
    const keys = [];
    for (let at = 0; at < store.length; at++) {
      const key = store.key(at);
      if (key?.startsWith(EXTENT_CACHE_PREFIX)) {keys.push(key);}
    }
    for (const key of keys) {store.removeItem(key);}
  } catch {
    // Nothing to do: the cache is an optimization, and an unreadable one is
    // the same as an empty one.
  }
}

/**
 * The cached extent of a file: `{ bbox }` with a box or with null, or null when
 * nothing is cached.
 *
 * `{ bbox: null }` is a cached "this file states no extent", which is worth
 * keeping: it is what stops a collection with no covering statistics from
 * re-reading every footer on every query.
 */
export function readExtentCache(url) {
  if (memory.has(url)) {return memory.get(url);}
  const store = storage();
  if (!store || !url) {return null;}
  let raw;
  try {
    raw = store.getItem(EXTENT_CACHE_PREFIX + url);
  } catch {
    return null;
  }
  if (!raw) {return null;}
  try {
    const parsed = JSON.parse(raw);
    const bbox = Array.isArray(parsed?.bbox) && parsed.bbox.length === 4
      && parsed.bbox.every(value => Number.isFinite(value))
      ? parsed.bbox
      : null;
    const entry = { bbox };
    memory.set(url, entry);
    return entry;
  } catch {
    return null;
  }
}

/** Remember one file's extent. A storage that refuses leaves the memory copy. */
export function writeExtentCache(url, bbox) {
  if (!url) {return;}
  const entry = { bbox: bbox ?? null };
  memory.set(url, entry);
  const store = storage();
  if (!store) {return;}
  try {
    store.setItem(EXTENT_CACHE_PREFIX + url, JSON.stringify(entry));
  } catch {
    // Quota, private mode, or an origin that blocks storage. The memory copy
    // still serves this page's own queries.
  }
}

// The horizontal part of a GeoParquet bbox: four numbers as they stand, and
// the first, second, fourth and fifth of the six a 3D file writes
// (`[xmin, ymin, zmin, xmax, ymax, zmax]`).
function horizontalBox(bbox) {
  if (!Array.isArray(bbox) || !bbox.every(value => Number.isFinite(value))) {return null;}
  if (bbox.length === 4) {return [...bbox];}
  if (bbox.length === 6) {return [bbox[0], bbox[1], bbox[3], bbox[4]];}
  return null;
}

/**
 * The extent of one opened partition, in the units its geometry column holds,
 * or null when its footer states none.
 *
 * `source` is what `loadParquetMetadata` returns: `{ metadata, bboxMapping,
 * fileBbox, crs }`.
 */
export function extentOfSource(source) {
  if (!source) {return null;}
  // The `geo` bbox, for a column in lon/lat. One field, already parsed, and
  // present in files that carry no covering at all. A column in a projected
  // CRS is not read this way: the spec does not settle which units the bbox is
  // in, and a lon/lat box compared against metres prunes the whole collection.
  const crs = source.crs ?? null;
  const lonLat = crs === null || MAP_RENDERABLE_CRS.includes(crs);
  if (lonLat) {
    const stated = horizontalBox(source.fileBbox);
    if (stated) {return stated;}
  }
  // The union of the row-group boxes. The covering statistics are in the
  // column's own units, whatever the CRS, so this path serves every file that
  // has them.
  const groups = source.metadata?.row_groups ?? [];
  let union = null;
  for (const group of groups) {
    const box = rowGroupBbox(group, source.bboxMapping);
    // One group without statistics leaves the union short of the file, and a
    // short extent prunes partitions that hold rows. So the whole file states
    // no extent unless every group does.
    if (!box) {return null;}
    union = union
      ? [Math.min(union[0], box[0]), Math.min(union[1], box[1]),
        Math.max(union[2], box[2]), Math.max(union[3], box[3])]
      : box;
  }
  return union;
}

/**
 * Whether a partition's extent puts it outside the query box.
 *
 * True only when both boxes are known and they do not touch. A partition with
 * no extent, and a query with no box, are never pruned: see the fail-open rule
 * at the top of this file. A box that crosses the antimeridian prunes nothing
 * either, exactly as it prunes no row group — it is two boxes, and an extent is
 * one interval.
 *
 * That holds for the extent as well as for the query. A `geo` bbox follows RFC
 * 7946, which writes a box across the antimeridian with xmin above xmax, so a
 * file over Fiji states `[170, -5, -170, 5]`. Read as one interval it is empty
 * and misses every box in both hemispheres, which pruned the file away for
 * every query that could reach it. The inversion is answered here, where the
 * comparison is, rather than by normalising in `extentOfSource`: the two halves
 * are two boxes, one cached extent holds one, and a split that reached only
 * this test would be a second way to express the same declining.
 */
export function partitionMissesBbox(extent, bbox) {
  if (!Array.isArray(extent) || extent.length !== 4) {return false;}
  if (!Array.isArray(bbox) || bbox.length !== 4) {return false;}
  const [queryXmin, queryYmin, queryXmax, queryYmax] = bbox;
  if (queryXmin > queryXmax) {return false;}
  const [xmin, ymin, xmax, ymax] = extent;
  if (![xmin, ymin, xmax, ymax].every(value => Number.isFinite(value))) {return false;}
  if (xmin > xmax) {return false;}
  return xmin > queryXmax || xmax < queryXmin || ymin > queryYmax || ymax < queryYmin;
}

function entryUrl(entry) {
  return typeof entry === 'string' ? entry : entry?.url ?? null;
}

/**
 * One partition's extent, from the cache, from the footer it already carries,
 * or from a footer read.
 *
 * Returns `[xmin, ymin, xmax, ymax]` or null. A footer that cannot be read at
 * all gives null and is not cached: a partition kept because of a network error
 * is kept again next time, rather than remembered as extentless forever.
 */
export async function partitionExtent(entry, { signal, limiter = null } = {}) {
  const url = entryUrl(entry);
  // An entry the caller already has open costs nothing to read and is not
  // worth a cache round trip.
  if (typeof entry === 'object' && entry?.metadata) {
    const extent = extentOfSource(entry);
    if (url) {writeExtentCache(url, extent);}
    return extent;
  }
  if (!url) {return null;}
  const cached = readExtentCache(url);
  if (cached) {return cached.bbox;}
  try {
    const source = await loadParquetMetadata(url, { signal, limiter });
    const extent = extentOfSource(source);
    writeExtentCache(url, extent);
    return extent;
  } catch (err) {
    if (err?.name === 'AbortError') {throw err;}
    return null;
  }
}

/**
 * The partitions a drawn area can still touch, and how many it ruled out.
 *
 * @param files The partitions, as URL strings or as `{ url, … }` objects. The
 *   survivors come back as they went in, in their original order.
 * @param bbox The query box **in the data's own CRS**, as `projectConditions`
 *   reports it. Null, or a box that crosses the antimeridian, prunes nothing.
 * @param options.signal Aborts the pass.
 * @param options.limiter A `createRangeLimiter` to read the footers through.
 *   Without one the pass makes its own, wider than the scan's: see
 *   EXTENT_RANGE_CONCURRENCY. The scan that follows has not started, so the two
 *   never compete.
 * @param options.onProgress Called as footers come back, with
 *   `{ checked, total, pruned }`.
 * @param options.concurrency Footers in flight. Defaults to EXTENT_CONCURRENCY.
 * @returns `{ files, pruned, checked }`. `checked` is how many partitions the
 *   pass had an extent for, so a caller can tell a prune from a collection that
 *   states no extents at all.
 *
 * Nothing is fetched when there is no box to prune by, so an unfiltered run and
 * an attribute-only run pay nothing for this.
 *
 * A collection that publishes an index asset with a bbox per file could answer
 * the whole pass in one request. The browser has no loader for such an asset
 * and no agreed format to read one by, so none is attempted here.
 */
export async function prunePartitionsByExtent(files, bbox, {
  signal, limiter = null, onProgress = null, concurrency = EXTENT_CONCURRENCY,
} = {}) {
  const list = Array.isArray(files) ? files : [];
  if (list.length < 2 || !Array.isArray(bbox) || bbox.length !== 4 || bbox[0] > bbox[2]) {
    return { files: list, pruned: 0, checked: 0 };
  }

  const pool = limiter ?? createRangeLimiter({ max: EXTENT_RANGE_CONCURRENCY });
  const extents = new Array(list.length).fill(null);
  let checked = 0;
  let at = 0;
  const worker = async () => {
    while (at < list.length) {
      if (signal?.aborted) {throw abortError();}
      const position = at++;
      // eslint-disable-next-line no-await-in-loop -- one footer at a time per lane is what bounds the pass
      const extent = await partitionExtent(list[position], { signal, limiter: pool });
      extents[position] = extent;
      if (extent) {checked++;}
      onProgress?.({ checked, total: list.length, pruned: 0 });
    }
  };
  const lanes = Math.max(1, Math.min(concurrency, list.length));
  try {
    await Promise.all(Array.from({ length: lanes }, worker));
  } finally {
    // A pool of this pass's own is done with: the footers it holds are parsed
    // and cached, and the scan that follows opens its own files.
    if (!limiter) {pool.release();}
  }

  const kept = list.filter((entry, position) => !partitionMissesBbox(extents[position], bbox));
  const pruned = list.length - kept.length;
  onProgress?.({ checked, total: list.length, pruned });
  return { files: kept, pruned, checked };
}
