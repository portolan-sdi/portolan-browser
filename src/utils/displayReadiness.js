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

import { chunkAmplification, MAX_CHUNK_AMPLIFICATION } from './zarrLayers.js';
import { virtualChunkContainers } from './zarrSource.js';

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

function hasSpatialGridPair(cubeDimensions) {
  if (!cubeDimensions || typeof cubeDimensions !== 'object') {
    return false;
  }
  let hasY = false;
  let hasX = false;
  for (const [name, dimension] of Object.entries(cubeDimensions)) {
    const axis = dimension?.axis;
    const lowerName = typeof name === 'string' ? name.toLowerCase() : '';
    if (axis === 'y' || Y_AXIS_NAMES.has(lowerName)) {
      hasY = true;
    }
    if (axis === 'x' || X_AXIS_NAMES.has(lowerName)) {
      hasX = true;
    }
  }
  return hasY && hasX;
}

function isNonEmptyObject(value) {
  return Boolean(value) && typeof value === 'object' && Object.keys(value).length > 0;
}

/**
 * The minimum chunk-read amplification across a collection's data
 * variables, reusing zarrLayers.js's `chunkAmplification` rather than
 * recomputing the formula here.
 *
 * Reads `cube:variables[*].chunks` first. When no variable carries a
 * `chunks` array — `cube:variables` can exist purely to name dimensions —
 * falls back to the collection's own `dynamical-org:chunking.chunk.shape`,
 * a single chunk shape describing the store as a whole.
 *
 * @param cubeVariables The collection's `cube:variables`, if any.
 * @param dynamicalChunking The collection's `dynamical-org:chunking`, if any.
 * @returns {?number} The minimum amplification factor, or `null` when
 *   neither source gives a chunk shape to measure.
 */
function minAmplification(cubeVariables, dynamicalChunking) {
  const chunkShapes = [];
  if (cubeVariables && typeof cubeVariables === 'object') {
    for (const variable of Object.values(cubeVariables)) {
      if (Array.isArray(variable?.chunks)) {
        chunkShapes.push(variable.chunks);
      }
    }
  }
  if (chunkShapes.length === 0) {
    const fallbackShape = dynamicalChunking?.chunk?.shape;
    if (Array.isArray(fallbackShape)) {
      chunkShapes.push(fallbackShape);
    }
  }
  if (chunkShapes.length === 0) {
    return null;
  }
  return Math.min(...chunkShapes.map(shape => chunkAmplification(shape)));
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

function gribberishCodecName(collection) {
  const assets = collection?.assets;
  if (!assets || typeof assets !== 'object') {
    return null;
  }
  for (const asset of Object.values(assets)) {
    const containers = virtualChunkContainers(asset);
    if (containers.some(container => isGribArchivePrefix(container.urlPrefix))) {
      return 'gribberish';
    }
  }
  return null;
}

/**
 * Classifies a collection's Zarr display readiness from its STAC metadata
 * alone — no store open, no network request.
 *
 * Checks in order of precedence (`grid` > `heavy` > `codec`):
 *  - `grid`: `cube:dimensions` has no y/x (or lat/lon) pair, so there is no
 *    2-D grid to read a map tile from at all.
 *  - `heavy`: the least-wasteful data variable still over-fetches past
 *    `MAX_CHUNK_AMPLIFICATION` on a tile read (see zarrLayers.js). The
 *    result carries that minimum `factor`.
 *  - `codec`: a virtual chunk container points at a GRIB archive. The
 *    browser decodes these (task 2 of PR 1), so this is not a refusal —
 *    just a heavier decode the UI can name. The result carries `codec`.
 *  - `ready`: none of the above.
 *  - `unknown`: the collection carries no cube metadata at all, so none of
 *    the above could be evaluated either way.
 *
 * @param collection A STAC collection (plain object or stac-js instance).
 * @returns {{state: string, factor?: number, codec?: string}}
 */
export function zarrDisplayReadiness(collection) {
  const cubeDimensions = collection?.['cube:dimensions'];
  const cubeVariables = collection?.['cube:variables'];
  const dynamicalChunking = collection?.['dynamical-org:chunking'];

  if (!isNonEmptyObject(cubeDimensions) && !isNonEmptyObject(cubeVariables)) {
    return { state: 'unknown' };
  }

  if (!hasSpatialGridPair(cubeDimensions)) {
    return { state: 'grid' };
  }

  const factor = minAmplification(cubeVariables, dynamicalChunking);
  if (factor !== null && factor > MAX_CHUNK_AMPLIFICATION) {
    return { state: 'heavy', factor };
  }

  const codec = gribberishCodecName(collection);
  if (codec) {
    return { state: 'codec', codec };
  }

  return { state: 'ready' };
}
