import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import ParquetViewer from '../../src/components/ParquetViewer.vue'
import en from '../../src/locales/en/texts.json'
import { createCopyDefinition } from '../../src/utils/workingCopy'
import { loadParquetMetadata, readMirrorRowTotal, resolveParquetGlob } from '../../src/utils/parquet'
import {
  countWorkingSet, estimateWorkingSet, readWorkingSet,
} from '../../src/utils/parquetWorkingSet'
import { isPartitionPlaceholder } from '../../src/utils/parquetGlob.js'

// The placeholder factory comes from the real module: its shape is the
// contract between the viewer and the resolver, and a hand-written stub here
// would let the two drift apart.
vi.mock('../../src/utils/parquet', async (importOriginal) => ({
  // The geometry helpers keep their real values: utils/workingCopy.js boxes
  // every row of a copy through `bboxFromGeoJson`, and a stub of it would make
  // every local spatial test answer the same way.
  ...(await importOriginal()),
  createPartitionPlaceholder: (await vi.importActual('../../src/utils/parquetGlob.js'))
    .createPartitionPlaceholder,
  findParquetAssets: assets => assets,
  loadParquetMetadata: vi.fn(),
  getBboxForRow: vi.fn(),
  GLOB_UNRESOLVED: 'globUnresolved',
  // The href term keeps the stub from answering true for the synthetic
  // partition entry, which names no file at all.
  isLoadableParquetAsset: asset => {
    const href = asset.getAbsoluteUrl?.() || asset.href || '';
    return href.endsWith('.parquet') && !/\*|%2A/i.test(href);
  },
  isParquetAsset: asset => /\.parquet/i.test(asset.getAbsoluteUrl?.() || asset.href || ''),
  isPartitionPlaceholder: (await vi.importActual('../../src/utils/parquetGlob.js'))
    .isPartitionPlaceholder,
  readMirrorRowTotal: vi.fn(),
  resolveParquetGlob: vi.fn(),
}))

// `rowRefKey` and the byte budget stay real: the viewer keys its geometry map
// with the former and spends against the latter, and both are the engine's.
vi.mock('../../src/utils/parquetWorkingSet', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    countWorkingSet: vi.fn(),
    estimateWorkingSet: vi.fn(),
    readRowGeometries: vi.fn(async () => ({ geometries: new Map() })),
    readWorkingSet: vi.fn(),
  }
})

const GLOB_HREF = 'https://data.test/ftw/2017/zone=*/utm*.parquet'
const PARTITION_HREF = 'https://data.test/ftw/2017/zone=01/utm01.parquet'

const viewer = (assets = []) => mount(ParquetViewer, {
  props: { assets },
  global: {
    plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })],
    stubs: {
      BCollapse: { template: '<div><slot /></div>' },
      BBadge: { template: '<span><slot /></span>' },
      // Declares the props the tests read, which a generated stub does not.
      ParquetTable: {
        name: 'ParquetTable',
        props: ['totalRows', 'loadedRows', 'totalExact', 'complete', 'partitionNote',
          'footerCount'],
        template: '<div class="parquet-table-stub" />',
      },
    },
  },
})

const globAsset = {
  getKey: () => 'data',
  getAbsoluteUrl: () => GLOB_HREF,
}

// What the resolver answers now: the partitions known without further
// requests, and `expandAll` for the rest. See utils/parquetGlob.js.
const resolved = ({ url = PARTITION_HREF, files = null, expandAll = null, partition = null } = {}) => ({
  url, files: files ?? [url], expandAll, partition,
})

const tableLoads = (rows = 6311, { complete = false, scanned = 1 } = {}) => {
  loadParquetMetadata.mockResolvedValue({
    file: {}, metadata: { num_rows: rows }, columnNames: ['id'],
    columnFields: [{ name: 'id', type: 'long' }], totalRows: rows,
    geometryColumn: 'geometry', bboxMapping: null, crs: null, crsDefinition: null,
  })
  readWorkingSet.mockResolvedValue({
    rows: Array.from({ length: Math.min(rows, 5000) }, (_, i) => ({ id: i })),
    indexes: Array.from({ length: Math.min(rows, 5000) }, (_, i) => ({ file: PARTITION_HREF, index: i })),
    columns: ['id'],
    totalMatched: { count: Math.min(rows, 5000), exact: complete },
    scanned: { rowGroups: 1, partitions: scanned, bytes: 2048 },
    complete,
    sources: [],
    unopened: [],
    reprojected: null,
    geometryColumn: 'geometry',
    reason: null,
  })
}

const deferred = () => {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const partitionOf = (extra = {}) => ({
  title: 'UTM zone 1', count: 54, totalRows: null, mirrorUrl: null, ...extra,
})

const tableProps = wrapper => wrapper.findComponent({ name: 'ParquetTable' }).props()
// What the copy says the collection holds. The table's own denominator is the
// copy, never the collection, so the collection's total lives in the copy's
// provenance: it is what the dialog and the control reason about, and what the
// partition metadata and the item mirror supply.
const copyTotal = wrapper => wrapper.vm.copy?.provenance?.totalRows ?? null

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  estimateWorkingSet.mockReturnValue({ bytes: 2048, seconds: 1, slow: false, rows: 6311 })
  // The count covers the partitions the run opened. An unfiltered read of one
  // partition of many must still report the collection's total, so a resolved
  // count here is the assertion that the count does not shadow it.
  countWorkingSet.mockResolvedValue({ count: 7335, exact: true })
})

afterEach(() => {
  vi.resetAllMocks()
  vi.restoreAllMocks()
})

describe('ParquetViewer glob resolution', () => {
  it('reads the partition the resolver returns, not the wildcard href', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({ partition: partitionOf() }))
    tableLoads()
    const wrapper = viewer([globAsset])
    await flushPromises()
    expect(resolveParquetGlob).toHaveBeenCalledWith(globAsset, { signal: expect.any(AbortSignal) })
    expect(loadParquetMetadata).toHaveBeenCalledWith(PARTITION_HREF, expect.objectContaining({ signal: expect.anything() }))
    expect(wrapper.find('.parquet-error').exists()).toBe(false)
    wrapper.unmount()
  })

  // The footer states what the working set covers, not what the preview might
  // have covered: a reader who sorts these rows is sorting one partition's.
  it('says which part of a partitioned collection the working set covers', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({ partition: partitionOf() }))
    tableLoads()
    const wrapper = viewer([globAsset])
    await flushPromises()
    expect(tableProps(wrapper).partitionNote).toBe('from 1 of 54 partitions')
    wrapper.unmount()
  })

  it('says nothing about partitions once the run covered them all', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({
      files: [PARTITION_HREF, 'https://data.test/ftw/2017/zone=02/utm02.parquet'],
      partition: partitionOf({ count: 2 }),
    }))
    tableLoads(6311, { complete: true, scanned: 2 })
    const wrapper = viewer([globAsset])
    await flushPromises()
    expect(tableProps(wrapper).partitionNote).toBeNull()
    wrapper.unmount()
  })

  it('shows no partition note for a collection of one file', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({ partition: null }))
    tableLoads()
    const wrapper = viewer([{ getKey: () => 'data', getAbsoluteUrl: () => PARTITION_HREF }])
    await flushPromises()
    expect(tableProps(wrapper).partitionNote).toBeNull()
    wrapper.unmount()
  })

  it('reports an unexpandable wildcard with its own message', async () => {
    const error = new Error('No item links expand the pattern')
    error.code = 'globUnresolved'
    resolveParquetGlob.mockRejectedValue(error)
    const wrapper = viewer([globAsset])
    await flushPromises()
    expect(wrapper.find('.parquet-error').text()).toContain('a pattern over many files')
    expect(loadParquetMetadata).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('falls back to the next loadable asset when the default pick is an unexpandable glob', async () => {
    const plainAsset = { getKey: () => 'mirror', getAbsoluteUrl: () => PARTITION_HREF }
    const error = new Error('No item links expand the pattern')
    error.code = 'globUnresolved'
    // By key, not identity: Vue hands the component a reactive proxy of the asset.
    resolveParquetGlob.mockImplementation(asset => asset.getKey() === 'data'
      ? Promise.reject(error)
      : Promise.resolve(resolved({ url: asset.getAbsoluteUrl() })))
    tableLoads()
    const wrapper = viewer([globAsset, plainAsset])
    await flushPromises()
    expect(wrapper.find('.parquet-error').exists()).toBe(false)
    expect(loadParquetMetadata).toHaveBeenCalledWith(PARTITION_HREF, expect.objectContaining({ signal: expect.anything() }))
    expect(wrapper.vm.selectedAssetKey).toBe('mirror')
    wrapper.unmount()
  })

  it('keeps the error when the user picked the glob asset themselves', async () => {
    const plainAsset = { getKey: () => 'mirror', getAbsoluteUrl: () => PARTITION_HREF }
    const error = new Error('No item links expand the pattern')
    error.code = 'globUnresolved'
    // By key, not identity: Vue hands the component a reactive proxy of the asset.
    resolveParquetGlob.mockImplementation(asset => asset.getKey() === 'data'
      ? Promise.reject(error)
      : Promise.resolve(resolved({ url: asset.getAbsoluteUrl() })))
    tableLoads()
    const wrapper = viewer([plainAsset, globAsset])
    await flushPromises()
    await wrapper.setData({ selectedAssetKey: 'data' })
    await flushPromises()
    expect(wrapper.find('.parquet-error').text()).toContain('a pattern over many files')
    expect(wrapper.vm.selectedAssetKey).toBe('data')
    wrapper.unmount()
  })

  it('drops a stale load when the user switches assets during the resolve', async () => {
    const plainAsset = { getKey: () => 'mirror', getAbsoluteUrl: () => PARTITION_HREF }
    const slow = deferred()
    resolveParquetGlob.mockImplementation(asset => asset.getKey() === 'data'
      ? slow.promise
      : Promise.resolve(resolved({ url: asset.getAbsoluteUrl() })))
    tableLoads()
    const wrapper = viewer([globAsset, plainAsset])
    await wrapper.setData({ selectedAssetKey: 'mirror' })
    await flushPromises()
    // The stale resolve lands after the switch and must change nothing.
    slow.resolve(resolved({ url: 'https://data.test/stale.parquet', partition: partitionOf() }))
    await flushPromises()
    expect(tableProps(wrapper).partitionNote).toBeNull()
    expect(loadParquetMetadata).not.toHaveBeenCalledWith('https://data.test/stale.parquet')
    expect(loadParquetMetadata).toHaveBeenCalledWith(PARTITION_HREF, expect.objectContaining({ signal: expect.anything() }))
    wrapper.unmount()
  })

  it('counts the rows of the collection, not of the partition it read', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({
      partition: partitionOf({ totalRows: 133102683 }),
    }))
    tableLoads(7335)
    const wrapper = viewer([globAsset])
    await flushPromises()
    expect(copyTotal(wrapper)).toBe(133102683)
    expect(tableProps(wrapper).loadedRows).toBe(5000)
    expect(readMirrorRowTotal).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps the collection total while the reader filters the copy', async () => {
    // A chip filters the rows the copy holds. What the collection itself holds
    // is a fact about the collection, so no filter changes it.
    resolveParquetGlob.mockResolvedValue(resolved({
      partition: partitionOf({ totalRows: 133102683 }),
    }))
    tableLoads(7335)
    const wrapper = viewer([globAsset])
    await flushPromises()

    wrapper.vm.applyConditions([{
      id: 1, kind: 'attribute', enabled: true, column: 'id', valueKind: 'number', op: 'gt', value: '1',
    }])
    await nextTick()

    expect(copyTotal(wrapper)).toBe(133102683)
    wrapper.unmount()
  })

  it('totals the partitions from the item mirror when no count is declared', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({
      partition: partitionOf({ mirrorUrl: 'https://data.test/ftw/2017/items.parquet' }),
    }))
    tableLoads(7335)
    readMirrorRowTotal.mockResolvedValue(133102683)
    const wrapper = viewer([globAsset])
    await flushPromises()
    expect(readMirrorRowTotal).toHaveBeenCalledWith('https://data.test/ftw/2017/items.parquet')
    expect(copyTotal(wrapper)).toBe(133102683)
    wrapper.unmount()
  })

  // No declared count and no mirror. The footer of the partition the preview
  // opened is then the best statement there is, and it is a statement: the
  // reader is not told a number nobody measured.
  it('falls back to the footer of the partition it opened', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({ partition: partitionOf() }))
    tableLoads(7335)
    const wrapper = viewer([globAsset])
    await flushPromises()
    expect(copyTotal(wrapper)).toBe(7335)
    expect(tableProps(wrapper).partitionNote).toBe('from 1 of 54 partitions')
    wrapper.unmount()
  })

  it('keeps the preview when the mirror read fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    resolveParquetGlob.mockResolvedValue(resolved({
      partition: partitionOf({ mirrorUrl: 'https://data.test/ftw/2017/items.parquet' }),
    }))
    tableLoads(7335)
    readMirrorRowTotal.mockRejectedValue(new Error('fetch head failed 404'))
    const wrapper = viewer([globAsset])
    await flushPromises()
    expect(wrapper.find('.parquet-error').exists()).toBe(false)
    expect(copyTotal(wrapper)).toBe(7335)
    wrapper.unmount()
  })

  // One file, one footer: the count of an unconditioned query over it is the
  // number the footer states, and nothing has to scan for it.
  it('counts the rows of a concrete asset from the file itself', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({ partition: null }))
    tableLoads(7335)
    const wrapper = viewer([{ getKey: () => 'cells', getAbsoluteUrl: () => PARTITION_HREF }])
    await flushPromises()
    expect(copyTotal(wrapper)).toBe(7335)
    expect(countWorkingSet).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('drops a mirror total that arrives after the reader selects another asset', async () => {
    const late = deferred()
    resolveParquetGlob.mockResolvedValue(resolved({
      partition: partitionOf({ mirrorUrl: 'https://data.test/ftw/2017/items.parquet' }),
    }))
    tableLoads(7335)
    readMirrorRowTotal.mockReturnValue(late.promise)
    const concrete = { getKey: () => 'cells', getAbsoluteUrl: () => 'https://data.test/cells.parquet' }
    const wrapper = viewer([globAsset, concrete])
    await flushPromises()

    resolveParquetGlob.mockResolvedValue(resolved({ url: 'https://data.test/cells.parquet' }))
    await wrapper.setData({ selectedAssetKey: 'cells' })
    await flushPromises()
    late.resolve(133102683)
    await flushPromises()

    expect(wrapper.vm.collectionRows).toBeNull()
    expect(copyTotal(wrapper)).toBe(7335)
    wrapper.unmount()
  })

  it('clears the partition note when the selected asset changes', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({ partition: partitionOf() }))
    tableLoads()
    const concrete = { getKey: () => 'cells', getAbsoluteUrl: () => 'https://data.test/cells.parquet' }
    const wrapper = viewer([globAsset, concrete])
    await flushPromises()
    expect(tableProps(wrapper).partitionNote).toBe('from 1 of 54 partitions')

    resolveParquetGlob.mockResolvedValue(resolved({ url: 'https://data.test/cells.parquet' }))
    await wrapper.setData({ selectedAssetKey: 'cells' })
    await flushPromises()
    expect(tableProps(wrapper).partitionNote).toBeNull()
    wrapper.unmount()
  })
})

// A Portolan v0.3 partitioned collection declares `partition:glob` and may
// publish no concrete parquet data asset, because the spec forbids a wildcard
// href. The viewer then offers one synthetic entry for the partitioned data.
const partitionedCollection = ({ glob = 's3://ftw/at/year=*/*.parquet', fileCount = 54 } = {}) => ({
  getMetadata: field => ({
    'partition:glob': glob,
    'partition:file_count': fileCount,
    'storage:schemes': {},
  })[field],
  getAssets: () => [],
  getStacLinksWithRel: () => [],
})

const mirrorAsset = context => ({
  getKey: () => 'items',
  title: 'Item mirror',
  getAbsoluteUrl: () => 'https://data.test/ftw/at/items.parquet',
  hasRole: role => role === 'collection-mirror',
  getContext: () => context,
})

const dataAsset = context => ({
  getKey: () => 'data',
  title: 'All data',
  getAbsoluteUrl: () => 'https://data.test/ftw/at/all.parquet',
  hasRole: role => role === 'data',
  getContext: () => context,
})

describe('ParquetViewer partitioned collection without a concrete asset', () => {
  it('offers a partitioned entry and previews it by default', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({ partition: partitionOf({ title: 'part-0.parquet' }) }))
    tableLoads()
    const wrapper = viewer([mirrorAsset(partitionedCollection())])
    await flushPromises()
    expect(wrapper.vm.parquetAssets).toHaveLength(2)
    expect(wrapper.findAll('option').map(option => option.text()))
      .toContain('Partitioned data (54 files)')
    expect(wrapper.vm.selectedAsset.title).toBe('Partitioned data (54 files)')
    expect(isPartitionPlaceholder(resolveParquetGlob.mock.calls[0][0])).toBe(true)
    expect(loadParquetMetadata).toHaveBeenCalledWith(PARTITION_HREF, expect.objectContaining({ signal: expect.anything() }))
    expect(tableProps(wrapper).partitionNote).toBe('from 1 of 54 partitions')
    wrapper.unmount()
  })

  it('names the entry without a count when the collection declares none', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({ partition: partitionOf() }))
    tableLoads()
    const wrapper = viewer([mirrorAsset(partitionedCollection({ fileCount: null }))])
    await flushPromises()
    expect(wrapper.vm.selectedAsset.title).toBe('Partitioned data')
    wrapper.unmount()
  })

  it('offers no partitioned entry when the collection has a concrete data asset', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({ url: 'https://data.test/ftw/at/all.parquet' }))
    tableLoads()
    const wrapper = viewer([dataAsset(partitionedCollection())])
    await flushPromises()
    expect(wrapper.vm.parquetAssets).toHaveLength(1)
    expect(wrapper.vm.selectedAsset.title).toBe('All data')
    expect(isPartitionPlaceholder(resolveParquetGlob.mock.calls[0][0])).toBe(false)
    wrapper.unmount()
  })

  it('offers no partitioned entry when the collection declares no glob', async () => {
    resolveParquetGlob.mockResolvedValue(resolved({ url: 'https://data.test/ftw/at/items.parquet' }))
    tableLoads()
    const wrapper = viewer([mirrorAsset(partitionedCollection({ glob: null }))])
    await flushPromises()
    expect(wrapper.vm.parquetAssets).toHaveLength(1)
    expect(wrapper.vm.selectedAsset.title).toBe('Item mirror')
    wrapper.unmount()
  })

  it('falls back to a readable asset when the expansion fails', async () => {
    const error = new Error('Listing matched no files for the partition glob')
    error.code = 'globUnresolved'
    resolveParquetGlob.mockImplementation(asset => isPartitionPlaceholder(asset)
      ? Promise.reject(error)
      : Promise.resolve(resolved({ url: asset.getAbsoluteUrl() })))
    tableLoads()
    const wrapper = viewer([mirrorAsset(partitionedCollection())])
    await flushPromises()
    expect(wrapper.vm.selectedAssetKey).toBe('items')
    expect(loadParquetMetadata).toHaveBeenCalledWith('https://data.test/ftw/at/items.parquet', expect.objectContaining({ signal: expect.anything() }))
    wrapper.unmount()
  })

  it('falls back when the listing fails with an error that carries no code', async () => {
    // A blocked cross-origin listing rejects with a bare TypeError. The
    // resolver gives it the glob code, so the reader still reaches an asset
    // the browser can read instead of a dead end.
    const error = new Error('Failed to fetch')
    error.code = 'globUnresolved'
    resolveParquetGlob.mockImplementation(asset => isPartitionPlaceholder(asset)
      ? Promise.reject(error)
      : Promise.resolve(resolved({ url: asset.getAbsoluteUrl() })))
    tableLoads()
    const wrapper = viewer([mirrorAsset(partitionedCollection())])
    await flushPromises()
    expect(wrapper.vm.selectedAssetKey).toBe('items')
    expect(wrapper.find('.parquet-error').exists()).toBe(false)
    wrapper.unmount()
  })

  it('offers no entry when a wildcard data asset already names the partitions', async () => {
    // A v0.2 collection declares both `partition:glob` and a wildcard data
    // asset. The item path of that asset is the proven one for those
    // catalogs, so it stays the default and no listing is offered beside it.
    resolveParquetGlob.mockResolvedValue(resolved({ partition: partitionOf() }))
    tableLoads()
    const wildcard = {
      ...globAsset,
      hasRole: role => role === 'data',
      getContext: () => partitionedCollection(),
    }
    const wrapper = viewer([wildcard])
    await flushPromises()
    expect(wrapper.vm.parquetAssets).toHaveLength(1)
    expect(isPartitionPlaceholder(resolveParquetGlob.mock.calls[0][0])).toBe(false)
    expect(loadParquetMetadata).toHaveBeenCalledWith(PARTITION_HREF, expect.objectContaining({ signal: expect.anything() }))
    wrapper.unmount()
  })

  it('aborts the expansion of the selection the reader leaves behind', async () => {
    const signals = []
    const slow = deferred()
    // The switched-to asset's own resolve is also held open, so the load
    // still in flight when teardown fires is the current one (same loadId
    // the component holds), not one a later load has already superseded.
    const slowItems = deferred()
    resolveParquetGlob.mockImplementation((asset, options) => {
      signals.push(options?.signal)
      return isPartitionPlaceholder(asset) ? slow.promise : slowItems.promise
    })
    tableLoads()
    const wrapper = viewer([mirrorAsset(partitionedCollection())])
    await flushPromises()
    expect(signals[0]?.aborted).toBe(false)

    await wrapper.setData({ selectedAssetKey: 'items' })
    await flushPromises()
    expect(signals[0].aborted).toBe(true)
    expect(signals[1].aborted).toBe(false)

    wrapper.unmount()
    // Teardown stops the listing of the load that was still running.
    expect(signals[1].aborted).toBe(true)

    // That load's own promise settles after teardown, the way a real fetch
    // rejects once its controller aborts. Its loadId is still the one the
    // (now unmounted) component holds, so nothing but the abort check saves
    // it from logging or writing error state onto a torn-down component.
    slowItems.reject(new Error('The user aborted a request.'))
    // The superseded first load settles too, so it leaves no dangling
    // rejection; it was already dropped by the loadId guard before teardown.
    slow.resolve(resolved({ partition: partitionOf() }))
    await flushPromises()
    expect(console.error).not.toHaveBeenCalled()
    expect(wrapper.vm.error).toBeNull()
  })

  it('reports the expansion failure when the reader picked the entry themselves', async () => {
    const error = new Error('Listing matched no files for the partition glob')
    error.code = 'globUnresolved'
    resolveParquetGlob.mockImplementation(asset => isPartitionPlaceholder(asset)
      ? Promise.reject(error)
      : Promise.resolve(resolved({ url: asset.getAbsoluteUrl() })))
    tableLoads()
    const wrapper = viewer([mirrorAsset(partitionedCollection())])
    await flushPromises()
    await wrapper.setData({ selectedAssetKey: 'partition:glob' })
    await flushPromises()
    expect(wrapper.find('.parquet-error').text()).toContain('a pattern over many files')
    wrapper.unmount()
  })
})

// A copy a filter bounds has to look in every partition: a drawn area finds
// its rows wherever in the collection they live. The resolver hands over the
// first partition at once and the rest through `expandAll`, so the opening copy
// never waits on one request per item.
describe('ParquetViewer expanding every partition for a bounded copy', () => {
  const twoMore = ['https://data.test/ftw/2017/zone=02/utm02.parquet',
    'https://data.test/ftw/2017/zone=03/utm03.parquet']

  const condition = {
    id: 1, kind: 'attribute', enabled: true, column: 'id', valueKind: 'number', op: 'gt', value: '1',
  }

  it('warms the expansion in the background as soon as the file opens', async () => {
    const expandAll = vi.fn(async () => [PARTITION_HREF, ...twoMore])
    resolveParquetGlob.mockResolvedValue(resolved({ expandAll, partition: partitionOf({ count: 3 }) }))
    tableLoads()
    const wrapper = viewer([globAsset])
    await flushPromises()

    expect(expandAll).toHaveBeenCalledTimes(1)
    expect(wrapper.vm.allFiles).toEqual([PARTITION_HREF, ...twoMore])
    // The opening copy does not wait for it: it reads the partitions the
    // resolver already named.
    expect(readWorkingSet.mock.calls[0][0].files).toHaveLength(1)
    wrapper.unmount()
  })

  it('reads every partition once a filter bounds the copy', async () => {
    const expandAll = vi.fn(async () => [PARTITION_HREF, ...twoMore])
    resolveParquetGlob.mockResolvedValue(resolved({ expandAll, partition: partitionOf({ count: 3 }) }))
    tableLoads()
    const wrapper = viewer([globAsset])
    await flushPromises()

    await wrapper.vm.fetchCopy(createCopyDefinition({ filters: [condition] }))
    await flushPromises()

    const files = readWorkingSet.mock.calls.at(-1)[0].files
    expect(files).toHaveLength(3)
    // The partition the preview already opened goes in as the open file, so
    // the scan does not read its footer twice.
    expect(files[0]).toMatchObject({ url: PARTITION_HREF, metadata: { num_rows: 6311 } })
    expect(files.slice(1)).toEqual(twoMore)
    wrapper.unmount()
  })

  it('lists the partitions when the bounded copy is the first to need them', async () => {
    const listing = deferred()
    const expandAll = vi.fn(() => listing.promise)
    resolveParquetGlob.mockResolvedValue(resolved({ expandAll, partition: partitionOf({ count: 3 }) }))
    tableLoads()
    const wrapper = viewer([globAsset])
    await flushPromises()

    const fetch = wrapper.vm.fetchCopy(createCopyDefinition({ filters: [condition] }))
    await flushPromises()
    // The copy control carries the wait, because the copy is what is changing.
    expect(wrapper.find('.working-copy-label').text()).toContain('Updating working copy')

    listing.resolve([PARTITION_HREF, ...twoMore])
    await fetch
    await flushPromises()
    expect(readWorkingSet.mock.calls.at(-1)[0].files).toHaveLength(3)
    wrapper.unmount()
  })

  // A listing that fails is not a dead end: the partitions the resolver already
  // named are still readable, and rows from them beat no rows at all.
  it('reads the known partitions when the listing fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const expandAll = vi.fn(async () => { throw new Error('listing refused') })
    resolveParquetGlob.mockResolvedValue(resolved({ expandAll, partition: partitionOf({ count: 3 }) }))
    tableLoads()
    const wrapper = viewer([globAsset])
    await flushPromises()

    await wrapper.vm.fetchCopy(createCopyDefinition({ filters: [condition] }))
    await flushPromises()

    expect(readWorkingSet.mock.calls.at(-1)[0].files).toHaveLength(1)
    expect(wrapper.find('.parquet-error').exists()).toBe(false)
    wrapper.unmount()
  })
})
