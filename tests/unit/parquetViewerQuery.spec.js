import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import ParquetViewer from '../../src/components/ParquetViewer.vue'
import en from '../../src/locales/en/texts.json'
import {
  countMatchingRows, getBboxForRow, loadParquetMetadata, loadParquetRows, loadQueryGeometry,
  resolveParquetGlob,
} from '../../src/utils/parquet'
import { MAX_ROWS } from '../../src/utils/parquetShared'

vi.mock('../../src/utils/parquet', () => ({
  countMatchingRows: vi.fn(),
  createPartitionPlaceholder: vi.fn(),
  findParquetAssets: assets => assets,
  loadParquetMetadata: vi.fn(),
  loadParquetRows: vi.fn(),
  loadQueryGeometry: vi.fn(async () => true),
  getBboxForRow: vi.fn(),
  GLOB_UNRESOLVED: 'globUnresolved',
  isLoadableParquetAsset: () => true,
  isParquetAsset: asset => /\.parquet/i.test(asset.href || ''),
  isPartitionPlaceholder: () => false,
  readMirrorRowTotal: vi.fn(),
  resolveParquetGlob: vi.fn(),
}))

const A = 'https://data.test/a.parquet'
const B = 'https://data.test/b.parquet'
// What a map answers when asked where it is looking: [west, south, east, north].
const VIEW = [-10, -5, 10, 5]
const asset = (key, href) => ({ getKey: () => key, href, title: key })

const tableStub = {
  name: 'ParquetTable',
  props: [
    'columns', 'rows', 'fields', 'totalRows', 'loadedRows', 'sort', 'totalExact', 'counting',
    'sortedWithinLoaded', 'fetching', 'hasMore', 'budgetNote', 'queryKey', 'storageKey',
    'hoveredIndex',
  ],
  emits: ['sort', 'fetch-more', 'hover-row'],
  template: '<div class="parquet-table-stub" />',
}

// `table: 'real'` mounts the component itself, which is what the footer tests
// read the count out of. Everything else stubs it.
const viewer = ({ assets = [asset('a', A)], mapApi = null, table = 'stub' } = {}) => mount(ParquetViewer, {
  props: { assets, mapApi },
  global: {
    plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })],
    stubs: {
      BCollapse: { template: '<div><slot /></div>' },
      BBadge: { template: '<span><slot /></span>' },
      ...(table === 'stub' ? { ParquetTable: tableStub } : {}),
    },
  },
})

const condition = {
  id: 1, kind: 'attribute', enabled: true, column: 'id', valueKind: 'number', op: 'gt', value: '1',
}

const deferred = () => {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

// There is no Run button: writing the conditions is running the query.
async function runQuery(wrapper, conditions = [condition]) {
  wrapper.vm.conditions = conditions
  await nextTick()
}

const rowOptions = (call = -1) => loadParquetRows.mock.calls.at(call)[4]

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  resolveParquetGlob.mockImplementation(async a => ({ url: a.href, partition: null }))
  loadParquetMetadata.mockResolvedValue({
    file: {}, metadata: { num_rows: 2 }, columnNames: ['id'],
    columnFields: [{ name: 'id', type: 'long' }], totalRows: 2,
    geometryColumn: 'geometry', bboxMapping: null, crs: null, crsDefinition: null,
  })
  loadParquetRows.mockResolvedValue({ columns: ['id'], rows: [[1]], totalRows: 2, loadedRows: 1 })
  countMatchingRows.mockResolvedValue({ count: 2, exact: true })
})

afterEach(() => {
  vi.resetAllMocks()
  vi.restoreAllMocks()
})

describe('ParquetViewer query and the map', () => {
  it('clears the map, then tells it the conditions and the file the table read', async () => {
    const wrapper = viewer({ assets: [asset('a', A), asset('b', B)] })
    await flushPromises()
    await wrapper.find('.parquet-asset-select').setValue('b')
    await flushPromises()
    // The preview's own first read is not the reader's query, so the map keeps
    // showing what the collection publishes.
    expect(wrapper.emitted('query-change')).toBeUndefined()

    await runQuery(wrapper)
    await flushPromises()

    expect(wrapper.emitted('query-start')).toHaveLength(1)
    expect(wrapper.emitted('query-change').at(-1)).toEqual([{ conditions: [condition], url: B }])
  })

  it('restores the map when another file is chosen before the first query answers', async () => {
    const wrapper = viewer({ assets: [asset('a', A), asset('b', B)] })
    await flushPromises()
    loadParquetRows.mockImplementationOnce(() => new Promise(() => {}))
    await runQuery(wrapper)
    expect(wrapper.emitted('query-start')).toHaveLength(1)

    await wrapper.find('.parquet-asset-select').setValue('b')
    await flushPromises()

    expect(wrapper.emitted('query-failed')).toHaveLength(1)
    expect(wrapper.emitted('query-change')).toBeUndefined()
  })

  it('ends an applied query when another file is chosen', async () => {
    const wrapper = viewer({ assets: [asset('a', A), asset('b', B)] })
    await flushPromises()
    await runQuery(wrapper)
    await flushPromises()

    await wrapper.find('.parquet-asset-select').setValue('b')
    await flushPromises()

    expect(wrapper.emitted('query-change').at(-1)[0].conditions).toEqual([])
    expect(wrapper.emitted('query-failed')).toBeUndefined()
  })

  describe('the chip bar above the table', () => {
    it('is always on screen, with no Run button and no query toggle', async () => {
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.parquet-chips').exists()).toBe(true)
      expect(wrapper.findComponent({ name: 'ConditionChips' }).exists()).toBe(true)
      expect(wrapper.find('.chip-add').text()).toBe('+ Add filter')
      expect(wrapper.find('.parquet-query-toggle').exists()).toBe(false)
      expect(wrapper.find('.query-run').exists()).toBe(false)
      expect(wrapper.find('.parquet-tabs').exists()).toBe(false)
    })

    it('puts the chips between the toolbar and the table, and the SQL below both', async () => {
      const wrapper = viewer()
      await flushPromises()

      const order = [...wrapper.element.querySelectorAll('.parquet-toolbar, .parquet-chips, .parquet-table-stub, .query-sql')]
        .map(el => el.className.split(' ')[0])
      expect(order).toEqual(['parquet-toolbar', 'parquet-chips', 'parquet-table-stub', 'query-sql'])
    })

    it('shows no chip bar when the file has no columns to query', async () => {
      loadParquetMetadata.mockResolvedValue({
        file: {}, metadata: {}, columnNames: [], columnFields: [], totalRows: 0,
        geometryColumn: null, bboxMapping: null, crs: null, crsDefinition: null,
      })
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.parquet-chips').exists()).toBe(false)
    })

    it('reads the file again with no conditions when the reader clears the chips', async () => {
      const wrapper = viewer()
      await flushPromises()

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.findAll('.chip-label').map(chip => chip.text())).toEqual(['id is greater than 1'])

      await wrapper.find('.chip-clear').trigger('click')
      await flushPromises()

      expect(wrapper.find('.chip-clear').exists()).toBe(false)
      expect(rowOptions().conditions).toEqual([])
      expect(wrapper.emitted('query-change').at(-1)[0].conditions).toEqual([])
    })

    it('shows the message in the chip bar when a Clear fails', async () => {
      const wrapper = viewer()
      await flushPromises()
      await runQuery(wrapper)
      await flushPromises()
      loadParquetRows.mockRejectedValueOnce(new Error('boom'))

      await wrapper.find('.chip-clear').trigger('click')
      await flushPromises()

      expect(wrapper.find('.chip-error').text()).toContain('boom')
    })

    it('says that a query runs while it loads, and that a Clear loads rows', async () => {
      const wrapper = viewer()
      await flushPromises()
      let finish
      loadParquetRows.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))

      await runQuery(wrapper)
      expect(wrapper.find('.parquet-loading .ms-2').text()).toBe('Running query...')
      finish({ columns: ['id'], rows: [[2]], totalRows: 1, loadedRows: 1 })
      await flushPromises()

      loadParquetRows.mockImplementationOnce(() => new Promise(() => {}))
      await wrapper.find('.chip-clear').trigger('click')
      expect(wrapper.find('.parquet-loading .ms-2').text()).toBe('Loading rows (2)...')
    })

    it('shows the rows before the map gets the geometry, and tells the map only after', async () => {
      let release
      const wrapper = viewer()
      await flushPromises()
      loadQueryGeometry.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.find('.parquet-loading').exists()).toBe(false)
      expect(wrapper.findComponent({ name: 'ParquetTable' }).exists()).toBe(true)
      expect(wrapper.emitted('query-change')).toBeUndefined()
      expect(loadQueryGeometry).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'geometry', expect.anything(), expect.objectContaining({
        url: A, conditions: [condition],
      }))

      release(true)
      await flushPromises()

      expect(wrapper.emitted('query-change').at(-1)).toEqual([{ conditions: [condition], url: A }])
    })

    it('still tells the map when the geometry read fails', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const wrapper = viewer()
      await flushPromises()
      loadQueryGeometry.mockRejectedValueOnce(new Error('boom'))

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.emitted('query-change').at(-1)).toEqual([{ conditions: [condition], url: A }])
    })

    it('shows the message in the chip bar when the query fails', async () => {
      const wrapper = viewer()
      await flushPromises()
      loadParquetRows.mockRejectedValueOnce(new Error('boom'))

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.find('.chip-error').text()).toContain('boom')
    })

    it('says that the query reads too much of the file when the byte budget stopped it', async () => {
      const wrapper = viewer()
      await flushPromises()
      loadParquetRows.mockRejectedValueOnce(Object.assign(new Error('over the budget'), {
        code: 'byteBudget', bytes: 120_000_000, maxBytes: 50_000_000,
      }))

      await runQuery(wrapper)
      await flushPromises()

      const message = wrapper.find('.chip-error').text()
      expect(message).toContain('reads too much of the file')
      expect(message).toContain('120 MB')
      expect(message).toContain('50.0 MB')
      // Not the generic "failed to load" message.
      expect(message).not.toContain('over the budget')
    })
  })

  // The preview answers before the reader asks. With a map that knows where it
  // is looking and a geometry column to compare against, that answer is the map
  // view; without either it is the first rows of the file.
  describe('the zero-click default query', () => {
    it('reads the map view on open, and tells the map nothing about it', async () => {
      const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
      await flushPromises()

      expect(loadParquetRows).toHaveBeenCalledTimes(1)
      expect(rowOptions().conditions).toEqual([
        expect.objectContaining({ kind: 'extent', enabled: true, column: 'geometry', bbox: VIEW }),
      ])
      expect(rowOptions().limit).toBe(100)
      expect(wrapper.emitted('query-change')).toBeUndefined()
      expect(wrapper.emitted('query-start')).toBeUndefined()
      expect(wrapper.find('.parquet-table-stub').exists()).toBe(true)
    })

    it('carries the map view as a chip the reader can switch off but not remove', async () => {
      const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
      await flushPromises()

      const chip = wrapper.find('.chip-extent')
      expect(chip.find('.chip-label').text()).toBe('Map view')
      expect(chip.find('.chip-remove').exists()).toBe(false)
      expect(chip.find('.chip-toggle').element.checked).toBe(true)
      // The extent chip is the preview's own, so there is nothing to clear yet.
      expect(wrapper.find('.chip-clear').exists()).toBe(false)
    })

    it('reads the first rows unconditioned when the page has no map', async () => {
      const wrapper = viewer()
      await flushPromises()

      expect(rowOptions().conditions).toEqual([])
      expect(wrapper.find('.chip-extent').exists()).toBe(false)
    })

    it('reads the first rows unconditioned when the map knows no view yet', async () => {
      const wrapper = viewer({ mapApi: { getBounds: () => null } })
      await flushPromises()

      expect(rowOptions().conditions).toEqual([])
      expect(wrapper.find('.chip-extent').exists()).toBe(false)
    })

    // The chip holds a box in lon/lat, and the engine compares it with the
    // column's own numbers. A column in a projected CRS holds metres, so such a
    // box matches nothing at all: the table would go blank over data the tiles
    // plainly show. The preview filters by shape only where the two agree.
    it('reads the first rows unconditioned when the geometry is not in lon/lat', async () => {
      loadParquetMetadata.mockResolvedValue({
        file: {}, metadata: { num_rows: 2 }, columnNames: ['id'],
        columnFields: [{ name: 'id', type: 'long' }], totalRows: 2,
        geometryColumn: 'geometry', bboxMapping: null, crs: 'EPSG:26911', crsDefinition: {},
      })
      const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
      await flushPromises()

      expect(rowOptions().conditions).toEqual([])
      expect(wrapper.find('.chip-extent').exists()).toBe(false)
      // And there is no area to draw either, for the same reason.
      expect(wrapper.vm.canDrawArea).toBe(false)
    })

    it('reads the first rows unconditioned when the file has no geometry column', async () => {
      loadParquetMetadata.mockResolvedValue({
        file: {}, metadata: { num_rows: 2 }, columnNames: ['id'],
        columnFields: [{ name: 'id', type: 'long' }], totalRows: 2,
        geometryColumn: null, bboxMapping: null, crs: null, crsDefinition: null,
      })
      const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
      await flushPromises()

      expect(rowOptions().conditions).toEqual([])
      expect(wrapper.find('.chip-extent').exists()).toBe(false)
    })
  })

  describe('the row count under the table', () => {
    // The table is an async component, so its own module has to land before
    // the footer it renders can be read.
    const liveViewer = async (options) => {
      const wrapper = viewer({ ...options, table: 'real' })
      await flushPromises()
      await vi.dynamicImportSettled()
      await flushPromises()
      return wrapper
    }

    it('counts beside the first page rather than before it', async () => {
      const count = deferred()
      countMatchingRows.mockReturnValueOnce(count.promise)
      const wrapper = await liveViewer()

      // The table is on screen while the count is still scanning the file.
      // The number beside it is a lower bound until the scan answers. Nobody
      // has counted the matches yet, so an exact total would be a claim the
      // viewer cannot make.
      expect(wrapper.find('.parquet-table-footer').exists()).toBe(true)
      expect(wrapper.find('.parquet-counting').exists()).toBe(true)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 1 of 2+ rows')

      count.resolve({ count: 57, exact: true })
      await flushPromises()

      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 1 of 57 rows')
      expect(wrapper.find('.parquet-counting').exists()).toBe(false)
    })

    it('shows a count the byte budget cut short as a lower bound', async () => {
      countMatchingRows.mockResolvedValue({ count: 1000, exact: false })
      const wrapper = await liveViewer()

      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 1 of 1,000+ rows')
    })

    it('counts every matching row as the whole table when the page holds them all', async () => {
      loadParquetRows.mockResolvedValue({ columns: ['id'], rows: [[1]], totalRows: 2, loadedRows: 2 })
      countMatchingRows.mockResolvedValue({ count: 2, exact: true })
      const wrapper = await liveViewer()

      expect(wrapper.find('.parquet-row-count').text()).toBe('2 rows')
    })

    it('aborts the count of a query the reader has moved on from', async () => {
      const wrapper = viewer()
      await flushPromises()
      const first = countMatchingRows.mock.calls[0][0].signal
      expect(first.aborted).toBe(false)

      await runQuery(wrapper)
      await flushPromises()

      expect(first.aborted).toBe(true)
      expect(countMatchingRows.mock.calls[1][0].conditions).toEqual([condition])
    })

    // A failed count is a label the viewer never got, so the footer falls back
    // to the file's own total. That is not the number of matching rows, and it
    // must not read as one.
    it('leaves the table alone when the count fails, and claims no exact total', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      countMatchingRows.mockRejectedValue(new Error('boom'))
      const wrapper = await liveViewer()

      expect(wrapper.vm.matchCount).toBeNull()
      expect(wrapper.vm.totalExact).toBe(false)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 1 of 2+ rows')
      expect(wrapper.find('.parquet-error').exists()).toBe(false)
    })

    // Two scans of the file are in flight and the slower one is of the query
    // the reader has left behind. Its number describes rows that are no longer
    // the result, so it must not be the number under the table.
    it('keeps the displayed number when a stale count answers after a newer one', async () => {
      const stale = deferred()
      countMatchingRows.mockReturnValueOnce(stale.promise)
      const wrapper = await liveViewer()

      countMatchingRows.mockResolvedValueOnce({ count: 7, exact: true })
      await runQuery(wrapper)
      await flushPromises()
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 1 of 7 rows')

      stale.resolve({ count: 4000, exact: true })
      await flushPromises()

      expect(wrapper.vm.matchCount).toBe(7)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 1 of 7 rows')
    })

    // The sort between the read and the table is another await. A read the
    // reader has moved on from can be inside it when the next read starts, and
    // it used to write its rows and its totals anyway: the footer showed the
    // old query's 100 rows as the new query's total, seconds after the new
    // count had already answered.
    it('drops a first batch that answers after a newer read started', async () => {
      const wrapper = await liveViewer()
      const current = wrapper.vm.tableData

      // The batch of a read that is inside the sort when the next read starts.
      // Driven at this level because the window is the sort itself: a whole
      // query through the mocks would land on one side of it or the other.
      const landing = wrapper.vm.takeFirstBatch(
        { columns: ['id'], rows: [[1], [2], [3]], totalRows: 100, loadedRows: 3 },
        new AbortController(),
        [],
      )
      wrapper.vm.loadId += 1
      await landing
      await flushPromises()

      expect(wrapper.vm.tableData).toBe(current)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 1 of 2 rows')
    })

    // The table keeps the last result on screen while the next read runs, so
    // for a moment the rows and the count belong to different queries. The
    // footer counted the old rows against the new total and contradicted
    // itself: "Showing 200 of 57+ rows", and a stale "100+" where the count
    // had not answered yet. While the two disagree it counts the rows alone.
    it('counts the rows alone while they answer the query before this one', async () => {
      const slow = deferred()
      const wrapper = await liveViewer()
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 1 of 2 rows')

      loadParquetRows.mockReturnValueOnce(slow.promise)
      countMatchingRows.mockResolvedValueOnce({ count: 5, exact: true })
      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.vm.rowsStale).toBe(true)
      expect(wrapper.find('.parquet-row-count').text()).toBe('1 row')

      slow.resolve({ columns: ['id'], rows: [[2]], totalRows: 2, loadedRows: 1 })
      await flushPromises()

      expect(wrapper.vm.rowsStale).toBe(false)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 1 of 5 rows')
    })

    // Filter B's rows beside filter A's count is the one thing the footer must
    // never show, so the count goes as the new read starts.
    it('forgets the count of the query the reader has left behind', async () => {
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.vm.matchCount).toBe(2)

      countMatchingRows.mockReturnValueOnce(deferred().promise)
      await runQuery(wrapper)

      expect(wrapper.vm.matchCount).toBeNull()
      expect(wrapper.vm.totalExact).toBe(false)
    })
  })

  describe('the SQL disclosure under the table', () => {
    const sqlText = async (wrapper) => {
      await wrapper.find('.query-sql-toggle').trigger('click')
      return wrapper.find('.query-sql-text').text()
    }

    it('is shut until the reader opens it', async () => {
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.query-sql').exists()).toBe(true)
      expect(wrapper.find('.query-sql-toggle').attributes('aria-expanded')).toBe('false')
      expect(wrapper.find('.query-sql-text').exists()).toBe(false)
    })

    it('holds the statement the chips built, over the file the table read', async () => {
      const wrapper = viewer()
      await flushPromises()
      await runQuery(wrapper)
      await flushPromises()

      expect(await sqlText(wrapper)).toBe([
        'SELECT "id"',
        `FROM '${A}'`,
        'WHERE "id" > 1',
        'LIMIT 100',
      ].join('\n'))
    })

    it('names the map view as a spatial filter in the statement', async () => {
      const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
      await flushPromises()

      expect(await sqlText(wrapper))
        .toContain('WHERE ST_INTERSECTS("geometry", ST_MAKEENVELOPE(-10, -5, 10, 5))')
    })

    it('adds the ORDER BY once the reader sorts a column', async () => {
      const wrapper = viewer()
      await flushPromises()
      wrapper.findComponent({ name: 'ParquetTable' }).vm.$emit('sort', { column: 'id', dir: 'desc' })
      await flushPromises()

      expect(await sqlText(wrapper)).toBe([
        'SELECT "id"',
        `FROM '${A}'`,
        'ORDER BY "id" DESC',
        'LIMIT 100',
      ].join('\n'))
    })
  })

  describe('a header sort', () => {
    // The viewer orders the rows itself rather than ask the loader to: one
    // pass has to cover the first batch and every batch the scroll appends, so
    // it cannot live inside the call that reads the first one.
    it('puts the order in the query state and reads the file again in it', async () => {
      const wrapper = viewer()
      await flushPromises()

      wrapper.findComponent({ name: 'ParquetTable' }).vm.$emit('sort', { column: 'id', dir: 'asc' })
      await flushPromises()

      expect(wrapper.vm.query.sort).toEqual({ column: 'id', dir: 'asc' })
      expect(loadParquetRows).toHaveBeenCalledTimes(2)
      expect(rowOptions()).toEqual(expect.objectContaining({
        conditions: [], limit: 100, ceiling: MAX_ROWS, feed: true,
      }))
      expect(rowOptions().sort).toBeUndefined()
      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('sort'))
        .toEqual({ column: 'id', dir: 'asc' })
    })

    it('tells the table that the order covers the loaded rows alone', async () => {
      const wrapper = viewer()
      await flushPromises()
      wrapper.findComponent({ name: 'ParquetTable' }).vm.$emit('sort', { column: 'id', dir: 'asc' })
      await flushPromises()

      // One of the two matching rows is loaded, so the order is over a part.
      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('sortedWithinLoaded')).toBe(true)
    })

    it('returns to the file order on the third click of a header', async () => {
      const wrapper = viewer()
      await flushPromises()
      const table = () => wrapper.findComponent({ name: 'ParquetTable' })
      table().vm.$emit('sort', null)
      await flushPromises()

      expect(wrapper.vm.query.sort).toBeNull()
      expect(table().props('sort')).toBeNull()
    })
  })
})

// A feed of batches, as `loadParquetRows` hands one back when it is asked for
// one. `queue` is what each `next()` answers, in turn; anything past it is the
// end of the read.
const fakeFeed = (queue = []) => {
  const pending = [...queue]
  const feed = {
    done: false,
    calls: [],
    async next(size) {
      feed.calls.push(size)
      const batch = pending.shift() ?? { rows: [], indexes: null, more: false, done: true }
      feed.done = Boolean(batch.done)
      return batch
    },
  }
  return feed
}

describe('ParquetViewer scrolling for more rows', () => {
  const table = wrapper => wrapper.findComponent({ name: 'ParquetTable' })

  // The first batch and the feed the rest of the read comes from, as the
  // loader returns them for `feed: true`.
  const firstBatch = (feed, rows = [[1]]) => {
    loadParquetRows.mockResolvedValue({
      columns: ['id'], rows, totalRows: 1000, loadedRows: rows.length, feed,
    })
    return feed
  }

  const scroll = async (wrapper) => {
    table(wrapper).vm.$emit('fetch-more')
    await flushPromises()
  }

  it('arms the scroll while the read has more to give, and reads a batch at a time', async () => {
    const feed = firstBatch(fakeFeed([{ rows: [[2]], indexes: null, more: true, done: false }]))
    const wrapper = viewer()
    await flushPromises()
    expect(table(wrapper).props('hasMore')).toBe(true)

    await scroll(wrapper)

    // DEFAULT_LIMIT: the batch size is the query's own row cap.
    expect(feed.calls).toEqual([100])
  })

  it('appends the batch to the rows the table holds', async () => {
    firstBatch(fakeFeed([{ rows: [[2], [3]], indexes: null, more: true, done: false }]))
    const wrapper = viewer()
    await flushPromises()
    expect(table(wrapper).props('rows')).toEqual([[1]])

    await scroll(wrapper)

    expect(table(wrapper).props('rows')).toEqual([[1], [2], [3]])
    expect(table(wrapper).props('loadedRows')).toBe(3)
    // One read of the file, continued — not a second read of it.
    expect(loadParquetRows).toHaveBeenCalledTimes(1)
  })

  it('reads one batch at a time, however often the table asks', async () => {
    const batch = deferred()
    const feed = firstBatch(fakeFeed())
    feed.next = (size) => {
      feed.calls.push(size)
      return batch.promise
    }
    const wrapper = viewer()
    await flushPromises()

    table(wrapper).vm.$emit('fetch-more')
    table(wrapper).vm.$emit('fetch-more')
    await nextTick()

    expect(feed.calls).toHaveLength(1)
    expect(table(wrapper).props('fetching')).toBe(true)
    batch.resolve({ rows: [[2]], indexes: null, more: false, done: true })
    await flushPromises()
    expect(table(wrapper).props('fetching')).toBe(false)
  })

  // The chip the reader changed is the query now. A batch of the read they
  // left behind describes rows that are no longer the result.
  it('drops a batch whose query has been replaced', async () => {
    const batch = deferred()
    const feed = firstBatch(fakeFeed())
    feed.next = () => batch.promise
    const wrapper = viewer()
    await flushPromises()
    table(wrapper).vm.$emit('fetch-more')
    await nextTick()

    loadParquetRows.mockResolvedValue({
      columns: ['id'], rows: [[9]], totalRows: 1, loadedRows: 1, rowIndexes: [0],
      matchedAll: true, feed: fakeFeed(),
    })
    await runQuery(wrapper)
    await flushPromises()
    batch.resolve({ rows: [[2]], indexes: null, more: true, done: false })
    await flushPromises()

    expect(table(wrapper).props('rows')).toEqual([[9]])
    expect(table(wrapper).props('fetching')).toBe(false)
  })

  // The read the reader left behind is still running, and the read that
  // replaced it has not answered yet. A batch used to land in that window. It
  // was judged against the live query and the live controller, both of which
  // the chip edit had already replaced.
  describe('a batch that lands after a chip edit', () => {
    // The batch in flight, with the next read deliberately left pending.
    const chipEditMidBatch = async (wrapper, batch) => {
      const feed = firstBatch(fakeFeed())
      feed.next = () => batch.promise
      loadParquetRows.mockResolvedValue({
        columns: ['id'], rows: [[1]], totalRows: 1000, loadedRows: 1, feed,
      })
      await flushPromises()
      table(wrapper).vm.$emit('fetch-more')
      await nextTick()
      loadParquetRows.mockImplementationOnce(() => new Promise(() => {}))
      await runQuery(wrapper)
      loadQueryGeometry.mockClear()
    }

    it('goes nowhere, and above all not under the new query', async () => {
      const batch = deferred()
      const wrapper = viewer()
      await chipEditMidBatch(wrapper, batch)
      const changes = wrapper.emitted('rows-change').length

      batch.resolve({ rows: [[2]], indexes: null, more: true, done: false })
      await flushPromises()

      // The geometry read is what remembers the rows for the map, by the query
      // they matched. Under the new query these rows are the old filter's.
      expect(loadQueryGeometry).not.toHaveBeenCalled()
      expect(wrapper.emitted('rows-change')).toHaveLength(changes)
      expect(table(wrapper).props('rows')).toEqual([[1]])
    })

    it('paints no error when the chip edit aborted it', async () => {
      const batch = deferred()
      const wrapper = viewer()
      await chipEditMidBatch(wrapper, batch)

      batch.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      await flushPromises()

      // "Failed to load parquet data: Aborted" under a result the reader is
      // reading is the viewer blaming the file for its own bookkeeping.
      expect(wrapper.vm.validationError).toBeNull()
      expect(wrapper.find('.chip-error').exists()).toBe(false)
    })
  })

  // The map-view chip re-reads the file on every settled camera move. Without
  // the spinner over the table, every pan destroys and rebuilds the table. The
  // scroll position goes with it, and so does an open column picker.
  it('keeps the table on screen while the next read runs', async () => {
    firstBatch(fakeFeed())
    const wrapper = viewer()
    await flushPromises()
    loadParquetRows.mockImplementationOnce(() => new Promise(() => {}))

    await runQuery(wrapper)

    expect(table(wrapper).exists()).toBe(true)
    expect(wrapper.find('.parquet-loading-veil').exists()).toBe(true)
  })

  it('stops the scroll when the read reaches the end of the result', async () => {
    firstBatch(fakeFeed([{ rows: [[2]], indexes: null, more: false, done: true }]))
    const wrapper = viewer()
    await flushPromises()

    await scroll(wrapper)

    expect(table(wrapper).props('hasMore')).toBe(false)
    expect(table(wrapper).props('budgetNote')).toBeNull()
  })

  // A byte budget is not a failed read: the rows the table holds are the rows
  // the budget allowed, and the table says so beside the count.
  it('stops the scroll at the byte budget and says why', async () => {
    firstBatch(fakeFeed([{ rows: [], indexes: null, overBytes: 80 * 1024 * 1024 }]))
    const wrapper = viewer()
    await flushPromises()

    await scroll(wrapper)

    expect(table(wrapper).props('hasMore')).toBe(false)
    expect(table(wrapper).props('budgetNote')).toContain('83.9 MB')
    expect(table(wrapper).props('rows')).toEqual([[1]])
  })

  // The loader hands back the rows it had already decoded together with the
  // overrun. Throwing them away is throwing away bytes already paid for.
  it('keeps the rows an over-budget batch had already decoded', async () => {
    firstBatch(fakeFeed([{ rows: [[2], [3]], indexes: null, overBytes: 80 * 1024 * 1024 }]))
    const wrapper = viewer()
    await flushPromises()

    await scroll(wrapper)

    expect(table(wrapper).props('rows')).toEqual([[1], [2], [3]])
    expect(table(wrapper).props('loadedRows')).toBe(3)
    expect(table(wrapper).props('hasMore')).toBe(false)
    expect(table(wrapper).props('budgetNote')).toContain('83.9 MB')
  })

  it('keeps the rows on screen when a batch fails, and stops asking for more', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const feed = firstBatch(fakeFeed())
    feed.next = () => Promise.reject(new Error('boom'))
    const wrapper = viewer()
    await flushPromises()

    await scroll(wrapper)

    expect(table(wrapper).props('rows')).toEqual([[1]])
    expect(table(wrapper).props('hasMore')).toBe(false)
    expect(wrapper.vm.validationError).toContain('boom')
  })

  // An order established within a batch would interleave the batches, so the
  // ORDER BY pass runs again over the whole loaded set as each one lands.
  it('re-sorts the loaded rows when a batch lands', async () => {
    // More rows match than the table will hold, so the order covers a part of
    // the result and the footer has to say so.
    countMatchingRows.mockResolvedValue({ count: 1000, exact: true })
    loadParquetRows.mockResolvedValue({
      columns: ['id'], rows: [[3]], totalRows: 1000, loadedRows: 1,
      feed: fakeFeed([{ rows: [[1], [2]], indexes: null, more: true, done: false }]),
    })
    const wrapper = viewer()
    await flushPromises()
    table(wrapper).vm.$emit('sort', { column: 'id', dir: 'asc' })
    await flushPromises()

    await scroll(wrapper)

    expect(table(wrapper).props('rows')).toEqual([[1], [2], [3]])
    expect(table(wrapper).props('sortedWithinLoaded')).toBe(true)
  })

  // Phase 3 draws the loaded rows on the map, so it has to hear about every
  // change to them and not only about a new query.
  it('says that the loaded rows changed, for the first batch and for each append', async () => {
    firstBatch(fakeFeed([{ rows: [[2]], indexes: null, more: true, done: false }]))
    const wrapper = viewer()
    await flushPromises()
    expect(wrapper.emitted('rows-change')).toHaveLength(1)

    await scroll(wrapper)

    const changes = wrapper.emitted('rows-change')
    expect(changes).toHaveLength(2)
    expect(changes.at(-1)[0]).toMatchObject({
      url: A, rows: [[1], [2]], columns: ['id'], loadedRows: 2, done: false,
    })
  })

  // A new result set is not more of the old one, and the table scrolls back to
  // the top when this changes.
  it('names the result set so the table can tell a new one from more of the old', async () => {
    firstBatch(fakeFeed([{ rows: [[2]], indexes: null, more: true, done: false }]))
    const wrapper = viewer()
    await flushPromises()
    const first = table(wrapper).props('queryKey')

    await scroll(wrapper)
    expect(table(wrapper).props('queryKey')).toBe(first)

    await runQuery(wrapper)
    await flushPromises()
    expect(table(wrapper).props('queryKey')).not.toBe(first)
  })

  // The chips filter the file, not the table: a column the reader hid is still
  // a column they can ask about.
  it('offers every schema column to the chips, whatever the table shows', async () => {
    loadParquetMetadata.mockResolvedValue({
      file: {}, metadata: { num_rows: 2 }, columnNames: ['id', 'name'],
      columnFields: [{ name: 'id', type: 'long' }, { name: 'name', type: 'string' }],
      totalRows: 2, geometryColumn: 'geometry', bboxMapping: null, crs: null, crsDefinition: null,
    })
    firstBatch(fakeFeed())
    const wrapper = viewer()
    await flushPromises()

    expect(table(wrapper).props('columns')).toEqual(['id'])
    expect(wrapper.vm.queryColumns.map(c => c.name)).toEqual(['id', 'name'])
    expect(table(wrapper).props('fields').map(f => f.name)).toEqual(['id', 'name'])
  })

  it('keeps one table column choice out of another', async () => {
    firstBatch(fakeFeed())
    const wrapper = viewer({ assets: [asset('a', A), asset('b', B)] })
    await flushPromises()
    const first = table(wrapper).props('storageKey')
    expect(first).toContain('a')

    await wrapper.find('.parquet-asset-select').setValue('b')
    await flushPromises()

    expect(table(wrapper).props('storageKey')).not.toBe(first)
  })
})

// Reading the geometry of the rows is the expensive half of a query, and the
// table has no use for it: its cell for the geometry column is a zoom button.
// So it happens when, and only when, the rows are bound for the map.
describe('handing the rows to the map', () => {
  const table = wrapper => wrapper.findComponent({ name: 'ParquetTable' })

  const withFeed = (queue = [], rows = [[1]], indexes = [4]) => {
    loadParquetRows.mockResolvedValue({
      columns: ['id'], rows, rowIndexes: indexes, totalRows: 1000, loadedRows: rows.length,
      feed: fakeFeed(queue),
    })
  }

  // A collection with tiles and a clear box: the map shows what the collection
  // publishes, so nothing reads geometry for it.
  it('reads no geometry while the map is showing the tiles', async () => {
    withFeed()
    const wrapper = viewer({ assets: [asset('a', A), asset('t', 'https://data.test/t.pmtiles')], mapApi: { getBounds: () => VIEW } })
    await flushPromises()

    expect(loadQueryGeometry).not.toHaveBeenCalled()
    expect(wrapper.emitted('rows-change')).toHaveLength(1)
  })

  it('reads it as soon as the reader sets the box', async () => {
    withFeed()
    const wrapper = viewer({ assets: [asset('a', A), asset('t', 'https://data.test/t.pmtiles')], mapApi: { getBounds: () => VIEW } })
    await flushPromises()

    await wrapper.setProps({ showOnMap: true })
    await flushPromises()

    expect(loadQueryGeometry).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('rows-change')).toHaveLength(2)
  })

  // Without tiles there is nothing else for the map to draw, so the rows of the
  // default query are already bound for it.
  it('reads it with no box at all when the collection has no tiles', async () => {
    withFeed()
    viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()

    expect(loadQueryGeometry).toHaveBeenCalledTimes(1)
  })

  it('reads the geometry of every batch a scroll appends', async () => {
    withFeed([{ rows: [[2]], indexes: [9], more: false, done: true }])
    const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()
    loadQueryGeometry.mockClear()

    table(wrapper).vm.$emit('fetch-more')
    await flushPromises()

    expect(loadQueryGeometry).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('rows-change').at(-1)[0]).toMatchObject({
      loadedRows: 2, rowIndexes: [4, 9], done: true,
    })
  })

  // The map view is the default query, so the first read of a large file
  // already skips the row groups the view cannot touch.
  it('prunes row groups by the box the query filters on', async () => {
    withFeed()
    loadParquetMetadata.mockResolvedValue({
      file: {}, metadata: { num_rows: 2 }, columnNames: ['id'],
      columnFields: [{ name: 'id', type: 'long' }], totalRows: 2,
      geometryColumn: 'geometry',
      bboxMapping: { xmin: 'bbox.xmin', ymin: 'bbox.ymin', xmax: 'bbox.xmax', ymax: 'bbox.ymax' },
      crs: null, crsDefinition: null,
    })
    viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()

    expect(rowOptions()).toMatchObject({ bbox: VIEW })
    expect(countMatchingRows.mock.calls.at(-1)[0]).toMatchObject({ bbox: VIEW })
  })

  it('asks for no pruning when the file declares no covering columns', async () => {
    withFeed()
    viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()

    expect(rowOptions().bbox).toBeNull()
  })

  // A filtered read holds rows from all over the file, so a row's place in the
  // table is not its place in the file — and the feature id is the latter.
  it('tells a row of the table and a shape on the map apart by file position', async () => {
    withFeed([], [[1], [2]], [4, 9])
    const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()

    expect(wrapper.vm.featureIdForRow(1)).toBe(9)
    expect(wrapper.vm.rowForFeature(9)).toBe(1)
    expect(wrapper.vm.rowForFeature(7)).toBeNull()
    expect(wrapper.vm.hoveredRow).toBeNull()

    await wrapper.setProps({ hoveredFeature: 9 })
    expect(wrapper.vm.hoveredRow).toBe(1)
    expect(table(wrapper).props('hoveredIndex')).toBe(1)
  })

  it('carries the file positions through a sort when the loader gave them', async () => {
    withFeed([], [[3], [1]], [4, 9])
    const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()

    table(wrapper).vm.$emit('sort', { column: 'id', dir: 'asc' })
    await flushPromises()

    expect(table(wrapper).props('rows')).toEqual([[1], [3]])
    // Row 0 of the table is the row that sat at file position 9.
    expect(wrapper.vm.featureIdForRow(0)).toBe(9)
    expect(wrapper.vm.rowForFeature(4)).toBe(1)
  })

  // An unfiltered read holds the file's first rows in the file's own order. A
  // row's place in the table is then its place in the file, until a sort moves
  // the rows. Nothing records where they came from, and a guess would send the
  // zoom button to another row's geometry.
  it('names no file position for a sorted read the loader gave none for', async () => {
    loadParquetRows.mockResolvedValue({
      columns: ['id'], rows: [[3], [1]], rowIndexes: undefined, totalRows: 1000, loadedRows: 2,
      feed: fakeFeed(),
    })
    const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()
    expect(wrapper.vm.featureIdForRow(1)).toBe(1)

    table(wrapper).vm.$emit('sort', { column: 'id', dir: 'asc' })
    await flushPromises()

    expect(table(wrapper).props('rows')).toEqual([[1], [3]])
    expect(wrapper.vm.featureIdForRow(0)).toBeNull()
    expect(wrapper.vm.rowForFeature(0)).toBeNull()
    expect(wrapper.vm.hoveredRow).toBeNull()
    // No linkage means no linkage: the map is told of no feature ids either.
    expect(wrapper.emitted('rows-change').at(-1)[0].rowIndexes).toBeNull()

    await wrapper.vm.onZoomToFeature({ origIndex: 0, bbox: null })
    expect(getBboxForRow).not.toHaveBeenCalled()
  })
})
