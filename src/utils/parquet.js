import { parquetMetadataAsync, parquetRead, parquetReadObjects, parquetSchema } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import {
  createDomainGuard,
  createLonLatTransform,
  MAP_RENDERABLE_CRS,
  reprojectGeometry,
} from './crs.js';
import {
  abortError,
  isLoadableParquetAsset,
  isParquetAsset,
  MAX_MAP_FEATURES,
  MAX_MAP_PARQUET_BYTES,
  VECTOR_NOTICE_TOO_BIG,
  VECTOR_NOTICE_TOO_LARGE,
} from './parquetShared.js';
import {
  cachedFooter,
  clearParquetReadCache,
  groupMatchKey,
  sharedGroupMatches,
  sharedSpan,
  spanKey,
} from './parquetReadCache.js';
import { collect, executeSql } from 'squirreling';
import { completeConditions, conditionColumns, conditionsToSql } from './queryBuilder.js';
import {
  createPartitionPlaceholder,
  GLOB_UNRESOLVED,
  isPartitionPlaceholder,
  resolveParquetGlob,
} from './parquetGlob.js';
import {
  limitConcurrency,
  MAX_CONCURRENT_RANGES,
  MAX_FOOTER_BYTES,
  MAX_MERGED_RANGE,
  MAX_RANGE_GAP,
  openParquetFile,
} from './parquetTransport.js';

export { isLoadableParquetAsset, isParquetAsset, MAX_MAP_FEATURES, MAX_MAP_PARQUET_BYTES };
// Re-exported so a caller reaches the glob resolver through the loader it
// already imports, the same way it reaches the CRS layer below.
export { createPartitionPlaceholder, GLOB_UNRESOLVED, isPartitionPlaceholder, resolveParquetGlob };
// Re-exported so callers (and tests) can reach the CRS layer through the
// loader they already import.
export { createDomainGuard, createLonLatTransform, reprojectGeometry };
// Re-exported for the same reason: the three readers of one query run share one
// cache (utils/parquetReadCache.js) and a caller that must empty it, or a test
// that must start from nothing, reaches it through the loader.
export { clearParquetReadCache };

// The column that carries a row's position in the file through the query the
// row-group test runs. Named so it cannot collide with a column of the file.
const ROW_INDEX = '__portolan_row';

// How long the reprojection loop may hold the main thread before yielding.
// One frame at 60 Hz: long enough that the yields cost little, short enough
// that the page keeps painting.
const REPROJECT_YIELD_MS = 16;

// Promise wrapper around hyparquet's callback-style parquetRead, preserving
// its default (array) row format. The object-format path uses hyparquet's own
// parquetReadObjects instead.
function readParquet(options) {
  return new Promise((resolve, reject) => {
    parquetRead({ ...options, onComplete: resolve }).catch(reject);
  });
}

const WKB_TYPES = {
  0: 'Unknown',
  1: 'Point',
  2: 'LineString',
  3: 'Polygon',
  4: 'MultiPoint',
  5: 'MultiLineString',
  6: 'MultiPolygon',
  7: 'GeometryCollection',
};

export function findParquetAssets(assets) {
  return assets.filter(isParquetAsset);
}

function parseGeoMetadata(metadata) {
  if (!metadata.key_value_metadata) {
    return null;
  }
  const geoEntry = metadata.key_value_metadata.find(kv => kv.key === 'geo');
  if (!geoEntry) {
    return null;
  }
  try {
    return JSON.parse(geoEntry.value);
  } catch {
    return null;
  }
}

// A PROJJSON object → the `{ crs, crsDefinition }` pair the rest of the
// loader works with. Shared by the GeoParquet `geo` path, where PROJJSON is
// the only form, and by the native logical types, where it is one of four.
//
// A PROJJSON CRS without a recognizable authority/code is legal (some writers
// omit `id`) but cannot be assumed to be lon/lat, so it is reported by name
// (or as unidentified) and fails MAP_RENDERABLE_CRS instead of silently
// defaulting to EPSG:4326. proj4 resolves EPSG:4326 and EPSG:3857 from the
// code alone, so those two carry no definition.
function crsFromProjjson(projjson) {
  const auth = projjson.id?.authority;
  const code = projjson.id?.code;
  const crs = auth && code ? `${auth}:${code}` : (projjson.name || 'unidentified');
  return {
    crs,
    crsDefinition: crs === 'EPSG:4326' || crs === 'EPSG:3857' ? null : projjson,
  };
}

// The `crs` string of a native GEOMETRY/GEOGRAPHY logical type. Parquet's
// Geospatial.md suggests four forms, and Portolan v0.3 asks a file without a
// `geo` key for one of the two PROJJSON ones:
//
//   - inline PROJJSON, a complete definition embedded in the string;
//   - `projjson:<key_name>`, naming a file key-value metadata entry that
//     holds that definition;
//   - `<authority>:<code>`, e.g. OGC:CRS84, EPSG:4326, EPSG:3857, IGNF:ATI,
//     which passes through for MAP_RENDERABLE_CRS and proj4 to resolve;
//   - `srid:<identifier>`, which is refused: an SRID is database-specific, so
//     the number identifies no CRS on its own.
//
// An unset or empty `crs` means OGC:CRS84 (lon/lat). It is reported as null,
// so consumers apply their own default exactly as for a file with no `geo`
// key. A PROJJSON form that will not parse, or a `projjson:` key the file
// lacks, is reported as 'unidentified': that fails MAP_RENDERABLE_CRS and
// surfaces as an unsupported-CRS error rather than a silent lon/lat guess.
function crsFromLogicalType(declared, metadata) {
  if (typeof declared !== 'string' || declared.trim() === '') {
    return { crs: null, crsDefinition: null };
  }
  const text = declared.trim();
  const unidentified = { crs: 'unidentified', crsDefinition: null };

  let projjson = text;
  if (text.toLowerCase().startsWith('projjson:')) {
    const key = text.slice('projjson:'.length);
    const entry = metadata?.key_value_metadata?.find(kv => kv.key === key);
    if (!entry?.value) {
      return unidentified;
    }
    projjson = entry.value;
  } else if (!text.startsWith('{')) {
    if (/^srid:/i.test(text)) {
      return unidentified;
    }
    return { crs: text, crsDefinition: null };
  }

  try {
    const parsed = JSON.parse(projjson);
    return parsed && typeof parsed === 'object' ? crsFromProjjson(parsed) : unidentified;
  } catch {
    return unidentified;
  }
}

// Parquet's own GEOMETRY and GEOGRAPHY logical types mark a WKB column in the
// schema, so a file that carries one needs no GeoParquet `geo` key. Portolan
// v0.3 accepts such a file as vector data. hyparquet decodes a column with
// either logical type to GeoJSON itself, the same as a `geo`-marked column,
// so no change to the read path is needed.
function detectNativeGeometryColumn(metadata, columnNames) {
  const elements = metadata?.schema;
  if (!Array.isArray(elements)) {
    return null;
  }
  for (const element of elements) {
    const type = element?.logical_type?.type;
    if (type !== 'GEOMETRY' && type !== 'GEOGRAPHY') {
      continue;
    }
    // Both logical types annotate a WKB column, and only a top-level one can
    // be read as the geometry, matching hyparquet's own name-based column
    // selection.
    if (element.type !== 'BYTE_ARRAY' || !columnNames.includes(element.name)) {
      continue;
    }
    const { crs, crsDefinition } = crsFromLogicalType(element.logical_type.crs, metadata);
    return { geometryColumn: element.name, bboxMapping: null, crs, crsDefinition };
  }
  return null;
}

// One path of a GeoParquet covering, as the dotted name `groupStatistics`
// resolves against a chunk's `path_in_schema`.
//
// The spec writes each path as a list of field names: `["bbox", "xmin"]` for
// the bbox struct every Portolan writer emits, but `["xmin"]` for a covering
// over four flat columns, and a longer list for a nested one. Every element
// counts — joining only the first two turned a flat covering into
// `xmin.undefined`, which matches no chunk, so the file read every row group of
// every partition with no sign that anything was wrong.
function coveringPath(path) {
  if (!Array.isArray(path) || path.length === 0) {return null;}
  const segments = path.map(segment => (typeof segment === 'string' ? segment : ''));
  return segments.every(segment => segment !== '') ? segments.join('.') : null;
}

function detectGeometryInfo(metadata, columnNames) {
  const geo = parseGeoMetadata(metadata);
  if (geo) {
    const primaryColumn = geo.primary_column || 'geometry';
    const columnMeta = geo.columns?.[primaryColumn];
    let bboxMapping = null;

    if (columnMeta?.covering?.bbox) {
      const cb = columnMeta.covering.bbox;
      bboxMapping = {
        xmin: coveringPath(cb.xmin),
        ymin: coveringPath(cb.ymin),
        xmax: coveringPath(cb.xmax),
        ymax: coveringPath(cb.ymax),
      };
      if (Object.values(bboxMapping).some(v => !v)) {
        bboxMapping = null;
      }
    }

    // Absent `crs` → null: GeoParquet's default is then OGC:CRS84 (lon/lat).
    const { crs, crsDefinition } = columnMeta?.crs
      ? crsFromProjjson(columnMeta.crs)
      : { crs: null, crsDefinition: null };

    return {
      geometryColumn: primaryColumn,
      bboxMapping,
      // The file's own extent, as the `geo` key states it: four numbers, or six
      // for a 3D file, of which the first two and the fourth and fifth are the
      // horizontal ones. Reported only as a list of numbers; whose units they
      // are is the caller's question, because GeoParquet's own wording on a
      // column in a projected CRS leaves it open (see utils/partitionExtent.js).
      fileBbox: Array.isArray(columnMeta?.bbox) && columnMeta.bbox.every(Number.isFinite)
        ? columnMeta.bbox
        : null,
      crs,
      crsDefinition,
    };
  }

  // No `geo` key: the schema itself may still declare the geometry column.
  const native = detectNativeGeometryColumn(metadata, columnNames);
  if (native) {
    return native;
  }

  // No GeoParquet `geo` metadata and no logical type → no declared CRS
  // (null); consumers apply the lon/lat default themselves.
  const geomCol = columnNames.find(n => n === 'geometry' || n === 'geom');
  return geomCol ? { geometryColumn: geomCol, bboxMapping: null, crs: null, crsDefinition: null } : null;
}

function detectBboxColumns(columnNames) {
  const patterns = [
    { xmin: 'xmin', ymin: 'ymin', xmax: 'xmax', ymax: 'ymax' },
    { xmin: 'bbox_xmin', ymin: 'bbox_ymin', xmax: 'bbox_xmax', ymax: 'bbox_ymax' },
    { xmin: 'minx', ymin: 'miny', xmax: 'maxx', ymax: 'maxy' },
  ];
  for (const pattern of patterns) {
    if (Object.values(pattern).every(name => columnNames.includes(name))) {
      return pattern;
    }
  }
  return null;
}

export function parseWkbType(buffer) {
  if (!buffer || buffer.byteLength < 5) {
    return 'Unknown';
  }
  const view = buffer instanceof DataView ? buffer : new DataView(
    buffer.buffer || buffer, buffer.byteOffset || 0, buffer.byteLength
  );
  const byteOrder = view.getUint8(0);
  const littleEndian = byteOrder === 1;
  let typeId = view.getUint32(1, littleEndian);
  typeId = typeId % 1000;
  return WKB_TYPES[typeId] || 'Unknown';
}

export function bboxFromGeoJson(geometry) {
  if (!geometry) {return null;}
  // GeometryCollection carries `geometries` instead of `coordinates`; merge
  // the bboxes of its members recursively.
  if (Array.isArray(geometry.geometries)) {
    let bbox = null;
    for (const g of geometry.geometries) {
      const b = bboxFromGeoJson(g);
      if (!b) {continue;}
      bbox = bbox
        ? [Math.min(bbox[0], b[0]), Math.min(bbox[1], b[1]), Math.max(bbox[2], b[2]), Math.max(bbox[3], b[3])]
        : b;
    }
    return bbox;
  }
  if (!geometry.coordinates) {return null;}
  let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
  const visit = (coords) => {
    if (typeof coords[0] === 'number') {
      const [x, y] = coords;
      if (x < xmin) {xmin = x;}
      if (x > xmax) {xmax = x;}
      if (y < ymin) {ymin = y;}
      if (y > ymax) {ymax = y;}
      return;
    }
    for (const c of coords) {visit(c);}
  };
  try {
    visit(geometry.coordinates);
  } catch {
    return null;
  }
  if (xmin === Infinity) {return null;}
  return [xmin, ymin, xmax, ymax];
}

export function bboxFromWkb(buffer) {
  if (!buffer || buffer.byteLength < 21) {
    return null;
  }
  try {
    const view = buffer instanceof DataView ? buffer : new DataView(
      buffer.buffer || buffer, buffer.byteOffset || 0, buffer.byteLength
    );
    const littleEndian = view.getUint8(0) === 1;
    let typeId = view.getUint32(1, littleEndian);
    const hasZ = typeId >= 1000 && typeId < 2000;
    typeId = typeId % 1000;
    const coordSize = hasZ ? 24 : 16;
    let offset = 5;
    let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;

    function readCoord() {
      const x = view.getFloat64(offset, littleEndian);
      const y = view.getFloat64(offset + 8, littleEndian);
      offset += coordSize;
      if (x < xmin) {xmin = x;}
      if (x > xmax) {xmax = x;}
      if (y < ymin) {ymin = y;}
      if (y > ymax) {ymax = y;}
    }

    function readLinearRing() {
      const numPoints = view.getUint32(offset, littleEndian);
      offset += 4;
      for (let i = 0; i < numPoints; i++) {readCoord();}
    }

    if (typeId === 1) {
      readCoord();
    } else if (typeId === 2) {
      readLinearRing();
    } else if (typeId === 3) {
      const numRings = view.getUint32(offset, littleEndian);
      offset += 4;
      for (let i = 0; i < numRings; i++) {readLinearRing();}
    } else if (typeId === 4 || typeId === 5 || typeId === 6) {
      const numGeoms = view.getUint32(offset, littleEndian);
      offset += 4;
      for (let i = 0; i < numGeoms; i++) {
        const subBo = view.getUint8(offset);
        const subLe = subBo === 1;
        let subType = view.getUint32(offset + 1, subLe);
        const subHasZ = subType >= 1000 && subType < 2000;
        subType = subType % 1000;
        const subCoordSize = subHasZ ? 24 : 16;
        offset += 5;
        if (subType === 1) {
          const x = view.getFloat64(offset, subLe);
          const y = view.getFloat64(offset + 8, subLe);
          offset += subCoordSize;
          if (x < xmin) {xmin = x;}
          if (x > xmax) {xmax = x;}
          if (y < ymin) {ymin = y;}
          if (y > ymax) {ymax = y;}
        } else if (subType === 2) {
          const n = view.getUint32(offset, subLe);
          offset += 4;
          for (let j = 0; j < n; j++) {
            const x = view.getFloat64(offset, subLe);
            const y = view.getFloat64(offset + 8, subLe);
            offset += subCoordSize;
            if (x < xmin) {xmin = x;}
            if (x > xmax) {xmax = x;}
            if (y < ymin) {ymin = y;}
            if (y > ymax) {ymax = y;}
          }
        } else if (subType === 3) {
          const numRings = view.getUint32(offset, subLe);
          offset += 4;
          for (let r = 0; r < numRings; r++) {
            const n = view.getUint32(offset, subLe);
            offset += 4;
            for (let j = 0; j < n; j++) {
              const x = view.getFloat64(offset, subLe);
              const y = view.getFloat64(offset + 8, subLe);
              offset += subCoordSize;
              if (x < xmin) {xmin = x;}
              if (x > xmax) {xmax = x;}
              if (y < ymin) {ymin = y;}
              if (y > ymax) {ymax = y;}
            }
          }
        }
      }
    } else {
      return null;
    }

    if (xmin === Infinity) {return null;}
    return [xmin, ymin, xmax, ymax];
  } catch {
    return null;
  }
}

// The bounded transport (request limiter, range merging, range checking and
// the footer budget) lives in utils/parquetTransport.js. Re-exported here so a
// caller reaches it through the loader it already imports, as with the glob
// resolver and the CRS layer above.
export {
  limitConcurrency, MAX_CONCURRENT_RANGES, MAX_FOOTER_BYTES, MAX_MERGED_RANGE, MAX_RANGE_GAP,
};

// A column's type as the query builder reads it: the names Iceberg uses, so one
// builder serves both formats. A column the builder cannot filter gets a name
// that `columnKind` does not know.
export function parquetColumnType(element) {
  if (element.num_children) {return 'struct';}
  const logical = element.logical_type?.type;
  const converted = element.converted_type;
  if (logical === 'STRING' || converted === 'UTF8') {return 'string';}
  if (logical === 'DATE' || converted === 'DATE') {return 'date';}
  if (logical === 'TIMESTAMP' || converted?.startsWith('TIMESTAMP')) {return 'timestamp';}
  if (logical === 'DECIMAL' || converted === 'DECIMAL') {return 'decimal';}
  switch (element.type) {
    case 'BOOLEAN': return 'boolean';
    case 'INT32': case 'INT64': return 'long';
    case 'FLOAT': case 'DOUBLE': return 'double';
    default: return 'binary';
  }
}

/**
 * Bytes fetched from the end of a file on the first try, looking for its
 * metadata footer.
 *
 * hyparquet asks for 512 KB. A real footer is far smaller — 5 KB on a 4.6 MB
 * partition of the FEMA flood layer, 15 KB on a 46 MB one, 21 KB on an 86 MB
 * one, 15 KB on a 20 MB partition of the DRE atlas — so 512 KB fetches half a
 * megabyte to read twenty kilobytes. On one file that is invisible. On a query
 * over a partitioned collection it is the whole cost: a drawn box over the
 * 2,510 partitions of the flood layer prunes every row group of almost all of
 * them and reads no data at all, yet spent 54 MB and 69 seconds on footers
 * before the reader gave up.
 *
 * 64 KB covers every footer measured with a wide margin and still takes one
 * round trip. A footer over it costs a second request for the rest, which
 * hyparquet makes itself, and 64 KB + the footer is still less than 512 KB
 * until the footer passes 448 KB.
 */
export const FOOTER_FETCH_BYTES = 64 * 1024;

/**
 * Everything a footer says about a file, apart from the handle it was read
 * through. The handle is left out on purpose: it carries the abort signal of the
 * run that opened it, so it cannot outlive that run, while the parse can.
 */
function describeFooter(metadata) {
  const schema = parquetSchema(metadata);
  const columnNames = schema.children.map(e => e.element.name);
  // Top-level schema elements by name, so callers can read a column's logical
  // type (see isDateOnlyColumn). Top-level only, matching hyparquet's own
  // column selection, which resolves names against `path_in_schema[0]`.
  const columnElements = new Map(schema.children.map(e => [e.element.name, e.element]));
  const totalRows = Number(metadata.num_rows);
  const geoInfo = detectGeometryInfo(metadata, columnNames);
  // The columns the query builder offers. The geometry column is one of them,
  // typed with its CRS, and the builder takes it only when it is lon/lat.
  const columnFields = schema.children.map((e) => {
    const { name } = e.element;
    if (name !== geoInfo?.geometryColumn) {return { name, type: parquetColumnType(e.element) };}
    return { name, type: MAP_RENDERABLE_CRS.includes(geoInfo.crs) ? 'geometry' : `geometry(${geoInfo.crs})` };
  });
  const standaloneBbox = geoInfo?.bboxMapping || detectBboxColumns(columnNames);

  return {
    metadata,
    columnNames,
    columnElements,
    columnFields,
    totalRows,
    geometryColumn: geoInfo?.geometryColumn || null,
    bboxMapping: standaloneBbox,
    fileBbox: geoInfo?.fileBbox || null,
    crs: geoInfo?.crs || null,
    crsDefinition: geoInfo?.crsDefinition || null,
  };
}

/**
 * Open a parquet file and describe it: `{ file, metadata, columnNames, … }`.
 *
 * Bounded, range-checked, and refused outright when the metadata footer is over
 * its budget — see utils/parquetTransport.js. `limiter` shares one request
 * budget across several partitions of one read. The footer probe reads the same
 * window the footer read then asks for, so a CDN that keys its cache on the URL
 * alone cannot answer the second request with the bytes of the first. See
 * probeFooterSize.
 *
 * The footer is parsed once per URL (see utils/parquetReadCache.js). The second
 * reader of a partition therefore pays no footer read, no HEAD probe and no
 * schema walk, which is what lets the rows, the count and the map of one query
 * run open the same partitions without paying for them three times. It still
 * gets a handle of its own, carrying its own signal: a handle outlives nothing.
 */
export async function loadParquetMetadata(url, { signal, limiter = null } = {}) {
  // Set only by the call that reads the footer, so that call keeps the handle
  // it already has instead of opening a second one.
  let opened = null;
  const described = await cachedFooter(url, async () => {
    const file = await openParquetFile(url, { signal, limiter, footerWindow: FOOTER_FETCH_BYTES });
    const metadata = await parquetMetadataAsync(file, { initialFetchSize: FOOTER_FETCH_BYTES });
    opened = file;
    return { byteLength: file.byteLength, ...describeFooter(metadata) };
  });
  const file = opened ?? await openParquetFile(url, {
    signal,
    limiter,
    footerWindow: FOOTER_FETCH_BYTES,
    // The size and the footer budget were settled when this URL was first
    // opened, so neither the HEAD probe nor the trailer read happens again.
    byteLength: described.byteLength,
    footerChecked: true,
  });
  return { file, ...described };
}

const MAX_SAFE = 9007199254740991n;

// A parquet DATE column carries no time of day. hyparquet converts it to a JS
// Date at UTC midnight, so a full ISO instant would fail to match a style
// authored against the PMTiles build of the same data, where GDAL/tippecanoe
// writes the field as "YYYY-MM-DD". Real timestamps keep their full instant.
function isDateOnlyColumn(element) {
  if (!element) {return false;}
  if (element.converted_type === 'DATE') {return true;}
  return element.logical_type?.type === 'DATE';
}

// Whether a column must represent its integers as strings. Decided once for
// the whole column, never per cell: MapLibre's expressions are type-strict, so
// a column emitting numbers for small values and strings for large ones makes
// `step`/`interpolate` error to the spec default on some features while
// `match` silently takes the fallback branch on others. Homogeneity matters
// more than per-cell exactness — see toStyleValue.
function columnNeedsStringInts(rows, name) {
  for (const row of rows) {
    const value = row[name];
    if (typeof value === 'bigint' && (value < -MAX_SAFE || value > MAX_SAFE)) {return true;}
  }
  return false;
}

// Coerce one parquet cell into a value MapLibre can evaluate in a style
// expression. Returns `undefined` for anything that isn't usable, and the
// caller then omits the property and records the column as undelivered.
//
// BigInt matters here: hyparquet returns int64 columns (a GeoParquet `fid` is
// typically one) as BigInt, which throws "Do not know how to serialize a
// BigInt" the moment MapLibre's worker structured-clones or JSON-stringifies
// the feature. `stringInts` carries the per-column decision above.
//
// Arrays of scalars pass through: a geojson source supports them, and
// `["in", "park", ["get", "categories"]]` is a real thing publishers write —
// unlike a vector tile, where such a column genuinely could not be matched on.
// Structs and maps are still dropped: a style can't match on them and a `bbox`
// struct on every feature would bloat the source for nothing. Binary columns
// mostly never reach here — hyparquet UTF-8-decodes plain BYTE_ARRAY before we
// see it — so only FIXED_LEN_BYTE_ARRAY arrives as a Uint8Array and is dropped.
function toStyleValue(value, { dateOnly = false, stringInts = false } = {}) {
  if (value === null || value === undefined) {return undefined;}
  const type = typeof value;
  if (type === 'string' || type === 'boolean') {return value;}
  if (type === 'number') {return Number.isFinite(value) ? value : undefined;}
  if (type === 'bigint') {return stringInts ? value.toString() : Number(value);}
  if (value instanceof Date) {
    const iso = value.toISOString();
    return dateOnly ? iso.slice(0, 10) : iso;
  }
  if (Array.isArray(value)) {
    const items = [];
    for (const item of value) {
      const itemType = typeof item;
      if (itemType === 'string' || itemType === 'boolean') {items.push(item);}
      else if (itemType === 'number' && Number.isFinite(item)) {items.push(item);}
      else if (itemType === 'bigint') {items.push(stringInts ? item.toString() : Number(item));}
      // A non-scalar element makes the whole array unmatchable; drop it rather
      // than emit a ragged list a style would silently mis-evaluate.
      else {return undefined;}
    }
    return items;
  }
  return undefined;
}

// A footer number that states a size: finite and above zero, or nothing.
// hyparquet reads BigInt sizes through unchanged, so Number() first.
function statedSize(value) {
  const size = Number(value ?? 0);
  return Number.isFinite(size) && size > 0 ? size : 0;
}

// Where a column chunk's pages begin in the file. The dictionary page comes
// first where there is one, so the chunk starts at the lower of the two.
function chunkStart(chunk) {
  const meta = chunk?.meta_data;
  if (!meta) {return 0;}
  const starts = [meta.data_page_offset, meta.dictionary_page_offset]
    .map(statedSize)
    .filter(Boolean);
  return starts.length > 0 ? Math.min(...starts) : 0;
}

// The bytes each chunk of one row group really occupies, by chunk.
//
// **The footer is not taken on trust.** `total_uncompressed_size` is written by
// the file and passed through unchecked, so a footer that omits it, or sets it
// to zero, prices the whole read at nothing — and every decoded byte budget in
// the app compares against that number, so all of them silently stop firing.
// A read that cannot be charged is a read nothing bounds.
//
// What the footer cannot misstate is where the chunks sit: the pages of one row
// group are written back to back, so the distance from one chunk's first page
// to the next chunk's is what that chunk cost, and the last chunk of the group
// reaches the end the group's own `total_byte_size` marks. That distance is a
// floor under the declared size, never a replacement for it: an over-declared
// size still charges what it says, because over-charging a budget only ends a
// read early, while under-charging ends no read at all. The compressed size
// stands in where the uncompressed one is missing; see `chunkBytes`.
//
// Fails open where there is nothing to check against. A footer that states no
// offsets, or no group size, leaves its chunks exactly as declared: the only
// honest answer from a footer that says nothing is the one it says, and the row
// ceiling is then the live bound (see the note on `maxBytes` in
// utils/workingCopy.js).
const chunkExtentCache = new WeakMap();
function chunkExtents(group) {
  const cached = chunkExtentCache.get(group);
  if (cached) {return cached;}
  const extents = new Map();
  const chunks = (group?.columns ?? [])
    .map(chunk => ({ chunk, start: chunkStart(chunk) }))
    .filter(entry => entry.start > 0)
    .sort((a, b) => a.start - b.start);
  const groupBytes = statedSize(group?.total_byte_size);
  // The end of the group, which is what the last chunk runs to. Without a
  // stated group size there is no end to measure from, and that chunk keeps
  // what it declares.
  const groupEnd = chunks.length > 0 && groupBytes > 0 ? chunks[0].start + groupBytes : 0;
  chunks.forEach(({ chunk, start }, at) => {
    const next = at + 1 < chunks.length ? chunks[at + 1].start : groupEnd;
    if (next > start) {extents.set(chunk, next - start);}
  });
  chunkExtentCache.set(group, extents);
  return extents;
}

// What one column chunk costs for `field`: the most the footer and the chunk's
// own place in the file agree it can be.
//
// A missing or zero uncompressed size falls back to the compressed size, which
// is a sound floor — a page decodes to at least the bytes it was stored as,
// because a writer that cannot compress a page stores it plain. A footer that
// states neither has stated nothing, and nothing is what it is charged.
//
// `extent` is the floor under both, and it is the one a hostile file cannot
// argue with: `data_page_offset` is required of every chunk, so a file that
// understates its sizes to switch a budget off is still charged where its pages
// sit.
function chunkBytes(chunk, field, extent = 0) {
  const meta = chunk.meta_data ?? {};
  const declared = statedSize(meta[field])
    || (field === 'total_uncompressed_size' ? statedSize(meta.total_compressed_size) : 0);
  return Math.max(declared, extent);
}

// The bytes of `column` in each row group, from the file footer. `field` names
// the footer statistic to total, so one walk answers for the compressed bytes a
// read costs and the uncompressed bytes it decodes.
// A nested column has one chunk per leaf, and all of them count.
function columnBytesByGroup(metadata, column, field = 'total_compressed_size') {
  return metadata.row_groups.map((group) => {
    const extents = chunkExtents(group);
    return (group.columns ?? [])
      .filter(chunk => chunk.meta_data?.path_in_schema?.[0] === column)
      .reduce((sum, chunk) => sum + chunkBytes(chunk, field, extents.get(chunk) ?? 0), 0);
  });
}

function sumByGroup(metadata, columns, field) {
  return columns
    .map(name => columnBytesByGroup(metadata, name, field))
    .reduce((sums, bytes) => sums.map((sum, g) => sum + bytes[g]), metadata.row_groups.map(() => 0));
}

// The compressed bytes of several columns, summed per row group. Exported for
// the working-set reader, which charges the same bytes to one budget over
// several files, and for the estimate a warning is built on.
export function bytesByGroup(metadata, columns) {
  return sumByGroup(metadata, columns, 'total_compressed_size');
}

// The decoded bytes of several columns, summed per row group.
//
// This is what the browser holds after the read, not what the read costs, so it
// is the number the geometry budget of a working set is charged against (see
// MAX_GEOMETRY_BYTES). The footer states it per column chunk, so a caller knows
// it before it decodes anything.
export function uncompressedBytesByGroup(metadata, columns) {
  return sumByGroup(metadata, columns, 'total_uncompressed_size');
}

// The statistics of one row group's chunk of `path`, a dotted column path as a
// GeoParquet covering names it.
//
// The path is split on '.', which is what the rest of the loader does with a
// covering path (see detectGeometryInfo and ParquetTable.getNestedValue). A
// field whose own name holds a dot is therefore not resolved here; the row
// group is then read rather than pruned, which is the safe answer.
function groupStatistics(group, path) {
  if (typeof path !== 'string') {return null;}
  const segments = path.split('.');
  const chunk = (group.columns ?? []).find(c => {
    const schemaPath = c.meta_data?.path_in_schema;
    return Array.isArray(schemaPath) && schemaPath.length === segments.length
      && schemaPath.every((segment, i) => segment === segments[i]);
  });
  return chunk?.meta_data?.statistics ?? null;
}

/**
 * The bounding box of one row group, from its covering statistics, or null when
 * the statistics do not state one.
 *
 * `[xmin, ymin, xmax, ymax]`, in the units the geometry column holds. Null for a
 * file with no covering, a group with a missing chunk, or a statistic the writer
 * left out. The union of these boxes over a file's groups is the file's extent,
 * which is what prunes a whole partition (see utils/partitionExtent.js).
 *
 * @param group One entry of `metadata.row_groups`.
 * @param bboxMapping The covering paths, as loadParquetMetadata reports them.
 */
export function rowGroupBbox(group, bboxMapping) {
  if (!group || !bboxMapping) {return null;}
  const bound = (path, key) => {
    const value = Number(groupStatistics(group, path)?.[key]);
    return Number.isFinite(value) ? value : null;
  };
  // The group's own bounding box: the lowest xmin and ymin of its rows, and
  // the highest xmax and ymax.
  const xmin = bound(bboxMapping.xmin, 'min_value');
  const ymin = bound(bboxMapping.ymin, 'min_value');
  const xmax = bound(bboxMapping.xmax, 'max_value');
  const ymax = bound(bboxMapping.ymax, 'max_value');
  if (xmin === null || ymin === null || xmax === null || ymax === null) {return null;}
  return [xmin, ymin, xmax, ymax];
}

/**
 * Whether a row group can be skipped for a bbox, judged from the statistics of
 * its covering columns.
 *
 * A GeoParquet covering gives each row a bbox struct, so a row group's
 * statistics on `bbox.xmin` and friends bound every geometry in the group. A
 * group whose bounds miss the query box holds no matching row and need not be
 * read at all — the row-group pruning a viewport read is built on.
 *
 * Returns false whenever the statistics do not settle it (no covering, a
 * missing chunk, a statistic the writer left out, a box that crosses the
 * antimeridian), so a file that cannot be pruned is read exactly as before.
 *
 * @param group One entry of `metadata.row_groups`.
 * @param bboxMapping The covering paths, as loadParquetMetadata reports them.
 * @param bbox The query box, `[xmin, ymin, xmax, ymax]`.
 */
export function rowGroupMissesBbox(group, bboxMapping, bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) {return false;}
  const [queryXmin, queryYmin, queryXmax, queryYmax] = bbox;
  // A box that crosses the antimeridian is written with its west edge east of
  // its east edge, which is two boxes rather than one. Comparing it as a single
  // interval would prune every group, so such a box prunes nothing and the
  // conditions do the filtering.
  if (queryXmin > queryXmax) {return false;}
  const bounds = rowGroupBbox(group, bboxMapping);
  if (!bounds) {return false;}
  const [xmin, ymin, xmax, ymax] = bounds;
  return xmin > queryXmax || xmax < queryXmin || ymin > queryYmax || ymax < queryYmin;
}

// The rejection every read path throws when its signal is aborted. Defined in
// parquetShared.js, which the read cache can import without pulling in this
// reader, and re-exported here so the working-set reader throws the one
// rejection every consumer already knows.
export { abortError };

/**
 * Some columns over some rows, read once when two readers ask together.
 *
 * `url` keys the sharing. Without one, nothing is shared and the read goes
 * straight through, which is what a caller with a synthetic file gets.
 */
export function readColumnSpan({ url = null, file, metadata, columns, rowStart, rowEnd, signal = null }) {
  return sharedSpan(
    spanKey({ url, columns, rowStart, rowEnd }),
    () => parquetReadObjects({ file, metadata, compressors, columns, rowStart, rowEnd }),
    signal,
  );
}

/**
 * The rows of one row group that match the query: `{ positions, values }`.
 *
 * `positions` are their places in the file, in file order. `values` is a Map
 * from position to the tested columns of that row, which the test had to decode
 * anyway — a caller that needs those columns can take them from here instead of
 * reading them a second time.
 *
 * The read is shared: the rows and the count of one query run ask this the same
 * question, and with `url` they ask it once between them. `bytes`, the
 * compressed size of the tested columns of this group, is what buys the values
 * a place in the cache as well — without it a reader that arrives after the read
 * settled gets `values: null` and reads those columns for itself. See
 * utils/parquetReadCache.js.
 */
export function matchGroup({
  url = null, file, metadata, tested, query, groupStart, groupEnd, signal, bytes = 0,
}) {
  const key = groupMatchKey({ url, groupStart, groupEnd, tested, query });
  return sharedGroupMatches(key, async () => {
    const testRows = await parquetReadObjects({
      file, metadata, compressors, columns: tested, rowStart: groupStart, rowEnd: groupEnd,
    });
    // A row keeps its position in the file under ROW_INDEX, so the second step
    // can read exactly the rows that matched.
    const tagged = testRows.map((row, i) => ({ ...row, [ROW_INDEX]: groupStart + i }));
    // No signal: a shared read belongs to every reader waiting on it, so one
    // reader's abort must not fail another's. Each caller races its own signal
    // in `sharedGroupMatches`, and the scan loops stop between row groups.
    const matches = await collect(executeSql({ tables: { t: tagged }, query }));
    const positions = matches.map(match => match[ROW_INDEX]).sort((x, y) => x - y);
    const values = new Map(positions.map(at => [at, testRows[at - groupStart]]));
    return { positions, values };
  }, { signal, bytes });
}

// The positions, in file order, of the rows of one row group that match the
// query. Reads the tested columns of the group and nothing else. `matchGroup`
// shares the read, so a second reader of the same group pays nothing.
export async function matchIndexesInGroup(options) {
  const { positions } = await matchGroup(options);
  return positions;
}

// The SQL one condition set becomes. The same statement an Iceberg read uses,
// run here over the rows of one row group at a time.
export function conditionsQuery(conditions) {
  return `SELECT * FROM t WHERE (${conditionsToSql(conditions)})`;
}

/**
 * A reader over the rows of one parquet file that hands back a batch at a time.
 *
 * This is the one place that knows how a query is run over a file, and it has
 * the shape an incremental consumer — a table that loads more rows as the
 * reader scrolls — needs. `readMatchingRows` is one call of it.
 *
 * With `conditions`, each row group is read in two steps. The first step reads
 * only the columns the conditions test. The second step reads the other
 * columns, and only for the rows from the first match to the last match of the
 * batch. A group with no match costs the tested columns only, so a query that
 * matches few rows of a large file reads a small part of its other columns.
 * Without `conditions`, rows come back in file order, `batchSize` at a time.
 *
 * Both steps are charged to `maxBytes`, from the compressed chunk sizes in the
 * footer: a read of one row fetches the whole chunk of its row group, and on a
 * spatial filter the geometry column — most of the bytes of a vector file — is
 * one of the tested columns. When the next read would pass the budget the batch
 * comes back with `overBytes` set and the cursor is done.
 *
 * With `bbox` and `bboxMapping`, row groups whose covering statistics miss the
 * box are skipped without being read. That is pruning and nothing more: a group
 * the box keeps is read whole, and its rows outside the box still match. The
 * caller must therefore state the box in `conditions` as well, or rows outside
 * it reach the result.
 *
 * Rows always come back in file order. A caller that wants another order sorts
 * the rows it has collected.
 *
 * @param options.file The AsyncBuffer to read through, from the transport.
 * @param options.metadata The file footer, as hyparquet parsed it.
 * @param options.columns The columns a row carries.
 * @param options.conditions The query, as utils/queryBuilder.js builds it.
 * @param options.batchSize Rows per `next()` call that is given no size.
 * @param options.limit Most rows the cursor will ever hand out.
 * @param options.maxBytes Byte budget over the whole read.
 * @param options.signal Aborts the read in flight and every later one.
 * @param options.bbox Query box for covering-based row-group pruning.
 * @param options.bboxMapping The covering paths for that box.
 * @returns A cursor: `next(size)`, plus `done`, `rowCount` and `bytesRead`.
 */
export function createParquetCursor({
  file, metadata, columns, conditions = [], batchSize = 100, limit = Infinity,
  maxBytes = Infinity, signal, bbox = null, bboxMapping = null,
}) {
  const filtered = completeConditions(conditions).length > 0;
  const query = filtered ? conditionsQuery(conditions) : null;
  const tested = filtered ? conditionColumns(conditions) : [];
  const wanted = [...new Set([...columns, ...tested])];
  const budgeted = Number.isFinite(maxBytes);
  // The bytes each step costs, by row group. The tested columns are read for
  // every group the pruning keeps; the other columns only where a row matched.
  const testedBytes = budgeted && filtered ? bytesByGroup(metadata, tested) : null;
  const spanBytes = budgeted
    ? bytesByGroup(metadata, wanted.filter(name => !tested.includes(name)))
    : null;

  const groups = metadata.row_groups ?? [];
  let groupIndex = 0;
  let groupStart = 0;
  // The rows of the current group's matches that no batch has taken yet, as
  // `{ index, row }`. Read once per group (see nextFiltered), so a batch that
  // stops inside a group costs the next batch nothing.
  let pending = [];
  let inFlight = false;
  const state = { done: filtered ? groups.length === 0 : false, rowCount: 0, bytesRead: 0 };

  const abortIfCancelled = () => {
    if (signal?.aborted) {throw abortError();}
  };

  // Charge `bytes` to the budget. False means the read must stop: the cursor is
  // then done and the batch reports `overBytes`.
  const charge = (bytes) => {
    if (bytes === null || bytes === undefined) {return true;}
    state.bytesRead += bytes;
    if (state.bytesRead <= maxBytes) {return true;}
    state.done = true;
    return false;
  };

  // The row group a file position falls in.
  const groupIndexOf = (position) => {
    let offset = 0;
    for (let index = 0; index < groups.length; index++) {
      offset += Number(groups[index].num_rows);
      if (position < offset) {return index;}
    }
    return Math.max(groups.length - 1, 0);
  };

  // The next group's matches, or null once the groups run out. Advances the
  // cursor over the groups, skipping those the bbox prunes.
  const scanNextGroup = async () => {
    while (groupIndex < groups.length) {
      abortIfCancelled();
      const index = groupIndex;
      const group = groups[index];
      const start = groupStart;
      groupIndex++;
      groupStart += Number(group.num_rows);
      if (bbox && rowGroupMissesBbox(group, bboxMapping, bbox)) {continue;}
      if (!charge(testedBytes ? testedBytes[index] : null)) {return { overBytes: state.bytesRead };}
      // eslint-disable-next-line no-await-in-loop -- row groups are read in order so the read can stop early
      const indexes = await matchIndexesInGroup({
        file, metadata, tested, query, groupStart: start, groupEnd: start + Number(group.num_rows), signal,
      });
      if (indexes.length === 0) {continue;}
      return { index, indexes };
    }
    return null;
  };

  /* eslint-disable require-atomic-updates -- a cursor reads one batch at a
     time: `next` refuses a second call while one is in flight, so no two runs
     of this function interleave over `pending` and `state`. */
  async function nextFiltered(size) {
    const rows = [];
    const indexes = [];
    while (rows.length < size && state.rowCount < limit) {
      abortIfCancelled();
      if (pending.length === 0) {
        // eslint-disable-next-line no-await-in-loop -- see scanNextGroup
        const scanned = await scanNextGroup();
        if (!scanned) {break;}
        if (scanned.overBytes) {return { rows, indexes, overBytes: scanned.overBytes };}
        if (!charge(spanBytes ? spanBytes[scanned.index] : null)) {
          return { rows, indexes, overBytes: state.bytesRead };
        }
        // Every match of the group is read in one span, and the rows beyond
        // this batch are kept in memory. A read of one row fetches the whole
        // column chunk of its row group, so reading the group's matches
        // together costs no more than reading the first of them — and a later
        // batch from the same group then costs nothing at all, which is what
        // makes the byte budget independent of `batchSize`.
        const first = scanned.indexes[0];
        // eslint-disable-next-line no-await-in-loop -- see above
        const spanRows = await parquetReadObjects({
          file,
          metadata,
          compressors,
          columns: wanted,
          rowStart: first,
          rowEnd: scanned.indexes.at(-1) + 1,
        });
        pending = scanned.indexes.map(position => ({
          index: position, row: spanRows[position - first],
        }));
      }
      const taken = pending.splice(0, Math.min(size - rows.length, limit - state.rowCount));
      for (const { index, row } of taken) {
        rows.push(row);
        indexes.push(index);
      }
      state.rowCount += taken.length;
    }
    // The row cap is reached: look for one more match, so the caller can tell
    // "these are every matching row" from "there are more". This is what makes
    // `matchedAll` trustworthy and it costs the tested columns only. The rows
    // it finds are past the cap, so only their existence is kept.
    let beyondCap = false;
    if (state.rowCount >= limit && pending.length === 0 && groupIndex < groups.length) {
      const scanned = await scanNextGroup();
      // The budget stopping the lookahead means the cursor cannot tell whether
      // another row matches, not that the read failed. The rows it already has
      // are complete, so they are handed back and `more` carries the doubt.
      if (scanned?.overBytes) {
        state.done = true;
        return { rows, indexes, more: true };
      }
      beyondCap = Boolean(scanned);
    }
    // Nothing is left to hand out once the groups and the leftovers run out,
    // and nothing more may be handed out once the row cap is reached. `more`
    // reports the first of those two, which is what tells a caller whether the
    // file may hold rows it has not seen.
    const exhausted = pending.length === 0 && groupIndex >= groups.length && !beyondCap;
    state.done = exhausted || state.rowCount >= limit;
    return { rows, indexes, more: !exhausted };
  }
  /* eslint-enable require-atomic-updates */

  async function nextSequential(size) {
    abortIfCancelled();
    const total = Number(metadata.num_rows);
    const rowStart = state.rowCount;
    const rowEnd = Math.min(total, limit, rowStart + size);
    if (rowEnd <= rowStart) {
      state.done = true;
      return { rows: [], indexes: [], more: false };
    }
    const span = spanBytes
      ? spanBytes.slice(groupIndexOf(rowStart), groupIndexOf(rowEnd - 1) + 1)
        .reduce((sum, bytes) => sum + bytes, 0)
      : null;
    if (!charge(span)) {return { rows: [], indexes: [], overBytes: state.bytesRead };}
    const read = await parquetReadObjects({
      file, metadata, compressors, columns: wanted, rowStart, rowEnd,
    });
    const indexes = read.map((row, i) => rowStart + i);
    state.rowCount += read.length;
    if (read.length === 0 || state.rowCount >= Math.min(total, limit)) {state.done = true;}
    return { rows: read, indexes, more: !state.done };
  }

  return {
    get done() {return state.done;},
    get rowCount() {return state.rowCount;},
    get bytesRead() {return state.bytesRead;},
    columns: wanted,
    /**
     * The next batch: `{ rows, indexes, done, more, rowCount }`. `rows` are row
     * objects, `indexes` their positions in the file, and `rowCount` is the
     * running total. `more` says the file may hold rows this cursor has not
     * handed out: it is true while row groups are left to scan, which on a
     * filtered read is not a promise that any of them matches. `overBytes`
     * replaces `more` when the byte budget stopped the read, and carries the
     * bytes the read had reached.
     */
    async next(size = batchSize) {
      // One batch at a time: two reads at once would interleave over the
      // cursor's position in the file. A consumer that wants to abandon a batch
      // aborts the signal instead.
      if (inFlight) {
        throw new Error('A parquet cursor reads one batch at a time; await the last next() first.');
      }
      if (state.done) {
        return { rows: [], indexes: [], done: true, more: false, rowCount: state.rowCount };
      }
      inFlight = true;
      try {
        const result = filtered ? await nextFiltered(size) : await nextSequential(size);
        return { ...result, done: state.done, rowCount: state.rowCount };
      } finally {
        // eslint-disable-next-line require-atomic-updates -- the guard above is what makes that safe
        inFlight = false;
      }
    },
  };
}

/**
 * Read the rows that match a query, up to `limit` of them, one row group at a
 * time, so the read stops as soon as it has enough. Returns `{ rows, indexes,
 * more }`. `rows` are row objects with `columns` and the columns the query
 * reads. `indexes` are the rows' positions in the file, so a caller can read the
 * geometry of a row later. `more` says that a row past `limit` matches.
 *
 * With `maxBytes`, the read stops before its compressed chunks pass that many
 * bytes. The result is then `{ overBytes }`, the bytes the read had reached.
 *
 * One batch of `createParquetCursor`, which documents the read itself.
 */
async function readMatchingRows({
  file, metadata, columns, conditions, limit, signal, maxBytes = Infinity, bbox, bboxMapping,
}) {
  const cursor = createParquetCursor({
    file, metadata, columns, conditions, limit, maxBytes, signal, bbox, bboxMapping,
  });
  const { rows, indexes, more, overBytes } = await cursor.next(limit);
  return overBytes === undefined
    ? { rows, indexes, more: Boolean(more) }
    : { rows, indexes, more: true, overBytes };
}

/**
 * Load a GeoParquet file as a GeoJSON FeatureCollection for map display.
 *
 * By default only the geometry column is read and every feature's `properties`
 * is empty. Pass `fields` (see the option below) to also read named attribute
 * columns, which is what lets a MapLibre style's `["get", …]` expressions
 * evaluate against a parquet-backed source.
 *
 * Relies on hyparquet decoding WKB geometry columns to GeoJSON objects, which
 * it does for columns marked by the file's GeoParquet `geo` metadata (or a
 * GEOMETRY/GEOGRAPHY logical type). Enforces real bounds regardless of what
 * STAC metadata or the parquet footer declare: returns
 * `{ exceeded: true, reason: 'tooBig', byteLength }` when the file's actual
 * size is over MAX_MAP_PARQUET_BYTES, and
 * `{ exceeded: true, reason: 'tooLarge', totalRows }` when the row count is
 * over MAX_MAP_FEATURES — in both cases without reading the data pages. The
 * read itself is bounded via `rowEnd`, so a footer lying about `num_rows`
 * cannot cause an unbounded read. Throws when the file has no geometry
 * column, a CRS the map can't display, raw (undecoded) geometry bytes, or on
 * fetch/parse errors. An optional `signal` (AbortSignal) is forwarded to
 * every fetch hyparquet issues; aborting rejects with an `AbortError`.
 *
 * Geometries in a projected CRS are reprojected to lon/lat on the way out
 * (`reprojectedFrom` names the source CRS when that happened). Features whose
 * coordinates fall outside the transform's domain are dropped and counted in
 * `droppedFeatures` rather than drawn in the wrong place.
 *
 * `fields` is the attribute columns to read alongside the geometry, normally
 * the union of what the collection's styles reference (see
 * `extractStyleFields`). Names the file doesn't have are ignored rather than
 * erroring, so a style may reference attributes that only some of a
 * collection's assets carry.
 *
 * Any requested field that could not be delivered — absent from the schema, or
 * present but unusable on every row — is reported back in `missingFields`.
 * That matters because a missing attribute is *not* benign: MapLibre falls
 * back gracefully only for `match`/`case`. For `step` and `interpolate` it
 * discards the errored expression and substitutes the style-spec default,
 * which for `fill-color` is solid black. The caller decides what to do about
 * it; silently rendering black is not an option.
 */
export async function loadGeoJsonFromParquet(url, { signal, fields = [], conditions = [] } = {}) {
  const maxFeatures = MAX_MAP_FEATURES;
  const {
    file, metadata, totalRows, geometryColumn, crs, crsDefinition, columnNames, columnElements,
  } = await loadParquetMetadata(url, { signal });

  const queried = completeConditions(conditions).length > 0;

  // Authoritative size gate on the *actual* byte length (from the HEAD/range
  // probe in asyncBufferFromUrl), not the self-declared STAC `file:size`.
  // A query skips it. A query reads the tested columns and the matching rows,
  // not the whole file. MAX_MAP_FEATURES caps the rows it draws, and the read
  // of the matching rows has its own byte cap.
  if (!queried && file.byteLength > MAX_MAP_PARQUET_BYTES) {
    return { exceeded: true, reason: VECTOR_NOTICE_TOO_BIG, byteLength: file.byteLength };
  }
  if (!geometryColumn) {
    throw new Error('Parquet file has no geometry column');
  }
  // A projected (or otherwise non-lon/lat) CRS is reprojected rather than
  // refused — but only if proj4 can resolve it from the file's own PROJJSON
  // or its authority code. When it can't, the geometries would land in the
  // Atlantic near 0°/0°, so refusing is still the right answer.
  const transform = MAP_RENDERABLE_CRS.includes(crs)
    ? null
    : createLonLatTransform(crs, crsDefinition);
  if (!MAP_RENDERABLE_CRS.includes(crs) && !transform) {
    throw new Error(`GeoParquet CRS ${crs} is not supported for map display`);
  }
  const guard = transform ? createDomainGuard(crs, crsDefinition) : null;
  // A query counts the rows that match, which can be few in a large file.
  if (!queried && totalRows > maxFeatures) {
    return { exceeded: true, reason: VECTOR_NOTICE_TOO_LARGE, totalRows };
  }

  // Columns are pruned to the geometry plus whatever the caller asked for:
  // with no `fields`, the default vector layers use `$type` filters and static
  // paint, so attribute columns would cost network, CPU and memory for no
  // benefit.
  //
  // Names the file doesn't have are dropped rather than passed through. (On
  // this path that is a choice, not a necessity: parquetReadObjects uses
  // `rowFormat: 'object'`, which skips unmatched names — only the 'array'
  // format throws.) Dropping them is reported via `missingFields` below, since
  // an unresolved field renders black under `step`/`interpolate`.
  const requestedColumns = fields.filter(name => name !== geometryColumn);
  const attributeColumns = requestedColumns.filter(name => columnNames.includes(name));
  const absentColumns = requestedColumns.filter(name => !columnNames.includes(name));

  // `rowEnd` bounds the read even when the footer's `num_rows` understates
  // the real row count (hyparquet never cross-checks it against the row
  // groups). Reading one row past the cap detects the over-cap case.
  // A query that matches more rows than the map holds draws the first
  // MAX_MAP_FEATURES of them, the same rows the table shows.
  // The file position of each row, so a feature can carry the identity of the
  // row it came from and the table can highlight that row (and the other way
  // round). An unfiltered read takes the file's first rows, where the position
  // is the position in the list.
  let rowIndexes = null;
  let rows;
  if (queried) {
    // The read of the matching rows has a byte cap of its own, because the
    // whole-file cap above does not apply to a query.
    const result = await readMatchingRows({
      file, metadata, columns: [geometryColumn, ...attributeColumns],
      conditions, limit: maxFeatures, signal, maxBytes: MAX_MAP_PARQUET_BYTES,
    });
    if (result.overBytes) {
      return { exceeded: true, reason: VECTOR_NOTICE_TOO_BIG, byteLength: result.overBytes };
    }
    ({ rows } = result);
    rowIndexes = result.indexes ?? null;
  } else {
    rows = await parquetReadObjects({
      file,
      metadata,
      compressors,
      columns: [geometryColumn, ...attributeColumns],
      rowStart: 0,
      rowEnd: maxFeatures + 1,
    });
  }

  if (rows.length > maxFeatures) {
    // The footer under-declared its row count; report what we actually know.
    return { exceeded: true, reason: VECTOR_NOTICE_TOO_LARGE, totalRows: Math.max(totalRows, rows.length) };
  }

  // Both decisions are per column and made once, before the row loop, so every
  // feature represents a given column the same way.
  const columnOptions = new Map(attributeColumns.map(name => [name, {
    dateOnly: isDateOnlyColumn(columnElements?.get(name)),
    stringInts: columnNeedsStringInts(rows, name),
  }]));

  const features = [];
  const delivered = new Set();
  let droppedFeatures = 0;
  let lastYield = Date.now();
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    // Belt-and-braces: never build more than maxFeatures features, whatever
    // the reader delivered.
    if (features.length >= maxFeatures) {break;}
    // Reprojection is a per-position proj4 call, so a file near the byte cap
    // is seconds of work. Hand the event loop back periodically so the page
    // stays responsive and an abort can still interrupt us. Files that aren't
    // reprojected never reach the yield, and neither do small ones.
    if (transform && Date.now() - lastYield >= REPROJECT_YIELD_MS) {
      // eslint-disable-next-line no-await-in-loop -- yielding to the event loop is the point
      await new Promise(resolve => { setTimeout(resolve, 0); });
      if (signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      lastYield = Date.now();
    }
    const raw = row[geometryColumn];
    if (raw === null || raw === undefined) {continue;}
    if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
      // hyparquet only leaves raw WKB when the column wasn't marked as a
      // geometry column, i.e. the file lacks GeoParquet `geo` metadata.
      throw new Error('Geometry column was not decoded (missing GeoParquet metadata)');
    }
    const geometry = transform ? reprojectGeometry(raw, transform, guard) : raw;
    if (geometry === null) {
      droppedFeatures++;
      continue;
    }
    // Empty unless `fields` asked for columns (see the `columns` option).
    const properties = {};
    for (const name of attributeColumns) {
      const value = toStyleValue(row[name], columnOptions.get(name));
      if (value !== undefined) {
        properties[name] = value;
        delivered.add(name);
      }
    }
    // The row's own position in the file, which is what the table knows a row
    // by (`rowIndexes`). MapLibre needs a feature id for `setFeatureState`, so
    // this is also what makes hovering a row highlight its shape.
    features.push({ type: 'Feature', id: rowIndexes ? rowIndexes[r] : r, geometry, properties });
  }

  // A column read but usable on no feature (all null, all NaN, a struct) is as
  // undelivered as one the schema never had. Only meaningful once there is at
  // least one feature to have carried it.
  const unusableColumns = features.length > 0
    ? attributeColumns.filter(name => !delivered.has(name))
    : [];

  return {
    exceeded: false,
    featureCollection: { type: 'FeatureCollection', features },
    totalRows,
    missingFields: [...absentColumns, ...unusableColumns].sort(),
    reprojectedFrom: transform ? crs : null,
    droppedFeatures,
  };
}

// Byte cap for the item-mirror read below. The mirror holds one row per item,
// so a collection with 54 partitions ships about 34 KB. The cap stops a
// catalog with an unusually large mirror from costing the preview a long read
// for a number it only displays.
export const MAX_MIRROR_BYTES = 10 * 1024 * 1024;

const MIRROR_ROW_COUNT_COLUMN = 'table:row_count';

// Most footprints one read of a mirror puts on the map. The same number the
// seamless ladder's own footprint tier uses (@cngeo/stac seamless.js,
// DEFAULT_FOOTPRINT_LIMIT), so one collection draws the same count in either
// host.
export const MAX_FOOTPRINTS = 2000;

const ITEM_ID_COLUMN = 'id';
const ITEM_LINKS_COLUMN = 'links';

// The item's own page, as the mirror row names it. STAC-GeoParquet keeps the
// item's links, and `self` is the one a reader can open. A relative href
// resolves against the mirror, which is where the row was read from.
//
// Only http(s) comes back. The hrefs are publisher metadata, and this one ends
// up in a router push, so a `javascript:` or `data:` link is refused here
// rather than at the click.
function selfLinkHref(links, baseUrl) {
  if (!Array.isArray(links)) {return null;}
  const self = links.find(link => typeof link?.rel === 'string' && link.rel.toLowerCase() === 'self');
  if (typeof self?.href !== 'string' || self.href === '') {return null;}
  try {
    const url = new URL(self.href, baseUrl);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The item footprints of a collection's STAC-GeoParquet mirror: one feature
 * per item, carrying the item's id and the URL of its own page.
 *
 * This reads the mirror as an index of a collection rather than as a table of
 * data. It takes the geometry, the id and the links, never the item
 * properties, and it stops at `limit` rows — a footprint tier is a way to
 * reach the items, so the columns a style would want are beside the point.
 *
 * Returns null where the mirror cannot answer: no geometry column, a file over
 * MAX_MIRROR_BYTES, or a CRS the map cannot draw. A footprint tier is an
 * addition to what is already on the map, so saying nothing is the right
 * failure.
 */
export async function loadMirrorFootprints(url, { signal, limit = MAX_FOOTPRINTS } = {}) {
  const { file, metadata, totalRows, geometryColumn, crs, columnNames } =
    await loadParquetMetadata(url, { signal });
  if (!geometryColumn || file.byteLength > MAX_MIRROR_BYTES) {return null;}
  // No reprojection here, unlike the data path. A STAC-GeoParquet mirror is
  // lon/lat by specification, and a tier that silently reprojects one that is
  // not would put footprints where no item is.
  if (!MAP_RENDERABLE_CRS.includes(crs)) {return null;}

  const wanted = [ITEM_ID_COLUMN, ITEM_LINKS_COLUMN].filter(name => columnNames.includes(name));
  const rows = await parquetReadObjects({
    file,
    metadata,
    compressors,
    columns: [geometryColumn, ...wanted],
    rowStart: 0,
    rowEnd: Math.min(totalRows, limit),
  });

  const features = [];
  for (const row of rows) {
    const geometry = row[geometryColumn];
    // Raw WKB means the file carries no GeoParquet metadata. The data path
    // throws on that; here the tier simply has nothing to draw.
    if (!geometry || geometry instanceof Uint8Array || geometry instanceof ArrayBuffer) {continue;}
    const id = typeof row[ITEM_ID_COLUMN] === 'string' ? row[ITEM_ID_COLUMN] : null;
    features.push({
      type: 'Feature',
      geometry,
      properties: { _itemId: id, _itemUrl: selfLinkHref(row[ITEM_LINKS_COLUMN], url) },
    });
  }
  return { type: 'FeatureCollection', features };
}

/**
 * Total the row counts the collection's STAC-GeoParquet item mirror declares.
 *
 * Each row of the mirror is one item, and a partitioned collection's item is
 * one partition, so the sum is the row count over every partition. Only the
 * `table:row_count` column is read.
 *
 * Returns null rather than a wrong number whenever the file cannot settle the
 * question: no such column, a file over MAX_MIRROR_BYTES, or a row with no
 * count. A partial sum would understate the collection and read as a fact.
 */
export async function readMirrorRowTotal(url, { signal } = {}) {
  const { file, metadata, columnNames, totalRows } = await loadParquetMetadata(url, { signal });
  if (!columnNames.includes(MIRROR_ROW_COUNT_COLUMN) || file.byteLength > MAX_MIRROR_BYTES) {
    return null;
  }

  const rows = await parquetReadObjects({
    file,
    metadata,
    compressors,
    columns: [MIRROR_ROW_COUNT_COLUMN],
    rowStart: 0,
    rowEnd: totalRows,
  });

  let sum = 0;
  for (const row of rows) {
    const declared = row[MIRROR_ROW_COUNT_COLUMN];
    // An explicit null check, because `Number(null)` is 0: an item with no
    // count would otherwise add nothing and the total would understate the
    // collection.
    if (declared === null || declared === undefined) {
      return null;
    }
    const count = Number(declared);
    if (!Number.isFinite(count)) {
      return null;
    }
    sum += count;
  }
  return sum > 0 ? sum : null;
}

export async function getBboxForRow(file, metadata, geometryColumn, rowIndex) {
  const rows = await readParquet({
    file,
    metadata,
    compressors,
    columns: [geometryColumn],
    rowStart: rowIndex,
    rowEnd: rowIndex + 1,
  });
  if (rows.length === 0) {return null;}
  const geomValue = rows[0][0];
  if (geomValue instanceof Uint8Array || geomValue instanceof ArrayBuffer) {
    return bboxFromWkb(geomValue);
  }
  if (geomValue && (geomValue.coordinates || geomValue.geometries)) {
    // hyparquet >= 1.25 decodes marked geometry columns to GeoJSON objects
    return bboxFromGeoJson(geomValue);
  }
  return null;
}
