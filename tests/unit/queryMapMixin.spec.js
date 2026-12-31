import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import QueryMapMixin from '../../src/views/QueryMapMixin.js'

// A stand-in for the collection and item pages: the two previews and the map,
// reduced to what QueryMapMixin speaks to. What is tested here is the page's
// half of the linkage, so the previews record rather than read.
const SHAPE_FOR_CHIP = { type: 'Polygon', coordinates: [[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]]] }

const fakePreview = () => ({
  areaBbox: () => [1, 2, 3, 4],
  areaGeometryFor: () => SHAPE_FOR_CHIP,
  areaChipId: () => 7,
  setDrawnArea(shape, id) {
    this.drawn = { ring: shape, shape, id }
    return true
  },
  // The GeoParquet and Iceberg previews own this: the drawing a dialog was
  // waiting for was called off. See ParquetViewer.onDrawCancelled.
  onDrawCancelled() {
    this.cancelled = (this.cancelled ?? 0) + 1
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
    setQueryArea(format, ring, origin, geometry) {
      record.areas.push([format, ring, origin ?? null, geometry ?? null]);
    },
    startAreaDraw(bbox, tool) {record.draws.push(['start', bbox, tool ?? null]);},
    stopAreaDraw() {record.draws.push(['stop']);},
    startAreaEdit(shape, format) {record.edits.push(['start', shape, format ?? null]);},
    // The real map coalesces a flurry of vertex drags and flushes the last of
    // them as it stops, then says the mode is over. Both arrive as events, so
    // the stand-in emits them in that order too.
    stopAreaEdit() {
      record.edits.push(['stop']);
      if (record.flush) {this.$emit('area-edited', record.flush);}
      this.$emit('edit-ended');
    },
    zoomToQueryResult() {record.zooms += 1;},
    setQueryFeatureHover(id) {record.hovers.push(id);},
  },
})

const page = ({ withMap = true } = {}) => {
  const mapView = {
    bounds: [0, 0, 10, 10], rows: [], areas: [], draws: [], edits: [], zooms: 0, hovers: [], flush: null,
  }
  const previews = { parquet: fakePreview(), iceberg: fakePreview() }
  const wrapper = mount({
    data() {return { mapReady: withMap };},
    mixins: [QueryMapMixin],
    components: { MapView: mapStub(mapView) },
    methods: {
      previewFor(format) {return previews[format];},
      previewRefs() {return Object.values(previews);},
    },
    // Bound as the collection and item pages bind them, so an event the map
    // emits mid-call reaches the page's handler exactly as it does in the app.
    template: '<MapView v-if="mapReady" ref="mapView"'
      + ' @area-drawn="onAreaDrawn" @draw-cancel="cancelDraw"'
      + ' @area-edited="onAreaEdited" @edit-ended="onEditEnded" />',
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
        ['parquet', ring, 'extent', null],
        ['iceberg', ring, 'area', null],
      ])
    })

    // A boundary from the place search is more than one ring, and the whole
    // shape rides along so the outline draws its islands and its holes.
    it('hands the whole shape over when the area is more than one ring', () => {
      const { vm, mapView } = page()
      const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]
      const geometry = { type: 'MultiPolygon', coordinates: [[ring], [ring]] }

      vm.onAreaOverlay('parquet', { ring, geometry, origin: 'area' })

      expect(mapView.areas).toEqual([['parquet', ring, 'area', geometry]])
    })

    it('takes the outline off when the chip goes', () => {
      const { vm, mapView } = page()

      vm.onAreaOverlay('parquet', null)

      expect(mapView.areas).toEqual([['parquet', null, null, null]])
    })

    it('takes the outline off with the preview that asked for it', () => {
      const { vm, mapView } = page()

      vm.forgetArea('iceberg')

      expect(mapView.areas).toEqual([['iceberg', null, null, null]])
    })
  })

  describe('drawing an area', () => {
    it('hands the rectangle the reader drew to the preview that asked', () => {
      const { vm, previews } = page()
      vm.startDraw('parquet', { id: null, tool: 'rectangle' })

      vm.onAreaDrawn([1, 2, 3, 4])

      expect(previews.parquet.drawn.ring).toEqual([[1, 2], [3, 2], [3, 4], [1, 4], [1, 2]])
      expect(vm.drawing).toBe(false)
    })

    it('shows the rectangle a chip already holds', () => {
      const { vm, mapView } = page()

      vm.startDraw('parquet', { id: 7, tool: 'rectangle' })

      expect(mapView.draws).toContainEqual(['start', [1, 2, 3, 4], 'rectangle'])
    })

    it('a second ask leaves the mode', () => {
      const { vm, mapView } = page()
      vm.startDraw('parquet', { id: null, tool: 'rectangle' })

      vm.startDraw('parquet', { id: null, tool: 'rectangle' })

      expect(vm.drawing).toBe(false)
      expect(mapView.draws.at(-1)).toEqual(['stop'])
    })

    // The polygon tool arms the map itself; nothing here reopens a shape from
    // a chip, because a map cannot put the reader back mid-ring.
    it('arms the polygon tool from nothing, even for a held chip', () => {
      const { vm, mapView } = page()

      vm.startDraw('parquet', { id: 7, tool: 'polygon' })

      expect(mapView.draws).toContainEqual(['start', null, 'polygon'])
      expect(vm.drawingTool).toBe('polygon')
    })

    // Asking for the other tool while one is armed switches to it. Asking for
    // the armed one again is the reader cancelling, which is how the chip bar
    // words that entry.
    it('switches tools, and leaves the mode on the armed one', () => {
      const { vm, mapView } = page()
      vm.startDraw('parquet', { id: null, tool: 'rectangle' })

      vm.startDraw('parquet', { id: null, tool: 'polygon' })
      expect(vm.drawing).toBe(true)
      expect(vm.drawingTool).toBe('polygon')

      vm.startDraw('parquet', { id: null, tool: 'polygon' })
      expect(vm.drawing).toBe(false)
      expect(mapView.draws.at(-1)).toEqual(['stop'])
    })

    it('hands a drawn polygon over as the shape it is', () => {
      const { vm, previews } = page()
      const polygon = {
        type: 'Polygon',
        coordinates: [[[0, 0], [2, 0], [2, 2], [0, 0]]],
      }
      vm.startDraw('parquet', { id: null, tool: 'polygon' })

      vm.onAreaDrawn(polygon)

      expect(previews.parquet.drawn.shape).toEqual(polygon)
      expect(vm.drawing).toBe(false)
    })
  })

  describe('reshaping an area', () => {
    // The map holds the last of a flurry of vertex drags and flushes it as it
    // stops. `onAreaEdited` drops a shape once the mode is over, so the
    // teardown has to come before the flag goes down, or the reader's last
    // adjustment is thrown away as they leave the tool.
    it('delivers the edit the map flushes as it stops', () => {
      const { vm, mapView, previews } = page()
      const flushed = { type: 'Polygon', coordinates: [[[0, 0], [9, 0], [9, 9], [0, 0]]] }
      mapView.flush = flushed
      vm.toggleEdit('parquet', 7)

      vm.stopEdit()

      expect(previews.parquet.drawn.shape).toEqual(flushed)
      expect(previews.parquet.drawn.id).toBe(7)
      expect(vm.editing).toBe(false)
    })

    // The map's own edit-ended arrives during that teardown, which must cost
    // nothing: the page has already ended the mode.
    it('takes the map saying so a second time', () => {
      const { vm, mapView } = page()
      vm.toggleEdit('parquet', 7)

      vm.stopEdit()
      vm.onEditEnded()

      expect(vm.editing).toBe(false)
      expect(mapView.edits.filter(entry => entry[0] === 'stop')).toHaveLength(1)
    })

    // `stopAreaDraw` tears the drawing tool down without it emitting a cancel,
    // so nothing else would clear the page's own drawing mode.
    it('leaves the drawing mode when the reader reshapes instead', () => {
      const { vm, mapView } = page()
      vm.startDraw('parquet', { id: null, tool: 'rectangle' })

      vm.startDraw('parquet', { id: 7, tool: 'edit' })

      expect(vm.drawing).toBe(false)
      expect(vm.editing).toBe(true)
      expect(mapView.draws).toContainEqual(['stop'])
    })
  })

  describe('an area the reader searched for', () => {
    // "Filter table to this area" cancels the draw and hands the boundary over
    // in the same tick. The preview is told of the cancel before the boundary
    // reaches it, so a dialog waiting for a rectangle does not swallow it.
    it('tells the preview the draw was called off before handing the area over', () => {
      const { vm, previews } = page()
      const order = []
      previews.parquet.onDrawCancelled = () => order.push('cancelled')
      previews.parquet.setDrawnArea = (shape) => {
        order.push('area')
        previews.parquet.drawn = { shape }
        return true
      }
      previews.parquet.geometryColumnForQuery = 'geom'
      vm.startDraw('parquet', { id: null, tool: 'rectangle' })

      expect(vm.filterToArea(SHAPE_FOR_CHIP)).toBe(true)

      expect(order).toEqual(['cancelled', 'area'])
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

      vm.stopPendingRows()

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
