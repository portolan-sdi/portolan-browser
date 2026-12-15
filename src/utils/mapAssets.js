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
