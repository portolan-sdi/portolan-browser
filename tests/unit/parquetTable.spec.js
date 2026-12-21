import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ParquetTable, { PAGE_SIZE } from '../../src/components/ParquetTable.vue'
import en from '../../src/locales/en/texts.json'

// Address the controls by what they say, not by where they sit, so adding
// First/Last does not silently repoint the tests at a different button.
const button = (wrapper, label) =>
  wrapper.findAll('.parquet-pagination button').find(b => b.text().includes(label))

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

const cellTexts = wrapper => wrapper.findAll('tbody tr td:first-child').map(td => td.text())

const header = (wrapper, name) => wrapper.findAll('th').find(th => th.text().includes(name))

const countText = wrapper => wrapper.find('.parquet-row-count').text()

describe('ParquetTable', () => {
  // The regression this guards: a 134k-row × 140-column collection loads 10k
  // rows into the preview, and rendering them all at once (over a million
  // table cells) froze the tab at multi-GB heap sizes. Only a window of the
  // loaded rows may ever be in the DOM.
  it(`renders at most ${PAGE_SIZE} rows regardless of how many were loaded`, () => {
    const wrapper = factory(10000)
    expect(wrapper.findAll('tbody tr')).toHaveLength(PAGE_SIZE)
    expect(cellTexts(wrapper)[0]).toBe('id-0')
  })

  it('pages forward and back through the loaded rows', async () => {
    const wrapper = factory(PAGE_SIZE * 2 + 5)
    const prev = button(wrapper, 'Previous')
    const next = button(wrapper, 'Next')
    expect(prev.attributes('disabled')).toBeDefined()

    await next.trigger('click')
    expect(cellTexts(wrapper)[0]).toBe(`id-${PAGE_SIZE}`)
    expect(prev.attributes('disabled')).toBeUndefined()

    await next.trigger('click')
    expect(wrapper.findAll('tbody tr')).toHaveLength(5)
    expect(next.attributes('disabled')).toBeDefined()

    await prev.trigger('click')
    expect(cellTexts(wrapper)[0]).toBe(`id-${PAGE_SIZE}`)
  })

  it('reports the visible range', async () => {
    const wrapper = factory(250)
    expect(wrapper.find('.parquet-page-info').text()).toBe(`Rows 1–${PAGE_SIZE} of 250`)
    await button(wrapper, 'Next').trigger('click')
    expect(wrapper.find('.parquet-page-info').text()).toBe(`Rows ${PAGE_SIZE + 1}–${PAGE_SIZE * 2} of 250`)
  })

  it('hides the pagination bar when one page suffices', () => {
    const wrapper = factory(PAGE_SIZE)
    expect(wrapper.find('.parquet-pagination').exists()).toBe(false)
    expect(wrapper.findAll('tbody tr')).toHaveLength(PAGE_SIZE)
  })

  // The regression is a wide table, so the budget that matters is cells, not
  // rows. A 140-column page of 100 rows would be 14,000 cells — the shape that
  // froze the tab in the first place, just one page of it.
  it('shortens the page so a wide table costs no more DOM than a narrow one', () => {
    const columns = Array.from({ length: 140 }, (_, i) => `c${i}`)
    const wrapper = factory(1000, { columns })
    const rendered = wrapper.findAll('tbody tr').length
    expect(rendered).toBeLessThan(PAGE_SIZE)
    expect(wrapper.findAll('tbody td').length).toBeLessThanOrEqual(4000)
    // Still paginating, not collapsing to a single row.
    expect(rendered).toBeGreaterThanOrEqual(10)
  })

  it('leaves a narrow table on the full page size', () => {
    expect(factory(1000).findAll('tbody tr')).toHaveLength(PAGE_SIZE)
  })

  // A new result is a new row set, and a page position in the old one means
  // nothing. Page 1 is what someone who just changed a filter is looking for.
  it('returns to the first page when a new result arrives', async () => {
    const wrapper = factory(PAGE_SIZE * 5)
    await button(wrapper, 'Last').trigger('click')
    expect(wrapper.vm.currentPage).toBe(4)

    await wrapper.setProps({ rows: [['id-0', 'name-0']], totalRows: 1, loadedRows: 1 })
    expect(wrapper.vm.currentPage).toBe(0)
  })

  it('tells the map when a row is deselected, not only when one is selected', async () => {
    const wrapper = factory(3)
    const row = wrapper.findAll('tbody tr')[0]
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
  })
})
