import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import ParquetViewer from '../../src/components/ParquetViewer.vue'
// Imported for their side effect on the module cache. The preview loads both
// on demand, and the first `import()` of a module the test run has never seen
// settles too late for any number of promise flushes.
import '../../src/components/ParquetTable.vue'
import '../../src/components/WorkingCopyDialog.vue'
import en from '../../src/locales/en/texts.json'
import { loadParquetMetadata, resolveParquetGlob } from '../../src/utils/parquet'
import { readWorkingSet } from '../../src/utils/parquetWorkingSet'
import { createCopyDefinition, estimateCopy, suggestDefaultBox } from '../../src/utils/workingCopy'
import {
  QUERY_TARGET_ROWS, WORKING_COPY_BYTES, WORKING_COPY_MAX_BYTES, WORKING_COPY_MAX_ROWS,
} from '../../src/utils/parquetShared'

vi.mock('../../src/utils/parquet', async (importOriginal) => ({
  // The geometry helpers stay real: utils/workingCopy.js boxes every row of a
  // copy through `bboxFromGeoJson`, and the local spatial tests read those
  // boxes. A stub of it would make every one of them answer the same way.
  ...(await importOriginal()),
  createPartitionPlaceholder: vi.fn(),
  findParquetAssets: assets => assets,
  loadParquetMetadata: vi.fn(),
  GLOB_UNRESOLVED: 'globUnresolved',
  isLoadableParquetAsset: () => true,
  isParquetAsset: asset => /\.parquet/i.test(asset.href || ''),
  isPartitionPlaceholder: () => false,
  readMirrorRowTotal: vi.fn(),
  resolveParquetGlob: vi.fn(),
}))

/**
 * The read is mocked and the local query layer is not.
 *
 * `queryCopy`, `coversBbox` and the provenance rules are the engine this whole
 * component is built on, so the tests below exercise the real ones: a stubbed
 * local filter would prove nothing about a preview whose whole promise is that
 * the filter is exact.
 *
 * `estimateCopy` and `suggestDefaultBox` are the two inputs that decide which
 * copy the preview opens with. Both read row-group statistics that no fixture
 * can state honestly, so both are stubbed to drive that decision.
 */
vi.mock('../../src/utils/workingCopy', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, estimateCopy: vi.fn(), suggestDefaultBox: vi.fn() }
})

vi.mock('../../src/utils/parquetWorkingSet', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, readWorkingSet: vi.fn() }
})

const A = 'https://data.test/a.parquet'
const B = 'https://data.test/b.parquet'
// What a map answers when asked where it is looking: [west, south, east, north].
const VIEW = [-10, -5, 10, 5]
const asset = (key, href) => ({ getKey: () => key, href, title: key })

const tableStub = {
  name: 'ParquetTable',
  props: [
    'columns', 'rows', 'fields', 'sort',
    'partitionNote', 'budgetNote', 'footerCount', 'queryKey', 'storageKey', 'hoveredIndex',
  ],
  emits: ['sort', 'hover-row', 'select-row', 'zoom-to-feature'],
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
      // The real modal teleports its body out of the component, which a
      // wrapper cannot read. The dialog's own markup is what these tests are
      // about, so the shell is a passthrough.
      BModal: { template: '<div class="modal-stub"><slot /><slot name="footer" /></div>' },
      BButton: { template: '<button><slot /></button>' },
      ...(table === 'stub' ? { ParquetTable: tableStub } : {}),
    },
  },
})

// A map that reports one view and remembers who wants to hear about the next.
const mapOf = (view = VIEW) => {
  const handlers = new Set()
  return {
    bounds: [...view],
    getBounds() {return this.bounds;},
    styleFields: () => [],
    onSettled(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    // The camera came to rest somewhere else.
    moveTo(box) {
      this.bounds = box
      for (const handler of handlers) {handler(box);}
    },
    settled: handlers,
  }
}

// Everything in this preview that is loaded on demand — the table and the
// update dialog — mounts a tick or more after the component that asked for it.
// One flush is not enough for the first mount of either.
const settle = async (times = 6) => {
  for (let at = 0; at < times; at++) {
    await flushPromises()
  }
}

// The streamed rows of a first copy land on the next frame, at most once per
// frame, so a test that reads them waits for one.
const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()))

const deferred = () => {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const point = (lon, lat) => ({ type: 'Point', coordinates: [lon, lat] })

/**
 * One read, as `readWorkingSet` answers with one.
 *
 * `rows` are row objects with their geometry among them, which is how a copy
 * read takes them: the shape rides along in the same span as the rest of the
 * row.
 */
const readOf = ({
  rows = [{ id: 1, name: 'row 1', geometry: point(0, 0) }], file = A,
  columns = ['id', 'name', 'geometry'], complete = true, partitions = 1, ...rest
} = {}) => ({
  rows,
  indexes: rows.map((_, index) => ({ file, index })),
  columns,
  totalMatched: { count: rows.length, exact: complete },
  scanned: { rowGroups: 1, partitions, bytes: 2048, geometryBytes: 1024 },
  complete,
  sources: [{ url: file, file: {}, metadata: { num_rows: rows.length } }],
  unopened: [],
  reprojected: null,
  geometryColumn: 'geometry',
  reason: null,
  ...rest,
})

// Rows spread along a line of longitude, so a box over part of it matches part
// of them. `id` is the ordinal, which the tests filter on.
const spread = (count, { start = 0 } = {}) => Array.from({ length: count }, (_, i) => ({
  id: start + i,
  name: `row ${start + i}`,
  geometry: point(start + i, 0),
}))

const metadataOf = (extra = {}) => ({
  file: {}, metadata: { num_rows: 2 }, columnNames: ['id', 'name', 'geometry'],
  columnFields: [
    { name: 'id', type: 'long' },
    { name: 'name', type: 'string' },
    { name: 'geometry', type: 'byte_array' },
  ],
  totalRows: 2,
  geometryColumn: 'geometry', bboxMapping: null, crs: null, crsDefinition: null,
  ...extra,
})

const tableProps = wrapper => wrapper.findComponent({ name: 'ParquetTable' }).props()
// What the last read was asked for.
const readOptions = (call = -1) => readWorkingSet.mock.calls.at(call)[0]

// A filter chip, as the bar emits one.
const filterOn = (column, op, value) => ({
  id: `${column}-${op}`, kind: 'attribute', enabled: true, column, valueKind: 'number', op, value,
})

// The whole collection prices slow and the suggested box prices fast. The
// opening path prices the box for itself and takes it only when its own scan
// can land soon, so a test that wants the box path has to state both sides.
const wholeSlowBoxFast = () => estimateCopy.mockImplementation(
  (source, definition) => (definition?.geometry
    ? { rows: 8012, bytes: 1024, totalBytes: 2048, seconds: 4, slow: false, partitions: 1 }
    : { rows: 2e6, bytes: WORKING_COPY_BYTES * 8, seconds: 90, slow: true, partitions: 1 }),
)

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  resolveParquetGlob.mockImplementation(async a => ({
    url: a.href, files: [a.href], expandAll: null, partition: null,
  }))
  loadParquetMetadata.mockImplementation(async () => metadataOf())
  // Under the default budget, so the preview opens with the whole dataset
  // unless a test says otherwise.
  estimateCopy.mockReturnValue({
    rows: 2, bytes: 2048, seconds: 1, slow: false, footerBytes: 0, partitions: 1,
  })
  suggestDefaultBox.mockReturnValue(null)
  readWorkingSet.mockImplementation(async () => readOf())
})

afterEach(() => {
  vi.resetAllMocks()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------

describe('ParquetViewer: the copy a collection opens with', () => {
  it('fetches the whole dataset when it fits the default budget', async () => {
    const wrapper = viewer()
    await flushPromises()

    expect(estimateCopy).toHaveBeenCalledWith(
      expect.objectContaining({ files: [expect.anything()] }),
      expect.objectContaining({ geometry: null, filters: [] }),
      expect.objectContaining({ budget: WORKING_COPY_BYTES }),
    )
    expect(readOptions().conditions).toEqual([])
    expect(wrapper.vm.copy.provenance.scope).toBe('entire')
    // Nothing to narrow: every question the reader can ask is answerable.
    expect(wrapper.vm.canUpdateCopy).toBe(false)
    wrapper.unmount()
  })

  it('states the whole dataset and offers no action', async () => {
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(94) }))
    const wrapper = viewer()
    await flushPromises()

    expect(wrapper.find('.working-copy-label').text())
      .toBe('Working copy: entire dataset · 94 rows · 1.0 KB')
    expect(wrapper.find('.working-copy-control').classes()).toContain('working-copy-whole')
    expect(wrapper.find('.working-copy-update').exists()).toBe(false)
    wrapper.unmount()
  })

  // Too large to hold whole, and the statistics name a real cluster of rows. The
  // copy is that area, fetched as an ordinary geometry-bounded copy.
  it('fetches the suggested box as a real area when the dataset is too large', async () => {
    wholeSlowBoxFast()
    suggestDefaultBox.mockReturnValue({
      bbox: [0, 0, 10, 10], estimatedRows: 8012, collectionBbox: [-180, -90, 180, 90],
    })
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(8012) }))
    const wrapper = viewer()
    await flushPromises()

    expect(suggestDefaultBox).toHaveBeenCalledWith(
      expect.anything(), { targetRows: QUERY_TARGET_ROWS },
    )
    // One spatial condition, built from the box.
    expect(readOptions().conditions).toEqual([
      expect.objectContaining({ kind: 'extent', column: 'geometry', bbox: [0, 0, 10, 10] }),
    ])
    expect(wrapper.vm.copy.provenance.scope).toBe('subset')
    expect(wrapper.find('.working-copy-label').text())
      .toBe('Working copy: this area · 8,012 rows · 1.0 KB')
    expect(wrapper.find('.working-copy-update').text()).toBe('Update')
    wrapper.unmount()
  })

  // The statistics name a place, but reaching into it costs a slow spatial
  // scan: the budget bounds what a box keeps, not what its scan reads. A box
  // that cannot land soon gives way to the first rows, which cost what they
  // keep.
  it('passes over a suggested box whose own scan prices slow', async () => {
    estimateCopy.mockReturnValue({
      rows: 2e6, bytes: WORKING_COPY_BYTES * 8, seconds: 90, slow: true, partitions: 1,
    })
    suggestDefaultBox.mockReturnValue({
      bbox: [0, 0, 10, 10], estimatedRows: 8012, collectionBbox: [-180, -90, 180, 90],
    })
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(500), complete: false }))
    const wrapper = viewer()
    await flushPromises()

    expect(readOptions().conditions).toEqual([])
    expect(readOptions().targetRows).toBe(QUERY_TARGET_ROWS)
    expect(wrapper.vm.copy.provenance.scope).toBe('sample')
    wrapper.unmount()
  })

  /**
   * The boundary of the copy, drawn for as long as the copy lives.
   *
   * Exactly where it is, not inset: this is a boundary and not an echo of a
   * view the reader has moved on from. A reader who cannot see where their rows
   * stop cannot tell an empty filter from an unfetched area.
   */
  it('draws the copy boundary on the map, exactly where it is', async () => {
    wholeSlowBoxFast()
    suggestDefaultBox.mockReturnValue({ bbox: [0, 0, 10, 10], estimatedRows: 10, collectionBbox: null })
    const wrapper = viewer()
    await flushPromises()

    const overlay = wrapper.emitted('copy-overlay').at(-1)[0]
    expect(overlay.origin).toBe('area')
    expect(overlay.ring[0]).toEqual([0, 0])
    expect(overlay.ring).toHaveLength(5)
    wrapper.unmount()
  })

  // No statistics that name a place. A box invented over scattered data is a
  // lie the map draws, so the copy is the first rows and says so.
  it('falls back to a labelled sample when no box can be suggested', async () => {
    estimateCopy.mockReturnValue({ rows: 2e6, bytes: WORKING_COPY_BYTES * 8, seconds: 90, slow: true })
    suggestDefaultBox.mockReturnValue(null)
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(7874), complete: false }))
    const wrapper = viewer()
    await flushPromises()

    expect(readOptions().conditions).toEqual([])
    expect(readOptions().targetRows).toBe(QUERY_TARGET_ROWS)
    expect(wrapper.vm.copy.provenance.scope).toBe('sample')
    expect(wrapper.find('.working-copy-label').text())
      .toContain('Working copy: sample · first 7,874 rows')
    // No boundary: a sample promises nothing about any place.
    expect(wrapper.emitted('copy-overlay').at(-1)[0]).toBeNull()
    wrapper.unmount()
  })

  it('shows the progress of the fetch and lets the reader stop it', async () => {
    const slow = deferred()
    readWorkingSet.mockImplementation(async ({ onProgress }) => {
      onProgress?.({ rows: 100, partitionsScanned: 1, partitionsTotal: 1, bytes: 42e6 })
      return slow.promise
    })
    const wrapper = viewer()
    await flushPromises()

    expect(wrapper.find('.working-copy-label').text()).toBe('Updating working copy… 42.0 MB')
    expect(wrapper.find('.working-copy-cancel').exists()).toBe(true)

    await wrapper.find('.working-copy-cancel').trigger('click')
    expect(wrapper.vm.copyFetching).toBe(false)
    slow.resolve(readOf())
    await flushPromises()
    // The cancelled read never becomes the copy.
    expect(wrapper.vm.copy).toBeNull()
    wrapper.unmount()
  })

  // A reader who opens a large collection waits for it. The rows reach the
  // table as they decode rather than all at the end.
  it('shows the rows of the first copy as the read decodes them', async () => {
    const slow = deferred()
    const first = spread(4)
    readWorkingSet.mockImplementation(async ({ onProgress }) => {
      onProgress?.({
        rows: first.length,
        partitionsScanned: 1,
        partitionsTotal: 1,
        bytes: 1024,
        batch: { rows: first, indexes: first.map((_, index) => ({ file: A, index })) },
      })
      return slow.promise
    })
    const wrapper = viewer()
    await flushPromises()
    await frame()
    await flushPromises()

    // Still reading, and the table already lists what came back.
    expect(wrapper.vm.copyFetching).toBe(true)
    expect(wrapper.vm.copy.rows).toHaveLength(4)
    expect(tableProps(wrapper).rows).toHaveLength(4)

    slow.resolve(readOf({ rows: spread(9) }))
    await flushPromises()

    // The finished copy replaces the part of it the table showed.
    expect(wrapper.vm.copy.rows).toHaveLength(9)
    expect(wrapper.vm.copy.provenance.scope).toBe('entire')
    wrapper.unmount()
  })

  // One row group can be a hundred thousand rows. An append that spread such a
  // batch into a call passed one argument per row and overran the stack, which
  // is how the GeoNames gazetteer of 172,694 places failed.
  it('takes a batch of a hundred thousand rows without overrunning the stack', async () => {
    const batch = spread(150000)
    readWorkingSet.mockImplementation(async ({ onProgress }) => {
      onProgress?.({
        rows: batch.length,
        partitionsScanned: 1,
        partitionsTotal: 1,
        bytes: 1024,
        batch: { rows: batch, indexes: batch.map((_, index) => ({ file: A, index })) },
      })
      return readOf({ rows: batch })
    })
    const wrapper = viewer()
    await flushPromises()

    expect(wrapper.vm.copyError).toBeNull()
    expect(wrapper.vm.copy.rows).toHaveLength(150000)
    wrapper.unmount()
  })

  /**
   * The transfer ceiling is not a network failure.
   *
   * A read that crosses it is refused by the browser's own transport, and
   * "Failed to load parquet data" blamed the server for a bound the preview
   * imposed. The reader is told what stopped and what they can do about it.
   */
  it('says the transfer ceiling stopped the read, not the network', async () => {
    const err = new Error('over its 157286400 byte budget')
    err.code = 'byteBudget'
    err.bytes = 160_000_000
    err.maxBytes = 157_286_400
    readWorkingSet.mockRejectedValue(err)
    const wrapper = viewer()
    await settle()

    expect(wrapper.vm.copyError).toBe(en.parquet.byteBudget.replace('{size}', '157 MB'))
    expect(wrapper.vm.copyError).not.toContain('Failed to load')
    wrapper.unmount()
  })

  /**
   * A read of fifty-eight partitions reports a batch per row group, and a take
   * per batch rebuilt every row read so far. That is quadratic in the rows of
   * the copy, and the drawer froze on a large collection. The reader sees one
   * frame at a time, so one take per frame is all the rows they can read.
   */
  it('takes the rows of many batches once per frame', async () => {
    const slow = deferred()
    const groups = [spread(3), spread(3, { start: 3 }), spread(3, { start: 6 }), spread(3, { start: 9 })]
    readWorkingSet.mockImplementation(async ({ onProgress }) => {
      for (const rows of groups) {
        onProgress?.({
          rows: rows.length,
          partitionsScanned: 1,
          partitionsTotal: 4,
          bytes: 1024,
          batch: { rows, indexes: rows.map((_, index) => ({ file: A, index })) },
        })
      }
      return slow.promise
    })
    const wrapper = viewer()
    const takes = vi.spyOn(wrapper.vm, 'takeCopy')
    await flushPromises()
    await frame()
    await flushPromises()

    // One take, and every row of all four batches in it.
    expect(takes).toHaveBeenCalledTimes(1)
    expect(wrapper.vm.copy.rows).toHaveLength(12)
    slow.resolve(readOf({ rows: spread(12) }))
    await flushPromises()
    wrapper.unmount()
  })

  /**
   * One read is one result, however many frames it takes.
   *
   * The generation names a result. The table resets its scroll and its selected
   * row when it changes, and the map refits its camera and rebuilds its layers;
   * bumped per frame, all three fired per row group, so the table sat pinned at
   * row 1 and the reader could not pan while the read ran. The first frame is
   * still a new result and must bump, or the map never draws it at all.
   */
  it('names one result across the frames of one read', async () => {
    const wrapper = viewer()
    await settle()
    const before = wrapper.vm.generation
    const stream = {
      definition: wrapper.vm.copy.definition,
      copy: null,
      columns: ['id', 'name'],
      values: [],
      pending: [{ rows: spread(2), refs: [], geometries: [] }],
    }

    wrapper.vm.takeStreamedCopy(stream.definition, stream)
    const first = wrapper.vm.generation
    expect(first).toBe(before + 1)

    stream.pending.push({ rows: spread(2, { start: 2 }), refs: [], geometries: [] })
    wrapper.vm.takeStreamedCopy(stream.definition, stream)

    expect(wrapper.vm.copy.rows).toHaveLength(4)
    expect(wrapper.vm.generation).toBe(first)
    expect(wrapper.vm.queryKey).toBe(`${wrapper.vm.fileUrl}\n${first}`)
    wrapper.unmount()
  })

  /**
   * An Update in the middle of the opening read replaces a copy that was never
   * one. Kept, it stopped the second read from streaming, so the reader
   * watched a spinner over a fragment, and a second failure labelled that
   * fragment "the copy you had".
   */
  it('streams again for an Update that lands mid-stream', async () => {
    const slow = deferred()
    const first = spread(4)
    readWorkingSet.mockImplementation(async ({ onProgress }) => {
      onProgress?.({
        rows: first.length,
        partitionsScanned: 1,
        partitionsTotal: 1,
        bytes: 1024,
        batch: { rows: first, indexes: first.map((_, index) => ({ file: A, index })) },
      })
      return slow.promise
    })
    const wrapper = viewer()
    await flushPromises()
    await frame()
    await flushPromises()
    expect(wrapper.vm.copy.rows).toHaveLength(4)

    const second = spread(7)
    const held = deferred()
    readWorkingSet.mockImplementation(async ({ onProgress }) => {
      onProgress?.({
        rows: second.length,
        partitionsScanned: 1,
        partitionsTotal: 1,
        bytes: 1024,
        batch: { rows: second, indexes: second.map((_, index) => ({ file: A, index })) },
      })
      return held.promise
    })
    wrapper.vm.fetchCopy(createCopyDefinition())
    await flushPromises()
    await frame()
    await flushPromises()

    // The fragment went, and the second read fills the table as it decodes.
    expect(wrapper.vm.copy.rows).toHaveLength(7)
    held.resolve(readOf({ rows: second }))
    await flushPromises()
    wrapper.unmount()
  })

  // A reader who stops the opening read has decided the rest of the wait is not
  // worth it, not that the rows on screen were a mistake. They keep them,
  // labelled as the first rows they are, with the place the read stopped so the
  // copy can be extended rather than fetched again from the start.
  it('keeps the part-read rows when the reader stops the first fetch', async () => {
    const slow = deferred()
    const first = spread(4)
    readWorkingSet.mockImplementation(async ({ onProgress }) => {
      onProgress?.({
        rows: first.length,
        partitionsScanned: 1,
        partitionsTotal: 1,
        bytes: 1024,
        decodedBytes: 4096,
        cursor: { fileIndex: 0, groupIndex: 1, rowOffset: 0 },
        batch: { rows: first, indexes: first.map((_, index) => ({ file: A, index })) },
      })
      return slow.promise
    })
    const wrapper = viewer()
    await flushPromises()
    await frame()
    await flushPromises()
    expect(wrapper.vm.copy.rows).toHaveLength(4)

    wrapper.vm.stopCopy()
    await flushPromises()

    expect(wrapper.vm.copy.rows).toHaveLength(4)
    expect(wrapper.vm.copy.provenance.complete).toBe(false)
    expect(wrapper.vm.copy.provenance.totalBytes).toBe(4096)
    expect(wrapper.vm.copy.cursor).toEqual({ fileIndex: 0, groupIndex: 1, rowOffset: 0 })
    expect(wrapper.vm.canGetMoreCopy).toBe(true)
    slow.resolve(readOf())
    await flushPromises()
    expect(wrapper.vm.copy.rows).toHaveLength(4)
    wrapper.unmount()
  })

  it('shares one request budget with every partition the preview opens', async () => {
    const wrapper = viewer()
    await flushPromises()
    expect(loadParquetMetadata).toHaveBeenCalledWith(A, expect.objectContaining({
      limiter: wrapper.vm.limiter,
    }))
    wrapper.unmount()
  })

  // The whole 50 MB of a cluster is minutes of ranged requests on a collection
  // of many partitions, and the reader has not asked anything of the page yet.
  it('opens a collection it cannot hold with a budget sized to land fast', async () => {
    estimateCopy.mockReturnValue({
      rows: 11_000_000,
      bytes: 900 * 1024 * 1024,
      totalBytes: 2000 * 1024 * 1024,
      rowGroups: 93,
      partitions: 58,
      seconds: 400,
      slow: true,
      footerBytes: 0,
    })
    suggestDefaultBox.mockReturnValue({ bbox: [0, 0, 4, 4], estimatedRows: 5000 })
    const wrapper = viewer()
    await flushPromises()

    expect(readOptions().maxDecodedBytes).toBeLessThan(WORKING_COPY_BYTES)
    wrapper.unmount()
  })

  // The collection fits, so there is nothing to trade: the whole of it is the
  // right answer and it arrives in seconds either way.
  it('leaves the budget alone for a collection that fits', async () => {
    const wrapper = viewer()
    await flushPromises()

    expect(readOptions().maxDecodedBytes).toBe(WORKING_COPY_BYTES)
    wrapper.unmount()
  })
})

// ---------------------------------------------------------------------------
// Extending the copy the reader has
// ---------------------------------------------------------------------------

describe('ParquetViewer: getting more rows', () => {
  // A copy short of its own definition, with the place its read stopped.
  const openShort = async ({ decodedBytes = 0 } = {}) => {
    estimateCopy.mockReturnValue({
      rows: 100000, bytes: 400 * 1024 * 1024, totalBytes: 400 * 1024 * 1024,
      rowGroups: 90, partitions: 1, seconds: 200, slow: true, footerBytes: 0,
    })
    readWorkingSet.mockImplementation(async () => readOf({
      rows: spread(4), complete: false, cappedByBytes: true,
      cursor: { fileIndex: 0, groupIndex: 1, rowOffset: 0 },
      scanned: { rowGroups: 1, partitions: 1, bytes: 2048, geometryBytes: 1024, decodedBytes },
    }))
    const wrapper = viewer()
    await settle()
    return wrapper
  }

  it('resumes from the cursor the copy carries', async () => {
    const wrapper = await openShort()
    expect(wrapper.vm.canGetMoreCopy).toBe(true)

    readWorkingSet.mockImplementation(async () => readOf({
      rows: spread(4, { start: 4 }), complete: true, cursor: null,
    }))
    await wrapper.vm.fetchMoreCopy()
    await settle()

    expect(readOptions().startCursor).toEqual({ fileIndex: 0, groupIndex: 1, rowOffset: 0 })
    wrapper.unmount()
  })

  // Appended and not replaced: the reader keeps every answer they already had.
  it('adds the rows to the copy that stood', async () => {
    const wrapper = await openShort()
    readWorkingSet.mockImplementation(async () => readOf({
      rows: spread(4, { start: 4 }), complete: true, cursor: null,
    }))
    await wrapper.vm.fetchMoreCopy()
    await settle()

    expect(wrapper.vm.copy.rows.map(row => row.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(wrapper.vm.copy.provenance.rowCount).toBe(8)
    expect(wrapper.vm.copy.provenance.complete).toBe(true)
    // Nothing left to get once the definition is exhausted.
    expect(wrapper.vm.copy.cursor).toBeNull()
    expect(wrapper.vm.canGetMoreCopy).toBe(false)
    wrapper.unmount()
  })

  /**
   * A resume that streamed more than one batch keeps every one of them.
   *
   * The read emits its last batch and resolves in the microtask after it, so a
   * frame has nearly never shown that batch when the grown copy is taken. Taken
   * from the streamed copy alone, those rows went in the bin while the cursor
   * moved past them for ever, and the copy then called itself complete over
   * rows it did not hold.
   */
  it('keeps the batches no frame reached when a resume finishes', async () => {
    const wrapper = await openShort()
    const groups = [spread(2, { start: 4 }), spread(2, { start: 6 })]
    // The frames are run by hand here, because the one case this is about is a
    // batch that no frame reached: a frame the environment runs on a timer of
    // its own would drain it and prove nothing.
    let nextFrame = 1
    const frames = new Map()
    vi.stubGlobal('requestAnimationFrame', (run) => {
      const id = nextFrame++
      frames.set(id, run)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', id => frames.delete(id))
    const runFrames = () => {
      const due = [...frames.values()]
      frames.clear()
      for (const run of due) { run() }
    }
    // Held between the two batches, so the first is on screen and the second is
    // still pending when the read resolves.
    const held = deferred()
    readWorkingSet.mockImplementation(async ({ onProgress }) => {
      onProgress?.({
        rows: 2,
        partitionsScanned: 1,
        partitionsTotal: 1,
        bytes: 1024,
        batch: { rows: groups[0], indexes: groups[0].map((_, index) => ({ file: A, index })) },
      })
      await held.promise
      onProgress?.({
        rows: 4,
        partitionsScanned: 1,
        partitionsTotal: 1,
        bytes: 2048,
        batch: { rows: groups[1], indexes: groups[1].map((_, index) => ({ file: A, index })) },
      })
      return readOf({ rows: spread(4, { start: 4 }), complete: true, cursor: null })
    })
    const done = wrapper.vm.fetchMoreCopy()
    await settle()
    // The first batch is shown, so the streamed copy is no longer the copy that
    // stood and the fallback that appends the whole read cannot fire.
    runFrames()
    await settle()
    expect(wrapper.vm.copy.rows.map(row => row.id)).toEqual([0, 1, 2, 3, 4, 5])

    held.resolve()
    await done
    await settle()

    expect(wrapper.vm.copy.rows.map(row => row.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(wrapper.vm.copy.provenance.rowCount).toBe(8)
    expect(wrapper.vm.copy.provenance.complete).toBe(true)
    vi.unstubAllGlobals()
    wrapper.unmount()
  })

  // The budget a resume is measured against is the copy's, not the read's. The
  // read starts every counter at zero, so the viewer hands it the size of what
  // the reader already holds; otherwise the first row group of each resume
  // takes the exemption that belongs to the first group of a copy.
  it('tells the read what the copy it extends already holds', async () => {
    const wrapper = await openShort({ decodedBytes: 3000 })
    const held = wrapper.vm.copy.provenance.totalBytes
    expect(held).toBe(3000)
    readWorkingSet.mockImplementation(async () => readOf({
      rows: spread(4, { start: 4 }), complete: true, cursor: null,
    }))
    await wrapper.vm.fetchMoreCopy()
    await settle()

    expect(readOptions().heldBytes).toBe(held)
    wrapper.unmount()
  })

  it('starts an opening fetch against an empty copy', async () => {
    const wrapper = viewer()
    await settle()

    expect(readOptions().heldBytes).toBe(0)
    wrapper.unmount()
  })

  it('totals what both reads cost', async () => {
    const wrapper = await openShort()
    const before = wrapper.vm.copy.provenance.totalBytes
    readWorkingSet.mockImplementation(async () => readOf({
      rows: spread(4, { start: 4 }),
      complete: false,
      cursor: { fileIndex: 0, groupIndex: 2, rowOffset: 0 },
      scanned: { rowGroups: 1, partitions: 1, bytes: 2048, geometryBytes: 1024, decodedBytes: 5000 },
    }))
    await wrapper.vm.fetchMoreCopy()
    await settle()

    expect(wrapper.vm.copy.provenance.totalBytes).toBe(before + 5000)
    expect(wrapper.vm.copy.cursor).toEqual({ fileIndex: 0, groupIndex: 2, rowOffset: 0 })
    expect(wrapper.vm.canGetMoreCopy).toBe(true)
    wrapper.unmount()
  })

  it('offers nothing more once a copy holds its whole definition', async () => {
    const wrapper = viewer()
    await settle()

    expect(wrapper.vm.copy.provenance.complete).toBe(true)
    expect(wrapper.vm.canGetMoreCopy).toBe(false)
    wrapper.unmount()
  })
})

describe('ParquetViewer: pausing a read', () => {
  it('holds the read at its gate and lets it through again', async () => {
    const slow = deferred()
    let gate = null
    readWorkingSet.mockImplementation(async ({ waitToContinue }) => {
      gate = waitToContinue
      return slow.promise
    })
    const wrapper = viewer()
    await flushPromises()

    expect(gate()).toBeUndefined()
    wrapper.vm.pauseCopy()
    expect(wrapper.vm.copyPaused).toBe(true)

    const held = gate()
    let through = false
    held.then(() => { through = true })
    await flushPromises()
    expect(through).toBe(false)

    wrapper.vm.resumeCopy()
    await flushPromises()
    expect(through).toBe(true)
    expect(wrapper.vm.copyPaused).toBe(false)
    slow.resolve(readOf())
    await flushPromises()
    wrapper.unmount()
  })

  // A paused read that is superseded must not sit on a promise nobody resolves.
  it('lets a paused read through when a new fetch replaces it', async () => {
    const slow = deferred()
    let gate = null
    readWorkingSet.mockImplementation(async ({ waitToContinue }) => {
      gate = waitToContinue
      return slow.promise
    })
    const wrapper = viewer()
    await flushPromises()
    wrapper.vm.pauseCopy()
    const held = gate()
    let through = false
    held.then(() => { through = true })

    wrapper.vm.fetchCopy(createCopyDefinition())
    await flushPromises()

    expect(through).toBe(true)
    slow.resolve(readOf())
    await flushPromises()
    wrapper.unmount()
  })

  // The read that replaced a paused one is running at full speed. Labelled
  // paused, the control showed no spinner, counted rows under "Paused", and
  // offered Resume for a read there was nothing to resume.
  it('does not call the read that replaced a paused one paused', async () => {
    const slow = deferred()
    readWorkingSet.mockImplementation(async () => slow.promise)
    const wrapper = viewer()
    await flushPromises()
    wrapper.vm.pauseCopy()
    expect(wrapper.vm.copyPaused).toBe(true)

    const second = deferred()
    readWorkingSet.mockImplementation(async () => second.promise)
    wrapper.vm.onDialogFetch({ mode: 'default', geometry: null, filters: [] })
    await flushPromises()

    expect(wrapper.vm.copyFetching).toBe(true)
    expect(wrapper.vm.copyPaused).toBe(false)
    second.resolve(readOf())
    slow.resolve(readOf())
    await flushPromises()
    wrapper.unmount()
  })
})

// ---------------------------------------------------------------------------

describe('ParquetViewer: the live tier', () => {
  const liveViewer = async (rows = spread(20), props = {}) => {
    readWorkingSet.mockImplementation(async () => readOf({ rows }))
    const wrapper = viewer(props)
    await flushPromises()
    readWorkingSet.mockClear()
    return wrapper
  }

  it('carries no Run button and no edited note', async () => {
    const wrapper = await liveViewer()
    expect(wrapper.find('.chip-run').exists()).toBe(false)
    expect(wrapper.find('.chip-run-note').exists()).toBe(false)
    wrapper.unmount()
  })

  it('filters the moment a chip is added, and reads nothing', async () => {
    const wrapper = await liveViewer()
    expect(wrapper.vm.view.count).toBe(20)

    wrapper.vm.conditions = [filterOn('id', 'gt', '14')]
    await nextTick()

    expect(wrapper.vm.view.count).toBe(5)
    expect(readWorkingSet).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  // Typing into the value box is the filter. Each keystroke is a new answer
  // over the same rows, which is what makes the Run button unnecessary.
  it('answers every keystroke in the value box', async () => {
    const wrapper = await liveViewer()
    const chips = wrapper.findComponent({ name: 'ConditionChips' })

    chips.vm.$emit('update:modelValue', [filterOn('id', 'gt', '1')])
    await nextTick()
    expect(wrapper.vm.view.count).toBe(18)

    chips.vm.$emit('update:modelValue', [filterOn('id', 'gt', '18')])
    await nextTick()
    expect(wrapper.vm.view.count).toBe(1)

    expect(readWorkingSet).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('gives the rows back when the chip goes', async () => {
    const wrapper = await liveViewer()
    wrapper.vm.conditions = [filterOn('id', 'gt', '14')]
    await nextTick()
    wrapper.vm.conditions = []
    await nextTick()

    expect(wrapper.vm.view.count).toBe(20)
    expect(readWorkingSet).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('sorts the view without reading the file again', async () => {
    const wrapper = await liveViewer()
    wrapper.findComponent({ name: 'ParquetTable' }).vm.$emit('sort', { column: 'id', dir: 'desc' })
    await nextTick()

    expect(tableProps(wrapper).rows[0][0]).toBe(19)
    expect(tableProps(wrapper).rows.at(-1)[0]).toBe(0)
    expect(readWorkingSet).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  // --- the extent chip ----------------------------------------------------

  it('offers the extent chip switched off', async () => {
    const wrapper = await liveViewer(spread(20), { mapApi: mapOf() })
    const chips = wrapper.vm.query.conditions
    expect(chips).toHaveLength(1)
    expect(chips[0].kind).toBe('extent')
    expect(chips[0].enabled).toBe(false)
    // Off, so it filters nothing: a reader who has just opened a collection
    // sees every row the copy holds.
    expect(wrapper.vm.view.count).toBe(20)
    expect(wrapper.vm.liveExtentBbox).toBeNull()
    wrapper.unmount()
  })

  it('filters to the map view once the reader switches the chip on', async () => {
    const map = mapOf([2.5, -1, 7.5, 1])
    const wrapper = await liveViewer(spread(20), { mapApi: map })

    wrapper.vm.conditions = wrapper.vm.query.conditions.map(c => ({ ...c, enabled: true }))
    await nextTick()

    // Rows 3 to 7 sit inside the view; row 2 and row 8 do not.
    expect(wrapper.vm.view.count).toBe(5)
    expect(readWorkingSet).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('re-filters on every map move, with no network', async () => {
    const map = mapOf([2.5, -1, 7.5, 1])
    const wrapper = await liveViewer(spread(20), { mapApi: map })
    wrapper.vm.conditions = wrapper.vm.query.conditions.map(c => ({ ...c, enabled: true }))
    await nextTick()
    expect(wrapper.vm.view.count).toBe(5)

    map.moveTo([11.5, -1, 15.5, 1])
    await nextTick()

    expect(wrapper.vm.view.count).toBe(4)
    expect(readWorkingSet).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  /**
   * The page may have no map when the chip goes on, and build one after.
   *
   * The map api answered an absent map with a no-op unsubscribe, which the
   * preview recorded as a live subscription. The chip then never heard the
   * camera, and the table stopped following the map for the life of the page.
   * Null says there is nothing to unsubscribe, so the next view arms it again.
   */
  it('arms the extent watch again when the first attempt found no map', async () => {
    const map = mapOf([2.5, -1, 7.5, 1])
    const subscribe = vi.spyOn(map, 'onSettled').mockReturnValueOnce(null)
    const wrapper = await liveViewer(spread(20), { mapApi: map })

    wrapper.vm.conditions = wrapper.vm.query.conditions.map(c => ({ ...c, enabled: true }))
    await nextTick()
    expect(map.settled.size).toBe(0)

    // The reader takes the chip off and puts it back, now that the map is up.
    wrapper.vm.conditions = wrapper.vm.query.conditions.map(c => ({ ...c, enabled: false }))
    await nextTick()
    wrapper.vm.conditions = wrapper.vm.query.conditions.map(c => ({ ...c, enabled: true }))
    await nextTick()

    expect(map.settled.size).toBe(1)
    expect(subscribe).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('stops following the map once the chip goes off', async () => {
    const map = mapOf([2.5, -1, 7.5, 1])
    const wrapper = await liveViewer(spread(20), { mapApi: map })
    wrapper.vm.conditions = wrapper.vm.query.conditions.map(c => ({ ...c, enabled: true }))
    await nextTick()
    expect(map.settled.size).toBe(1)

    wrapper.vm.conditions = wrapper.vm.query.conditions.map(c => ({ ...c, enabled: false }))
    await nextTick()

    expect(map.settled.size).toBe(0)
    expect(wrapper.vm.view.count).toBe(20)
    wrapper.unmount()
  })

  // A drawn area is a shape the reader made, so it stays outlined. The extent
  // chip is the map's own frame, and outlining that says nothing.
  it('outlines a drawn area and never the live extent', async () => {
    const wrapper = await liveViewer(spread(20), { mapApi: mapOf() })
    wrapper.vm.conditions = wrapper.vm.query.conditions.map(c => ({ ...c, enabled: true }))
    await nextTick()
    expect(wrapper.emitted('area-overlay').at(-1)[0]).toBeNull()

    wrapper.vm.setDrawnArea([[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]])
    await nextTick()

    expect(wrapper.emitted('area-overlay').at(-1)[0]).toMatchObject({ origin: 'area' })
    wrapper.unmount()
  })

  // --- the footer ---------------------------------------------------------

  it('counts exactly, against the whole dataset when the copy is all of it', async () => {
    const wrapper = await liveViewer(spread(17335))
    wrapper.vm.conditions = [filterOn('id', 'lt', '3214')]
    await nextTick()

    expect(wrapper.vm.footerCountText).toBe('3,214 of 17,335 rows match')
    wrapper.unmount()
  })

  it('counts against the copy when the copy is a sample of the data', async () => {
    estimateCopy.mockReturnValue({ rows: 2e6, bytes: WORKING_COPY_BYTES * 8, seconds: 90, slow: true })
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(7874), complete: false }))
    const wrapper = viewer()
    await flushPromises()

    wrapper.vm.conditions = [filterOn('id', 'lt', '100')]
    await nextTick()

    expect(wrapper.vm.copy.provenance.scope).toBe('sample')
    expect(wrapper.vm.footerCountText).toBe('100 of the 7,874 rows in the working copy match')
    wrapper.unmount()
  })

  it('says it plainly when every row of the copy matches', async () => {
    const wrapper = await liveViewer(spread(94))
    expect(wrapper.vm.footerCountText).toBe('Showing all 94 rows')
    wrapper.unmount()
  })
})

// ---------------------------------------------------------------------------

describe('ParquetViewer: the honesty guard', () => {
  // A copy of one area, and a map looking at `view`.
  const awayFromCopy = async (view) => {
    wholeSlowBoxFast()
    suggestDefaultBox.mockReturnValue({ bbox: [0, -1, 10, 1], estimatedRows: 11, collectionBbox: null })
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(11) }))
    const map = mapOf(view)
    const wrapper = viewer({ mapApi: map })
    await flushPromises()
    wrapper.vm.conditions = wrapper.vm.query.conditions.map(c => ({ ...c, enabled: true }))
    await nextTick()
    return { wrapper, map }
  }

  it('says nothing while the view is inside the copy', async () => {
    const { wrapper } = await awayFromCopy([2, -0.5, 6, 0.5])
    expect(wrapper.vm.copyCoverage).toBe('inside')
    expect(wrapper.find('.parquet-outside').exists()).toBe(false)
    wrapper.unmount()
  })

  it('says part of the view is outside the copy', async () => {
    const { wrapper } = await awayFromCopy([5, -1, 25, 1])
    expect(wrapper.vm.copyCoverage).toBe('partial')
    expect(wrapper.find('.parquet-outside-text').text())
      .toBe('Part of this view is outside your working copy.')
    wrapper.unmount()
  })

  // The worst case the live tier can produce: an empty table that looks like
  // "no such row" and means "not fetched".
  it('says so in the empty state when nothing in the view was fetched', async () => {
    const { wrapper } = await awayFromCopy([40, -1, 50, 1])
    expect(wrapper.vm.view.count).toBe(0)
    expect(wrapper.vm.copyCoverage).toBe('outside')
    expect(wrapper.find('.parquet-outside-text').text())
      .toBe('This view is outside your working copy. No row here is in the copy.')
    wrapper.unmount()
  })

  it('offers one action, which opens the dialog on that area', async () => {
    const { wrapper } = await awayFromCopy([40, -1, 50, 1])
    expect(wrapper.find('.parquet-outside button').text()).toBe('Update working copy to this area')

    await wrapper.find('.parquet-outside button').trigger('click')
    expect(wrapper.vm.dialogOpen).toBe(true)
    // On the area that raised the notice, not on the copy being replaced.
    expect(wrapper.vm.dialogPreferGeometry).toBe('extent')
    wrapper.unmount()
  })

  // The entire dataset answers for everywhere, so there is nothing to warn
  // about however far the reader pans.
  it('never warns over a copy of the entire dataset', async () => {
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(20) }))
    const wrapper = viewer({ mapApi: mapOf([40, -1, 50, 1]) })
    await flushPromises()
    wrapper.vm.conditions = wrapper.vm.query.conditions.map(c => ({ ...c, enabled: true }))
    await nextTick()

    expect(wrapper.vm.copy.provenance.scope).toBe('entire')
    expect(wrapper.vm.copyCoverage).toBe('inside')
    expect(wrapper.find('.parquet-outside').exists()).toBe(false)
    wrapper.unmount()
  })
})

// ---------------------------------------------------------------------------

describe('ParquetViewer: the update dialog', () => {
  const openDialog = async (estimate) => {
    estimateCopy.mockReturnValue({ rows: 2e6, bytes: WORKING_COPY_BYTES * 8, seconds: 90, slow: true })
    suggestDefaultBox.mockReturnValue({ bbox: [0, -1, 10, 1], estimatedRows: 11, collectionBbox: null })
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(11) }))
    const wrapper = viewer({ mapApi: mapOf() })
    await flushPromises()
    if (estimate) {estimateCopy.mockReturnValue(estimate);}
    wrapper.vm.openDialog()
    await settle()
    return wrapper
  }
  const dialogOf = wrapper => wrapper.findComponent({ name: 'WorkingCopyDialog' })

  /**
   * A reader who decides part way through a long fetch that they wanted a
   * different copy must be able to say so without waiting for the one they no
   * longer want. The dialog's buttons are live during a read, and the fetch
   * they confirm supersedes the one in flight through the usual copy id.
   */
  it('defines a new copy while a read is still running', async () => {
    const slow = deferred()
    estimateCopy.mockReturnValue({ rows: 2e6, bytes: WORKING_COPY_BYTES * 8, seconds: 90, slow: true })
    suggestDefaultBox.mockReturnValue({ bbox: [0, -1, 10, 1], estimatedRows: 11, collectionBbox: null })
    readWorkingSet.mockReturnValue(slow.promise)
    const wrapper = viewer({ mapApi: mapOf() })
    await flushPromises()
    expect(wrapper.vm.copyFetching).toBe(true)

    wrapper.vm.openDialog()
    await settle()
    expect(dialogOf(wrapper).props('busy')).toBe(false)

    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(3) }))
    dialogOf(wrapper).vm.fetch('default')
    await settle()

    expect(wrapper.vm.copy.rows).toHaveLength(3)
    // The read the reader left behind lands on nothing: its copy id is stale.
    slow.resolve(readOf({ rows: spread(99) }))
    await settle()
    expect(wrapper.vm.copy.rows).toHaveLength(3)
    wrapper.unmount()
  })

  it('estimates the whole result on every change, and never reads a footer', async () => {
    const wrapper = await openDialog({ rows: 38000, bytes: 95e6, seconds: 25, slow: true })
    estimateCopy.mockClear()

    dialogOf(wrapper).vm.setChoice('extent')
    await nextTick()

    expect(estimateCopy).toHaveBeenCalledWith(expect.anything(), expect.anything(),
      expect.objectContaining({ targetRows: null, budget: WORKING_COPY_MAX_BYTES }))
    expect(readWorkingSet).toHaveBeenCalledTimes(1)
    expect(dialogOf(wrapper).vm.estimateText).toBe('About 38,000 rows · about 95.0 MB · about 25 s')
    wrapper.unmount()
  })

  it('offers one button under the default budget', async () => {
    const wrapper = await openDialog({ rows: 900, bytes: 1024 * 1024, seconds: 1 })
    expect(dialogOf(wrapper).vm.tier).toBe('under')
    expect(dialogOf(wrapper).text()).toContain('Get working copy')
    expect(dialogOf(wrapper).text()).not.toContain('Get everything anyway')
    wrapper.unmount()
  })

  it('offers both, and a nudge, over the default budget', async () => {
    const wrapper = await openDialog({ rows: 38000, bytes: 95e6, seconds: 25, slow: true })
    expect(dialogOf(wrapper).vm.tier).toBe('over')
    expect(dialogOf(wrapper).find('.working-copy-nudge').text()).toContain('A smaller area')
    expect(dialogOf(wrapper).text()).toContain('Get the first rows')
    expect(dialogOf(wrapper).text()).toContain('Get everything anyway (about 25 s)')
    wrapper.unmount()
  })

  // Past the ceiling "everything" is a button that cannot work, so it is not
  // offered, and the ceiling is named.
  it('offers only the first rows past the ceiling, and names the ceiling', async () => {
    const wrapper = await openDialog({
      rows: 9e6, bytes: WORKING_COPY_MAX_BYTES * 3, seconds: 900, slow: true,
    })
    expect(dialogOf(wrapper).vm.tier).toBe('ceiling')
    expect(dialogOf(wrapper).text()).toContain('Get the first rows')
    expect(dialogOf(wrapper).text()).not.toContain('Get everything anyway')
    expect(dialogOf(wrapper).find('.working-copy-nudge').text())
      .toBe('This browser holds at most 268 MB, or 500,000 rows.')
    wrapper.unmount()
  })

  it('fetches the first rows inside the default budget', async () => {
    const wrapper = await openDialog({ rows: 38000, bytes: 95e6, seconds: 25, slow: true })
    readWorkingSet.mockClear()
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(500) }))

    dialogOf(wrapper).vm.fetch('first')
    await flushPromises()

    expect(readOptions().maxDecodedBytes).toBe(WORKING_COPY_BYTES)
    expect(wrapper.vm.dialogOpen).toBe(false)
    expect(wrapper.vm.copy.rows).toHaveLength(500)
    wrapper.unmount()
  })

  it('raises the budget to the ceiling when the reader asks for everything', async () => {
    const wrapper = await openDialog({ rows: 38000, bytes: 95e6, seconds: 25, slow: true })
    readWorkingSet.mockClear()

    dialogOf(wrapper).vm.fetch('everything')
    await flushPromises()

    expect(readOptions().maxDecodedBytes).toBe(WORKING_COPY_MAX_BYTES)
    expect(readOptions().maxRows).toBe(WORKING_COPY_MAX_ROWS)
    wrapper.unmount()
  })

  /**
   * A boundary of several parts, from the chip bar to the copy and back.
   *
   * Every step used to narrow such a boundary to the exterior ring of its
   * largest part: the outline drew one part, the copy was fetched for one part,
   * and the coverage question — asked about the whole shape — could never be
   * answered 'inside' by a copy that held one part of it. The reader was left
   * with an "update the copy" offer that each Update renewed.
   */
  it('carries a boundary of several parts through the copy, and settles', async () => {
    const mainland = [[0, -1], [10, -1], [10, 1], [0, 1], [0, -1]]
    const island = [[20, -1], [22, -1], [22, 1], [20, 1], [20, -1]]
    const shape = { type: 'MultiPolygon', coordinates: [[mainland], [island]] }
    const wrapper = await openDialog({ rows: 900, bytes: 1024 * 1024, seconds: 1 })
    wrapper.vm.dialogOpen = false
    await nextTick()

    // The place search hands the boundary over as the one area chip.
    wrapper.vm.setDrawnArea(shape)
    await nextTick()

    // The outline the page is given carries the whole shape, islands and all.
    expect(wrapper.vm.activeArea).toMatchObject({ origin: 'area', ring: mainland, geometry: shape })
    expect(wrapper.emitted('area-overlay').at(-1)[0].geometry).toEqual(shape)

    // "Update working copy to this area" asks for the whole shape.
    wrapper.vm.updateToLiveArea()
    await settle()
    expect(wrapper.vm.dialogDrawnShape).toEqual(shape)

    readWorkingSet.mockClear()
    dialogOf(wrapper).vm.fetch('default')
    await settle()

    // The fetch reads the whole boundary, and the copy says it holds it.
    expect(readOptions().conditions).toEqual([
      expect.objectContaining({ kind: 'area', column: 'geometry', ring: mainland, geometry: shape }),
    ])
    expect(wrapper.vm.copy.definition.geometry).toMatchObject({ kind: 'area', geometry: shape })
    // And the offer that raised the dialog is gone, rather than standing for ever.
    expect(wrapper.vm.liveAreaShape).toEqual(shape)
    expect(wrapper.vm.copyCoverage).toBe('inside')
    expect(wrapper.vm.outsideCopyNotice).toBeNull()
    wrapper.unmount()
  })

  // A live extent chip is the frame of the canvas, which the reader can
  // already see. The copy's own boundary is the outline that matters here.
  it('outlines a drawn area over a copy, and never the live extent', async () => {
    const wrapper = await openDialog({ rows: 900, bytes: 1024 * 1024, seconds: 1 })
    wrapper.vm.dialogOpen = false
    await nextTick()

    expect(wrapper.vm.captureExtent()).toBe(true)
    await nextTick()
    expect(wrapper.vm.activeArea).toBeNull()

    const ring = [[20, 0], [30, 0], [30, 10], [20, 10], [20, 0]]
    wrapper.vm.setDrawnArea(ring)
    await nextTick()
    expect(wrapper.vm.activeArea).toMatchObject({ origin: 'area', ring })
    wrapper.unmount()
  })

  it('fetches the area the reader drew', async () => {
    const wrapper = await openDialog({ rows: 900, bytes: 1024 * 1024, seconds: 1 })

    // Drawing closes the dialog and sends the reader to the map.
    dialogOf(wrapper).vm.setChoice('drawn')
    await nextTick()
    expect(wrapper.vm.dialogOpen).toBe(false)
    expect(wrapper.emitted('draw-area').at(-1)[0]).toEqual({ id: null, tool: 'rectangle' })

    const ring = [[20, 0], [30, 0], [30, 10], [20, 10], [20, 0]]
    wrapper.vm.setDrawnArea(ring)
    await flushPromises()

    // The dialog reopens with the ring in hand, and no chip was made for it.
    expect(wrapper.vm.dialogOpen).toBe(true)
    expect(wrapper.vm.dialogDrawnShape).toEqual(ring)
    expect(wrapper.vm.liveAreaRing).toBeNull()

    readWorkingSet.mockClear()
    dialogOf(wrapper).vm.fetch('default')
    await flushPromises()

    expect(readOptions().conditions).toEqual([
      expect.objectContaining({ kind: 'area', column: 'geometry', ring }),
    ])
    expect(wrapper.vm.copy.definition.geometry).toMatchObject({ kind: 'area', ring })
    wrapper.unmount()
  })

  /**
   * A draw the dialog asked for and never got.
   *
   * Escape ends the drawing mode without a ring, and so does a second request
   * that cancels the first. The dialog is no longer waiting, and a flag left
   * standing swallowed the next area the reader drew for the chip bar: no chip
   * was made, and the dialog opened unbidden with that ring as the boundary of
   * a copy to re-fetch.
   */
  it('forgets a dialog draw the reader cancelled', async () => {
    const wrapper = await openDialog({ rows: 900, bytes: 1024 * 1024, seconds: 1 })
    dialogOf(wrapper).vm.setChoice('drawn')
    await nextTick()

    // The map entered its drawing mode and left it again with nothing drawn.
    await wrapper.setProps({ drawing: true })
    await wrapper.setProps({ drawing: false })

    const ring = [[20, 0], [30, 0], [30, 10], [20, 10], [20, 0]]
    wrapper.vm.setDrawnArea(ring)
    await flushPromises()

    // The next ring is a live filter over the rows the reader holds.
    expect(wrapper.vm.dialogOpen).toBe(false)
    expect(wrapper.vm.liveAreaRing).toEqual(ring)
    wrapper.unmount()
  })

  /**
   * A fetch that fails leaves the reader with the copy they had.
   *
   * The alternative is an empty table where a working answer stood, which costs
   * them every row they had and the wait to get it back.
   */
  it('keeps the old copy when the fetch fails, and says why', async () => {
    const wrapper = await openDialog({ rows: 900, bytes: 1024 * 1024, seconds: 1 })
    const before = wrapper.vm.copy
    readWorkingSet.mockRejectedValue(new Error('the server hung up.'))

    dialogOf(wrapper).vm.fetch('default')
    await flushPromises()

    expect(wrapper.vm.copy).toBe(before)
    expect(wrapper.find('.parquet-error').text())
      .toContain('The working copy could not finish: the server hung up.')
    wrapper.unmount()
  })

  it('keeps the old copy when the reader stops the fetch', async () => {
    const wrapper = await openDialog({ rows: 900, bytes: 1024 * 1024, seconds: 1 })
    const before = wrapper.vm.copy
    const slow = deferred()
    readWorkingSet.mockReturnValue(slow.promise)

    dialogOf(wrapper).vm.fetch('default')
    await flushPromises()
    wrapper.vm.stopCopy()
    slow.resolve(readOf({ rows: spread(2) }))
    await flushPromises()

    expect(wrapper.vm.copy).toBe(before)
    expect(wrapper.vm.copyFetching).toBe(false)
    wrapper.unmount()
  })

  // The filters a copy was fetched with become the copy's own. A chip that
  // repeated them below the table would filter rows the copy holds by
  // definition.
  it('moves the filters it fetched with into the copy', async () => {
    const wrapper = await openDialog({ rows: 900, bytes: 1024 * 1024, seconds: 1 })

    dialogOf(wrapper).vm.$emit('fetch', {
      mode: 'default', geometry: 'keep', filters: [filterOn('id', 'gt', '4')],
    })
    await flushPromises()

    expect(wrapper.vm.copy.definition.filters).toEqual([expect.objectContaining({ op: 'gt' })])
    expect(wrapper.vm.query.conditions.filter(c => c.kind === 'attribute')).toEqual([])
    wrapper.unmount()
  })

  /**
   * Those filters are then the only record of what the copy is, so the reader
   * has to be able to see them.
   *
   * An Update that moved them into the definition and showed them nowhere left
   * a copy of one value of one column reading as a copy of the whole area. The
   * control names them, and the dialog opens on them, so the next Update edits
   * what they have rather than start from nothing.
   */
  it('names the filters the copy was fetched under, and reopens on them', async () => {
    const wrapper = await openDialog({ rows: 900, bytes: 1024 * 1024, seconds: 1 })

    dialogOf(wrapper).vm.$emit('fetch', {
      mode: 'default', geometry: 'keep', filters: [filterOn('localtype', 'eq', 'Potok')],
    })
    await flushPromises()

    expect(wrapper.find('.working-copy-label').text())
      .toContain('this area · localtype is Potok')

    wrapper.vm.openDialog()
    await settle()

    expect(dialogOf(wrapper).vm.filters)
      .toEqual([expect.objectContaining({ column: 'localtype', value: 'Potok' })])
    wrapper.unmount()
  })
})

// ---------------------------------------------------------------------------

describe('ParquetViewer: what the working-copy model deletes', () => {
  it('offers no "Fetch all" and keeps none of its plumbing', async () => {
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(20), complete: false }))
    const wrapper = viewer({ table: 'real' })
    await settle()

    expect(wrapper.find('.parquet-fetch-all').exists()).toBe(false)
    expect(wrapper.vm.canFetchAll).toBeUndefined()
    expect(wrapper.vm.fetchAll).toBeUndefined()
    wrapper.unmount()
  })

  it('never says "the first N of M" over a copy', async () => {
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(20), complete: false }))
    const wrapper = viewer({ table: 'real' })
    await settle()

    expect(wrapper.find('.parquet-row-count').text()).toBe('Showing all 20 rows')
    expect(wrapper.text()).not.toMatch(/first \d+ of/)
    wrapper.unmount()
  })

  it('raises no cost warning outside the dialog', async () => {
    estimateCopy.mockReturnValue({ rows: 2e6, bytes: WORKING_COPY_BYTES * 8, seconds: 90, slow: true })
    const wrapper = viewer()
    await flushPromises()

    expect(wrapper.find('.chip-warning').exists()).toBe(false)
    expect(wrapper.vm.warning).toBeUndefined()
    wrapper.unmount()
  })
})

// ---------------------------------------------------------------------------

describe('ParquetViewer: the SQL disclosure', () => {
  it('states the copy definition and the live chips together', async () => {
    wholeSlowBoxFast()
    suggestDefaultBox.mockReturnValue({ bbox: [0, -1, 10, 1], estimatedRows: 11, collectionBbox: null })
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(11) }))
    const wrapper = viewer()
    await flushPromises()

    wrapper.vm.conditions = [filterOn('id', 'gt', '4')]
    await nextTick()

    const sql = wrapper.vm.sql
    expect(sql).toContain(`'${A}'`)
    expect(sql).toContain('"id" > 4')
    // The copy's own boundary is part of what these rows answer.
    expect(sql).toContain('geometry')
    wrapper.unmount()
  })

  it('adds the ORDER BY once the reader sorts a column', async () => {
    const wrapper = viewer()
    await flushPromises()
    wrapper.vm.setSort({ column: 'id', dir: 'desc' })
    await nextTick()
    expect(wrapper.vm.sql).toContain('ORDER BY "id" DESC')
    wrapper.unmount()
  })

  /**
   * A live view runs no query, so it carries no cap.
   *
   * The statement inherited the preview's old working-set target and claimed a
   * LIMIT 5000 that no read ever applied. A reader who ran it elsewhere got
   * 5,000 rows where the table showed every row of the copy.
   */
  it('discloses no row cap over a copy it holds all of', async () => {
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(11) }))
    const wrapper = viewer()
    await flushPromises()

    expect(wrapper.vm.sql).not.toContain('LIMIT')
    wrapper.unmount()
  })

  // A copy a rail stopped short holds the first N rows of its definition, and
  // the statement says which N.
  it('discloses the copy count as the cap when a rail stopped the read', async () => {
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(37), complete: false }))
    const wrapper = viewer()
    await flushPromises()

    expect(wrapper.vm.copy.provenance.complete).toBe(false)
    expect(wrapper.vm.sql).toContain('LIMIT 37')
    wrapper.unmount()
  })
})

// ---------------------------------------------------------------------------

describe('ParquetViewer: handing the view to the map', () => {
  const published = wrapper => wrapper.emitted('rows-change').at(-1)[0]

  const drawn = async (rows = spread(6), props = {}) => {
    readWorkingSet.mockImplementation(async () => readOf({ rows }))
    const wrapper = viewer({ showOnMap: true, mapApi: mapOf(), ...props })
    await flushPromises()
    await wrapper.vm.publishRows()
    return wrapper
  }

  it('draws exactly the filtered view', async () => {
    const wrapper = await drawn()
    expect(published(wrapper).featureCollection.features).toHaveLength(6)

    wrapper.vm.conditions = [filterOn('id', 'gt', '3')]
    await nextTick()
    await wrapper.vm.publishRows()

    const features = published(wrapper).featureCollection.features
    expect(features).toHaveLength(2)
    expect(features.map(feature => feature.id)).toEqual([4, 5])
    wrapper.unmount()
  })

  // The id is the row's place in the copy, which no filter and no sort moves,
  // so the map and the table always name the same row by the same id.
  it('keeps a row the same feature through a sort', async () => {
    const wrapper = await drawn()
    wrapper.vm.setSort({ column: 'id', dir: 'desc' })
    await nextTick()
    await wrapper.vm.publishRows()

    expect(published(wrapper).featureCollection.features.map(feature => feature.id))
      .toEqual([5, 4, 3, 2, 1, 0])
    // The table's first row is the copy's last, and the hover maps both ways.
    expect(wrapper.vm.featureIdForRow(0)).toBe(5)
    expect(wrapper.vm.rowForFeature(5)).toBe(0)
    wrapper.unmount()
  })

  it('marks the row the pointer is over on the map', async () => {
    const wrapper = await drawn()
    await wrapper.setProps({ hoveredFeature: 3 })
    expect(wrapper.vm.hoveredRow).toBe(3)
    expect(tableProps(wrapper).hoveredIndex).toBe(3)
    wrapper.unmount()
  })

  it('carries the attributes the styles paint by, and no others', async () => {
    const map = mapOf()
    map.styleFields = () => ['name']
    const wrapper = await drawn(spread(3), { mapApi: map })
    const properties = published(wrapper).featureCollection.features[0].properties
    expect(properties).toEqual({ name: 'row 0' })
    wrapper.unmount()
  })

  it('tells the map it draws nothing while the tiles are shown', async () => {
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(4) }))
    const wrapper = viewer({
      showOnMap: false,
      assets: [asset('a', A), { getKey: () => 'tiles', href: 'https://t.test/x.pmtiles' }],
    })
    await flushPromises()
    await wrapper.vm.publishRows()
    expect(published(wrapper).featureCollection).toBeNull()
    wrapper.unmount()
  })

  it('says how many rows the map is drawing for this preview', async () => {
    const wrapper = await drawn(spread(4))
    expect(wrapper.vm.drawnRows).toBe(4)

    wrapper.vm.conditions = [filterOn('id', 'gt', '2')]
    await nextTick()
    await wrapper.vm.publishRows()

    expect(wrapper.vm.drawnRows).toBe(1)
    wrapper.unmount()
  })

  // The copy holds every shape in lon/lat already, so a zoom reads an array.
  it('zooms to a row out of the copy it holds', async () => {
    const wrapper = await drawn(spread(4))
    wrapper.findComponent({ name: 'ParquetTable' })
      .vm.$emit('zoom-to-feature', { origIndex: 2, bbox: null })
    await nextTick()

    expect(wrapper.emitted('zoom-to-bbox').at(-1)[0])
      .toEqual({ bbox: [2, 0, 2, 0], crs: 'EPSG:4326', crsDefinition: null })
    wrapper.unmount()
  })
})

// ---------------------------------------------------------------------------

describe('ParquetViewer: a change of file', () => {
  it('takes the copy off the map when another file is chosen', async () => {
    const wrapper = viewer({ assets: [asset('a', A), asset('b', B)], showOnMap: true })
    await flushPromises()
    expect(wrapper.vm.copy).not.toBeNull()

    await wrapper.setData({ selectedAssetKey: 'b' })
    expect(wrapper.vm.copy).toBeNull()
    expect(wrapper.emitted('rows-change').at(-1)[0].featureCollection).toBeNull()
    // The boundary of the copy that is gone goes with it.
    expect(wrapper.emitted('copy-overlay').at(-1)[0]).toBeNull()
    wrapper.unmount()
  })

  it('drops a fetch that answers after another file is chosen', async () => {
    const slow = deferred()
    readWorkingSet.mockImplementationOnce(() => slow.promise)
    const wrapper = viewer({ assets: [asset('a', A), asset('b', B)] })
    await flushPromises()

    await wrapper.setData({ selectedAssetKey: 'b' })
    readWorkingSet.mockImplementation(async () => readOf({ rows: spread(3), file: B }))
    await flushPromises()
    slow.resolve(readOf({ rows: spread(99) }))
    await flushPromises()

    expect(wrapper.vm.copy.rows).toHaveLength(3)
    wrapper.unmount()
  })

  it('starts the next file with its own question and its own column choice', async () => {
    const wrapper = viewer({ assets: [asset('a', A), asset('b', B)] })
    await flushPromises()
    wrapper.vm.conditions = [filterOn('id', 'gt', '1')]
    await nextTick()

    await wrapper.setData({ selectedAssetKey: 'b' })
    await flushPromises()

    expect(wrapper.vm.query.conditions).toEqual([])
    expect(tableProps(wrapper).storageKey).toBe(B)
    wrapper.unmount()
  })
})

// ---------------------------------------------------------------------------

describe('ParquetViewer: the chip bar', () => {
  it('offers every attribute column to the chips and no geometry column', async () => {
    const wrapper = viewer()
    await flushPromises()
    expect(wrapper.vm.queryColumns.map(column => column.name)).toEqual(['id', 'name'])
    wrapper.unmount()
  })

  it('shows no chip bar when the file has no columns and no geometry', async () => {
    loadParquetMetadata.mockImplementation(async () => metadataOf({
      columnNames: [], columnFields: [], geometryColumn: null,
    }))
    const wrapper = viewer()
    await flushPromises()
    expect(wrapper.find('.parquet-chips').exists()).toBe(false)
    wrapper.unmount()
  })

  it('disables the geometry adder and says why when the CRS is unknown', async () => {
    loadParquetMetadata.mockImplementation(async () => metadataOf({ crs: 'EPSG:999999' }))
    const wrapper = viewer({ mapApi: mapOf() })
    await flushPromises()
    const adder = wrapper.find('.chip-add-geometry')
    expect(adder.attributes('disabled')).toBeDefined()
    expect(adder.attributes('title')).toContain('EPSG:999999')
    wrapper.unmount()
  })

  it('offers an area only when there is a map to take one from', async () => {
    const wrapper = viewer({ mapApi: null })
    await flushPromises()
    expect(wrapper.find('.chip-add-geometry').attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })

  it('keeps one geometry chip, the newest choice replacing the last', async () => {
    const wrapper = viewer({ mapApi: mapOf() })
    await flushPromises()

    wrapper.vm.setDrawnArea([[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]])
    await nextTick()
    const spatial = wrapper.vm.query.conditions.filter(
      c => c.kind === 'extent' || c.kind === 'area',
    )
    expect(spatial).toHaveLength(1)
    expect(spatial[0].kind).toBe('area')
    wrapper.unmount()
  })
})
