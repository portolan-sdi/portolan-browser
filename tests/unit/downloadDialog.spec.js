import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'

import DownloadDialog from '../../src/components/DownloadDialog.vue'
import en from '../../src/locales/en/texts.json'
import { SCOPE_COPY, SCOPE_STREAM, SCOPE_WHOLE } from '../../src/utils/download/scope.js'
import { createSink, loadDownloadEngine } from '../../src/utils/download/engine.js'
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
function makeApi({ formats: formatList = defaultFormats(), buffering = ['gpkg'], download = vi.fn() } = {}) {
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

    await buttonNamed(wrapper, 'Update working copy').trigger('click')
    expect(wrapper.emitted('update-copy')).toHaveLength(1)
  })

  it('offers no stream escape when the host has none to offer', async () => {
    const { wrapper } = await mountDialog({
      scope: SCOPE_COPY, plan: planOf(), rowCount: 5, blocked: 'incomplete', streamPlan: null,
    })
    expect(buttonNamed(wrapper, 'Read from the source file instead')).toBeUndefined()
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

    await buttonNamed(wrapper, 'Read from the source file instead').trigger('click')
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

describe('DownloadDialog states what a lazy format costs before it loads', () => {
  it('shows the weight caption for an unloaded format and none for a loaded one', async () => {
    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 })

    expect(wrapper.find('label[for="download-format-gpkg"]').text()).toContain('+348 KB to load')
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

  it('inlines the area document in filter.area and keeps no top-level area', async () => {
    const wrapper = await showCode({ scope: SCOPE_COPY, plan: planOf(), rowCount: 5, echo: echoOf() })

    const json = JSON.parse(wrapper.findAll('.download-code').at(-1).text())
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

    const json = JSON.parse(wrapper.findAll('.download-code').at(-1).text())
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

    const json = JSON.parse(wrapper.findAll('.download-code').at(-1).text())
    expect(json.filter.area).toBeUndefined()
  })

  it('shows no code at all when the host could not build an echo', async () => {
    const { wrapper } = await mountDialog({ scope: SCOPE_COPY, plan: planOf(), rowCount: 5, echo: null })
    expect(buttonNamed(wrapper, 'Show this as code')).toBeUndefined()
  })
})

describe('DownloadDialog tears down a live run on unmount', () => {
  it('cancels the handle and unsubscribes from onFormatState', async () => {
    let handle
    const download = vi.fn(() => {
      handle = { on: vi.fn(), cancel: vi.fn(), result: new Promise(() => {}) }
      return handle
    })
    const api = makeApi({ download })

    const { wrapper } = await mountDialog({ scope: SCOPE_WHOLE, plan: planOf(), rowCount: 5 }, { api })
    await buttonNamed(wrapper, 'Download').trigger('click')
    await flushPromises()

    expect(handle).toBeDefined()
    wrapper.unmount()

    expect(handle.cancel).toHaveBeenCalledWith('dialog closed')
    expect(api.unsubscribe).toHaveBeenCalled()
  })
})
