import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import QueryMapMixin from '../../src/views/QueryMapMixin.js'
import { EXTENT_SYNC_DEBOUNCE_MS } from '../../src/utils/extentSync.js'

// A stand-in for the collection and item pages: the two previews and the map,
// reduced to what QueryMapMixin speaks to. What is tested here is the page's
// half of the linkage, so the previews record rather than read.
const fakePreview = () => ({
  applied: [],
  rowsFor: null,
  applyExtent(bbox) {
    this.applied.push(bbox)
    return this.answers ?? true
  },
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
    startAreaDraw(bbox) {record.draws.push(['start', bbox]);},
    stopAreaDraw() {record.draws.push(['stop']);},
    zoomToQueryResult() {record.zooms += 1;},
    setQueryFeatureHover(id) {record.hovers.push(id);},
  },
})

const page = () => {
  const mapView = { bounds: [0, 0, 10, 10], rows: [], draws: [], zooms: 0, hovers: [] }
  const previews = { parquet: fakePreview(), iceberg: fakePreview() }
  const wrapper = mount({
    mixins: [QueryMapMixin],
    components: { MapView: mapStub(mapView) },
    methods: {
      previewFor(format) {return previews[format];},
      previewRefs() {return Object.values(previews);},
    },
    template: '<MapView ref="mapView" />',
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

  describe('the map view follows the map', () => {
    // Every settled move, whoever made it. A zoom to a result is a move to
    // somewhere, and the rows of that somewhere are what the reader now reads.
    // Before this, a zoom left the chip holding the view the map had left, and
    // the table answered for a place that was no longer on the screen.
    it('puts the view of a settled move in the chip of every preview', () => {
      const { vm, mapView, previews } = page()
      vm.onExtentState('parquet', true)

      mapView.bounds = [5, 5, 15, 15]
      vm.onCameraIdle()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(previews.parquet.applied).toEqual([[5, 5, 15, 15]])
      expect(previews.iceberg.applied).toEqual([[5, 5, 15, 15]])
    })

    it('reads the file once for a burst of movement', () => {
      const { vm } = page()
      vm.onExtentState('parquet', true)

      vm.onCameraIdle()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS - 1)
      vm.onCameraIdle()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(vm.previewRefs()[0].applied).toHaveLength(1)
    })

    it('syncs nothing while no preview has the chip in effect', () => {
      const { vm, previews } = page()

      vm.onCameraIdle()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(previews.parquet.applied).toEqual([])
    })

    // A preview that leaves the page takes its answer with it. Left behind, it
    // would keep the sync reading files for a chip that is no longer there.
    it('forgets a preview that is gone', () => {
      const { vm, previews } = page()
      vm.onExtentState('parquet', true)

      vm.forgetExtentState('parquet')
      vm.onCameraIdle()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(previews.parquet.applied).toEqual([])
    })

    it('says it is searching for as long as the read runs', async () => {
      const { vm, previews } = page()
      let finish
      previews.parquet.answers = new Promise((resolve) => { finish = resolve })
      previews.iceberg.answers = false
      vm.onExtentState('parquet', true)

      vm.onCameraIdle()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)
      await Promise.resolve()
      expect(vm.areaSearchBusy).toBe(true)

      finish()
      await vi.waitFor(() => expect(vm.areaSearchBusy).toBe(false))
    })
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

  describe('drawing an area', () => {
    // The drag that draws the rectangle ends in a map event. Without this the
    // chip would take the view behind the rectangle instead of the rectangle.
    it('holds the map view back while the reader draws', () => {
      const { vm, previews } = page()
      vm.onExtentState('parquet', true)

      vm.startDraw('parquet', null)
      vm.onCameraIdle()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(previews.parquet.applied).toEqual([])
    })

    it('lets it follow again once the rectangle is drawn', () => {
      const { vm, previews } = page()
      vm.onExtentState('parquet', true)
      vm.startDraw('parquet', null)

      vm.onAreaDrawn([1, 2, 3, 4])
      vm.onCameraIdle()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(previews.parquet.drawn.ring).toEqual([[1, 2], [3, 2], [3, 4], [1, 4], [1, 2]])
      expect(previews.parquet.applied).toHaveLength(1)
    })

    it('lets it follow again when the reader gives up', () => {
      const { vm, previews } = page()
      vm.onExtentState('parquet', true)
      vm.startDraw('parquet', null)

      vm.cancelDraw()
      vm.onCameraIdle()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(previews.parquet.applied).toHaveLength(1)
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

  describe('rows and shapes', () => {
    it('hands the rows of a preview to the map', () => {
      const { vm, mapView } = page()

      vm.onRowsChange('parquet', { loadedRows: 3 })

      expect(mapView.rows).toEqual([['parquet', { loadedRows: 3 }]])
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
