import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import IcebergViewer from '../../src/components/IcebergViewer.vue'
import en from '../../src/locales/en/texts.json'
import { countIcebergRows, loadIcebergRows, loadIcebergSnapshots } from '../../src/utils/iceberg'
import { MAX_QUERY_ROWS, QUERY_TARGET_ROWS } from '../../src/utils/parquetShared'

vi.mock('../../src/utils/iceberg', () => ({
  countIcebergRows: vi.fn(), loadIcebergRows: vi.fn(), loadIcebergSnapshots: vi.fn(),
}))

const URL = 'https://example.com/wh/tbl/metadata/v1.metadata.json'

// What one run asks for. A page that fills the ask is the sign that the result
// holds more, which is what "Fetch all" then reads.
const PAGE = QUERY_TARGET_ROWS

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

// A run that filled its ask: the result holds more than the set does.
const firstPage = (extra = {}) => tableData({ loadedRows: PAGE, ...extra })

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
      'columns', 'rows', 'fields', 'totalRows', 'loadedRows', 'complete', 'geometryColumn', 'sort',
      'totalExact', 'counting', 'sorting', 'canFetchAll', 'partitionNote', 'queryKey', 'storageKey',
      'hoveredIndex', 'budgetNote',
    ],
    emits: ['fetch-all'],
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

// A map that answers where it is looking. "Current extent" reads the view
// through it at the moment the reader asks for it.
const VIEW = [-10, -5, 10, 5]
const VIEW_SQL = 'ST_INTERSECTS("geom", ST_MAKEENVELOPE(-10, -5, 10, 5))'
const VIEW_RING = [[-10, -5], [10, -5], [10, 5], [-10, 5], [-10, -5]]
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

// Writing the chips drafts the query. Nothing is read until Run.
const setConditions = async (wrapper, text) => {
  wrapper.vm.conditions = conditionsFor(text)
  await nextTick()
}
const press = async (wrapper) => {
  await wrapper.find('.chip-run').trigger('click')
  await flushPromises()
}
const run = async (wrapper, text) => {
  if (text !== undefined) {await setConditions(wrapper, text)}
  await press(wrapper)
}

const parquetTable = wrapper => wrapper.findComponent({ name: 'ParquetTable' })
const chips = wrapper => wrapper.findComponent({ name: 'ConditionChips' })
// "Fetch all" reads the rest of the result, one page at a time.
const fetchAll = async (wrapper) => {
  parquetTable(wrapper).vm.$emit('fetch-all')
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
    expect(parquetTable(wrapper).exists()).toBe(true)
  })

  it('loads the table by its metadata URL with the declared geometry, snapshot and row target', async () => {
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
    // A run that filled its ask: the result holds more rows than the set does.
    loadIcebergRows.mockResolvedValue(firstPage())
    const wrapper = viewer()
    await flushPromises()

    expect(parquetTable(wrapper).props()).toMatchObject({
      columns: ['id', 'name'],
      fields: tableData().fields,
      totalRows: 205915,
      loadedRows: PAGE,
      geometryColumn: 'geom',
      complete: false,
      canFetchAll: true,
      // The column choice is kept per table, under the metadata file.
      storageKey: URL,
    })
  })

  it('calls the set complete when the run read every matching row', async () => {
    loadIcebergRows.mockResolvedValue(tableData({ loadedRows: 2, totalRows: 2 }))
    countIcebergRows.mockResolvedValue({ count: 2, exact: true })
    const wrapper = viewer()
    await flushPromises()

    expect(parquetTable(wrapper).props('complete')).toBe(true)
    // Nothing is left to read, so the footer offers nothing.
    expect(parquetTable(wrapper).props('canFetchAll')).toBe(false)
  })

  it('zooms the map to the clicked row with the geometry CRS', async () => {
    loadIcebergRows.mockResolvedValue(tableData())
    const wrapper = viewer()
    await flushPromises()

    parquetTable(wrapper).vm.$emit('zoom-to-feature', { origIndex: 0, bbox: null })

    expect(wrapper.emitted('zoom-to-bbox')).toEqual([[{ bbox: [1, 2, 3, 4], crs: 'EPSG:4326', crsDefinition: null }]])
  })

  it('does nothing when the clicked row has no geometry', async () => {
    loadIcebergRows.mockResolvedValue(tableData())
    const wrapper = viewer()
    await flushPromises()
    const table = parquetTable(wrapper)

    table.vm.$emit('zoom-to-feature', { origIndex: 1, bbox: null })
    table.vm.$emit('select-row', { origIndex: 1, bbox: null })

    expect(wrapper.emitted('zoom-to-bbox')).toBeUndefined()
    expect(wrapper.emitted('highlight-bbox')).toBeUndefined()
  })

  it('highlights the selected row and ignores a deselect', async () => {
    loadIcebergRows.mockResolvedValue(tableData())
    const wrapper = viewer()
    await flushPromises()
    const table = parquetTable(wrapper)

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
    expect(parquetTable(wrapper).exists()).toBe(true)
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

  // A Run mid-read aborts the read it replaces, and that read rejects with an
  // AbortError. Painting it would put a load failure under the rows of the read
  // the reader is now looking at.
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

  // The preview reads once by itself, so the reader sees the table before they
  // ask it anything. That read is the preview's, not theirs: it filters by
  // nothing, it takes no chip, and it leaves the map alone.
  describe('the default read of a freshly opened preview', () => {
    it('reads the table with no filter, whatever the map is showing', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()

      expect(loadIcebergRows).toHaveBeenCalledTimes(1)
      expect(loadIcebergRows.mock.calls[0][1].where).toBe('')
      expect(wrapper.emitted('page-change')).toEqual([[{ offset: 0, where: '', snapshotId: '', orderBy: '', url: URL }]])
    })

    it('takes no chip from the map view', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()

      expect(wrapper.find('.iceberg-chips .chip-item .chip-label').exists()).toBe(false)
      expect(wrapper.find('.chip-clear').exists()).toBe(false)
      expect(wrapper.vm.conditions).toEqual([])
    })

    it('answers the chips it ran, so the Run button says nothing is owed', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.vm.queryDirty).toBe(false)
      expect(chips(wrapper).props('dirty')).toBe(false)
      expect(wrapper.find('.chip-run-note').exists()).toBe(false)
    })

    it('leaves the map showing what the collection publishes', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()

      expect(wrapper.emitted('request-show-on-map')).toBeUndefined()
      expect(wrapper.emitted('update:showOnMap')).toBeUndefined()
    })

    it('says that it loads data while the first read runs', async () => {
      loadIcebergRows.mockReturnValue(new Promise(() => {}))
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.iceberg-loading .ms-2').text()).toBe('Loading data...')
      expect(chips(wrapper).props('progress')).toBe('Loading data...')
    })
  })

  // The chips are a draft. Run is the asking.
  describe('running the query the chips draft', () => {
    it('reads nothing while the reader edits the chips, and says the draft is owed', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()

      await setConditions(wrapper, "name = 'a'")

      expect(loadIcebergRows).toHaveBeenCalledTimes(1)
      expect(wrapper.vm.queryDirty).toBe(true)
      expect(wrapper.find('.chip-run-note').text()).toBe('Edited since the last run')
      expect(wrapper.find('.chip-run').classes()).toContain('chip-run-dirty')
    })

    it('keeps the rows of the last run on screen while the draft stands', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()

      await setConditions(wrapper, "name = 'a'")

      expect(parquetTable(wrapper).exists()).toBe(true)
      expect(parquetTable(wrapper).props('rows')).toEqual(tableData().rows)
    })

    it('reads the table with the draft when the reader presses Run', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()

      await run(wrapper, "  name = 'a'  ")

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
      expect(loadIcebergRows.mock.calls[1][1]).toMatchObject({ where: '"name" = \'a\'', offset: 0 })
      expect(wrapper.vm.queryDirty).toBe(false)
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '"name" = \'a\'', snapshotId: '', orderBy: '', url: URL }])
    })

    it('runs the query when the reader presses Enter in a chip', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()

      await setConditions(wrapper, "name = 'a'")
      chips(wrapper).vm.$emit('run')
      await flushPromises()

      expect(loadIcebergRows.mock.calls.at(-1)[1].where).toBe('"name" = \'a\'')
    })

    it('starts the rows again from the first row of the new result', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      const before = parquetTable(wrapper).props('queryKey')

      await run(wrapper, "name = 'b'")

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ where: '"name" = \'b\'', offset: 0 })
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE)
      // The key changes, which is what scrolls the table back to the top.
      expect(parquetTable(wrapper).props('queryKey')).not.toBe(before)
    })

    it('reads the whole table again when the conditions go', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")

      await run(wrapper, '   ')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ where: '', offset: 0 })
      expect(wrapper.vm.conditions).toEqual([])
    })

    it('leaves a chip the reader switched off out of the query', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")

      wrapper.vm.conditions = conditionsFor("name = 'a'").map(c => ({ ...c, enabled: false }))
      await press(wrapper)

      expect(loadIcebergRows.mock.calls.at(-1)[1].where).toBe('')
    })

    it('does not run a number condition that is not a number', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()

      wrapper.vm.conditions = [{ id: 1, kind: 'attribute', enabled: true, column: 'id', valueKind: 'number', op: 'gt', value: 'abc' }]
      await press(wrapper)

      expect(wrapper.find('.chip-error').text()).toBe('Condition 1 needs a number.')
      expect(loadIcebergRows).toHaveBeenCalledTimes(1)
    })

    it('supersedes a run that is still reading', async () => {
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

    it('shows an invalid query\'s message under the chips and keeps the map where it was', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage())
        .mockRejectedValueOnce(new Error('Prepared source schema does not contain column "nosuch"'))
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()

      await run(wrapper, 'nosuch = 1')

      expect(wrapper.find('.chip-error').text()).toContain('does not contain column "nosuch"')
      expect(wrapper.find('.iceberg-error').exists()).toBe(false)
      // The map was told about the default read alone. The failed run did not
      // move it.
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

    it('offers the attribute columns of the table and not the geometry one', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()

      expect(chips(wrapper).props('columns')).toEqual([
        { name: 'id', type: 'long', kind: 'number' },
        { name: 'name', type: 'string', kind: 'text' },
      ])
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
      const names = () => chips(wrapper).props('columns').map(c => c.name)
      expect(names()).toEqual(['id', 'added'])

      await wrapper.find('.iceberg-snapshot-select').setValue('1')
      await flushPromises()

      expect(names()).toEqual(['id', 'dropped'])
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

  // The reader's own first run is plainly them asking about their rows, so the
  // page is asked to tick "Show on map". Once, and never for the default read.
  describe('asking the page for the map', () => {
    it('asks on the reader\'s first run and not again', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.emitted('request-show-on-map')).toBeUndefined()

      await run(wrapper, "name = 'a'")
      expect(wrapper.emitted('request-show-on-map')).toHaveLength(1)

      await run(wrapper, 'id > 1')
      expect(wrapper.emitted('request-show-on-map')).toHaveLength(1)
    })

    it('asks for nothing when the box is already ticked', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer([icebergAsset()], { showOnMap: true })
      await flushPromises()

      await run(wrapper, "name = 'a'")

      expect(wrapper.emitted('request-show-on-map')).toBeUndefined()
    })

    it('asks again for another table', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const second = { ...icebergAsset('second'), href: 'https://example.com/wh/other/metadata/v2.metadata.json' }
      const wrapper = viewer([icebergAsset('first'), second])
      await flushPromises()
      await run(wrapper, "name = 'a'")

      await wrapper.find('select').setValue('second')
      await flushPromises()
      await run(wrapper, 'id > 1')

      expect(wrapper.emitted('request-show-on-map')).toHaveLength(2)
    })
  })

  describe('filtering by an area', () => {
    it('offers the geometry adder only when the table has a geometry column', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ geometryColumn: null, fields: [{ name: 'id', type: 'long' }] }))
      const wrapper = viewer()
      await flushPromises()

      expect(chips(wrapper).props('showGeometry')).toBe(false)
      expect(wrapper.find('.chip-add-geometry').exists()).toBe(false)
    })

    it('offers an area only when there is a map and a geometry column', async () => {
      // Both entries of the adder read the map: the current extent is the
      // camera, and a drawn rectangle is a drag on the canvas.
      loadIcebergRows.mockResolvedValue(tableData())

      const withMap = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()
      expect(chips(withMap).props('canAddGeometry')).toBe(true)

      const withoutMap = viewer([geomAsset()])
      await flushPromises()
      expect(chips(withoutMap).props('canAddGeometry')).toBe(false)
    })

    it('passes the reader\'s wish to draw an area straight to the page', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()

      chips(wrapper).vm.$emit('draw-area')

      expect(wrapper.emitted('draw-area')).toHaveLength(1)
    })

    it('takes the camera into a chip and outlines it on the map', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()

      await wrapper.find('.chip-add-geometry').trigger('click')
      await wrapper.find('.chip-use-extent').trigger('click')
      await nextTick()

      expect(wrapper.find('.chip-spatial .chip-label').text()).toBe('Current extent')
      expect(wrapper.emitted('area-overlay').at(-1)).toEqual([{ ring: VIEW_RING, origin: 'extent' }])
      // A chip is a draft. The area is read when the reader presses Run.
      expect(loadIcebergRows).toHaveBeenCalledTimes(1)
      expect(wrapper.vm.queryDirty).toBe(true)
    })

    it('filters the next run by the captured area', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()
      wrapper.vm.captureExtent()

      await press(wrapper)

      expect(loadIcebergRows.mock.calls.at(-1)[1].where).toBe(VIEW_SQL)
    })

    // "Current extent" means the view at the moment of the run, so pressing
    // Run reads the camera again and the chip follows the box that ran.
    it('runs the box the map shows at the moment of the run', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      let bounds = VIEW
      const wrapper = viewer([geomAsset()], { mapApi: { getBounds: () => bounds } })
      await flushPromises()
      wrapper.vm.captureExtent()

      bounds = [1, 2, 3, 4]
      await press(wrapper)

      expect(loadIcebergRows.mock.calls.at(-1)[1].where)
        .toBe('ST_INTERSECTS("geom", ST_MAKEENVELOPE(1, 2, 3, 4))')
      expect(wrapper.vm.conditions.find(c => c.kind === 'extent').bbox).toEqual([1, 2, 3, 4])
    })

    it('takes no chip when the map cannot say where it is looking', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: { getBounds: () => null } })
      await flushPromises()

      expect(wrapper.vm.captureExtent()).toBe(false)
      expect(wrapper.vm.conditions).toEqual([])
    })

    it('turns a drawn ring into a chip', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()

      expect(wrapper.vm.setDrawnArea(VIEW_RING)).toBe(true)
      await press(wrapper)

      expect(wrapper.find('.chip-spatial .chip-label').text()).toBe('Drawn area')
      expect(loadIcebergRows.mock.calls.at(-1)[1].where)
        .toBe('ST_INTERSECTS("geom", ST_GEOMFROMTEXT(\'POLYGON ((-10 -5, 10 -5, 10 5, -10 5, -10 -5))\'))')
    })

    // A second capture is the reader saying the area is this one now, so the
    // chip they already have moves rather than gaining a twin.
    it('holds one captured extent, at the box of the latest capture', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      let bounds = VIEW
      const wrapper = viewer([geomAsset()], { mapApi: { getBounds: () => bounds } })
      await flushPromises()

      wrapper.vm.captureExtent()
      bounds = [1, 2, 3, 4]
      wrapper.vm.captureExtent()
      await press(wrapper)

      expect(wrapper.vm.conditions).toHaveLength(1)
      expect(loadIcebergRows.mock.calls.at(-1)[1].where)
        .toBe('ST_INTERSECTS("geom", ST_MAKEENVELOPE(1, 2, 3, 4))')
    })

    // Two areas would both have to hold, which is an intersection nobody asked
    // for. The newest choice replaces the chip the bar held.
    it('keeps one geometry chip, the newest choice replacing the last', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()

      wrapper.vm.captureExtent()
      wrapper.vm.setDrawnArea(VIEW_RING)
      await press(wrapper)

      expect(wrapper.vm.conditions).toHaveLength(1)
      expect(wrapper.vm.conditions[0].kind).toBe('area')
      expect(loadIcebergRows.mock.calls.at(-1)[1].where)
        .toBe('ST_INTERSECTS("geom", ST_GEOMFROMTEXT(\'POLYGON ((-10 -5, 10 -5, 10 5, -10 5, -10 -5))\'))')
    })

    it('outlines nothing once the area chip goes', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()
      wrapper.vm.captureExtent()
      await nextTick()

      wrapper.vm.conditions = []
      await nextTick()

      expect(wrapper.emitted('area-overlay').at(-1)).toEqual([null])
    })
  })

  // "Fetch all" reads the rest of the result into the working set, one page at
  // a time, so the table and the map hold every matching row.
  describe('fetching the rest of the result', () => {
    const page = (offset, extra = {}) => tableData({
      offset,
      loadedRows: PAGE,
      totalRows: 205915,
      rows: [[BigInt(offset), 'a']],
      bboxes: [[offset, 0, offset, 1]],
      ...extra,
    })

    it('offers nothing to fetch while the set is the whole result', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: 2, totalRows: 2 }))
      const wrapper = viewer()
      await flushPromises()

      expect(parquetTable(wrapper).props('canFetchAll')).toBe(false)

      await fetchAll(wrapper)

      expect(loadIcebergRows).toHaveBeenCalledTimes(1)
    })

    it('reads page after page by offset, with the same snapshot and geometry options', async () => {
      loadIcebergRows
        .mockResolvedValueOnce(page(0, { totalRows: 12000 }))
        .mockResolvedValueOnce(page(PAGE, { totalRows: 12000 }))
        .mockResolvedValueOnce(page(2 * PAGE, { totalRows: 12000, loadedRows: 2000 }))
      const wrapper = viewer([icebergAsset('iceberg', {
        'table:primary_geometry': 'geom', 'iceberg:current_snapshot_id': '42',
      })])
      await flushPromises()

      await fetchAll(wrapper)

      expect(loadIcebergRows).toHaveBeenCalledTimes(3)
      expect(loadIcebergRows.mock.calls.map(call => call[1].offset)).toEqual([0, PAGE, 2 * PAGE])
      expect(loadIcebergRows.mock.calls[1][1]).toMatchObject({
        geometryColumn: 'geom', snapshotId: '42', maxRows: PAGE, where: '', orderBy: '',
      })
      expect(parquetTable(wrapper).props('loadedRows')).toBe(12000)
      expect(parquetTable(wrapper).props('complete')).toBe(true)
      expect(parquetTable(wrapper).props('canFetchAll')).toBe(false)
    })

    it('puts the pages after the rows already shown, with their boxes', async () => {
      loadIcebergRows
        .mockResolvedValueOnce(page(0, { totalRows: 12000 }))
        .mockResolvedValueOnce(page(PAGE, { totalRows: 12000, rows: [[100n, 'z']], loadedRows: 10 }))
      const wrapper = viewer()
      await flushPromises()
      const key = parquetTable(wrapper).props('queryKey')

      await fetchAll(wrapper)

      expect(parquetTable(wrapper).props('rows')).toEqual([[0n, 'a'], [100n, 'z']])
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE + 10)
      // More of the same result set, so the table stays where the reader left it.
      expect(parquetTable(wrapper).props('queryKey')).toBe(key)
      // One box per row, in the same order, so a click still finds its own.
      parquetTable(wrapper).vm.$emit('select-row', { origIndex: 1, bbox: null })
      expect(wrapper.emitted('highlight-bbox').at(-1)[0].bbox).toEqual([PAGE, 0, PAGE, 1])
    })

    it('stops at the end of a short page', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0, { totalKnown: false, totalRows: PAGE }))
        .mockResolvedValueOnce(page(PAGE, { totalKnown: false, loadedRows: 15 }))
      const wrapper = viewer()
      await flushPromises()

      await fetchAll(wrapper)

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
      expect(parquetTable(wrapper).props('complete')).toBe(true)
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE + 15)
    })

    it('stops at the hard ceiling, and says so in the footer', async () => {
      loadIcebergRows.mockResolvedValue(page(0, { totalRows: 1000000 }))
      const wrapper = viewer()
      await flushPromises()

      await fetchAll(wrapper)

      expect(parquetTable(wrapper).props('loadedRows')).toBe(MAX_QUERY_ROWS)
      expect(loadIcebergRows).toHaveBeenCalledTimes(MAX_QUERY_ROWS / PAGE)
      expect(parquetTable(wrapper).props('canFetchAll')).toBe(false)
      expect(parquetTable(wrapper).props('budgetNote'))
        .toBe(`the preview stops at ${MAX_QUERY_ROWS.toLocaleString('en')} rows`)
    })

    it('says nothing about the ceiling while the rows are under it', async () => {
      loadIcebergRows.mockResolvedValue(page(0, { totalRows: 12000 }))
      const wrapper = viewer()
      await flushPromises()

      expect(parquetTable(wrapper).props('budgetNote')).toBe(null)
    })

    it('says how far it has got while it reads', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0, { totalRows: 12000 }))
      const wrapper = viewer()
      await flushPromises()
      loadIcebergRows.mockImplementation(() => new Promise(() => {}))

      await fetchAll(wrapper)

      expect(chips(wrapper).props('progress')).toBe(`Loading data... · ${PAGE.toLocaleString('en')} rows`)
      // The rows stay on screen: a fetch extends them rather than replacing them.
      expect(parquetTable(wrapper).exists()).toBe(true)
      expect(wrapper.emitted('query-start')).toBeUndefined()
    })

    it('does not start a second fetch while one is in flight', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0, { totalRows: 12000 }))
      const wrapper = viewer()
      await flushPromises()
      loadIcebergRows.mockImplementation(() => new Promise(() => {}))

      await fetchAll(wrapper)
      await fetchAll(wrapper)

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
    })

    it('paints no failure when a page comes back aborted', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0, { totalRows: 12000 }))
        .mockRejectedValueOnce(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      const wrapper = viewer()
      await flushPromises()

      await fetchAll(wrapper)

      expect(wrapper.find('.chip-error').exists()).toBe(false)
      expect(wrapper.find('.iceberg-error').exists()).toBe(false)
      expect(parquetTable(wrapper).props('rows')).toEqual([[0n, 'a']])
    })

    it('drops a page whose result set the reader has moved on from', async () => {
      let release
      loadIcebergRows
        .mockResolvedValueOnce(page(0, { totalRows: 12000 }))
        .mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
        .mockResolvedValue(page(0, { totalRows: 12000, rows: [[7n, 'fresh']] }))
      const wrapper = viewer()
      await flushPromises()
      await fetchAll(wrapper)

      // The filter changes while that page is in flight, so the read it belongs
      // to is no longer the read on screen.
      await run(wrapper, "name = 'a'")
      release(page(PAGE, { rows: [[999n, 'stale']] }))
      await flushPromises()

      expect(parquetTable(wrapper).props('rows')).toEqual([[7n, 'fresh']])
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE)
    })

    it('keeps the rows on screen when a page fails, and stops there', async () => {
      loadIcebergRows
        .mockResolvedValueOnce(page(0, { totalRows: 12000 }))
        .mockRejectedValueOnce(new Error('page failed'))
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()

      await fetchAll(wrapper)

      expect(wrapper.find('.iceberg-error').exists()).toBe(false)
      expect(wrapper.find('.chip-error').text()).toContain('page failed')
      expect(parquetTable(wrapper).props('rows')).toEqual([[0n, 'a']])
      // The fetch stops, because the next offset is no longer something to
      // trust. The set is not the whole result, and the footer says so: the
      // rest is still out there, and pressing the button again is the retry.
      expect(parquetTable(wrapper).props('complete')).toBe(false)
      expect(parquetTable(wrapper).props('canFetchAll')).toBe(true)
    })

    // A failed page must not pass the set off as the whole result. The rows
    // that landed stand, the reader is told why the rest did not, and the
    // footer keeps the offer open.
    it('retries the rest of the result when the reader asks again', async () => {
      loadIcebergRows
        .mockResolvedValueOnce(page(0, { totalRows: 12000 }))
        .mockRejectedValueOnce(new Error('page failed'))
        .mockResolvedValueOnce(page(PAGE, { totalRows: 12000, rows: [[100n, 'z']], loadedRows: 10 }))
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      await fetchAll(wrapper)

      await fetchAll(wrapper)

      // The retry starts at the offset the failed page asked for, so no row of
      // the set is read twice and none is skipped.
      expect(loadIcebergRows.mock.calls.map(c => c[1].offset)).toEqual([0, PAGE, PAGE])
      expect(parquetTable(wrapper).props('rows')).toEqual([[0n, 'a'], [100n, 'z']])
      expect(parquetTable(wrapper).props('complete')).toBe(true)
      expect(wrapper.find('.chip-error').exists()).toBe(false)
    })

    it('drops the message about a failed page when the next query runs', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0, { totalRows: 12000 }))
        .mockRejectedValueOnce(new Error('page failed'))
        .mockResolvedValueOnce(page(0, { totalRows: 12000 }))
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      await fetchAll(wrapper)

      await run(wrapper, 'id > 1')

      expect(wrapper.find('.chip-error').exists()).toBe(false)
      expect(loadIcebergRows.mock.calls.map(c => c[1].offset)).toEqual([0, PAGE, 0])
    })

    it('starts the next table from its first rows', async () => {
      loadIcebergRows.mockResolvedValue(page(0, { totalRows: 12000 }))
      const second = { ...icebergAsset('second'), href: 'https://example.com/wh/other/metadata/v2.metadata.json' }
      const wrapper = viewer([icebergAsset('first'), second])
      await flushPromises()

      await wrapper.find('select').setValue('second')
      await flushPromises()

      const last = loadIcebergRows.mock.calls.at(-1)
      expect(last[0]).toBe('https://example.com/wh/other/metadata/v2.metadata.json')
      expect(last[1].offset).toBe(0)
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE)
    })

    // The map draws the rows the table holds, so it hears when the set changes:
    // once for the run, and once for the whole fetch. Never per page — the map
    // re-reads the table for a new row cap, and a per-page tell would make it
    // read the table over and over while the fetch ran.
    it('tells the map about the run and once more when the fetch finishes', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0, { totalRows: 12000 }))
        .mockResolvedValueOnce(page(PAGE, { totalRows: 12000, rows: [[100n, 'z']], loadedRows: 10 }))
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.emitted('rows-change')).toHaveLength(1)
      expect(wrapper.emitted('rows-change')[0][0]).toEqual({
        url: URL,
        where: '',
        snapshotId: '',
        orderBy: '',
        columns: ['id', 'name'],
        rows: [[0n, 'a']],
        bboxes: [[0, 0, 0, 1]],
        loadedRows: PAGE,
        totalRows: 205915,
        totalExact: true,
        done: false,
        geometryColumn: 'geom',
        crs: 'EPSG:4326',
        crsDefinition: null,
      })

      await fetchAll(wrapper)

      expect(wrapper.emitted('rows-change')).toHaveLength(2)
      expect(wrapper.emitted('rows-change')[1][0]).toMatchObject({
        rows: [[0n, 'a'], [100n, 'z']],
        bboxes: [[0, 0, 0, 1], [PAGE, 0, PAGE, 1]],
        loadedRows: PAGE + 10,
        done: true,
      })
    })

    // Each tell moves the map's row cap, which is a whole re-read of the table
    // for it. Twenty pages would be twenty re-reads, each one blanking what the
    // one before drew. The map hears when the fetch is done.
    it('tells the map once for a fetch of many pages', async () => {
      loadIcebergRows
        .mockResolvedValueOnce(page(0, { totalRows: 4 * PAGE }))
        .mockResolvedValueOnce(page(PAGE, { totalRows: 4 * PAGE }))
        .mockResolvedValueOnce(page(2 * PAGE, { totalRows: 4 * PAGE }))
        .mockResolvedValueOnce(page(3 * PAGE, { totalRows: 4 * PAGE }))
      const wrapper = viewer()
      await flushPromises()
      const toldBefore = wrapper.emitted('rows-change').length

      await fetchAll(wrapper)

      expect(loadIcebergRows).toHaveBeenCalledTimes(4)
      expect(wrapper.emitted('rows-change')).toHaveLength(toldBefore + 1)
      expect(wrapper.emitted('rows-change').at(-1)[0]).toMatchObject({
        loadedRows: 4 * PAGE, done: true,
      })
    })

    it('leaves the page the map draws alone when a fetch adds rows', async () => {
      loadIcebergRows.mockResolvedValueOnce(page(0, { totalRows: 12000 }))
        .mockResolvedValueOnce(page(PAGE, { totalRows: 12000, loadedRows: 10 }))
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.emitted('page-change')).toEqual([[{ offset: 0, where: '', snapshotId: '', orderBy: '', url: URL }]])

      await fetchAll(wrapper)

      expect(wrapper.emitted('page-change')).toHaveLength(1)
    })
  })

  // The footer says what the rows on screen are, and nothing else.
  describe('the footer under the table', () => {
    it('says that the set is the whole result', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: 2, totalRows: 2 }))
      countIcebergRows.mockResolvedValue({ count: 2, exact: true })
      const wrapper = await tableViewer()

      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing all 2 rows')
      expect(wrapper.find('.parquet-fetch-all').exists()).toBe(false)
    })

    it('says that the set is the first rows of more, and offers the rest', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = await tableViewer()

      expect(wrapper.find('.parquet-row-count').text())
        .toBe(`Showing the first ${PAGE.toLocaleString('en')} of 205,915 rows`)
      expect(wrapper.find('.parquet-fetch-all').text()).toBe('Fetch all')
    })

    it('marks a total the engine could not finish as a lower bound', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      countIcebergRows.mockResolvedValue({ count: 205915, exact: false })
      const wrapper = await tableViewer()

      expect(wrapper.find('.parquet-row-count').text())
        .toBe(`Showing the first ${PAGE.toLocaleString('en')} of 205,915+ rows`)
    })

    it('reads the rest when the reader asks for it in the footer', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage({ totalRows: 12000 }))
        .mockResolvedValueOnce(firstPage({ totalRows: 12000, loadedRows: 10 }))
      const wrapper = await tableViewer()

      await wrapper.find('.parquet-fetch-all').trigger('click')
      await flushPromises()

      expect(loadIcebergRows).toHaveBeenCalledTimes(2)
      expect(wrapper.find('.parquet-row-count').text())
        .toBe(`Showing all ${(PAGE + 10).toLocaleString('en')} rows`)
    })
  })

  // The count runs beside the read, so the footer can say how many rows the
  // query matches and not only how many the set holds.
  describe('counting the matching rows', () => {
    it('counts the whole table from the snapshot summary and reads the set against it', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = await tableViewer()

      expect(countIcebergRows).toHaveBeenCalledWith(URL, {
        signal: expect.any(AbortSignal), snapshotId: undefined, where: '',
      })
      expect(wrapper.find('.parquet-row-count').text())
        .toBe(`Showing the first ${PAGE.toLocaleString('en')} of 205,915 rows`)
      expect(wrapper.find('.parquet-counting').exists()).toBe(false)
    })

    it('counts the rows of the filter, with the filter the rows were read with', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      countIcebergRows.mockResolvedValue({ count: 41200, exact: true })
      const wrapper = await tableViewer()

      await run(wrapper, "name = 'a'")

      expect(countIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ where: '"name" = \'a\'' })
      expect(countIcebergRows.mock.calls.at(-1)[1].where).toBe(loadIcebergRows.mock.calls.at(-1)[1].where)
      expect(wrapper.find('.parquet-row-count').text())
        .toBe(`Showing the first ${PAGE.toLocaleString('en')} of 41,200 rows`)
    })

    it('says that the count is running while it runs', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      countIcebergRows.mockReturnValue(new Promise(() => {}))
      const wrapper = await tableViewer()

      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('counting')).toBe(true)
      expect(wrapper.find('.parquet-counting').exists()).toBe(true)
    })

    it('aborts the count of a query the reader has moved on from', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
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
      loadIcebergRows.mockResolvedValue(firstPage())
      countIcebergRows.mockRejectedValue(new Error('count failed'))
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const wrapper = await tableViewer()

      expect(wrapper.find('.iceberg-error').exists()).toBe(false)
      expect(wrapper.find('.parquet-row-count').text())
        .toBe(`Showing the first ${PAGE.toLocaleString('en')} of 205,915+ rows`)
      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('totalExact')).toBe(false)
    })

    // Filter B's rows beside filter A's count is a lie told the other way
    // around, so a new query drops the old count before it asks.
    it('claims no exact total while the count of a new query runs', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = await tableViewer()
      countIcebergRows.mockReturnValue(new Promise(() => {}))

      await run(wrapper, "name = 'a'")

      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('totalExact')).toBe(false)
      expect(wrapper.find('.parquet-row-count').text())
        .toBe(`Showing the first ${PAGE.toLocaleString('en')} of 205,915+ rows`)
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

  // A header click is a re-query in that order: the engine orders the whole
  // table and hands back the first rows of it, which an order over the rows
  // already read could not do.
  describe('sorting from the table header', () => {
    it('compiles the order into the next read and starts the rows again from the first', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      const before = parquetTable(wrapper).props('queryKey')

      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'desc' })
      await flushPromises()

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ orderBy: '"name" DESC', offset: 0 })
      // A new result set, not more of the old one: the table scrolls back up.
      expect(parquetTable(wrapper).props('queryKey')).not.toBe(before)
      expect(parquetTable(wrapper).props('loadedRows')).toBe(PAGE)
    })

    it('hands the order back to the table, and drops it again', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()

      parquetTable(wrapper).vm.$emit('sort', { column: 'id', dir: 'asc' })
      await flushPromises()
      expect(parquetTable(wrapper).props('sort')).toEqual({ column: 'id', dir: 'asc' })

      parquetTable(wrapper).vm.$emit('sort', null)
      await flushPromises()

      expect(parquetTable(wrapper).props('sort')).toBe(null)
      expect(loadIcebergRows.mock.calls.at(-1)[1].orderBy).toBe('')
    })

    // The map reads the same table for itself, in manifest order and with no
    // ORDER BY, so a feature id is a position in that order. Under a sort the
    // table's row at that position is another row, and marking it would point
    // the reader at the wrong one.
    it('marks no row from the map while a sort is active', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer([icebergAsset()], { hoveredFeature: 1 })
      await flushPromises()
      expect(parquetTable(wrapper).props('hoveredIndex')).toBe(1)

      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()

      expect(parquetTable(wrapper).props('hoveredIndex')).toBe(null)
    })

    it('marks no shape on the map from a row while a sort is active', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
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
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer([icebergAsset()], { hoveredFeature: 1 })
      await flushPromises()
      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()

      parquetTable(wrapper).vm.$emit('sort', null)
      await flushPromises()

      expect(parquetTable(wrapper).props('hoveredIndex')).toBe(1)
    })

    it('keeps the order on the pages a fetch adds', async () => {
      loadIcebergRows.mockResolvedValue(firstPage({ totalRows: 12000 }))
      const wrapper = viewer()
      await flushPromises()
      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()
      loadIcebergRows.mockResolvedValue(firstPage({ totalRows: 12000, loadedRows: 10 }))

      await fetchAll(wrapper)

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ orderBy: '"name" ASC', offset: PAGE })
    })

    // The map reads the table itself, and an ORDER BY runs before the LIMIT.
    // Without the order the map's read picks other rows for the same offset,
    // so a sorted table and the map would show different rows.
    it('tells the map the order the set was read in', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()

      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'desc' })
      await flushPromises()

      expect(wrapper.emitted('page-change').at(-1)[0]).toMatchObject({ orderBy: '"name" DESC', offset: 0 })
      expect(wrapper.emitted('rows-change').at(-1)[0]).toMatchObject({ orderBy: '"name" DESC' })
    })

    // A sort of an incomplete set does change which rows are in it: the engine
    // orders the whole result and hands back the first page of it. The map has
    // to read again, so it blanks first, the way any query does.
    it('re-reads the map when the set is a part of the result', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      expect(parquetTable(wrapper).props('complete')).toBe(false)

      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()

      expect(wrapper.emitted('query-start')).toHaveLength(1)
      expect(wrapper.emitted('page-change')).toHaveLength(2)
    })

    // A sort of a complete set reorders rows the map already draws. The
    // membership cannot change, so blanking the map and reading the table again
    // for it would cost a read and a flicker to arrive back where it started.
    it('leaves the map alone when the set is already the whole result', async () => {
      loadIcebergRows.mockResolvedValue(tableData({ loadedRows: 2, totalRows: 2 }))
      countIcebergRows.mockResolvedValue({ count: 2, exact: true })
      const wrapper = viewer()
      await flushPromises()
      expect(parquetTable(wrapper).props('complete')).toBe(true)
      const toldBefore = wrapper.emitted('rows-change').length

      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()

      // The table itself did re-read, in the engine's order.
      expect(loadIcebergRows.mock.calls.at(-1)[1].orderBy).toBe('"name" ASC')
      expect(wrapper.emitted('query-start')).toBeUndefined()
      expect(wrapper.emitted('page-change')).toHaveLength(1)
      expect(wrapper.emitted('rows-change')).toHaveLength(toldBefore)
    })

    // "Show on map" is asked for once, when the reader first asks a question
    // about the data. Reordering an answer they are already reading is not
    // such a question, so it must not take the collection's tiles away.
    it('does not ask the page for the map', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()

      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()

      expect(wrapper.emitted('request-show-on-map')).toBeUndefined()
      // The reader's own first run still asks.
      await run(wrapper, "name = 'a'")
      expect(wrapper.emitted('request-show-on-map')).toHaveLength(1)
    })

    it('leaves the chips alone, so a sort does not read as an unanswered draft', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()

      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()

      expect(wrapper.vm.queryDirty).toBe(false)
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
      loadIcebergRows.mockResolvedValue(firstPage())
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")
      parquetTable(wrapper).vm.$emit('sort', { column: 'id', dir: 'desc' })
      await flushPromises()

      expect(await sqlText(wrapper)).toBe([
        'SELECT "id", "name"',
        `FROM '${URL}'`,
        'WHERE "name" = \'a\'',
        'ORDER BY "id" DESC',
        `LIMIT ${PAGE}`,
      ].join('\n'))
    })

    it('holds the area the reader captured', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([geomAsset()], { mapApi: mapApi() })
      await flushPromises()
      wrapper.vm.captureExtent()
      await nextTick()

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
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '1', orderBy: '', url: URL }])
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
      expect(parquetTable(wrapper).exists()).toBe(true)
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
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '1', orderBy: '', url: URL }])
    })

    it('keeps the filter when the snapshot changes', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()
      await run(wrapper, "name = 'a'")

      await pick(wrapper, '2')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '2', where: '"name" = \'a\'' })
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '"name" = \'a\'', snapshotId: '2', orderBy: '', url: URL }])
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
      await press(wrapper)
      expect(wrapper.findAll('.chip-item .chip-remove')).toHaveLength(2)

      await pick(wrapper, '1')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', where: '"id" > 1' })
      expect(wrapper.vm.conditions.map(c => c.column)).toEqual(['id'])
      expect(wrapper.findAll('.chip-item .chip-remove')).toHaveLength(1)
      expect(wrapper.find('.iceberg-dropped-note').text()).toContain('no column for 1 condition')

      await run(wrapper, 'id > 2')
      expect(wrapper.find('.iceberg-dropped-note').exists()).toBe(false)
    })

    // An ORDER BY on a column the snapshot dropped fails the read the same way
    // a WHERE on one does, so the sort goes with the conditions.
    it('drops a sort on a column the chosen snapshot does not have, and says so', async () => {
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
      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'desc' })
      await flushPromises()
      expect(parquetTable(wrapper).props('sort')).toEqual({ column: 'name', dir: 'desc' })

      await pick(wrapper, '1')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', orderBy: '' })
      expect(parquetTable(wrapper).props('sort')).toBe(null)
      // A dropped sort is not a dropped condition, and it names the column.
      expect(wrapper.find('.iceberg-dropped-note').text())
        .toContain('This snapshot has no column name, so the table is no longer sorted by it.')
    })

    it('keeps a sort on a column the chosen snapshot still has', async () => {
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
      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'desc' })
      await flushPromises()

      await pick(wrapper, '1')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', orderBy: '"name" DESC' })
      expect(parquetTable(wrapper).props('sort')).toEqual({ column: 'name', dir: 'desc' })
      expect(wrapper.find('.iceberg-dropped-note').exists()).toBe(false)
    })

    // Both the condition and the sort name the missing column, so the note
    // counts two things gone and not one.
    it('counts a dropped sort beside the dropped conditions', async () => {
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
      await run(wrapper, "name = 'a'")
      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await flushPromises()

      await pick(wrapper, '1')

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', where: '', orderBy: '' })
      // One sentence for the condition, one for the sort.
      const note = wrapper.find('.iceberg-dropped-note').text()
      expect(note).toContain('no column for 1 condition')
      expect(note).toContain('no longer sorted by it')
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
      expect(chips(wrapper).props('columns').map(c => c.name)).toEqual(['id'])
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
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '"id" > 1', snapshotId: '', orderBy: '', url: URL }])
    })

    it('stores the default snapshot as empty when the reader picks it again', async () => {
      loadIcebergRows.mockResolvedValue(firstPage())
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()
      await pick(wrapper, '1')

      await pick(wrapper, '3')

      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '', orderBy: '', url: URL }])
    })

    it('keeps the snapshot on the pages a fetch adds', async () => {
      loadIcebergRows.mockResolvedValue(firstPage({ totalRows: 12000 }))
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      const wrapper = viewer()
      await flushPromises()
      await pick(wrapper, '1')
      loadIcebergRows.mockResolvedValue(firstPage({ totalRows: 12000, loadedRows: 10 }))

      await fetchAll(wrapper)

      expect(loadIcebergRows.mock.calls.at(-1)[1]).toMatchObject({ snapshotId: '1', offset: PAGE })
    })

    it('counts the rows against the snapshot\'s own size, and starts them again', async () => {
      loadIcebergRows.mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(firstPage({ totalRows: 4000 }))
      loadIcebergSnapshots.mockResolvedValue(threeSnapshots())
      countIcebergRows.mockResolvedValueOnce({ count: 205915, exact: true })
        .mockResolvedValueOnce({ count: 4000, exact: true })
      const wrapper = viewer()
      await flushPromises()
      const before = parquetTable(wrapper).props('queryKey')

      await pick(wrapper, '1')

      expect(parquetTable(wrapper).props('totalRows')).toBe(4000)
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
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '1', orderBy: '', url: URL }])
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

    // The box must not claim tiles while the layer holds the preview's rows,
    // and must not claim rows while there are none to hold.
    it('counts the rows the map draws for this preview', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer([icebergAsset(), tiles], { showOnMap: true })
      await flushPromises()

      expect(wrapper.findComponent({ name: 'ShowOnMapToggle' }).props('drawnRows')).toBe(2)
    })

    it('says that the rows are on their way while the first read runs', async () => {
      loadIcebergRows.mockReturnValue(new Promise(() => {}))
      const wrapper = viewer([icebergAsset(), tiles], { showOnMap: true })
      await flushPromises()

      expect(wrapper.find('.show-on-map-state').text()).toBe('(Loading rows)')
    })

    it('says that there is nothing to show when the read failed', async () => {
      loadIcebergRows.mockRejectedValue(new Error('boom'))
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = viewer([icebergAsset(), tiles], { showOnMap: true })
      await flushPromises()

      expect(wrapper.find('.show-on-map-state').text()).toBe('(Nothing to show)')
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
      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '1', orderBy: '', url: URL }])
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

      expect(wrapper.emitted('page-change').at(-1)).toEqual([{ offset: 0, where: '', snapshotId: '', orderBy: '', url: URL }])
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

    it('tells the map to clear when a run starts, before the rows come back', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()
      loadIcebergRows.mockImplementation(() => new Promise(() => {}))

      await run(wrapper, 'id > 1')

      expect(wrapper.emitted('query-start')).toHaveLength(1)
      expect(wrapper.emitted('page-change')).toHaveLength(1)
    })

    it('clears nothing while the reader only edits the chips', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      const wrapper = viewer()
      await flushPromises()

      await setConditions(wrapper, 'id > 1')

      expect(wrapper.emitted('query-start')).toBeUndefined()
    })

    it('tells the map to clear when the reader picks a snapshot', async () => {
      loadIcebergRows.mockResolvedValue(tableData())
      loadIcebergSnapshots.mockResolvedValue(two())
      const wrapper = viewer()
      await flushPromises()

      wrapper.vm.selectSnapshot('1')
      await flushPromises()

      expect(wrapper.emitted('query-start')).toHaveLength(1)
    })

    it('does not clear the map to add a page, or when a query is invalid', async () => {
      loadIcebergRows.mockResolvedValue(firstPage({ totalRows: 12000 }))
      const wrapper = viewer()
      await flushPromises()
      loadIcebergRows.mockResolvedValue(firstPage({ totalRows: 12000, loadedRows: 10 }))
      await fetchAll(wrapper)

      wrapper.vm.conditions = [{ id: 1, kind: 'attribute', enabled: true, column: 'id', valueKind: 'number', op: 'gt', value: 'abc' }]
      await press(wrapper)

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
