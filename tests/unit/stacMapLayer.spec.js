import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// The tile-path race tests need a PMTiles whose getHeader()/getMetadata() can
// be gated on a promise, so the module is mocked with a minimal double.
// `pmtilesTestHooks.header`/`.metadata` let individual tests take over those
// calls; null hooks fall back to instant defaults. The Protocol double keeps
// MapMixin's module-level `new Protocol()` + `addProtocol` happy.
const pmtilesTestHooks = vi.hoisted(() => ({ header: null, metadata: null }))
// The no-tiles warning is on the map beside a table that drew. A test that
// looks for a failure reads the notices without it.
const failureNotices = list => list.filter(n => n?.reason !== 'noTiles')
const failureNotice = notice => (notice?.reason === 'noTiles' ? null : notice)

vi.mock('pmtiles', () => {
  class PMTiles {
    constructor(url) {
      this.url = url
      this.source = { getKey: () => url }
    }
    async getHeader() {
      return pmtilesTestHooks.header ? pmtilesTestHooks.header(this.url) : { tileType: 1 }
    }
    async getMetadata() {
      return pmtilesTestHooks.metadata ? pmtilesTestHooks.metadata(this.url) : {}
    }
  }
  class SharedPromiseCache {}
  class Protocol {
    constructor() {
      this.tile = () => {}
    }
    add() {}
  }
  return { PMTiles, SharedPromiseCache, Protocol }
})

import StacMapLayer, { isGlobalBbox, featureCollectionBbox, footprintTierZoom } from '../../src/components/maps/StacMapLayer.js'
import MapView from '../../src/components/MapView.vue'
import { tilejsonUrl, resetLookupCache, isTileServerUnusable } from '../../src/utils/tileServer.js'
import { VECTOR_NOTICE_TILE_SERVER } from '../../src/utils/parquetShared.js'
import { MAX_ICEBERG_MAP_ROWS } from '../../src/utils/icebergShared.js'

// Minimal fake of a MapLibre GL map that faithfully reproduces the behavior
// that surfaced the bug: addSource/addLayer throw when the id already exists,
// just like the real implementation. Sources/layers persist until explicitly
// removed, mirroring how imperatively-added sources can survive a setStyle().
function createFakeMap() {
  const sources = new Map()
  const layers = new Map()
  // StacMapLayer registers map listeners (zoomend for Zarr, error for the
  // tile server). A fake without them hides a throw in the code that
  // registers one, and the layer it was about to add never lands.
  const listeners = new Map()
  return {
    sources,
    layers,
    listeners,
    on(type, fn) {
      const fns = listeners.get(type)
      if (fns) {fns.push(fn)}
      else {listeners.set(type, [fn])}
    },
    off(type, fn) {
      const fns = listeners.get(type)
      if (fns) {listeners.set(type, fns.filter(f => f !== fn))}
    },
    fire(type, event) {
      for (const fn of listeners.get(type) || []) {fn(event)}
    },
    addSource(id, spec) {
      if (sources.has(id)) {
        throw new Error(`Source "${id}" already exists.`)
      }
      sources.set(id, spec)
    },
    getSource(id) {
      return sources.get(id)
    },
    removeSource(id) {
      if (!sources.has(id)) {
        throw new Error(`There is no source with this ID "${id}"`)
      }
      sources.delete(id)
    },
    addLayer(spec) {
      if (layers.has(spec.id)) {
        throw new Error(`Layer "${spec.id}" already exists.`)
      }
      layers.set(spec.id, spec)
    },
    getLayer(id) {
      return layers.get(id)
    },
    removeLayer(id) {
      if (!layers.has(id)) {
        throw new Error(`The layer "${id}" does not exist in the map's style.`)
      }
      layers.delete(id)
    },
    getStyle() {
      return { layers: [...layers.values()] }
    },
    // Insertion order stands in for draw order. This fake does not model
    // beforeId, so it says nothing about ordering — layerOrder.spec.js owns
    // that — but StacMapLayer reads the order on every insert, so it has to
    // answer.
    getLayersOrder() {
      return [...layers.keys()]
    },
    moveLayer() {},
    getLayoutProperty(id, name) {
      return layers.get(id)?.layout?.[name]
    },
    setLayoutProperty(id, name, value) {
      const layer = layers.get(id)
      if (!layer) {
        throw new Error(`The layer "${id}" does not exist in the map's style.`)
      }
      layer.layout = { ...layer.layout, [name]: value }
    },
  }
}

// An XYZ vector tile asset exercises the same guarded source path as PMTiles
// without requiring network access or the pmtiles protocol, making it ideal
// for a fast, deterministic unit test.
function xyzVectorAsset() {
  return {
    href: 'https://example.com/tiles/{z}/{x}/{y}.pbf',
    type: 'application/vnd.mapbox-vector-tile',
    title: 'Test tiles',
  }
}

// A Cloud-Optimized GeoTIFF asset. The deck.gl render path is guarded off when
// the (fake) map has no addControl, so these exercise the list/visibility logic
// without network or WebGL.
function cogAsset(key, opts = {}) {
  return {
    type: 'image/tiff; application=geotiff; profile=cloud-optimized',
    title: opts.title,
    roles: opts.roles || ['data'],
    bands: opts.bands || [],
    getKey: () => key,
    getAbsoluteUrl: () => `https://example.com/${key}.tif`,
    href: `https://example.com/${key}.tif`,
  }
}

// A label mask that names and colours its own classes, as the classification
// extension lets an asset do. This is what the FTW benchmark chips publish.
function classifiedCogAsset(key, opts = {}) {
  return cogAsset(key, {
    ...opts,
    bands: [{
      data_type: 'uint8',
      'classification:classes': [
        { value: 0, name: 'background', color_hint: '000000' },
        { value: 1, name: 'field', color_hint: '009E73' },
        { value: 2, name: 'boundary', color_hint: 'D55E00' },
      ],
    }],
  })
}

function fakeStac(assets, renders) {
  return { getAssets: () => assets, toGeoJSON: () => null, renders }
}

// A COG asset that exposes only `.key` (no getKey()), as some stac-js asset
// shapes do. Exercises the cogKey() fallback end-to-end.
function cogAssetKeyOnly(key) {
  return {
    type: 'image/tiff; application=geotiff; profile=cloud-optimized',
    roles: ['data'],
    bands: [],
    key,
    getAbsoluteUrl: () => `https://example.com/${key}.tif`,
    href: `https://example.com/${key}.tif`,
  }
}

// A deck.gl backend test double + a map that accepts a deck overlay control, so
// the COG render reconciliation (_syncCogLayers / _makeCogLayer / cache) can be
// exercised without WebGL. Inject via `layer._loadDeckDeps`.
function fakeDeckDeps() {
  class FakeCOGLayer {
    constructor(props) { this.props = props }
  }
  class FakeOverlay {
    constructor(props) { this.props = props; this.setPropsCount = 0 }
    setProps(props) { this.props = { ...this.props, ...props }; this.setPropsCount++ }
  }
  class FakeDecoderPool {
    constructor(opts) { this.opts = opts }
  }
  // _makeCogLayerProps opens the COG through utils/cogSource, which uses only
  // `fromUrl` and `fromTiff` off this class. The double carries the URL so a
  // test can still tell which asset a layer came from.
  class FakeGeoTIFF {
    constructor(url) {
      this.url = url
      this.tiff = { url }
      this.dataSource = { fetch: () => Promise.resolve(new ArrayBuffer(0)) }
    }
    static async fromUrl(url) { return new FakeGeoTIFF(url) }
    static async fromTiff(tiff) { return new FakeGeoTIFF(tiff.url) }
  }
  // The real `COGSource` wraps the opened GeoTIFF and exposes it as `geotiff`.
  // COGLayer has taken the opened source as `source` since deck.gl-geotiff
  // 0.10, so this is what `props.source` carries.
  class FakeCOGSource {
    constructor(geotiff) { this.geotiff = geotiff }
    static async open(geotiff) { return new FakeCOGSource(geotiff) }
  }
  return async () => ({
    MapboxOverlay: FakeOverlay,
    COGLayer: FakeCOGLayer,
    COGSource: FakeCOGSource,
    DecoderPool: FakeDecoderPool,
    GeoTIFF: FakeGeoTIFF,
  })
}

// The same backend double, but every COG header open stays in flight until the
// test settles it. Opening a COG is a network read, so the map can change
// under a sync that is waiting on one.
function gatedDeckDeps() {
  const pending = new Map()
  const opens = []
  const keyOf = url => url.split('/').pop().replace('.tif', '')
  class FakeCOGLayer {
    constructor(props) { this.props = props }
  }
  class FakeOverlay {
    constructor(props) { this.props = props; this.setPropsCount = 0 }
    setProps(props) { this.props = { ...this.props, ...props }; this.setPropsCount++ }
  }
  class FakeDecoderPool {
    constructor(opts) { this.opts = opts }
  }
  class FakeGeoTIFF {
    constructor(url) {
      this.url = url
      this.tiff = { url }
      this.dataSource = { fetch: () => Promise.resolve(new ArrayBuffer(0)) }
    }
    static fromUrl(url) {
      const key = keyOf(url)
      opens.push(key)
      return new Promise((resolve, reject) => {
        pending.set(key, { resolve: () => resolve(new FakeGeoTIFF(url)), reject })
      })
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
  load.settle = (key, err) => {
    const entry = pending.get(key)
    pending.delete(key)
    if (err) { entry.reject(err) } else { entry.resolve() }
    return tick()
  }
  load.settleAll = async () => {
    for (const key of [...pending.keys()]) { await load.settle(key) }
  }
  return load
}

// Drain the microtask queue, so an async run reaches its next await.
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function createDeckCapableMap() {
  const map = createFakeMap()
  map.controls = []
  map.addControl = (c) => { map.controls.push(c) }
  map.removeControl = (c) => { map.controls = map.controls.filter(x => x !== c) }
  return map
}

const overlayLayerIds = layer =>
  (layer._deckOverlay?.props.layers || []).map(l => l.props.id)

describe('StacMapLayer', () => {
  let map
  let layer

  beforeEach(() => {
    map = createFakeMap()
    layer = new StacMapLayer(map)
  })

  describe('COG layer list', () => {
    const cogOverlays = l =>
      l.getAssetOverlays().filter(o => o.type === 'deckgl')
    const cogIds = l => cogOverlays(l).map(o => o.id)
    const visibleCogIds = l =>
      cogOverlays(l).filter(o => o.visible).map(o => o.id)

    it('lists every COG asset of the item, not just the active one', async () => {
      const assets = ['a', 'b', 'c', 'd', 'e', 'f'].map(k => cogAsset(k))
      layer.setStac(fakeStac(assets))
      await layer.setAssets([assets[0]])
      expect(cogIds(layer)).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    })

    it('shows exactly one COG (the active one) on by default', async () => {
      const assets = ['a', 'b', 'c'].map(k => cogAsset(k))
      layer.setStac(fakeStac(assets))
      await layer.setAssets([assets[1]])
      expect(visibleCogIds(layer)).toEqual(['b'])
    })

    it('caps the list at 16 COGs and counts what it dropped', async () => {
      const assets = Array.from({ length: 20 }, (_, i) => cogAsset(`c${i}`))
      layer.setStac(fakeStac(assets))
      await layer.setAssets([assets[0]])
      expect(cogIds(layer)).toHaveLength(16)
      // Silently short lists read as a broken catalog, so the remainder is
      // counted for the picker to say out loud.
      expect(layer.getCogOverflowCount()).toBe(4)
    })

    it('reports no overflow when every COG fits', async () => {
      const assets = ['a', 'b'].map(k => cogAsset(k))
      layer.setStac(fakeStac(assets))
      await layer.setAssets([assets[0]])
      expect(layer.getCogOverflowCount()).toBe(0)
    })

    it('setCogVisible toggles by id and allows multiple visible at once', async () => {
      const assets = ['a', 'b', 'c'].map(k => cogAsset(k))
      layer.setStac(fakeStac(assets))
      await layer.setAssets([assets[0]])
      layer.setCogVisible('b', true)
      expect(visibleCogIds(layer)).toEqual(['a', 'b'])
      layer.setCogVisible('a', false)
      expect(visibleCogIds(layer)).toEqual(['b'])
    })

    it('show-on-map solos: re-selecting one asset turns the others off', async () => {
      const assets = ['a', 'b', 'c'].map(k => cogAsset(k))
      layer.setStac(fakeStac(assets))
      await layer.setAssets([assets[0]])
      layer.setCogVisible('b', true)
      layer.setCogVisible('c', true)
      await layer.setAssets([assets[1]])
      expect(visibleCogIds(layer)).toEqual(['b'])
    })

    it('swaps a not-listed COG into the capped list, evicting the last entry', async () => {
      const assets = Array.from({ length: 17 }, (_, i) => cogAsset(`c${i}`))
      layer.setStac(fakeStac(assets))
      await layer.setAssets([assets[0]])
      expect(cogIds(layer)).toEqual(
        Array.from({ length: 16 }, (_, i) => `c${i}`)
      )

      await layer.setAssets([assets[16]])
      const ids = cogIds(layer)
      expect(ids).toHaveLength(16)
      expect(ids).toContain('c16')
      expect(ids).not.toContain('c15')
      expect(visibleCogIds(layer)).toEqual(['c16'])
    })

    // `portolan:render_order` names the renders an item opens with, in the
    // order they stack. See docs/layers.md.
    describe('portolan:render_order', () => {
      const RENDERS = {
        rgb: { title: 'True colour', assets: ['scene'], bidx: [1, 2, 3] },
        labels: { title: 'Labels', assets: ['mask'], colormap_name: 'viridis' },
      }
      const withOrder = (assets, order, renders = RENDERS) => ({
        ...fakeStac(assets, renders),
        properties: { 'portolan:render_order': order },
      })
      // setAssets() short-circuits on an empty list, and any COG handed to it
      // counts as an explicit "show on map". This is the shape of a run where
      // nothing was selected: the layer decides for itself what to open with.
      const selectNothing = l => l._addCogAssets([], l._overlayEpoch)

      it('turns on every asset the ordered renders name', async () => {
        const assets = [cogAsset('mask'), cogAsset('scene', { roles: ['visual'] })]
        layer.setStac(withOrder(assets, ['rgb', 'labels']))
        await selectNothing(layer)
        expect(visibleCogIds(layer)).toEqual(['scene', 'mask'])
      })

      it('stacks them in the declared order, bottom first', async () => {
        const assets = [cogAsset('mask'), cogAsset('scene', { roles: ['visual'] })]
        layer.setStac(withOrder(assets, ['rgb', 'labels']))
        await selectNothing(layer)
        // Item order would draw the mask under the scene and hide it; the
        // declared order leads the list, so the mask sits on top.
        expect(cogIds(layer)).toEqual(['scene', 'mask'])
      })

      it('draws undeclared masks above undeclared pictures, in item order', async () => {
        // The shape of a published FTW chip: masks listed first, then a visual
        // with no band metadata, then 4-band imagery. Item order alone would
        // draw the scene over every mask.
        const band = (data_type) => ({ data_type, statistics: { minimum: 0, maximum: 1 } })
        const assets = [
          cogAsset('instance_mask', { bands: [band('uint32')] }),
          cogAsset('class_mask', { bands: [band('uint8')] }),
          cogAsset('planting_visual', { roles: ['visual'] }),
          cogAsset('planting_image', { bands: [band('uint16'), band('uint16'), band('uint16'), band('uint16')] }),
          cogAsset('harvest_visual', { roles: ['visual'] }),
        ]
        layer.setStac(fakeStac(assets, {}))
        await selectNothing(layer)
        expect(cogIds(layer)).toEqual([
          'planting_visual', 'planting_image', 'harvest_visual', 'instance_mask', 'class_mask',
        ])
        expect(visibleCogIds(layer)).toEqual(['planting_visual'])
      })

      it('keeps undeclared assets after the declared stack, masks last', async () => {
        const assets = [
          cogAsset('mask', { bands: [{ data_type: 'uint8' }] }),
          cogAsset('scene', { roles: ['visual'] }),
          cogAsset('other_mask', { bands: [{ data_type: 'uint8' }] }),
          cogAsset('other_scene'),
        ]
        layer.setStac(withOrder(assets, ['labels']))
        await selectNothing(layer)
        expect(cogIds(layer)).toEqual(['mask', 'scene', 'other_scene', 'other_mask'])
      })

      it('reads the field from the root as well as from properties', async () => {
        const assets = [cogAsset('mask'), cogAsset('scene')]
        layer.setStac({ ...fakeStac(assets, RENDERS), 'portolan:render_order': ['labels'] })
        await selectNothing(layer)
        expect(visibleCogIds(layer)).toEqual(['mask'])
      })

      it('applies the render the order named, not the first one listing the asset', async () => {
        const renders = {
          wrong: { title: 'Wrong', assets: ['mask'], colormap_name: 'magma' },
          right: { title: 'Right', assets: ['mask'], colormap_name: 'ylgn' },
        }
        const assets = [cogAsset('mask')]
        layer.setStac(withOrder(assets, ['right'], renders))
        await selectNothing(layer)
        expect(layer._cogList[0].render.colormap_name).toBe('ylgn')
        expect(layer._cogList[0].title).toBe('Right')
      })

      it('falls back to the display asset when no key resolves', async () => {
        const assets = [cogAsset('a'), cogAsset('scene', { roles: ['visual'] })]
        layer.setStac(withOrder(assets, ['nope']))
        await selectNothing(layer)
        expect(visibleCogIds(layer)).toEqual(['scene'])
      })

      it('is ignored when it is not a list', async () => {
        const assets = [cogAsset('a'), cogAsset('scene', { roles: ['visual'] })]
        layer.setStac(withOrder(assets, 'labels'))
        await selectNothing(layer)
        expect(visibleCogIds(layer)).toEqual(['scene'])
      })

      it('yields to an explicit show-on-map selection', async () => {
        const assets = [cogAsset('mask'), cogAsset('scene')]
        layer.setStac(withOrder(assets, ['labels']))
        await layer.setAssets([assets[1]])
        expect(visibleCogIds(layer)).toEqual(['scene'])
      })

      it('keeps the stacked layers listed when the cap would drop them', async () => {
        const assets = Array.from({ length: 20 }, (_, i) => cogAsset(`c${i}`))
        const renders = {
          last: { assets: ['c19'] },
          nextLast: { assets: ['c18'] },
        }
        layer.setStac(withOrder(assets, ['last', 'nextLast'], renders))
        await selectNothing(layer)
        expect(cogIds(layer).slice(0, 2)).toEqual(['c19', 'c18'])
        expect(visibleCogIds(layer)).toEqual(['c19', 'c18'])
        expect(cogIds(layer)).toHaveLength(16)
        expect(layer.getCogOverflowCount()).toBe(4)
      })

      it('never drops an active asset past the cap, and counts only the unlisted ones', async () => {
        const assets = Array.from({ length: 20 }, (_, i) => cogAsset(`c${i}`))
        layer.setStac(withOrder(assets, [], {}))
        await layer._addCogAssets(assets.slice(0, 17), layer._overlayEpoch)
        expect(visibleCogIds(layer)).toHaveLength(17)
        expect(cogIds(layer)).toHaveLength(17)
        expect(layer.getCogOverflowCount()).toBe(3)
      })
    })
  })

  describe('readdAfterStyleChange', () => {
    it('re-adds tile assets without throwing "source already exists"', async () => {
      await layer.setAssets([xyzVectorAsset()])
      expect(map.sources.has('stac-tile-0')).toBe(true)

      // Reproduces issue #13: a basemap change re-runs the layer setup while
      // the previous source still exists on the map.
      await expect(layer.readdAfterStyleChange()).resolves.not.toThrow()

      expect(map.sources.has('stac-tile-0')).toBe(true)
    })

    it('does not duplicate or leak the tile source across repeated changes', async () => {
      await layer.setAssets([xyzVectorAsset()])

      await layer.readdAfterStyleChange()
      await layer.readdAfterStyleChange()

      const tileSources = [...map.sources.keys()].filter(id =>
        id.startsWith('stac-tile-')
      )
      expect(tileSources).toEqual(['stac-tile-0'])
      expect(layer._overlaySourceIds).toEqual(['stac-tile-0'])
    })

    it('preserves the rendered tile layers after a style change', async () => {
      await layer.setAssets([xyzVectorAsset()])
      const before = layer._overlayLayerIds.length
      expect(before).toBeGreaterThan(0)

      await layer.readdAfterStyleChange()

      expect(layer._overlayLayerIds.length).toBe(before)
      for (const id of layer._overlayLayerIds) {
        expect(map.layers.has(id)).toBe(true)
      }
    })
  })

  describe('tile asset visibility', () => {
    const pmtilesAsset = (year) => ({
      href: `https://example.com/fields-${year}.pmtiles`,
      type: 'application/vnd.pmtiles',
      title: `Fields ${year}`,
    })
    const visibility = () => Object.fromEntries(
      layer.getAssetOverlays().map(o => [o.title, o.visible])
    )
    const styleFor = (year) => ({
      version: 8,
      sources: { data: { type: 'vector', url: `pmtiles://https://example.com/fields-${year}.pmtiles` } },
      layers: [{ id: 'fields-fill', type: 'fill', source: 'data', 'source-layer': 'fields' }],
    })

    beforeEach(() => {
      pmtilesTestHooks.header = null
      pmtilesTestHooks.metadata = async () => ({ vector_layers: [{ id: 'fields' }] })
    })

    it('shows only the first of several tile assets by default', async () => {
      await layer.setAssets([pmtilesAsset(2024), pmtilesAsset(2025)])
      expect(visibility()).toEqual({ 'Fields 2024': true, 'Fields 2025': false })
    })

    it('shows a single tile asset', async () => {
      await layer.setAssets([pmtilesAsset(2024)])
      expect(visibility()).toEqual({ 'Fields 2024': true })
    })

    it('shows the asset the active style binds to instead of the first', async () => {
      await layer.setAssets([pmtilesAsset(2024), pmtilesAsset(2025)])
      layer.applyGlStyle(styleFor(2025))
      expect(visibility()).toEqual({ 'Fields 2024': false, 'Fields 2025': true })
    })

    it('keeps a user choice through a basemap switch', async () => {
      await layer.setAssets([pmtilesAsset(2024), pmtilesAsset(2025)])
      layer.setOverlayVisible('stac-tile-0', false)
      layer.setOverlayVisible('stac-tile-1', true)

      await layer.readdAfterStyleChange()

      expect(visibility()).toEqual({ 'Fields 2024': false, 'Fields 2025': true })
    })

    it('keeps both assets on through basemap and data style switches', async () => {
      await layer.setAssets([pmtilesAsset(2024), pmtilesAsset(2025)])
      layer.setOverlayVisible('stac-tile-1', true)

      await layer.readdAfterStyleChange()
      layer.applyGlStyle(styleFor(2025))
      layer.applyGlStyle(styleFor(2024))
      await layer.readdAfterStyleChange()

      expect(visibility()).toEqual({ 'Fields 2024': true, 'Fields 2025': true })
    })

    it('stops following the style once the user toggles any asset', async () => {
      await layer.setAssets([pmtilesAsset(2024), pmtilesAsset(2025)])
      layer.applyGlStyle(styleFor(2025))
      // Turn 2024 on. 2025 is on only by default, but it must stay on too.
      layer.setOverlayVisible('stac-tile-0', true)

      layer.applyGlStyle(styleFor(2024))
      await layer.readdAfterStyleChange()

      expect(visibility()).toEqual({ 'Fields 2024': true, 'Fields 2025': true })
    })

    it('keeps a hidden asset hidden when a style binds to it', async () => {
      await layer.setAssets([pmtilesAsset(2024), pmtilesAsset(2025)])
      layer.setOverlayVisible('stac-tile-0', false)

      layer.applyGlStyle(styleFor(2024))

      expect(visibility()['Fields 2024']).toBe(false)
      for (const id of layer._overlayLayerIdsBySource.get('stac-tile-0')) {
        expect(map.getLayoutProperty(id, 'visibility')).toBe('none')
      }
    })
  })

  describe('isGlobalBbox', () => {
    it('is true for a full-world bbox', () => {
      expect(isGlobalBbox([-180, -84, 180, 84])).toBe(true)
    })

    it('is true for a near-global bbox', () => {
      // The FTW global grid: -180..180 lon, -60..84 lat
      expect(isGlobalBbox([-180, -60, 180, 84])).toBe(true)
    })

    it('is false for a country-sized bbox', () => {
      // Netherlands-ish
      expect(isGlobalBbox([3.3, 50.7, 7.2, 53.6])).toBe(false)
    })

    it('is false for a continent that is not full-width', () => {
      // Africa spans ~75° of longitude — wide, but not global.
      expect(isGlobalBbox([-20, -35, 55, 38])).toBe(false)
    })

    it('is false for missing/short bboxes', () => {
      expect(isGlobalBbox(null)).toBe(false)
      expect(isGlobalBbox([0, 0, 1])).toBe(false)
    })
  })

  describe('fit', () => {
    function fitMap() {
      const calls = { fitBounds: [], jumpTo: [] }
      return {
        calls,
        getLayoutProperty: () => undefined,
        setLayoutProperty: () => {},
        // A deliberately far-north center, as web-mercator cameraForBounds
        // returns for global bounds — fit() should not use this latitude.
        cameraForBounds: () => ({ center: [0, 45], zoom: 1 }),
        fitBounds: (bounds, opts) => calls.fitBounds.push({ bounds, opts }),
        jumpTo: (opts) => calls.jumpTo.push(opts),
      }
    }
    const stacWith = bbox => ({ getBoundingBox: () => bbox })

    it('zooms a global dataset in 2 levels past the fit zoom', () => {
      const m = fitMap()
      const l = new StacMapLayer(m)
      l.stac = stacWith([-180, -60, 180, 84])
      l.fit()
      expect(m.calls.jumpTo).toHaveLength(1)
      expect(m.calls.jumpTo[0].zoom).toBe(3) // cameraForBounds zoom 1 + 2
      // Centered on the geographic midpoint of the bbox, not the far-north
      // mercator center: midLon 0, midLat (-60 + 84) / 2 = 12.
      expect(m.calls.jumpTo[0].center).toEqual([0, 12])
      expect(m.calls.fitBounds).toHaveLength(0)
    })

    it('uses plain fitBounds for a non-global dataset', () => {
      const m = fitMap()
      const l = new StacMapLayer(m)
      l.stac = stacWith([3.3, 50.7, 7.2, 53.6])
      l.fit()
      expect(m.calls.fitBounds).toHaveLength(1)
      expect(m.calls.jumpTo).toHaveLength(0)
    })
  })

  describe('_addOverlaySource', () => {
    it('replaces an existing source instead of throwing', () => {
      layer._addOverlaySource('stac-tile-0', { type: 'vector', tiles: ['a'] })
      expect(() =>
        layer._addOverlaySource('stac-tile-0', { type: 'vector', tiles: ['b'] })
      ).not.toThrow()

      expect(map.sources.get('stac-tile-0').tiles).toEqual(['b'])
      expect(layer._overlaySourceIds).toEqual(['stac-tile-0'])
    })
  })

  // Exercises the actual deck.gl reconciliation (_syncCogLayers / _makeCogLayer /
  // cache) by injecting a deck backend test double — no WebGL needed.
  describe('COG render reconciliation (deck path)', () => {
    let dmap, dlayer
    beforeEach(() => {
      dmap = createDeckCapableMap()
      dlayer = new StacMapLayer(dmap)
      dlayer._loadDeckDeps = fakeDeckDeps()
    })

    it('renders only the active COG as a deck layer', async () => {
      const assets = ['a', 'b', 'c'].map(k => cogAsset(k))
      dlayer.setStac(fakeStac(assets))
      await dlayer.setAssets([assets[1]])
      expect(overlayLayerIds(dlayer)).toEqual(['stac-cog-b'])
      expect(dmap.controls).toHaveLength(1)
    })

    it('hands the layer an opened source rather than a bare GeoTIFF', async () => {
      // COGLayer took the opened GeoTIFF as `geotiff` until deck.gl-geotiff
      // 0.10 replaced the prop with `source`, an opened `COGSource`. Passing
      // the old name left `source` undefined, and a RasterTileLayer with no
      // source never opens one, never gets a `getTileData` callback and never
      // asks for a tile: blank map, no error. The Zarr layer broke the same
      // way in the same bump.
      const assets = [cogAsset('a')]
      dlayer.setStac(fakeStac(assets))
      await dlayer.setAssets(assets)
      const { props } = dlayer._deckOverlay.props.layers[0]
      // The source wraps the GeoTIFF that utils/cogSource opened, which is
      // the one that coalesces a tile with its mask tile.
      expect(props.source.geotiff.url).toBe('https://example.com/a.tif')
      expect(props.geotiff).toBeUndefined()
    })

    it('reuses the cached COGLayer props when toggling another COG on', async () => {
      const assets = ['a', 'b'].map(k => cogAsset(k))
      dlayer.setStac(fakeStac(assets))
      await dlayer.setAssets([assets[0]])
      const firstA = dlayer._cogLayerCache.get('a')
      const firstInstance = dlayer._deckOverlay.props.layers[0]
      await dlayer.setCogVisible('b', true)
      // Same props object: deck sees nothing changed on 'a' and keeps its tiles.
      expect(dlayer._cogLayerCache.get('a')).toBe(firstA)
      expect(dlayer._deckOverlay.props.layers[0].props).toBe(firstInstance.props)
      expect(overlayLayerIds(dlayer).sort()).toEqual(['stac-cog-a', 'stac-cog-b'])
    })

    it('hands deck a new instance after a hide-then-show, never a finalized one', async () => {
      // deck finalizes a layer it stops receiving and asserts if that instance
      // comes back. Reproduced by toggling one of two layers off and on.
      const assets = ['a', 'b'].map(k => cogAsset(k))
      dlayer.setStac(fakeStac(assets))
      await dlayer.setAssets(assets)
      const before = dlayer._deckOverlay.props.layers.find(l => l.props.id === 'stac-cog-b')
      await dlayer.setCogVisible('b', false)
      expect(overlayLayerIds(dlayer)).toEqual(['stac-cog-a'])
      await dlayer.setCogVisible('b', true)
      const after = dlayer._deckOverlay.props.layers.find(l => l.props.id === 'stac-cog-b')
      expect(after).not.toBe(before)
      expect(after.props).toBe(before.props)
    })

    it('prunes cached layers that drop off the list', async () => {
      const assets = Array.from({ length: 9 }, (_, i) => cogAsset(`c${i}`))
      dlayer.setStac(fakeStac(assets))
      await dlayer.setAssets([assets[0]])
      expect(dlayer._cogLayerCache.has('c0')).toBe(true)
      // 8 actives (c1..c8) fill the cap, so c0 falls off the list entirely.
      await dlayer.setAssets(assets.slice(1, 9))
      expect(dlayer._cogLayerCache.has('c0')).toBe(false)
      expect([...dlayer._cogLayerCache.keys()].sort())
        .toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'])
    })

    it('removes the overlay when the last COG is hidden', async () => {
      const assets = [cogAsset('a')]
      dlayer.setStac(fakeStac(assets))
      await dlayer.setAssets([assets[0]])
      expect(dmap.controls).toHaveLength(1)
      await dlayer.setCogVisible('a', false)
      expect(dmap.controls).toHaveLength(0)
      expect(dlayer._deckOverlay).toBeNull()
    })

    it('drops a COG the user turned off while its header was loading', async () => {
      // Opening a COG is a network read. The picker shows the layer as off,
      // so a run that paints it anyway leaves a raster the user cannot remove.
      const deps = gatedDeckDeps()
      dlayer._loadDeckDeps = deps
      const assets = [cogAsset('a')]
      dlayer.setStac(fakeStac(assets))
      const pending = dlayer.setAssets([assets[0]])
      await tick()
      expect(deps.opens).toEqual(['a'])

      await dlayer.setCogVisible('a', false)
      await deps.settle('a')
      await pending

      expect(dmap.controls).toHaveLength(0)
      expect(overlayLayerIds(dlayer)).toEqual([])
    })

    it('opens a COG once when a second sync starts during its header read', async () => {
      // Two opens give deck a second `geotiff` prop object, which makes it
      // throw away the layer's decoded tiles.
      const deps = gatedDeckDeps()
      dlayer._loadDeckDeps = deps
      const assets = ['a', 'b'].map(k => cogAsset(k))
      dlayer.setStac(fakeStac(assets))
      const pending = dlayer.setAssets([assets[0]])
      await tick()
      expect(deps.opens).toEqual(['a'])

      const toggled = dlayer.setCogVisible('b', true)
      await tick()
      await deps.settleAll()
      await Promise.all([pending, toggled])

      expect(deps.opens).toEqual(['a', 'b'])
      expect(overlayLayerIds(dlayer).sort()).toEqual(['stac-cog-a', 'stac-cog-b'])
    })

    it('retries an identical asset set after a COG header fails to open', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const deps = gatedDeckDeps()
      dlayer._loadDeckDeps = deps
      const assets = [cogAsset('a')]
      dlayer.setStac(fakeStac(assets))
      const pending = dlayer.setAssets([assets[0]])
      await tick()
      await deps.settle('a', new Error('503'))
      await pending
      // A failed run must not record its signature, or the retry no-ops.
      expect(dlayer._assetsSig).toBeNull()

      const retry = dlayer.setAssets([assets[0]])
      await tick()
      expect(deps.opens).toEqual(['a', 'a'])
      await deps.settle('a')
      await retry

      expect(overlayLayerIds(dlayer)).toEqual(['stac-cog-a'])
      warn.mockRestore()
    })

    it('clears the overlay when every COG of a new item fails to open', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const deps = gatedDeckDeps()
      dlayer._loadDeckDeps = deps
      const first = [cogAsset('a')]
      dlayer.setStac(fakeStac(first))
      const painted = dlayer.setAssets([first[0]])
      await tick()
      await deps.settle('a')
      await painted
      expect(overlayLayerIds(dlayer)).toEqual(['stac-cog-a'])

      // A different item, whose only COG fails. The previous item's raster is
      // gone from the picker, so it must go from the map too.
      const second = [cogAsset('c')]
      dlayer.setStac(fakeStac(second))
      const failed = dlayer.setAssets([second[0]])
      await tick()
      await deps.settle('c', new Error('503'))
      await failed

      expect(overlayLayerIds(dlayer)).toEqual([])
      warn.mockRestore()
    })

    it('rebuilds COG layers after a style change re-adds the same assets', async () => {
      const assets = [cogAsset('a')]
      dlayer.setStac(fakeStac(assets))
      await dlayer.setAssets([assets[0]])
      expect(overlayLayerIds(dlayer)).toEqual(['stac-cog-a'])
      // Basemap/style change tears everything down then re-adds identical assets.
      dlayer.assets = assets
      await dlayer.readdAfterStyleChange()
      expect(overlayLayerIds(dlayer)).toEqual(['stac-cog-a'])
    })

    it('handles COG assets that expose only .key (no getKey)', async () => {
      const assets = [cogAssetKeyOnly('k1'), cogAssetKeyOnly('k2')]
      dlayer.setStac(fakeStac(assets))
      await dlayer.setAssets([assets[0]])
      expect(overlayLayerIds(dlayer)).toEqual(['stac-cog-k1'])
    })

    it('synthesizes a render from the first declared render for an untargeted asset', async () => {
      // A single-band derivative of an asset a render targets: the colormap is
      // the right tool for it, stretched to its own statistics.
      const asset = {
        ...cogAsset('disp'),
        'raster:bands': [{ data_type: 'uint8', statistics: { minimum: 0, maximum: 200 } }],
      }
      const renders = {
        alpha: { colormap_name: 'viridis', assets: ['other'] },
        beta: { colormap_name: 'magma', assets: ['other'] },
      }
      dlayer.setStac(fakeStac([asset], renders))
      await dlayer.setAssets([asset])
      expect(dlayer._cogList[0].render.colormap_name).toBe('viridis')
      expect(dlayer._cogList[0].render.rescale).toEqual([[0, 200]])
    })

    // The two features that landed together here pull in opposite directions:
    // one takes an asset's colours from its class hints, the other keeps a
    // multi-band scene off the colormap path entirely. Each has to survive the
    // other.
    it('keeps class hints for a mask the render order names', async () => {
      const assets = [classifiedCogAsset('mask')]
      const renders = {
        labels: { title: 'Declared labels', assets: ['mask'], colormap: { 1: [255, 0, 0, 255] } },
      }
      dlayer.setStac({
        ...fakeStac(assets, renders),
        properties: { 'portolan:render_order': ['labels'] },
      })
      await dlayer._addCogAssets([], dlayer._overlayEpoch)
      const descriptor = dlayer._cogList[0]
      // The order picks the render; the hints still overrule its colours.
      expect(descriptor.render.colormap).toEqual({ 1: [0, 158, 115, 255], 2: [213, 94, 0, 255] })
      expect(descriptor.title).toBe('Declared labels')
      expect(descriptor.legend.map(r => r.label)).toEqual(['field', 'boundary'])
    })

    it('does not divert a classified mask onto the true-colour path', async () => {
      // A one-band mask cannot trip synthesizeRgbRender, whatever else changes.
      const assets = [classifiedCogAsset('mask')]
      dlayer.setStac(fakeStac(assets))
      await dlayer.setAssets([assets[0]])
      expect(dlayer._cogList[0].render.bidx).toEqual([1])
      expect(dlayer._cogList[0].render.colormap['1']).toEqual([0, 158, 115, 255])
    })

    it('keeps a three-band scene off the class-hint and colormap paths', async () => {
      // No classes to draw hints from, and three bands means no colormap: it
      // has to reach the true-colour composite.
      const band = (min, max) => ({ data_type: 'uint16', statistics: { minimum: min, maximum: max } })
      const asset = {
        ...cogAsset('scene', { roles: ['visual'] }),
        'raster:bands': [band(10, 20), band(11, 21), band(12, 22)],
      }
      const renders = { labels: { assets: ['mask'], colormap: { 1: [255, 0, 0, 255] } } }
      dlayer.setStac(fakeStac([asset], renders))
      await dlayer.setAssets([asset])
      const descriptor = dlayer._cogList[0]
      expect(descriptor.render.bidx).toEqual([1, 2, 3])
      expect(descriptor.render.colormap).toBeUndefined()
      // A true-colour composite has no classes to list.
      expect(descriptor.legend).toEqual([])
    })

    it('synthesizes a true-colour render from three bands of statistics', async () => {
      // No render covers this asset. Drawn raw, a 16-bit chip is nearly black;
      // its own statistics already say how to stretch it.
      const stats = (min, max) => ({ data_type: 'uint16', nodata: 0, statistics: { minimum: min, maximum: max } })
      const asset = {
        ...cogAsset('scene'),
        'raster:bands': [stats(1076, 3633), stats(1077, 3400), stats(1050, 3295), stats(1, 9)],
      }
      dlayer.setStac(fakeStac([asset], { alpha: { colormap_name: 'viridis', assets: ['other'] } }))
      await dlayer.setAssets([asset])
      const render = dlayer._cogList[0].render
      expect(render.bidx).toEqual([1, 2, 3])
      expect(render.rescale).toEqual([[1076, 3633], [1077, 3400], [1050, 3295]])
      expect(render.nodata).toEqual([0])
    })

    it('does not synthesize a true-colour render without usable statistics', async () => {
      const asset = {
        ...cogAsset('scene'),
        'raster:bands': [{ data_type: 'uint8' }, { data_type: 'uint8' }, { data_type: 'uint8' }],
      }
      dlayer.setStac(fakeStac([asset], { alpha: { colormap_name: 'viridis', assets: ['other'] } }))
      await dlayer.setAssets([asset])
      expect(dlayer._cogList[0].render).toBeNull()
    })

    it('lets a render that names the asset beat the synthesized true-colour one', async () => {
      const asset = {
        ...cogAsset('scene'),
        'raster:bands': [1, 2, 3].map(() => ({ statistics: { minimum: 0, maximum: 10 } })),
      }
      const renders = { rgb: { title: 'Publisher stretch', assets: ['scene'], bidx: [1, 2, 3] } }
      dlayer.setStac(fakeStac([asset], renders))
      await dlayer.setAssets([asset])
      expect(dlayer._cogList[0].title).toBe('Publisher stretch')
      expect(dlayer._cogList[0].render.rescale).toBeUndefined()
    })

    it('does not inherit a render for an asset with no band metadata', async () => {
      // Nothing says how many bands it holds, and there are no statistics to
      // stretch to. A colormap here is a guess that paints an RGB scene in
      // false colour; deck.gl's default path draws it as it is instead.
      const assets = [cogAsset('unknown', { roles: ['source-scene'] })]
      dlayer.setStac(fakeStac(assets, { alpha: { colormap_name: 'viridis', assets: ['other'] } }))
      await dlayer.setAssets([assets[0]])
      expect(dlayer._cogList[0].render).toBeNull()
    })

    it('stretches the synthesized rescale to raster:bands statistics', async () => {
      // A STAC 1.1 item that still uses raster extension 1.x publishes
      // `raster:bands`, which neither stac-migrate (it only folds the field for
      // pre-1.1 documents) nor stac-js reads. Reading only `bands` left the
      // rescale at [0, 255], and a uint16 scene drew as one flat block of the
      // ramp's top colour.
      const asset = {
        ...cogAsset('scene16'),
        'raster:bands': [{ data_type: 'uint16', nodata: 0, statistics: { minimum: 1067, maximum: 7045 } }],
      }
      dlayer.setStac(fakeStac([asset], { alpha: { colormap_name: 'viridis', assets: ['other'] } }))
      await dlayer.setAssets([asset])
      expect(dlayer._cogList[0].render.rescale).toEqual([[1067, 7045]])
      expect(dlayer._cogList[0].render.nodata).toContain(0)
    })

    it('still prefers bands over raster:bands where both are present', async () => {
      const asset = {
        ...cogAsset('both'),
        bands: [{ data_type: 'uint16', statistics: { minimum: 10, maximum: 20 } }],
        'raster:bands': [{ data_type: 'uint16', statistics: { minimum: 500, maximum: 900 } }],
      }
      dlayer.setStac(fakeStac([asset], { alpha: { colormap_name: 'viridis', assets: ['other'] } }))
      await dlayer.setAssets([asset])
      expect(dlayer._cogList[0].render.rescale).toEqual([[10, 20]])
    })

    it('leaves a bandless visual-role asset unrendered instead of ramping it', async () => {
      // An RGB scene inheriting the item's first render draws as false colour;
      // with no render deck.gl's default GPU path draws its bands as they are.
      const assets = [cogAsset('scene', { roles: ['visual'] })]
      dlayer.setStac(fakeStac(assets, { alpha: { colormap_name: 'viridis', assets: ['mask'] } }))
      await dlayer.setAssets([assets[0]])
      expect(dlayer._cogList[0].render).toBeNull()
    })

    it('leaves a three-band uint8 asset unrendered even without the visual role', async () => {
      const asset = {
        ...cogAsset('rgb'),
        'raster:bands': [
          { data_type: 'uint8' }, { data_type: 'uint8' }, { data_type: 'uint8' },
        ],
      }
      dlayer.setStac(fakeStac([asset], { alpha: { colormap_name: 'viridis', assets: ['mask'] } }))
      await dlayer.setAssets([asset])
      expect(dlayer._cogList[0].render).toBeNull()
    })

    it('applies a render that names the visual asset outright', async () => {
      const assets = [cogAsset('scene', { roles: ['visual'] })]
      const renders = { rgb: { title: 'True colour', assets: ['scene'], colormap_name: 'magma' } }
      dlayer.setStac(fakeStac(assets, renders))
      await dlayer.setAssets([assets[0]])
      expect(dlayer._cogList[0].render.colormap_name).toBe('magma')
      expect(dlayer._cogList[0].title).toBe('True colour')
    })

    it('draws portolan:render_order in the declared order, last on top', async () => {
      const assets = [cogAsset('mask'), cogAsset('scene', { roles: ['visual'] })]
      dlayer.setStac({
        ...fakeStac(assets, {
          rgb: { assets: ['scene'], bidx: [1, 2, 3] },
          labels: { assets: ['mask'], colormap_name: 'viridis' },
        }),
        properties: { 'portolan:render_order': ['rgb', 'labels'] },
      })
      await dlayer._addCogAssets([], dlayer._overlayEpoch)
      expect(overlayLayerIds(dlayer)).toEqual(['stac-cog-scene', 'stac-cog-mask'])
    })

    it('colours a categorical asset from its own class hints when no render exists', async () => {
      const assets = [classifiedCogAsset('mask', { title: '3-class semantic mask' })]
      dlayer.setStac(fakeStac(assets))
      await dlayer.setAssets([assets[0]])
      const descriptor = dlayer._cogList[0]
      expect(descriptor.render.colormap).toEqual({ 1: [0, 158, 115, 255], 2: [213, 94, 0, 255] })
      expect(descriptor.title).toBe('3-class semantic mask')
    })

    it('prefers the class hints over the colormap of a render that targets the asset', async () => {
      const assets = [classifiedCogAsset('mask')]
      const renders = {
        labels: {
          title: '3-class labels',
          assets: ['mask'],
          colormap: { 1: [255, 0, 0, 255], 2: [0, 0, 255, 255] },
          nodata: [9],
        },
      }
      dlayer.setStac(fakeStac(assets, renders))
      await dlayer.setAssets([assets[0]])
      const descriptor = dlayer._cogList[0]
      // Hints win for the colours; the render still supplies title and nodata.
      expect(descriptor.render.colormap).toEqual({ 1: [0, 158, 115, 255], 2: [213, 94, 0, 255] })
      expect(descriptor.render.nodata).toEqual([0, 9])
      expect(descriptor.title).toBe('3-class labels')
    })

    it('takes a scalar nodata from the targeting render', async () => {
      const assets = [classifiedCogAsset('mask')]
      const renders = { labels: { assets: ['mask'], nodata: 9 } }
      dlayer.setStac(fakeStac(assets, renders))
      await dlayer.setAssets([assets[0]])
      expect(dlayer._cogList[0].render.nodata).toEqual([0, 9])
    })

    it('keeps the class hints over a render that targets another asset', async () => {
      const assets = [classifiedCogAsset('mask')]
      const renders = { other: { title: 'Elevation', assets: ['dem'], colormap_name: 'viridis' } }
      dlayer.setStac(fakeStac(assets, renders))
      await dlayer.setAssets([assets[0]])
      const descriptor = dlayer._cogList[0]
      expect(descriptor.render.colormap).toEqual({ 1: [0, 158, 115, 255], 2: [213, 94, 0, 255] })
      expect(descriptor.render.colormap_name).toBeUndefined()
    })

    it('hands an asset with one unreadable hint back to its render', async () => {
      // Colouring the readable classes alone left the mask mostly transparent
      // and threw away the colormap that could have drawn it.
      const assets = [cogAsset('mask', {
        bands: [{ 'classification:classes': [
          { value: 1, name: 'field', color_hint: '#009E73' },
          { value: 2, name: 'boundary', color_hint: 'D55E00' },
        ] }],
      })]
      const renders = { labels: { assets: ['mask'], colormap: { 1: [255, 0, 0, 255] } } }
      dlayer.setStac(fakeStac(assets, renders))
      await dlayer.setAssets([assets[0]])
      expect(dlayer._cogList[0].render.colormap).toEqual({ 1: [255, 0, 0, 255] })
    })

    it('falls back to a targeting render for an asset with no class hints', async () => {
      const assets = [cogAsset('mask')]
      const renders = {
        labels: { title: '3-class labels', assets: ['mask'], colormap: { 1: [255, 0, 0, 255] } },
      }
      dlayer.setStac(fakeStac(assets, renders))
      await dlayer.setAssets([assets[0]])
      expect(dlayer._cogList[0].render.colormap).toEqual({ 1: [255, 0, 0, 255] })
      expect(dlayer._cogList[0].title).toBe('3-class labels')
    })

    it('names the legend rows from the classes when a render supplies the colours', async () => {
      // The class names sit on the asset whether or not they carry hints, so the
      // picker should read them on every precedence branch.
      const assets = [cogAsset('mask', {
        bands: [{ 'classification:classes': [
          { value: 1, name: 'field' },
          { value: 2, name: 'boundary' },
        ] }],
      })]
      const renders = {
        labels: { assets: ['mask'], colormap: { 1: [255, 0, 0, 255], 2: [0, 0, 255, 255] } },
      }
      dlayer.setStac(fakeStac(assets, renders))
      await dlayer.setAssets([assets[0]])
      const overlay = dlayer.getAssetOverlays().find(o => o.id === 'mask')
      expect(overlay.legend.map(r => r.label)).toEqual(['field', 'boundary'])
    })

    it('lists the class names as a legend in the layer picker', async () => {
      const assets = [classifiedCogAsset('mask')]
      dlayer.setStac(fakeStac(assets))
      await dlayer.setAssets([assets[0]])
      const overlay = dlayer.getAssetOverlays().find(o => o.id === 'mask')
      expect(overlay.legend).toEqual([
        { color: 'rgb(0, 158, 115)', label: 'field' },
        { color: 'rgb(213, 94, 0)', label: 'boundary' },
      ])
    })

    it('gives a continuous-ramp COG no legend rows', async () => {
      const assets = [cogAsset('dem')]
      dlayer.setStac(fakeStac(assets, { h: { colormap_name: 'viridis', assets: ['dem'] } }))
      await dlayer.setAssets([assets[0]])
      expect(dlayer.getAssetOverlays().find(o => o.id === 'dem').legend).toEqual([])
    })

    it('a stale COG sync cannot repoint the overlay after a newer setAssets', async () => {
      // Race from todo 008 (deck path): call A suspends inside _loadDeckDeps;
      // call B tears A down and renders COG 'b'. A's continuation captured its
      // own visible list before the await — without the epoch check it would
      // setProps B's overlay back to 'a' and re-cache A's stale layer.
      let release
      let reached
      const depsStarted = new Promise(resolve => { reached = resolve })
      const gate = new Promise(resolve => { release = resolve })
      const loadDeps = fakeDeckDeps()
      let depsCalls = 0
      dlayer._loadDeckDeps = async () => {
        depsCalls++
        if (depsCalls === 1) {
          reached()
          await gate
        }
        return loadDeps()
      }
      const assets = ['a', 'b'].map(k => cogAsset(k))
      dlayer.setStac(fakeStac(assets))

      const first = dlayer.setAssets([assets[0]])
      await depsStarted // first run is now suspended loading the deck backend
      const second = dlayer.setAssets([assets[1]])
      await second
      release()
      await first

      expect(overlayLayerIds(dlayer)).toEqual(['stac-cog-b'])
      expect(dmap.controls).toHaveLength(1)
      expect([...dlayer._cogLayerCache.keys()]).toEqual(['b'])
    })
  })

  // Exercises the GeoParquet fallback (_addParquetAssets) by injecting a
  // parquet backend test double via the `_loadParquetDeps` seam — no network
  // and no hyparquet involvement.
  describe('GeoParquet fallback', () => {
    const FEATURE_COLLECTION = {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
        properties: { name: 'park' },
      }],
    }

    function parquetAsset(extra = {}) {
      return {
        href: 'https://example.com/data.parquet',
        type: 'application/vnd.apache.parquet',
        roles: ['data'],
        title: 'Test parquet',
        ...extra,
      }
    }

    function injectParquetDeps(l, impl) {
      const calls = []
      // depsLoads counts _loadParquetDeps invocations: in production each one
      // downloads the lazy hyparquet chunk, so the declared-metadata gates
      // must reject without ever incrementing it.
      const depsLoads = { count: 0 }
      // The loader options of each call, so tests can assert which attribute
      // columns the layer asked for (see setStyleFields).
      const opts = []
      l._loadParquetDeps = async () => {
        depsLoads.count++
        return {
          loadGeoJsonFromParquet: async (url, options = {}) => {
            calls.push(url)
            opts.push(options)
            return impl(url)
          },
        }
      }
      calls.depsLoads = depsLoads
      calls.opts = opts
      return calls
    }

    // `notices` records every onVectorNotice call, including the `null`
    // clear that setAssets fires at the start of every real run — so tests
    // assert the full lifecycle, not just the set half. `lastNotice()` mirrors
    // what MapView would currently display.
    let notices
    const lastNotice = () => notices[notices.length - 1]

    beforeEach(() => {
      notices = []
      layer = new StacMapLayer(map, { onVectorNotice: n => notices.push(n) })
    })

    it('renders a parquet asset as a geojson source with default layers', async () => {
      injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      await layer.setAssets([parquetAsset()])

      expect(map.sources.get('stac-parquet-0')).toEqual({ type: 'geojson', data: FEATURE_COLLECTION })
      const layerIds = layer._overlayLayerIds
      expect(layerIds).toHaveLength(3)
      for (const id of layerIds) {
        expect(map.layers.get(id)['source-layer']).toBeUndefined()
        expect(map.layers.get(id).source).toBe('stac-parquet-0')
      }
      expect(failureNotices(notices)).toEqual([null])
    })

    it('lists the rendered parquet in the layer picker as a maplibre overlay', async () => {
      injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      await layer.setAssets([parquetAsset()])

      const overlays = layer.getAssetOverlays()
      expect(overlays).toHaveLength(1)
      expect(overlays[0]).toMatchObject({ id: 'stac-parquet-0', title: 'Test parquet', type: 'maplibre', visible: true })
    })

    it('renders only the first passing asset when several parquet assets exist', async () => {
      // First-passing-asset-wins cap: the data-role sort ranks the candidates
      // and the first one through the gates renders; the rest are never
      // downloaded (bounds the multi-asset worst case to one full download).
      const calls = injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      await layer.setAssets([
        parquetAsset({ href: 'https://example.com/no-role.parquet', roles: [] }),
        parquetAsset({ href: 'https://example.com/data-role.parquet' }),
      ])

      // The data-role asset ranks first and wins; the other is not fetched.
      expect([...calls]).toEqual(['https://example.com/data-role.parquet'])
      expect(map.sources.has('stac-parquet-0')).toBe(true)
      expect(map.sources.has('stac-parquet-1')).toBe(false)
      expect(layer._overlayAssetMeta).toHaveLength(1)
    })

    it('falls through to the next asset when the best-ranked one fails', async () => {
      const calls = injectParquetDeps(layer, (url) => {
        if (url.includes('broken')) { throw new Error('boom') }
        return { exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await layer.setAssets([
          parquetAsset({ href: 'https://example.com/broken.parquet' }),
          parquetAsset({ href: 'https://example.com/ok.parquet' }),
        ])
      } finally {
        warn.mockRestore()
      }

      expect([...calls]).toEqual(['https://example.com/broken.parquet', 'https://example.com/ok.parquet'])
      expect(map.sources.has('stac-parquet-1')).toBe(true)
      // A later success suppresses the earlier failure's notice.
      expect(failureNotice(lastNotice())).toBeNull()
    })

    it('refuses non-http(s) parquet hrefs without fetching', async () => {
      const calls = injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await layer.setAssets([parquetAsset({ href: 'data:application/octet-stream;base64,AAAA' })])
      } finally {
        warn.mockRestore()
      }

      expect(calls).toHaveLength(0)
      expect(calls.depsLoads.count).toBe(0)
      expect(map.sources.has('stac-parquet-0')).toBe(false)
      expect(notices).toEqual([null, { format: 'geoparquet', reason: 'error' }])
    })

    // Portolan v0.3 (PORTO-CORE-023): a catalog may list the s3:// store as
    // the asset's href and the browser-readable URL as an alternate. The
    // alternate is what the map downloads.
    it('renders an s3 parquet asset through its https alternate', async () => {
      const calls = injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      await layer.setAssets([parquetAsset({
        href: 's3://example-bucket/data.parquet',
        getAbsoluteUrl: () => 's3://example-bucket/data.parquet',
        alternate: { https: { href: 'https://example.com/data.parquet' } },
      })])

      expect([...calls]).toEqual(['https://example.com/data.parquet'])
      expect(map.sources.has('stac-parquet-0')).toBe(true)
      expect(failureNotices(notices)).toEqual([null])
    })

    it('refuses an s3 parquet asset that offers no http(s) alternate', async () => {
      const calls = injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await layer.setAssets([parquetAsset({
          href: 's3://example-bucket/data.parquet',
          getAbsoluteUrl: () => 's3://example-bucket/data.parquet',
          alternate: { s3: { href: 's3://example-bucket/data.parquet' } },
        })])
      } finally {
        warn.mockRestore()
      }

      expect(calls).toHaveLength(0)
      expect(calls.depsLoads.count).toBe(0)
      expect(map.sources.has('stac-parquet-0')).toBe(false)
      expect(notices).toEqual([null, { format: 'geoparquet', reason: 'error' }])
    })

    it('never touches parquet when a tile asset is present', async () => {
      const calls = injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      await layer.setAssets([xyzVectorAsset(), parquetAsset()])

      expect(calls).toHaveLength(0)
      expect(map.sources.has('stac-tile-0')).toBe(true)
      expect(map.sources.has('stac-parquet-0')).toBe(false)
    })

    it('skips loading entirely when STAC metadata declares too many features', async () => {
      const calls = injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      await layer.setAssets([parquetAsset({ 'geoparquet:feature_count': 20000 })])

      expect(calls).toHaveLength(0)
      expect(calls.depsLoads.count).toBe(0)
      expect(map.sources.has('stac-parquet-0')).toBe(false)
      expect(notices).toEqual([null, { format: 'geoparquet', reason: 'tooLarge', totalRows: 20000, max: 10000 }])
    })

    it('skips loading when the declared file size is over the byte guard', async () => {
      const declared = 200 * 1024 * 1024
      const calls = injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      await layer.setAssets([parquetAsset({ 'file:size': declared })])

      expect(calls).toHaveLength(0)
      expect(calls.depsLoads.count).toBe(0)
      expect(notices).toEqual([null, { format: 'geoparquet', reason: 'tooBig', byteLength: declared, maxBytes: 50 * 1024 * 1024 }])
    })

    // The guard refuses a read of the whole file. A working set is not that
    // read: the preview has the rows in hand, so the map draws them and asks
    // the loader for nothing.
    it('draws the working set of a file the byte guard keeps off the map', async () => {
      const calls = injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      await layer.setAssets([parquetAsset({ 'file:size': 200 * 1024 * 1024 })])
      expect(calls).toHaveLength(0)

      await layer.setQueryRows('parquet', {
        url: 'https://example.com/data.parquet',
        generation: 1,
        featureCollection: FEATURE_COLLECTION,
        conditions: [{ column: 'id', kind: 'number', op: 'gt', value: '1' }],
      })

      expect(calls).toHaveLength(0)
      expect(map.sources.get('stac-parquet-0')).toEqual({ type: 'geojson', data: FEATURE_COLLECTION })
    })

    it('notifies when the parquet footer row count exceeds the cap', async () => {
      injectParquetDeps(layer, () => ({ exceeded: true, reason: 'tooLarge', totalRows: 123456 }))
      await layer.setAssets([parquetAsset()])

      expect(map.sources.has('stac-parquet-0')).toBe(false)
      expect(notices).toEqual([null, { format: 'geoparquet', reason: 'tooLarge', totalRows: 123456, max: 10000 }])
    })

    it('notifies with tooBig when the loader rejects on actual byte length', async () => {
      const byteLength = 90 * 1024 * 1024
      injectParquetDeps(layer, () => ({ exceeded: true, reason: 'tooBig', byteLength }))
      await layer.setAssets([parquetAsset()])

      expect(map.sources.has('stac-parquet-0')).toBe(false)
      expect(notices).toEqual([null, { format: 'geoparquet', reason: 'tooBig', byteLength, maxBytes: 50 * 1024 * 1024 }])
    })

    it('notifies with an error and does not crash when loading fails', async () => {
      injectParquetDeps(layer, () => { throw new Error('boom') })
      await expect(layer.setAssets([parquetAsset()])).resolves.not.toThrow()

      expect(map.sources.has('stac-parquet-0')).toBe(false)
      expect(notices).toEqual([null, { format: 'geoparquet', reason: 'error' }])
    })

    it('renders the survivors and warns when reprojection dropped some features', async () => {
      injectParquetDeps(layer, () => ({
        exceeded: false,
        featureCollection: FEATURE_COLLECTION,
        totalRows: 4,
        reprojectedFrom: 'EPSG:28992',
        droppedFeatures: 3,
      }))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await layer.setAssets([parquetAsset()])
        // Asserted before mockRestore(), which clears the recorded calls.
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Dropped 3 feature\(s\).*EPSG:28992/))
      } finally {
        warn.mockRestore()
      }
      // Partial data still renders — and without an error banner over it.
      expect(map.sources.has('stac-parquet-0')).toBe(true)
      expect(failureNotices(notices)).toEqual([null])
    })

    it('reports an error instead of an empty map when nothing survived reprojection', async () => {
      injectParquetDeps(layer, () => ({
        exceeded: false,
        featureCollection: { type: 'FeatureCollection', features: [] },
        totalRows: 3,
        reprojectedFrom: 'EPSG:28992',
        droppedFeatures: 3,
      }))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await layer.setAssets([parquetAsset()])
      } finally {
        warn.mockRestore()
      }

      expect(map.sources.has('stac-parquet-0')).toBe(false)
      // Not `error`: the file downloaded and parsed fine, so the notice has to
      // say the coordinates could not be placed rather than blame the load.
      expect(notices).toEqual([
        null,
        { format: 'geoparquet', reason: 'reprojection', crs: 'EPSG:28992' },
      ])
    })

    it('warns about dropped features once, not again on every basemap switch', async () => {
      injectParquetDeps(layer, () => ({
        exceeded: false,
        featureCollection: FEATURE_COLLECTION,
        totalRows: 4,
        reprojectedFrom: 'EPSG:28992',
        droppedFeatures: 3,
      }))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await layer.setAssets([parquetAsset()])
        await layer.readdAfterStyleChange()
        await layer.readdAfterStyleChange()
        const dropWarns = warn.mock.calls.filter(([msg]) => typeof msg === 'string' && msg.includes('Dropped 3 feature(s)'))
        expect(dropWarns).toHaveLength(1)
      } finally {
        warn.mockRestore()
      }
    })

    it('does not warn when nothing was dropped', async () => {
      injectParquetDeps(layer, () => ({
        exceeded: false,
        featureCollection: FEATURE_COLLECTION,
        totalRows: 1,
        reprojectedFrom: 'EPSG:28992',
        droppedFeatures: 0,
      }))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await layer.setAssets([parquetAsset()])
        const dropWarns = warn.mock.calls.filter(([msg]) => typeof msg === 'string' && msg.includes('Dropped'))
        expect(dropWarns).toHaveLength(0)
      } finally {
        warn.mockRestore()
      }
    })

    // A style's `step`/`interpolate` over an attribute the file doesn't carry
    // paints solid black with no error anywhere. The read knows exactly which
    // columns it failed to deliver, so it has to say so.
    it('names the style attributes the file could not provide', async () => {
      injectParquetDeps(layer, () => ({
        exceeded: false,
        featureCollection: FEATURE_COLLECTION,
        totalRows: 1,
        missingFields: ['bevolking', 'naam'],
      }))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await layer.setAssets([parquetAsset()])
        // Once per read: a basemap switch re-runs against the cache and must
        // not repeat it.
        await layer.readdAfterStyleChange()
        const missing = warn.mock.calls.filter(([m]) => typeof m === 'string' && m.includes('style attribute'))
        expect(missing).toHaveLength(1)
        expect(missing[0][0]).toContain('bevolking, naam')
      } finally {
        warn.mockRestore()
      }
      expect(map.sources.has('stac-parquet-0')).toBe(true)
    })

    it('says nothing when the file provided every attribute the styles wanted', async () => {
      injectParquetDeps(layer, () => ({
        exceeded: false,
        featureCollection: FEATURE_COLLECTION,
        totalRows: 1,
        missingFields: [],
      }))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await layer.setAssets([parquetAsset()])
        expect(warn.mock.calls.filter(([m]) => typeof m === 'string' && m.includes('style attribute'))).toHaveLength(0)
      } finally {
        warn.mockRestore()
      }
    })

    it('survives a basemap change without duplicating the source', async () => {
      injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      await layer.setAssets([parquetAsset()])
      const before = layer._overlayLayerIds.length

      await expect(layer.readdAfterStyleChange()).resolves.not.toThrow()

      const parquetSources = [...map.sources.keys()].filter(id => id.startsWith('stac-parquet-'))
      expect(parquetSources).toEqual(['stac-parquet-0'])
      expect(layer._overlayLayerIds.length).toBe(before)
    })

    it('re-renders from the instance cache instead of re-downloading on a basemap switch', async () => {
      // readdAfterStyleChange clears the setAssets signature so the asset set
      // is rebuilt — but the rebuild must come from the instance result
      // cache, not a second full download/decode of the file.
      const calls = injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      await layer.setAssets([parquetAsset()])
      await layer.readdAfterStyleChange()

      expect(calls).toHaveLength(1)
      expect(calls.depsLoads.count).toBe(1)
      expect(map.sources.get('stac-parquet-0')).toEqual({ type: 'geojson', data: FEATURE_COLLECTION })
      expect(layer._overlayLayerIds).toHaveLength(3)
    })

    it('joins the in-flight download when a basemap switch supersedes it mid-read', async () => {
      // The teardown used to abort unconditionally, and errors are never
      // cached — so switching basemap at 90% of a 40MB file threw the bytes
      // away and restarted from zero. The successor wants the identical key.
      let release
      let reached
      const started = new Promise(resolve => { reached = resolve })
      const gate = new Promise(resolve => { release = resolve })
      const signals = []
      let loads = 0
      layer._loadParquetDeps = async () => ({
        loadGeoJsonFromParquet: async (url, { signal } = {}) => {
          loads++
          signals.push(signal)
          reached()
          await gate
          return { exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }
        },
      })

      const first = layer.setAssets([parquetAsset()])
      await started
      const second = layer.readdAfterStyleChange()
      release()
      await Promise.all([first, second])

      expect(loads).toBe(1)
      expect(signals[0].aborted).toBe(false)
      expect(map.sources.get('stac-parquet-0')).toEqual({ type: 'geojson', data: FEATURE_COLLECTION })
      expect(layer._overlayLayerIds).toHaveLength(3)
    })

    it('reads the file once when two setAssets calls race before either read starts', async () => {
      // The in-flight lookup and the read that follows a miss used to be
      // separated by `await this._loadParquetDeps()`. Two calls in the same
      // tick — autoLoadVisualAssets and the `assets` watcher both fire on load
      // — therefore both missed and both read the same file. Overlapping reads
      // corrupt each other inside hyparquet, and the loser's featureless
      // result is what gets cached. Unlike the test above, neither call waits
      // for the other to reach the reader: that wait is what hid the gap.
      let loads = 0
      layer._loadParquetDeps = async () => ({
        loadGeoJsonFromParquet: async () => {
          loads++
          return { exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }
        },
      })

      await Promise.all([layer.setAssets([parquetAsset()]), layer.setAssets([parquetAsset()])])

      expect(loads).toBe(1)
      expect(map.sources.get('stac-parquet-0')).toEqual({ type: 'geojson', data: FEATURE_COLLECTION })
    })

    it('aborts an in-flight download when the layer is removed', async () => {
      // Nothing will ever read those bytes now, so keeping the fetch alive is
      // pure waste — the one case where aborting is still right.
      let reached
      const started = new Promise(resolve => { reached = resolve })
      const signals = []
      layer._loadParquetDeps = async () => ({
        loadGeoJsonFromParquet: (url, { signal } = {}) => new Promise((resolve, reject) => {
          signals.push(signal)
          reached()
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }),
      })

      const pending = layer.setAssets([parquetAsset()])
      await started
      layer.remove()
      await pending

      expect(signals[0].aborted).toBe(true)
      expect(layer._parquetInflight.size).toBe(0)
    })

    it('bounds the decoded-result cache so field changes cannot accumulate copies', async () => {
      const calls = injectParquetDeps(layer, () => (
        { exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }
      ))

      for (const fields of [['a'], ['b'], ['c'], ['d']]) {
        layer.setStyleFields(fields)
        await layer.setAssets([parquetAsset()])
      }

      expect(calls).toHaveLength(4)
      expect(layer._parquetResultCache.size).toBe(3)
      // The oldest field set was evicted; the three most recent survive.
      expect([...layer._parquetResultCache.keys()].map(k => k.split('\n')[1]))
        .toEqual(['b', 'c', 'd'])
    })

    it('caches over-cap results per URL and re-emits the notice without re-downloading', async () => {
      // Over-cap is deterministic for a given URL, so it is cached too. A
      // repeat run (no signature guard: the failed run never recorded one)
      // hits the cache and still surfaces the notice.
      const calls = injectParquetDeps(layer, () => ({ exceeded: true, reason: 'tooLarge', totalRows: 123456 }))
      await layer.setAssets([parquetAsset()])
      await layer.setAssets([parquetAsset()])

      expect(calls).toHaveLength(1)
      expect(map.sources.has('stac-parquet-0')).toBe(false)
      expect(lastNotice()).toEqual({ format: 'geoparquet', reason: 'tooLarge', totalRows: 123456, max: 10000 })
    })

    it('aborts the in-flight download when a newer setAssets supersedes it, without an error notice', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        let reached
        const loadStarted = new Promise(resolve => { reached = resolve })
        const signals = []
        layer._loadParquetDeps = async () => ({
          loadGeoJsonFromParquet: (url, { signal } = {}) => new Promise((resolve, reject) => {
            signals.push(signal)
            if (url.includes('slow')) {
              reached()
              // Simulate fetch: reject with AbortError when the signal fires.
              signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
              return
            }
            resolve({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 })
          }),
        })

        const first = layer.setAssets([parquetAsset({ href: 'https://example.com/slow.parquet' })])
        await loadStarted // call A is suspended inside its download
        const second = layer.setAssets([parquetAsset({ href: 'https://example.com/fast.parquet' })])
        await Promise.all([first, second])

        // The teardown in the second call aborted the first call's download.
        expect(signals[0].aborted).toBe(true)
        // The aborted run bails silently — no error notice, no console.warn —
        // and the newer run's source is on the map.
        expect(notices.filter(n => n?.reason === 'error')).toHaveLength(0)
        expect(warn).not.toHaveBeenCalled()
        expect(map.sources.has('stac-parquet-0')).toBe(true)
      } finally {
        warn.mockRestore()
      }
    })

    it('does not duplicate meta/layers when two setAssets calls race across the load', async () => {
      // Two calls with different asset hrefs both pass the signature guard;
      // the slow first load must not add its results on top of the second's.
      let release
      const gate = new Promise(resolve => { release = resolve })
      layer._loadParquetDeps = async () => ({
        loadGeoJsonFromParquet: async (url) => {
          if (url.includes('slow')) { await gate }
          return { exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }
        },
      })

      const first = layer.setAssets([parquetAsset({ href: 'https://example.com/slow.parquet' })])
      const second = layer.setAssets([parquetAsset({ href: 'https://example.com/fast.parquet' })])
      await second
      release()
      await first

      expect(layer._overlayAssetMeta).toHaveLength(1)
      expect(layer._overlayLayerIds).toHaveLength(3)
    })

    it('a superseded run never reaches the COG stage after its parquet load resolves', async () => {
      // Race from todo 002: autoload starts a slow parquet download (call A);
      // the user picks a COG (call B). A's parquet stage bails on the stale
      // epoch — the setAssets tail must bail too, or A rebuilds the COG list
      // from its stale asset set and silently reverts B's selection back to
      // the default COG.
      const dmap = createDeckCapableMap()
      const dlayer = new StacMapLayer(dmap)
      dlayer._loadDeckDeps = fakeDeckDeps()

      let release
      let reached
      const loadStarted = new Promise(resolve => { reached = resolve })
      const gate = new Promise(resolve => { release = resolve })
      dlayer._loadParquetDeps = async () => ({
        loadGeoJsonFromParquet: async () => {
          reached()
          await gate
          return { exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }
        },
      })

      const parquet = parquetAsset()
      const cogs = ['a', 'b'].map(k => cogAsset(k))
      dlayer.setStac(fakeStac([parquet, ...cogs]))

      const first = dlayer.setAssets([parquet])
      await loadStarted // call A is now suspended inside the parquet download
      const second = dlayer.setAssets([cogs[1]]) // the user picks COG 'b'
      await second
      release()
      await first

      // The newer call's selection survives — not the default pick ('a') that
      // A's stale tail would have rebuilt from its parquet-only asset list.
      expect(dlayer._cogList.filter(d => d.visible).map(d => d.id)).toEqual(['b'])
      expect(overlayLayerIds(dlayer)).toEqual(['stac-cog-b'])
      // And A's parquet result was not grafted onto B's state either.
      expect(dlayer._overlayAssetMeta).toHaveLength(0)
    })

    it('retries an identical asset set after a failed load instead of no-oping', async () => {
      // A transient failure (e.g. a 503 on the download) must not cache the
      // asset signature as success — the next identical call has to retry.
      let fail = true
      const calls = injectParquetDeps(layer, () => {
        if (fail) { throw new Error('503') }
        return { exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }
      })

      await layer.setAssets([parquetAsset()])
      expect(map.sources.has('stac-parquet-0')).toBe(false)
      expect(notices).toEqual([null, { format: 'geoparquet', reason: 'error' }])

      fail = false
      await layer.setAssets([parquetAsset()])
      expect(calls).toHaveLength(2)
      expect(map.sources.has('stac-parquet-0')).toBe(true)
      // The retry is a new run: its clear-at-start removes the prior error
      // notice, and the successful load never re-emits one.
      expect(failureNotice(lastNotice())).toBeNull()
    })

    it('still no-ops an identical repeat call after a successful load', async () => {
      const calls = injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))

      await layer.setAssets([parquetAsset()])
      await layer.setAssets([parquetAsset()])

      expect(calls).toHaveLength(1)
      expect(layer._overlayLayerIds).toHaveLength(3)
    })

    it('autoLoadVisualAssets falls back to parquet only when no tile asset exists', async () => {
      injectParquetDeps(layer, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      layer.setStac(fakeStac([parquetAsset()]))
      await layer.autoLoadVisualAssets(layer.stac)
      expect(map.sources.has('stac-parquet-0')).toBe(true)

      const map2 = createFakeMap()
      const layer2 = new StacMapLayer(map2)
      const calls = injectParquetDeps(layer2, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
      layer2.setStac(fakeStac([xyzVectorAsset(), parquetAsset()]))
      await layer2.autoLoadVisualAssets(layer2.stac)
      expect(calls).toHaveLength(0)
      expect(map2.sources.has('stac-tile-0')).toBe(true)
    })

    it('clears a prior notice when a later run renders tiles', async () => {
      // Repro from todo 003: parquet over cap shows a banner, then the user
      // selects a tile asset — the banner must not outlive the parquet state.
      injectParquetDeps(layer, () => ({ exceeded: true, reason: 'tooLarge', totalRows: 123456 }))
      await layer.setAssets([parquetAsset()])
      expect(lastNotice()).toEqual({ format: 'geoparquet', reason: 'tooLarge', totalRows: 123456, max: 10000 })

      await layer.setAssets([xyzVectorAsset()])

      expect(map.sources.has('stac-tile-0')).toBe(true)
      expect(failureNotice(lastNotice())).toBeNull()
    })

    it('a stale run cannot set a notice over a newer successful run', async () => {
      // Call A suspends inside the parquet download and eventually fails;
      // call B supersedes it and renders. A's failure notice must not fire on
      // the stale epoch, and each run's clear-at-start happens synchronously
      // (current-epoch by construction), so B's state is left untouched.
      let release
      let reached
      const loadStarted = new Promise(resolve => { reached = resolve })
      const gate = new Promise(resolve => { release = resolve })
      layer._loadParquetDeps = async () => ({
        loadGeoJsonFromParquet: async (url) => {
          if (url.includes('slow')) {
            reached()
            await gate
            throw new Error('503 after supersession')
          }
          return { exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }
        },
      })

      const first = layer.setAssets([parquetAsset({ href: 'https://example.com/slow.parquet' })])
      await loadStarted // call A is suspended inside its parquet download
      const second = layer.setAssets([parquetAsset({ href: 'https://example.com/fast.parquet' })])
      await second
      release()
      await first

      // One synchronous clear per run, and no error notice from stale A.
      expect(failureNotices(notices)).toEqual([null, null])
      expect(map.sources.has('stac-parquet-0')).toBe(true)
    })

    describe('applyGlStyle with a parquet-backed geojson source', () => {
      // A Portolan style as published: authored against the collection's
      // PMTiles asset, with a `source-layer` naming a layer inside the tiles
      // and a paint expression reading a feature attribute.
      const pmtilesStyle = () => ({
        version: 8,
        sources: { data: { type: 'vector', url: 'pmtiles://https://example.com/tiles.pmtiles' } },
        layers: [{
          id: 'styled-fill',
          type: 'fill',
          source: 'data',
          'source-layer': 'parks',
          paint: { 'fill-color': ['match', ['get', 'name'], 'park', '#0f0', '#f00'] },
        }],
      })

      const loadedParquet = async (l = layer) => {
        const calls = injectParquetDeps(l, () => ({ exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }))
        await l.setAssets([parquetAsset()])
        return calls
      }

      it('binds the style to the geojson source with source-layer stripped', async () => {
        await loadedParquet()
        expect(layer._overlayLayerIds).toHaveLength(3)

        layer.applyGlStyle(pmtilesStyle())

        // The style's own layer replaces the three default layers.
        expect(layer._overlayLayerIds).toEqual(['styled-fill'])
        const styled = map.layers.get('styled-fill')
        expect(styled.source).toBe('stac-parquet-0')
        // MapLibre rejects `source-layer` on a geojson source, so it is
        // dropped; the paint the publisher authored is kept verbatim.
        expect(styled['source-layer']).toBeUndefined()
        expect(styled.paint).toEqual(pmtilesStyle().layers[0].paint)
        // The default layers it superseded are gone from the map, not just
        // from the id list.
        expect([...map.layers.keys()]).toEqual(['styled-fill'])
      })

      it('reads the attribute columns the style needs when they were requested up front', async () => {
        layer.setStyleFields(['name'])
        const calls = await loadedParquet()

        expect(calls.opts[0].fields).toEqual(['name'])
      })

      // Which columns to keep is an input to the read, not a race against it.
      // Losing that race used to be permanent: the attribute-less result was
      // cached, `_assetsSig` recorded, and every later setAssets no-opped.
      describe('waiting for style fields', () => {
        it('does not read until the declared fields arrive', async () => {
          layer.expectStyleFields()
          const calls = injectParquetDeps(layer, () => (
            { exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }
          ))

          const pending = layer.setAssets([parquetAsset()])
          await Promise.resolve()
          await Promise.resolve()
          expect(calls).toHaveLength(0)

          layer.setStyleFields(['naam'])
          await pending

          expect(calls).toHaveLength(1)
          expect(calls.opts[0].fields).toEqual(['naam'])
        })

        it('proceeds with no fields once released, so a style-less collection still renders', async () => {
          // Every early exit in MapView.loadStyles calls this. Without it the
          // read would wait forever and the map would stay blank.
          layer.expectStyleFields()
          const calls = injectParquetDeps(layer, () => (
            { exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }
          ))

          const pending = layer.setAssets([parquetAsset()])
          layer.releaseStyleFields()
          await pending

          expect(calls.opts[0].fields).toEqual([])
          expect(layer._overlayLayerIds.length).toBeGreaterThan(0)
        })

        it('reads immediately when nothing declared an interest', async () => {
          // A layer whose owner never calls expectStyleFields must not wait.
          const calls = await loadedParquet()
          expect(calls).toHaveLength(1)
          expect(calls.opts[0].fields).toEqual([])
        })

        it('drops the idempotency signature when the field set changes', async () => {
          // Belt and braces for a read that already happened with a different
          // field set: the next setAssets must rebuild rather than no-op.
          await loadedParquet()
          expect(layer._assetsSig).toBeTruthy()

          layer.setStyleFields(['naam'])

          expect(layer._assetsSig).toBeNull()
        })
      })

      it('leaves the parquet source with default styling when the style never reaches it', async () => {
        // An inline-sources-only style: nothing maps onto the loaded asset
        // source, which would otherwise be left invisible after the clear.
        await loadedParquet()
        const defaultLayerIds = [...layer._overlayLayerIds]

        layer.applyGlStyle({
          version: 8,
          sources: { notes: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } },
          layers: [{ id: 'notes-fill', type: 'fill', source: 'notes', paint: {} }],
        })

        expect(layer._overlayLayerIds).toEqual(defaultLayerIds)
        for (const id of defaultLayerIds) {
          expect(map.layers.get(id).source).toBe('stac-parquet-0')
        }
        // The style's inline source is added under its own name alongside.
        expect(map.sources.has('notes')).toBe(true)
        expect(map.layers.get('notes-fill').source).toBe('notes')
      })

      it('restores default styling when every style layer fails to add', async () => {
        // A symbol layer against a basemap with no glyphs is the real case:
        // MapLibre throws on addLayer. One unusable layer must not leave the
        // data invisible.
        await loadedParquet()
        const defaultLayerIds = [...layer._overlayLayerIds]
        const realAddLayer = map.addLayer.bind(map)
        map.addLayer = (spec) => {
          if (spec.id === 'styled-fill') { throw new Error('missing glyphs') }
          return realAddLayer(spec)
        }

        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
          layer.applyGlStyle(pmtilesStyle())
        } finally {
          warn.mockRestore()
        }

        expect(map.layers.has('styled-fill')).toBe(false)
        expect(layer._overlayLayerIds).toEqual(defaultLayerIds)
      })

      it('survives a basemap change with the style still applied to the geojson source', async () => {
        await loadedParquet()
        layer.applyGlStyle(pmtilesStyle(), 'https://example.com/styles/default.json')

        await layer.readdAfterStyleChange()

        expect(layer._overlayLayerIds).toEqual(['styled-fill'])
        expect(map.layers.get('styled-fill').source).toBe('stac-parquet-0')
        expect(map.layers.get('styled-fill')['source-layer']).toBeUndefined()
      })

      it('binds a style that was applied before the source finished loading', async () => {
        // The normal order, not an edge case: MapView resolves the styles up
        // front because the GeoParquet reader needs their attribute names
        // before it reads, so the apply can land while the file is still
        // downloading. Without the re-bind, the data draws in default blue.
        layer.applyGlStyle(pmtilesStyle(), 'https://example.com/styles/default.json')
        expect(layer._overlayLayerIds).toEqual([])

        await loadedParquet()

        expect(layer._overlayLayerIds).toEqual(['styled-fill'])
        expect(map.layers.get('styled-fill').source).toBe('stac-parquet-0')
        expect(map.layers.get('styled-fill')['source-layer']).toBeUndefined()
      })

      it('does not warn about a source-count mismatch when no assets have loaded yet', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
          layer.applyGlStyle(pmtilesStyle())
          expect(warn).not.toHaveBeenCalled()
        } finally {
          warn.mockRestore()
        }
      })

      it('still maps style sources positionally onto tile-backed sources', async () => {
        await layer.setAssets([xyzVectorAsset()])

        layer.applyGlStyle(pmtilesStyle())

        expect(map.layers.has('styled-fill')).toBe(true)
        expect(map.layers.get('styled-fill').source).toBe('stac-tile-0')
        // A tile source keeps `source-layer` — it names a layer in the tiles.
        expect(map.layers.get('styled-fill')['source-layer']).toBe('parks')
        expect(layer._overlayLayerIds).toEqual(['styled-fill'])
      })

      it('keeps the styled parquet in the layer control under the publisher\'s layer ids', async () => {
        // The layer control used to find a source's layers by id prefix. A
        // style's own ids follow no such convention, so the asset vanished
        // from the control the moment a style bound to it — leaving the user
        // no way to toggle it off.
        await loadedParquet()
        layer.applyGlStyle(pmtilesStyle())

        const overlays = layer.getAssetOverlays()
        expect(overlays).toHaveLength(1)
        expect(overlays[0].id).toBe('stac-parquet-0')
        expect(overlays[0].layerIds).toEqual(['styled-fill'])
      })

      it('restores a tile source\'s default layers when the style never reaches it', async () => {
        // The geojson case was handled; a tile source was left invisible,
        // because restoring its default paint needs the source-layer names
        // and the tile metadata they came from is no longer re-readable.
        await layer.setAssets([xyzVectorAsset()])
        const defaultLayerIds = [...layer._overlayLayerIds]
        expect(defaultLayerIds.length).toBeGreaterThan(0)

        layer.applyGlStyle({
          version: 8,
          sources: { notes: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } },
          layers: [{ id: 'notes-fill', type: 'fill', source: 'notes', paint: {} }],
        })

        expect(layer._overlayLayerIds).toEqual(defaultLayerIds)
        for (const id of defaultLayerIds) {
          expect(map.layers.get(id).source).toBe('stac-tile-0')
        }
      })

      it('does not let a raster source in the style hijack the data binding', async () => {
        // Positional mapping used to accept any source type, so a style whose
        // raster backdrop is declared before its vector source bound the
        // raster layer to the parquet and dropped the data layer — a basemap
        // over nothing.
        await loadedParquet()

        layer.applyGlStyle({
          version: 8,
          sources: {
            backdrop: { type: 'raster', tiles: ['https://example.com/{z}/{x}/{y}.png'] },
            data: { type: 'vector', url: 'pmtiles://https://example.com/tiles.pmtiles' },
          },
          layers: [
            { id: 'backdrop-layer', type: 'raster', source: 'backdrop' },
            { id: 'styled-fill', type: 'fill', source: 'data', 'source-layer': 'parks', paint: {} },
          ],
        })

        expect(map.layers.get('styled-fill').source).toBe('stac-parquet-0')
        // The raster keeps its own source rather than standing in for the data.
        expect(map.layers.get('backdrop-layer').source).toBe('backdrop')
        expect(map.sources.get('backdrop').type).toBe('raster')
      })

      it('applies the style once per basemap switch, not twice', async () => {
        // Each application re-tessellates every loaded tile of the geojson
        // source; setAssets already re-binds in its tail.
        await loadedParquet()
        layer.applyGlStyle(pmtilesStyle())
        const spy = vi.spyOn(layer, 'applyGlStyle')

        await layer.readdAfterStyleChange()

        expect(spy).toHaveBeenCalledTimes(1)
        expect(layer._overlayLayerIds).toEqual(['styled-fill'])
      })

      it('still re-applies a style whose only content is its own inline sources', async () => {
        // The narrow case the count exists to catch: nothing reaches the
        // setAssets tail, so the explicit re-apply is the only one.
        const inline = {
          version: 8,
          sources: { notes: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } },
          layers: [{ id: 'notes-fill', type: 'fill', source: 'notes', paint: {} }],
        }
        layer.applyGlStyle(inline)
        const spy = vi.spyOn(layer, 'applyGlStyle')

        await layer.readdAfterStyleChange()

        expect(spy).toHaveBeenCalledTimes(1)
        expect(map.layers.get('notes-fill').source).toBe('notes')
      })

      it('resolves a style-relative pmtiles URL against the style href, not the page', async () => {
        // formats.md: `sources.data.url` is the relative path from `styles/`
        // to the data, so `pmtiles://../x.pmtiles` is relative to the style
        // document. Two loaded sources make the match, not position, decide.
        const pmtilesAsset = href => ({ href, type: 'application/vnd.pmtiles', roles: ['visual'] })
        await layer.setAssets([
          pmtilesAsset('https://example.com/other/decoys.pmtiles'),
          pmtilesAsset('https://example.com/data/tiles.pmtiles'),
        ])
        // The style's target is the second asset, so a positional match would
        // pick the wrong source.
        expect(map.sources.get('stac-tile-1').url).toBe('pmtiles://https://example.com/data/tiles.pmtiles')

        layer.applyGlStyle({
          version: 8,
          sources: { data: { type: 'vector', url: 'pmtiles://../data/tiles.pmtiles' } },
          layers: [{ id: 'styled-fill', type: 'fill', source: 'data', 'source-layer': 'parks', paint: {} }],
        }, 'https://example.com/styles/default.json')

        expect(map.layers.get('styled-fill').source).toBe('stac-tile-1')
      })

      it('matches by URL when the style href is itself relative', async () => {
        // A catalog reached through a root-relative `catalogUrl` resolves
        // every document and asset to a path, not a full URL -- so the style
        // href handed to applyGlStyle is `/catalog/.../styles/x.json`. A
        // relative base is not a base `new URL` accepts, and the throw was
        // swallowed, leaving the source URL unresolved and the match falling
        // through to position: the style's `cells` layer bound to the
        // footprints archive, which has no such layer.
        const pmtilesAsset = href => ({ href, type: 'application/vnd.pmtiles', roles: ['data'] })
        await layer.setAssets([
          pmtilesAsset('/catalog/C/year=2026/tiles-footprints.pmtiles'),
          pmtilesAsset('/catalog/C/year=2026/tiles-a5weekly.pmtiles'),
        ])

        layer.applyGlStyle({
          version: 8,
          sources: { cells: { type: 'vector', url: 'pmtiles://../tiles-a5weekly.pmtiles' } },
          layers: [{ id: 'cells', type: 'fill', source: 'cells', 'source-layer': 'cells', paint: {} }],
        }, '/catalog/C/year=2026/styles/cells-coverage.json')

        expect(map.layers.get('cells').source).toBe('stac-tile-1')
      })

      it('does not warn about positional mapping when every source matched by URL', async () => {
        // An item with more archives than the style names is the normal
        // shape, not an ambiguity. Warning on the count alone cried wolf on
        // every such item, which is what let a real mismatch hide in the
        // noise.
        const pmtilesAsset = href => ({ href, type: 'application/vnd.pmtiles', roles: ['data'] })
        await layer.setAssets([
          pmtilesAsset('/catalog/C/year=2026/tiles-footprints.pmtiles'),
          pmtilesAsset('/catalog/C/year=2026/tiles-a5weekly.pmtiles'),
        ])
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

        layer.applyGlStyle({
          version: 8,
          sources: { cells: { type: 'vector', url: 'pmtiles://../tiles-a5weekly.pmtiles' } },
          layers: [{ id: 'cells', type: 'fill', source: 'cells', 'source-layer': 'cells', paint: {} }],
        }, '/catalog/C/year=2026/styles/cells-coverage.json')

        expect(warn.mock.calls.flat().join(' ')).not.toMatch(/mapping by position/)
        warn.mockRestore()
      })

      it('warns when a style source names no loaded asset', async () => {
        const pmtilesAsset = href => ({ href, type: 'application/vnd.pmtiles', roles: ['data'] })
        await layer.setAssets([pmtilesAsset('/catalog/C/year=2026/tiles-footprints.pmtiles')])
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

        layer.applyGlStyle({
          version: 8,
          sources: { ghost: { type: 'vector', url: 'pmtiles://../tiles-nowhere.pmtiles' } },
          layers: [{ id: 'g', type: 'fill', source: 'ghost', 'source-layer': 'x', paint: {} }],
        }, '/catalog/C/year=2026/styles/s.json')

        expect(warn.mock.calls.flat().join(' ')).toMatch(/"ghost".*mapping by position/)
        warn.mockRestore()
      })
    })
  })

  // Exercises the Iceberg path, which runs through _addParquetAssets with
  // kind 'iceberg', by injecting a loader test double via the
  // `_loadIcebergDeps` seam. No network and no icebird involvement.
  describe('Iceberg table', () => {
    const METADATA_URL = 'https://example.com/wh/tbl/metadata/v1.metadata.json'
    const FEATURE_COLLECTION = {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: {} }],
    }
    const icebergAsset = (extra = {}) => ({
      href: METADATA_URL,
      type: 'application/vnd.apache.iceberg+json',
      roles: ['data', 'metadata'],
      title: 'Test table',
      ...extra,
    })
    const parquetAsset = () => ({
      href: 'https://example.com/data.parquet',
      type: 'application/vnd.apache.parquet',
      roles: ['data'],
    })

    function injectIcebergDeps(l, impl) {
      const calls = []
      const opts = []
      const depsLoads = { count: 0 }
      l._loadIcebergDeps = async () => {
        depsLoads.count++
        return {
          loadGeoJsonFromIceberg: async (url, options = {}) => {
            calls.push(url)
            opts.push(options)
            return impl(url, options)
          },
        }
      }
      calls.opts = opts
      calls.depsLoads = depsLoads
      return calls
    }
    function injectParquetDeps(l) {
      const calls = []
      l._loadParquetDeps = async () => ({
        loadGeoJsonFromParquet: async (url) => {
          calls.push(url)
          return { exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1 }
        },
      })
      return calls
    }
    const ok = (extra = {}) => ({
      exceeded: false, featureCollection: FEATURE_COLLECTION, totalRows: 1, ...extra,
    })

    // The working set a GeoParquet preview hands over, as `rows-change` carries
    // it. The generation names one explicit run, so each call is a new run.
    let runs = 0
    const parquetRows = ({ url = null, collection = FEATURE_COLLECTION, conditions = [] } = {}) => ({
      url,
      generation: ++runs,
      featureCollection: collection,
      conditions,
      loadedRows: collection.features.length,
    })
    // The preview has no working set to show, so the query ends.
    const noParquetRows = () => ({ url: null, generation: null, featureCollection: null })
    const runParquet = (options = {}) => layer.setQueryRows('parquet', parquetRows(options))

    let notices
    const lastNotice = () => notices[notices.length - 1]

    beforeEach(() => {
      pmtilesTestHooks.header = null
      pmtilesTestHooks.metadata = async () => ({ vector_layers: [{ id: 'fields' }] })
      notices = []
      runs = 0
      layer = new StacMapLayer(map, { onVectorNotice: n => notices.push(n) })
    })

    it('renders an Iceberg asset as a geojson source with default layers', async () => {
      const calls = injectIcebergDeps(layer, () => ok())
      await layer.setAssets([icebergAsset()])

      expect([...calls]).toEqual([METADATA_URL])
      expect(map.sources.get('stac-iceberg-0')).toEqual({ type: 'geojson', data: FEATURE_COLLECTION })
      expect(layer._overlayLayerIds).toHaveLength(3)
      expect(layer.getAssetOverlays()[0]).toMatchObject({ title: 'Test table', visible: true })
      expect(failureNotice(lastNotice())).toBeNull()
    })

    it('passes the declared primary geometry and snapshot to the loader', async () => {
      const calls = injectIcebergDeps(layer, () => ok())
      await layer.setAssets([icebergAsset({
        'table:primary_geometry': 'geom',
        'iceberg:current_snapshot_id': '42',
      })])

      expect(calls.opts[0]).toMatchObject({ geometryColumn: 'geom', snapshotId: '42' })
    })

    it('does not apply the declared row count or file size gates', async () => {
      const calls = injectIcebergDeps(layer, () => ok())
      await layer.setAssets([icebergAsset({ 'table:row_count': 50000000, 'file:size': 900 * 1024 * 1024 })])

      expect(calls).toHaveLength(1)
      expect(map.sources.has('stac-iceberg-0')).toBe(true)
    })

    it('prefers Iceberg over GeoParquet and never loads the parquet file', async () => {
      const iceberg = injectIcebergDeps(layer, () => ok())
      const parquet = injectParquetDeps(layer)
      await layer.setAssets([parquetAsset(), icebergAsset()])

      expect(iceberg).toHaveLength(1)
      expect(parquet).toHaveLength(0)
      expect(map.sources.has('stac-parquet-0')).toBe(false)
    })

    describe('the no-tiles warning', () => {
      const tiles = { href: 'https://example.com/fields.pmtiles', type: 'application/vnd.pmtiles', title: 'Fields' }

      it('says that the map draws the first rows when the table has no tile asset', async () => {
        injectIcebergDeps(layer, () => ok({ totalRows: 205915 }))
        await layer.setAssets([icebergAsset()])

        expect(lastNotice())
          .toEqual({ format: 'iceberg', reason: 'noTiles', count: MAX_ICEBERG_MAP_ROWS, offset: 0, imagery: false })
      })

      it('counts a small table by its rows', async () => {
        injectIcebergDeps(layer, () => ok({ totalRows: 12 }))
        await layer.setAssets([icebergAsset()])

        expect(lastNotice()).toMatchObject({ reason: 'noTiles', count: 12 })
      })

      it('says that a GeoParquet file is drawn directly when it has no tile asset', async () => {
        injectParquetDeps(layer)
        await layer.setAssets([parquetAsset()])

        expect(lastNotice()).toEqual({ format: 'geoparquet', reason: 'noTiles', count: 1, offset: 0, imagery: false })
      })

      it('names the rows of the page after the reader pages', async () => {
        injectIcebergDeps(layer, () => ok({ totalRows: 205915 }))
        await layer.setAssets([icebergAsset()])
        map.sources.get('stac-iceberg-0').setData = vi.fn()

        await layer.setIcebergView({ offset: 1000 })

        expect(lastNotice())
          .toEqual({ format: 'iceberg', reason: 'noTiles', count: MAX_ICEBERG_MAP_ROWS, offset: 1000, imagery: false })
      })

      it('does not warn when tiles draw', async () => {
        injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), tiles])

        expect(notices.filter(Boolean)).toEqual([])
      })

      // A mirror of an imagery collection is a table of scene footprints, and
      // PMTiles of it would still be footprints. Publisher policy is against
      // raster PMTiles, so the warning must not ask for one here.
      it('marks a collection whose items carry imagery', async () => {
        injectParquetDeps(layer)
        const mirror = parquetAsset()
        layer.setStac({
          ...fakeStac([mirror]),
          item_assets: {
            visual: { type: 'image/tiff; application=geotiff; profile=cloud-optimized', roles: ['data', 'visual'] },
          },
        })

        await layer.setAssets([mirror])

        expect(lastNotice()).toEqual({
          format: 'geoparquet', reason: 'noTiles', count: 1, offset: 0, imagery: true,
        })
      })

      it('reads an imagery collection as its own message in MapView', () => {
        const seen = []
        const text = MapView.computed.noTilesText.call({
          vectorNotice: { format: 'geoparquet', reason: 'noTiles', count: 1200, offset: 0, imagery: true },
          $i18n: { locale: 'en' },
          $t: (key, values) => { seen.push(values); return key },
        })
        expect(text).toBe('mapping.noTiles.imagery')
        expect(seen[0]).toEqual({ count: '1,200' })
      })

      // An Iceberg mirror pages, and which rows reached the map is the whole
      // point of that message. The imagery wording keeps the range.
      it('names the page of an imagery collection on an Iceberg mirror', () => {
        const seen = []
        const text = MapView.computed.noTilesText.call({
          vectorNotice: { format: 'iceberg', reason: 'noTiles', count: 1000, offset: 2000, imagery: true },
          $i18n: { locale: 'en' },
          $t: (key, values) => { seen.push(values); return key },
        })
        expect(text).toBe('mapping.noTiles.imageryIcebergPage')
        expect(seen[0]).toEqual({ from: '2,001', to: '3,000' })
      })

      it('names the table of an imagery collection on a first Iceberg page', () => {
        const seen = []
        const text = MapView.computed.noTilesText.call({
          vectorNotice: { format: 'iceberg', reason: 'noTiles', count: 1000, offset: 0, imagery: true },
          $i18n: { locale: 'en' },
          $t: (key, values) => { seen.push(values); return key },
        })
        expect(text).toBe('mapping.noTiles.imageryIceberg')
        expect(seen[0]).toEqual({ count: '1,000' })
      })

      it('keeps the page of a vector collection on an Iceberg mirror', () => {
        const text = MapView.computed.noTilesText.call({
          vectorNotice: { format: 'iceberg', reason: 'noTiles', count: 1000, offset: 2000, imagery: false },
          $i18n: { locale: 'en' },
          $t: key => key,
        })
        expect(text).toBe('mapping.noTiles.icebergPage')
      })

      it('keeps asking a vector collection for tiles', () => {
        const text = MapView.computed.noTilesText.call({
          vectorNotice: { format: 'geoparquet', reason: 'noTiles', count: 12, offset: 0, imagery: false },
          $i18n: { locale: 'en' },
          $t: key => key,
        })
        expect(text).toBe('mapping.noTiles.geoparquet')
      })

      it('drops the warning while a query shows the table, and raises it again after', async () => {
        injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset()])
        expect(lastNotice()?.reason).toBe('noTiles')

        map.sources.get('stac-iceberg-0').setData = vi.fn()
        await layer.setIcebergView({ where: '"id" > 1' })
        expect(lastNotice()?.reason).not.toBe('noTiles')

        await layer.setIcebergView({ where: '' })
        expect(lastNotice()?.reason).toBe('noTiles')
      })
    })

    describe('the table and the file that the preview shows', () => {
      const SECOND = 'https://example.com/wh/second/metadata/v1.metadata.json'
      const tiles = { href: 'https://example.com/fields.pmtiles', type: 'application/vnd.pmtiles', title: 'Fields' }

      it('draws the Iceberg table that the preview selected', async () => {
        const calls = injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), icebergAsset({ href: SECOND, title: 'Second' })])
        expect(calls.at(-1)).toBe(METADATA_URL)

        await layer.setIcebergView({ offset: 0, url: SECOND })

        expect(calls.at(-1)).toBe(SECOND)
        expect(layer.getAssetOverlays().map(o => o.title)).toEqual(['Second'])
      })

      // The preview says which file its rows came from, and the map names that
      // file. The map reads nothing, so the pin is only a label here, but the
      // end of the query must release it (see the test that follows).
      it('names the GeoParquet file that the preview read', async () => {
        const seen = []
        layer._loadParquetDeps = async () => ({
          loadGeoJsonFromParquet: async (url) => { seen.push(url); return ok() },
        })
        const other = { href: 'https://example.com/other.parquet', type: 'application/vnd.apache.parquet', roles: ['data'], title: 'Other' }
        await layer.setAssets([parquetAsset(), other, tiles])

        await runParquet({ url: other.href, conditions: [{ column: 'id', kind: 'number', op: 'gt', value: '1' }] })

        expect(seen).toEqual([])
        expect(layer._parquetTarget).toBe(other.href)
        expect(layer.getAssetOverlays().map(o => o.title)).toEqual(['Other'])
      })

      it('releases the file when the query ends, so the map does not stay on the file the preview left', async () => {
        // The preview ends the query of the file it leaves, and it reports that
        // file and not the one it moves to. A pin that outlived the query would
        // hold the map on the file the reader left. The map must draw what it
        // draws with no query.
        const seen = []
        layer._loadParquetDeps = async () => ({
          loadGeoJsonFromParquet: async (url) => { seen.push(url); return ok() },
        })
        const other = { href: 'https://example.com/other.parquet', type: 'application/vnd.apache.parquet', roles: ['data'], title: 'Other' }
        await layer.setAssets([parquetAsset(), other])
        const withoutQuery = layer.getAssetOverlays().map(o => o.title)

        // The reader queried the second file, so the map drew that one alone.
        await runParquet({ url: other.href, conditions: [{ column: 'id', kind: 'number', op: 'gt', value: '1' }] })
        expect(layer.getAssetOverlays().map(o => o.title)).toEqual(['Other'])

        // The reader selected another asset. The preview ends the query of the
        // file it read, which is still the second one.
        await layer.setQueryRows('parquet', noParquetRows())

        expect(layer._parquetTarget).toBeNull()
        expect(layer.getAssetOverlays().map(o => o.title)).toEqual(withoutQuery)
      })

      // One partition of a `partition:glob` names no asset. The rows still
      // draw, because the preview handed them over, and the overlay falls back
      // to the format for its name.
      it('draws the rows of a partition file that no asset names', async () => {
        const seen = []
        layer._loadParquetDeps = async () => ({
          loadGeoJsonFromParquet: async (url) => { seen.push(url); return ok() },
        })
        await layer.setAssets([parquetAsset(), tiles])
        const partition = 'https://example.com/zone=01/part.parquet'

        await runParquet({ url: partition, conditions: [{ column: 'id', kind: 'number', op: 'gt', value: '1' }] })

        expect(seen).toEqual([])
        expect(map.sources.has('stac-parquet-0')).toBe(true)
        expect(layer.getAssetOverlays().map(o => o.title)).toEqual(['GeoParquet 1'])
      })
    })

    describe('a basemap change', () => {
      const tiles = { href: 'https://example.com/fields.pmtiles', type: 'application/vnd.pmtiles', title: 'Fields' }

      it('keeps the automatic choice of assets, so a later query still replaces the tiles', async () => {
        injectIcebergDeps(layer, () => ok())
        const stac = { getAssets: () => [icebergAsset(), tiles], toGeoJSON: () => null }
        await layer.autoLoadVisualAssets(stac)
        expect(layer.getAssetOverlays().map(o => o.title)).toEqual(['Fields'])

        await layer.readdAfterStyleChange()
        await layer.setIcebergView({ where: '"id" > 1' })

        expect(map.sources.has('stac-iceberg-0')).toBe(true)
        expect(map.sources.has('stac-tile-0')).toBe(false)
      })
    })

    describe('clearing for a query', () => {
      const tiles = { href: 'https://example.com/fields.pmtiles', type: 'application/vnd.pmtiles', title: 'Fields' }

      it('takes the tiles off the map when a query starts, and draws the answer when it comes', async () => {
        const calls = injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), tiles])
        expect(map.sources.has('stac-tile-0')).toBe(true)

        layer.clearForQuery()
        expect(map.sources.has('stac-tile-0')).toBe(false)
        expect(map.sources.has('stac-iceberg-0')).toBe(false)

        await layer.setIcebergView({ where: '"id" > 1' })
        expect(calls.opts.at(-1).where).toBe('"id" > 1')
        expect(map.sources.has('stac-iceberg-0')).toBe(true)
      })

      it('takes the old rows off the map, and draws again when the same query comes back', async () => {
        const calls = injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset()])
        await layer.setIcebergView({ where: '"id" > 1' })
        expect(calls).toHaveLength(2)

        layer.clearForQuery()
        expect(map.sources.has('stac-iceberg-0')).toBe(false)

        // The query did not change, but the map is empty, so it draws.
        await layer.setIcebergView({ where: '"id" > 1' })
        expect(map.sources.has('stac-iceberg-0')).toBe(true)
      })

      it('draws what it showed before when the query fails', async () => {
        injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), tiles])

        layer.clearForQuery()
        await layer.restoreAfterQuery()

        expect(map.sources.has('stac-tile-0')).toBe(true)
      })

      it('does nothing to restore a map that was not cleared', async () => {
        injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), tiles])
        const source = map.sources.get('stac-tile-0')

        await layer.restoreAfterQuery()

        expect(map.sources.get('stac-tile-0')).toBe(source)
      })
    })

    describe('a query', () => {
      const tiles = { href: 'https://example.com/fields.pmtiles', type: 'application/vnd.pmtiles', title: 'Fields' }

      it('draws the queried table in place of the tiles, and the tiles again when it ends', async () => {
        const calls = injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), tiles])
        expect(layer.getAssetOverlays().map(o => o.title)).toEqual(['Fields'])

        await layer.setIcebergView({ where: '"id" > 1' })

        expect(calls.opts.at(-1).where).toBe('"id" > 1')
        expect(map.sources.has('stac-iceberg-0')).toBe(true)
        expect(map.sources.has('stac-tile-0')).toBe(false)

        await layer.setIcebergView({ where: '' })

        expect(map.sources.has('stac-iceberg-0')).toBe(false)
        expect(layer.getAssetOverlays().map(o => o.title)).toEqual(['Fields'])
      })

      it('treats a snapshot other than the default as a query', async () => {
        const calls = injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), tiles])

        await layer.setIcebergView({ snapshotId: '7' })

        expect(calls.opts.at(-1).snapshotId).toBe('7')
        expect(map.sources.has('stac-tile-0')).toBe(false)
      })

      it('keeps the tiles when the reader only pages', async () => {
        const calls = injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), tiles])

        await layer.setIcebergView({ offset: 1000 })

        expect(calls).toHaveLength(0)
        expect(layer.getAssetOverlays().map(o => o.title)).toEqual(['Fields'])
      })

      // The collection holds no GeoParquet, so nothing names the rows the
      // preview reports, and the tiles stay.
      it('keeps the tiles when a GeoParquet working set has no GeoParquet asset to draw', async () => {
        await layer.setAssets([icebergAsset(), tiles])

        await runParquet({ conditions: [{ column: 'id', kind: 'number', op: 'gt', value: '1' }] })

        expect(layer.getAssetOverlays().map(o => o.title)).toEqual(['Fields'])
      })

      it('draws the working set in place of the tiles, and the tiles again when the query ends', async () => {
        const seen = []
        layer._loadParquetDeps = async () => ({
          loadGeoJsonFromParquet: async (url, options) => {
            seen.push(options.conditions)
            return ok()
          },
        })
        await layer.setAssets([parquetAsset(), tiles])
        expect(seen).toHaveLength(0)
        const conditions = [{ column: 'id', kind: 'number', op: 'gt', value: '1' }]

        await runParquet({ url: 'https://example.com/data.parquet', conditions })

        expect(seen).toEqual([])
        expect(layer._parquetConditions).toEqual(conditions)
        expect(map.sources.has('stac-parquet-0')).toBe(true)
        expect(map.sources.has('stac-tile-0')).toBe(false)

        await layer.setQueryRows('parquet', noParquetRows())

        expect(map.sources.has('stac-parquet-0')).toBe(false)
        expect(map.sources.has('stac-tile-0')).toBe(true)
      })
    })

    describe('the Show on map box', () => {
      const tiles = { href: 'https://example.com/fields.pmtiles', type: 'application/vnd.pmtiles', title: 'Fields' }

      it('keeps the tiles while a query runs with the box clear', async () => {
        const calls = injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), tiles])
        await layer.setShowQueries(false)

        layer.clearForQuery()
        await layer.setIcebergView({ where: '"id" > 1' })

        expect(map.sources.has('stac-tile-0')).toBe(true)
        expect(map.sources.has('stac-iceberg-0')).toBe(false)
        expect(calls.depsLoads.count).toBe(0)
      })

      it('draws the last query when the box is set, and the tiles when it is cleared', async () => {
        const calls = injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), tiles])
        await layer.setShowQueries(false)
        await layer.setIcebergView({ where: '"id" > 1' })

        await layer.setShowQueries(true)

        expect(map.sources.has('stac-iceberg-0')).toBe(true)
        expect(map.sources.has('stac-tile-0')).toBe(false)
        expect(calls.opts.at(-1).where).toBe('"id" > 1')

        await layer.setShowQueries(false)

        expect(map.sources.has('stac-tile-0')).toBe(true)
        expect(map.sources.has('stac-iceberg-0')).toBe(false)
      })

      it('keeps the tiles when the box is set and no query ran yet', async () => {
        injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), tiles])
        await layer.setShowQueries(false)

        await layer.setShowQueries(true)

        expect(map.sources.has('stac-tile-0')).toBe(true)
      })

      it('says whether the map draws a query result', async () => {
        injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset(), tiles])
        await layer.setShowQueries(false)
        await layer.setIcebergView({ where: '"id" > 1' })
        expect(layer.isShowingQuery()).toBe(false)

        await layer.setShowQueries(true)

        expect(layer.isShowingQuery()).toBe(true)
      })

      it('draws a query without tiles even with the box clear, because the box does not show', async () => {
        const calls = injectIcebergDeps(layer, () => ok())
        await layer.setAssets([icebergAsset()])
        await layer.setShowQueries(false)
        map.sources.get('stac-iceberg-0').setData = vi.fn()

        await layer.setIcebergView({ where: '"id" > 1' })

        expect(calls.opts.at(-1).where).toBe('"id" > 1')
        expect(layer.isShowingQuery()).toBe(true)
      })

      it('draws the GeoParquet file again when the reader reruns its query after an Iceberg query', async () => {
        injectIcebergDeps(layer, () => ok())
        layer._loadParquetDeps = async () => ({ loadGeoJsonFromParquet: async () => ok() })
        await layer.setAssets([icebergAsset(), parquetAsset(), tiles])
        const conditions = [{ column: 'id', kind: 'number', op: 'gt', value: '1' }]
        await runParquet({ url: 'https://example.com/data.parquet', conditions })
        await layer.setIcebergView({ where: '"id" > 1' })
        expect(map.sources.has('stac-iceberg-0')).toBe(true)

        layer.clearForQuery()
        await runParquet({ url: 'https://example.com/data.parquet', conditions })

        expect(map.sources.has('stac-parquet-0')).toBe(true)
        expect(map.sources.has('stac-iceberg-0')).toBe(false)
      })

      it('does not say it shows a query whose read drew nothing', async () => {
        injectIcebergDeps(layer, () => { throw new Error('boom') })
        await layer.setAssets([icebergAsset(), tiles])
        await layer.setShowQueries(true)

        await layer.setIcebergView({ where: '"id" > 1' })

        expect(layer.isShowingQuery()).toBe(false)
      })

      it('draws the format that the reader queried last', async () => {
        injectIcebergDeps(layer, () => ok())
        layer._loadParquetDeps = async () => ({ loadGeoJsonFromParquet: async () => ok() })
        await layer.setAssets([icebergAsset(), parquetAsset(), tiles])

        await runParquet({ url: 'https://example.com/data.parquet', conditions: [{ column: 'id', kind: 'number', op: 'gt', value: '1' }] })
        expect(map.sources.has('stac-parquet-0')).toBe(true)

        await layer.setIcebergView({ where: '"id" > 1' })
        expect(map.sources.has('stac-iceberg-0')).toBe(true)
        expect(map.sources.has('stac-parquet-0')).toBe(false)
      })
    })

    describe('the zoom to a query result', () => {
      const tiles = { href: 'https://example.com/fields.pmtiles', type: 'application/vnd.pmtiles', title: 'Fields' }
      const conditions = [{ column: 'id', kind: 'number', op: 'gt', value: '1' }]
      const points = (coords) => ({
        type: 'FeatureCollection',
        features: coords.map(c => ({ type: 'Feature', geometry: { type: 'Point', coordinates: c }, properties: {} })),
      })
      const rows = (coords) => ok({ featureCollection: points(coords) })
      // One run of a GeoParquet query, whose working set is these points.
      const runRows = (coords) => runParquet({
        url: 'https://example.com/data.parquet', collection: points(coords), conditions,
      })
      const fittedBounds = () => map.fitBounds.mock.calls.map(call => call[0])

      beforeEach(() => {
        map.fitBounds = vi.fn()
      })

      it('zooms to the rows of a GeoParquet working set', async () => {
        layer._loadParquetDeps = async () => ({ loadGeoJsonFromParquet: async () => rows([[1, 2], [3, -4]]) })
        await layer.setAssets([parquetAsset(), tiles])
        expect(map.fitBounds).not.toHaveBeenCalled()

        await runRows([[1, 2], [3, -4]])

        expect(fittedBounds()).toEqual([[[1, -4], [3, 2]]])
      })

      it('zooms to the rows of an Iceberg query that replaces the first rows in place', async () => {
        injectIcebergDeps(layer, (url, options) => (options.where ? rows([[5, 6], [7, 8]]) : rows([[0, 0]])))
        await layer.setAssets([icebergAsset()])
        map.sources.get('stac-iceberg-0').setData = vi.fn()
        expect(map.fitBounds).not.toHaveBeenCalled()

        await layer.setIcebergView({ where: '"id" > 1' })

        expect(fittedBounds()).toEqual([[[5, 6], [7, 8]]])
      })

      it('does not zoom again for a page of the same query or a redraw', async () => {
        injectIcebergDeps(layer, () => rows([[1, 2]]))
        await layer.setAssets([icebergAsset(), tiles])
        await layer.setIcebergView({ where: '"id" > 1' })
        expect(map.fitBounds).toHaveBeenCalledTimes(1)
        map.sources.get('stac-iceberg-0').setData = vi.fn()

        await layer.setIcebergView({ where: '"id" > 1', offset: 1000 })
        layer._assetsSig = null
        await layer.setAssets([icebergAsset(), tiles])

        expect(map.fitBounds).toHaveBeenCalledTimes(1)
      })

      // A second Run of the same conditions is a second result. The generation
       // names the run, so the map draws it again and zooms to it again.
      it('zooms again when the reader runs the same query again', async () => {
        layer._loadParquetDeps = async () => ({ loadGeoJsonFromParquet: async () => rows([[1, 2]]) })
        await layer.setAssets([parquetAsset(), tiles])
        await runRows([[1, 2]])

        layer.clearForQuery()
        await runRows([[1, 2]])

        expect(map.fitBounds).toHaveBeenCalledTimes(2)
      })

      it('does not zoom while the Show on map box is clear, and zooms when it is set', async () => {
        injectIcebergDeps(layer, () => rows([[1, 2]]))
        await layer.setAssets([icebergAsset(), tiles])
        await layer.setShowQueries(false)

        await layer.setIcebergView({ where: '"id" > 1' })
        expect(map.fitBounds).not.toHaveBeenCalled()

        await layer.setShowQueries(true)
        expect(map.fitBounds).toHaveBeenCalledTimes(1)
      })

      it('does not zoom to the old rows of a read that ends after the query changed', async () => {
        let releaseFirst
        const first = new Promise(resolve => { releaseFirst = resolve })
        injectIcebergDeps(layer, (url, options) => (options.where ? rows([[5, 6], [7, 8]]) : first))
        const addSource = map.addSource.bind(map)
        map.addSource = (id, spec) => addSource(id, { ...spec, setData: vi.fn() })

        const drawing = layer.setAssets([icebergAsset()])
        await tick()
        await layer.setIcebergView({ where: '"id" > 1' })
        releaseFirst(rows([[0, 0]]))
        await drawing
        await tick()
        await tick()

        expect(fittedBounds()).toEqual([[[5, 6], [7, 8]]])
      })

      it('fits a result that spans the world to its bounds, not to the overview zoom', async () => {
        map.cameraForBounds = vi.fn(() => ({ center: [0, 0], zoom: 1 }))
        map.jumpTo = vi.fn()
        layer._loadParquetDeps = async () => ({ loadGeoJsonFromParquet: async () => rows([[-160, 0], [160, 10]]) })
        await layer.setAssets([parquetAsset(), tiles])

        await runRows([[-160, 0], [160, 10]])

        expect(fittedBounds()).toEqual([[[-160, 0], [160, 10]]])
        expect(map.jumpTo).not.toHaveBeenCalled()
      })

      it('keeps the camera when a rerun fails and the map draws the old result again', async () => {
        layer._loadParquetDeps = async () => ({ loadGeoJsonFromParquet: async () => rows([[1, 2]]) })
        await layer.setAssets([parquetAsset(), tiles])
        await runRows([[1, 2]])
        expect(map.fitBounds).toHaveBeenCalledTimes(1)

        layer.clearForQuery()
        await layer.restoreAfterQuery()

        expect(map.sources.has('stac-parquet-0')).toBe(true)
        expect(map.fitBounds).toHaveBeenCalledTimes(1)
      })

      it('zooms to the page that the reader moved to while the first query read was pending', async () => {
        let releaseFirst
        const first = new Promise(resolve => { releaseFirst = resolve })
        injectIcebergDeps(layer, (url, options) => (options.offset ? rows([[50, 60], [51, 61]]) : first))
        const addSource = map.addSource.bind(map)
        map.addSource = (id, spec) => addSource(id, { ...spec, setData: vi.fn() })
        await layer.setAssets([icebergAsset(), tiles])

        const drawing = layer.setIcebergView({ where: '"id" > 1' })
        await tick()
        await layer.setIcebergView({ where: '"id" > 1', offset: 1000 })
        releaseFirst(rows([[0, 0]]))
        await drawing
        await tick()
        await tick()

        expect(fittedBounds()).toEqual([[[50, 60], [51, 61]]])
      })

      it('does not zoom to a later page of the same query after a rerun whose own page had no geometry', async () => {
        // The rerun's own page can come back with no geometry (the rows that
        // matched before no longer do). The map should not zoom for it, and it
        // must not leave a zoom armed for whatever page the reader turns to next.
        let offsetZeroCalls = 0
        injectIcebergDeps(layer, (url, options) => {
          if (options.offset) {return rows([[50, 60]])}
          offsetZeroCalls++
          return offsetZeroCalls === 1 ? rows([[1, 2]]) : rows([])
        })
        // A rerun tears the source down and rebuilds it, which would otherwise
        // lose a one-off setData mock. Give every source this layer adds one.
        const addSource = map.addSource.bind(map)
        map.addSource = (id, spec) => addSource(id, { ...spec, setData: vi.fn() })
        await layer.setAssets([icebergAsset(), tiles])
        await layer.setIcebergView({ where: '"id" > 1' })
        expect(map.fitBounds).toHaveBeenCalledTimes(1)

        layer.clearForQuery()
        layer._parquetResultCache.clear()
        await layer.setIcebergView({ where: '"id" > 1' })
        expect(map.fitBounds).toHaveBeenCalledTimes(1)

        await layer.setIcebergView({ where: '"id" > 1', offset: 1000 })
        expect(map.fitBounds).toHaveBeenCalledTimes(1)
      })

      it('does not zoom to the old result that a basemap switch draws while a rerun reads', async () => {
        layer._loadParquetDeps = async () => ({ loadGeoJsonFromParquet: async () => rows([[1, 2]]) })
        await layer.setAssets([parquetAsset(), tiles])
        await runRows([[1, 2]])
        expect(map.fitBounds).toHaveBeenCalledTimes(1)

        layer.clearForQuery()
        await layer.readdAfterStyleChange()
        expect(map.sources.has('stac-parquet-0')).toBe(true)
        expect(map.fitBounds).toHaveBeenCalledTimes(1)

        await layer.restoreAfterQuery()
        expect(map.fitBounds).toHaveBeenCalledTimes(1)
      })

      it('zooms to the result of a rerun that ends after a basemap switch', async () => {
        layer._loadParquetDeps = async () => ({ loadGeoJsonFromParquet: async () => rows([[1, 2]]) })
        await layer.setAssets([parquetAsset(), tiles])
        await runRows([[1, 2]])

        layer.clearForQuery()
        await layer.readdAfterStyleChange()
        await runRows([[1, 2]])

        expect(map.fitBounds).toHaveBeenCalledTimes(2)
      })

      it('does not zoom without a query, or for a result with no geometry', async () => {
        injectIcebergDeps(layer, (url, options) => (options.where ? rows([]) : rows([[1, 2]])))
        await layer.setAssets([icebergAsset()])
        map.sources.get('stac-iceberg-0').setData = vi.fn()

        await layer.setIcebergView({ where: '"id" > 1' })

        expect(map.fitBounds).not.toHaveBeenCalled()
      })
    })

    it('prefers tiles over Iceberg and never loads the table', async () => {
      const iceberg = injectIcebergDeps(layer, () => ok())
      await layer.setAssets([
        icebergAsset(),
        { href: 'https://example.com/fields.pmtiles', type: 'application/vnd.pmtiles', title: 'Fields' },
      ])

      expect(iceberg.depsLoads.count).toBe(0)
      expect(map.sources.has('stac-iceberg-0')).toBe(false)
      expect(layer.getAssetOverlays().map(o => o.title)).toEqual(['Fields'])
    })

    it('draws a table in a REST catalog, since the browser reads its files and not the catalog', async () => {
      const iceberg = injectIcebergDeps(layer, () => ok())
      const parquet = injectParquetDeps(layer)
      await layer.setAssets([icebergAsset({ 'iceberg:catalog_type': 'rest' }), parquetAsset()])

      expect(iceberg).toHaveLength(1)
      expect(parquet).toHaveLength(0)
      expect(map.sources.has('stac-iceberg-0')).toBe(true)
    })

    it('ignores an Iceberg asset whose metadata file a browser cannot fetch', async () => {
      const iceberg = injectIcebergDeps(layer, () => ok())
      const parquet = injectParquetDeps(layer)
      await layer.setAssets([icebergAsset({ href: 's3://bucket/tbl/metadata/v1.metadata.json' }), parquetAsset()])

      expect(iceberg.depsLoads.count).toBe(0)
      expect(parquet).toHaveLength(1)
    })

    it('posts the loader\'s own reason when the table cannot be drawn', async () => {
      injectIcebergDeps(layer, () => {
        throw Object.assign(new Error('no geometry'), { noticeReason: 'noGeometry' })
      })
      await layer.setAssets([icebergAsset()])

      expect(map.sources.has('stac-iceberg-0')).toBe(false)
      expect(lastNotice()).toEqual({ format: 'iceberg', reason: 'noGeometry' })
    })

    it('posts a generic error notice for any other failure', async () => {
      injectIcebergDeps(layer, () => { throw new Error('network down') })
      await layer.setAssets([icebergAsset()])

      expect(lastNotice()).toEqual({ format: 'iceberg', reason: 'error' })
    })

    describe('paging', () => {
      const pageOf = offset => ({
        type: 'FeatureCollection',
        features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [offset, 0] }, properties: {} }],
      })
      const byOffset = (url, options) => ok({ featureCollection: pageOf(options.offset) })
      // The map's own source object. The layer swaps its data in place.
      const sourceOf = () => {
        const source = map.sources.get('stac-iceberg-0')
        source.setData = vi.fn()
        return source
      }
      const deferred = () => {
        let resolve
        let reject
        const promise = new Promise((res, rej) => { resolve = res; reject = rej })
        return { promise, resolve, reject }
      }

      it('draws the first page by default', async () => {
        const calls = injectIcebergDeps(layer, byOffset)
        await layer.setAssets([icebergAsset()])

        expect(calls.opts[0].offset).toBe(0)
      })

      it('swaps the page into the source without tearing the overlay down', async () => {
        const calls = injectIcebergDeps(layer, byOffset)
        await layer.setAssets([icebergAsset()])
        const source = sourceOf()
        const layerIds = [...layer._overlayLayerIds]

        await layer.setIcebergView({ offset: 1000 })

        expect(calls.opts.map(o => o.offset)).toEqual([0, 1000])
        expect(source.setData).toHaveBeenCalledTimes(1)
        expect(source.setData).toHaveBeenCalledWith(pageOf(1000))
        expect(layer._overlayLayerIds).toEqual(layerIds)
        expect(map.sources.get('stac-iceberg-0')).toBe(source)
      })

      it('does nothing when the page is the one already drawn', async () => {
        const calls = injectIcebergDeps(layer, byOffset)
        await layer.setAssets([icebergAsset()])
        const source = sourceOf()

        await layer.setIcebergView({ offset: 0 })

        expect(calls).toHaveLength(1)
        expect(source.setData).not.toHaveBeenCalled()
      })

      it('shows a page the reader returns to from the cache without reading it again', async () => {
        const calls = injectIcebergDeps(layer, byOffset)
        await layer.setAssets([icebergAsset()])
        const source = sourceOf()
        await layer.setIcebergView({ offset: 1000 })

        await layer.setIcebergView({ offset: 0 })

        expect(calls.opts.map(o => o.offset)).toEqual([0, 1000])
        expect(source.setData).toHaveBeenLastCalledWith(pageOf(0))
      })

      it('keeps the style fields and the other options on a later page', async () => {
        const calls = injectIcebergDeps(layer, byOffset)
        await layer.setAssets([icebergAsset({ 'table:primary_geometry': 'geom', 'iceberg:current_snapshot_id': '42' })])
        sourceOf()

        await layer.setIcebergView({ offset: 2000 })

        expect(calls.opts[1]).toMatchObject({ offset: 2000, geometryColumn: 'geom', snapshotId: '42' })
      })

      it('drops a page that finishes after a newer one', async () => {
        const slow = deferred()
        injectIcebergDeps(layer, (url, options) => (options.offset === 1000 ? slow.promise : byOffset(url, options)))
        await layer.setAssets([icebergAsset()])
        const source = sourceOf()

        const first = layer.setIcebergView({ offset: 1000 })
        await layer.setIcebergView({ offset: 2000 })
        slow.resolve(ok({ featureCollection: pageOf(1000) }))
        await first

        expect(source.setData).toHaveBeenCalledTimes(1)
        expect(source.setData).toHaveBeenCalledWith(pageOf(2000))
      })

      it('aborts the read of a page the reader has left', async () => {
        const signals = []
        injectIcebergDeps(layer, (url, options) => {
          signals.push(options.signal)
          return options.offset === 0 ? ok() : new Promise(() => {})
        })
        await layer.setAssets([icebergAsset()])
        sourceOf()

        layer.setIcebergView({ offset: 1000 })
        layer.setIcebergView({ offset: 2000 })
        // The loader runs a microtask after the layer starts a read.
        await new Promise(resolve => { setTimeout(resolve, 0) })

        expect(signals).toHaveLength(3)
        expect(signals[1].aborted).toBe(true)
        expect(signals[2].aborted).toBe(false)
      })

      it('keeps the page on screen and posts an error when a new page fails', async () => {
        injectIcebergDeps(layer, (url, options) => {
          if (options.offset === 1000) {throw new Error('network down')}
          return byOffset(url, options)
        })
        await layer.setAssets([icebergAsset()])
        const source = sourceOf()
        vi.spyOn(console, 'warn').mockImplementation(() => {})

        await layer.setIcebergView({ offset: 1000 })

        expect(source.setData).not.toHaveBeenCalled()
        expect(lastNotice()).toEqual({ format: 'iceberg', reason: 'error' })
      })

      it('clears that error when a later page loads', async () => {
        injectIcebergDeps(layer, (url, options) => {
          if (options.offset === 1000) {throw new Error('network down')}
          return byOffset(url, options)
        })
        await layer.setAssets([icebergAsset()])
        sourceOf()
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        await layer.setIcebergView({ offset: 1000 })

        await layer.setIcebergView({ offset: 2000 })

        expect(failureNotice(lastNotice())).toBeNull()
      })

      it('draws a page change that arrives while the first draw is still reading', async () => {
        const firstRead = deferred()
        const calls = injectIcebergDeps(layer, (url, options) => (options.offset === 0 ? firstRead.promise : byOffset(url, options)))
        // A MapLibre geojson source has setData. The plain mock source does not.
        const addSource = map.addSource.bind(map)
        const setData = vi.fn()
        map.addSource = (id, spec) => {
          addSource(id, spec)
          map.sources.get(id).setData = setData
        }
        const drawing = layer.setAssets([icebergAsset()])
        await Promise.resolve()

        // No overlay exists yet, so the page is kept for the draw that is running.
        await layer.setIcebergView({ offset: 1000 })
        firstRead.resolve(ok({ featureCollection: pageOf(0) }))
        await drawing
        await new Promise(resolve => { setTimeout(resolve, 0) })

        expect(calls.opts.map(o => o.offset)).toEqual([0, 1000])
        expect(setData).toHaveBeenCalledTimes(1)
        expect(setData).toHaveBeenCalledWith(pageOf(1000))
        expect(layer._icebergDrawnView).toBe(`1000|${layer._icebergMaxRows}|||`)
      })

      it('starts a later draw on the page the reader chose', async () => {
        const calls = injectIcebergDeps(layer, byOffset)
        await layer.setIcebergView({ offset: 2000 })

        await layer.setAssets([icebergAsset()])

        expect(calls.opts[0].offset).toBe(2000)
        expect(map.sources.get('stac-iceberg-0').data).toEqual(pageOf(2000))
      })

      it('leaves a tile asset alone when the page changes', async () => {
        const calls = injectIcebergDeps(layer, byOffset)
        await layer.setAssets([
          icebergAsset(),
          { href: 'https://example.com/fields.pmtiles', type: 'application/vnd.pmtiles', title: 'Fields' },
        ])

        await layer.setIcebergView({ offset: 1000 })

        expect(calls.depsLoads.count).toBe(0)
        expect(map.sources.has('stac-iceberg-0')).toBe(false)
      })

      const EMPTY = { type: 'FeatureCollection', features: [] }

      it('draws the rows a filter matches and reads them with the condition', async () => {
        const calls = injectIcebergDeps(layer, (url, options) => ok({
          featureCollection: options.where ? pageOf(7) : pageOf(options.offset),
        }))
        await layer.setAssets([icebergAsset()])
        const source = sourceOf()

        await layer.setIcebergView({ offset: 0, where: "name = 'a'" })

        expect(calls.opts.at(-1)).toMatchObject({ offset: 0, where: "name = 'a'" })
        expect(source.setData).toHaveBeenCalledWith(pageOf(7))
      })

      it('does nothing when neither the page nor the condition changed', async () => {
        const calls = injectIcebergDeps(layer, byOffset)
        await layer.setAssets([icebergAsset()])
        sourceOf()

        await layer.setIcebergView({ offset: 0, where: '' })
        await layer.setIcebergView({ offset: 0 })
        await layer.setIcebergView()

        expect(calls).toHaveLength(1)
      })

      it('keeps a filtered page apart from the same page of the whole table', async () => {
        const calls = injectIcebergDeps(layer, (url, options) => ok({
          featureCollection: pageOf(options.where ? -1 : options.offset),
        }))
        await layer.setAssets([icebergAsset()])
        const source = sourceOf()
        await layer.setIcebergView({ where: "name = 'a'" })

        await layer.setIcebergView({ where: '' })

        // The whole table's page one is still in the cache. It is not read again.
        expect(calls).toHaveLength(2)
        expect(source.setData).toHaveBeenLastCalledWith(pageOf(0))
      })

      it('reads a filter that arrived during the first draw', async () => {
        const firstRead = deferred()
        const calls = injectIcebergDeps(layer, (url, options) => (options.where ? ok({ featureCollection: pageOf(7) }) : firstRead.promise))
        const setData = vi.fn()
        const addSource = map.addSource.bind(map)
        map.addSource = (id, spec) => { addSource(id, spec); map.sources.get(id).setData = setData }
        const drawing = layer.setAssets([icebergAsset()])
        await Promise.resolve()

        await layer.setIcebergView({ where: "name = 'a'" })
        firstRead.resolve(ok({ featureCollection: pageOf(0) }))
        await drawing
        await new Promise(resolve => { setTimeout(resolve, 0) })

        expect(calls.opts.map(o => o.where)).toEqual(['', "name = 'a'"])
        expect(setData).toHaveBeenCalledWith(pageOf(7))
      })

      it('warns when the rows in the result have no geometry, and empties the map', async () => {
        injectIcebergDeps(layer, (url, options) => ok({ featureCollection: options.where ? EMPTY : pageOf(0) }))
        await layer.setAssets([icebergAsset()])
        const source = sourceOf()

        await layer.setIcebergView({ where: "name = 'nothing'" })

        expect(source.setData).toHaveBeenCalledWith(EMPTY)
        expect(lastNotice()).toEqual({ format: 'iceberg', reason: 'noGeometryInRows' })
      })

      it('warns about the first draw too when its rows have no geometry', async () => {
        injectIcebergDeps(layer, () => ok({ featureCollection: EMPTY }))
        await layer.setAssets([icebergAsset()])

        expect(map.sources.has('stac-iceberg-0')).toBe(true)
        expect(lastNotice()).toEqual({ format: 'iceberg', reason: 'noGeometryInRows' })
      })

      it('clears that warning when rows with a geometry come back', async () => {
        injectIcebergDeps(layer, (url, options) => ok({ featureCollection: options.where ? EMPTY : pageOf(0) }))
        await layer.setAssets([icebergAsset()])
        sourceOf()
        await layer.setIcebergView({ where: "name = 'nothing'" })

        await layer.setIcebergView({ where: '' })

        expect(failureNotice(lastNotice())).toBeNull()
      })

      it('does not warn when the rows have a geometry', async () => {
        injectIcebergDeps(layer, byOffset)
        await layer.setAssets([icebergAsset()])

        expect(failureNotices(notices.filter(Boolean))).toEqual([])
      })

      it('keeps the rows on screen and posts an error when a filter fails', async () => {
        injectIcebergDeps(layer, (url, options) => {
          if (options.where) {throw new SyntaxError('Expected expression')}
          return byOffset(url, options)
        })
        await layer.setAssets([icebergAsset()])
        const source = sourceOf()
        vi.spyOn(console, 'warn').mockImplementation(() => {})

        await layer.setIcebergView({ where: '= =' })

        expect(source.setData).not.toHaveBeenCalled()
        expect(lastNotice()).toEqual({ format: 'iceberg', reason: 'error' })
      })

      it('reads the snapshot the reader chose, over the one the collection names', async () => {
        const calls = injectIcebergDeps(layer, (url, options) => ok({
          featureCollection: pageOf(options.snapshotId === '5' ? 5 : 0),
        }))
        await layer.setAssets([icebergAsset({ 'iceberg:current_snapshot_id': '7' })])
        const source = sourceOf()

        await layer.setIcebergView({ snapshotId: '5' })

        expect(calls.opts.map(o => o.snapshotId)).toEqual(['7', '5'])
        expect(source.setData).toHaveBeenCalledWith(pageOf(5))
      })

      it('goes back to the collection\'s snapshot when the choice is cleared', async () => {
        const calls = injectIcebergDeps(layer, (url, options) => ok({
          featureCollection: pageOf(options.snapshotId === '5' ? 5 : 0),
        }))
        await layer.setAssets([icebergAsset({ 'iceberg:current_snapshot_id': '7' })])
        const source = sourceOf()
        await layer.setIcebergView({ snapshotId: '5' })

        await layer.setIcebergView({ snapshotId: '' })

        // The first draw is cached, so the way back needs no read.
        expect(calls).toHaveLength(2)
        expect(source.setData).toHaveBeenLastCalledWith(pageOf(0))
      })

      it('keeps the same page of two snapshots apart', async () => {
        const calls = injectIcebergDeps(layer, (url, options) => ok({ featureCollection: pageOf(Number(options.snapshotId || 0)) }))
        await layer.setAssets([icebergAsset()])
        const source = sourceOf()

        await layer.setIcebergView({ snapshotId: '5' })
        await layer.setIcebergView({ snapshotId: '6' })
        await layer.setIcebergView({ snapshotId: '5' })

        expect(calls.opts.map(o => o.snapshotId)).toEqual([undefined, '5', '6'])
        expect(source.setData).toHaveBeenLastCalledWith(pageOf(5))
      })

      it('does nothing when the snapshot is the one already drawn', async () => {
        const calls = injectIcebergDeps(layer, byOffset)
        await layer.setAssets([icebergAsset()])
        sourceOf()
        await layer.setIcebergView({ snapshotId: '5' })

        await layer.setIcebergView({ snapshotId: '5' })

        expect(calls).toHaveLength(2)
      })

      it('redraws the current page after a basemap or style change', async () => {
        const calls = injectIcebergDeps(layer, byOffset)
        await layer.setAssets([icebergAsset()])
        sourceOf()
        await layer.setIcebergView({ offset: 1000 })

        layer._assetsSig = null
        await layer.setAssets([icebergAsset()])

        // Page 1000 comes from the cache, so no third read.
        expect(calls.opts.map(o => o.offset)).toEqual([0, 1000])
        expect(map.sources.get('stac-iceberg-0').data).toEqual(pageOf(1000))
      })
    })
  })

  // Exercises the epoch guard in the tile path (_addTileAssets and helpers) by
  // gating the mocked pm.getHeader() on a promise — the same interleaving the
  // parquet race test pins, but across the PMTiles awaits (todo 008).
  describe('tile path epoch race', () => {
    beforeEach(() => {
      pmtilesTestHooks.header = null
      pmtilesTestHooks.metadata = null
    })

    it('a stale PMTiles continuation cannot replace the newer call\'s source and layers', async () => {
      let release
      let reached
      const headerStarted = new Promise(resolve => { reached = resolve })
      const gate = new Promise(resolve => { release = resolve })
      pmtilesTestHooks.header = async (url) => {
        if (url.includes('slow')) {
          reached()
          await gate
        }
        return { tileType: 1 }
      }
      pmtilesTestHooks.metadata = async () => ({ vector_layers: [{ id: 'roads' }] })

      const slowPmtiles = {
        href: 'https://example.com/slow.pmtiles',
        type: 'application/vnd.pmtiles',
        title: 'Slow PMTiles',
      }
      const first = layer.setAssets([slowPmtiles])
      await headerStarted // call A is now suspended inside pm.getHeader()
      const second = layer.setAssets([xyzVectorAsset()])
      await second
      release()
      await first

      // The newer call's state wins: its meta entry, its XYZ source spec (not
      // a stale pmtiles:// re-add), and exactly its three default layers —
      // no duplicates pushed by A's continuation.
      expect(layer._overlayAssetMeta).toHaveLength(1)
      expect(layer._overlayAssetMeta[0].title).toBe('Test tiles')
      const tileSources = [...map.sources.keys()].filter(id => id.startsWith('stac-tile-'))
      expect(tileSources).toEqual(['stac-tile-0'])
      expect(map.sources.get('stac-tile-0').tiles).toEqual(['https://example.com/tiles/{z}/{x}/{y}.pbf'])
      expect(layer._overlayLayerIds).toEqual([
        'stac-tile-0-default-fill',
        'stac-tile-0-default-line',
        'stac-tile-0-default-point',
      ])
    })
  })

  describe('tile server resolution', () => {
    // The central tile server resolves a PMTiles archive URL to a tileset via
    // lookup.json, then serves vector tiles from a TileJSON document. These
    // exercise StacMapLayer._addTileServerSource/_addTileAssets: a hit draws
    // one vector source and never touches the PMTiles header; anything else
    // (a miss, a failed TileJSON fetch, a raster tileset, a disagreeing
    // `portolan:source`, or the feature being off) falls back to the direct
    // pmtiles:// path the other describe blocks exercise.
    const TILE_SERVER = 'https://tiles.test'
    const okJson = (body) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) })
    const notOk = () => Promise.resolve({ ok: false })
    const pmtilesAsset = (href) => ({
      href,
      type: 'application/vnd.pmtiles',
      title: 'Fields',
    })

    let notices
    let fetchMock
    const lastNotice = () => notices[notices.length - 1]

    beforeEach(() => {
      resetLookupCache()
      pmtilesTestHooks.header = null
      pmtilesTestHooks.metadata = () => ({ vector_layers: [{ id: 'fields' }] })
      notices = []
      fetchMock = vi.fn(() => notOk())
      vi.stubGlobal('fetch', fetchMock)
      layer = new StacMapLayer(map, {
        tileServerUrl: TILE_SERVER,
        onVectorNotice: n => notices.push(n),
      })
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('adds one vector source from a resolved tileset and never reads the PMTiles header', async () => {
      const href = 'https://example.com/fields.pmtiles'
      const headerSpy = vi.fn(() => ({ tileType: 1 }))
      pmtilesTestHooks.header = headerSpy
      fetchMock.mockImplementation((url) => {
        if (url.includes('/lookup.json')) {
          return okJson({ by_href: { [href]: ['tileset-1'] } })
        }
        return okJson({
          vector_layers: [{ id: 'fields' }],
          'portolan:source': href,
          tiles: [`${TILE_SERVER}/vector/tileset-1/{z}/{x}/{y}.mvt`],
          minzoom: 0,
          maxzoom: 14,
        })
      })

      await layer.setAssets([pmtilesAsset(href)])

      const tileSources = [...map.sources.keys()].filter(id => id.startsWith('stac-tile-'))
      expect(tileSources).toEqual(['stac-tile-0'])
      // The TileJSON is inlined, not referenced by url, so MapLibre does not
      // fetch the same document a second time.
      expect(map.sources.get('stac-tile-0')).toEqual({
        type: 'vector',
        tiles: [`${TILE_SERVER}/vector/tileset-1/{z}/{x}/{y}.mvt`],
        minzoom: 0,
        maxzoom: 14,
      })
      expect(headerSpy).not.toHaveBeenCalled()
      // The source alone proves little. _addOverlaySource runs before the
      // rest of _addTileServerSource, so a throw after it leaves the source
      // on the map with no layer to draw it, and _addTileAssets swallows
      // that throw. Assert the layer the source exists for.
      const tileLayers = [...map.layers.keys()].filter(id => id.startsWith('stac-tile-0'))
      expect(tileLayers.length).toBeGreaterThan(0)
    })

    // The service can resolve an archive and then fail to serve its tiles.
    // The lookup and the TileJSON are static documents, and the tiles come
    // from the gateway, so the gateway alone can fail after the map commits.
    describe('tiles that fail after the source lands', () => {
      const href = 'https://example.com/fields.pmtiles'

      function serveTileServer() {
        fetchMock.mockImplementation((url) => {
          if (url.includes('/lookup')) {
            return okJson({ by_href: { [href]: ['tileset-1'] } })
          }
          return okJson({
            vector_layers: [{ id: 'fields' }],
            'portolan:source': href,
            tiles: [`${TILE_SERVER}/vector/tileset-1/{z}/{x}/{y}.mvt`],
          })
        })
      }

      it('registers one error listener across rebuilds', async () => {
        serveTileServer()
        await layer.setAssets([pmtilesAsset(href)])
        expect(map.listeners.get('error')).toHaveLength(1)

        // A basemap or style switch tears the overlays down and re-adds
        // them, which runs _addTileServerSource again for the same map.
        await layer.readdAfterStyleChange()
        await layer.readdAfterStyleChange()
        expect(map.listeners.get('error')).toHaveLength(1)
      })

      it('reads the archive directly after a tile error', async () => {
        serveTileServer()
        await layer.setAssets([pmtilesAsset(href)])
        expect(map.sources.get('stac-tile-0').type).toBe('vector')
        expect(isTileServerUnusable(href)).toBe(false)

        pmtilesTestHooks.header = () => ({ tileType: 1 })
        map.fire('error', { sourceId: 'stac-tile-0', error: new Error('tile 500') })
        // The handler rebuilds, which awaits. Let it settle.
        await new Promise(resolve => setTimeout(resolve, 0))

        expect(isTileServerUnusable(href)).toBe(true)
        expect(map.sources.get('stac-tile-0').url).toBe(`pmtiles://${href}`)
      })

      it('ignores an error from a source it does not serve', async () => {
        serveTileServer()
        await layer.setAssets([pmtilesAsset(href)])

        map.fire('error', { sourceId: 'some-basemap', error: new Error('nope') })
        map.fire('error', { error: new Error('no source at all') })
        await new Promise(resolve => setTimeout(resolve, 0))

        expect(isTileServerUnusable(href)).toBe(false)
        expect(map.sources.get('stac-tile-0').type).toBe('vector')
      })

      it('reports a notice instead of falling back when the reader forbids it', async () => {
        layer = new StacMapLayer(map, {
          tileServerUrl: TILE_SERVER,
          tileServerFallbackToPmtiles: false,
          onVectorNotice: n => notices.push(n),
        })
        serveTileServer()
        await layer.setAssets([pmtilesAsset(href)])

        map.fire('error', { sourceId: 'stac-tile-0', error: new Error('tile 500') })
        await new Promise(resolve => setTimeout(resolve, 0))

        expect(lastNotice()).toEqual({ reason: VECTOR_NOTICE_TILE_SERVER })
        expect(isTileServerUnusable(href)).toBe(false)
      })
    })

    it('falls back to the pmtiles:// source on a lookup miss', async () => {
      const href = 'https://example.com/fields.pmtiles'
      fetchMock.mockImplementation((url) => {
        if (url.includes('/lookup.json')) {
          return okJson({ by_href: {} })
        }
        return notOk()
      })

      await layer.setAssets([pmtilesAsset(href)])

      expect(map.sources.get('stac-tile-0')).toEqual({ type: 'vector', url: `pmtiles://${href}` })
    })

    it('falls back to the pmtiles:// source when the TileJSON fetch fails', async () => {
      const href = 'https://example.com/fields.pmtiles'
      fetchMock.mockImplementation((url) => {
        if (url.includes('/lookup.json')) {
          return okJson({ by_href: { [href]: ['tileset-1'] } })
        }
        return notOk()
      })

      await layer.setAssets([pmtilesAsset(href)])

      expect(map.sources.get('stac-tile-0')).toEqual({ type: 'vector', url: `pmtiles://${href}` })
    })

    it('falls back to the pmtiles:// source when the TileJSON has no vector_layers', async () => {
      const href = 'https://example.com/fields.pmtiles'
      fetchMock.mockImplementation((url) => {
        if (url.includes('/lookup.json')) {
          return okJson({ by_href: { [href]: ['tileset-1'] } })
        }
        return okJson({ tiles: ['https://tiles.test/x/{z}/{x}/{y}.pbf'] })
      })

      await layer.setAssets([pmtilesAsset(href)])

      expect(map.sources.get('stac-tile-0')).toEqual({ type: 'vector', url: `pmtiles://${href}` })
    })

    it('falls back to the pmtiles:// source when portolan:source disagrees with the asset href', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const href = 'https://example.com/fields.pmtiles'
      fetchMock.mockImplementation((url) => {
        if (url.includes('/lookup.json')) {
          return okJson({ by_href: { [href]: ['tileset-1'] } })
        }
        return okJson({ vector_layers: [{ id: 'fields' }], 'portolan:source': 'https://example.com/other.pmtiles' })
      })

      await layer.setAssets([pmtilesAsset(href)])

      expect(map.sources.get('stac-tile-0')).toEqual({ type: 'vector', url: `pmtiles://${href}` })
      warn.mockRestore()
    })

    it('never fetches the lookup and goes straight to PMTiles when tileServerUrl is null', async () => {
      layer = new StacMapLayer(map, {
        tileServerUrl: null,
        onVectorNotice: n => notices.push(n),
      })
      const href = 'https://example.com/fields.pmtiles'

      await layer.setAssets([pmtilesAsset(href)])

      expect(fetchMock).not.toHaveBeenCalled()
      expect(map.sources.get('stac-tile-0')).toEqual({ type: 'vector', url: `pmtiles://${href}` })
    })

    it('posts a tileServer notice and adds no source when fallback is disabled', async () => {
      layer = new StacMapLayer(map, {
        tileServerUrl: TILE_SERVER,
        tileServerFallbackToPmtiles: false,
        onVectorNotice: n => notices.push(n),
      })
      const href = 'https://example.com/fields.pmtiles'
      fetchMock.mockImplementation((url) => {
        if (url.includes('/lookup.json')) {
          return okJson({ by_href: {} })
        }
        return notOk()
      })

      await layer.setAssets([pmtilesAsset(href)])

      const tileSources = [...map.sources.keys()].filter(id => id.startsWith('stac-tile-'))
      expect(tileSources).toEqual([])
      expect(lastNotice()).toEqual({ reason: 'tileServer' })
    })

    it('a stale tile-server continuation cannot replace the newer call\'s source and layers', async () => {
      let release
      let reached
      const lookupStarted = new Promise(resolve => { reached = resolve })
      const gate = new Promise(resolve => { release = resolve })
      let lookupCalls = 0
      fetchMock.mockImplementation((url) => {
        if (url.includes('/lookup.json') && lookupCalls === 0) {
          lookupCalls++
          reached()
          return gate.then(() => ({ ok: true, json: () => Promise.resolve({ by_href: {} }) }))
        }
        return notOk()
      })

      const first = layer.setAssets([pmtilesAsset('https://example.com/slow.pmtiles')])
      await lookupStarted // call A is now suspended inside the lookup fetch
      const second = layer.setAssets([xyzVectorAsset()])
      await second
      release()
      await first

      // The newer call's state wins, exactly as in the PMTiles-header race
      // above: its meta entry, its XYZ source spec, and exactly its three
      // default layers — nothing pushed by A's continuation.
      expect(layer._overlayAssetMeta).toHaveLength(1)
      expect(layer._overlayAssetMeta[0].title).toBe('Test tiles')
      const tileSources = [...map.sources.keys()].filter(id => id.startsWith('stac-tile-'))
      expect(tileSources).toEqual(['stac-tile-0'])
      expect(map.sources.get('stac-tile-0').tiles).toEqual(['https://example.com/tiles/{z}/{x}/{y}.pbf'])
      expect(layer._overlayLayerIds).toEqual([
        'stac-tile-0-default-fill',
        'stac-tile-0-default-line',
        'stac-tile-0-default-point',
      ])
    })

    it('binds a style naming the pmtiles archive URL to a tile-server-backed source', async () => {
      const href = 'https://example.com/fields.pmtiles'
      fetchMock.mockImplementation((url) => {
        if (url.includes('/lookup.json')) {
          return okJson({ by_href: { [href]: ['tileset-1'] } })
        }
        return okJson({
          vector_layers: [{ id: 'fields' }],
          'portolan:source': href,
          tiles: [`${TILE_SERVER}/vector/tileset-1/{z}/{x}/{y}.mvt`],
        })
      })
      await layer.setAssets([pmtilesAsset(href)])

      layer.applyGlStyle({
        version: 8,
        sources: { data: { type: 'vector', url: `pmtiles://${href}` } },
        layers: [{
          id: 'fields-fill',
          type: 'fill',
          source: 'data',
          'source-layer': 'fields',
          paint: { 'fill-color': '#0f0' },
        }],
      })

      expect(layer._overlayLayerIds).toEqual(['fields-fill'])
      const styled = map.layers.get('fields-fill')
      expect(styled.source).toBe('stac-tile-0')
      expect(styled['source-layer']).toBe('fields')
    })
  })

  // The raster branch of the same service: `by_raster_href` resolves a COG,
  // a Zarr store or a collection's item mirror to a rendered tileset, and the
  // map draws its XYZ tiles instead of decoding the file itself.
  describe('server-rendered raster tiles', () => {
    const TILE_SERVER = 'https://tiles.test'
    const okJson = (body) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) })
    const notOk = () => Promise.resolve({ ok: false })
    const COG = 'https://example.com/overview.tif'
    const MIRROR = 'https://example.com/items.parquet'
    const cogRecord = { id: 'cat/col/overview', kind: 'cog', presets: ['natural', 'nir'] }
    const mosaicRecord = { id: 'cat/col/mosaic', kind: 'cog-mosaic', presets: ['natural'] }

    const tilesOf = (id, preset) => [`${TILE_SERVER}/raster/${id}/${preset}/{z}/{x}/{y}.png`]

    const mirrorAsset = () => ({
      href: MIRROR,
      type: 'application/vnd.apache.parquet',
      roles: ['collection-mirror'],
      title: 'Items',
      getAbsoluteUrl: () => MIRROR,
    })

    // The same mirror as a real catalog publishes it: keyed
    // `geoparquet-items` and roled for metadata, never `collection-mirror`.
    // Taken from planet-disasterdata's nepal-flash-flood post-event
    // PlanetScope collection, whose served mosaic the browser missed.
    const keyedMirrorAsset = (roles = ['metadata', 'stac-items']) => ({
      href: MIRROR,
      type: 'application/vnd.apache.parquet',
      roles,
      title: 'Items',
      getKey: () => 'geoparquet-items',
      getAbsoluteUrl: () => MIRROR,
    })

    // The service, as these tests need it: a lookup document carrying the
    // raster index, and one raster TileJSON for every preset of every record.
    function serveRasters(records, tilejson = {}) {
      return vi.fn((url) => {
        if (url.includes('/lookup')) {
          return okJson({ by_href: {}, by_raster_href: records })
        }
        if (url.includes('/tilejson.json')) {
          return okJson(tilejson[url] ?? notFound)
        }
        return notOk()
      })
    }
    const notFound = null

    let notices
    let fetchMock
    const lastNotice = () => notices[notices.length - 1]
    const cogIds = l => l.getAssetOverlays().filter(o => o.type === 'deckgl').map(o => o.id)
    const rasterSources = () => [...map.sources.keys()].filter(id => id.startsWith('stac-raster-'))

    beforeEach(() => {
      resetLookupCache()
      pmtilesTestHooks.header = null
      pmtilesTestHooks.metadata = null
      notices = []
      map.getZoom = () => 12
      layer = new StacMapLayer(map, {
        tileServerUrl: TILE_SERVER,
        onVectorNotice: n => notices.push(n),
      })
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    function serve(records, tilejson) {
      fetchMock = serveRasters(records, tilejson)
      vi.stubGlobal('fetch', fetchMock)
    }

    it('draws the service tiles and leaves the COG undecoded', async () => {
      const url = `${TILE_SERVER}/raster/cat/col/overview/natural/tilejson.json`
      serve({ [COG]: [cogRecord] }, {
        [url]: {
          tiles: tilesOf('cat/col/overview', 'natural'),
          minzoom: 0,
          maxzoom: 16,
          bounds: [-91, 38, -89, 39],
          tileSize: 256,
          'portolan:source': COG,
        },
      })
      const asset = cogAsset('overview')
      layer.setStac(fakeStac([asset]))

      await layer.setAssets([asset])

      expect(rasterSources()).toEqual(['stac-raster-0'])
      expect(map.sources.get('stac-raster-0')).toEqual({
        type: 'raster',
        tiles: tilesOf('cat/col/overview', 'natural'),
        tileSize: 256,
        minzoom: 0,
        maxzoom: 16,
        bounds: [-91, 38, -89, 39],
      })
      expect(map.layers.get('stac-raster-0-raster').type).toBe('raster')
      // The ranking: the service renders this asset, so the browser does not
      // decode the same pixels beside it.
      expect(cogIds(layer)).toEqual([])
      expect(fetchMock.mock.calls.map(c => c[0])).toContain(url)
    })

    // Only a mosaic has item footprints to draw: a record for one COG renders
    // that file, and the file is not an index of anything.
    it('draws no footprints for a single rendered COG', async () => {
      const url = `${TILE_SERVER}/raster/cat/col/overview/natural/tilejson.json`
      serve({ [COG]: [cogRecord] }, {
        [url]: { tiles: tilesOf('cat/col/overview', 'natural'), 'portolan:source': COG },
      })
      const read = []
      layer._loadParquetDeps = async () => ({
        loadMirrorFootprints: async (u) => { read.push(u); return null },
      })
      const asset = cogAsset('overview')
      layer.setStac(fakeStac([asset]))

      await layer.setAssets([asset])
      await layer._footprintPending

      expect(read).toEqual([])
      expect(layer.getMosaicFootprintLayerIds()).toEqual([])
    })

    it('requests the preset the reader configured', async () => {
      const url = `${TILE_SERVER}/raster/cat/col/overview/nir/tilejson.json`
      serve({ [COG]: [cogRecord] }, {
        [url]: { tiles: tilesOf('cat/col/overview', 'nir'), 'portolan:source': COG },
      })
      layer = new StacMapLayer(map, {
        tileServerUrl: TILE_SERVER,
        rasterPreset: 'nir',
        onVectorNotice: n => notices.push(n),
      })
      const asset = cogAsset('overview')
      layer.setStac(fakeStac([asset]))

      await layer.setAssets([asset])

      expect(map.sources.get('stac-raster-0').tiles).toEqual(tilesOf('cat/col/overview', 'nir'))
    })

    // The same disagreement the vector path refuses: the lookup and the
    // tileset do not name the same source, so the tiles are left alone and
    // the browser decodes the file itself. The service guarantees that
    // `portolan:source` equals the key the record sits under, for every kind
    // of record, so this check is strict for a mosaic too (see below).
    it('decodes the COG when the TileJSON names another source', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const url = `${TILE_SERVER}/raster/cat/col/overview/natural/tilejson.json`
      serve({ [COG]: [cogRecord] }, {
        [url]: {
          tiles: tilesOf('cat/col/overview', 'natural'),
          'portolan:source': 'https://example.com/other.tif',
        },
      })
      const asset = cogAsset('overview')
      layer.setStac(fakeStac([asset]))

      await layer.setAssets([asset])

      expect(rasterSources()).toEqual([])
      expect(cogIds(layer)).toEqual(['overview'])
      warn.mockRestore()
    })

    // These tiles stand in for a decode of the publisher's own file, and
    // `portolan:source` is the only thing that ties them to it. A document
    // without the field makes an unverified claim, so it is refused as a
    // disagreeing one is. docs/options.md states the field as a requirement
    // for a self-hosted server, and there is no option to waive it.
    it('decodes the COG when the TileJSON names no source at all', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const url = `${TILE_SERVER}/raster/cat/col/overview/natural/tilejson.json`
      serve({ [COG]: [cogRecord] }, {
        [url]: { tiles: tilesOf('cat/col/overview', 'natural'), minzoom: 0, maxzoom: 16 },
      })
      const asset = cogAsset('overview')
      layer.setStac(fakeStac([asset]))

      await layer.setAssets([asset])

      expect(rasterSources()).toEqual([])
      expect(cogIds(layer)).toEqual(['overview'])
      warn.mockRestore()
    })

    it('decodes the COG when the raster TileJSON does not load', async () => {
      serve({ [COG]: [cogRecord] }, {})
      const asset = cogAsset('overview')
      layer.setStac(fakeStac([asset]))

      await layer.setAssets([asset])

      expect(rasterSources()).toEqual([])
      expect(cogIds(layer)).toEqual(['overview'])
    })

    it('reads no raster index when the service is switched off', async () => {
      fetchMock = vi.fn(() => notOk())
      vi.stubGlobal('fetch', fetchMock)
      layer = new StacMapLayer(map, { tileServerUrl: null })
      const asset = cogAsset('overview')
      layer.setStac(fakeStac([asset]))

      await layer.setAssets([asset])

      expect(fetchMock).not.toHaveBeenCalled()
      expect(cogIds(layer)).toEqual(['overview'])
    })

    // A mosaic of the whole collection is keyed by the item mirror it was
    // built from. It draws, it outranks a capped read of that mirror, and it
    // leaves the collection's own overview COG alone: that is the low-zoom
    // tier of the same ladder, not a second copy of the mosaic.
    describe('a mosaic keyed by the item mirror', () => {
      const url = `${TILE_SERVER}/raster/cat/col/mosaic/natural/tilejson.json`

      beforeEach(() => {
        serve({ [MIRROR]: [mosaicRecord] }, {
          [url]: {
            tiles: tilesOf('cat/col/mosaic', 'natural'),
            minzoom: 8,
            maxzoom: 17,
            'portolan:source': MIRROR,
          },
        })
      })

      it('draws the mosaic in place of a read of the mirror', async () => {
        const mirror = mirrorAsset()
        layer.setStac(fakeStac([mirror]))

        await layer.setAssets([mirror])

        expect(map.sources.get('stac-raster-0').tiles).toEqual(tilesOf('cat/col/mosaic', 'natural'))
        expect(layer._renderedKind).toBe('tiles')
        // The mirror is never downloaded: the tiles already show its items.
        expect(fetchMock.mock.calls.map(c => c[0])).not.toContain(MIRROR)
      })

      it('keeps the collection overview on the map beside it', async () => {
        const overview = cogAsset('overview')
        const mirror = mirrorAsset()
        layer.setStac(fakeStac([overview, mirror]))

        await layer.setAssets([overview, mirror])

        expect(rasterSources()).toEqual(['stac-raster-0'])
        expect(cogIds(layer)).toEqual(['overview'])
      })

      // The spec's role is a MUST and real catalogs break it. The service
      // resolves the mirror by role first and by key second for that reason,
      // so the browser asks about the same href rather than about nothing.
      it('is found by its key when the roles do not name it', async () => {
        const mirror = keyedMirrorAsset()
        layer.setStac(fakeStac([mirror]))

        await layer.setAssets([mirror])

        const read = fetchMock.mock.calls.map(c => c[0])
        expect(read.some(u => u.includes('/lookup'))).toBe(true)
        expect(map.sources.get('stac-raster-0')).toMatchObject({
          type: 'raster',
          tiles: tilesOf('cat/col/mosaic', 'natural'),
          minzoom: 8,
          maxzoom: 17,
        })
        expect(layer._renderedKind).toBe('tiles')
      })

      it('is found by an items role when the key is the publisher\'s own', async () => {
        const mirror = { ...keyedMirrorAsset(['stac-items']), getKey: () => 'scenes' }
        layer.setStac(fakeStac([mirror]))

        await layer.setAssets([mirror])

        expect(map.sources.get('stac-raster-0').tiles).toEqual(tilesOf('cat/col/mosaic', 'natural'))
      })

      // The budget is for tables that may be mirrors. A thumbnail or a style
      // is neither, and asking the service about one spends a read.
      it('leaves a table that is neither keyed nor roled as a mirror alone', async () => {
        const table = { ...keyedMirrorAsset(['data']), getKey: () => 'buildings' }
        layer.setStac(fakeStac([table]))

        await layer.setAssets([table])

        expect(fetchMock.mock.calls.map(c => c[0]).some(u => u.includes('/lookup'))).toBe(false)
        expect(rasterSources()).toEqual([])
      })

      // A collection that lists a band per asset must not spend the whole
      // lookup budget before it reaches the mirror: the mosaic covers every
      // item, so losing it costs the collection its tiles. The mirror is
      // probed first, whatever the declaration order, and the cap still
      // bounds the batch.
      it('is probed ahead of a long list of band assets', async () => {
        const bands = Array.from({ length: 9 }, (_, i) => cogAsset(`band${i}`))
        const mirror = mirrorAsset()
        layer.setStac(fakeStac([...bands, mirror]))

        await layer.setAssets([...bands, mirror])

        expect(map.sources.get('stac-raster-0').tiles).toEqual(tilesOf('cat/col/mosaic', 'natural'))
        const lookups = fetchMock.mock.calls.map(c => c[0]).filter(u => u.includes('/lookup'))
        expect(lookups.length).toBeLessThanOrEqual(8)
      })

      // The footprint tier: the same mirror the mosaic is keyed by, drawn as
      // outlines over the imagery so a reader can see the scene boundaries and
      // open one. It arrives after the draw, so each test awaits the read.
      describe('the footprint tier', () => {
        const FOOTPRINTS = {
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
            properties: { _itemId: 'scene-a', _itemUrl: 'https://example.com/items/a/a.json' },
          }],
        }

        const injectMirror = (data = FOOTPRINTS) => {
          const read = []
          layer._loadParquetDeps = async () => ({
            loadMirrorFootprints: async (url) => { read.push(url); return data },
          })
          return read
        }

        it('draws the footprints of the mosaiced collection', async () => {
          const read = injectMirror()
          const mirror = mirrorAsset()
          layer.setStac(fakeStac([mirror]))

          await layer.setAssets([mirror])
          await layer._footprintPending

          expect(read).toEqual([MIRROR])
          expect(map.sources.get('stac-mosaic-footprints-0')).toEqual({ type: 'geojson', data: FOOTPRINTS })
          expect(layer.getMosaicFootprintLayerIds()).toEqual([
            'stac-mosaic-footprints-0-fill',
            'stac-mosaic-footprints-0-line',
          ])
          // Thin, and barely filled: the imagery underneath is the point.
          expect(map.layers.get('stac-mosaic-footprints-0-line').paint['line-width']).toBe(1)
          expect(map.layers.get('stac-mosaic-footprints-0-fill').paint['fill-opacity']).toBeLessThan(0.1)
        })

        // The outlines are for picking a scene out of imagery, so they start
        // where the scenes are worth picking out. See footprintTierZoom.
        it('holds the footprints back to the imagery zooms', async () => {
          injectMirror()
          const mirror = mirrorAsset()
          layer.setStac(fakeStac([mirror]))

          await layer.setAssets([mirror])
          await layer._footprintPending

          // This mosaic reports minzoom 8 and maxzoom 17.
          expect(map.layers.get('stac-mosaic-footprints-0-line').minzoom).toBe(8)
          expect(map.layers.get('stac-mosaic-footprints-0-fill').minzoom).toBe(8)
        })

        // A collection may ship more than one table that the widened rule
        // matches. The service reads one of them as the mirror, so a second
        // request would ask about a mosaic nobody keys on it.
        it('spends one lookup slot on a collection with two mirror-shaped tables', () => {
          const quads = {
            href: 'https://example.com/quads.parquet',
            type: 'application/vnd.apache.parquet',
            getKey: () => 'quads',
            getAbsoluteUrl: () => 'https://example.com/quads.parquet',
          }
          const mirror = keyedMirrorAsset()

          const hrefs = layer._rasterLookupCandidates([quads, mirror], fakeStac([quads, mirror]))

          expect(hrefs).toEqual([MIRROR])
        })

        it('prefers the table the publisher roled as the mirror', () => {
          const keyed = keyedMirrorAsset()
          const roled = {
            ...mirrorAsset(),
            href: 'https://example.com/roled.parquet',
            getAbsoluteUrl: () => 'https://example.com/roled.parquet',
          }

          const hrefs = layer._rasterLookupCandidates([keyed, roled], fakeStac([keyed, roled]))

          expect(hrefs).toEqual(['https://example.com/roled.parquet'])
        })

        it('tells the host once the tier is on the map, so it can bind a click', async () => {
          const bound = []
          layer = new StacMapLayer(map, {
            tileServerUrl: TILE_SERVER,
            onMosaicFootprints: () => bound.push(true),
          })
          injectMirror()
          const mirror = mirrorAsset()
          layer.setStac(fakeStac([mirror]))

          await layer.setAssets([mirror])
          await layer._footprintPending

          expect(bound).toEqual([true])
        })

        // Two separate facts. The pixels are wall to wall as soon as the
        // mosaic's tiles go on the map; the outlines need a mirror read that
        // can refuse. A host asking "does a mosaic draw here?" — the scene
        // search does — is told by the draw.
        it('reports the mosaic itself even where the footprint tier refuses the mirror', async () => {
          const seen = []
          layer = new StacMapLayer(map, {
            tileServerUrl: TILE_SERVER,
            onMosaic: () => seen.push(true),
          })
          layer._loadParquetDeps = async () => ({
            loadMirrorFootprints: async () => { throw new Error('mirror over the byte cap') },
          })
          const mirror = mirrorAsset()
          layer.setStac(fakeStac([mirror]))

          await layer.setAssets([mirror])
          await layer._footprintPending

          expect(seen).toEqual([true])
          expect(layer.getMosaicFootprintLayerIds()).toEqual([])
        })

        it('reads one mirror once, however often the collection is drawn', async () => {
          const read = injectMirror()
          const mirror = mirrorAsset()
          layer.setStac(fakeStac([mirror]))

          await layer.setAssets([mirror])
          await layer._footprintPending
          await layer.readdAfterStyleChange()
          await layer._footprintPending

          expect(read).toEqual([MIRROR])
          expect(layer.getMosaicFootprintLayerIds()).toHaveLength(2)
        })

        it('draws nothing when the mirror has no footprint to show', async () => {
          injectMirror({ type: 'FeatureCollection', features: [] })
          const mirror = mirrorAsset()
          layer.setStac(fakeStac([mirror]))

          await layer.setAssets([mirror])
          await layer._footprintPending

          expect(layer.getMosaicFootprintLayerIds()).toEqual([])
          expect(map.sources.has('stac-mosaic-footprints-0')).toBe(false)
        })

        it('keeps the imagery when the mirror cannot be read', async () => {
          const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
          layer._loadParquetDeps = async () => ({
            loadMirrorFootprints: async () => { throw new Error('network') },
          })
          const mirror = mirrorAsset()
          layer.setStac(fakeStac([mirror]))

          await layer.setAssets([mirror])
          await layer._footprintPending

          expect(layer.getMosaicFootprintLayerIds()).toEqual([])
          expect(map.sources.get('stac-raster-0').tiles).toEqual(tilesOf('cat/col/mosaic', 'natural'))
          warn.mockRestore()
        })

        // applyGlStyle clears the overlay layers without the teardown that
        // follows a new draw, so the ids have to go with them there too.
        it('forgets its layers when a style clears them', async () => {
          injectMirror()
          const mirror = mirrorAsset()
          layer.setStac(fakeStac([mirror]))
          await layer.setAssets([mirror])
          await layer._footprintPending

          layer._clearOverlayLayers()

          expect(layer.getMosaicFootprintLayerIds()).toEqual([])
          expect(layer._mosaicFootprintLayerIds).toEqual([])
        })

        it('holds two layer ids however many times the style changes', async () => {
          injectMirror()
          const mirror = mirrorAsset()
          layer.setStac(fakeStac([mirror]))
          await layer.setAssets([mirror])
          await layer._footprintPending
          await layer.readdAfterStyleChange()
          await layer._footprintPending
          await layer.readdAfterStyleChange()
          await layer._footprintPending

          expect(layer._mosaicFootprintLayerIds).toHaveLength(2)
        })

        // A mirror the reader cannot draw refuses the same way every time, and
        // reaching that answer costs a metadata read.
        it('reads a refusing mirror once', async () => {
          const read = injectMirror(null)
          const mirror = mirrorAsset()
          layer.setStac(fakeStac([mirror]))

          await layer.setAssets([mirror])
          await layer._footprintPending
          await layer.readdAfterStyleChange()
          await layer._footprintPending

          expect(read).toEqual([MIRROR])
          expect(layer.getMosaicFootprintLayerIds()).toEqual([])
        })

        it('drops its layers with the rest of the overlay', async () => {
          injectMirror()
          const mirror = mirrorAsset()
          layer.setStac(fakeStac([mirror]))
          await layer.setAssets([mirror])
          await layer._footprintPending

          layer._removeOverlayLayers()

          expect(layer.getMosaicFootprintLayerIds()).toEqual([])
          expect(map.layers.has('stac-mosaic-footprints-0-line')).toBe(false)
        })
      })

      // The service keys a mosaic by the item-mirror URL and reports that same
      // URL as `portolan:source` (tiles.portolan-sdi.org#47). A mosaic that
      // reports another source is a disagreement between the lookup and the
      // tileset, so it is refused like any other kind.
      it('draws nothing when the TileJSON names another source', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        serve({ [MIRROR]: [mosaicRecord] }, {
          [url]: {
            tiles: tilesOf('cat/col/mosaic', 'natural'),
            'portolan:source': 'https://example.com/other-items.parquet',
          },
        })
        const mirror = mirrorAsset()
        layer.setStac(fakeStac([mirror]))

        await layer.setAssets([mirror])

        expect(rasterSources()).toEqual([])
        warn.mockRestore()
      })
    })

    // The pickers read `_serverRasters`, and nothing refreshes them when a
    // probe resolves later, because nothing has to: setAssets awaits every
    // probe of the draw before _addCogAssets builds the list, and the layer
    // control rebuilds its own list from getAssetOverlays each time the user
    // opens it. This pins the ordering that makes the refresh unnecessary.
    it('builds the layer picker only after the probe settles', async () => {
      let release
      let reached
      const lookupStarted = new Promise(resolve => { reached = resolve })
      const gate = new Promise(resolve => { release = resolve })
      const url = `${TILE_SERVER}/raster/cat/col/overview/natural/tilejson.json`
      fetchMock = vi.fn((u) => {
        if (u.includes('/lookup')) {
          reached()
          return gate.then(() => ({
            ok: true,
            json: () => Promise.resolve({ by_raster_href: { [COG]: [cogRecord] } }),
          }))
        }
        if (u.includes('/tilejson.json')) {
          return okJson({ tiles: tilesOf('cat/col/overview', 'natural'), 'portolan:source': COG })
        }
        return notOk()
      })
      vi.stubGlobal('fetch', fetchMock)
      const asset = cogAsset('overview')
      layer.setStac(fakeStac([asset]))

      const draw = layer.setAssets([asset])
      await lookupStarted
      // Mid-draw the picker lists nothing, so it cannot list a stale entry:
      // the teardown cleared the list before the probe started.
      expect(cogIds(layer)).toEqual([])
      release()
      await draw

      // The settled draw lists the tiles, and no decode of the same file.
      expect(cogIds(layer)).toEqual([])
      expect(rasterSources()).toEqual(['stac-raster-0'])
      expect(layer.getAssetOverlays().map(o => o.type)).toEqual(['maplibre'])
    })

    // A navigation hands the layer the next STAC object before `setStac`
    // catches up. The probe must read the assets of that object, not the ones
    // the layer still holds, or it spends the budget on hrefs this draw never
    // shows.
    it('probes the assets of the stac it is handed, not the previous one', async () => {
      const url = `${TILE_SERVER}/raster/cat/col/mosaic/natural/tilejson.json`
      serve({ [MIRROR]: [mosaicRecord] }, {
        [url]: { tiles: tilesOf('cat/col/mosaic', 'natural'), 'portolan:source': MIRROR },
      })
      layer.setStac(fakeStac([cogAsset('previous-item')]))
      const next = fakeStac([mirrorAsset()])

      await layer.autoLoadVisualAssets(next)

      expect([...layer._serverRasterProbes.keys()]).toEqual([MIRROR])
      expect(map.sources.get('stac-raster-0').tiles).toEqual(tilesOf('cat/col/mosaic', 'natural'))
    })

    // A tileset the service holds back from low zooms draws nothing there,
    // and a blank map under a switched-on layer reads as a bug.
    describe('the zoom hold', () => {
      const url = `${TILE_SERVER}/raster/cat/col/mosaic/natural/tilejson.json`

      async function drawMosaic(zoom) {
        map.getZoom = () => zoom
        serve({ [MIRROR]: [mosaicRecord] }, {
          [url]: {
            tiles: tilesOf('cat/col/mosaic', 'natural'),
            minzoom: 8,
            maxzoom: 17,
            'portolan:source': MIRROR,
          },
        })
        const mirror = mirrorAsset()
        layer.setStac(fakeStac([mirror]))
        await layer.setAssets([mirror])
      }

      it('reports the zoom the tiles start at', async () => {
        await drawMosaic(4)

        expect(lastNotice()).toEqual({
          format: 'raster',
          reason: 'raster-zoom-in',
          minZoom: 8,
        })
      })

      it('says nothing where the tiles already draw', async () => {
        await drawMosaic(12)

        expect(failureNotices(notices).filter(Boolean)).toEqual([])
      })

      it('takes the notice down once the user zooms in', async () => {
        await drawMosaic(4)
        expect(lastNotice().reason).toBe('raster-zoom-in')

        map.getZoom = () => 9
        map.fire('zoomend', {})

        expect(lastNotice()).toBeNull()
      })

      it('registers one zoom listener and drops it on remove', async () => {
        await drawMosaic(4)
        expect(map.listeners.get('zoomend')).toHaveLength(1)

        await layer.readdAfterStyleChange()
        expect(map.listeners.get('zoomend')).toHaveLength(1)

        layer.remove()
        expect(map.listeners.get('zoomend')).toHaveLength(0)
      })
    })

    // A publisher's own raster endpoint. It needs no lookup at all, and it
    // wins over the service exactly as a publisher's vector endpoint does.
    it('draws a raster tile template the asset declares', async () => {
      fetchMock = vi.fn(() => notOk())
      vi.stubGlobal('fetch', fetchMock)
      const asset = {
        href: 'https://tiles.example.com/naip/{z}/{x}/{y}.png',
        type: 'image/png',
        title: 'NAIP',
        minzoom: 2,
        maxzoom: 18,
      }
      layer.setStac(fakeStac([asset]))

      await layer.setAssets([asset])

      expect(map.sources.get('stac-raster-0')).toEqual({
        type: 'raster',
        tiles: ['https://tiles.example.com/naip/{z}/{x}/{y}.png'],
        tileSize: 256,
        minzoom: 2,
        maxzoom: 18,
      })
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })
})

// Where the footprint tier starts, from a mosaic's own TileJSON. The seamless
// ladder puts its own three levels under the zoom the item pixels take over,
// which is six under the items' native zoom; the service derives a mosaic's
// maxzoom from that same resolution.
describe('footprintTierZoom', () => {
  it('starts nine levels under the mosaic maximum', () => {
    expect(footprintTierZoom({ minzoom: 0, maxzoom: 18 })).toBe(9)
    expect(footprintTierZoom({ minzoom: 4, maxzoom: 20 })).toBe(11)
  })

  it('never starts below the zoom the imagery itself starts at', () => {
    expect(footprintTierZoom({ minzoom: 10, maxzoom: 15 })).toBe(10)
    expect(footprintTierZoom({ minzoom: 8, maxzoom: 17 })).toBe(8)
  })

  it('reads a document with no zoom range as a MapLibre source would', () => {
    expect(footprintTierZoom({})).toBe(13)
    expect(footprintTierZoom(null)).toBe(13)
  })
})

// Clicking a footprint opens the scene. The URL comes from the mirror row, and
// the store turns it into a route the way it does for every other link of the
// catalog.
describe('MapView footprint navigation', () => {
  const ITEM = 'https://example.com/items/a/a.json'

  const context = (extra = {}) => {
    const pushed = []
    const cursor = { style: {} }
    const handlers = { click: [], mouseenter: [], mouseleave: [] }
    const map = {
      on: (type, a, b) => {
        const fn = typeof a === 'function' ? a : b
        const layer = typeof a === 'function' ? null : a
        handlers[type]?.push({ layer, fn })
      },
      getCanvas: () => cursor,
      queryRenderedFeatures: () => extra.features ?? [],
    }
    const vm = {
      map,
      stacLayer: {
        getMosaicFootprintLayerIds: () => extra.ids ?? ['fp-fill', 'fp-line'],
        // The scene search draws its answer over the same items. Where it has,
        // a click belongs to the panel and not to the item page.
        getSceneFootprintLayerIds: () => extra.sceneIds ?? [],
      },
      _footprintCursorLayers: new Set(),
      _footprintClickBound: false,
      $store: { getters: { toBrowserPath: url => `/external/${url.replace(/^https?:\/\//, '')}` } },
      $router: { push: path => pushed.push(path) },
    }
    vm.openStacItem = MapView.methods.openStacItem.bind(vm)
    vm._sceneFeaturesAt = MapView.methods._sceneFeaturesAt.bind(vm)
    vm.setup = () => MapView.methods._setupFootprintInteraction.call(vm)
    return { vm, pushed, handlers, cursor }
  }

  it('pushes the route of the item under the pointer', () => {
    const { vm, pushed, handlers } = context({
      features: [{ properties: { _itemId: 'a', _itemUrl: ITEM } }],
    })
    vm.setup()

    handlers.click[0].fn({ point: { x: 1, y: 2 } })

    expect(pushed).toEqual(['/external/example.com/items/a/a.json'])
  })

  it('stays on the page for a footprint whose row names no item page', () => {
    const { vm, pushed, handlers } = context({ features: [{ properties: { _itemId: 'a', _itemUrl: null } }] })
    vm.setup()

    handlers.click[0].fn({ point: { x: 1, y: 2 } })

    expect(pushed).toEqual([])
  })

  it('stays on the page for a click on no footprint', () => {
    const { vm, pushed, handlers } = context({ features: [] })
    vm.setup()

    handlers.click[0].fn({ point: { x: 1, y: 2 } })

    expect(pushed).toEqual([])
  })

  // The repo's own affordance for a clickable footprint, as the children
  // layers have it.
  it('points the cursor at a footprint', () => {
    const { vm, handlers, cursor } = context({})
    vm.setup()

    expect(handlers.mouseenter.map(h => h.layer)).toEqual(['fp-fill', 'fp-line'])
    handlers.mouseenter[0].fn()
    expect(cursor.style.cursor).toBe('pointer')
    handlers.mouseleave[0].fn()
    expect(cursor.style.cursor).toBe('')
  })

  // The tier is rebuilt on every draw, and a handler per draw would navigate
  // once per draw.
  it('binds one click handler however often the tier appears', () => {
    const { vm, handlers } = context({})
    vm.setup()
    vm.setup()
    vm.setup()

    expect(handlers.click).toHaveLength(1)
    expect(handlers.mouseenter).toHaveLength(2)
  })

  // showStacLayer removes the map and builds another for every collection the
  // component is given. The handlers of the old map went with it.
  it('binds the tier again on the map of the next collection', () => {
    const { vm, handlers } = context({})
    vm.setup()
    expect(handlers.click).toHaveLength(1)

    MapView.methods._resetFootprintInteraction.call(vm)
    vm.setup()

    expect(handlers.click).toHaveLength(2)
    expect(handlers.mouseenter).toHaveLength(4)
  })

  it('starts each map of a run with nothing bound', async () => {
    const maps = []
    const mosaic = []
    const vm = {
      stacLayer: null,
      map: null,
      stac: null,
      $refs: { map: {} },
      $emit: (type, value) => { if (type === 'mosaic') {mosaic.push(value)} },
      availableStyles: [], activeStyleIndex: 0, activeLegend: [],
      styleApplied: false, vectorNotice: null,
      _showingStacLayer: false,
      refreshLegend: () => {},
      stopAreaDraw: () => {},
      _addExpandControl: () => {},
      createMap(_el) {
        const map = { on: () => {}, remove: () => {} };
        maps.push(map)
        this.map = map
      },
    }
    vm._areaRings = new Map()
    vm._areaOverlays = null
    for (const name of ['setQueryArea', 'clearQueryAreas', 'restoreQueryAreas']) {
      vm[name] = MapView.methods[name].bind(vm)
    }
    vm._resetFootprintInteraction = MapView.methods._resetFootprintInteraction.bind(vm)
    vm.createMap = vm.createMap.bind(vm)
    vm._resetFootprintInteraction()

    await MapView.methods.showStacLayer.call(vm)
    vm._footprintCursorLayers.add('stac-mosaic-footprints-0-fill')
    vm._footprintClickBound = true
    // The chip that asked for this outline is still as it was, and the new map
    // carries no source of the old one's.
    const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]
    vm.setQueryArea('parquet', ring)
    const firstOverlay = vm._areaOverlays.get('parquet')
    await MapView.methods.showStacLayer.call(vm)

    expect(maps).toHaveLength(2)
    expect(vm._footprintClickBound).toBe(false)
    expect(vm._sceneInteractionBound).toBe(false)
    expect(vm._footprintCursorLayers.size).toBe(0)
    expect(vm._areaRings.get('parquet')).toEqual({ ring, origin: 'extent' })
    expect(vm._areaOverlays.get('parquet')).not.toBe(firstOverlay)
    expect(vm._areaOverlays.get('parquet').map).toBe(maps[1])
    // Each map starts out knowing of no mosaic: whether one draws is a fact
    // about the collection it is about to show.
    expect(mosaic).toEqual([false, false])
  })

  it('binds nothing before a mirror has been read', () => {
    const { vm, handlers } = context({ ids: [] })
    vm.setup()

    expect(handlers.click).toHaveLength(0)
    expect(handlers.mouseenter).toHaveLength(0)
  })
})

describe('featureCollectionBbox', () => {
  const feature = geometry => ({ type: 'Feature', geometry, properties: {} })

  it('spans every coordinate of every geometry', () => {
    expect(featureCollectionBbox({
      type: 'FeatureCollection',
      features: [
        feature({ type: 'Point', coordinates: [10, 20] }),
        feature({ type: 'Polygon', coordinates: [[[-5, 0], [0, 30], [2, -1], [-5, 0]]] }),
        feature({ type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [11, 3] }] }),
      ],
    })).toEqual([-5, -1, 11, 30])
  })

  it('returns null when no feature has a coordinate', () => {
    expect(featureCollectionBbox({ type: 'FeatureCollection', features: [feature(null)] })).toBeNull()
    expect(featureCollectionBbox(null)).toBeNull()
  })
})
