// The table's own download: the button beside the working-copy line, and what
// the dialog behind it is handed.
//
// Three things here cannot be tested in the dialog's own spec, because they are
// all about what the HOST passes: the gate that turns the feature off, the plan
// a stale copy would leave behind, and the two different filter lists a copy
// download and a streamed read answer.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import proj4 from 'proj4'

// RD New, which portolan-nl's `panden` collection declares. proj4 ships no
// national datum, so the definition is registered here as a file's own PROJJSON
// supplies one.
proj4.defs(
  'EPSG:28992',
  '+proj=sterea +lat_0=52.1561605555556 +lon_0=5.38763888888889 +k=0.9999079'
  + ' +x_0=155000 +y_0=463000 +ellps=bessel +units=m +no_defs',
)

import ParquetViewer from '../../src/components/ParquetViewer.vue'
import '../../src/components/ParquetTable.vue'
import '../../src/components/WorkingCopyDialog.vue'
import CONFIG from '../../src/merged-config.js'
import en from '../../src/locales/en/texts.json'
import { loadParquetMetadata, resolveParquetGlob } from '../../src/utils/parquet'
import { readWorkingSet } from '../../src/utils/parquetWorkingSet'
import { estimateCopy, suggestDefaultBox } from '../../src/utils/workingCopy'
import { datasetFromCopy, datasetFromCopyView } from '../../src/utils/download/memory.js'
import { describeDataset } from '../../src/utils/download/descriptor.js'
import { OPERATORS } from '../../src/utils/queryBuilder.js'

vi.mock('../../src/utils/parquet', async (importOriginal) => ({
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

vi.mock('../../src/utils/workingCopy', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, estimateCopy: vi.fn(), suggestDefaultBox: vi.fn() }
})

vi.mock('../../src/utils/parquetWorkingSet', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, readWorkingSet: vi.fn() }
})

// Both of these pull `@cngeo/extract-core` in behind a dynamic import. The
// memory dataset's own wrapping is covered in downloadMemory.spec.js; what
// matters here is WHICH of the two the host asks for and what it hands over.
vi.mock('../../src/utils/download/memory.js', () => ({
  datasetFromCopy: vi.fn(() => ({ source: { kind: 'memory' }, whole: true })),
  datasetFromCopyView: vi.fn(() => ({ source: { kind: 'memory' }, whole: false })),
}))

// `table.crs` is 'OGC:CRS84' because `collectionDownloadSupport` writes that
// literal whatever the collection declared -- the fixture has to carry the
// library's own laundering for the echo's correction of it to mean anything.
vi.mock('../../src/utils/download/descriptor.js', () => ({
  describeDataset: vi.fn(() => ({
    supported: true,
    descriptor: {
      source: { kind: 'parquet', url: 'https://data.test/a.parquet' },
      table: { geometryColumn: 'geometry', crs: 'OGC:CRS84' },
    },
  })),
}))

const A = 'https://data.test/a.parquet'
const asset = (key, href) => ({ getKey: () => key, href, title: key })
const point = (lon, lat) => ({ type: 'Point', coordinates: [lon, lat] })

const tableStub = {
  name: 'ParquetTable',
  props: ['columns', 'rows', 'fields', 'sort', 'footerCount', 'queryKey', 'storageKey', 'hoveredIndex'],
  template: '<div class="parquet-table-stub" />',
}

// The real dialog loads the extract engine and seven writers. Its own spec
// covers what it does with these props; this one covers what it is given.
const dialogStub = {
  name: 'DownloadDialog',
  props: [
    'modelValue', 'scope', 'title', 'plan', 'rowCount', 'totalRows', 'schema', 'filterLabels',
    'streamFilterLabels', 'areaFiltered', 'blocked', 'unexpressed', 'streamPlan',
    'streamUnexpressed', 'streamRefusal', 'echo',
  ],
  emits: ['update:modelValue', 'update-copy'],
  template: '<div class="download-dialog-stub" />',
}

const viewer = ({ assets = [asset('a', A)], mapApi = null, ...props } = {}) => mount(ParquetViewer, {
  props: { assets, mapApi, ...props },
  global: {
    plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })],
    stubs: {
      BCollapse: { template: '<div><slot /></div>' },
      BBadge: { template: '<span><slot /></span>' },
      BModal: { template: '<div class="modal-stub"><slot /><slot name="footer" /></div>' },
      BButton: { template: '<button><slot /></button>' },
      ParquetTable: tableStub,
      DownloadDialog: dialogStub,
    },
  },
})

const rows = [
  { id: 1, name: 'one', height: 1, geometry: point(0, 0) },
  { id: 2, name: 'two', height: 5, geometry: point(1, 1) },
]

const readOf = ({ list = rows, complete = true } = {}) => ({
  rows: list,
  indexes: list.map((_, index) => ({ file: A, index })),
  columns: ['id', 'name', 'height', 'geometry'],
  totalMatched: { count: list.length, exact: complete },
  scanned: { rowGroups: 1, partitions: 1, bytes: 2048, geometryBytes: 1024 },
  complete,
  sources: [{ url: A, file: {}, metadata: { num_rows: list.length } }],
  unopened: [],
  reprojected: null,
  geometryColumn: 'geometry',
  reason: null,
})

const metadataOf = () => ({
  file: {},
  metadata: { num_rows: 2 },
  columnNames: ['id', 'name', 'height', 'geometry'],
  columnFields: [
    { name: 'id', type: 'long' },
    { name: 'name', type: 'string' },
    { name: 'height', type: 'long' },
    { name: 'geometry', type: 'byte_array' },
  ],
  totalRows: 2,
  geometryColumn: 'geometry',
  bboxMapping: null,
  crs: null,
  crsDefinition: null,
})

const dialogOf = wrapper => wrapper.findComponent({ name: 'DownloadDialog' })
const held = CONFIG.downloadFormats

// A copy, open, with its first rows in.
async function openViewer(options = {}) {
  const wrapper = viewer(options)
  await flushPromises()
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  resolveParquetGlob.mockImplementation(async a => ({
    url: a.href, files: [a.href], expandAll: null, partition: null,
  }))
  loadParquetMetadata.mockImplementation(async () => metadataOf())
  estimateCopy.mockReturnValue({ rows: 2, bytes: 2048, seconds: 1, slow: false, footerBytes: 0, partitions: 1 })
  suggestDefaultBox.mockReturnValue(null)
  readWorkingSet.mockImplementation(async () => readOf())
  datasetFromCopy.mockClear()
  datasetFromCopyView.mockClear()
})

afterEach(() => {
  CONFIG.downloadFormats = held
  vi.resetAllMocks()
  vi.restoreAllMocks()
})

describe('ParquetViewer offers the copy download', () => {
  it('names the rows the table holds', async () => {
    const wrapper = await openViewer()
    expect(wrapper.find('.working-copy-download').text()).toBe('Download 2 rows')
    wrapper.unmount()
  })

  // The saved file is named for the file its rows came from, so the picker
  // suggests `a-subset.gpkg` and not a name built from the panel's label.
  it('titles the dialog after the source file', async () => {
    const wrapper = await openViewer()
    await wrapper.find('.working-copy-download').trigger('click')
    await flushPromises()
    expect(dialogOf(wrapper).props('title')).toBe('a')
    wrapper.unmount()
  })

  // `downloadFormats: false` turns the feature off. The Files panel honoured
  // the switch and this entry point did not, so a deployment that said no kept
  // a working Download button here.
  it('offers nothing when a deployment turned the formats off', async () => {
    CONFIG.downloadFormats = false
    const wrapper = await openViewer()
    expect(wrapper.find('.working-copy-download').exists()).toBe(false)
    expect(wrapper.vm.canDownloadCopy).toBe(false)
    wrapper.unmount()
  })

  // The link used to be `v-if`'d on the live count, so panning over empty
  // ground took it off the page and reflowed the row under the pointer that
  // was reaching for it. It stays, disabled, with the reason in its tooltip.
  it('disables the link rather than removing it when the filters select nothing', async () => {
    const wrapper = await openViewer()
    wrapper.vm.query = {
      ...wrapper.vm.query,
      conditions: [{
        id: 'l1', kind: 'attribute', enabled: true, column: 'height',
        valueKind: 'number', op: OPERATORS.gt, value: '999999',
      }],
    }
    await flushPromises()
    expect(wrapper.vm.downloadRowCount).toBe(0)

    const link = wrapper.find('.working-copy-download')
    expect(link.exists()).toBe(true)
    expect(link.attributes('disabled')).toBeDefined()
    expect(link.attributes('title'))
      .toBe('Your filters select no rows, so there is nothing to write. Widen the area or the filters.')
    wrapper.unmount()
  })

  it('says what the link would do when it can be pressed', async () => {
    const wrapper = await openViewer()
    const link = wrapper.find('.working-copy-download')
    expect(link.attributes('disabled')).toBeUndefined()
    expect(link.attributes('title')).toBe('Write the rows this table holds to a file.')
    wrapper.unmount()
  })
})

describe('ParquetViewer opens one download at a time', () => {
  // `openDownload` imports two modules and then builds the remote plan, which
  // is several awaits. Two presses used to build two plans and race them.
  it('drops a second call while the first is still preparing', async () => {
    const wrapper = await openViewer()

    const first = wrapper.vm.openDownload()
    const second = wrapper.vm.openDownload()
    await Promise.all([first, second])
    await flushPromises()

    expect(datasetFromCopy).toHaveBeenCalledTimes(1)
    expect(wrapper.vm.downloadOpen).toBe(true)
    expect(wrapper.vm.downloadPreparing).toBe(false)
    wrapper.unmount()
  })
})

describe('ParquetViewer drops the download plan when the copy is replaced', () => {
  /**
   * The plan holds a memory dataset over the copy's LIVE arrays: `setCopy`
   * replaces the copy wholesale and leaves the plan pointing at arrays nothing
   * else holds, while `appendToWorkingCopy` grows those same arrays in place as
   * the memory engine reads them a batch at a time. A dialog left standing over
   * either says one row count over a file that holds another.
   */
  it('closes the dialog, clears the plan, and opens the update on the live area', async () => {
    const wrapper = await openViewer()
    // A live extent chip: whatever raised Update working copy, this is the
    // shape the reader is asking about, and the one the update has to open on.
    wrapper.vm.query = {
      ...wrapper.vm.query,
      conditions: [{ id: 'e1', kind: 'extent', enabled: true, column: 'geometry', bbox: [-20, -20, 20, 20] }],
    }
    await wrapper.vm.openDownload()
    await flushPromises()
    expect(wrapper.vm.downloadOpen).toBe(true)
    expect(wrapper.vm.downloadPlan).not.toBeNull()

    dialogOf(wrapper).vm.$emit('update-copy')
    await flushPromises()

    expect(wrapper.vm.downloadOpen).toBe(false)
    expect(wrapper.vm.downloadPlan).toBeNull()
    expect(wrapper.vm.downloadEcho).toBeNull()
    expect(wrapper.vm.downloadStreamPlan).toBeNull()
    // The update dialog, on the shape that blocked the download -- not on the
    // boundary of the copy being replaced, which would fetch the same copy
    // again and leave the block standing.
    expect(wrapper.vm.dialogOpen).toBe(true)
    expect(wrapper.vm.dialogPreferGeometry).toBe('extent')
    wrapper.unmount()
  })

  it('opens the update on a drawn area when that is what the chips name', async () => {
    const wrapper = await openViewer()
    const ring = [[-20, -20], [20, -20], [20, 20], [-20, 20], [-20, -20]]
    wrapper.vm.query = {
      ...wrapper.vm.query,
      conditions: [{ id: 'a1', kind: 'area', enabled: true, column: 'geometry', ring }],
    }
    await wrapper.vm.openDownload()
    await flushPromises()

    dialogOf(wrapper).vm.$emit('update-copy')
    await flushPromises()

    expect(wrapper.vm.dialogPreferGeometry).toBe('drawn')
    expect(wrapper.vm.dialogDrawnShape).toBeTruthy()
    wrapper.unmount()
  })
})

/**
 * The map moves itself, and the download must not move with it.
 *
 * A new working copy is a new query result, and the map fits itself to the
 * rows of one — with padding, so the view that follows an update is WIDER than
 * the copy that caused it. A live extent chip follows the camera, so it
 * followed the map out past the boundary of the copy that had just been
 * fetched to cover it, and the reader who pressed "Update working copy" was
 * met by the same block their update had just answered. Every press repeated
 * it, because every press refitted the map again.
 */
describe('ParquetViewer holds the download selection still while the map refits', () => {
  // The chip's own box, and the camera the chip follows. `settle` is what
  // MapView calls its subscribers with when the camera comes to rest.
  function mapStub(start) {
    const handlers = new Set()
    let bounds = start
    return {
      getBounds: () => bounds,
      onSettled(handler) {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
      awaitStyleFields: async () => {},
      settle(box) {
        bounds = box
        for (const handler of handlers) {handler(box)}
      },
    }
  }

  const extentChip = bbox => ({ id: 'e1', kind: 'extent', enabled: true, column: 'geometry', bbox })
  const subsetCopy = (wrapper, bbox) => wrapper.vm.setCopy({
    ...wrapper.vm.copy,
    definition: { geometry: { kind: 'extent', bbox }, filters: [] },
    provenance: { ...wrapper.vm.copy.provenance, scope: 'subset' },
  })

  it('leaves the chip where the reader left it while the dialog is open', async () => {
    const map = mapStub([-20, -20, 20, 20])
    const wrapper = await openViewer({ mapApi: map })
    subsetCopy(wrapper, [-20, -20, 20, 20])
    wrapper.vm.query = { ...wrapper.vm.query, conditions: [extentChip([-20, -20, 20, 20])] }
    await flushPromises()
    expect(wrapper.vm.downloadBlocked).toBeNull()

    await wrapper.vm.openDownload()
    await flushPromises()
    map.settle([-25, -25, 25, 25])
    await flushPromises()

    expect(wrapper.vm.liveExtentBbox).toEqual([-20, -20, 20, 20])
    expect(wrapper.vm.downloadBlocked).toBeNull()
    wrapper.unmount()
  })

  it('comes back from the update unblocked, however far the map moved meanwhile', async () => {
    const map = mapStub([-20, -20, 20, 20])
    const wrapper = await openViewer({ mapApi: map })
    // A copy narrower than the question the chips ask of it.
    subsetCopy(wrapper, [-1, -1, 2, 2])
    wrapper.vm.query = { ...wrapper.vm.query, conditions: [extentChip([-20, -20, 20, 20])] }
    await flushPromises()
    expect(wrapper.vm.downloadBlocked).toBe('partial')

    await wrapper.vm.openDownload()
    await flushPromises()
    // A camera still settling while the reader reads the dialog. The chip is
    // held, so the two part company here.
    map.settle([-10, -10, 10, 10])
    await flushPromises()

    dialogOf(wrapper).vm.$emit('update-copy')
    await flushPromises()
    // The update opens on the chip's own box, not on the camera's: a copy
    // fetched for the view cannot answer for the selection.
    expect(wrapper.vm.dialogPreferGeometry).toBe('extent')
    expect(wrapper.vm.dialogExtentBox).toEqual([-20, -20, 20, 20])

    const fetching = wrapper.vm.onDialogFetch({ mode: 'default', geometry: 'extent', filters: [] })
    // The refit lands while the copy is still reading, and again once it is in.
    map.settle([-25, -25, 25, 25])
    await fetching
    await flushPromises()
    map.settle([-30, -30, 30, 30])
    await flushPromises()

    expect(wrapper.vm.liveExtentBbox).toEqual([-20, -20, 20, 20])
    expect(wrapper.vm.copy.definition.geometry.bbox).toEqual([-20, -20, 20, 20])
    // The download the reader asked for, back on the same selection and with
    // nothing left to answer.
    expect(wrapper.vm.downloadOpen).toBe(true)
    expect(wrapper.vm.downloadBlocked).toBeNull()
    expect(dialogOf(wrapper).props('blocked')).toBeNull()
    expect(wrapper.vm.downloadPending).toBe(false)
    wrapper.unmount()
  })

  // Nothing is held still for a download that is not coming back: the chip
  // belongs to the camera again the moment the reader walks away from it.
  it('hands the chip back to the map when the reader closes the update instead', async () => {
    const map = mapStub([-20, -20, 20, 20])
    const wrapper = await openViewer({ mapApi: map })
    subsetCopy(wrapper, [-1, -1, 2, 2])
    wrapper.vm.query = { ...wrapper.vm.query, conditions: [extentChip([-20, -20, 20, 20])] }
    await flushPromises()

    await wrapper.vm.openDownload()
    await flushPromises()
    dialogOf(wrapper).vm.$emit('update-copy')
    await flushPromises()
    expect(wrapper.vm.downloadPending).toBe(true)

    wrapper.vm.dialogOpen = false
    await flushPromises()

    expect(wrapper.vm.downloadPending).toBe(false)
    map.settle([-25, -25, 25, 25])
    await flushPromises()
    expect(wrapper.vm.liveExtentBbox).toEqual([-25, -25, 25, 25])
    wrapper.unmount()
  })

  // A closed dialog is the reader done with the selection, so the chip catches
  // up with wherever the map went while they were deciding.
  it('catches the chip up with the map once the dialog closes', async () => {
    const map = mapStub([-20, -20, 20, 20])
    const wrapper = await openViewer({ mapApi: map })
    subsetCopy(wrapper, [-20, -20, 20, 20])
    wrapper.vm.query = { ...wrapper.vm.query, conditions: [extentChip([-20, -20, 20, 20])] }
    await flushPromises()
    await wrapper.vm.openDownload()
    await flushPromises()
    map.settle([-25, -25, 25, 25])
    await flushPromises()

    wrapper.vm.downloadOpen = false
    await flushPromises()

    expect(wrapper.vm.liveExtentBbox).toEqual([-25, -25, 25, 25])
    wrapper.unmount()
  })
})

describe('ParquetViewer tells the dialog which filters each run applies', () => {
  // A copy download answers the copy's own definition AND the live chips over
  // it. A streamed read bypasses the copy, owes its definition nothing, and
  // `buildRemotePlan` compiles the live chips alone -- so one list over both
  // would name a filter the streamed file does not hold to.
  it('separates the copy\'s own filters from the live ones', async () => {
    const wrapper = await openViewer()
    wrapper.vm.setCopy({
      ...wrapper.vm.copy,
      definition: {
        geometry: null,
        filters: [{
          id: 'd1', kind: 'attribute', enabled: true, column: 'name',
          valueKind: 'text', op: OPERATORS.eq, value: 'one',
        }],
      },
    })
    wrapper.vm.query = {
      ...wrapper.vm.query,
      conditions: [{
        id: 'l1', kind: 'attribute', enabled: true, column: 'height',
        valueKind: 'number', op: OPERATORS.gt, value: '2',
      }],
    }
    await wrapper.vm.$nextTick()

    expect(wrapper.vm.downloadFilterLabels).toEqual(['name is one', 'height is greater than 2'])
    expect(wrapper.vm.downloadStreamFilterLabels).toEqual(['height is greater than 2'])

    await wrapper.vm.openDownload()
    await flushPromises()
    expect(dialogOf(wrapper).props('filterLabels')).toEqual(['name is one', 'height is greater than 2'])
    expect(dialogOf(wrapper).props('streamFilterLabels')).toEqual(['height is greater than 2'])
    wrapper.unmount()
  })

  /**
   * The area leads the list, and it is named.
   *
   * What a download is bounded by is the one thing the dialog could not say: a
   * reader who has just watched the map refit itself has no way of telling
   * whether the file is the area they chose or the view they are looking at.
   * One line per kind — the copy's own boundary and the chip over it are two
   * conditions and one question.
   */
  it('names the spatial selection, once, ahead of the attribute filters', async () => {
    const wrapper = await openViewer()
    wrapper.vm.setCopy({
      ...wrapper.vm.copy,
      definition: { geometry: { kind: 'extent', bbox: [-20, -20, 20, 20] }, filters: [] },
      provenance: { ...wrapper.vm.copy.provenance, scope: 'subset' },
    })
    wrapper.vm.query = {
      ...wrapper.vm.query,
      conditions: [
        { id: 'e1', kind: 'extent', enabled: true, column: 'geometry', bbox: [-20, -20, 20, 20] },
        {
          id: 'l1', kind: 'attribute', enabled: true, column: 'height',
          valueKind: 'number', op: OPERATORS.gt, value: '2',
        },
      ],
    }
    await wrapper.vm.$nextTick()

    expect(wrapper.vm.downloadFilterLabels).toEqual([
      'Inside the map extent you captured', 'height is greater than 2',
    ])
    expect(wrapper.vm.downloadAreaFiltered).toBe(true)
    wrapper.unmount()
  })

  it('names a drawn area as an area', async () => {
    const wrapper = await openViewer()
    const ring = [[-20, -20], [20, -20], [20, 20], [-20, 20], [-20, -20]]
    wrapper.vm.query = {
      ...wrapper.vm.query,
      conditions: [{ id: 'a1', kind: 'area', enabled: true, column: 'geometry', ring }],
    }
    await wrapper.vm.$nextTick()

    expect(wrapper.vm.downloadFilterLabels).toEqual(['Inside the area you selected'])
    wrapper.unmount()
  })
})

describe('ParquetViewer hands the dialog the rows the table shows', () => {
  it('uses the whole copy when no chip narrows it, and the view when one does', async () => {
    const wrapper = await openViewer()
    await wrapper.vm.openDownload()
    await flushPromises()
    expect(datasetFromCopy).toHaveBeenCalled()
    expect(datasetFromCopyView).not.toHaveBeenCalled()

    wrapper.vm.query = {
      ...wrapper.vm.query,
      conditions: [{
        id: 'l1', kind: 'attribute', enabled: true, column: 'height',
        valueKind: 'number', op: OPERATORS.gt, value: '2',
      }],
    }
    await flushPromises()
    await wrapper.vm.openDownload()
    await flushPromises()
    expect(datasetFromCopyView).toHaveBeenCalled()

    // The echo is the remote request, never the memory dataset: its rows are
    // the host's live arrays and `JSON.stringify` of them would write them all.
    expect(describeDataset).toHaveBeenCalled()
    expect(dialogOf(wrapper).props('echo').dataset.source.kind).toBe('parquet')
    wrapper.unmount()
  })
})

// Rows inside the Flevoland box the tests below filter by, so the live view
// still holds something to download: an empty view disables the button, and
// `openDownload` would return before the dialog was ever mounted.
//
// Two sets, because a copy holds its rows in the FILE's coordinates and
// reprojects them to lon/lat as it reads them: RD New eastings and northings
// for the projected source (165000/495000 is 5.53E 52.44N), degrees for the
// lon/lat one. Row geometry in the wrong units lands the copy in the North Sea
// and empties the view, which is how this fixture was first written.
const dutchRows = [
  { id: 1, name: 'one', height: 1, geometry: point(5.5, 52.5) },
  { id: 2, name: 'two', height: 5, geometry: point(5.6, 52.55) },
]
const rdRows = [
  { id: 1, name: 'one', height: 1, geometry: point(165000, 495000) },
  { id: 2, name: 'two', height: 5, geometry: point(175000, 505000) },
]
const FLEVOLAND_CHIP = {
  id: 'a1', kind: 'extent', enabled: true, column: 'geometry', bbox: [5.4, 52.4, 5.8, 52.6],
}

describe('ParquetViewer keeps a projected source out of the remote path', () => {
  // The reader draws in lon/lat and the file holds metres, and nothing on the
  // remote path transforms either one. So the request the echo carries states
  // the area in the file's own CRS -- the same reprojected shape the statement
  // under the table already uses -- and both the descriptor and the area
  // document say which CRS those numbers are in.
  it('echoes the area in the data CRS and names the CRS', async () => {
    loadParquetMetadata.mockImplementation(async () => ({ ...metadataOf(), crs: 'EPSG:28992' }))
    readWorkingSet.mockImplementation(async () => readOf({ list: rdRows }))
    const wrapper = await openViewer()
    wrapper.vm.query = {
      ...wrapper.vm.query,
      conditions: [{ ...FLEVOLAND_CHIP }],
    }
    await flushPromises()
    await wrapper.vm.openDownload()
    await flushPromises()

    const echo = dialogOf(wrapper).props('echo')
    expect(echo.dataset.table.crs).toBe('EPSG:28992')
    expect(echo.area.properties['area:crs']).toBe('EPSG:28992')
    // Flevoland in RD New metres, not the degrees the chip holds.
    expect(echo.area.bbox[0]).toBeCloseTo(155837.37, 0)
    expect(echo.area.bbox[1]).toBeCloseTo(490127.16, 0)
    wrapper.unmount()
  })

  // A streamed read of a projected file cannot be written honestly in any
  // format the library has, so it is refused with a reason rather than offered
  // with a caveat. The reader is left with Update working copy, which
  // reprojects the rows as it reads them.
  it('offers no streamed read, and says why', async () => {
    loadParquetMetadata.mockImplementation(async () => ({ ...metadataOf(), crs: 'EPSG:28992' }))
    readWorkingSet.mockImplementation(async () => readOf({ list: rdRows }))
    const wrapper = await openViewer()
    wrapper.vm.setCopy({
      ...wrapper.vm.copy,
      provenance: { ...(wrapper.vm.copy.provenance ?? {}), complete: false },
    })
    wrapper.vm.query = {
      ...wrapper.vm.query,
      conditions: [{ ...FLEVOLAND_CHIP }],
    }
    await flushPromises()
    await wrapper.vm.openDownload()
    await flushPromises()

    expect(dialogOf(wrapper).props('blocked')).toBe('incomplete')
    expect(dialogOf(wrapper).props('streamPlan')).toBeNull()
    expect(dialogOf(wrapper).props('streamRefusal')).toBe('crsStream')
    wrapper.unmount()
  })

  // A lon/lat source is untouched by any of this: the area stays in degrees,
  // the descriptor keeps the CRS the library gave it, and the streamed read is
  // still on offer.
  it('leaves a lon/lat source on the streamed path', async () => {
    readWorkingSet.mockImplementation(async () => readOf({ list: dutchRows }))
    const wrapper = await openViewer()
    wrapper.vm.setCopy({
      ...wrapper.vm.copy,
      provenance: { ...(wrapper.vm.copy.provenance ?? {}), complete: false },
    })
    wrapper.vm.query = {
      ...wrapper.vm.query,
      conditions: [{ ...FLEVOLAND_CHIP }],
    }
    await flushPromises()
    await wrapper.vm.openDownload()
    await flushPromises()

    expect(dialogOf(wrapper).props('streamRefusal')).toBeNull()
    expect(dialogOf(wrapper).props('streamPlan')).not.toBeNull()
    expect(dialogOf(wrapper).props('echo').dataset.table.crs).toBe('OGC:CRS84')
    expect(dialogOf(wrapper).props('echo').area.bbox).toEqual([5.4, 52.4, 5.8, 52.6])
    wrapper.unmount()
  })
})
