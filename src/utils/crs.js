// Coordinate reference system handling for GeoParquet map display: building a
// lon/lat transform from what a file declares about its CRS, and reprojecting
// GeoJSON geometries through it.
//
// Kept separate from utils/parquet.js so MapView can resolve a CRS without
// pulling hyparquet into the eager bundle (parquet.js is lazy-loaded via
// StacMapLayer._loadParquetDeps), and separate from parquetShared.js because
// this half needs proj4 while that one must stay dependency-free.

import proj4 from 'proj4';

// Coordinate reference systems we can put on the map as-is. `null` means the
// file declares no CRS at all — GeoParquet's default is then OGC:CRS84
// (lon/lat). Anything else is reprojected to lon/lat before it reaches
// MapLibre (see createLonLatTransform); a CRS we can neither pass through nor
// build a transform for is rejected for map display.
export const MAP_RENDERABLE_CRS = [null, 'OGC:CRS84', 'EPSG:4326'];

// The Iceberg spec leaves the CRS of a geometry or geography type open. It calls
// for "any string that uniquely identifies a coordinate reference system", and
// it lists `OGC:CRS84`, `EPSG:4326`, `IGNF:ATI` and `SRID:0` as examples
// without a meaning for any of them. It also gives a reader no place to resolve
// a code, and it defines no spatial reference table. A bare `srid:<code>` is
// therefore an opaque label. `EPSG:<code>` names the authority that defines the
// code, and `projjson:<property>` carries the definition in a table property,
// so the browser reads those two.
const SRID_SPELLING = /^SRID:(\d+)$/i;

// The `EPSG:` spelling of the same code, for a CRS written as `srid:<code>`.
// Null for `srid:0`, which has no EPSG code, and for any other CRS.
export function epsgSpellingFor(crs) {
  const match = typeof crs === 'string' ? crs.match(SRID_SPELLING) : null;
  return match && Number(match[1]) !== 0 ? `EPSG:${match[1]}` : null;
}

// Whether a CRS says that the geometry has no coordinate reference system.
// `srid:0` is the GeoParquet spec's recommendation for that case, and a zero
// code has no other sensible reading. The Iceberg spec itself attaches no
// meaning to it.
//
// Such a column holds plain numbers in no projection. The browser cannot place
// it on a map of the Earth, so it says that rather than ask for an `EPSG:`
// spelling. A query on the column still answers in the column's own numbers.
export function isUnreferencedCrs(crs) {
  const match = typeof crs === 'string' ? crs.match(SRID_SPELLING) : null;
  return Boolean(match) && Number(match[1]) === 0;
}

// Web Mercator is only defined inside the square world extent (half the
// equator's circumference, in metres). proj4 does not refuse input past it:
// eastings wrap back across the antimeridian and northings saturate at ±90,
// so a position one metre outside comes back as a well-formed lon/lat on the
// far side of the world. isLonLat cannot tell those from real coordinates, so
// the domain has to be enforced on the way *in*.
const WEB_MERCATOR_EXTENT = 20037508.342789244;

/**
 * The highest latitude Web Mercator can express: the square extent's north
 * edge. proj4 returns a non-finite northing for anything past it, so a lon/lat
 * shape on its way *into* the projection has to be clipped to it. A map view
 * capture is clamped to ±90 before it ever reaches here, and ±90 is exactly the
 * input Web Mercator has no answer for.
 */
export const WEB_MERCATOR_MAX_LATITUDE = 85.051129;

// Longitudes run to ±180, which is the east and west edge of every projection's
// input domain.
const MAX_LONGITUDE = 180;

// The codes proj4 resolves to Web Mercator (see its own special-casing in
// parseCode.js). Only reachable via the authority code, since
// detectGeometryInfo leaves `crsDefinition` null for Web Mercator.
const WEB_MERCATOR_CRS = ['EPSG:3857', 'EPSG:900913', 'EPSG:3785', 'EPSG:102113'];

// How far outside its declared area of use a reprojected position may land
// before we treat it as misprojected rather than as legitimate overhang.
// EPSG area-of-use boxes are already generous, so a coordinate this far
// outside is a data or CRS error rather than a dataset that spills over its
// region by a little.
const AREA_OF_USE_MARGIN_DEG = 5;

/**
 * Reduce a PROJJSON prime meridian longitude to degrees, or null when it
 * cannot be expressed as a finite number of them.
 *
 * PROJJSON writes this either as a bare number (always degrees) or as
 * `{ value, unit }` when the unit is something else.
 */
function primeMeridianDegrees(longitude) {
  if (typeof longitude === 'number') {
    return Number.isFinite(longitude) ? longitude : null;
  }
  if (!longitude || typeof longitude !== 'object') {return null;}
  const { value, unit } = longitude;
  if (typeof value !== 'number' || !Number.isFinite(value)) {return null;}
  if (unit === undefined || unit === 'degree') {return value;}
  // A named unit other than degree carries no conversion factor we can use.
  if (typeof unit === 'string') {return null;}
  // `conversion_factor` is radians per unit, which is how PROJJSON expresses
  // grads (π/200) and any other angular unit.
  const factor = unit?.conversion_factor;
  if (typeof factor !== 'number' || !Number.isFinite(factor)) {return null;}
  return value * factor * (180 / Math.PI);
}

/**
 * Rewrite a PROJJSON prime meridian into the bare-degrees form proj4 can read,
 * returning null when it cannot be converted.
 *
 * proj4's PROJJSON support (via wkt-parser) only handles the bare-number form:
 * `transformPROJJSON.js` computes `from_greenwich` as
 * `prime_meridian.longitude * Math.PI / 180`, which is `NaN` for the object
 * form. proj4 then drops the offset entirely, because `transform.js` guards it
 * with `if (source.from_greenwich)` and NaN is falsy — so the coordinates come
 * out silently short by the whole prime meridian offset. For the NTF (Paris)
 * family, which declares Paris in grads, that is ~171 km with no NaN, no
 * out-of-range angle, and therefore nothing for isLonLat to catch.
 */
function normalizeCrsDefinition(crsDefinition) {
  if (!crsDefinition || typeof crsDefinition !== 'object') {return crsDefinition;}
  // A CompoundCRS pairs a horizontal CRS with a vertical one (3D national
  // grids such as EPSG:7415, RD New + NAP). proj4 cannot build a transform
  // from the pair, but the map only needs the horizontal half, which is the
  // first component by definition.
  if (crsDefinition.type === 'CompoundCRS') {
    const horizontal = crsDefinition.components?.[0];
    return horizontal ? normalizeCrsDefinition(horizontal) : null;
  }
  // A ProjectedCRS keeps its datum under `base_crs`; a GeographicCRS carries
  // it directly. Either may use `datum_ensemble` in place of `datum`.
  const holder = crsDefinition.base_crs || crsDefinition;
  const datumKey = holder.datum ? 'datum' : 'datum_ensemble';
  const datum = holder[datumKey];
  const primeMeridian = datum?.prime_meridian;
  // Greenwich (and anything already expressed as a bare number) needs no help.
  if (!primeMeridian || typeof primeMeridian.longitude !== 'object') {
    return crsDefinition;
  }
  const degrees = primeMeridianDegrees(primeMeridian.longitude);
  if (degrees === null) {return null;}
  const patchedHolder = {
    ...holder,
    [datumKey]: { ...datum, prime_meridian: { ...primeMeridian, longitude: degrees } },
  };
  return crsDefinition.base_crs
    ? { ...crsDefinition, base_crs: patchedHolder }
    : patchedHolder;
}

/**
 * Build a coordinate transform from a GeoParquet CRS to lon/lat, or return
 * null when neither input identifies a system proj4 can use.
 *
 * Prefers the file's own PROJJSON over its authority code: the definition is
 * self-contained, so it works without a network round-trip for the many
 * systems proj4 doesn't ship. It ships WGS84, NAD83, Web Mercator and all 120
 * WGS84 UTM zones — but no national grid, which is the case this exists for.
 * The code is the fallback for files that declare `id` but whose PROJJSON
 * proj4 rejects, and it is what makes EPSG:3857 work — detectGeometryInfo
 * deliberately leaves `crsDefinition` null for it.
 *
 * proj4 parses the axis order declared in a PROJJSON `coordinate_system`, but
 * only *applies* it when `forward` is called with a second `enforceAxis`
 * argument, which we never pass. So it always emits lon/lat here, matching the
 * x/y order the WKB coordinates were read in — which is also what GeoParquet
 * mandates regardless of the CRS's declared axis order.
 */
export function createLonLatTransform(crs, crsDefinition) {
  // A definition whose prime meridian cannot be normalized is dropped rather
  // than handed to proj4, which would silently ignore it.
  const definition = normalizeCrsDefinition(crsDefinition);
  for (const source of [definition, crs]) {
    if (!source) {continue;}
    try {
      return proj4(source, 'EPSG:4326');
    } catch {
      // proj4 throws on any definition it can't resolve — including a bare
      // name like 'unidentified' and PROJJSON missing a projection method.
      // It throws bare strings rather than Errors, hence the argument-less
      // catch. Fall through to the next candidate.
    }
  }
  return null;
}

/**
 * Build the domain checks for a transform: which source positions it is
 * defined for, and where its output is allowed to land. Both are optional —
 * an empty guard reproduces the old behavior of trusting proj4's output.
 */
export function createDomainGuard(crs, crsDefinition) {
  const guard = { maxInputAbs: null, areaOfUse: null };
  if (WEB_MERCATOR_CRS.includes(crs)) {
    guard.maxInputAbs = WEB_MERCATOR_EXTENT;
  }
  // Match createLonLatTransform: for a CompoundCRS the transform comes from
  // the horizontal component, so its area of use is the one that applies.
  const definition = crsDefinition?.type === 'CompoundCRS'
    ? crsDefinition.components?.[0]
    : crsDefinition;
  const bbox = definition?.bbox;
  const west = bbox?.west_longitude;
  const east = bbox?.east_longitude;
  const south = bbox?.south_latitude;
  const north = bbox?.north_latitude;
  if ([west, east, south, north].every(v => typeof v === 'number' && Number.isFinite(v))) {
    // EPSG writes a region spanning the antimeridian with west > east.
    guard.areaOfUse = { west, east, south, north, wraps: west > east };
  }
  return guard;
}

// Whether a reprojected position is close enough to the CRS's declared area of
// use to be believable. Generous by design — see AREA_OF_USE_MARGIN_DEG.
function withinAreaOfUse(area, lon, lat) {
  const m = AREA_OF_USE_MARGIN_DEG;
  if (lat < area.south - m || lat > area.north + m) {return false;}
  if (area.wraps) {
    // The box is the union of two spans either side of the antimeridian.
    return lon >= area.west - m || lon <= area.east + m;
  }
  return lon >= area.west - m && lon <= area.east + m;
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

/**
 * A lon/lat position clipped into the input domain a guard describes, as
 * `[lon, lat]`.
 *
 * `withinAreaOfUse` reads the area of use in the *output* direction, as a test
 * of where a reprojected position landed. This reads the same box in the
 * *input* direction: a lon/lat shape on its way into the CRS, which is what
 * `projectRing` builds for a spatial filter. A map view reaches ±90 and ±180,
 * and for most projections that is outside the input the definition has an
 * answer for — proj4 then returns NaN, or finite nonsense.
 *
 * The same AREA_OF_USE_MARGIN_DEG slack applies, so a reader who drew a little
 * past the edge of the zone keeps the whole of what they drew. A guard without
 * an area of use clips nothing but the Web Mercator latitude bound, and a null
 * guard clips nothing at all.
 *
 * A wrapping area of use (west > east, a region over the antimeridian) has no
 * single interval to clip a longitude into, so for one only the latitude is
 * clipped. Those are a handful of UTM zones and a few Pacific grids.
 */
export function clampToAreaOfUse(guard, lon, lat) {
  let x = lon;
  let y = lat;
  // maxInputAbs is set for the Web Mercator family and nothing else, so it is
  // also what says that the Web Mercator latitude bound applies.
  if (guard?.maxInputAbs !== null && guard?.maxInputAbs !== undefined) {
    x = clamp(x, -MAX_LONGITUDE, MAX_LONGITUDE);
    y = clamp(y, -WEB_MERCATOR_MAX_LATITUDE, WEB_MERCATOR_MAX_LATITUDE);
  }
  const area = guard?.areaOfUse;
  if (area) {
    const m = AREA_OF_USE_MARGIN_DEG;
    y = clamp(y, area.south - m, area.north + m);
    if (!area.wraps) {x = clamp(x, area.west - m, area.east + m);}
  }
  return [x, y];
}

// A reprojected position is only usable if it lands inside the lon/lat domain.
// The range test catches more than a finite test does: proj4 returns NaN or
// Infinity for some out-of-domain input, and MapLibre draws NaN coordinates as
// invisible gaps and out-of-range ones as spikes across the world.
//
// On its own this is a weak guard: for conformal projections most out-of-domain
// input still reprojects to a perfectly well-formed lon/lat in the wrong place
// (1e18 metres in RD New comes back as a real-looking point south of New
// Zealand). The domain guard from createDomainGuard is what catches those —
// this only rejects output that isn't a coordinate at all.
function isLonLat(x, y) {
  return Number.isFinite(x) && Number.isFinite(y)
    && x >= -180 && x <= 180 && y >= -90 && y <= 90;
}

// Reproject one position, or return null when it falls outside the usable
// domain. Positions outside the projection's own *input* domain must be
// rejected before transforming: proj4 maps them onto valid-looking output
// rather than failing (Web Mercator wraps past the antimeridian and saturates
// at the poles), so afterwards there is nothing left to detect.
function mapPosition(node, transform, guard) {
  if (!Array.isArray(node) || typeof node[0] !== 'number') {return null;}
  const [sx, sy] = node;
  if (guard?.maxInputAbs !== null && guard?.maxInputAbs !== undefined
    && (!(Math.abs(sx) <= guard.maxInputAbs) || !(Math.abs(sy) <= guard.maxInputAbs))) {
    return null;
  }
  const [x, y] = transform.forward([sx, sy]);
  if (!isLonLat(x, y)) {return null;}
  if (guard?.areaOfUse && !withinAreaOfUse(guard.areaOfUse, x, y)) {return null;}
  // Preserve any third (and further) ordinates untouched; proj4 would pass
  // z through unchanged for these 2D-to-2D transforms anyway.
  return node.length > 2 ? [x, y, ...node.slice(2)] : [x, y];
}

// The smallest number of positions a part can keep and still be the thing it
// claims to be: a line needs two ends, and a closed ring needs three corners
// and the repeat that closes it.
const MIN_PART_POSITIONS = { point: 1, line: 2, ring: 4 };

/**
 * One list of positions — a line, a ring, or the members of a multi-point —
 * with the positions that failed the guard left out. Null when too few
 * survive for `part` to still be that kind of part.
 *
 * A list that lost nothing passes through whatever its length, so a degenerate
 * part a file already held (a one-position LineString, say) is reprojected
 * rather than invented away. The minimum only decides whether what is left of a
 * part that *did* lose positions is still worth drawing.
 */
function mapPositionList(node, transform, guard, part) {
  if (!Array.isArray(node)) {return null;}
  const kept = [];
  for (const position of node) {
    const mapped = mapPosition(position, transform, guard);
    if (mapped !== null) {kept.push(mapped);}
  }
  if (kept.length === node.length) {return kept;}
  // Dropping the first or the last position of a ring leaves it open, and WKT
  // and GeoJSON both want the first corner stated again at the end.
  if (part === 'ring' && kept.length > 0) {
    const first = kept[0];
    const last = kept.at(-1);
    if (first[0] !== last[0] || first[1] !== last[1]) {kept.push(first);}
  }
  return kept.length >= MIN_PART_POSITIONS[part] ? kept : null;
}

// The members of a multi-part geometry that survive, or null when none does.
function mapParts(node, transform, guard, map) {
  if (!Array.isArray(node)) {return null;}
  const kept = [];
  for (const member of node) {
    const mapped = map(member, transform, guard);
    if (mapped !== null) {kept.push(mapped);}
  }
  return kept.length > 0 ? kept : null;
}

// A polygon's rings. The exterior ring is the polygon: without it there is no
// part left to keep, however many holes survived.
function mapPolygon(node, transform, guard) {
  if (!Array.isArray(node) || node.length === 0) {return null;}
  const exterior = mapPositionList(node[0], transform, guard, 'ring');
  if (exterior === null) {return null;}
  const holes = node.slice(1)
    .map(hole => mapPositionList(hole, transform, guard, 'ring'))
    .filter(ring => ring !== null);
  return [exterior, ...holes];
}

// Walk a GeoJSON coordinates value of an unrecognized geometry type — a bare
// position, or arbitrarily nested arrays of them. With no type to say what the
// nesting means, there is no telling which positions a part may lose, so this
// keeps the old all-or-nothing rule.
function mapPositions(node, transform, guard) {
  if (!Array.isArray(node)) {return null;}
  if (typeof node[0] === 'number') {return mapPosition(node, transform, guard);}
  const out = [];
  for (const child of node) {
    const mapped = mapPositions(child, transform, guard);
    if (mapped === null) {return null;}
    out.push(mapped);
  }
  return out;
}

// The coordinates of one geometry, reprojected, with the failing positions
// left out part by part. Null when no part of the geometry is left.
function mapCoordinates(type, coordinates, transform, guard) {
  switch (type) {
    case 'Point':
      return mapPosition(coordinates, transform, guard);
    case 'MultiPoint':
      return mapPositionList(coordinates, transform, guard, 'point');
    case 'LineString':
      return mapPositionList(coordinates, transform, guard, 'line');
    case 'MultiLineString':
      return mapParts(coordinates, transform, guard,
        (member, t, g) => mapPositionList(member, t, g, 'line'));
    case 'Polygon':
      return mapPolygon(coordinates, transform, guard);
    case 'MultiPolygon':
      return mapParts(coordinates, transform, guard, mapPolygon);
    default:
      return mapPositions(coordinates, transform, guard);
  }
}

/**
 * Reproject a GeoJSON geometry into lon/lat, or return null when no part of it
 * survives. `guard` is optional; without it only the lon/lat range of the
 * output is checked.
 *
 * A position outside the transform's usable domain is dropped on its own, and
 * the part it belonged to is kept as long as enough of it is left to draw: one
 * bad vertex in a rail line is a bad vertex, not a reason to lose the line.
 * Nulling the whole geometry is reserved for one with no valid part at all —
 * a point in the wrong place, or a shape whose every position lands outside
 * the CRS's declared area of use, which is the misprojection the guard exists
 * to catch.
 */
export function reprojectGeometry(geometry, transform, guard = null) {
  if (!geometry) {return null;}
  if (Array.isArray(geometry.geometries)) {
    const geometries = [];
    for (const member of geometry.geometries) {
      const mapped = reprojectGeometry(member, transform, guard);
      if (mapped === null) {return null;}
      geometries.push(mapped);
    }
    return { ...geometry, geometries };
  }
  if (!geometry.coordinates) {return null;}
  let coordinates;
  try {
    coordinates = mapCoordinates(geometry.type, geometry.coordinates, transform, guard);
  } catch {
    return null;
  }
  return coordinates === null ? null : { ...geometry, coordinates };
}

// Loads in progress or done, by CRS. A failed load is removed, so a later call
// tries again.
const definitionLoads = new Map();

/**
 * Make sure that proj4 knows an `EPSG:<code>` CRS. proj4 has a few codes built
 * in. For any other code, this loads the proj4 definition from epsg.io and
 * registers it. A table or a file that names only the code, such as an Iceberg
 * `geometry(EPSG:3067)` column, then gets a transform. Resolves to true when
 * proj4 knows the CRS afterwards. Two calls for one code share one request.
 *
 * @param {string} crs
 * @param {{fetchImpl?: typeof fetch}} [options] for tests
 * @returns {Promise<boolean>}
 */
export function ensureCrsDefinition(crs, { fetchImpl = globalThis.fetch } = {}) {
  if (typeof crs !== 'string' || !crs) {return Promise.resolve(false);}
  if (proj4.defs(crs)) {return Promise.resolve(true);}
  const match = crs.match(/^EPSG:(\d+)$/i);
  if (!match || typeof fetchImpl !== 'function') {return Promise.resolve(false);}
  let load = definitionLoads.get(crs);
  if (!load) {
    load = (async () => {
      const response = await fetchImpl(`https://epsg.io/${match[1]}.proj4`);
      if (!response.ok) {return false;}
      const definition = (await response.text()).trim();
      if (!definition) {return false;}
      proj4.defs(crs, definition);
      return true;
    })().catch((err) => {
      console.warn('Failed to fetch CRS definition for', crs, err);
      return false;
    }).then((known) => {
      if (!known) {definitionLoads.delete(crs);}
      return known;
    });
    definitionLoads.set(crs, load);
  }
  return load;
}
