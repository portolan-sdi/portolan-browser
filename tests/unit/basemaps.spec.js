import { describe, it, expect, vi } from 'vitest'

vi.mock('pmtiles', () => {
  class Protocol {
    constructor() { this.tile = () => {} }
  }
  return { Protocol }
})

vi.mock('maplibre-gl', () => ({
  default: {
    addProtocol: () => {},
    Map: class {},
    NavigationControl: class {},
    AttributionControl: class {},
  },
}))

import configureBasemap from '../../basemaps.config.js'
import MapMixin from '../../src/components/maps/MapMixin.js'

const earth = configureBasemap(null)

describe('basemap configuration', () => {
  it('serves every Earth vector style from tiles.portolan-sdi.org', () => {
    const urls = earth.map(b => b.url)
    expect(urls).toEqual([
      'https://tiles.portolan-sdi.org/basemaps/styles/portolan-paper.json',
      'https://tiles.portolan-sdi.org/basemaps/styles/portolan-positron.json',
      'https://tiles.portolan-sdi.org/basemaps/styles/portolan-dark.json',
      'https://tiles.portolan-sdi.org/basemaps/styles/portolan-paper-hybrid.json',
    ])
  })

  it('names the paper cartography as the default', () => {
    expect(earth[0].title).toBe('Paper');
  });

  it('pins no tile build in a style URL', () => {
    for (const basemap of earth) {
      expect(basemap.url).not.toContain('/tiles/')
    }
  })

  it('gives the satellite basemap an Esri imagery underlay', () => {
    const satellite = earth.find(b => b.title === 'Satellite')
    expect(satellite.underlay.id).toBe('esri-imagery')
    expect(satellite.underlay.source.type).toBe('raster')
    expect(satellite.underlay.source.tiles[0]).toContain('server.arcgisonline.com')
    expect(satellite.underlay.source.attribution).toContain('Esri')
  })

  it('leaves the other basemaps without an underlay', () => {
    const others = earth.filter(b => b.title !== 'Satellite')
    expect(others).toHaveLength(3)
    for (const basemap of others) {
      expect(basemap.underlay).toBeUndefined()
    }
  })
})

function createFakeMap(layerIds) {
  const sources = new Map()
  const added = []
  return {
    sources,
    added,
    getSource: id => sources.get(id),
    addSource: (id, source) => sources.set(id, source),
    // An entry is an id, or a { id, type } pair where the type matters.
    getStyle: () => ({ layers: layerIds.map(l => (typeof l === 'string' ? { id: l } : l)) }),
    addLayer: (layer, before) => added.push({ layer, before }),
  }
}

describe('addBasemapUnderlay', () => {
  const { addBasemapUnderlay } = MapMixin.methods
  const satellite = earth.find(b => b.title === 'Satellite')

  it('inserts the imagery below the first style layer', () => {
    const map = createFakeMap(['roads_runway', 'places_locality'])
    addBasemapUnderlay.call({ map }, satellite)
    expect(map.getSource('esri-imagery').type).toBe('raster')
    expect(map.added).toHaveLength(1)
    expect(map.added[0].layer).toEqual({
      id: 'esri-imagery',
      type: 'raster',
      source: 'esri-imagery',
    })
    expect(map.added[0].before).toBe('roads_runway')
  })

  it('adds nothing for a basemap without an underlay', () => {
    const map = createFakeMap(['background'])
    addBasemapUnderlay.call({ map }, earth[0])
    expect(map.added).toHaveLength(0)
    expect(map.sources.size).toBe(0)
  })

  it('adds the source one time only', () => {
    const map = createFakeMap(['roads_runway'])
    addBasemapUnderlay.call({ map }, satellite)
    addBasemapUnderlay.call({ map }, satellite)
    expect(map.added).toHaveLength(1)
  })

  it('inserts the imagery below the first drawn layer, never below a background', () => {
    // The Light, Positron and Dark styles each open with an opaque
    // background. Imagery under one of those is invisible, and nothing in the
    // interface or the console says why.
    const map = createFakeMap([
      { id: 'background', type: 'background' },
      { id: 'earth', type: 'fill' },
      { id: 'roads_runway', type: 'line' },
    ])
    addBasemapUnderlay.call({ map }, satellite)
    expect(map.added[0].before).toBe('earth')
  })

  it('appends the imagery when the style holds nothing but a background', () => {
    const map = createFakeMap([{ id: 'background', type: 'background' }])
    addBasemapUnderlay.call({ map }, satellite)
    expect(map.added[0].before).toBeUndefined()
  })

  it('appends the imagery when the style holds no layer', () => {
    const map = createFakeMap([])
    addBasemapUnderlay.call({ map }, satellite)
    expect(map.added[0].before).toBeUndefined()
  })
})
