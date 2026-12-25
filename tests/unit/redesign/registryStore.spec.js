import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createStore } from 'vuex'

const get = vi.hoisted(() => vi.fn())
vi.mock('axios', () => ({ default: { get } }))

const { default: registry, REGISTRY_TIMEOUT_MS } = await import('../../../src/store/registry.js')

const exportDoc = {
  generated: '2026-12-18T04:00:00Z',
  links: [{
    rel: 'child',
    href: 'https://data.example/phl/catalog.json',
    title: 'Philadelphia',
    'portolan_registry:id': 'phl',
    'portolan_registry:status': 'valid',
    'portolan_registry:kind': 'official'
  }]
}

const makeStore = (registryUrl = 'https://registry.example/catalogs.json') => createStore({
  state: { registryUrl },
  modules: { registry }
})

describe('registry store', () => {
  beforeEach(() => {
    get.mockReset()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('loads the export once, with a timeout', async () => {
    get.mockResolvedValue({ data: exportDoc })
    const store = makeStore()
    await store.dispatch('registry/load')
    await store.dispatch('registry/load')
    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith('https://registry.example/catalogs.json', { timeout: REGISTRY_TIMEOUT_MS })
    expect(store.state.registry.status).toBe('loaded')
    expect(store.state.registry.generated).toBe('2026-12-18T04:00:00Z')
  })

  it('finds an entry by any spelling of its address', async () => {
    get.mockResolvedValue({ data: exportDoc })
    const store = makeStore()
    await store.dispatch('registry/load')
    const find = store.getters['registry/entryForUrl']
    expect(find('https://data.example/phl/').id).toBe('phl')
    expect(find('https://data.example/phl/catalog.json#x').kind).toBe('official')
    expect(find('https://data.example/other/catalog.json')).toBeNull()
    expect(find(null)).toBeNull()
  })

  it('fails on a response that is not a registry export', async () => {
    get.mockResolvedValue({ data: '<html>' })
    const store = makeStore()
    await store.dispatch('registry/load')
    expect(store.getters['registry/failed']).toBe(true)
    expect(store.state.registry.entries).toEqual([])
  })

  it('loads again on request after a failure', async () => {
    get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ data: exportDoc })
    const store = makeStore()
    await store.dispatch('registry/load')
    expect(store.getters['registry/failed']).toBe(true)
    await store.dispatch('registry/load')
    expect(store.state.registry.entries).toHaveLength(1)
  })

  it('does nothing without a registry address', async () => {
    const store = makeStore(null)
    await store.dispatch('registry/load')
    expect(get).not.toHaveBeenCalled()
    expect(store.state.registry.status).toBeNull()
  })
})
