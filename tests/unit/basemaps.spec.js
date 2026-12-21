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
      'https://tiles.portolan-sdi.org/basemaps/styles/portolan-light.json',
      'https://tiles.portolan-sdi.org/basemaps/styles/portolan-positron.json',
      'https://tiles.portolan-sdi.org/basemaps/styles/portolan-dark.json',
      'https://tiles.portolan-sdi.org/basemaps/styles/portolan-hybrid.json',
    ])
  })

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
    getStyle: () => ({ layers: layerIds.map(id => ({ id })) }),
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

  it('appends the imagery when the style holds no layer', () => {
    const map = createFakeMap([])
    addBasemapUnderlay.call({ map }, satellite)
    expect(map.added[0].before).toBeUndefined()
  })
})
