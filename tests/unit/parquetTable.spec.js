import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ParquetTable from '../../src/components/ParquetTable.vue'
import {
  DEFAULT_ROW_HEIGHT, MAX_WINDOW_ROWS, MIN_WINDOW_ROWS, windowRowCap,
} from '../../src/utils/rowWindow'
import en from '../../src/locales/en/texts.json'

// jsdom lays nothing out, so the pane measures a viewport of zero and the
// window is `windowRowCap(cellCount)` rows from the scroll position. A scroll
// still moves it, which is what these tests drive: the element's own scrollTop
// is inert without a layout box, so define it and let the real handler read it
// off the event target.
const scrollTo = async (wrapper, top) => {
  const pane = wrapper.find('.parquet-scroll-container')
  Object.defineProperty(pane.element, 'scrollTop', {
    value: top, writable: true, configurable: true,
  })
  await pane.trigger('scroll')
}

const dataRows = wrapper => wrapper.findAll('tbody tr.parquet-data-row')

const factory = (rowCount, { columns = ['id', 'name'], ...props } = {}) => {
  const rows = Array.from({ length: rowCount }, (_, i) => columns.map(c => `${c}-${i}`))
  return mount(ParquetTable, {
    props: {
      columns,
      rows,
      totalRows: rowCount,
      loadedRows: rowCount,
      ...props,
    },
    global: { plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })] },
  })
}

const cellTexts = wrapper =>
  wrapper.findAll('tbody tr.parquet-data-row td:first-child').map(td => td.text())

const header = (wrapper, name) => wrapper.findAll('th').find(th => th.text().includes(name))

const countText = wrapper => wrapper.find('.parquet-row-count').text()

describe('ParquetTable', () => {
  // The regression this guards: a 134k-row × 140-column collection loads 10k
  // rows into the preview, and rendering them all at once (over a million
  // table cells) froze the tab at multi-GB heap sizes. Only a window of the
  // loaded rows may ever be in the DOM.
  it('renders at most a windowful of rows regardless of how many were loaded', () => {
    const wrapper = factory(10000)
    expect(dataRows(wrapper)).toHaveLength(windowRowCap(2))
    expect(cellTexts(wrapper)[0]).toBe('id-0')
    // The rows outside the window are spacer height, not markup.
    expect(wrapper.findAll('tbody td').length).toBeLessThanOrEqual(4000)
  })

  // What paging used to do, the scroll position now does: the window follows
  // it, forward and back, over the rows the query loaded.
  it('moves the window forward and back with the scroll position', async () => {
    const size = windowRowCap(2)
    const wrapper = factory(500)
    expect(cellTexts(wrapper)[0]).toBe('id-0')

    await scrollTo(wrapper, 200 * DEFAULT_ROW_HEIGHT)
    // Ten rows of overscan above the scroll position, so a fast scroll does
    // not show blank space.
    expect(cellTexts(wrapper)[0]).toBe('id-190')
    expect(dataRows(wrapper)).toHaveLength(size)

    await scrollTo(wrapper, 0)
    expect(cellTexts(wrapper)[0]).toBe('id-0')

    // At the end the window stops against the last row rather than running
    // past it and shrinking.
    await scrollTo(wrapper, 500 * DEFAULT_ROW_HEIGHT)
    const texts = cellTexts(wrapper)
    expect(texts[0]).toBe(`id-${500 - size}`)
    expect(texts[texts.length - 1]).toBe('id-499')
  })

  // The old pagination bar said where in the list the reader was. The spacers
  // say it now, to the scrollbar: they hold the height of the rows that are not
  // rendered, so the pane describes the whole list and not just the window.
  it('stands the unrendered rows up as spacer height', async () => {
    const size = windowRowCap(2)
    const wrapper = factory(250)
    const spacerHeights = () => wrapper.findAll('tbody tr.parquet-spacer td')
      .map(td => td.attributes('style'))

    // At the top there is nothing above the window to stand in for.
    expect(spacerHeights()).toEqual([`height: ${(250 - size) * DEFAULT_ROW_HEIGHT}px;`])

    await scrollTo(wrapper, 100 * DEFAULT_ROW_HEIGHT)
    const start = 100 - 10
    expect(spacerHeights()).toEqual([
      `height: ${start * DEFAULT_ROW_HEIGHT}px;`,
      `height: ${(250 - start - size) * DEFAULT_ROW_HEIGHT}px;`,
    ])
  })

  // Nothing to scroll past, nothing to fetch: no spacers, no sentinel.
  it('renders no spacer and no sentinel when every loaded row fits the window', () => {
    const wrapper = factory(windowRowCap(2))
    expect(dataRows(wrapper)).toHaveLength(windowRowCap(2))
    expect(wrapper.find('.parquet-spacer').exists()).toBe(false)
    expect(wrapper.find('.parquet-sentinel').exists()).toBe(false)
  })

  // The regression is a wide table, so the budget that matters is cells, not
  // rows. A 140-column window of 120 rows would be 16,800 cells — the shape
  // that froze the tab in the first place, just one window of it.
  it('shortens the window so a wide table costs no more DOM than a narrow one', () => {
    const columns = Array.from({ length: 140 }, (_, i) => `c${i}`)
    const wrapper = factory(1000, { columns })
    const rendered = dataRows(wrapper).length
    expect(rendered).toBe(windowRowCap(140))
    expect(rendered).toBeLessThan(windowRowCap(2))
    expect(wrapper.findAll('tbody tr.parquet-data-row td').length).toBeLessThanOrEqual(4000)
    // Still a window of rows, not one row at a time.
    expect(rendered).toBeGreaterThanOrEqual(MIN_WINDOW_ROWS)
  })

  it('leaves a narrow table on the full window', () => {
    expect(dataRows(factory(1000))).toHaveLength(MAX_WINDOW_ROWS)
    expect(windowRowCap(2)).toBe(MAX_WINDOW_ROWS)
  })

  // A new result is a new row set, and a scroll position in the old one means
  // nothing — nor does a row selected in it. Row one is what someone who just
  // changed a chip is looking for.
  it('scrolls back to the top and clears the selection when a new result arrives', async () => {
    const wrapper = factory(500, { queryKey: 'a' })
    await scrollTo(wrapper, 200 * DEFAULT_ROW_HEIGHT)
    await dataRows(wrapper)[0].trigger('click')
    expect(wrapper.find('.parquet-row-selected').exists()).toBe(true)

    await wrapper.setProps({
      queryKey: 'b',
      rows: Array.from({ length: 500 }, (_, i) => [`id-${i}`, `name-${i}`]),
    })
    await wrapper.vm.$nextTick()

    expect(cellTexts(wrapper)[0]).toBe('id-0')
    expect(wrapper.find('.parquet-row-selected').exists()).toBe(false)
    expect(wrapper.find('.parquet-scroll-container').element.scrollTop).toBe(0)
  })

  it('tells the map when a row is deselected, not only when one is selected', async () => {
    const wrapper = factory(3)
    const row = dataRows(wrapper)[0]
    await row.trigger('click')
    await row.trigger('click')
    const emitted = wrapper.emitted('select-row')
    expect(emitted).toHaveLength(2)
    expect(emitted[1][0]).toEqual({ origIndex: null, bbox: null })
  })

  it('zooms to the row the button belongs to', async () => {
    const wrapper = factory(3, {
      columns: ['id', 'xmin', 'ymin', 'xmax', 'ymax'],
      geometryColumn: 'geometry',
      bboxMapping: { xmin: 'xmin', ymin: 'ymin', xmax: 'xmax', ymax: 'ymax' },
    })
    await wrapper.findAll('.parquet-zoom-btn')[1].trigger('click')
    const emitted = wrapper.emitted('zoom-to-feature')
    expect(emitted).toHaveLength(1)
    expect(emitted[0][0].origIndex).toBe(1)
    // The values are text in this fixture, so the mapping resolved rather than
    // the bbox being dropped for a missing column.
    expect(emitted[0][0].bbox).toEqual(['xmin-1', 'ymin-1', 'xmax-1', 'ymax-1'])
  })

  it('keeps the geometry and the bbox columns out of the table', () => {
    const wrapper = factory(2, {
      columns: ['id', 'geometry', 'bbox', 'xmin', 'ymin', 'xmax', 'ymax'],
      geometryColumn: 'geometry',
    })
    const headers = wrapper.findAll('.parquet-header-text').map(th => th.text())
    expect(headers).toEqual(['id'])
    // The geometry column keeps its own header cell, which carries the zoom
    // button rather than the geometry itself.
    expect(wrapper.findAll('.parquet-geom-col').length).toBeGreaterThan(0)
  })

  it('writes a link for a URL and a placeholder for binary', () => {
    const wrapper = mount(ParquetTable, {
      props: {
        columns: ['url', 'blob', 'empty', 'big'],
        rows: [['https://example.com/a', new Uint8Array([1, 2]), null, 12n]],
        totalRows: 1,
        loadedRows: 1,
      },
      global: { plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })] },
    })
    const cells = wrapper.findAll('tbody td')
    expect(cells[0].find('a').attributes('href')).toBe('https://example.com/a')
    expect(cells[1].text()).toBe('[binary]')
    expect(cells[2].text()).toBe('')
    expect(cells[3].text()).toBe('12')
  })

  describe('sorting', () => {
    // The table reorders nothing of its own: the engine does, and a header
    // click is a request to re-query in that order.
    it('leaves the rows in the order they arrived', async () => {
      const wrapper = factory(3)
      await header(wrapper, 'id').trigger('click')
      expect(cellTexts(wrapper)).toEqual(['id-0', 'id-1', 'id-2'])
    })

    it('cycles a header through ascending, descending and the file order', async () => {
      const wrapper = factory(3)
      const th = header(wrapper, 'id')

      await th.trigger('click')
      await wrapper.setProps({ sort: { column: 'id', dir: 'asc' } })
      await th.trigger('click')
      await wrapper.setProps({ sort: { column: 'id', dir: 'desc' } })
      await th.trigger('click')

      expect(wrapper.emitted('sort')).toEqual([
        [{ column: 'id', dir: 'asc' }],
        [{ column: 'id', dir: 'desc' }],
        [null],
      ])
    })

    it('starts a different column ascending rather than carrying the old direction over', async () => {
      const wrapper = factory(3, { sort: { column: 'id', dir: 'desc' } })
      await header(wrapper, 'name').trigger('click')
      expect(wrapper.emitted('sort')).toEqual([[{ column: 'name', dir: 'asc' }]])
    })

    it('reads the indicator off the prop, not off a click', async () => {
      const wrapper = factory(3)
      expect(header(wrapper, 'id').find('.parquet-sort-indicator').classes())
        .toContain('parquet-sort-inactive')

      // A click alone changes nothing: the parent owns the order.
      await header(wrapper, 'id').trigger('click')
      expect(header(wrapper, 'id').find('.parquet-sort-indicator').classes())
        .toContain('parquet-sort-inactive')

      await wrapper.setProps({ sort: { column: 'id', dir: 'asc' } })
      expect(header(wrapper, 'id').find('.parquet-sort-indicator').text()).toBe('↑')
      expect(header(wrapper, 'name').find('.parquet-sort-indicator').classes())
        .toContain('parquet-sort-inactive')

      await wrapper.setProps({ sort: { column: 'id', dir: 'desc' } })
      expect(header(wrapper, 'id').find('.parquet-sort-indicator').text()).toBe('↓')
    })
  })

  describe('the footer', () => {
    it('counts the rows when the table holds every one of them', () => {
      expect(countText(factory(3))).toBe('3 rows')
      expect(countText(factory(1))).toBe('1 row')
    })

    it('says how much of the result the table holds', () => {
      expect(countText(factory(100, { totalRows: 2500 }))).toBe('Showing 100 of 2,500 rows')
    })

    it('reads a count the byte budget cut short as a lower bound', () => {
      expect(countText(factory(100, { totalRows: 2500, totalExact: false })))
        .toBe('Showing 100 of 2,500+ rows')
    })

    // Every row is loaded, but the count itself never reached the end of the
    // file, so it is still a lower bound and not "N rows".
    it('does not claim an exact count for a total the budget never finished', () => {
      expect(countText(factory(100, { totalExact: false }))).toBe('Showing 100 of 100+ rows')
    })

    it('spins while the count is outstanding', async () => {
      const wrapper = factory(3, { counting: true })
      expect(wrapper.find('.parquet-counting').exists()).toBe(true)
      await wrapper.setProps({ counting: false })
      expect(wrapper.find('.parquet-counting').exists()).toBe(false)
    })

    it('says when the order covers the loaded rows and not the table', async () => {
      const wrapper = factory(3)
      expect(wrapper.find('.parquet-sort-note').exists()).toBe(false)

      await wrapper.setProps({ sortedWithinLoaded: true })
      const note = wrapper.find('.parquet-sort-note')
      expect(note.text()).toBe('sorted within the loaded rows')
      expect(note.attributes('title')).toBe(en.query.footer.sortedWithinLoadedHelp)
    })

    it('carries the column picker, counting what the table shows', () => {
      const wrapper = factory(3, {
        columns: ['id', 'name', 'geometry'],
        geometryColumn: 'geometry',
      })
      // The geometry is not on offer: its cell is the zoom button.
      expect(wrapper.find('.parquet-table-footer .column-picker-toggle').text())
        .toBe('Columns (2 of 2)')
    })
  })
})
