import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createStore } from 'vuex'
import create, { STAC } from 'stac-js'
import CatalogRow from '../../src/components/panel/CatalogRow.vue'
import ChildTile from '../../src/components/panel/ChildTile.vue'
import EntityPanel from '../../src/components/panel/EntityPanel.vue'

vi.mock('../../src/components/maps/StacMapLayer.js', () => ({ default: class {} }))

const $t = (key, values) => (values ? `${key}:${JSON.stringify(values)}` : key)

// A collection in the shape the classifier reads: a y/x grid, and one data
// variable whose chunk shape decides ready from heavy. The numbers are the
// dynamical.org shapes the classifier's own spec uses.
function collection(id, { chunks = null, cube = true, extensions = [] } = {}) {
  const json = {
    type: 'Collection', stac_version: '1.1.0', id, description: id, license: 'other',
    stac_extensions: extensions,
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

const READY = { chunks: [1, 375, 1250] }
// 1440 hours in one chunk: the time-series shape, far past the amplification cap.
const HEAVY = { chunks: [1440, 32, 32] }

const store = () => createStore({
  state: { uiLanguage: 'en', crossOriginMedia: null, cardViewMode: 'cards', defaultThumbnailSize: null },
  // The real getter answers with the loaded document, or null while a link
  // has not been fetched.
  getters: { getStac: () => stac => (stac instanceof STAC ? stac : null) }
})

const listingGlobal = {
  plugins: [store()],
  mocks: { $t },
  directives: { visible: {} },
  stubs: { StacLink: true, AuthImage: true }
}

describe.each([
  ['CatalogRow', CatalogRow],
  ['ChildTile', ChildTile]
])('%s readiness chip', (name, Component) => {
  const factory = catalog => mount(Component, { props: { catalog }, global: listingGlobal })

  it('marks a display-chunked collection as map ready', () => {
    const wrapper = factory(collection('ready', READY))
    expect(wrapper.find('.readiness-chip').text()).toBe('readiness.mapReady')
  })

  it('marks a time-series-chunked collection as optimized for time series', () => {
    const wrapper = factory(collection('heavy', HEAVY))
    expect(wrapper.find('.readiness-chip').text()).toBe('readiness.timeSeries')
  })

  it('shows no chip for a shallow child that carries no cube metadata', () => {
    const wrapper = factory(collection('plain', { cube: false }))
    expect(wrapper.find('.readiness-chip').exists()).toBe(false)
  })

  it('shows no chip for a child whose document has not loaded yet', () => {
    const wrapper = mount(Component, {
      props: { catalog: { title: 'Pending', getAbsoluteUrl: () => 'https://example.com/c.json' } },
      global: { ...listingGlobal, plugins: [store()] }
    })
    expect(wrapper.find('.readiness-chip').exists()).toBe(false)
  })
})

describe('EntityPanel readiness notice', () => {
  const factory = data => mount(EntityPanel, {
    props: { data, isPageEntity: false },
    global: {
      plugins: [createStore({
        state: { uiLanguage: 'en', stateQueryParameters: {} },
        getters: { root: () => null, title: () => null },
        modules: { registry: { namespaced: true, getters: { entryForUrl: () => () => null } } }
      })],
      mocks: { $t, $router: { hasRoute: () => false } },
      stubs: { Description: true, FactList: true, Disclosure: true, SegmentedControl: true }
    }
  })

  it('names the amplification factor for a time-series-chunked collection', () => {
    const wrapper = factory(collection('heavy', HEAVY))
    expect(wrapper.find('.readiness-notice').text()).toBe('readiness.heavyNotice:{"factor":"1,440"}')
  })

  it('shows no notice for a collection chunked for display', () => {
    expect(factory(collection('ready', READY)).find('.readiness-notice').exists()).toBe(false)
  })

  it('shows no notice for a collection with no cube metadata', () => {
    expect(factory(collection('plain', { cube: false })).find('.readiness-notice').exists()).toBe(false)
  })

  it('marks a collection that declares the portolan extension', () => {
    const data = collection('claimed', {
      ...READY,
      extensions: ['https://schemas.portolan-sdi.org/portolan/v0.3.0/schema.json']
    })
    expect(factory(data).find('.portolan-mark').text()).toBe('readiness.portolan')
  })

  it('leaves the mark off a collection that declares no portolan extension', () => {
    expect(factory(collection('plain', READY)).find('.portolan-mark').exists()).toBe(false)
  })
})
