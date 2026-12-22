import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import IcebergViewer from '../../src/components/IcebergViewer.vue'
import en from '../../src/locales/en/texts.json'
import { countIcebergRows, loadIcebergRows, loadIcebergSnapshots } from '../../src/utils/iceberg'
import { MAX_ROWS } from '../../src/utils/parquetShared'

vi.mock('../../src/utils/iceberg', () => ({
  countIcebergRows: vi.fn(), loadIcebergRows: vi.fn(), loadIcebergSnapshots: vi.fn(),
}))

const URL = 'https://example.com/wh/tbl/metadata/v1.metadata.json'

// The page size is the query's row cap, not the preview's hard ceiling.
const PAGE = 100

const icebergAsset = (key = 'iceberg', extra = {}) => ({
  getKey: () => key,
  href: URL,
  type: 'application/vnd.apache.iceberg+json',
  title: 'Test table',
  ...extra,
})

const tableData = (extra = {}) => ({
  columns: ['id', 'name'],
  fields: [
    { name: 'geom', type: 'geometry' },
    { name: 'id', type: 'long' },
    { name: 'name', type: 'string' },
  ],
  rows: [[1n, 'a'], [2n, 'b']],
  offset: 0,
  loadedRows: 2,
  totalRows: 205915,
  totalKnown: true,
  geometryColumn: 'geom',
  bboxes: [[1, 2, 3, 4], null],
  crs: 'EPSG:4326',
  ...extra,
})

const i18n = () => createI18n({ legacy: true, locale: 'en', messages: { en } })

const stubs = () => ({
  BCollapse: { template: '<div><slot /></div>' },
  BBadge: { template: '<span class="badge-stub"><slot /></span>' },
  // Tabs render every pane, so a test can read the one it is not on.
  BTabs: { template: '<div><slot /></div>' },
  BTab: { props: ['title'], template: '<div class="tab-stub" :data-title="title"><slot /></div>' },
  ParquetTable: {
    name: 'ParquetTable',
    props: [
      'columns', 'rows', 'fields', 'totalRows', 'loadedRows', 'geometryColumn', 'sort', 'totalExact',
      'counting', 'fetching', 'hasMore', 'queryKey', 'storageKey', 'hoveredIndex', 'budgetNote',
    ],
    emits: ['fetch-more'],
    template: '<div class="table-stub" />',
  },
})

const viewer = (assets = [icebergAsset()], props = {}) => mount(IcebergViewer, {
  props: { assets, ...props },
  global: {
    plugins: [i18n()],
    stubs: stubs(),
  },
})

// The footer under the table is ParquetTable's own, so a test that reads it
// mounts the real table rather than the stub.
const tableViewer = async (assets = [icebergAsset()], props = {}) => {
  const rest = stubs()
  delete rest.ParquetTable
  const wrapper = mount(IcebergViewer, {
    props: { assets, ...props },
    global: { plugins: [i18n()], stubs: rest },
  })
  // The table is an async component, so its module loads before it renders.
  await flushPromises()
  await vi.dynamicImportSettled()
  await nextTick()
  return wrapper
}

// A map that answers where it is looking. The extent chip reads the view
// through it, so a preview with one starts with a query of its own.
const VIEW = [-10, -5, 10, 5]
const VIEW_SQL = 'ST_INTERSECTS("geom", ST_MAKEENVELOPE(-10, -5, 10, 5))'
const mapApi = (bbox = VIEW) => ({ getBounds: () => bbox })
const geomAsset = (extra = {}) => icebergAsset('iceberg', { 'table:primary_geometry': 'geom', ...extra })

// The chip bar holds the conditions, so a test names the one it wants by the
// text of the old SQL box and gets the same condition as a chip.
const QUERIES = {
  "  name = 'a'  ": [['name', 'text', 'eq', 'a']],
  "name = 'a'": [['name', 'text', 'eq', 'a']],
  "name = 'b'": [['name', 'text', 'eq', 'b']],
  'id > 1': [['id', 'number', 'gt', '1']],
  'id > 2': [['id', 'number', 'gt', '2']],
  'id > 5': [['id', 'number', 'gt', '5']],
  'nosuch = 1': [['nosuch', 'number', 'eq', '1']],
  bad: [['id', 'number', 'eq', '1']],
}
const conditionsFor = text => (QUERIES[text] ?? []).map(([column, valueKind, op, value]) => ({
  id: column, kind: 'attribute', enabled: true, column, valueKind, op, value,
}))
// There is no Run button: writing the conditions is the whole of applying them.
const setConditions = async (wrapper, text) => {
  wrapper.vm.conditions = conditionsFor(text)
  await nextTick()
}
const run = async (wrapper, text) => {
  await setConditions(wrapper, text)
  await flushPromises()
}

const parquetTable = wrapper => wrapper.findComponent({ name: 'ParquetTable' })
// What the drawer bar says about the rows loaded.
const rowInfo = wrapper => wrapper.find('.iceberg-meta-info').text()
// There are no pager buttons: the table asks for the next page when the reader
// scrolls to the end of the rows it holds, and that ask is the whole of paging.
const scrollToEnd = async (wrapper) => {
  parquetTable(wrapper).vm.$emit('fetch-more')
  await flushPromises()
}

const snapshot = (id, extra = {}) => ({
  id, timestamp: new Date('2026-10-08T14:54:16.789Z'), operation: 'append', rows: 402756, files: 1, current: false, ...extra,
})

beforeEach(() => {
  loadIcebergSnapshots.mockResolvedValue({ snapshots: [], currentSnapshotId: null })
  countIcebergRows.mockResolvedValue({ count: 205915, exact: true })
})

afterEach(() => vi.resetAllMocks())

describe('IcebergViewer', () => {
  it('renders nothing when no asset is a readable Iceberg table', async () => {
    const wrapper = viewer([
      { getKey: () => 'a', href: 'https://example.com/data.parquet' },
      icebergAsset('private', { href: 's3://bucket/tbl/metadata/v1.metadata.json' }),
    ])
    await flushPromises()

    expect(wrapper.find('section').exists()).toBe(false)
    expect(loadIcebergRows).not.toHaveBeenCalled()
  })

  it('shows a table that sits in a REST catalog, because it reads the files and not the catalog', async () => {
    loadIcebergRows.mockResolvedValue(tableData())
    const wrapper = viewer([icebergAsset('iceberg', { 'iceberg:catalog_type': 'rest', 'iceberg:authorization_type': 'oauth2' })])
    await flushPromises()

    expect(wrapper.find('section').exists()).toBe(true)
    expect(loadIcebergRows).toHaveBeenCalledWith(URL, expect.anything())
    expect(wrapper.findComponent({ name: 'ParquetTable' }).exists()).toBe(true)
  })

  it('loads the table by its metadata URL with the declared geometry, snapshot and row cap', async () => {
    loadIcebergRows.mockResolvedValue(tableData())
    viewer([icebergAsset('iceberg', {
      'table:primary_geometry': 'geom',
      'iceberg:current_snapshot_id': '42',
    })])
    await flushPromises()

    expect(loadIcebergRows).toHaveBeenCalledWith(URL, expect.objectContaining({
      geometryColumn: 'geom',
      snapshotId: '42',
      maxRows: PAGE,
      signal: expect.any(AbortSignal),
    }))
  })

  it('shows the rows in the table and counts them against the matching rows', async () => {
    // A full page: the table holds more rows than the page shows.
    loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
    const wrapper = viewer()
    await flushPromises()

    // The table counts the rows it holds against the rows the query matches,
    // and knows that more of them can be fetched.
    expect(parquetTable(wrapper).props()).toMatchObject({
      columns: ['id', 'name'],
      fields: tableData().fields,
      totalRows: 205915,
      loadedRows: PAGE,
      geometryColumn: 'geom',
      hasMore: true,
      fetching: false,
      // The column choice is kept per table, under the metadata file.
      storageKey: URL,
    })
    expect(rowInfo(wrapper)).toBe('Rows 1–100 of 205,915')
  })

  it('omits the outstanding count when the table fits in the preview', async () => {
    loadIcebergRows.mockResolvedValue(tableData({ loadedRows: 2, totalRows: 2 }))
    countIcebergRows.mockResolvedValue({ count: 2, exact: true })
    const wrapper = viewer()
    await flushPromises()

    expect(rowInfo(wrapper)).toBe('2 rows')
    // Nothing is left to fetch, so the table never asks.
    expect(parquetTable(wrapper).props('hasMore')).toBe(false)
  })

  it('zooms the map to the clicked row with the geometry CRS', async () => {
    loadIcebergRows.mockResolvedValue(tableData())
    const wrapper = viewer()
    await flushPromises()

    wrapper.findComponent({ name: 'ParquetTable' }).vm.$emit('zoom-to-feature', { origIndex: 0, bbox: null })

    expect(wrapper.emitted('zoom-to-bbox')).toEqual([[{ bbox: [1, 2, 3, 4], crs: 'EPSG:4326', crsDefinition: null }]])
  })

  it('does nothing when the clicked row has no geometry', async () => {
    loadIcebergRows.mockResolvedValue(tableData())
    const wrapper = viewer()
    await flushPromises()
    const table = wrapper.findComponent({ name: 'ParquetTable' })

    table.vm.$emit('zoom-to-feature', { origIndex: 1, bbox: null })
    table.vm.$emit('select-row', { origIndex: 1, bbox: null })

    expect(wrapper.emitted('zoom-to-bbox')).toBeUndefined()
    expect(wrapper.emitted('highlight-bbox')).toBeUndefined()
  })

  it('highlights the selected row and ignores a deselect', async () => {
    loadIcebergRows.mockResolvedValue(tableData())
    const wrapper = viewer()
    await flushPromises()
    const table = wrapper.findComponent({ name: 'ParquetTable' })

    table.vm.$emit('select-row', { origIndex: 0, bbox: null })
    table.vm.$emit('select-row', { origIndex: null, bbox: null })

    expect(wrapper.emitted('highlight-bbox')).toEqual([[{ bbox: [1, 2, 3, 4], crs: 'EPSG:4326', crsDefinition: null }]])
  })

  it('shows the failure and retries on request', async () => {
    loadIcebergRows.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(tableData())
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const wrapper = viewer()
    await flushPromises()

    expect(wrapper.find('.iceberg-error').text()).toContain('Failed to load Iceberg data: boom')

    await wrapper.find('.iceberg-error button').trigger('click')
    await flushPromises()

    expect(wrapper.find('.iceberg-error').exists()).toBe(false)
    expect(wrapper.findComponent({ name: 'ParquetTable' }).exists()).toBe(true)
  })

  it('names a cross-origin or network failure as such', async () => {
    loadIcebergRows.mockRejectedValue(new TypeError('Failed to fetch'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const wrapper = viewer()
    await flushPromises()

    expect(wrapper.find('.iceberg-error').text()).toContain('cross-origin access not allowed or network error')
  })

  it('aborts the read when the viewer unmounts, without showing an error', async () => {
    let signal
    loadIcebergRows.mockImplementation((url, options) => {
      signal = options.signal
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })))
      })
    })
    const wrapper = viewer()
    await flushPromises()
    wrapper.unmount()
    await flushPromises()

    expect(signal.aborted).toBe(true)
  })

  // A chip edit mid-read aborts the read it replaces, and that read rejects
  // with an AbortError. Painting it would put a load failure under the rows of
  // the read the reader is now looking at.
  it('shows no failure when a read comes back aborted', async () => {
    loadIcebergRows.mockRejectedValue(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    const wrapper = viewer()
    await flushPromises()

    expect(wrapper.find('.iceberg-error').exists()).toBe(false)
    expect(wrapper.find('.chip-error').exists()).toBe(false)
  })

  it('reloads for the asset the reader selects', async () => {
    loadIcebergRows.mockResolvedValue(tableData())
    const second = { ...icebergAsset('second'), href: 'https://example.com/wh/other/metadata/v2.metadata.json' }
    const wrapper = viewer([icebergAsset('first'), second])
    await flushPromises()

    await wrapper.find('select').setValue('second')
    await flushPromises()

    expect(loadIcebergRows).toHaveBeenCalledTimes(2)
    expect(loadIcebergRows.mock.calls[1][0]).toBe('https://example.com/wh/other/metadata/v2.metadata.json')
  })

  // The preview answers before the reader asks. With a map on the page and a
  // geometry column the collection names, the first read is already a query.
  describe('the default query of a freshly opened preview', () => {
    it('filters the first read by the map view', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()

      expect(loadIcebergRows.mock.calls[0][1].where).toBe(VIEW_SQL)
      expect(wrapper.emitted('page-change')).toEqual([[{ offset: 0, where: VIEW_SQL, snapshotId: '', url: URL }]])
    })

    it('shows the map view as a chip the reader can switch off', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()

      const chip = wrapper.find('.iceberg-chips .chip-extent')
      expect(chip.exists()).toBe(true)
      expect(chip.find('.chip-label').text()).toBe('Map view')
      expect(chip.find('.chip-toggle').element.checked).toBe(true)
      // The map view is not one of the reader's own filters, so it carries no
      // remove button and no Clear all.
      expect(chip.find('.chip-remove').exists()).toBe(false)
      expect(wrapper.find('.chip-clear').exists()).toBe(false)
    })

    it('reads the whole table when the page has no map', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()])
      await flushPromises()

      expect(loadIcebergRows.mock.calls[0][1].where).toBe('')
      expect(wrapper.find('.chip-extent').exists()).toBe(false)
    })

    // Hardly any collection declares `table:primary_geometry`, so without this
    // the reader of a real table gets no map-view chip at all. The read itself
    // names the column it drew the boxes from, which is that statement arriving
    // late rather than never.
    it('takes the geometry column from the first read when the collection declares none', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset()], { mapApi: mapApi() })
      await flushPromises()

      // The first read has no column to filter on. The second has the one the
      // first read found.
      expect(loadIcebergRows.mock.calls.map(call => call[1].where)).toEqual(['', VIEW_SQL])
      const chip = wrapper.find('.iceberg-chips .chip-extent')
      expect(chip.exists()).toBe(true)
      expect(chip.find('.chip-toggle').element.checked).toBe(true)
      // The preview asked, not the reader, so the map keeps showing the tiles.
      expect(wrapper.emitted('update:showOnMap')).toBeUndefined()
    })

    // The map builds itself while the preview reads, so on a real collection
    // the first read often lands before the map knows where it is looking.
    // The chance to take the chip must survive that, or the reader of such a
    // table gets no map-view chip at all. The page offers the view it settles
    // on through applyExtent, which is the same call it makes on every move.
    it('takes the chip from the first view the map settles on, when the read was first', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      let bounds = null
      const wrapper = viewer([icebergAsset()], { mapApi: { getBounds: () => bounds } })
      await flushPromises()

      expect(loadIcebergRows).toHaveBeenCalledTimes(1)
      expect(wrapper.find('.chip-extent').exists()).toBe(false)
      // The page watches the map for this preview while a chip is still owed.
      expect(wrapper.emitted('extent-state').at(-1)).toEqual([true])

      bounds = VIEW
      expect(wrapper.vm.applyExtent(VIEW)).toBe(true)
      await flushPromises()

      expect(loadIcebergRows.mock.calls.map(call => call[1].where)).toEqual(['', VIEW_SQL])
      expect(wrapper.find('.iceberg-chips .chip-extent').exists()).toBe(true)
      expect(wrapper.emitted('update:showOnMap')).toBeUndefined()
    })

    // And once it has one, a later view only moves its box.
    it('takes the chip once, whatever the map does next', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset()], { mapApi: mapApi() })
      await flushPromises()

      wrapper.vm.applyExtent([1, 2, 3, 4])
      await flushPromises()

      expect(wrapper.findAll('.iceberg-chips .chip-extent')).toHaveLength(1)
      expect(loadIcebergRows.mock.calls.at(-1)[1].where)
        .toBe('ST_INTERSECTS("geom", ST_MAKEENVELOPE(1, 2, 3, 4))')
    })

    it('reads the whole table once when the read names a column but there is no map', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset()])
      await flushPromises()

      expect(loadIcebergRows).toHaveBeenCalledTimes(1)
      expect(wrapper.find('.chip-extent').exists()).toBe(false)
    })

    // The chip comes back once and once only. A bar the reader emptied is
    // theirs, and the map view returning to it would undo their own clearing.
    it('does not bring the map view back after the reader clears the chips', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset()], { mapApi: mapApi() })
      await flushPromises()

      await run(wrapper, '')

      expect(loadIcebergRows.mock.calls.at(-1)[1].where).toBe('')
      expect(wrapper.find('.chip-extent').exists()).toBe(false)
    })

    // A declared geometry column is no help while the map is still building
    // itself: the default query has nothing to ask it. The chip is owed here
    // too, and the first view the map settles on pays it.
    it('reads the whole table when the map cannot say where it is looking, then takes the view', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      let bounds = null
      const wrapper = viewer([geomAsset()], { mapApi: { getBounds: () => bounds } })
      await flushPromises()

      expect(loadIcebergRows.mock.calls[0][1].where).toBe('')
      expect(wrapper.find('.chip-extent').exists()).toBe(false)

      bounds = VIEW
      expect(wrapper.vm.applyExtent(VIEW)).toBe(true)
      await flushPromises()

      expect(loadIcebergRows.mock.calls.at(-1)[1].where).toBe(VIEW_SQL)
      expect(wrapper.find('.iceberg-chips .chip-extent').exists()).toBe(true)
    })
  })

  // The count runs beside the page read, so the footer can say how many rows
  // the query matches and not only how many the page holds.
  describe('counting the matching rows', () => {
    it('counts the whole table from the snapshot summary and reads the page against it', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      const wrapper = await tableViewer()

      expect(countIcebergRows).toHaveBeenCalledWith(URL, {
        signal: expect.any(AbortSignal), snapshotId: undefined, where: '',
      })
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 100 of 205,915 rows')
      expect(wrapper.find('.parquet-counting').exists()).toBe(false)
    })

    // The map-view chip re-reads the table on every camera move, so the rows
    // must stay on screen while a read runs or the reader loses their place on
    // every pan. The footer then counts the rows it holds and claims no total,
    // because those rows answer the read before this one.
    it('keeps the rows of the last read on screen, and counts them alone', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      let settle
      const slow = new Promise((resolve) => { settle = resolve })
      const wrapper = await tableViewer()
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 100 of 205,915 rows')

      loadIcebergRows.mockReturnValueOnce(slow)
      await run(wrapper, "name = 'a'")
      await flushPromises()

      expect(wrapper.findComponent({ name: 'ParquetTable' }).exists()).toBe(true)
      expect(wrapper.vm.rowsStale).toBe(true)
      expect(wrapper.find('.parquet-row-count').text()).toBe('100 rows')
      expect(wrapper.find('.iceberg-loading-veil').exists()).toBe(true)

      settle(tableData({ loadedRows: 42 }))
      await flushPromises()

      expect(wrapper.vm.rowsStale).toBe(false)
      expect(wrapper.find('.iceberg-loading-veil').exists()).toBe(false)
    })

    it('counts the rows of the filter, with the filter the rows were read with', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      countIcebergRows.mockResolvedValue({ count: 412, exact: true })
      const wrapper = await tableViewer()

      await run(wrapper, "name = 'a'")

      expect(countIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ where: '"name" = \'a\'' })
      expect(countIcebergRows.mock.calls.at(-1)[1].where).toBe(loadIcebergRows.mock.calls.at(-1)[1].where)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 100 of 412 rows')
    })

    it('reads a count the engine could not finish as a lower bound', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      countIcebergRows.mockResolvedValue({ count: 205915, exact: false })
      const wrapper = await tableViewer()

      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 100 of 205,915+ rows')
      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('totalExact')).toBe(false)
    })

    it('says that the count is running while it runs', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      countIcebergRows.mockReturnValue(new Promise(() => {}))
      const wrapper = await tableViewer()

      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('counting')).toBe(true)
      expect(wrapper.find('.parquet-counting').exists()).toBe(true)
    })

    it('aborts the count of a query the reader has moved on from', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      const signals = []
      countIcebergRows.mockImplementation((url, options) => {
        signals.push(options.signal)
        return new Promise(() => {})
      })
      const wrapper = viewer()
      await flushPromises()

      await run(wrapper, "name = 'a'")

      expect(signals).toHaveLength(2)
      expect(signals[0].aborted).toBe(true)
      expect(signals[1].aborted).toBe(false)
    })

    // A count that failed is no count, and the footer must not read as one.
    // The fallback is the read's own floor, so it is marked as a floor.
    it('leaves the table alone when the count fails, and claims no exact total', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      countIcebergRows.mockRejectedValue(new Error('count failed'))
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const wrapper = await tableViewer()

      expect(wrapper.find('.iceberg-error').exists()).toBe(false)
      // With no count of its own, the footer falls back to the page read.
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 100 of 205,915+ rows')
      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('totalExact')).toBe(false)
    })

    // Filter B's rows beside filter A's count is the same lie told the other
    // way around, so a new query drops the old count before it asks.
    it('claims no exact total while the count of a new query runs', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      const wrapper = await tableViewer()
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 100 of 205,915 rows')
      countIcebergRows.mockReturnValue(new Promise(() => {}))

      await run(wrapper, "name = 'a'")

      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('totalExact')).toBe(false)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 100 of 205,915+ rows')
    })

    it('aborts the count when the viewer unmounts', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      let signal
      countIcebergRows.mockImplementation((url, options) => {
        signal = options.signal
        return new Promise(() => {})
      })
      const wrapper = viewer()
      await flushPromises()
      wrapper.unmount()

      expect(signal.aborted).toBe(true)
    })
  })

  // A header click is a re-query in that order, because an order over one page
  // is not the order of the table.
  describe('sorting from the table header', () => {
    it('compiles the order into the next read and starts the rows again from the first', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      const wrapper = viewer()
      await flushPromises()
      await scrollToEnd(wrapper)
      expect(loadIcebergRows.mock.calls.at(-1)[1].offset).toBe(PAGE)
      const before = parquetTable(wrapper).props('queryKey')

      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'desc' })
      await flushPromises()

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ orderBy: '"name" DESC', offset: 0 })
      // A new result set, not more of the old one: the table scrolls back up.
      expect(parquetTable(wrapper).props('queryKey')).not.toBe(before)
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE)
    })

    it('hands the order back to the table, and drops it again', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      const wrapper = viewer()
      await flushPromises()
      const table = () => wrapper.findComponent({ name: 'ParquetTable' })

      table().vm.$emit('sort', { column: 'id', dir: 'asc' })
      await flushPromises()
      expect(table().props('sort')).toEqual({ column: 'id', dir: 'asc' })

      table().vm.$emit('sort', null)
      await flushPromises()

      expect(table().props('sort')).toBe(null)
      expect(loadIcebergRows.mock.calls.at(-1)[1].orderBy).toBe('')
    })

    // The map reads the same table for itself, in manifest order and with no
    // ORDER BY, so a feature id is a position in that order. Under a sort the
    // table's row at that position is another row, and marking it would point
    // the reader at the wrong one.
    it('marks no row from the map while a sort is active', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      const wrapper = viewer([icebergAsset()], { hoveredFeature: 1 })
      await flushPromises()
      expect(parquetTable(wrapper).props('hoveredIndex')).toBe(1)

      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()

      expect(parquetTable(wrapper).props('hoveredIndex')).toBe(null)
    })

    it('marks no shape on the map from a row while a sort is active', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      const wrapper = viewer()
      await flushPromises()
      parquetTable(wrapper).vm.$emit('hover-row', 1)
      expect(wrapper.emitted('highlight-feature').at(-1)).toEqual([1])

      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()
      parquetTable(wrapper).vm.$emit('hover-row', 1)

      expect(wrapper.emitted('highlight-feature').at(-1)).toEqual([null])
    })

    it('links the rows again once the order goes', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      const wrapper = viewer([icebergAsset()], { hoveredFeature: 1 })
      await flushPromises()
      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()

      parquetTable(wrapper).vm.$emit('sort', null)
      await flushPromises()

      expect(parquetTable(wrapper).props('hoveredIndex')).toBe(1)
    })

    it('keeps the order when the next page is appended', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      const wrapper = viewer()
      await flushPromises()
      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()

      await scrollToEnd(wrapper)

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ orderBy: '"name" ASC', offset: PAGE })
    })
  })

  describe('the SQL under the table', () => {
    const sqlText = async (wrapper) => {
      await wrapper.find('.query-sql-toggle').trigger('click')
      return wrapper.find('.query-sql-text').text()
    }

    it('is shut until the reader opens it, and then holds the statement', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.find('.query-sql-body').exists()).toBe(false)

      expect(await sqlText(wrapper)).toBe([
        'SELECT "id", "name"',
        `FROM '${URL}'`,
        `LIMIT ${PAGE}`,
      ].join('\n'))
    })

    it('holds the WHERE and the ORDER BY the chips built', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")
      wrapper.findComponent({ name: 'ParquetTable' }).vm.$emit('sort', { column: 'id', dir: 'desc' })
      await flushPromises()

      expect(await sqlText(wrapper)).toBe([
        'SELECT "id", "name"',
        `FROM '${URL}'`,
        'WHERE "name" = \'a\'',
        'ORDER BY "id" DESC',
        `LIMIT ${PAGE}`,
      ].join('\n'))
    })

    it('holds the map view of the default query', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()

      expect(await sqlText(wrapper)).toContain(`WHERE ${VIEW_SQL}`)
    })
  })

  describe('snapshots tab', () => {
    const rows = wrapper => wrapper.findAll('.iceberg-snapshots tbody tr')

    it('has a Data tab and a Snapshots tab, and no Query tab', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.findAll('.tab-stub').map(t => t.attributes('data-title'))).toEqual(['Data', 'Snapshots'])
    })

    it('reads the snapshots from the selected table with an abort signal', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      viewer()
      await flushPromises()

      expect(loadIcebergSnapshots).toHaveBeenCalledWith(URL, { signal: expect.any(AbortSignal) })
    })

    it('lists committed time, snapshot, operation, rows and files', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [snapshot('7301492987444415423', { current: true })],
        currentSnapshotId: '7301492987444415423',
      })
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.findAll('.iceberg-snapshots thead th').map(th => th.text()))
        .toEqual(['Committed', 'Snapshot', 'Operation', 'Rows', 'Files', ''])
      const cells = rows(wrapper)[0].findAll('td')
      expect(cells[0].text()).toBe('2026-10-08 14:54:16Z')
      expect(cells[1].find('code').text()).toBe('7301492987444415423')
      expect(cells[2].text()).toBe('append')
      expect(cells[3].text()).toBe('402,756')
      expect(cells[4].text()).toBe('1')
    })

    it('badges the table-current snapshot and the one the collection names', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [snapshot('3', { current: true }), snapshot('2'), snapshot('1')],
        currentSnapshotId: '3',
      })
      const wrapper = viewer([icebergAsset('iceberg', { 'iceberg:current_snapshot_id': '3' })])
      await flushPromises()

      const badges = rows(wrapper).map(r => r.findAll('.badge-stub').map(b => b.text()))
      expect(badges).toEqual([['table current', 'collection'], [], []])
      expect(wrapper.find('.iceberg-snapshots-note').exists()).toBe(false)
    })

    it('badges each tag of a snapshot and names the tags in the drop-down', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [snapshot('3', { current: true }), snapshot('2', { tags: ['q3-release', 'v1.0'] })],
        currentSnapshotId: '3',
      })
      const wrapper = viewer()
      await flushPromises()

      const badges = rows(wrapper).map(r => r.findAll('.badge-stub').map(b => b.text()))
      expect(badges).toEqual([['table current'], ['q3-release', 'v1.0']])
      expect(rows(wrapper)[1].find('.iceberg-snapshot-tag').attributes('title')).toBe('Iceberg tag: q3-release')
      const options = wrapper.findAll('#iceberg-snapshot-select option').map(o => o.text())
      expect(options[1]).toMatch(/· 2 \(tag q3-release, tag v1\.0\)$/)
    })

    it('flags a collection that names a snapshot other than the current one', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [snapshot('3', { current: true }), snapshot('2')],
        currentSnapshotId: '3',
      })
      const wrapper = viewer([icebergAsset('iceberg', { 'iceberg:current_snapshot_id': '2' })])
      await flushPromises()

      expect(wrapper.find('.iceberg-snapshots-note').text())
        .toBe("The collection names snapshot 2, which is not the table's current snapshot.")
      expect(rows(wrapper)[1].findAll('.badge-stub').map(b => b.text())).toEqual(['collection'])
    })

    it('flags a collection that names a snapshot the table no longer has', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue({ snapshots: [snapshot('3', { current: true })], currentSnapshotId: '3' })
      const wrapper = viewer([icebergAsset('iceberg', { 'iceberg:current_snapshot_id': '99' })])
      await flushPromises()

      expect(wrapper.find('.iceberg-snapshots-note').exists()).toBe(true)
    })

    it('has a Load button on every snapshot', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [snapshot('3', { current: true }), snapshot('2'), snapshot('1')], currentSnapshotId: '3',
      })
      const wrapper = viewer()
      await flushPromises()

      const buttons = wrapper.findAll('.iceberg-snapshots .iceberg-snapshot-query')
      expect(buttons).toHaveLength(3)
      expect(buttons.map(b => b.text())).toEqual(['Load', 'Load', 'Load'])
    })

    it('loads the table at that snapshot and shows the Data tab', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [snapshot('3', { current: true }), snapshot('2'), snapshot('1')], currentSnapshotId: '3',
      })
      const wrapper = viewer()
      await flushPromises()
      wrapper.vm.activeTab = 'iceberg-tab-snapshots'

      await wrapper.findAll('.iceberg-snapshot-query')[2].trigger('click')
      await flushPromises()

      expect(wrapper.vm.activeTab).toBe('iceberg-tab-data')
      expect(wrapper.find('.iceberg-snapshot-select').element.value).toBe('1')
      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', offset: 0 })
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '1', url: URL }])
    })

    it('reads nothing when the snapshot is the one the table shows', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue({ snapshots: [snapshot('3', { current: true }), snapshot('1')], currentSnapshotId: '3' })
      const wrapper = viewer()
      await flushPromises()

      await wrapper.findAll('.iceberg-snapshot-query')[0].trigger('click')
      await flushPromises()

      expect(loadIcebergRows).toHaveBeenCalledTimes(1)
    })

    it('leaves a count cell empty when the writer recorded none', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [snapshot('1', { rows: null, files: null, operation: null })],
        currentSnapshotId: null,
      })
      const wrapper = viewer()
      await flushPromises()

      const cells = rows(wrapper)[0].findAll('td')
      expect([cells[2].text(), cells[3].text(), cells[4].text()]).toEqual(['', '', ''])
    })

    it('says so when the table has no snapshots', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.text()).toContain('This table has no snapshots.')
      expect(wrapper.find('.iceberg-snapshots').exists()).toBe(false)
    })

    it('shows a snapshot failure without losing the data tab, and retries', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({
        snapshots: [snapshot('1')], currentSnapshotId: null,
      })
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.iceberg-snapshots-error').text()).toContain('Failed to load Iceberg data: boom')
      expect(wrapper.findComponent({ name: 'ParquetTable' }).exists()).toBe(true)
      expect(wrapper.find('.iceberg-error').exists()).toBe(false)

      await wrapper.find('.iceberg-snapshots-error button').trigger('click')
      await flushPromises()

      expect(wrapper.find('.iceberg-snapshots-error').exists()).toBe(false)
      expect(rows(wrapper)).toHaveLength(1)
    })

    it('keeps the snapshots when the row read fails', async () => {
      loadIcebergRows.mockRejectedValue(new Error('rows failed'))
      loadIcebergSnapshots.mockResolvedValue({ snapshots: [snapshot('1')], currentSnapshotId: null })
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.iceberg-error').exists()).toBe(true)
      expect(rows(wrapper)).toHaveLength(1)
    })

    it('aborts the snapshot read when the viewer unmounts', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      let signal
      loadIcebergSnapshots.mockImplementation((url, options) => {
        signal = options.signal
        return new Promise(() => {})
      })
      const wrapper = viewer()
      await flushPromises()
      wrapper.unmount()

      expect(signal.aborted).toBe(true)
    })

    it('reloads the snapshots for the asset the reader selects', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const second = { ...icebergAsset('second'), href: 'https://example.com/wh/other/metadata/v2.metadata.json' }
      const wrapper = viewer([icebergAsset('first'), second])
      await flushPromises()

      await wrapper.find('select').setValue('second')
      await flushPromises()

      expect(loadIcebergSnapshots).toHaveBeenCalledTimes(2)
      expect(loadIcebergSnapshots.mock.calls[1][0]).toBe('https://example.com/wh/other/metadata/v2.metadata.json')
    })
  })

  // There is no pager. The table asks for the next page when the reader
  // scrolls to the end of the rows it holds, and that page is appended to them.
  describe('appending rows as the reader scrolls', () => {
    const page = (offset, extra = {}) => tableData({
      offset,
      loadedRows: PAGE,
      totalRows: 205915,
      rows: [[BigInt(offset), 'a']],
      bboxes: [[offset, 0, offset, 1]],
      ...extra,
    })

    it('tells the table there is more to fetch, and counts the rows from the first', async () => {
      loadIcebergRows.mockResolvedValue(page(0))
      const wrapper = viewer()
      await flushPromises()

      expect(parquetTable(wrapper).props()).toMatchObject({
        hasMore: true, fetching: false, loadedRows: PAGE,
      })
      expect(rowInfo(wrapper)).toBe('Rows 1–100 of 205,915')
    })

    it('reads the next page by offset, with the same snapshot and geometry options', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(PAGE))
      const wrapper = viewer([icebergAsset('iceberg', {
        'table:primary_geometry': 'geom', 'iceberg:current_snapshot_id': '42',
      })])
      await flushPromises()

      await scrollToEnd(wrapper)

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
      expect(loadIcebergRows.mock.calls[1][1]).toMatchObject({
        offset: PAGE, geometryColumn: 'geom', snapshotId: '42', maxRows: PAGE, where: '', orderBy: '',
      })
      expect(rowInfo(wrapper)).toBe('Rows 1–200 of 205,915')
    })

    it('puts the appended rows after the ones already shown', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(PAGE, { rows: [[100n, 'z']] }))
      const wrapper = viewer()
      await flushPromises()
      const key = parquetTable(wrapper).props('queryKey')

      await scrollToEnd(wrapper)

      expect(parquetTable(wrapper).props('rows')).toEqual([[0n, 'a'], [100n, 'z']])
      expect(parquetTable(wrapper).props('loadedRows')).toBe(2 * PAGE)
      // More of the same result set, so the table stays where the reader left it.
      expect(parquetTable(wrapper).props('queryKey')).toBe(key)
      // One box per row, in the same order, so a click still finds its own.
      parquetTable(wrapper).vm.$emit('select-row', { origIndex: 1, bbox: null })
      expect(wrapper.emitted('highlight-bbox').at(-1)[0].bbox).toEqual([PAGE, 0, PAGE, 1])
    })

    it('leaves the rows and the map where they are while a page is in flight', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0))
      const wrapper = viewer()
      await flushPromises()
      loadIcebergRows.mockImplementation(() => new Promise(() => {}))

      await scrollToEnd(wrapper)

      // `fetching` keeps the rows on screen; `loading` would blank them.
      expect(parquetTable(wrapper).exists()).toBe(true)
      expect(parquetTable(wrapper).props('fetching')).toBe(true)
      expect(wrapper.find('.iceberg-loading').exists()).toBe(false)
      expect(wrapper.emitted('query-start')).toBeUndefined()
    })

    it('does not ask for a second page while one is in flight', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0))
      const wrapper = viewer()
      await flushPromises()
      loadIcebergRows.mockImplementation(() => new Promise(() => {}))

      await scrollToEnd(wrapper)
      await scrollToEnd(wrapper)

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
    })

    it('stops at the end of a short page', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(PAGE, { loadedRows: 15 }))
      const wrapper = viewer()
      await flushPromises()

      await scrollToEnd(wrapper)

      expect(parquetTable(wrapper).props('hasMore')).toBe(false)
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE + 15)
    })

    it('stops at the table size the summary gives, with no read past the end', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0, { totalRows: 200 }))
        .mockResolvedValueOnce(page(PAGE, { totalRows: 200 }))
      const wrapper = viewer()
      await flushPromises()

      await scrollToEnd(wrapper)
      expect(parquetTable(wrapper).props('hasMore')).toBe(false)

      // The table asks once more all the same: the viewer refuses.
      await scrollToEnd(wrapper)

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
    })

    it('carries on past a full page when the table size is unknown, and shows no total', async () => {
      loadIcebergRows.mockResolvedValue(page(0, { totalKnown: false, totalRows: PAGE }))
      const wrapper = viewer()
      await flushPromises()
      expect(rowInfo(wrapper)).toBe('Rows 1–100')

      await scrollToEnd(wrapper)

      expect(loadIcebergRows.mock.calls.at(-1)[1].offset).toBe(PAGE)
      expect(parquetTable(wrapper).props('hasMore')).toBe(true)
      // The rows seen are all the table can say about its size.
      expect(rowInfo(wrapper)).toBe('Rows 1–200')
    })

    it('asks for nothing more when the whole table arrived in one page', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: 40, totalRows: 40 }))
      const wrapper = viewer()
      await flushPromises()

      expect(parquetTable(wrapper).props('hasMore')).toBe(false)
      expect(rowInfo(wrapper)).toBe('40 rows')
    })

    // The scroll is endless, the table is not. Every row the preview holds
    // costs memory and a cell of its own, so `maxTableRows` is the ceiling the
    // GeoParquet preview already reads, and the Iceberg scroll stops there too.
    const scrollToCap = async (wrapper) => {
      for (let loaded = PAGE; loaded < MAX_ROWS; loaded += PAGE) {
        await scrollToEnd(wrapper)
      }
    }

    it('stops the scroll at the row cap, with no read past it', async () => {
      loadIcebergRows.mockResolvedValue(page(0))
      const wrapper = viewer()
      await flushPromises()

      await scrollToCap(wrapper)

      expect(parquetTable(wrapper).props('loadedRows')).toBe(MAX_ROWS)
      expect(parquetTable(wrapper).props('hasMore')).toBe(false)
      expect(rowInfo(wrapper)).toBe(`Rows 1–${MAX_ROWS.toLocaleString('en')} of 205,915`)

      // The table asks once more all the same: the viewer refuses.
      await scrollToEnd(wrapper)

      expect(loadIcebergRows).toHaveBeenCalledTimes(MAX_ROWS / PAGE)
    })

    it('says in the footer that the cap stopped the rows', async () => {
      loadIcebergRows.mockResolvedValue(page(0))
      const wrapper = await tableViewer()

      await scrollToCap(wrapper)

      expect(wrapper.find('.parquet-budget-note').text())
        .toBe(`the preview stops at ${MAX_ROWS.toLocaleString('en')} rows`)
    })

    it('says nothing about the cap while the rows are under it', async () => {
      loadIcebergRows.mockResolvedValue(page(0))
      const wrapper = await tableViewer()

      await scrollToEnd(wrapper)

      expect(wrapper.find('.parquet-budget-note').exists()).toBe(false)
    })

    // A read the preview cancelled rejects with an AbortError. The reader sees
    // the result of the read that replaced it, so a failure over those good
    // rows would be about nothing they did or can fix.
    it('paints no failure when an appended page comes back aborted', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0))
        .mockRejectedValueOnce(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      const wrapper = viewer()
      await flushPromises()

      await scrollToEnd(wrapper)

      expect(wrapper.find('.chip-error').exists()).toBe(false)
      expect(wrapper.find('.iceberg-error').exists()).toBe(false)
      expect(parquetTable(wrapper).props('fetching')).toBe(false)
      expect(parquetTable(wrapper).props('rows')).toEqual([[0n, 'a']])
    })

    it('drops a page whose result set the reader has moved on from', async () => {
      let release
      loadIcebergRows
        .mockResolvedValueOnce(page(0))
        .mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
        .mockResolvedValue(page(0, { rows: [[7n, 'fresh']] }))
      const wrapper = viewer()
      await flushPromises()
      await scrollToEnd(wrapper)

      // The filter changes while that page is in flight, so the read it belongs
      // to is no longer the read on screen.
      await run(wrapper, "name = 'a'")
      release(page(PAGE, { rows: [[999n, 'stale']] }))
      await flushPromises()

      expect(parquetTable(wrapper).props('rows')).toEqual([[7n, 'fresh']])
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE)
    })

    it('keeps the rows on screen when an appended page fails', async () => {
      loadIcebergRows
        .mockResolvedValueOnce(page(0))
        .mockResolvedValueOnce(page(0, { rows: [[1n, 'kept']] }))
        .mockRejectedValueOnce(new Error('page failed'))
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")

      await scrollToEnd(wrapper)

      expect(parquetTable(wrapper).props('rows')).toEqual([[1n, 'kept']])
      expect(parquetTable(wrapper).props('fetching')).toBe(false)
      // The scroll stops: the next offset is no longer something to trust.
      expect(parquetTable(wrapper).props('hasMore')).toBe(false)
      expect(wrapper.find('.chip-error').text()).toContain('page failed')
      // The map hears about rows that loaded, and the failed page loaded none.
      expect(wrapper.emitted('rows-change')).toHaveLength(2)
    })

    // The reader was reading those rows when the next page failed, so the
    // message goes beside the chips and the table stays where it is. The error
    // box with the Retry button would swap the rows out for itself.
    it('keeps the table up when an appended page fails under no filter', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0))
        .mockRejectedValueOnce(new Error('page failed'))
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()

      await scrollToEnd(wrapper)

      expect(wrapper.find('.iceberg-error').exists()).toBe(false)
      expect(wrapper.find('.chip-error').text()).toContain('page failed')
      expect(parquetTable(wrapper).exists()).toBe(true)
      expect(parquetTable(wrapper).props('rows')).toEqual([[0n, 'a']])
      expect(parquetTable(wrapper).props('hasMore')).toBe(false)
    })

    // A change of the query replaces the rows the failed page would have
    // extended, so the message about it goes with them.
    it('drops the message about a failed page when the query changes', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0))
        .mockRejectedValueOnce(new Error('page failed'))
        .mockResolvedValueOnce(page(0))
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      await scrollToEnd(wrapper)

      await run(wrapper, 'id > 1')

      expect(wrapper.find('.chip-error').exists()).toBe(false)
      expect(loadIcebergRows.mock.calls.map(c => c[1].offset)).toEqual([0, PAGE, 0])
    })

    it('starts the next table from its first rows', async () => {
      loadIcebergRows.mockResolvedValue(page(0))
      const second = { ...icebergAsset('second'), href: 'https://example.com/wh/other/metadata/v2.metadata.json' }
      const wrapper = viewer([icebergAsset('first'), second])
      await flushPromises()
      await scrollToEnd(wrapper)

      await wrapper.find('select').setValue('second')
      await flushPromises()

      const last = loadIcebergRows.mock.calls.at(-1)
      expect(last[0]).toBe('https://example.com/wh/other/metadata/v2.metadata.json')
      expect(last[1].offset).toBe(0)
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE)
    })

    // The map draws the rows the table holds, so it hears about every change to
    // them: the first page, and each page appended to it.
    it('tells the map about the first page and about every page appended to it', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(PAGE, { rows: [[100n, 'z']] }))
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.emitted('rows-change')).toHaveLength(1)
      expect(wrapper.emitted('rows-change')[0][0]).toEqual({
        url: URL,
        where: '',
        snapshotId: '',
        columns: ['id', 'name'],
        rows: [[0n, 'a']],
        bboxes: [[0, 0, 0, 1]],
        loadedRows: PAGE,
        totalRows: 205915,
        totalExact: true,
        done: false,
        // The reader has not panned the map, so these rows may zoom it.
        viewOnly: false,
        geometryColumn: 'geom',
        crs: 'EPSG:4326',
        crsDefinition: null,
      })

      await scrollToEnd(wrapper)

      expect(wrapper.emitted('rows-change')).toHaveLength(2)
      expect(wrapper.emitted('rows-change')[1][0]).toMatchObject({
        rows: [[0n, 'a'], [100n, 'z']],
        bboxes: [[0, 0, 0, 1], [PAGE, 0, PAGE, 1]],
        loadedRows: 2 * PAGE,
        done: false,
      })
    })

    it('tells the map that the result is done once nothing more remains', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(PAGE, { loadedRows: 15 }))
      const wrapper = viewer()
      await flushPromises()

      await scrollToEnd(wrapper)

      expect(wrapper.emitted('rows-change').at(-1)[0]).toMatchObject({ done: true, loadedRows: PAGE + 15 })
    })

    it('leaves the page the map draws alone when a page is appended', async () => {
      loadIcebergRows.mockResolvedValue(page(0))
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.emitted('page-change')).toEqual([[{ offset: 0, where: '', snapshotId: '', url: URL }]])

      await scrollToEnd(wrapper)

      expect(wrapper.emitted('page-change')).toHaveLength(1)
    })
  })

  describe('the chip bar above the table', () => {
    const firstPage = (extra = {}) => tableData({ loadedRows: PAGE, totalRows: 205915, ...extra })

    it('is always there, above the table in the Data tab', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.findComponent({ name: 'ConditionChips' }).exists()).toBe(true)
      const pane = wrapper.find('.tab-stub[data-title="Data"]').element
      const order = [...pane.querySelectorAll('.iceberg-toolbar, .iceberg-chips, .table-stub')]
        .map(el => el.className.split(' ')[0])
      expect(order).toEqual(['iceberg-toolbar', 'iceberg-chips', 'table-stub'])
    })

    it('has no Run button, no Clear button and no query toggle', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.query-run').exists()).toBe(false)
      expect(wrapper.find('.query-clear').exists()).toBe(false)
      expect(wrapper.find('.iceberg-query-toggle').exists()).toBe(false)
    })

    it('offers the columns of the table, a lon/lat geometry among them', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.findComponent({ name: 'ConditionChips' }).props('columns')).toEqual([
        { name: 'geom', type: 'geometry', kind: 'geometry' },
        { name: 'id', type: 'long', kind: 'number' },
        { name: 'name', type: 'string', kind: 'text' },
      ])
    })

    it('lets the reader draw an area only when there is a map and a geometry column', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const chips = wrapper => wrapper.findComponent({ name: 'ConditionChips' })

      const withMap = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()
      expect(chips(withMap).props('canDrawArea')).toBe(true)

      const withoutMap = viewer([geomAsset()])
      await flushPromises()
      expect(chips(withoutMap).props('canDrawArea')).toBe(false)
    })

    it('passes the reader\'s wish to draw an area straight to the page', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()

      wrapper.findComponent({ name: 'ConditionChips' }).vm.$emit('draw-area')

      expect(wrapper.emitted('draw-area')).toHaveLength(1)
    })

    it('does not run a number condition that is not a number', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()

      wrapper.vm.conditions = [{ id: 1, kind: 'attribute', enabled: true, column: 'id', valueKind: 'number', op: 'gt', value: 'abc' }]
      await flushPromises()

      expect(wrapper.find('.chip-error').text()).toBe('Condition 1 needs a number.')
      expect(loadIcebergRows).toHaveBeenCalledTimes(1)
    })

    it('offers the columns of the snapshot the table shows', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [
          snapshot('2', { current: true, fields: [{ name: 'id', type: 'long' }, { name: 'added', type: 'string' }] }),
          snapshot('1', { fields: [{ name: 'id', type: 'long' }, { name: 'dropped', type: 'double' }] }),
        ],
        currentSnapshotId: '2',
      })
      const wrapper = viewer()
      await flushPromises()
      const names = () => wrapper.findComponent({ name: 'ConditionChips' }).props('columns').map(c => c.name)
      expect(names()).toEqual(['id', 'added'])

      await wrapper.find('.iceberg-snapshot-select').setValue('1')
      await flushPromises()

      expect(names()).toEqual(['id', 'dropped'])
    })

    it('re-reads from the first page as soon as a condition changes', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()

      await run(wrapper, "  name = 'a'  ")

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
      expect(loadIcebergRows.mock.calls[1][1]).toMatchObject({ where: '"name" = \'a\'', offset: 0 })
    })

    it('tells the map which rows to draw, the page and the condition', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(firstPage({ totalKnown: false, totalRows: 3 }))
      const wrapper = viewer()
      await flushPromises()

      await run(wrapper, "name = 'a'")

      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '"name" = \'a\'', snapshotId: '', url: URL }])
    })

    it('keeps the filter on the pages appended after it', async () => {
      loadIcebergRows.mockResolvedValue(firstPage({ totalKnown: false }))
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")

      await scrollToEnd(wrapper)

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ where: '"name" = \'a\'', offset: PAGE })
    })

    it('starts the rows again from the first when the condition changes', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      await scrollToEnd(wrapper)
      expect(parquetTable(wrapper).props('loadedRows')).toBe(2 * PAGE)
      const before = parquetTable(wrapper).props('queryKey')

      await run(wrapper, "name = 'b'")

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ where: '"name" = \'b\'', offset: 0 })
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE)
      // The key changes, which is what scrolls the table back to the top.
      expect(parquetTable(wrapper).props('queryKey')).not.toBe(before)
    })

    it('shows an invalid query\'s message under the chips and keeps the map where it was', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage()).mockRejectedValueOnce(new Error('Prepared source schema does not contain column "nosuch"'))
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()

      await run(wrapper, 'nosuch = 1')

      expect(wrapper.find('.chip-error').text()).toContain('does not contain column "nosuch"')
      expect(wrapper.find('.iceberg-error').exists()).toBe(false)
      // The map was told about page one only. The failed query did not move it.
      expect(wrapper.emitted('page-change')).toHaveLength(1)
    })

    it('hides the query error once a query runs', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage()).mockRejectedValueOnce(new Error('bad')).mockResolvedValueOnce(firstPage())
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, 'bad')

      await run(wrapper, 'id > 1')

      expect(wrapper.find('.chip-error').exists()).toBe(false)
    })

    it('reads the whole table again when the conditions go', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")

      await run(wrapper, '   ')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ where: '', offset: 0 })
      expect(wrapper.vm.conditions).toEqual([])
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '', url: URL }])
    })

    it('leaves a chip the reader switched off out of the query', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")

      wrapper.vm.conditions = conditionsFor("name = 'a'").map(c => ({ ...c, enabled: false }))
      await flushPromises()

      expect(loadIcebergRows.mock.calls.at(-1)[1].where).toBe('')
    })

    it('treats an empty condition as no filter', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()

      await run(wrapper, '   ')

      expect(loadIcebergRows.mock.calls[1][1].where).toBe('')
    })

    it('says it loads rows before a query', async () => {
      loadIcebergRows.mockReturnValueOnce(new Promise(() => {}))
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.find('.iceberg-loading .ms-2').text()).toBe('Loading rows...')
    })

    it('says that a query runs while it loads', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage())
      const wrapper = viewer()
      await flushPromises()
      loadIcebergRows.mockImplementation(() => new Promise(() => {}))

      await run(wrapper, 'id > 1')

      expect(wrapper.find('.iceberg-loading .ms-2').text()).toBe('Running query...')
    })

    it('supersedes a query that is still loading', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage())
      const wrapper = viewer()
      await flushPromises()
      const signals = []
      loadIcebergRows.mockImplementation((url, options) => {
        signals.push(options.signal)
        return new Promise(() => {})
      })

      await run(wrapper, 'id > 1')
      await run(wrapper, 'id > 2')

      expect(signals[0].aborted).toBe(true)
      expect(loadIcebergRows.mock.calls.at(-1)[1].where).toBe('"id" > 2')
    })

    it('starts the next table with no filter and no conditions', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const second = { ...icebergAsset('second'), href: 'https://example.com/wh/other/metadata/v2.metadata.json' }
      const wrapper = viewer([icebergAsset('first'), second])
      await flushPromises()
      await run(wrapper, "name = 'a'")

      await wrapper.find('select').setValue('second')
      await flushPromises()

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ where: '', offset: 0 })
      expect(wrapper.vm.conditions).toEqual([])
    })
  })

  describe('snapshot drop-down above the table', () => {
    const snap = (id, ms, extra = {}) => snapshot(id, { timestamp: new Date(ms), ...extra })
    const threeSnapshots = () => ({
      snapshots: [
        snap('3', Date.UTC(2026, 9, 8, 14, 54, 16), { current: true }),
        snap('2', Date.UTC(2026, 9, 7, 9, 0, 0)),
        snap('1', Date.UTC(2026, 9, 6, 8, 30, 5)),
      ],
      currentSnapshotId: '3',
    })
    const firstPage = (extra = {}) => tableData({ loadedRows: PAGE, totalRows: 205915, ...extra })
    const select = wrapper => wrapper.find('.iceberg-snapshot-select')
    const optionTexts = wrapper => select(wrapper).findAll('option').map(o => o.text())
    const pick = async (wrapper, snapshotId) => {
      await select(wrapper).setValue(snapshotId)
      await flushPromises()
    }

    it('has a label and lists every snapshot, newest first', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.iceberg-toolbar label').text()).toBe('Snapshot')
      expect(optionTexts(wrapper)).toEqual([
        '2026-10-08 14:54:16Z · 3 (table current)',
        '2026-10-07 09:00:00Z · 2',
        '2026-10-06 08:30:05Z · 1',
      ])
    })

    it('starts on the table\'s current snapshot', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()

      expect(select(wrapper).element.value).toBe('3')
    })

    it('starts on the snapshot the collection names, and tags it', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer([icebergAsset('iceberg', { 'iceberg:current_snapshot_id': '2' })])
      await flushPromises()

      expect(select(wrapper).element.value).toBe('2')
      expect(optionTexts(wrapper)[1]).toBe('2026-10-07 09:00:00Z · 2 (collection)')
    })

    it('tags a snapshot that is both the table\'s current one and the collection\'s', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer([icebergAsset('iceberg', { 'iceberg:current_snapshot_id': '3' })])
      await flushPromises()

      expect(optionTexts(wrapper)[0]).toBe('2026-10-08 14:54:16Z · 3 (table current, collection)')
    })

    it('falls back to the current snapshot when the collection names one the table lacks', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer([icebergAsset('iceberg', { 'iceberg:current_snapshot_id': '99' })])
      await flushPromises()

      expect(select(wrapper).element.value).toBe('3')
    })

    it('is disabled until the snapshots are known, and when there are none', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      let release
      loadIcebergSnapshots.mockReturnValue(new Promise(resolve => { release = resolve }))
      const wrapper = viewer()
      await flushPromises()
      expect(select(wrapper).attributes('disabled')).toBeDefined()

      release({ snapshots: [], currentSnapshotId: null })
      await flushPromises()
      expect(select(wrapper).attributes('disabled')).toBeDefined()
      expect(optionTexts(wrapper)).toEqual([])
    })

    it('loads the table at the chosen snapshot at once, and tells the map to draw it', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()

      await pick(wrapper, '1')

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', offset: 0, where: '' })
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '1', url: URL }])
    })

    it('keeps the filter when the snapshot changes', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")

      await pick(wrapper, '2')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '2', where: '"name" = \'a\'' })
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '"name" = \'a\'', snapshotId: '2', url: URL }])
    })

    it('removes the conditions on a column the chosen snapshot does not have, and says so', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [
          snap('2', Date.UTC(2026, 9, 8), { current: true, fields: [{ name: 'id', type: 'long' }, { name: 'name', type: 'string' }] }),
          snap('1', Date.UTC(2026, 9, 7), { fields: [{ name: 'id', type: 'long' }] }),
        ],
        currentSnapshotId: '2',
      })
      const wrapper = viewer()
      await flushPromises()
      wrapper.vm.conditions = [
        { id: 1, kind: 'attribute', enabled: true, column: 'id', valueKind: 'number', op: 'gt', value: '1' },
        { id: 2, kind: 'attribute', enabled: true, column: 'name', valueKind: 'text', op: 'eq', value: 'a' },
      ]
      await flushPromises()
      expect(wrapper.findAll('.chip-item .chip-remove')).toHaveLength(2)

      await pick(wrapper, '1')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', where: '"id" > 1' })
      expect(wrapper.vm.conditions.map(c => c.column)).toEqual(['id'])
      expect(wrapper.findAll('.chip-item .chip-remove')).toHaveLength(1)
      expect(wrapper.find('.iceberg-dropped-note').text()).toContain('no column for 1 condition')

      await run(wrapper, 'id > 2')
      expect(wrapper.find('.iceberg-dropped-note').exists()).toBe(false)
    })

    it('warns that it cannot filter a geometry column that declares an srid CRS', async () => {
      // The browser reads the EPSG spelling only. The note must name the column
      // and the spelling to ask the publisher for.
      loadIcebergRows.mockResolvedValue(firstPage({
        fields: [{ name: 'geom', type: 'geometry(srid:4326)' }, { name: 'id', type: 'long' }],
      }))
      loadIcebergSnapshots.mockResolvedValue({ snapshots: [], currentSnapshotId: null })
      const wrapper = viewer()
      await flushPromises()

      const note = wrapper.findAll('.iceberg-dropped-note').map(n => n.text()).join(' ')
      expect(note).toContain('geom')
      expect(note).toContain('SRID:4326')
      // The bar offers the other column and not the geometry one.
      expect(wrapper.findComponent({ name: 'ConditionChips' }).props('columns').map(c => c.name))
        .toEqual(['id'])
    })

    it('shows no srid warning when the geometry column uses the EPSG spelling', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue({ snapshots: [], currentSnapshotId: null })
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.iceberg-dropped-note').exists()).toBe(false)
    })

    it('keeps every condition when the chosen snapshot has the columns', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [
          snap('2', Date.UTC(2026, 9, 8), { current: true, fields: [{ name: 'name', type: 'string' }] }),
          snap('1', Date.UTC(2026, 9, 7), { fields: [{ name: 'name', type: 'string' }] }),
        ],
        currentSnapshotId: '2',
      })
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")

      await pick(wrapper, '1')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', where: '"name" = \'a\'' })
      expect(wrapper.find('.iceberg-dropped-note').exists()).toBe(false)
    })

    it('runs the filter at the snapshot the table shows', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()
      await pick(wrapper, '1')

      await run(wrapper, 'id > 1')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', where: '"id" > 1' })
    })

    it('leaves the default snapshot to the loader, so the collection\'s pin still applies', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer([icebergAsset('iceberg', { 'iceberg:current_snapshot_id': '2' })])
      await flushPromises()

      await run(wrapper, 'id > 1')

      expect(loadIcebergRows.mock.calls.at(-1)[1].snapshotId).toBe('2')
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '"id" > 1', snapshotId: '', url: URL }])
    })

    it('stores the default snapshot as empty when the reader picks it again', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()
      await pick(wrapper, '1')

      await pick(wrapper, '3')

      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '', url: URL }])
    })

    it('keeps the snapshot on the pages appended after it', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()
      await pick(wrapper, '1')

      await scrollToEnd(wrapper)

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', offset: PAGE })
    })

    it('counts the rows against the snapshot\'s own size, and starts them again', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(firstPage({ totalRows: 4000 }))
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()
      const before = parquetTable(wrapper).props('queryKey')

      await pick(wrapper, '1')

      expect(rowInfo(wrapper)).toBe('Rows 1–100 of 4,000')
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE)
      expect(parquetTable(wrapper).props('queryKey')).not.toBe(before)
    })

    it('keeps the snapshot when the filter is cleared', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()
      await pick(wrapper, '1')
      await run(wrapper, "name = 'a'")

      await run(wrapper, '   ')

      expect(select(wrapper).element.value).toBe('1')
      expect(wrapper.vm.conditions).toEqual([])
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '1', url: URL }])
    })

    it('starts the next table on its own default snapshot', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValueOnce(threeSnapshots()).mockResolvedValueOnce({
        snapshots: [snap('9', Date.UTC(2026, 10, 1), { current: true })], currentSnapshotId: '9',
      })
      const second = { ...icebergAsset('second'), href: 'https://example.com/wh/other/metadata/v2.metadata.json' }
      const wrapper = viewer([icebergAsset('first'), second])
      await flushPromises()
      await pick(wrapper, '1')

      await wrapper.find('select:not(.iceberg-snapshot-select)').setValue('second')
      await flushPromises()

      expect(select(wrapper).element.value).toBe('9')
      expect(loadIcebergRows.mock.calls.at(-1)[1].snapshotId).toBeUndefined()
    })

    it('shows a failed snapshot read above the table with a Retry, and keeps the map where it was', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage()).mockRejectedValueOnce(new Error('snapshot gone'))
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()

      await pick(wrapper, '1')

      expect(wrapper.find('.iceberg-error').text()).toContain('snapshot gone')
      expect(wrapper.emitted('page-change')).toHaveLength(1)
      expect(wrapper.emitted('query-failed')).toHaveLength(1)
    })
  })

  // These mount the real tab group, not the stub the tests above use. A stub
  // cannot tell a tab id from a number, and the real group can.
  describe('with the real tab group', () => {
    const realViewer = (assets = [icebergAsset()]) => mount(IcebergViewer, {
      attachTo: document.body,
      props: { assets },
      global: {
        plugins: [i18n()],
        stubs: {
          BCollapse: { template: '<div><slot /></div>' },
          ParquetTable: { name: 'ParquetTable', template: '<div class="table-stub" />' },
        },
      },
    })
    const shownPane = wrapper => wrapper.findAll('.tab-pane').find(pane => pane.classes().includes('active'))
    const threeSnapshots = () => ({
      snapshots: [snapshot('3', { current: true }), snapshot('2'), snapshot('1')], currentSnapshotId: '3',
    })

    it('shows the Data tab first', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = realViewer()
      await flushPromises()

      expect(shownPane(wrapper).attributes('id')).toBe('iceberg-tab-data')
      wrapper.unmount()
    })

    it('shows the Data tab when a snapshot\'s Load button is clicked', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = realViewer()
      await flushPromises()
      wrapper.vm.activeTab = 'iceberg-tab-snapshots'
      await flushPromises()
      expect(shownPane(wrapper).attributes('id')).toBe('iceberg-tab-snapshots')

      await wrapper.findAll('.iceberg-snapshot-query')[2].trigger('click')
      await flushPromises()

      expect(shownPane(wrapper).attributes('id')).toBe('iceberg-tab-data')
      expect(wrapper.find('.iceberg-snapshot-select').element.value).toBe('1')
      wrapper.unmount()
    })
  })

  describe('the Show on map box', () => {
    const tiles = { getKey: () => 'tiles', href: 'https://example.com/a.pmtiles', type: 'application/vnd.pmtiles' }

    it('closes the toolbar when the collection has tiles', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset(), tiles])
      await flushPromises()

      const toolbar = wrapper.find('.iceberg-toolbar').element
      expect(toolbar.lastElementChild.classList.contains('show-on-map')).toBe(true)
      expect(toolbar.lastElementChild.previousElementSibling.classList.contains('iceberg-snapshot-select')).toBe(true)
      expect(wrapper.find('.show-on-map input').element.checked).toBe(false)
      expect(wrapper.find('.show-on-map-state').text()).toBe('(Currently showing PMTiles)')
    })

    it('does not show without tiles', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.show-on-map').exists()).toBe(false)
    })

    it('sends a change of the box to the page', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset(), tiles])
      await flushPromises()

      await wrapper.find('.show-on-map input').setValue(true)

      expect(wrapper.emitted('update:showOnMap')).toEqual([[true]])
    })

    it('publishes the loaded rows when the reader sets the box here', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset(), tiles])
      await flushPromises()
      const before = wrapper.emitted('rows-change').length

      await wrapper.find('.show-on-map input').setValue(true)
      await wrapper.setProps({ showOnMap: true })

      expect(wrapper.emitted('rows-change')).toHaveLength(before + 1)
    })

    // One box serves both previews of a page, so it flips for this one when the
    // reader sets it in the other. Publishing then draws this preview's default
    // rows, which the reader never asked for and is not even looking at.
    it('publishes nothing when the box flips for the other preview', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset(), tiles])
      await flushPromises()
      const before = wrapper.emitted('rows-change').length

      await wrapper.setProps({ showOnMap: true })

      expect(wrapper.emitted('rows-change')).toHaveLength(before)
    })

    // Setting the box here answers for that flip and no later one. The reader
    // who sets it off here and on again in the other preview is in that one.
    it('publishes nothing for a later flip it did not ask for', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset(), tiles])
      await flushPromises()
      await wrapper.find('.show-on-map input').setValue(true)
      await wrapper.setProps({ showOnMap: true })
      const before = wrapper.emitted('rows-change').length

      await wrapper.setProps({ showOnMap: false })
      await wrapper.setProps({ showOnMap: true })

      expect(wrapper.emitted('rows-change')).toHaveLength(before)
    })

    it('publishes nothing when the box flips while the preview is folded', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset(), tiles])
      await flushPromises()
      await wrapper.find('.show-on-map input').setValue(true)
      const before = wrapper.emitted('rows-change').length

      await wrapper.find('.drawer-fold').trigger('click')
      await wrapper.setProps({ showOnMap: true })

      expect(wrapper.emitted('rows-change')).toHaveLength(before)
    })
  })

  describe('snapshots and the map', () => {
    const two = () => ({
      snapshots: [snapshot('2', { current: true }), snapshot('1')],
      currentSnapshotId: '2',
    })

    it('reads the table at another snapshot, with no query', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue(two())
      const wrapper = viewer()
      await flushPromises()

      wrapper.vm.selectSnapshot('1')
      await flushPromises()

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', where: '', offset: 0 })
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '1', url: URL }])
    })

    it('leaves the default snapshot to the loader when the reader picks it again', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue(two())
      const wrapper = viewer()
      await flushPromises()
      wrapper.vm.selectSnapshot('1')
      await flushPromises()

      wrapper.vm.selectSnapshot('2')
      await flushPromises()

      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '', url: URL }])
    })

    it('names the table it reads, so the map draws the same one', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const second = { ...icebergAsset('second'), href: 'https://example.com/wh/other/metadata/v2.metadata.json' }
      const wrapper = viewer([icebergAsset('first'), second])
      await flushPromises()

      await wrapper.find('select').setValue('second')
      await flushPromises()

      expect(wrapper.emitted('page-change').at(-1)[0].url).toBe(second.href)
    })

    it('ignores a snapshot the table does not have', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue(two())
      const wrapper = viewer()
      await flushPromises()

      wrapper.vm.selectSnapshot('99')
      await flushPromises()

      expect(loadIcebergRows).toHaveBeenCalledTimes(1)
    })
  })

  describe('clearing the map while a query runs', () => {
    const two = () => ({
      snapshots: [snapshot('2', { current: true }), snapshot('1')],
      currentSnapshotId: '2',
    })

    it('tells the map to clear when a query runs, before the rows come back', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()
      loadIcebergRows.mockImplementation(() => new Promise(() => {}))

      await setConditions(wrapper, 'id > 1')

      expect(wrapper.emitted('query-start')).toHaveLength(1)
      expect(wrapper.emitted('page-change')).toHaveLength(1)
    })

    it('tells the map to clear when the map picks a snapshot', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue(two())
      const wrapper = viewer()
      await flushPromises()

      wrapper.vm.selectSnapshot('1')
      await flushPromises()

      expect(wrapper.emitted('query-start')).toHaveLength(1)
    })

    it('does not clear the map to append a page, or when a query is invalid', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: PAGE }))
      const wrapper = viewer()
      await flushPromises()
      await scrollToEnd(wrapper)

      wrapper.vm.conditions = [{ id: 1, kind: 'attribute', enabled: true, column: 'id', valueKind: 'number', op: 'gt', value: 'abc' }]
      await flushPromises()

      expect(wrapper.emitted('query-start')).toBeUndefined()
    })

    it('tells the map to restore itself when the query fails, and only once', async () => {
      loadIcebergRows.mockResolvedValueOnce(tableData()).mockRejectedValueOnce(new Error('bad'))
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()

      await run(wrapper, 'id > 1')

      expect(wrapper.emitted('query-failed')).toHaveLength(1)
      expect(wrapper.emitted('page-change')).toHaveLength(1)
    })
  })

  describe('metadata link of a snapshot', () => {
    it('offers a copy button with the metadata URL of each snapshot', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [
          snapshot('3', { current: true, metadataUrl: URL, metadataExact: true }),
          snapshot('1', { metadataUrl: URL, metadataExact: false }),
          snapshot('0'),
        ],
        currentSnapshotId: '3',
      })
      const wrapper = viewer()
      await flushPromises()

      // One per snapshot that names a metadata file, plus the one the SQL
      // disclosure offers for the statement itself.
      const buttons = wrapper.findAllComponents({ name: 'CopyButton' })
        .filter(b => b.props('copyText') === URL)
      expect(buttons).toHaveLength(2)
      expect(buttons[1].props('buttonProps').title).toContain('snapshot 1')
    })
  })
})
