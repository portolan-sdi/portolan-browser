// Classifying a Zarr collection's display readiness from STAC metadata alone.
//
// This module answers one question without opening a store or making a
// network request: given a catalog, collection or item's own JSON, can the
// browser expect to draw it, and if not, why not? zarrLayers.js and
// zarrSource.js answer the same question more precisely by opening the
// store; this module is the cheap, synchronous pre-check that Tasks 8-10's
// UI uses to message a collection before (or without) doing that work.
//
// `portolanClaim` is unrelated to Zarr: it just tests whether a STAC object
// declares the Portolan extension, which the UI uses to decide whether to
// trust a collection's self-reported metadata at all.

import { chunkAmplification, MAX_CHUNK_AMPLIFICATION, zarrSelection } from './zarrLayers.js';
import { codecSupported, virtualChunkContainers } from './zarrSource.js';

// Mirrors stac-js's STAC#supportsExtension (see node_modules/stac-js, and its
// call site at src/components/LanguageChooser.vue ~line 112 via
// STAC_LANGUAGE_EXT in src/i18n.js): `*` stands for one path segment, so the
// version number varies but the trailing `/schema.json` must still match.
// Real Portolan schema URIs look like
// `https://schemas.portolan-sdi.org/portolan/v0.2.0/schema.json` (see
// tests/fixtures/catalogs/zarr-wild/*/collection.json), hence the trailing
// segment here rather than a bare `.../portolan/*`.
const PORTOLAN_EXTENSION_PATTERN = 'https://schemas.portolan-sdi.org/portolan/v*/schema.json';

function matchesExtensionPattern(uri, pattern) {
  const regexp = new RegExp('^' + pattern.replaceAll('*', '[^/]+') + '$');
  return regexp.test(uri);
}

/**
 * Whether a STAC catalog, collection or item declares the Portolan extension.
 *
 * Metadata-only, like the rest of this module: it reads `stac_extensions`
 * off a plain object, so it works whether `stac` is a stac-js instance or
 * the raw JSON.
 *
 * @param stac A catalog, collection or item (plain object or stac-js
 *   instance).
 * @returns {boolean} `true` when `stac_extensions` names a Portolan schema.
 */
export function portolanClaim(stac) {
  const extensions = stac?.stac_extensions;
  if (!Array.isArray(extensions)) {
    return false;
  }
  return extensions.some(uri => typeof uri === 'string' && matchesExtensionPattern(uri, PORTOLAN_EXTENSION_PATTERN));
}

// Dimension names/axes that mark a grid's row and column axes. Geographic
// CRS may be declared only through CF units and a grid_mapping_name (task 5
// of PR 1) — a missing `reference_system` on its own is not grounds to call
// a collection ungridded, so this only looks at name and `axis`, never at
// `reference_system`.
const Y_AXIS_NAMES = new Set(['y', 'lat', 'latitude']);
const X_AXIS_NAMES = new Set(['x', 'lon', 'long', 'longitude']);

// Which grid axis a dimension is, from the datacube extension's `axis` field
// or, failing that, its name. Geographic CRS may be declared only through CF
// units and a grid_mapping_name (task 5 of PR 1), so `reference_system` is
// never consulted.
function axisRole(name, dimension) {
  const lowerName = typeof name === 'string' ? name.toLowerCase() : '';
  if (dimension?.axis === 'y' || Y_AXIS_NAMES.has(lowerName)) {
    return 'y';
  }
  if (dimension?.axis === 'x' || X_AXIS_NAMES.has(lowerName)) {
    return 'x';
  }
  return null;
}

function hasSpatialGridPair(cubeDimensions) {
  if (!cubeDimensions || typeof cubeDimensions !== 'object') {
    return false;
  }
  let hasY = false;
  let hasX = false;
  for (const [name, dimension] of Object.entries(cubeDimensions)) {
    const role = axisRole(name, dimension);
    if (role === 'y') {
      hasY = true;
    } else if (role === 'x') {
      hasX = true;
    }
  }
  return hasY && hasX;
}

function isNonEmptyObject(value) {
  return Boolean(value) && typeof value === 'object' && Object.keys(value).length > 0;
}

// A virtual chunk container's `url_prefix` points at a GRIB archive the
// browser decodes with the `gribberish` codec (task 2 of PR 1) rather than
// reading natively. Three shapes, from real dynamical.org collections (see
// tests/fixtures/catalogs/zarr-wild/noaa-*-virtual and
// google-weathernext2-forecast-operational-virtual):
//  - a NOAA Open Data bucket, always suffixed `-pds`
//    (`s3://noaa-gfs-bdp-pds/`, `s3://noaa-hrrr-bdp-pds/`);
//  - ECMWF's open-data buckets (`ecmwf-open-data`, `ecmwf-forecasts`);
//  - a prefix ending in a bare GRIB file extension.
// A custom reflector domain (wn.dynamical.org) matches none of these, even
// though it also fronts GRIB messages — this classifier only names the
// archive shapes recognisable from the prefix alone.
const GRIB_PDS_BUCKET = /-pds\b/i;
const GRIB_KNOWN_BUCKETS = /\b(?:ecmwf-open-data|ecmwf-forecasts)\b/i;
const GRIB_FILE_SUFFIX = /\.(?:grib2|grib|grb2)(?:[/?#]|$)/i;

function isGribArchivePrefix(urlPrefix) {
  if (typeof urlPrefix !== 'string') {
    return false;
  }
  return GRIB_PDS_BUCKET.test(urlPrefix) || GRIB_KNOWN_BUCKETS.test(urlPrefix) || GRIB_FILE_SUFFIX.test(urlPrefix);
}

function gribberishCodecOf(assets) {
  for (const asset of assets) {
    const containers = virtualChunkContainers(asset);
    if (containers.some(container => isGribArchivePrefix(container.urlPrefix))) {
      return 'gribberish';
    }
  }
  return null;
}

function gribberishCodecName(collection) {
  const assets = collection?.assets;
  if (!assets || typeof assets !== 'object') {
    return null;
  }
  return gribberishCodecOf(Object.values(assets));
}

// --- Per-variable readiness --------------------------------------------------
//
// zarrDisplayReadiness below answers for a collection, which is what a listing
// or a panel header can say something about — and it answers by folding this
// check over the collection's variables, so the two scales cannot drift. A layer control lists one row per
// variable, and a store's variables differ: dynamical.org's GFS analysis
// chunks `temperature_2m` across 1440 time steps and `precipitation_surface`
// across one. So the row, not the collection, is what the check below is
// scoped to — a mixed store disables only the variables that will refuse.
//
// Every reason is the same reason the map would give once the store opened.
// What is gained is when it is given: before the reader switches the row on,
// in the row itself, rather than in a notice that replaces whatever was there.

// Where a variable's cube metadata can be written: on the asset itself, or on
// the item/collection that owns it. Same order of preference as
// zarrLayers.js's zarrVariables, so one document cannot describe a variable to
// one of them and not the other.
function cubeField(key, stac, asset) {
  return asset?.[key]
    ?? asset?.getMetadata?.(key)
    ?? stac?.[key]
    ?? stac?.properties?.[key];
}

// How long a dimension is. The datacube extension marks `size` optional and a
// categorical axis often gives `values` instead — carbonplan-4d-climate's
// `band` lists `["tavg", "prec"]` and no size. Undefined where the metadata
// says neither, which zarrSelection reads as one.
function dimensionLength(dimension) {
  if (typeof dimension?.size === 'number') {
    return dimension.size;
  }
  return Array.isArray(dimension?.values) ? dimension.values.length : undefined;
}

// Codec names a variable declares, in the Zarr v3 spelling. `cube:variables`
// mirrors the array's own Zarr metadata for `chunks`, `shards` and `dtype`
// already (see tests/fixtures/catalogs/zarr-wild), and `codecs` is the same
// mirror of the same metadata. Both spellings of an entry are read: the
// object form the Zarr v3 metadata uses, and a bare string.
function declaredCodecNames(variable) {
  const codecs = variable?.codecs;
  if (!Array.isArray(codecs)) {
    return [];
  }
  return codecs
    .map(codec => (typeof codec === 'string' ? codec : codec?.name))
    .filter(name => typeof name === 'string' && name !== '');
}

/**
 * Why the map will refuse to draw this variable, from metadata alone, or null
 * when nothing in the metadata says it will.
 *
 * The three reasons, in order of precedence, each the metadata-only half of a
 * guard `makeZarrLayerProps` applies once the store is open:
 *
 *  - `grid`: the variable's last two dimensions are described, and are not a
 *    y (then x) pair. `ZarrLayer` reads its rows of pixels off the trailing
 *    two axes, so a variable whose grid is elsewhere — or that has no grid at
 *    all, like nwm-streamflow's `[time, feature_id]` — has no map tile to
 *    read. An axis that neither `cube:dimensions` nor its own name describes
 *    proves nothing either way, and ends the check with no refusal at all.
 *  - `heavy`: one tile read would fetch more than `MAX_CHUNK_AMPLIFICATION`
 *    times the samples it draws. The result carries that `factor`.
 *  - `codec`: the variable names a codec the browser has no decoder for and
 *    cannot fetch one for. `gribberish` is *not* among them — task 2 of PR 1
 *    fetches its decoder on demand — so a GRIB-backed variable is never
 *    refused here.
 *
 * A variable the metadata describes too thinly to judge gets no refusal:
 * silence is the only honest answer, and the map's own guards remain the
 * backstop for everything this cannot see (CORS, auth, a grid that only the
 * opened array describes).
 *
 * @param variable A variable as `zarrVariables` returns it, or null for a
 *   store STAC does not describe.
 * @param stac The item or collection the variable belongs to.
 * @param asset The Zarr asset, when one is at hand — it may carry the cube
 *   metadata and the virtual chunk containers itself.
 * @returns {?{reason: string, factor?: number, codec?: string}}
 */
export function zarrVariableRefusal(variable, stac, asset = null) {
  const dimensions = variable?.dimensions;
  if (!Array.isArray(dimensions) || dimensions.length < 2) {
    return null;
  }
  const cubeDimensions = cubeField('cube:dimensions', stac, asset);

  const y = dimensions[dimensions.length - 2];
  const x = dimensions[dimensions.length - 1];
  const yDimension = cubeDimensions?.[y];
  const xDimension = cubeDimensions?.[x];
  const yRole = axisRole(y, yDimension);
  const xRole = axisRole(x, xDimension);
  // An axis that `cube:dimensions` does not describe and whose name says
  // nothing either proves neither that there is a grid nor that there is not,
  // so nothing is claimed about the variable at all — not its grid, and not
  // the waste of a tile read whose spatial axes are unconfirmed.
  // zarrDisplayReadiness bails to `unknown` for the same reason; this is that
  // guard, narrowed to the two axes this variable would be drawn from.
  if ((yRole === null && !yDimension) || (xRole === null && !xDimension)) {
    return null;
  }
  // Described and not a y-then-x pair is evidence: `ZarrLayer` reads its rows
  // of pixels off the trailing two axes, so it will refuse this array.
  if (yRole !== 'y' || xRole !== 'x') {
    return { reason: 'grid' };
  }

  // `cube:variables` carries no shape, so the length of each dimension comes
  // from `cube:dimensions`. zarrSelection turns those into the `used` counts
  // chunkAmplification wants: 1 for a dimension the renderer pins, the whole
  // axis for the band dimension it composites.
  const shape = dimensions.map(name => dimensionLength(cubeDimensions?.[name]));
  const { used } = zarrSelection(dimensions, shape);
  // A variable with no `chunks` of its own falls back to the collection's
  // `dynamical-org:chunking`, one shape describing the store as a whole —
  // the same fallback drawableVariables makes for a collection that describes
  // no variable at all.
  const chunks = Array.isArray(variable.chunks)
    ? variable.chunks
    : cubeField('dynamical-org:chunking', stac, asset)?.chunk?.shape;
  if (Array.isArray(chunks)) {
    const factor = chunkAmplification(chunks, used);
    if (factor > MAX_CHUNK_AMPLIFICATION) {
      return { reason: 'heavy', factor };
    }
  }

  const assets = asset ? [asset] : Object.values(stac?.assets ?? {});
  const names = [...declaredCodecNames(variable), gribberishCodecOf(assets)]
    .filter(name => typeof name === 'string');
  const unsupported = names.find(name => !codecSupported(name));
  if (unsupported) {
    return { reason: 'codec', codec: unsupported };
  }

  return null;
}

/**
 * What one variable's tile read would cost, from metadata alone: the chunk
 * shape it is written in, the array shape it covers, and the amplification
 * factor between them.
 *
 * This is the arithmetic `zarrVariableRefusal` refuses a `heavy` variable on,
 * pulled out so a panel can show the reader the numbers behind the refusal
 * rather than only its verdict. Both read the same `cube:dimensions` sizes
 * through the same helpers, so the table and the chip cannot name different
 * factors for one variable.
 *
 * @param variable A variable as `zarrVariables` returns it.
 * @param stac The item or collection the variable belongs to.
 * @param asset The Zarr asset, when one is at hand.
 * @returns {?{dimensions: string[], shape: Array, chunks: ?Array, factor: ?number}}
 *   null when the variable declares no dimensions at all. `shape` entries are
 *   undefined where `cube:dimensions` gives neither a size nor values, and
 *   `chunks`/`factor` are null where no chunk shape is declared.
 */
export function zarrVariableChunking(variable, stac, asset = null) {
  const dimensions = variable?.dimensions;
  if (!Array.isArray(dimensions) || dimensions.length === 0) {
    return null;
  }
  const cubeDimensions = cubeField('cube:dimensions', stac, asset);
  const shape = dimensions.map(name => dimensionLength(cubeDimensions?.[name]));
  // Same fallback as zarrVariableRefusal: a variable with no chunks of its own
  // is described by the store-wide `dynamical-org:chunking` shape.
  const chunks = Array.isArray(variable.chunks)
    ? variable.chunks
    : cubeField('dynamical-org:chunking', stac, asset)?.chunk?.shape;
  if (!Array.isArray(chunks)) {
    return { dimensions, shape, chunks: null, factor: null };
  }
  const { used } = zarrSelection(dimensions, shape);
  return { dimensions, shape, chunks, factor: chunkAmplification(chunks, used) };
}

/**
 * The drawable paths of a collection: the variables a layer control would
 * list, in the shape `zarrVariableRefusal` reads.
 *
 * Filtered the way zarrLayers.js's `zarrVariables` filters them — a declared
 * `data` variable with at least two dimensions — so the collection grade is
 * folded over exactly the rows the reader is offered.
 *
 * When `cube:variables` describes no such variable, the collection's own
 * `dynamical-org:chunking` stands in: it carries one chunk shape and the
 * dimension names it is written over, which is a store-wide variable in all
 * but name.
 *
 * @param collection A STAC collection (plain object or stac-js instance).
 * @returns An array of variables, possibly empty.
 */
function drawableVariables(collection) {
  const cubeVariables = collection?.['cube:variables'];
  const variables = [];
  if (isNonEmptyObject(cubeVariables)) {
    for (const [name, variable] of Object.entries(cubeVariables)) {
      if (variable?.type !== 'data') {
        continue;
      }
      if (!Array.isArray(variable.dimensions) || variable.dimensions.length < 2) {
        continue;
      }
      variables.push({ name, ...variable });
    }
  }
  if (variables.length > 0) {
    return variables;
  }
  const chunk = collection?.['dynamical-org:chunking']?.chunk;
  if (Array.isArray(chunk?.shape) && Array.isArray(chunk?.dimensions)) {
    return [{ name: null, dimensions: chunk.dimensions, chunks: chunk.shape }];
  }
  return [];
}

/**
 * Why a collection cannot be drawn at all, folded from the per-variable
 * judgment the layer rows show, or null when a variable is left to draw.
 *
 * The fold is what keeps the two scales in step: a collection is refused only
 * when every drawable path is refused, and the reason is the refusals' own, in
 * the same `grid` > `heavy` > `codec` precedence `zarrVariableRefusal` applies
 * within one variable. A `heavy` fold carries the minimum factor, which is the
 * least-wasteful path's — the one a reader would be shown if they could pick.
 *
 * @param collection A STAC collection (plain object or stac-js instance).
 * @returns {?{reason: string, factor?: number, codec?: string}}
 */
function collectionRefusal(collection) {
  const variables = drawableVariables(collection);
  if (variables.length === 0) {
    return null;
  }
  const refusals = variables.map(variable => zarrVariableRefusal(variable, collection));
  // One path the metadata does not condemn is enough: the store draws.
  if (refusals.some(refusal => refusal === null)) {
    return null;
  }
  const grid = refusals.find(refusal => refusal.reason === 'grid');
  if (grid) {
    return grid;
  }
  const heavy = refusals.filter(refusal => refusal.reason === 'heavy');
  if (heavy.length > 0) {
    return { reason: 'heavy', factor: Math.min(...heavy.map(refusal => refusal.factor)) };
  }
  return refusals[0];
}

/**
 * Classifies a collection's Zarr display readiness from its STAC metadata
 * alone — no store open, no network request.
 *
 * Every grade but the first and the last is the per-variable judgment
 * `zarrVariableRefusal` makes, folded over the collection's drawable
 * variables (see collectionRefusal): the grade and the layer rows are the
 * same claim at two scales, so they cannot name different reasons, or
 * different factors, for one store.
 *
 * Checks in order of precedence (`grid` > `heavy` > `codec`):
 *  - `grid`: `cube:dimensions` has no y/x (or lat/lon) pair, so there is no
 *    2-D grid to read a map tile from at all; or every drawable variable
 *    keeps its grid somewhere other than its trailing two axes.
 *  - `heavy`: every drawable variable over-fetches past
 *    `MAX_CHUNK_AMPLIFICATION` on a tile read (see zarrLayers.js). The
 *    result carries the least-wasteful one's `factor`.
 *  - `codec`: every drawable variable names a codec the browser cannot
 *    decode; or, with nothing refused, a virtual chunk container points at a
 *    GRIB archive. The browser decodes those (task 2 of PR 1), so the second
 *    case is not a refusal — just a heavier decode the UI can name. Either
 *    way the result carries `codec`.
 *  - `ready`: none of the above — at least one variable is left to draw.
 *  - `unknown`: the collection carries no cube metadata at all, so none of
 *    the above could be evaluated either way.
 *
 * @param collection A STAC collection (plain object or stac-js instance).
 * @returns {{state: string, factor?: number, codec?: string}}
 */
export function zarrDisplayReadiness(collection) {
  const cubeDimensions = collection?.['cube:dimensions'];
  const cubeVariables = collection?.['cube:variables'];

  if (!isNonEmptyObject(cubeDimensions) && !isNonEmptyObject(cubeVariables)) {
    return { state: 'unknown' };
  }

  if (!hasSpatialGridPair(cubeDimensions)) {
    return { state: 'grid' };
  }

  const refusal = collectionRefusal(collection);
  if (refusal?.reason === 'grid') {
    return { state: 'grid' };
  }
  if (refusal?.reason === 'heavy') {
    return { state: 'heavy', factor: refusal.factor };
  }
  if (refusal?.reason === 'codec') {
    return { state: 'codec', codec: refusal.codec };
  }

  const codec = gribberishCodecName(collection);
  if (codec) {
    return { state: 'codec', codec };
  }

  return { state: 'ready' };
}

