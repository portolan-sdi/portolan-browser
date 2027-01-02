import { describe, it, expect, beforeEach, vi } from 'vitest'

// MapMixin's module-level `new Protocol()` needs the pmtiles module to exist,
// and nothing here reads a PMTiles archive.
vi.mock('pmtiles', () => {
  class PMTiles {
    async getHeader() { return { tileType: 1 } }
    async getMetadata() { return {} }
  }
  class SharedPromiseCache {}
  class Protocol {
    constructor() { this.tile = () => {} }
    add() {}
  }
  return { PMTiles, SharedPromiseCache, Protocol }
})

// What StacMapLayer passed to makeZarrLayerProps. Opening a store needs a
// network read, so the call itself is replaced — but its arguments are the
// subject of one test, so they are recorded. Everything else in the module
// (zarrDescriptors above all) stays the shipped implementation.
const zarrProps = vi.hoisted(() => ({ calls: [], result: null }))
vi.mock('../../src/utils/zarrLayers.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    makeZarrLayerProps: async (descriptor, options) => {
      zarrProps.calls.push({ descriptor, ...options })
      return zarrProps.result ?? { props: { id: descriptor.id }, minZoom: 0, hasOverviews: true }
    },
  }
})

import StacMapLayer from '../../src/components/maps/StacMapLayer.js'
import MapView from '../../src/components/MapView.vue'
import {
  ZARR_NOTICE_CHUNK_SHAPE, ZARR_NOTICE_ERROR, ZARR_NOTICE_NO_GEO, ZARR_NOTICE_ORDER,
  ZARR_NOTICE_EMPTY, ZARR_NOTICE_ZOOM_IN,
  MAX_ZARR_STEP_BACK,
  ZarrUnsuitableError,
} from '../../src/utils/zarrLayers.js'
import { virtualChunkContainers } from '../../src/utils/zarrSource.js'

// A MapLibre double with the three things the Zarr zoom notice needs — a zoom,
// a zoomend subscription, and a control host for the deck overlay — and
// nothing else.
function createZarrMap(zoom = 4) {
  const handlers = new Map()
  return {
    zoom,
    center: { lng: 0, lat: 0 },
    controls: [],
    sources: new Map(),
    layers: new Map(),
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) || []), handler])
    },
    off(event, handler) {
      handlers.set(event, (handlers.get(event) || []).filter(h => h !== handler))
    },
    fire(event) {
      for (const handler of [...(handlers.get(event) || [])]) {handler()}
    },
    handlerCount(event) { return (handlers.get(event) || []).length },
    getZoom() { return this.zoom },
    getCenter() { return this.center },
    // A gesture that went somewhere, which is the only kind that counts.
    moveTo(lng, lat) { this.center = { lng, lat }; this.fire('moveend') },
    addControl(control) { this.controls.push(control) },
    removeControl(control) { this.controls = this.controls.filter(c => c !== control) },
    addSource(id, spec) { this.sources.set(id, spec) },
    getSource(id) { return this.sources.get(id) },
    removeSource(id) { this.sources.delete(id) },
    addLayer(spec) { this.layers.set(spec.id, spec) },
    getLayer(id) { return this.layers.get(id) },
    removeLayer(id) { this.layers.delete(id) },
    getStyle() { return { layers: [...this.layers.values()] } },
    getLayersOrder() { return [...this.layers.keys()] },
    moveLayer() {},
    getLayoutProperty() {},
    setLayoutProperty() {},
  }
}

class FakeZarrLayer {
  constructor(props) { this.props = props }
}

function fakeDeckDeps() {
  class FakeOverlay {
    constructor(props) { this.props = props }
    setProps(props) { this.props = { ...this.props, ...props } }
  }
  class FakeDecoderPool {}
  class FakeGeoTIFF {}
  // The real `COGSource` wraps the opened GeoTIFF and exposes it as `geotiff`.
  // COGLayer has taken the opened source as `source` since deck.gl-geotiff
  // 0.10, so this is what `props.source` carries.
  class FakeCOGSource {
    constructor(geotiff) { this.geotiff = geotiff }
    static async open(geotiff) { return new FakeCOGSource(geotiff) }
  }
  return async () => ({
    MapboxOverlay: FakeOverlay,
    COGLayer: FakeZarrLayer,
    COGSource: FakeCOGSource,
    DecoderPool: FakeDecoderPool,
    GeoTIFF: FakeGeoTIFF,
  })
}

// A Zarr asset with one named variable per band, the shape a Portolan catalog
// writes. `bands` decides how many layers the picker lists.
function zarrAsset(bands, href = 'https://example.com/fire.zarr') {
  return {
    type: 'application/vnd.zarr; version=3',
    title: 'Fire characterisation',
    roles: ['data'],
    bands,
    getKey: () => 'zarr',
    getAbsoluteUrl: () => href,
    href,
  }
}

const fakeStac = (assets, bbox = [-130, 20, -60, 55]) => ({
  getAssets: () => assets,
  getBoundingBox: () => bbox,
  toGeoJSON: () => null,
})

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

describe('StacMapLayer Zarr layers', () => {
  let map
  let layer
  let notices

  // Two variables, so one can be held back below its zoom while the other
  // draws. A and B are listed in band order; A is the preferred one, because
  // no render names either.
  const twoVariables = [
    { name: 'A', description: 'Variable A', nodata: 1 },
    { name: 'B', description: 'Variable B', nodata: 2 },
  ]

  // Hold a variable back below `minZoom`, or refuse it outright.
  const openAs = (plan) => async (descriptor) => {
    const outcome = plan[descriptor.variable?.name] ?? { minZoom: 0 }
    if (outcome.error) {throw outcome.error}
    return {
      Layer: FakeZarrLayer,
      props: { id: descriptor.id },
      minZoom: outcome.minZoom ?? 0,
      hasOverviews: outcome.hasOverviews ?? false,
    }
  }

  const descriptorFor = name => layer._cogList.find(d => d.variable?.name === name)

  beforeEach(() => {
    zarrProps.calls = []
    zarrProps.result = null
    notices = []
    map = createZarrMap(4)
    layer = new StacMapLayer(map, { onVectorNotice: n => notices.push(n) })
    layer._loadDeckDeps = fakeDeckDeps()
    layer._loadZarrDeps = async () => ({ ZarrLayer: FakeZarrLayer, zarr: {} })
  })

  describe('the zoom notice', () => {
    beforeEach(async () => {
      layer._makeZarrLayerProps = openAs({ A: { minZoom: 8 }, B: { minZoom: 0 } })
      const asset = zarrAsset(twoVariables)
      layer.setStac(fakeStac([asset]))
      await layer.setAssets([asset])
    })

    it('tells the user to zoom in for a variable held below its minimum zoom', () => {
      expect(notices.at(-1)).toMatchObject({
        format: 'zarr',
        reason: ZARR_NOTICE_ZOOM_IN,
        minZoom: 8,
      })
    })

    it('takes the notice down when the held variable is switched off', async () => {
      await layer.setCogVisible('zarr:zarr:A', false)
      expect(notices.at(-1)).toBeNull()
      // And it stays down. The held list is empty, so a zoom cannot put the
      // message back for a layer that is no longer on the map.
      notices.length = 0
      map.fire('zoomend')
      expect(notices).toEqual([])
    })

    it('takes the notice down when the user switches to a variable that draws', async () => {
      // Both changes in one reconciliation, which is what the layer control
      // does when a selection moves from one variable to another.
      descriptorFor('A').visible = false
      descriptorFor('B').visible = true
      await layer._syncCogLayers()
      expect(notices.at(-1)).toBeNull()
      notices.length = 0
      map.fire('zoomend')
      expect(notices).toEqual([])
    })

    it('clears itself once the user zooms in far enough', async () => {
      map.zoom = 9
      map.fire('zoomend')
      expect(notices.at(-1)).toBeNull()
      // Zooming further must not keep clearing: another format's notice would
      // be the one on screen by then.
      notices.length = 0
      map.fire('zoomend')
      expect(notices).toEqual([])
      map.zoom = 4
      map.fire('zoomend')
      expect(notices.at(-1)).toMatchObject({ reason: ZARR_NOTICE_ZOOM_IN })
    })

    it('leaves another format\'s notice alone after a teardown', async () => {
      // A basemap switch tears the raster layers down. Nothing is held back
      // after that, so a GeoParquet notice posted next has to survive every
      // zoom the user makes.
      layer._removeCogLayers()
      notices.length = 0
      map.fire('zoomend')
      map.zoom = 9
      map.fire('zoomend')
      expect(notices).toEqual([])
    })

    it('keeps a refusal on screen rather than restoring a stale zoom notice', async () => {
      // Variable B cannot be drawn at all. Its refusal takes the notice slot
      // from A's zoom message, and a later zoom must not hand it back.
      layer._makeZarrLayerProps = openAs({
        A: { minZoom: 8 },
        B: { error: new ZarrUnsuitableError(ZARR_NOTICE_CHUNK_SHAPE, 'chunked for time series', { amplification: 1440 }) },
      })
      descriptorFor('B').visible = true
      await layer._syncCogLayers()
      expect(notices.at(-1)).toMatchObject({
        format: 'zarr',
        reason: ZARR_NOTICE_CHUNK_SHAPE,
        amplification: 1440,
      })

      notices.length = 0
      map.fire('zoomend')
      expect(notices).toEqual([])
    })

    it('leaves a GeoParquet notice alone when the user zooms', () => {
      // One notice slot, two formats. A GeoParquet file too large to draw puts
      // its message up; a Zarr variable held back below its zoom re-posts on
      // every zoomend, and without knowing what is already on screen it
      // replaced that message the moment the user zoomed.
      notices.length = 0
      layer._postNotice({ format: 'parquet', reason: 'vector-too-large' })
      map.fire('zoomend')
      expect(notices.at(-1)).toMatchObject({ format: 'parquet' })
    })
  })

  describe('a refusal notice', () => {
    beforeEach(async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      layer._makeZarrLayerProps = openAs({
        A: { error: new ZarrUnsuitableError(ZARR_NOTICE_CHUNK_SHAPE, 'chunked for time series', { amplification: 1440 }) },
        B: { minZoom: 0 },
      })
      const asset = zarrAsset(twoVariables)
      layer.setStac(fakeStac([asset]))
      await layer.setAssets([asset])
      expect(notices.at(-1)).toMatchObject({ reason: ZARR_NOTICE_CHUNK_SHAPE })
    })

    it('comes down when the refused variable is switched off', async () => {
      // Nothing is on the map any more, so a message about why a layer was
      // refused is about nothing. Only the zoom notice had a teardown, so this
      // one stayed on screen for a variable the user had turned off.
      await layer.setCogVisible('zarr:zarr:A', false)
      expect(notices.at(-1)).toBeNull()
    })

    it('comes down when the user switches to a variable that draws', async () => {
      descriptorFor('A').visible = false
      descriptorFor('B').visible = true
      await layer._syncCogLayers()
      expect(notices.at(-1)).toBeNull()
    })
  })

  describe('a Zarr layer that fails to open', () => {
    it('says so even when the failure carries no reason', async () => {
      layer._makeZarrLayerProps = async () => { throw new Error('NotFoundError: /zarr.json') }
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const asset = zarrAsset([twoVariables[0]])
      layer.setStac(fakeStac([asset]))
      await layer.setAssets([asset])

      expect(notices.at(-1)).toMatchObject({
        format: 'zarr',
        reason: ZARR_NOTICE_ERROR,
        title: 'Fire characterisation',
      })
      console.warn.mockRestore()
    })

    it('reads as the generic load error in MapView', () => {
      const text = MapView.computed.zarrNoticeText.call({
        vectorNotice: { format: 'zarr', reason: ZARR_NOTICE_ERROR, title: 'Fire characterisation' },
        $t: key => key,
      })
      expect(text).toBe('mapping.zarr.loadError')
    })

    it('reads an axis-order refusal as its own message, not the generic one', () => {
      // Without its own key this refusal fell through to the load error, which
      // says the browser failed rather than what is wrong with the store. The
      // axis names are passed as values, so the sentence around them can be
      // translated.
      const seen = []
      const text = MapView.computed.zarrNoticeText.call({
        vectorNotice: {
          format: 'zarr',
          reason: ZARR_NOTICE_ORDER,
          title: 'Tessera global RGB mosaic',
          kind: 'axes',
          y: 'lat',
          x: 'lon',
        },
        $t: (key, values) => { seen.push(values); return key },
      })
      expect(text).toBe('mapping.zarr.orderAxes')
      expect(seen[0]).toEqual({ title: 'Tessera global RGB mosaic', y: 'lat', x: 'lon' })
    })

    it('reads a column-major refusal as its own message', () => {
      const text = MapView.computed.zarrNoticeText.call({
        vectorNotice: {
          format: 'zarr', reason: ZARR_NOTICE_ORDER, title: 'A Fortran-order store', kind: 'columnMajor',
        },
        $t: key => key,
      })
      expect(text).toBe('mapping.zarr.orderColumnMajor')
    })

    it('reads a transpose-codec refusal as its own message', () => {
      const seen = []
      const text = MapView.computed.zarrNoticeText.call({
        vectorNotice: {
          format: 'zarr', reason: ZARR_NOTICE_ORDER, title: 'A transposed store',
          kind: 'transpose', order: '1, 0',
        },
        $t: (key, values) => { seen.push(values); return key },
      })
      expect(text).toBe('mapping.zarr.orderTranspose')
      expect(seen[0]).toMatchObject({ order: '1, 0' })
    })
  })

  describe('the item\'s bounding box', () => {
    it('is read before the Zarr backend loads, not after', async () => {
      // Loading the backend is a chunk download. The user can navigate away
      // while it is in flight, which nulls `this.stac`; the box read after the
      // await would then be undefined and the zoom guard would widen from the
      // item's extent to the whole world. See issue #73.
      let release
      layer._loadZarrDeps = () => new Promise(resolve => { release = resolve })
      const asset = zarrAsset([twoVariables[0]])
      layer.setStac(fakeStac([asset], [10, 20, 11, 21]))
      const pending = layer.setAssets([asset])
      await tick()

      layer.stac = null
      release({ ZarrLayer: FakeZarrLayer, zarr: {} })
      await pending
      await tick()

      expect(zarrProps.calls).toHaveLength(1)
      expect(zarrProps.calls[0].bbox).toEqual([10, 20, 11, 21])
    })
  })

  describe('the layer cap', () => {
    it('lists at most the cap and counts the rest as overflow', async () => {
      // A weather archive names twenty-five variables. Listing them all floods
      // the picker, and each one switched on costs a 64 MB cache and sixteen
      // requests in flight.
      layer._makeZarrLayerProps = openAs({})
      const bands = Array.from({ length: 25 }, (unused, i) => ({
        name: `v${i}`, description: `Variable ${i}`, nodata: -9,
      }))
      const asset = zarrAsset(bands)
      layer.setStac(fakeStac([asset]))
      await layer.setAssets([asset])

      expect(layer._cogList).toHaveLength(16)
      expect(layer.getCogOverflowCount()).toBe(9)
      // The variable the render was written for is listed whatever the cap
      // says, because it is the one that draws.
      expect(layer._cogList.filter(d => d.visible).map(d => d.variable.name)).toEqual(['v0'])
      expect(layer._cogList[0].variable.name).toBe('v0')
    })

    it('shares the cap with the COGs already listed', async () => {
      // One picker, one cap. A Zarr store counted against a budget of its own
      // listed sixteen variables beside sixteen COGs, which is thirty-two
      // entries in a picker that is meant to hold sixteen.
      layer._makeZarrLayerProps = openAs({})
      layer._makeCogLayerProps = async () => ({})
      const cogs = Array.from({ length: 10 }, (unused, i) => ({
        type: 'image/tiff; application=geotiff',
        title: `Scene ${i}`,
        roles: ['data'],
        getKey: () => `cog${i}`,
        getAbsoluteUrl: () => `https://example.com/scene${i}.tif`,
        href: `https://example.com/scene${i}.tif`,
      }))
      const bands = Array.from({ length: 25 }, (unused, i) => ({
        name: `v${i}`, description: `Variable ${i}`, nodata: -9,
      }))
      const asset = zarrAsset(bands)
      layer.setStac(fakeStac([...cogs, asset]))
      await layer.setAssets([asset])

      expect(layer._cogList.length).toBeLessThanOrEqual(16)
      // The variable the render was written for is listed whatever the cap
      // says, because it is the one that draws.
      expect(layer._cogList.some(d => d.variable?.name === 'v0')).toBe(true)
    })

    it('lists the variables of an s3 store that offers an https alternate', async () => {
      // Portolan v0.3 (PORTO-CORE-023): the s3:// href is the asset's own, and
      // the https alternate is what the browser reads. The store is listed on
      // the strength of the alternate rather than left out.
      layer._makeZarrLayerProps = openAs({})
      const asset = {
        ...zarrAsset(twoVariables, 's3://example-bucket/fire.zarr'),
        alternate: { https: { href: 'https://example.com/fire.zarr' } },
      }
      layer.setStac(fakeStac([asset]))
      await layer.setAssets([asset])
      expect(layer._collectZarrAssets()).toEqual([asset])
      expect(layer._cogList).toHaveLength(2)
    })

    it('leaves out an s3 store with no http(s) alternate', async () => {
      layer._makeZarrLayerProps = openAs({})
      const asset = zarrAsset(twoVariables, 's3://example-bucket/fire.zarr')
      layer.setStac(fakeStac([asset]))
      await layer.setAssets([asset])
      expect(layer._collectZarrAssets()).toEqual([])
      expect(layer._cogList).toHaveLength(0)
    })

    it('lists every variable of a store that fits', async () => {
      layer._makeZarrLayerProps = openAs({})
      const asset = zarrAsset(twoVariables)
      layer.setStac(fakeStac([asset]))
      await layer.setAssets([asset])
      expect(layer._cogList).toHaveLength(2)
      expect(layer.getCogOverflowCount()).toBe(0)
    })
  })

  describe('doubled Icechunk assets', () => {
    // dynamical.org lists every Icechunk store twice: once as `icechunk` (an
    // s3:// href with an https `alternate`, PORTO-CORE-023) and once as
    // `icechunk-https` (the same store, written as a plain https href).
    // fetchableAssetHref resolves both to the same URL, so without dedup the
    // picker doubles every variable (task 4).
    const icechunkAsset = (bands, store = 'gfs', keySuffix = '') => ({
      type: 'application/x-icechunk',
      title: 'GFS',
      roles: ['data'],
      bands,
      getKey: () => `icechunk${keySuffix}`,
      getAbsoluteUrl: () => `s3://dynamical-bucket/${store}.icechunk`,
      href: `s3://dynamical-bucket/${store}.icechunk`,
      alternate: { https: { href: `https://data.dynamical.org/${store}.icechunk` } },
    })

    const icechunkHttpsAsset = (bands, store = 'gfs', keySuffix = '-https') => ({
      type: 'application/x-icechunk',
      title: 'GFS',
      roles: ['data'],
      bands,
      getKey: () => `icechunk${keySuffix}`,
      getAbsoluteUrl: () => `https://data.dynamical.org/${store}.icechunk`,
      href: `https://data.dynamical.org/${store}.icechunk`,
    })

    it('keeps one copy of a store listed as both icechunk and icechunk-https', async () => {
      layer._makeZarrLayerProps = openAs({})
      const richer = icechunkAsset(twoVariables) // s3 href + https alternate, carries bands
      const plain = icechunkHttpsAsset([]) // same store, plain https, no band metadata
      layer.setStac(fakeStac([richer, plain]))
      await layer.setAssets([richer, plain])

      expect(layer._collectZarrAssets()).toEqual([richer])
      expect(layer._cogList).toHaveLength(2)
      expect(layer._cogList.map(d => d.variable?.name)).toEqual(['A', 'B'])
    })

    it('prefers whichever of the pair carries the richer metadata', async () => {
      layer._makeZarrLayerProps = openAs({})
      const plain = icechunkAsset([]) // s3 href + https alternate, no band metadata
      const richer = icechunkHttpsAsset(twoVariables) // plain https, carries bands
      layer.setStac(fakeStac([plain, richer]))
      await layer.setAssets([plain, richer])

      expect(layer._collectZarrAssets()).toEqual([richer])
    })

    it('treats a trailing slash on the store root as the same store', async () => {
      layer._makeZarrLayerProps = openAs({})
      const richer = icechunkHttpsAsset(twoVariables)
      richer.getAbsoluteUrl = () => 'https://data.dynamical.org/gfs.icechunk/'
      richer.href = 'https://data.dynamical.org/gfs.icechunk/'
      const plain = icechunkAsset([])
      layer.setStac(fakeStac([richer, plain]))
      await layer.setAssets([richer, plain])

      expect(layer._collectZarrAssets()).toEqual([richer])
    })

    // The pair's metadata and its security declaration can sit on different
    // twins: variables on one, `icechunk:virtual_chunk_containers` on the
    // other. Keeping only the richer twin would drop the declared gate and
    // degrade the chunk check to the http(s)-only rule, silently (I1).
    it('keeps the containers the twin it drops declared', async () => {
      layer._makeZarrLayerProps = openAs({})
      const richer = icechunkHttpsAsset(twoVariables)
      const declaring = icechunkAsset([])
      declaring['icechunk:virtual_chunk_containers'] = [
        { name: 'chunks', url_prefix: 'https://wn.dynamical.org/chunks/' },
      ]
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      layer.setStac(fakeStac([richer, declaring]))
      await layer.setAssets([richer, declaring])

      const [survivor] = layer._collectZarrAssets()
      expect(virtualChunkContainers(survivor).map(c => c.urlPrefix))
        .toEqual(['https://wn.dynamical.org/chunks/'])
      // And the richer twin's metadata is still what the picker lists.
      expect(layer._cogList.map(d => d.variable?.name)).toEqual(['A', 'B'])
      expect(warn).toHaveBeenCalled()
      warn.mockRestore()
    })

    // A declared render always wins, and the collection may have keyed it to
    // whichever twin dedup drops (the repo's own fixtures key theirs to
    // `icechunk-https`, which loses the tie to `icechunk`) (I2).
    it('matches a declared render keyed to the twin it drops', async () => {
      layer._makeZarrLayerProps = openAs({})
      const survivor = icechunkAsset(twoVariables)
      const dropped = icechunkHttpsAsset([])
      const stac = fakeStac([survivor, dropped])
      stac.renders = { gfs: { assets: ['icechunk-https'], colormap_name: 'magma' } }
      layer.setStac(stac)
      await layer.setAssets([survivor, dropped])

      expect(layer._collectZarrAssets()).toEqual([survivor])
      expect(descriptorFor('A')?.render?.colormap_name).toBe('magma')
    })

    it('leaves a genuine two-store collection un-deduped', async () => {
      layer._makeZarrLayerProps = openAs({})
      const gfs = icechunkAsset(twoVariables, 'gfs', '-gfs')
      const hrrr = icechunkAsset(twoVariables, 'hrrr', '-hrrr')
      layer.setStac(fakeStac([gfs, hrrr]))
      await layer.setAssets([gfs, hrrr])

      expect(layer._collectZarrAssets()).toEqual([gfs, hrrr])
      expect(layer._cogList).toHaveLength(4)
    })
  })
  // Task 9: a variable the store's own metadata already condemns is listed,
  // but starts off and carries the reason. The map notices stay the backstop
  // for what only opening the store reveals.
  describe('pre-disabled variables', () => {
    // noaa-gfs-analysis, trimmed: one variable chunked across 1440 time steps
    // and one across a single step.
    const mixedAsset = () => ({
      type: 'application/vnd.zarr; version=3',
      title: 'GFS analysis',
      roles: ['data'],
      href: 'https://example.com/gfs.zarr',
      getKey: () => 'zarr',
      getAbsoluteUrl: () => 'https://example.com/gfs.zarr',
      'cube:dimensions': {
        time: { type: 'temporal', size: 1440 },
        latitude: { type: 'spatial', axis: 'y' },
        longitude: { type: 'spatial', axis: 'x' },
      },
      'cube:variables': {
        temperature_2m: { dimensions: ['time', 'latitude', 'longitude'], type: 'data', chunks: [1440, 50, 50] },
        precipitation_surface: { dimensions: ['time', 'latitude', 'longitude'], type: 'data', chunks: [1, 400, 400] },
      },
    })

    let opened

    // A layer of its own per store, because each case needs the list built
    // once from a different set of chunk shapes.
    const drawStore = async (tweak = () => {}) => {
      opened = []
      map = createZarrMap(4)
      layer = new StacMapLayer(map, { onVectorNotice: n => notices.push(n) })
      layer._loadDeckDeps = fakeDeckDeps()
      layer._loadZarrDeps = async () => ({ ZarrLayer: FakeZarrLayer, zarr: {} })
      const open = openAs({})
      layer._makeZarrLayerProps = (descriptor, options) => {
        opened.push(descriptor.variable?.name)
        return open(descriptor, options)
      }
      const asset = mixedAsset()
      tweak(asset['cube:variables'])
      layer.setStac(fakeStac([asset]))
      await layer.setAssets([asset])
    }

    beforeEach(() => drawStore())

    it('carries the refusal on the heavy variable alone', () => {
      expect(descriptorFor('temperature_2m').refusal).toEqual({ reason: 'heavy', factor: 1440 })
      expect(descriptorFor('precipitation_surface').refusal).toBeNull()
    })

    it('starts the refused variable switched off, preferred though it is', () => {
      expect(descriptorFor('temperature_2m').preferred).toBe(true)
      expect(descriptorFor('temperature_2m').visible).toBe(false)
    })

    // Fix round 1, finding 3. The preferred variable is the refused one. Left
    // alone that draws nothing and says nothing — the at-open chunk-shape
    // notice cannot fire for a store that is never opened, and the
    // collection-level panel notice reads the least-wasteful variable, which
    // on a mixed store passes. So the default falls to the first variable
    // that can be drawn.
    it('draws the first drawable variable when the preferred one is refused', () => {
      expect(descriptorFor('precipitation_surface').visible).toBe(true)
      expect(opened).toEqual(['precipitation_surface'])
    })

    it('hands the reason to the layer control', () => {
      const overlay = layer.getAssetOverlays().find(o => o.id === 'zarr:zarr:temperature_2m')
      expect(overlay.refusal).toEqual({ reason: 'heavy', factor: 1440 })
      const drawable = layer.getAssetOverlays().find(o => o.id === 'zarr:zarr:precipitation_surface')
      expect(drawable.refusal).toBeUndefined()
    })

    // Fix round 2, finding 3. Pre-disabling every variable of a store means
    // the store is never opened, so the at-open guards that used to put a
    // banner up cannot fire. Without a notice of its own this is a blank map
    // that says nothing at all — the reason would be readable only inside the
    // layer-control popover.
    it('draws nothing, switches nothing on, and says why, when every variable is refused', async () => {
      await drawStore(vars => { vars.precipitation_surface.chunks = [1440, 50, 50]; })

      expect(layer._cogList.every(d => d.visible === false)).toBe(true)
      expect(opened).toEqual([])
      expect(notices.at(-1)).toMatchObject({
        format: 'zarr',
        reason: ZARR_NOTICE_CHUNK_SHAPE,
        title: descriptorFor('temperature_2m').title,
        amplification: 1440,
      })
    })

    // The case with no other surface at all: a grid refusal gets no chip (by
    // design) and no panel notice (which names heavy stores only).
    it('names a grid refusal, which no chip or panel notice would have named', async () => {
      await drawStore(vars => {
        vars.temperature_2m.dimensions = ['latitude', 'time']
        vars.precipitation_surface.dimensions = ['latitude', 'time']
      })

      expect(layer._cogList.every(d => d.refusal?.reason === 'grid')).toBe(true)
      expect(opened).toEqual([])
      expect(notices.at(-1)).toMatchObject({ format: 'zarr', reason: ZARR_NOTICE_NO_GEO })
    })

    // A store with a drawable variable the reader switched off is not a
    // refusal: the map is blank because they emptied it.
    it('says nothing when a drawable variable is merely switched off', async () => {
      await drawStore()
      notices.length = 0
      await layer.setCogVisible('zarr:zarr:precipitation_surface', false)

      expect(layer._cogList.every(d => d.visible === false)).toBe(true)
      expect(notices.filter(Boolean)).toEqual([])
    })

    // A store with nothing refused must not gain a selection it did not have.
    it('leaves an unrefused store\'s own default selection alone', async () => {
      await drawStore(vars => { vars.temperature_2m.chunks = [1, 400, 400]; })

      expect(descriptorFor('temperature_2m').visible).toBe(true)
      expect(descriptorFor('precipitation_surface').visible).toBe(false)
      expect(opened).toEqual(['temperature_2m'])
    })

    it('refuses to switch a refused variable on', async () => {
      opened.length = 0
      await layer.setCogVisible('zarr:zarr:temperature_2m', true)
      expect(descriptorFor('temperature_2m').visible).toBe(false)
      expect(opened).toEqual([])
    })

    // An explicit pick beats every automatic choice, the drawable-sibling
    // fallback above included: the fallback takes the FIRST variable that
    // draws, and the reader may well want the second.
    it('draws the variable the reader picked over the drawable sibling', async () => {
      await drawStore(vars => {
        vars.wind_speed_10m = {
          dimensions: ['time', 'latitude', 'longitude'], type: 'data', chunks: [1, 400, 400],
        }
      })
      expect(descriptorFor('precipitation_surface').visible).toBe(true)

      await layer.setZarrSelection({ asset: 'zarr', variable: 'wind_speed_10m', pins: {} })
      expect(descriptorFor('wind_speed_10m').visible).toBe(true)
      expect(descriptorFor('precipitation_surface').visible).toBe(false)
    })

    // The drawer disables a refused row, so this is only reachable through a
    // stale selection. Blanking the map over one would say less than drawing
    // the sibling that works.
    it('keeps the drawable sibling when the selection names a refused variable', async () => {
      await layer.setZarrSelection({ asset: 'zarr', variable: 'temperature_2m', pins: {} })
      expect(descriptorFor('temperature_2m').visible).toBe(false)
      expect(descriptorFor('precipitation_surface').visible).toBe(true)
    })
  })

  // The store drawer's selection, which the page hands to the map. The drawer
  // reads metadata and nothing else, so the map is where a variable name and a
  // set of pins become a layer.
  describe('the store drawer\'s selection', () => {
    const select = (extra = {}) =>
      layer.setZarrSelection({ asset: 'zarr', variable: 'B', pins: {}, ...extra })

    beforeEach(async () => {
      layer._makeZarrLayerProps = openAs({})
      const asset = zarrAsset(twoVariables)
      layer.setStac(fakeStac([asset]))
      await layer.setAssets([asset])
      // A is `preferred`, so it is what the map drew before anybody picked.
      expect(descriptorFor('A').visible).toBe(true)
    })

    it('draws the variable the reader picked, and only that one', async () => {
      await select()
      expect(descriptorFor('B').visible).toBe(true)
      expect(descriptorFor('A').visible).toBe(false)
    })

    it('hands the reader\'s pins to the layer it builds', async () => {
      zarrProps.calls = []
      layer._makeZarrLayerProps = StacMapLayer.prototype._makeZarrLayerProps.bind(layer)
      await select({ pins: { init_time: { index: 4 }, lead_time: { index: -1 } } })
      expect(zarrProps.calls.at(-1).pins)
        .toEqual({ init_time: { index: 4 }, lead_time: { index: -1 } })
    })

    it('rebuilds the layer when only a pin moves', async () => {
      layer._makeZarrLayerProps = StacMapLayer.prototype._makeZarrLayerProps.bind(layer)
      await select({ pins: { init_time: { index: 4 } } })
      zarrProps.calls = []
      await select({ pins: { init_time: { index: 5 } } })
      // The descriptor's id does not carry the pin, so a cached props object
      // would have been handed back unchanged and the new pin never drawn.
      expect(zarrProps.calls.map(c => c.pins)).toEqual([{ init_time: { index: 5 } }])
    })

    // The drawer's first emit on mount describes what the map already draws:
    // every pin a default, no slice named. Purging the store's cached props
    // for it re-opens the store for a selection that changed nothing.
    it('rebuilds nothing for a first selection that names no slice', async () => {
      layer._makeZarrLayerProps = StacMapLayer.prototype._makeZarrLayerProps.bind(layer)
      zarrProps.calls = []
      await layer.setZarrSelection({
        asset: 'zarr', variable: 'A', pins: { time: { index: 3 } },
      })
      expect(zarrProps.calls).toEqual([])
    })

    it('rebuilds nothing for a selection that says what the last one said', async () => {
      await select()
      layer._makeZarrLayerProps = StacMapLayer.prototype._makeZarrLayerProps.bind(layer)
      zarrProps.calls = []
      await select()
      expect(zarrProps.calls).toEqual([])
    })

    // A store whose every variable the metadata refused emits a null
    // variable. Nothing to draw is not a choice to apply.
    it('leaves the map alone for a selection that names no variable', async () => {
      await layer.setZarrSelection({ asset: 'zarr', variable: null, pins: {} })
      expect(descriptorFor('A').visible).toBe(true)
    })

    it('leaves a store the selection does not name alone', async () => {
      await layer.setZarrSelection({ asset: 'somebody-else', variable: 'B', pins: {} })
      expect(descriptorFor('A').visible).toBe(true)
      expect(descriptorFor('B').visible).toBe(false)
    })

    it('survives a rebuild of the list', async () => {
      await select()
      await layer._addCogAssets(layer.assets, layer._overlayEpoch)
      expect(descriptorFor('B').visible).toBe(true)
      expect(descriptorFor('A').visible).toBe(false)
    })

    // A selection change must not rebuild the raster list. Both list builders
    // recompute `visible` from the asset selection, which is right on the
    // setAssets path and wrong here: the layer picker's own toggles live on
    // the descriptors, and rebuilding throws them away.
    it('leaves the layer picker\'s own toggles alone', async () => {
      await layer.setCogVisible('zarr:zarr:A', false)
      descriptorFor('B').visible = true
      await layer._syncCogLayers()

      const rebuild = vi.spyOn(layer, '_addCogAssets')
      await layer.setZarrSelection({
        asset: 'zarr', variable: 'B', pins: { time: { index: 4, moved: true } },
      })
      expect(rebuild).not.toHaveBeenCalled()
      expect(descriptorFor('A').visible).toBe(false)
      expect(descriptorFor('B').visible).toBe(true)
      rebuild.mockRestore()
    })

    // The same, for the COG the reader switched off beside the Zarr store:
    // the regression the rebuild caused reached well outside the Zarr path.
    it('leaves a COG the reader switched off switched off', async () => {
      const cog = {
        type: 'image/tiff; application=geotiff; profile=cloud-optimized',
        title: 'An overview', roles: ['overview'],
        getKey: () => 'overview',
        getAbsoluteUrl: () => 'https://example.com/overview.tif',
        href: 'https://example.com/overview.tif',
      }
      const asset = zarrAsset(twoVariables)
      layer.setStac(fakeStac([cog, asset]))
      await layer.setAssets([cog, asset])
      const cogId = layer._cogList.find(d => d.kind !== 'zarr').id
      await layer.setCogVisible(cogId, false)
      expect(layer._cogList.find(d => d.id === cogId).visible).toBe(false)

      await layer.setZarrSelection({ asset: 'zarr', variable: 'B', pins: {} })
      expect(layer._cogList.find(d => d.id === cogId).visible).toBe(false)
      expect(descriptorFor('B').visible).toBe(true)
    })

    // The pick belongs to the entity whose drawer it was made in. Cleared in
    // setStac rather than in the teardown, which a restyle re-runs for the
    // same entity.
    it('forgets the pick when the page moves to another entity', async () => {
      await select()
      expect(layer._zarrSelection).not.toBeNull()

      // Another collection, publishing its own store under the same key —
      // `data`, `zarr` and `icechunk` are all common. Its drawer has not
      // mounted yet, so nothing has emitted a selection for it.
      const other = zarrAsset(twoVariables, 'https://example.com/other.zarr')
      layer.setStac(fakeStac([other]))
      await layer.setAssets([other])

      expect(layer._zarrSelection).toBeNull()
      expect(descriptorFor('A').visible).toBe(true)
      expect(descriptorFor('B').visible).toBe(false)
    })

    // A restyle tears the raster layers down and rebuilds them for the same
    // entity. The reader's pick has to survive that.
    it('keeps the pick across a teardown of the same entity', async () => {
      await select()
      layer._removeCogLayers()
      expect(layer._zarrSelection).toMatchObject({ variable: 'B' })
      await layer.setAssets([zarrAsset(twoVariables)])
      expect(descriptorFor('B').visible).toBe(true)
      expect(descriptorFor('A').visible).toBe(false)
    })
  })

  // The drawer and the map each run the dedupe over their own asset list, so
  // the listing that survived there may be the one that was dropped here. A
  // selection naming it has to find the store it means. See dedupeZarrAssets.
  describe('a selection that names the dropped twin of a store', () => {
    it('selects the survivor rather than nothing', async () => {
      layer._makeZarrLayerProps = openAs({})
      const richer = {
        type: 'application/x-icechunk', title: 'GFS', roles: ['data'], bands: twoVariables,
        getKey: () => 'icechunk',
        getAbsoluteUrl: () => 's3://dynamical-bucket/gfs.icechunk',
        href: 's3://dynamical-bucket/gfs.icechunk',
        alternate: { https: { href: 'https://data.dynamical.org/gfs.icechunk' } },
      }
      const plain = {
        type: 'application/x-icechunk', title: 'GFS', roles: ['data'], bands: [],
        getKey: () => 'icechunk-https',
        getAbsoluteUrl: () => 'https://data.dynamical.org/gfs.icechunk',
        href: 'https://data.dynamical.org/gfs.icechunk',
      }
      layer.setStac(fakeStac([richer, plain]))
      await layer.setAssets([richer, plain])
      expect(layer._collectZarrAssets()).toEqual([richer])

      await layer.setZarrSelection({ asset: 'icechunk-https', variable: 'B', pins: {} })
      expect(layer._cogList.find(d => d.variable?.name === 'B').visible).toBe(true)
      expect(layer._cogList.find(d => d.variable?.name === 'A').visible).toBe(false)
    })
  })

  // A growing archive pre-allocates the slice it is about to write.
  // google-weathernext3 publishes its newest init_time as all-NaN, and the
  // default pin — the last index — then draws nothing.
  describe('an unwritten head slice', () => {
    let built

    const drawOne = async () => {
      built = []
      layer._makeZarrLayerProps = async (descriptor) => {
        built.push({ descriptor, stepBack: layer._zarrStepBack.get(descriptor.id) ?? 0 })
        return { Layer: FakeZarrLayer, props: { id: descriptor.id }, minZoom: 0 }
      }
      const asset = zarrAsset([twoVariables[0]])
      layer.setStac(fakeStac([asset]))
      await layer.setAssets([asset])
    }

    const reportEmpty = (index) =>
      layer._stepZarrPinBack(built[0].descriptor, { axis: 'init_time', index })

    beforeEach(drawOne)

    it('steps the pin back and rebuilds the layer', async () => {
      await reportEmpty(11)
      expect(layer._zarrStepBack.get('zarr:zarr:A')).toBe(1)
      // The rebuild passed the step on, so the next layer draws a slice back.
      expect(built.at(-1).stepBack).toBe(1)
    })

    it('walks back no further than the cap, then says why the map is blank', async () => {
      for (let i = 0; i < 6; i++) {
        await reportEmpty(11 - i)
      }
      expect(layer._zarrStepBack.get('zarr:zarr:A')).toBe(MAX_ZARR_STEP_BACK)
      expect(notices.at(-1)).toMatchObject({
        format: 'zarr',
        reason: ZARR_NOTICE_EMPTY,
        title: 'Fire characterisation',
        axis: 'init_time',
      })
    })

    it('stops at the start of the axis rather than walking past it', async () => {
      notices.length = 0
      await reportEmpty(0)
      expect(layer._zarrStepBack.get('zarr:zarr:A')).toBeUndefined()
      expect(notices.at(-1)).toMatchObject({ reason: ZARR_NOTICE_EMPTY })
    })

    // A report can land after the reader switched the variable off, or after
    // the page moved on. It must not put the layer back.
    it('ignores a report about a layer that is no longer drawn', async () => {
      await layer.setCogVisible('zarr:zarr:A', false)
      notices.length = 0
      await reportEmpty(11)
      expect(layer._zarrStepBack.get('zarr:zarr:A')).toBeUndefined()
      expect(notices.filter(Boolean)).toEqual([])
    })

    it('forgets the walk when the map is torn down', async () => {
      await reportEmpty(11)
      layer._removeCogLayers()
      expect(layer._zarrStepBack.size).toBe(0)
    })

    // A step is a claim about the store as it was when the walk ran, and a
    // growing archive fills its head slice mid-session. The camera settling
    // somewhere new is the cheapest honest moment to ask again.
    it('forgets the walk once the camera settles somewhere else', async () => {
      await reportEmpty(11)
      expect(layer._cogLayerCache.has('zarr:zarr:A')).toBe(true)

      map.moveTo(120, -30)
      expect(layer._zarrStepBack.size).toBe(0)
      // The props carry the stepped pin, so they have to go with it or the
      // next sync hands the stepped layer straight back.
      expect(layer._cogLayerCache.has('zarr:zarr:A')).toBe(false)
    })

    // `moveend` fires for every gesture, a click that nudged nothing included.
    // Forgetting there would re-open the store and re-run the whole bounded
    // walk — four re-opens and three reference reads — per gesture, on the
    // whole-globe-chunked stores this walk exists for, where the view has no
    // bearing on what decodes.
    it('keeps the walk when the camera lands where it started', async () => {
      await reportEmpty(11)
      map.fire('moveend')
      expect(layer._zarrStepBack.get('zarr:zarr:A')).toBe(1)
      expect(layer._cogLayerCache.has('zarr:zarr:A')).toBe(true)
    })

    it('keeps the walk for a nudge too small to change what decodes', async () => {
      await reportEmpty(11)
      map.moveTo(0.01, 0.01)
      expect(layer._zarrStepBack.get('zarr:zarr:A')).toBe(1)
    })

    // Dropping a step while its rebuild is in flight would leave the walk
    // half-applied: the layer lands on the stepped pin with nothing recording
    // that it did. The move is remembered and acted on once the step settles.
    it('lets a step in flight finish before it reconsiders', async () => {
      let release
      const building = new Promise(resolve => { release = resolve })
      const quick = layer._makeZarrLayerProps
      layer._makeZarrLayerProps = async (descriptor) => {
        await building
        return quick(descriptor)
      }
      const stepped = reportEmpty(11)
      await tick()
      map.moveTo(120, -30)
      expect(layer._zarrStepBack.get('zarr:zarr:A')).toBe(1)

      release()
      await stepped
      expect(layer._zarrStepBack.size).toBe(0)
    })

    it('listens for the camera only while a walk is in effect', async () => {
      expect(map.handlerCount('moveend')).toBe(0)
      await reportEmpty(11)
      expect(map.handlerCount('moveend')).toBe(1)
      layer._removeCogLayers()
      expect(map.handlerCount('moveend')).toBe(0)
    })

    it('forgets the walk when the reader changes the selection', async () => {
      // The drawer's mount emit first, so what follows is a real change.
      await layer.setZarrSelection({ asset: 'zarr', variable: 'A', pins: {} })
      await reportEmpty(11)
      await layer.setZarrSelection({
        asset: 'zarr', variable: 'A', pins: { init_time: { index: 4, moved: true } },
      })
      expect(layer._zarrStepBack.size).toBe(0)
    })

    // The walk is in flight or already spent when the drawer mounts. An
    // all-default first selection says nothing the walk has not already
    // accounted for, so killing it would restart the bounded search from the
    // head for nothing.
    it('keeps the walk through a first selection that names no slice', async () => {
      await reportEmpty(11)
      await layer.setZarrSelection({ asset: 'zarr', variable: 'A', pins: {} })
      expect(layer._zarrStepBack.get('zarr:zarr:A')).toBe(1)
      expect(layer._cogLayerCache.has('zarr:zarr:A')).toBe(true)
    })

    // The one message explaining the blank. Nothing refused the layer — it
    // opened and every guard passed — so the clear that runs on a
    // nothing-refused pass would otherwise take it down.
    it('keeps the exhaustion notice up across a later sync', async () => {
      await reportEmpty(0)
      expect(notices.at(-1)).toMatchObject({ reason: ZARR_NOTICE_EMPTY })

      await layer._syncCogLayers()
      expect(notices.at(-1)).toMatchObject({ reason: ZARR_NOTICE_EMPTY })
    })

    it('takes the exhaustion notice down with the layer it explains', async () => {
      await reportEmpty(0)
      await layer.setCogVisible('zarr:zarr:A', false)
      expect(notices.at(-1)).toBeNull()
    })

    it('takes the exhaustion notice down once the camera settles elsewhere', async () => {
      await reportEmpty(0)
      map.moveTo(120, -30)
      await tick()
      expect(layer._zarrEmpty.size).toBe(0)
    })

    it('reads as its own message in MapView, not the generic load error', () => {
      const seen = []
      const text = MapView.computed.zarrNoticeText.call({
        vectorNotice: {
          format: 'zarr', reason: ZARR_NOTICE_EMPTY, title: 'WeatherNext 3', axis: 'init_time',
        },
        $t: (key, values) => { seen.push(values); return key },
      })
      expect(text).toBe('mapping.zarr.empty')
      expect(seen[0]).toEqual({ title: 'WeatherNext 3', axis: 'init time' })
    })
  })
})
