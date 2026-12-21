import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import ParquetViewer from '../../src/components/ParquetViewer.vue'
import en from '../../src/locales/en/texts.json'
import {
  countMatchingRows, loadParquetMetadata, loadParquetRows, loadQueryGeometry, resolveParquetGlob,
} from '../../src/utils/parquet'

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
  props: ['totalRows', 'loadedRows', 'sort', 'totalExact', 'counting', 'sortedWithinLoaded'],
  emits: ['sort'],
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
      expect(wrapper.find('.parquet-table-footer').exists()).toBe(true)
      expect(wrapper.find('.parquet-counting').exists()).toBe(true)
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 1 of 2 rows')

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

    it('leaves the table alone when the count fails', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      countMatchingRows.mockRejectedValue(new Error('boom'))
      const wrapper = await liveViewer()

      expect(wrapper.vm.matchCount).toBeNull()
      expect(wrapper.find('.parquet-row-count').text()).toBe('Showing 1 of 2 rows')
      expect(wrapper.find('.parquet-error').exists()).toBe(false)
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
    it('puts the order in the query state and reads the file again in it', async () => {
      const wrapper = viewer()
      await flushPromises()
      expect(rowOptions().sort).toBeUndefined()

      wrapper.findComponent({ name: 'ParquetTable' }).vm.$emit('sort', { column: 'id', dir: 'asc' })
      await flushPromises()

      expect(wrapper.vm.query.sort).toEqual({ column: 'id', dir: 'asc' })
      expect(loadParquetRows).toHaveBeenCalledTimes(2)
      expect(rowOptions()).toEqual(expect.objectContaining({
        conditions: [], sort: { column: 'id', dir: 'asc' }, limit: 100,
      }))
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
      expect(rowOptions().sort).toBeNull()
    })
  })
})
