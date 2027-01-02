import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { portolanClaim, zarrDisplayReadiness, zarrVariableChunking, zarrVariableRefusal } from '../../src/utils/displayReadiness.js'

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

// Task 9: the same three reasons, narrowed to one variable of a store. The
// layer control pre-disables a row with a refusal rather than letting the map
// discover it when the reader switches it on.
describe('zarrVariableRefusal', () => {
  // noaa-gfs-analysis, trimmed: `temperature_2m` is chunked across 1440 time
  // steps, `precipitation_surface` across one.
  const mixedStore = {
    'cube:dimensions': {
      time: { type: 'temporal', size: 1440 },
      latitude: { type: 'spatial', axis: 'y', reference_system: 4326 },
      longitude: { type: 'spatial', axis: 'x', reference_system: 4326 },
    },
    'cube:variables': {
      temperature_2m: { dimensions: ['time', 'latitude', 'longitude'], type: 'data', chunks: [1440, 50, 50] },
      precipitation_surface: { dimensions: ['time', 'latitude', 'longitude'], type: 'data', chunks: [1, 400, 400] },
    },
  }
  const variableOf = (collection, name) => ({
    name,
    ...collection['cube:variables'][name],
  })

  it('refuses the heavy variable of a mixed store', () => {
    expect(zarrVariableRefusal(variableOf(mixedStore, 'temperature_2m'), mixedStore))
      .toEqual({ reason: 'heavy', factor: 1440 })
  })

  it('leaves the display-chunked variable of the same store alone', () => {
    expect(zarrVariableRefusal(variableOf(mixedStore, 'precipitation_surface'), mixedStore))
      .toBeNull()
  })

  it('refuses a variable whose last two dimensions are not a y/x pair', () => {
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal' },
        feature_id: { type: 'other', size: 2776738 },
      },
      'cube:variables': {
        streamflow: { dimensions: ['time', 'feature_id'], type: 'data', chunks: [672, 30000] },
      },
    }
    expect(zarrVariableRefusal(variableOf(collection, 'streamflow'), collection))
      .toEqual({ reason: 'grid' })
  })

  it('does not refuse a GRIB-backed variable: the browser decodes gribberish', () => {
    // noaa-gfs-forecast-virtual shape — one init time, one lead time, the full
    // global grid, chunks read through the lazily fetched gribberish codec.
    const collection = {
      'cube:dimensions': {
        init_time: { type: 'temporal' },
        lead_time: { type: 'temporal' },
        latitude: { type: 'spatial', axis: 'y' },
        longitude: { type: 'spatial', axis: 'x' },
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
          'icechunk:virtual_chunk_containers': [{ url_prefix: 's3://noaa-gfs-bdp-pds/' }],
        },
      },
    }
    expect(zarrVariableRefusal(variableOf(collection, 'temperature_2m'), collection)).toBeNull()
  })

  it('refuses a variable that names a codec the browser has no decoder for', () => {
    const collection = {
      'cube:dimensions': {
        y: { type: 'spatial', axis: 'y' },
        x: { type: 'spatial', axis: 'x' },
      },
      'cube:variables': {
        reflectance: {
          dimensions: ['y', 'x'],
          type: 'data',
          chunks: [512, 512],
          codecs: [{ name: 'bytes' }, { name: 'imagecodecs_jpegxl' }],
        },
      },
    }
    expect(zarrVariableRefusal(variableOf(collection, 'reflectance'), collection))
      .toEqual({ reason: 'codec', codec: 'imagecodecs_jpegxl' })
  })

  it('does not refuse a variable whose codecs the browser ships', () => {
    const collection = {
      'cube:dimensions': {
        y: { type: 'spatial', axis: 'y' },
        x: { type: 'spatial', axis: 'x' },
      },
      'cube:variables': {
        tavg: {
          dimensions: ['y', 'x'],
          type: 'data',
          chunks: [512, 512],
          codecs: [{ name: 'bytes' }, { name: 'sharding_indexed' }, { name: 'zstd' }],
        },
      },
    }
    expect(zarrVariableRefusal(variableOf(collection, 'tavg'), collection)).toBeNull()
  })

  it('counts a band axis as read in full rather than over-fetched', () => {
    // tessera-utm30-embeddings: chunked [1, 128, 4096, 4096] over a 128-band
    // axis the compositor reads whole, so nothing is thrown away.
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal', size: 9 },
        band: { type: 'other', size: 128 },
        y: { type: 'spatial', axis: 'y', size: 1011712 },
        x: { type: 'spatial', axis: 'x', size: 69632 },
      },
      'cube:variables': {
        embeddings: { dimensions: ['time', 'band', 'y', 'x'], type: 'data', chunks: [1, 128, 4096, 4096] },
      },
    }
    expect(zarrVariableRefusal(variableOf(collection, 'embeddings'), collection)).toBeNull()
  })

  it('falls back to the collection-wide chunk shape for a variable with none', () => {
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal' },
        latitude: { type: 'spatial', axis: 'y' },
        longitude: { type: 'spatial', axis: 'x' },
      },
      'cube:variables': {
        temperature_2m: { dimensions: ['time', 'latitude', 'longitude'], type: 'data' },
      },
      'dynamical-org:chunking': { chunk: { shape: [1440, 50, 50] } },
    }
    expect(zarrVariableRefusal(variableOf(collection, 'temperature_2m'), collection))
      .toEqual({ reason: 'heavy', factor: 1440 })
  })

  it('refuses nothing for a variable described by bands alone', () => {
    // The Portolan `bands` shape names a variable but never its dimensions, so
    // no refusal can be proved from the metadata.
    expect(zarrVariableRefusal({ name: 'Power', nodata: -9 }, { getAssets: () => [] })).toBeNull()
  })

  it('refuses nothing for a store with no named variable at all', () => {
    expect(zarrVariableRefusal(null, {})).toBeNull()
  })

  it('reads the cube metadata off the asset when it carries its own', () => {
    const asset = {
      'cube:dimensions': {
        time: { type: 'temporal', size: 1440 },
        y: { type: 'spatial', axis: 'y' },
        x: { type: 'spatial', axis: 'x' },
      },
    }
    const variable = { name: 'temperature_2m', dimensions: ['time', 'y', 'x'], chunks: [1440, 50, 50] }
    expect(zarrVariableRefusal(variable, {}, asset)).toEqual({ reason: 'heavy', factor: 1440 })
  })
})

// The band axis whose length only `values` gives. carbonplan-4d-climate's
// `climate` is chunked [2, 12, 4096, 4096] over `band` (2 values) and `month`
// (12): the compositor reads both bands, so the waste is the 12 months alone.
describe('zarrVariableRefusal dimension lengths', () => {
  it('reads a categorical axis length from its values when it declares no size', () => {
    const collection = {
      'cube:dimensions': {
        band: { type: 'other', values: ['tavg', 'prec'] },
        month: { type: 'other', extent: [1, 12] },
        x: { type: 'spatial', axis: 'x', reference_system: 3857 },
        y: { type: 'spatial', axis: 'y', reference_system: 3857 },
      },
      'cube:variables': {
        climate: { dimensions: ['band', 'month', 'y', 'x'], type: 'data', chunks: [2, 12, 4096, 4096] },
      },
    }
    const variable = { name: 'climate', ...collection['cube:variables'].climate }
    expect(zarrVariableRefusal(variable, collection)).toEqual({ reason: 'heavy', factor: 12 })
  })
})

// Fix round 1, finding 2. zarrDisplayReadiness bails to `unknown` before it
// judges a grid it has no metadata for; the per-variable check owes callers
// the same silence. A dimension nothing describes and whose name says nothing
// proves neither that there is a grid nor that there is not.
describe('zarrVariableRefusal with metadata too thin to judge', () => {
  it('refuses nothing when no cube:dimensions describes the trailing axes', () => {
    const collection = {
      'cube:variables': {
        field: { dimensions: ['time', 'row', 'col'], type: 'data', chunks: [1440, 50, 50] },
      },
    }
    const variable = { name: 'field', ...collection['cube:variables'].field }
    expect(zarrVariableRefusal(variable, collection)).toBeNull()
  })

  it('refuses nothing when cube:dimensions covers the other axes but not these', () => {
    const collection = {
      'cube:dimensions': { time: { type: 'temporal', size: 1440 } },
      'cube:variables': {
        field: { dimensions: ['time', 'row', 'col'], type: 'data', chunks: [1440, 50, 50] },
      },
    }
    const variable = { name: 'field', ...collection['cube:variables'].field }
    expect(zarrVariableRefusal(variable, collection)).toBeNull()
  })

  it('still reads a grid off recognisable axis names with no cube:dimensions', () => {
    // The names carry the evidence here, so the heavy check is reached and
    // answers — silence is for metadata that says nothing, not for metadata
    // written tersely.
    const collection = {
      'cube:variables': {
        temperature_2m: { dimensions: ['time', 'latitude', 'longitude'], type: 'data', chunks: [1440, 50, 50] },
      },
    }
    const variable = { name: 'temperature_2m', ...collection['cube:variables'].temperature_2m }
    expect(zarrVariableRefusal(variable, collection)).toEqual({ reason: 'heavy', factor: 1440 })
  })

  it('still refuses a described dimension that declares no spatial axis', () => {
    // nwm-streamflow's `feature_id` is described and is plainly not an axis.
    // Described-and-not-spatial is evidence; undescribed is not.
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal' },
        feature_id: { type: 'other', size: 2776738 },
      },
      'cube:variables': {
        streamflow: { dimensions: ['time', 'feature_id'], type: 'data', chunks: [672, 30000] },
      },
    }
    const variable = { name: 'streamflow', ...collection['cube:variables'].streamflow }
    expect(zarrVariableRefusal(variable, collection)).toEqual({ reason: 'grid' })
  })
})

// Fix round 2, finding 1. The collection grade and the per-variable refusal
// are the same claim at two scales: the panel notice and the chip say what the
// layer rows will say. Checked against the repository's own wild-Zarr
// fixtures, whose chunk shapes, dimensions and codecs were read from the real
// stores (see tests/fixtures/catalogs/zarr-wild/build.mjs).
describe('zarrDisplayReadiness agrees with zarrVariableRefusal', () => {
  const wild = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/catalogs/zarr-wild')
  const collectionsOf = () => readdirSync(wild, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => [entry.name, JSON.parse(readFileSync(join(wild, entry.name, 'collection.json'), 'utf8'))])

  // The drawable paths of a store: the variables the layer control lists, as
  // zarrLayers.js's zarrVariables filters them.
  const dataVariablesOf = collection => Object.entries(collection['cube:variables'] ?? {})
    .filter(([, variable]) => variable?.type === 'data')
    .filter(([, variable]) => Array.isArray(variable.dimensions) && variable.dimensions.length >= 2)
    .map(([name, variable]) => ({ name, ...variable }))

  it.each(collectionsOf())('%s: a heavy grade names a factor every variable agrees with', (id, collection) => {
    const { state, factor } = zarrDisplayReadiness(collection)
    const variables = dataVariablesOf(collection)
    if (state !== 'heavy' || variables.length === 0) {
      return
    }
    const refusals = variables.map(variable => zarrVariableRefusal(variable, collection))
    // Heavy is a claim about every drawable path: the *least* wasteful
    // variable still over-fetches, and by this much.
    expect(refusals.every(refusal => refusal !== null), `${id} has a drawable variable`).toBe(true)
    const heavy = refusals.filter(refusal => refusal.reason === 'heavy')
    expect(heavy.length).toBeGreaterThan(0)
    expect(factor).toBe(Math.min(...heavy.map(refusal => refusal.factor)))
  })

  it.each(collectionsOf())('%s: a ready grade leaves at least one variable drawable', (id, collection) => {
    const { state } = zarrDisplayReadiness(collection)
    const variables = dataVariablesOf(collection)
    if (state !== 'ready' || variables.length === 0) {
      return
    }
    const refusals = variables.map(variable => zarrVariableRefusal(variable, collection))
    expect(refusals.some(refusal => refusal === null), `${id} refuses every variable`).toBe(true)
  })

  // The three fixtures the disagreement showed on, named so a regression says
  // which store it broke.
  const fixture = id => JSON.parse(readFileSync(join(wild, id, 'collection.json'), 'utf8'))

  it('grades tessera-utm30-embeddings ready: its band axis is read whole, not over-fetched', () => {
    expect(zarrDisplayReadiness(fixture('tessera-utm30-embeddings'))).toEqual({ state: 'ready' })
  })

  it('grades tessera-global-rgb by its trailing band axis, not by its dimension list', () => {
    // Array shape is [lat, lon, band]: the grid is not the trailing two axes,
    // which is what the per-variable check refuses it for.
    expect(zarrDisplayReadiness(fixture('tessera-global-rgb'))).toEqual({ state: 'grid' })
  })

  it('grades carbonplan-4d-climate heavy with the factor the layer row shows', () => {
    const collection = fixture('carbonplan-4d-climate')
    const variable = { name: 'climate', ...collection['cube:variables'].climate }
    expect(zarrVariableRefusal(variable, collection)).toEqual({ reason: 'heavy', factor: 12 })
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'heavy', factor: 12 })
  })
})

// The other direction of the same agreement: a grade of `ready` promises a
// variable the map can draw. Before the fold, a two-dimensional ungridded
// variable measured as waste-free (it has no non-spatial axes to waste) and
// dragged a store's minimum down to `ready` while every variable of it was
// refused and the map's own fallback had nothing to draw.
describe('zarrDisplayReadiness never grades an all-refused store ready', () => {
  it('refuses a store whose waste-free variable is the ungridded one', () => {
    const collection = {
      'cube:dimensions': {
        time: { type: 'temporal', size: 1440 },
        feature_id: { type: 'other', size: 2776738 },
        y: { type: 'spatial', axis: 'y' },
        x: { type: 'spatial', axis: 'x' },
      },
      'cube:variables': {
        streamflow: { dimensions: ['time', 'feature_id'], type: 'data', chunks: [672, 30000] },
        temperature_2m: { dimensions: ['time', 'y', 'x'], type: 'data', chunks: [1440, 50, 50] },
      },
    }
    const variables = Object.entries(collection['cube:variables'])
      .map(([name, variable]) => zarrVariableRefusal({ name, ...variable }, collection))
    expect(variables).toEqual([{ reason: 'grid' }, { reason: 'heavy', factor: 1440 }])
    expect(zarrDisplayReadiness(collection)).toEqual({ state: 'grid' })
  })
})

// The refusal and the panel that shows the reader the numbers behind it must
// not be two pieces of arithmetic. The refusal calls zarrVariableChunking, so
// these cannot disagree however either is edited.
describe('zarrVariableChunking is the refusal\'s own arithmetic', () => {
  const collection = {
    'cube:dimensions': {
      time: { type: 'temporal', size: 1440 },
      latitude: { type: 'spatial', axis: 'y', size: 721 },
      longitude: { type: 'spatial', axis: 'x', size: 1440 },
    },
    'cube:variables': {
      temperature_2m: { dimensions: ['time', 'latitude', 'longitude'], type: 'data', chunks: [1440, 50, 50] },
    },
  }
  const variable = { name: 'temperature_2m', ...collection['cube:variables'].temperature_2m }

  it('reports the factor the heavy refusal carries', () => {
    const chunking = zarrVariableChunking(variable, collection)
    expect(chunking).toEqual({
      dimensions: ['time', 'latitude', 'longitude'],
      shape: [1440, 721, 1440],
      chunks: [1440, 50, 50],
      factor: 1440,
    })
    expect(zarrVariableRefusal(variable, collection))
      .toEqual({ reason: 'heavy', factor: chunking.factor })
  })

  // The store-wide shape a variable with no chunks of its own falls back to.
  it('takes the store-wide chunk shape when the variable declares none', () => {
    const store = {
      ...collection,
      'dynamical-org:chunking': { chunk: { shape: [1440, 50, 50], dimensions: ['time', 'latitude', 'longitude'] } },
    }
    const bare = { name: 'temperature_2m', dimensions: ['time', 'latitude', 'longitude'], type: 'data' }
    expect(zarrVariableChunking(bare, store).factor).toBe(1440)
    expect(zarrVariableRefusal(bare, store)).toEqual({ reason: 'heavy', factor: 1440 })
  })

  it('answers null for a variable that declares no dimensions', () => {
    expect(zarrVariableChunking({ name: 'x' }, collection)).toBe(null)
  })

  it('reports a null factor where no chunk shape is declared anywhere', () => {
    const bare = { name: 'temperature_2m', dimensions: ['time', 'latitude', 'longitude'], type: 'data' }
    expect(zarrVariableChunking(bare, collection))
      .toEqual({ dimensions: bare.dimensions, shape: [1440, 721, 1440], chunks: null, factor: null })
    expect(zarrVariableRefusal(bare, collection)).toBe(null)
  })
})
