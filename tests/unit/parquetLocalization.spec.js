import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ParquetViewer from '../../src/components/ParquetViewer.vue'
import ParquetTable from '../../src/components/ParquetTable.vue'
import en from '../../src/locales/en/texts.json'
import es from '../../src/locales/es/texts.json'
import { loadParquetMetadata, loadParquetRows } from '../../src/utils/parquet'

vi.mock('../../src/utils/parquet', () => ({
  countMatchingRows: vi.fn(async () => ({ count: 0, exact: true })),
  createPartitionPlaceholder: vi.fn(),
  findParquetAssets: assets => assets,
  loadParquetMetadata: vi.fn(),
  loadParquetRows: vi.fn(),
  loadQueryGeometry: vi.fn(async () => true),
  getBboxForRow: vi.fn(),
  GLOB_UNRESOLVED: 'globUnresolved',
  isLoadableParquetAsset: () => true,
  isParquetAsset: () => true,
  isPartitionPlaceholder: () => false,
  readMirrorRowTotal: vi.fn(),
  resolveParquetGlob: vi.fn(asset => Promise.resolve({ url: asset.getAbsoluteUrl(), partition: null })),
  MAX_ROWS: 10000,
}))

const localization = () => createI18n({
  legacy: true,
  locale: 'es',
  fallbackLocale: 'en',
  messages: { en, es },
})

const missingKeys = (reference, translated, path = []) =>
  Object.entries(reference).flatMap(([key, value]) => {
    const next = [...path, key]
    if (!Object.hasOwn(translated ?? {}, key)) {return [next.join('.')];}
    return typeof value === 'object'
      ? missingKeys(value, translated[key], next)
      : translated[key] ? [] : [next.join('.')]
  })

const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

const viewer = (assets = []) => mount(ParquetViewer, {
  props: { assets },
  global: {
    plugins: [localization()],
    stubs: {
      BCollapse: { template: '<div><slot /></div>' },
      BBadge: { template: '<span><slot /></span>' },
      ParquetTable: true,
    },
  },
})

const asset = {
  getKey: () => 'data',
  getAbsoluteUrl: () => 'https://example.test/data.parquet',
}

afterEach(() => vi.resetAllMocks())

describe('Spanish GeoParquet localization', () => {
  it('defines every English text key without relying on fallback', () => {
    expect(missingKeys(en, es)).toEqual([])
  })

  const table = (props = {}) => mount(ParquetTable, {
    props: {
      columns: ['id', 'geometry'],
      rows: Array.from({ length: 101 }, (_, i) => [i, null]),
      totalRows: 25000,
      loadedRows: 101,
      geometryColumn: 'geometry',
      ...props,
    },
    global: { plugins: [localization()] },
  })

  it.each([[0, '0 filas'], [1, '1 fila'], [2, '2 filas']])(
    'translates the footer count when the table holds every matching row, for %i rows',
    (count, label) => {
      const wrapper = table({
        rows: Array.from({ length: count }, (_, i) => [i, null]),
        totalRows: count,
        loadedRows: count,
      })
      expect(wrapper.find('.parquet-row-count').text()).toBe(label)
      wrapper.unmount()
    }
  )

  it('translates and formats a footer count over a part of the result', () => {
    const wrapper = table({ loadedRows: 10000, totalRows: 25000 })
    expect(wrapper.find('.parquet-row-count').text()).toBe('Mostrando 10.000 de 25.000 filas')
    wrapper.unmount()
  })

  it('marks a count the byte budget cut short as a lower bound', () => {
    const wrapper = table({ loadedRows: 101, totalRows: 25000, totalExact: false })
    expect(wrapper.find('.parquet-row-count').text()).toBe('Mostrando 101 de 25.000+ filas')
    wrapper.unmount()
  })

  it('translates the note on an order that covers only the loaded rows', () => {
    const wrapper = table({ sort: { column: 'id', dir: 'asc' }, sortedWithinLoaded: true })
    const note = wrapper.find('.parquet-sort-note')
    expect(note.text()).toBe('ordenado dentro de las filas cargadas')
    expect(note.attributes('title'))
      .toBe('La tabla contiene una parte del resultado, así que este orden abarca las filas cargadas y no toda la tabla.')
    wrapper.unmount()
  })

  it('translates the footer count, the column picker and the zoom label', () => {
    const wrapper = table()
    expect(wrapper.find('.parquet-row-count').text()).toBe('Mostrando 101 de 25.000 filas')
    // The fixture offers one column: the geometry is the zoom button, not a
    // column the reader can show.
    expect(wrapper.find('.column-picker-toggle').text()).toBe('Columnas (1 de 1)')
    expect(wrapper.find('.parquet-zoom-btn').attributes('title')).toBe('Acercar a la entidad')
    // Nothing in the pane or the footer falls back to English.
    expect(wrapper.text()).not.toMatch(/rows|columns|Columns|Showing|Fetching/)
    wrapper.unmount()
  })

  it('translates metadata and row loading messages', async () => {
    const metadata = deferred()
    const rows = deferred()
    loadParquetMetadata.mockReturnValueOnce(metadata.promise)
    loadParquetRows.mockReturnValueOnce(rows.promise)
    const wrapper = viewer([asset])
    expect(wrapper.text()).toContain('Tabla')
    expect(wrapper.text()).toContain('Cargando metadatos...')
    metadata.resolve({ totalRows: 25000, columnNames: ['id'], file: {}, metadata: {} })
    await flushPromises()
    // The preview reads one page, DEFAULT_LIMIT rows, and not the whole file.
    expect(wrapper.text()).toContain('Cargando filas (100)...')
    rows.resolve({ columns: ['id'], rows: [[1]], totalRows: 25000, loadedRows: 1 })
    await flushPromises()
    expect(wrapper.vm.loading).toBe(false)
    wrapper.unmount()
  })

  it.each([
    ['Failed to fetch', 'No se puede mostrar la vista previa:'],
    ['invalid footer', 'No se pudieron cargar los datos parquet: invalid footer'],
  ])('translates errors and retry controls for %s', async (message, translated) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    loadParquetMetadata.mockRejectedValueOnce(new Error(message))
    const wrapper = viewer([asset])
    await flushPromises()
    expect(wrapper.find('.parquet-error').text()).toContain(translated)
    expect(wrapper.find('.parquet-error button').text()).toBe('Reintentar')
    wrapper.unmount()
    vi.restoreAllMocks()
  })
})
