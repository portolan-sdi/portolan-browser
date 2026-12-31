import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'

import DownloadDialog from '../../src/components/DownloadDialog.vue'
import en from '../../src/locales/en/texts.json'
import { SCOPE_COPY, SCOPE_STREAM, SCOPE_WHOLE } from '../../src/utils/download/scope.js'
import { canStreamToDisk, createSink, loadDownloadEngine } from '../../src/utils/download/engine.js'
import CONFIG from '../../src/merged-config.js'
import { areaFromConditions, filterFromConditions } from '../../src/utils/download/filter.js'
import { CONDITION_AREA, CONDITION_ATTRIBUTE, OPERATORS } from '../../src/utils/queryBuilder.js'
import { toAreaDocument } from '@cngeo/spec'

// The real engine is `@cngeo/extract-core` behind two layers of dynamic
// import, which this spec never wants to load. `loadDownloadEngine` is the
// one seam the component reaches it through, so this is the one module
// mocked; `../utils/download/scope.js` (formatRefusal and the SCOPE_*
// constants) stays real, because the picker's own refusal logic is part of
// what these tests check.
vi.mock('../../src/utils/download/engine.js', () => ({
  loadDownloadEngine: vi.fn(),
  canStreamToDisk: vi.fn(() => true),
  createSink: vi.fn(() => Promise.resolve({ kind: 'blob' })),
  saveBlob: vi.fn(),
  downloadCeiling: vi.fn(() => ({})),
  ensureParquetWriter: vi.fn(() => Promise.resolve()),
  PARQUET_OUTPUT_FORMATS: ['geoparquet'],
}))

// Three formats a real deployment offers side by side: two that need
// nothing (and stream), and one buffering writer that still needs its wasm
// fetched. `parquet-raw` rides along so every test proves it never surfaces.
const geojsonEntry = (overrides = {}) => ({
  id: 'geojson', label: 'GeoJSON', extension: 'geojson', streaming: true, loadState: 'loaded', ...overrides,
})
const geoparquetEntry = (overrides = {}) => ({
  id: 'geoparquet', label: 'GeoParquet', extension: 'geoparquet', streaming: true, loadState: 'loaded', ...overrides,
})
const gpkgEntry = (overrides = {}) => ({
  id: 'gpkg',
  label: 'GeoPackage',
  extension: 'gpkg',
  streaming: false,
  loadState: 'idle',
  approxBytes: { estimate: 348000 },
  ...overrides,
})
const rawEntry = (overrides = {}) => ({
  id: 'parquet-raw', label: 'Raw', extension: 'parquet', streaming: true, loadState: 'loaded', ...overrides,
})

const defaultFormats = () => [geojsonEntry(), geoparquetEntry(), gpkgEntry(), rawEntry()]

const planOf = (overrides = {}) => ({ dataset: {}, area: null, filter: {}, ...overrides })

/**
 * The fake `{ core, formats }` `loadDownloadEngine` resolves.
 *
 * `core` carries only what the component actually touches, deliberately:
 * there is no `estimate()` on it, so a component that called the real
 * engine's estimate path instead of a plugin's own `estimateBytes` would
 * fail these tests with a TypeError rather than silently pass.
 */
function makeApi({ formats: formatList = defaultFormats(), buffering = ['gpkg'], download = vi.fn(() => makeHandle()) } = {}) {
  const unsubscribe = vi.fn()
  const onFormatState = vi.fn(() => unsubscribe)
  const core = {
    onFormatState,
    RAW_FORMAT_ID: 'parquet-raw',
    boundedExact: n => ({ min: n, max: n, estimate: n, exact: true }),
    download,
    CngError: Error,
  }
  const listFormats = vi.fn(() => formatList)
  const pluginWeight = vi.fn(entry => entry.approxBytes?.estimate ?? entry.approxBytes?.max ?? null)
  const bufferingFormats = vi.fn(() => buffering)
  return { core, formats: { listFormats, pluginWeight, bufferingFormats }, unsubscribe }
}

/**
 * A `DownloadHandle` a test can drive.
 *
 * The real one is a state machine with a `result` *slot*: a ceiling breach
 * rejects the promise the run owned and `acceptCeiling()` installs a fresh one.
 * Both deferreds are exposed here, because the dialog's behaviour around that
 * handoff — staying blocked on a rejection, not restarting its own clock — is
 * exactly what a replaced promise is for.
 */
function makeHandle({ state = 'planning' } = {}) {
  const listeners = {}
  const first = deferred()
  const continued = deferred()
  const handle = {
    state,
    on(event, fn) {
      ;(listeners[event] ||= []).push(fn)
      return () => {}
    },
    emit(event, payload) {
      for (const fn of listeners[event] ?? []) {fn(payload)}
    },
    // The engine's own guards: `pause()` does nothing unless it is running.
    pause: vi.fn(() => {
      if (handle.state !== 'running') {return}
      handle.state = 'paused'
      handle.emit('state', { state: 'paused' })
    }),
    resume: vi.fn(() => {
      if (handle.state !== 'paused') {return}
      handle.state = 'running'
      handle.emit('state', { state: 'running' })
    }),
    cancel: vi.fn(),
    acceptCeiling: vi.fn(() => continued.promise),
    get result() {
      return first.promise
    },
    // What the engine does when the read actually begins.
    begin() {
      handle.state = 'running'
      handle.emit('state', { state: 'running' })
    },
    // What it does at the ceiling: it goes blocked AND rejects the live promise.
    breach(estimate) {
      handle.state = 'blocked'
      handle.emit('ceiling', { estimate })
      first.reject(Object.assign(new Error('too big'), { code: 'CEILING_EXCEEDED' }))
    },
    first,
    continued,
  }
  return handle
}

function deferred() {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  // An unhandled rejection before the dialog awaits it would fail the run.
  promise.catch(() => {})
  return { promise, resolve, reject }
}

// A dialog with a run already started on a handle the test owns.
async function startRun(props = {}, { handleState = 'planning' } = {}) {
  const handle = makeHandle({ state: handleState })
  const api = makeApi({ download: vi.fn(() => handle) })
  const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5, ...props }, { api })
  await buttonNamed(wrapper, 'Download').trigger('click')
  await flushPromises()
  return { wrapper, handle, api }
}

async function mountDialog(props = {}, { api = makeApi() } = {}) {
  loadDownloadEngine.mockResolvedValue(api)
  const wrapper = mount(DownloadDialog, {
    props: { modelValue: true, scope: SCOPE_WHOLE, ...props },
    global: {
      plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })],
      stubs: {
        BModal: { template: '<div><slot /><slot name="footer" /></div>' },
        BButton: { template: '<button><slot /></button>' },
        CopyButton: true,
      },
    },
  })
  await flushPromises()
  return { wrapper, api }
}

const buttonNamed = (wrapper, text) => wrapper.findAll('button').find(button => button.text() === text)

describe('DownloadDialog states the scope in one sentence', () => {
  it('says the whole-file sentence with its row count for scope whole', async () => {
    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 })
    expect(wrapper.find('.download-scope').text()).toBe('This file, whole: 5 rows.')
  })

  // A copy narrower than the table it was fetched from reads differently
  // from a copy that is the whole of what the table shows.
  it('uses the copyFiltered sentence when the copy is narrower than the table', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_COPY, plan: planOf(), rowCount: 10, totalRows: 40,
    })
    expect(wrapper.find('.download-scope').text())
      .toBe('10 of the 40 rows the table holds, as the filters below describe them.')
  })

  // The streamed read answers from the source file, not from a row count
  // the browser has in hand, so the sentence never states one.
  it('uses the stream sentence and states no row count', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_STREAM, plan: planOf(), streamPlan: planOf(), rowCount: 999,
    })
    const text = wrapper.find('.download-scope').text()
    expect(text).toBe(
      'Every feature of the source file that your area and filters select. '
      + 'The file is read again as it is written, so this can take a while.',
    )
    expect(text).not.toContain('999')
  })
})

describe('DownloadDialog gates a copy that cannot honestly answer', () => {
  it('warns, disables Download, and emits update-copy from its own button', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_COPY, plan: planOf(), rowCount: 5, blocked: 'incomplete',
    })

    expect(wrapper.find('.alert-warning').text()).toContain(
      'The working copy stopped before it held every row of its own definition, so this '
      + 'download would be missing rows without saying which.',
    )
    expect(buttonNamed(wrapper, 'Download').attributes('disabled')).toBeDefined()

    // One action, not two: the reader asked for a file, so the copy is fetched
    // and the download goes on from the same selection.
    await buttonNamed(wrapper, 'Update the working copy and download').trigger('click')
    expect(wrapper.emitted('update-copy')).toHaveLength(1)
    expect(wrapper.text()).toContain('This dialog then comes back with that same selection')
  })

  it('offers no source choice at all when the host has no streamed read to offer', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_COPY, plan: planOf(), rowCount: 5, blocked: 'incomplete', streamPlan: null,
    })
    expect(wrapper.find('.download-source').exists()).toBe(false)
  })
})

describe('DownloadDialog lets the reader escape a blocked copy onto a streamed read', () => {
  it('clears the block, switches the sentence, and narrows the picker', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_COPY,
      plan: planOf(),
      streamPlan: planOf(),
      rowCount: 5,
      totalRows: 5,
      blocked: 'incomplete',
    })
    expect(wrapper.find('.alert-warning').exists()).toBe(true)

    await wrapper.find('#download-source-stream').trigger('change')
    await flushPromises()

    expect(wrapper.find('.alert-warning').exists()).toBe(false)
    expect(wrapper.find('.download-scope').text()).toBe(
      'Every feature of the source file that your area and filters select. '
      + 'The file is read again as it is written, so this can take a while.',
    )

    // gpkg buffers its whole output, so a streamed read refuses it; geojson
    // and geoparquet stream and stay offerable.
    expect(wrapper.find('#download-format-gpkg').attributes('disabled')).toBeDefined()
    expect(wrapper.find('label[for="download-format-gpkg"]').text()).toContain(
      'This writer holds the whole file in memory, so it is offered for the rows the table '
      + 'holds rather than for a streamed read. GeoParquet and GeoJSON stream.',
    )
    expect(wrapper.find('#download-format-geojson').attributes('disabled')).toBeUndefined()
    expect(wrapper.find('#download-format-geoparquet').attributes('disabled')).toBeUndefined()
  })
})

describe('DownloadDialog refuses every format over a source that is not lon/lat', () => {
  // A streamed read never reprojects and never carries the source's CRS, so a
  // converted file would hold eastings and northings under a WGS84 label. There
  // is no format that escapes it, which is why the explanation is said once
  // above the picker rather than seven times inside it.
  it('says why once, and disables every writer', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5, sourceCrs: 'EPSG:28992',
    })
    expect(wrapper.find('.alert-warning').text()).toBe(
      'This file is in EPSG:28992, and nothing written here can say so. '
      + 'Download the published file as it is.',
    )
    for (const id of ['geojson', 'geoparquet', 'gpkg']) {
      expect(wrapper.find(`#download-format-${id}`).attributes('disabled')).toBeDefined()
    }
    // Nothing is offerable, so there is nothing to start.
    expect(wrapper.vm.chosen).toBeNull()
    expect(buttonNamed(wrapper, 'Download').attributes('disabled')).toBeDefined()
  })

  // Seven writers refused for one reason is one sentence, not seven. The
  // earlier wording repeated a near-identical refusal under every radio, which
  // is most of a dialog spent saying the same thing.
  it('says nothing under each individual writer', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5, sourceCrs: 'EPSG:28992',
    })
    for (const id of ['geojson', 'geoparquet', 'gpkg']) {
      expect(wrapper.find(`label[for="download-format-${id}"]`).text())
        .not.toContain('EPSG:28992')
    }
  })

  // The reason the host knows is the reason the reader reads. A file the
  // reprojecting read could not hold whole is refused for its size, not for the
  // projection on its own.
  it('names the reason the host gives', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_WHOLE,
      plan: planOf(),
      rowCount: 5,
      sourceCrs: 'EPSG:28992',
      crsReason: 'tooLarge',
    })
    expect(wrapper.find('.alert-warning').text()).toContain('too large to reproject in your browser')
  })

  // A reason this version has no sentence for must still read as a sentence.
  it('falls back to the plain refusal for a reason it does not know', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5, sourceCrs: 'EPSG:28992', crsReason: 'whatever',
    })
    expect(wrapper.find('.alert-warning').text()).toContain('nothing written here can say so')
  })

  // The rows reached lon/lat on the way in, so every format is honestly on
  // offer and the only thing left to say is what happened to get there.
  it('offers every format over rows it reprojected, and says so once', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5, reprojectedFrom: 'EPSG:2169',
    })
    expect(wrapper.find('.alert-warning').exists()).toBe(false)
    expect(wrapper.text()).toContain('Reprojected to WGS84 lon/lat from EPSG:2169 as the file is read.')
    expect(wrapper.find('#download-format-geojson').attributes('disabled')).toBeUndefined()
    expect(wrapper.find('#download-format-gpkg').attributes('disabled')).toBeUndefined()
  })

  // The SQL echo reads the published file and transforms nothing, so over a
  // reprojected download it answers in a different coordinate system from the
  // saved file. The note has to say so, or the recipe silently disagrees with
  // the result it claims to reproduce.
  it('warns beside the SQL that the statement keeps the original projection', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_WHOLE,
      plan: planOf(),
      rowCount: 5,
      reprojectedFrom: 'EPSG:2169',
      echo: {
        dataset: {
          source: { kind: 'parquet', url: 'https://data.test/a.parquet' },
          table: { geometryColumn: 'geometry', bbox: { kind: 'none' } },
        },
        area: null,
        filter: null,
      },
    })
    await buttonNamed(wrapper, 'Show this as code').trigger('click')
    expect(wrapper.text()).toContain(
      "It also keeps the file's own coordinate system, EPSG:2169",
    )
  })

  // A buffering writer over a streamed read is refused for its size whatever
  // the coordinates are. Telling the reader about a projection there would send
  // them to fix the wrong thing.
  it('keeps the size refusal ahead of the CRS one', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_STREAM, plan: planOf(), streamPlan: planOf(), sourceCrs: 'EPSG:28992',
    })
    expect(wrapper.find('label[for="download-format-gpkg"]').text()).toContain(
      'This writer holds the whole file in memory',
    )
  })

  // A working copy's rows are reprojected on the way in, so a memory dataset
  // writes lon/lat whatever its source file holds. The host passes no CRS for
  // one of those, and nothing here may invent one.
  it('refuses nothing when the host states no CRS', async () => {
    const { wrapper } = await mountDialog({ scope: SCOPE_COPY, plan: planOf(), rowCount: 5 })
    expect(wrapper.find('.alert-warning').exists()).toBe(false)
    expect(wrapper.find('#download-format-geojson').attributes('disabled')).toBeUndefined()
  })

  // Explain mode offers no formats to refuse and already points at the
  // published GeoParquet, which is the one file of a projected dataset that is
  // right by definition.
  it('says nothing in explain mode', async () => {
    const { wrapper } = await mountDialog({ explain: true, sourceCrs: 'EPSG:28992' })
    expect(wrapper.text()).not.toContain('not lon/lat')
  })
})

// The source-file path offers fewer formats than the copy does, and a reader
// who finds that out by taking a door that only opens one way has been told
// nothing before they committed. So both sources are one control, both are
// counted, and both are reversible.
describe('DownloadDialog puts both sources in the same dialog', () => {
  const bothSources = (overrides = {}) => ({
    scope: SCOPE_COPY,
    plan: planOf(),
    streamPlan: planOf(),
    rowCount: 5,
    blocked: 'partial',
    ...overrides,
  })

  it('counts the formats each source can write, before either is chosen', async () => {
    const { wrapper } = await mountDialog(bothSources())

    // Three formats on offer; the buffering one cannot be written as the rows
    // arrive, so the source file has two of them.
    expect(wrapper.find('label[for="download-source-copy"]').text()).toContain('3 of 3 formats')
    expect(wrapper.find('label[for="download-source-stream"]').text()).toContain('2 of 3 formats')
    expect(wrapper.find('#download-source-copy').element.checked).toBe(true)
  })

  it('narrows the picker on the way to the source file and restores it on the way back', async () => {
    const { wrapper } = await mountDialog(bothSources())

    // A buffering writer, chosen while the copy is the source.
    await wrapper.find('#download-format-gpkg').setValue()
    expect(wrapper.vm.chosen).toBe('gpkg')

    await wrapper.find('#download-source-stream').trigger('change')
    await flushPromises()
    expect(wrapper.find('#download-format-gpkg').attributes('disabled')).toBeDefined()
    // The run must never start on a format this source cannot write.
    expect(wrapper.vm.chosen).not.toBe('gpkg')

    await wrapper.find('#download-source-copy').trigger('change')
    await flushPromises()
    expect(wrapper.find('#download-format-gpkg').attributes('disabled')).toBeUndefined()
    // Back to the format the reader had picked, not to the first on the list.
    expect(wrapper.vm.chosen).toBe('gpkg')
    expect(wrapper.find('.alert-warning').exists()).toBe(true)
  })

  it('runs the plan the chosen source names', async () => {
    const copyPlan = planOf({ dataset: { source: { kind: 'memory' } } })
    const streamPlan = planOf({ dataset: { source: { kind: 'parquet' } } })
    const api = makeApi({ download: vi.fn(() => makeHandle()) })
    const { wrapper } = await mountDialog(
      bothSources({ plan: copyPlan, streamPlan }), { api },
    )

    await wrapper.find('#download-source-stream').trigger('change')
    await flushPromises()
    await buttonNamed(wrapper, 'Download').trigger('click')
    await flushPromises()

    expect(api.core.download.mock.calls[0][0]).toBe(streamPlan.dataset)
  })

  it('offers no source choice over a whole published file', async () => {
    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 })
    expect(wrapper.find('.download-source').exists()).toBe(false)
  })
})

describe('DownloadDialog says what a download is bounded by', () => {
  // The map refits itself to a new working copy, so a reader watching it zoom
  // out has every reason to think the file follows the camera.
  it('says the file is the selection and not the view, and lists the selection', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_COPY,
      plan: planOf(),
      rowCount: 5,
      areaFiltered: true,
      filterLabels: ['Inside the area you selected', 'country is DE'],
    })

    expect(wrapper.find('.download-selection').text()).toBe(
      'You get the selection listed below, not the part of it the map is showing. '
      + 'Moving or zooming the map does not change it.',
    )
    expect(wrapper.findAll('.download-filters li').at(0).text()).toBe('Inside the area you selected')
  })

  // A whole published file is bounded by nothing, and there is no view to
  // confuse it with.
  it('says nothing of the kind for a whole file', async () => {
    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 })
    expect(wrapper.find('.download-selection').exists()).toBe(false)
  })
})

describe('DownloadDialog says why a blocked copy has no streamed read to fall back on', () => {
  it('puts the reason where the button would have been', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_COPY,
      plan: planOf(),
      streamPlan: null,
      streamRefusal: 'crsStream',
      sourceCrs: 'EPSG:28992',
      rowCount: 5,
      blocked: 'partial',
    })
    // The option is there to be seen and refused, not hidden: a reader told
    // nothing about the source file cannot tell it is off limits from a reason.
    expect(wrapper.find('#download-source-stream').attributes('disabled')).toBeDefined()
    expect(wrapper.find('label[for="download-source-stream"]').text()).toContain(
      'The source file is in EPSG:28992, and every format written here states WGS84 instead.',
    )
  })
})

describe('DownloadDialog keeps plugin plumbing out of the format list', () => {
  it('never states what a lazy writer costs to load', async () => {
    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 })

    expect(wrapper.find('label[for="download-format-gpkg"]').text()).not.toContain('to load')
    expect(wrapper.find('label[for="download-format-geojson"]').text()).not.toContain('to load')
  })

  // The raw passthrough is a verbatim copy of the file the Files panel's own
  // Download button already offers; this dialog must never repeat it.
  it('never offers parquet-raw', async () => {
    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 })
    expect(wrapper.find('#download-format-parquet-raw').exists()).toBe(false)
  })
})

describe('DownloadDialog gives only passive size hints', () => {
  it('calls estimateBytes with the schema and an exact Bounded of rowCount, never an estimate()', async () => {
    const estimateBytes = vi.fn((schema, bounded) => ({
      estimate: bounded.estimate * 2, min: bounded.min * 2, max: bounded.max * 2, exact: true,
    }))
    const schema = [{ name: 'name', type: 'string' }]
    const api = makeApi({ formats: [geojsonEntry({ estimateBytes }), geoparquetEntry(), gpkgEntry(), rawEntry()] })

    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 7, schema }, { api })

    expect(estimateBytes).toHaveBeenCalledWith(schema, { min: 7, max: 7, estimate: 7, exact: true })
    expect(wrapper.find('label[for="download-format-geojson"]').text()).toContain('about 14 B')
    // The fake core has no estimate() at all. If the component had called
    // one, mounting above would already have thrown a TypeError.
    expect(api.core.estimate).toBeUndefined()
  })

  it('shows no size caption for a streamed read, which has no row count to model from', async () => {
    const estimateBytes = vi.fn((schema, bounded) => ({ estimate: bounded.estimate * 2 }))
    const api = makeApi({
      formats: [geojsonEntry({ estimateBytes }), geoparquetEntry(), gpkgEntry(), rawEntry()],
      buffering: [],
    })

    const { wrapper } = await mountDialog({
      scope: SCOPE_STREAM, plan: planOf(), streamPlan: planOf(), rowCount: null,
    }, { api })

    expect(estimateBytes).not.toHaveBeenCalled()
    expect(wrapper.find('label[for="download-format-geojson"]').text()).not.toContain('about')
  })
})

describe('DownloadDialog honours preferFormat', () => {
  it('selects the preferred format when it is offerable', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5, preferFormat: 'geoparquet',
    })
    expect(wrapper.find('#download-format-geoparquet').element.checked).toBe(true)
  })

  it('falls back to the first offerable format when the preferred one cannot be offered', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_STREAM, plan: planOf(), streamPlan: planOf(), rowCount: 5, preferFormat: 'gpkg',
    })
    expect(wrapper.find('#download-format-gpkg').element.checked).toBe(false)
    expect(wrapper.find('#download-format-geojson').element.checked).toBe(true)
  })
})

describe('DownloadDialog re-renders the picker from the format registry\'s own push subscription', () => {
  it('re-reads listFormats when the subscribed handler fires', async () => {
    const api = makeApi()
    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 }, { api })
    expect(wrapper.find('#download-format-csv').exists()).toBe(false)

    api.formats.listFormats.mockReturnValue([
      ...defaultFormats(),
      { id: 'csv', label: 'CSV', extension: 'csv', streaming: true, loadState: 'loaded' },
    ])
    const handler = api.core.onFormatState.mock.calls[0][0]
    handler()
    await wrapper.vm.$nextTick()

    expect(wrapper.find('#download-format-csv').exists()).toBe(true)
  })
})

describe('DownloadDialog never hands the engine a cap of nothing', () => {
  // `blobSink` reads `maxBytes` with `??`, so a configured 0 survives and every
  // download on a browser with no save picker refuses with SINK_QUOTA_EXCEEDED
  // before a byte is written. docs/options.md promises the default instead.
  it('falls back to the documented default for a cap that is not a positive whole number', async () => {
    const held = CONFIG.downloadBlobMaxBytes
    CONFIG.downloadBlobMaxBytes = 0
    try {
      canStreamToDisk.mockReturnValueOnce(false)
      const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 })
      expect(wrapper.find('.download-note').text()).toContain('capped at 268 MB')

      await buttonNamed(wrapper, 'Download').trigger('click')
      await flushPromises()
      expect(createSink).toHaveBeenCalledWith(expect.objectContaining({ blobMaxBytes: 268435456 }))
    } finally {
      CONFIG.downloadBlobMaxBytes = held
    }
  })
})

describe('DownloadDialog words a failed run', () => {
  it('says the taxonomy\'s own sentence for a known error code', async () => {
    const err = Object.assign(new Error('quota'), { code: 'SINK_QUOTA_EXCEEDED' })
    createSink.mockRejectedValueOnce(err)

    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 })
    await buttonNamed(wrapper, 'Download').trigger('click')
    await flushPromises()

    expect(wrapper.find('.alert-warning').text()).toBe(
      'The file is larger than this browser can hold. Narrow the area or the filters, or use '
      + 'Chrome or Edge, which write straight to disk.',
    )
  })

  it('falls back to "CODE: message" for a code the taxonomy does not name', async () => {
    const err = Object.assign(new Error('boom'), { code: 'WIDGET_EXPLODED' })
    createSink.mockRejectedValueOnce(err)

    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 })
    await buttonNamed(wrapper, 'Download').trigger('click')
    await flushPromises()

    expect(wrapper.find('.alert-warning').text()).toBe('WIDGET_EXPLODED: boom')
  })
})

describe('DownloadDialog in explain mode', () => {
  it('renders no format picker and no Download button', async () => {
    const { wrapper } = await mountDialog({ explain: true })

    expect(wrapper.find('.download-formats').exists()).toBe(false)
    expect(buttonNamed(wrapper, 'Download')).toBeUndefined()
  })

  it('emits focus-table from its own button', async () => {
    const { wrapper } = await mountDialog({ explain: true })

    await buttonNamed(wrapper, 'Choose an area or filters in the table below').trigger('click')
    expect(wrapper.emitted('focus-table')).toHaveLength(1)
  })
})

// The echo is the one place the dialog talks to something outside this tab,
// so it is tested through the REAL filter builders and the REAL generators:
// a hand-built filter shape proves nothing about the shape the app constructs.
// `filterFromConditions` states `area: { ref: 'area' }`, and a ref resolves
// only against a live `Area` handed over beside the request -- which nobody
// reading a copied statement has. The dialog therefore has to inline the
// document, and a request that leaves the ref in place emits SQL with no
// spatial WHERE at all while the download it claims to echo filters by area.
describe('DownloadDialog echoes the request the app actually builds', () => {
  const liechtenstein = [
    [9.47, 47.04], [9.64, 47.04], [9.64, 47.27], [9.47, 47.27], [9.47, 47.04],
  ]

  const echoOf = () => {
    const conditions = [
      {
        id: 'a1', kind: CONDITION_AREA, enabled: true, column: 'geometry',
        geometry: { type: 'Polygon', coordinates: [liechtenstein] },
      },
      {
        id: 'a2', kind: CONDITION_ATTRIBUTE, enabled: true, column: 'area_km2',
        valueKind: 'number', op: OPERATORS.gte, value: '10',
      },
    ]
    const area = areaFromConditions(conditions, { name: 'Liechtenstein' })
    const { filter } = filterFromConditions(conditions)
    return {
      dataset: {
        source: { kind: 'parquet', url: 'https://data.example.org/adm0.parquet' },
        table: { geometryColumn: 'geometry', bbox: { kind: 'none' } },
      },
      area: toAreaDocument(area),
      filter,
    }
  }

  async function showCode(props) {
    const { wrapper } = await mountDialog(props)
    await buttonNamed(wrapper, 'Show this as code').trigger('click')
    await flushPromises()
    return wrapper
  }

  // The request itself is no longer rendered — only its SQL is — but it is
  // still what the SQL generator is handed, so its shape is asserted here.
  it('inlines the area document in filter.area and keeps no top-level area', async () => {
    const wrapper = await showCode({ scope: SCOPE_COPY, plan: planOf(), rowCount: 5, echo: echoOf() })

    const json = wrapper.vm.echoRequest
    expect(json.area).toBeUndefined()
    expect(json.filter.area.type).toBe('Feature')
    expect(json.filter.area.properties['area:filter_geometry']).toBeTruthy()
    // A ref nothing can resolve must never survive into the echo.
    expect(JSON.stringify(json)).not.toContain('"ref"')
  })

  it('emits SQL with a spatial WHERE over that area, not a whole-file scan', async () => {
    const wrapper = await showCode({ scope: SCOPE_COPY, plan: planOf(), rowCount: 5, echo: echoOf() })

    const sql = wrapper.findAll('.download-code').at(0).text()
    expect(sql).toContain('ST_Intersects(ST_GeomFromWKB("geometry"), ST_GeomFromGeoJSON(')
    expect(sql).toContain('9.64')
    expect(sql).toContain('"area_km2" >= 10')
  })

  it('states the format the reader picked, and the filename it would save', async () => {
    const wrapper = await showCode({
      scope: SCOPE_COPY, plan: planOf(), rowCount: 5, echo: echoOf(), preferFormat: 'geoparquet', title: 'ADM0',
    })

    const json = wrapper.vm.echoRequest
    expect(json.spec).toBe('cng-request/1.0')
    expect(json.output.format).toBe('geoparquet')
    expect(json.output.filename).toMatch(/\.geoparquet$/)
  })

  it('leaves out filter.area entirely when the chips name no area', async () => {
    const { filter } = filterFromConditions([
      {
        id: 'a2', kind: CONDITION_ATTRIBUTE, enabled: true, column: 'area_km2',
        valueKind: 'number', op: OPERATORS.gte, value: '10',
      },
    ])
    const wrapper = await showCode({
      scope: SCOPE_COPY,
      plan: planOf(),
      rowCount: 5,
      echo: {
        dataset: {
          source: { kind: 'parquet', url: 'https://data.example.org/adm0.parquet' },
          table: { geometryColumn: 'geometry', bbox: { kind: 'none' } },
        },
        area: null,
        filter,
      },
    })

    const json = wrapper.vm.echoRequest
    expect(json.filter.area).toBeUndefined()
  })

  it('shows no code at all when the host could not build an echo', async () => {
    const { wrapper } = await mountDialog({ scope: SCOPE_COPY, plan: planOf(), rowCount: 5, echo: null })
    expect(buttonNamed(wrapper, 'Show this as code')).toBeUndefined()
  })
})

describe('DownloadDialog runs, pauses and stops', () => {
  // `handle.pause()` early-returns unless the engine is `running`, and
  // `start()` says `running` the moment it is pressed. Gated on the dialog's
  // own state the button was a no-op through the whole planning phase.
  it('offers Pause only once the engine is running, and says why meanwhile', async () => {
    const { wrapper, handle } = await startRun()

    const paused = buttonNamed(wrapper, 'Pause')
    expect(paused.attributes('disabled')).toBeDefined()
    expect(paused.attributes('title')).toBe(
      'The read can be paused once it has started. Planning cannot be paused, only stopped.',
    )

    handle.begin()
    await wrapper.vm.$nextTick()
    expect(buttonNamed(wrapper, 'Pause').attributes('disabled')).toBeUndefined()
  })

  it('pauses, words the pause, drops the spinner, and resumes', async () => {
    const { wrapper, handle } = await startRun()
    handle.begin()
    await wrapper.vm.$nextTick()

    await buttonNamed(wrapper, 'Pause').trigger('click')
    await wrapper.vm.$nextTick()
    expect(handle.pause).toHaveBeenCalled()
    expect(wrapper.find('.download-phase').text()).toBe('Paused.')
    expect(wrapper.find('.spinner-border').exists()).toBe(false)

    await buttonNamed(wrapper, 'Resume').trigger('click')
    await wrapper.vm.$nextTick()
    expect(handle.resume).toHaveBeenCalled()
    expect(wrapper.find('.download-phase').text()).not.toBe('Paused.')
    expect(wrapper.find('.spinner-border').exists()).toBe(true)
  })

  it('cancels the run and says nothing was kept', async () => {
    const { wrapper, handle } = await startRun()
    handle.begin()
    await wrapper.vm.$nextTick()

    await buttonNamed(wrapper, 'Stop').trigger('click')
    await flushPromises()

    expect(handle.cancel).toHaveBeenCalled()
    expect(wrapper.find('.alert-secondary').text()).toBe('Stopped. Nothing was kept.')
  })

  // The counters come from two sources: the engines count `rowsMatched`
  // cumulatively and the writer reports `rowsWritten` for the batch it just
  // wrote. Replacing the object made the line alternate between 12,288 and
  // 2,048 and lose the bytes clause every other frame.
  it('merges the two kinds of progress event rather than alternating between them', async () => {
    const { wrapper, handle } = await startRun()
    handle.begin()

    handle.emit('progress', { phase: 'reading', rowsMatched: 12288, bytesRead: 4096 })
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.download-counters').text()).toBe('12,288 rows · 4.1 KB read')

    handle.emit('progress', { phase: 'writing', rowsWritten: 2048 })
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.download-counters').text()).toBe('12,288 rows · 4.1 KB read')
    expect(wrapper.find('.download-phase').text()).toBe('Writing…')
  })

  // A first `reading` event carries `rowsMatched: 0`, which `??` preferred over
  // rows the writer had already written: the line said nothing while the file
  // grew.
  it('counts the rows written while nothing has matched yet', async () => {
    const { wrapper, handle } = await startRun()
    handle.begin()

    handle.emit('progress', { phase: 'writing', rowsWritten: 2048 })
    handle.emit('progress', { phase: 'reading', rowsMatched: 0, bytesRead: 1024 })
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.download-counters').text()).toBe('2,048 rows · 1.0 KB read')
  })

  it('states the filename, the rows and the size of a finished run', async () => {
    const { wrapper, handle } = await startRun({ title: 'Places' })
    handle.begin()
    handle.first.resolve({ filename: 'places.geojson', rows: 1240, bytes: 2048 })
    await flushPromises()

    expect(wrapper.find('.alert-success').text()).toContain('Saved places.geojson · 1,240 rows · 2.0 KB')
  })
})

describe('DownloadDialog holds a run at the deployment ceiling', () => {
  const estimate = { outputBytes: { estimate: 8589934592 }, ceiling: { limits: { outputBytes: 4294967296 } } }

  it('stays blocked on the rejection the breach brings with it, and says the two sizes', async () => {
    const { wrapper, handle } = await startRun()
    handle.begin()
    handle.breach(estimate)
    await flushPromises()

    // The breach rejects the promise the run owned. That rejection is not the
    // end of the run and must not be reported as a failure.
    expect(wrapper.find('.alert-warning').text()).toContain(
      'This would write about 8.6 GB, over the 4.3 GB this deployment allows.',
    )
    expect(buttonNamed(wrapper, 'Download anyway')).toBeDefined()
  })

  // The elapsed clock measures the READ, not the reader's deliberation. A
  // clock restarted on acceptance reports the seconds since the button press
  // over a download that took minutes.
  it('does not restart its clock when the reader accepts the ceiling', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const { wrapper, handle } = await startRun()
      handle.begin()
      handle.breach(estimate)
      await flushPromises()

      // A minute of the reader's own deliberation, then the run goes on.
      now.mockReturnValue(61000)
      await buttonNamed(wrapper, 'Download anyway').trigger('click')
      handle.continued.resolve({ filename: 'places.geojson', rows: 10, bytes: 2048 })
      await flushPromises()

      expect(handle.acceptCeiling).toHaveBeenCalled()
      expect(wrapper.find('.alert-success').text()).toContain('60 s')
    } finally {
      now.mockRestore()
    }
  })
})

describe('DownloadDialog starts a reopened dialog from nothing', () => {
  it('clears the pause, the handle and the last result when it reopens', async () => {
    const { wrapper, handle } = await startRun()
    handle.begin()
    await wrapper.vm.$nextTick()
    await buttonNamed(wrapper, 'Pause').trigger('click')
    await wrapper.vm.$nextTick()
    expect(wrapper.vm.paused).toBe(true)

    await wrapper.setProps({ modelValue: false })
    await wrapper.setProps({ modelValue: true })
    await flushPromises()

    expect(wrapper.vm.paused).toBe(false)
    expect(wrapper.vm.handle).toBeNull()
    expect(wrapper.find('.download-phase').exists()).toBe(false)
    expect(buttonNamed(wrapper, 'Download')).toBeDefined()
  })
})

describe('DownloadDialog lists the filters the run it is about to start applies', () => {
  // A copy download answers the copy's own definition AND the live chips; a
  // streamed read compiles the live chips alone. One list over both named a
  // filter the streamed file does not hold to.
  it('switches to the streamed read\'s own filters when the reader escapes onto it', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_COPY,
      plan: planOf(),
      streamPlan: planOf(),
      rowCount: 5,
      blocked: 'partial',
      filterLabels: ['country is DE', 'height greater than 2'],
      streamFilterLabels: ['height greater than 2'],
    })
    expect(wrapper.findAll('.download-filters li').map(item => item.text()))
      .toEqual(['country is DE', 'height greater than 2'])

    await wrapper.find('#download-source-stream').trigger('change')
    await flushPromises()

    expect(wrapper.findAll('.download-filters li').map(item => item.text()))
      .toEqual(['height greater than 2'])
  })

  it('keeps the one list when the host offers no separate streamed one', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_STREAM, plan: planOf(), streamPlan: planOf(), filterLabels: ['country is DE'],
    })
    expect(wrapper.findAll('.download-filters li').map(item => item.text())).toEqual(['country is DE'])
  })
})

describe('DownloadDialog tears down a live run on unmount', () => {
  // `on` is the real subscription and not a spy: a stubbed one never calls the
  // dialog's progress and state handlers back, so the run under test here was
  // not a run at all. The handle is driven through one of each first.
  it('cancels the handle and unsubscribes from onFormatState', async () => {
    const { wrapper, handle, api } = await startRun()
    handle.begin()
    handle.emit('progress', { phase: 'reading', rowsMatched: 10 })
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.download-counters').text()).toContain('10 rows')

    wrapper.unmount()

    expect(handle.cancel).toHaveBeenCalledWith('dialog closed')
    expect(api.unsubscribe).toHaveBeenCalled()
  })
})

describe('DownloadDialog holds its own footer still while it runs', () => {
  // The picker used to be `v-if`'d on the idle state, so pressing Download
  // unmounted it, the modal collapsed by the height of seven radios, and Stop
  // arrived under the pointer that had just pressed Download.
  it('keeps the format picker mounted and locks it instead of removing it', async () => {
    const { wrapper, handle } = await startRun()
    handle.begin()
    await wrapper.vm.$nextTick()

    const picker = wrapper.find('.download-formats')
    expect(picker.exists()).toBe(true)
    expect(picker.attributes('disabled')).toBeDefined()
    // The chosen format is still on screen and still says which one it is.
    expect(wrapper.find('#download-format-geojson').exists()).toBe(true)
  })

  it('unlocks the picker again once the run is over and the reader resets it', async () => {
    const { wrapper, handle } = await startRun()
    handle.begin()
    handle.first.resolve({ filename: 'a.geojson', rows: 1, bytes: 10 })
    await flushPromises()
    expect(wrapper.find('.download-formats').attributes('disabled')).toBeDefined()

    await buttonNamed(wrapper, 'Download something else').trigger('click')
    await flushPromises()

    expect(wrapper.find('.download-formats').attributes('disabled')).toBeUndefined()
  })
})

describe('DownloadDialog guards a live run against Escape', () => {
  // The backdrop was already guarded. Escape went around it and silently
  // stopped a streamed read that had been going for minutes.
  it('refuses Escape while running and allows it again once idle', async () => {
    const { wrapper, handle } = await startRun()
    expect(wrapper.find('div').attributes('no-close-on-esc')).toBe('true')

    handle.begin()
    handle.first.resolve({ filename: 'a.geojson', rows: 1, bytes: 10 })
    await flushPromises()

    expect(wrapper.find('div').attributes('no-close-on-esc')).toBe('false')
  })
})

describe('DownloadDialog treats a dismissed save dialog as a stop', () => {
  // `showSaveFilePicker` rejects with AbortError when the reader presses
  // Cancel in the OS dialog, and the sink layer reports a refused handle as
  // SINK_PERMISSION_DENIED. Reporting either as a yellow "The save was not
  // permitted…" tells the reader off for the thing they just chose.
  it.each([
    ['SINK_PERMISSION_DENIED', Object.assign(new Error('denied'), { code: 'SINK_PERMISSION_DENIED' })],
    ['AbortError', Object.assign(new Error('aborted'), { name: 'AbortError' })],
  ])('says "Stopped" and not a failure for %s', async (_name, err) => {
    createSink.mockRejectedValueOnce(err)

    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 })
    await buttonNamed(wrapper, 'Download').trigger('click')
    await flushPromises()

    expect(wrapper.find('.alert-secondary').text()).toBe('Stopped. Nothing was kept.')
    expect(wrapper.find('.alert-warning').exists()).toBe(false)
  })
})

describe('DownloadDialog owns the tail of a writer\'s warnings', () => {
  const warningsOf = count => Array.from({ length: count }, (_, at) => ({ message: `change ${at + 1}` }))

  it('lists four and says how many more there were', async () => {
    const { wrapper, handle } = await startRun()
    handle.begin()
    handle.first.resolve({
      filename: 'a.shp', rows: 1, bytes: 10, formatWarnings: warningsOf(7),
    })
    await flushPromises()

    const items = wrapper.findAll('.download-warnings li').map(item => item.text())
    expect(items).toHaveLength(5)
    expect(items.slice(0, 4)).toEqual(['change 1', 'change 2', 'change 3', 'change 4'])
    expect(items[4]).toBe('and 3 more changes like these.')
  })

  it('says nothing extra when the whole list fits', async () => {
    const { wrapper, handle } = await startRun()
    handle.begin()
    handle.first.resolve({
      filename: 'a.shp', rows: 1, bytes: 10, formatWarnings: warningsOf(2),
    })
    await flushPromises()

    expect(wrapper.findAll('.download-warnings li').map(item => item.text()))
      .toEqual(['change 1', 'change 2'])
    expect(wrapper.find('.download-warnings-more').exists()).toBe(false)
  })
})

describe('DownloadDialog narrates the phase and not every counter frame', () => {
  // The counters tick several times a second. A live region around both had a
  // screen reader reading the whole download out loud.
  it('puts the live region on the phase line alone', async () => {
    const { wrapper, handle } = await startRun()
    handle.begin()
    handle.emit('progress', { phase: 'reading', rowsMatched: 10, bytesRead: 1024 })
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.download-progress').attributes('aria-live')).toBeUndefined()
    expect(wrapper.find('.download-progress').attributes('role')).toBeUndefined()
    expect(wrapper.find('.download-phase').attributes('role')).toBe('status')
    expect(wrapper.find('.download-counters').attributes('role')).toBeUndefined()
  })
})
