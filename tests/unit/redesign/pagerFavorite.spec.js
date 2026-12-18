import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createStore } from 'vuex'
import Pager, { pageEntries } from '../../../src/components/layout/Pager.vue'
import FavoriteToggle from '../../../src/components/layout/FavoriteToggle.vue'

vi.mock('../../../src/components/maps/StacMapLayer.js', () => ({ default: class {} }))

const $t = (key, values) => (values ? `${key}:${JSON.stringify(values)}` : key)

describe('pageEntries', () => {
  it('lists every page when there are few', () => {
    expect(pageEntries(1, 3).map(e => e.page)).toEqual([1, 2, 3])
  })

  it('puts a gap between the ends and the pages around the current one', () => {
    const entries = pageEntries(5, 10)
    expect(entries.map(e => (e.gap ? '…' : e.page))).toEqual([1, '…', 4, 5, 6, '…', 10])
  })

  it('shows a single missing page in place of a gap', () => {
    expect(pageEntries(4, 10).map(e => (e.gap ? '…' : e.page))).toEqual([1, 2, 3, 4, 5, '…', 10])
  })
})

describe('Pager', () => {
  const store = createStore({ state: { uiLanguage: 'en' } })
  const factory = props => mount(Pager, { props, global: { plugins: [store], mocks: { $t } } })

  it('renders nothing for one page', () => {
    expect(factory({ page: 1, pageSize: 25, total: 20 }).find('nav').exists()).toBe(false)
  })

  it('shows the range and emits the chosen page', async () => {
    const wrapper = factory({ page: 2, pageSize: 25, total: 60 })
    expect(wrapper.find('.pager-range').text()).toBe('pager.range:{"from":"26","to":"50","total":"60"}')
    expect(wrapper.find('[aria-current=page]').text()).toBe('2')
    await wrapper.find('.pager-next').trigger('click')
    await wrapper.find('.pager-prev').trigger('click')
    expect(wrapper.emitted('update:page')).toEqual([[3], [1]])
  })

  it('disables the arrows at the ends', () => {
    const wrapper = factory({ page: 3, pageSize: 25, total: 60 })
    expect(wrapper.find('.pager-next').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.pager-prev').attributes('disabled')).toBeUndefined()
  })
})

describe('FavoriteToggle', () => {
  const makeStore = favorites => createStore({
    state: { showFavorites: true },
    modules: {
      favorites: {
        namespaced: true,
        state: { favorites },
        mutations: {
          add(state, favorite) { state.favorites.push(favorite) },
          remove(state, href) { state.favorites = state.favorites.filter(f => f.href !== href) }
        }
      }
    }
  })
  const factory = (store, source) => mount(FavoriteToggle, {
    props: { source },
    global: { plugins: [store], mocks: { $t } }
  })

  it('adds a catalog', async () => {
    const store = makeStore([])
    const wrapper = factory(store, { href: 'https://example.com/catalog.json', title: 'Example', type: 'Catalog' })
    expect(wrapper.attributes('aria-pressed')).toBe('false')
    await wrapper.trigger('click')
    expect(store.state.favorites.favorites).toEqual([{ href: 'https://example.com/catalog.json', title: 'Example', type: 'Catalog' }])
    expect(wrapper.attributes('aria-pressed')).toBe('true')
  })

  it('treats the folder and the catalog.json of one catalog as one favorite', async () => {
    const store = makeStore([{ href: 'https://example.com/data/', title: 'Example', type: 'Catalog' }])
    const wrapper = factory(store, { href: 'https://example.com/data/catalog.json', title: 'Example', type: 'Catalog' })
    expect(wrapper.attributes('aria-pressed')).toBe('true')
    await wrapper.trigger('click')
    expect(store.state.favorites.favorites).toEqual([])
  })

  it('renders nothing when favorites are off', () => {
    const store = makeStore([])
    store.state.showFavorites = false
    const wrapper = factory(store, { href: 'https://example.com/catalog.json' })
    expect(wrapper.find('button').exists()).toBe(false)
  })
})
