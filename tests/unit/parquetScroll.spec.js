import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import ParquetTable from '../../src/components/ParquetTable.vue'
import { DEFAULT_ROW_HEIGHT, windowRowCap } from '../../src/utils/rowWindow'
import en from '../../src/locales/en/texts.json'

// The table holds one working set and reads no more of the file: the pane
// scrolls over the rows the last run produced, and that is all of them. These
// tests cover the scroll itself. What is on screen is a window of the set, the
// spacers stand in for the rest, and neither the scroll nor the pane ever asks
// the parent for another row.

// jsdom lays nothing out, so a scroll has to be described rather than
// performed: the element's own scrollTop is inert without a layout box.
const scrollTo = async (wrapper, top) => {
  const pane = wrapper.find('.parquet-scroll-container')
  Object.defineProperty(pane.element, 'scrollTop', {
    value: top, writable: true, configurable: true,
  })
  await pane.trigger('scroll')
  return pane
}

const rows = (count, from = 0) => Array.from({ length: count }, (_, i) => [from + i, `name-${from + i}`])

const table = (props = {}) => mount(ParquetTable, {
  props: {
    columns: ['id', 'name'],
    rows: rows(50),
    totalRows: 500,
    loadedRows: 50,
    queryKey: 'one',
    ...props,
  },
  global: { plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })] },
})

const spacerHeights = wrapper => wrapper.findAll('tbody tr.parquet-spacer td')
  .map(td => Number(/height: (\d+)px/.exec(td.attributes('style'))[1]))

const firstCells = wrapper =>
  wrapper.findAll('tbody tr.parquet-data-row td:first-child').map(td => td.text())

describe('ParquetTable scrolling over the working set', () => {
  it('has no pager left to click', () => {
    const wrapper = table()

    expect(wrapper.find('.parquet-pagination').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/First|Previous|Next|Last/)
  })

  // Reading more of the file is a query, and a query is a button the reader
  // presses. A scroll is not one.
  it('reads no more of the file however far the reader scrolls', async () => {
    const wrapper = table({ rows: rows(2000), loadedRows: 2000 })

    await scrollTo(wrapper, 1900 * DEFAULT_ROW_HEIGHT)
    await scrollTo(wrapper, 2000 * DEFAULT_ROW_HEIGHT)

    expect(wrapper.emitted('fetch-more')).toBeUndefined()
    expect(wrapper.emitted('fetch-all')).toBeUndefined()
    expect(wrapper.find('.parquet-sentinel').exists()).toBe(false)
    expect(wrapper.find('.parquet-fetching').exists()).toBe(false)
  })

  // The regression this guards: a 134k-row collection loads a whole row group
  // into the preview, and rendering every row at once froze the tab. One row
  // group of the dre-atlas settlements layer is 29,808 rows, and the working
  // set keeps all of them by design, so the window has to hold the shape.
  it('renders a bounded window of a 30,000-row set, wherever the scroll sits', async () => {
    const size = windowRowCap(2)
    const wrapper = table({ rows: rows(30000), loadedRows: 30000, totalRows: 30000 })

    expect(wrapper.findAll('tbody tr.parquet-data-row')).toHaveLength(size)
    expect(firstCells(wrapper)[0]).toBe('0')

    await scrollTo(wrapper, 20000 * DEFAULT_ROW_HEIGHT)
    expect(wrapper.findAll('tbody tr.parquet-data-row')).toHaveLength(size)
    expect(firstCells(wrapper)[0]).toBe('19990')

    // Every cell in the DOM, header row included, stays inside the budget.
    expect(wrapper.findAll('td').length + wrapper.findAll('th').length)
      .toBeLessThanOrEqual(4000 + 2 + size)
  })

  // The spacers are what make the scrollbar describe the whole set rather than
  // the window: they have to account for every row that is not rendered.
  it('stands every unrendered row of a 30,000-row set up as spacer height', async () => {
    const size = windowRowCap(2)
    const total = 30000
    const wrapper = table({ rows: rows(total), loadedRows: total, totalRows: total })

    const atTop = spacerHeights(wrapper)
    expect(atTop.reduce((a, b) => a + b, 0)).toBe((total - size) * DEFAULT_ROW_HEIGHT)

    await scrollTo(wrapper, 20000 * DEFAULT_ROW_HEIGHT)
    const rendered = wrapper.findAll('tbody tr.parquet-data-row').length
    const heights = spacerHeights(wrapper)
    expect(heights).toHaveLength(2)
    expect(heights[0]).toBe(19990 * DEFAULT_ROW_HEIGHT)
    // Window plus spacers is the whole set, so the pane is exactly as tall as
    // the rows it stands for.
    expect(heights[0] + heights[1] + rendered * DEFAULT_ROW_HEIGHT)
      .toBe(total * DEFAULT_ROW_HEIGHT)
  })

  it('says beside the count why the run stopped short', () => {
    const wrapper = table({ budgetNote: 'This query reads too much of the file.' })

    expect(wrapper.find('.parquet-budget-note').text()).toBe('This query reads too much of the file.')
  })

  // A sort reorders the set the table holds. The rows change, the count does
  // not: the footer describes the same working set either way.
  it('counts the same rows after the parent reorders the set', async () => {
    const wrapper = table({ rows: rows(50), loadedRows: 50, totalRows: 50 })
    expect(wrapper.find('.parquet-row-count').text()).toBe('Showing all 50 rows')

    await wrapper.setProps({ rows: rows(50).reverse(), sort: { column: 'id', dir: 'desc' } })
    expect(wrapper.find('.parquet-row-count').text()).toBe('Showing all 50 rows')
    expect(firstCells(wrapper)[0]).toBe('49')
  })

  it('counts the rows it holds against the rows the query matches', async () => {
    const wrapper = table()
    expect(wrapper.find('.parquet-row-count').text()).toBe('Showing the first 50 of 500 rows')

    await wrapper.setProps({ rows: rows(150), loadedRows: 150 })
    expect(wrapper.find('.parquet-row-count').text()).toBe('Showing the first 150 of 500 rows')
  })

  // The same query, a longer set: "Fetch all" replaces the rows without
  // replacing the query, so the reader keeps their place in the list.
  it('keeps the scroll where the reader left it when the same query grows', async () => {
    const wrapper = table()
    const pane = wrapper.find('.parquet-scroll-container')
    pane.element.scrollTop = 600
    await wrapper.setProps({ rows: rows(100), loadedRows: 100 })
    await nextTick()

    expect(pane.element.scrollTop).toBe(600)
  })

  // A new result set is not more of the old one: row one is what someone who
  // just ran a new query is looking for.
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

  // The window converts a scroll position into rows, so it needs the height of
  // one row. A later change to it would move every spacer and jump the scroll
  // under the reader, so the component measures once.
  it('measures one row once and keeps that height', async () => {
    const wrapper = table()
    expect(wrapper.vm.rowHeight).toBe(DEFAULT_ROW_HEIGHT)

    wrapper.vm.rowHeight = 40
    wrapper.vm.measuredRow = true
    await wrapper.setProps({ rows: rows(500), loadedRows: 500 })
    await nextTick()

    expect(wrapper.vm.rowHeight).toBe(40)
    expect(spacerHeights(wrapper).at(-1)).toBe((500 - windowRowCap(2)) * 40)
  })

  it('leaves the pane reachable by keyboard', () => {
    const pane = table().find('.parquet-scroll-container')

    expect(pane.attributes('tabindex')).toBe('0')
    expect(pane.attributes('aria-label')).toBe('Table rows')
  })
})
