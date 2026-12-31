// The working copy: the rows a reader has local, and every question they can
// ask of them without touching the network again.
//
// One idea holds this module up. **Fetching is the only network action.** A
// reader defines a copy — at most one geometry, plus whatever attribute filters
// they want — and the browser reads those rows once. Everything after that is
// arithmetic over an array: a filter typed into a box, an extent chip that
// follows the map, a sort, a count. No run button, no "showing first N of M+",
// no wait between a keystroke and an answer.
//
// What that buys, and what it costs:
//
//   - It buys honesty about the count. The copy holds every row of its own
//     definition, so "3,214 of 17,335 rows match" is exact and needs no "+".
//   - It buys instant interaction. A predicate over 100,000 rows is a few
//     milliseconds; the same question asked of a remote file is seconds of
//     ranged requests.
//   - It costs the reader an explicit act when the question leaves the copy.
//     A box drawn outside the copy's boundary cannot be answered from local
//     rows, and this module says so (`coversBbox`, `coversRing`) rather than
//     answer over the rows it happens to hold. A local filter that silently
//     answers the wrong question is the one failure mode worth every guard
//     here.
//
// The copy is bounded in bytes, not in rows. A row count says nothing about
// what a browser must hold: 100,000 points are a few megabytes and 10,000
// coastlines are hundreds. So the default copy stops at WORKING_COPY_BYTES, and
// a reader who asks for everything anyway is bounded by WORKING_COPY_MAX_BYTES.
//
// Those bytes are the decoded size of **every column the copy fetches**, not of
// the geometry alone. The geometry of a point table is the smallest thing in
// it, so a geometry budget let a wide table of points through and then met the
// row rail instead, which is a bound the reader cannot see and cannot act on.
// WORKING_COPY_MAX_ROWS stays as that rail, for the table and the sort, and
// bytes decide what a copy is.
//
// Three things this module deliberately does **not** reuse:
//
//   - squirreling for the local filtering. The engine is asynchronous by
//     design (it streams batches), and the whole point here is a synchronous
//     answer inside one keystroke. So the attribute predicates are compiled to
//     JavaScript, against the same operator semantics queryBuilder.js compiles
//     to SQL — see `attributeTest`, which mirrors `sqlCondition` case for case.
//   - the engine for the order, for the same reason: an ORDER BY is one more
//     await. `compareValues` repeats the engine's rules — nulls first, dates as
//     dates, a stable order.
//   - its own geometry math. The exact predicates come from squirreling's own
//     spatial layer, which is synchronous, so a drawn area answers locally with
//     the same `ST_INTERSECTS` the remote read used. The import reaches into
//     the package because its index does not re-export the spatial functions;
//     the dependency is pinned to an exact version for that reason.

import { evaluateSpatialFunc } from 'squirreling/src/spatial/spatial.js';

import { createDomainGuard, createLonLatTransform, MAP_RENDERABLE_CRS, reprojectGeometry } from './crs.js';
import { bboxFromGeoJson, rowGroupBbox } from './parquet.js';
import {
  estimateWorkingSet,
  readRowGeometries,
  readWorkingSet,
  rowRefKey,
} from './parquetWorkingSet.js';
import {
  estimateRead,
  QUERY_TARGET_ROWS,
  WORKING_COPY_BYTES,
  WORKING_COPY_MAX_BYTES,
  WORKING_COPY_MAX_ROWS,
} from './parquetShared.js';
import { extentOfSource, partitionMissesBbox, readExtentCache } from './partitionExtent.js';
import {
  areaGeometry,
  areaShapeFields,
  bboxCrossesDateline,
  bboxFromRing,
  closedRing,
  columnKind,
  completeConditions,
  conditionGeometry,
  conditionType,
  conditionValueKind,
  CONDITION_AREA,
  CONDITION_EXTENT,
  geometryPolygons,
  mergeBoxes,
  needsValue,
  normalizeBbox,
  OPERATORS,
  parseBbox,
  ringBbox,
  ringFromBbox,
  splitBbox,
} from './queryBuilder.js';
import { projectConditions } from './queryShape.js';

export { WORKING_COPY_BYTES, WORKING_COPY_MAX_BYTES, WORKING_COPY_MAX_ROWS };

/** The copy is the whole collection, and no definition narrows it. */
export const SCOPE_ENTIRE = 'entire';
/** The copy is what its definition describes, whole. */
export const SCOPE_SUBSET = 'subset';
/** The copy is the first rows a budget allowed, and no geometry bounds it. */
export const SCOPE_SAMPLE = 'sample';

/** The map view, as a lon/lat box. */
export const GEOMETRY_EXTENT = 'extent';
/** A polygon the reader drew, as a lon/lat ring. */
export const GEOMETRY_AREA = 'area';
/** A box this module chose from the collection's own statistics. */
export const GEOMETRY_AUTO = 'auto';

/**
 * How much of a collection's extent a default box may cover before the data is
 * called scattered.
 *
 * `suggestDefaultBox` grows a box until it holds about as many rows as the
 * caller asked for. On data that clusters — settlements, addresses, parcels —
 * that box is a city and a few per cent of the collection. On data spread
 * evenly over a continent the same row count needs most of the continent, and a
 * box over most of a collection is not a place: calling it "this area" would
 * tell the reader they had chosen a region when they had not. Past this share
 * the suggestion is refused, and the caller falls back to a labelled first-rows
 * sample.
 *
 * 60 % is the point where the box stops reading as a region on the collections
 * this was tried against. It is a judgement, not a measurement, and it is one
 * number in one place so it can be retuned.
 */
export const SCATTERED_EXTENT_SHARE = 0.6;

// ---------------------------------------------------------------------------
// The definition
// ---------------------------------------------------------------------------

// A definition geometry with its shape read once, or null when it carries none.
// An `auto` or `extent` geometry is a box; an `area` is a whole shape, which
// may be several parts with holes. Anything that does not read as a shape is no
// geometry at all, because a copy whose boundary cannot be drawn cannot be
// honest about what it covers.
//
// An `area` is written as `{ kind, ring, geometry }` through the one writer of
// that pair, `areaShapeFields`, exactly as an area condition is: `ring` is the
// exterior ring of the shape's largest part and `geometry` is the whole shape,
// absent when a single ring already *is* the shape. A caller may hand over a
// ring, a GeoJSON Polygon or MultiPolygon, or either of the two fields — a
// definition written before the shape existed carries `ring` alone, and still
// reads as the polygon that ring is.
function normalizeGeometry(geometry) {
  const kind = geometry?.kind ?? null;
  if (!kind) {return null;}
  if (kind === GEOMETRY_AREA) {
    const shape = areaGeometry(geometry.geometry ?? geometry.shape ?? geometry.ring ?? null);
    if (!shape) {return null;}
    const fields = areaShapeFields(shape);
    if (!fields.ring) {return null;}
    return fields.geometry
      ? { kind, ring: fields.ring, geometry: fields.geometry }
      : { kind, ring: fields.ring };
  }
  if (kind === GEOMETRY_EXTENT || kind === GEOMETRY_AUTO) {
    const bbox = normalizeBbox(geometry.bbox);
    return bbox ? { kind, bbox } : null;
  }
  return null;
}

/**
 * The definition of a copy: at most one geometry, plus attribute filters.
 *
 * `geometry` is `{ kind, bbox }` or `{ kind, ring, geometry }` in **lon/lat**,
 * with `kind` one of GEOMETRY_EXTENT, GEOMETRY_AREA or GEOMETRY_AUTO, or null
 * for a copy no shape bounds. `filters` are conditions as utils/queryBuilder.js
 * builds them.
 *
 * One geometry and not a list: two shapes AND, and the intersection of two
 * drawn areas is not something a reader can see on a map or state in a sentence.
 */
export function createCopyDefinition({ geometry = null, filters = [] } = {}) {
  return { geometry: normalizeGeometry(geometry), filters: [...filters] };
}

/**
 * The lon/lat ring a definition's geometry covers, or null when it has none.
 *
 * This is the one ring a caller can draw or hand to the editing tool: the
 * exterior ring of the largest part of an area, and the rectangle itself for a
 * box. A copy bounded by a boundary of several parts covers more ground than
 * this ring, so every question about what the copy *answers for* goes through
 * `definitionShape` instead.
 */
export function definitionRing(definition) {
  const geometry = definition?.geometry ?? null;
  if (!geometry) {return null;}
  return geometry.kind === GEOMETRY_AREA ? closedRing(geometry.ring) : ringFromBbox(geometry.bbox);
}

/**
 * The whole shape a definition's geometry covers, as a GeoJSON Polygon or
 * MultiPolygon in lon/lat, or null when it has none.
 *
 * The shape and not the ring is what a copy promises: a boundary the place
 * search returned has islands the largest part's ring says nothing about, and a
 * copy judged against that ring alone would both claim ground it never read and
 * ask for ground it already holds. See `coversRing`.
 */
export function definitionShape(definition) {
  const geometry = definition?.geometry ?? null;
  if (!geometry) {return null;}
  return geometry.kind === GEOMETRY_AREA
    ? conditionGeometry(geometry)
    : areaGeometry(ringFromBbox(geometry.bbox));
}

/** Whether a definition asks for anything at all. */
export function definitionIsEmpty(definition) {
  return !definition?.geometry && completeConditions(definition?.filters ?? []).length === 0;
}

/**
 * The conditions that fetch a definition, in lon/lat.
 *
 * The geometry becomes one spatial condition on `geometryColumn`, and the
 * filters follow it. Without a geometry column the shape is dropped — a file
 * with no geometry cannot be filtered by area, and `fetchWorkingCopy` reports
 * that through `provenance.reason` rather than pretend the area applied.
 */
export function definitionConditions(definition, geometryColumn = null) {
  const filters = completeConditions(definition?.filters ?? []);
  const geometry = definition?.geometry ?? null;
  if (!geometry || !geometryColumn) {return filters;}
  if (geometry.kind !== GEOMETRY_AREA) {
    return [
      { id: 'copy-geometry', kind: CONDITION_EXTENT, enabled: true, column: geometryColumn, bbox: geometry.bbox },
      ...filters,
    ];
  }
  // Both fields of the pair together, through their one writer. The ring alone
  // would fetch the largest part of a boundary and leave the islands out of a
  // copy that says it holds them.
  const { ring, geometry: shape } = areaShapeFields(definitionShape(definition));
  const spatial = {
    id: 'copy-geometry', kind: CONDITION_AREA, enabled: true, column: geometryColumn, ring,
    ...(shape ? { geometry: shape } : {}),
  };
  return [spatial, ...filters];
}

// ---------------------------------------------------------------------------
// The copy
// ---------------------------------------------------------------------------

/**
 * What a copy is, told honestly.
 *
 * @param options.complete The copy holds every row its definition describes.
 * @param options.scope SCOPE_ENTIRE, SCOPE_SUBSET or SCOPE_SAMPLE.
 * @param options.geometryBytes Decoded geometry the copy holds.
 * @param options.totalBytes Decoded bytes of every column the copy holds, which
 *   is what the budget bounds and what a label states.
 * @param options.rowCount Rows the copy holds.
 * @param options.totalRows Rows the definition describes, when known.
 * @param options.totalRowsExact Whether `totalRows` is a count or a floor.
 * @param options.partitionsScanned Partitions the read opened.
 * @param options.byteLimited The byte budget stopped the read.
 * @param options.rowLimited The row rail stopped the read. Distinct from
 *   `byteLimited` because the two call for different words: a copy the budget
 *   cut short grows if the reader spends more bytes, and a copy the rail cut
 *   short is as large as this browser filters inside one keystroke.
 * @param options.reason Why a shape was not applied, from
 *   utils/queryShape.js, or null.
 *
 * `totalRowsExact` is not in the shorthand a caller writes, but it is the
 * difference between "of 17,335 rows" and "of at least 17,335 rows", so it is
 * carried beside the number rather than folded into it.
 */
export function createProvenance({
  complete = false,
  scope = SCOPE_SAMPLE,
  geometryBytes = 0,
  totalBytes = 0,
  rowCount = 0,
  totalRows = null,
  totalRowsExact = false,
  partitionsScanned = 0,
  byteLimited = false,
  rowLimited = false,
  reason = null,
} = {}) {
  return {
    complete, scope, geometryBytes, totalBytes, rowCount, totalRows, totalRowsExact,
    partitionsScanned, byteLimited, rowLimited, reason,
  };
}

// The kind of each column by name, from `[{ name, type }]` as the loaders
// report it. An empty object when the caller states no schema, and then every
// comparison falls back to the kind of the decoded value itself.
function columnKinds(fields) {
  const kinds = {};
  for (const field of fields ?? []) {
    const kind = field?.name ? columnKind(field.type) : null;
    // Only the four kinds a comparison follows. A column the builder types as
    // `other` is a column nothing here knows how to order, so it is left out
    // and the decoded value answers for it.
    if (kind === 'text' || kind === 'number' || kind === 'date' || kind === 'boolean') {
      kinds[field.name] = kind;
    }
  }
  return kinds;
}

// Write the lon/lat box of each geometry in `[from, to)` into `boxes`, at four
// numbers a row, and return the bounds of those rows merged into `bounds`. A row
// with no geometry carries NaN, which fails every overlap test.
function fillBoxes(boxes, geometries, from, to, bounds) {
  let merged = bounds;
  for (let at = from; at < to; at++) {
    const box = bboxFromGeoJson(geometries[at] ?? null);
    if (box) {
      boxes[at * 4] = box[0];
      boxes[at * 4 + 1] = box[1];
      boxes[at * 4 + 2] = box[2];
      boxes[at * 4 + 3] = box[3];
      merged = mergeBoxes(merged, box);
    } else {
      boxes.fill(Number.NaN, at * 4, at * 4 + 4);
    }
  }
  return merged;
}

/**
 * A working copy: the rows, their geometry, and where they came from.
 *
 * @param options.definition What the copy answers for. See
 *   `createCopyDefinition`.
 * @param options.rows The decoded rows, as objects keyed by column name.
 * @param options.columns The columns a row carries, in order.
 * @param options.refs The `{ file, index }` identity of each row, as
 *   `readWorkingSet` reports it.
 * @param options.geometries Each row's geometry as GeoJSON **in lon/lat**, or
 *   null for a row that has none. One entry per row.
 * @param options.fields The columns and their types, as `[{ name, type }]`, from
 *   the schema the caller holds. They decide how a sort compares a column: see
 *   `compareValues`. Without them each comparison falls back to the kind of the
 *   decoded value, which is right for every typed column and wrong only for a
 *   column of a kind no value in it reveals.
 * @param options.provenance What the read was: see `createProvenance`.
 * @returns `{ definition, columns, rows, refs, geometries, bboxes, kinds,
 *   bounds, provenance }`.
 *
 * `bboxes` is a flat Float64Array of four numbers a row — west, south, east,
 * north, in lon/lat — computed once here. It can be longer than the rows, because
 * `appendToWorkingCopy` grows it geometrically, so the row count is
 * `rows.length` and never `bboxes.length / 4`. Every local extent test reads it, so
 * it is the one number the hot path cannot afford to derive per keystroke, and
 * a flat typed array is what keeps 100,000 of them a single allocation. A row
 * with no geometry carries NaN, which fails every overlap test.
 *
 * The rows, the refs and the geometries are parallel arrays rather than one
 * array of objects. The query layer walks indexes and touches only the arrays a
 * given predicate needs, so a filter on one attribute column never reads a
 * geometry at all.
 */
export function createWorkingCopy({
  definition = null,
  rows = [],
  columns = [],
  refs = [],
  geometries = [],
  fields = null,
  provenance = null,
} = {}) {
  const count = rows.length;
  const bboxes = new Float64Array(count * 4);
  const bounds = fillBoxes(bboxes, geometries, 0, count, null);
  return {
    definition: definition ?? createCopyDefinition(),
    columns: [...columns],
    rows,
    refs,
    geometries,
    bboxes,
    // The kind of each column, from the schema the caller holds, for the rules
    // a comparison follows. See `columnKinds` and `compareValues`.
    kinds: columnKinds(fields),
    // The box around every row the copy holds. Not the same thing as the
    // definition's own box: a copy of one country's rows has a boundary the
    // reader drew and a bounds the data reaches, and the two differ.
    bounds,
    provenance: provenance ?? createProvenance({ rowCount: count }),
  };
}

/**
 * A copy with one batch of rows added to it, for a read that streams.
 *
 * The copy a long read fills is rebuilt on every batch unless something extends
 * it: 58 partitions of a thousand batches each cost a thousand allocations of
 * the whole box array and a thousand passes over every row already held, which
 * is quadratic in the rows and is what makes a streaming first copy stall. This
 * extends the arrays the copy already has instead.
 *
 * @param copy The copy to extend, or null to start one from this batch.
 * @param batch `{ rows, refs, geometries }` for the new rows alone, in lon/lat
 *   and stripped exactly as the finished copy holds them — the shape
 *   `fetchWorkingCopy`'s and `fetchIcebergWorkingCopy`'s `onBatch` hands over.
 * @param options.definition The copy's definition, for the first batch.
 * @param options.columns The columns a row carries, for the first batch.
 * @param options.fields The schema, for the first batch. See `createWorkingCopy`.
 * @param options.provenance What the copy is now. Without one the provenance the
 *   copy already has carries over with `rowCount` brought up to date, which is
 *   what a caller that only wants a longer copy means.
 * @returns A **new** copy object over the **same** arrays, grown in place.
 *
 * The returned object is new so a watcher sees the copy change; the arrays
 * inside it are the ones that were passed in, so no caller may keep a reference
 * to an older copy's arrays and expect them to stand still. `bboxes` grows
 * geometrically, at twice the length it needs, so a read of a million rows
 * reallocates about twenty times instead of once a batch. Its length is
 * therefore the capacity and not the row count: read it at `index * 4` and take
 * the row count from `rows.length`, exactly as `copyBboxAt` does.
 */
export function appendToWorkingCopy(copy, batch, {
  definition = null, columns = null, fields = null, provenance = null,
} = {}) {
  const added = batch?.rows ?? [];
  if (!copy) {
    return createWorkingCopy({
      definition,
      columns: columns ?? [],
      fields,
      rows: [...added],
      refs: [...(batch?.refs ?? [])],
      geometries: [...(batch?.geometries ?? [])],
      provenance,
    });
  }
  const from = copy.rows.length;
  const to = from + added.length;
  for (let at = 0; at < added.length; at++) {
    copy.rows.push(added[at]);
    copy.refs.push(batch?.refs?.[at] ?? null);
    copy.geometries.push(batch?.geometries?.[at] ?? null);
  }
  let { bboxes } = copy;
  if (bboxes.length < to * 4) {
    const grown = new Float64Array(Math.max(to * 4, bboxes.length * 2));
    grown.set(bboxes);
    bboxes = grown;
  }
  const bounds = fillBoxes(bboxes, copy.geometries, from, to, copy.bounds);
  return {
    ...copy,
    bboxes,
    bounds,
    provenance: provenance ?? { ...copy.provenance, rowCount: copy.rows.length },
  };
}


/** The lon/lat box of the row at `index`, or null when it has no geometry. */
export function copyBboxAt(copy, index) {
  const at = index * 4;
  const west = copy?.bboxes?.[at];
  if (!Number.isFinite(west)) {return null;}
  return [west, copy.bboxes[at + 1], copy.bboxes[at + 2], copy.bboxes[at + 3]];
}

/** The row at `index`, with its identity, geometry and lon/lat box. */
export function copyRowAt(copy, index) {
  if (!copy || index < 0 || index >= copy.rows.length) {return null;}
  return {
    ref: copy.refs[index] ?? null,
    row: copy.rows[index],
    geometry: copy.geometries[index] ?? null,
    bbox: copyBboxAt(copy, index),
  };
}


// ---------------------------------------------------------------------------
// Acquisition: the one network action
// ---------------------------------------------------------------------------

// How a row's geometry reaches lon/lat. The column holds the file's own CRS,
// and every local test — the per-row box, the extent chip, a drawn area — is in
// lon/lat, so the transform happens once per row here rather than once per row
// per keystroke. A CRS proj4 cannot resolve has no transform, and then no row
// carries geometry: a shape in the wrong units lands in the wrong place, which
// is worse than a shape the reader does not see.
function lonLatProjector(geoInfo) {
  const crs = geoInfo?.crs ?? null;
  if (MAP_RENDERABLE_CRS.includes(crs)) {return geometry => geometry ?? null;}
  const transform = createLonLatTransform(crs, geoInfo?.crsDefinition);
  if (!transform) {return () => null;}
  const guard = createDomainGuard(crs, geoInfo?.crsDefinition);
  return geometry => (geometry ? reprojectGeometry(geometry, transform, guard) : null);
}

function firstColumnNames(files) {
  for (const entry of files ?? []) {
    if (Array.isArray(entry?.columnNames) && entry.columnNames.length > 0) {return entry.columnNames;}
  }
  return null;
}

// The columns and their types, from what the caller states or from the first
// opened partition that states any. A sort over the copy follows them, so that
// a text column of digits orders as the SQL orders it.
function copyFields(source) {
  if (Array.isArray(source?.fields) && source.fields.length > 0) {return source.fields;}
  for (const entry of [...(source?.sources ?? []), ...(source?.files ?? [])]) {
    if (Array.isArray(entry?.columnFields) && entry.columnFields.length > 0) {return entry.columnFields;}
  }
  return null;
}

// The top-level columns a GeoParquet covering occupies, when it is a struct.
//
// A covering states a path per bound, `["bbox", "xmin"]` for the struct every
// Portolan writer emits. The copy computes a box per row from the geometry
// itself (see `createWorkingCopy`), so fetching the struct buys nothing and
// costs the reader budget: on a table of points it is four doubles a row
// against one shape. A covering over four flat columns — `["xmin"]` and its
// siblings — is left alone: those are columns of the table, the reader can see
// them, and dropping them would take data off the screen.
function coveringStructColumns(sources) {
  const named = new Set();
  for (const source of sources ?? []) {
    const mapping = typeof source === 'object' ? source?.bboxMapping : null;
    for (const path of Object.values(mapping ?? {})) {
      const segments = typeof path === 'string' ? path.split('.') : [];
      if (segments.length > 1) {named.add(segments[0]);}
    }
  }
  return named;
}

// The columns one read asks for, the geometry column included. `readWorkingSet`
// defaults to every column *but* the geometry, because the table does not show
// it; a working copy needs it, because every local spatial test reads it. Named
// columns let the geometry ride along in the same span as the rest of the row,
// which is one read instead of two.
//
// The same list prices the read and fills it, so the budget charges exactly the
// columns that are fetched.
function copyColumns(source, geometryColumn) {
  const named = source?.columns ?? firstColumnNames(source?.files);
  if (!named || named.length === 0) {return null;}
  const covering = coveringStructColumns(source?.sources ?? source?.files);
  const base = named.filter(name => name !== geometryColumn && !covering.has(name));
  return geometryColumn ? [...base, geometryColumn] : base;
}

/**
 * The columns a copy of `source` will hold, in order, geometry excluded.
 *
 * What `fetchWorkingCopy` reports as the finished copy's `columns`, available
 * before the read. A caller that builds a partial copy from streamed batches
 * needs it: the copy leaves the geometry and the covering struct out, so a
 * partial labelled with every column of the file shows columns its rows do not
 * carry and then loses them when the finished copy lands.
 *
 * @param source The same `{ files, sources, geoInfo, columns }` the fetch takes.
 * @returns The column names, or an empty list when the source names none, in
 *   which case the read takes every column the partition has but the geometry
 *   and the caller learns the list from the copy.
 */
export function workingCopyColumns(source) {
  const geometryColumn = source?.geoInfo?.geometryColumn ?? null;
  const named = copyColumns(source, geometryColumn);
  return (named ?? []).filter(name => name !== geometryColumn);
}

// A row without its geometry column. The geometry lives in its own array, in
// lon/lat, and a second copy of it in the row would be the largest thing in the
// table and wrong about its units besides.
function stripColumn(row, column) {
  if (!(column in row)) {return row;}
  const rest = { ...row };
  delete rest[column];
  return rest;
}

// What the read turned out to be. See the scope rules below.
function provenanceOf(result, definition, source) {
  const byteLimited = result.cappedByBytes === true
    || result.cappedByGeometry === true
    || result.overBytes !== undefined;
  const rowLimited = result.cappedByRows === true;
  const bounded = Boolean(definition?.geometry);
  const complete = result.complete === true;
  // A geometry bounds the copy, so the copy is that area whether or not the
  // budget cut it short: the reader sees its boundary and can be told it holds
  // the first N rows of it. Without one there is nothing to show and nothing to
  // promise, so a short read is a sample and says so.
  let scope = SCOPE_SAMPLE;
  if (bounded) {scope = SCOPE_SUBSET;}
  else if (complete) {scope = definitionIsEmpty(definition) ? SCOPE_ENTIRE : SCOPE_SUBSET;}

  // The collection's own stated row count is the better total for a copy no
  // filter narrows: the read reports what it matched, which is what it read.
  const stated = Number(source?.totalRows);
  const useStated = definitionIsEmpty(definition) && Number.isFinite(stated) && stated > 0;
  return createProvenance({
    complete,
    scope,
    geometryBytes: result.scanned?.geometryBytes ?? 0,
    totalBytes: result.scanned?.decodedBytes ?? 0,
    rowCount: result.rows.length,
    totalRows: useStated ? stated : result.totalMatched?.count ?? result.rows.length,
    totalRowsExact: useStated ? true : result.totalMatched?.exact === true,
    partitionsScanned: result.scanned?.partitions ?? 0,
    byteLimited,
    rowLimited,
    reason: result.reason ?? null,
  });
}

/**
 * Fetch a copy. The only function in this module that touches the network.
 *
 * @param source `{ files, sources, geoInfo, columns, totalRows, partitions }`.
 *   `files` are the partitions to read, as `readWorkingSet` takes them.
 *   `geoInfo` is `{ geometryColumn, crs, crsDefinition }`, as
 *   `loadParquetMetadata` reports it. `columns` names the columns a row
 *   carries; without it the columns of the first partition that states any.
 *   An empty list, and a file set that states no columns, make the read take
 *   every column but the geometry and read the shapes by row identity
 *   afterwards, which is one extra pass over the same shared spans.
 * @param definition What the copy is to hold. See `createCopyDefinition`.
 * @param options.budget Decoded bytes of every column the copy may hold.
 *   Defaults to WORKING_COPY_BYTES, which is the default copy; a reader who
 *   asked for everything anyway passes WORKING_COPY_MAX_BYTES.
 * @param options.maxRows Hard row ceiling. Defaults to WORKING_COPY_MAX_ROWS.
 * @param options.targetRows Rows the read aims for. Defaults to the ceiling, so
 *   a copy stops at a budget and not at a target: a copy that stopped at a
 *   target would be short of its own definition for no reason the reader could
 *   see.
 * @param options.onProgress Passed through to `readWorkingSet`.
 * @param options.onBatch Called with `{ rows, refs, geometries }` for each
 *   group of rows the read decodes, in lon/lat and stripped exactly as the
 *   finished copy holds them. This is how a table shows rows while the read
 *   runs rather than after it. Not called when the geometry has to be read by
 *   row identity afterwards, because the shapes of a batch are not known until
 *   the whole read is done.
 * @param options.signal Aborts the read.
 * @param options.startCursor Where to take up a read that stopped, as
 *   `readCursor` names it. The copy that comes back holds the rows **after**
 *   that point and nothing before it, so a caller that wants a longer copy
 *   appends rather than replaces.
 * @param options.heldBytes Decoded bytes the copy being extended already holds,
 *   which is its provenance's `totalBytes`. `budget` is measured against this
 *   plus what the read adds, so a resume onto a copy that is already at its
 *   budget reads nothing rather than one more row group. A fetch that replaces
 *   a copy holds nothing yet and passes nothing.
 * @param options.waitToContinue The pause gate. See `readWorkingSet`.
 * @returns A copy, as `createWorkingCopy` builds it, carrying `cursor`: where a
 *   later read would take over, or null once the definition is exhausted.
 */
export async function fetchWorkingCopy(source, definition, {
  budget = WORKING_COPY_BYTES,
  maxRows = WORKING_COPY_MAX_ROWS,
  targetRows = null,
  onProgress = null,
  onBatch = null,
  signal = null,
  startCursor = null,
  heldBytes = 0,
  waitToContinue = null,
} = {}) {
  const geoInfo = source?.geoInfo ?? {};
  const geometryColumn = geoInfo.geometryColumn ?? null;
  const conditions = definitionConditions(definition, geometryColumn);
  const columns = copyColumns(source, geometryColumn);
  const project = lonLatProjector(geoInfo);
  // The shapes ride along with the rows, so each batch is already complete and
  // can go to the table. See `readRowGeometries` below for the case that
  // cannot.
  const streams = Boolean(onBatch) && !(geometryColumn && columns === null);

  const result = await readWorkingSet({
    files: source?.files ?? [],
    conditions,
    columns,
    targetRows: targetRows ?? maxRows,
    maxRows,
    maxDecodedBytes: budget,
    // The copy's budget covers the copy, not one read of it. See the option.
    heldBytes,
    // The copy's budget is the only byte ceiling it meets.
    //
    // `readWorkingSet` also carries a transfer budget, and it defaults to the
    // same 50 MB the map allows one file. That number counts the compressed
    // bytes a scan fetches, which on a spatial filter is the whole geometry
    // column of every surviving row group — mostly bytes the read then throws
    // away. So a copy whose answer was 3.5 MB stopped after two of four
    // surviving partitions, reported the 3.5 MB it kept as the figure it
    // stopped at, and left its stated 50 MB budget looking untouched: two
    // ceilings of the same size counting different things, only one of which
    // the reader was ever told about.
    //
    // So the transfer bound here is the rail and not the budget: what the scan
    // reads to find the rows is the cost of the question the reader asked, and
    // the estimate they approved already counted it, but no read may be
    // unbounded on the strength of numbers the file states about itself.
    // `maxDecodedBytes` is priced from the uncompressed sizes in the footer, so
    // a footer that omits them prices the whole scan at nothing and that budget
    // never fires; `maxRows` is then the only live bound, and a collection of
    // large geometries reaches gigabytes well inside it.
    // WORKING_COPY_MAX_TRANSFER_BYTES is the same ceiling the dialog shows a
    // reader before it offers "get everything anyway".
    // eslint-disable-next-line no-use-before-define -- declared below, beside the rail the dialog shows
    maxBytes: WORKING_COPY_MAX_TRANSFER_BYTES,
    startCursor,
    waitToContinue,
    onProgress: onProgress || streams
      ? (event) => {
        if (streams && event?.batch) {
          onBatch({
            rows: geometryColumn
              ? event.batch.rows.map(row => stripColumn(row, geometryColumn))
              : event.batch.rows,
            refs: event.batch.indexes,
            geometries: event.batch.rows.map(
              row => project(geometryColumn ? row[geometryColumn] ?? null : null),
            ),
          });
        }
        onProgress?.(event);
      }
      : null,
    signal,
  });

  // The geometry, when the read could not be told which columns to take. A
  // caller that hands over opened partitions never reaches this: the column
  // rode along with the row. A caller that hands over bare URLs does, and then
  // the shapes are read by identity, through the same shared spans.
  let geometries = result.rows.map(row => (geometryColumn ? row[geometryColumn] ?? null : null));
  if (geometryColumn && columns === null && result.rows.length > 0) {
    const read = await readRowGeometries({
      sources: result.sources,
      indexes: result.indexes,
      geometryColumn,
      maxBytes: budget,
      signal,
    });
    geometries = result.indexes.map(ref => read.geometries.get(rowRefKey(ref)) ?? null);
  }

  const lonLat = geometries.map(project);
  const copyRows = geometryColumn
    ? result.rows.map(row => stripColumn(row, geometryColumn))
    : result.rows;

  return {
    ...createWorkingCopy({
      definition: definition ?? createCopyDefinition(),
      rows: copyRows,
      columns: (result.columns ?? []).filter(name => name !== geometryColumn),
      refs: result.indexes,
      geometries: lonLat,
      fields: copyFields(source),
      provenance: provenanceOf(result, definition, source),
    }),
    // Beside the copy rather than inside its provenance: the provenance says
    // what the rows are, and this says where the next ones would come from.
    // `appendToWorkingCopy` spreads the copy, so it survives a growing copy.
    cursor: result.cursor ?? null,
  };
}

/**
 * The provenance of a copy that grew: what it was, plus what a resumed read
 * added to it.
 *
 * "Get more" reads on from a cursor, so the second read knows only its own
 * rows: its byte count covers what it fetched and its matched count starts at
 * the cursor. The copy the reader sees is both reads together, and the line
 * above the table has to describe that and not the increment.
 *
 * @param base The provenance of the copy that stood.
 * @param next The provenance of the read that extended it.
 * @param rowCount Rows the grown copy holds, which the caller has counted.
 *
 * `complete`, `scope` and the two rails come from the later read alone. They
 * describe where the scan now stands, and the earlier read's answer to them is
 * the question the later one was asked. `totalRowsExact` stays true only where
 * both reads could count, or where the definition is now exhausted and the rows
 * in hand are the total by definition.
 */
export function mergeProvenance(base, next, rowCount) {
  const sum = (key) => (Number(base?.[key]) || 0) + (Number(next?.[key]) || 0);
  const totalRows = Math.max(
    Number(base?.totalRows) || 0, Number(next?.totalRows) || 0, rowCount,
  );
  return createProvenance({
    complete: next?.complete === true,
    scope: next?.scope ?? base?.scope ?? SCOPE_SAMPLE,
    geometryBytes: sum('geometryBytes'),
    totalBytes: sum('totalBytes'),
    rowCount,
    totalRows,
    totalRowsExact: (base?.totalRowsExact === true && next?.totalRowsExact === true)
      || (next?.complete === true && totalRows === rowCount),
    partitionsScanned: Math.max(
      Number(base?.partitionsScanned) || 0, Number(next?.partitionsScanned) || 0,
    ),
    byteLimited: next?.byteLimited === true,
    rowLimited: next?.rowLimited === true,
    reason: next?.reason ?? base?.reason ?? null,
  });
}


// ---------------------------------------------------------------------------
// The local query layer
// ---------------------------------------------------------------------------

// Whether two lon/lat boxes touch, each `[west, south, east, north]`.
function boxesOverlap(a, b) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

// Whether `inner` lies entirely within `outer`.
function boxContains(outer, inner) {
  return inner[0] >= outer[0] && inner[2] <= outer[2] && inner[1] >= outer[1] && inner[3] <= outer[3];
}

// A lon/lat ring as the polygon squirreling's predicates read.
function ringPolygon(ring) {
  const points = closedRing(ring);
  return points ? { type: 'Polygon', coordinates: [points] } : null;
}

function intersectsGeometry(a, b) {
  return a && b ? evaluateSpatialFunc({ funcName: 'ST_INTERSECTS', args: [a, b] }) === true : false;
}

/**
 * A test for the rows a shape covers, over the copy's own arrays.
 *
 * Three steps, cheapest first, and the result is exact:
 *
 *   1. The row's box misses the shape's box: no. One array read per row, and
 *      this is what answers for almost every row of almost every query.
 *   2. The row's box lies inside the shape's box, and the shape *is* that box:
 *      yes, with no geometry read at all. Every point of every extent chip
 *      takes this path.
 *   3. Otherwise the exact predicate, against the row's own geometry.
 *
 * Step 2 does not apply to a drawn ring, because a box inside the ring's box
 * can still be outside the ring.
 */
function shapeTest(copy, boxes, polygons) {
  const rectangles = polygons === null;
  return (index) => {
    const at = index * 4;
    const west = copy.bboxes[at];
    if (!Number.isFinite(west)) {return false;}
    const box = [west, copy.bboxes[at + 1], copy.bboxes[at + 2], copy.bboxes[at + 3]];
    for (let part = 0; part < boxes.length; part++) {
      if (!boxesOverlap(box, boxes[part])) {continue;}
      if (rectangles && boxContains(boxes[part], box)) {return true;}
      const shape = rectangles ? ringPolygon(ringFromBbox(boxes[part])) : polygons[part];
      if (intersectsGeometry(copy.geometries[index], shape)) {return true;}
    }
    return false;
  };
}

// The test for an extent: a lon/lat box, as the two boxes it is when it crosses
// the antimeridian. Null when the value is not a box, so a caller that holds a
// half-typed one filters nothing rather than everything.
function extentTest(copy, bbox) {
  const boxes = splitBbox(bbox);
  return boxes.length > 0 ? shapeTest(copy, boxes, null) : null;
}

/**
 * The polygons an area is, each as `[exterior, …holes]`: the shape itself, or
 * the two halves of a single-ring rectangle that wraps the antimeridian.
 *
 * `map.unproject` does not fold its longitudes, so a rectangle drawn after
 * panning east arrives as `[170, -5, 190, 5]`. `sqlCondition` splits such a box
 * into the two rectangles it is and ORs them, and a remote read therefore fills
 * the copy with rows on both sides of the line. Reading the raw ring on a plane
 * here then hid every one of them past 180.
 *
 * `shape` is a ring or a GeoJSON Polygon/MultiPolygon in lon/lat. The splitting
 * rule reaches a single ring only, exactly as `sqlCondition` applies it to one:
 * a shape of several parts comes from the place search, whose parts already lie
 * each side of the line. A shape reprojected into the data's own CRS carries no
 * longitudes and never reaches the local layer — `refuseProjected` keeps that
 * true rather than leaving it a promise, because such a shape read here would
 * be read as degrees.
 */
function areaPolygons(shape) {
  const polygons = geometryPolygons(shape);
  if (polygons.length === 1 && polygons[0].length === 1) {
    const box = bboxFromRing(polygons[0][0]);
    if (box && bboxCrossesDateline(box)) {
      return splitBbox(box).map(part => ringFromBbox(part)).filter(Boolean).map(ring => [ring]);
    }
  }
  return polygons;
}

/**
 * The rings an area is, flat. `coversRing` asks the copy one question per part,
 * so it reads the parts and not their holes: a hole shrinks the ground a shape
 * asks about, and a question about less ground is never the one a copy fails to
 * answer where it could answer the whole part.
 */
function areaRings(shape) {
  return areaPolygons(shape).map(rings => rings[0]);
}

/**
 * The test for an area: the shape, exactly, as the polygons it is.
 *
 * Mirror of `sqlCondition`'s area case. A row matches a MultiPolygon exactly
 * when it matches one of its parts, which is both what `shapeTest` does here
 * and what the engine's own `decompose` does to the MULTIPOLYGON in the SQL
 * beside it. A polygon with holes is one part, tested whole, so the hole
 * excludes its ground on both sides.
 */
function areaTest(copy, shape) {
  const polygons = areaPolygons(shape);
  const geometries = polygons.map(rings => ({ type: 'Polygon', coordinates: rings }));
  if (geometries.length === 0) {return null;}
  // The box of a part is the box of its exterior ring: a hole lies inside it.
  return shapeTest(copy, polygons.map(rings => ringBbox(rings[0])), geometries);
}

// A value as a number, taking the bigint a parquet int64 column decodes to and
// the Date a timestamp column decodes to along with it.
function numberOf(value) {
  if (value === null || value === undefined || value === '') {return null;}
  if (typeof value === 'bigint') {return Number(value);}
  if (value instanceof Date) {return value.getTime();}
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

// The safe range of a double, as the BigInts an int64 is tested against.
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = -MAX_SAFE_BIGINT;

// An integer as a reader types one, which is the form `numberLiteral` reads.
const TYPED_INTEGER = /^-?\d+$/;

/**
 * A value as a BigInt, when reading it as a double would lose digits: an int64
 * past the safe range, or such an integer a reader typed. Null for every other
 * value, which is every value a double holds exactly.
 *
 * `numberLiteral` emits a BigInt literal for exactly these, so the engine keeps
 * every digit rather than matching 9007199254740993 against
 * 9007199254740992. Reading both sides through `Number` here answered such a
 * filter one way locally and the other way in the SQL beside it.
 */
function bigOf(value) {
  if (typeof value === 'bigint') {
    return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT ? null : value;
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) && !Number.isSafeInteger(value) ? BigInt(value) : null;
  }
  const text = typeof value === 'string' ? value.trim() : '';
  if (!TYPED_INTEGER.test(text) || Number.isSafeInteger(Number(text))) {return null;}
  return BigInt(text);
}

// Two numbers in order when either of them is such a BigInt. A BigInt is never
// strictly equal to a number, so the equal case is read off the relational
// operators, which compare the two as the mathematical values they are.
function ascendingBig(left, right) {
  if (left < right) {return -1;}
  return left > right ? 1 : 0;
}

// A timestamp the reader typed with no zone, in either of the two forms
// `validateConditions` accepts. The engine reads one as UTC.
const ZONELESS_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

// A value as a moment in time, for a date column. A parquet timestamp decodes to
// a Date or to a number of milliseconds, and a reader types a string.
function timeOf(value) {
  if (value === null || value === undefined || value === '') {return null;}
  if (value instanceof Date) {return value.getTime();}
  if (typeof value === 'bigint') {return Number(value);}
  if (typeof value === 'number') {return value;}
  // A timestamp with no zone is UTC, which is the rule the engine's `toDate`
  // applies and the opposite of `Date.parse`, which reads one host local. A
  // reader outside UTC typing `2024-03-02T09:00:00` filtered on 08:00Z locally
  // and on 09:00Z in the SQL beside the table. A stated offset or a trailing Z
  // is honoured as it stands.
  const text = String(value);
  const time = Date.parse(ZONELESS_TIME.test(text) ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isNaN(time) ? null : time;
}

function textOf(value) {
  if (value === null || value === undefined) {return null;}
  if (value instanceof Date) {return value.toISOString();}
  return String(value);
}

// Two comparable values in order, as a comparator reports it.
function ascending(left, right) {
  if (left === right) {return 0;}
  return left < right ? -1 : 1;
}

// The kind a decoded value is, when no schema says. A parquet or Iceberg column
// decodes to one JavaScript type, so the value names its own kind: a text column
// holds strings whatever digits they spell.
function valueKind(value) {
  if (typeof value === 'number' || typeof value === 'bigint') {return 'number';}
  if (value instanceof Date) {return 'date';}
  if (typeof value === 'boolean') {return 'boolean';}
  return 'text';
}

// Whether a value is one the engine reads as NULL.
function isAbsent(value) {
  return value === null || value === undefined;
}

/**
 * The order of two values, with the rules the SQL engine applies: nulls first,
 * dates as dates, numbers as numbers and everything else as text.
 *
 * A remote read leaves this to squirreling's own ORDER BY. A copy sorts inside
 * one keystroke, so it cannot await an engine, and these are the same rules
 * written out.
 *
 * `kind` is the column's own kind — 'number', 'date', 'boolean' or 'text' — as
 * `columnKind` reports it from the schema. It decides the comparison, and the
 * values never do: a text column of codes holds '10', '9', '007' and '7', every
 * one of which parses as a number, and comparing them as numbers put '007'
 * level with '7' and ordered the column 007, 7, 9, 10 where the engine orders
 * it 007, 10, 7, 9. A sort that disagreed with the SQL beside it is the one
 * failure this whole module exists to avoid. Without a `kind` the kind of the
 * decoded values stands in, which is right for every typed column: the engine
 * is given the same values and reads their types the same way.
 */
export function compareValues(a, b, kind = null) {
  const aNull = isAbsent(a);
  const bNull = isAbsent(b);
  if (aNull && bNull) {return 0;}
  if (aNull) {return -1;}
  if (bNull) {return 1;}
  const which = kind ?? (valueKind(a) === valueKind(b) ? valueKind(a) : 'text');
  if (which === 'number' || which === 'date') {
    if (which === 'number') {
      // An int64 past the safe range of a double, which `numberOf` rounds into
      // a tie with its neighbour. See `bigOf`.
      const aBig = bigOf(a);
      const bBig = bigOf(b);
      if (aBig !== null || bBig !== null) {
        const aValue = aBig ?? numberOf(a);
        const bValue = bBig ?? numberOf(b);
        if (aValue !== null && bValue !== null) {return ascendingBig(aValue, bValue);}
      }
    }
    const read = which === 'date' ? timeOf : numberOf;
    const left = read(a);
    const right = read(b);
    if (left !== null && right !== null) {return ascending(left, right);}
  }
  if (which === 'boolean') {return ascending(Number(a === true), Number(b === true));}
  return ascending(String(textOf(a)), String(textOf(b)));
}

// The same comparison when either side is a BigInt, read off `ascendingBig`.
function compareBigs(value, target, op) {
  const order = ascendingBig(value, target);
  switch (op) {
    case OPERATORS.ne: return order !== 0;
    case OPERATORS.gt: return order > 0;
    case OPERATORS.gte: return order >= 0;
    case OPERATORS.lt: return order < 0;
    case OPERATORS.lte: return order <= 0;
    default: return order === 0;
  }
}

function compareNumbers(value, target, op) {
  switch (op) {
    case OPERATORS.ne: return value !== target;
    case OPERATORS.gt: return value > target;
    case OPERATORS.gte: return value >= target;
    case OPERATORS.lt: return value < target;
    case OPERATORS.lte: return value <= target;
    default: return value === target;
  }
}

/**
 * The test one attribute condition compiles to.
 *
 * Case for case the same semantics `sqlCondition` compiles to SQL: `contains`
 * and `starts` ignore case and match the text itself rather than a LIKE
 * pattern, a null fails every comparison, and a number is compared as a number
 * whatever the column decoded to. A copy that answered a filter differently
 * from the read that filled it would be the worst kind of wrong: the reader
 * would see one answer before the fetch and another after it.
 */
function attributeTest(copy, condition) {
  const { column, op } = condition;
  if (!copy.columns.includes(column)) {
    // A filter on a column the copy does not hold cannot be answered locally.
    // It matches nothing rather than everything, so a reader never sees rows a
    // filter should have removed.
    return () => false;
  }
  const kind = conditionValueKind(condition);
  const rows = copy.rows;
  const raw = condition.value;

  if (op === OPERATORS.isNull) {
    return index => rows[index][column] === null || rows[index][column] === undefined;
  }
  if (op === OPERATORS.notNull) {
    return index => rows[index][column] !== null && rows[index][column] !== undefined;
  }
  if (op === OPERATORS.contains || op === OPERATORS.starts) {
    const needle = String(raw ?? '').toLowerCase();
    const starts = op === OPERATORS.starts;
    return (index) => {
      const text = textOf(rows[index][column]);
      if (text === null) {return false;}
      const haystack = text.toLowerCase();
      return starts ? haystack.startsWith(needle) : haystack.includes(needle);
    };
  }
  if (kind === 'boolean') {
    const wanted = String(raw) === 'true';
    const equal = op !== OPERATORS.ne;
    return (index) => {
      const value = rows[index][column];
      // A null compares to nothing. `NULL = FALSE` and `NULL <> TRUE` are both
      // NULL in SQL and neither matches, where `Boolean(null)` is false and
      // matched both. A row with no value for the column is not a row whose
      // value is false.
      if (value === null || value === undefined) {return false;}
      return (Boolean(value) === wanted) === equal;
    };
  }
  if (kind === 'number' || kind === 'date') {
    const target = kind === 'date' ? timeOf(raw) : numberOf(raw);
    if (target === null) {return () => false;}
    const read = kind === 'date' ? timeOf : numberOf;
    // The typed target as a BigInt, when a double cannot hold it. See `bigOf`:
    // the SQL compares such an integer digit for digit, so this must too.
    const bigTarget = kind === 'number' ? bigOf(raw) : null;
    return (index) => {
      const held = rows[index][column];
      const bigValue = kind === 'number' ? bigOf(held) : null;
      if (bigValue !== null || bigTarget !== null) {
        const value = bigValue ?? numberOf(held);
        if (value === null) {return false;}
        return compareBigs(value, bigTarget ?? target, op);
      }
      const value = read(held);
      if (value === null) {return false;}
      return compareNumbers(value, target, op);
    };
  }
  // Text, and anything the builder could not type. Equality on the text is what
  // the SQL does for both.
  //
  // Trimmed, because `sqlValue` trims the literal it quotes. A reader who types
  // a trailing space gets the rows whose value is the trimmed text from the
  // engine, and an untrimmed target here got them none. The row's own value is
  // never trimmed: the engine compares the column as the column stands.
  const target = String(raw ?? '').trim();
  return (index) => {
    const text = textOf(rows[index][column]);
    if (text === null) {return false;}
    return op === OPERATORS.ne ? text !== target : text === target;
  };
}

// A typed box on the geometry column, with the operator the reader chose.
// `within` and `geoContains` are the exact predicates, so they read geometry;
// `intersects` takes the fast path in `shapeTest`.
function geometryValueTest(copy, condition) {
  const boxes = splitBbox(parseBbox(condition.value));
  if (boxes.length === 0) {return null;}
  if (condition.op === OPERATORS.intersects) {return shapeTest(copy, boxes, null);}
  const funcName = condition.op === OPERATORS.within ? 'ST_WITHIN' : 'ST_CONTAINS';
  const polygons = boxes.map(box => ringPolygon(ringFromBbox(box)));
  return (index) => {
    const geometry = copy.geometries[index];
    if (!geometry) {return false;}
    return polygons.some(polygon => polygon
      && evaluateSpatialFunc({ funcName, args: [geometry, polygon] }) === true);
  };
}

// A reprojected condition has reached the local layer, which by construction it
// cannot: `projectConditions` reprojects only for the remote read, and the copy
// holds lon/lat. Said once a page, because the mistake would otherwise read
// eastings as longitudes and quietly answer about the Gulf of Guinea.
let warnedProjected = false;
function refuseProjected(condition) {
  if (!condition?.projected) {return false;}
  if (!warnedProjected) {
    warnedProjected = true;
    console.warn(
      'workingCopy: a reprojected spatial condition reached the local filter and was dropped.'
      + ' Its coordinates are not longitudes and latitudes, so the copy cannot answer it.',
    );
  }
  return true;
}

// Every test one condition compiles to, whatever its kind.
function conditionTest(copy, condition) {
  if (refuseProjected(condition)) {return null;}
  switch (conditionType(condition)) {
    case CONDITION_EXTENT:
      return extentTest(copy, condition.bbox);
    case CONDITION_AREA:
      return areaTest(copy, conditionGeometry(condition));
    default:
      if (conditionValueKind(condition) === 'geometry' && needsValue(condition.op)) {
        return geometryValueTest(copy, condition);
      }
      if (conditionValueKind(condition) === 'geometry') {
        // IS NULL and IS NOT NULL on the geometry column, answered from the
        // geometry array rather than from the row, which no longer holds it.
        const absent = condition.op === OPERATORS.isNull;
        return index => (copy.geometries[index] === null
          || copy.geometries[index] === undefined) === absent;
      }
      return attributeTest(copy, condition);
  }
}

/**
 * Ask the copy a question. Synchronous, and the answer is exact over the rows
 * the copy holds.
 *
 * @param copy A copy, as `createWorkingCopy` builds it.
 * @param options.filters Conditions, as utils/queryBuilder.js builds them. A
 *   condition the reader has switched off or not finished is left out, exactly
 *   as the remote read leaves it out.
 * @param options.extentBbox The map view, as a lon/lat box, or null when the
 *   extent chip is off — which it is by default.
 * @param options.areaRing A lon/lat ring the reader drew, or null.
 * @param options.sort `{ column, dir }`, or null for the copy's own order.
 * @returns `{ rows, count, bounds }`. `rows` are indexes into the copy, in the
 *   order the view shows them, so a caller reads the row, its identity and its
 *   geometry through `copyRowAt`. `bounds` is the lon/lat box around the
 *   matching rows, which is what "zoom to the results" needs.
 *
 * The count is the length of `rows` and needs no qualifier: these are every
 * row of the copy that matches, not the first page of them.
 */
export function queryCopy(copy, { filters = [], extentBbox = null, areaRing = null, sort = null } = {}) {
  if (!copy) {return { rows: [], count: 0, bounds: null };}
  const tests = [];
  for (const condition of completeConditions(filters)) {
    const test = conditionTest(copy, condition);
    if (test) {tests.push(test);}
  }
  if (extentBbox) {
    const test = extentTest(copy, extentBbox);
    if (test) {tests.push(test);}
  }
  if (areaRing) {
    const test = areaTest(copy, areaRing);
    if (test) {tests.push(test);}
  }

  const total = copy.rows.length;
  const rows = [];
  let bounds = null;
  for (let index = 0; index < total; index++) {
    let matched = true;
    for (let at = 0; at < tests.length; at++) {
      if (!tests[at](index)) {matched = false; break;}
    }
    if (!matched) {continue;}
    rows.push(index);
    const west = copy.bboxes[index * 4];
    if (Number.isFinite(west)) {
      bounds = mergeBoxes(bounds, [
        west, copy.bboxes[index * 4 + 1], copy.bboxes[index * 4 + 2], copy.bboxes[index * 4 + 3],
      ]);
    }
  }

  if (sort?.column && copy.columns.includes(sort.column)) {
    const { column } = sort;
    const descending = sort.dir === 'desc';
    const values = copy.rows;
    // The column's own kind, so a text column of digits orders as text, exactly
    // as the SQL beside the table orders it. See `compareValues`.
    const kind = copy.kinds?.[column] ?? null;
    rows.sort((a, b) => {
      const left = values[a][column];
      const right = values[b][column];
      const order = compareValues(left, right, kind);
      // A tie keeps the read order, so a sort over a column of repeats does not
      // reshuffle the table on every keystroke.
      if (order === 0) {return a - b;}
      // A null stays first in both directions, where the engine puts it: it
      // decides null placement before it negates for DESC, and negates only the
      // order of two values. Negating the null case with them sent every null
      // of a descending sort to the end.
      if (isAbsent(left) || isAbsent(right)) {return order;}
      return descending ? -order : order;
    });
  }

  return { rows, count: rows.length, bounds };
}

// ---------------------------------------------------------------------------
// The default box
// ---------------------------------------------------------------------------

// A box in the data's own CRS, as a lon/lat box. The corners are transformed,
// which bends: a box in a projected CRS is not a box in lon/lat. The error is
// outward for the CRS regions a collection is published in, and this box only
// chooses where to look, so an approximation is the right cost here. A CRS
// proj4 cannot resolve yields no boxes at all, and the caller falls back to a
// sample.
function boxProjector(geoInfo) {
  const crs = geoInfo?.crs ?? null;
  if (MAP_RENDERABLE_CRS.includes(crs)) {
    return box => (Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) ? [...box] : null);
  }
  const transform = createLonLatTransform(crs, geoInfo?.crsDefinition);
  if (!transform) {return () => null;}
  return (box) => {
    if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) {return null;}
    const corners = [[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]];
    let out = null;
    for (const corner of corners) {
      let point;
      try {
        point = transform.forward(corner);
      } catch {
        return null;
      }
      if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) {return null;}
      out = mergeBoxes(out, [point[0], point[1], point[0], point[1]]);
    }
    return out;
  };
}

// One cluster of rows the footers know about: a row group, or a whole partition
// when the file states no per-group covering. `bbox` is in lon/lat.
function statisticsCells(source) {
  const geoInfo = source?.geoInfo ?? {};
  const toLonLat = boxProjector(geoInfo);
  const cells = [];
  for (const entry of source?.sources ?? source?.files ?? []) {
    if (typeof entry === 'string') {
      // A partition that was never opened. Its extent may still be cached from
      // an earlier spatial query, and that costs nothing to read.
      const cached = readExtentCache(entry);
      const box = cached?.bbox ? toLonLat(cached.bbox) : null;
      if (box) {cells.push({ bbox: box, rows: 0 });}
      continue;
    }
    const groups = entry?.metadata?.row_groups ?? [];
    let covered = 0;
    for (const group of groups) {
      const box = toLonLat(rowGroupBbox(group, entry.bboxMapping));
      if (!box) {continue;}
      covered++;
      cells.push({ bbox: box, rows: Number(group.num_rows ?? 0) });
    }
    if (covered === 0) {
      // No covering statistics. The file's own extent is one cell, which is
      // enough to prune a partition but says nothing about where inside it the
      // rows are.
      const box = toLonLat(extentOfSource(entry));
      if (box) {cells.push({ bbox: box, rows: Number(entry.metadata?.num_rows ?? 0) });}
    }
  }
  return cells;
}


function boxArea(box) {
  return box ? Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]) : 0;
}

/**
 * How much of `extent` the box covers, as a share of its area.
 *
 * Per axis rather than as a ratio of two areas, because a collection can be flat
 * in one axis and the ratio is then zero over zero. Data along a coastline or a
 * single line of latitude states an extent of no height, and every box over it
 * covers all of that height: an axis the collection does not span is an axis
 * the box fills. A ratio of areas would call such a collection unscattered
 * whatever the box, which is how a box over the whole of it would reach the map
 * labelled as a region.
 */
function extentShare(box, extent) {
  if (!box || !extent) {return 1;}
  const axis = (low, high) => {
    const span = extent[high] - extent[low];
    return span > 0 ? Math.max(0, box[high] - box[low]) / span : 1;
  };
  return Math.min(1, axis(0, 2)) * Math.min(1, axis(1, 3));
}

function boxCentre(box) {
  return [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
}

/**
 * A lon/lat box for the copy to open with, from the collection's own footers.
 *
 * The default copy is auto-fetched when a reader opens a collection too large
 * to hold whole, and the reader did not ask for it. So it must be a real place
 * and not a fiction: this picks the densest cluster the row-group statistics
 * describe and grows a box around it until it holds about `targetRows` rows.
 * The caller fetches that box as an ordinary geometry-bounded copy, draws its
 * boundary, and says "this area, N rows".
 *
 * @param source `{ sources, files, geoInfo }`, as `fetchWorkingCopy` takes.
 * @param options.targetRows Rows the box should hold. Defaults to
 *   QUERY_TARGET_ROWS.
 * @param options.scatteredShare See SCATTERED_EXTENT_SHARE.
 * @returns `{ bbox, estimatedRows, collectionBbox }`, or **null** when the
 *   statistics cannot answer: no covering and no cached extents, every box
 *   unprojectable, a collection that fits the target whole, or data so
 *   scattered that the box would cover most of it. A null is not a failure —
 *   it is the signal to fall back to a first-rows sample, labelled as one. A
 *   box this function invented over scattered data would be a lie the map
 *   draws.
 *
 * `estimatedRows` is the sum of the rows of every cell the box touches, which
 * is the same arithmetic `estimateWorkingSet` does when it prunes by a box, and
 * it is an upper bound: a row group the box clips contributes all of its rows
 * here and some of them in the read. A caller that needs the honest figure for
 * a dialog asks `estimateCopy` with the box.
 */
export function suggestDefaultBox(source, {
  targetRows = QUERY_TARGET_ROWS,
  scatteredShare = SCATTERED_EXTENT_SHARE,
} = {}) {
  const cells = statisticsCells(source).filter(cell => boxArea(cell.bbox) >= 0);
  if (cells.length === 0) {return null;}
  const collectionBbox = cells.reduce((box, cell) => mergeBoxes(box, cell.bbox), null);
  if (!collectionBbox) {return null;}
  const totalRows = cells.reduce((sum, cell) => sum + cell.rows, 0);
  // The collection fits the target, so there is nothing to choose: the caller
  // fetches it whole and the copy is the entire dataset.
  if (totalRows > 0 && totalRows <= targetRows) {return null;}

  // The densest cell is the seed. Density and not row count: the largest row
  // group of a scattered collection covers a continent, and growing from it
  // gives a box over the whole collection.
  const density = (cell) => {
    const area = boxArea(cell.bbox);
    // A cell of no area is a single point's worth of statistics, which is as
    // dense as data gets. Its rows then order the seeds.
    return area > 0 ? cell.rows / area : Number.POSITIVE_INFINITY;
  };
  let seed = cells[0];
  for (const cell of cells) {
    if (density(cell) > density(seed)
      || (density(cell) === density(seed) && cell.rows > seed.rows)) {seed = cell;}
  }

  // Grow outward from the seed, nearest cell first, until the box holds the
  // target. Nearest by the distance between centres, which keeps the box a
  // place rather than a diagonal stripe across the collection.
  const centre = boxCentre(seed.bbox);
  const ordered = cells
    .filter(cell => cell !== seed)
    .map(cell => ({
      cell,
      distance: Math.hypot(boxCentre(cell.bbox)[0] - centre[0], boxCentre(cell.bbox)[1] - centre[1]),
    }))
    .sort((a, b) => a.distance - b.distance);

  let bbox = [...seed.bbox];
  let rows = seed.rows;
  for (const { cell } of ordered) {
    if (rows >= targetRows) {break;}
    bbox = mergeBoxes(bbox, cell.bbox);
    rows += cell.rows;
  }

  // The box covers most of the collection, so it names no region. Say nothing
  // rather than draw a boundary that means nothing.
  if (extentShare(bbox, collectionBbox) > scatteredShare) {return null;}
  // Every cell the final box touches contributes, not only the ones the growth
  // walked through: that is how the read will prune, so it is the honest
  // bound.
  const estimatedRows = cells
    .filter(cell => boxesOverlap(cell.bbox, bbox))
    .reduce((sum, cell) => sum + cell.rows, 0);
  return { bbox: normalizeBbox(bbox) ?? bbox, estimatedRows, collectionBbox };
}

// ---------------------------------------------------------------------------
// Estimates
// ---------------------------------------------------------------------------

// The extent of one file entry in the data's own CRS, from its own footer when
// the caller has it open and from the cache when it does not.
function extentOf(entry) {
  if (typeof entry === 'string') {return readExtentCache(entry)?.bbox ?? null;}
  return entry?.metadata ? extentOfSource(entry) : readExtentCache(entry?.url)?.bbox ?? null;
}

/**
 * What a copy would cost: `{ rows, bytes, totalBytes, seconds, slow,
 * footerBytes, partitions, bound }`.
 *
 * `bound` is 'exact' or 'upper'. A read nothing narrows is counted exactly from
 * the footers; once a filter narrows it the read keeps the matching share of
 * each row group and the footers can only total whole groups, so the figures
 * are a ceiling. The dialog says "about" of the first and "at most" of the
 * second.
 *
 * `bytes` is what the read moves over the network, compressed. `totalBytes` is
 * what the browser then holds, decoded, over every column the copy fetches, and
 * it is the figure the budget is compared against: a caller decides whether a
 * collection comes down entire by asking whether `totalBytes` fits
 * WORKING_COPY_BYTES.
 *
 * This is the number the update dialog shows live, so it reads footers the
 * caller already has and never fetches one. Partitions that were never opened
 * are pruned by their cached extent when there is one, counted when there is
 * not, and the estimate is scaled by how many partitions the scan would cover.
 *
 * Cheap and cancellable, in that order: a reader dragging a box over a map
 * re-asks this on every frame, and an estimate that opened footers would turn
 * a live number into a progress bar.
 *
 * @param source `{ sources, files, geoInfo, columns, partitions }`.
 * @param definition The proposed definition.
 * @param options.targetRows Rows the read would aim for, or null for the whole
 *   result, which is the "everything anyway" figure.
 * @param options.budget Geometry budget the read would hold to.
 * @param options.signal Checked before the work and reported by a rejection,
 *   so a caller can drop a stale estimate.
 */
export function estimateCopy(source, definition, {
  targetRows = null,
  budget = WORKING_COPY_BYTES,
  signal = null,
} = {}) {
  if (signal?.aborted) {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    throw err;
  }
  const geoInfo = source?.geoInfo ?? {};
  const geometryColumn = geoInfo.geometryColumn ?? null;
  const conditions = definitionConditions(definition, geometryColumn);
  const opened = (source?.sources ?? []).filter(entry => entry?.metadata);
  const files = source?.files ?? [];
  const partitions = Number(source?.partitions) || files.length || opened.length || 1;

  // The query box in the data's own CRS, which is what a cached partition
  // extent is measured in. One projection serves every partition: the CRS
  // belongs to the collection, not to the file.
  const shaped = projectConditions(conditions, geoInfo);
  // Every partition the box rules out, opened or not. An opened one states its
  // own extent; an unopened one states the extent a footer pass cached for it,
  // and every footer the engine opens is cached (see `openPartition`), so a
  // collection the reader has fetched from once prunes here for nothing.
  const pruned = shaped.bbox
    ? files.filter(entry => partitionMissesBbox(extentOf(entry), shaped.bbox)).length
    : 0;
  const lanes = Math.max(1, partitions - pruned);
  // The opened partitions the box can still touch. These are the sample the
  // estimate is drawn from, and a partition the box rules out is no sample of
  // the ones it does not.
  const sample = shaped.bbox
    ? opened.filter(entry => !partitionMissesBbox(extentOf(entry), shaped.bbox))
    : opened;
  // Nothing opened survives the box, so the footers in hand say nothing about
  // the partitions that hold the answer. A box over Zimbabwe prices itself
  // against the Angola partition a preview opened, every row group of which the
  // box prunes, and the dialog then offers "about 0 rows · about 0 B" for an
  // area the reader can see data in.
  //
  // So the spatial part is dropped and the opened partitions are priced whole.
  // That is the one honest sample left: a partition the box survives is a
  // partition the box reaches into, and the copy costs no more than all of it.
  // `bound` carries the warning, and the attribute filters still apply, because
  // those prune by value and a value prunes the same way in every partition.
  const blind = sample.length === 0 && opened.length > 0;
  const estimate = estimateWorkingSet({
    sources: blind ? opened : sample,
    conditions: blind ? completeConditions(definition?.filters ?? []) : conditions,
    columns: copyColumns(source, geometryColumn),
    targetRows,
    partitions: lanes,
    maxDecodedBytes: budget,
  });
  // `estimateWorkingSet` scales by the partitions it was told about, so the
  // rows come back already multiplied. The figures below are reported as they
  // are, with `slow` the one the 15-second warning reads.
  //
  // The decoded size comes back per opened partition, so it is scaled here by
  // how many partitions the scan covers against how many were opened. An
  // unfiltered estimate pins the read's own lane count to one, and taking that
  // for the decoded size would price a collection of 58 partitions at the size
  // of its first one.
  const openedCount = Math.max(1, blind ? opened.length : sample.length || opened.length);
  return {
    rows: estimate.rows,
    bytes: estimate.bytes,
    totalBytes: estimate.decodedBytes * (lanes / openedCount),
    // The row groups the read opens, already scaled to the lanes the scan
    // covers. Each one is an awaited round trip, so this is most of `seconds`
    // on a filter that touches many groups and few bytes.
    rowGroups: estimate.rowGroups,
    seconds: estimate.seconds,
    slow: estimate.slow,
    footerBytes: estimate.footerBytes,
    partitions: lanes,
    // 'exact' or 'upper'. See `estimateWorkingSet`. A figure drawn from
    // partitions the box never touched is an upper bound whatever else is true,
    // so the dialog says "at most" and a reader can act on it.
    bound: blind ? 'upper' : estimate.bound,
  };
}

/** What a read of `bytes` over `partitions` costs. Re-exported for callers. */
export { estimateRead };

/**
 * The compressed transfer past which a copy needs an area, in bytes.
 *
 * This is a bound on the scan and not on the answer. A filter is what makes a
 * scan large: a value that matches one row in a hundred is spread over every
 * row group of the file, so the read moves the selected columns of all of them
 * and the answer that comes back is tiny. WORKING_COPY_MAX_BYTES counts the
 * decoded answer and cannot see that read at all.
 *
 * 150 MB, which is about a minute and a half at ESTIMATED_BYTES_PER_SECOND and
 * about as long a wait as a reader should be asked to commit to. It still
 * leaves a useful area selectable: over the 977 MB BAG collection a box of 10
 * to 15% of each side prunes to 11 of 93 row groups, about 95 MB, and stays
 * under this. Past it the dialog refuses "get everything" without an area.
 */
export const WORKING_COPY_MAX_TRANSFER_BYTES = 150 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Out-of-copy tests
// ---------------------------------------------------------------------------

/** Every row the definition describes is local, so any question is answerable. */
export const COVERS_INSIDE = 'inside';
/** Part of the asked area is local and part of it is not. */
export const COVERS_PARTIAL = 'partial';
/** None of the asked area is local. */
export const COVERS_OUTSIDE = 'outside';

// Whether a copy covers one polygon of the question. See `coversRing`.
//
// The copy's own boundary is its whole shape, part by part. A question lies
// inside the copy when one part contains it: the parts of a boundary are
// disjoint, so a question no single part contains is a question that reaches
// ground the copy did not read, whichever parts it touches.
function coversPolygon(copy, asked) {
  const boundaries = geometryPolygons(definitionShape(copy.definition))
    .map(rings => ({ type: 'Polygon', coordinates: rings }));
  if (boundaries.length === 0) {
    // No boundary: a sample. Its rows are the only thing it knows about.
    if (!copy.bounds) {return COVERS_OUTSIDE;}
    const reach = ringPolygon(ringFromBbox(copy.bounds));
    return intersectsGeometry(reach, asked) ? COVERS_PARTIAL : COVERS_OUTSIDE;
  }
  const contained = boundaries.some(boundary => evaluateSpatialFunc({
    funcName: 'ST_CONTAINS', args: [boundary, asked],
  }) === true);
  if (contained) {
    // The boundary covers the question, so the copy answers it — but only if the
    // copy holds every row inside that boundary. A read the budget or the row
    // rail cut short holds part of its own area, and inside is then a promise it
    // cannot keep: the reader would get a count with no qualifier over rows that
    // are missing. Partial says the copy reaches here and does not cover it,
    // which is the truth and is what makes the reader offer an Update.
    return copy.provenance?.complete === false ? COVERS_PARTIAL : COVERS_INSIDE;
  }
  return boundaries.some(boundary => intersectsGeometry(boundary, asked))
    ? COVERS_PARTIAL
    : COVERS_OUTSIDE;
}

/**
 * Whether a copy can answer for a lon/lat shape: 'inside', 'partial' or
 * 'outside'. Takes a ring or a GeoJSON Polygon or MultiPolygon, and asks the
 * copy about every part of it. See `coversBbox`.
 */
export function coversRing(copy, ring) {
  if (!copy) {return COVERS_PARTIAL;}
  if (copy.provenance?.scope === SCOPE_ENTIRE) {return COVERS_INSIDE;}
  // A ring that wraps the antimeridian is the two rings `areaRings` makes of
  // it, and the copy answers the question only if it answers both halves.
  const polygons = areaRings(ring).map(part => ringPolygon(part)).filter(Boolean);
  if (polygons.length === 0) {return COVERS_PARTIAL;}
  const answers = polygons.map(polygon => coversPolygon(copy, polygon));
  if (answers.every(answer => answer === COVERS_INSIDE)) {return COVERS_INSIDE;}
  if (answers.every(answer => answer === COVERS_OUTSIDE)) {return COVERS_OUTSIDE;}
  return COVERS_PARTIAL;
}

/**
 * Whether a copy can answer for a lon/lat box: 'inside', 'partial' or
 * 'outside'.
 *
 * This is what keeps local filtering honest. An extent chip that follows the
 * map will sooner or later be asked about ground the copy never held, and the
 * answer then has to be "the copy does not reach here", not an empty table.
 *
 * An entire copy always answers 'inside'. A subset copy is judged against its
 * own boundary, which is the shape the reader chose and the map draws. A sample
 * copy has no boundary to judge against: it answers 'partial' wherever its rows
 * reach and 'outside' beyond them, because a sample promises nothing anywhere.
 */
export function coversBbox(copy, bbox) {
  const box = normalizeBbox(bbox);
  if (!box) {return COVERS_PARTIAL;}
  return coversRing(copy, ringFromBbox(box));
}
