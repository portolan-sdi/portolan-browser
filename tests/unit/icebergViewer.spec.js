import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import IcebergViewer from '../../src/components/IcebergViewer.vue'
import en from '../../src/locales/en/texts.json'
import { loadIcebergRows, loadIcebergSnapshots } from '../../src/utils/iceberg'

vi.mock('../../src/utils/iceberg', () => ({ loadIcebergRows: vi.fn(), loadIcebergSnapshots: vi.fn() }))

const URL = 'https://example.com/wh/tbl/metadata/v1.metadata.json'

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

const viewer = (assets = [icebergAsset()]) => mount(IcebergViewer, {
  props: { assets },
  global: {
    plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })],
    stubs: {
      BCollapse: { template: '<div><slot /></div>' },
      BBadge: { template: '<span class="badge-stub"><slot /></span>' },
      // Tabs render every pane, so a test can read the one it is not on.
      BTabs: { template: '<div><slot /></div>' },
      BTab: { props: ['title'], template: '<div class="tab-stub" :data-title="title"><slot /></div>' },
      ParquetTable: {
        name: 'ParquetTable',
        props: ['columns', 'rows', 'totalRows', 'loadedRows', 'geometryColumn'],
        template: '<div class="table-stub" />',
      },
    },
  },
})


// The query builder holds conditions, so a test names the one it wants by the
// text of the old SQL box and gets the same condition as a builder row.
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
const setConditions = async (wrapper, text) => {
  wrapper.vm.conditions = (QUERIES[text] ?? []).map(([column, kind, op, value]) => ({ id: column, column, kind, op, value }))
  await nextTick()
}

// The query builder shows when the reader opens it with the button above the table.
const openQuery = async (wrapper) => {
  if (!wrapper.find('.iceberg-query').exists()) {await wrapper.find('.iceberg-query-toggle').trigger('click')}
}

const snapshot = (id, extra = {}) => ({
  id, timestamp: new Date('2026-10-08T14:54:16.789Z'), operation: 'append', rows: 402756, files: 1, current: false, ...extra,
})

beforeEach(() => {
  loadIcebergSnapshots.mockResolvedValue({ snapshots: [], currentSnapshotId: null })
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

  it('loads the table by its metadata URL with the declared geometry and snapshot', async () => {
    loadIcebergRows.mockResolvedValue(tableData())
    viewer([icebergAsset('iceberg', {
      'table:primary_geometry': 'geom',
      'iceberg:current_snapshot_id': '42',
    })])
    await flushPromises()

    expect(loadIcebergRows).toHaveBeenCalledWith(URL, expect.objectContaining({
      geometryColumn: 'geom',
      snapshotId: '42',
      signal: expect.any(AbortSignal),
    }))
  })

  it('shows the rows in the table and counts them against the table size', async () => {
    // A full page: the table holds more rows than the page shows.
    loadIcebergRows.mockResolvedValue(tableData({ loadedRows: 1000 }))
    const wrapper = viewer()
    await flushPromises()

    const table = wrapper.findComponent({ name: 'ParquetTable' })
    // The table counts the rows on its page. The header counts against the table.
    expect(table.props()).toMatchObject({
      columns: ['id', 'name'],
      totalRows: 1000,
      loadedRows: 1000,
      geometryColumn: 'geom',
    })
    expect(wrapper.find('.iceberg-meta-info').text()).toBe('Rows 1–1,000 of 205,915')
  })

  it('omits the outstanding count when the table fits in the preview', async () => {
    loadIcebergRows.mockResolvedValue(tableData({ loadedRows: 2, totalRows: 2 }))
    const wrapper = viewer()
    await flushPromises()

    expect(wrapper.find('.iceberg-meta-info').text()).toBe('2 rows')
    expect(wrapper.find('.iceberg-pager').exists()).toBe(false)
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

  describe('paging through the table', () => {
    const page = (offset, extra = {}) => tableData({
      offset, loadedRows: 1000, totalRows: 205915, rows: [[BigInt(offset), 'a']], bboxes: [null], ...extra,
    })
    const button = (wrapper, name) => wrapper.find(`.iceberg-${name}`)

    it('offers the next 1,000 rows and no previous page on page one', async () => {
      loadIcebergRows.mockResolvedValue(page(0))
      const wrapper = viewer()
      await flushPromises()

      expect(button(wrapper, 'next').text()).toBe('Next 1,000 rows')
      expect(button(wrapper, 'next').attributes('disabled')).toBeUndefined()
      expect(button(wrapper, 'previous').text()).toBe('Previous 1,000 rows')
      expect(button(wrapper, 'previous').attributes('disabled')).toBeDefined()
      expect(wrapper.find('.iceberg-pager-info').text()).toBe('Rows 1–1,000 of 205,915')
    })

    it('loads the next page by offset, with the same snapshot and geometry options', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(1000))
      const wrapper = viewer([icebergAsset('iceberg', {
        'table:primary_geometry': 'geom', 'iceberg:current_snapshot_id': '42',
      })])
      await flushPromises()

      await button(wrapper, 'next').trigger('click')
      await flushPromises()

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
      expect(loadIcebergRows.mock.calls[1][1]).toMatchObject({
        offset: 1000, geometryColumn: 'geom', snapshotId: '42',
      })
      expect(wrapper.find('.iceberg-pager-info').text()).toBe('Rows 1,001–2,000 of 205,915')
      expect(wrapper.find('.iceberg-meta-info').text()).toBe('Rows 1,001–2,000 of 205,915')
    })

    it('tells the map which page the table shows, once the rows are loaded', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(1000)).mockResolvedValueOnce(page(0))
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.emitted('page-change')).toEqual([[{ offset: 0, where: '', snapshotId: '', url: URL }]])

      await button(wrapper, 'next').trigger('click')
      await flushPromises()
      await button(wrapper, 'previous').trigger('click')
      await flushPromises()

      expect(wrapper.emitted('page-change')).toEqual([
        [{ offset: 0, where: '', snapshotId: '', url: URL }], [{ offset: 1000, where: '', snapshotId: '', url: URL }], [{ offset: 0, where: '', snapshotId: '', url: URL }],
      ])
    })

    it('does not move the map to a page that failed to load', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockRejectedValueOnce(new Error('page failed'))
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      await button(wrapper, 'next').trigger('click')
      await flushPromises()

      expect(wrapper.emitted('page-change')).toEqual([[{ offset: 0, where: '', snapshotId: '', url: URL }]])
    })

    it('goes back a page', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(1000)).mockResolvedValueOnce(page(0))
      const wrapper = viewer()
      await flushPromises()
      await button(wrapper, 'next').trigger('click')
      await flushPromises()

      await button(wrapper, 'previous').trigger('click')
      await flushPromises()

      expect(loadIcebergRows.mock.calls.map(c => c[1].offset)).toEqual([0, 1000, 0])
    })

    it('shows the rows of the new page in the table', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(1000, { rows: [[1000n, 'z']] }))
      const wrapper = viewer()
      await flushPromises()
      await button(wrapper, 'next').trigger('click')
      await flushPromises()

      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('rows')).toEqual([[1000n, 'z']])
    })

    it('stops offering next on the last page, a short page', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(205000, { loadedRows: 915 }))
      const wrapper = viewer()
      await flushPromises()
      await button(wrapper, 'next').trigger('click')
      await flushPromises()

      expect(button(wrapper, 'next').attributes('disabled')).toBeDefined()
      expect(button(wrapper, 'previous').attributes('disabled')).toBeUndefined()
      expect(wrapper.find('.iceberg-pager-info').text()).toBe('Rows 205,001–205,915 of 205,915')
    })

    it('stops at the table size when a full page ends exactly on it', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0, { totalRows: 2000 }))
        .mockResolvedValueOnce(page(1000, { totalRows: 2000 }))
      const wrapper = viewer()
      await flushPromises()
      await button(wrapper, 'next').trigger('click')
      await flushPromises()

      expect(button(wrapper, 'next').attributes('disabled')).toBeDefined()
    })

    it('offers next after a full page when the table size is unknown, and shows no total', async () => {
      loadIcebergRows.mockResolvedValue(page(0, { totalKnown: false, totalRows: 1000 }))
      const wrapper = viewer()
      await flushPromises()

      expect(button(wrapper, 'next').attributes('disabled')).toBeUndefined()
      expect(wrapper.find('.iceberg-pager-info').text()).toBe('Rows 1–1,000')
    })

    it('shows no pager for a table that fits on one page', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: 40, totalRows: 40 }))
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.iceberg-pager').exists()).toBe(false)
    })

    it('keeps the pager when a page fails, so the reader can go back', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockRejectedValueOnce(new Error('page failed'))
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      await button(wrapper, 'next').trigger('click')
      await flushPromises()

      expect(wrapper.find('.iceberg-error').text()).toContain('page failed')
      expect(button(wrapper, 'previous').attributes('disabled')).toBeUndefined()
    })

    it('retries the page that failed, not page one', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0)).mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce(page(1000))
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      await button(wrapper, 'next').trigger('click')
      await flushPromises()

      await wrapper.find('.iceberg-error button').trigger('click')
      await flushPromises()

      expect(loadIcebergRows.mock.calls.map(c => c[1].offset)).toEqual([0, 1000, 1000])
    })

    it('starts the next table on its first page', async () => {
      loadIcebergRows.mockResolvedValue(page(0))
      const second = { ...icebergAsset('second'), href: 'https://example.com/wh/other/metadata/v2.metadata.json' }
      const wrapper = viewer([icebergAsset('first'), second])
      await flushPromises()
      await button(wrapper, 'next').trigger('click')
      await flushPromises()

      await wrapper.find('select').setValue('second')
      await flushPromises()

      const last = loadIcebergRows.mock.calls.at(-1)
      expect(last[0]).toBe('https://example.com/wh/other/metadata/v2.metadata.json')
      expect(last[1].offset).toBe(0)
    })

    it('does not page while a page is loading', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0))
      const wrapper = viewer()
      await flushPromises()
      loadIcebergRows.mockImplementation(() => new Promise(() => {}))

      await button(wrapper, 'next').trigger('click')
      await flushPromises()
      await button(wrapper, 'next').trigger('click')
      await flushPromises()

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
    })
  })

  describe('query builder above the table', () => {
    const run = async (wrapper, text) => {
      await openQuery(wrapper)
      await setConditions(wrapper, text)
      await wrapper.find('.query-run').trigger('click')
      await flushPromises()
    }
    const firstPage = (extra = {}) => tableData({ loadedRows: 1000, totalRows: 205915, ...extra })

    it('is closed until the reader clicks the query button next to the snapshot drop-down', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()
      const toggle = wrapper.find('.iceberg-toolbar .iceberg-query-toggle')
      expect(wrapper.find('.iceberg-toolbar .iceberg-snapshot-select').exists()).toBe(true)
      expect(toggle.attributes('aria-expanded')).toBe('false')
      expect(wrapper.findComponent({ name: 'QueryBuilder' }).exists()).toBe(false)

      await toggle.trigger('click')
      expect(toggle.attributes('aria-expanded')).toBe('true')
      expect(wrapper.findComponent({ name: 'QueryBuilder' }).exists()).toBe(true)

      await toggle.trigger('click')
      expect(wrapper.findComponent({ name: 'QueryBuilder' }).exists()).toBe(false)
    })

    it('sits above the table in the Data tab', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()
      await openQuery(wrapper)

      const pane = wrapper.find('.tab-stub[data-title="Data"]').element
      const order = [...pane.querySelectorAll('.iceberg-toolbar, .iceberg-query, .table-stub')].map(el => el.className.split(' ')[0])
      expect(order).toEqual(['iceberg-toolbar', 'iceberg-query', 'table-stub'])
    })

    it('offers the columns of the table, a lon/lat geometry among them', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()
      await openQuery(wrapper)

      expect(wrapper.findComponent({ name: 'QueryBuilder' }).props('columns')).toEqual([
        { name: 'geom', type: 'geometry', kind: 'geometry' },
        { name: 'id', type: 'long', kind: 'number' },
        { name: 'name', type: 'string', kind: 'text' },
      ])
    })

    it('says in one line that a query renders at most one page of rows', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()
      await openQuery(wrapper)

      expect(wrapper.find('.query-builder-help').text())
        .toBe('Find rows that match all of these conditions and render at most 1,000')
      expect(wrapper.find('.iceberg-query-limit').exists()).toBe(false)
    })

    it('does not run a number condition that is not a number', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()
      await openQuery(wrapper)
      wrapper.vm.conditions = [{ id: 1, column: 'id', kind: 'number', op: 'gt', value: 'abc' }]
      await nextTick()

      await wrapper.find('.query-run').trigger('click')
      await flushPromises()

      expect(wrapper.find('.query-builder-error').text()).toBe('Condition 1 needs a number.')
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
      await openQuery(wrapper)
      const names = () => wrapper.findComponent({ name: 'QueryBuilder' }).props('columns').map(c => c.name)
      expect(names()).toEqual(['id', 'added'])

      await wrapper.find('.iceberg-snapshot-select').setValue('1')
      await flushPromises()

      expect(names()).toEqual(['id', 'dropped'])
    })

    it('runs the conditions and reloads from the first page', async () => {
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

    it('counts the conditions on the button, keeps the builder open, and shows no summary line', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(tableData({ loadedRows: 2, totalRows: 2, totalKnown: false }))
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.find('.iceberg-query-count').exists()).toBe(false)

      await run(wrapper, "name = 'a'")

      expect(wrapper.text()).not.toContain('Filtered by')
      expect(wrapper.find('.iceberg-query-count').text()).toBe('1')
      expect(wrapper.find('.iceberg-query').exists()).toBe(true)
    })

    it('keeps the filter when the reader pages', async () => {
      loadIcebergRows.mockResolvedValue(firstPage({ totalKnown: false }))
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")

      await wrapper.find('.iceberg-next').trigger('click')
      await flushPromises()

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ where: '"name" = \'a\'', offset: 1000 })
    })

    it('goes back to the first page when the condition changes', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      await wrapper.find('.iceberg-next').trigger('click')
      await flushPromises()

      await run(wrapper, "name = 'b'")

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ where: '"name" = \'b\'', offset: 0 })
    })

    it('shows an invalid query\'s message in the builder once and keeps the map where it was', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage()).mockRejectedValueOnce(new Error('Prepared source schema does not contain column "nosuch"'))
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()

      await run(wrapper, 'nosuch = 1')

      expect(wrapper.find('.query-builder-error').text()).toContain('does not contain column "nosuch"')
      expect(wrapper.find('.iceberg-error').exists()).toBe(false)
      // The map was told about page one only. The failed query did not move it.
      expect(wrapper.emitted('page-change')).toHaveLength(1)
    })

    it('shows a failed filter above the table when the builder is closed', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage()).mockRejectedValueOnce(new Error('bad'))
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, 'bad')

      await wrapper.find('.iceberg-query-toggle').trigger('click')

      expect(wrapper.find('.iceberg-error').text()).toContain('bad')
    })

    it('hides the query error once a query runs', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage()).mockRejectedValueOnce(new Error('bad')).mockResolvedValueOnce(firstPage())
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, 'bad')

      await run(wrapper, 'id > 1')

      expect(wrapper.find('.query-builder-error').exists()).toBe(false)
    })

    it('clears the filter and reloads the whole table', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")

      await wrapper.find('.query-clear').trigger('click')
      await flushPromises()

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ where: '', offset: 0 })
      expect(wrapper.find('.iceberg-query-count').exists()).toBe(false)
      expect(wrapper.vm.conditions).toEqual([])
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '', url: URL }])
    })

    it('treats an empty condition as no filter', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()

      await run(wrapper, '   ')

      expect(loadIcebergRows.mock.calls[1][1].where).toBe('')
      expect(wrapper.find('.iceberg-query-count').exists()).toBe(false)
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

    it('does not run a second query while one is loading', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage())
      const wrapper = viewer()
      await flushPromises()
      loadIcebergRows.mockImplementation(() => new Promise(() => {}))

      await run(wrapper, 'id > 1')
      await run(wrapper, 'id > 2')

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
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
    const firstPage = (extra = {}) => tableData({ loadedRows: 1000, totalRows: 205915, ...extra })
    const select = wrapper => wrapper.find('.iceberg-snapshot-select')
    const optionTexts = wrapper => select(wrapper).findAll('option').map(o => o.text())
    const pick = async (wrapper, snapshotId) => {
      await select(wrapper).setValue(snapshotId)
      await flushPromises()
    }
    const run = async (wrapper, clause) => {
      await openQuery(wrapper)
      await setConditions(wrapper, clause)
      await wrapper.find('.query-run').trigger('click')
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
      await openQuery(wrapper)
      wrapper.vm.conditions = [
        { id: 1, column: 'id', kind: 'number', op: 'gt', value: '1' },
        { id: 2, column: 'name', kind: 'text', op: 'eq', value: 'a' },
      ]
      await wrapper.find('.query-run').trigger('click')
      await flushPromises()
      expect(wrapper.find('.iceberg-query-count').text()).toBe('2')

      await pick(wrapper, '1')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', where: '"id" > 1' })
      expect(wrapper.vm.conditions.map(c => c.column)).toEqual(['id'])
      expect(wrapper.find('.iceberg-query-count').text()).toBe('1')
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
      await openQuery(wrapper)

      const note = wrapper.findAll('.iceberg-dropped-note').map(n => n.text()).join(' ')
      expect(note).toContain('geom')
      expect(note).toContain('SRID:4326')
      // The builder offers the other column and not the geometry one.
      expect(wrapper.findComponent({ name: 'QueryBuilder' }).props('columns').map(c => c.name))
        .toEqual(['id'])
    })

    it('shows no srid warning when the geometry column uses the EPSG spelling', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue({ snapshots: [], currentSnapshotId: null })
      const wrapper = viewer()
      await flushPromises()
      await openQuery(wrapper)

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

    it('keeps the snapshot when the reader pages', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()
      await pick(wrapper, '1')

      await wrapper.find('.iceberg-next').trigger('click')
      await flushPromises()

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', offset: 1000 })
    })

    it('counts the pages against the snapshot\'s own size', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(firstPage({ totalRows: 4000 }))
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()

      await pick(wrapper, '1')

      expect(wrapper.find('.iceberg-pager-info').text()).toBe('Rows 1–1,000 of 4,000')
    })

    it('keeps the snapshot when the filter is cleared', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()
      await pick(wrapper, '1')
      await run(wrapper, "name = 'a'")

      await wrapper.find('.query-clear').trigger('click')
      await flushPromises()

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
        plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })],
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

    it('shows to the right of the query button when the collection has tiles', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset(), tiles])
      await flushPromises()

      const toolbar = wrapper.find('.iceberg-toolbar').element
      expect(toolbar.lastElementChild.classList.contains('show-on-map')).toBe(true)
      expect(toolbar.lastElementChild.previousElementSibling.classList.contains('iceberg-query-toggle')).toBe(true)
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
      await openQuery(wrapper)
      wrapper.vm.conditions = [{ id: 1, column: 'id', kind: 'number', op: 'gt', value: '1' }]
      await nextTick()

      await wrapper.find('.query-run').trigger('click')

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

    it('does not clear the map to page, or when a query is invalid', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: 1000 }))
      const wrapper = viewer()
      await flushPromises()
      await wrapper.find('.iceberg-next').trigger('click')
      await flushPromises()
      await openQuery(wrapper)
      wrapper.vm.conditions = [{ id: 1, column: 'id', kind: 'number', op: 'gt', value: 'abc' }]
      await nextTick()
      await wrapper.find('.query-run').trigger('click')

      expect(wrapper.emitted('query-start')).toBeUndefined()
    })

    it('tells the map to restore itself when the query fails, and only once', async () => {
      loadIcebergRows.mockResolvedValueOnce(tableData()).mockRejectedValueOnce(new Error('bad'))
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      await openQuery(wrapper)
      wrapper.vm.conditions = [{ id: 1, column: 'id', kind: 'number', op: 'gt', value: '1' }]
      await nextTick()

      await wrapper.find('.query-run').trigger('click')
      await flushPromises()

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

      const buttons = wrapper.findAllComponents({ name: 'CopyButton' })
      expect(buttons).toHaveLength(2)
      expect(buttons.map(b => b.props('copyText'))).toEqual([URL, URL])
      expect(buttons[1].props('buttonProps').title).toContain('snapshot 1')
    })
  })
})
