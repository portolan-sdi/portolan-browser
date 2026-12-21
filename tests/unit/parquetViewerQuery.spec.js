import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import ParquetViewer from '../../src/components/ParquetViewer.vue'
import en from '../../src/locales/en/texts.json'
import { loadParquetMetadata, loadParquetRows, loadQueryGeometry, resolveParquetGlob } from '../../src/utils/parquet'

vi.mock('../../src/utils/parquet', () => ({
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
  MAX_ROWS: 10000,
}))

const A = 'https://data.test/a.parquet'
const B = 'https://data.test/b.parquet'
const asset = (key, href) => ({ getKey: () => key, href, title: key })

const viewer = (assets) => mount(ParquetViewer, {
  props: { assets },
  global: {
    plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })],
    stubs: {
      BCollapse: { template: '<div><slot /></div>' },
      BBadge: { template: '<span><slot /></span>' },
      ParquetTable: { name: 'ParquetTable', props: ['totalRows', 'loadedRows'], template: '<div class="parquet-table-stub" />' },
    },
  },
})

const condition = { id: 1, column: 'id', kind: 'number', op: 'gt', value: '1' }

async function openQuery(wrapper) {
  if (!wrapper.find('.parquet-query').exists()) {await wrapper.find('.parquet-query-toggle').trigger('click')}
}

async function runQuery(wrapper) {
  await openQuery(wrapper)
  wrapper.vm.conditions = [condition]
  await nextTick()
  await wrapper.find('.query-run').trigger('click')
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  resolveParquetGlob.mockImplementation(async a => ({ url: a.href, partition: null }))
  loadParquetMetadata.mockResolvedValue({
    file: {}, metadata: {}, columnNames: ['id'], columnFields: [{ name: 'id', type: 'long' }], totalRows: 2,
    geometryColumn: 'geometry', bboxMapping: null, crs: null, crsDefinition: null,
  })
  loadParquetRows.mockResolvedValue({ columns: ['id'], rows: [[1]], totalRows: 2, loadedRows: 1 })
})

afterEach(() => {
  vi.resetAllMocks()
  vi.restoreAllMocks()
})

describe('ParquetViewer query and the map', () => {
  it('clears the map, then tells it the conditions and the file the table read', async () => {
    const wrapper = viewer([asset('a', A), asset('b', B)])
    await flushPromises()
    await wrapper.find('.parquet-asset-select').setValue('b')
    await flushPromises()

    await runQuery(wrapper)
    await flushPromises()

    expect(wrapper.emitted('query-start')).toHaveLength(1)
    expect(wrapper.emitted('query-change').at(-1)).toEqual([{ conditions: [condition], url: B }])
  })

  it('restores the map when another file is chosen before the first query answers', async () => {
    const wrapper = viewer([asset('a', A), asset('b', B)])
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
    const wrapper = viewer([asset('a', A), asset('b', B)])
    await flushPromises()
    await runQuery(wrapper)
    await flushPromises()

    await wrapper.find('.parquet-asset-select').setValue('b')
    await flushPromises()

    expect(wrapper.emitted('query-change').at(-1)[0].conditions).toEqual([])
    expect(wrapper.emitted('query-failed')).toBeUndefined()
  })

  describe('the query builder above the table', () => {
    it('has no tabs, and a query button that opens and closes the builder', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()
      const toggle = wrapper.find('.parquet-toolbar .parquet-query-toggle')

      expect(wrapper.find('.parquet-tabs').exists()).toBe(false)
      expect(wrapper.find('.nav-link').exists()).toBe(false)
      expect(toggle.text()).toBe('Query')
      expect(toggle.attributes('aria-expanded')).toBe('false')
      expect(wrapper.findComponent({ name: 'QueryBuilder' }).exists()).toBe(false)

      await toggle.trigger('click')
      expect(toggle.attributes('aria-expanded')).toBe('true')
      expect(wrapper.findComponent({ name: 'QueryBuilder' }).exists()).toBe(true)

      await toggle.trigger('click')
      expect(wrapper.findComponent({ name: 'QueryBuilder' }).exists()).toBe(false)
    })

    it('puts the builder between the button and the table', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()
      await openQuery(wrapper)

      const order = [...wrapper.element.querySelectorAll('.parquet-toolbar, .parquet-query, .parquet-table-stub')]
        .map(el => el.className.split(' ')[0])
      expect(order).toEqual(['parquet-toolbar', 'parquet-query', 'parquet-table-stub'])
    })

    it('says that a query renders at most 10,000 rows', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()
      await openQuery(wrapper)

      expect(wrapper.find('.query-builder-help').text())
        .toBe('Find rows that match all of these conditions and render at most 10,000')
    })

    it('shows no query button when the file has no columns to query', async () => {
      loadParquetMetadata.mockResolvedValue({
        file: {}, metadata: {}, columnNames: [], columnFields: [], totalRows: 0,
        geometryColumn: null, bboxMapping: null, crs: null, crsDefinition: null,
      })
      const wrapper = viewer([asset('a', A)])
      await flushPromises()

      expect(wrapper.find('.parquet-query-toggle').exists()).toBe(false)
    })

    it('filters the table below, keeps the builder open, and counts the conditions on the button', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.find('.parquet-query').exists()).toBe(true)
      expect(wrapper.text()).not.toContain('Filtered by')
      expect(wrapper.find('.parquet-query-count').text()).toBe('1')

      await wrapper.find('.query-clear').trigger('click')
      await flushPromises()

      expect(wrapper.find('.parquet-query-count').exists()).toBe(false)
      expect(wrapper.emitted('query-change').at(-1)[0].conditions).toEqual([])
    })

    it('shows the message in the builder when a Clear fails', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()
      await runQuery(wrapper)
      await flushPromises()
      loadParquetRows.mockRejectedValueOnce(new Error('boom'))

      await wrapper.find('.query-clear').trigger('click')
      await flushPromises()

      expect(wrapper.find('.query-builder-error').text()).toContain('boom')
    })

    it('says that a query runs while it loads, and that a Clear loads rows', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()
      let finish
      loadParquetRows.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))

      await runQuery(wrapper)
      expect(wrapper.find('.parquet-loading .ms-2').text()).toBe('Running query...')
      finish({ columns: ['id'], rows: [[2]], totalRows: 1, loadedRows: 1 })
      await flushPromises()

      wrapper.vm.parquetMetadata = { num_rows: 2 }
      loadParquetRows.mockImplementationOnce(() => new Promise(() => {}))
      await wrapper.find('.query-clear').trigger('click')
      expect(wrapper.find('.parquet-loading .ms-2').text()).toBe('Loading rows (2)...')
    })

    it('shows the rows before the map gets the geometry, and tells the map only after', async () => {
      let release
      const wrapper = viewer([asset('a', A)])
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
      const wrapper = viewer([asset('a', A)])
      await flushPromises()
      loadQueryGeometry.mockRejectedValueOnce(new Error('boom'))

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.emitted('query-change').at(-1)).toEqual([{ conditions: [condition], url: A }])
    })

    it('shows the message in the builder when the query fails', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()
      loadParquetRows.mockRejectedValueOnce(new Error('boom'))

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.find('.query-builder-error').text()).toContain('boom')
      expect(wrapper.find('.parquet-query-count').exists()).toBe(false)
    })

    it('says that the query reads too much of the file when the byte budget stopped it', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()
      loadParquetRows.mockRejectedValueOnce(Object.assign(new Error('over the budget'), {
        code: 'byteBudget', bytes: 120_000_000, maxBytes: 50_000_000,
      }))

      await runQuery(wrapper)
      await flushPromises()

      const message = wrapper.find('.query-builder-error').text()
      expect(message).toContain('reads too much of the file')
      expect(message).toContain('120 MB')
      expect(message).toContain('50.0 MB')
      // Not the generic "failed to load" message.
      expect(message).not.toContain('over the budget')
    })
  })
})
