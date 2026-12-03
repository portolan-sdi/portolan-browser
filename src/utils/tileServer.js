// Resolution against a central Portolan tile server (tiles.portolan-sdi.org).
//
// The service serves vector tiles extracted from publishers' PMTiles archives.
// It accepts no source URL at request time: a caller addresses data by tileset
// ID, and the service documents those IDs as sticky rather than derivable. So
// a client resolves an archive URL through the published lookup document,
// which carries a `by_href` map from archive URL to tileset IDs.
//
// This module holds every detail of that contract so StacMapLayer does not.

function trimSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

// The lookup document's URL. Kept as one function because the service plans to
// shard the href index into small per-prefix files, which changes only this.
export function lookupUrl(baseUrl) {
  return `${trimSlash(baseUrl)}/lookup.json`;
}

export function tilejsonUrl(baseUrl, tilesetId) {
  return `${trimSlash(baseUrl)}/vector/${tilesetId}/tilejson.json`;
}

// One in-flight promise per base URL, shared by every caller. A map view adds
// several assets at once, and they must not each fetch the lookup. A failure
// resolves to null and stays cached, so an unreachable service costs one
// request per session instead of one per layer.
const lookupCache = new Map();

async function fetchLookup(url, fetchImpl) {
  try {
    const res = await fetchImpl(url);
    if (!res.ok) {
      return null;
    }
    const doc = await res.json();
    const byHref = doc && doc.by_href;
    if (!byHref || typeof byHref !== 'object') {
      return null;
    }
    return byHref;
  }
  catch (err) {
    console.warn('Tile server lookup unavailable', url, err);
    return null;
  }
}

export function loadLookup(baseUrl, fetchImpl = fetch) {
  const key = trimSlash(baseUrl);
  if (!lookupCache.has(key)) {
    lookupCache.set(key, fetchLookup(lookupUrl(key), fetchImpl));
  }
  return lookupCache.get(key);
}

export function resetLookupCache() {
  lookupCache.clear();
}

// The tileset ID for an archive URL, or null when the service does not hold
// it. A collection with several archives maps to several IDs. This resolver
// takes the first, because the caller resolves one asset at a time and each
// asset is one archive.
export async function resolveTileset(baseUrl, href, fetchImpl = fetch) {
  if (!baseUrl || !href) {
    return null;
  }
  const byHref = await loadLookup(baseUrl, fetchImpl);
  if (!byHref) {
    return null;
  }
  const ids = byHref[href];
  if (Array.isArray(ids) && ids.length > 0 && typeof ids[0] === 'string') {
    return ids[0];
  }
  return null;
}

// A TileJSON document the map can use, or null. A document without a non-empty
// `vector_layers` is not usable here: the MapLibre stack needs the layer names
// to build default layers, and a raster tileset carries none. Returning null
// for that case doubles as the raster guard, so the caller never reads the
// PMTiles header to find the tile type on the happy path.
export async function loadVectorTilejson(url, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url);
    if (!res.ok) {
      return null;
    }
    const doc = await res.json();
    const layers = doc && doc.vector_layers;
    if (!Array.isArray(layers) || layers.length === 0) {
      return null;
    }
    // The caller inlines the tile templates into the MapLibre source, so a
    // document without them is unusable even though it names layers.
    if (!Array.isArray(doc.tiles) || doc.tiles.length === 0) {
      return null;
    }
    return doc;
  }
  catch (err) {
    console.warn('Tile server TileJSON unavailable', url, err);
    return null;
  }
}

export function tilejsonLayerNames(doc) {
  if (!doc || !Array.isArray(doc.vector_layers)) {
    return [];
  }
  return doc.vector_layers
    .map(l => l && l.id)
    .filter(id => typeof id === 'string' && id.length > 0);
}
