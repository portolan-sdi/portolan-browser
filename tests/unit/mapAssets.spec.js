import { describe, it, expect } from 'vitest'
import {
  isMapRenderableAsset,
  isXyzRasterAsset,
  isImageryCollection,
  serverRasterTileset,
  hasServerRaster,
} from '../../src/utils/mapAssets.js'

describe('isMapRenderableAsset', () => {
  it('reports a single-file parquet asset as renderable', () => {
    expect(isMapRenderableAsset({ type: 'application/vnd.apache.parquet', href: './items.parquet' })).toBe(true)
  })

  it('reports a glob parquet asset as not renderable: the layer downloads one file', () => {
    const type = 'application/vnd.apache.parquet'
    expect(isMapRenderableAsset({ type, href: './zone=*/utm*.parquet' })).toBe(false)
    // getAbsoluteUrl() percent-encodes the asterisk
    expect(isMapRenderableAsset({
      type,
      href: './zone=*/utm*.parquet',
      getAbsoluteUrl: () => 'https://example.com/col/zone=%2A/utm%2A.parquet',
    })).toBe(false)
  })

  it('reports a non-parquet asset without tiles as not renderable', () => {
    expect(isMapRenderableAsset({ type: 'image/png', href: 'thumb.png' })).toBe(false)
  })

  it('reports a raster tile template as renderable', () => {
    expect(isMapRenderableAsset({
      type: 'image/png',
      href: 'https://tiles.example.com/naip/{z}/{x}/{y}.png',
    })).toBe(true)
  })
})

describe('isXyzRasterAsset', () => {
  it('reports a picture served from a tile template', () => {
    for (const type of ['image/png', 'image/jpeg', 'image/webp']) {
      expect(isXyzRasterAsset({ type, href: 'https://t.example.com/{z}/{x}/{y}.png' })).toBe(true)
    }
  })

  // A thumbnail is a picture too. The template is what makes it a tileset.
  it('reports a plain image as not a tileset', () => {
    expect(isXyzRasterAsset({ type: 'image/png', href: 'thumb.png' })).toBe(false)
  })

  it('reports a vector tile template as not a raster tileset', () => {
    expect(isXyzRasterAsset({
      type: 'application/vnd.mapbox-vector-tile',
      href: 'https://t.example.com/{z}/{x}/{y}.mvt',
    })).toBe(false)
  })
})

// The ranking the seamless-raster plan asks for: where the tile server renders
// an asset, its tiles stand in for decoding the file in the browser.
describe('server-rendered rasters', () => {
  const href = 'https://example.com/overview.tif'
  const cog = { href, type: 'image/tiff; application=geotiff' }
  // A rendering, as the map layer resolves one: the server's record plus the
  // preset and the raster TileJSON the tiles are drawn from.
  const record = {
    id: 'cat/col/overview',
    kind: 'cog',
    presets: ['natural'],
    preset: 'natural',
    fields: { tiles: ['https://tiles.test/raster/cat/col/overview/natural/{z}/{x}/{y}.png'], tileSize: 256 },
  }

  it('finds the record the lookup resolved for an asset', () => {
    expect(serverRasterTileset(cog, { [href]: record })).toBe(record)
  })

  it('finds nothing without an index, or for an asset the index misses', () => {
    expect(serverRasterTileset(cog, null)).toBeNull()
    expect(serverRasterTileset(cog, {})).toBeNull()
    expect(serverRasterTileset({ href: 'https://example.com/other.tif' }, { [href]: record })).toBeNull()
  })

  it('reads an absolute URL the way the rest of the map does', () => {
    const relative = { href: './overview.tif', getAbsoluteUrl: () => href }
    expect(serverRasterTileset(relative, { [href]: record })).toBe(record)
  })

  it('replaces a client-side decode of a COG the service renders', () => {
    expect(hasServerRaster(cog, { [href]: record })).toBe(true)
    expect(hasServerRaster(cog, { [href]: { ...record, kind: 'zarr' } })).toBe(true)
  })

  // A mosaic draws the collection's items. The overview beside it is the
  // low-zoom tier of the same ladder, not a second copy of the mosaic.
  it('does not replace a decode for a mosaic of the collection', () => {
    expect(hasServerRaster(cog, { [href]: { ...record, kind: 'cog-mosaic' } })).toBe(false)
  })

  it('does not replace a decode with no record at all', () => {
    expect(hasServerRaster(cog, {})).toBe(false)
    expect(hasServerRaster(cog, null)).toBe(false)
  })
})

// Whether what the map draws from a collection's mirror is an index of
// pictures rather than a set of features. The no-tiles warning asks a vector
// collection for tiles, and must ask an imagery collection for nothing of the
// sort (publisher policy is against raster PMTiles).
describe('isImageryCollection', () => {
  const cog = 'image/tiff; application=geotiff; profile=cloud-optimized'

  it('reads a collection whose items declare a COG as imagery', () => {
    expect(isImageryCollection({ item_assets: { visual: { type: cog, roles: ['data', 'visual'] } } })).toBe(true)
  })

  it('reads a collection of features as features', () => {
    expect(isImageryCollection({
      item_assets: { data: { type: 'application/vnd.apache.parquet', roles: ['data'] } },
    })).toBe(false)
  })

  // A thumbnail is a picture of the data, not the data.
  it('does not read a thumbnail as imagery', () => {
    expect(isImageryCollection({ item_assets: { thumbnail: { type: 'image/png', roles: ['thumbnail'] } } })).toBe(false)
  })

  it('reads a collection that declares no item assets as features', () => {
    expect(isImageryCollection({ item_assets: {} })).toBe(false)
    expect(isImageryCollection({})).toBe(false)
    expect(isImageryCollection(null)).toBe(false)
  })
})
