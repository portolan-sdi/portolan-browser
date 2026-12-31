// A simple query: a list of conditions that all must hold, an order, and a row
// cap. The Iceberg and the GeoParquet viewers share this model, so the reader
// sees one set of filter chips for both formats. This module has no
// dependencies, so the map layer and the loaders can import it without pulling
// in icebird or hyparquet.
//
// A condition is `{ id, kind, enabled, ... }`. `kind` says what the condition
// filters on:
//
// - `attribute`: one column against a value, as `{ column, valueKind, op,
//   value }`. `valueKind` is the column kind from `columnKind`, and the viewer
//   stores it in the condition so the loaders do not need the schema to read
//   the value.
// - `extent`: the map view, as `{ column, bbox: [west, south, east, north] }`.
//   It compiles through the same envelope path a typed box does.
// - `area`: a shape the reader drew or picked, as `{ column, ring: [[x, y], …],
//   geometry }`. `ring` is the exterior ring of the shape's largest part, which
//   is what the outline and the drawing tool read; `geometry` is the whole
//   shape as a GeoJSON Polygon or MultiPolygon, and is what the compilers read.
//   A rectangle or a hand-drawn ring has no `geometry` of its own, because a
//   single ring *is* the polygon. See `areaShapeFields`.
//
// A condition with `enabled: false` is one the reader switched off without
// removing: it stays in the chip bar, dimmed, and no compiler reads it.
//
// A condition from before this model has no `kind` of its own and carries the
// column kind in `kind`. Every reader below goes through `conditionType` and
// `conditionValueKind`, so such a condition still compiles as an attribute
// filter. The map layer stores conditions in its own state, so it can hand one
// back after the viewer has moved on.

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
export const QUERY_ERROR_AREA = 'invalidArea';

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

/**
 * The columns "Add filter" offers: every filterable column but the geometry.
 *
 * A geometry column is filtered by area, through "Add geometry", which captures
 * a box or a drawn ring. Offering it beside the attribute columns asked the
 * reader to type four numbers into a text box, which is not what anyone wants
 * of a map.
 */
export function attributeColumns(fields) {
  return filterableColumns(fields).filter(column => column.kind !== 'geometry');
}

export function needsValue(op) {
  return !NULL_CHECKS.includes(op);
}


function parseNumber(value) {
  const text = String(value).trim();
  const number = Number(text);
  return text !== '' && Number.isFinite(number) ? number : null;
}

// The four numbers of a box, in the order they were written, or null when the
// value is not four numbers. `parseBbox` adds the rule that the corners run
// south-west to north-east; the longitude helpers below do not, because a west
// edge east of the east edge is how a box states that it crosses the
// antimeridian.
function bboxNumbers(value) {
  const parts = Array.isArray(value) ? value : String(value).trim().split(/[\s,]+/);
  if (parts.length !== 4) {return null;}
  const box = parts.map(Number);
  return box.every(Number.isFinite) ? box : null;
}

/**
 * A box from text: `xmin, ymin, xmax, ymax` in lon/lat, split by commas or
 * spaces. An array of four numbers, which is how the extent chip holds the map
 * view, is taken as it is. Returns the four numbers or null when the value is
 * not a box.
 */
export function parseBbox(value) {
  const box = bboxNumbers(value);
  if (!box) {return null;}
  const [xmin, ymin, xmax, ymax] = box;
  return xmin <= xmax && ymin <= ymax ? box : null;
}

// Every longitude on the planet, and every latitude. A box of 360 degrees or
// more covers all of it.
const WORLD_BBOX = [-180, -90, 180, 90];
const FULL_TURN = 360;
const HALF_TURN = 180;

/**
 * A longitude folded into [-180, 180]. The map view has no such bound: a reader
 * can pan east without end, and the map then reports a west edge of 190 or
 * more. Every longitude the builder compiles goes through this. Null when the
 * value is not a number. A value of exactly 180 or -180 is kept as it is, so
 * the two edges of a box split at the antimeridian keep their sides.
 */
export function normalizeLongitude(lon) {
  const value = Number(lon);
  if (!Number.isFinite(value)) {return null;}
  if (value >= -HALF_TURN && value <= HALF_TURN) {return value;}
  return ((value + HALF_TURN) % FULL_TURN + FULL_TURN) % FULL_TURN - HALF_TURN;
}

function clampLatitude(lat) {
  return Math.min(90, Math.max(-90, lat));
}

/**
 * A box in the numbers the engine reads, as `[west, south, east, north]`, from
 * a box in the numbers the map reports. Takes the same values `parseBbox` does.
 * Latitudes are clamped to the poles and both longitudes are folded into
 * [-180, 180].
 *
 * A west edge east of the east edge means the box crosses the antimeridian.
 * That is one box over two sides of the map, and `splitBbox` turns it into the
 * two boxes a query needs. A box that spans a full turn or more covers the
 * whole world, which is what a reader who zoomed out asks for. Null when the
 * value is not four numbers.
 */
export function normalizeBbox(value) {
  const box = bboxNumbers(value);
  if (!box) {return null;}
  const [west, south, east, north] = box;
  if (Math.abs(east - west) >= FULL_TURN) {return [...WORLD_BBOX];}
  return [
    normalizeLongitude(west),
    clampLatitude(Math.min(south, north)),
    normalizeLongitude(east),
    clampLatitude(Math.max(south, north)),
  ];
}

// Whether a box covers two sides of the map, which it states by putting its
// west edge east of its east edge.
export function bboxCrossesDateline(bbox) {
  const box = normalizeBbox(bbox);
  return Boolean(box) && box[0] > box[2];
}

/**
 * A box as the boxes a query can read: one box, or the two halves of a box that
 * crosses the antimeridian. Each half stops at the antimeridian, so neither
 * crosses it and a filter can OR them. An empty list for a value that is not a
 * box.
 */
export function splitBbox(bbox) {
  const box = normalizeBbox(bbox);
  if (!box) {return [];}
  const [west, south, east, north] = box;
  if (west <= east) {return [box];}
  return [[west, south, HALF_TURN, north], [-HALF_TURN, south, east, north]];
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

// The smallest ring a polygon can have: three distinct corners, plus the
// repeat of the first that closes it.
const MIN_RING_POINTS = 3;

/**
 * The ring of a drawn area as a closed list of `[x, y]` pairs, or null when it
 * is not a ring. A ring the caller left open — the drawing tools hand back the
 * corners the reader clicked — is closed here, because WKT states the first
 * point again at the end.
 */
export function closedRing(ring) {
  if (!Array.isArray(ring) || ring.length < MIN_RING_POINTS) {return null;}
  const points = ring.map(point => (Array.isArray(point) ? point.slice(0, 2).map(Number) : [NaN, NaN]));
  if (!points.every(point => point.length === 2 && point.every(Number.isFinite))) {return null;}
  const first = points[0];
  const last = points.at(-1);
  const closed = first[0] === last[0] && first[1] === last[1] ? points : [...points, first];
  // The repeat of the first point is not a corner, so a closed ring of three
  // points draws a line and not an area.
  return closed.length > MIN_RING_POINTS ? closed : null;
}

/**
 * The ring of a rectangle the reader drew, from the box the drawing tool hands
 * back as `[west, south, east, north]`. The corners run counter-clockwise from
 * the south-west, and `closedRing` closes it. Null when the box is not a box.
 *
 * A rectangle is a polygon here and not a box of its own, so one kind of chip
 * covers every area a reader can draw. A box that the reader typed is a
 * different thing: it filters one column against four numbers they chose, and
 * it keeps the `geometry` operators that let them say how.
 */
export function ringFromBbox(bbox) {
  const box = parseBbox(bbox);
  if (!box) {return null;}
  const [west, south, east, north] = box;
  return closedRing([[west, south], [east, south], [east, north], [west, north]]);
}

// Whether a closed ring is the rectangle `ringFromBbox` builds: five points
// that run south-west, south-east, north-east, north-west, and back to the
// first. The two west corners share a longitude, as do the two east corners.
function rectangleRing(points) {
  if (points.length !== 5) {return false;}
  const [sw, se, ne, nw] = points;
  return sw[0] === nw[0] && se[0] === ne[0] && sw[1] === se[1] && ne[1] === nw[1];
}

/**
 * The box around a ring, as `[west, south, east, north]`, normalized. The
 * drawing tool shows the area a chip holds through this, so clicking a
 * drawn-area chip re-opens the rectangle the reader drew. Null when the ring is
 * not a ring.
 *
 * A rectangle gives up its box by its own vertex order and not by the smallest
 * and largest number in it. The two differ over the antimeridian: a rectangle
 * whose east corners are numerically west of its west corners is a box that
 * crosses, and the smallest and largest number in it describe the exact
 * complement, which is all of the world but the strip the reader drew.
 */
export function bboxFromRing(ring) {
  const points = closedRing(ring);
  if (!points) {return null;}
  if (rectangleRing(points)) {
    const [sw, se, ne] = points;
    return normalizeBbox([sw[0], sw[1], se[0], ne[1]]);
  }
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return normalizeBbox([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
}

/**
 * The box around a ring in the ring's own numbers, as
 * `[xmin, ymin, xmax, ymax]`, with none of the lon/lat rules `bboxFromRing`
 * applies. Null when the ring is not a ring.
 *
 * A query shape reprojected into the data's own CRS is metres or feet, not
 * degrees: folding its x values into [-180, 180] and clamping its y values to
 * the poles would turn a box over one UTM zone into a box over nothing. Such a
 * ring is marked `projected` and read through this instead.
 */
export function ringBbox(ring) {
  const points = closedRing(ring);
  if (!points) {return null;}
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

// ---------------------------------------------------------------------------
// Polygons
//
// A drawn rectangle is one ring. A polygon the reader drew is one ring. A
// boundary the place search returned is a Polygon with holes or a MultiPolygon
// of dozens of parts — a country with islands, an enclave inside a region. The
// model below carries all of them as one normalized GeoJSON geometry, so one
// code path compiles every area a reader can ask for.
// ---------------------------------------------------------------------------

// Whether a value reads as a ring: a list whose first entry is a position,
// which is a list of numbers rather than of lists.
function isRing(value) {
  return Array.isArray(value) && Array.isArray(value[0]) && !Array.isArray(value[0][0]);
}

/**
 * A list of rings as the closed rings of one polygon, the exterior first. Null
 * when the exterior ring is not a ring: a polygon *is* its exterior ring, so
 * there is nothing left to describe. A hole that is not a ring is dropped,
 * because the shape without it is the shape the reader can see.
 */
function closedRings(rings) {
  if (!Array.isArray(rings) || rings.length === 0) {return null;}
  const exterior = closedRing(rings[0]);
  if (!exterior) {return null;}
  return [exterior, ...rings.slice(1).map(closedRing).filter(Boolean)];
}

/**
 * A shape as a normalized GeoJSON Polygon or MultiPolygon with every ring
 * closed, or null when it describes no area.
 *
 * Takes a closed or open ring, a GeoJSON Polygon or MultiPolygon, anything
 * wrapping one in `geometry` — a GeoJSON Feature, or the `Area` the drawing
 * tools and the place search hand back — and a plain list of rings, which is
 * how a caller states a shape of several parts without naming a type. A
 * MultiPolygon of one part comes back
 * as the Polygon it is, so two shapes that cover the same ground compile to the
 * same text and key the same.
 */
export function areaGeometry(shape) {
  if (!shape) {return null;}
  if (isRing(shape)) {
    const rings = closedRings([shape]);
    return rings ? { type: 'Polygon', coordinates: rings } : null;
  }
  // A Feature or an Area wraps the geometry. `filterGeometry` is the Area's own
  // name for the shape meant for filtering; a caller that has one passes it.
  if (!Array.isArray(shape) && shape.geometry) {return areaGeometry(shape.geometry);}
  const multi = (list) => {
    const polygons = (Array.isArray(list) ? list : []).map(closedRings).filter(Boolean);
    if (polygons.length === 0) {return null;}
    return polygons.length === 1
      ? { type: 'Polygon', coordinates: polygons[0] }
      : { type: 'MultiPolygon', coordinates: polygons };
  };
  if (shape.type === 'Polygon') {
    const rings = closedRings(shape.coordinates);
    return rings ? { type: 'Polygon', coordinates: rings } : null;
  }
  if (shape.type === 'MultiPolygon') {return multi(shape.coordinates);}
  // A list of rings: each is a polygon of its own, so the list reads as the
  // MultiPolygon of its parts and not as one polygon with holes.
  if (Array.isArray(shape) && shape.every(isRing)) {return multi(shape.map(ring => [ring]));}
  return null;
}

/**
 * The shape an area condition covers, as a normalized GeoJSON Polygon or
 * MultiPolygon in the condition's own coordinates, or null for a condition
 * carrying no shape yet.
 *
 * `geometry` is the whole shape and wins. `rings` is the fallback for a
 * condition built by hand from a list of rings, each a polygon of its own: a
 * row matches when it meets *either*, which is what a MultiPolygon says.
 * Nothing in the app writes it — `areaShapeFields` writes `ring` and `geometry`
 * and nothing else — so it is here for a caller that assembles a condition
 * itself. `ring` alone is every condition written before this existed, and the
 * rectangle the drawing tool still makes.
 */
export function conditionGeometry(condition) {
  if (condition?.geometry) {return areaGeometry(condition.geometry);}
  const rings = condition?.rings;
  if (Array.isArray(rings) && rings.length > 0) {return areaGeometry(rings);}
  return areaGeometry(condition?.ring ?? null);
}

/**
 * The polygons of a shape, each as `[exterior, …holes]`. A Polygon is a list of
 * one. The local tests read this, because a row matches a MultiPolygon exactly
 * when it matches one of its parts (see `decompose` in squirreling).
 */
export function geometryPolygons(shape) {
  const geometry = areaGeometry(shape);
  if (!geometry) {return [];}
  return geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
}

/**
 * The rings a spatial condition covers, as a flat list: every exterior ring and
 * every hole. `firstPruneBbox` folds their boxes together, and the box around a
 * shape is the box around all of its rings.
 *
 * A condition that carries a single `ring` reads as a list of one, uncleaned,
 * which is what every caller written before polygons existed expects. A
 * hand-built condition's `rings` reads as the list it is — see
 * `conditionGeometry` for why that fallback is here.
 */
export function conditionRings(condition) {
  if (condition?.geometry) {return geometryPolygons(condition.geometry).flat();}
  const rings = condition?.rings;
  if (Array.isArray(rings) && rings.length > 0) {return rings;}
  return condition?.ring ? [condition.ring] : [];
}

// The ground a closed ring encloses, by the shoelace formula, in the units of
// the ring's own coordinates squared. The sign of the sum says which way the
// ring winds, which is nothing to do with how big it is, so the result is
// absolute.
function ringArea(ring) {
  let twice = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    twice += x1 * y2 - x2 * y1;
  }
  return Math.abs(twice) / 2;
}

/**
 * The part of a shape to outline: the one whose exterior ring comes out
 * largest. `polygons` is what `geometryPolygons` returns, and the answer is one
 * of its entries, `[exterior, …holes]`.
 *
 * "Largest" here means the greatest `ringArea` of the exterior ring, measured
 * in the shape's own coordinates — square degrees for a boundary in lon/lat,
 * square metres for a shape already reprojected into the data's CRS. In degrees
 * that number is not an area: a degree of longitude narrows towards the poles,
 * so the figure runs high by about 1/cos(latitude) and two parts far apart in
 * latitude can come out in the wrong order. That is accepted on purpose. The
 * ranking picks which part the map outlines and the edit tool opens, where
 * being one part out is a cosmetic surprise and not a wrong answer, and a true
 * area on the ellipsoid would need a projection in a module that deliberately
 * has none. Holes are not subtracted either, for the same reason: a part is as
 * big as the ring around it.
 *
 * Ties keep the earlier part, so a shape whose parts come out the same size
 * outlines the one it lists first — which is what every such shape did before
 * this ranking existed.
 */
function largestPart(polygons) {
  let best = polygons[0];
  let bestArea = ringArea(polygons[0][0]);
  for (const rings of polygons.slice(1)) {
    const area = ringArea(rings[0]);
    if (area > bestArea) {
      bestArea = area;
      best = rings;
    }
  }
  return best;
}

/**
 * The `ring` and `geometry` an area condition holds for a shape.
 *
 * One writer for both fields, so the two can never disagree: a caller that set
 * `ring` and left a `geometry` from an earlier shape standing would filter on
 * the shape the reader replaced. Every maker and editor of an area condition
 * goes through this, `projectConditions` in queryShape.js included.
 *
 * `geometry` is null for a shape that is one ring, because such a shape is
 * fully described by `ring` and the compilers read it there. `ring` is the
 * exterior ring of the shape's largest part, which is what the outline on the
 * map and the drawing tool read — see `createEditTool`, which edits one ring
 * too. Largest and not first, because a country whose file lists a small
 * offshore island before the mainland would otherwise hand the reader the
 * island to look at and to edit. See `largestPart` for what "largest" means.
 */
export function areaShapeFields(shape) {
  if (isRing(shape)) {return { ring: shape, geometry: null };}
  const geometry = areaGeometry(shape);
  if (!geometry) {return { ring: null, geometry: null };}
  const polygons = geometryPolygons(geometry);
  const single = geometry.type === 'Polygon' && polygons[0].length === 1;
  return { ring: largestPart(polygons)[0], geometry: single ? null : geometry };
}

/**
 * The smallest box covering two boxes, each `[xmin, ymin, xmax, ymax]`. Either
 * may be null, which is how a caller folds a list.
 */
export function mergeBoxes(a, b) {
  if (!a) {return b ?? null;}
  if (!b) {return a;}
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

// One ring as the bracketed coordinate list WKT puts inside a polygon.
function ringWkt(ring) {
  return `(${ring.map(([x, y]) => `${x} ${y}`).join(', ')})`;
}

// The rings of one polygon, exterior first, as WKT reads them.
function polygonBody(rings) {
  return `(${rings.map(ringWkt).join(', ')})`;
}

/**
 * A ring as a WKT polygon, such as `POLYGON ((0 0, 1 0, 1 1, 0 0))`. The
 * engine reads it through ST_GEOMFROMTEXT. There is nothing to escape: every
 * coordinate is a finite number by the time `closedRing` has passed it, so the
 * text this builds holds digits, signs, dots, spaces and commas and nothing
 * else — which is what keeps a drawn area out of the quoting rules the value
 * of an attribute filter goes through.
 */
export function polygonWkt(ring) {
  const points = closedRing(ring);
  if (!points) {return null;}
  return `POLYGON (${ringWkt(points)})`;
}

/**
 * A shape as WKT: `POLYGON ((…), (…))` for a polygon with holes, and
 * `MULTIPOLYGON (((…)), ((…)))` for a shape of several parts. The engine reads
 * both through ST_GEOMFROMTEXT and decomposes a MultiPolygon into its parts, so
 * a row matches the shape exactly when it matches one of them — which is what
 * the local tests do part by part. Null when the value describes no area.
 *
 * There is nothing to escape here either: see `polygonWkt`.
 */
export function geometryWkt(shape) {
  const geometry = areaGeometry(shape);
  if (!geometry) {return null;}
  if (geometry.type === 'Polygon') {return `POLYGON ${polygonBody(geometry.coordinates)}`;}
  return `MULTIPOLYGON (${geometry.coordinates.map(polygonBody).join(', ')})`;
}

// The three kinds of condition. `attribute` filters a column, `extent` the map
// view, `area` a polygon the reader drew.
export const CONDITION_ATTRIBUTE = 'attribute';
export const CONDITION_EXTENT = 'extent';
export const CONDITION_AREA = 'area';

const CONDITION_KINDS = [CONDITION_ATTRIBUTE, CONDITION_EXTENT, CONDITION_AREA];

// The row cap a query state carries when its owner names none. A preview
// overrides it with the working-set target of the deployment (see
// QUERY_TARGET_ROWS in utils/parquetShared.js); this module stays free of the
// configuration, so it keeps a plain default of its own.
export const DEFAULT_LIMIT = 100;

let nextConditionId = 0;

// A key for a chip, unique within one page. The chip bar keys its list by it,
// so editing a condition does not re-create its popover.
export function newConditionId() {
  nextConditionId += 1;
  return nextConditionId;
}

/**
 * What a condition filters on: `attribute`, `extent` or `area`. A condition
 * written against the older model carries its column kind in `kind`, which is
 * none of the three, and is an attribute filter.
 */
export function conditionType(condition) {
  const kind = condition?.kind;
  return CONDITION_KINDS.includes(kind) ? kind : CONDITION_ATTRIBUTE;
}

// The column kind an attribute condition compares against. Falls back to the
// older model, which kept it in `kind`.
export function conditionValueKind(condition) {
  if (condition?.valueKind) {return condition.valueKind;}
  const kind = condition?.kind;
  return CONDITION_KINDS.includes(kind) ? 'other' : (kind ?? 'other');
}

// A condition the reader has switched off stays in the bar and out of the SQL.
export function isEnabledCondition(condition) {
  return condition?.enabled !== false;
}

// The empty query: no conditions, no order, the default row cap.
export function createQueryState({ limit = DEFAULT_LIMIT } = {}) {
  return { conditions: [], sort: null, limit };
}

export function createAttributeCondition(column, type) {
  const valueKind = columnKind(type);
  return {
    id: newConditionId(),
    kind: CONDITION_ATTRIBUTE,
    enabled: true,
    column,
    valueKind,
    op: OPERATORS_BY_KIND[valueKind]?.[0] ?? OPERATORS.eq,
    value: valueKind === 'boolean' ? 'true' : '',
  };
}

export function createExtentCondition(column, bbox) {
  return { id: newConditionId(), kind: CONDITION_EXTENT, enabled: true, column, bbox: bbox ?? null };
}

/**
 * A condition filtering a column by an area. `shape` is anything
 * `areaShapeFields` reads: the ring of a drawn rectangle or polygon, or the
 * GeoJSON Polygon/MultiPolygon of a boundary the reader picked.
 *
 * `name` is what the reader called the area, which for a boundary from the
 * place search is the place's own name. The chip reads it (see `chipLabel` in
 * ConditionChips), and so does the filter list of the download dialog: "Bern"
 * says what the filter is, where "Drawn area" says only that there is one. A
 * shape with no name of its own — everything drawn by hand — carries null, and
 * the bar names it for what it is.
 *
 * No compiler reads it: it is not part of `conditionsKey` either, so naming an
 * area never makes the rows on screen look out of date.
 */
export function createAreaCondition(column, shape, name = null) {
  return {
    id: newConditionId(),
    kind: CONDITION_AREA,
    enabled: true,
    column,
    name: name ?? null,
    ...areaShapeFields(shape ?? null),
  };
}

// A condition the reader has finished. An incomplete chip is a chip in
// progress, and a query leaves it out.
export function isCompleteCondition(condition) {
  switch (conditionType(condition)) {
    // The map view, unlike a typed box, is normalized before it reaches the
    // chip, and a view that crosses the antimeridian states that by putting its
    // west edge east of its east edge. `parseBbox` rejects such a box on
    // purpose; the extent chip must not, because the compilers read it through
    // `splitBbox`, which takes a crossing box as the two boxes it is.
    case CONDITION_EXTENT:
      return Boolean(condition.column) && normalizeBbox(condition.bbox) !== null;
    case CONDITION_AREA:
      return Boolean(condition.column) && conditionGeometry(condition) !== null;
    default:
      if (!condition?.column || !condition.op) {return false;}
      if (!needsValue(condition.op)) {return true;}
      if (String(condition.value ?? '').trim() === '') {return false;}
      // A box is finished only once it reads as a box. "1,2" is a reader half
      // way through typing four numbers, so it is a chip in progress and no
      // compiler reads it.
      if (conditionValueKind(condition) === 'geometry') {return parseBbox(condition.value) !== null;}
      return true;
  }
}

// The conditions a compiler reads: enabled, and finished. Every caller of this
// module filters through it, so switching a chip off takes its condition out of
// the table, the count, the map and the SQL at once.
export function completeConditions(conditions) {
  return (conditions ?? []).filter(condition => isEnabledCondition(condition) && isCompleteCondition(condition));
}

function parseDate(value) {
  const text = String(value).trim();
  if (!ENGINE_DATE_PREFIX.test(text)) {return null;}
  const time = Date.parse(text);
  return Number.isNaN(time) ? null : time;
}

/**
 * The first problem in the conditions, or null. The result is
 * `{ index, reason }` with a `QUERY_ERROR_*` reason, so the viewer can name the
 * chip. `index` counts the conditions as the chip bar shows them, the disabled
 * ones included, because the reader is being pointed at a chip.
 *
 * A chip the reader has not finished is not a problem: it carries no value, no
 * box or no ring yet, it compiles to nothing, and saying so would scold
 * someone mid-edit. A chip that carries one the engine cannot read is a
 * problem, and it has to be named — the compilers drop such a chip, so without
 * this the only sign would be a filter that silently does nothing.
 *
 * The compilers below assume the conditions passed this check.
 */
export function validateConditions(conditions) {
  const list = conditions ?? [];
  for (let index = 0; index < list.length; index++) {
    const condition = list[index];
    if (!isEnabledCondition(condition)) {continue;}
    const type = conditionType(condition);
    if (type === CONDITION_EXTENT) {
      const drawn = condition.bbox !== null && condition.bbox !== undefined;
      // Through `normalizeBbox`, which keeps a box that crosses the
      // antimeridian. See `isCompleteCondition`.
      if (drawn && normalizeBbox(condition.bbox) === null) {return { index, reason: QUERY_ERROR_BBOX };}
      continue;
    }
    if (type === CONDITION_AREA) {
      const shape = condition.geometry ?? condition.ring;
      const drawn = shape !== null && shape !== undefined;
      if (drawn && conditionGeometry(condition) === null) {return { index, reason: QUERY_ERROR_AREA };}
      continue;
    }
    const { op, value } = condition;
    const kind = conditionValueKind(condition);
    // A typed box is checked ahead of the completeness gate, because a box the
    // engine cannot read leaves the chip unfinished and the reader is still
    // owed the reason. An empty box is a chip mid-edit and says nothing.
    if (kind === 'geometry' && needsValue(op) && String(value ?? '').trim() !== '') {
      if (parseBbox(value) === null) {return { index, reason: QUERY_ERROR_BBOX };}
      continue;
    }
    if (!isCompleteCondition(condition)) {continue;}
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

function sqlValue(condition) {
  const kind = conditionValueKind(condition);
  const { value } = condition;
  if (kind === 'number') {return numberLiteral(value);}
  if (kind === 'boolean') {return String(value) === 'true' ? 'TRUE' : 'FALSE';}
  return quoteText(String(value).trim());
}

function envelope(box) {
  return `ST_MAKEENVELOPE(${box.join(', ')})`;
}

// The parts of one condition, as one condition. The conditions join with AND,
// which binds tighter than OR, so a condition of several parts carries its own
// brackets. Null when no part is left, which is what a condition with no shape
// yet compiles to.
function anyOf(parts) {
  const kept = parts.filter(Boolean);
  if (kept.length === 0) {return null;}
  return kept.length === 1 ? kept[0] : `(${kept.join(' OR ')})`;
}

/**
 * A spatial function over a box, such as `ST_INTERSECTS("geom",
 * ST_MAKEENVELOPE(0, 1, 2, 3))`. A box that crosses the antimeridian is two
 * boxes, so it compiles to the two tests OR-ed together. Null when the value is
 * not a box: a reader half way through typing one has no predicate yet, and a
 * throw here would take the SQL the viewer shows down with it.
 */
function spatialSql(fn, column, value) {
  return anyOf(splitBbox(value).map(box => `${fn}(${column}, ${envelope(box)})`));
}

// A shape as the test for the rows it covers, from its WKT.
function shapeSql(column, wkt) {
  return wkt ? `ST_INTERSECTS(${column}, ST_GEOMFROMTEXT(${quoteText(wkt)}))` : null;
}

// A ring as the test for the rows it covers. Null when the ring is not a ring.
function polygonSql(column, ring) {
  return shapeSql(column, polygonWkt(ring));
}

const SQL_COMPARE = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

function sqlCondition(condition) {
  const column = quoteIdentifier(condition.column);
  switch (conditionType(condition)) {
    // The map view and a typed box take the same path, so one engine reads one
    // kind of statement for both.
    case CONDITION_EXTENT:
      return spatialSql('ST_INTERSECTS', column, condition.bbox);
    case CONDITION_AREA: {
      const geometry = conditionGeometry(condition);
      if (!geometry) {return null;}
      // A shape already reprojected into the data's own CRS carries no
      // longitudes, so none of the antimeridian rules below apply to it — a
      // UTM easting folded into [-180, 180] describes nowhere. A crossing shape
      // reprojects into the two parts it is, and a MultiPolygon is how one
      // shape says that a row either side of the line matches it. As two
      // conditions they would AND, and no row lies in both.
      if (condition.projected) {return shapeSql(column, geometryWkt(geometry));}
      // A shape of several parts, or a polygon with holes, compiles as the one
      // shape it is. The antimeridian rule below does not reach it: splitting a
      // general polygon at the line is clipping, which nothing here does. The
      // two shapes that get here are a boundary from the place search, whose
      // parts are already each side of the line, and an edited one of those.
      if (geometry.type === 'MultiPolygon' || geometry.coordinates.length > 1) {
        return shapeSql(column, geometryWkt(geometry));
      }
      // Any single ring whose box crosses the antimeridian compiles as the two
      // halves of that box, not as the ring: the ring's own outline is lost,
      // and a row inside the box but outside the drawn shape matches. For the
      // rectangle the drawing tool makes the two are the same thing, which is
      // the case this rule is for; for a hand-drawn polygon over the line it is
      // a degradation, and the in-browser filter degrades it the same way (see
      // `areaPolygons` in utils/workingCopy.js), so the table and the statement
      // beside it agree about which rows it means. docs/options.md states the
      // rule to the reader. Every ring away from the line compiles as the
      // polygon it is.
      const ring = geometry.coordinates[0];
      const box = bboxFromRing(ring);
      if (box && bboxCrossesDateline(box)) {
        return anyOf(splitBbox(box).map(part => polygonSql(column, ringFromBbox(part))));
      }
      return polygonSql(column, ring);
    }
    default:
      break;
  }
  switch (condition.op) {
    case OPERATORS.isNull: return `${column} IS NULL`;
    case OPERATORS.notNull: return `${column} IS NOT NULL`;
    // STRPOS and not LIKE, so a % or an _ in the text matches itself.
    case OPERATORS.contains:
      return `STRPOS(LOWER(${column}), LOWER(${quoteText(condition.value)})) > 0`;
    case OPERATORS.starts:
      return `STRPOS(LOWER(${column}), LOWER(${quoteText(condition.value)})) = 1`;
    case OPERATORS.intersects: return spatialSql('ST_INTERSECTS', column, condition.value);
    case OPERATORS.within: return spatialSql('ST_WITHIN', column, condition.value);
    case OPERATORS.geoContains: return spatialSql('ST_CONTAINS', column, condition.value);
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
  // A condition that compiles to nothing is left out rather than joined in as
  // an empty string, which would put two ANDs side by side.
  return completeConditions(conditions).map(sqlCondition).filter(Boolean).join(' AND ');
}

// The columns the conditions read.
export function conditionColumns(conditions) {
  return [...new Set(completeConditions(conditions).map(condition => condition.column))];
}

// One string for a list of conditions, so a cache can tell two queries apart.
// The box of the extent chip and the ring of a drawn area are part of it: a
// pan is a different query over the same column.
export function conditionsKey(conditions) {
  return JSON.stringify(completeConditions(conditions).map(condition => [
    conditionType(condition),
    condition.column,
    condition.op ?? '',
    condition.value ?? '',
    condition.bbox ?? null,
    condition.ring ?? null,
    // The whole shape, for an area that is more than its exterior ring. Two
    // boundaries can share an exterior ring and differ in their holes, and a
    // key that could not tell them apart would serve one's rows for the other.
    condition.geometry ?? null,
  ]));
}

/**
 * The ORDER BY part of a query, or an empty string when the reader has picked
 * no order. `sort` is `{ column, dir }` with `dir` of `asc` or `desc`. The
 * engine sorts nulls first and reads dates as dates, so no clause of its own is
 * needed for either.
 */
export function orderByToSql(sort) {
  if (!sort?.column) {return '';}
  return `${quoteIdentifier(sort.column)} ${sort.dir === 'desc' ? 'DESC' : 'ASC'}`;
}

/**
 * The whole query as a SELECT a reader can read and a tool can run: the one
 * the engine is given, with the WHERE and the ORDER BY the state compiles to.
 * `columns` names the columns to select; without it the statement selects
 * every column. `table` names the table in the FROM, which is what a reader
 * replaces with their own path.
 *
 * This is for the disclosure under the table and for copying. The loaders
 * build their own statements from `conditionsToSql` and `orderByToSql`,
 * because each reads its rows its own way.
 *
 * `projectedConditions` is what `projectConditions` returned: the conditions
 * the read actually ran, with every spatial shape moved into the data's own
 * CRS. Pass it for a file whose geometry column is not lon/lat, and the
 * statement discloses the predicate the engine was given — the reprojected
 * ring against the native-CRS column — rather than a lon/lat ring the engine
 * never saw. The CRS the shapes moved into is `projectConditions(...)
 * .reprojected`, for the note a caller puts beside the statement. Without it
 * the WHERE compiles from `conditions`, which is right for a lon/lat column
 * and for a query with no shape in it.
 */
export function queryToSql(
  { conditions = [], sort = null, limit = null } = {},
  { table = 'data', columns = null, projectedConditions = null } = {},
) {
  const selected = columns?.length ? columns.map(quoteIdentifier).join(', ') : '*';
  const lines = [`SELECT ${selected}`, `FROM ${table}`];
  const where = conditionsToSql(projectedConditions ?? conditions);
  if (where) {lines.push(`WHERE ${where}`);}
  const order = orderByToSql(sort);
  if (order) {lines.push(`ORDER BY ${order}`);}
  if (limit) {lines.push(`LIMIT ${Math.trunc(limit)}`);}
  return lines.join('\n');
}
