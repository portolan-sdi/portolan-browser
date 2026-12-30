// The download feature's cheap support gate, and its small/large size
// gate.
//
// Both halves live in src/utils/download/support.js, and both are tested
// against the shapes the live Portolan registry actually publishes rather
// than an idealized one: most 0.3.0 collections carry `file:size` and
// nothing about geometry type at all, so `downloadSizeClass` has to treat
// an absent `geoparquet:geometry_type` as "use the non-polygon ceiling",
// never as "refuse to size this". The numbers below are taken from the
// catalog-grader smoke matrix (verified against the live registry):
// trimet/stops (278,310 bytes, 5,947 rows, no geometry type declared) and
// luxembourg-act's communes collection (1,165,697 bytes,
// `["MultiPolygon","Polygon"]`).

import { describe, it, expect } from 'vitest'
import { downloadSizeClass, mayHaveDownloadableVector } from '../../src/utils/download/support.js'

// A size gate calibrated well above trimet/stops and well below the
// luxembourg communes file, so the two real fixtures land on opposite
// sides of "small" without the test depending on PR 3's actual numbers.
const CEILINGS = { smallBytes: 500_000, smallPolygonBytes: 2_000_000 }

describe('downloadSizeClass', () => {
  it('sizes an asset with no declared geometry type by the non-polygon ceiling (trimet/stops)', () => {
    const asset = { 'file:size': 278_310 }
    expect(downloadSizeClass(asset, CEILINGS)).toBe('small')
  })

  it('calls an undeclared-geometry asset large once it crosses the non-polygon ceiling', () => {
    const asset = { 'file:size': 600_000 }
    expect(downloadSizeClass(asset, CEILINGS)).toBe('large')
  })

  it('uses the polygon ceiling when geoparquet:geometry_type mentions Polygon, as an array (luxembourg communes)', () => {
    const asset = { 'file:size': 1_165_697, 'geoparquet:geometry_type': ['MultiPolygon', 'Polygon'] }
    // Over the non-polygon ceiling but under the polygon one: this is
    // exactly the case that would be mis-sized by falling back to
    // smallBytes for a declared polygon type.
    expect(downloadSizeClass(asset, CEILINGS)).toBe('small')
  })

  it('still calls a polygon asset large once it crosses the (higher) polygon ceiling', () => {
    const asset = { 'file:size': 3_000_000, 'geoparquet:geometry_type': 'Polygon' }
    expect(downloadSizeClass(asset, CEILINGS)).toBe('large')
  })

  it('reports unknown, not a guess, when file:size is absent entirely', () => {
    const asset = { 'geoparquet:geometry_type': 'Point' }
    expect(downloadSizeClass(asset, CEILINGS)).toBe('unknown')
  })

  it('reads file:size through getMetadata when the asset is a stac-js object rather than a plain one', () => {
    const asset = {
      getMetadata: key => ({ 'file:size': 100_000, 'geoparquet:geometry_type': undefined }[key])
    }
    expect(downloadSizeClass(asset, CEILINGS)).toBe('small')
  })
})

describe('mayHaveDownloadableVector', () => {
  it('says no for an asset with no parquet data role and no partitioning (a plain raster collection)', () => {
    const collection = {
      isCollection: true,
      isItem: false,
      assets: {
        data: { href: './dem.tif', type: 'image/tiff; application=geotiff', roles: ['data'] }
      }
    }
    expect(mayHaveDownloadableVector(collection)).toBe(false)
  })

  it('says no for junk and for a catalog, which has no dataset of its own', () => {
    expect(mayHaveDownloadableVector(null)).toBe(false)
    expect(mayHaveDownloadableVector('collection')).toBe(false)
    expect(mayHaveDownloadableVector({ isCatalog: true, isCollection: false, isItem: false })).toBe(false)
  })
})
