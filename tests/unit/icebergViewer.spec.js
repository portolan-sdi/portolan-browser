import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import IcebergViewer from '../../src/components/IcebergViewer.vue'
// Imported for their side effect on the module cache. The preview loads both
// on demand, and the first `import()` of a module the test run has never seen
// settles too late for any number of promise flushes.
import '../../src/components/ParquetTable.vue'
import '../../src/components/WorkingCopyDialog.vue'
import en from '../../src/locales/en/texts.json'
import {
  estimateIcebergCopy, fetchIcebergWorkingCopy, loadIcebergSnapshots,
} from '../../src/utils/iceberg'
import {
  createCopyDefinition, createProvenance, createWorkingCopy,
  GEOMETRY_AREA, GEOMETRY_EXTENT, SCOPE_ENTIRE, SCOPE_SAMPLE, SCOPE_SUBSET,
  WORKING_COPY_BYTES, WORKING_COPY_MAX_BYTES, WORKING_COPY_MAX_ROWS,
} from '../../src/utils/workingCopy'

/**
 * The read is mocked and the local query layer is not.
 *
 * `queryCopy`, `coversBbox` and the provenance rules are the engine this whole
 * component is built on, so the tests below exercise the real ones: a stubbed
 * local filter would prove nothing about a preview whose whole promise is that
 * the filter is exact.
 */
vi.mock('../../src/utils/iceberg', () => ({
  estimateIcebergCopy: vi.fn(),
  fetchIcebergWorkingCopy: vi.fn(),
  loadIcebergSnapshots: vi.fn(),
}))

const URL = 'https://example.com/wh/tbl/metadata/v1.metadata.json'
const OTHER_URL = 'https://example.com/wh/other/metadata/v1.metadata.json'

// What a map answers when asked where it is looking: [west, south, east, north].
const VIEW = [-10, -5, 10, 5]
const VIEW_RING = [[-10, -5], [10, -5], [10, 5], [-10, 5], [-10, -5]]

const FIELDS = [
  { name: 'geom', type: 'geometry' },
  { name: 'id', type: 'long' },
  { name: 'name', type: 'string' },
]

const icebergAsset = (key = 'iceberg', extra = {}) => ({
  getKey: () => key,
  href: URL,
  type: 'application/vnd.apache.iceberg+json',
  title: 'Test table',
  ...extra,
})
const geomAsset = (extra = {}) => icebergAsset('iceberg', { 'table:primary_geometry': 'geom', ...extra })

const point = (lon, lat) => ({ type: 'Point', coordinates: [lon, lat] })

const ROWS = [
  { id: 1n, name: 'alpha' },
  { id: 2n, name: 'beta' },
  { id: 3n, name: 'gamma' },
]
const GEOMETRIES = [point(0, 0), point(5, 2), point(80, 40)]

/**
 * One fetch, as `fetchIcebergWorkingCopy` answers with one.
 *
 * The copy itself is built by the real engine, so every local question the
 * tests ask of it — a filter, an extent, a count — is answered by the code the
 * preview actually runs.
 */
const copyOf = ({
  rows = ROWS, geometries = GEOMETRIES, columns = ['id', 'name'],
  definition = createCopyDefinition(), scope = SCOPE_ENTIRE, complete = true,
  totalBytes = 4096, byteLimited = false, geometryColumn = 'geom', fields = FIELDS,
  reason = null,
} = {}) => ({
  copy: createWorkingCopy({
    definition,
    rows,
    columns,
    refs: rows.map((_, index) => ({ file: URL, index })),
    geometries,
    provenance: createProvenance({
      complete,
      scope,
      totalBytes,
      byteLimited,
      rowCount: rows.length,
      totalRows: rows.length,
      totalRowsExact: complete,
      partitionsScanned: 1,
      reason,
    }),
  }),
  geoInfo: { geometryColumn, crs: 'EPSG:4326', crsDefinition: null },
  fields,
  droppedFeatures: 0,
})

const snapshot = (id, extra = {}) => ({
  id,
  timestamp: new Date('2026-10-08T14:54:16.789Z'),
  operation: 'append',
  rows: 3,
  files: 1,
  bytes: 2048,
  current: false,
  fields: FIELDS,
  sequence: 1,
  metadataUrl: `https://example.com/wh/tbl/metadata/v${id}.metadata.json`,
  metadataExact: true,
  tags: [],
  ...extra,
})

const SNAPSHOTS = [snapshot('900', { current: true }), snapshot('800')]

// A snapshot list whose older entry has lost the `name` column, which is how a
// table that drops or renames a column reads to the preview.
const DROPPED_COLUMN = () => ({
  snapshots: [
    snapshot('900', { current: true }),
    snapshot('800', {
      fields: [{ name: 'geom', type: 'geometry' }, { name: 'id', type: 'long' }],
    }),
  ],
  currentSnapshotId: '900',
})

const i18n = () => createI18n({ legacy: true, locale: 'en', messages: { en } })

const tableStub = {
  name: 'ParquetTable',
  props: [
    'columns', 'rows', 'fields', 'geometryColumn', 'sort',
    'footerCount', 'budgetNote', 'queryKey', 'storageKey', 'hoveredIndex',
  ],
  emits: ['sort', 'hover-row', 'select-row', 'zoom-to-feature'],
  template: '<div class="table-stub" />',
}

const stubs = (table = 'stub') => ({
  BCollapse: { template: '<div><slot /></div>' },
  BBadge: { template: '<span class="badge-stub"><slot /></span>' },
  // Tabs render every pane, so a test can read the one it is not on.
  BTabs: { template: '<div><slot /></div>' },
  BTab: { props: ['title'], template: '<div class="tab-stub" :data-title="title"><slot /></div>' },
  // The real modal teleports its body out of the component, which a wrapper
  // cannot read. The dialog's own markup is what these tests are about.
  BModal: { template: '<div class="modal-stub"><slot /><slot name="footer" /></div>' },
  BButton: { template: '<button><slot /></button>' },
  ...(table === 'stub' ? { ParquetTable: tableStub } : {}),
})

const viewer = ({ assets = [geomAsset()], mapApi = null, table = 'stub', ...props } = {}) =>
  mount(IcebergViewer, {
    props: { assets, mapApi, ...props },
    global: { plugins: [i18n()], stubs: stubs(table) },
  })

// Everything in this preview that is loaded on demand — the table and the
// update dialog — mounts a tick or more after the component that asked for it.
const settle = async (times = 6) => {
  for (let at = 0; at < times; at++) {
    await flushPromises()
  }
}

// A map that reports one view and remembers who wants to hear about the next.
const mapOf = (view = VIEW) => {
  const handlers = new Set()
  return {
    bounds: view === null ? null : [...view],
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

// The streamed rows of a first copy land on the next frame, at most once per
// frame, so a test that reads them waits for one.
const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()))

const deferred = () => {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const parquetTable = wrapper => wrapper.findComponent({ name: 'ParquetTable' })
const chips = wrapper => wrapper.findComponent({ name: 'ConditionChips' })
const control = wrapper => wrapper.findComponent({ name: 'WorkingCopyControl' })
const dialog = wrapper => wrapper.findComponent({ name: 'WorkingCopyDialog' })
const copyLabel = wrapper => wrapper.find('.working-copy-label').text()

// A filter the reader types into a chip. Nothing is read: the answer is
// arithmetic over the rows the copy holds.
const filterBy = async (wrapper, column, op, value, valueKind = 'text') => {
  wrapper.vm.conditions = [{
    id: column, kind: 'attribute', enabled: true, column, valueKind, op, value,
  }]
  await nextTick()
}

// The last fetch, as `[url, options]`.
const lastFetch = () => fetchIcebergWorkingCopy.mock.calls.at(-1)

const openDialog = async (wrapper) => {
  wrapper.vm.openDialog()
  await settle()
}

// A copy the budget cut short, which is the state that offers an update.
const overBudget = () => copyOf({ scope: SCOPE_SAMPLE, complete: false, byteLimited: true })

beforeEach(() => {
  vi.clearAllMocks()
  // The publish to the map is deferred to the next frame, so a test that reads
  // what the map was given has to be able to reach that frame. A microtask is
  // the one queue `flushPromises` drains.
  vi.stubGlobal('requestAnimationFrame', (run) => {
    Promise.resolve().then(run)
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  loadIcebergSnapshots.mockResolvedValue({ snapshots: SNAPSHOTS, currentSnapshotId: '900' })
  fetchIcebergWorkingCopy.mockResolvedValue(copyOf())
  estimateIcebergCopy.mockReturnValue({ rows: 3, bytes: 2048, totalBytes: 6144, seconds: 1 })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('IcebergViewer', () => {
  it('renders nothing when no asset is a readable Iceberg table', async () => {
    const wrapper = viewer({ assets: [{ getKey: () => 'x', href: 'https://x/data.parquet' }] })
    await settle()

    expect(wrapper.find('.iceberg-viewer').exists()).toBe(false)
    expect(fetchIcebergWorkingCopy).not.toHaveBeenCalled()
  })

  it('fetches a working copy of the table by its metadata URL', async () => {
    viewer()
    await settle()

    const [url, options] = lastFetch()
    expect(url).toBe(URL)
    expect(options.geometryColumn).toBe('geom')
    expect(options.budget).toBe(WORKING_COPY_BYTES)
    expect(options.maxRows).toBe(WORKING_COPY_MAX_ROWS)
    // The whole table: the reader asked nothing, so nothing bounds the copy.
    expect(options.definition.geometry).toBeNull()
    expect(options.definition.filters).toEqual([])
  })

  it('reads the snapshots before the rows, so the copy knows the schema', async () => {
    viewer()
    await settle()

    expect(loadIcebergSnapshots).toHaveBeenCalledWith(URL, expect.objectContaining({
      signal: expect.any(AbortSignal),
    }))
    expect(lastFetch()[1].snapshotId).toBe('900')
  })

  it('shows the rows of the copy in the table', async () => {
    const wrapper = viewer()
    await settle()

    const table = parquetTable(wrapper)
    expect(table.props('columns')).toEqual(['id', 'name'])
    expect(table.props('rows')).toEqual([[1n, 'alpha'], [2n, 'beta'], [3n, 'gamma']])
    expect(table.props('geometryColumn')).toBe('geom')
  })

  it('states what the reader holds, above the chips', async () => {
    const wrapper = viewer()
    await settle()

    expect(copyLabel(wrapper)).toBe('Working copy: entire dataset · 3 rows · 4.1 KB')
    // Nothing to narrow: every question is already answerable.
    expect(control(wrapper).props('canUpdate')).toBe(false)
  })

  it('offers an update once the copy is less than the whole table', async () => {
    fetchIcebergWorkingCopy.mockResolvedValue(overBudget())
    const wrapper = viewer()
    await settle()

    expect(copyLabel(wrapper)).toContain('sample · first 3 rows')
    expect(control(wrapper).props('canUpdate')).toBe(true)
    expect(parquetTable(wrapper).props('budgetNote')).toBe('The copy stopped at 4.1 KB.')
  })

  it('runs the chip bar live, with no Run button', async () => {
    const wrapper = viewer()
    await settle()

    expect(chips(wrapper).props('live')).toBe(true)
    expect(wrapper.find('.chip-run').exists()).toBe(false)
  })

  describe('a filter the reader types', () => {
    it('narrows the table at once, with no further read', async () => {
      const wrapper = viewer()
      await settle()
      fetchIcebergWorkingCopy.mockClear()

      await filterBy(wrapper, 'name', 'eq', 'beta')

      expect(parquetTable(wrapper).props('rows')).toEqual([[2n, 'beta']])
      expect(fetchIcebergWorkingCopy).not.toHaveBeenCalled()
    })

    it('counts the match against the copy, exactly and with no plus', async () => {
      const wrapper = viewer()
      await settle()

      await filterBy(wrapper, 'name', 'eq', 'beta')

      expect(parquetTable(wrapper).props('footerCount')).toBe('1 of 3 rows match')
    })

    it('names the copy as the denominator once the copy is not the whole table', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(overBudget())
      const wrapper = viewer()
      await settle()

      await filterBy(wrapper, 'name', 'eq', 'beta')

      expect(parquetTable(wrapper).props('footerCount'))
        .toBe('1 of the 3 rows in the working copy match')
    })

    it('says that every row matches when none is filtered out', async () => {
      const wrapper = viewer()
      await settle()

      expect(parquetTable(wrapper).props('footerCount')).toBe('Showing all 3 rows')
    })

    it('sorts the copy in place, with no further read', async () => {
      const wrapper = viewer()
      await settle()
      fetchIcebergWorkingCopy.mockClear()

      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'desc' })
      await nextTick()

      expect(parquetTable(wrapper).props('rows'))
        .toEqual([[3n, 'gamma'], [2n, 'beta'], [1n, 'alpha']])
      expect(fetchIcebergWorkingCopy).not.toHaveBeenCalled()
    })
  })

  describe('the live extent chip', () => {
    it('offers the chip switched off once the copy lands', async () => {
      const wrapper = viewer({ mapApi: mapOf() })
      await settle()

      const [chip] = wrapper.vm.conditions
      expect(chip.kind).toBe('extent')
      expect(chip.enabled).toBe(false)
      expect(chip.bbox).toEqual(VIEW)
    })

    it('offers no area at all for a table with no geometry column', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(copyOf({
        geometryColumn: null, geometries: [null, null, null], reason: 'geometryNone',
      }))
      const wrapper = viewer({ assets: [icebergAsset()], mapApi: mapOf() })
      await settle()

      expect(wrapper.vm.conditions).toEqual([])
      expect(chips(wrapper).props('showGeometry')).toBe(false)
      expect(chips(wrapper).props('canAddGeometry')).toBe(false)
      // The attribute filters are as instant as over any other table.
      await filterBy(wrapper, 'name', 'eq', 'beta')
      expect(parquetTable(wrapper).props('rows')).toEqual([[2n, 'beta']])
    })

    it('follows the camera once the reader switches it on, with no read', async () => {
      const map = mapOf()
      const wrapper = viewer({ mapApi: map })
      await settle()
      fetchIcebergWorkingCopy.mockClear()

      wrapper.vm.conditions = wrapper.vm.conditions.map(c => ({ ...c, enabled: true }))
      await nextTick()
      // Two of the three rows sit inside the view; the third is at 80/40.
      expect(parquetTable(wrapper).props('rows')).toHaveLength(2)

      map.moveTo([-1, -1, 1, 1])
      await nextTick()

      expect(parquetTable(wrapper).props('rows')).toEqual([[1n, 'alpha']])
      expect(fetchIcebergWorkingCopy).not.toHaveBeenCalled()
    })

    it('stops following once the chip goes off', async () => {
      const map = mapOf()
      const wrapper = viewer({ mapApi: map })
      await settle()
      wrapper.vm.conditions = wrapper.vm.conditions.map(c => ({ ...c, enabled: true }))
      await nextTick()

      wrapper.vm.conditions = wrapper.vm.conditions.map(c => ({ ...c, enabled: false }))
      await nextTick()

      expect(map.settled.size).toBe(0)
      expect(parquetTable(wrapper).props('rows')).toHaveLength(3)
    })

    it('takes no chip when the map cannot say where it is looking', async () => {
      const wrapper = viewer({ mapApi: mapOf(null) })
      await settle()

      expect(wrapper.vm.conditions).toEqual([])
    })
  })

  describe('a question that leaves the copy', () => {
    const area = () => createCopyDefinition({
      geometry: { kind: GEOMETRY_AREA, ring: [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]] },
    })

    it('says so, and offers the one action that fixes it', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(copyOf({
        definition: area(), scope: SCOPE_SUBSET, rows: [ROWS[0]], geometries: [point(0, 0)],
      }))
      const wrapper = viewer({ mapApi: mapOf() })
      await settle()

      wrapper.vm.conditions = wrapper.vm.conditions.map(c => ({ ...c, enabled: true }))
      await nextTick()

      expect(wrapper.find('.iceberg-outside').text()).toContain('outside your working copy')
      expect(wrapper.find('.iceberg-outside button').text()).toBe('Update working copy to this area')
    })

    it('says nothing while the question is inside the copy', async () => {
      const wrapper = viewer({ mapApi: mapOf() })
      await settle()

      expect(wrapper.find('.iceberg-outside').exists()).toBe(false)
    })

    it('draws the copy\'s own boundary on the map', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(copyOf({
        definition: area(), scope: SCOPE_SUBSET,
      }))
      const wrapper = viewer()
      await settle()

      const overlay = wrapper.emitted('copy-overlay').at(-1)[0]
      expect(overlay.origin).toBe('area')
      expect(overlay.ring).toHaveLength(5)
    })

    it('draws no boundary for a copy of the whole table', async () => {
      const wrapper = viewer()
      await settle()

      expect(wrapper.emitted('copy-overlay').at(-1)).toEqual([null])
    })
  })

  describe('the update dialog', () => {
    it('is not mounted until the reader opens it', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(overBudget())
      const wrapper = viewer()
      await settle()

      expect(dialog(wrapper).exists()).toBe(false)
    })

    it('states the estimate as an upper bound, because a summary counts the table', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(overBudget())
      const wrapper = viewer({ mapApi: mapOf() })
      await settle()
      await openDialog(wrapper)

      expect(dialog(wrapper).props('estimateBound')).toBe('upper')
      expect(wrapper.find('.working-copy-estimate').text()).toContain('At most')
    })

    it('prices the proposed definition from the snapshot summary, with no read', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(overBudget())
      const wrapper = viewer({ mapApi: mapOf() })
      await settle()
      await openDialog(wrapper)
      fetchIcebergWorkingCopy.mockClear()

      dialog(wrapper).vm.$emit('change', { geometry: 'extent', filters: [] })
      await nextTick()

      const [summary, definition] = estimateIcebergCopy.mock.calls.at(-1)
      expect(summary.bytes).toBe(2048)
      expect(definition.geometry.kind).toBe(GEOMETRY_EXTENT)
      expect(fetchIcebergWorkingCopy).not.toHaveBeenCalled()
    })

    it('fetches the copy the reader asked for, bounded by the default budget', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(overBudget())
      const wrapper = viewer({ mapApi: mapOf() })
      await settle()
      await openDialog(wrapper)
      fetchIcebergWorkingCopy.mockClear()

      dialog(wrapper).vm.$emit('fetch', { mode: 'default', geometry: 'extent', filters: [] })
      await settle()

      const [, options] = lastFetch()
      expect(options.definition.geometry.bbox).toEqual(VIEW)
      expect(options.budget).toBe(WORKING_COPY_BYTES)
      expect(wrapper.emitted('query-start')).toHaveLength(1)
    })

    it('raises the budget to the ceiling for "get everything anyway"', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(overBudget())
      const wrapper = viewer({ mapApi: mapOf() })
      await settle()
      await openDialog(wrapper)
      fetchIcebergWorkingCopy.mockClear()

      dialog(wrapper).vm.$emit('fetch', { mode: 'everything', geometry: 'none', filters: [] })
      await settle()

      expect(lastFetch()[1].budget).toBe(WORKING_COPY_MAX_BYTES)
    })

    it('judges the tier on what the browser would hold', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(overBudget())
      estimateIcebergCopy.mockReturnValue({
        rows: 1e6, bytes: 1024, totalBytes: WORKING_COPY_MAX_BYTES + 1, seconds: 90,
      })
      const wrapper = viewer({ mapApi: mapOf() })
      await settle()
      await openDialog(wrapper)

      expect(dialog(wrapper).props('tier')).toBe('ceiling')
    })

    it('leaves the map alone for the preview\'s own opening fetch', async () => {
      const wrapper = viewer()
      await settle()

      expect(wrapper.emitted('query-start')).toBeUndefined()
    })
  })

  describe('a fetch that is still reading', () => {
    it('fills the table from the batches of the first read', async () => {
      const pending = deferred()
      fetchIcebergWorkingCopy.mockImplementation(async (url, options) => {
        options.onBatch?.({
          rows: [ROWS[0]], refs: [{ file: url, index: 0 }], geometries: [GEOMETRIES[0]],
        })
        return pending.promise
      })
      const wrapper = viewer()
      await settle()

      expect(parquetTable(wrapper).props('rows')).toEqual([[1n, 'alpha']])
      expect(copyLabel(wrapper)).toBe('Updating working copy…')

      pending.resolve(copyOf())
      await settle()

      expect(parquetTable(wrapper).props('rows')).toHaveLength(3)
      expect(copyLabel(wrapper)).toContain('entire dataset')
    })

    /**
     * A batch of a hundred and fifty thousand rows is appended whole.
     *
     * The guard is against `rows.push(...batch.rows)`: spreading an array that
     * long into a call passes one argument per row and overruns the JavaScript
     * stack. The GeoParquet preview met that failure on a gazetteer of 172,694
     * places.
     */
    it('appends a batch of 150,000 rows without overrunning the stack', async () => {
      const big = []
      const shapes = []
      for (let at = 0; at < 150000; at++) {
        big.push({ id: BigInt(at), name: 'x' })
        shapes.push(point(at % 170, at % 80))
      }
      fetchIcebergWorkingCopy.mockImplementation(async (url, options) => {
        options.onBatch?.({
          rows: big, refs: big.map((_, index) => ({ file: url, index })), geometries: shapes,
        })
        return copyOf({ rows: big, geometries: shapes })
      })
      const wrapper = viewer()
      await settle()

      expect(parquetTable(wrapper).props('rows')).toHaveLength(150000)
    })

    it('reports the bytes it has read so far', async () => {
      const pending = deferred()
      fetchIcebergWorkingCopy.mockImplementation(async (url, options) => {
        options.onProgress?.({ bytes: 2048, rows: 1 })
        return pending.promise
      })
      const wrapper = viewer()
      await settle()

      expect(copyLabel(wrapper)).toBe('Updating working copy… 2.0 KB')

      pending.resolve(copyOf())
      await settle()
    })

    it('does not stream over a copy the reader already has', async () => {
      const wrapper = viewer()
      await settle()
      const pending = deferred()
      const callbacks = []
      fetchIcebergWorkingCopy.mockImplementation(async (url, options) => {
        callbacks.push(options.onBatch)
        return pending.promise
      })

      wrapper.vm.fetchCopy(createCopyDefinition())
      await settle()

      expect(callbacks.at(-1)).toBeNull()
      // The rows that stand are a true answer until the new ones are all here.
      expect(parquetTable(wrapper).props('rows')).toHaveLength(3)

      pending.resolve(copyOf())
      await settle()
    })

    it('lets the reader stop the read and keeps the copy that stands', async () => {
      const wrapper = viewer()
      await settle()
      fetchIcebergWorkingCopy.mockImplementation(() => deferred().promise)
      wrapper.vm.fetchCopy(createCopyDefinition())
      await settle()
      expect(control(wrapper).props('fetching')).toBe(true)

      control(wrapper).vm.$emit('cancel')
      await settle()

      expect(control(wrapper).props('fetching')).toBe(false)
      expect(parquetTable(wrapper).props('rows')).toHaveLength(3)
    })
  })

  describe('a read that fails', () => {
    it('shows the failure above the table and retries on request', async () => {
      fetchIcebergWorkingCopy.mockRejectedValue(new Error('boom'))
      const wrapper = viewer()
      await settle()

      expect(wrapper.find('.iceberg-error').text()).toContain('Failed to load Iceberg data: boom')
      expect(wrapper.emitted('query-failed')).toHaveLength(1)

      fetchIcebergWorkingCopy.mockResolvedValue(copyOf())
      await wrapper.find('.iceberg-error button').trigger('click')
      await settle()

      expect(wrapper.find('.iceberg-error').exists()).toBe(false)
      expect(parquetTable(wrapper).props('rows')).toHaveLength(3)
    })

    it('names a cross-origin or network failure as such', async () => {
      fetchIcebergWorkingCopy.mockRejectedValue(new Error('Failed to fetch'))
      const wrapper = viewer()
      await settle()

      expect(wrapper.find('.iceberg-error').text()).toContain('cross-origin access not allowed')
    })

    it('keeps the copy that stands when a later fetch fails', async () => {
      const wrapper = viewer()
      await settle()
      fetchIcebergWorkingCopy.mockRejectedValue(new Error('gone'))

      wrapper.vm.fetchCopy(createCopyDefinition())
      await settle()

      expect(wrapper.find('.iceberg-error').text()).toContain('the copy you had')
      expect(parquetTable(wrapper).props('rows')).toHaveLength(3)
    })

    /**
     * The loader states this one in English and names the CRS, because only
     * the preview has a locale. Said raw it read "Iceberg area does not fit
     * EPSG:5514" in every language, under a heading about loading data.
     */
    it('says a shape the table CRS cannot hold in the reader\'s language', async () => {
      fetchIcebergWorkingCopy.mockRejectedValue(Object.assign(
        new Error('Iceberg area does not fit EPSG:5514'),
        { shapeReason: 'outside', crs: 'EPSG:5514' },
      ))
      const wrapper = viewer()
      await settle()

      expect(wrapper.find('.iceberg-error').text())
        .toContain('The area you drew is outside the ground EPSG:5514 covers')
      expect(wrapper.find('.iceberg-error').text()).not.toContain('does not fit')
    })

    // There is no copy behind this read, so the banner promises nothing about
    // the rows below it. There are none.
    it('says nothing about a copy the reader had when none stands', async () => {
      const slow = deferred()
      fetchIcebergWorkingCopy.mockImplementation(async (url, { onBatch }) => {
        onBatch?.({ rows: [{ id: 1 }], refs: [{ file: 'f', index: 0 }], geometries: [null] })
        return slow.promise
      })
      const wrapper = viewer()
      await settle()
      await frame()
      await settle()
      expect(parquetTable(wrapper).props('rows')).toHaveLength(1)

      slow.reject(new Error('gone'))
      await settle()

      expect(wrapper.find('.iceberg-error').text()).toContain('could not finish')
      expect(wrapper.find('.iceberg-error').text()).not.toContain('the copy you had')
    })

    it('shows no failure when a read comes back aborted', async () => {
      fetchIcebergWorkingCopy.mockRejectedValue(
        Object.assign(new Error('Aborted'), { name: 'AbortError' }),
      )
      const wrapper = viewer()
      await settle()

      expect(wrapper.find('.iceberg-error').exists()).toBe(false)
    })

    it('aborts the read when the viewer unmounts, without showing an error', async () => {
      let signal = null
      fetchIcebergWorkingCopy.mockImplementation(async (url, options) => {
        signal = options.signal
        return deferred().promise
      })
      const wrapper = viewer()
      await settle()

      wrapper.unmount()

      expect(signal.aborted).toBe(true)
    })
  })

  describe('the snapshot drop-down', () => {
    it('lists every snapshot and starts on the table\'s current one', async () => {
      const wrapper = viewer()
      await settle()

      const options = wrapper.findAll('#iceberg-snapshot-select option')
      expect(options).toHaveLength(2)
      expect(options[0].text()).toContain('table current')
      expect(wrapper.vm.shownSnapshot).toBe('900')
    })

    it('starts on the snapshot the collection names', async () => {
      const wrapper = viewer({
        assets: [geomAsset({ 'iceberg:current_snapshot_id': '800' })],
      })
      await settle()

      expect(wrapper.vm.shownSnapshot).toBe('800')
      expect(lastFetch()[1].snapshotId).toBe('800')
    })

    it('defines a new copy at the snapshot the reader picks', async () => {
      const wrapper = viewer()
      await settle()
      fetchIcebergWorkingCopy.mockClear()

      await wrapper.find('#iceberg-snapshot-select').setValue('800')
      await settle()

      expect(lastFetch()[1].snapshotId).toBe('800')
      // The reader asked for it, so the map is emptied for the new rows.
      expect(wrapper.emitted('query-start')).toHaveLength(1)
    })

    it('fetches nothing when the snapshot is the one the copy already holds', async () => {
      const wrapper = viewer()
      await settle()
      fetchIcebergWorkingCopy.mockClear()

      await wrapper.find('#iceberg-snapshot-select').setValue('900')
      await settle()

      expect(fetchIcebergWorkingCopy).not.toHaveBeenCalled()
    })

    it('keeps the filters the reader wrote across a change of snapshot', async () => {
      const wrapper = viewer()
      await settle()
      await filterBy(wrapper, 'name', 'eq', 'beta')

      await wrapper.find('#iceberg-snapshot-select').setValue('800')
      await settle()

      expect(wrapper.vm.conditions.map(c => c.column)).toEqual(['name'])
      expect(wrapper.find('.iceberg-dropped-note').exists()).toBe(false)
    })

    it('drops a filter on a column the chosen snapshot does not have, and says so', async () => {
      loadIcebergSnapshots.mockResolvedValue(DROPPED_COLUMN())
      const wrapper = viewer()
      await settle()
      await filterBy(wrapper, 'name', 'eq', 'beta')

      await wrapper.find('#iceberg-snapshot-select').setValue('800')
      await settle()

      expect(wrapper.vm.conditions).toEqual([])
      expect(wrapper.find('.iceberg-dropped-note').text())
        .toContain('This snapshot has no column for 1 condition')
    })

    it('drops a sort on a column the chosen snapshot does not have, and says so', async () => {
      loadIcebergSnapshots.mockResolvedValue(DROPPED_COLUMN())
      const wrapper = viewer()
      await settle()
      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await nextTick()

      await wrapper.find('#iceberg-snapshot-select').setValue('800')
      await settle()

      expect(wrapper.vm.query.sort).toBeNull()
      expect(wrapper.find('.iceberg-dropped-note').text()).toContain('no longer sorted by it')
    })

    it('offers the columns of the snapshot the table shows', async () => {
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [snapshot('900', {
          current: true,
          fields: [{ name: 'geom', type: 'geometry' }, { name: 'only_here', type: 'string' }],
        })],
        currentSnapshotId: '900',
      })
      const wrapper = viewer()
      await settle()

      expect(chips(wrapper).props('columns').map(c => c.name)).toEqual(['only_here'])
    })

    it('is disabled until the snapshots are known', async () => {
      loadIcebergSnapshots.mockReturnValue(deferred().promise)
      const wrapper = viewer()
      await settle()

      expect(wrapper.find('#iceberg-snapshot-select').attributes('disabled')).toBeDefined()
    })

    it('warns that it cannot filter a geometry column that declares an srid CRS', async () => {
      loadIcebergSnapshots.mockResolvedValue({
        snapshots: [snapshot('900', {
          current: true, fields: [{ name: 'geom', type: 'geometry(srid:25830)' }],
        })],
        currentSnapshotId: '900',
      })
      const wrapper = viewer()
      await settle()

      expect(wrapper.findAll('.iceberg-dropped-note').some(p => p.text().includes('SRID:25830')))
        .toBe(true)
    })
  })

  describe('the snapshots tab', () => {
    it('lists committed time, snapshot, operation, rows and files', async () => {
      const wrapper = viewer()
      await settle()

      const cells = wrapper.findAll('.iceberg-snapshots tbody tr')[0].findAll('td')
      expect(cells[0].text()).toBe('2026-10-08 14:54:16Z')
      expect(cells[1].text()).toContain('900')
      expect(cells[2].text()).toBe('append')
      expect(cells[3].text()).toBe('3')
      expect(cells[4].text()).toBe('1')
    })

    it('flags a collection that names a snapshot other than the current one', async () => {
      const wrapper = viewer({
        assets: [geomAsset({ 'iceberg:current_snapshot_id': '800' })],
      })
      await settle()

      expect(wrapper.find('.iceberg-snapshots-note').text()).toContain('names snapshot 800')
    })

    it('loads the table at a snapshot from its Load button, and shows the Data tab', async () => {
      const wrapper = viewer()
      await settle()
      fetchIcebergWorkingCopy.mockClear()

      await wrapper.findAll('.iceberg-snapshot-query')[1].trigger('click')
      await settle()

      expect(wrapper.vm.activeTab).toBe('iceberg-tab-data')
      expect(lastFetch()[1].snapshotId).toBe('800')
    })

    it('offers a copy button with the metadata URL of each snapshot', async () => {
      const wrapper = viewer()
      await settle()

      const button = wrapper.findAllComponents({ name: 'CopyButton' })[0]
      expect(button.props('copyText')).toBe('https://example.com/wh/tbl/metadata/v900.metadata.json')
    })

    it('shows a snapshot failure without losing the data tab, and retries', async () => {
      loadIcebergSnapshots.mockRejectedValue(new Error('no metadata'))
      const wrapper = viewer()
      await settle()

      expect(wrapper.find('.iceberg-snapshots-error').text()).toContain('no metadata')
      // The copy is read from the table itself, so the rows still come.
      expect(parquetTable(wrapper).exists()).toBe(true)

      loadIcebergSnapshots.mockResolvedValue({ snapshots: SNAPSHOTS, currentSnapshotId: '900' })
      await wrapper.find('.iceberg-snapshots-error button').trigger('click')
      await settle()

      expect(wrapper.find('.iceberg-snapshots-error').exists()).toBe(false)
    })

    it('aborts the snapshot read when the viewer unmounts', async () => {
      let signal = null
      loadIcebergSnapshots.mockImplementation(async (url, options) => {
        signal = options.signal
        return deferred().promise
      })
      const wrapper = viewer()
      await settle()

      wrapper.unmount()

      expect(signal.aborted).toBe(true)
    })

    it('says so when the table has no snapshots', async () => {
      loadIcebergSnapshots.mockResolvedValue({ snapshots: [], currentSnapshotId: null })
      const wrapper = viewer()
      await settle()

      expect(wrapper.text()).toContain('This table has no snapshots.')
    })
  })

  describe('the rows the map draws', () => {
    it('publishes nothing while the reader has not asked for the rows', async () => {
      const wrapper = viewer({ mapApi: mapOf() })
      await settle()

      expect(wrapper.emitted('rows-change').at(-1)[0].featureCollection).toBeNull()
    })

    it('hands the shapes of the view over, so the map reads nothing', async () => {
      const wrapper = viewer({ mapApi: mapOf(), showOnMap: true })
      await settle()

      const payload = wrapper.emitted('rows-change').at(-1)[0]
      expect(payload.url).toBe(URL)
      expect(payload.featureCollection.features).toHaveLength(3)
      // The feature id is the row's index in the copy, which no filter changes.
      expect(payload.featureCollection.features[1].id).toBe(1)
    })

    it('publishes the filtered view, so the map and the table show the same rows', async () => {
      const wrapper = viewer({ mapApi: mapOf(), showOnMap: true })
      await settle()

      await filterBy(wrapper, 'name', 'eq', 'beta')
      await settle()

      const payload = wrapper.emitted('rows-change').at(-1)[0]
      expect(payload.featureCollection.features.map(f => f.id)).toEqual([1])
      expect(payload.loadedRows).toBe(1)
    })

    it('leaves out a row the copy has no shape for', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(copyOf({
        geometries: [point(0, 0), null, point(1, 1)],
      }))
      const wrapper = viewer({ mapApi: mapOf(), showOnMap: true })
      await settle()

      const payload = wrapper.emitted('rows-change').at(-1)[0]
      expect(payload.featureCollection.features.map(f => f.id)).toEqual([0, 2])
      // The table still holds the row: it is a row of the table.
      expect(payload.loadedRows).toBe(3)
    })

    it('counts the rows the map draws for the Show on map note', async () => {
      const wrapper = viewer({ mapApi: mapOf(), showOnMap: true })
      await settle()

      expect(wrapper.findComponent({ name: 'ShowOnMapToggle' }).props('drawnRows')).toBe(3)
    })

    it('sends a change of the box to the page', async () => {
      const wrapper = viewer()
      await settle()

      wrapper.findComponent({ name: 'ShowOnMapToggle' }).vm.$emit('update:model-value', true)

      expect(wrapper.emitted('update:showOnMap')).toEqual([[true]])
    })
  })

  describe('the row a reader points at', () => {
    it('zooms to the box the copy holds for the row, in lon/lat', async () => {
      const wrapper = viewer()
      await settle()

      parquetTable(wrapper).vm.$emit('zoom-to-feature', { origIndex: 1 })

      expect(wrapper.emitted('zoom-to-bbox')).toEqual([[{
        bbox: [5, 2, 5, 2], crs: 'EPSG:4326', crsDefinition: null,
      }]])
    })

    it('does nothing for a row with no shape', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(copyOf({ geometries: [null, null, null] }))
      const wrapper = viewer()
      await settle()

      parquetTable(wrapper).vm.$emit('zoom-to-feature', { origIndex: 0 })

      expect(wrapper.emitted('zoom-to-bbox')).toBeUndefined()
    })

    it('marks a row of the filtered view by its index in the copy', async () => {
      const wrapper = viewer()
      await settle()
      await filterBy(wrapper, 'name', 'eq', 'gamma')

      parquetTable(wrapper).vm.$emit('hover-row', 0)

      expect(wrapper.emitted('highlight-feature')).toEqual([[2]])
    })

    it('finds the row of a feature the pointer is over on the map', async () => {
      const wrapper = viewer()
      await settle()
      await filterBy(wrapper, 'name', 'eq', 'gamma')
      await wrapper.setProps({ hoveredFeature: 2 })

      expect(parquetTable(wrapper).props('hoveredIndex')).toBe(0)
    })
  })

  describe('selecting another table', () => {
    const other = () => ({
      ...icebergAsset('other'), href: OTHER_URL, getKey: () => 'other',
    })

    it('fetches a copy of the table the reader selects', async () => {
      const wrapper = viewer({ assets: [geomAsset(), other()] })
      await settle()

      await wrapper.find('.iceberg-asset-select').setValue('other')
      await settle()

      expect(lastFetch()[0]).toBe(OTHER_URL)
    })

    it('starts the next table with no filter and no order', async () => {
      const wrapper = viewer({ assets: [geomAsset(), other()] })
      await settle()
      await filterBy(wrapper, 'name', 'eq', 'beta')
      parquetTable(wrapper).vm.$emit('sort', { column: 'name', dir: 'asc' })
      await nextTick()

      await wrapper.find('.iceberg-asset-select').setValue('other')
      await settle()

      expect(wrapper.vm.conditions).toEqual([])
      expect(wrapper.vm.query.sort).toBeNull()
      expect(lastFetch()[1].definition.filters).toEqual([])
    })
  })

  describe('the SQL under the table', () => {
    it('states the copy\'s own definition and the live chips over it', async () => {
      fetchIcebergWorkingCopy.mockResolvedValue(copyOf({
        definition: createCopyDefinition({ geometry: { kind: GEOMETRY_AREA, ring: VIEW_RING } }),
        scope: SCOPE_SUBSET,
      }))
      const wrapper = viewer()
      await settle()
      await filterBy(wrapper, 'name', 'eq', 'beta')

      const sql = wrapper.findComponent({ name: 'QuerySql' }).props('sql')
      expect(sql).toContain(URL)
      expect(sql).toContain('ST_INTERSECTS')
      expect(sql).toContain('\'beta\'')
    })
  })
})
