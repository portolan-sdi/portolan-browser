// The shape half of a query: whether a geometry column can be filtered by
// area at all, and what a lon/lat shape becomes when the column's coordinates
// are not lon/lat.
//
// A reader draws in lon/lat, because that is what a map is. A GeoParquet file
// may hold metres in a UTM zone or a national grid, and the engine compares the
// two sets of numbers as they are: a lon/lat envelope over a column of metres
// matches nothing, and the table goes blank over data the tiles plainly show.
// So the shape is reprojected into the data's own CRS before it reaches the
// SQL, and the row-group pruning uses the reprojected box.
//
// Separate from utils/parquet.js so a component can ask whether a column is
// filterable without loading hyparquet, and separate from parquetShared.js
// because this half needs proj4.

import { clampToAreaOfUse, createDomainGuard, createLonLatTransform, MAP_RENDERABLE_CRS } from './crs.js';
import {
  areaShapeFields,
  bboxCrossesDateline,
  bboxFromRing,
  closedRing,
  conditionGeometry,
  conditionRings,
  geometryPolygons,
  CONDITION_AREA,
  CONDITION_EXTENT,
  completeConditions,
  conditionType,
  conditionValueKind,
  mergeBoxes,
  needsValue,
  normalizeBbox,
  parseBbox,
  ringBbox,
  splitBbox,
} from './queryBuilder.js';

/** No geometry column in the file at all. */
export const GEOMETRY_NONE = 'noGeometry';
/** The column names a CRS proj4 cannot construct, so no shape can be built. */
export const GEOMETRY_CRS_UNKNOWN = 'unknownCrs';
/**
 * The shape would not go into the data's CRS: nothing of what the reader drew
 * is inside the ground the CRS covers, so no predicate can be compiled for it.
 */
export const GEOMETRY_SHAPE_UNPROJECTABLE = 'shapeUnprojectable';

// How many points one edge of a query shape becomes on its way into a
// projected CRS. A projection bends a straight lon/lat edge, so the corners
// alone would describe a quadrilateral that cuts the corners off the box the
// reader drew — tens of kilometres of it on a wide box. Twenty samples an edge
// hold the error under the width of a pixel at any zoom a reader draws at, and
// an 80-point ring is nothing to the SQL engine next to the rows it tests.
export const SHAPE_SAMPLES_PER_EDGE = 20;

/**
 * Whether a geometry column can be filtered by area: `{ ok, reason, crs }`.
 *
 * `ok` is true for a column whose coordinates are lon/lat, and for one in
 * another CRS that proj4 can build a transform for — the shape is reprojected
 * into that CRS (see `projectConditions`). `reason` is GEOMETRY_NONE or
 * GEOMETRY_CRS_UNKNOWN, and `crs` names the CRS the column declares, so a
 * caller can say which one it could not read.
 *
 * `geoInfo` is what `loadParquetMetadata` reports: `{ geometryColumn, crs,
 * crsDefinition }`.
 */
export function canQueryGeometry(geoInfo) {
  const crs = geoInfo?.crs ?? null;
  if (!geoInfo?.geometryColumn) {return { ok: false, reason: GEOMETRY_NONE, crs };}
  if (MAP_RENDERABLE_CRS.includes(crs)) {return { ok: true, reason: null, crs };}
  const transform = createLonLatTransform(crs, geoInfo.crsDefinition);
  return transform
    ? { ok: true, reason: null, crs }
    : { ok: false, reason: GEOMETRY_CRS_UNKNOWN, crs };
}

// Sample a segment from `a` to `b` at `samples` points, the start included and
// the end left out, so a ring of joined segments states each corner once.
function sampleSegment(a, b, samples) {
  const points = [];
  for (let i = 0; i < samples; i++) {
    const t = i / samples;
    points.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  return points;
}

// Whether a lon/lat ring still encloses ground after clipping. A ring clipped
// to a line or a point describes nothing, and the ring it reprojects to would
// prune every row group away.
function hasArea(points) {
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return Math.max(...xs) > Math.min(...xs) && Math.max(...ys) > Math.min(...ys);
}

/**
 * A lon/lat ring densified and reprojected into the transform's source CRS, or
 * null when nothing usable is left of it.
 *
 * `transform` is what `createLonLatTransform` builds, which runs data → lon/lat
 * forward, so the way in is `inverse`.
 *
 * `guard` is what `createDomainGuard` builds. Its area of use is in lon/lat
 * degrees, which for this direction is the *input* domain, and the ring is
 * clipped into it before a single point is transformed. That is not a nicety:
 * a map view capture reaches ±90, and Web Mercator has no answer for ±90 —
 * proj4 returns NaN, and a UTM zone returns finite numbers that describe
 * somewhere else. Either way the box the reader drew would be lost, and the
 * table would answer over the wrong rows or over none.
 *
 * Null when the clipped ring encloses no ground, which is what a shape drawn
 * entirely outside the CRS's own region clips down to.
 */
export function projectRing(ring, transform, samples = SHAPE_SAMPLES_PER_EDGE, guard = null) {
  const points = closedRing(ring);
  if (!points || !transform) {return null;}
  const clipped = points.map(([lon, lat]) => clampToAreaOfUse(guard, lon, lat));
  if (!hasArea(clipped)) {return null;}
  const dense = [];
  for (let i = 0; i < clipped.length - 1; i++) {
    dense.push(...sampleSegment(clipped[i], clipped[i + 1], Math.max(1, samples)));
  }
  dense.push(clipped.at(-1));
  const projected = [];
  for (const [lon, lat] of dense) {
    let point;
    try {
      point = transform.inverse([lon, lat]);
    } catch {
      return null;
    }
    if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
      return null;
    }
    projected.push([point[0], point[1]]);
  }
  const closed = closedRing(projected);
  return closed && hasArea(closed) ? closed : null;
}

/**
 * The polygons a spatial condition covers, in lon/lat, each as
 * `[exterior, …holes]`. A box that crosses the antimeridian is the two
 * rectangles it is. An empty list for a condition that carries no shape.
 *
 * Grouped per polygon and not flattened to a list of rings, because a hole is
 * ground the shape excludes: reprojected as a polygon of its own it would be
 * ORed back in, and the shape would gain the ground it was drawn to leave out.
 */
function lonLatPolygons(condition) {
  const boxes = (box) => splitBbox(box)
    .map(([west, south, east, north]) => closedRing([
      [west, south], [east, south], [east, north], [west, north],
    ]))
    .filter(Boolean)
    .map(ring => [ring]);
  switch (conditionType(condition)) {
    case CONDITION_EXTENT:
      return boxes(condition.bbox);
    case CONDITION_AREA:
      return geometryPolygons(conditionGeometry(condition));
    default:
      if (conditionValueKind(condition) !== 'geometry' || !needsValue(condition.op)) {return [];}
      return boxes(parseBbox(condition.value));
  }
}

// Whether a condition's shape wraps the antimeridian, which makes it two
// shapes. A drawn ring is taken as crossing only when its own box says so.
function crossesDateline(condition) {
  switch (conditionType(condition)) {
    case CONDITION_EXTENT:
      return bboxCrossesDateline(condition.bbox);
    case CONDITION_AREA: {
      // The box around every ring of the shape, which for a shape of several
      // parts is the box around all of them.
      const box = conditionRings(condition).map(ringBbox).reduce(mergeBoxes, null);
      return Boolean(box) && bboxCrossesDateline(normalizeBbox(box));
    }
    default:
      return conditionValueKind(condition) === 'geometry' && needsValue(condition.op)
        && bboxCrossesDateline(parseBbox(condition.value));
  }
}

/**
 * The box of the first spatial condition, for row-group pruning, or null when
 * no condition can be pruned by.
 *
 * Pruning is all it does: a group the box keeps is read whole, and the
 * conditions still filter its rows. The first spatial condition wins — two of
 * them would both have to hold, so pruning by either is correct.
 *
 * A box that crosses the antimeridian prunes nothing: it is two boxes, and the
 * covering statistics of a row group are one.
 */
export function firstPruneBbox(conditions) {
  for (const condition of completeConditions(conditions)) {
    if (condition.projected) {
      // A reprojected shape may be two rings, one each side of the
      // antimeridian. They OR in the SQL, so the box that prunes for them is
      // the one that covers both.
      const box = conditionRings(condition).map(ringBbox).reduce(mergeBoxes, null);
      if (box) {return box;}
      continue;
    }
    const type = conditionType(condition);
    let box = null;
    if (type === CONDITION_EXTENT) {box = normalizeBbox(condition.bbox);}
    else if (type === CONDITION_AREA) {
      // Every ring of the shape, because a box covering only its first part
      // would prune away the groups that hold the others — and pruning may
      // only ever keep more than the query needs, never less.
      const rings = conditionRings(condition);
      box = rings.length === 1
        ? bboxFromRing(rings[0])
        : normalizeBbox(rings.map(ringBbox).reduce(mergeBoxes, null));
    }
    else if (conditionValueKind(condition) === 'geometry' && needsValue(condition.op)) {
      box = normalizeBbox(parseBbox(condition.value));
    }
    if (box) {return box[0] > box[2] ? null : box;}
  }
  return null;
}

/**
 * The conditions a read runs, with every spatial shape moved into the data's
 * own CRS.
 *
 * Returns `{ conditions, bbox, reprojected, ok, reason }`.
 *
 * - `conditions` are the conditions to compile. For a lon/lat column they are
 *   the ones that came in, untouched. For a projected column each spatial
 *   condition becomes one `area` condition marked `projected`, carrying the
 *   densified reprojected shape in the `ring` and `geometry` pair that
 *   `areaShapeFields` writes — a box that crosses the antimeridian reprojects
 *   into two parts, and a MultiPolygon is one shape that either part satisfies.
 *   As with any area condition, `geometry` is absent when the shape is a single
 *   ring that `ring` already describes.
 * - `bbox` is the box for row-group pruning, in the data's own units, or null
 *   when the shapes cannot be pruned by. A shape that crosses the antimeridian
 *   reprojects into two rings whose joint box can cover most of the CRS, so
 *   such a query is scanned without pruning: slower, and right.
 * - `reprojected` is the CRS the shapes were moved into, or null.
 * - `ok` is false with a `reason` when no predicate can be compiled for a shape
 *   the caller gave: GEOMETRY_NONE or GEOMETRY_CRS_UNKNOWN from
 *   `canQueryGeometry`, or GEOMETRY_SHAPE_UNPROJECTABLE when the shape does not
 *   go into the data's CRS at all. The conditions then come back as they came
 *   in, for a caller that still wants the attribute filters.
 *
 * The contract a caller has to hold to: **a spatial condition is never
 * silently dropped.** Compiling the attribute filters alone and leaving the
 * shape out would answer over the whole collection — every row of a continent
 * for a reader who drew a box round one town — and nothing in the answer would
 * say so. So when a shape cannot be compiled `ok` is false, and a caller must
 * either refuse to run or tell the reader that the area was not applied. `ok`
 * true means every shape in `conditions` is in the SQL.
 *
 * A condition on a column other than the geometry column passes through: only
 * the shapes are in a CRS.
 */
export function projectConditions(conditions, geoInfo) {
  const list = completeConditions(conditions);
  const gate = canQueryGeometry(geoInfo);
  const crs = geoInfo?.crs ?? null;
  const spatial = condition => lonLatPolygons(condition).length > 0
    && condition.column === geoInfo?.geometryColumn;

  // No shape to move, or a column already in lon/lat: the conditions compile as
  // they are. Whether the column could hold a shape is beside the point when
  // none of the conditions carries one.
  if (!list.some(spatial) || MAP_RENDERABLE_CRS.includes(crs)) {
    return { conditions: list, bbox: firstPruneBbox(list), reprojected: null, ok: true, reason: null };
  }
  if (!gate.ok) {
    return { conditions: list, bbox: null, reprojected: null, ok: false, reason: gate.reason };
  }

  const transform = createLonLatTransform(crs, geoInfo.crsDefinition);
  const guard = createDomainGuard(crs, geoInfo.crsDefinition);
  const out = [];
  let bbox = null;
  let prunable = true;
  for (const condition of list) {
    if (!spatial(condition)) {
      out.push(condition);
      continue;
    }
    const polygons = lonLatPolygons(condition);
    if (crossesDateline(condition)) {prunable = false;}
    // Per polygon, and the exterior ring decides: a part whose exterior does
    // not go into this CRS is not in the answer at all, so its holes are not
    // either. A hole that alone fails to project is dropped and the part keeps
    // its ground, which is the generous reading — a filter must never lose rows
    // the reader's shape covers.
    const project = ring => projectRing(ring, transform, SHAPE_SAMPLES_PER_EDGE, guard);
    const projected = polygons
      .map((rings) => {
        const exterior = project(rings[0]);
        if (!exterior) {return null;}
        return [exterior, ...rings.slice(1).map(project).filter(Boolean)];
      })
      .filter(Boolean);
    if (projected.length === 0) {
      // Nothing of the shape is inside the ground this CRS covers. Dropping the
      // condition and carrying on would run the attribute filters over the
      // whole collection and call the result the reader's area, so the caller
      // is told instead.
      return {
        conditions: list,
        bbox: null,
        reprojected: null,
        ok: false,
        reason: GEOMETRY_SHAPE_UNPROJECTABLE,
      };
    }
    // The reprojected parts are one shape, and the condition's `ring` and
    // `geometry` come from the one writer of that pair — the same call a drawn
    // or picked area goes through. The numbers are eastings and northings here
    // rather than longitudes, but nothing in `areaShapeFields` reads them as
    // degrees: it closes the rings, keeps the whole shape when there is more
    // than one ring to keep, and ranks the parts by the ground their exterior
    // rings enclose, which is as true of metres as of degrees. So the two
    // halves of a reprojected crossing box stay the two parts of one
    // MultiPolygon — as two conditions they would AND, and no row lies in both.
    const shape = projected.length === 1
      ? { type: 'Polygon', coordinates: projected[0] }
      : { type: 'MultiPolygon', coordinates: projected };
    out.push({
      id: condition.id,
      kind: CONDITION_AREA,
      enabled: true,
      column: condition.column,
      ...areaShapeFields(shape),
      projected: true,
    });
    for (const ring of projected.flat()) {
      bbox = mergeBoxes(bbox, ringBbox(ring));
    }
  }
  return {
    conditions: out,
    bbox: prunable ? bbox : null,
    reprojected: crs,
    ok: true,
    reason: null,
  };
}
