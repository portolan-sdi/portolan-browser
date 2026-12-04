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

// The whole-index lookup document. The service also shards this index, and
// `shardUrl` addresses one shard. This client reads a shard when it can and
// keeps the whole document as the fallback.
export function lookupUrl(baseUrl) {
  return `${trimSlash(baseUrl)}/lookup.json`;
}

// One shard of the href index. `prefix` is 2 lowercase hex characters.
export function shardUrl(baseUrl, prefix) {
  return `${trimSlash(baseUrl)}/lookup/${prefix}.json`;
}

export function tilejsonUrl(baseUrl, tilesetId) {
  return `${trimSlash(baseUrl)}/vector/${tilesetId}/tilejson.json`;
}

// The shard that holds an archive URL: the first 2 lowercase hex characters
// of the SHA-256 digest of the URL's UTF-8 bytes, hashed exactly as the
// lookup document stores it.
//
// Returns null where the Web Crypto digest is unavailable. `crypto.subtle`
// needs a secure context, so a deployment served over plain HTTP has none.
// The caller then reads the whole lookup document instead.
export async function shardPrefix(href) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle || typeof TextEncoder === 'undefined') {
    return null;
  }
  try {
    const bytes = new TextEncoder().encode(href);
    const digest = await subtle.digest('SHA-256', bytes);
    const first = new Uint8Array(digest)[0];
    return first.toString(16).padStart(2, '0');
  }
  catch (err) {
    console.warn('Tile server shard prefix unavailable', err);
    return null;
  }
}

// Archives whose tiles the service accepted but could not then serve. The
// TileJSON resolves and the source is added, so only a tile request shows the
// fault. The map layer records the archive here and rebuilds, and this module
// then reports no tileset for it, which sends the rebuild to the archive.
const unusableArchives = new Set();

// One in-flight promise per document, shared by every caller. A map view adds
// several assets at once, and they must not each fetch the same index. A
// failure resolves to null and stays cached, so an unreachable service costs
// one request per session instead of one per layer.
const lookupCache = new Map();

async function fetchByHref(url, fetchImpl) {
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

function cached(key, make) {
  if (!lookupCache.has(key)) {
    lookupCache.set(key, make());
  }
  return lookupCache.get(key);
}

export function loadLookup(baseUrl, fetchImpl = fetch) {
  const key = trimSlash(baseUrl);
  return cached(key, () => fetchByHref(lookupUrl(key), fetchImpl));
}

export function loadShard(baseUrl, prefix, fetchImpl = fetch) {
  const base = trimSlash(baseUrl);
  return cached(`${base}|${prefix}`, () => fetchByHref(shardUrl(base, prefix), fetchImpl));
}

export function resetLookupCache() {
  lookupCache.clear();
  unusableArchives.clear();
}

export function markTileServerUnusable(href) {
  if (typeof href === 'string' && href.length > 0) {
    unusableArchives.add(href);
  }
}

export function isTileServerUnusable(href) {
  return unusableArchives.has(href);
}

// The href index that covers one archive URL. A shard is authoritative for
// its own prefix, so an href the shard does not list is an href the service
// does not hold. The whole document is read only where a shard cannot be.
async function loadHrefIndex(baseUrl, href, fetchImpl) {
  const prefix = await shardPrefix(href);
  if (prefix) {
    const shard = await loadShard(baseUrl, prefix, fetchImpl);
    if (shard) {
      return shard;
    }
  }
  return loadLookup(baseUrl, fetchImpl);
}

// The tileset ID for an archive URL, or null when the service does not hold
// it. A collection with several archives maps to several IDs. This resolver
// takes the first, because the caller resolves one asset at a time and each
// asset is one archive.
export async function resolveTileset(baseUrl, href, fetchImpl = fetch) {
  if (!baseUrl || !href || isTileServerUnusable(href)) {
    return null;
  }
  const byHref = await loadHrefIndex(baseUrl, href, fetchImpl);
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
