// Which downloads are honest over a file whose coordinates are not lon/lat.
//
// `@cngeo/extract-core` never reprojects, and — worse — it never carries the
// source's CRS either. Three facts decide everything in this module, all of
// them read out of the installed packages (verified 2026-12-31):
//
//   1. `dataset-resolve.js`'s `deriveTable` tests the source's declared CRS for
//      *truthiness* and writes the literal `'OGC:CRS84'` whatever it finds, so
//      `dataset.table.crs` is `'OGC:CRS84'` for a file in EPSG:28992 exactly as
//      it is for a file in CRS84. The real CRS is erased before any writer sees
//      it.
//   2. The GeoParquet writer builds its `geo` metadata with no `crs` key at
//      all, and an absent `crs` *means* OGC:CRS84 in GeoParquet 1.1. So a
//      streamed GeoParquet written from an EPSG:28992 file does not merely fail
//      to declare RD New — it asserts lon/lat over metres.
//   3. Every other writer hardcodes WGS84 as well: the Shapefile writer emits a
//      constant WGS84 `.prj`, FlatGeobuf serializes with `4326`, GeoPackage
//      writes a single `gpkg_spatial_ref_sys` row for 4326, Esri JSON writes
//      `spatialReference: { wkid: 4326 }`, and GeoJSON and CSV have no CRS
//      field they could write.
//
// So there is no format a projected source can be converted to from a STREAMED
// read without shipping a file that lies about its own coordinates, and a
// reader who opens one in QGIS sees features in the Gulf of Guinea. Such a
// format is refused, with a reason that says which of the three ways it would
// have lied. The published file itself is still downloadable byte for byte —
// that is the plain Download button beside this feature, and it is always right.
//
// What is NOT refused: a download written from rows this browser holds. They
// are reprojected to lon/lat as they are read (see utils/queryShape.js and the
// map's own `crs.js`), so a memory dataset holds lon/lat geometry by
// construction whatever the published file holds — which is why the whole-file
// download of a projected file reads the file that way instead (see
// utils/download/reproject.js), and why the host passes `sourceCrs` only for a
// plan that still reads the remote file as it writes.
//
// `crsFormatRefusal` keeps a reason per format because the reasons are three
// different facts about three different writers. The dialog no longer prints
// them one per format — one banner says it once — but which lie a writer would
// tell is the thing this module knows, and a boolean would throw it away.

import { MAP_RENDERABLE_CRS } from '../crs.js';

// The spellings `MAP_RENDERABLE_CRS` does not list. The map resolves a CRS it
// has read out of a parquet footer, where `crsFromProjjson` has already
// normalized the authority and code; a CRS read out of STAC or out of a native
// logical type arrives as the publisher wrote it, and these three spellings all
// mean lon/lat. An empty string is GeoParquet's and Parquet's own wording for
// "unset", which defaults to OGC:CRS84.
const LONLAT_SPELLINGS = [
  '', 'CRS84', 'OGC:CRS84:1.3', 'urn:ogc:def:crs:OGC:1.3:CRS84',
  // The PROJJSON names of the same CRS, which a `geoparquet:metadata` payload
  // with no usable `id` may be reduced to. `@cngeo/spec` lists both.
  'WGS84', 'WGS 84',
];

/**
 * What a declared-but-unresolvable CRS normalizes to: a `geoparquet:metadata`
 * crs that is an explicit `null` ("no CRS assigned to this column", per
 * GeoParquet 1.1 — which is NOT the absent key that means CRS84), or a
 * PROJJSON object that names no authority code and no WGS84 name. The same
 * marker `@cngeo/extract-core`'s `normalizeDeclaredCrs` produces for those
 * shapes, so the upfront gate here and the library's own `assertFormatSupportsCrs`
 * refuse the same sources. `isLonLatCrs` is false for it on purpose: an
 * unknown system is not WGS84, and offering a format would hand the reader a
 * post-click DATASET_CRS_UNSUPPORTED instead of a reason.
 */
export const UNKNOWN_CRS = 'UNKNOWN';

/**
 * Whether a declared CRS means lon/lat, so the writers' hardcoded WGS84 is the
 * truth rather than a mislabel.
 *
 * `null` and `undefined` are lon/lat: a file that declares no CRS is CRS84 by
 * both the GeoParquet and the Parquet specification, and the overwhelming
 * majority of published collections declare nothing.
 *
 * `srid:0` is deliberately NOT lon/lat. Such a column holds plain numbers in no
 * coordinate system at all, and a GeoJSON of them is as wrong as a GeoJSON of
 * metres.
 */
export function isLonLatCrs(crs) {
  if (crs === null || crs === undefined) {return true;}
  const text = String(crs).trim();
  return MAP_RENDERABLE_CRS.includes(text) || LONLAT_SPELLINGS.includes(text)
    || LONLAT_SPELLINGS.includes(text.toUpperCase());
}

/** The format is defined over WGS84 and can hold nothing else. */
export const REFUSAL_CRS_WGS84 = 'crsWgs84Only';
/** The format could carry an SRS; this writer hardcodes WGS84 into it. */
export const REFUSAL_CRS_MISLABEL = 'crsMislabelled';
/** The format has nowhere to say which coordinate system its numbers are in. */
export const REFUSAL_CRS_SILENT = 'crsUnstated';
/** No streamed read of this file can be written honestly in any format. */
export const REFUSAL_CRS_STREAM = 'crsStream';
/**
 * The reader's area does not go into the file's CRS, so the portable request
 * beside the button carries no spatial test. An `unexpressed` reason, listed
 * with the filters the FilterSpec cannot carry, because the consequence is the
 * same: the statement answers over more rows than the table shows.
 */
export const UNEXPRESSED_AREA_CRS = 'areaCrs';

// Which of the three lies each writer would tell. A format not named here gets
// `REFUSAL_CRS_MISLABEL`, which is the safe default: a writer this app has
// never seen is assumed to do what all seven of the ones it has seen do.
const REFUSAL_BY_FORMAT = {
  // RFC 7946 is WGS84 by definition and has no CRS member to override it.
  geojson: REFUSAL_CRS_WGS84,
  // Esri JSON has `spatialReference`, and the writer fills it in with 4326.
  esrijson: REFUSAL_CRS_MISLABEL,
  // A CSV has no header at all. The geometry leaves as a bare `wkt` column.
  csv: REFUSAL_CRS_SILENT,
  // These four all have somewhere to put an SRS and all write WGS84 into it —
  // GeoParquet by omitting `crs`, which *means* OGC:CRS84.
  geoparquet: REFUSAL_CRS_MISLABEL,
  gpkg: REFUSAL_CRS_MISLABEL,
  flatgeobuf: REFUSAL_CRS_MISLABEL,
  shapefile: REFUSAL_CRS_MISLABEL,
};

/**
 * Why a format cannot be written from this source, or null when it can.
 *
 * @param formatId The format the picker is offering.
 * @param sourceCrs The CRS the source file declares, or null for a source whose
 *   rows are lon/lat — which is every working copy, whatever file it came from.
 *
 * Ask this of a plan that reads the REMOTE file. A memory dataset's rows are
 * lon/lat by construction and this must not be asked about one, or a reader
 * looking at a perfectly good working copy of a Dutch dataset would be refused
 * every format over a CRS their rows are no longer in.
 */
export function crsFormatRefusal(formatId, sourceCrs) {
  if (isLonLatCrs(sourceCrs)) {return null;}
  return REFUSAL_BY_FORMAT[formatId] ?? REFUSAL_CRS_MISLABEL;
}

/**
 * An area document whose coordinates are in `crs`, saying so.
 *
 * `buildArea` in `@cngeo/spec` writes `crs: 'EPSG:4326'` as a constant and
 * `validateArea` enforces it, so an `Area` built over a reprojected shape
 * carries eastings and northings under a lon/lat label. That is tolerable for a
 * live object nothing but this tab reads, and it is not tolerable in the code
 * echo: the request JSON beside the button is the thing a reader takes to
 * DuckDB or to the QGIS plugin, and a document stating EPSG:4326 over metres
 * would have them draw the area off the coast of Africa.
 *
 * So the echo's document — never the live `Area` the engine is handed, which
 * must stay a shape the library will validate — states the CRS its numbers are
 * really in. A strict `fromAreaDocument` refuses such a document today; see
 * this module's own notes and the upstream report. A document a strict parser
 * rejects is a far smaller problem than one it accepts and misplaces.
 */
export function areaDocumentInCrs(document, crs) {
  if (!document || isLonLatCrs(crs)) {return document;}
  return {
    ...document,
    properties: { ...(document.properties ?? {}), 'area:crs': String(crs) },
  };
}

/**
 * A dataset descriptor that states the CRS the file is really in.
 *
 * `deriveTable` writes `'OGC:CRS84'` over whatever the collection declared, so
 * the descriptor the echo would otherwise carry names the wrong coordinate
 * system for every projected source. Only the echo's copy is corrected: the
 * descriptor the engine runs on is the library's own, and patching it would be
 * telling a reader the download does something it does not do.
 */
export function descriptorInCrs(descriptor, crs) {
  if (!descriptor?.table || isLonLatCrs(crs)) {return descriptor;}
  return { ...descriptor, table: { ...descriptor.table, crs: String(crs) } };
}

/**
 * The CRS a published collection or item declares for its geometry, as a
 * string, or null when it declares none.
 *
 * Read from STAC and not from the file, because the Files panel decides what to
 * offer before anything has read a footer — `downloadSizeClass` makes its whole
 * decision from declared metadata, and a CRS gate that fetched the file would
 * undo that. Three places a publisher states it, in the order a reader of the
 * page would trust them:
 *
 *   - `proj:code`, the Projection extension's own field, which is what the
 *     entity panel already shows as the collection's CRS;
 *   - `proj:epsg`, its deprecated spelling, as a bare number;
 *   - `geoparquet:metadata`, a copy of the file's own `geo` payload, whose
 *     `columns.<name>.crs` is PROJJSON — the same object `crsFromProjjson` in
 *     utils/parquet.js reads off the real footer.
 *
 * A collection that declares nothing returns null and is taken as lon/lat,
 * which is what both specifications say it is. Declaring is not the same as
 * resolving, though, and the distinction mirrors `normalizeDeclaredCrs` in
 * `@cngeo/extract-core` exactly:
 *
 *   - crs key ABSENT → null (the GeoParquet default, CRS84);
 *   - crs is the explicit JSON `null` → `UNKNOWN_CRS` ("no CRS assigned");
 *   - PROJJSON whose `id` names a CRS → `AUTHORITY:code` (EPSG:4326 and
 *     OGC:CRS84 then read as lon/lat downstream);
 *   - PROJJSON with no `id` but a WGS84 name ("WGS 84", "WGS 84 (CRS84)") →
 *     null, lon/lat;
 *   - PROJJSON with no `id` and any other name → `UNKNOWN_CRS`;
 *   - a plain string → that string, trimmed (empty → null).
 *
 * @param entity The plain collection or item JSON (an item's `properties` are
 *   searched too, since that is where an item carries the extension fields).
 * @param asset The plain asset JSON, which overrides the entity when it has a
 *   CRS of its own: a collection can hold assets in different projections.
 */
export function stacSourceCrs(entity, asset = null) {
  const own = asset?.['proj:code'] ?? asset?.['proj:epsg'];
  const properties = entity?.properties ?? null;
  const declared = own
    ?? entity?.['proj:code'] ?? properties?.['proj:code']
    ?? entity?.['proj:epsg'] ?? properties?.['proj:epsg'];
  if (typeof declared === 'number') {return `EPSG:${declared}`;}
  if (typeof declared === 'string' && declared.trim() !== '') {return declared.trim();}
  const meta = asset?.['geoparquet:metadata']
    ?? entity?.['geoparquet:metadata'] ?? properties?.['geoparquet:metadata'];
  const column = meta?.primary_column ?? entity?.['table:primary_geometry'] ?? 'geometry';
  const columnMeta = meta?.columns?.[column];
  // Absent altogether: the key that is not there means CRS84 by specification.
  if (!columnMeta || typeof columnMeta !== 'object' || !('crs' in columnMeta)) {return null;}
  const projjson = columnMeta.crs;
  // The explicit `null` does NOT mean CRS84: GeoParquet 1.1 reads it as "no
  // CRS assigned to this column (CRS is undefined or unknown)".
  if (projjson === null) {return UNKNOWN_CRS;}
  if (typeof projjson !== 'object') {
    const text = String(projjson).trim();
    return text === '' ? null : text;
  }
  const authority = projjson.id?.authority;
  const code = projjson.id?.code;
  if (typeof authority === 'string' && authority.trim() !== '' && code !== undefined) {
    return `${authority.trim().toUpperCase()}:${String(code).trim()}`;
  }
  // No usable identifier. The name is all a reader could go on, and only the
  // WGS84 ones are safe to act on; anything else stays UNKNOWN rather than
  // being guessed into a mislabelled file.
  if (typeof projjson.name === 'string'
      && isLonLatCrs(projjson.name.replace(/\s*\(CRS84\)\s*$/i, ''))) {
    return null;
  }
  return UNKNOWN_CRS;
}
