// Resolution against a central Portolan tile server (tiles.portolan-sdi.org).
//
// The service serves vector tiles extracted from publishers' PMTiles archives,
// and server-rendered raster tiles for COGs, COG mosaics and Zarr stores.
// It accepts no source URL at request time, on either branch: a caller
// addresses data by tileset ID, and the service documents those IDs as sticky
// rather than derivable. So a client resolves a source URL through the
// published lookup document, which carries two parallel maps:
//
// - `by_href`: archive URL -> array of vector tileset IDs.
// - `by_raster_href`: source URL -> array of raster records
//   `{ id, kind: "cog" | "cog-mosaic" | "zarr", asset_key?, presets: [...] }`.
//   The key is the COG or Zarr asset href for a single-dataset record, and the
//   item-mirror URL for a mosaic of a whole collection.
//
// The two branches then diverge in their TileJSON route and in what the map
// does with the document: `/vector/{id}/tilejson.json` carries `vector_layers`
// and MapLibre needs those layer names, while
// `/raster/{id}/{preset}/tilejson.json` carries none and feeds a MapLibre
// raster source. Each branch has its own loader here, so neither can accept
// the other's document.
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

// The TileJSON of one preset of one raster tileset. A raster record names its
// presets, and a preset is the rendering the service bakes into the tiles
// (band combination, rescale, colormap), so the ID alone does not address a
// document. The tiles themselves live under the same prefix, at
// `/raster/{id}/{preset}/{z}/{x}/{y}.png`, and only the TileJSON says so.
export function rasterTilejsonUrl(baseUrl, tilesetId, preset) {
  return `${trimSlash(baseUrl)}/raster/${tilesetId}/${preset}/tilejson.json`;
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
//
// The whole document is what is cached, not one of its maps: the vector and
// the raster index arrive in the same document, so a page with a PMTiles
// archive and a COG beside it reads one shard, not two.
const lookupCache = new Map();

// The key of the vector index, and of the raster index, in a lookup document.
const HREF_INDEX = 'by_href';
const RASTER_INDEX = 'by_raster_href';

async function fetchIndexDoc(url, fetchImpl) {
  try {
    const res = await fetchImpl(url);
    if (!res.ok) {
      return null;
    }
    const doc = await res.json();
    return doc && typeof doc === 'object' ? doc : null;
  }
  catch (err) {
    console.warn('Tile server lookup unavailable', url, err);
    return null;
  }
}

function indexOf(doc, key) {
  const map = doc && doc[key];
  return map && typeof map === 'object' ? map : null;
}

function cached(key, make) {
  if (!lookupCache.has(key)) {
    lookupCache.set(key, make());
  }
  return lookupCache.get(key);
}

function loadDoc(url, key, fetchImpl) {
  return cached(key, () => fetchIndexDoc(url, fetchImpl));
}

async function loadIndex(baseUrl, index, fetchImpl) {
  const base = trimSlash(baseUrl);
  return indexOf(await loadDoc(lookupUrl(base), base, fetchImpl), index);
}

async function loadShardIndex(baseUrl, prefix, index, fetchImpl) {
  const base = trimSlash(baseUrl);
  const doc = await loadDoc(shardUrl(base, prefix), `${base}|${prefix}`, fetchImpl);
  return { loaded: doc !== null, map: indexOf(doc, index) };
}

export function loadLookup(baseUrl, fetchImpl = fetch) {
  return loadIndex(baseUrl, HREF_INDEX, fetchImpl);
}

export function loadShard(baseUrl, prefix, fetchImpl = fetch) {
  return loadShardIndex(baseUrl, prefix, HREF_INDEX, fetchImpl).then(r => r.map);
}

// The raster index has no public reader of its own. `resolveRasterTilesets`
// is the whole of what a caller needs from it, and a second door on the same
// document would be one more thing to keep in step with the shard rules in
// loadSourceIndex.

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

// The index that covers one source URL. A shard is authoritative for its own
// prefix, so an href the shard does not list is an href the service does not
// hold. The whole document is read only where a shard cannot be.
//
// `missingIsEmpty` is what the two branches disagree about, and only for a
// shard that loaded without carrying the index at all. For the vector index
// that is a malformed shard, and the whole document is read instead. For the
// raster index it is a service that predates the raster branch. The whole
// index is large at national scale, and it lacks the raster map for the same
// reason, so reading it answers nothing. The raster branch therefore takes
// the loaded shard as an empty answer.
async function loadSourceIndex(baseUrl, href, index, fetchImpl, missingIsEmpty) {
  const prefix = await shardPrefix(href);
  if (prefix) {
    const { loaded, map } = await loadShardIndex(baseUrl, prefix, index, fetchImpl);
    if (map) {
      return map;
    }
    if (loaded && missingIsEmpty) {
      return {};
    }
  }
  return loadIndex(baseUrl, index, fetchImpl);
}

// The tileset ID for an archive URL, or null when the service does not hold
// it. A collection with several archives maps to several IDs. This resolver
// takes the first, because the caller resolves one asset at a time and each
// asset is one archive.
export async function resolveTileset(baseUrl, href, fetchImpl = fetch) {
  if (!baseUrl || !href || isTileServerUnusable(href)) {
    return null;
  }
  const byHref = await loadSourceIndex(baseUrl, href, HREF_INDEX, fetchImpl, false);
  if (!byHref) {
    return null;
  }
  const ids = byHref[href];
  if (Array.isArray(ids) && ids.length > 0 && typeof ids[0] === 'string') {
    return ids[0];
  }
  return null;
}

// The kinds of raster record the service publishes. `cog` and `zarr` render
// one dataset, `cog-mosaic` renders a whole collection from its item mirror.
// A record of any other kind is one this version does not understand, and it
// is left alone rather than guessed at.
export const RASTER_KINDS = ['cog', 'cog-mosaic', 'zarr'];

// One raster record, as this client uses it, or null for a record it cannot
// use. A record with no preset is such a case: the tile route is
// `/raster/{id}/{preset}/{z}/{x}/{y}.png`, so a preset is not optional, and
// there is no default to fall back on.
function rasterRecord(entry) {
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  const { id, kind } = entry;
  if (typeof id !== 'string' || id.length === 0 || !RASTER_KINDS.includes(kind)) {
    return null;
  }
  const presets = Array.isArray(entry.presets)
    ? entry.presets.filter(p => typeof p === 'string' && p.length > 0)
    : [];
  if (presets.length === 0) {
    return null;
  }
  return {
    id,
    kind,
    presets,
    assetKey: typeof entry.asset_key === 'string' ? entry.asset_key : null,
  };
}

// The raster records the service holds for one source URL, in the order the
// index lists them, with the unusable ones dropped. An empty array means the
// service renders nothing for this URL, which is the common answer.
//
// `isTileServerUnusable` does not gate this branch. That mark records a
// gateway that failed to serve vector tiles for one archive, and the map sets
// it from a MapLibre tile error. A raster tileset answers a tile outside its
// coverage with a miss by design, so this branch never sets the mark and must
// not read it.
export async function resolveRasterTilesets(baseUrl, href, fetchImpl = fetch) {
  if (!baseUrl || !href) {
    return [];
  }
  const byRasterHref = await loadSourceIndex(baseUrl, href, RASTER_INDEX, fetchImpl, true);
  if (!byRasterHref) {
    return [];
  }
  const entries = byRasterHref[href];
  if (!Array.isArray(entries)) {
    return [];
  }
  return entries.map(rasterRecord).filter(Boolean);
}

// The one record the map draws for a source URL, or null. A single-dataset
// record wins over a mosaic: it renders exactly the pixels of this asset,
// while a mosaic renders a collection the asset belongs to. Otherwise the
// index order stands.
export async function resolveRasterTileset(baseUrl, href, fetchImpl = fetch) {
  const records = await resolveRasterTilesets(baseUrl, href, fetchImpl);
  return records.find(r => r.kind !== 'cog-mosaic') ?? records[0] ?? null;
}

// The preset to request of a record: the caller's choice where the record
// offers it, else the record's first preset, which the service lists in the
// order it means them to be tried.
export function rasterPreset(record, preferred = null) {
  if (!record || !Array.isArray(record.presets) || record.presets.length === 0) {
    return null;
  }
  if (preferred && record.presets.includes(preferred)) {
    return preferred;
  }
  return record.presets[0];
}

// A TileJSON document the map can use, or null. A document without a non-empty
// `vector_layers` is not usable here: the MapLibre stack needs the layer names
// to build default layers, and a raster tileset carries none. Returning null
// for that case doubles as the raster guard, so the caller never reads the
// PMTiles header to find the tile type on the happy path.
//
// That guard stays exactly as it was. The raster branch does not relax it: it
// has its own loader below, which refuses a vector document in turn, so a
// mix-up between the two routes draws nothing rather than something wrong.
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

// A raster tileset whose TileJSON holds it back from the current zoom draws
// nothing, and a blank map under a layer that is switched on reads as a bug.
// The map layer posts this reason instead, and clears it once the user zooms
// in far enough. It is the raster twin of ZARR_NOTICE_ZOOM_IN.
export const RASTER_NOTICE_ZOOM_IN = 'raster-zoom-in';

// The tile size a raster tileset is served at, where its TileJSON omits the
// field. The service bakes 256-pixel tiles, and MapLibre's own default is 512,
// so the fallback has to be stated rather than left out.
const DEFAULT_RASTER_TILE_SIZE = 256;

// The half-extent of Web Mercator in metres, which is the x of 180 degrees.
const MERCATOR_EXTENT = 20037508.342789244;

const EARTH_RADIUS = 6378137;

// MapLibre reads a raster source's `bounds` as WGS84 degrees and clamps each
// value into range before testing tiles against it. Bounds in any other unit
// therefore clamp to an empty box, every tile falls outside it, and the map
// requests nothing and draws nothing — with no error on the console, in the
// network log or on the map. That is the worst failure this module can pass
// on, so a bounds it cannot read is dropped rather than forwarded: without
// one the map requests tiles everywhere and the service answers a miss
// outside its coverage, which it does by design.
function degreeBounds(bounds) {
  const [west, south, east, north] = bounds;
  if (west >= east || south >= north) {
    return null;
  }
  if (Math.abs(west) <= 180 && Math.abs(east) <= 180
    && Math.abs(south) <= 90 && Math.abs(north) <= 90) {
    return bounds;
  }
  return null;
}

// The same box read as EPSG:3857 metres, which is what the tile server's own
// projection gives a publisher who forwards it unconverted. Degrees are tried
// first, so a sub-kilometre box near null island stays degrees; nothing else
// is ambiguous.
function mercatorBounds(bounds) {
  if (bounds.some(n => Math.abs(n) > MERCATOR_EXTENT)) {
    return null;
  }
  const lon = x => (x / EARTH_RADIUS) * (180 / Math.PI);
  const lat = y => (2 * Math.atan(Math.exp(y / EARTH_RADIUS)) - Math.PI / 2) * (180 / Math.PI);
  return degreeBounds([lon(bounds[0]), lat(bounds[1]), lon(bounds[2]), lat(bounds[3])]);
}

// The bounds a MapLibre raster source can use, or null for a document whose
// bounds this client cannot place.
export function readableBounds(bounds) {
  if (!Array.isArray(bounds) || bounds.length !== 4
    || !bounds.every(n => typeof n === 'number' && Number.isFinite(n))) {
    return null;
  }
  return degreeBounds(bounds) ?? mercatorBounds(bounds);
}

// The fields a MapLibre raster source needs, read out of a raster TileJSON, or
// null for a document that cannot back one.
//
// A document that names vector layers is refused: it is a vector tileset, and
// drawing it as a raster source would request `.png` tiles of an `.mvt` route.
// A document without tile templates is refused for the same reason the vector
// loader refuses one. The caller inlines the templates into the source rather
// than hand MapLibre the TileJSON URL, which would cost a second fetch of the
// document per layer.
//
// `source` carries the document's `portolan:source`, which names the asset the
// tileset was rendered from. The caller checks it against the href it resolved,
// exactly as the vector path does.
export function rasterTilejsonFields(doc) {
  if (!doc || typeof doc !== 'object') {
    return null;
  }
  if (Array.isArray(doc.vector_layers) && doc.vector_layers.length > 0) {
    return null;
  }
  const tiles = Array.isArray(doc.tiles)
    ? doc.tiles.filter(t => typeof t === 'string' && t.length > 0)
    : [];
  if (tiles.length === 0) {
    return null;
  }
  const fields = {
    tiles,
    tileSize: typeof doc.tileSize === 'number' ? doc.tileSize : DEFAULT_RASTER_TILE_SIZE,
  };
  if (typeof doc.minzoom === 'number') {fields.minzoom = doc.minzoom;}
  if (typeof doc.maxzoom === 'number') {fields.maxzoom = doc.maxzoom;}
  if (doc.bounds !== undefined) {
    const bounds = readableBounds(doc.bounds);
    if (bounds) {
      fields.bounds = bounds;
    }
    else {
      console.warn('Tile server raster TileJSON has bounds this client cannot '
        + 'place; drawing the layer without them', doc.bounds);
    }
  }
  if (typeof doc.attribution === 'string') {fields.attribution = doc.attribution;}
  if (typeof doc['portolan:source'] === 'string') {fields.source = doc['portolan:source'];}
  return fields;
}

export async function loadRasterTilejson(url, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url);
    if (!res.ok) {
      return null;
    }
    return rasterTilejsonFields(await res.json());
  }
  catch (err) {
    console.warn('Tile server raster TileJSON unavailable', url, err);
    return null;
  }
}

// The MapLibre raster source for those fields. `source` is this module's own
// bookkeeping and is not part of the style specification, so it is left out.
export function rasterSourceSpec(fields) {
  if (!fields || !Array.isArray(fields.tiles) || fields.tiles.length === 0) {
    return null;
  }
  // eslint-disable-next-line no-unused-vars -- `source` is dropped on purpose
  const { source, ...spec } = fields;
  return { type: 'raster', ...spec };
}
