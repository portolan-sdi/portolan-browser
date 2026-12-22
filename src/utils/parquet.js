import { parquetMetadataAsync, parquetRead, parquetReadObjects, parquetSchema } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import {
  createDomainGuard,
  createLonLatTransform,
  MAP_RENDERABLE_CRS,
  reprojectGeometry,
} from './crs.js';
import {
  isLoadableParquetAsset,
  isParquetAsset,
  MAX_MAP_FEATURES,
  MAX_MAP_PARQUET_BYTES,
  MAX_ROWS,
  VECTOR_NOTICE_TOO_BIG,
  VECTOR_NOTICE_TOO_LARGE,
} from './parquetShared.js';
import { collect, executeSql } from 'squirreling';
import {
  completeConditions, conditionColumns, conditionsKey, conditionsToSql,
} from './queryBuilder.js';
import { ROW_INDEX, sortApplies, sortRowValues } from './rowSort.js';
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
  PARQUET_BYTE_BUDGET,
  ParquetTransportError,
} from './parquetTransport.js';

export { isLoadableParquetAsset, isParquetAsset, MAX_MAP_FEATURES, MAX_MAP_PARQUET_BYTES, MAX_ROWS };
// Re-exported so a caller reaches the glob resolver through the loader it
// already imports, the same way it reaches the CRS layer below.
export { createPartitionPlaceholder, GLOB_UNRESOLVED, isPartitionPlaceholder, resolveParquetGlob };
// Re-exported so callers (and tests) can reach the CRS layer through the
// loader they already import.
export { createDomainGuard, createLonLatTransform, reprojectGeometry };
// Re-exported so a caller reaches the order of a read through the loader that
// produced it. utils/rowSort.js documents the pass itself.
export { sortRowValues };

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

function detectGeometryInfo(metadata, columnNames) {
  const geo = parseGeoMetadata(metadata);
  if (geo) {
    const primaryColumn = geo.primary_column || 'geometry';
    const columnMeta = geo.columns?.[primaryColumn];
    let bboxMapping = null;

    if (columnMeta?.covering?.bbox) {
      const cb = columnMeta.covering.bbox;
      bboxMapping = {
        xmin: cb.xmin?.[0] ? `${cb.xmin[0]}.${cb.xmin[1]}` : null,
        ymin: cb.ymin?.[0] ? `${cb.ymin[0]}.${cb.ymin[1]}` : null,
        xmax: cb.xmax?.[0] ? `${cb.xmax[0]}.${cb.xmax[1]}` : null,
        ymax: cb.ymax?.[0] ? `${cb.ymax[0]}.${cb.ymax[1]}` : null,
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

export async function loadParquetMetadata(url, { signal, limiter = null } = {}) {
  // Bounded, range-checked, and refused outright when the metadata footer is
  // over its budget — see utils/parquetTransport.js. `limiter` shares one
  // request budget across several partitions of one read.
  const file = await openParquetFile(url, { signal, limiter });
  const metadata = await parquetMetadataAsync(file);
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
    file,
    metadata,
    columnNames,
    columnElements,
    columnFields,
    totalRows,
    geometryColumn: geoInfo?.geometryColumn || null,
    bboxMapping: standaloneBbox,
    crs: geoInfo?.crs || null,
    crsDefinition: geoInfo?.crsDefinition || null,
  };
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

// The compressed bytes of `column` in each row group, from the file footer.
// A nested column has one chunk per leaf, and all of them count.
function columnBytesByGroup(metadata, column) {
  return metadata.row_groups.map(group => (group.columns ?? [])
    .filter(chunk => chunk.meta_data?.path_in_schema?.[0] === column)
    .reduce((sum, chunk) => sum + Number(chunk.meta_data.total_compressed_size ?? 0), 0));
}

// The compressed bytes of several columns, summed per row group. Exported for
// the working-set reader, which charges the same bytes to one budget over
// several files, and for the estimate a warning is built on.
export function bytesByGroup(metadata, columns) {
  return columns
    .map(name => columnBytesByGroup(metadata, name))
    .reduce((sums, bytes) => sums.map((sum, g) => sum + bytes[g]), metadata.row_groups.map(() => 0));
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
  if (!group || !bboxMapping || !Array.isArray(bbox) || bbox.length !== 4) {return false;}
  const [queryXmin, queryYmin, queryXmax, queryYmax] = bbox;
  // A box that crosses the antimeridian is written with its west edge east of
  // its east edge, which is two boxes rather than one. Comparing it as a single
  // interval would prune every group, so such a box prunes nothing and the
  // conditions do the filtering.
  if (queryXmin > queryXmax) {return false;}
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
  if (xmin === null || ymin === null || xmax === null || ymax === null) {return false;}
  return xmin > queryXmax || xmax < queryXmin || ymin > queryYmax || ymax < queryYmin;
}

// The rejection every read path throws when its signal is aborted. Exported so
// the working-set reader, which runs the same scan over several files, throws
// the one rejection every consumer already knows.
export function abortError() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

// The positions, in file order, of the rows of one row group that match the
// query. Reads the tested columns of the group and nothing else. Shared by the
// cursor and the row count so both run the same scan over the same transport.
export async function matchIndexesInGroup({ file, metadata, tested, query, groupStart, groupEnd, signal }) {
  const testRows = await parquetReadObjects({
    file, metadata, compressors, columns: tested, rowStart: groupStart, rowEnd: groupEnd,
  });
  // A row keeps its position in the file under ROW_INDEX, so the second step
  // can read exactly the rows that matched.
  const tagged = testRows.map((row, i) => ({ ...row, [ROW_INDEX]: groupStart + i }));
  const matches = await collect(executeSql({ tables: { t: tagged }, query, signal }));
  return matches.map(match => match[ROW_INDEX]).sort((x, y) => x - y);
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
 * Count the rows of a file that match a query.
 *
 * There is no count pushdown in a parquet file, so the only answer is the same
 * scan the cursor runs: the tested columns of every row group the bbox keeps,
 * and nothing else. A count needs no other column, so the second step never
 * runs and the cost is the tested columns alone.
 *
 * Returns `{ count, exact }`. `exact` is false when the byte budget stopped the
 * scan, and `count` is then a lower bound — the same distinction `more` and
 * `matchedAll` draw on a read. With no conditions the row count comes straight
 * from the footer and nothing is read.
 *
 * `bbox` prunes row groups and nothing else, exactly as in the cursor: a group
 * the box keeps is counted whole, rows outside the box included. The box must
 * therefore be stated in `conditions` as well, or the count over-reports.
 *
 * @param options.maxBytes Byte budget over the tested columns.
 * @param options.signal Aborts the scan.
 */
export async function countMatchingRows({
  file, metadata, conditions = [], maxBytes = Infinity, signal, bbox = null, bboxMapping = null,
}) {
  if (completeConditions(conditions).length === 0) {
    return { count: Number(metadata.num_rows), exact: true };
  }
  const query = conditionsQuery(conditions);
  const tested = conditionColumns(conditions);
  const testedBytes = Number.isFinite(maxBytes) ? bytesByGroup(metadata, tested) : null;
  const groups = metadata.row_groups ?? [];
  let bytesRead = 0;
  let count = 0;
  let groupStart = 0;
  for (let index = 0; index < groups.length; index++) {
    if (signal?.aborted) {throw abortError();}
    const group = groups[index];
    const start = groupStart;
    groupStart += Number(group.num_rows);
    if (bbox && rowGroupMissesBbox(group, bboxMapping, bbox)) {continue;}
    if (testedBytes) {
      bytesRead += testedBytes[index];
      if (bytesRead > maxBytes) {return { count, exact: false, overBytes: bytesRead };}
    }
    // eslint-disable-next-line no-await-in-loop -- one row group at a time keeps memory bounded
    const indexes = await matchIndexesInGroup({
      file, metadata, tested, query, groupStart: start, groupEnd: start + Number(group.num_rows), signal,
    });
    count += indexes.length;
  }
  return { count, exact: true };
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

// The rows of the last few queries the table preview ran, with their geometry,
// by file URL and conditions. The map draws a query from these rows, so it
// does not read the file again. A file over MAX_MAP_PARQUET_BYTES can then
// show a query on the map too, because the preview read only the matching rows.
const MATCHED_ROWS_LIMIT = 4;
const matchedRowsCache = new Map();

function matchedRowsKey(url, conditions) {
  return `${url}\n${conditionsKey(conditions)}`;
}

function rememberMatchedRows(url, conditions, result) {
  const key = matchedRowsKey(url, conditions);
  matchedRowsCache.delete(key);
  matchedRowsCache.set(key, result);
  while (matchedRowsCache.size > MATCHED_ROWS_LIMIT) {
    matchedRowsCache.delete(matchedRowsCache.keys().next().value);
  }
}

// For tests: forget the rows of earlier queries.
export function clearMatchedRows() {
  matchedRowsCache.clear();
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

  // A query the table preview ran already holds the matching rows with their
  // geometry. The map draws those rows and reads no more of the file.
  const queried = completeConditions(conditions).length > 0;
  const matched = queried ? matchedRowsCache.get(matchedRowsKey(url, conditions)) ?? null : null;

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
  if (matched) {
    ({ rows } = matched);
    rowIndexes = matched.indexes ?? null;
  } else if (queried) {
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

/**
 * The rows of a query, a batch at a time, in the shape the table preview reads.
 *
 * This is `createParquetCursor` with the preview's conventions on top: the
 * geometry column is dropped (the table shows a zoom button in its place, and
 * the map reads the geometry separately), and each row comes back as a value
 * array in `columns` order rather than as an object, because that is what the
 * table renders from.
 *
 * `ceiling` is the most rows the feed will ever hand out, over every batch —
 * MAX_ROWS by default, which is what keeps an endless scroll from decoding a
 * whole file. `batchSize` is how many one `next()` reads.
 *
 * The byte budget applies to a filtered read only. An unfiltered read takes the
 * file's first rows, which is what the preview has always done whatever the
 * file weighs, and charging it the compressed size of the row groups it spans
 * would refuse previews that work today.
 *
 * @returns `{ columns, filtered, done, rowCount, next(size) }`. A batch is
 *   `{ rows, indexes, more, done, overBytes, rowCount }`; `indexes` are the
 *   rows' positions in the file on a filtered read and null otherwise.
 */
export function createRowFeed({
  file, metadata, columnNames, geometryColumn = null, conditions = [], batchSize = MAX_ROWS,
  ceiling = MAX_ROWS, maxBytes = MAX_MAP_PARQUET_BYTES, signal, bbox = null, bboxMapping = null,
}) {
  const columns = columnNames.filter(name => name !== geometryColumn);
  const filtered = completeConditions(conditions).length > 0;
  const cursor = createParquetCursor({
    file, metadata, columns, conditions, batchSize, limit: ceiling,
    maxBytes: filtered ? maxBytes : Infinity, signal, bbox, bboxMapping,
  });
  return {
    columns,
    filtered,
    get done() {return cursor.done;},
    get rowCount() {return cursor.rowCount;},
    async next(size = batchSize) {
      const batch = await cursor.next(size);
      return {
        rows: batch.rows.map(row => columns.map(name => row[name])),
        // The file position of every row, on a filtered read and on an
        // unfiltered one alike. An unfiltered read hands out the rows in file
        // order, so a caller that keeps that order can count instead; a caller
        // that reorders them cannot, and only the positions say where a row
        // came from.
        indexes: batch.indexes ?? null,
        more: Boolean(batch.more),
        done: Boolean(batch.done),
        overBytes: batch.overBytes,
        rowCount: batch.rowCount,
      };
    },
  };
}

/**
 * Read the first rows of the table preview, at most `limit` (MAX_ROWS) of them.
 * With `conditions`, only the rows that match, and `rowIndexes` gives the file
 * position of each, so the preview can find the geometry of a row. `matchedAll`
 * is false when more rows match than the preview holds.
 *
 * The query reads no geometry, so the table shows as soon as the rows are
 * known. `loadQueryGeometry` reads the geometry for the map after that.
 *
 * The query is bounded by `maxBytes`, the same byte gate the map applies
 * (MAX_MAP_PARQUET_BYTES): a filter on a column that holds gigabytes — a
 * spatial condition on the geometry column of a large file, say — would
 * otherwise read the whole column to answer a preview. Over the budget the call
 * rejects with a ParquetTransportError whose code is PARQUET_BYTE_BUDGET, so
 * the caller can tell a budget from a failed read.
 *
 * `sort` is `{ column, dir }`, with `dir` of `asc` or `desc`, and orders the
 * rows the read collected — see `sortCollectedRows` for why that is not the
 * same as ordering the file. A `sort` on a column the read does not hold is
 * ignored. A sorted read carries `rowIndexes` as well, because the rows no
 * longer sit in file order and the map looks a row up by its file position.
 *
 * With `feed`, the result carries the `createRowFeed` the first batch came
 * from, so a caller that scrolls for more rows continues the same read instead
 * of starting a second one. `ceiling` then bounds that whole read; it defaults
 * to `limit`, which is one batch and nothing more.
 */
export async function loadParquetRows(file, metadata, columnNames, geometryColumn, {
  conditions = [], signal, limit = MAX_ROWS, maxBytes = MAX_MAP_PARQUET_BYTES, sort = null,
  ceiling = null, feed = false, bbox = null, bboxMapping = null,
} = {}) {
  const totalRows = Number(metadata.num_rows);
  const rowFeed = createRowFeed({
    file, metadata, columnNames, geometryColumn, conditions, batchSize: limit,
    ceiling: ceiling ?? limit, maxBytes, signal, bbox, bboxMapping,
  });
  const batch = await rowFeed.next(limit);
  if (batch.overBytes !== undefined) {
    throw new ParquetTransportError(
      PARQUET_BYTE_BUDGET,
      `The query would read ${batch.overBytes} bytes, over the ${maxBytes} byte budget. `
      + 'Query a smaller file, or filter on a narrower column.',
      { bytes: batch.overBytes, maxBytes },
    );
  }
  const ordered = await sortRowValues({
    rows: batch.rows, indexes: batch.indexes, columns: rowFeed.columns, sort, signal,
  });
  const data = rowFeed.filtered
    ? {
      rows: ordered.rows,
      rowIndexes: ordered.indexes,
      loadedRows: ordered.rows.length,
      totalRows: ordered.rows.length,
      matchedAll: !batch.more,
      columns: rowFeed.columns,
    }
    : {
      rows: ordered.rows,
      // An order moves the rows out of file order, so the position of each has
      // to come with them: "zoom to this row" reads the geometry of a row by
      // its file position. Without an order row i is file row i, and no list
      // is handed over.
      ...(sortApplies(sort, rowFeed.columns) ? { rowIndexes: ordered.indexes } : {}),
      loadedRows: ordered.rows.length,
      totalRows,
      columns: rowFeed.columns,
    };
  return feed ? { ...data, feed: rowFeed } : data;
}

/**
 * Read the geometry of the rows of a table query, so the map can draw the
 * query from them. `data` is what `loadParquetRows` returned for `conditions`.
 * The rows, with their geometry, are kept for `loadGeoJsonFromParquet`, which
 * then reads no more of the file at `url`.
 *
 * When more rows match than the table holds, the map draws the rows of the
 * table, as the table shows them. The geometry chunks of the row groups with a
 * match must fit in MAX_MAP_PARQUET_BYTES, because a read of one row can fetch
 * its whole chunk. Returns true when the rows are kept. With false, the map
 * reads the matching rows of the file itself.
 */
export async function loadQueryGeometry(file, metadata, geometryColumn, data, { url, conditions, signal } = {}) {
  if (!url || !geometryColumn || !data?.rowIndexes) {return false;}
  const bytes = columnBytesByGroup(metadata, geometryColumn);
  // The row indexes of the matches, by row group, in file order.
  const groups = new Map();
  let groupStart = 0;
  let group = 0;
  for (const index of data.rowIndexes) {
    while (index >= groupStart + Number(metadata.row_groups[group].num_rows)) {
      groupStart += Number(metadata.row_groups[group].num_rows);
      group++;
    }
    if (!groups.has(group)) {groups.set(group, []);}
    groups.get(group).push(index);
  }
  const budget = [...groups.keys()].reduce((sum, g) => sum + bytes[g], 0);
  if (budget > MAX_MAP_PARQUET_BYTES) {return false;}

  const geometries = new Map();
  for (const indexes of groups.values()) {
    if (signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
    const first = indexes[0];
    // eslint-disable-next-line no-await-in-loop -- one row group at a time keeps memory bounded
    const span = await parquetReadObjects({
      file, metadata, compressors, columns: [geometryColumn], rowStart: first, rowEnd: indexes.at(-1) + 1,
    });
    for (const index of indexes) {geometries.set(index, span[index - first]?.[geometryColumn] ?? null);}
  }
  const rows = data.rows.map((row, i) => {
    const object = Object.fromEntries(data.columns.map((name, c) => [name, row[c]]));
    object[geometryColumn] = geometries.get(data.rowIndexes[i]) ?? null;
    return object;
  });
  rememberMatchedRows(url, conditions, { rows, indexes: data.rowIndexes, more: !data.matchedAll });
  return true;
}

export async function loadGeometryTypesForRows(file, metadata, geometryColumn, rowEnd) {
  if (!geometryColumn) {return [];}
  const rows = await readParquet({
    file,
    metadata,
    compressors,
    columns: [geometryColumn],
    rowStart: 0,
    rowEnd,
  });
  return rows.map(row => {
    const geomValue = row[0];
    if (geomValue instanceof Uint8Array || geomValue instanceof ArrayBuffer) {
      return parseWkbType(geomValue);
    }
    // hyparquet >= 1.25 decodes marked geometry columns to GeoJSON objects
    if (geomValue && typeof geomValue.type === 'string') {
      return geomValue.type;
    }
    return 'Unknown';
  });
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
