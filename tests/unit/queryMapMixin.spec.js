import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import QueryMapMixin from '../../src/views/QueryMapMixin.js'

// A stand-in for the collection and item pages: the two previews and the map,
// reduced to what QueryMapMixin speaks to. What is tested here is the page's
// half of the linkage, so the previews record rather than read.
const fakePreview = () => ({
  areaBbox: () => [1, 2, 3, 4],
  setDrawnArea(ring, id) {
    this.drawn = { ring, id }
    return true
  },
})

// The map, as a child the page holds by ref, because $refs is what the mixin
// reaches the map through.
const mapStub = record => ({
  name: 'MapView',
  template: '<div />',
  methods: {
    getBoundsArray() {return record.bounds;},
    setQueryRows(format, payload) {record.rows.push([format, payload]);},
    setQueryArea(format, ring, origin) {record.areas.push([format, ring, origin ?? null]);},
    startAreaDraw(bbox) {record.draws.push(['start', bbox]);},
    stopAreaDraw() {record.draws.push(['stop']);},
    zoomToQueryResult() {record.zooms += 1;},
    setQueryFeatureHover(id) {record.hovers.push(id);},
    setZarrSelection(selection) {record.zarr.push(selection);},
  },
})

const page = ({ withMap = true } = {}) => {
  const mapView = { bounds: [0, 0, 10, 10], rows: [], areas: [], draws: [], zooms: 0, hovers: [], zarr: [] }
  const previews = { parquet: fakePreview(), iceberg: fakePreview() }
  const wrapper = mount({
    data() {return { mapReady: withMap };},
    mixins: [QueryMapMixin],
    components: { MapView: mapStub(mapView) },
    methods: {
      previewFor(format) {return previews[format];},
      previewRefs() {return Object.values(previews);},
    },
    template: '<MapView v-if="mapReady" ref="mapView" />',
  })
  return { wrapper, vm: wrapper.vm, mapView, previews }
}

describe('the page keeps the map and the previews describing one thing', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // Nothing here follows the camera. The model has one working set, which one
  // explicit run produced, and a pan is not a run.
  it('has no camera following left in it', () => {
    const { vm } = page()

    expect(vm.onCameraIdle).toBeUndefined()
    expect(vm.searchThisArea).toBeUndefined()
    expect(vm.onExtentState).toBeUndefined()
    expect(vm.applyMapExtent).toBeUndefined()
  })

  describe('"Show on map"', () => {
    // One box for the page, so one automatic tick for the page. Held per
    // preview, the two previews would each spend a tick of their own.
    it('ticks itself once when a preview asks', () => {
      const { vm } = page()

      vm.onRequestShowOnMap()

      expect(vm.showQueryOnMap).toBe(true)
    })

    it('stays off for good once the reader unticks it', async () => {
      const { vm, wrapper } = page()
      vm.onRequestShowOnMap()

      vm.showQueryOnMap = false
      await wrapper.vm.$nextTick()
      vm.onRequestShowOnMap()

      expect(vm.showQueryOnMap).toBe(false)
    })

    it('does not tick a second time for the other preview', async () => {
      const { vm, wrapper } = page()
      vm.onRequestShowOnMap()
      vm.showQueryOnMap = false
      await wrapper.vm.$nextTick()

      vm.onRequestShowOnMap()

      expect(vm.showQueryOnMap).toBe(false)
    })
  })

  describe('the area a preview filters by', () => {
    it('outlines the area of the enabled chip, with its origin', () => {
      const { vm, mapView } = page()
      const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]

      vm.onAreaOverlay('parquet', { ring, origin: 'extent' })
      vm.onAreaOverlay('iceberg', { ring, origin: 'area' })

      expect(mapView.areas).toEqual([
        ['parquet', ring, 'extent'],
        ['iceberg', ring, 'area'],
      ])
    })

    it('takes the outline off when the chip goes', () => {
      const { vm, mapView } = page()

      vm.onAreaOverlay('parquet', null)

      expect(mapView.areas).toEqual([['parquet', null, null]])
    })

    it('takes the outline off with the preview that asked for it', () => {
      const { vm, mapView } = page()

      vm.forgetArea('iceberg')

      expect(mapView.areas).toEqual([['iceberg', null, null]])
    })
  })

  describe('drawing an area', () => {
    it('hands the rectangle the reader drew to the preview that asked', () => {
      const { vm, previews } = page()
      vm.startDraw('parquet', null)

      vm.onAreaDrawn([1, 2, 3, 4])

      expect(previews.parquet.drawn.ring).toEqual([[1, 2], [3, 2], [3, 4], [1, 4], [1, 2]])
      expect(vm.drawing).toBe(false)
    })

    it('shows the rectangle a chip already holds', () => {
      const { vm, mapView } = page()

      vm.startDraw('parquet', 7)

      expect(mapView.draws).toContainEqual(['start', [1, 2, 3, 4]])
    })

    it('a second ask leaves the mode', () => {
      const { vm, mapView } = page()
      vm.startDraw('parquet', null)

      vm.startDraw('parquet', null)

      expect(vm.drawing).toBe(false)
      expect(mapView.draws.at(-1)).toEqual(['stop'])
    })
  })

  describe('the Zarr store drawer', () => {
    it('hands the drawer\'s selection to the map', () => {
      const { vm, mapView } = page()

      vm.onZarrSelection({ asset: 'zarr', variable: 'temperature_2m', pins: {} })

      expect(mapView.zarr).toEqual([{ asset: 'zarr', variable: 'temperature_2m', pins: {} }])
    })

    // The drawer emits its first selection as it mounts, which can be before
    // the map's own chunk has loaded.
    it('holds a selection that arrives before the map', async () => {
      const { vm, wrapper, mapView } = page({ withMap: false })

      vm.onZarrSelection({ asset: 'zarr', variable: 'A', pins: {} })
      expect(mapView.zarr).toEqual([])

      vm.mapReady = true
      await wrapper.vm.$nextTick()
      vi.advanceTimersByTime(50)

      expect(mapView.zarr).toEqual([{ asset: 'zarr', variable: 'A', pins: {} }])
    })

    // The selection is the whole state rather than a delta, so only the last
    // one has to reach the map.
    it('sends only the newest selection once the map arrives', async () => {
      const { vm, wrapper, mapView } = page({ withMap: false })

      vm.onZarrSelection({ asset: 'zarr', variable: 'A', pins: {} })
      vm.onZarrSelection({ asset: 'zarr', variable: 'B', pins: {} })
      vm.mapReady = true
      await wrapper.vm.$nextTick()
      vi.advanceTimersByTime(50)

      expect(mapView.zarr).toEqual([{ asset: 'zarr', variable: 'B', pins: {} }])
    })

    it('stops waiting for a map when the page goes', () => {
      const { vm, mapView } = page({ withMap: false })
      vm.onZarrSelection({ asset: 'zarr', variable: 'A', pins: {} })
      vm.stopPendingMapRetries()
      vi.advanceTimersByTime(50 * 41)
      expect(mapView.zarr).toEqual([])
    })
  })

  describe('rows and shapes', () => {
    it('hands the rows of a preview to the map', () => {
      const { vm, mapView } = page()

      vm.onRowsChange('parquet', { loadedRows: 3 })

      expect(mapView.rows).toEqual([['parquet', { loadedRows: 3 }]])
    })

    // MapView loads as its own chunk, which can resolve after the first run
    // lands. A set that arrives before the map waits for it, rather than be
    // dropped and leave the map empty until the reader runs again.
    it('holds a set that arrives before the map and delivers it', async () => {
      const { vm, wrapper, mapView } = page({ withMap: false })

      vm.onRowsChange('parquet', { loadedRows: 3 })
      expect(mapView.rows).toEqual([])

      vm.mapReady = true
      await wrapper.vm.$nextTick()
      vi.advanceTimersByTime(50)

      expect(mapView.rows).toEqual([['parquet', { loadedRows: 3 }]])
    })

    it('gives up on a map that never comes', () => {
      const { vm } = page({ withMap: false })

      vm.onRowsChange('parquet', { loadedRows: 3 })
      vi.advanceTimersByTime(50 * 41)

      expect(vm._pendingRows).toBeNull()
    })

    it('forgets a held set when the page goes', () => {
      const { vm } = page({ withMap: false })
      vm.onRowsChange('parquet', { loadedRows: 3 })

      vm.stopPendingMapRetries()

      expect(vm._pendingRows).toBeNull()
    })

    it('passes a hover each way', () => {
      const { vm, mapView } = page()

      vm.onFeatureHover(4)
      vm.onHighlightFeature(9)

      expect(vm.hoveredFeature).toBe(4)
      expect(mapView.hovers).toEqual([9])
    })

    it('zooms to the result when a preview asks', () => {
      const { vm, mapView } = page()

      vm.zoomToResults()

      expect(mapView.zooms).toBe(1)
    })
  })
})
