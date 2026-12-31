// This app's filter chips, in the download library's own vocabulary.
//
// The chip bar (utils/queryBuilder.js) and `@cngeo/spec`'s `FilterSpec` describe
// the same idea — narrow a dataset by an area and by column values — in two
// different languages, and this module is the only translator between them.
// Everything here is pure: conditions in, plain JSON and one `Area` out.
//
// The one rule that shapes the whole module: **nothing is ever dropped
// quietly.** A chip the FilterSpec cannot carry comes back in `unexpressed`,
// and the caller shows it or refuses. A filter that silently did less than the
// chips say would hand the reader a file with rows they had filtered out, which
// is the one failure worth every extra branch below.
//
// Spatial wording, for the copy the dialog writes: `spatial.mode: 'intersects'`
// keeps every feature that INTERSECTS the area, shared boundaries included, and
// each such feature whole. `clip` is not implemented anywhere in the library
// (the engines advertise `['bbox', 'intersects']` and refuse the rest), so
// downstream copy must say "features intersecting the area" and never "clipped
// to the area".

import { buildArea, MAX_SYNC_SIMPLIFY_VERTICES } from '@cngeo/spec';

import {
  completeConditions,
  conditionGeometry,
  conditionType,
  conditionValueKind,
  needsValue,
  ringFromBbox,
  splitBbox,
  CONDITION_AREA,
  CONDITION_ATTRIBUTE,
  CONDITION_EXTENT,
  OPERATORS,
} from '../queryBuilder.js';

/** The spec version every filter this module builds declares. */
export const FILTER_SPEC = 'cng-filter/1.0';

/**
 * This app's operators against the spec's `Predicate.op` vocabulary.
 *
 * `contains` and `starts` are the app's case-insensitive substring tests, which
 * the SQL path compiles to STRPOS. The spec has no substring operator, so they
 * map to `ilike` over a pattern — see `likePattern` for what that costs.
 *
 * The three geometry operators a reader can put on a typed box
 * (`intersects`, `within`, `geoContains`) have **no** mapping: a FilterSpec
 * states one spatial test, through `area` and `spatial`, and cannot carry a
 * second one as a column predicate. They are reported, never translated.
 */
const PREDICATE_OPS = {
  [OPERATORS.eq]: '=',
  [OPERATORS.ne]: '!=',
  [OPERATORS.gt]: '>',
  [OPERATORS.gte]: '>=',
  [OPERATORS.lt]: '<',
  [OPERATORS.lte]: '<=',
  [OPERATORS.isNull]: 'is_null',
  [OPERATORS.notNull]: 'is_not_null',
  [OPERATORS.contains]: 'ilike',
  [OPERATORS.starts]: 'ilike',
};

/** An operator the FilterSpec has no predicate for. See `PREDICATE_OPS`. */
export const UNEXPRESSED_OPERATOR = 'operatorUnmapped';
/**
 * A `contains`/`starts` value holding a LIKE metacharacter. The predicate is
 * still emitted, and it matches more rows than the chip does.
 */
export const UNEXPRESSED_WILDCARD = 'likeWildcard';
/** An integer too large for a JSON number to hold exactly. */
export const UNEXPRESSED_PRECISION = 'numberPrecision';
/** An extent chip standing beside an area chip. The area wins. */
export const UNEXPRESSED_EXTENT = 'areaWins';
/**
 * A second area chip. A FilterSpec states one spatial test, and
 * `areaFromConditions` takes the first chip's shape, so every area past the
 * first is dropped — and a second chip usually *narrows* the first, which is
 * exactly the case where dropping it quietly hands back rows the reader
 * filtered out.
 */
export const UNEXPRESSED_SECOND_AREA = 'areaSecond';
/** A second extent chip, where the extent is the spatial test. Same reason. */
export const UNEXPRESSED_SECOND_EXTENT = 'extentSecond';

// A timestamp a reader typed with no zone, in either form
// `validateConditions` accepts. `timeOf` in utils/workingCopy.js reads one as
// UTC, because the SQL engine does, and so does this.
const ZONELESS_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

// An integer as a reader types one.
const TYPED_INTEGER = /^-?\d+$/;

// A box as the polygon geometry an Area is built from: the rectangle it is, or
// the two rectangles it is when it crosses the antimeridian. `ringFromBbox`
// alone refuses a crossing box (its west edge is east of its east edge), and a
// map panned past the dateline reports exactly such a box.
function geometryFromBbox(bbox) {
  const rings = splitBbox(bbox).map(part => ringFromBbox(part)).filter(Boolean);
  if (rings.length === 0) {return null;}
  if (rings.length === 1) {return { type: 'Polygon', coordinates: [rings[0]] };}
  return { type: 'MultiPolygon', coordinates: rings.map(ring => [ring]) };
}

/**
 * The `Area` a download should be filtered by, or null when the chips name no
 * area at all.
 *
 * The area comes from the **whole** geometry of the first enabled, complete
 * area chip — `conditionGeometry`, never `condition.ring`, which is the
 * exterior ring of the largest part and loses a boundary's islands. Without an
 * area chip, an enabled extent chip stands in, as the rectangle it is.
 *
 * @param conditions The chip bar's conditions, as utils/queryBuilder.js builds
 *   them. Disabled and half-finished chips are left out, exactly as every other
 *   reader of them leaves them out.
 * @param options.name What to call the area. The caller passes a localized
 *   label; this module holds no i18n.
 *
 * `maxSyncInputVertices` is passed because a boundary the place search returned
 * can carry tens of thousands of vertices, and `buildArea`'s simplification
 * search is O(m²) over them: Canada at ADM0 blocked the main thread for about
 * 24 seconds before this guard existed. Past the ceiling the Area degrades to
 * its boxes (`filterGeometry: null`) rather than freeze the page, which is the
 * same trade `@cngeo/geocoder-core`'s `select()` makes.
 */
export function areaFromConditions(conditions, { name = 'area' } = {}) {
  const applied = completeConditions(conditions);
  const areaChip = applied.find(condition => conditionType(condition) === CONDITION_AREA);
  const extentChip = applied.find(condition => conditionType(condition) === CONDITION_EXTENT);
  const geometry = areaChip
    ? conditionGeometry(areaChip)
    : geometryFromBbox(extentChip ? extentChip.bbox : null);
  if (!geometry) {return null;}
  return buildArea({
    name,
    geometry,
    // The reader drew or picked this shape in this session. 'draw' is the
    // provenance source for every shape that did not come from an upload.
    source: 'draw',
    features: [],
    // The chips carry the shape the reader sees, at full resolution; any
    // simplification happens inside `buildArea` and is reported there.
    geometryVariant: 'full',
    maxSyncInputVertices: MAX_SYNC_SIMPLIFY_VERTICES,
  });
}

// The LIKE pattern for a substring test, and whether the value made it lie.
//
// `likeToRegExp` in the library turns `%` into `.*` and `_` into `.` with no
// escape of its own, so a value holding either matches more than the chip's
// STRPOS does. The predicate is still emitted — it is the closest the
// vocabulary comes — and the caller is told through `UNEXPRESSED_WILDCARD`.
function likePattern(op, text) {
  const body = op === OPERATORS.starts ? `${text}%` : `%${text}%`;
  return { pattern: body, wildcard: /[%_]/.test(text) };
}

// The value a predicate compares against, as plain JSON.
//
// Dates become epoch milliseconds and not the text the reader typed. The
// library's `compareScalar` turns a Date row into `getTime()` and then compares
// it with `<`, and a number against a string there is NaN both ways, which it
// reads as "equal": an `=` on a date column would have matched every row. A
// number compares correctly against a Date, a bigint and a number alike, which
// is what a timestamp column decodes to.
function predicateValue(condition) {
  const kind = conditionValueKind(condition);
  const text = String(condition.value ?? '').trim();
  if (kind === 'boolean') {return String(condition.value) === 'true';}
  if (kind === 'number') {return Number(text);}
  if (kind === 'date') {
    const time = Date.parse(ZONELESS_TIME.test(text) ? `${text.replace(' ', 'T')}Z` : text);
    return Number.isNaN(time) ? null : time;
  }
  // Text, trimmed, because `sqlValue` trims the literal it quotes and the two
  // paths must select the same rows.
  return text;
}

// One attribute chip as `{ predicate, notes }`. `predicate` is null when the
// vocabulary cannot carry the operator at all.
function attributePredicate(condition) {
  const { column, op } = condition;
  const mapped = PREDICATE_OPS[op];
  const notes = [];
  // Every chip on the geometry column, whatever its operator. A FilterSpec
  // states one spatial test and states it through `area`/`spatial`, so a typed
  // box is unreachable; and `IS NULL` on the geometry, which the vocabulary
  // does have, reads `row[column]` — a working copy's rows carry no geometry
  // column at all, so on the memory path that predicate would call every row
  // null. Reported, never guessed at.
  if (conditionValueKind(condition) === 'geometry') {
    return { predicate: null, notes: [{ kind: 'attribute', reason: UNEXPRESSED_OPERATOR, op, column }] };
  }
  if (!mapped) {
    return { predicate: null, notes: [{ kind: 'attribute', reason: UNEXPRESSED_OPERATOR, op, column }] };
  }
  if (!needsValue(op)) {return { predicate: { col: column, op: mapped }, notes };}
  if (op === OPERATORS.contains || op === OPERATORS.starts) {
    const { pattern, wildcard } = likePattern(op, String(condition.value ?? '').trim());
    if (wildcard) {notes.push({ kind: 'attribute', reason: UNEXPRESSED_WILDCARD, op, column });}
    return { predicate: { col: column, op: mapped, value: pattern }, notes };
  }
  const value = predicateValue(condition);
  // An integer past the safe range of a double. `numberLiteral` keeps every
  // digit of such a value for the SQL path by emitting a BigInt; a FilterSpec
  // is plain JSON and has no such form, so the comparison is off by the
  // rounding and the caller has to know.
  if (conditionValueKind(condition) === 'number') {
    const text = String(condition.value ?? '').trim();
    if (TYPED_INTEGER.test(text) && !Number.isSafeInteger(Number(text))) {
      notes.push({ kind: 'attribute', reason: UNEXPRESSED_PRECISION, op, column });
    }
  }
  return { predicate: { col: column, op: mapped, value }, notes };
}

// Every attribute chip, translated, with the notes each one raised.
function translateAttributes(conditions) {
  const predicates = [];
  const unexpressed = [];
  for (const condition of completeConditions(conditions)) {
    // `conditionType` reads an older condition, which carries no `kind` of its
    // own, as the attribute filter it is.
    if (conditionType(condition) !== CONDITION_ATTRIBUTE) {continue;}
    const { predicate, notes } = attributePredicate(condition);
    if (predicate) {predicates.push(predicate);}
    unexpressed.push(...notes);
  }
  return { predicates, unexpressed };
}

/**
 * The `where` predicates the enabled, complete attribute chips compile to.
 *
 * Keyed `col`, never `column`: the evaluator reads `predicate.col` and a
 * predicate spelled the other way matches nothing. An operator with no mapping
 * contributes no predicate here — ask `filterFromConditions` for the report.
 */
export function whereFromConditions(conditions) {
  return translateAttributes(conditions).predicates;
}

/**
 * The whole filter for a download, plus everything about the chips it could not
 * say.
 *
 * @param conditions The chip bar's conditions.
 * @param options.limit A row cap, or null for none. Omitted from the filter
 *   when null: the engines branch on `filter.limit !== undefined`, so a stated
 *   null is a cap of null and not an absent cap.
 * @param options.dropGeometry Leave the geometry column out of the output.
 * @param options.columns The columns to keep, or null for every column.
 * @returns `{ filter, unexpressed }`. `filter` is a `FilterSpec`.
 *   `unexpressed` is a list of `{ kind, reason }` — plus `op` and `column` for
 *   an attribute chip — naming everything the FilterSpec cannot carry. An empty
 *   list means the file the reader gets holds exactly the rows the chips
 *   describe.
 *
 * `spatial` is always present, because the library requires it by shape — a
 * filter with no `spatial` is read as no spatial test at all. Its mode is
 * `intersects` when an area chip states a shape, and `bbox` when the only
 * spatial chip is the extent, whose shape *is* a box and for which the exact
 * test would buy nothing.
 *
 * An extent chip standing beside an area chip is reported rather than applied.
 * The two AND, and the intersection of a drawn boundary with the map view is
 * not something one `Area` can state; `areaFromConditions` keeps the area,
 * which is the shape the reader chose deliberately. A second area chip, and a
 * second extent chip where the extent is the spatial test, are reported for the
 * same reason and on the same terms.
 */
export function filterFromConditions(conditions, { limit = null, dropGeometry = false, columns = null } = {}) {
  const applied = completeConditions(conditions);
  const areaChips = applied.filter(condition => conditionType(condition) === CONDITION_AREA);
  const extentChips = applied.filter(condition => conditionType(condition) === CONDITION_EXTENT);
  const hasArea = areaChips.length > 0;
  const hasExtent = extentChips.length > 0;
  const { predicates, unexpressed } = translateAttributes(conditions);
  // Every spatial chip past the one that becomes the filter's own area. The
  // copy's definition boundary comes first in `appliedConditions`, so a chip
  // the reader drew to narrow it is exactly the one that lands here — and the
  // chips AND, so dropping it means more rows, not fewer.
  for (let at = 1; at < areaChips.length; at += 1) {
    unexpressed.push({ kind: 'area', reason: UNEXPRESSED_SECOND_AREA });
  }
  if (hasArea && hasExtent) {
    unexpressed.push({ kind: 'extent', reason: UNEXPRESSED_EXTENT });
  } else {
    for (let at = 1; at < extentChips.length; at += 1) {
      unexpressed.push({ kind: 'extent', reason: UNEXPRESSED_SECOND_EXTENT });
    }
  }

  const projection = {
    ...(columns && columns.length > 0 ? { include: [...columns] } : {}),
    ...(dropGeometry ? { dropGeometry: true } : {}),
  };
  const filter = {
    spec: FILTER_SPEC,
    // `{ ref: 'area' }` defers to the `Area` the caller passes at call time,
    // which is what `areaFromConditions` returns. An inline area document is
    // the wire form and is not what a live Area is.
    ...(hasArea || hasExtent ? { area: { ref: 'area' } } : {}),
    spatial: { mode: hasArea ? 'intersects' : 'bbox' },
    ...(predicates.length > 0 ? { where: predicates } : {}),
    ...(Object.keys(projection).length > 0 ? { columns: projection } : {}),
    ...(limit === null || limit === undefined ? {} : { limit }),
  };
  return { filter, unexpressed };
}
