// A simple query: a list of conditions that all must hold. The Iceberg and the
// GeoParquet viewers share this model, so the reader sees one query builder for
// both formats. This module has no dependencies, so the map layer and the
// loaders can import it without pulling in icebird or hyparquet.
//
// A condition is `{ column, kind, op, value }`. `kind` is the column kind from
// `columnKind`, and the viewer stores it in the condition so the loaders do not
// need the schema to read the value.

// The operators a reader can pick. The labels are locale keys under
// `query.operators`.
export const OPERATORS = {
  eq: 'eq',
  ne: 'ne',
  gt: 'gt',
  gte: 'gte',
  lt: 'lt',
  lte: 'lte',
  contains: 'contains',
  starts: 'starts',
  isNull: 'isNull',
  notNull: 'notNull',
  intersects: 'intersects',
  within: 'within',
  geoContains: 'geoContains',
};

const NULL_CHECKS = [OPERATORS.isNull, OPERATORS.notNull];
const ORDERED = [OPERATORS.eq, OPERATORS.ne, OPERATORS.gt, OPERATORS.gte, OPERATORS.lt, OPERATORS.lte, ...NULL_CHECKS];

export const OPERATORS_BY_KIND = {
  text: [OPERATORS.eq, OPERATORS.ne, OPERATORS.contains, OPERATORS.starts, ...NULL_CHECKS],
  number: ORDERED,
  date: ORDERED,
  boolean: [OPERATORS.eq, OPERATORS.ne, ...NULL_CHECKS],
  // A box in lon/lat. See `parseBbox`.
  geometry: [OPERATORS.intersects, OPERATORS.within, OPERATORS.geoContains, ...NULL_CHECKS],
};

// Reasons a condition is not valid. They are locale keys under `query.errors`.
export const QUERY_ERROR_NUMBER = 'invalidNumber';
export const QUERY_ERROR_DATE = 'invalidDate';
export const QUERY_ERROR_BBOX = 'invalidBbox';

const NUMBER_TYPE = /^(?:int|integer|long|bigint|smallint|tinyint|float|double|number|decimal(?:\(.*\))?)$/;
const DATE_TYPE = /^(?:date|timestamp|timestamptz|timestamp_ns|timestamptz_ns)$/;
const TEXT_TYPE = /^(?:string|uuid)$/;
const GEOMETRY_TYPE = /^geometry(?:\((.*)\))?$/;
// The CRS values that mean lon/lat. The box the reader types is in lon/lat, so
// the builder offers a geometry column only when its coordinates are too. A
// column in another CRS would be compared with a box in other units.
//
// `SRID:4326` is absent on purpose. A bare `srid:` code does not say which
// authority defines it, and the Iceberg spec gives a reader no place to look it
// up. The map refuses such a column, so the builder must not offer a filter on
// it either. `sridGeometryColumns` names those columns for the warning.
const LON_LAT_CRS = ['', 'OGC:CRS84', 'CRS84', 'EPSG:4326'];

// `srid:0` says the geometry has no coordinate reference system, which the
// GeoParquet spec recommends for that case. The map cannot place such a column,
// but a box in the column's own numbers can still filter it, so the builder
// offers it. See `isUnreferencedCrs` in crs.js, which this mirrors. The check
// is repeated here because this module stays free of dependencies, and crs.js
// pulls in proj4.
const NO_CRS = /^SRID:0+$/i;

/**
 * The kind of a column from its type label, for both the Iceberg type names
 * (`long`, `decimal(9,2)`, `timestamptz`) and the labels the Parquet loader
 * writes. Returns `text`, `number`, `date`, `boolean`, or `geometry` for a
 * geometry column whose CRS is lon/lat. A column the builder cannot filter,
 * such as a geometry in another CRS, a geography, a struct or a list, has the
 * kind `other`.
 */
export function columnKind(type) {
  const label = (typeof type === 'string' ? type : '').trim().toLowerCase();
  if (NUMBER_TYPE.test(label)) {return 'number';}
  if (DATE_TYPE.test(label)) {return 'date';}
  if (TEXT_TYPE.test(label)) {return 'text';}
  if (label === 'boolean') {return 'boolean';}
  // A `geography` column is not offered. Its edges follow the sphere and the
  // engine measures on a plane.
  const geometry = label.match(GEOMETRY_TYPE);
  if (geometry) {
    const declared = (geometry[1] ?? '').trim().toUpperCase();
    if (LON_LAT_CRS.includes(declared) || NO_CRS.test(declared)) {return 'geometry';}
  }
  return 'other';
}

// The geometry columns whose type names its CRS with a bare `srid:` code, with
// the `EPSG:` spelling to recommend for each. The builder cannot filter these
// and the map cannot draw them, so the preview warns about them by name.
//
// `srid:0` is not one of them. It names no code to resolve, the builder does
// filter such a column, and `EPSG:0` does not exist.
export function sridGeometryColumns(fields) {
  const columns = [];
  for (const field of fields ?? []) {
    const label = (typeof field.type === 'string' ? field.type : '').trim();
    const match = label.match(/^(?:geometry|geography)\((?:\s*)(SRID:(\d+))/i);
    if (match && Number(match[2]) !== 0) {
      columns.push({ name: field.name, crs: match[1].toUpperCase(), recommend: `EPSG:${match[2]}` });
    }
  }
  return columns;
}

// The columns the builder offers: those it can filter, in schema order.
export function filterableColumns(fields) {
  return (fields ?? [])
    .map(field => ({ name: field.name, type: field.type, kind: columnKind(field.type) }))
    .filter(column => column.kind !== 'other');
}

export function needsValue(op) {
  return !NULL_CHECKS.includes(op);
}

// A condition the reader has finished. An incomplete row is a row in progress,
// and a run leaves it out.
export function isCompleteCondition(condition) {
  if (!condition?.column || !condition.op) {return false;}
  if (!needsValue(condition.op)) {return true;}
  return String(condition.value ?? '').trim() !== '';
}

export function completeConditions(conditions) {
  return (conditions ?? []).filter(isCompleteCondition);
}

function parseNumber(value) {
  const text = String(value).trim();
  const number = Number(text);
  return text !== '' && Number.isFinite(number) ? number : null;
}

/**
 * A box from text: `xmin, ymin, xmax, ymax` in lon/lat, split by commas or
 * spaces. Returns the four numbers or null when the text is not a box.
 */
export function parseBbox(value) {
  const parts = String(value).trim().split(/[\s,]+/);
  if (parts.length !== 4) {return null;}
  const box = parts.map(Number);
  if (!box.every(Number.isFinite)) {return null;}
  const [xmin, ymin, xmax, ymax] = box;
  return xmin <= xmax && ymin <= ymax ? box : null;
}

// The SQL engine compares a date column against text only when the text starts
// with `YYYY-MM-DD`. On anything else it throws "Cannot compare TIMESTAMP to
// string", and the reader sees that text in place of the localized
// `query.errors.invalidDate`. `Date.parse` alone is far more permissive than
// the engine, so it accepts `Jan 5 2024` and `2024/03/01` and lets them through
// to the throw. Require the engine's prefix, then a date the platform can parse.
// Both tests together accept every form the engine resolves to a timestamp,
// such as `2024-03-01`, `2024-03-01T10:30:00`, `2024-03-01 10:30:00` and an
// ISO string with a zone.
const ENGINE_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function parseDate(value) {
  const text = String(value).trim();
  if (!ENGINE_DATE_PREFIX.test(text)) {return null;}
  const time = Date.parse(text);
  return Number.isNaN(time) ? null : time;
}

/**
 * The first problem in the conditions, or null. The result is
 * `{ index, reason }` with a `QUERY_ERROR_*` reason, so the viewer can name the
 * row. The compilers below assume the conditions passed this check.
 */
export function validateConditions(conditions) {
  const list = completeConditions(conditions);
  for (let index = 0; index < list.length; index++) {
    const { kind, op, value } = list[index];
    if (!needsValue(op)) {continue;}
    if (kind === 'number' && parseNumber(value) === null) {
      return { index, reason: QUERY_ERROR_NUMBER };
    }
    if (kind === 'date' && parseDate(value) === null) {
      return { index, reason: QUERY_ERROR_DATE };
    }
    if (kind === 'geometry' && parseBbox(value) === null) {
      return { index, reason: QUERY_ERROR_BBOX };
    }
  }
  return null;
}

function quoteIdentifier(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function quoteText(value) {
  return `'${String(value).replaceAll('\'', '\'\'')}'`;
}

// A number as an SQL literal. An integer past the safe range of a JavaScript
// number gets the `n` suffix, so the engine reads it as a BigInt and keeps every
// digit. Without the suffix, 9007199254740993 would match 9007199254740992.
function numberLiteral(value) {
  const text = String(value).trim();
  if (/^-?\d+$/.test(text) && !Number.isSafeInteger(Number(text))) {
    return `${BigInt(text)}n`;
  }
  return String(parseNumber(value));
}

function sqlValue({ kind, value }) {
  if (kind === 'number') {return numberLiteral(value);}
  if (kind === 'boolean') {return String(value) === 'true' ? 'TRUE' : 'FALSE';}
  return quoteText(String(value).trim());
}

function envelope(value) {
  return `ST_MAKEENVELOPE(${parseBbox(value).join(', ')})`;
}

const SQL_COMPARE = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

function sqlCondition(condition) {
  const column = quoteIdentifier(condition.column);
  switch (condition.op) {
    case OPERATORS.isNull: return `${column} IS NULL`;
    case OPERATORS.notNull: return `${column} IS NOT NULL`;
    // STRPOS and not LIKE, so a % or an _ in the text matches itself.
    case OPERATORS.contains:
      return `STRPOS(LOWER(${column}), LOWER(${quoteText(condition.value)})) > 0`;
    case OPERATORS.starts:
      return `STRPOS(LOWER(${column}), LOWER(${quoteText(condition.value)})) = 1`;
    case OPERATORS.intersects: return `ST_INTERSECTS(${column}, ${envelope(condition.value)})`;
    case OPERATORS.within: return `ST_WITHIN(${column}, ${envelope(condition.value)})`;
    case OPERATORS.geoContains: return `ST_CONTAINS(${column}, ${envelope(condition.value)})`;
    default:
      return `${column} ${SQL_COMPARE[condition.op]} ${sqlValue(condition)}`;
  }
}

/**
 * The condition that follows WHERE. icebird runs it on an Iceberg table, and
 * the GeoParquet loader runs it with the same engine (squirreling) on the rows
 * it reads, so both formats answer a query the same way. An empty list gives an
 * empty string, which means no filter. Run `validateConditions` first.
 */
export function conditionsToSql(conditions) {
  return completeConditions(conditions).map(sqlCondition).join(' AND ');
}

// The columns the conditions read.
export function conditionColumns(conditions) {
  return [...new Set(completeConditions(conditions).map(condition => condition.column))];
}

// One string for a list of conditions, so a cache can tell two queries apart.
export function conditionsKey(conditions) {
  return JSON.stringify(completeConditions(conditions).map(({ column, op, value }) => [column, op, value ?? '']));
}
