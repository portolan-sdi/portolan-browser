import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import ParquetViewer from '../../src/components/ParquetViewer.vue'
import en from '../../src/locales/en/texts.json'
import { getBboxForRow, loadParquetMetadata, resolveParquetGlob } from '../../src/utils/parquet'
import {
  countWorkingSet, estimateWorkingSet, readRowGeometries, readWorkingSet, MAX_WORKING_SET_BYTES,
} from '../../src/utils/parquetWorkingSet'
import {
  FETCH_ALL_BYTE_FACTOR, MAX_MAP_FEATURES, MAX_QUERY_ROWS, QUERY_TARGET_ROWS,
} from '../../src/utils/parquetShared'

vi.mock('../../src/utils/parquet', () => ({
  createPartitionPlaceholder: vi.fn(),
  findParquetAssets: assets => assets,
  loadParquetMetadata: vi.fn(),
  getBboxForRow: vi.fn(),
  GLOB_UNRESOLVED: 'globUnresolved',
  isLoadableParquetAsset: () => true,
  isParquetAsset: asset => /\.parquet/i.test(asset.href || ''),
  isPartitionPlaceholder: () => false,
  readMirrorRowTotal: vi.fn(),
  resolveParquetGlob: vi.fn(),
}))

// The engine is mocked, but `rowRefKey` and the byte budget are not: the viewer
// keys its geometry map with the one and spends against the other, so a stub of
// either would let the two sides of that contract drift apart.
vi.mock('../../src/utils/parquetWorkingSet', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    countWorkingSet: vi.fn(),
    estimateWorkingSet: vi.fn(),
    readRowGeometries: vi.fn(),
    readWorkingSet: vi.fn(),
  }
})

const A = 'https://data.test/a.parquet'
const B = 'https://data.test/b.parquet'
// What a map answers when asked where it is looking: [west, south, east, north].
const VIEW = [-10, -5, 10, 5]
const asset = (key, href) => ({ getKey: () => key, href, title: key })

const tableStub = {
  name: 'ParquetTable',
  props: [
    'columns', 'rows', 'fields', 'totalRows', 'loadedRows', 'sort', 'totalExact', 'counting',
    'complete', 'sorting', 'partitionNote', 'canFetchAll', 'budgetNote', 'queryKey', 'storageKey',
    'hoveredIndex', 'running',
  ],
  emits: ['sort', 'fetch-all', 'hover-row'],
  template: '<div class="parquet-table-stub" />',
}

// `table: 'real'` mounts the component itself, which is what the footer tests
// read the count out of. Everything else stubs it.
const viewer = ({
  assets = [asset('a', A)], mapApi = null, table = 'stub', ...props
} = {}) => mount(ParquetViewer, {
  props: { assets, mapApi, ...props },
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

/**
 * One working set, as `readWorkingSet` answers with one.
 *
 * `rows` are row objects, and `indexes` their `{ file, index }` identities in
 * the order they were read.
 */
const workingSet = ({
  rows = [{ id: 1 }], file = A, indexes = null, columns = ['id'], complete = true,
  partitions = 1, geometryColumn = 'geometry', ...rest
} = {}) => ({
  rows,
  indexes: indexes ?? rows.map((_, index) => ({ file, index })),
  columns,
  totalMatched: { count: rows.length, exact: complete },
  scanned: { rowGroups: 1, partitions, bytes: 2048 },
  complete,
  sources: [{ url: file, file: {}, metadata: { num_rows: 2 } }],
  unopened: [],
  reprojected: null,
  geometryColumn,
  reason: null,
  ...rest,
})

const metadataOf = (extra = {}) => ({
  file: {}, metadata: { num_rows: 2 }, columnNames: ['id'],
  columnFields: [{ name: 'id', type: 'long' }], totalRows: 2,
  geometryColumn: 'geometry', bboxMapping: null, crs: null, crsDefinition: null,
  ...extra,
})

// Editing the chips drafts the query. Running it is the reader's own click, so
// a test that wants rows for a filter has to do both.
async function runQuery(wrapper, conditions = [condition]) {
  wrapper.vm.conditions = conditions
  await nextTick()
  const run = wrapper.findComponent({ name: 'ConditionChips' })
  if (run.exists()) {
    run.vm.$emit('run')
  } else {
    await wrapper.vm.runRequested()
  }
  await nextTick()
}

// What the last read was asked for.
const readOptions = (call = -1) => readWorkingSet.mock.calls.at(call)[0]

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  resolveParquetGlob.mockImplementation(async a => ({
    url: a.href, files: [a.href], expandAll: null, partition: null,
  }))
  loadParquetMetadata.mockImplementation(async () => metadataOf())
  estimateWorkingSet.mockReturnValue({ bytes: 2048, seconds: 1, slow: false, rows: 2 })
  readWorkingSet.mockImplementation(async () => workingSet())
  readRowGeometries.mockImplementation(async () => ({ geometries: new Map() }))
  countWorkingSet.mockResolvedValue({ count: 2, exact: true })
})

afterEach(() => {
  vi.resetAllMocks()
  vi.restoreAllMocks()
})

describe('ParquetViewer: one run, one working set', () => {
  // The preview answers before the reader asks, so the table is never empty.
  // That one run is unconditioned: the collection's own first rows, which is
  // what someone who has just opened a table is looking at.
  describe('the default load', () => {
    it('reads the first rows with no conditions and asks the map for nothing', async () => {
      const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
      await flushPromises()

      expect(readWorkingSet).toHaveBeenCalledTimes(1)
      expect(readOptions()).toMatchObject({
        conditions: [], targetRows: QUERY_TARGET_ROWS, maxRows: MAX_QUERY_ROWS,
        maxBytes: MAX_WORKING_SET_BYTES,
      })
      // Not the reader's query, so the map is left as it was found and the
      // "Show on map" box is not asked for.
      expect(wrapper.emitted('query-start')).toBeUndefined()
      expect(wrapper.emitted('request-show-on-map')).toBeUndefined()
      expect(wrapper.find('.parquet-table-stub').exists()).toBe(true)
    })

    // The camera used to be the default filter. A reader who opens a table and
    // sees no rows cannot tell a filter from a broken file.
    it('carries no chip at all, whatever the map is showing', async () => {
      const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
      await flushPromises()

      expect(wrapper.vm.conditions).toEqual([])
      expect(wrapper.findAll('.chip-label')).toHaveLength(0)
      expect(wrapper.find('.chip-clear').exists()).toBe(false)
    })

    it('shares one request budget with every partition the preview opens', async () => {
      const wrapper = viewer()
      await flushPromises()

      expect(readOptions().limiter).toBe(wrapper.vm.limiter)
      expect(loadParquetMetadata.mock.calls[0][1].limiter).toBe(wrapper.vm.limiter)
    })
  })

  // Nothing re-queries on its own. The chips are a draft, and the Run button is
  // the whole of the reader's control over when a file is read.
  describe('the explicit run', () => {
    it('reads nothing while the chips change, and says the draft is unanswered', async () => {
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.vm.queryDirty).toBe(false)

      wrapper.vm.conditions = [condition]
      await nextTick()

      expect(readWorkingSet).toHaveBeenCalledTimes(1)
      expect(wrapper.vm.queryDirty).toBe(true)
      expect(wrapper.find('.chip-run-note').text()).toBe('Edited since the last run')
      expect(wrapper.find('.chip-run').classes()).toContain('chip-run-dirty')
      // The rows of the last run are still a real answer, so they stay.
      expect(wrapper.find('.parquet-table-stub').exists()).toBe(true)
    })

    it('reads the drafted query when the reader presses Run', async () => {
      const wrapper = viewer()
      await flushPromises()

      await runQuery(wrapper)
      await flushPromises()

      expect(readWorkingSet).toHaveBeenCalledTimes(2)
      expect(readOptions().conditions).toEqual([condition])
      expect(wrapper.vm.queryDirty).toBe(false)
      expect(wrapper.find('.chip-run-note').exists()).toBe(false)
    })

    // Their first run of their own is plainly them asking about their own rows,
    // so the page is asked to tick the box. Once, and never after a decline.
    it('asks the page for the map on the first run of the reader own', async () => {
      const wrapper = viewer()
      await flushPromises()

      await runQuery(wrapper)
      await flushPromises()
      expect(wrapper.emitted('request-show-on-map')).toHaveLength(1)

      await runQuery(wrapper, [{ ...condition, value: '2' }])
      await flushPromises()
      expect(wrapper.emitted('request-show-on-map')).toHaveLength(1)
    })

    it('takes the old rows off the map as the run starts', async () => {
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.emitted('query-start')).toBeUndefined()

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.emitted('query-start')).toHaveLength(1)
    })

    it('clears the chips as a draft, and reads nothing until Run', async () => {
      const wrapper = viewer()
      await flushPromises()
      await runQuery(wrapper)
      await flushPromises()
      expect(wrapper.findAll('.chip-label').map(chip => chip.text())).toEqual(['id is greater than 1'])

      await wrapper.find('.chip-clear').trigger('click')
      await nextTick()

      expect(wrapper.find('.chip-clear').exists()).toBe(false)
      expect(readWorkingSet).toHaveBeenCalledTimes(2)
      expect(wrapper.vm.queryDirty).toBe(true)

      await wrapper.find('.chip-run').trigger('click')
      await flushPromises()

      expect(readOptions().conditions).toEqual([])
    })

    it('shows the progress of the run in the chip bar, and the message when it fails', async () => {
      const wrapper = viewer()
      await flushPromises()
      const slow = deferred()
      readWorkingSet.mockReturnValueOnce(slow.promise)

      await runQuery(wrapper)
      expect(wrapper.find('.chip-progress').text()).toContain('Loading data...')

      slow.resolve(workingSet())
      await flushPromises()
      expect(wrapper.find('.chip-progress').exists()).toBe(false)

      readWorkingSet.mockRejectedValueOnce(new Error('boom'))
      await runQuery(wrapper, [{ ...condition, value: '3' }])
      await flushPromises()

      expect(wrapper.find('.parquet-error').text()).toContain('boom')
    })

    // The sentence the message goes into ends it. A transport failure writes a
    // sentence of its own, and the banner read "...with 0 bytes.. The rows".
    it('ends the failure sentence once', async () => {
      const wrapper = viewer()
      await flushPromises()
      readWorkingSet.mockRejectedValueOnce(new Error('The server answered with 0 bytes.'))

      await runQuery(wrapper)
      await flushPromises()

      const text = wrapper.find('.parquet-error').text()
      expect(text).toContain('0 bytes. The rows below')
      expect(text).not.toContain('..')
    })

    // A run that cannot finish answers nothing, and the rows of the run that
    // did answer are still the rows of the last query that did. They stay: on
    // the table, in the footer, and on the map.
    it('keeps the working set a failed run could not replace', async () => {
      const wrapper = viewer()
      await flushPromises()
      const stood = wrapper.vm.workingSet.rows

      readWorkingSet.mockRejectedValueOnce(new Error('boom'))
      await runQuery(wrapper, [{ ...condition, value: '3' }])
      await flushPromises()

      expect(wrapper.vm.workingSet.rows).toBe(stood)
      // The map is not sent back to the tiles: it is sent the set that stands.
      expect(wrapper.emitted('query-failed')).toBeUndefined()
      expect(wrapper.emitted('rows-change').at(-1)[0].featureCollection).not.toBeNull()
      wrapper.unmount()
    })

    // With nothing to fall back to there is no set to put back, so the map
    // returns to what it drew before the query.
    it('tells the map a first failed run drew nothing', async () => {
      readWorkingSet.mockRejectedValueOnce(new Error('boom'))
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.vm.workingSet).toBeNull()
      expect(wrapper.emitted('query-failed')).toHaveLength(1)
      wrapper.unmount()
    })

    // The engine reports what it has read while it reads it. One row group of a
    // large partition can take tens of seconds, so without the event the loader
    // would stand still through the whole of it.
    it('counts the rows, the partitions and the bytes as they arrive', async () => {
      const wrapper = viewer()
      await flushPromises()
      const slow = deferred()
      let report
      readWorkingSet.mockImplementationOnce((options) => {
        report = options.onProgress
        return slow.promise
      })

      await runQuery(wrapper)
      report({ rows: 12400, partitionsScanned: 3, partitionsTotal: 58, bytes: 18 * 1024 * 1024 })
      await nextTick()

      const text = wrapper.find('.chip-progress').text()
      expect(text).toContain('Loading data...')
      expect(text).toContain('12,400 rows')
      expect(text).toContain('from 3 of 58 partitions')
      expect(text).toContain('18.9 MB')

      slow.resolve(workingSet())
      await flushPromises()
    })

    it('shows no chip bar when the file has no columns and no geometry', async () => {
      loadParquetMetadata.mockResolvedValue(metadataOf({
        columnNames: [], columnFields: [], geometryColumn: null,
      }))
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.find('.parquet-chips').exists()).toBe(false)
    })

    it('puts the chips between the toolbar and the table, and the SQL below both', async () => {
      const wrapper = viewer()
      await flushPromises()

      const order = [...wrapper.element.querySelectorAll('.parquet-toolbar, .parquet-chips, .parquet-table-stub, .query-sql')]
        .map(el => el.className.split(' ')[0])
      expect(order).toEqual(['parquet-toolbar', 'parquet-chips', 'parquet-table-stub', 'query-sql'])
    })
  })

  // A read that costs minutes is not a failure, and a reader who is told "the
  // query reads too much of the file. Retry?" has been handed a loop. They get
  // the numbers and the choice instead.
  describe('the cost of a run the reader has not paid for yet', () => {
    const expensive = () => estimateWorkingSet.mockReturnValue({
      bytes: 57 * 1000 * 1000, seconds: 12, slow: true, rows: 400000,
    })

    it('states the size and the wait, and reads nothing until the reader agrees', async () => {
      const wrapper = viewer()
      await flushPromises()
      expensive()

      await runQuery(wrapper)
      await flushPromises()

      expect(readWorkingSet).toHaveBeenCalledTimes(1)
      const warning = wrapper.find('.chip-warning-text').text()
      expect(warning).toContain('57.0 MB')
      expect(warning).toContain('12 seconds')
      expect(wrapper.vm.running).toBe(false)
      // Not an error, so no Retry and no dead end.
      expect(wrapper.find('.chip-error').exists()).toBe(false)
    })

    it('rounds the wait up, so the number is never under the one the reader gets', async () => {
      const wrapper = viewer()
      await flushPromises()
      estimateWorkingSet.mockReturnValue({
        bytes: 57 * 1000 * 1000, seconds: 40.2, slow: true, rows: 400000,
      })

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.find('.chip-warning-text').text()).toContain('41 seconds')
    })

    it('runs it anyway when the reader says so, and then warns no more', async () => {
      const wrapper = viewer()
      await flushPromises()
      expensive()
      await runQuery(wrapper)
      await flushPromises()

      await wrapper.find('.chip-warning .btn-warning').trigger('click')
      await flushPromises()

      expect(readWorkingSet).toHaveBeenCalledTimes(2)
      expect(readOptions().conditions).toEqual([condition])
      expect(wrapper.find('.chip-warning').exists()).toBe(false)
    })

    it('drops the run when the reader cancels it', async () => {
      const wrapper = viewer()
      await flushPromises()
      expensive()
      await runQuery(wrapper)
      await flushPromises()

      await wrapper.find('.chip-warning .btn-outline-secondary').trigger('click')
      await nextTick()

      expect(wrapper.find('.chip-warning').exists()).toBe(false)
      expect(readWorkingSet).toHaveBeenCalledTimes(1)
      // The draft still says something the rows do not answer, so Run still
      // offers to answer it.
      expect(wrapper.vm.queryDirty).toBe(true)
    })

    it('estimates the run over every partition it would scan', async () => {
      resolveParquetGlob.mockResolvedValue({
        url: A, files: [A, B], expandAll: null, partition: { title: 'one', count: 2, totalRows: null, mirrorUrl: null },
      })
      const wrapper = viewer()
      await flushPromises()

      await runQuery(wrapper)
      await flushPromises()

      expect(estimateWorkingSet.mock.calls.at(-1)[0]).toMatchObject({
        conditions: [condition], targetRows: QUERY_TARGET_ROWS, partitions: 2,
      })
      wrapper.unmount()
    })
  })

  // The working set stops at the target, which is a decision about this
  // browser and not about the data. So the reader is offered the rest.
  describe('fetch all', () => {
    const partial = () => readWorkingSet.mockResolvedValue(workingSet({
      rows: [{ id: 1 }, { id: 2 }], complete: false,
    }))

    it('offers the rest only while the set is short of the result', async () => {
      partial()
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('canFetchAll')).toBe(true)

      readWorkingSet.mockResolvedValue(workingSet({ complete: true }))
      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('canFetchAll')).toBe(false)
    })

    it('re-runs the same query for every matching row, with a raised budget', async () => {
      partial()
      const wrapper = viewer()
      await flushPromises()
      await runQuery(wrapper)
      await flushPromises()

      wrapper.findComponent({ name: 'ParquetTable' }).vm.$emit('fetch-all')
      await flushPromises()

      expect(readOptions()).toMatchObject({
        conditions: [condition],
        targetRows: MAX_QUERY_ROWS,
        maxRows: MAX_QUERY_ROWS,
        maxBytes: MAX_WORKING_SET_BYTES * FETCH_ALL_BYTE_FACTOR,
      })
    })

    // The run in flight is already reading more of this result. A second
    // "Fetch all" over it aborts a scan that is minutes in, and the rows that
    // come back are the ones the footer counted before. The table is told a
    // run reads, so the press is not on offer, and the press itself is a
    // no-op for anything that reaches the method another way.
    it('leaves the run in flight alone', async () => {
      partial()
      const wrapper = viewer()
      await flushPromises()

      const held = deferred()
      readWorkingSet.mockImplementation(() => held.promise)
      wrapper.vm.fetchAll()
      await nextTick()
      expect(wrapper.vm.running).toBe(true)
      const reads = readWorkingSet.mock.calls.length
      const abort = wrapper.vm.runAbort
      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('running')).toBe(true)

      await wrapper.vm.fetchAll()
      await nextTick()

      expect(readWorkingSet.mock.calls).toHaveLength(reads)
      expect(wrapper.vm.runAbort).toBe(abort)
      expect(abort.signal.aborted).toBe(false)
      expect(wrapper.vm.running).toBe(true)

      held.resolve(workingSet({ rows: [{ id: 1 }, { id: 2 }, { id: 3 }], complete: true }))
      await flushPromises()
      expect(wrapper.vm.workingSet.rows).toHaveLength(3)
    })

    // The whole result is the number the estimate has to be about, so the
    // target does not cap it.
    it('estimates the whole result rather than the target', async () => {
      partial()
      const wrapper = viewer()
      await flushPromises()

      await wrapper.vm.fetchAll()
      await flushPromises()

      expect(estimateWorkingSet.mock.calls.at(-1)[0].targetRows).toBeNull()
    })

    it('says beside the count when the byte budget stopped the read', async () => {
      readWorkingSet.mockResolvedValue(workingSet({
        complete: false, overBytes: 80 * 1024 * 1024,
      }))
      const wrapper = viewer()
      await flushPromises()

      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('budgetNote'))
        .toContain('83.9 MB')
    })

    // A byte-capped scan over a drawn area stops part way down the partition
    // list, which is alphabetical. The partitions it never opened hold part of
    // the area the reader drew, and the map then draws one corner of it. The
    // bytes alone do not say that.
    it('says that a stopped scan leaves part of the drawn area uncovered', async () => {
      const area = {
        id: 2, kind: 'extent', enabled: true, column: 'geometry', bbox: [30, -18, 34, -9],
      }
      readWorkingSet.mockResolvedValue(workingSet({
        complete: false,
        overBytes: 105 * 1024 * 1024,
        partitions: 34,
        unopened: ['https://data.test/zmb.parquet', 'https://data.test/zwe.parquet'],
      }))
      const wrapper = viewer()
      await flushPromises()

      await runQuery(wrapper, [area])
      await flushPromises()

      const note = wrapper.findComponent({ name: 'ParquetTable' }).props('budgetNote')
      expect(note).toContain('2')
      expect(note).toContain('not covered')
      // The allowance "Fetch all" raises is what reads the rest, so it stays on
      // offer.
      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('canFetchAll')).toBe(true)
    })

    // Without a spatial condition the partitions that were not opened cost the
    // reader rows, not ground, and the count already says the set is short.
    it('says nothing about coverage when the query has no area', async () => {
      readWorkingSet.mockResolvedValue(workingSet({
        complete: false, overBytes: 105 * 1024 * 1024, unopened: ['https://data.test/z.parquet'],
      }))
      const wrapper = viewer()
      await flushPromises()

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('budgetNote'))
        .not.toContain('not covered')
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

    // The set is the whole result, so the footer counts it and claims nothing
    // about rows that are not in it.
    it('counts the working set alone when the run read every matching row', async () => {
      const wrapper = await liveViewer()

      expect(wrapper.find('.parquet-table-footer').exists()).toBe(true)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing all 1 row')
      expect(wrapper.find('.parquet-fetch-all').exists()).toBe(false)
    })

    it('counts it against the result when the run stopped at the target', async () => {
      readWorkingSet.mockResolvedValue(workingSet({ complete: false }))
      countWorkingSet.mockResolvedValue({ count: 57, exact: true })
      const wrapper = await liveViewer()
      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing the first 1 of 57 rows')
      expect(wrapper.find('.parquet-fetch-all').text()).toBe('Fetch all')
    })

    it('counts beside the run rather than before it', async () => {
      const count = deferred()
      readWorkingSet.mockResolvedValue(workingSet({ complete: false }))
      countWorkingSet.mockReturnValueOnce(count.promise)
      const wrapper = await liveViewer()
      await runQuery(wrapper)
      await flushPromises()

      // The table is on screen while the count is still scanning. Nobody has
      // counted the matches yet, so an exact total would be a claim the viewer
      // cannot make, and so would a lower bound of the rows in hand.
      expect(wrapper.find('.parquet-counting').exists()).toBe(true)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing the first row. More may match.')

      count.resolve({ count: 57, exact: true })
      await flushPromises()

      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing the first 1 of 57 rows')
      expect(wrapper.find('.parquet-counting').exists()).toBe(false)
    })

    it('shows a count the byte budget cut short as a lower bound', async () => {
      readWorkingSet.mockResolvedValue(workingSet({ complete: false }))
      countWorkingSet.mockResolvedValue({ count: 1000, exact: false })
      const wrapper = await liveViewer()
      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing the first 1 of 1,000+ rows')
    })

    // An unconditioned query over one file needs no scan at all: the footer of
    // the file states the number.
    it('reads an unconditioned count out of the footer and scans nothing', async () => {
      readWorkingSet.mockResolvedValue(workingSet({ complete: false }))
      const wrapper = await liveViewer()

      expect(countWorkingSet).not.toHaveBeenCalled()
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing the first 1 of 2 rows')
    })

    it('aborts the count of a query the reader has moved on from', async () => {
      readWorkingSet.mockResolvedValue(workingSet({ complete: false }))
      const wrapper = await liveViewer()
      await runQuery(wrapper)
      await flushPromises()
      const first = countWorkingSet.mock.calls[0][0].signal
      expect(first.aborted).toBe(false)

      await runQuery(wrapper, [{ ...condition, value: '5' }])
      await flushPromises()

      expect(first.aborted).toBe(true)
      expect(countWorkingSet.mock.calls[1][0].conditions).toEqual([{ ...condition, value: '5' }])
    })

    // A failed count is a label the viewer never got, so the footer counts the
    // rows it holds and claims no total.
    it('leaves the table alone when the count fails, and claims no exact total', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      readWorkingSet.mockResolvedValue(workingSet({ complete: false }))
      countWorkingSet.mockRejectedValue(new Error('boom'))
      const wrapper = await liveViewer()
      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.vm.matchCount).toBeNull()
      expect(wrapper.vm.totalExact).toBe(false)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing the first row. More may match.')
      expect(wrapper.find('.parquet-error').exists()).toBe(false)
    })

    // Two scans are in flight and the slower one is of the query the reader has
    // left behind. Its number describes rows that are no longer the result.
    it('keeps the displayed number when a stale count answers after a newer one', async () => {
      const stale = deferred()
      readWorkingSet.mockResolvedValue(workingSet({ complete: false }))
      countWorkingSet.mockReturnValueOnce(stale.promise)
      const wrapper = await liveViewer()
      await runQuery(wrapper)
      await flushPromises()

      countWorkingSet.mockResolvedValueOnce({ count: 7, exact: true })
      await runQuery(wrapper, [{ ...condition, value: '5' }])
      await flushPromises()
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing the first 1 of 7 rows')

      stale.resolve({ count: 4000, exact: true })
      await flushPromises()

      expect(wrapper.vm.matchCount).toBe(7)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing the first 1 of 7 rows')
    })

    // Filter B's rows beside filter A's count is the one thing the footer must
    // never show. The count belongs to one run, so a set the next run has not
    // replaced yet keeps being counted by its own, and the new run's partial
    // numbers reach the footer only with the new run's rows.
    it('counts each working set by the count of its own run', async () => {
      readWorkingSet.mockResolvedValue(workingSet({ complete: false }))
      const wrapper = viewer()
      await flushPromises()
      expect(wrapper.vm.countedRows).toBe(2)

      const slowRows = deferred()
      readWorkingSet.mockReturnValueOnce(slowRows.promise)
      countWorkingSet.mockReturnValueOnce(deferred().promise)
      await runQuery(wrapper)

      // The run is in flight. The set on screen is still the one before it, so
      // it keeps the count it was labelled with.
      expect(wrapper.vm.countedRows).toBe(2)

      slowRows.resolve(workingSet({ complete: false }))
      await flushPromises()

      // The new set has landed and its own count has not, so the footer claims
      // no total for it rather than borrow the last one.
      expect(wrapper.vm.countedRows).toBeNull()
      expect(wrapper.vm.totalExact).toBe(false)
      wrapper.unmount()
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
        `LIMIT ${QUERY_TARGET_ROWS}`,
      ].join('\n'))
    })

    // A scan over a partitioned collection answers from every partition it
    // opened. A FROM that names the first of them is a statement that answers
    // with part of the rows above it, which is the one thing the disclosure
    // must not do.
    it('names every partition the run scanned', async () => {
      readWorkingSet.mockResolvedValue(workingSet({
        complete: false,
        sources: [
          { url: A, file: {}, metadata: { num_rows: 2 } },
          { url: B, file: {}, metadata: { num_rows: 2 } },
        ],
      }))
      const wrapper = viewer()
      await flushPromises()
      await runQuery(wrapper)
      await flushPromises()

      expect(await sqlText(wrapper)).toContain(`FROM read_parquet(['${A}', '${B}'])`)
    })

    it('names a captured extent as a spatial filter in the statement', async () => {
      const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
      await flushPromises()
      wrapper.vm.captureExtent()
      await nextTick()
      await wrapper.find('.chip-run').trigger('click')
      await flushPromises()

      expect(await sqlText(wrapper))
        .toContain('WHERE ST_INTERSECTS("geometry", ST_MAKEENVELOPE(-10, -5, 10, 5))')
    })

    // The statement describes the rows under it. A chip the reader has written
    // and not run is a question, and a statement that answers it would say the
    // table had answered it too.
    it('holds the applied query while the draft says something else', async () => {
      const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
      await flushPromises()
      await runQuery(wrapper)
      await flushPromises()
      expect(await sqlText(wrapper)).toContain('WHERE "id" > 1')

      wrapper.vm.captureExtent()
      await nextTick()

      expect(wrapper.find('.query-sql-text').text()).toContain('WHERE "id" > 1')
      expect(wrapper.find('.query-sql-text').text()).not.toContain('ST_INTERSECTS')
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
        `LIMIT ${QUERY_TARGET_ROWS}`,
      ].join('\n'))
    })
  })

  // The set is in hand whole, so an order covers all of it. A sort is not a
  // question about the data: it is a question about the answer.
  describe('a header sort', () => {
    const table = wrapper => wrapper.findComponent({ name: 'ParquetTable' })

    it('orders the whole working set without reading the file again', async () => {
      readWorkingSet.mockResolvedValue(workingSet({
        rows: [{ id: 3 }, { id: 1 }, { id: 2 }], complete: false,
      }))
      const wrapper = viewer()
      await flushPromises()
      expect(table(wrapper).props('rows')).toEqual([[3], [1], [2]])

      table(wrapper).vm.$emit('sort', { column: 'id', dir: 'asc' })
      await flushPromises()

      expect(readWorkingSet).toHaveBeenCalledTimes(1)
      expect(wrapper.vm.query.sort).toEqual({ column: 'id', dir: 'asc' })
      expect(table(wrapper).props('rows')).toEqual([[1], [2], [3]])
      expect(table(wrapper).props('sort')).toEqual({ column: 'id', dir: 'asc' })
    })

    // The rows the reader sorts are the rows they see and the rows on the map,
    // so there is nothing left to qualify. The old "sorted within the loaded
    // rows" note said what this model makes impossible.
    it('leaves the footer counting the same rows it counted before', async () => {
      readWorkingSet.mockResolvedValue(workingSet({
        rows: [{ id: 3 }, { id: 1 }], complete: false,
      }))
      const wrapper = viewer()
      await flushPromises()
      const before = table(wrapper).props('loadedRows')

      table(wrapper).vm.$emit('sort', { column: 'id', dir: 'asc' })
      await flushPromises()

      expect(table(wrapper).props('loadedRows')).toBe(before)
      expect(table(wrapper).props('complete')).toBe(false)
    })

    it('returns to the read order on the third click of a header', async () => {
      const wrapper = viewer()
      await flushPromises()
      table(wrapper).vm.$emit('sort', null)
      await flushPromises()

      expect(wrapper.vm.query.sort).toBeNull()
      expect(table(wrapper).props('sort')).toBeNull()
    })
  })

  describe('a change of file', () => {
    it('takes the working set off the map when another file is chosen', async () => {
      const wrapper = viewer({ assets: [asset('a', A), asset('b', B)] })
      await flushPromises()
      await runQuery(wrapper)
      await flushPromises()
      expect(wrapper.emitted('rows-change').at(-1)[0].featureCollection).not.toBeNull()

      await wrapper.find('.parquet-asset-select').setValue('b')
      await flushPromises()

      const landed = wrapper.emitted('rows-change').map(event => event[0])
        .filter(payload => payload.featureCollection === null)
      expect(landed.length).toBeGreaterThan(0)
      expect(wrapper.emitted('query-failed')).toBeUndefined()
    })

    it('drops a run that answers after another file is chosen', async () => {
      const wrapper = viewer({ assets: [asset('a', A), asset('b', B)] })
      await flushPromises()
      const slow = deferred()
      readWorkingSet.mockReturnValueOnce(slow.promise)
      await runQuery(wrapper)

      await wrapper.find('.parquet-asset-select').setValue('b')
      await flushPromises()
      slow.resolve(workingSet({ rows: [{ id: 99 }] }))
      await flushPromises()

      expect(wrapper.vm.workingSet.rows).toEqual([[1]])
      expect(wrapper.vm.error).toBeNull()
    })

    it('starts the next file with its own query and its own column choice', async () => {
      const wrapper = viewer({ assets: [asset('a', A), asset('b', B)] })
      await flushPromises()
      await runQuery(wrapper)
      await flushPromises()
      const first = wrapper.findComponent({ name: 'ParquetTable' }).props('storageKey')

      await wrapper.find('.parquet-asset-select').setValue('b')
      await flushPromises()

      expect(wrapper.vm.conditions).toEqual([])
      expect(readOptions().conditions).toEqual([])
      expect(wrapper.findComponent({ name: 'ParquetTable' }).props('storageKey')).not.toBe(first)
    })
  })

  // The chips filter the file, not the table: a column the reader hid is still
  // a column they can ask about. The geometry column is not among them, because
  // a geometry is filtered by area and a typed-in box is four numbers nobody
  // should have to produce.
  it('offers every attribute column to the chips and no geometry column', async () => {
    loadParquetMetadata.mockResolvedValue(metadataOf({
      columnNames: ['id', 'name', 'geometry'],
      columnFields: [
        { name: 'id', type: 'long' },
        { name: 'name', type: 'string' },
        { name: 'geometry', type: 'binary', kind: 'geometry' },
      ],
    }))
    const wrapper = viewer()
    await flushPromises()

    expect(wrapper.vm.queryColumns.map(c => c.name)).toEqual(['id', 'name'])
    expect(wrapper.findComponent({ name: 'ParquetTable' }).props('fields').map(f => f.name))
      .toEqual(['id', 'name', 'geometry'])
  })

  it('names the result set so the table can tell one run from the next', async () => {
    const wrapper = viewer()
    await flushPromises()
    const first = wrapper.findComponent({ name: 'ParquetTable' }).props('queryKey')

    await runQuery(wrapper)
    await flushPromises()

    expect(wrapper.findComponent({ name: 'ParquetTable' }).props('queryKey')).not.toBe(first)
  })
})

// Filtering by area is its own adder, not an entry at the bottom of the field
// list: an area is a different kind of question from a column test, and the
// reader asks it on the map.
describe('ParquetViewer: add geometry', () => {
  it('captures the camera at the moment of the click, as a chip', async () => {
    let view = VIEW
    const wrapper = viewer({ mapApi: { getBounds: () => view } })
    await flushPromises()

    await wrapper.find('.chip-add-geometry').trigger('click')
    await wrapper.find('.chip-use-extent').trigger('click')
    await nextTick()

    expect(wrapper.vm.conditions).toEqual([
      expect.objectContaining({ kind: 'extent', enabled: true, column: 'geometry', bbox: VIEW }),
    ])
    expect(wrapper.find('.chip-label').text()).toBe('Current extent')
    // The map moves on and the chip does not follow it: the rows answer for the
    // box that was captured.
    view = [0, 0, 1, 1]
    await nextTick()
    expect(wrapper.vm.conditions[0].bbox).toEqual(VIEW)
  })

  // An area the reader cannot see is a filter they cannot check, so the chip in
  // effect is outlined on the map for exactly as long as it is enabled.
  it('outlines the area in effect on the map', async () => {
    const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()
    expect(wrapper.emitted('area-overlay').at(-1)).toEqual([null])

    wrapper.vm.captureExtent()
    await nextTick()
    const { ring, origin } = wrapper.emitted('area-overlay').at(-1)[0]
    expect(origin).toBe('extent')
    expect(ring[0]).toEqual([-10, -5])
    expect(ring.at(-1)).toEqual(ring[0])

    // Switched off, the outline goes with it.
    wrapper.vm.conditions = wrapper.vm.conditions.map(c => ({ ...c, enabled: false }))
    await nextTick()
    expect(wrapper.emitted('area-overlay').at(-1)).toEqual([null])
  })

  it('keeps one geometry chip, the newest choice replacing the last', async () => {
    const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()
    wrapper.vm.captureExtent()
    await nextTick()
    wrapper.vm.setDrawnArea([[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]])
    await nextTick()

    expect(wrapper.vm.conditions).toHaveLength(1)
    expect(wrapper.vm.conditions[0]).toMatchObject({ kind: 'area', enabled: true })
  })

  // The box the chip holds is in lon/lat and the engine compares it with the
  // column's own numbers. A CRS proj4 cannot construct leaves the column
  // unfilterable, and the reader is told so rather than handed a blank table.
  it('disables the adder and says why when the CRS is unknown', async () => {
    loadParquetMetadata.mockResolvedValue(metadataOf({ crs: 'EPSG:999999', crsDefinition: null }))
    const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()

    const adder = wrapper.find('.chip-add-geometry')
    expect(adder.attributes('disabled')).toBeDefined()
    expect(adder.attributes('title')).toContain('EPSG:999999')
    expect(wrapper.vm.captureExtent()).toBe(false)
  })

  it('offers no adder at all when the file has no geometry column', async () => {
    loadParquetMetadata.mockResolvedValue(metadataOf({ geometryColumn: null }))
    const wrapper = viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()

    expect(wrapper.find('.chip-add-geometry').exists()).toBe(false)
    expect(wrapper.vm.canDrawArea).toBe(false)
  })

  it('offers an area only when there is a map to take one from', async () => {
    // The current extent is the camera and a drawn rectangle is a drag on the
    // canvas, so neither entry means anything without a map.
    const withMap = viewer({ mapApi: { getBounds: () => VIEW } })
    await flushPromises()
    await withMap.find('.chip-add-geometry').trigger('click')
    expect(withMap.find('.chip-draw-area').exists()).toBe(true)
    expect(withMap.find('.chip-use-extent').exists()).toBe(true)

    const noMap = viewer()
    await flushPromises()
    expect(noMap.find('.chip-add-geometry').attributes('disabled')).toBeDefined()
  })
})

// Reading the geometry of the rows is the expensive half of a query, and the
// table has no use for it: its cell for the geometry column is a zoom button.
// So it happens when, and only when, the rows are bound for the map.
describe('ParquetViewer handing the working set to the map', () => {
  const tiled = [asset('a', A), asset('t', 'https://data.test/t.pmtiles')]
  const mapApi = { getBounds: () => VIEW, styleFields: () => ['id'] }

  const lastRows = wrapper => wrapper.emitted('rows-change').at(-1)[0]

  it('reads no geometry while the map is showing the tiles', async () => {
    const wrapper = viewer({ assets: tiled, mapApi })
    await flushPromises()

    expect(readRowGeometries).not.toHaveBeenCalled()
    expect(lastRows(wrapper).featureCollection).toBeNull()
    expect(wrapper.vm.drawnRows).toBeNull()
  })

  it('reads it as soon as the reader sets the box', async () => {
    const wrapper = viewer({ assets: tiled, mapApi })
    await flushPromises()

    await wrapper.setProps({ showOnMap: true })
    await flushPromises()

    expect(readRowGeometries).toHaveBeenCalledTimes(1)
    expect(lastRows(wrapper).featureCollection).not.toBeNull()
  })

  // One working set, one state. The set is bounded by its geometry bytes
  // before it reaches here, so the map asks for every row of it.
  it('asks for the shapes of every row of the set', async () => {
    const rows = Array.from({ length: MAX_MAP_FEATURES + 500 }, (_, id) => ({ id }))
    readWorkingSet.mockImplementation(async () => workingSet({ rows }))
    viewer({ mapApi })
    await flushPromises()

    expect(readRowGeometries).toHaveBeenCalledTimes(1)
    const { indexes } = readRowGeometries.mock.calls[0][0]
    expect(indexes).toHaveLength(rows.length)
    expect(indexes.at(-1)).toEqual({ file: A, index: rows.length - 1 })
  })

  // The map draws the set whole, so there is no cap to apologize for.
  it('draws every row of the set and says nothing about a map cap', async () => {
    const rows = Array.from({ length: MAX_MAP_FEATURES + 500 }, (_, id) => ({ id }))
    readWorkingSet.mockImplementation(async () => workingSet({ rows }))
    readRowGeometries.mockImplementation(async ({ indexes }) => ({
      geometries: new Map(indexes.map(ref => [
        `${ref.file}\n${ref.index}`, { type: 'Point', coordinates: [0, 0] },
      ])),
    }))
    const wrapper = viewer({ mapApi })
    await flushPromises()

    const payload = lastRows(wrapper)
    expect(payload.featureCollection.features).toHaveLength(rows.length)
    expect(payload.loadedRows).toBe(rows.length)
    expect(wrapper.vm.drawNote).toBeNull()
    expect(wrapper.vm.footerNote ?? '').not.toContain('The map draws the first')
  })

  // The geometry budget ended the read, so the rows "Fetch all" would add are
  // the ones the budget already refused.
  it('refuses to grow a set the geometry budget stopped', async () => {
    const rows = Array.from({ length: 4000 }, (_, id) => ({ id }))
    readWorkingSet.mockImplementation(async () => ({
      ...workingSet({ rows }), complete: false, cappedByGeometry: true,
    }))
    const wrapper = viewer({ mapApi })
    await flushPromises()

    expect(wrapper.vm.workingSet.cappedByGeometry).toBe(true)
    expect(wrapper.vm.canFetchAll).toBe(false)
    expect(wrapper.vm.fetchAllNote).toContain('as much as this browser draws at once')
  })

  // Without tiles there is nothing else for the map to draw, so the rows of the
  // default run are already bound for it.
  it('reads it with no box at all when the collection has no tiles', async () => {
    viewer({ mapApi })
    await flushPromises()

    expect(readRowGeometries).toHaveBeenCalledTimes(1)
    expect(readRowGeometries.mock.calls[0][0]).toMatchObject({
      indexes: [{ file: A, index: 0 }], geometryColumn: 'geometry',
    })
  })

  // A spatial filter had to read the geometry column to test it, so the shape
  // rides along with the row and nothing reads it twice.
  it('reads none when the run already brought the shapes back', async () => {
    readWorkingSet.mockResolvedValue(workingSet({
      rows: [{ id: 1, geometry: { type: 'Point', coordinates: [0, 0] } }],
    }))
    const wrapper = viewer({ mapApi })
    await flushPromises()

    expect(readRowGeometries).not.toHaveBeenCalled()
    expect(lastRows(wrapper).featureCollection.features).toEqual([
      { type: 'Feature', id: 0, geometry: { type: 'Point', coordinates: [0, 0] }, properties: { id: 1 } },
    ])
  })

  // The map keys its result off the generation, so two runs of the same query
  // are two results and the second redraws and refits.
  it('names each run, so the same query twice is two results', async () => {
    const wrapper = viewer({ mapApi })
    await flushPromises()
    const first = lastRows(wrapper).generation

    await runQuery(wrapper)
    await flushPromises()

    expect(lastRows(wrapper).generation).toBeGreaterThan(first)
    expect(lastRows(wrapper)).toMatchObject({ url: A, conditions: [condition], loadedRows: 1 })
  })

  it('carries the attributes the styles paint by, and no others', async () => {
    readWorkingSet.mockResolvedValue(workingSet({
      rows: [{ id: 1, name: 'one', geometry: { type: 'Point', coordinates: [0, 0] } }],
      columns: ['id', 'name'],
    }))
    const wrapper = viewer({ mapApi })
    await flushPromises()

    expect(lastRows(wrapper).featureCollection.features[0].properties).toEqual({ id: 1 })
  })

  // A sort reorders the table and nothing else: the feature id is the row's
  // place in the set as it was read, which no order changes.
  it('keeps the feature of a row the same through a sort', async () => {
    readRowGeometries.mockResolvedValue({
      geometries: new Map([
        [`${A}\n0`, { type: 'Point', coordinates: [0, 0] }],
        [`${A}\n1`, { type: 'Point', coordinates: [1, 1] }],
      ]),
    })
    readWorkingSet.mockResolvedValue(workingSet({ rows: [{ id: 3 }, { id: 1 }] }))
    const wrapper = viewer({ mapApi })
    await flushPromises()
    const before = lastRows(wrapper).featureCollection
    expect(before.features.map(f => f.id)).toEqual([0, 1])

    wrapper.findComponent({ name: 'ParquetTable' }).vm.$emit('sort', { column: 'id', dir: 'asc' })
    await flushPromises()

    // Row 0 of the table is now the row that was read second.
    expect(wrapper.vm.featureIdForRow(0)).toBe(1)
    expect(wrapper.vm.rowForFeature(0)).toBe(1)
    // And the map was told nothing: the shapes never moved.
    expect(lastRows(wrapper).featureCollection).toBe(before)
  })

  it('marks the row the pointer is over on the map', async () => {
    readWorkingSet.mockResolvedValue(workingSet({ rows: [{ id: 1 }, { id: 2 }] }))
    const wrapper = viewer({ mapApi })
    await flushPromises()

    expect(wrapper.vm.hoveredRow).toBeNull()
    await wrapper.setProps({ hoveredFeature: 1 })

    expect(wrapper.vm.hoveredRow).toBe(1)
    expect(wrapper.findComponent({ name: 'ParquetTable' }).props('hoveredIndex')).toBe(1)
  })

  // The toggle must never claim tiles while the layer shows nothing.
  it('says how many rows the map is drawing for this preview', async () => {
    const slow = deferred()
    readWorkingSet.mockReturnValueOnce(slow.promise)
    const wrapper = viewer({ mapApi })
    await flushPromises()
    expect(wrapper.vm.drawnRows).toBe(-1)

    slow.resolve(workingSet({ rows: [] }))
    await flushPromises()
    expect(wrapper.vm.drawnRows).toBe(0)
  })

  // "Zoom to this row" reads the shape out of the partition the row came from,
  // which on a partitioned collection is not the file the preview opened.
  it('zooms to a row through the partition that row came from', async () => {
    getBboxForRow.mockResolvedValue([0, 0, 1, 1])
    readWorkingSet.mockResolvedValue(workingSet({
      rows: [{ id: 1 }, { id: 2 }],
      indexes: [{ file: A, index: 4 }, { file: B, index: 9 }],
      sources: [
        { url: A, file: 'fileA', metadata: { num_rows: 2 } },
        { url: B, file: 'fileB', metadata: { num_rows: 2 } },
      ],
    }))
    const wrapper = viewer({ mapApi })
    await flushPromises()

    await wrapper.vm.onZoomToFeature({ origIndex: 1, bbox: null })

    expect(getBboxForRow).toHaveBeenCalledWith('fileB', { num_rows: 2 }, 'geometry', 9)
    expect(wrapper.emitted('zoom-to-bbox').at(-1)[0]).toMatchObject({ bbox: [0, 0, 1, 1] })
  })

  it('zooms nowhere when the row names a partition the run never opened', async () => {
    readWorkingSet.mockResolvedValue(workingSet({
      indexes: [{ file: 'https://data.test/other.parquet', index: 4 }], sources: [],
    }))
    const wrapper = viewer({ mapApi })
    await flushPromises()

    await wrapper.vm.onZoomToFeature({ origIndex: 0, bbox: null })

    expect(getBboxForRow).not.toHaveBeenCalled()
    expect(wrapper.emitted('zoom-to-bbox')).toBeUndefined()
  })
})
