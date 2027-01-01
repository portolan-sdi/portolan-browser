import { describe, it, expect, beforeEach, vi } from 'vitest'

// MapMixin, which StacMapLayer's module graph reaches, registers the PMTiles
// protocol at import time. The same minimal double the map-layer suite uses.
vi.mock('pmtiles', () => {
  class PMTiles {
    constructor(url) { this.url = url; this.source = { getKey: () => url } }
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

import StacMapLayer from '../../src/components/maps/StacMapLayer.js'
import MapView from '../../src/components/MapView.vue'
import Catalog from '../../src/views/Catalog.vue'

// A map that accepts a deck overlay control, so the scene layers reconcile
// without WebGL. Sources and layers behave as MapLibre's do: adding an id
// twice throws, and they persist until removed.
function createMap() {
  const sources = new Map()
  const layers = new Map()
  const controls = []
  return {
    sources,
    layers,
    controls,
    on() {},
    off() {},
    addControl(control) { controls.push(control) },
    removeControl(control) { controls.splice(controls.indexOf(control), 1) },
    addSource(id, spec) {
      if (sources.has(id)) {throw new Error(`Source "${id}" already exists.`)}
      sources.set(id, spec)
    },
    getSource: id => sources.get(id),
    removeSource(id) {
      if (!sources.has(id)) {throw new Error(`There is no source with this ID "${id}"`)}
      sources.delete(id)
    },
    addLayer(spec) {
      if (layers.has(spec.id)) {throw new Error(`Layer "${spec.id}" already exists.`)}
      layers.set(spec.id, spec)
    },
    getLayer: id => layers.get(id),
    removeLayer(id) {
      if (!layers.has(id)) {throw new Error(`The layer "${id}" does not exist in the map's style.`)}
      layers.delete(id)
    },
    getStyle() { return { layers: [...layers.values()] } },
    getLayersOrder() { return [...layers.keys()] },
    moveLayer() {},
    getLayoutProperty(id, name) { return layers.get(id)?.layout?.[name] },
    setLayoutProperty(id, name, value) {
      const layer = layers.get(id)
      if (!layer) {throw new Error(`The layer "${id}" does not exist in the map's style.`)}
      layer.layout = { ...layer.layout, [name]: value }
    },
  }
}

// The deck.gl backend, as a double. `opens` records every COG header read, so
// a test can tell which scene reached the map. A url in `fail` is refused the
// way a COG that cannot be opened is.
function fakeDeckDeps({ fail = [] } = {}) {
  const opens = []
  class FakeCOGLayer { constructor(props) { this.props = props } }
  class FakeOverlay {
    constructor(props) { this.props = props }
    setProps(props) { this.props = { ...this.props, ...props } }
  }
  class FakeDecoderPool { constructor(opts) { this.opts = opts } }
  class FakeGeoTIFF {
    constructor(url) {
      this.url = url
      this.tiff = { url }
      this.dataSource = { fetch: () => Promise.resolve(new ArrayBuffer(0)) }
    }
    static async fromUrl(url) {
      opens.push(url)
      if (fail.includes(url)) {throw new Error('cannot open')}
      return new FakeGeoTIFF(url)
    }
    static async fromTiff(tiff) { return new FakeGeoTIFF(tiff.url) }
  }
  // The real `COGSource` wraps the opened GeoTIFF and exposes it as `geotiff`.
  // COGLayer has taken the opened source as `source` since deck.gl-geotiff
  // 0.10, so this is what `props.source` carries.
  class FakeCOGSource {
    constructor(geotiff) { this.geotiff = geotiff }
    static async open(geotiff) { return new FakeCOGSource(geotiff) }
  }
  const load = async () => ({
    MapboxOverlay: FakeOverlay,
    COGLayer: FakeCOGLayer,
    COGSource: FakeCOGSource,
    DecoderPool: FakeDecoderPool,
    GeoTIFF: FakeGeoTIFF,
  })
  load.opens = opens
  return load
}

const scene = (id, extra = {}) => ({
  id,
  title: id,
  href: `https://example.com/${id}.tif`,
  bbox: [0, 0, 1, 1],
  ...extra,
})

const footprints = ids => ({
  type: 'FeatureCollection',
  features: ids.map(id => ({
    type: 'Feature',
    geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] },
    properties: { id, hovered: false },
  })),
})

const cogAsset = key => ({
  type: 'image/tiff; application=geotiff; profile=cloud-optimized',
  roles: ['data'],
  bands: [],
  getKey: () => key,
  getAbsoluteUrl: () => `https://example.com/${key}.tif`,
  href: `https://example.com/${key}.tif`,
})

const fakeStac = assets => ({ getAssets: () => assets, toGeoJSON: () => null })

describe('scene layers on the map', () => {
  let map, layer

  beforeEach(() => {
    map = createMap()
    layer = new StacMapLayer(map)
    layer._loadDeckDeps = fakeDeckDeps()
  })

  it('draws a scene as a deck layer of its own', async () => {
    await layer.addSceneLayer(scene('a'))
    expect(layer.getSceneLayerIds()).toEqual(['a'])
    expect(map.controls).toHaveLength(1)
    expect(map.controls[0].props.layers).toHaveLength(1)
    expect(map.controls[0].props.layers[0].props.source.geotiff.url).toBe('https://example.com/a.tif')
  })

  it('takes a scene off again', async () => {
    await layer.addSceneLayer(scene('a'))
    expect(layer.removeSceneLayer('a')).toBe(true)
    expect(layer.getSceneLayerIds()).toEqual([])
    expect(layer.hasSceneLayer('a')).toBe(false)
    // Nothing is visible, so the overlay goes with the last scene.
    expect(map.controls).toHaveLength(0)
  })

  it('says nothing was there to remove', () => {
    expect(layer.removeSceneLayer('nope')).toBe(false)
  })

  it('adds a scene once, however many times it is asked', async () => {
    await layer.addSceneLayer(scene('a'))
    await layer.addSceneLayer(scene('a'))
    expect(layer.getSceneLayerIds()).toEqual(['a'])
    expect(layer._loadDeckDeps.opens).toEqual(['https://example.com/a.tif'])
  })

  it('refuses an asset that is not http(s)', async () => {
    await expect(layer.addSceneLayer(scene('a', { href: 'javascript:alert(1)' })))
      .rejects.toThrow(/http/)
    expect(layer.getSceneLayerIds()).toEqual([])
  })

  it('reports a COG it could not open, and keeps the scene off the map', async () => {
    layer._loadDeckDeps = fakeDeckDeps({ fail: ['https://example.com/bad.tif'] })
    await expect(layer.addSceneLayer(scene('bad'))).rejects.toThrow()
    expect(layer.getSceneLayerIds()).toEqual([])
  })

  // A basemap switch or a new collection bumps the overlay epoch, and the
  // sync in flight stops before it opens anything. The scene is still listed,
  // and the sync that superseded this one draws it, so a missing props entry
  // is not a failure of the scene.
  it('does not report a failure when another draw supersedes the sync', async () => {
    let gate = null
    const deps = fakeDeckDeps()
    layer._loadDeckDeps = () => new Promise((resolve) => {
      gate = () => resolve(deps())
    })

    const added = layer.addSceneLayer(scene('a'))
    await Promise.resolve()
    // The epoch moves while the deck modules are still loading.
    layer._overlayEpoch += 1
    layer._loadDeckDeps = deps
    gate()

    await expect(added).resolves.toBeUndefined()
    expect(layer.getSceneLayerIds()).toEqual(['a'])
  })

  it('opens the scene on the second try after a superseded sync', async () => {
    const deps = fakeDeckDeps()
    let first = true
    layer._loadDeckDeps = async () => {
      const loaded = await deps()
      // Only the first run is overtaken, which is the run addSceneLayer waits
      // on. The retry it makes is the newest, and it opens the COG.
      if (first) {
        first = false
        layer._cogSyncSeq += 1
      }
      return loaded
    }

    await layer.addSceneLayer(scene('a'))

    expect(layer.getSceneLayerIds()).toEqual(['a'])
    expect(deps.opens).toContain('https://example.com/a.tif')
    expect(map.controls[0].props.layers).toHaveLength(1)
  })

  it('draws the scenes over the collection\'s own rasters', async () => {
    const assets = [cogAsset('overview')]
    layer.setStac(fakeStac(assets))
    await layer.setAssets(assets)
    await layer.addSceneLayer(scene('a'))
    const drawn = map.controls[0].props.layers.map(l => l.props.source.geotiff.url)
    expect(drawn).toEqual(['https://example.com/overview.tif', 'https://example.com/a.tif'])
  })

  it('keeps the scenes when the collection is drawn again', async () => {
    await layer.addSceneLayer(scene('a'))
    // A basemap change re-runs setAssets, which tears the raster list down.
    await layer.setAssets([])
    expect(layer.getSceneLayerIds()).toEqual(['a'])
    expect(map.controls[0].props.layers).toHaveLength(1)
  })

  it('takes the scenes with the map they were added to', async () => {
    await layer.addSceneLayer(scene('a'))
    layer.setSceneFootprints(footprints(['a']))
    layer.remove()
    expect(layer.getSceneLayerIds()).toEqual([])
    expect(layer.getSceneFootprintLayerIds()).toEqual([])
  })

  it('lists a scene in the layer picker with its own extent', async () => {
    await layer.addSceneLayer(scene('a', { bbox: [1, 2, 3, 4] }))
    const overlay = layer.getAssetOverlays().find(o => o.id === 'scene:a')
    expect(overlay).toMatchObject({ title: 'a', type: 'deckgl', visible: true, scene: true, bbox: [1, 2, 3, 4] })
  })

  it('switches a scene off from the layer picker', async () => {
    await layer.addSceneLayer(scene('a'))
    await layer.setCogVisible('scene:a', false)
    // Nothing is drawn, so the overlay goes; the scene stays listed, switched
    // off, the way a COG of the collection does.
    expect(map.controls).toHaveLength(0)
    expect(layer.hasSceneLayer('a')).toBe(true)
  })

  it('clears every scene at once', async () => {
    await layer.addSceneLayer(scene('a'))
    await layer.addSceneLayer(scene('b'))
    layer.clearSceneLayers()
    expect(layer.getSceneLayerIds()).toEqual([])
  })
})

describe('scene-search footprints', () => {
  let map, layer

  beforeEach(() => {
    map = createMap()
    layer = new StacMapLayer(map)
    layer._loadDeckDeps = fakeDeckDeps()
  })

  it('draws one outline per scene found, as a fill to click and a line to see', () => {
    layer.setSceneFootprints(footprints(['a', 'b']))
    expect(layer.getSceneFootprintLayerIds()).toEqual([
      'stac-scene-results-fill', 'stac-scene-results-line',
    ])
    expect(map.getSource('stac-scene-results').data.features).toHaveLength(2)
  })

  it('replaces the last answer rather than drawing both', () => {
    layer.setSceneFootprints(footprints(['a', 'b']))
    layer.setSceneFootprints(footprints(['c']))
    expect(map.getSource('stac-scene-results').data.features).toHaveLength(1)
    expect(layer.getSceneFootprintLayerIds()).toHaveLength(2)
  })

  it('takes them off for an empty answer', () => {
    layer.setSceneFootprints(footprints(['a']))
    layer.setSceneFootprints({ type: 'FeatureCollection', features: [] })
    expect(layer.getSceneFootprintLayerIds()).toEqual([])
    expect(map.getSource('stac-scene-results')).toBeUndefined()
  })

  it('picks the hovered scene out by paint, not by another layer', () => {
    layer.setSceneFootprints(footprints(['a']))
    const line = map.getLayer('stac-scene-results-line')
    expect(line.paint['line-width']).toEqual(['case', ['boolean', ['get', 'hovered'], false], 3, 1.5])
  })

  it('puts the footprints back after a basemap change', async () => {
    layer.setStac(fakeStac([]))
    layer.setSceneFootprints(footprints(['a']))
    await layer.readdAfterStyleChange()
    expect(layer.getSceneFootprintLayerIds()).toHaveLength(2)
    expect(map.getSource('stac-scene-results').data.features).toHaveLength(1)
  })

  it('switches the item-footprint tier off while an answer is on the map', () => {
    layer._mosaicFootprintLayerIds = ['tier-fill', 'tier-line']
    map.addSource('tier', { type: 'geojson' })
    map.addLayer({ id: 'tier-fill', type: 'fill', source: 'tier' })
    map.addLayer({ id: 'tier-line', type: 'line', source: 'tier' })

    layer.setMosaicFootprintsVisible(false)
    expect(map.getLayoutProperty('tier-fill', 'visibility')).toBe('none')
    layer.setMosaicFootprintsVisible(true)
    expect(map.getLayoutProperty('tier-line', 'visibility')).toBe('visible')
  })
})

describe('MapView scene interaction', () => {
  // The panel never touches a map: it asks MapView, and MapView asks the
  // layer. These exercise that seam, and the click rule the item-footprint
  // tier and the scene answer share.
  const context = (sceneFeatures = [], { drawn = sceneFeatures.length > 0 } = {}) => {
    const emitted = []
    const cursor = { style: {} }
    const handlers = { click: [], mousemove: [], mouseout: [] }
    // `under` is what the pointer is over; `drawn` is whether the answer is on
    // the map at all. They move apart when a reader moves off a footprint on
    // to open map, and again when no answer is drawn.
    const state = { under: sceneFeatures, drawn }
    const map = {
      on: (type, a, b) => {
        const fn = typeof a === 'function' ? a : b
        handlers[type]?.push(fn)
      },
      getCanvas: () => cursor,
      queryRenderedFeatures: () => state.under.map(id => ({ properties: { id } })),
      getBounds: () => ({ getWest: () => 1, getSouth: () => 2, getEast: () => 3, getNorth: () => 4 }),
    }
    const vm = {
      map,
      stacLayer: {
        getSceneFootprintLayerIds: () => (state.drawn ? ['scene-fill'] : []),
        setSceneFootprints: vi.fn(),
        setMosaicFootprintsVisible: vi.fn(),
        addSceneLayer: vi.fn(async () => {}),
        removeSceneLayer: vi.fn(() => true),
        hasSceneLayer: vi.fn(() => true),
        clearSceneLayers: vi.fn(),
      },
      _sceneInteractionBound: false,
      $emit: (type, value) => emitted.push([type, value]),
    }
    for (const name of [
      '_sceneFeaturesAt', '_setupSceneInteraction', 'setSceneFootprints', 'addSceneLayer',
      'removeSceneLayer', 'clearSceneLayers', 'hasSceneLayer', 'getBoundsArray', 'readBounds',
    ]) {
      vm[name] = MapView.methods[name].bind(vm)
    }
    return { vm, emitted, handlers, cursor, state }
  }

  it('reports the scenes under a click, by id', () => {
    const { vm, emitted, handlers } = context(['a', 'b'])
    vm._setupSceneInteraction()
    handlers.click[0]({ point: { x: 1, y: 1 } })
    expect(emitted).toContainEqual(['scene-click', ['a', 'b']])
  })

  it('says nothing for a click where no footprint is drawn', () => {
    const { vm, emitted, handlers } = context([])
    vm._setupSceneInteraction()
    handlers.click[0]({ point: { x: 1, y: 1 } })
    expect(emitted.filter(([type]) => type === 'scene-click')).toEqual([])
  })

  it('reports the pointer, and turns the cursor over a footprint', () => {
    const { vm, emitted, handlers, cursor } = context(['a'])
    vm._setupSceneInteraction()
    handlers.mousemove[0]({ point: { x: 1, y: 1 } })
    expect(cursor.style.cursor).toBe('pointer')
    expect(emitted).toContainEqual(['scene-hover', ['a']])
  })

  it('gives the cursor back when the pointer moves off a footprint', () => {
    // The answer's outlines hide the item-footprint tier, so the tier's own
    // mouseleave never fires and nothing else clears the pointer.
    const { vm, handlers, cursor, state } = context(['a'])
    vm._setupSceneInteraction()
    handlers.mousemove[0]({ point: { x: 1, y: 1 } })
    expect(cursor.style.cursor).toBe('pointer')

    state.under = []
    handlers.mousemove[0]({ point: { x: 9, y: 9 } })

    expect(cursor.style.cursor).toBe('')
  })

  it('leaves the cursor alone where no answer is drawn', () => {
    // The item-footprint tier sets the cursor over its own outlines. This
    // handler runs on the same move and must not undo it.
    const { vm, handlers, cursor } = context(['a'], { drawn: false })
    vm._setupSceneInteraction()
    cursor.style.cursor = 'pointer'

    handlers.mousemove[0]({ point: { x: 1, y: 1 } })

    expect(cursor.style.cursor).toBe('pointer')
  })

  it('binds one set of handlers however often it is called', () => {
    const { vm, handlers } = context(['a'])
    vm._setupSceneInteraction()
    vm._setupSceneInteraction()
    expect(handlers.click).toHaveLength(1)
  })

  it('hides the item-footprint tier while an answer draws, and shows it after', () => {
    const { vm } = context(['a'])
    vm.setSceneFootprints(footprints(['a']))
    expect(vm.stacLayer.setMosaicFootprintsVisible).toHaveBeenLastCalledWith(false)
    vm.setSceneFootprints(null)
    expect(vm.stacLayer.setMosaicFootprintsVisible).toHaveBeenLastCalledWith(true)
  })

  it('hands the view over as the box a search takes', () => {
    const { vm } = context()
    expect(vm.getBoundsArray()).toEqual([1, 2, 3, 4])
  })
})

// What the collection page hands the panel as its map. Every call goes through
// `$refs.mapView`, which a page without a map does not have.
describe('clearing the scene-search footprints', () => {
  // MapLibre refuses a source while a layer still draws from it, and the
  // footprint layers are deliberately out of `layerIds`, so the layer picker
  // does not list them. A page that navigates away removes everything at once,
  // which is where that refusal showed up.
  let map, layer

  beforeEach(() => {
    map = createMap()
    layer = new StacMapLayer(map)
    layer._loadDeckDeps = fakeDeckDeps()
  })

  it('takes the layers off before the source, when the whole map goes', () => {
    layer.setSceneFootprints(footprints(['a']))
    expect(map.getSource('stac-scene-results')).toBeTruthy()

    expect(() => layer.remove()).not.toThrow()

    expect(map.getSource('stac-scene-results')).toBeUndefined()
    expect(map.getLayer('stac-scene-results-fill')).toBeUndefined()
    expect(map.getLayer('stac-scene-results-line')).toBeUndefined()
  })

  it('clears them on its own without a complaint from the style', () => {
    layer.setSceneFootprints(footprints(['a', 'b']))
    expect(() => layer.setSceneFootprints(null)).not.toThrow()
    expect(map.getSource('stac-scene-results')).toBeUndefined()
    expect(layer.getSceneFootprintLayerIds()).toEqual([])
  })
})

describe('the map the collection page hands the panel', () => {
  const apiWithout = () => Catalog.computed.sceneMapApi.call({ $refs: {} })

  it('reports that it cannot draw a scene where the page has no map', async () => {
    await expect(apiWithout().addScene({ id: 'a' })).rejects.toThrow(/no map/)
  })

  it('answers the other calls without a map, as a page with none', () => {
    const api = apiWithout()
    expect(api.getBounds()).toBe(null)
    expect(api.hasScene('a')).toBe(false)
    expect(api.removeScene('a')).toBe(false)
    expect(() => api.setFootprints(null)).not.toThrow()
    expect(() => api.clearScenes()).not.toThrow()
    expect(() => api.zoomToBbox([0, 0, 1, 1])).not.toThrow()
  })

  it('passes every call to the map the page does have', async () => {
    const mapView = {
      getBoundsArray: () => [0, 1, 2, 3],
      setSceneFootprints: vi.fn(),
      addSceneLayer: vi.fn(async () => {}),
      removeSceneLayer: vi.fn(() => true),
      hasSceneLayer: vi.fn(() => true),
      clearSceneLayers: vi.fn(),
      zoomToBbox: vi.fn(),
    }
    const api = Catalog.computed.sceneMapApi.call({ $refs: { mapView } })

    await api.addScene({ id: 'a' })
    api.zoomToBbox([0, 0, 1, 1])

    expect(api.getBounds()).toEqual([0, 1, 2, 3])
    expect(mapView.addSceneLayer).toHaveBeenCalledWith({ id: 'a' })
    expect(mapView.zoomToBbox).toHaveBeenCalledWith([0, 0, 1, 1], 'EPSG:4326')
    expect(api.hasScene('a')).toBe(true)
    expect(api.removeScene('a')).toBe(true)
  })
})
