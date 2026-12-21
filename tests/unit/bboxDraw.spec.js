import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import BboxDrawInteraction from '../../src/components/maps/BboxDrawInteraction.js'

// A MapLibre map reduced to what the interaction touches: a canvas it binds
// listeners to, a geojson source it draws the rectangle into, screen-to-world
// projection, and the pan handler it switches off while a drag draws.
function createFakeMap() {
  const canvas = document.createElement('canvas')
  const sources = new Map()
  const layers = new Map()
  return {
    canvas,
    sources,
    layers,
    dragPan: {
      enabled: true,
      isEnabled() {return this.enabled;},
      disable() {this.enabled = false;},
      enable() {this.enabled = true;},
    },
    // Shift and drag is the map's own zoom to a box, which the drawing mode
    // has to take off: a drag there draws instead.
    boxZoom: {
      enabled: true,
      isEnabled() {return this.enabled;},
      disable() {this.enabled = false;},
      enable() {this.enabled = true;},
    },
    getCanvas: () => canvas,
    getSource: id => sources.get(id),
    getLayer: id => layers.get(id),
    addSource(id, spec) {
      sources.set(id, { ...spec, data: spec.data, setData(data) {this.data = data;} })
    },
    addLayer(spec) {layers.set(spec.id, spec);},
    removeLayer(id) {layers.delete(id);},
    removeSource(id) {sources.delete(id);},
    // One screen pixel is one degree, with y growing downwards, so the maths a
    // test asserts is the interaction's own and not a projection's.
    unproject: ([x, y]) => ({ lng: x, lat: -y }),
  }
}

const drag = (map, from, to) => {
  const canvas = map.getCanvas()
  const event = (type, point, extra = {}) => {
    const e = new MouseEvent(type, { bubbles: true, ...extra })
    Object.defineProperty(e, 'offsetX', { value: point[0] })
    Object.defineProperty(e, 'offsetY', { value: point[1] })
    canvas.dispatchEvent(e)
  }
  event('mousedown', from, { shiftKey: Boolean(map._shift) })
  event('mousemove', to)
  event('mouseup', to)
}

describe('BboxDrawInteraction', () => {
  let map
  let extents
  let draw

  beforeEach(() => {
    map = createFakeMap()
    extents = []
  })

  afterEach(() => {
    draw?.destroy()
  })

  // The STAC search map asks for an area beside the map's own panning, so a
  // plain drag there must still pan.
  describe('the search map, where Shift draws', () => {
    beforeEach(() => {
      draw = new BboxDrawInteraction(map, extent => extents.push(extent))
    })

    it('draws nothing for a plain drag', () => {
      drag(map, [10, 10], [40, 30])

      expect(extents).toEqual([])
    })

    it('draws the rectangle of a Shift drag', () => {
      map._shift = true
      drag(map, [10, 30], [40, 10])

      expect(extents).toEqual([[10, -30, 40, -10]])
    })

    it('gives panning back when the drag ends', () => {
      map._shift = true
      drag(map, [10, 30], [40, 10])

      expect(map.dragPan.enabled).toBe(true)
    })

    it('leaves the pointer alone', () => {
      expect(map.getCanvas().style.cursor).toBe('')
    })
  })

  // A map whose panning the page had already switched off keeps it off. The
  // mode gives back the state it found, not a state it assumed.
  describe('a map that was not panning to begin with', () => {
    it('is left as it was found', () => {
      map.dragPan.disable()
      map.boxZoom.disable()
      draw = new BboxDrawInteraction(map, () => {}, { requireShift: false })

      draw.destroy()
      draw = null

      expect(map.dragPan.enabled).toBe(false)
      expect(map.boxZoom.enabled).toBe(false)
    })
  })

  describe('the drawing mode of a data preview', () => {
    let cancels

    beforeEach(() => {
      cancels = 0
      draw = new BboxDrawInteraction(map, extent => extents.push(extent), {
        requireShift: false,
        onCancel: () => {cancels += 1;},
      })
    })

    it('says with the pointer that a drag draws, and takes panning off the drag', () => {
      expect(map.getCanvas().style.cursor).toBe('crosshair')
      expect(map.dragPan.enabled).toBe(false)
      expect(map.boxZoom.enabled).toBe(false)
    })

    // The reader drags past the edge of the map and lets go over the page. The
    // canvas never sees that mouseup, so without the window listener the drag
    // stays armed and their next click finishes a rectangle they abandoned.
    it('ends a drag the reader released outside the map', () => {
      const canvas = map.getCanvas()
      canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 300 })
      const down = new MouseEvent('mousedown', { bubbles: true })
      Object.defineProperty(down, 'offsetX', { value: 10 })
      Object.defineProperty(down, 'offsetY', { value: 30 })
      canvas.dispatchEvent(down)

      const up = new MouseEvent('mouseup', { bubbles: true, clientX: 40, clientY: 10 })
      document.body.dispatchEvent(up)

      expect(extents).toEqual([[10, -30, 40, -10]])

      drag(map, [50, 60], [52, 62])
      expect(extents).toHaveLength(1)
    })

    it('draws the rectangle of a plain drag', () => {
      drag(map, [10, 30], [40, 10])

      expect(extents).toEqual([[10, -30, 40, -10]])
    })

    it('normalises the corners whichever way the reader dragged', () => {
      drag(map, [40, 10], [10, 30])

      expect(extents).toEqual([[10, -30, 40, -10]])
    })

    // A click is not a rectangle. Without this, a click on the map would filter
    // the query down to a point.
    it('draws nothing for a drag too small to be an area', () => {
      drag(map, [10, 10], [12, 12])

      expect(extents).toEqual([])
    })

    it('keeps panning off between two rectangles', () => {
      drag(map, [10, 30], [40, 10])
      drag(map, [50, 60], [70, 50])

      expect(extents).toHaveLength(2)
      expect(map.dragPan.enabled).toBe(false)
    })

    it('lets the reader out with Escape', () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))

      expect(cancels).toBe(1)
      expect(extents).toEqual([])
      expect(map.getSource('bbox-draw-source').data).toEqual({ type: 'FeatureCollection', features: [] })
    })

    it('abandons a drag that Escape interrupted', () => {
      const canvas = map.getCanvas()
      const down = new MouseEvent('mousedown', { bubbles: true })
      Object.defineProperty(down, 'offsetX', { value: 10 })
      Object.defineProperty(down, 'offsetY', { value: 10 })
      canvas.dispatchEvent(down)
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      const up = new MouseEvent('mouseup', { bubbles: true })
      Object.defineProperty(up, 'offsetX', { value: 40 })
      Object.defineProperty(up, 'offsetY', { value: 40 })
      canvas.dispatchEvent(up)

      expect(extents).toEqual([])
    })

    it('shows the rectangle a chip already holds, so editing starts from it', () => {
      draw.setExtent([1, 2, 3, 4])

      expect(map.getSource('bbox-draw-source').data.geometry.coordinates).toEqual([
        [[1, 2], [3, 2], [3, 4], [1, 4], [1, 2]],
      ])
    })

    it('takes its pointer, its listeners and its layers with it', () => {
      const removed = vi.spyOn(document, 'removeEventListener')
      draw.destroy()
      draw = null

      expect(map.getCanvas().style.cursor).toBe('')
      expect(map.dragPan.enabled).toBe(true)
      expect(map.boxZoom.enabled).toBe(true)
      expect(map.getSource('bbox-draw-source')).toBeUndefined()
      expect(map.getLayer('bbox-draw-fill')).toBeUndefined()
      expect(removed).toHaveBeenCalledWith('keydown', expect.any(Function))

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      expect(cancels).toBe(0)
    })
  })
})
