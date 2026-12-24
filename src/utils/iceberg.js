// Apache Iceberg loader for the map layer. This module imports icebird, so
// StacMapLayer loads it lazily (_loadIcebergDeps). Predicates and constants
// that other modules need live in icebergShared.js, which stays free of
// icebird.

import {
  icebergDataSource,
  icebergMetadata,
  icebergQuery,
  streamRowBatches,
  urlResolver,
} from 'icebird';
import {
  createDomainGuard,
  createLonLatTransform,
  ensureCrsDefinition,
  epsgSpellingFor,
  isUnreferencedCrs,
  MAP_RENDERABLE_CRS,
  reprojectGeometry,
} from './crs.js';
import { locationPrefix, patchedResolver } from './icebirdPatches/index.js';
import { cachedResolver, sharedForTable } from './icebergReadCache.js';
import {
  icebergReadCursor, MAX_ICEBERG_MAP_ROWS, MAX_ICEBERG_PREVIEW_ROWS, splitMetadataUrl,
} from './icebergShared.js';
import {
  estimateRead,
  VECTOR_NOTICE_CRS_NONE, VECTOR_NOTICE_CRS_SRID, VECTOR_NOTICE_NO_GEOMETRY,
  WORKING_COPY_BYTES, WORKING_COPY_MAX_ROWS,
} from './parquetShared.js';
import { measureTransfer } from './parquetTransport.js';
import { conditionsToSql } from './queryBuilder.js';
import { GEOMETRY_NONE, projectConditions } from './queryShape.js';
import {
  createCopyDefinition, createProvenance, createWorkingCopy, definitionConditions,
  definitionIsEmpty, SCOPE_ENTIRE, SCOPE_SAMPLE, SCOPE_SUBSET,
} from './workingCopy.js';

export { MAX_ICEBERG_MAP_ROWS, MAX_ICEBERG_PREVIEW_ROWS, icebergReadCursor };
export { createDomainGuard, createLonLatTransform, reprojectGeometry };

// How long the reprojection loop may hold the main thread before yielding.
// One frame at 60 Hz, the same value the GeoParquet loader uses.
const REPROJECT_YIELD_MS = 16;

const GEO_TYPE = /^(geometry|geography)(?:\((.*)\))?$/;

function abortError() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

// The table's current schema. Format v2 and later list every schema and name
// the current one by id. Format v1 may carry a single `schema` instead.
export function currentSchema(metadata) {
  const id = metadata['current-schema-id'];
  return metadata.schemas?.find(s => s['schema-id'] === id) ?? metadata.schema ?? { fields: [] };
}

// The schema a snapshot was written with. A table can change its columns, and
// each snapshot may name its own schema by id. A snapshot that names none, a
// table in format v1, and an id the table does not have all give the current
// schema. The STAC metadata lists the columns of one schema only, so the
// columns of any other snapshot come from here.
export function schemaForSnapshot(metadata, snapshotId) {
  if (snapshotId !== undefined && snapshotId !== null) {
    const wanted = String(snapshotId);
    const snapshot = metadata.snapshots?.find(s => String(s['snapshot-id']) === wanted);
    const schemaId = snapshot?.['schema-id'];
    const schema = schemaId === undefined ? null : metadata.schemas?.find(s => s['schema-id'] === schemaId);
    if (schema) {return schema;}
  }
  return currentSchema(metadata);
}

// A CRS that names a table property holding a PROJJSON definition.
const PROJJSON_CRS = /^projjson:(.+)$/i;

// Columns whose Iceberg type is `geometry` or `geography`, with the CRS the
// type declares. An Iceberg type without a CRS means OGC:CRS84 (lon/lat), so
// `crs` is null there, like the GeoParquet loader's lon/lat case.
//
// A CRS is upper-cased, so `epsg:4326` and `EPSG:4326` compare equal. A
// `projjson:<property>` CRS keeps its case, because the part after the colon is
// the name of a table property and a property name is case-sensitive.
export function geometryColumns(schema) {
  const columns = [];
  for (const field of schema.fields ?? []) {
    const match = typeof field.type === 'string' ? field.type.match(GEO_TYPE) : null;
    if (!match) {continue;}
    // `geography(crs, algorithm)` carries a second argument. Only the CRS matters here.
    const declared = match[2]?.split(',')[0].trim();
    if (!declared) {
      columns.push({ name: field.name, crs: null });
      continue;
    }
    columns.push({ name: field.name, crs: PROJJSON_CRS.test(declared) ? declared : declared.toUpperCase() });
  }
  return columns;
}

/**
 * The CRS definition that a `projjson:<property>` CRS names, as PROJJSON.
 *
 * The Iceberg spec keeps a PROJJSON definition in a table property and names
 * the property from the type, because an inline definition would make every
 * schema large. The spec forbids an inline definition, and it forbids a reader
 * from reading the CRS string itself as PROJJSON.
 *
 * Returns null for any other CRS, for a property the table does not hold, and
 * for a value that is not PROJJSON. The caller then has the CRS string alone,
 * which proj4 cannot resolve, so the map refuses the column.
 */
export function projjsonDefinition(metadata, crs) {
  const match = typeof crs === 'string' ? crs.match(PROJJSON_CRS) : null;
  if (!match) {return null;}
  const value = metadata?.properties?.[match[1]];
  if (value && typeof value === 'object') {return value;}
  if (typeof value !== 'string') {return null;}
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // A property that is not JSON is not a definition. Refuse rather than throw.
    return null;
  }
}

// The WHERE part of a query, from a condition the reader typed. The condition is
// wrapped in parentheses, so a trailing OR cannot reach the LIMIT, and a stray
// closing parenthesis is a syntax error instead of a way out of the query. An
// empty condition adds nothing. icebird's SQL engine only reads, so a condition
// can filter rows and nothing more.
function whereClause(where) {
  const condition = typeof where === 'string' ? where.trim() : '';
  return condition ? ` WHERE (${condition})` : '';
}

// The ORDER BY part of a query. `order` is already a compiled expression, such
// as `"name" ASC`, so it is interpolated as it stands: the caller that compiled
// it owns the quoting. An empty order adds nothing, which leaves the scan in
// manifest order.
function orderClause(order) {
  const expression = typeof order === 'string' ? order.trim() : '';
  return expression ? ` ORDER BY ${expression}` : '';
}

// A column's type as text. A nested type (struct, list, map) is an object in
// the metadata, so its kind stands in for it.
function typeLabel(type) {
  return typeof type === 'string' ? type : (type?.type ?? '');
}

// The columns of a schema in order, each with its type as text.
export function schemaFields(schema) {
  return (schema.fields ?? []).map(field => ({ name: field.name, type: typeLabel(field.type) }));
}

// Quote an identifier for the SQL that icebird runs.
function quote(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

// Scalars only. A style can match on them, and a struct or list would bloat
// the geojson source. The GeoParquet loader applies the same rule.
function toStyleValue(value) {
  if (value === null || value === undefined) {return undefined;}
  const type = typeof value;
  if (type === 'string' || type === 'boolean') {return value;}
  if (type === 'number') {return Number.isFinite(value) ? value : undefined;}
  // Kept as a BigInt here. The loader makes one decision for the column once it
  // has seen every value (see integersAsStyleValues).
  if (type === 'bigint') {return value;}
  if (value instanceof Date) {return value.toISOString();}
  return undefined;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

// The integers of a column as numbers, unless one of them is past the safe range
// of a JavaScript number. Then every integer of the column becomes a string, so
// no ID is rounded and the column has one type for MapLibre's expressions.
// The GeoParquet loader decides per column too, but stringifies only its
// bigint values (see `stringInts` in parquet.js), because one Parquet column
// has one physical type and so cannot mix bigint with number.
function integersAsStyleValues(features, columns) {
  for (const name of columns) {
    const unsafe = features.some(({ properties }) => {
      const value = properties[name];
      return typeof value === 'bigint' && (value > MAX_SAFE || value < -MAX_SAFE);
    });
    for (const { properties } of features) {
      const value = properties[name];
      if (typeof value === 'bigint') {
        properties[name] = unsafe ? String(value) : Number(value);
      } else if (unsafe && typeof value === 'number') {
        properties[name] = String(value);
      }
    }
  }
}

// Pin the snapshot the STAC metadata names, but only when the table still has
// it. A table that is re-uploaded can drop old snapshots, and a stale pin must
// not turn a readable table into an error.
// The positions of a GeoJSON coordinate array, counted without touching each
// number: a leaf is an array whose first element is a number.
function positionCount(coordinates) {
  if (!Array.isArray(coordinates) || coordinates.length === 0) {return 0;}
  if (typeof coordinates[0] === 'number') {return 1;}
  let total = 0;
  for (const part of coordinates) {total += positionCount(part);}
  return total;
}

/**
 * Roughly what one geometry costs the browser, in bytes.
 *
 * An Iceberg table states no per-row geometry size anywhere a reader can see
 * before it reads, so the size is measured from the shape itself: nine bytes of
 * header and sixteen bytes a position, which is what the same shape occupies as
 * WKB. That is the number the GeoParquet side charges to the geometry budget,
 * so the two formats compare.
 */
export function geometryByteSize(geometry) {
  if (!geometry) {return 0;}
  if (geometry.type === 'GeometryCollection') {
    return (geometry.geometries ?? []).reduce((sum, part) => sum + geometryByteSize(part), 0);
  }
  return 9 + positionCount(geometry.coordinates) * 16;
}

function pinnedSnapshot(metadata, declared) {
  if (typeof declared !== 'string' && typeof declared !== 'number') {return undefined;}
  const id = String(declared);
  if (!/^\d+$/.test(id)) {return undefined;}
  const known = metadata.snapshots?.some(s => String(s['snapshot-id']) === id);
  return known ? BigInt(id) : undefined;
}

/**
 * Wrap an icebird resolver so every range it reads counts toward the session's
 * measured bandwidth (see `measureTransfer`).
 *
 * Outside the read cache on purpose: a slice served from memory moved no bytes
 * over the network, and counting it would report a connection faster than the
 * reader has. A resolver whose sources do not slice — a stub, or an icebird
 * version that reads some other way — passes straight through, because a
 * measurement is worth less than a read that works.
 */
function measuredResolver(base) {
  return {
    ...base,
    async reader(path, byteLength) {
      const source = await base.reader(path, byteLength);
      if (typeof source?.slice !== 'function') {return source;}
      return {
        ...source,
        slice: (start, end) => measureTransfer(() => source.slice(start, end)),
      };
    },
  };
}

// Split the metadata URL, build the resolver and read the table metadata. Both
// loaders start here, so they address and read the table the same way.
async function openTable(url, signal) {
  const location = splitMetadataUrl(url);
  if (!location) {
    throw new Error(`Iceberg metadata URL must end in /metadata/<file>.metadata.json: ${url}`);
  }
  const { tableUrl, metadataFileName } = location;
  // The table preview, the snapshot list and the map read the same files, so they
  // share one resolver and one cache for the table (see icebergReadCache.js). The
  // fetches have no abort signal. The signal stops this call, below.
  const { resolver, rebase } = sharedForTable(tableUrl, () => {
    // The resolver carries the local icebird patches (see icebirdPatches/README.md).
    const patched = patchedResolver(urlResolver(), tableUrl);
    return { resolver: cachedResolver(measuredResolver(patched.resolver)), rebase: patched.rebase };
  });

  const metadata = await icebergMetadata({ tableUrl, metadataFileName, resolver });
  if (signal?.aborted) {throw abortError();}
  rebase.from = locationPrefix(metadata);
  return { tableUrl, resolver, metadata };
}

// One count from a snapshot summary, or null when the writer left it out.
function summaryCount(summary, key) {
  const value = Number(summary?.[key]);
  return summary?.[key] != null && Number.isFinite(value) ? value : null;
}

// The live row count of a snapshot summary: `total-records` minus
// `total-position-deletes`, clamped at 0. A merge-on-read writer hides deleted
// rows this way and leaves them counted in `total-records`. An equality delete
// hides rows by value rather than position, and the summary cannot say how many
// rows that removed, so `total-records` stands in unchanged and `known` is
// false. `known` is also false when the writer left `total-records` out.
// Shared by `totalRecords` and `summarizeSnapshots`, so the data preview, the
// map layer and the snapshots tab always agree on one table's row count.
function liveRowCount(summary) {
  const total = summaryCount(summary, 'total-records');
  if (total === null) {return { rows: null, known: false };}
  const equalityDeletes = summaryCount(summary, 'total-equality-deletes') ?? 0;
  if (equalityDeletes !== 0) {return { rows: total, known: false };}
  const positionDeletes = summaryCount(summary, 'total-position-deletes') ?? 0;
  return { rows: Math.max(0, total - positionDeletes), known: true };
}

// The live row count of a snapshot, from its summary. The snapshot is
// `snapshotId` when the caller reads one, and the table's current snapshot
// otherwise. `rows` is null when the writer left `total-records` out. `known`
// is false when the count cannot be exact (see `liveRowCount`), including when
// `rows` is null.
function totalRecords(metadata, snapshotId) {
  // icebird parses a snapshot id as a number when it fits in 53 bits and as a
  // BigInt when it does not, and `===` finds no match between the two. Compare
  // the ids as text.
  const wanted = String(snapshotId ?? metadata['current-snapshot-id']);
  const snapshot = metadata.snapshots?.find(s => String(s['snapshot-id']) === wanted);
  return liveRowCount(snapshot?.summary);
}

/**
 * Load an Iceberg table's geometries as a GeoJSON FeatureCollection for map display.
 *
 * `url` is the table's `metadata.json`. It must sit in a `metadata/` folder
 * under the table root, which is the layout every Iceberg writer produces and
 * the one icebird expects.
 *
 * Only the geometry column is read, plus any `fields` the table has. The read
 * covers `maxRows` rows in table order, after the first `offset` rows. These
 * are the rows that `loadIcebergRows` returns for the same `offset`, so the map
 * draws the page of the preview table on screen. A row with a null geometry
 * counts toward `maxRows` and draws nothing, so a sparse table can yield fewer
 * features than rows. `where` is a SQL condition that filters the rows first.
 * `orderBy` is an ORDER BY expression the caller has already compiled, such as
 * `"name" ASC` from `orderByToSql`, and it is interpolated as it stands. It
 * must be the order the preview ran, because the engine sorts the whole
 * filtered table before the LIMIT: with another order, or with none, the same
 * `offset` and `maxRows` select other rows and the map would draw rows the
 * table does not list. An aborted `signal` rejects with an `AbortError`.
 *
 * Throws when the table has no geometry column (the error carries
 * `noticeReason`), when its CRS cannot be shown, or on a fetch or parse error.
 *
 * Geometries in a projected CRS are reprojected to lon/lat. Features that fall
 * outside the transform's usable domain are dropped and counted in
 * `droppedFeatures`, as in the GeoParquet loader.
 */
/**
 * The geometry column of a snapshot's schema, with everything that puts its
 * shapes in lon/lat: `{ name, crs, crsDefinition, transform, guard }`.
 *
 * Null when the schema declares no geometry column at all. That is a fact about
 * the table and not a failure, so the caller decides what it means: the map
 * cannot draw such a table, and a working copy of it answers every attribute
 * question and no spatial one.
 *
 * Throws when the column names a CRS the browser cannot build a transform for.
 * The error carries `noticeReason`, because the geometries would otherwise land
 * near 0/0 and a shape in the wrong place is worse than no shape.
 */
async function openGeometry(metadata, schema, preferredColumn, signal) {
  const geometries = geometryColumns(schema);
  const column = geometries.find(c => c.name === preferredColumn) ?? geometries[0];
  if (!column) {return null;}

  // OGC:CRS84 and EPSG:4326 are lon/lat already. Any other CRS is reprojected
  // when proj4 can resolve its authority code. Otherwise the geometries would
  // land near 0/0, so refusing is the right answer.
  const crs = column.crs === 'CRS84' ? 'OGC:CRS84' : column.crs;
  // A `projjson:<property>` CRS carries its definition in a table property, so
  // the definition is already here. Any other CRS names only an authority code.
  // proj4 knows a few codes, and the definition of any other EPSG code loads
  // before the CRS counts as unsupported.
  const crsDefinition = projjsonDefinition(metadata, crs);
  if (!MAP_RENDERABLE_CRS.includes(crs) && !crsDefinition) {
    await ensureCrsDefinition(crs);
    if (signal?.aborted) {throw abortError();}
  }
  const transform = MAP_RENDERABLE_CRS.includes(crs) ? null : createLonLatTransform(crs, crsDefinition);
  if (!MAP_RENDERABLE_CRS.includes(crs) && !transform) {
    // Two cases get their own notice. A column with no CRS cannot go on a map
    // at all, and asking for an `EPSG:` spelling of it would make no sense. A
    // column with another `srid:` code can have one, so the notice names it.
    const recommend = epsgSpellingFor(crs);
    let noticeReason;
    if (isUnreferencedCrs(crs)) {
      noticeReason = VECTOR_NOTICE_CRS_NONE;
    } else if (recommend) {
      noticeReason = VECTOR_NOTICE_CRS_SRID;
    }
    throw Object.assign(new Error(`Iceberg CRS ${crs} is not supported for map display`), {
      noticeReason,
      crs,
      recommend,
    });
  }
  return {
    name: column.name,
    crs,
    crsDefinition,
    transform,
    guard: transform ? createDomainGuard(crs, crsDefinition) : null,
  };
}

export async function loadGeoJsonFromIceberg(url, {
  signal,
  fields = [],
  geometryColumn: preferredColumn,
  snapshotId,
  maxRows = MAX_ICEBERG_MAP_ROWS,
  offset = 0,
  where = '',
  orderBy = '',
} = {}) {
  const { tableUrl, resolver, metadata } = await openTable(url, signal);
  const snapshot = pinnedSnapshot(metadata, snapshotId);
  // The columns of the snapshot that is read, which may not be the current ones.
  const schema = schemaForSnapshot(metadata, snapshot);
  const geometry = await openGeometry(metadata, schema, preferredColumn, signal);
  if (!geometry) {
    throw Object.assign(new Error('Iceberg table has no geometry column'), {
      noticeReason: VECTOR_NOTICE_NO_GEOMETRY,
    });
  }
  const { crs, transform, guard } = geometry;

  const known = new Set((schema.fields ?? []).map(f => f.name));
  const requested = fields.filter(name => name !== geometry.name);
  const attributeColumns = requested.filter(name => known.has(name));
  const absentColumns = requested.filter(name => !known.has(name));

  const source = await icebergDataSource({ tableUrl, metadata, snapshotId: snapshot, resolver });
  // There is no filter on the geometry: the rows must be the same rows the
  // preview table shows for this page. The order is the preview's too, because
  // the engine sorts before the LIMIT and so the order picks the rows.
  const query = `SELECT ${[geometry.name, ...attributeColumns].map(quote).join(', ')} `
    + `FROM t${whereClause(where)}${orderClause(orderBy)} LIMIT ${maxRows} OFFSET ${offset}`;
  const result = await icebergQuery({ tables: { t: source }, query, resolver, signal });

  const features = [];
  const delivered = new Set();
  let droppedFeatures = 0;
  let geometryBytes = 0;
  let rowsRead = 0;
  let lastYield = Date.now();

  for await (const batch of streamRowBatches(result, { batchRows: 1024 })) {
    if (signal?.aborted) {throw abortError();}
    for (const row of batch) {
      // The query holds the read to one page. Never go past it, whatever it yields.
      if (rowsRead >= maxRows) {break;}
      rowsRead++;
      // Reprojection is a per-position proj4 call. Hand the event loop back
      // periodically so the page stays responsive and an abort can interrupt.
      if (transform && Date.now() - lastYield >= REPROJECT_YIELD_MS) {
        // eslint-disable-next-line no-await-in-loop -- yielding to the event loop is the point
        await new Promise(resolve => { setTimeout(resolve, 0); });
        if (signal?.aborted) {throw abortError();}
        lastYield = Date.now();
      }
      const raw = row[geometry.name];
      if (raw === null || raw === undefined) {continue;}
      if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
        throw new Error('Iceberg geometry column was not decoded');
      }
      const shape = transform ? reprojectGeometry(raw, transform, guard) : raw;
      if (shape === null) {
        droppedFeatures++;
        continue;
      }
      const properties = {};
      for (const name of attributeColumns) {
        const value = toStyleValue(row[name]);
        if (value !== undefined) {
          properties[name] = value;
          delivered.add(name);
        }
      }
      // The row's position in the table under this filter and order, which is
      // how the preview knows a row too. MapLibre needs a feature id for
      // `setFeatureState`, so this is also what links a row to its shape.
      geometryBytes += geometryByteSize(shape);
      features.push({ type: 'Feature', id: offset + rowsRead - 1, geometry: shape, properties });
    }
    if (rowsRead >= maxRows) {break;}
  }

  integersAsStyleValues(features, attributeColumns);

  const unusableColumns = features.length > 0
    ? attributeColumns.filter(name => !delivered.has(name))
    : [];

  return {
    exceeded: false,
    featureCollection: { type: 'FeatureCollection', features },
    totalRows: totalRecords(metadata, snapshot).rows,
    missingFields: [...absentColumns, ...unusableColumns].sort(),
    reprojectedFrom: transform ? crs : null,
    droppedFeatures,
    // What the shapes of this page cost the browser, measured rather than
    // declared. The preview reads it back to decide whether the set may grow
    // (see MAX_GEOMETRY_BYTES).
    geometryBytes,
  };
}

// The bounding box of a GeoJSON geometry in the geometry's own CRS, or null for
// an empty one. A GeometryCollection merges the boxes of its members.
export function geometryBbox(geometry) {
  if (!geometry) {return null;}
  if (Array.isArray(geometry.geometries)) {
    return geometry.geometries.reduce((box, member) => {
      const next = geometryBbox(member);
      if (!next) {return box;}
      return box
        ? [Math.min(box[0], next[0]), Math.min(box[1], next[1]), Math.max(box[2], next[2]), Math.max(box[3], next[3])]
        : next;
    }, null);
  }
  if (!Array.isArray(geometry.coordinates)) {return null;}
  let xmin = Infinity;
  let ymin = Infinity;
  let xmax = -Infinity;
  let ymax = -Infinity;
  const visit = (coords) => {
    if (typeof coords[0] === 'number') {
      xmin = Math.min(xmin, coords[0]);
      xmax = Math.max(xmax, coords[0]);
      ymin = Math.min(ymin, coords[1]);
      ymax = Math.max(ymax, coords[1]);
      return;
    }
    for (const part of coords) {visit(part);}
  };
  visit(geometry.coordinates);
  return xmin === Infinity ? null : [xmin, ymin, xmax, ymax];
}

// A table cell holds a scalar the table can print. A Date becomes an ISO
// string, because the table would print a Date as a quoted JSON string. A
// geometry in a column other than the primary one becomes its type name,
// because its coordinates would fill the cell.
function toCell(value, isGeometry) {
  if (value instanceof Date) {return value.toISOString();}
  if (isGeometry) {return value?.type ?? null;}
  return value ?? null;
}

/**
 * Load the first rows of an Iceberg table for the table preview.
 *
 * Returns the shape ParquetTable takes: `columns` and `rows`, where each row is
 * an array in column order. The primary geometry column is left out of `rows`.
 * Its bounding boxes come back in `bboxes`, one per row and null where the
 * geometry is null, so the preview can zoom the map to a row. `crs` names the
 * CRS of those boxes. `totalRows` is the table's live row count from the
 * snapshot summary (see `liveRowCount`), or the loaded count when the summary
 * has none, or when a position delete count is not known to be exact.
 *
 * Reads `maxRows` rows in table order, starting after the first `offset` rows,
 * so a caller can page through the whole table. Without `orderBy` the order is
 * stable for one metadata file, because the scan walks the data files in
 * manifest order. `orderBy` is an ORDER BY expression the caller has already
 * compiled, such as `"name" ASC` from `orderByToSql`; it is interpolated as it
 * stands. The engine then sorts the whole filtered table before the LIMIT, so
 * paging stays stable across pages in the reader's own order. Page one
 * (`offset` 0) holds the same rows that
 * `loadGeoJsonFromIceberg` reads for the map. `fields` lists every column of the
 * table in schema order, the geometry column included, with its type, for the
 * query tab. `totalKnown` says whether `totalRows` is exact. It is false
 * without a summary, and false when the snapshot has equality deletes, because
 * the summary cannot say how many rows those removed; `totalRows` is then only
 * the rows seen so far, `offset` plus the page. `where` is a SQL condition that
 * filters the rows. The snapshot summary counts the whole table, so a filtered
 * read never reports a known total. `snapshotId` reads the table as it was at
 * that snapshot (time travel), and the total comes from that snapshot's
 * summary. An id the table does not have is ignored, and the read uses the
 * current snapshot. An aborted `signal` rejects with an `AbortError`.
 */
export async function loadIcebergRows(url, {
  signal,
  geometryColumn: preferredColumn,
  snapshotId,
  maxRows = MAX_ICEBERG_PREVIEW_ROWS,
  offset = 0,
  where = '',
  orderBy = '',
} = {}) {
  const { tableUrl, resolver, metadata } = await openTable(url, signal);
  const snapshot = pinnedSnapshot(metadata, snapshotId);
  const schema = schemaForSnapshot(metadata, snapshot);
  const geometries = geometryColumns(schema);
  const primary = geometries.find(c => c.name === preferredColumn) ?? geometries[0] ?? null;
  const otherGeometries = new Set(geometries.filter(c => c !== primary).map(c => c.name));
  const names = (schema.fields ?? []).map(f => f.name);
  const columns = names.filter(name => name !== primary?.name);

  const source = await icebergDataSource({ tableUrl, metadata, snapshotId: snapshot, resolver });
  const query = `SELECT ${names.map(quote).join(', ')} FROM t${whereClause(where)}${orderClause(orderBy)}`
    + ` LIMIT ${maxRows} OFFSET ${offset}`;
  const result = await icebergQuery({ tables: { t: source }, query, resolver, signal });

  const rows = [];
  const bboxes = [];
  for await (const batch of streamRowBatches(result, { batchRows: 1024 })) {
    if (signal?.aborted) {throw abortError();}
    for (const row of batch) {
      if (rows.length >= maxRows) {break;}
      rows.push(columns.map(name => toCell(row[name], otherGeometries.has(name))));
      bboxes.push(primary ? geometryBbox(row[primary.name]) : null);
    }
    if (rows.length >= maxRows) {break;}
  }

  const { rows: total, known: totalKnown } = whereClause(where)
    ? { rows: null, known: false }
    : totalRecords(metadata, snapshot);
  return {
    columns,
    rows,
    fields: schemaFields(schema),
    offset,
    loadedRows: rows.length,
    totalRows: total ?? offset + rows.length,
    totalKnown,
    geometryColumn: primary?.name ?? null,
    bboxes,
    // A type without a CRS means OGC:CRS84, which the map takes as lon/lat.
    crs: primary ? primary.crs ?? 'EPSG:4326' : null,
    // The PROJJSON of a `projjson:<property>` CRS, so the preview can zoom to a
    // row. Null for any other CRS, where the code alone is enough.
    crsDefinition: primary ? projjsonDefinition(metadata, primary.crs) : null,
  };
}

/**
 * Roughly what one decoded value costs the browser, in bytes.
 *
 * The budget a working copy is held to counts every column it fetches, and an
 * Iceberg table states no decoded size anywhere, so the size is measured as the
 * rows arrive. The figures are the shape of a value in a JavaScript engine: two
 * bytes a character of text plus a header, eight for a number, a bigint or a
 * moment in time. They are approximate on purpose. What they have to be is
 * honest about the order of magnitude, so a wide table of text is not priced
 * like a narrow table of integers.
 */
function valueByteSize(value) {
  if (value === null || value === undefined) {return 0;}
  switch (typeof value) {
    case 'string': return 2 * value.length + 8;
    case 'number': case 'bigint': return 8;
    case 'boolean': return 4;
    default: break;
  }
  if (value instanceof Date) {return 8;}
  if (value instanceof Uint8Array) {return value.byteLength;}
  return 32;
}

/**
 * How much larger a data file is once the browser holds it decoded.
 *
 * A snapshot summary states `total-files-size-in-bytes`, which is the
 * compressed size on object storage. The budget bounds what the browser holds,
 * which is larger. Three is a round number and not a measurement: it decides
 * only which copy a preview opens with, and the read itself enforces the real
 * bound by counting the bytes it decodes. An estimate that is low therefore
 * costs a reader nothing worse than a copy that stops at its budget and says
 * so.
 */
export const ICEBERG_DECODE_FACTOR = 3;

/**
 * What a working copy of one snapshot would cost: `{ rows, bytes, totalBytes,
 * seconds, slow, bound }`, or null when the summary cannot say.
 *
 * Pure and synchronous, over the summary figures `summarizeSnapshots` already
 * read from `metadata.json`. The update dialog recomputes it on every keystroke,
 * so it must never touch the network.
 *
 * `bound` is 'exact' for the whole snapshot and 'upper' for a read that is
 * narrowed, by a definition or by a row target. A summary counts the table and
 * says nothing about where its rows are, so a copy of one area of it costs no
 * more than this and usually far less. Saying "about" of such a figure would be
 * a number the reader could not trust; saying "at most" is one they can.
 *
 * What the summary cannot price it does not price. A figure the writer left out,
 * and a size of nothing stated for a table that holds rows, both answer null:
 * "at most 0 B" reads as a copy that costs nothing, which is the one thing it
 * cannot be.
 *
 * What it can respect, it respects. A row target bounds the read — the query
 * carries it as a LIMIT — so the rows are that target and the bytes are the
 * share of the table those rows are.
 *
 * @param snapshot `{ rows, bytes }` from `summarizeSnapshots`.
 * @param definition The proposed definition. See `createCopyDefinition`.
 * @param options.targetRows Rows the read would stop at, or null for the whole
 *   definition, which is the "everything anyway" figure.
 */
export function estimateIcebergCopy(snapshot, definition = null, { targetRows = null } = {}) {
  // `summarizeSnapshots` reports null for a figure the writer left out, and
  // `Number(null)` is 0. Without this a table whose summary states no size
  // would be priced at nothing, and the dialog would offer "at most 0 B" for a
  // copy whose size it cannot know.
  if (snapshot?.rows == null || snapshot?.bytes == null) {return null;}
  const total = Number(snapshot.rows);
  const stated = Number(snapshot.bytes);
  if (!Number.isFinite(total) || total < 0 || !Number.isFinite(stated) || stated < 0) {return null;}
  // A table that holds rows and states a size of nothing has a summary that
  // cannot price it, exactly as one that states no size at all.
  if (stated === 0 && total > 0) {return null;}
  const limit = Number(targetRows) > 0 ? Math.min(Number(targetRows), total) : total;
  const share = total > 0 ? limit / total : 1;
  const bytes = stated * share;
  const read = estimateRead({ bytes, partitions: 1 });
  const narrowed = !definitionIsEmpty(definition ?? createCopyDefinition()) || limit < total;
  return {
    rows: limit,
    bytes,
    totalBytes: bytes * ICEBERG_DECODE_FACTOR,
    seconds: read.seconds,
    slow: read.slow,
    bound: narrowed ? 'upper' : 'exact',
  };
}

/**
 * Read a working copy of an Iceberg table: the rows a reader holds locally, and
 * the only network action the preview takes.
 *
 * Every question asked of the copy afterwards — a typed filter, an extent chip
 * that follows the map, a sort, a count — is arithmetic over the arrays this
 * returns. See utils/workingCopy.js for the model.
 *
 * @param url The table's `metadata.json`.
 * @param options.definition What the copy is to hold. See
 *   `createCopyDefinition`. Its geometry is in lon/lat and is reprojected into
 *   the column's own units on its way into the SQL.
 * @param options.geometryColumn The column the collection names as its primary
 *   geometry, or undefined for the first geometry column of the schema.
 * @param options.snapshotId Read the table as it was at that snapshot. An id
 *   the table does not have is ignored.
 * @param options.budget Decoded bytes the copy may hold, over every column.
 * @param options.maxRows Hard row ceiling, for the table and the sort.
 * @param options.targetRows Rows the read aims for, for a labelled sample.
 * @param options.startCursor Where to take up a read that stopped, as
 *   `icebergReadCursor` names it. The copy that comes back holds the rows
 *   **after** that point and nothing before it, so a caller that wants a longer
 *   copy appends rather than replaces. Its `snapshotId` pins the read, so the
 *   two reads see one set of rows whatever was committed between them.
 * @param options.waitToContinue An async gate the read awaits between row
 *   batches. It is how a caller pauses a read without losing it: resolve to
 *   carry on, and abort the signal to end it. The signal is re-checked the
 *   moment the gate resolves, so an abort during a pause wins over the batch
 *   that was about to be decoded.
 * @param options.onProgress Called with `{ bytes, rows, cursor }` after each
 *   batch. `cursor` is where a read would resume given exactly the rows
 *   reported so far, which is what lets a caller stop a read and keep both the
 *   rows and the place.
 * @param options.onBatch Called with `{ rows, refs, geometries }` after each
 *   batch: the rows of that batch alone, in the shape `createWorkingCopy`
 *   takes. A caller with nothing on screen yet builds a copy from the batches
 *   as they land, so a long read fills the table instead of spinning over an
 *   empty one. The arrays belong to the caller, which may keep them.
 * @returns `{ copy, geoInfo, fields, droppedFeatures }`. `copy` is a working
 *   copy as `createWorkingCopy` builds it, with every geometry in lon/lat,
 *   carrying `cursor`: where a later read would take over, or null once the
 *   definition is exhausted. `geoInfo` is `{ geometryColumn, crs,
 *   crsDefinition }`, which the caller needs to compile a shape of its own.
 *
 * A table with no geometry column yields a copy all the same: its geometries
 * are all null, so every spatial test answers nothing, and `provenance.reason`
 * is GEOMETRY_NONE. Attribute filtering over such a table is exactly as instant
 * as over any other, which is the honest shape of a table with no shapes in it.
 */
export async function fetchIcebergWorkingCopy(url, {
  signal,
  definition = null,
  geometryColumn: preferredColumn,
  snapshotId,
  budget = WORKING_COPY_BYTES,
  maxRows = WORKING_COPY_MAX_ROWS,
  targetRows = null,
  startCursor = null,
  waitToContinue = null,
  onProgress = null,
  onBatch = null,
} = {}) {
  const { tableUrl, resolver, metadata } = await openTable(url, signal);
  // A resumed read is pinned to the snapshot its cursor was read at, whatever
  // the caller asked for: an OFFSET into a different set of rows would skip some
  // and repeat others.
  const from = startCursor ? icebergReadCursor(startCursor.rowOffset, startCursor.snapshotId) : null;
  const snapshot = pinnedSnapshot(metadata, from?.snapshotId ?? snapshotId);
  const schema = schemaForSnapshot(metadata, snapshot);
  const geometry = await openGeometry(metadata, schema, preferredColumn, signal);
  const geoInfo = {
    geometryColumn: geometry?.name ?? null,
    crs: geometry?.crs ?? null,
    crsDefinition: geometry?.crsDefinition ?? null,
  };
  const copyDefinition = definition ?? createCopyDefinition();

  // The copy's own geometry reaches the SQL in the column's own units. A reader
  // draws in lon/lat, and a lon/lat ring over a column of eastings matches no
  // row at all, so the shape is reprojected before it compiles.
  const shaped = projectConditions(
    definitionConditions(copyDefinition, geoInfo.geometryColumn), geoInfo,
  );
  if (!shaped.ok) {
    throw Object.assign(new Error(`Iceberg area does not fit ${geoInfo.crs ?? 'the table CRS'}`), {
      shapeReason: shaped.reason,
      crs: geoInfo.crs,
    });
  }
  const where = conditionsToSql(shaped.conditions);

  const names = (schema.fields ?? []).map(f => f.name);
  const columns = names.filter(name => name !== geoInfo.geometryColumn);
  const otherGeometries = new Set(
    geometryColumns(schema).map(c => c.name).filter(name => name !== geoInfo.geometryColumn),
  );
  const limit = Math.max(0, Math.min(Number(maxRows) || 0, targetRows ?? maxRows));
  // Rows of this definition an earlier read already holds. The resumed read is
  // bounded by its own limit, so "Get more" reads another budget's worth rather
  // than re-reading everything up to a larger one.
  const skip = from?.rowOffset ?? 0;
  // The snapshot these rows came from, which a cursor has to carry. `snapshot`
  // is undefined for the table's current snapshot, and the current snapshot of
  // a table that is committed to is not the same rows tomorrow.
  const readAt = String(snapshot ?? metadata['current-snapshot-id'] ?? '');

  const source = await icebergDataSource({ tableUrl, metadata, snapshotId: snapshot, resolver });
  // One row past the limit, which is how the copy knows whether it holds every
  // row of its own definition. The engine answers a LIMIT and says nothing
  // about what it left behind, and a copy that cannot tell a complete answer
  // from a truncated one cannot be honest about either.
  //
  // OFFSET is the resume. The engine pushes it into the Parquet seek when no
  // predicate matched, so an unfiltered resume skips the rows already held
  // without reading their bytes; with a predicate it re-scans them and discards
  // them, which the table's own read cache makes cheap for a resume that
  // follows soon after. Either way the rows that come back are exactly the ones
  // the earlier read would have gone on to.
  const query = `SELECT ${names.map(quote).join(', ')} FROM t${whereClause(where)}`
    + ` LIMIT ${limit + 1}${skip > 0 ? ` OFFSET ${skip}` : ''}`;
  const result = await icebergQuery({ tables: { t: source }, query, resolver, signal });

  const rows = [];
  const geometries = [];
  let geometryBytes = 0;
  let totalBytes = 0;
  let byteLimited = false;
  let rowLimited = false;
  let droppedFeatures = 0;
  let lastYield = Date.now();

  for await (const batch of streamRowBatches(result, { batchRows: 1024 })) {
    if (signal?.aborted) {throw abortError();}
    // The pause, held between batches. A batch is the natural unit of this
    // read: it is the most the engine hands over at once, so holding here costs
    // nothing already paid for and the rows in hand stay in hand. The abort
    // check that follows is what lets a reader stop a paused read rather than
    // resume it.
    if (waitToContinue) {
      await waitToContinue();
      if (signal?.aborted) {throw abortError();}
    }
    // Where this batch starts in the copy, so the rows it adds can be handed
    // over on their own. A slice and never a spread: a batch is a thousand
    // rows here, and a caller that spread one into a call would pass one
    // argument per row.
    const batchStart = rows.length;
    for (const row of batch) {
      if (rows.length >= limit) {rowLimited = true; break;}
      if (totalBytes >= budget) {byteLimited = true; break;}
      const raw = geoInfo.geometryColumn ? row[geoInfo.geometryColumn] ?? null : null;
      if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
        throw new Error('Iceberg geometry column was not decoded');
      }
      // Reprojection is a per-position proj4 call. Hand the event loop back
      // periodically so the page stays responsive and an abort can interrupt.
      if (geometry?.transform && Date.now() - lastYield >= REPROJECT_YIELD_MS) {
        // eslint-disable-next-line no-await-in-loop -- yielding to the event loop is the point
        await new Promise(resolve => { setTimeout(resolve, 0); });
        if (signal?.aborted) {throw abortError();}
        lastYield = Date.now();
      }
      let shape = null;
      if (raw) {
        shape = geometry.transform ? reprojectGeometry(raw, geometry.transform, geometry.guard) : raw;
        // Outside the ground the transform covers. The row stays, with no
        // shape: it is a row of the table, and dropping it would make the
        // table disagree with the count beside it.
        if (shape === null) {droppedFeatures++;}
      }
      const held = {};
      let rowBytes = 0;
      for (const name of columns) {
        // A geometry in a column other than the primary one becomes its type
        // name. Its coordinates would fill a cell, and a reader filters on what
        // they can see.
        const value = otherGeometries.has(name)
          ? row[name]?.type ?? null
          : row[name] ?? null;
        held[name] = value;
        rowBytes += valueByteSize(value);
      }
      const shapeBytes = geometryByteSize(shape);
      geometryBytes += shapeBytes;
      totalBytes += rowBytes + shapeBytes;
      rows.push(held);
      geometries.push(shape);
    }
    onProgress?.({
      bytes: totalBytes,
      rows: rows.length,
      // Where a read starting now would carry on. Reported with the batch it
      // belongs to, so the rows a caller has and the place they end can never
      // describe different reads.
      cursor: icebergReadCursor(skip + rows.length, readAt),
    });
    if (onBatch && rows.length > batchStart) {
      onBatch({
        rows: rows.slice(batchStart),
        refs: rows.slice(batchStart).map((_, at) => ({ file: url, index: skip + batchStart + at })),
        geometries: geometries.slice(batchStart),
      });
    }
    if (rowLimited || byteLimited) {break;}
  }

  const complete = !rowLimited && !byteLimited;
  const whole = definitionIsEmpty(copyDefinition);
  // The snapshot's own stated count is the better total for a copy no filter
  // narrows: the read reports what it matched, which is what it read.
  const stated = whole ? totalRecords(metadata, snapshot) : { rows: null, known: false };
  // A geometry bounds the copy, so the copy is that area whether or not the
  // budget cut it short. Without one there is nothing to show and nothing to
  // promise, so a short read is a sample and says so.
  let scope = SCOPE_SAMPLE;
  if (copyDefinition.geometry) {scope = SCOPE_SUBSET;}
  else if (complete) {scope = whole ? SCOPE_ENTIRE : SCOPE_SUBSET;}

  return {
    copy: {
      ...createWorkingCopy({
        definition: copyDefinition,
        rows,
        columns,
        // The table is the file, and a row's identity in it is its position
        // under this definition. There are no partitions to tell apart. A
        // resumed read counts from where the earlier one stopped, so a grown
        // copy names each row once.
        refs: rows.map((_, index) => ({ file: url, index: skip + index })),
        geometries,
        // The table's own schema, so a sort over the copy follows the same rules
        // the engine follows over the table. See `compareValues`.
        fields: schemaFields(schema),
        provenance: createProvenance({
          complete,
          scope,
          geometryBytes,
          totalBytes,
          rowCount: rows.length,
          totalRows: stated.rows ?? rows.length,
          totalRowsExact: stated.rows === null ? complete : stated.known,
          partitionsScanned: 1,
          byteLimited,
          rowLimited,
          reason: geometry ? null : GEOMETRY_NONE,
        }),
      }),
      // Beside the copy rather than inside its provenance: the provenance says
      // what the rows are, and this says where the next ones would come from.
      // Null once the read ran out of rows before it ran out of budget, because
      // then there are no next ones.
      cursor: complete ? null : icebergReadCursor(skip + rows.length, readAt),
    },
    geoInfo,
    fields: schemaFields(schema),
    droppedFeatures,
  };
}

/**
 * Count the rows of an Iceberg table that a condition matches.
 *
 * Returns `{ count, exact }`. `exact` says whether the count is the real one:
 * a count the engine computed always is, and a count read from the snapshot
 * summary is only when the summary can account for every deleted row (see
 * `liveRowCount`).
 *
 * Without a `where` the count comes from the snapshot summary and no query
 * runs, so the whole call is one small metadata read. `count` is then null when
 * the writer left `total-records` out, and `exact` is false.
 *
 * With a `where` the engine counts, through the same data source the row read
 * uses. icebird's COUNT(*) has a fast path that prunes whole manifests, so a
 * filtered count over a large table need not scan every data file.
 *
 * `snapshotId` counts the table as it was at that snapshot (time travel), like
 * `loadIcebergRows`. An aborted `signal` rejects with an `AbortError`.
 */
export async function countIcebergRows(url, { signal, snapshotId, where = '' } = {}) {
  const { tableUrl, resolver, metadata } = await openTable(url, signal);
  const snapshot = pinnedSnapshot(metadata, snapshotId);

  const condition = whereClause(where);
  if (!condition) {
    const { rows, known } = totalRecords(metadata, snapshot);
    return { count: rows, exact: known };
  }

  const source = await icebergDataSource({ tableUrl, metadata, snapshotId: snapshot, resolver });
  const query = `SELECT COUNT(*) AS n FROM t${condition}`;
  const result = await icebergQuery({ tables: { t: source }, query, resolver, signal });

  for await (const batch of streamRowBatches(result, { batchRows: 1 })) {
    if (signal?.aborted) {throw abortError();}
    const [row] = batch;
    if (!row) {continue;}
    // The engine may count in a 64-bit integer, which arrives as a BigInt.
    // `Number` takes either, and a row count fits a JavaScript number long
    // before it reaches the safe limit.
    return { count: Number(row.n), exact: true };
  }
  // An aggregate always yields a row, but a source that yields none has counted
  // nothing rather than failed.
  return { count: 0, exact: true };
}

/**
 * Find a metadata file for each snapshot, for a tool such as DuckDB that reads
 * the table from a metadata file. Returns a map from the snapshot id to
 * `{ url, exact }`.
 *
 * A commit writes a new metadata file. The `metadata-log` lists the earlier
 * files with the time each one was written. The file of a snapshot is the first
 * file written at or after the snapshot, and before the next snapshot. Then
 * `exact` is true, and the current snapshot of that file is this snapshot.
 *
 * A snapshot with no such file in the log gets `url`, the current metadata
 * file, and `exact` is false. That file lists every snapshot the table keeps,
 * so a tool can read it at the snapshot id. The log can be short because a
 * writer removes old files. A match on the current file is not exact for a
 * snapshot other than the current one. After a rollback, the current file
 * names an older snapshot.
 *
 * The log holds full locations, such as `s3://` URIs. An http(s) location is
 * used as it is. A location in the `metadata/` folder of the table `location`
 * keeps its file name, in the folder of `url`, so the link is one a browser and
 * DuckDB can fetch over HTTP. Any other location has no URL this function can
 * trust, so its snapshots fall back to the current file.
 */
export function snapshotMetadataFiles(metadata, url) {
  const folder = url.slice(0, url.lastIndexOf('/') + 1);
  const location = typeof metadata.location === 'string' ? metadata.location.replace(/\/+$/, '') : null;
  const logged = location ? `${location}/metadata/` : null;
  const fetchable = (file) => {
    if (/^https?:\/\//i.test(file)) {return file;}
    if (!logged || !file.startsWith(logged)) {return null;}
    const name = file.slice(logged.length);
    return name && !name.includes('/') ? folder + name : null;
  };
  const written = (metadata['metadata-log'] ?? [])
    .map(entry => ({ url: fetchable(String(entry['metadata-file'] ?? '')), ms: Number(entry['timestamp-ms']) }))
    .filter(entry => Number.isFinite(entry.ms));
  const updated = Number(metadata['last-updated-ms']);
  if (Number.isFinite(updated)) {written.push({ url, ms: updated, current: true });}
  written.sort((a, b) => a.ms - b.ms);

  const currentId = metadata['current-snapshot-id'] != null ? String(metadata['current-snapshot-id']) : null;
  const snapshots = (metadata.snapshots ?? [])
    .map(snapshot => ({ id: String(snapshot['snapshot-id']), ms: Number(snapshot['timestamp-ms']) }))
    .sort((a, b) => a.ms - b.ms);

  const files = new Map();
  snapshots.forEach((snapshot, index) => {
    if (snapshot.id === currentId) {
      files.set(snapshot.id, { url, exact: true });
      return;
    }
    const next = snapshots[index + 1]?.ms ?? Infinity;
    const file = Number.isFinite(snapshot.ms)
      ? written.find(entry => entry.ms >= snapshot.ms && entry.ms < next)
      : null;
    const exact = Boolean(file?.url) && !file.current;
    files.set(snapshot.id, exact ? { url: file.url, exact } : { url, exact: false });
  });
  return files;
}

// The tag names of each snapshot, from the `refs` of the table metadata. The
// key is the snapshot id as a string. A branch such as `main` is not a tag.
function snapshotTags(metadata) {
  const tags = new Map();
  const refs = metadata.refs && typeof metadata.refs === 'object' ? metadata.refs : {};
  for (const [name, ref] of Object.entries(refs)) {
    if (ref?.type !== 'tag' || ref['snapshot-id'] == null) {continue;}
    const id = String(ref['snapshot-id']);
    if (!tags.has(id)) {tags.set(id, []);}
    tags.get(id).push(name);
  }
  for (const names of tags.values()) {names.sort();}
  return tags;
}

/**
 * Summarize the snapshots in a table's metadata for the snapshots tab, newest
 * first. Everything comes from `metadata.json`, so no data file is read.
 *
 * `rows` is the live row count of the snapshot. A merge-on-read writer hides
 * rows with position deletes and leaves them in `total-records`, so the live
 * count is `total-records` minus `total-position-deletes`. An equality delete
 * hides rows by value, and the summary cannot say how many, so `total-records`
 * stands in for it there. `files` is `total-data-files`, and `bytes` is
 * `total-files-size-in-bytes`, the compressed size of those files on storage.
 * Each is null when the writer left the summary field out. `current` marks the table's current
 * snapshot. `fields` lists the columns of the table at that snapshot, because
 * a snapshot can have a schema other than the current one.
 *
 * `metadataUrl` is the URL of a metadata file for the snapshot, from
 * `snapshotMetadataFiles`. It is null when the caller gives no `url`.
 *
 * `tags` lists the names of the tags that point at the snapshot, in sort
 * order. A tag is a named reference in `refs` with the type `tag`.
 */
export function summarizeSnapshots(metadata, url = null) {
  const currentId = metadata['current-snapshot-id'] != null ? String(metadata['current-snapshot-id']) : null;
  const files = url ? snapshotMetadataFiles(metadata, url) : new Map();
  const tags = snapshotTags(metadata);
  const snapshots = (metadata.snapshots ?? []).map((snapshot) => {
    const { summary } = snapshot;
    const committed = Number(snapshot['timestamp-ms']);
    return {
      id: String(snapshot['snapshot-id']),
      timestamp: Number.isFinite(committed) ? new Date(committed) : null,
      operation: summary?.operation ?? null,
      // The live row count. A writer can report more position deletes than
      // records; `liveRowCount` clamps, so this never prints a negative count.
      rows: liveRowCount(summary).rows,
      files: summaryCount(summary, 'total-data-files'),
      // What the snapshot's data files occupy on storage, compressed, which is
      // the only size an Iceberg table states before anything reads it. The
      // preview prices a working copy from it (see `estimateIcebergCopy`).
      bytes: summaryCount(summary, 'total-files-size-in-bytes'),
      current: currentId !== null && String(snapshot['snapshot-id']) === currentId,
      // The columns of the table at this snapshot, for the query builder.
      fields: schemaFields(schemaForSnapshot(metadata, snapshot['snapshot-id'])),
      sequence: Number(snapshot['sequence-number']) || 0,
      metadataUrl: files.get(String(snapshot['snapshot-id']))?.url ?? null,
      metadataExact: files.get(String(snapshot['snapshot-id']))?.exact ?? false,
      tags: tags.get(String(snapshot['snapshot-id'])) ?? [],
    };
  });
  return snapshots.sort((a, b) =>
    (b.timestamp?.getTime() ?? 0) - (a.timestamp?.getTime() ?? 0) || b.sequence - a.sequence
  );
}

/**
 * Load a table's snapshots from its `metadata.json`. This reads one small file,
 * so the snapshots tab shows long before the data preview finishes. Returns
 * `{ snapshots, currentSnapshotId }`. An aborted `signal` rejects with an
 * `AbortError`.
 */
export async function loadIcebergSnapshots(url, { signal } = {}) {
  const { metadata } = await openTable(url, signal);
  return {
    snapshots: summarizeSnapshots(metadata, url),
    currentSnapshotId: metadata['current-snapshot-id'] != null ? String(metadata['current-snapshot-id']) : null,
  };
}
