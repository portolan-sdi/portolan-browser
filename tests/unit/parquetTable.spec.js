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

  // Nothing to scroll past: no spacers.
  it('renders no spacer when every row of the set fits the window', () => {
    const wrapper = factory(windowRowCap(2))
    expect(dataRows(wrapper)).toHaveLength(windowRowCap(2))
    expect(wrapper.find('.parquet-spacer').exists()).toBe(false)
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
    // The table reorders nothing of its own. The parent holds the whole
    // working set and orders all of it, so a header click only asks.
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

  // The footer describes the working set and nothing else: the rows the table
  // holds are the rows the last run produced.
  describe('the footer', () => {
    it('counts the rows when the run read every one of them', () => {
      expect(countText(factory(3))).toBe('Showing all 3 rows')
      expect(countText(factory(1))).toBe('Showing all 1 row')
    })

    // The run itself says it is complete, so the count is the whole truth even
    // where the total is a guess the table was handed.
    it('trusts the run over the total it was given', () => {
      expect(countText(factory(100, { totalRows: 9999, complete: true })))
        .toBe('Showing all 100 rows')
    })

    it('says how much of the result the table holds when the run stopped short', () => {
      expect(countText(factory(100, { totalRows: 2500 })))
        .toBe('Showing the first 100 of 2,500 rows')
    })

    it('reads a total the count never finished as a lower bound', () => {
      expect(countText(factory(100, { totalRows: 2500, totalExact: false })))
        .toBe('Showing the first 100 of 2,500+ rows')
    })

    // The table holds as many rows as the total names, but the total is only a
    // lower bound, so "all" would be a claim nothing supports. "100 of 100+" is
    // not a thing to say either: the number on both sides of "of" is the same
    // number, and the reader has to work out what the "+" is doing there.
    it('does not claim every row for a total the count never finished', () => {
      expect(countText(factory(100, { totalExact: false })))
        .toBe('Showing the first 100 rows. More may match.')
    })

    it('counts the set against a lower bound that is above it', () => {
      expect(countText(factory(100, { totalRows: 2500, totalExact: false })))
        .toBe('Showing the first 100 of 2,500+ rows')
    })

    it('spins while the count is outstanding', async () => {
      const wrapper = factory(3, { counting: true })
      expect(wrapper.find('.parquet-counting').exists()).toBe(true)
      await wrapper.setProps({ counting: false })
      expect(wrapper.find('.parquet-counting').exists()).toBe(false)
    })

    // A sort runs over the whole working set at once, which takes a moment on a
    // large one. The same spinner says so.
    it('spins while the order is applied', () => {
      expect(factory(3, { sorting: true }).find('.parquet-counting').exists()).toBe(true)
    })

    it('says which partitions the rows came from', async () => {
      const wrapper = factory(3)
      expect(wrapper.find('.parquet-partition-note').exists()).toBe(false)

      await wrapper.setProps({ partitionNote: 'from 3 of 58 partitions' })
      expect(wrapper.find('.parquet-partition-note').text()).toBe('from 3 of 58 partitions')
    })

    it('says beside the count why the run stopped short', () => {
      const wrapper = factory(100, { totalRows: 2500, budgetNote: 'The read stopped at 52.4 MB.' })

      expect(wrapper.find('.parquet-budget-note').text()).toBe('The read stopped at 52.4 MB.')
    })

    // The reader can have the rest of the result. The offer sits where the
    // shortfall is stated, because that is where they notice it.
    describe('fetch all', () => {
      it('offers nothing while the table holds the whole result', () => {
        expect(factory(3).find('.parquet-fetch-all').exists()).toBe(false)
      })

      it('asks the parent for every matching row', async () => {
        const wrapper = factory(100, { totalRows: 2500, canFetchAll: true })
        const button = wrapper.find('.parquet-fetch-all')

        expect(button.text()).toBe('Fetch all')
        expect(button.attributes('title')).toBe(en.query.footer.fetchAllHelp)

        await button.trigger('click')
        expect(wrapper.emitted('fetch-all')).toHaveLength(1)
      })

      // The footer counts the set that stands, and a run in flight is already
      // replacing it. A press then aborts that run and reads the same rows
      // again, which is how a reader loses a minute of scanning and gets the
      // count they started with.
      it('does not offer the press while a run reads', async () => {
        const wrapper = factory(100, { totalRows: 2500, canFetchAll: true, running: true })
        const button = wrapper.find('.parquet-fetch-all')

        expect(button.attributes('disabled')).toBeDefined()
        expect(button.attributes('title')).toBe(en.query.footer.fetchAllRunning)

        await button.trigger('click')
        expect(wrapper.emitted('fetch-all')).toBeUndefined()
      })
    })

    it('carries the column picker, counting what the table shows', () => {
      const wrapper = factory(3, {
        columns: ['id', 'name', 'geometry'],
        geometryColumn: 'geometry',
      })
      // The geometry is not on offer: its cell is the zoom button. It is a
      // column of the table all the same, so the count holds it.
      expect(wrapper.find('.parquet-table-footer .column-picker-toggle').text())
        .toBe('Columns (3 of 3)')
    })
  })
})
