// The Files panel's "other formats" offer: whether it appears at all, which
// of its two shapes it takes, and which file it would actually convert.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { createStore } from 'vuex'

import FileFormats from '../../src/components/panel/FileFormats.vue'
import CONFIG from '../../src/merged-config.js'
import en from '../../src/locales/en/texts.json'
import { describeDataset } from '../../src/utils/download/descriptor.js'
import { reprojectedWholeFile } from '../../src/utils/download/reproject.js'

// The authoritative derivation is `@cngeo/extract-core`'s, behind a dynamic
// import. The panel's own job is which asset it hands over, so that is what
// the fake descriptor echoes back.
vi.mock('../../src/utils/download/descriptor.js', () => ({
  describeDataset: vi.fn((data, { assetKey } = {}) => ({
    supported: true,
    descriptor: { source: { kind: 'parquet', url: `https://data.test/${assetKey}.parquet` } },
  })),
}))

// The reprojecting read is the network, and downloadReproject.spec.js already
// drives the real one over a real proj4 transform. What this spec is about is
// which route the panel takes and what it then tells the dialog.
vi.mock('../../src/utils/download/reproject.js', () => ({
  reprojectedWholeFile: vi.fn(async () => ({
    dataset: { source: { kind: 'memory' } }, rows: 42, crs: 'EPSG:2169',
  })),
  REPROJECT_INCOMPLETE: 'tooLarge',
  REPROJECT_UNRESOLVED: 'unresolved',
  REPROJECT_FAILED: 'readFailed',
}))

const KEYS = ['downloadFormats', 'downloadSmallBytes', 'downloadSmallPolygonBytes']
const held = Object.fromEntries(KEYS.map(key => [key, CONFIG[key]]))

const assetOf = (key, overrides = {}) => ({
  href: `https://data.test/${key}.parquet`,
  type: 'application/vnd.apache.parquet',
  roles: ['data'],
  'file:size': 1048576,
  getKey: () => key,
  ...overrides,
})

const dialogStub = {
  name: 'DownloadDialog',
  props: [
    'modelValue', 'scope', 'explain', 'title', 'plan', 'rowCount', 'schema', 'preferFormat',
    'echo', 'sourceCrs', 'crsReason', 'reprojectedFrom',
  ],
  template: '<div class="dialog-stub" />',
}

const panel = (asset, data = { title: 'Places' }) => mount(FileFormats, {
  props: { asset },
  global: {
    plugins: [
      createI18n({ legacy: true, locale: 'en', messages: { en } }),
      createStore({ state: { data } }),
    ],
    stubs: { DownloadDialog: dialogStub },
  },
})

beforeEach(() => {
  describeDataset.mockClear()
  reprojectedWholeFile.mockClear()
})

afterEach(() => {
  for (const key of KEYS) {CONFIG[key] = held[key]}
})

describe('FileFormats honours downloadFormats', () => {
  // The switch that turns the whole feature off. docs/options.md promises the
  // reader is then left with the plain download of the published file.
  it('offers nothing at all when a deployment set it to false', () => {
    CONFIG.downloadFormats = false
    expect(panel(assetOf('a')).find('.file-formats').exists()).toBe(false)
  })

  it('offers the two format buttons for a small file by default', () => {
    const wrapper = panel(assetOf('a'))
    expect(wrapper.findAll('button').map(button => button.text()))
      .toEqual(['GeoJSON', 'GeoPackage', 'More formats…'])
  })
})

describe('FileFormats validates the size thresholds it is configured with', () => {
  // `downloadSmallBytes: 0` would otherwise make every file large, which puts
  // every dataset behind explain mode and offers no format at all up front.
  it.each([0, -1, 'lots'])('ignores %p and keeps the default threshold', (value) => {
    CONFIG.downloadSmallBytes = value
    expect(panel(assetOf('a')).findAll('button').map(button => button.text()))
      .toEqual(['GeoJSON', 'GeoPackage', 'More formats…'])
  })

  it('still calls a file over a real threshold large', () => {
    CONFIG.downloadSmallBytes = 1024
    expect(panel(assetOf('a')).findAll('button').map(button => button.text()))
      .toEqual(['Other formats…'])
  })
})

describe('FileFormats names the asset the reader is looking at', () => {
  // `asset` is a prop, and FileRow hands over whichever alternate is current.
  // `open()` keeps a plan it has already built, so without this the reader
  // switches distribution, presses GeoPackage, and downloads the first one.
  it('rebuilds the plan when the asset changes under it', async () => {
    const wrapper = panel(assetOf('first'))
    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()
    expect(wrapper.vm.plan.dataset.source.url).toBe('https://data.test/first.parquet')

    await wrapper.setProps({ asset: assetOf('second') })
    expect(wrapper.vm.plan).toBeNull()
    expect(wrapper.vm.echo).toBeNull()

    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()
    expect(wrapper.vm.plan.dataset.source.url).toBe('https://data.test/second.parquet')
    expect(wrapper.vm.echo.dataset.source.url).toBe('https://data.test/second.parquet')
  })

  it('names the reprojected dataset when the asset changes under it', async () => {
    const projected = { title: 'Places', 'proj:code': 'EPSG:2169' }
    const wrapper = panel(assetOf('first'), projected)
    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()
    expect(wrapper.vm.plan.dataset.source.kind).toBe('memory')

    await wrapper.setProps({ asset: assetOf('second') })
    // Everything the last read settled goes with the plan it settled for.
    expect(wrapper.vm.reprojectedFrom).toBeNull()
    expect(wrapper.vm.copyRows).toBeNull()
  })

  it('builds the plan once for one asset, however often it is opened', async () => {
    const wrapper = panel(assetOf('first'))
    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()
    await wrapper.findAll('button')[1].trigger('click')
    await flushPromises()

    expect(describeDataset).toHaveBeenCalledTimes(1)
  })
})

// A file whose coordinates are not lon/lat used to be refused every converted
// format, because the streamed read the library drives neither reprojects nor
// carries the source's CRS. The rows are read through the reprojecting reader
// instead, and then there is nothing to refuse.
describe('FileFormats reprojects a projected file rather than refuse it', () => {
  const projected = { title: 'Places', 'proj:code': 'EPSG:2169' }
  const dialogOf = wrapper => wrapper.findComponent({ name: 'DownloadDialog' })

  it('downloads from the reprojected rows, and says where they came from', async () => {
    const wrapper = panel(assetOf('a'), projected)
    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()

    expect(reprojectedWholeFile).toHaveBeenCalledTimes(1)
    expect(wrapper.vm.plan.dataset.source.kind).toBe('memory')
    const dialog = dialogOf(wrapper)
    // The rows the dialog refuses formats over are the OUTPUT's, and those are
    // lon/lat now. The file's own projection is only what the note names.
    expect(dialog.props('sourceCrs')).toBeNull()
    expect(dialog.props('reprojectedFrom')).toBe('EPSG:2169')
    expect(dialog.props('crsReason')).toBeNull()
    // Counted by the read, not declared by the collection.
    expect(dialog.props('rowCount')).toBe(42)
  })

  // A lon/lat file needs no read of its own: the streamed descriptor writes it
  // honestly as it goes, which is cheaper by the whole size of the file.
  it('reads nothing extra for a file already in lon/lat', async () => {
    const wrapper = panel(assetOf('a'))
    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()

    expect(reprojectedWholeFile).not.toHaveBeenCalled()
    expect(wrapper.vm.plan.dataset.source.url).toBe('https://data.test/a.parquet')
    expect(dialogOf(wrapper).props('reprojectedFrom')).toBeNull()
  })

  // A read that could not hold the whole file leaves the streamed descriptor
  // standing, and the dialog refuses with the reason the read gave.
  it('falls back to the refusal when the file will not fit', async () => {
    reprojectedWholeFile.mockResolvedValueOnce({ reason: 'tooLarge', crs: 'EPSG:2169' })
    const wrapper = panel(assetOf('a'), projected)
    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()

    expect(wrapper.vm.plan.dataset.source.url).toBe('https://data.test/a.parquet')
    const dialog = dialogOf(wrapper)
    expect(dialog.props('sourceCrs')).toBe('EPSG:2169')
    expect(dialog.props('crsReason')).toBe('tooLarge')
    expect(dialog.props('reprojectedFrom')).toBeNull()
  })

  // A read that failed is not a dataset this app cannot download. The offer
  // survives it, and the banner says the read is what went wrong.
  it('keeps the offer alive when the read itself fails', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    reprojectedWholeFile.mockRejectedValueOnce(new Error('network'))
    const wrapper = panel(assetOf('a'), projected)
    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()

    expect(wrapper.vm.error).toBeNull()
    expect(wrapper.vm.dialogOpen).toBe(true)
    expect(dialogOf(wrapper).props('crsReason')).toBe('readFailed')
    quiet.mockRestore()
  })

  // A file the size gate called large is behind explain mode, which offers no
  // format to reproject for: the published GeoParquet is the dataset.
  it('reads nothing for a file the size gate called large', async () => {
    CONFIG.downloadSmallBytes = 1024
    const wrapper = panel(assetOf('a'), projected)
    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()

    expect(reprojectedWholeFile).not.toHaveBeenCalled()
    expect(wrapper.vm.plan.dataset.source.url).toBe('https://data.test/a.parquet')
  })
})

describe('FileFormats answers one press at a time', () => {
  // The read the guard is about: a whole-file reprojecting read, parked so the
  // test can press again while it is still in flight.
  const parked = () => {
    let release
    reprojectedWholeFile.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ dataset: { source: { kind: 'memory' } }, rows: 42, crs: 'EPSG:2169' })
    }))
    return () => release()
  }
  const projected = { title: 'Places', 'proj:code': 'EPSG:2169' }
  const dialogOf = wrapper => wrapper.findComponent({ name: 'DownloadDialog' })

  // `buildPlan` is several awaits long and, for a projected file, a whole-file
  // read. Two presses used to start two of those and race them to set `plan`.
  // Called directly rather than through the button, because the button is
  // disabled by then and the guard behind it is what is under test.
  it('drops a second call while the first is still building the plan', async () => {
    const release = parked()
    const wrapper = panel(assetOf('a'), projected)

    const first = wrapper.vm.open('geojson')
    await flushPromises()
    await wrapper.vm.open('gpkg')
    release()
    await first
    await flushPromises()

    expect(reprojectedWholeFile).toHaveBeenCalledTimes(1)
    // The second call is dropped, not queued: the format the first asked for
    // is the one the dialog opens on.
    expect(dialogOf(wrapper).props('preferFormat')).toBe('geojson')
  })

  // The only feedback there is on a cold cache, where the engine and the
  // descriptor are both a fetch away.
  it('disables every button while it is working', async () => {
    const release = parked()
    const wrapper = panel(assetOf('a'), projected)

    const first = wrapper.vm.open('geojson')
    await flushPromises()
    expect(wrapper.findAll('button').every(button => button.attributes('disabled') !== undefined))
      .toBe(true)

    release()
    await first
    await flushPromises()

    expect(wrapper.findAll('button').some(button => button.attributes('disabled') !== undefined))
      .toBe(false)
  })
})
