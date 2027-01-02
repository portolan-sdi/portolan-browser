import { describe, it, expect } from 'vitest'
import { portolanClaim, zarrDisplayReadiness } from '../../src/utils/displayReadiness.js'

// Fixture JSON snippets below are modeled on real dynamical.org collections
// (https://stac.dynamical.org/), trimmed to what the classifier reads.

describe('portolanClaim', () => {
  it('is true for a collection whose stac_extensions names a portolan schema', () => {
    const collection = {
      type: 'Collection',
      stac_extensions: [
        'https://schemas.portolan-sdi.org/portolan/v0.2.0/schema.json',
        'https://stac-extensions.github.io/datacube/v2.2.0/schema.json',
      ],
    }
    expect(portolanClaim(collection)).toBe(true)
  })

  it('is true for a catalog on a different portolan schema version', () => {
    const catalog = {
      type: 'Catalog',
      stac_extensions: [
        'https://schemas.portolan-sdi.org/portolan/v0.3.0/schema.json',
      ],
    }
    expect(portolanClaim(catalog)).toBe(true)
  })

  it('is false for a collection with other extensions but no portolan schema', () => {
    const collection = {
      type: 'Collection',
      stac_extensions: [
        'https://stac-extensions.github.io/datacube/v2.2.0/schema.json',
      ],
    }
    expect(portolanClaim(collection)).toBe(false)
  })

  it('is false for a catalog with no stac_extensions at all', () => {
    const catalog = { type: 'Catalog' }
    expect(portolanClaim(catalog)).toBe(false)
  })

  it('is false when stac_extensions is not an array', () => {
    expect(portolanClaim({ stac_extensions: 'not-an-array' })).toBe(false)
  })
})

describe('zarrDisplayReadiness', () => {
  it('is ready for a collection chunked for map display (gmgsi-icechunk shape)', () => {
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal' },
        x: { type: 'spatial', axis: 'x', reference_system: 4326 },
        y: { type: 'spatial', axis: 'y', reference_system: 4326 },
      },
      'cube:variables': {
        visible: {
          dimensions: ['time', 'y', 'x'],
          type: 'data',
          chunks: [1, 375, 1250],
        },
      },
    }
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'ready' })
  })

  it('is ready for a y/x grid declared only by CF units, no reference_system (task 5 shape)', () => {
    // google-weathernext2-forecast-operational-virtual: dims named x/y, no
    // reference_system or proj:code, CRS comes from CF units alone.
    const collection = {
      'cube:dimensions': {
        init_time: { type: 'temporal' },
        y: { type: 'spatial', axis: 'y', unit: 'degree_north', size: 721 },
        x: { type: 'spatial', axis: 'x', unit: 'degree_east', size: 1440 },
      },
      'cube:variables': {
        temperature_2m: {
          dimensions: ['init_time', 'y', 'x'],
          type: 'data',
          chunks: [1, 721, 1440],
        },
      },
      assets: {
        icechunk: {
          'icechunk:virtual_chunk_containers': [
            { url_prefix: 'https://wn.dynamical.org/chunks/' },
          ],
        },
      },
    }
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'ready' })
  })

  it('is heavy for a collection chunked for time-series analysis (noaa-gfs-analysis shape)', () => {
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal' },
        latitude: { type: 'spatial', axis: 'y', reference_system: 4326 },
        longitude: { type: 'spatial', axis: 'x', reference_system: 4326 },
      },
      'cube:variables': {
        temperature_2m: {
          dimensions: ['time', 'latitude', 'longitude'],
          type: 'data',
          chunks: [1440, 50, 50],
          shards: [1440, 400, 400],
        },
        precipitation_surface: {
          dimensions: ['time', 'latitude', 'longitude'],
          type: 'data',
          chunks: [1440, 50, 50],
        },
      },
    }
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'heavy', factor: 1440 })
  })

  it('takes the min amplification across variables when they differ', () => {
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal' },
        y: { type: 'spatial', axis: 'y' },
        x: { type: 'spatial', axis: 'x' },
      },
      'cube:variables': {
        wellChunked: { dimensions: ['time', 'y', 'x'], type: 'data', chunks: [1, 100, 100] },
        badlyChunked: { dimensions: ['time', 'y', 'x'], type: 'data', chunks: [500, 100, 100] },
      },
    }
    // min(1, 500) = 1, well under the cap, so the collection is still ready.
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'ready' })
  })

  it('falls back to dynamical-org:chunking when cube:variables lacks chunks', () => {
    // noaa-gfs-analysis carries a collection-level dynamical-org:chunking
    // object in addition to cube:variables; this fixture omits the
    // cube:variables chunks to exercise the fallback path alone.
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal' },
        latitude: { type: 'spatial', axis: 'y', reference_system: 4326 },
        longitude: { type: 'spatial', axis: 'x', reference_system: 4326 },
      },
      'cube:variables': {
        temperature_2m: {
          dimensions: ['time', 'latitude', 'longitude'],
          type: 'data',
        },
      },
      'dynamical-org:chunking': {
        dtype: 'float32',
        chunk: {
          dimensions: ['time', 'latitude', 'longitude'],
          shape: [1440, 50, 50],
        },
        shard: {
          dimensions: ['time', 'latitude', 'longitude'],
          shape: [1440, 400, 400],
        },
      },
    }
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'heavy', factor: 1440 })
  })

  it('is codec (gribberish) for a virtual store over a NOAA *-pds GRIB archive (noaa-gfs-forecast-virtual shape)', () => {
    const collection = {
      'cube:dimensions': {
        init_time: { type: 'temporal' },
        lead_time: { type: 'other' },
        latitude: { type: 'spatial', axis: 'y', reference_system: 4326 },
        longitude: { type: 'spatial', axis: 'x', reference_system: 4326 },
      },
      'cube:variables': {
        temperature_2m: {
          dimensions: ['init_time', 'lead_time', 'latitude', 'longitude'],
          type: 'data',
          chunks: [1, 1, 721, 1440],
        },
      },
      assets: {
        icechunk: {
          href: 'https://dynamical-noaa-gfs.s3.us-west-2.amazonaws.com/noaa-gfs-forecast-virtual/v0.1.0.icechunk',
          type: 'application/x-icechunk',
          roles: ['data'],
          'icechunk:virtual_chunk_containers': [
            {
              url_prefix: 's3://noaa-gfs-bdp-pds/',
              credentials: { type: 's3', anonymous: true },
            },
          ],
        },
      },
    }
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'codec', codec: 'gribberish' })
  })

  it('is codec (gribberish) for a prefix ending in a bare .grib2 path', () => {
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal' },
        y: { type: 'spatial', axis: 'y' },
        x: { type: 'spatial', axis: 'x' },
      },
      'cube:variables': {
        temperature_2m: { dimensions: ['time', 'y', 'x'], type: 'data', chunks: [1, 100, 100] },
      },
      assets: {
        icechunk: {
          'icechunk:virtual_chunk_containers': [
            { url_prefix: 'https://example.org/archive/some-model.grib2' },
          ],
        },
      },
    }
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'codec', codec: 'gribberish' })
  })

  it('treats grid as higher precedence than heavy when both trip', () => {
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal' },
        feature_id: { type: 'other', size: 2776738 },
      },
      'cube:variables': {
        streamflow: {
          dimensions: ['time', 'feature_id'],
          type: 'data',
          chunks: [672, 30000],
        },
      },
    }
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'grid' })
  })

  it('is grid for a collection with no y/x or lat/lon dimension pair (nwm-streamflow shape)', () => {
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal' },
        feature_id: {
          type: 'other',
          size: 2776738,
          description: 'NHDPlusV2 ComID (reach identifier), not a spatial grid axis.',
        },
      },
      'cube:variables': {
        streamflow: {
          dimensions: ['time', 'feature_id'],
          type: 'data',
          chunks: [672, 30000],
        },
      },
    }
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'grid' })
  })

  it('is unknown for a collection with no cube metadata at all', () => {
    const collection = {
      type: 'Collection',
      id: 'no-cube-metadata',
      assets: {},
    }
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'unknown' })
  })

  it('is unknown when the collection argument itself has no cube metadata', () => {
    expect(zarrDisplayReadiness({})).toEqual({ state: 'unknown' })
  })
})
