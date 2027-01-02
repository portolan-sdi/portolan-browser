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

    // One call per loaded child — not one for grouping plus one more per
    // row's own chip. The shallow link has no document to classify, so it is
    // classified by neither, and the `unknown` sentinel threaded for it keeps
    // the chip from trying.
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy.mock.calls.map(call => call[0])).toEqual([a, b])

    const rowFor = id => wrapper.findAllComponents(CatalogRow).find(w => w.props('catalog').id === id)
    expect(rowFor('a-rest').props('readiness')).toEqual({ state: 'heavy', factor: expect.any(Number) })
    expect(rowFor('b-ready').props('readiness').state).toBe('ready')
    expect(rowFor('c-rest-link').props('readiness')).toEqual({ state: 'unknown' })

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

// Fix round 2, finding 2. A static catalog's children arrive as raw child
// links (see store/index.js's `catalogs` getter → addMissingChildren), and a
// row loads its own document as it scrolls into view. The chip reads that
// loaded document, so the grouping has to read it too: classifying only the
// entries that were already STAC instances let a row sit under "Other" with a
// "Map ready" chip beside it, and left the grouping inert on exactly the
// static catalogs Portolan deployments are.
describe('Catalogs readiness grouping over lazily loaded links', () => {
  // The real getter answers with the loaded document for a link whose fetch
  // has finished, keyed by absolute URL.
  const storeWithLoaded = loaded => createStore({
    state: {
      uiLanguage: 'en', crossOriginMedia: null, cardViewMode: 'cards', defaultThumbnailSize: null,
      data: {}, defaultCollectionSort: undefined, stateQueryParameters: {}
    },
    getters: {
      getStac: () => source => {
        if (source instanceof STAC) {
          return source
        }
        return loaded[source?.href] ?? null
      },
      searchBrowserLink: () => null,
      supportsConformance: () => () => false
    },
    mutations: { updateState() {}, queue() {}, unqueue() {} }
  })

  const mountMixed = (loaded, props = {}) => mount(Catalogs, {
    props: {
      catalogs: [collection('a-heavy', HEAVY), pendingLink('b-ready-link'), pendingLink('c-pending')],
      rows: true,
      ...props
    },
    global: { ...listingGlobal, plugins: [storeWithLoaded(loaded)] }
  })

  it('groups a loaded link by the document its own chip reads', () => {
    const ready = collection('b-ready-link', READY)
    const wrapper = mountMixed({ 'https://example.com/b-ready-link.json': ready })

    expect(wrapper.findAll('.child-group-head').map(h => h.text()))
      .toEqual(['readiness.mapReady', 'readiness.otherChildren'])
    expect(ids(wrapper.findAllComponents(CatalogRow))).toEqual(['b-ready-link', 'a-heavy', 'c-pending'])
  })

  it('shows each row the chip its group promises', () => {
    const ready = collection('b-ready-link', READY)
    const wrapper = mountMixed({ 'https://example.com/b-ready-link.json': ready })

    const chipOf = id => wrapper.findAllComponents(CatalogRow)
      .find(w => w.props('catalog').id === id)
      .find('.readiness-chip')
    expect(chipOf('b-ready-link').exists()).toBe(true)
    expect(chipOf('b-ready-link').text()).toBe('readiness.mapReady')
    expect(chipOf('a-heavy').text()).toBe('readiness.timeSeries')
    expect(chipOf('c-pending').exists()).toBe(false)
  })

  it('classifies a link whose document has not loaded as nothing at all', () => {
    const wrapper = mountMixed({})
    const rowFor = id => wrapper.findAllComponents(CatalogRow).find(w => w.props('catalog').id === id)

    // No chip, no group, and no claim threaded down that the chip would have
    // to second-guess.
    expect(wrapper.findAll('.child-group-head')).toHaveLength(0)
    expect(rowFor('b-ready-link').props('readiness')).toEqual({ state: 'unknown' })
    expect(rowFor('b-ready-link').find('.readiness-chip').exists()).toBe(false)
  })

  // A listing that still has a page to fetch renders the child links the
  // parent handed it, not the documents they resolve to (see catalogView), so
  // this is where the chip and the group read different things.
  it('groups a loaded link by its document while the listing still has more to fetch', () => {
    const ready = collection('b-ready-link', READY)
    const wrapper = mountMixed({ 'https://example.com/b-ready-link.json': ready }, { hasMore: true })

    expect(wrapper.findAll('.child-group-head').map(h => h.text()))
      .toEqual(['readiness.mapReady', 'readiness.otherChildren'])
    expect(ids(wrapper.findAllComponents(CatalogRow))).toEqual(['b-ready-link', 'a-heavy', 'c-pending'])

    const rowFor = id => wrapper.findAllComponents(CatalogRow).find(w => w.props('catalog').id === id)
    expect(rowFor('b-ready-link').props('readiness').state).toBe('ready')
    expect(rowFor('b-ready-link').find('.readiness-chip').text()).toBe('readiness.mapReady')
  })
})
