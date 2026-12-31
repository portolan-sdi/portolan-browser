// A published file read into memory with its coordinates moved to lon/lat.
//
// `@cngeo/extract-core` never reprojects and never carries the source's CRS, so
// a streamed conversion of a projected file ships eastings and northings under
// a WGS84 label — the whole of crs.js is about that. But the table beside this
// feature has always shown the same file's features in the right place, because
// the working-copy reader transforms every shape as it decodes it, off the
// PROJJSON in the file's own footer. This module points the whole-file download
// at that reader: the rows arrive in lon/lat, so the writers' hardcoded WGS84 is
// the truth and every format is honestly on offer.
//
// What it costs, stated plainly: the whole file is decoded into memory before a
// byte of output is written. That is why only a file the size gate already
// called small comes here, and why a copy that stopped short of holding the
// whole file is reported rather than written — a download missing rows it
// cannot name is worse than a refusal.

import { canQueryGeometry } from '../queryShape.js';
import { loadParquetMetadata, resolveParquetGlob } from '../parquet.js';
import {
  createCopyDefinition, fetchWorkingCopy, WORKING_COPY_MAX_BYTES,
} from '../workingCopy.js';
import { isLonLatCrs } from './crs.js';
import { datasetFromCopy } from './memory.js';

/** No transform reaches lon/lat from this file's CRS, so nothing can be read. */
export const REPROJECT_UNRESOLVED = 'unresolved';
/** The file does not fit a working copy, so the rows in hand are not the file. */
export const REPROJECT_INCOMPLETE = 'tooLarge';
/**
 * The read itself failed. Not returned by this module — it throws, as a failed
 * network read should — but the marker a host reports when it catches that.
 */
export const REPROJECT_FAILED = 'readFailed';

/**
 * The whole of one published parquet asset, as a dataset in lon/lat.
 *
 * @param asset The STAC asset, as the Files panel holds it.
 * @param options.title A human title for the dataset's own metadata.
 * @param options.signal Aborts the read.
 * @param options.onProgress Passed through to the working-copy read.
 * @returns `{ dataset, rows, crs }` on success, where `crs` is the projection
 *   the rows were moved out of and null for a file that was already lon/lat; or
 *   `{ reason, crs }` when no honest dataset can be built, with `reason` one of
 *   the two markers above.
 */
export async function reprojectedWholeFile(asset, { title, signal, onProgress } = {}) {
  const resolved = await resolveParquetGlob(asset, { signal });
  const meta = await loadParquetMetadata(resolved.url, { signal });
  const geoInfo = {
    geometryColumn: meta.geometryColumn,
    bboxMapping: meta.bboxMapping,
    crs: meta.crs,
    crsDefinition: meta.crsDefinition,
  };
  // The file's own footer, not what the collection declared: the transform is
  // built from the PROJJSON beside the geometry column, and a collection can
  // declare a CRS its files do not carry a definition for.
  const gate = canQueryGeometry(geoInfo);
  if (!gate.ok) {
    return { reason: REPROJECT_UNRESOLVED, crs: geoInfo.crs ?? null };
  }

  const opened = { ...meta, url: resolved.url };
  const files = (resolved.files ?? [resolved.url])
    .map(url => (url === resolved.url ? opened : url));
  const copy = await fetchWorkingCopy({
    files,
    sources: [opened],
    geoInfo,
    columns: meta.columnNames,
    totalRows: resolved.partition?.totalRows || meta.totalRows || null,
    partitions: files.length,
  }, createCopyDefinition(), {
    // The reader asked for the whole file by name, so the read is given the
    // ceiling a reader who asks for everything gets rather than the default
    // copy's, and still stops at it rather than past it.
    budget: WORKING_COPY_MAX_BYTES,
    onProgress,
    signal,
  });

  if (!copy.provenance?.complete) {
    return { reason: REPROJECT_INCOMPLETE, crs: geoInfo.crs ?? null };
  }
  return {
    dataset: datasetFromCopy(copy, { id: resolved.url, title }),
    rows: copy.rows.length,
    // Null for a file that was lon/lat all along: the dialog says what the read
    // did, and a note about a reprojection that was the identity would be a
    // claim about work nothing performed.
    crs: isLonLatCrs(geoInfo.crs) ? null : geoInfo.crs,
  };
}
