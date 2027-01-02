import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createStore } from 'vuex'
import create, { STAC } from 'stac-js'
import Catalogs from '../../src/components/Catalogs.vue'
import Catalog from '../../src/components/Catalog.vue'
import CatalogRow from '../../src/components/panel/CatalogRow.vue'
import ChildTile from '../../src/components/panel/ChildTile.vue'
import * as displayReadiness from '../../src/utils/displayReadiness.js'

vi.mock('../../src/components/maps/StacMapLayer.js', () => ({ default: class {} }))

const $t = (key, values) => (values ? `${key}:${JSON.stringify(values)}` : key)

// A collection in the shape the classifier reads, as in readinessBadges.spec.js.
function collection(id, { chunks = null, cube = true } = {}) {
  const json = {
    type: 'Collection', stac_version: '1.1.0', id, description: id, license: 'other',
    extent: { spatial: { bbox: [[0, 0, 1, 1]] }, temporal: { interval: [[null, null]] } },
    links: [],
    assets: {}
  }
  if (cube) {
    json['cube:dimensions'] = {
      time: { type: 'temporal' },
      x: { type: 'spatial', axis: 'x' },
      y: { type: 'spatial', axis: 'y' }
    }
    json['cube:variables'] = {
      temperature: { dimensions: ['time', 'y', 'x'], type: 'data', chunks: chunks || [1, 375, 1250] }
    }
  }
  const stac = create(json, false, false)
  stac.setAbsoluteUrl(`https://example.com/${id}/collection.json`)
  return stac
}

// A shallow child whose document has not loaded: a plain link, not a STAC
// instance, exactly what a catalog page holds before a row's own fetch runs.
function pendingLink(id) {
  return { id, title: id, href: `https://example.com/${id}.json`, getAbsoluteUrl: () => `https://example.com/${id}.json` }
}

const READY = { chunks: [1, 375, 1250] }
// 1440 hours in one chunk: the time-series shape, far past the amplification cap.
const HEAVY = { chunks: [1440, 32, 32] }

const store = () => createStore({
  state: {
    uiLanguage: 'en', crossOriginMedia: null, cardViewMode: 'cards', defaultThumbnailSize: null,
    data: {}, defaultCollectionSort: undefined, stateQueryParameters: {}
  },
  getters: {
    // The real getter answers with the loaded document, or null while a link
    // has not been fetched.
    getStac: () => stac => (stac instanceof STAC ? stac : null),
    searchBrowserLink: () => null,
    supportsConformance: () => () => false
  },
  mutations: {
    updateState() {},
    queue() {},
    unqueue() {}
  }
})

const listingGlobal = {
  plugins: [store()],
  mocks: { $t },
  directives: { visible: {} },
  stubs: { StacLink: true, AuthImage: true, Catalog: true }
}

function ids(wrappers) {
  return wrappers.map(w => w.props('catalog').id)
}

describe('Catalogs children-panel readiness grouping (rows)', () => {
  it('groups map-ready children first, preserving order within each group', () => {
    const catalogs = [
      collection('a-rest', HEAVY),
      collection('b-ready', READY),
      pendingLink('c-rest-link'),
      collection('d-ready', READY)
    ]
    const wrapper = mount(Catalogs, { props: { catalogs, rows: true }, global: listingGlobal })

    expect(ids(wrapper.findAllComponents(CatalogRow))).toEqual(['b-ready', 'd-ready', 'a-rest', 'c-rest-link'])

    const headers = wrapper.findAll('.child-group-head').map(h => h.text())
    expect(headers).toEqual(['readiness.mapReady', 'readiness.otherChildren'])
  })

  it('renders one flat, unheaded list when readiness is uncomputable for every child', () => {
    const catalogs = [pendingLink('x'), pendingLink('y'), collection('z-plain', { cube: false })]
    const wrapper = mount(Catalogs, { props: { catalogs, rows: true }, global: listingGlobal })

    expect(wrapper.findAll('.child-group-head')).toHaveLength(0)
    expect(ids(wrapper.findAllComponents(CatalogRow))).toEqual(['x', 'y', 'z-plain'])
  })

  it('renders one flat, unheaded list when no child is map ready', () => {
    const catalogs = [collection('a-heavy', HEAVY), collection('b-plain', { cube: false }), pendingLink('c-link')]
    const wrapper = mount(Catalogs, { props: { catalogs, rows: true }, global: listingGlobal })

    expect(wrapper.findAll('.child-group-head')).toHaveLength(0)
    expect(ids(wrapper.findAllComponents(CatalogRow))).toEqual(['a-heavy', 'b-plain', 'c-link'])
  })

  it('renders one flat, unheaded list when every child is map ready', () => {
    const catalogs = [collection('a-ready', READY), collection('b-ready', READY)]
    const wrapper = mount(Catalogs, { props: { catalogs, rows: true }, global: listingGlobal })

    expect(wrapper.findAll('.child-group-head')).toHaveLength(0)
    expect(ids(wrapper.findAllComponents(CatalogRow))).toEqual(['a-ready', 'b-ready'])
  })

  it('classifies each loaded child once, threading it to the row instead of the chip reclassifying it', () => {
    const spy = vi.spyOn(displayReadiness, 'zarrDisplayReadiness')
    const a = collection('a-rest', HEAVY)
    const b = collection('b-ready', READY)
    const catalogs = [a, b, pendingLink('c-rest-link')]
    const wrapper = mount(Catalogs, { props: { catalogs, rows: true }, global: listingGlobal })

    // One call per loaded (STAC) child — not one for grouping plus one more
    // per row's own chip. The shallow link is never a STAC instance, so it is
    // never classified at all, by either the grouping or the chip.
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy.mock.calls.map(call => call[0])).toEqual([a, b])

    const rowFor = id => wrapper.findAllComponents(CatalogRow).find(w => w.props('catalog').id === id)
    expect(rowFor('a-rest').props('readiness')).toEqual({ state: 'heavy', factor: expect.any(Number) })
    expect(rowFor('b-ready').props('readiness').state).toBe('ready')
    expect(rowFor('c-rest-link').props('readiness')).toBeNull()

    spy.mockRestore()
  })
})

describe('Catalogs children-panel readiness grouping (tiles)', () => {
  it('groups map-ready children first, preserving order within each group', () => {
    const catalogs = [
      collection('a-rest', HEAVY),
      collection('b-ready', READY),
      pendingLink('c-rest-link'),
      collection('d-ready', READY)
    ]
    const wrapper = mount(Catalogs, { props: { catalogs, tiles: true }, global: listingGlobal })

    expect(ids(wrapper.findAllComponents(ChildTile))).toEqual(['b-ready', 'd-ready', 'a-rest', 'c-rest-link'])

    const headers = wrapper.findAll('.child-group-head').map(h => h.text())
    expect(headers).toEqual(['readiness.mapReady', 'readiness.otherChildren'])
  })
})

describe('Catalogs card view (outside the children panel)', () => {
  it('never groups or reorders: the same listing search results and favorites use', () => {
    const catalogs = [
      collection('a-rest', HEAVY),
      collection('b-ready', READY),
      pendingLink('c-rest-link'),
      collection('d-ready', READY)
    ]
    const wrapper = mount(Catalogs, { props: { catalogs }, global: listingGlobal })

    expect(wrapper.findAll('.child-group-head')).toHaveLength(0)
    expect(ids(wrapper.findAllComponents(Catalog))).toEqual(['a-rest', 'b-ready', 'c-rest-link', 'd-ready'])
  })
})
