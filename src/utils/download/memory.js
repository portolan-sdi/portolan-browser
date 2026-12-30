// A working copy as a dataset the download library can write.
//
// `@cngeo/extract-core`'s `createMemoryDataset` takes exactly the shape a
// working copy holds — `{ columns, rows, geometries }`, rows with the geometry
// stripped and `geometries` the parallel array of lon/lat GeoJSON — so these
// wrappers are thin on purpose. What they add is this app's own vocabulary
// (`copy.kinds`, `copy.provenance`, `coversRing`) and the one question the
// library cannot answer: whether a download from this copy can honestly claim
// to be the whole of what the reader is looking at.
//
// **The descriptor is not serializable and must not be reactive.** It holds the
// copy's live arrays by reference, which is what makes wrapping half a million
// rows free; in exchange, `JSON.stringify` of it would walk every row, so it
// can never travel in a `DownloadRequest`. A Vue caller must wrap it in
// `markRaw` before it touches component state, or the reactivity proxy walks
// the same arrays to install getters on every row. This module does not import
// Vue, so that is the caller's job.

import { createMemoryDataset } from '@cngeo/extract-core';
// The copy's columns as the library declares them: `{ name, type }`, with the
// type left off for a column the loaders could not type. `copy.kinds` holds
// only the four kinds a comparison follows, which is exactly the set worth
// declaring — the library reads the type for its own estimates and tolerates
// its absence.
function declaredColumns(copy) {
  return (copy?.columns ?? []).map((name) => {
    const type = copy?.kinds?.[name];
    return type ? { name, type } : { name };
  });
}

/**
 * The whole copy as a memory dataset.
 *
 * Synchronous and cheap: the copy's own `rows` and `geometries` arrays go in by
 * reference, nothing is copied, and the call costs one small object whatever
 * the row count.
 *
 * @param copy A working copy, as `createWorkingCopy` builds it.
 * @param options.id An id for the dataset. Any string; it reaches the output's
 *   metadata and nothing else.
 * @param options.title A human title for the dataset.
 * @param options.geometryColumn The name the geometry takes in the output.
 *   Defaults to the library's own `geometry`. A working copy's rows carry no
 *   geometry column, so this names a column that is written rather than read.
 * @param options.crs The CRS of the geometries. Omit it: a copy's geometries
 *   are lon/lat by construction, which is what the library assumes.
 * @param options.attribution `AreaAttribution` entries for the output.
 */
export function datasetFromCopy(copy, { id, title, geometryColumn, crs, attribution } = {}) {
  return createMemoryDataset({
    id,
    title,
    columns: declaredColumns(copy),
    rows: copy?.rows ?? [],
    geometries: copy?.geometries ?? [],
    geometryColumn,
    crs,
    attribution,
  });
}

/**
 * A subset of the copy as a memory dataset, over the row indexes `queryCopy`
 * returned.
 *
 * This is the path that makes "what you see is what you download" exact. The
 * host has already asked the copy its question — the same `queryCopy` call that
 * fills the table — so the download is handed the matching rows themselves and
 * needs no filter at all: `area: null`, no `where`. The exported rows are then
 * the table's rows by construction, not by agreement.
 *
 * The trade, stated plainly: this allocates two arrays of N references, where N
 * is the number of matching rows. The alternative is to hand the engine the
 * whole copy plus a FilterSpec and have it re-run the same predicates — no
 * allocation, and the exported rows are identical only as long as two separate
 * implementations of every operator agree about every value. One array of
 * pointers is the cheaper half of that bargain, and it is the half that cannot
 * be wrong.
 *
 * @param copy A working copy.
 * @param indexes Row indexes into the copy, as `queryCopy(...).rows` reports
 *   them — already in the order the table shows, so the output follows the
 *   reader's own sort.
 * @param options As `datasetFromCopy`.
 */
export function datasetFromCopyView(copy, indexes, { id, title, geometryColumn, crs, attribution } = {}) {
  const picked = indexes ?? [];
  const rows = picked.map(index => copy.rows[index]);
  // Parallel to `rows` and the same length, which `createMemoryDataset`
  // enforces. A row whose geometry is null stays null: it is a row with no
  // shape, not a row to leave out.
  const geometries = picked.map(index => copy.geometries[index] ?? null);
  return createMemoryDataset({
    id,
    title,
    columns: declaredColumns(copy),
    rows,
    geometries,
    geometryColumn,
    crs,
    attribution,
  });
}
