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
};

const NULL_CHECKS = [OPERATORS.isNull, OPERATORS.notNull];
const ORDERED = [OPERATORS.eq, OPERATORS.ne, OPERATORS.gt, OPERATORS.gte, OPERATORS.lt, OPERATORS.lte, ...NULL_CHECKS];

export const OPERATORS_BY_KIND = {
  text: [OPERATORS.eq, OPERATORS.ne, OPERATORS.contains, OPERATORS.starts, ...NULL_CHECKS],
  number: ORDERED,
  date: ORDERED,
  boolean: [OPERATORS.eq, OPERATORS.ne, ...NULL_CHECKS],
};

// Reasons a condition is not valid. They are locale keys under `query.errors`.
export const QUERY_ERROR_NUMBER = 'invalidNumber';
export const QUERY_ERROR_DATE = 'invalidDate';

const NUMBER_TYPE = /^(?:int|integer|long|bigint|smallint|tinyint|float|double|number|decimal(?:\(.*\))?)$/;
const DATE_TYPE = /^(?:date|timestamp|timestamptz|timestamp_ns|timestamptz_ns)$/;
const TEXT_TYPE = /^(?:string|uuid)$/;

/**
 * The kind of a column from its type label, for both the Iceberg type names
 * (`long`, `decimal(9,2)`, `timestamptz`) and the labels the Parquet loader
 * writes. Returns `text`, `number`, `date` or `boolean`. A column the builder
 * cannot filter, such as a geometry, a struct or a list, has the kind `other`.
 */
export function columnKind(type) {
  const label = (typeof type === 'string' ? type : '').trim().toLowerCase();
  if (NUMBER_TYPE.test(label)) {return 'number';}
  if (DATE_TYPE.test(label)) {return 'date';}
  if (TEXT_TYPE.test(label)) {return 'text';}
  if (label === 'boolean') {return 'boolean';}
  return 'other';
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

function parseDate(value) {
  const time = Date.parse(String(value).trim());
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
  }
  return null;
}

function quoteIdentifier(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function quoteText(value) {
  return `'${String(value).replaceAll('\'', '\'\'')}'`;
}

function sqlValue({ kind, value }) {
  if (kind === 'number') {return String(parseNumber(value));}
  if (kind === 'boolean') {return String(value) === 'true' ? 'TRUE' : 'FALSE';}
  return quoteText(String(value).trim());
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
    default:
      return `${column} ${SQL_COMPARE[condition.op]} ${sqlValue(condition)}`;
  }
}

/**
 * The condition that follows WHERE, for the Iceberg SQL engine. An empty list
 * gives an empty string, which means no filter. Run `validateConditions` first.
 */
export function conditionsToSql(conditions) {
  return completeConditions(conditions).map(sqlCondition).join(' AND ');
}

function comparable(kind, value) {
  if (value === null || value === undefined) {return null;}
  // A 64-bit column reads as a BigInt, which does not compare equal to a Number.
  if (kind === 'number') {return Number(value);}
  if (kind === 'date') {return value instanceof Date ? value.getTime() : Date.parse(String(value));}
  return value;
}

function predicateFor(condition) {
  const { column, kind, op } = condition;
  if (op === OPERATORS.isNull) {return row => row[column] === null || row[column] === undefined;}
  if (op === OPERATORS.notNull) {return row => row[column] !== null && row[column] !== undefined;}

  if (op === OPERATORS.contains || op === OPERATORS.starts) {
    const needle = String(condition.value).toLowerCase();
    return (row) => {
      const cell = row[column];
      if (cell === null || cell === undefined) {return false;}
      const at = String(cell).toLowerCase().indexOf(needle);
      return op === OPERATORS.contains ? at >= 0 : at === 0;
    };
  }

  let target;
  if (kind === 'number') {target = parseNumber(condition.value);}
  else if (kind === 'date') {target = parseDate(condition.value);}
  else if (kind === 'boolean') {target = String(condition.value) === 'true';}
  else {target = String(condition.value).trim();}

  return (row) => {
    const cell = comparable(kind, row[column]);
    // As in SQL, a null matches no comparison.
    if (cell === null || Number.isNaN(cell)) {return false;}
    switch (op) {
      case OPERATORS.eq: return cell === target;
      case OPERATORS.ne: return cell !== target;
      case OPERATORS.gt: return cell > target;
      case OPERATORS.gte: return cell >= target;
      case OPERATORS.lt: return cell < target;
      case OPERATORS.lte: return cell <= target;
      default: return true;
    }
  };
}

/**
 * A function that tells whether a row object matches all the conditions, for
 * the GeoParquet loader, which reads the rows and filters them in the browser.
 * It follows the same rules as the SQL: a null matches only `is empty`, and a
 * text match ignores case. Run `validateConditions` first.
 */
export function conditionsToPredicate(conditions) {
  const predicates = completeConditions(conditions).map(predicateFor);
  return row => predicates.every(predicate => predicate(row));
}

// The columns the conditions read.
export function conditionColumns(conditions) {
  return [...new Set(completeConditions(conditions).map(condition => condition.column))];
}

// One string for a list of conditions, so a cache can tell two queries apart.
export function conditionsKey(conditions) {
  return JSON.stringify(completeConditions(conditions).map(({ column, op, value }) => [column, op, value ?? '']));
}
