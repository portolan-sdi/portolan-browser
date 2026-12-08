import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import ParquetViewer from '../../src/components/ParquetViewer.vue'
import en from '../../src/locales/en/texts.json'
import { loadParquetMetadata, loadParquetRows, resolveParquetGlob } from '../../src/utils/parquet'

vi.mock('../../src/utils/parquet', () => ({
  createPartitionPlaceholder: vi.fn(),
  findParquetAssets: assets => assets,
  loadParquetMetadata: vi.fn(),
  loadParquetRows: vi.fn(),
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
      ParquetTable: { name: 'ParquetTable', props: ['totalRows', 'loadedRows'], template: '<div />' },
    },
  },
})

const condition = { id: 1, column: 'id', kind: 'number', op: 'gt', value: '1' }

async function runQuery(wrapper) {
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

  describe('the Data and Query tabs', () => {
    it('has a Data tab and a Query tab, and starts on Data', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()

      expect(wrapper.findAll('.parquet-tabs .nav-link').map(t => t.text())).toEqual(['Data', 'Query'])
      expect(wrapper.vm.activeTab).toBe('parquet-tab-data')
    })

    it('shows the rows on the Data tab after a query, with the filter and a Clear button', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()
      wrapper.vm.activeTab = 'parquet-tab-query'

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.vm.activeTab).toBe('parquet-tab-data')
      expect(wrapper.find('.parquet-filter-summary').text()).toBe('Filtered by 1 condition')

      await wrapper.find('.parquet-filter-clear').trigger('click')
      await flushPromises()

      expect(wrapper.find('.parquet-filter').exists()).toBe(false)
      expect(wrapper.emitted('query-change').at(-1)[0].conditions).toEqual([])
    })

    it('opens the Query tab with the message when a Clear on the Data tab fails', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()
      await runQuery(wrapper)
      await flushPromises()
      expect(wrapper.vm.activeTab).toBe('parquet-tab-data')
      loadParquetRows.mockRejectedValueOnce(new Error('boom'))

      await wrapper.find('.parquet-filter-clear').trigger('click')
      await flushPromises()

      expect(wrapper.vm.activeTab).toBe('parquet-tab-query')
      expect(wrapper.vm.validationError).toContain('boom')
    })

    it('stays on the Query tab when the query fails', async () => {
      const wrapper = viewer([asset('a', A)])
      await flushPromises()
      wrapper.vm.activeTab = 'parquet-tab-query'
      loadParquetRows.mockRejectedValueOnce(new Error('boom'))

      await runQuery(wrapper)
      await flushPromises()

      expect(wrapper.vm.activeTab).toBe('parquet-tab-query')
      expect(wrapper.find('.parquet-filter').exists()).toBe(false)
    })
  })
})
