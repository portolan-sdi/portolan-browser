// Drawing a polygon to filter by.
//
// The rectangle tool is this browser's own (maps/BboxDrawInteraction); the
// polygon tool is cng-map-widgets'. What is tested here is the seam: that the
// map arms the borrowed tool, hands its shape over as plain GeoJSON, takes the
// tool down again on every ending, and never arms a map the reader has already
// left.

import { describe, it, expect, beforeEach, vi } from 'vitest'

const createDrawTool = vi.fn()
vi.mock('../../src/utils/areaTools.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    loadAreaTools: vi.fn(async () => ({ createDrawTool })),
  }
})

import MapView from '../../src/components/MapView.vue'
import { loadAreaTools } from '../../src/utils/areaTools.js'

const POLYGON = { type: 'Polygon', coordinates: [[[0, 0], [2, 0], [2, 2], [0, 0]]] }

// The tool `createDrawTool` returns, reduced to what MapView speaks to.
function fakeTool() {
  const handlers = new Map()
  return {
    armed: null,
    removed: false,
    disarmed: 0,
    arm(tool) {this.armed = tool;},
    disarm() {this.disarmed += 1;},
    remove() {this.removed = true;},
    on(event, fn) {
      handlers.set(event, fn)
      return () => handlers.delete(event)
    },
    fire(event, payload) {handlers.get(event)?.(payload);},
  }
}

// MapView reduced to the state the drawing methods read, with the emits
// recorded rather than dispatched.
function view() {
  const emitted = []
  const vm = {
    map: { id: 'map' },
    drawing: false,
    drawingTool: null,
    drawArming: false,
    areaToolError: false,
    _draw: null,
    _drawBbox: null,
    _areaToolGeneration: 0,
    $t: key => key,
    $emit: (...args) => emitted.push(args),
  }
  for (const name of ['startAreaDraw', 'stopAreaDraw', '_startPolygonDraw']) {
    vm[name] = MapView.methods[name].bind(vm)
  }
  return { vm, emitted }
}

describe('the polygon drawing mode', () => {
  let tool

  beforeEach(() => {
    tool = fakeTool()
    createDrawTool.mockReset()
    createDrawTool.mockImplementation(() => tool)
    loadAreaTools.mockClear()
  })

  it('arms the borrowed tool for polygons alone, with a translated name', async () => {
    const { vm } = view()

    await vm.startAreaDraw(null, 'polygon')

    expect(createDrawTool).toHaveBeenCalledTimes(1)
    const [map, options] = createDrawTool.mock.calls[0]
    expect(map).toBe(vm.map)
    expect(options.tools).toEqual(['polygon'])
    expect(options.names.drawn).toBe('query.chips.drawnArea')
    expect(tool.armed).toBe('polygon')
    expect(vm.drawing).toBe(true)
    expect(vm.drawingTool).toBe('polygon')
  })

  it('hands the drawn shape over as plain GeoJSON and ends the mode', async () => {
    const { vm, emitted } = view()
    await vm.startAreaDraw(null, 'polygon')

    tool.fire('area', { area: { geometry: POLYGON } })

    expect(emitted).toEqual([['area-drawn', POLYGON]])
    expect(vm.drawing).toBe(false)
    // Removing the tool takes its layers off the map; disarming it takes the
    // canvas listeners off. Both, or the next click is still read as a vertex.
    expect(tool.disarmed).toBe(1)
    expect(tool.removed).toBe(true)
  })

  // An Area carries a filter geometry beside the one it displays, and the
  // filter is what the condition holds — see `areaShape`.
  it('prefers the filter geometry an Area carries', async () => {
    const { vm, emitted } = view()
    const filterGeometry = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }
    await vm.startAreaDraw(null, 'polygon')

    tool.fire('area', { area: { geometry: POLYGON, filterGeometry } })

    expect(emitted).toEqual([['area-drawn', filterGeometry]])
  })

  it('ends the mode when the reader gives up', async () => {
    const { vm, emitted } = view()
    await vm.startAreaDraw(null, 'polygon')

    tool.fire('cancel', {})
    // The ending waits a microtask, so a shape the tool emits after disarming
    // itself can still get through. See the disarm-order case below.
    await Promise.resolve()

    expect(emitted).toEqual([['draw-cancel']])
    expect(vm.drawing).toBe(false)
    expect(tool.disarmed).toBe(1)
    expect(tool.removed).toBe(true)
  })

  // The tool disarms itself as well as saying it cancelled, and a shape it has
  // already handed over disarms it too. Neither may report a cancel over a mode
  // that is already finished: the chip bar would then be told to forget an area
  // the reader just made.
  it('reports one ending, whichever events the tool fires', async () => {
    const { vm, emitted } = view()
    await vm.startAreaDraw(null, 'polygon')

    tool.fire('area', { area: { geometry: POLYGON } })
    tool.fire('disarmed', {})
    tool.fire('cancel', {})

    expect(emitted).toEqual([['area-drawn', POLYGON]])
  })

  // The order the tool actually uses. The case above fires `area` first;
  // `finishPolygon` disarms and only then emits the shape. Read as an ending,
  // that disarm took the tool down, and the real tool clears its listeners
  // when it is removed — so the shape that followed reached nobody and a
  // closed polygon was reported to the page as a cancel. The view now lets the
  // ending wait a microtask, which the shape arrives inside.
  it('keeps the shape when the tool disarms itself before handing it over', async () => {
    const { vm, emitted } = view()
    // The shared fake keeps its handlers after `remove`; the real tool does
    // not, and that is the whole of the problem, so this one does what the real
    // one does.
    const handlers = new Map()
    const faithful = {
      arm() {},
      disarm() {},
      remove() {handlers.clear();},
      on(event, fn) {
        handlers.set(event, fn)
        return () => handlers.delete(event)
      },
      fire(event, payload) {handlers.get(event)?.(payload);},
    }
    createDrawTool.mockImplementationOnce(() => faithful)
    await vm.startAreaDraw(null, 'polygon')

    faithful.fire('disarmed', {})
    faithful.fire('area', { area: { geometry: POLYGON } })
    // The ending the disarm would have been waits a microtask, and finds the
    // mode already over.
    await Promise.resolve()
    await Promise.resolve()

    expect(emitted).toEqual([['area-drawn', POLYGON]])
  })

  // The tool loads on demand, so the arming is a tick behind the click that
  // asked for it. A reader who has left the mode by then must not find a map
  // armed under them.
  it('arms nothing when the reader has left the mode while it loaded', async () => {
    const { vm } = view()
    const started = vm.startAreaDraw(null, 'polygon')
    vm.stopAreaDraw()

    await started

    expect(createDrawTool).not.toHaveBeenCalled()
    expect(vm.drawing).toBe(false)
  })

  it('arms nothing when the map has been replaced while it loaded', async () => {
    const { vm } = view()
    const started = vm.startAreaDraw(null, 'polygon')
    vm.map = { id: 'another map' }

    await started

    expect(createDrawTool).not.toHaveBeenCalled()
  })

  it('leaves the mode and says so when the tool cannot be loaded', async () => {
    const { vm, emitted } = view()
    loadAreaTools.mockRejectedValueOnce(new Error('offline'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    await vm.startAreaDraw(null, 'polygon')

    expect(emitted).toEqual([['draw-cancel']])
    expect(vm.drawing).toBe(false)
    // On the map, and not in the console alone: the reader pressed a menu
    // entry and the mode was over before it began.
    expect(vm.areaToolError).toBe(true)
  })

  // The mode is on before the tool is, and on a cold cache that window is long
  // enough to click in. A hint naming the corners then invites clicks nothing
  // is there to receive.
  it('says the map is still getting ready until the tool is armed', async () => {
    const { vm } = view()
    let release
    loadAreaTools.mockImplementationOnce(() => new Promise(resolve => {release = resolve;}))

    const started = vm.startAreaDraw(null, 'polygon')
    expect(vm.drawing).toBe(true)
    expect(vm.drawArming).toBe(true)

    release({ createDrawTool })
    await started

    expect(vm.drawArming).toBe(false)
    expect(tool.armed).toBe('polygon')
  })

  // The rectangle tool is unchanged, and the polygon tool must not be loaded
  // for it: a reader who only ever drags a box pays nothing for the other.
  it('leaves the rectangle tool alone', async () => {
    const { vm } = view()
    // Enough of a map for this browser's own rectangle interaction to build on.
    const canvas = { style: {}, addEventListener() {}, removeEventListener() {} }
    vm.map = {
      getSource: () => null,
      addSource() {},
      addLayer() {},
      getLayer: () => null,
      removeSource() {},
      removeLayer() {},
      getCanvas: () => canvas,
      project: () => ({ x: 0, y: 0 }),
      unproject: () => ({ lng: 0, lat: 0 }),
    }

    await vm.startAreaDraw([1, 2, 3, 4], 'rectangle')

    expect(loadAreaTools).not.toHaveBeenCalled()
    expect(createDrawTool).not.toHaveBeenCalled()
    expect(vm.drawingTool).toBe('rectangle')
  })
})

// `map.setStyle` drops every source and layer the new style does not carry,
// which is all of a drawing tool's, so the view arms the tool again. It is the
// same map object either way, which is why the arming carries a count: without
// one, a build still loading for the old style looks current to the new, arms
// itself too, and the map ends up with two tools on it — two sets of sources,
// layers and canvas listeners, of which the view can take down only the later.
describe('arming the drawing tool again after a style change', () => {
  // A map the rectangle interaction can build on, with the sources it writes
  // into readable, so a test can see the rectangle go back on.
  function rectangleMap() {
    const canvas = { style: {}, addEventListener() {}, removeEventListener() {} }
    const sources = new Map()
    const layers = new Map()
    return {
      sources,
      layers,
      getSource: id => sources.get(id),
      addSource(id, spec) {
        sources.set(id, { ...spec, setData(data) {this.data = data;} })
      },
      addLayer(spec) {layers.set(spec.id, spec);},
      getLayer: id => layers.get(id),
      removeSource(id) {sources.delete(id);},
      removeLayer(id) {layers.delete(id);},
      getCanvas: () => canvas,
      project: () => ({ x: 0, y: 0 }),
      unproject: () => ({ lng: 0, lat: 0 }),
    }
  }

  // Both tools load on demand. These hold each load open so a test can let the
  // style change happen while the first arming is still waiting on its import.
  function heldLoads(count) {
    const releases = []
    for (let i = 0; i < count; i += 1) {
      loadAreaTools.mockImplementationOnce(() => new Promise((resolve) => {
        releases.push(() => resolve({ createDrawTool }))
      }))
    }
    return releases
  }

  const settle = () => new Promise(resolve => setTimeout(resolve, 0))

  let built

  beforeEach(() => {
    built = []
    createDrawTool.mockReset()
    createDrawTool.mockImplementation(() => {
      const tool = fakeTool()
      built.push(tool)
      return tool
    })
    loadAreaTools.mockClear()
  })

  it('arms one polygon tool when the style changes mid-load, not two', async () => {
    const { vm } = view()
    vm._rebuildAreaTools = MapView.methods._rebuildAreaTools.bind(vm)
    const release = heldLoads(2)

    vm.startAreaDraw(null, 'polygon')
    await vm._rebuildAreaTools()
    release[0]()
    release[1]()
    await settle()

    expect(built).toHaveLength(1)
    expect(vm.drawing).toBe(true)
  })

  // Every tool on the map has to be one the view can take down again; a tool
  // it has lost the handle to keeps its layers and its listeners for as long
  // as the map lives.
  it('leaves behind only a tool it can take down again', async () => {
    const { vm } = view()
    vm._rebuildAreaTools = MapView.methods._rebuildAreaTools.bind(vm)
    const release = heldLoads(2)

    vm.startAreaDraw(null, 'polygon')
    await vm._rebuildAreaTools()
    release[0]()
    release[1]()
    await settle()
    vm.stopAreaDraw()

    expect(built).toHaveLength(1)
    expect(built.every(tool => tool.removed)).toBe(true)
    expect(vm._draw).toBeNull()
  })

  // Two armed tools would both report the shape the reader drew, and the chip
  // bar would be handed the same area twice.
  it('reports the drawn shape once', async () => {
    const { vm, emitted } = view()
    vm._rebuildAreaTools = MapView.methods._rebuildAreaTools.bind(vm)
    const release = heldLoads(2)

    vm.startAreaDraw(null, 'polygon')
    await vm._rebuildAreaTools()
    release[0]()
    release[1]()
    await settle()
    for (const tool of built) {tool.fire('area', { area: { geometry: POLYGON } });}

    expect(emitted).toEqual([['area-drawn', POLYGON]])
  })

  // The rectangle a chip already holds seeds the drawing, so the reader is
  // adjusting an area they can see. A style change must not leave them with an
  // empty map to drag on.
  it('keeps the rectangle the drawing was seeded with', async () => {
    const { vm } = view()
    vm.map = rectangleMap()
    vm._rebuildAreaTools = MapView.methods._rebuildAreaTools.bind(vm)

    vm.startAreaDraw([1, 2, 3, 4], 'rectangle')
    // What setStyle does to the tool's source and layers.
    vm.map.sources.clear()
    vm.map.layers.clear()
    await vm._rebuildAreaTools()

    const drawn = vm.map.getSource('bbox-draw-source').data
    expect(drawn.geometry.coordinates[0]).toEqual([[1, 2], [3, 2], [3, 4], [1, 4], [1, 2]])
  })
})
