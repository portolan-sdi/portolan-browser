import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ParquetViewer from '../../src/components/ParquetViewer.vue'
import ParquetTable from '../../src/components/ParquetTable.vue'
import en from '../../src/locales/en/texts.json'
import es from '../../src/locales/es/texts.json'
import { loadParquetMetadata } from '../../src/utils/parquet'
import { estimateWorkingSet, readWorkingSet } from '../../src/utils/parquetWorkingSet'

vi.mock('../../src/utils/parquet', () => ({
  createPartitionPlaceholder: vi.fn(),
  findParquetAssets: assets => assets,
  loadParquetMetadata: vi.fn(),
  getBboxForRow: vi.fn(),
  GLOB_UNRESOLVED: 'globUnresolved',
  isLoadableParquetAsset: () => true,
  isParquetAsset: () => true,
  isPartitionPlaceholder: () => false,
  readMirrorRowTotal: vi.fn(),
  resolveParquetGlob: vi.fn(asset => Promise.resolve({
    url: asset.getAbsoluteUrl(), files: [asset.getAbsoluteUrl()], expandAll: null, partition: null,
  })),
}))

// `rowRefKey` and the byte budget keep their real values: they are the engine's
// own contract with the viewer, and a stub of either would let the two drift.
vi.mock('../../src/utils/parquetWorkingSet', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    countWorkingSet: vi.fn(async () => ({ count: 0, exact: true })),
    estimateWorkingSet: vi.fn(),
    readRowGeometries: vi.fn(async () => ({ geometries: new Map() })),
    readWorkingSet: vi.fn(),
  }
})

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

const metadataOf = () => ({
  file: {}, metadata: { num_rows: 25000 }, columnNames: ['id'],
  columnFields: [{ name: 'id', type: 'long' }], totalRows: 25000,
  geometryColumn: null, bboxMapping: null, crs: null, crsDefinition: null,
})

const workingSetOf = () => ({
  rows: [{ id: 1 }], indexes: [{ file: 'https://example.test/data.parquet', index: 0 }],
  columns: ['id'], totalMatched: { count: 1, exact: true },
  scanned: { rowGroups: 1, partitions: 1, bytes: 1024 },
  complete: true, sources: [], unopened: [], reprojected: null, geometryColumn: null, reason: null,
})

beforeEach(() => {
  estimateWorkingSet.mockReturnValue({ bytes: 1024, seconds: 1, slow: false, rows: 25000 })
  readWorkingSet.mockResolvedValue(workingSetOf())
})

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

  // The working set is the whole result, so the footer counts it and claims
  // nothing further.
  // Zero is not a count the "Showing all" wording bends around: in Spanish it
  // reads "las 0 filas". A query that matched nothing says so.
  it.each([[0, 'Ninguna fila coincidió'], [1, 'Mostrando la única fila'], [2, 'Mostrando las 2 filas']])(
    'translates the footer count when the working set is the whole result, for %i rows',
    (count, label) => {
      const wrapper = table({
        rows: Array.from({ length: count }, (_, i) => [i, null]),
        totalRows: count,
        loadedRows: count,
        complete: true,
      })
      expect(wrapper.find('.parquet-row-count').text()).toBe(label)
      wrapper.unmount()
    }
  )

  it('translates and formats a footer count over a part of the result', () => {
    const wrapper = table({ loadedRows: 10000, totalRows: 25000 })
    expect(wrapper.find('.parquet-row-count').text()).toBe('Mostrando las primeras 10.000 de 25.000 filas')
    wrapper.unmount()
  })

  it('marks a count the byte budget cut short as a lower bound', () => {
    const wrapper = table({ loadedRows: 101, totalRows: 25000, totalExact: false })
    expect(wrapper.find('.parquet-row-count').text()).toBe('Mostrando las primeras 101 de 25.000+ filas')
    wrapper.unmount()
  })

  // The two statements the footer makes beside the count: which part of a
  // partitioned collection the rows came from, and the offer of the rest.
  it('translates the partition note and the offer of every matching row', () => {
    const wrapper = table({
      partitionNote: 'de 3 de 54 particiones',
      canFetchAll: true,
    })
    expect(wrapper.find('.parquet-partition-note').text()).toBe('de 3 de 54 particiones')
    const fetchAll = wrapper.find('.parquet-fetch-all')
    expect(fetchAll.text()).toBe('Traer todas')
    expect(fetchAll.attributes('title'))
      .toBe('Lee todas las filas que coinciden. Un resultado grande tarda más.')
    wrapper.unmount()
  })

  it('translates the footer count, the column picker and the zoom label', () => {
    const wrapper = table()
    expect(wrapper.find('.parquet-row-count').text()).toBe('Mostrando las primeras 101 de 25.000 filas')
    // The fixture offers one column to choose. The geometry is the zoom
    // button, which the reader cannot hide, and the count holds it.
    expect(wrapper.find('.column-picker-toggle').text()).toBe('Columnas (2 de 2)')
    expect(wrapper.find('.parquet-zoom-btn').attributes('title')).toBe('Acercar a la entidad')
    // Nothing in the pane or the footer falls back to English.
    expect(wrapper.text()).not.toMatch(/rows|columns|Columns|Showing|Fetching/)
    wrapper.unmount()
  })

  // Two loaders, two messages. The footer pass reads the file's own details;
  // what follows is the rows of a run. Calling the row read "metadata" left a
  // reader watching a ten-second loader for something else entirely.
  it('tells the metadata pass and the row read apart', async () => {
    const metadata = deferred()
    const rows = deferred()
    loadParquetMetadata.mockReturnValueOnce(metadata.promise)
    readWorkingSet.mockReturnValueOnce(rows.promise)
    const wrapper = viewer([asset])
    expect(wrapper.text()).toContain('Tabla')
    expect(wrapper.text()).toContain('Cargando los detalles del archivo...')

    metadata.resolve(metadataOf())
    await flushPromises()

    expect(wrapper.text()).not.toContain('Cargando los detalles del archivo...')
    expect(wrapper.find('.chip-progress').text()).toContain('Cargando datos...')

    rows.resolve(workingSetOf())
    await flushPromises()

    expect(wrapper.vm.running).toBe(false)
    expect(wrapper.find('.chip-progress').exists()).toBe(false)
    wrapper.unmount()
  })

  // The reader presses Run, not the viewer, so the button and its states are
  // texts they read on every query.
  it('translates the Run button, its edited note and the cost warning', async () => {
    const wrapper = viewer([asset])
    loadParquetMetadata.mockResolvedValue(metadataOf())
    await flushPromises()

    expect(wrapper.find('.chip-run').text()).toContain('Ejecutar consulta')
    expect(wrapper.find('.chip-add').text()).toBe('+ Añadir filtro')

    await wrapper.setData({ warning: 'Esta consulta lee unos 57 MB y puede tardar unos 12 segundos.' })
    expect(wrapper.find('.chip-warning-text').text()).toContain('puede tardar')
    expect(wrapper.findAll('.chip-warning button').map(button => button.text()))
      .toEqual(['Ejecutar de todos modos', 'Cancelar'])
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
