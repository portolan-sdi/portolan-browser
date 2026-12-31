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

import PlaceSearch, { placeContext } from '../../src/components/maps/PlaceSearch.vue'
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

// The map, reduced to the sources and layers an outline needs. The preview is
// drawn through QueryAreaOverlay, so what the spec reads is the data that
// reached the source — the same thing the map would draw.
const mapStub = () => {
  const sources = new Map()
  const layers = new Map()
  return {
    id: 'map',
    sources,
    layers,
    getContainer: () => document.createElement('div'),
    getSource(id) {return sources.get(id);},
    addSource(id, spec) {
      sources.set(id, {
        data: spec.data,
        setData(data) {this.data = data;},
      })
    },
    addLayer(layer) {layers.set(layer.id, layer);},
    getLayer(id) {return layers.get(id);},
    moveLayer() {},
    removeLayer(id) {layers.delete(id);},
    removeSource(id) {sources.delete(id);},
    // What `map.setStyle` does to every source and layer of the old style.
    dropStyle() {
      sources.clear()
      layers.clear()
    },
  }
}

const PREVIEW_SOURCE = 'place-search-preview'

// The geometry the preview outline is drawing, or null for nothing drawn.
const previewGeometry = (map) => {
  const data = map.sources.get(PREVIEW_SOURCE)?.data
  if (!data || data.type === 'FeatureCollection') {return null;}
  return data.geometry
}

describe('the place search', () => {
  let control
  let geocoder

  beforeEach(() => {
    control = fakeControl()
    Geocoder.mockReset()
    // The geocoder is an emitter of its own, and the background fetch of the
    // full boundary is announced on it alone: the control re-emits what
    // *follows* that fetch and nothing about its start.
    Geocoder.mockImplementation(function FakeGeocoder(options) {
      const handlers = new Map()
      this.options = options
      this.on = (event, fn) => {
        handlers.set(event, fn)
        return () => handlers.delete(event)
      }
      this.fire = (event, payload) => handlers.get(event)?.(payload)
      geocoder = this
    })
    GeocoderControl.mockReset()
    // A constructor that returns an object hands that object back from `new`,
    // so the spec keeps hold of the very control the component built.
    GeocoderControl.mockImplementation(function FakeControl() {return control;})
    fitAreaBounds.mockReset()
    loadAreaTools.mockClear()
  })

  const search = async (props = {}, options = {}) => {
    const wrapper = mount(PlaceSearch, {
      props: { map: mapStub(), indexUrl: INDEX_URL, ...props },
      global: { mocks: { $t: (key, values) => (values ? `${key}:${values.message}` : key) } },
      ...options,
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

  // The defect this covers: the camera flew to Prague, Oklahoma, the card
  // offered to filter to it, and nothing on the map said what "it" was. A
  // reader cannot choose between two buttons over a shape they cannot see.
  it('draws the boundary as soon as a place is chosen', async () => {
    const wrapper = await search()

    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()

    expect(previewGeometry(wrapper.props('map'))).toEqual(SHAPE)
  })

  // The same dashed language as a committed area, in grey rather than blue:
  // the shape is the kind of thing a filter is made of, but nothing has been
  // filtered yet, and the two can be on the map at once.
  it('draws it apart from the outline of an area already in effect', async () => {
    const wrapper = await search()

    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()

    const line = wrapper.props('map').layers.get(`${PREVIEW_SOURCE}-line`)
    expect(line.paint['line-color']).toBe('#6c757d')
    expect(line.paint['line-dasharray']).toEqual([2, 2])
  })

  // The outline the reader checks has to be the shape the button would act on,
  // so the full boundary replaces the simplified one here as it does behind
  // the card.
  it('swaps the full boundary into the outline when it arrives', async () => {
    const wrapper = await search()
    control.fire('select', { area: { ...AREA, filterGeometry: OUTLINE } })
    await wrapper.vm.$nextTick()
    expect(previewGeometry(wrapper.props('map'))).toEqual(OUTLINE)

    control.fire('upgrade', { area: AREA })
    await wrapper.vm.$nextTick()

    expect(previewGeometry(wrapper.props('map'))).toEqual(SHAPE)
  })

  // The outline lives exactly as long as the card: it is the card's own
  // answer to "which area?", and the card is gone.
  it('takes the outline off when the card is dismissed', async () => {
    const wrapper = await search()
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()

    await wrapper.find('.place-search-dismiss').trigger('click')

    expect(previewGeometry(wrapper.props('map'))).toBeNull()
  })

  it('takes it off when the reader presses Escape, and the card with it', async () => {
    const wrapper = await search()
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.place-search-card').exists()).toBe(false)
    expect(previewGeometry(wrapper.props('map'))).toBeNull()
  })

  // The chip draws its own outline, and the editor its own handles. Two
  // outlines over one area read as two areas.
  it.each([[0, 'filter-area'], [1, 'edit-area']])(
    'hands the shape over and takes its own outline off (button %i)',
    async (index, event) => {
      const wrapper = await search()
      control.fire('select', { area: AREA })
      await wrapper.vm.$nextTick()

      await wrapper.findAll('.place-search-actions button')[index].trigger('click')

      expect(wrapper.emitted(event)).toEqual([[SHAPE, 'Luxembourg']])
      expect(previewGeometry(wrapper.props('map'))).toBeNull()
    },
  )

  // A second choice replaces the first. One outline per question.
  it('replaces the outline rather than adding a second', async () => {
    const wrapper = await search()
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()

    control.fire('select', { area: { ...AREA, name: 'Liechtenstein', filterGeometry: OUTLINE } })
    await wrapper.vm.$nextTick()

    expect(wrapper.props('map').sources.size).toBe(1)
    expect(previewGeometry(wrapper.props('map'))).toEqual(OUTLINE)
  })

  // `map.setStyle` keeps the map and drops every source the new style does not
  // carry. The card is still open, over a map with nothing on it.
  it('draws the outline again after a base-map change', async () => {
    const wrapper = await search()
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()

    wrapper.props('map').dropStyle()
    wrapper.vm.restorePreview()

    expect(previewGeometry(wrapper.props('map'))).toEqual(SHAPE)
  })

  it('draws nothing again once the card is gone', async () => {
    const wrapper = await search()
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()
    await wrapper.find('.place-search-dismiss').trigger('click')

    wrapper.props('map').dropStyle()
    wrapper.vm.restorePreview()

    expect(wrapper.props('map').sources.size).toBe(0)
  })

  it('takes the outline off the map when the control goes', async () => {
    const wrapper = await search()
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()
    const map = wrapper.props('map')

    wrapper.unmount()

    expect(map.sources.size).toBe(0)
    expect(map.layers.size).toBe(0)
  })

  // Prague, Oklahoma against Prague, Czechia. The gazetteer row carries the
  // context; the card only has to show it.
  it('says where the place is, under its name', async () => {
    const wrapper = await search()

    control.fire('select', {
      area: { ...AREA, name: 'Prague' },
      result: { name: 'Prague', parentName: 'Oklahoma', countryName: 'United States' },
    })
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.place-search-context').text()).toBe('Oklahoma, United States')
  })

  // An index without the context columns is not a reason to show an empty
  // line, and the upgrade that follows a choice carries no row of its own.
  it('shows the name alone where the index carries no context', async () => {
    const wrapper = await search()

    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()
    control.fire('upgrade', { area: AREA })
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.place-search-context').exists()).toBe(false)
    expect(wrapper.find('.place-search-name').text()).toBe('Luxembourg')
  })

  // The upgrade is the same place, and it brings no gazetteer row with it.
  it('keeps the context across the upgrade', async () => {
    const wrapper = await search()
    control.fire('select', {
      area: { ...AREA, name: 'Jaipur', filterGeometry: OUTLINE },
      result: { name: 'Jaipur', parentName: 'Rajasthan', country: 'IN' },
    })
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.place-search-context').text()).toBe('Rajasthan, IN')

    control.fire('upgrade', { area: { ...AREA, name: 'Jaipur' } })
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.place-search-context').text()).toBe('Rajasthan, IN')
  })

  it('hands over the filter geometry when the reader asks to filter', async () => {
    const wrapper = await search()
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()

    await wrapper.findAll('.place-search-actions button')[0].trigger('click')

    expect(wrapper.emitted('filter-area')).toEqual([[SHAPE, 'Luxembourg']])
    expect(wrapper.find('.place-search-card').exists()).toBe(false)
  })

  it('hands it over for editing when the reader asks to reshape it', async () => {
    const wrapper = await search()
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()

    await wrapper.findAll('.place-search-actions button')[1].trigger('click')

    expect(wrapper.emitted('edit-area')).toEqual([[SHAPE, 'Luxembourg']])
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
    expect(wrapper.emitted('filter-area')).toEqual([[SHAPE, 'Luxembourg']])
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
    expect(wrapper.emitted('filter-area')).toEqual([[OUTLINE, 'Luxembourg']])
  })

  // The full boundary follows the outline, and the control says so over the
  // search box. A press in that window used to be a dead click: the shape
  // behind the card was replaced underneath it, and only a second press, after
  // the boundary had landed, ever reached the table.
  it('holds a press made while the full boundary is still loading', async () => {
    const wrapper = await search()
    geocoder.fire('select', {})
    control.fire('select', { area: { ...AREA, filterGeometry: OUTLINE } })
    geocoder.fire('area:upgrading', { estimate: { vertices: 3900 } })
    await wrapper.vm.$nextTick()

    await wrapper.findAll('.place-search-actions button')[0].trigger('click')
    await wrapper.vm.$nextTick()

    expect(wrapper.emitted('filter-area')).toBeUndefined()
    // The card says the press is held rather than sitting there as it was.
    expect(wrapper.find('.place-search-pending').exists()).toBe(true)

    control.fire('upgrade', { area: AREA })
    await wrapper.vm.$nextTick()

    // The boundary the reader picked, not the outline that stood in for it.
    expect(wrapper.emitted('filter-area')).toEqual([[SHAPE, 'Luxembourg']])
    expect(wrapper.find('.place-search-card').exists()).toBe(false)
  })

  // A boundary that never arrives must not leave the press held for ever. The
  // outline is then the best shape there is, and it is what the reader is
  // looking at.
  it('acts on the outline when the full boundary fails', async () => {
    const wrapper = await search()
    geocoder.fire('select', {})
    control.fire('select', { area: { ...AREA, filterGeometry: OUTLINE } })
    geocoder.fire('area:upgrading', { estimate: {} })
    await wrapper.vm.$nextTick()
    await wrapper.findAll('.place-search-actions button')[0].trigger('click')

    geocoder.fire('error', new Error('range read failed'))
    await wrapper.vm.$nextTick()

    expect(wrapper.emitted('filter-area')).toEqual([[OUTLINE, 'Luxembourg']])
  })

  // The combobox has an Escape of its own and does not stop the event: it
  // closes its suggestion list, and the same press used to carry on to the
  // document and discard the area the reader had just picked.
  it('leaves Escape to the combobox while its own list is open', async () => {
    const wrapper = await search({}, { attachTo: document.body })
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()
    const host = wrapper.find('.place-search-host').element
    const listbox = document.createElement('ul')
    listbox.setAttribute('role', 'listbox')
    host.appendChild(listbox)
    const input = document.createElement('input')
    host.appendChild(input)

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.place-search-card').exists()).toBe(true)
    wrapper.unmount()
  })

  // Once the control has nothing of its own left to do with Escape — no list
  // open, nothing typed — the press is the reader leaving the card.
  it('takes the card on an Escape the combobox has no use for', async () => {
    const wrapper = await search({}, { attachTo: document.body })
    control.fire('select', { area: AREA })
    await wrapper.vm.$nextTick()
    const host = wrapper.find('.place-search-host').element
    const listbox = document.createElement('ul')
    listbox.setAttribute('role', 'listbox')
    listbox.hidden = true
    host.appendChild(listbox)
    const input = document.createElement('input')
    host.appendChild(input)

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.place-search-card').exists()).toBe(false)
    wrapper.unmount()
  })

  // The control's list says "No matches for …" and nothing about what a match
  // could have been. A reader looking up a district of a city is owed that.
  it('says what the gazetteer holds when nothing matched', async () => {
    const wrapper = await search()

    control.fire('results', [])
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.place-search-note').text()).toBe('query.search.noMatchesHelp')

    control.fire('results', [{ name: 'Bern' }])
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.place-search-note').exists()).toBe(false)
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

describe('the place’s context line', () => {
  // Nothing is derived and nothing is guessed: these are columns of the index,
  // and a column an index does not carry is simply absent.
  it('reads the parent division and the country the index carries', () => {
    expect(placeContext({ name: 'Prague', parentName: 'Oklahoma', countryName: 'United States' }))
      .toBe('Oklahoma, United States')
    expect(placeContext({ name: 'Jaipur', parentName: 'Rajasthan', country: 'IN' }))
      .toBe('Rajasthan, IN')
    expect(placeContext({ name: 'Luxembourg' })).toBe('')
    expect(placeContext(null)).toBe('')
  })

  // "Czechia, Czechia" tells the reader nothing, and a country row carries
  // its own name in the country column.
  it('leaves out a part that only repeats the name', () => {
    expect(placeContext({ name: 'Czechia', countryName: 'Czechia' })).toBe('')
    expect(placeContext({ name: 'Praha', parentName: 'Praha', countryName: 'Czechia' }))
      .toBe('Czechia')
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
    name: undefined,
    setDrawnArea(shape, id, name) {
      this.shape = { shape, id }
      this.name = name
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

  // "Drawn area" says only that there is an area. The place's own name says
  // what it is, in the chip, and wherever else the chip is listed.
  it('carries the place’s own name to the chip', () => {
    const { vm, previews } = page()

    vm.filterToArea(SHAPE, 'Bern')

    expect(previews.parquet.name).toBe('Bern')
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
