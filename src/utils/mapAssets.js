// Asset predicates shared between StacMapLayer (which renders assets) and
// HrefActions (which decides whether to offer "Show on map"). One source of
// truth: an asset gets the button exactly when the map layer has a renderer
// for it. This module must stay free of maplibre-gl and hyparquet imports so
// HrefActions can import it without pulling the map bundle into every page.

import { isLoadableIcebergAsset } from './icebergShared.js';
import { isLoadableParquetAsset } from './parquetShared.js';

export const COG_MIME_TYPES = [
  'image/tiff',
  'image/tiff; application=geotiff',
  'image/tiff; application=geotiff; profile=cloud-optimized',
  'image/vnd.stac.geotiff',
  'application/x-geotiff',
];

export const PMTILES_MIME_TYPES = [
  'application/vnd.pmtiles',
];

export const MVT_MIME_TYPES = [
  'application/vnd.mapbox-vector-tile',
  'application/x-protobuf',
];

// The pictures a raster tile endpoint serves. The central Portolan tile
// server renders PNG; a publisher's own endpoint may render any of these.
export const RASTER_TILE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
];

export function assetHref(asset) {
  return asset.getAbsoluteUrl?.() || asset.href || '';
}

export function isCogAsset(asset) {
  const type = asset.type || '';
  return COG_MIME_TYPES.some(mt => type.includes(mt));
}

export function isPmtilesAsset(asset) {
  const type = asset.type || '';
  const href = assetHref(asset);
  return PMTILES_MIME_TYPES.some(mt => type.includes(mt)) || href.endsWith('.pmtiles');
}

export function isXyzVectorAsset(asset) {
  const type = asset.type || '';
  const href = assetHref(asset);
  if (!href.includes('{z}') || !href.includes('{x}') || !href.includes('{y}')) {return false;}
  return MVT_MIME_TYPES.some(mt => type.includes(mt));
}

// A tile template that serves pictures rather than vector tiles. A thumbnail
// is also a picture, so the tile template is what separates the two: an asset
// without `{z}/{x}/{y}` in its href names one image, not a tileset.
export function isXyzRasterAsset(asset) {
  const type = asset.type || '';
  const href = assetHref(asset);
  if (!href.includes('{z}') || !href.includes('{x}') || !href.includes('{y}')) {return false;}
  return RASTER_TILE_MIME_TYPES.some(mt => type.includes(mt));
}

export function isTileJsonAsset(asset) {
  const type = asset.type || '';
  const roles = Array.isArray(asset.roles) ? asset.roles : [];
  if (!type.startsWith('application/json')) {return false;}
  return roles.includes('tiles');
}

// Everything StacMapLayer.setAssets can draw: COGs, PMTiles, XYZ vector
// tiles, TileJSON, GeoParquet, and static-catalog Iceberg tables. Plain browser images, SVG, GeoJSON, and
// Zarr assets have no renderer in the MapLibre layer, so they must not be
// advertised as showable. A parquet asset with a glob href is not showable
// either: the layer downloads one file, and a glob names many.
export function isMapRenderableAsset(asset) {
  return isCogAsset(asset)
    || isPmtilesAsset(asset)
    || isXyzVectorAsset(asset)
    || isXyzRasterAsset(asset)
    || isTileJsonAsset(asset)
    || isLoadableParquetAsset(asset)
    || isLoadableIcebergAsset(asset);
}

// A Portolan collection registers its PMTiles visualization derivative through
// a collection-level `rel: "pmtiles"` link (PORTO-FMT-011, MUST). Publishing
// the same archive as an asset is optional, and says something else: that the
// publisher also offers the file as a download (PORTO-FMT-013, MAY). A
// conformant collection can therefore carry the link and no asset, so the link
// is the only place the renderer is guaranteed to find the tiles.
//
// stac-js Link objects extend STACReference, so they already answer `href`,
// `type`, `title` and `getAbsoluteUrl()` — everything the tile renderer reads
// from an asset. They pass through as they are rather than being copied into a
// synthetic asset, which would lose the relative-href resolution that
// `getAbsoluteUrl` does against the collection's own URL.
// getLinksWithRels, not getStacLinksWithRel: the latter keeps only links whose
// media type is a STAC one, and `application/vnd.pmtiles` is not, so it drops
// every link this function exists to find.
export function pmtilesLinks(stac) {
  if (!stac || typeof stac.getLinksWithRels !== 'function') {return [];}
  return stac.getLinksWithRels(['pmtiles']).filter(isPmtilesAsset);
}

// Everything a collection offers the map: its assets, plus any PMTiles its
// links register that no asset already covers. When a publisher declares both
// for one archive — which the specification allows, and which means "render
// this and offer it for download" — the asset wins, because it carries the
// roles and the title the layer control reads.
export function renderableSources(stac) {
  if (!stac || typeof stac.getAssets !== 'function') {return [];}
  const assets = stac.getAssets();
  // An unresolvable href reads as the empty string. Keeping it out of the set
  // stops two such entries from cancelling each other as if they named one
  // archive. The set also grows as links are accepted, so a collection that
  // registers the same archive twice still yields one source.
  const covered = new Set(assets.map(asset => assetHref(asset)).filter(Boolean));
  const extra = [];
  for (const link of pmtilesLinks(stac)) {
    const href = assetHref(link);
    if (!href || covered.has(href)) {continue;}
    covered.add(href);
    extra.push(link);
  }
  return assets.concat(extra);
}

// The raster tileset the central tile server renders for an asset, or null.
//
// `index` is the resolved raster branch of the server's lookup: source URL ->
// a rendering, which is one of the server's records (`id`, `kind`, `presets`)
// with the preset and the raster TileJSON the map draws it from. The key is
// the asset's own href for a COG or a Zarr store, and the item-mirror URL for
// a mosaic of the collection the asset belongs to, so one map answers both.
//
// Only a rendering that resolved all the way to a usable TileJSON is in the
// index. That is what lets the ranking below stand down a client-side decode
// without risking a blank map.
export function serverRasterTileset(asset, index) {
  if (!index) {return null;}
  const href = assetHref(asset);
  return (href && index[href]) || null;
}

// Whether server-rendered tiles stand in for decoding this asset in the
// browser. True only for a record that renders the asset's own pixels: a
// mosaic renders the collection's items, not this asset, so it adds a layer
// without replacing one.
//
// This is the ranking the seamless-raster plan asks for (D3): where the
// service renders a COG or a Zarr store, its XYZ tiles outrank a
// whole-collection client-side decode of the same pixels. The service reads
// the file once and serves a CDN-cached picture; the browser would fetch and
// decode the overviews itself, and drawing both stacks two pictures of one
// dataset. Vector and PMTiles preferences are untouched: a vector tileset
// never reaches this map.
export function hasServerRaster(asset, index) {
  const record = serverRasterTileset(asset, index);
  return Boolean(record) && record.kind !== 'cog-mosaic';
}

// Whether a collection holds pictures rather than features: its items carry
// COG assets, as `item_assets` declares them. A mirror of such a collection
// is a table of scene footprints, so what the map draws from it is an index
// of the imagery, not the imagery.
//
// `item_assets` is what this reads, and only that. The alternative is to open
// an item, which the map does not do to write a notice, and a collection-level
// COG says nothing here: a vector collection may ship an overview picture
// beside its features.
// The keys a collection's item mirror is found under when its roles do not
// name it. The list is the tile service's own
// (`portolan_tiles_sync.mosaics.ITEMS_ASSET_KEYS`), so both sides of the
// lookup resolve a mirror to the same URL. The roles beside it name an items
// table in catalogs that spell the role their own way.
export const MIRROR_ASSET_KEYS = ['geoparquet-items', 'items', 'quads'];
export const MIRROR_ITEM_ROLES = ['stac-items', 'items'];

// The STAC-GeoParquet copy of a collection's items. It is the key the service
// uses for a mosaic of the whole collection, because a mosaic is rendered
// from the mirror rather than from any one asset.
//
// The spec makes role `collection-mirror` with the parquet media type a MUST,
// and real catalogs break it: the collection this was reported against keys
// its mirror `geoparquet-items` and roles it `["metadata", "stac-items"]`, so
// a role-only rule read it as an ordinary table and asked the service about
// nothing. The service resolves the same href by role first and by key
// second, for the same reason, so a browser that recognised less than the
// service left served mosaics undrawn.
//
// Every branch still wants a parquet asset. The service's key fallback takes
// an asset of any media type, but it then reads that href as parquet, so a
// mirror that is not one renders no mosaic either way, and this keeps an
// `items` link to a JSON file out of the request budget. A wrong guess is
// cheap in any case: it costs one shard read, the budget caps those, and the
// `portolan:source` echo is what proves a match (see _probeServerRaster).
//
// `hasRole` and `getKey` are stac-js'; the plain `roles` and `key` cover an
// asset that is not a stac-js object.
export function mirrorRank(asset) {
  if (!asset) {return -1;}
  if (!isLoadableParquetAsset(asset)) {return -1;}
  const roles = Array.isArray(asset.roles) ? asset.roles : [];
  const hasRole = r => Boolean(asset.hasRole?.(r)) || roles.includes(r);
  // The service's own order: role first, then the keys in its own sequence,
  // then an items role. See portolan_tiles_sync.mosaics.items_asset_href.
  if (hasRole('collection-mirror')) {return 0;}
  const key = typeof asset.getKey === 'function' ? asset.getKey() : asset.key;
  const keyRank = MIRROR_ASSET_KEYS.indexOf(key);
  if (keyRank >= 0) {return 1 + keyRank;}
  return MIRROR_ITEM_ROLES.some(hasRole) ? 1 + MIRROR_ASSET_KEYS.length : -1;
}

// The one asset of these that the service would read as the mirror. A
// collection shipping both `quads` and `geoparquet-items` would otherwise
// spend two of the eight lookup slots asking about the same mosaic, and the
// service answers for one of them only.
export function pickCollectionMirror(assets) {
  let best = null;
  let bestRank = Infinity;
  for (const asset of assets) {
    const rank = mirrorRank(asset);
    if (rank >= 0 && rank < bestRank) {
      best = asset;
      bestRank = rank;
    }
  }
  return best;
}

export function isImageryCollection(stac) {
  const declared = stac?.item_assets;
  if (!declared || typeof declared !== 'object') {return false;}
  return Object.values(declared).some(definition => definition && isCogAsset(definition));
}

// Whether the map has a tile asset to draw. Tiles are the default view of a
// table: they show every row. Without one, the map draws a capped read of the
// table itself, and the data previews warn about that.
//
// Raster tiles are deliberately not counted here. This answers "can a query
// replace what the map draws of this table", and a picture of a raster is not
// a view of a table's rows: it neither shows them nor can it be replaced by a
// filtered set of them.
export function hasTileAsset(assets) {
  return (assets || []).some(asset => isPmtilesAsset(asset) || isXyzVectorAsset(asset) || isTileJsonAsset(asset));
}
