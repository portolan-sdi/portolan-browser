// Reshaping the area a chip already holds.
//
// The handles are the borrowed tool's (cng-map-widgets' `createEditTool`), and
// what is tested here is the seam around them: that the map builds the editor
// on the shape the chip holds, coalesces a flurry of edits without losing the
// last, takes its own outline off while the handles are on and puts it back
// after, and that the page routes an edit into the chip it came from.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createStore } from 'vuex'

const createEditTool = vi.fn()
vi.mock('../../src/utils/areaTools.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    loadAreaTools: vi.fn(async () => ({ createEditTool })),
  }
})

import MapView from '../../src/components/MapView.vue'
import QueryMapMixin from '../../src/views/QueryMapMixin.js'
import { loadAreaTools } from '../../src/utils/areaTools.js'

const RING = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]
const SHAPE = { type: 'Polygon', coordinates: [RING] }
const EDITED = { type: 'Polygon', coordinates: [[[0, 0], [11, 0], [10, 10], [0, 10], [0, 0]]] }

function fakeTool() {
  const handlers = new Map()
  return {
    removed: false,
    remove() {this.removed = true;},
    on(event, fn) {
      handlers.set(event, fn)
      return () => handlers.delete(event)
    },
    fire(event, payload) {handlers.get(event)?.(payload);},
  }
}

// Every view built, so a test that leaves the editing mode on does not leave
// its document key listener behind for the next one to trip over.
const built = []

// MapView reduced to the state its editing methods read.
function view() {
  const emitted = []
  const overlay = { setRing: vi.fn() }
  const vm = {
    map: { id: 'map' },
    drawing: false,
    drawingTool: null,
    editing: false,
    drawArming: false,
    areaToolError: false,
    _draw: null,
    _drawBbox: null,
    _areaToolGeneration: 0,
    _edit: null,
    _editFormat: null,
    _editKeyHandler: null,
    _editTimer: null,
    _pendingEdit: null,
    _areaRings: new Map(),
    _areaOverlays: new Map([['parquet', overlay]]),
    $t: key => key,
    $emit: (...args) => emitted.push(args),
  }
  for (const name of [
    'startAreaEdit', 'stopAreaEdit', '_onEdited', '_flushEdit', '_hideQueryArea',
    '_queryAreaArgs', 'setQueryArea', 'stopAreaDraw',
    '_armEditEscape', '_disarmEditEscape',
  ]) {
    vm[name] = MapView.methods[name].bind(vm)
  }
  built.push(vm)
  return { vm, emitted, overlay }
}

describe('the map’s shape-editing mode', () => {
  let tool

  afterEach(() => {
    for (const vm of built.splice(0)) {vm._disarmEditEscape();}
  })

  beforeEach(() => {
    vi.useFakeTimers()
    tool = fakeTool()
    createEditTool.mockReset()
    createEditTool.mockImplementation(() => tool)
    loadAreaTools.mockClear()
  })

  // The editor takes an Area; a name and a geometry are all it reads of one,
  // and it builds the edited Area itself.
  it('builds the editor on the shape the chip holds', async () => {
    const { vm } = view()

    await vm.startAreaEdit(SHAPE, 'parquet')

    expect(createEditTool).toHaveBeenCalledTimes(1)
    const [map, area] = createEditTool.mock.calls[0]
    expect(map).toBe(vm.map)
    expect(area.geometry).toBe(SHAPE)
    expect(vm.editing).toBe(true)
  })

  // The editor is fetched on demand, and a reader who asked for the handles
  // and got nothing is owed the reason on the map. A console warning is for us.
  it('says on the map when the editor cannot be loaded', async () => {
    const { vm } = view()
    loadAreaTools.mockRejectedValueOnce(new Error('offline'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    await vm.startAreaEdit(SHAPE, 'parquet')

    expect(vm.areaToolError).toBe(true)
    expect(vm.editing).toBe(false)
  })

  it('does nothing without a shape to reshape', async () => {
    const { vm } = view()

    await vm.startAreaEdit(null, 'parquet')

    expect(createEditTool).not.toHaveBeenCalled()
    expect(vm.editing).toBe(false)
  })

  // Two outlines over one area read as two areas, so the chip's own comes off
  // for as long as the handles are on, and goes back on from the chip after.
  it('takes the chip’s outline off and puts it back', async () => {
    const { vm, overlay } = view()
    vm._areaRings.set('parquet', { ring: RING, origin: 'area', geometry: null })
    await vm.startAreaEdit(SHAPE, 'parquet')

    expect(overlay.setRing).toHaveBeenCalledWith(null)
    // Every edit updates the chip, which asks for the outline again. It stays
    // off until the handles do.
    overlay.setRing.mockClear()
    vm.setQueryArea('parquet', RING, 'area', null)
    expect(overlay.setRing).not.toHaveBeenCalled()

    vm.stopAreaEdit()

    expect(overlay.setRing).toHaveBeenCalledWith(RING, 'area', null)
  })

  it('coalesces a flurry of edits into one', async () => {
    const { vm, emitted } = view()
    await vm.startAreaEdit(SHAPE, 'parquet')

    tool.fire('change', { area: { geometry: SHAPE } })
    tool.fire('change', { area: { geometry: EDITED } })
    expect(emitted).toEqual([])

    vi.advanceTimersByTime(250)

    expect(emitted).toEqual([['area-edited', EDITED]])
  })

  // The reader's last drag is the shape they meant. Leaving the mode while it
  // is still waiting must not throw it away.
  it('never loses the last edit when the mode ends', async () => {
    const { vm, emitted } = view()
    await vm.startAreaEdit(SHAPE, 'parquet')
    tool.fire('change', { area: { geometry: EDITED } })

    vm.stopAreaEdit()

    expect(emitted).toEqual([['area-edited', EDITED], ['edit-ended']])
    expect(tool.removed).toBe(true)
  })

  it('says the mode is over only when it was on', async () => {
    const { vm, emitted } = view()

    vm.stopAreaEdit()

    expect(emitted).toEqual([])
  })

  // `map.setStyle` drops every source and layer the new style does not carry,
  // which is all of the editor's, and the editor does not watch for it. A
  // reader who changes the base map mid-gesture would be left in a mode with
  // nothing on the map to show for it.
  it('builds the handles again after a style change, on the shape as it stands', async () => {
    const { vm } = view()
    vm.stacLayer = null
    vm.restoreQueryAreas = () => {}
    vm._rebuildAreaTools = MapView.methods._rebuildAreaTools.bind(vm)
    vm.onBasemapChanged = MapView.methods.onBasemapChanged.bind(vm)
    await vm.startAreaEdit(SHAPE, 'parquet')
    tool.fire('change', { area: { geometry: EDITED } })

    await vm.onBasemapChanged()

    expect(createEditTool).toHaveBeenCalledTimes(2)
    expect(createEditTool.mock.calls[1][1].geometry).toBe(EDITED)
    expect(vm.editing).toBe(true)
  })

  /**
   * The defect this covers: a reader who opened the handles from the place
   * search was stuck in the mode. The handles have no exit of their own, the
   * hint named none, and the chip menu that would toggle the mode off is not
   * where that reader came from. Escape is the way out of the drawing mode, so
   * it is the way out of this one.
   */
  it('leaves the mode on Escape, with the handles off and the last edit kept', async () => {
    const { vm, emitted } = view()
    await vm.startAreaEdit(SHAPE, 'parquet')
    tool.fire('change', { area: { geometry: EDITED } })

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))

    expect(vm.editing).toBe(false)
    expect(tool.removed).toBe(true)
    // The chip keeps the shape as the reader last dragged it, not as it was
    // when the mode began.
    expect(emitted).toEqual([['area-edited', EDITED], ['edit-ended']])
  })

  it('leaves the keys alone once the mode is over', async () => {
    const { vm, emitted } = view()
    await vm.startAreaEdit(SHAPE, 'parquet')
    vm.stopAreaEdit()
    emitted.length = 0

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))

    expect(emitted).toEqual([])
  })

  // The chip's outline goes back on when the mode ends, however it ends: a
  // reader who leaves the editor must not be left with an area in effect and
  // nothing on the map to say which.
  it('puts the chip’s outline back when Escape ends the mode', async () => {
    const { vm, overlay } = view()
    vm._areaRings.set('parquet', { ring: RING, origin: 'area', geometry: null })
    await vm.startAreaEdit(SHAPE, 'parquet')
    overlay.setRing.mockClear()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))

    expect(overlay.setRing).toHaveBeenCalledWith(RING, 'area', null)
  })

  it('builds nothing when the reader has left before the editor loaded', async () => {
    const { vm } = view()
    const started = vm.startAreaEdit(SHAPE, 'parquet')
    vm.stopAreaEdit()

    await started

    expect(createEditTool).not.toHaveBeenCalled()
  })
})

// The way out has to be *visible*, not only bound to a key: a reader with the
// handles on the map and no button anywhere is stuck until they guess.
describe('the way out of the editing mode on the map', () => {
  const mapView = (methods = {}) => mount(
    { ...MapView, mounted() {}, methods: { ...MapView.methods, ...methods } },
    {
      shallow: true,
      global: { plugins: [createStore({ state: {} })], mocks: { $t: key => key } },
    },
  )

  it('offers a Done control while the handles are on, and not before', async () => {
    const wrapper = mapView()

    expect(wrapper.find('.map-draw-done').exists()).toBe(false)

    await wrapper.setData({ editing: true })

    expect(wrapper.find('.map-draw-done').text()).toBe('query.draw.editDone')
    // The hint is still what it was: the control stands beside it.
    expect(wrapper.find('.map-draw-hint').text()).toContain('query.draw.editHint')
  })

  it('ends the mode when the reader presses it', async () => {
    const stopAreaEdit = vi.fn()
    const wrapper = mapView({ stopAreaEdit })
    await wrapper.setData({ editing: true })

    await wrapper.find('.map-draw-done').trigger('click')

    expect(stopAreaEdit).toHaveBeenCalledTimes(1)
  })

  // The drawing mode names Escape in its own hint and finishes a shape with a
  // click. A Done button there would be a second way to end something that is
  // already ended by the gesture.
  it('leaves the drawing mode’s own hint alone', async () => {
    const wrapper = mapView()

    await wrapper.setData({ drawing: true, drawingTool: 'polygon' })

    expect(wrapper.find('.map-draw-done').exists()).toBe(false)
  })
})

// The page's half: which preview's chip an edit belongs to.
describe('the page routes an edit to the chip it came from', () => {
  const fakePreview = () => ({
    shape: null,
    areaBbox: () => [1, 2, 3, 4],
    areaGeometryFor(id) {return id === 7 ? SHAPE : null;},
    setDrawnArea(shape, id) {
      this.shape = { shape, id }
      return true
    },
  })

  const page = () => {
    const mapView = { edits: [], draws: [] }
    const previews = { parquet: fakePreview(), iceberg: fakePreview() }
    const wrapper = mount({
      mixins: [QueryMapMixin],
      components: {
        MapView: {
          name: 'MapView',
          template: '<div />',
          methods: {
            startAreaEdit(shape, format) {mapView.edits.push(['start', shape, format]);},
            stopAreaEdit() {mapView.edits.push(['stop']);},
            startAreaDraw(bbox, tool) {mapView.draws.push(['start', bbox, tool]);},
            stopAreaDraw() {mapView.draws.push(['stop']);},
          },
        },
      },
      methods: {
        previewFor(format) {return previews[format];},
        previewRefs() {return Object.values(previews);},
      },
      template: '<MapView ref="mapView" />',
    })
    return { vm: wrapper.vm, mapView, previews }
  }

  it('starts the editor on the shape the named chip holds', () => {
    const { vm, mapView } = page()

    vm.startDraw('parquet', { id: 7, tool: 'edit' })

    expect(mapView.edits).toEqual([['start', SHAPE, 'parquet']])
    expect(vm.editing).toBe(true)
  })

  // A captured extent is the camera's own box. There is no shape to take hold
  // of, so the menu's entry is not offered and nothing happens if it is asked.
  it('does nothing for a chip with no shape', () => {
    const { vm, mapView } = page()

    vm.startDraw('parquet', { id: 3, tool: 'edit' })

    expect(mapView.edits).toEqual([])
    expect(vm.editing).toBe(false)
  })

  it('asking again leaves the mode', () => {
    const { vm, mapView } = page()
    vm.startDraw('parquet', { id: 7, tool: 'edit' })

    vm.startDraw('parquet', { id: 7, tool: 'edit' })

    expect(mapView.edits.at(-1)).toEqual(['stop'])
    expect(vm.editing).toBe(false)
  })

  it('hands a reshaped area to the chip it came from', () => {
    const { vm, previews } = page()
    vm.startDraw('parquet', { id: 7, tool: 'edit' })

    vm.onAreaEdited(EDITED)

    expect(previews.parquet.shape).toEqual({ shape: EDITED, id: 7 })
    expect(previews.iceberg.shape).toBeNull()
  })

  // An edit that lands after the mode is over belongs to nothing.
  it('drops an edit once the mode has ended', () => {
    const { vm, previews } = page()
    vm.startDraw('parquet', { id: 7, tool: 'edit' })
    vm.onEditEnded()

    vm.onAreaEdited(EDITED)

    expect(previews.parquet.shape).toBeNull()
  })

  // Drawing a new shape replaces the one being reshaped, so the handles come
  // off rather than standing over an area that is going.
  it('ends the editing mode when a drawing starts', () => {
    const { vm, mapView } = page()
    vm.startDraw('parquet', { id: 7, tool: 'edit' })

    vm.startDraw('parquet', { id: null, tool: 'polygon' })

    expect(mapView.edits.at(-1)).toEqual(['stop'])
    expect(vm.editing).toBe(false)
    expect(mapView.draws).toContainEqual(['start', null, 'polygon'])
  })
})
