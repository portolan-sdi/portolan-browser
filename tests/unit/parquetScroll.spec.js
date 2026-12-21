import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import ParquetTable from '../../src/components/ParquetTable.vue'
import en from '../../src/locales/en/texts.json'

// jsdom has no IntersectionObserver, and the sentinel is the whole mechanism,
// so the tests supply one and fire it by hand.
class FakeIntersectionObserver {
  static instances = []

  constructor(callback, options) {
    this.callback = callback
    this.options = options
    this.elements = []
    FakeIntersectionObserver.instances.push(this)
  }

  observe(element) {
    this.elements.push(element)
  }

  disconnect() {
    this.disconnected = true
    this.elements = []
  }

  fire(isIntersecting = true) {
    this.callback(this.elements.map(target => ({ target, isIntersecting })))
  }
}

// The live observer: the component disconnects the old one whenever the
// sentinel is re-rendered, so the last one made is the one watching.
const observer = () => FakeIntersectionObserver.instances.filter(o => !o.disconnected).at(-1)

// jsdom lays nothing out, so a scroll has to be described rather than performed.
const describeScroll = (pane, { scrollTop, scrollHeight, clientHeight }) => {
  Object.defineProperty(pane, 'scrollHeight', { value: scrollHeight, configurable: true })
  Object.defineProperty(pane, 'clientHeight', { value: clientHeight, configurable: true })
  pane.scrollTop = scrollTop
}

const rows = (count, from = 0) => Array.from({ length: count }, (_, i) => [from + i, `name-${from + i}`])

const table = (props = {}) => mount(ParquetTable, {
  props: {
    columns: ['id', 'name'],
    rows: rows(50),
    totalRows: 500,
    loadedRows: 50,
    hasMore: true,
    queryKey: 'one',
    ...props,
  },
  global: { plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })] },
})

beforeEach(() => {
  FakeIntersectionObserver.instances = []
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ParquetTable infinite scroll', () => {
  it('has no pager left to click', () => {
    const wrapper = table()

    expect(wrapper.find('.parquet-pagination').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/First|Previous|Next|Last/)
  })

  it('watches a sentinel at the end of the loaded rows while more can be fetched', () => {
    const wrapper = table()

    expect(wrapper.find('.parquet-sentinel').exists()).toBe(true)
    expect(observer().elements).toEqual([wrapper.find('.parquet-sentinel').element])
    expect(observer().options.root).toBe(wrapper.find('.parquet-scroll-container').element)
  })

  it('asks the parent for the next batch when the sentinel comes into view', () => {
    const wrapper = table()
    observer().fire()

    expect(wrapper.emitted('fetch-more')).toHaveLength(1)
  })

  it('ignores the sentinel leaving the view', () => {
    const wrapper = table()
    observer().fire(false)

    expect(wrapper.emitted('fetch-more')).toBeUndefined()
  })

  // The engine's cursor reads one batch at a time and throws on a second call
  // while one is in flight, so asking twice is not merely wasteful.
  it('asks once, however often the sentinel fires', () => {
    const wrapper = table()
    observer().fire()
    observer().fire()
    observer().fire()

    expect(wrapper.emitted('fetch-more')).toHaveLength(1)
  })

  it('asks for nothing while a batch is in flight', async () => {
    const wrapper = table()
    observer().fire()
    await wrapper.setProps({ fetching: true })
    observer().fire()

    expect(wrapper.emitted('fetch-more')).toHaveLength(1)
  })

  it('asks again once the batch has landed', async () => {
    const wrapper = table()
    observer().fire()
    await wrapper.setProps({ fetching: true })
    await wrapper.setProps({ fetching: false, rows: rows(100), loadedRows: 100 })
    observer().fire()

    expect(wrapper.emitted('fetch-more')).toHaveLength(2)
  })

  // A parent that drops the request — because the query it belonged to is gone
  // — never sets `fetching`, and the table must not be left waiting for it.
  it('asks again once new rows arrive, even if the parent never said it was fetching', async () => {
    const wrapper = table()
    observer().fire()
    await wrapper.setProps({ rows: rows(100), loadedRows: 100 })
    observer().fire()

    expect(wrapper.emitted('fetch-more')).toHaveLength(2)
  })

  it('stops watching once there is nothing more to fetch', async () => {
    const wrapper = table()
    const watching = observer()
    await wrapper.setProps({ hasMore: false })
    await nextTick()

    expect(wrapper.find('.parquet-sentinel').exists()).toBe(false)
    expect(watching.disconnected).toBe(true)
  })

  it('asks for nothing once there is nothing more to fetch', async () => {
    const wrapper = table({ hasMore: false })
    wrapper.vm.requestMore()

    expect(wrapper.emitted('fetch-more')).toBeUndefined()
    await nextTick()
  })

  // Not every browser has IntersectionObserver, and a pane showing the whole
  // list has the sentinel on screen from the start.
  it('asks for the next batch on a scroll that reaches the end without an observer', async () => {
    vi.unstubAllGlobals()
    const wrapper = table()
    const pane = wrapper.find('.parquet-scroll-container')
    describeScroll(pane.element, { scrollTop: 1200, scrollHeight: 1500, clientHeight: 240 })
    await pane.trigger('scroll')

    expect(wrapper.emitted('fetch-more')).toHaveLength(1)
  })

  it('asks for nothing while the reader is far from the end', async () => {
    vi.unstubAllGlobals()
    const wrapper = table()
    const pane = wrapper.find('.parquet-scroll-container')
    describeScroll(pane.element, { scrollTop: 0, scrollHeight: 1500, clientHeight: 240 })
    await pane.trigger('scroll')

    expect(wrapper.emitted('fetch-more')).toBeUndefined()
  })

  it('says that a batch is on its way, where a screen reader hears it', async () => {
    const wrapper = table({ fetching: true })
    const note = wrapper.find('.parquet-fetching')

    expect(note.text()).toContain('Fetching more rows')
    expect(note.attributes('role')).toBe('status')
    expect(note.attributes('aria-live')).toBe('polite')
    await nextTick()
  })

  it('shows no fetching row when nothing is in flight', () => {
    expect(table().find('.parquet-fetching').exists()).toBe(false)
  })

  it('says beside the count why the scroll stopped short', () => {
    const wrapper = table({ hasMore: false, budgetNote: 'This query reads too much of the file.' })

    expect(wrapper.find('.parquet-budget-note').text()).toBe('This query reads too much of the file.')
  })

  it('counts the rows it holds against the rows the query matches, as batches land', async () => {
    const wrapper = table()
    expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 50 of 500 rows')

    await wrapper.setProps({ rows: rows(150), loadedRows: 150 })
    expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 150 of 500 rows')
  })

  it('keeps the scroll where the reader left it when a batch is appended', async () => {
    const wrapper = table()
    const pane = wrapper.find('.parquet-scroll-container')
    pane.element.scrollTop = 600
    await wrapper.setProps({ rows: rows(100), loadedRows: 100 })
    await nextTick()

    expect(pane.element.scrollTop).toBe(600)
  })

  // A new result set is not more of the old one: row one is what someone who
  // just changed a chip is looking for.
  it('scrolls back to the top and drops the selection when the query changes', async () => {
    const wrapper = table()
    const pane = wrapper.find('.parquet-scroll-container')
    await wrapper.findAll('tbody tr.parquet-data-row')[2].trigger('click')
    expect(wrapper.vm.selectedIndex).toBe(2)
    pane.element.scrollTop = 600

    await wrapper.setProps({ queryKey: 'two', rows: rows(20), loadedRows: 20 })
    await nextTick()

    expect(pane.element.scrollTop).toBe(0)
    expect(wrapper.vm.selectedIndex).toBeNull()
  })

  it('leaves the pane reachable by keyboard', () => {
    const pane = table().find('.parquet-scroll-container')

    expect(pane.attributes('tabindex')).toBe('0')
    expect(pane.attributes('aria-label')).toBe('Table rows')
  })
})
