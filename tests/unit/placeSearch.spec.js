// Searching for a place by name.
//
// The combobox and the gazetteer reading are the borrowed control's
// (cng-map-widgets' `GeocoderControl` over `@cngeo/geocoder-core`). What is
// tested here is this browser's side of it: that the control is built with the
// options that keep the browser in charge of the outline and the camera, that
// its element goes into the map's own furniture rather than a MapLibre corner,
// that choosing a place changes nothing until the reader says so, and that the
// page routes what they choose into the one table it belongs to.

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'

const Geocoder = vi.fn()
const GeocoderControl = vi.fn()
const fitAreaBounds = vi.fn()
vi.mock('../../src/utils/areaTools.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    loadAreaTools: vi.fn(async () => ({ Geocoder, GeocoderControl, fitAreaBounds })),
  }
})

import PlaceSearch from '../../src/components/maps/PlaceSearch.vue'
import QueryMapMixin from '../../src/views/QueryMapMixin.js'
import { loadAreaTools, OVERTURE_INDEX_URL, GEOBOUNDARIES_INDEX_URL } from '../../src/utils/areaTools.js'

const SHAPE = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] }
const OUTLINE = { type: 'Polygon', coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]] }

const AREA = {
  name: 'Luxembourg',
  geometry: OUTLINE,
  filterGeometry: SHAPE,
  bbox: [0, 0, 1, 1],
  bboxes: [[0, 0, 1, 1]],
}

const INDEX_URL = 'https://example.test/names/index.json'

// The control, reduced to what the component speaks to.
function fakeControl() {
  const handlers = new Map()
  const element = document.createElement('div')
  element.className = 'cng-geocoder'
  return {
    element,
    added: null,
    removed: false,
    onAdd(map) {
      this.added = map
      return element
    },
    onRemove() {this.removed = true;},
    on(event, fn) {
      handlers.set(event, fn)
      return () => handlers.delete(event)
    },
    fire(event, payload) {handlers.get(event)?.(payload);},
  }
}

const mapStub = () => ({ id: 'map', getContainer: () => document.createElement('div') })

describe('the place search', () => {
  let control

  beforeEach(() => {
    control = fakeControl()
    Geocoder.mockReset()
    Geocoder.mockImplementation(function FakeGeocoder(options) {this.options = options;})
    GeocoderControl.mockReset()
    // A constructor that returns an object hands that object back from `new`,
    // so the spec keeps hold of the very control the component built.
    GeocoderControl.mockImplementation(function FakeControl() {return control;})
    fitAreaBounds.mockReset()
    loadAreaTools.mockClear()
  })

  const search = async (props = {}) => {
    const wrapper = mount(PlaceSearch, {
      props: { map: mapStub(), indexUrl: INDEX_URL, ...props },
      global: { mocks: { $t: (key, values) => (values ? `${key}:${values.message}` : key) } },
    })
    await Promise.resolve()
    await Promise.resolve()
    return wrapper
  }

  // Without `resolution: 'both'` the search hands back the outline it drew for
  // display, which is deliberately wide of the boundary; without
  // `upgradeDisplay` the full boundary never reaches the control at all.
  it('asks the gazetteer for the full boundary, not just the outline', async () => {
    await search()

    expect(Geocoder).toHaveBeenCalledTimes(1)
    const options = Geocoder.mock.calls[0][0]
    expect(options.indexUrl).toBe(INDEX_URL)
    expect(options.geometry).toEqual({ resolution: 'both', upgradeDisplay: true })
  })

  // The browser owns the one outline and the one camera move for every area a
  // reader can pick, drawn or searched. A second of either is a second answer
  // to the same question.
  it('keeps the outline and the camera to itself', async () => {
    await search()

    const options = GeocoderControl.mock.calls[0][0]
    expect(options.outline).toBe(false)
    expect(options.fitBounds).toBe(false)
  })

  // Two constructor calls prove nothing on their own. The control has to be
  // given the very geocoder that was built with the options above, or the
  // resolution settings belong to an object nothing reads.
  it('hands the control the geocoder it built', async () => {
    await search()

    expect(Geocoder.mock.instances).toHaveLength(1)
    const options = GeocoderControl.mock.calls[0][0]
    expect(options.geocoder).toBe(Geocoder.mock.instances[0])
    expect(options.geocoder.options.indexUrl).toBe(INDEX_URL)
  })

  // MapLibre stacks a control into one of four corners, which would put a text
  // box over the zoom buttons and the layer card.
  it('puts the control in the map’s own furniture, not a MapLibre corner', async () => {
    const wrapper = await search()

    expect(control.added).toEqual(expect.objectContaining({ id: 'map' }))
    expect(wrapper.find('.place-search-host .cng-geocoder').exists()).toBe(true)
  })

  it('stays away when no index is configured', async () => {
    await search({ indexUrl: null })

    expect(loadAreaTools).not.toHaveBeenCalled()
    expect(GeocoderControl).not.toHaveBeenCalled()
  })

  it('stays away until there is a map to draw on', async () => {
    await search({ map: null })

    expect(GeocoderControl).not.toHaveBeenCalled()
  })

  // A reader looking up "Lisbon" to see where it is has not asked for the
  // table to change under them.
  it('moves the camera and offers two things, and does neither on its own', async () => {
    const wrapper = await search()

    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()

    expect(fitAreaBounds).toHaveBeenCalledWith(expect.objectContaining({ id: 'map' }), AREA.bboxes)
    expect(wrapper.find('.place-search-name').text()).toBe('Luxembourg')
    expect(wrapper.emitted('filter-area')).toBeUndefined()
    expect(wrapper.emitted('edit-area')).toBeUndefined()
  })

  it('hands over the filter geometry when the reader asks to filter', async () => {
    const wrapper = await search()
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()

    await wrapper.findAll('.place-search-actions button')[0].trigger('click')

    expect(wrapper.emitted('filter-area')).toEqual([[SHAPE]])
    expect(wrapper.find('.place-search-card').exists()).toBe(false)
  })

  it('hands it over for editing when the reader asks to reshape it', async () => {
    const wrapper = await search()
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()

    await wrapper.findAll('.place-search-actions button')[1].trigger('click')

    expect(wrapper.emitted('edit-area')).toEqual([[SHAPE]])
  })

  // The simplified outline comes back at once and the full boundary follows.
  // It is the same place, so the camera stays where the reader put it.
  it('takes the upgraded boundary without moving the camera again', async () => {
    const wrapper = await search()
    control.fire('select', { area: { ...AREA, filterGeometry: OUTLINE } })
    await wrapper.vm.$nextTick()
    fitAreaBounds.mockClear()

    control.fire('upgrade', { area: AREA })
    await wrapper.vm.$nextTick()
    await wrapper.findAll('.place-search-actions button')[0].trigger('click')

    expect(fitAreaBounds).not.toHaveBeenCalled()
    expect(wrapper.emitted('filter-area')).toEqual([[SHAPE]])
  })

  // The full boundary can land a second or two after the outline, which is
  // long after a reader can have pressed a button on the card. The card is
  // gone on purpose by then, and an upgrade for the place it held must not put
  // it back over a map the reader has moved on from.
  it('does not re-open the card when the boundary lands after the reader acted', async () => {
    const wrapper = await search()
    control.fire('select', { area: { ...AREA, filterGeometry: OUTLINE } })
    await wrapper.vm.$nextTick()
    await wrapper.findAll('.place-search-actions button')[0].trigger('click')
    expect(wrapper.find('.place-search-card').exists()).toBe(false)

    control.fire('upgrade', { area: AREA })
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.place-search-card').exists()).toBe(false)
    expect(wrapper.emitted('filter-area')).toEqual([[OUTLINE]])
  })

  // The dismiss cross is the reader saying they are done with the place, and
  // it means the same thing as the two buttons do.
  it('does not re-open a dismissed card, and opens again for the next place', async () => {
    const wrapper = await search()
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()
    await wrapper.find('.place-search-dismiss').trigger('click')

    control.fire('upgrade', { area: AREA })
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.place-search-card').exists()).toBe(false)

    control.fire('select', { area: { ...AREA, name: 'Liechtenstein' } })
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.place-search-name').text()).toBe('Liechtenstein')
  })

  it('says so when a search fails, rather than only the console', async () => {
    const wrapper = await search()

    control.fire('error', new Error('no such index'))
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.place-search-error').text()).toBe('query.search.failed:no such index')
  })

  it('takes the control off the map when it goes', async () => {
    const wrapper = await search()

    wrapper.unmount()

    expect(control.removed).toBe(true)
  })

  // A style change rebuilds the map, and the control holds the old one.
  it('builds again on a new map', async () => {
    const wrapper = await search()

    await wrapper.setProps({ map: { id: 'another map', getContainer: () => document.createElement('div') } })
    await Promise.resolve()
    await Promise.resolve()

    expect(control.removed).toBe(true)
    expect(GeocoderControl).toHaveBeenCalledTimes(2)
  })
})

describe('the gazetteer the search reads', () => {
  // Overture covers cities as well as administrative units, which is what a
  // reader searching for a place is usually after. geoBoundaries is the CC-BY
  // alternative, documented in docs/options.md.
  it('names both published indexes, and they are the mirrors', () => {
    expect(OVERTURE_INDEX_URL)
      .toBe('https://data.source.coop/portolan-mirrors/cn-gazetteer-overture/names/index.json')
    expect(GEOBOUNDARIES_INDEX_URL)
      .toBe('https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json')
  })
})

describe('the page routes a searched area into the one table it belongs to', () => {
  const fakePreview = (geometryColumnForQuery) => ({
    geometryColumnForQuery,
    shape: null,
    areaBbox: () => null,
    areaChipId: () => 11,
    // Only the chip the search just made holds the boundary. A fake that hands
    // the shape back for any id would hide a mixed-up chip id entirely.
    areaGeometryFor(id) {return id === 11 ? SHAPE : null;},
    setDrawnArea(shape, id) {
      this.shape = { shape, id }
      return true
    },
  })

  const page = ({ parquet = 'geom', iceberg = 'geometry' } = {}) => {
    const mapView = { edits: [], draws: [] }
    const previews = { parquet: fakePreview(parquet), iceberg: fakePreview(iceberg) }
    const wrapper = mount({
      mixins: [QueryMapMixin],
      components: {
        MapView: {
          name: 'MapView',
          template: '<div />',
          methods: {
            startAreaEdit(shape, format) {mapView.edits.push(['start', shape, format]);},
            stopAreaEdit() {mapView.edits.push(['stop']);},
            startAreaDraw() {},
            stopAreaDraw() {mapView.draws.push(['stop']);},
          },
        },
      },
      methods: {
        previewFor(format) {return previews[format];},
        previewRefs() {return Object.values(previews);},
      },
      template: '<MapView ref="mapView" />',
    })
    return { vm: wrapper.vm, previews, mapView }
  }

  it('makes the boundary the one area chip of the table on the page', () => {
    const { vm, previews } = page()

    expect(vm.filterToArea(SHAPE)).toBe(true)

    expect(previews.parquet.shape).toEqual({ shape: SHAPE, id: null })
    expect(previews.iceberg.shape).toBeNull()
  })

  // A page whose only preview is the Iceberg one is still a page with a table.
  it('falls to the preview that can be filtered by area', () => {
    const { vm, previews } = page({ parquet: null })

    vm.filterToArea(SHAPE)

    expect(previews.iceberg.shape).toEqual({ shape: SHAPE, id: null })
  })

  it('does nothing where no table can be filtered by area', () => {
    const { vm, previews } = page({ parquet: null, iceberg: null })

    expect(vm.filterToArea(SHAPE)).toBe(false)
    expect(previews.parquet.shape).toBeNull()
  })

  // Adjusting a boundary before filtering by it means filtering by it first:
  // the handles open on the chip, so the table answers as the reader drags.
  it('makes the chip and then opens the handles on it', () => {
    const { vm, previews, mapView } = page()

    vm.editSearchArea(SHAPE)

    expect(previews.parquet.shape).toEqual({ shape: SHAPE, id: null })
    expect(mapView.edits).toContainEqual(['start', SHAPE, 'parquet'])
    expect(vm.editing).toBe(true)
  })
})
