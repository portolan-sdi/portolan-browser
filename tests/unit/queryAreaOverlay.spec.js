import { describe, it, expect, beforeEach, vi } from 'vitest'
import QueryAreaOverlay from '../../src/components/maps/QueryAreaOverlay.js'
import MapView from '../../src/components/MapView.vue'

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
  }
}

const RING = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]
const polygon = ring => ({
  type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] },
})
const empty = { type: 'FeatureCollection', features: [] }

describe('the outline of the area a query filters by', () => {
  let map
  let overlay

  beforeEach(() => {
    map = createFakeMap()
    overlay = new QueryAreaOverlay(map, { sourceId: 'query-area-parquet' })
  })

  it('draws the ring as a filled, dashed rectangle', () => {
    overlay.setRing(RING)

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(RING))
    expect(map.getLayer('query-area-parquet-fill').type).toBe('fill')
    const line = map.getLayer('query-area-parquet-line')
    expect(line.type).toBe('line')
    expect(line.paint['line-dasharray']).toEqual([2, 2])
  })

  // Each preview has its own, so the two can outline their own area at once,
  // and neither collides with the rectangle a drag draws.
  it('keeps its own source per preview', () => {
    const other = new QueryAreaOverlay(map, { sourceId: 'query-area-iceberg' })

    overlay.setRing(RING)
    other.setRing([[20, 20], [21, 20], [21, 21], [20, 21], [20, 20]])

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(RING))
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
    expect(map.getSource('query-area-parquet').data).toEqual(polygon(RING))
  })

  // A basemap change takes the whole style, sources and all. The chip did not
  // change, so the outline goes back on the new style.
  it('draws the ring again after a style change took the source', () => {
    overlay.setRing(RING)
    map.sources.clear()
    map.layers.clear()

    overlay.restore()

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(RING))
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
})

// The preview owns the chip and the page owns the map, so MapView is where the
// one follows the other.
describe('the map view holds the outlines of the previews', () => {
  const view = () => {
    const map = createFakeMap()
    const vm = { map, stacLayer: null, _areaRings: new Map(), _areaOverlays: null }
    for (const name of ['setQueryArea', 'clearQueryAreas', 'restoreQueryAreas', 'onBasemapChanged']) {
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

  // The rings outlive the map, because the chips do. The overlays do not.
  it('remembers the rings when the map goes', () => {
    const { vm } = view()
    vm.setQueryArea('parquet', RING)

    vm.clearQueryAreas()

    expect(vm._areaOverlays).toBeNull()
    expect(vm._areaRings.get('parquet')).toBe(RING)
  })

  it('draws the outlines again after a basemap change', async () => {
    const { vm, map } = view()
    vm.setQueryArea('parquet', RING)
    map.sources.clear()
    map.layers.clear()

    await vm.onBasemapChanged()

    expect(map.getSource('query-area-parquet').data).toEqual(polygon(RING))
  })
})
