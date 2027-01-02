import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import ZarrViewer from '../../src/components/ZarrViewer.vue'
import en from '../../src/locales/en/texts.json'

// The panel reads metadata and nothing else: no store is opened and no request
// is made, so there is nothing here to mock. Every test below hands the
// component a STAC document and reads what it drew.

const i18n = () => createI18n({ legacy: true, locale: 'en', messages: { en } })

const stubs = {
  BCollapse: { props: ['modelValue'], template: '<div><slot /></div>' },
}

const zarrAsset = (extra = {}) => ({
  getKey: () => 'zarr',
  getAbsoluteUrl: () => 'https://example.com/store.zarr',
  href: 'https://example.com/store.zarr',
  type: 'application/vnd+zarr',
  title: 'Zarr store',
  ...extra,
})

const parquetAsset = () => ({
  getKey: () => 'data',
  getAbsoluteUrl: () => 'https://example.com/data.parquet',
  href: 'https://example.com/data.parquet',
  type: 'application/vnd.apache.parquet',
})

// A GFS-shaped forecast store: display-chunked, so nothing is refused.
const FORECAST_DIMENSIONS = {
  init_time: { type: 'temporal', unit: 'seconds since 1970-01-01', size: 12 },
  lead_time: { type: 'other', unit: 'seconds', size: 209 },
  latitude: { type: 'spatial', axis: 'y', unit: 'degree_north', size: 721 },
  longitude: { type: 'spatial', axis: 'x', unit: 'degree_east', size: 1440 },
}

const forecastVariable = (extra = {}) => ({
  dimensions: ['init_time', 'lead_time', 'latitude', 'longitude'],
  type: 'data',
  chunks: [1, 1, 721, 1440],
  dtype: 'float32',
  ...extra,
})

const collection = (variables, dimensions = FORECAST_DIMENSIONS, extra = {}) => ({
  type: 'Collection',
  id: 'test',
  'cube:dimensions': dimensions,
  'cube:variables': variables,
  ...extra,
})

const mountViewer = ({ assets = [zarrAsset()], stac = null, ...props } = {}) =>
  mount(ZarrViewer, {
    props: { assets, stac, ...props },
    global: { plugins: [i18n()], stubs },
  })

const rowTexts = wrapper => wrapper.findAll('.zarr-row').map(row => row.text())
const groupTitles = wrapper => wrapper.findAll('.zarr-group-title').map(title => title.text())

describe('ZarrViewer gating', () => {
  it('does not render without a Zarr asset', () => {
    const wrapper = mountViewer({ assets: [parquetAsset()], stac: collection({}) })
    expect(wrapper.find('.zarr-viewer').exists()).toBe(false)
  })

  it('renders for a Zarr asset with a fetchable href', () => {
    const wrapper = mountViewer({
      stac: collection({ temperature_2m: forecastVariable() }),
    })
    expect(wrapper.find('.zarr-viewer').exists()).toBe(true)
  })

  // The same rule StacMapLayer applies: a store the browser cannot fetch from
  // is not a store this panel can describe a tile read of.
  it('does not render for a store with no fetchable href', () => {
    const asset = zarrAsset({
      getAbsoluteUrl: () => 's3://bucket/store.zarr',
      href: 's3://bucket/store.zarr',
    })
    const wrapper = mountViewer({
      assets: [asset],
      stac: collection({ temperature_2m: forecastVariable() }),
    })
    expect(wrapper.find('.zarr-viewer').exists()).toBe(false)
  })

  // dynamical.org lists each Icechunk repository twice: `icechunk`, an s3
  // href with an https alternate, and `icechunk-https`, the same store
  // written plainly. Both resolve to one URL, and the map's dedupe says so.
  it('lists a store listed twice as one store', () => {
    const wrapper = mountViewer({
      assets: [
        zarrAsset({
          getKey: () => 'icechunk',
          getAbsoluteUrl: () => 's3://bucket/store.zarr/',
          href: 's3://bucket/store.zarr/',
          alternate: { https: { href: 'https://example.com/store.zarr' } },
          title: 'Icechunk v2 repository',
        }),
        zarrAsset({ getKey: () => 'icechunk-https', title: 'Icechunk v2 repository (HTTPS)' }),
      ],
      stac: collection({ temperature_2m: forecastVariable() }),
    })
    expect(wrapper.vm.zarrAssets).toHaveLength(1)
    expect(wrapper.find('.zarr-asset-select').exists()).toBe(false)
  })

  // Stacked drawers share one `--pb-drawer-height`, so two of them open at
  // once halve the map and neither is readable.
  it('opens by default when it is the only drawer', () => {
    const wrapper = mountViewer({
      stac: collection({ temperature_2m: forecastVariable() }),
    })
    expect(wrapper.vm.open).toBe(true)
  })

  it('starts shut when a table preview sits beside it', () => {
    const wrapper = mountViewer({
      assets: [zarrAsset(), parquetAsset()],
      stac: collection({ temperature_2m: forecastVariable() }),
    })
    expect(wrapper.vm.open).toBe(false)
  })

  // Neither view keys its `router-view`, and the drawer sits behind a
  // `v-if` that stays true for any entity with assets, so navigating
  // entity→entity reuses this component instance rather than remounting it.
  // The open/shut default has to be decided again for the new entity, not
  // carried over from the one the reader left.
  describe('navigating to a new entity', () => {
    it('re-evaluates the default open state', async () => {
      const wrapper = mountViewer({
        assets: [zarrAsset(), parquetAsset()],
        stac: collection({ temperature_2m: forecastVariable() }, FORECAST_DIMENSIONS, { id: 'first' }),
      })
      expect(wrapper.vm.open).toBe(false)
      await wrapper.setProps({
        assets: [zarrAsset()],
        stac: collection({ temperature_2m: forecastVariable() }, FORECAST_DIMENSIONS, { id: 'second' }),
      })
      expect(wrapper.vm.open).toBe(true)
    })

    // The reader's own toggle is not a stale default: it must survive
    // whatever makes `stac` a new object without making it a new entity (a
    // restyle, a locale switch).
    it('keeps the reader\'s own toggle when the entity does not change', async () => {
      const stac = collection({ temperature_2m: forecastVariable() }, FORECAST_DIMENSIONS, { id: 'same' })
      const wrapper = mountViewer({ stac })
      wrapper.vm.open = false
      await wrapper.setProps({ stac: { ...stac } })
      expect(wrapper.vm.open).toBe(false)
    })
  })
})

describe('ZarrViewer variable browser', () => {
  const VARIABLES = {
    temperature_2m: forecastVariable({
      unit: 'degree_Celsius',
      long_name: '2 metre temperature',
      standard_name: 'air_temperature',
      short_name: '2t',
    }),
    temperature_500hPa: forecastVariable({
      unit: 'degree_Celsius',
      long_name: 'Temperature at 500 hPa',
      standard_name: 'air_temperature',
    }),
    precipitation_surface: forecastVariable({
      unit: 'kg m-2 s-1',
      long_name: 'Precipitation rate',
      standard_name: 'precipitation_flux',
    }),
  }

  it('groups the rows by standard_name', () => {
    const wrapper = mountViewer({ stac: collection(VARIABLES) })
    expect(groupTitles(wrapper)).toEqual(['air temperature', 'precipitation flux'])
    expect(wrapper.findAll('.zarr-group')[0].findAll('.zarr-row')).toHaveLength(2)
  })

  it('labels a row with its long_name and its unit', () => {
    const wrapper = mountViewer({ stac: collection(VARIABLES) })
    expect(rowTexts(wrapper)[0]).toContain('2 metre temperature')
    expect(rowTexts(wrapper)[0]).toContain('degree_Celsius')
  })

  it('falls back to short_name then the key when no long_name is declared', () => {
    const wrapper = mountViewer({
      stac: collection({
        t2: forecastVariable({ short_name: '2t' }),
        other: forecastVariable(),
      }),
    })
    const labels = wrapper.findAll('.zarr-row-name').map(el => el.text())
    expect(labels).toEqual(['2t', 'other'])
  })

  // `zarrVariables` already folds a variable's `description` into the name the
  // map's layer control shows. The panel must not show the raw key where the
  // layer control shows a sentence.
  it('falls back to the layer control name before the key', () => {
    const wrapper = mountViewer({
      stac: collection({ t2: forecastVariable({ description: 'Screen temperature' }) }),
    })
    expect(wrapper.find('.zarr-row-name').text()).toBe('Screen temperature')
  })

  // A store that describes itself with `bands` rather than `cube:variables`
  // goes down zarrVariables' fallback branch, which must hand the panel the
  // same fields.
  it('names the rows of a bands-only store', () => {
    const wrapper = mountViewer({
      assets: [zarrAsset({
        bands: [
          { name: 'B1', description: 'Blue', unit: 'reflectance' },
          { name: 'B2', long_name: 'Green band', standard_name: 'toa_reflectance' },
        ],
      })],
      stac: { type: 'Collection', id: 'bands' },
    })
    expect(wrapper.findAll('.zarr-row-name').map(el => el.text())).toEqual(['Green band', 'Blue'])
    expect(groupTitles(wrapper)).toEqual(['toa reflectance', en.zarrViewer.ungrouped])
  })

  it('puts variables with no standard_name in one ungrouped group', () => {
    const wrapper = mountViewer({
      stac: collection({
        temperature_2m: forecastVariable({ long_name: '2 metre temperature' }),
        precipitation_surface: forecastVariable({ long_name: 'Precipitation rate' }),
      }),
    })
    expect(groupTitles(wrapper)).toEqual([en.zarrViewer.ungrouped])
    expect(wrapper.findAll('.zarr-row')).toHaveLength(2)
  })

  it('sorts the ungrouped variables under the named ones', () => {
    const wrapper = mountViewer({
      stac: collection({
        anonymous: forecastVariable(),
        precipitation_surface: forecastVariable({ standard_name: 'precipitation_flux' }),
        temperature_2m: forecastVariable({ standard_name: 'air_temperature' }),
      }),
    })
    expect(groupTitles(wrapper))
      .toEqual(['air temperature', 'precipitation flux', en.zarrViewer.ungrouped])
  })

  // Two siblings of one standard_name differ only in the level they are
  // measured at, and the level is in the key rather than in a dimension.
  it('shows the vertical level that tells siblings apart', () => {
    const wrapper = mountViewer({ stac: collection(VARIABLES) })
    const levels = wrapper.findAll('.zarr-group')[0]
      .findAll('.zarr-row-level').map(el => el.text())
    expect(levels).toEqual(['2 m', '500 hPa'])
  })

  // GFS's nine air-pressure variables all declare the long_name "Pressure"
  // and carry no level in their keys. Nine rows reading "Pressure" tell the
  // reader nothing, so the key stands in.
  it('falls back to the key when siblings share a label and no level', () => {
    const pressure = (extra = {}) => forecastVariable({
      long_name: 'Pressure', standard_name: 'air_pressure', ...extra,
    })
    const wrapper = mountViewer({
      stac: collection({
        pressure_high_cloud_bottom: pressure(),
        pressure_high_cloud_top: pressure(),
      }),
    })
    expect(wrapper.findAll('.zarr-row-level').map(el => el.text()))
      .toEqual(['pressure_high_cloud_bottom', 'pressure_high_cloud_top'])
  })

  it('does not show a level when no sibling shares the standard_name', () => {
    const wrapper = mountViewer({
      stac: collection({
        temperature_2m: forecastVariable({ standard_name: 'air_temperature' }),
      }),
    })
    expect(wrapper.find('.zarr-row-level').exists()).toBe(false)
  })

  it('filters the rows by the search box', async () => {
    const wrapper = mountViewer({ stac: collection(VARIABLES) })
    await wrapper.find('.zarr-search').setValue('precip')
    expect(wrapper.findAll('.zarr-row')).toHaveLength(1)
    expect(rowTexts(wrapper)[0]).toContain('Precipitation rate')
    expect(groupTitles(wrapper)).toEqual(['precipitation flux'])
  })

  it('searches the key and the standard name, not only the label', async () => {
    const wrapper = mountViewer({ stac: collection(VARIABLES) })
    await wrapper.find('.zarr-search').setValue('air_temperature')
    expect(wrapper.findAll('.zarr-row')).toHaveLength(2)
  })

  it('says so when a search matches nothing', async () => {
    const wrapper = mountViewer({ stac: collection(VARIABLES) })
    await wrapper.find('.zarr-search').setValue('nothing at all')
    expect(wrapper.findAll('.zarr-row')).toHaveLength(0)
    expect(wrapper.find('.zarr-empty').text()).toBe(en.zarrViewer.noMatches)
  })
})

// A collection may publish several genuinely distinct stores — dynamical.org
// keeps an analysis archive beside a forecast one — and the drawer describes
// one at a time. The select is what switches between them, and the store it
// lands on has to reach the map with the rows it drew.
describe('ZarrViewer store select', () => {
  const FORECAST_STORE = zarrAsset({
    getKey: () => 'forecast',
    getAbsoluteUrl: () => 'https://example.com/forecast.zarr',
    href: 'https://example.com/forecast.zarr',
    title: 'Forecast',
    'cube:dimensions': FORECAST_DIMENSIONS,
    'cube:variables': { temperature_2m: forecastVariable({ long_name: '2 metre temperature' }) },
  })

  const ANALYSIS_STORE = zarrAsset({
    getKey: () => 'analysis',
    getAbsoluteUrl: () => 'https://example.com/analysis.zarr',
    href: 'https://example.com/analysis.zarr',
    title: 'Analysis',
    'cube:dimensions': {
      time: { type: 'temporal', size: 40 },
      latitude: { type: 'spatial', axis: 'y', size: 721 },
      longitude: { type: 'spatial', axis: 'x', size: 1440 },
    },
    'cube:variables': {
      precipitation_surface: {
        dimensions: ['time', 'latitude', 'longitude'],
        type: 'data',
        chunks: [1, 721, 1440],
        long_name: 'Surface precipitation',
      },
    },
  })

  const mountBoth = () => mountViewer({
    assets: [FORECAST_STORE, ANALYSIS_STORE],
    stac: collection({}),
  })

  it('offers both stores', () => {
    const wrapper = mountBoth()
    expect(wrapper.find('.zarr-asset-select').findAll('option').map(o => o.text()))
      .toEqual(['Forecast', 'Analysis'])
  })

  it('switches the rows to the store the reader picked', async () => {
    const wrapper = mountBoth()
    expect(rowTexts(wrapper).join(' ')).toContain('2 metre temperature')

    await wrapper.find('.zarr-asset-select').setValue('analysis')
    const rows = rowTexts(wrapper).join(' ')
    expect(rows).toContain('Surface precipitation')
    expect(rows).not.toContain('2 metre temperature')
  })

  // The variable name alone would not say which store it came out of, and the
  // map resolves the layer by the store's key. A switch that emitted the old
  // key would point the map at the wrong store, silently.
  it('emits the new store\'s key with a variable of that store', async () => {
    const wrapper = mountBoth()
    await nextTick()
    expect(wrapper.emitted('selection-change').at(-1)[0]).toMatchObject({
      asset: 'forecast', variable: 'temperature_2m',
    })

    await wrapper.find('.zarr-asset-select').setValue('analysis')
    await nextTick()
    expect(wrapper.emitted('selection-change').at(-1)[0]).toMatchObject({
      asset: 'analysis',
      variable: 'precipitation_surface',
      // The axes of the new store, not the ones the old store pinned.
      pins: { time: { index: 39 } },
    })
  })
})

describe('ZarrViewer readiness', () => {
  // dynamical.org's GFS analysis: one chunk holds all 1440 time steps of a
  // 50x50 tile, so a tile read fetches 1440 times what it draws.
  const HEAVY = collection(
    {
      temperature_2m: {
        dimensions: ['time', 'latitude', 'longitude'],
        type: 'data',
        chunks: [1440, 50, 50],
        unit: 'degree_Celsius',
        long_name: '2 metre temperature',
        standard_name: 'air_temperature',
      },
    },
    {
      time: { type: 'temporal', size: 1440 },
      latitude: { type: 'spatial', axis: 'y', size: 721 },
      longitude: { type: 'spatial', axis: 'x', size: 1440 },
    }
  )

  it('chips a heavy variable', () => {
    const wrapper = mountViewer({ stac: HEAVY })
    expect(wrapper.find('.zarr-row .pb-mark').text()).toBe(en.readiness.timeSeries)
  })

  // The store is wholly heavy (its one variable is its only drawable path),
  // so `heavyNotice` already says why, once, above the chunk table. Repeating
  // the same sentence under the row it chips is what the notice replaces.
  it('does not repeat the refusal sentence under a row a wholly heavy store already explains', () => {
    const wrapper = mountViewer({ stac: HEAVY })
    expect(wrapper.find('.zarr-row-reason').exists()).toBe(false)
    expect(wrapper.find('.readiness-notice').exists()).toBe(true)
  })

  // A store with one drawable variable and one heavy one is not wholly
  // heavy — `zarrDisplayReadiness` grades it `ready`, nothing above the table
  // says why the heavy row is disabled, and the row has to say it itself.
  it('still gives a heavy row its own reason on a mixed store', () => {
    const wrapper = mountViewer({
      stac: collection({
        temperature_2m: forecastVariable({ standard_name: 'air_temperature' }),
        heavy: {
          dimensions: ['time', 'latitude', 'longitude'], type: 'data',
          chunks: [1440, 50, 50], standard_name: 'precipitation_flux',
        },
      }, {
        ...FORECAST_DIMENSIONS,
        time: { type: 'temporal', size: 1440 },
      }),
    })
    expect(wrapper.find('.readiness-notice').exists()).toBe(false)
    expect(wrapper.find('.zarr-row-reason').text())
      .toBe(en.readiness.refusal.heavy.replace('{factor}', '1,440'))
  })

  it('chips nothing for a variable the metadata does not refuse', () => {
    const wrapper = mountViewer({
      stac: collection({ temperature_2m: forecastVariable({ standard_name: 'air_temperature' }) }),
    })
    expect(wrapper.find('.zarr-row .pb-mark').exists()).toBe(false)
    expect(wrapper.find('.zarr-row-reason').exists()).toBe(false)
  })

  it('says why a variable with no y/x grid is refused, and chips nothing', () => {
    const wrapper = mountViewer({
      stac: collection(
        {
          streamflow: {
            dimensions: ['time', 'feature_id'],
            type: 'data',
            chunks: [1, 1000],
            standard_name: 'water_volume_transport',
          },
        },
        {
          time: { type: 'temporal', size: 10 },
          feature_id: { type: 'other', size: 1000 },
          latitude: { type: 'spatial', axis: 'y', size: 10 },
          longitude: { type: 'spatial', axis: 'x', size: 10 },
        }
      ),
    })
    expect(wrapper.find('.zarr-row .pb-mark').exists()).toBe(false)
    expect(wrapper.find('.zarr-row-reason').text()).toBe(en.readiness.refusal.grid)
  })

  it('will not select a refused row', async () => {
    const wrapper = mountViewer({ stac: HEAVY })
    expect(wrapper.find('.zarr-row').attributes('disabled')).toBeDefined()
    await wrapper.find('.zarr-row').trigger('click')
    expect(wrapper.vm.selectedVariable).toBe(null)
  })
})

describe('ZarrViewer chunk readout', () => {
  it('lists the chunk shape against the array shape and the factor', () => {
    const wrapper = mountViewer({
      stac: collection(
        {
          temperature_2m: {
            dimensions: ['time', 'latitude', 'longitude'],
            type: 'data',
            chunks: [1440, 50, 50],
            standard_name: 'air_temperature',
          },
        },
        {
          time: { type: 'temporal', size: 1440 },
          latitude: { type: 'spatial', axis: 'y', size: 721 },
          longitude: { type: 'spatial', axis: 'x', size: 1440 },
        }
      ),
    })
    const cells = wrapper.findAll('.zarr-chunk-table tbody td').map(cell => cell.text())
    expect(cells[0]).toBe('temperature_2m')
    expect(cells[1]).toBe('1440 × 50 × 50')
    expect(cells[2]).toBe('1440 × 721 × 1440')
    expect(cells[3]).toContain('1,440')
  })

  // GFS's level-last variables keep their grid off the trailing two axes, so
  // chunkAmplification counts `latitude` as an axis being over-fetched and
  // returns 721x for a variable that has no tile read at all.
  it('leaves grid-refused variables out of the readout', () => {
    const wrapper = mountViewer({
      stac: collection(
        {
          temperature_2m: forecastVariable({ standard_name: 'air_temperature' }),
          temperature_isobaric: {
            dimensions: ['init_time', 'lead_time', 'latitude', 'longitude', 'pressure_level'],
            type: 'data',
            chunks: [1, 1, 721, 1440, 1],
            standard_name: 'air_temperature',
          },
        },
        { ...FORECAST_DIMENSIONS, pressure_level: { type: 'other', size: 57 } }
      ),
    })
    // The row still says why it cannot be drawn.
    expect(wrapper.findAll('.zarr-row-reason').map(el => el.text()))
      .toEqual([en.readiness.refusal.grid])
    const rows = wrapper.findAll('.zarr-chunk-table tbody tr')
    expect(rows).toHaveLength(1)
    expect(rows[0].find('.zarr-chunk-name').text()).toBe('temperature_2m')
  })

  // A store that writes every variable the same way says that once.
  it('counts variables that share a layout instead of naming each', () => {
    const wrapper = mountViewer({
      stac: collection({
        temperature_2m: forecastVariable({ standard_name: 'air_temperature' }),
        precipitation_surface: forecastVariable({ standard_name: 'precipitation_flux' }),
        pressure_surface: forecastVariable({ standard_name: 'air_pressure' }),
      }),
    })
    const rows = wrapper.findAll('.zarr-chunk-table tbody tr')
    expect(rows).toHaveLength(1)
    expect(rows[0].find('.zarr-chunk-name').text()).toBe('3 variables')
  })

  // The same sentence EntityPanel shows over a heavy collection, over the
  // numbers the table above it lists.
  it('phrases the store notice with the least wasteful factor', () => {
    const wrapper = mountViewer({
      stac: collection(
        {
          heavy: {
            dimensions: ['time', 'latitude', 'longitude'], type: 'data',
            chunks: [1440, 50, 50], standard_name: 'air_temperature',
          },
          heavier: {
            dimensions: ['time', 'latitude', 'longitude'], type: 'data',
            chunks: [2880, 50, 50], standard_name: 'precipitation_flux',
          },
        },
        {
          time: { type: 'temporal', size: 2880 },
          latitude: { type: 'spatial', axis: 'y', size: 721 },
          longitude: { type: 'spatial', axis: 'x', size: 1440 },
        }
      ),
    })
    expect(wrapper.find('.readiness-notice').text())
      .toBe(en.readiness.heavyNotice.replace('{factor}', '1,440'))
  })

  it('shows no store notice when the store is display chunked', () => {
    const wrapper = mountViewer({
      stac: collection({ temperature_2m: forecastVariable({ standard_name: 'air_temperature' }) }),
    })
    expect(wrapper.find('.readiness-notice').exists()).toBe(false)
  })
})

describe('ZarrViewer dimension pins', () => {
  const ENSEMBLE = collection(
    {
      temperature_2m: {
        dimensions: ['init_time', 'statistic', 'lead_time', 'y', 'x'],
        type: 'data',
        chunks: [1, 1, 1, 721, 1440],
        long_name: '2 metre temperature',
        standard_name: 'air_temperature',
      },
    },
    {
      init_time: { type: 'temporal', size: 12 },
      statistic: { type: 'other', values: ['mean', 'max'] },
      lead_time: { type: 'other', unit: 'seconds', size: 60 },
      y: { type: 'spatial', axis: 'y', size: 721 },
      x: { type: 'spatial', axis: 'x', size: 1440 },
    }
  )

  it('offers one pin per non-spatial dimension', () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    expect(wrapper.findAll('.zarr-pin')).toHaveLength(3)
    // A dimension with literal values is chosen by value, the rest by index.
    expect(wrapper.findAll('.zarr-pin-select')).toHaveLength(1)
    expect(wrapper.findAll('.zarr-pin-index')).toHaveLength(2)
  })

  it('lists the literal values of a dimension that declares them', () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    expect(wrapper.find('.zarr-pin-select').findAll('option').map(o => o.text()))
      .toEqual(['mean', 'max'])
  })

  // The panel opens on what the map already draws: `zarrSelection` pins every
  // non-band axis to its last index, and for an archive that grows forward in
  // time that is the most recent slice.
  it('defaults every pin to the latest index', () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    expect(wrapper.vm.selection.pins).toEqual({
      init_time: { index: 11 },
      statistic: { index: 1, value: 'max' },
      lead_time: { index: 59 },
    })
  })

  // One mount, one emit. The selection watcher used to fire before the
  // variables watcher had picked a row, so every mount emitted a null-variable
  // selection first — and each emit costs the map a layer rebuild.
  it('emits once on mount, with the variable already settled', async () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    await nextTick()
    const emitted = wrapper.emitted('selection-change')
    expect(emitted).toHaveLength(1)
    expect(emitted[0][0].variable).toBe('temperature_2m')
  })

  it('emits the selection once the variable and its pins are settled', async () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    await nextTick()
    const emitted = wrapper.emitted('selection-change')
    expect(emitted).toBeTruthy()
    expect(emitted.at(-1)[0]).toEqual({
      // The store the variable came out of. A collection may publish several.
      asset: 'zarr',
      variable: 'temperature_2m',
      pins: {
        init_time: { index: 11 },
        statistic: { index: 1, value: 'max' },
        lead_time: { index: 59 },
      },
    })
  })

  // The input counts from one; the pin it sets is the zero-based index the
  // renderer takes.
  it('shows an index pin counted from one', async () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    const lead = wrapper.findAll('.zarr-pin-index')[1]
    expect(lead.element.value).toBe('60')
    await lead.setValue('12')
    await nextTick()
    expect(wrapper.vm.selection.pins.lead_time).toEqual({ index: 11, moved: true })
  })

  it('emits the new selection when a pin moves', async () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    await nextTick()
    await wrapper.find('.zarr-pin-select').setValue('0')
    await nextTick()
    expect(wrapper.emitted('selection-change').at(-1)[0].pins.statistic)
      .toEqual({ index: 0, value: 'mean', moved: true })
  })

  it('emits the new selection when another variable is picked', async () => {
    const wrapper = mountViewer({
      stac: collection({
        temperature_2m: forecastVariable({ standard_name: 'air_temperature' }),
        precipitation_surface: forecastVariable({ standard_name: 'precipitation_flux' }),
      }),
    })
    await nextTick()
    await wrapper.findAll('.zarr-row')[1].trigger('click')
    await nextTick()
    expect(wrapper.emitted('selection-change').at(-1)[0].variable).toBe('precipitation_surface')
  })

  // dynamical.org writes `size: null` on a growing archive's init_time.
  // Index 0 of that axis is the OLDEST init time, so a concrete default there
  // would claim the latest and pin the first.
  describe('an axis whose length the metadata withholds', () => {
    const GROWING = collection(
      {
        temperature_2m: forecastVariable({ standard_name: 'air_temperature' }),
      },
      { ...FORECAST_DIMENSIONS, init_time: { type: 'temporal', size: null } }
    )

    it('pins it to the latest rather than to index 0', () => {
      const wrapper = mountViewer({ stac: GROWING })
      expect(wrapper.vm.selection.pins.init_time).toEqual({ index: -1 })
    })

    it('shows it as latest rather than as a number', () => {
      const wrapper = mountViewer({ stac: GROWING })
      const init = wrapper.findAll('.zarr-pin-index')[0]
      expect(init.element.value).toBe('')
      expect(init.attributes('placeholder')).toBe(en.zarrViewer.latest)
      // Nothing to bound it by, so nothing is claimed about its length.
      expect(init.attributes('max')).toBeUndefined()
      expect(wrapper.findAll('.zarr-pin-of')).toHaveLength(1)
    })

    it('takes a concrete index, and gives it back on a clear', async () => {
      const wrapper = mountViewer({ stac: GROWING })
      const init = wrapper.findAll('.zarr-pin-index')[0]
      await init.setValue('4')
      expect(wrapper.vm.selection.pins.init_time).toEqual({ index: 3, moved: true })
      // Clearing it asks for the latest again, which is what the default
      // means, so it carries no mark of the reader's own.
      await init.setValue('')
      expect(wrapper.vm.selection.pins.init_time).toEqual({ index: -1 })
    })
  })

  // `selection` allocates a new object on every recompute, so a watcher on
  // the object re-emits on any upstream invalidation. In task 12 that is a
  // layer rebuild and a refetch of a selection that did not change.
  it('does not re-emit an unchanged selection', async () => {
    const stac = collection({ temperature_2m: forecastVariable() })
    const wrapper = mountViewer({ stac })
    await nextTick()
    const before = wrapper.emitted('selection-change').length
    // A new document that says exactly the same thing: every computed
    // downstream of `stac` invalidates, and the selection does not change.
    await wrapper.setProps({ stac: { ...stac } })
    await nextTick()
    expect(wrapper.emitted('selection-change')).toHaveLength(before)
  })

  // A store whose only axes are the grid has nothing to pin, and an empty
  // fieldset with a heading is worse than none.
  it('shows no pins for a variable with only spatial dimensions', () => {
    const wrapper = mountViewer({
      stac: collection(
        { elevation: { dimensions: ['y', 'x'], type: 'data', chunks: [512, 512] } },
        { y: { type: 'spatial', axis: 'y', size: 1024 }, x: { type: 'spatial', axis: 'x', size: 1024 } }
      ),
    })
    expect(wrapper.find('.zarr-pins').exists()).toBe(false)
  })
})

// Regression: the index box counts from one and a cleared box means "the
// latest". A typed 0 is neither — it is below the box's own minimum, and it
// used to jump the pin to the LAST slice, which is the opposite of what the
// number says.
describe('ZarrViewer pin input', () => {
  const ENSEMBLE = collection(
    { temperature_2m: forecastVariable({ standard_name: 'air_temperature' }) },
    FORECAST_DIMENSIONS,
  )

  it('reads a typed 0 as the start of the axis, not the end of it', async () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    const init = wrapper.findAll('.zarr-pin-index')[0]
    expect(wrapper.vm.selection.pins.init_time).toEqual({ index: 11 })
    await init.setValue('0')
    expect(wrapper.vm.selection.pins.init_time).toEqual({ index: 0, moved: true })
  })

  it('still reads a cleared box as the latest', async () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    const init = wrapper.findAll('.zarr-pin-index')[0]
    await init.setValue('3')
    expect(wrapper.vm.selection.pins.init_time).toEqual({ index: 2, moved: true })
    await init.setValue('')
    // A bounded axis resolves the latest to its own last index.
    expect(wrapper.vm.selection.pins.init_time).toEqual({ index: 11 })
  })

  it('reads a typed 1 as the first slice', async () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    await wrapper.findAll('.zarr-pin-index')[0].setValue('1')
    expect(wrapper.vm.selection.pins.init_time).toEqual({ index: 0, moved: true })
  })

  // A plain letter never reaches the component: a number input's own value
  // sanitization blanks it before `change` fires, same as clearing the box.
  // What it does not catch is text shaped enough like a number to survive
  // that sanitization but that `Number` still cannot parse to a finite
  // value — a pasted "5.5.5" is the realistic case. The pin does not move,
  // and the box — which nothing would otherwise repaint, since the index it
  // is bound to did not change — is put back to what the pin already reads.
  it('rejects unparseable number-shaped text and puts the box back to the pin it reads', async () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    const init = wrapper.findAll('.zarr-pin-index')[0]
    await init.setValue('5.5.5')
    expect(wrapper.vm.selection.pins.init_time).toEqual({ index: 11 })
    expect(init.element.value).toBe('12')
  })

  it('rejects unparseable number-shaped text after the pin has already been moved', async () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    const init = wrapper.findAll('.zarr-pin-index')[0]
    await init.setValue('3')
    await init.setValue('5.5.5')
    expect(wrapper.vm.selection.pins.init_time).toEqual({ index: 2, moved: true })
    expect(init.element.value).toBe('3')
  })

  // An exponent large enough to read back as Infinity is the other shape the
  // box's own sanitization lets through untouched.
  it('rejects an exponent that reads back as Infinity', async () => {
    const wrapper = mountViewer({ stac: ENSEMBLE })
    const init = wrapper.findAll('.zarr-pin-index')[0]
    await init.setValue('1e400')
    expect(wrapper.vm.selection.pins.init_time).toEqual({ index: 11 })
    expect(init.element.value).toBe('12')
  })
})
