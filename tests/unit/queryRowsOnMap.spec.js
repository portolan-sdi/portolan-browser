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
import { VECTOR_NOTICE_NO_GEOMETRY_IN_ROWS } from '../../src/utils/parquetShared.js'
import { MAX_ICEBERG_MAP_ROWS } from '../../src/utils/icebergShared.js'
import { MAX_MAP_FEATURES } from '../../src/utils/parquetShared.js'

// A MapLibre map reduced to what the query path touches. Its geojson sources
// carry `setData`, because MapLibre gives no other way to read one back.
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
    setLayerZoomRange(id, minzoom, maxzoom) {
      const layer = layers.get(id)
      if (layer) {Object.assign(layer, { minzoom, maxzoom });}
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

// A working set of `n` points, one degree apart, so a test can tell one run's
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

// What a GeoParquet preview emits as `rows-change`: the rows one explicit run
// produced, with the generation that names that run.
let generation = 0
const workingSet = (collection, conditions = [], loadedRows = null) => ({
  url: 'https://example.com/data.parquet',
  generation: ++generation,
  featureCollection: collection,
  conditions,
  loadedRows: loadedRows ?? collection.features.length,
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

describe('the rows of a data preview on the map', () => {
  let map
  let layer

  beforeEach(() => {
    map = createFakeMap()
    layer = new StacMapLayer(map, {})
    generation = 0
  })

  describe('showing them is the reader\'s choice', () => {
    it('draws nothing while the box is clear and the collection has tiles', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      layer.setShowQueries(false)
      await layer.setAssets([pmtilesAsset(), parquetAsset()])

      await layer.setQueryRows('parquet', workingSet(collectionOf(3), [extentCondition()]))

      expect(map.getSource('stac-parquet-0')).toBeUndefined()
      expect(layer.isShowingQuery()).toBe(false)
    })

    it('draws them when the reader sets the box', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      layer.setShowQueries(true)
      await layer.setAssets([pmtilesAsset(), parquetAsset()])

      await layer.setQueryRows('parquet', workingSet(collectionOf(3), [extentCondition()]))

      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(3))
    })

    // The box draws the set the preview already holds. Dropped while the box
    // was clear, the map would keep the tiles until the reader ran again, and
    // "Show on map" would look broken.
    it('draws the set that landed while the box was clear', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      layer.setShowQueries(false)
      await layer.setAssets([pmtilesAsset(), parquetAsset()])
      await layer.setQueryRows('parquet', workingSet(collectionOf(3), [extentCondition()]))

      await layer.setShowQueries(true)

      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(3))
      expect(map.fits).toHaveLength(1)
    })

    // Without tiles there is nothing else for the map to draw, so the first
    // rows of a freshly opened preview go on it with no click at all.
    it('draws the default working set at once when there are no tiles', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      layer.setShowQueries(false)
      await layer.setAssets([parquetAsset()])

      await layer.setQueryRows('parquet', workingSet(collectionOf(2)))

      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(2))
    })
  })

  describe('the working set a run produced', () => {
    beforeEach(() => {
      layer.setShowQueries(true)
    })

    // The preview holds the rows, with the geometry of every one of them. A
    // read of the file would be the same bytes twice, and it would answer for
    // one partition where the set may span many.
    it('reads no file of its own', async () => {
      const calls = injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      await layer.setAssets([parquetAsset()])
      const before = calls.length

      await layer.setQueryRows('parquet', workingSet(collectionOf(3), [extentCondition()]))

      expect(calls).toHaveLength(before)
      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(3))
    })

    // A set with no condition on it is still the answer to a question the
    // reader asked. Before this, only a filtered set drew, and the default
    // working set of a freshly opened preview went nowhere.
    it('draws a set that no condition narrowed', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      await layer.setAssets([parquetAsset()])

      await layer.setQueryRows('parquet', workingSet(collectionOf(4)))

      expect(layer.isShowingQuery()).toBe(true)
      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(4))
    })

    // A collection's tiles generalize a polygon to a point below the cut, so
    // its style bands the two layers by zoom. GeoJSON holds the real polygon
    // at every zoom, and the vida settlements drew nothing at all at zoom 5:
    // the point layer filtered the polygons out, and the polygon layer sat
    // above the cut.
    it('frees a zoom band that would leave the set undrawn', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      await layer.setAssets([parquetAsset()])
      map.addLayer({
        id: 'settlement-points',
        source: 'stac-parquet-0',
        type: 'circle',
        filter: ['==', ['geometry-type'], 'Point'],
        maxzoom: 7,
      })
      map.addLayer({
        id: 'settlement-polygons',
        source: 'stac-parquet-0',
        type: 'fill',
        filter: ['==', ['geometry-type'], 'Polygon'],
        minzoom: 7,
      })

      const squares = {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          id: 0,
          properties: {},
          geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] },
        }],
      }
      await layer.setQueryRows('parquet', workingSet(squares))
      // A collection with a style of its own gets no default layers. A
      // default layer carries no band, so it draws the set at every zoom and
      // no band of a sibling can leave a zoom blank.
      for (const one of [...map.layers.values()]) {
        if (one.id.includes('-default-')) {
          map.removeLayer(one.id)
        }
      }
      layer._unbandGeojsonSource('stac-parquet-0', squares)

      // The polygon layer paints the set, and nothing else does, so its band
      // goes. The point layer paints none of it and keeps the band it has.
      expect(map.getLayer('settlement-polygons')).toBeTruthy()
      expect(map.getLayer('settlement-polygons').minzoom).toBe(0)
      expect(map.getLayer('settlement-points').maxzoom).toBe(7)
    })

    // Both halves of the handoff are in the set, so the band is a real choice
    // the style's author made and the map keeps it.
    it('keeps a band the set gives both sides of', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      await layer.setAssets([parquetAsset()])
      map.addLayer({
        id: 'mixed-points',
        source: 'stac-parquet-0',
        type: 'circle',
        filter: ['==', ['geometry-type'], 'Point'],
        maxzoom: 7,
      })
      map.addLayer({
        id: 'mixed-polygons',
        source: 'stac-parquet-0',
        type: 'fill',
        filter: ['==', ['geometry-type'], 'Polygon'],
        minzoom: 7,
      })

      const both = {
        type: 'FeatureCollection',
        features: [
          collectionOf(1).features[0],
          {
            type: 'Feature',
            id: 1,
            properties: {},
            geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] },
          },
        ],
      }
      await layer.setQueryRows('parquet', workingSet(both))
      for (const one of [...map.layers.values()]) {
        if (one.id.includes('-default-')) {
          map.removeLayer(one.id)
        }
      }
      layer._unbandGeojsonSource('stac-parquet-0', both)

      expect(map.getLayer('mixed-polygons').minzoom).toBe(7)
      expect(map.getLayer('mixed-points').maxzoom).toBe(7)
    })

    it('carries the conditions of the run, so the map can say what it draws', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      await layer.setAssets([parquetAsset()])

      await layer.setQueryRows('parquet', workingSet(collectionOf(1), [extentCondition(), nameCondition()]))

      expect(layer._parquetConditions).toEqual([extentCondition(), nameCondition()])
    })

    // The generation names one run. Keyed by the conditions, a second Run of
    // the same query would be taken for a no-op, and the reader would see the
    // rows of the run before.
    it('redraws and refits for a second run of the same conditions', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', workingSet(collectionOf(3), [extentCondition()]))
      const fitted = map.fits.length

      await layer.setQueryRows('parquet', workingSet(collectionOf(6), [extentCondition()]))

      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(6))
      expect(map.fits).toHaveLength(fitted + 1)
    })

    /**
     * A live filter keeps the generation and swaps the rows: the reader is
     * narrowing one fetch, not making a second. Keyed by the generation alone,
     * every such publish was a no-op, so the table filtered and the map still
     * drew all of the rows. The footer then said "3,214 of 17,335 match" over
     * a map of 17,335 shapes.
     */
    it('draws the new rows of a live filter over the same generation', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      await layer.setAssets([parquetAsset()])
      const set = workingSet(collectionOf(6))
      await layer.setQueryRows('parquet', set)

      // The same run, filtered: one generation, fewer rows.
      await layer.setQueryRows('parquet', { ...set, featureCollection: collectionOf(2), loadedRows: 2 })

      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(2))
    })

    // The rows of a filter are the rows of the fetch they came from, so the
    // camera stays where the reader put it.
    it('does not refit for a live filter over the same generation', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      await layer.setAssets([parquetAsset()])
      const set = workingSet(collectionOf(6))
      await layer.setQueryRows('parquet', set)
      const fitted = map.fits.length

      await layer.setQueryRows('parquet', { ...set, featureCollection: collectionOf(2), loadedRows: 2 })

      expect(map.fits).toHaveLength(fitted)
    })

    it('fits the rows of every new generation', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      await layer.setAssets([parquetAsset()])

      await layer.setQueryRows('parquet', workingSet(collectionOf(3)))
      await layer.setQueryRows('parquet', workingSet(collectionOf(3, 10)))

      expect(map.fits.map(fit => fit.bounds)).toEqual([[[0, 0], [2, 2]], [[10, 10], [12, 12]]])
    })

    it('does nothing for the same generation twice', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      await layer.setAssets([parquetAsset()])
      const set = workingSet(collectionOf(3))
      await layer.setQueryRows('parquet', set)
      const fitted = map.fits.length

      await layer.setQueryRows('parquet', set)

      expect(map.fits).toHaveLength(fitted)
    })

    // An empty set still ends the query. Kept, the rows of the run before
    // would stay on the map as if they answered this run.
    it('says that the rows carry no geometry rather than keep the old ones', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      const notices = []
      layer.options.onVectorNotice = notice => notices.push(notice)
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', workingSet(collectionOf(3)))

      await layer.setQueryRows('parquet', workingSet(collectionOf(0), [], 4))

      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(0))
      expect(notices.at(-1)).toMatchObject({
        format: 'geoparquet', reason: VECTOR_NOTICE_NO_GEOMETRY_IN_ROWS,
      })
    })

    // The query matched nothing at all. The footer under the table says "No row
    // matched", and a map that answers "the query found rows, and none of them
    // has a shape to draw" contradicts it.
    it('says nothing about shapes when the query matched no row', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      const notices = []
      layer.options.onVectorNotice = notice => notices.push(notice)
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', workingSet(collectionOf(3)))
      const before = notices.length

      await layer.setQueryRows('parquet', workingSet(collectionOf(0), [], 0))

      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(0))
      // A cleared notice (null) is right. A notice about shapes is not.
      expect(notices.slice(before).filter(Boolean)).toEqual([])
    })

    // A preview that reports no collection has no working set to show: the
    // query ends, and the map goes back to what it draws with no query.
    it('ends the query when the preview reports no collection', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', workingSet(collectionOf(3)))

      await layer.setQueryRows('parquet', { url: null, generation: null, featureCollection: null })

      expect(layer.isShowingQuery()).toBe(false)
      expect(layer.queryResultBbox()).toBeNull()
      expect(map.getSource('stac-parquet-0').data).toEqual(collectionOf(1))
    })
  })

  describe('"Zoom to results"', () => {
    it('fits the rows the map draws', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      layer.setShowQueries(true)
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', workingSet(collectionOf(4)))
      map.fits.length = 0

      expect(layer.zoomToQueryResult()).toBe(true)
      expect(map.fits.at(-1).bounds).toEqual([[0, 0], [3, 3]])
    })

    it('does nothing while the map draws no query', () => {
      expect(layer.zoomToQueryResult()).toBe(false)
      expect(layer.queryResultBbox()).toBeNull()
    })

    it('does nothing when the rows carry no geometry', async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      layer.setShowQueries(true)
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', workingSet(collectionOf(0)))

      expect(layer.zoomToQueryResult()).toBe(false)
    })
  })

  describe('marking the row the pointer is over', () => {
    beforeEach(async () => {
      injectParquet(layer, () => ({ exceeded: false, featureCollection: collectionOf(1), totalRows: 1 }))
      layer.setShowQueries(true)
      await layer.setAssets([parquetAsset()])
      await layer.setQueryRows('parquet', workingSet(collectionOf(3), [extentCondition()]))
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

    // An Iceberg working set is one query with a row limit, and the map reads
    // the table for as many rows as the preview holds.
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

    it('reads the table again when "Fetch all" adds a page', async () => {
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

    // Once a run fills the row ceiling the count never moves again. The result
    // is the identity of a run, never the count: a new result redraws the page
    // even when the cap sits where it sat.
    it('redraws for a new result once the row count sits at the cap', async () => {
      injectIceberg(layer, () => ({
        exceeded: false, featureCollection: collectionOf(2), totalRows: MAX_ICEBERG_MAP_ROWS,
      }))
      layer.setShowQueries(true)
      await layer.setAssets([icebergAsset()])
      await layer.setQueryRows('iceberg', {
        url: 'https://example.com/table/metadata/v1.metadata.json',
        where: 'x > 1', snapshotId: '', loadedRows: MAX_ICEBERG_MAP_ROWS,
      })
      const source = map.getSource('stac-iceberg-0')
      const drawsBefore = source.setData.mock.calls.length

      // The same view, reported again by a new run: the count cannot grow.
      await layer.setQueryRows('iceberg', {
        url: 'https://example.com/table/metadata/v1.metadata.json',
        where: 'x > 1', snapshotId: '', loadedRows: MAX_ICEBERG_MAP_ROWS,
      })

      expect(source.setData.mock.calls.length).toBeGreaterThan(drawsBefore)
    })

    // One working set, one state: the map draws the set the table holds, and a
    // feature cap meant for a whole-file draw does not cut it down.
    it('asks for every row of the set, past the whole-file feature cap', async () => {
      const calls = injectIceberg(layer, () => ({
        exceeded: false, featureCollection: collectionOf(2), totalRows: 2,
      }))
      layer.setShowQueries(true)
      await layer.setAssets([icebergAsset()])
      const rows = MAX_MAP_FEATURES + 500
      await layer.setQueryRows('iceberg', {
        url: 'https://example.com/table/metadata/v1.metadata.json',
        where: 'x > 1', snapshotId: '', loadedRows: rows,
      })

      expect(calls.at(-1).maxRows).toBe(rows)
    })

    // An Iceberg table states no geometry size before a read, so the loader
    // measures it and the preview reads the figure back to bound its set.
    it('reports what the shapes of the drawn page cost', async () => {
      injectIceberg(layer, () => ({
        exceeded: false, featureCollection: collectionOf(2), totalRows: 2, geometryBytes: 4242,
      }))
      layer.setShowQueries(true)
      await layer.setAssets([icebergAsset()])
      await layer.setQueryRows('iceberg', {
        url: 'https://example.com/table/metadata/v1.metadata.json',
        where: 'x > 1', snapshotId: '', loadedRows: 2,
      })

      expect(layer.queryGeometryBytes()).toBe(4242)
    })

    // The working copy of an Iceberg table, handed over as GeoJSON.
    const icebergCopy = (collection, gen) => ({
      url: 'https://example.com/table/metadata/v1.metadata.json',
      generation: gen,
      featureCollection: collection,
      loadedRows: collection.features.length,
    })

    describe('a working copy the preview hands over', () => {
      beforeEach(async () => {
        injectIceberg(layer, () => ({
          exceeded: false, featureCollection: collectionOf(2), totalRows: 2,
        }))
        layer.setShowQueries(true)
        await layer.setAssets([icebergAsset()])
        await layer.setQueryRows('iceberg', icebergCopy(collectionOf(6), 1))
      })

      /**
       * Every publish of one copy rebuilt every source and layer of the map.
       * A filter chip answers as it is typed, so a reader holding a key tore
       * the map down and built it again per keystroke, and the rows flickered
       * the whole time. One copy is one target: the rows go to the source that
       * already draws them.
       */
      it('swaps the rows in place for a filter over the same copy', async () => {
        const source = map.getSource('stac-iceberg-0')
        const draws = source.setData.mock.calls.length

        await layer.setQueryRows('iceberg', icebergCopy(collectionOf(2), 1))

        expect(map.getSource('stac-iceberg-0')).toBe(source)
        expect(source.setData.mock.calls.length).toBe(draws + 1)
        expect(source.data).toEqual(collectionOf(2))
      })

      // A second fetch is a second copy, and its rows may come from anywhere
      // the first never looked. That one does rebuild, and it refits.
      it('rebuilds for a copy of a new generation', async () => {
        const source = map.getSource('stac-iceberg-0')

        await layer.setQueryRows('iceberg', icebergCopy(collectionOf(3, 20), 2))

        expect(map.getSource('stac-iceberg-0')).not.toBe(source)
        expect(map.getSource('stac-iceberg-0').data).toEqual(collectionOf(3, 20))
      })

      it('does nothing for the same copy twice', async () => {
        const copy = icebergCopy(collectionOf(4), 1)
        await layer.setQueryRows('iceberg', copy)
        const source = map.getSource('stac-iceberg-0')
        const draws = source.setData.mock.calls.length

        await layer.setQueryRows('iceberg', copy)

        expect(source.setData.mock.calls.length).toBe(draws)
      })
    })
  })
})
