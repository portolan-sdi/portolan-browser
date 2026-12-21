import { describe, it, expect, beforeEach, vi } from 'vitest'

// MapMixin, which StacMapLayer imports for the PMTiles protocol, builds a
// Protocol at module scope. The map layer under test never reaches it.
vi.mock('pmtiles', () => {
  class PMTiles {}
  class SharedPromiseCache {}
  class Protocol {
    constructor() {this.tile = () => {};}
    add() {}
  }
  return { PMTiles, SharedPromiseCache, Protocol }
})

import StacMapLayer from '../../src/components/maps/StacMapLayer.js'

// A MapLibre map reduced to what the query path touches. Its geojson sources
// carry `setData`, because an appended batch is redrawn in place rather than
// through a new source.
function createFakeMap() {
  const sources = new Map()
  const layers = new Map()
  const listeners = new Map()
  const fits = []
  const states = []
  return {
    sources,
    layers,
    fits,
    states,
    on(type, fn) {
      const fns = listeners.get(type)
      if (fns) {fns.push(fn)}
      else {listeners.set(type, [fn])}
    },
    off() {},
    addSource(id, spec) {
      if (sources.has(id)) {throw new Error(`Source "${id}" already exists.`)}
      sources.set(id, { ...spec, setData: vi.fn(function setData(data) {this.data = data;}) })
    },
    getSource: id => sources.get(id),
    removeSource(id) {sources.delete(id);},
    addLayer(spec) {
      if (layers.has(spec.id)) {throw new Error(`Layer "${spec.id}" already exists.`)}
      layers.set(spec.id, spec)
    },
    getLayer: id => layers.get(id),
    removeLayer(id) {layers.delete(id);},
    getStyle: () => ({ layers: [...layers.values()] }),
    getLayersOrder: () => [...layers.keys()],
    moveLayer() {},
    getLayoutProperty: (id, name) => layers.get(id)?.layout?.[name],
    setLayoutProperty(id, name, value) {
      const layer = layers.get(id)
      if (layer) {layer.layout = { ...layer.layout, [name]: value };}
    },
    fitBounds(bounds, options) {fits.push({ bounds, options });},
    setFeatureState(target, state) {states.push(['set', target.source, target.id, state]);},
    removeFeatureState(target, key) {states.push(['remove', target.source, target.id, key]);},
  }
}

const parquetAsset = (extra = {}) => ({
  href: 'https://example.com/data.parquet',
  type: 'application/vnd.apache.parquet',
  roles: ['data'],
  title: 'Rows',
  ...extra,
})

const pmtilesAsset = () => ({
  href: 'https://example.com/tiles.pmtiles',
  type: 'application/vnd.pmtiles',
  title: 'Tiles',
})

// A result of `n` points, one degree apart, so a test can tell one batch of
// rows from the next by what the map was given.
const collectionOf = (n, offset = 0) => ({
  type: 'FeatureCollection',
  features: Array.from({ length: n }, (_, i) => ({
    type: 'Feature',
    id: offset + i,
    geometry: { type: 'Point', coordinates: [offset + i, offset + i] },
    properties: {},
  })),
})

const extentCondition = (bbox = [0, 0, 10, 10]) => ({
  id: 1, kind: 'extent', enabled: true, column: 'geometry', bbox,
})
const nameCondition = () => ({
  id: 2, kind: 'attribute', enabled: true, column: 'name', valueKind: 'text', op: 'eq', value: 'park',
})

function injectParquet(layer, impl) {
  const calls = []
  layer._loadParquetDeps = async () => ({
    loadGeoJsonFromParquet: async (url, options = {}) => {
      calls.push(options)
      return impl(options)
    },
  })
  return calls
}

const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

describe('the rows of a data preview on the map', () => {
  let map
  let layer

  beforeEach(() => {
    map = createFakeMap()
    layer = new StacMapLayer(map, {})
  })

  describe('showing them is the reader\'s choice', () => {
    it('draws nothing while the box is clear and the collection has tiles', async () => {
      const calls = injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      layer.setShowQueries(false)
      await layer.setAssets([pmtilesAsset(), parquetAsset()])

      await layer.setQueryRows('parquet', {
        url: 'https://example.com/data.parquet', conditions: [extentCondition()], loadedRows: 100,
      })

      expect(calls).toHaveLength(0)
      expect(layer._parquetConditions).toEqual([])
    })

    it('draws them when the reader sets the box', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(3), totalRows: 3 }))
      layer.setShowQueries(true)
      await layer.setAssets([pmtilesAsset(), parquetAsset()])

      await layer.setQueryRows('parquet', {
        url: 'https://example.com/data.parquet', conditions: [extentCondition()], loadedRows: 100,
      })

      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(3))
    })

    // Without tiles there is nothing else for the map to draw, so the first
    // rows of a freshly opened preview go on it with no click at all. This is
    // what makes the map view of a large GeoParquet file draw the view.
    it('draws the default query at once when there are no tiles', async () => {
      const calls = injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(2), totalRows: 2 }))
      layer.setShowQueries(false)
      await layer.setAssets([parquetAsset()])

      await layer.setQueryRows('parquet', {
        url: 'https://example.com/data.parquet', conditions: [extentCondition()], loadedRows: 100,
      })

      expect(calls.at(-1).conditions).toEqual([extentCondition()])
      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(2))
    })
  })

  describe('a batch the reader scrolled to', () => {
    const query = rows => ({
      url: 'https://example.com/data.parquet', conditions: [extentCondition()], loadedRows: rows,
    })

    beforeEach(() => {
      layer.setShowQueries(true)
    })

    it('redraws the source in place rather than rebuilding the layers', async () => {
      let rows = 100
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(rows / 50), totalRows: rows }))
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', query(100))
      const source = map.getSource('stac-parquet-0')
      const layerIds = [...map.layers.keys()]

      rows = 200
      await layer.setQueryRows('parquet', query(200))

      expect(source.setData).toHaveBeenCalledWith(collectionOf(4))
      expect(map.getSource('stac-parquet-0')).toBe(source)
      expect([...map.layers.keys()]).toEqual(layerIds)
    })

    // The map zooms to a result once. A reader scrolling the table is reading
    // it, and the camera must not move out from under them.
    it('does not move the camera', async () => {
      let rows = 100
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(rows / 50), totalRows: rows }))
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', query(100))
      const fitsAfterFirst = map.fits.length

      rows = 200
      await layer.setQueryRows('parquet', query(200))

      expect(map.fits).toHaveLength(fitsAfterFirst)
    })

    it('drops a redraw that finishes after a newer one', async () => {
      const slow = deferred()
      let answer = () => ({ exceeded: false, featureCollection: collectionOf(2), totalRows: 100 })
      injectParquet(layer, () => answer())
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', query(100))
      const source = map.getSource('stac-parquet-0')
      source.setData.mockClear()

      answer = () => slow.promise
      const stale = layer.setQueryRows('parquet', query(200))
      answer = () => ({ exceeded: false, featureCollection: collectionOf(6), totalRows: 300 })
      await layer.setQueryRows('parquet', query(300))
      slow.resolve({ exceeded: false, featureCollection: collectionOf(4), totalRows: 200 })
      await stale

      expect(source.setData).toHaveBeenCalledTimes(1)
      expect(source.setData).toHaveBeenCalledWith(collectionOf(6))
    })

    // The same query with more rows found is not the same decoded result, and
    // the layer's cache is keyed by the query.
    it('reads the rows again rather than answering from the cache', async () => {
      let rows = 100
      const calls = injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(rows / 50), totalRows: rows }))
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', query(100))
      const before = calls.length

      rows = 200
      await layer.setQueryRows('parquet', query(200))

      expect(calls.length).toBe(before + 1)
    })
  })

  describe('a new query', () => {
    it('goes through the query path, which can swap the tiles out', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      layer.setShowQueries(true)
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', {
        url: 'https://example.com/data.parquet', conditions: [extentCondition()], loadedRows: 100,
      })

      await layer.setQueryRows('parquet', {
        url: 'https://example.com/data.parquet',
        conditions: [extentCondition(), nameCondition()],
        loadedRows: 100,
      })

      expect(layer._parquetConditions).toEqual([extentCondition(), nameCondition()])
    })

    it('zooms to its result, once', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(3), totalRows: 3 }))
      layer.setShowQueries(true)
      await layer.setAssets([parquetAsset()])

      await layer.setQueryRows('parquet', {
        url: 'https://example.com/data.parquet', conditions: [extentCondition()], loadedRows: 100,
      })
      const fitted = map.fits.length
      await layer.setQueryRows('parquet', {
        url: 'https://example.com/data.parquet', conditions: [extentCondition()], loadedRows: 100,
      })

      expect(fitted).toBeGreaterThan(0)
      expect(map.fits).toHaveLength(fitted)
    })
  })

  // The map view re-runs the query on every pan. A zoom to each answer would
  // fight the reader for the camera.
  describe('the rows for a view the reader panned to', () => {
    const atView = (bbox, viewOnly) => ({
      url: 'https://example.com/data.parquet',
      conditions: [extentCondition(bbox)],
      loadedRows: 100,
      viewOnly,
    })

    beforeEach(() => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(3), totalRows: 3 }))
      layer.setShowQueries(true)
    })

    it('do not move the camera', async () => {
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', atView([0, 0, 10, 10], false))
      map.fits.length = 0

      await layer.setQueryRows('parquet', atView([5, 5, 15, 15], true))

      expect(map.fits).toEqual([])
    })

    // And the one after it: the skip is consumed by the result it was set for,
    // so a filter the reader then applies still zooms.
    it('leave a later query of their own free to zoom', async () => {
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', atView([0, 0, 10, 10], false))
      await layer.setQueryRows('parquet', atView([5, 5, 15, 15], true))
      map.fits.length = 0

      await layer.setQueryRows('parquet', {
        url: 'https://example.com/data.parquet',
        conditions: [extentCondition([5, 5, 15, 15]), nameCondition()],
        loadedRows: 100,
      })

      expect(map.fits).toHaveLength(1)
    })

    // The skip is armed for one result, by its key. Armed as a flag, a result
    // that drew nothing would never consume it, and the next zoom to a result
    // would be refused for good.
    it('leave a zoom to a result that draws nothing for the next result', async () => {
      let empty = true
      injectParquet(layer, () => ({
        exceeded: false,
        featureCollection: empty ? collectionOf(0) : collectionOf(3),
        totalRows: empty ? 0 : 3,
      }))
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', atView([5, 5, 15, 15], true))
      map.fits.length = 0

      empty = false
      await layer.setQueryRows('parquet', {
        url: 'https://example.com/data.parquet',
        conditions: [extentCondition([5, 5, 15, 15]), nameCondition()],
        loadedRows: 100,
      })

      expect(map.fits).toHaveLength(1)
    })

    // Setting the box is the reader asking to see the rows, wherever the map is.
    it('are zoomed to when the reader then sets the box', async () => {
      layer.setShowQueries(false)
      await layer.setAssets([pmtilesAsset(), parquetAsset()])
      await layer.setQueryRows('parquet', atView([5, 5, 15, 15], true))
      map.fits.length = 0

      await layer.setShowQueries(true)
      await layer.setQueryRows('parquet', atView([5, 5, 15, 15], false))

      expect(map.fits).toHaveLength(1)
    })
  })

  describe('"Zoom to results"', () => {
    const query = {
      url: 'https://example.com/data.parquet', conditions: [extentCondition()], loadedRows: 100,
    }

    it('fits the rows the map draws', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(4), totalRows: 4 }))
      layer.setShowQueries(true)
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', query)
      map.fits.length = 0

      expect(layer.zoomToQueryResult()).toBe(true)
      expect(map.fits.at(-1).bounds).toEqual([[0, 0], [3, 3]])
    })

    it('does nothing while the map draws no query', () => {
      expect(layer.zoomToQueryResult()).toBe(false)
      expect(layer.queryResultBbox()).toBeNull()
    })

    it('does nothing when the rows carry no geometry', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(0), totalRows: 0 }))
      layer.setShowQueries(true)
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', query)

      expect(layer.zoomToQueryResult()).toBe(false)
    })
  })

  describe('marking the row the pointer is over', () => {
    const query = {
      url: 'https://example.com/data.parquet', conditions: [extentCondition()], loadedRows: 100,
    }

    beforeEach(async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(3), totalRows: 3 }))
      layer.setShowQueries(true)
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', query)
      map.states.length = 0
    })

    it('sets the state of the feature a row became', () => {
      layer.setQueryFeatureHover(2)

      expect(map.states).toEqual([['set', 'stac-parquet-0', 2, { hover: true }]])
    })

    it('clears the one before it, so only one row is ever marked', () => {
      layer.setQueryFeatureHover(2)
      map.states.length = 0

      layer.setQueryFeatureHover(1)

      expect(map.states).toEqual([
        ['remove', 'stac-parquet-0', 2, 'hover'],
        ['set', 'stac-parquet-0', 1, { hover: true }],
      ])
    })

    it('clears the mark for nothing', () => {
      layer.setQueryFeatureHover(2)
      map.states.length = 0

      layer.setQueryFeatureHover(null)

      expect(map.states).toEqual([['remove', 'stac-parquet-0', 2, 'hover']])
    })

    it('says nothing twice for the same row', () => {
      layer.setQueryFeatureHover(2)
      map.states.length = 0

      layer.setQueryFeatureHover(2)

      expect(map.states).toEqual([])
    })

    // The paint the mark drives is on the default vector layers, which are the
    // only ones whose features carry an id the state can name.
    it('paints the query layers from the state', () => {
      const line = map.getLayer('stac-parquet-0-default-line')

      expect(line.paint['line-width']).toEqual([
        'case', ['boolean', ['feature-state', 'hover'], false], 3, 1,
      ])
    })

    it('names the layers a pointer over the map may point at', () => {
      expect(layer.queryLayerIds()).toEqual([
        'stac-parquet-0-default-fill',
        'stac-parquet-0-default-line',
        'stac-parquet-0-default-point',
      ])
    })
  })

  describe('the rows of an Iceberg table', () => {
    const icebergAsset = () => ({
      href: 'https://example.com/table/metadata/v1.metadata.json',
      type: 'application/vnd.apache.iceberg+json',
      roles: ['data', 'metadata'],
      title: 'Table',
    })

    function injectIceberg(l, impl) {
      const calls = []
      l._loadIcebergDeps = async () => ({
        loadGeoJsonFromIceberg: async (url, options = {}) => {
          calls.push(options)
          return impl(options)
        },
      })
      return calls
    }

    // The preview scrolls and the map grows with it: one read of the table, for
    // as many rows as the preview holds, rather than the first page for ever.
    it('reads as many rows as the preview holds', async () => {
      const calls = injectIceberg(layer, () => ({
        exceeded: false, featureCollection: collectionOf(2), totalRows: 2,
      }))
      layer.setShowQueries(true)
      await layer.setAssets([icebergAsset()])

      await layer.setQueryRows('iceberg', {
        url: 'https://example.com/table/metadata/v1.metadata.json', where: 'x > 1', snapshotId: '', loadedRows: 250,
      })

      expect(calls.at(-1)).toMatchObject({ offset: 0, maxRows: 250, where: 'x > 1' })
    })

    it('reads the table again when the scroll adds a page', async () => {
      const calls = injectIceberg(layer, () => ({
        exceeded: false, featureCollection: collectionOf(2), totalRows: 2,
      }))
      layer.setShowQueries(true)
      await layer.setAssets([icebergAsset()])
      await layer.setQueryRows('iceberg', {
        url: 'https://example.com/table/metadata/v1.metadata.json', where: 'x > 1', snapshotId: '', loadedRows: 100,
      })

      await layer.setQueryRows('iceberg', {
        url: 'https://example.com/table/metadata/v1.metadata.json', where: 'x > 1', snapshotId: '', loadedRows: 200,
      })

      // The first entry is the draw that setAssets made before the preview had
      // said anything, at the loader's own cap.
      expect(calls.map(o => o.maxRows).slice(-2)).toEqual([100, 200])
    })
  })
})
