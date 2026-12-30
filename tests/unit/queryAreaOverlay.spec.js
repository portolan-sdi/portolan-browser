import { describe, it, expect, beforeEach, vi } from 'vitest'
import QueryAreaOverlay, { AREA_INSET } from '../../src/components/maps/QueryAreaOverlay.js'
import MapView from '../../src/components/MapView.vue'
import QueryChipsMixin from '../../src/components/QueryChipsMixin.js'

// A MapLibre map reduced to the source and layer calls the overlay makes.
function createFakeMap() {
  const sources = new Map()
  const layers = new Map()
  return {
    sources,
    layers,
    addSource(id, spec) {
      sources.set(id, { ...spec, setData: vi.fn(function setData(data) {this.data = data;}) })
    },
    getSource: id => sources.get(id),
    removeSource(id) {sources.delete(id);},
    addLayer(spec) {layers.set(spec.id, spec);},
    getLayer: id => layers.get(id),
    removeLayer(id) {layers.delete(id);},
    // MapLibre draws the layers in order, last on top, and `moveLayer` with no
    // `before` puts one at the end. A Map keeps insertion order, so taking the
    // entry out and putting it back is the same move.
    moveLayer(id) {
      const spec = layers.get(id)
      if (!spec) {throw new Error(`no layer ${id}`)}
      layers.delete(id)
      layers.set(id, spec)
    },
  }
}

const RING = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]
// What RING is drawn as: 4% of its 10° span off each side. The outline stands
// inside the area, so a captured view reads as a shape and not as a border
// around the canvas.
const DRAWN = [[0.4, 0.4], [9.6, 0.4], [9.6, 9.6], [0.4, 9.6], [0.4, 0.4]]
const polygon = ring => ({
  type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] },
})
const empty = { type: 'FeatureCollection', features: [] }
const bounds = ring => [
  Math.min(...ring.map(p => p[0])), Math.min(...ring.map(p => p[1])),
  Math.max(...ring.map(p => p[0])), Math.max(...ring.map(p => p[1])),
]

describe('the outline of the area a query filters by', () => {
  let map
  let overlay

  beforeEach(() => {
    map = createFakeMap()
    overlay = new QueryAreaOverlay(map, { sourceId: 'query-area-parquet' })
  })

  it('draws the ring as a filled, dashed rectangle', () => {
    overlay.setRing(RING)

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(DRAWN))
    expect(map.getLayer('query-area-parquet-fill').type).toBe('fill')
    const line = map.getLayer('query-area-parquet-line')
    expect(line.type).toBe('line')
    expect(line.paint['line-dasharray']).toEqual([2, 2])
  })

  // "Current extent" captures the frame of the map. Drawn on that frame the
  // outline reads as a focus ring around the canvas, so it is drawn inside the
  // area it stands for.
  it('draws the outline inside the area it was given', () => {
    overlay.setRing(RING)

    const drawn = map.getSource('query-area-parquet').data.geometry.coordinates[0]
    const [west, south, east, north] = bounds(drawn)
    const [capturedWest, capturedSouth, capturedEast, capturedNorth] = bounds(RING)
    expect(west).toBeGreaterThan(capturedWest)
    expect(south).toBeGreaterThan(capturedSouth)
    expect(east).toBeLessThan(capturedEast)
    expect(north).toBeLessThan(capturedNorth)
    // By the stated share of the area's own span, so the gap looks the same
    // whatever the area is.
    expect(west - capturedWest).toBeCloseTo((capturedEast - capturedWest) * AREA_INSET, 6)
    expect(north - capturedNorth).toBeCloseTo(-(capturedNorth - capturedSouth) * AREA_INSET, 6)
    expect(drawn.at(-1)).toEqual(drawn[0])
  })

  // The inset belongs to the captured extent alone: it is what turns a frame
  // around the canvas into a shape on the map. A hand-drawn area already is a
  // shape on the map, so it goes exactly where the reader drew it.
  it('draws a hand-drawn area exactly where it was drawn', () => {
    overlay.setRing(RING, 'area')

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(RING))
  })

  it('keeps a hand-drawn area in place through a style change', () => {
    overlay.setRing(RING, 'area')
    map.sources.clear()
    map.layers.clear()

    overlay.restore()

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(RING))
  })

  // The inset is the drawing's alone. A ring kept as it came is insetted once
  // whenever it is drawn again, not insetted again each time.
  it('keeps the area it was given, however often it draws it', () => {
    overlay.setRing(RING)

    overlay.restore()
    overlay.restore()

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(DRAWN))
  })

  // A line, or a box of no extent, has nothing to take in: it is drawn as it
  // came rather than collapsed onto its own centre.
  it('draws a ring with no span of its own as it came', () => {
    const line = [[5, 5], [5, 9], [5, 5], [5, 5]]

    overlay.setRing(line)

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(line))
  })

  // Each preview has its own, so the two can outline their own area at once,
  // and neither collides with the rectangle a drag draws.
  it('keeps its own source per preview', () => {
    const other = new QueryAreaOverlay(map, { sourceId: 'query-area-iceberg' })

    overlay.setRing(RING)
    other.setRing([[20, 20], [21, 20], [21, 21], [20, 21], [20, 20]])

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(DRAWN))
    expect([...map.sources.keys()]).toEqual(['query-area-parquet', 'query-area-iceberg'])
  })

  it('builds the source once, however often the ring changes', () => {
    overlay.setRing(RING)
    const source = map.getSource('query-area-parquet')

    overlay.setRing([[1, 1], [2, 1], [2, 2], [1, 2], [1, 1]])

    expect(map.getSource('query-area-parquet')).toBe(source)
    expect([...map.layers.keys()]).toHaveLength(2)
  })

  // The chip is the state. Unticked, the outline goes, and the overlay stays
  // ready for the tick that brings it back.
  it('empties the source for no ring, and draws again for the next one', () => {
    overlay.setRing(RING)

    overlay.setRing(null)
    expect(map.getSource('query-area-parquet').data).toEqual(empty)

    overlay.setRing(RING)
    expect(map.getSource('query-area-parquet').data).toEqual(polygon(DRAWN))
  })

  // A basemap change takes the whole style, sources and all. The chip did not
  // change, so the outline goes back on the new style.
  it('draws the ring again after a style change took the source', () => {
    overlay.setRing(RING)
    map.sources.clear()
    map.layers.clear()

    overlay.restore()

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(DRAWN))
    expect(map.getLayer('query-area-parquet-line')).toBeDefined()
  })

  it('restores nothing when no chip asked for an outline', () => {
    overlay.restore()

    expect(map.sources.size).toBe(0)
  })

  it('takes its source and layers off the map', () => {
    overlay.setRing(RING)

    overlay.destroy()

    expect(map.sources.size).toBe(0)
    expect(map.layers.size).toBe(0)
  })

  // The map goes away with its style, and the calls that take the layers off
  // it throw. A destroy that threw would stop the teardown around it.
  it('survives a map that is already gone', () => {
    overlay.setRing(RING)
    map.removeLayer = () => {throw new Error('style is gone')}

    expect(() => overlay.destroy()).not.toThrow()
  })

  it('does nothing on a map that has no style yet', () => {
    const bare = new QueryAreaOverlay(null)

    expect(() => bare.setRing(RING)).not.toThrow()
  })

  // The reader draws the area first and runs the query second, so the rows of
  // the result are layers the map gains after the outline. Left where it was,
  // the outline sits under tens of thousands of marks and the reader has
  // nothing to check the answer against. A named place can be one row whose
  // geometry runs hundreds of kilometres, so a correct result does draw outside
  // the area, and the outline is what says the area was applied.
  it('goes back on top of a result drawn after it', () => {
    overlay.setRing(RING, 'area')
    map.addLayer({ id: 'query-rows', type: 'circle', source: 'query' })

    overlay.raise()

    expect([...map.layers.keys()]).toEqual([
      'query-rows', 'query-area-parquet-fill', 'query-area-parquet-line',
    ])
  })

  it('draws on top whenever the ring is set', () => {
    map.addLayer({ id: 'query-rows', type: 'circle', source: 'query' })
    overlay.setRing(RING, 'area')

    expect([...map.layers.keys()].at(-1)).toBe('query-area-parquet-line')
  })

  it('raises nothing when no chip asked for an outline', () => {
    map.addLayer({ id: 'query-rows', type: 'circle', source: 'query' })

    expect(() => overlay.raise()).not.toThrow()
    expect([...map.layers.keys()]).toEqual(['query-rows'])
  })

  // The style is going away under it, which is not a reason to fail the draw
  // that follows.
  it('survives a map whose style refuses the move', () => {
    overlay.setRing(RING, 'area')
    map.moveLayer = () => {throw new Error('style is gone')}

    expect(() => overlay.raise()).not.toThrow()
  })
})

// The outline is drawn inside the area, and the question is not. A reader who
// captured the view gets the rows of the view, however the outline is drawn.
describe('the area the chip captured and the area the map draws', () => {
  const preview = (box) => {
    const vm = {
      query: { conditions: [] },
      geometryColumnForQuery: 'geometry',
      mapApi: { getBounds: () => box },
      validationError: null,
      $t: (key, params) => `${key}:${params?.row}`,
    }
    for (const name of [
      'captureExtent', 'setDrawnArea', 'applyConditions', 'reconcileAreas', 'clearRunNotices',
      'conditionProblem',
    ]) {
      vm[name] = QueryChipsMixin.methods[name].bind(vm)
    }
    vm.area = () => QueryChipsMixin.computed.activeArea.call(vm)
    return vm
  }

  it('keeps the captured box whole and draws it inset', () => {
    const vm = preview([0, 0, 10, 10])
    const map = createFakeMap()
    const overlay = new QueryAreaOverlay(map, { sourceId: 'query-area-parquet' })

    vm.captureExtent()
    const area = vm.area()
    overlay.setRing(area.ring, area.origin)

    // The chip, which is what the query reads, holds the box as captured.
    expect(vm.query.conditions).toHaveLength(1)
    expect(vm.query.conditions[0].bbox).toEqual([0, 0, 10, 10])
    expect(area.origin).toBe('extent')
    expect(bounds(area.ring)).toEqual([0, 0, 10, 10])
    // The drawing, and only the drawing, stands inside it.
    expect(map.getSource('query-area-parquet').data).toEqual(polygon(DRAWN))
  })

  // A hand-drawn area is not a captured frame: the reader put the rectangle
  // where they meant it, so the outline lands on it, not inside it.
  it('draws a hand-drawn area on the rectangle the reader drew', () => {
    const vm = preview([0, 0, 10, 10])
    const map = createFakeMap()
    const overlay = new QueryAreaOverlay(map, { sourceId: 'query-area-parquet' })

    vm.setDrawnArea(RING)
    const area = vm.area()
    overlay.setRing(area.ring, area.origin)

    expect(area.origin).toBe('area')
    expect(map.getSource('query-area-parquet').data).toEqual(polygon(RING))
  })
})

// The preview owns the chip and the page owns the map, so MapView is where the
// one follows the other.
describe('the map view holds the outlines of the previews', () => {
  const view = () => {
    const map = createFakeMap()
    const vm = { map, stacLayer: null, _areaRings: new Map(), _areaOverlays: null }
    for (const name of [
      'setQueryArea', 'clearQueryAreas', 'restoreQueryAreas', 'onBasemapChanged',
      '_rebuildAreaTools',
      'raiseQueryAreas', 'refreshAfterQuery',
    ]) {
      vm[name] = MapView.methods[name].bind(vm)
    }
    return { vm, map }
  }

  it('outlines one area per preview', () => {
    const { vm, map } = view()

    vm.setQueryArea('parquet', RING)
    vm.setQueryArea('iceberg', RING)

    expect([...map.sources.keys()]).toEqual(['query-area-parquet', 'query-area-iceberg'])
  })

  it('builds no overlay for a preview that has no area', () => {
    const { vm, map } = view()

    vm.setQueryArea('parquet', null)

    expect(map.sources.size).toBe(0)
    expect(vm._areaRings.size).toBe(0)
  })

  // The rings outlive the map, because the chips do. The overlays do not. The
  // origin travels with the ring, so the next map insets a captured extent
  // and nothing else.
  it('remembers the rings and their origins when the map goes', () => {
    const { vm } = view()
    vm.setQueryArea('parquet', RING, 'area')

    vm.clearQueryAreas()

    expect(vm._areaOverlays).toBeNull()
    expect(vm._areaRings.get('parquet')).toEqual({ ring: RING, origin: 'area', geometry: null })
  })

  it('draws the outlines again after a basemap change', async () => {
    const { vm, map } = view()
    vm.setQueryArea('parquet', RING)
    map.sources.clear()
    map.layers.clear()

    await vm.onBasemapChanged()

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(DRAWN))
  })

  it('keeps a hand-drawn area where it was drawn across a basemap change', async () => {
    const { vm, map } = view()
    vm.setQueryArea('parquet', RING, 'area')
    map.sources.clear()
    map.layers.clear()

    await vm.onBasemapChanged()

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(RING))
  })

  // The rows of a result reach the map after the outline does, so the refresh
  // that follows a result is where the outlines go back on top.
  it('lifts every outline back over a result the map just drew', () => {
    const { vm, map } = view()
    vm.setQueryArea('parquet', RING, 'area')
    vm.setQueryArea('iceberg', RING, 'area')
    map.addLayer({ id: 'query-rows', type: 'circle', source: 'query' })

    vm.refreshAfterQuery()

    expect([...map.layers.keys()]).toEqual([
      'query-rows',
      'query-area-parquet-fill', 'query-area-parquet-line',
      'query-area-iceberg-fill', 'query-area-iceberg-line',
    ])
  })

  it('refreshes after a result when no preview outlines an area', () => {
    const { vm, map } = view()
    map.addLayer({ id: 'query-rows', type: 'circle', source: 'query' })

    expect(() => vm.refreshAfterQuery()).not.toThrow()
    expect([...map.layers.keys()]).toEqual(['query-rows'])
  })
})
