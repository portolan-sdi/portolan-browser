import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'

// The panel loads the @cngeo packages on demand. The search itself is a double
// here — one collection of scenes, answered from memory — while the state
// model, the footprint GeoJSON and the area are the real @cngeo/maplibre
// code, because the interaction pattern under test is the one that runs over
// them.
const hooks = vi.hoisted(() => ({ scenes: [], searches: [], specs: [], failAdd: new Set(), built: [], closed: [], pauseAdd: null }))

vi.mock('../../src/utils/sceneSearch.js', async (importOriginal) => {
  const actual = await importOriginal()
  const maplibre = await import('@cngeo/maplibre')
  class FakeSearch {
    constructor(profile) {
      hooks.built.push(profile?.id ?? null)
      this.collection = profile?.id ?? null
      this.profile = {
        id: profile?.id ?? 'c',
        temporal: ['2026-08-01T00:00:00Z', '2026-08-31T00:00:00Z'],
        dataset: { source: { kind: 'parquet' } },
        filters: [{ column: 'eo:cloud_cover', label: 'Cloud cover (%)', kind: 'max', type: 'double' }],
      }
    }
    async warm() {}
    async search(query) {
      hooks.searches.push(query)
      return { scenes: hooks.scenes, truncated: false, partial: false, matched: hooks.scenes.length, plan: null }
    }
    sort(scenes) { return scenes }
    cancel() {}
    close() { hooks.closed.push(this.collection) }
    async layerSpecFor(scene) {
      const spec = {
        spec: 'cng-layer/1.0',
        id: `${this.collection ?? 'c'}:${scene.id}`,
        title: scene.id,
        kind: 'cog',
        source: { url: `https://example.com/${scene.id}.tif` },
        bbox: scene.bbox,
      }
      hooks.specs.push(spec)
      return spec
    }
  }
  return {
    ...actual,
    loadSceneSearchDeps: async () => ({
      imageryProfile: document => ({ id: document?.id ?? 'c' }),
      ImagerySearch: FakeSearch,
      mosaicProfile: () => ({ declared: false, overlap: true }),
      createImagerySearchModel: maplibre.createImagerySearchModel,
      areaFromBounds: maplibre.areaFromBounds,
      footprintsGeoJson: maplibre.footprintsGeoJson,
      defaultTimeWindow: maplibre.defaultTimeWindow,
    }),
  }
})

import SceneSearch from '../../src/components/SceneSearch.vue'

const box = (west, south) => [west, south, west + 1, south + 1]

const scene = (id, { bbox = box(0, 0), thumbnail = null, cloud = 5 } = {}) => ({
  id,
  datetime: '2026-08-26T05:45:02.866Z',
  bbox,
  geometry: {
    type: 'Polygon',
    coordinates: [[
      [bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]], [bbox[0], bbox[1]],
    ]],
  },
  properties: { 'eo:cloud_cover': cloud },
  thumbnail,
})

function makeMapApi() {
  const added = new Map()
  const calls = { zooms: [], footprints: [], cleared: 0 }
  return {
    api: {
      getBounds: () => [0, 0, 2, 2],
      setFootprints: (geojson) => { calls.footprints.push(geojson) },
      addScene: async (layer) => {
        if (hooks.failAdd.has(layer.id)) {throw new Error('cannot open')}
        // A test holds this open to land a collection change in the middle of
        // an open, the way a slow COG header read would.
        if (hooks.pauseAdd) {await hooks.pauseAdd}
        added.set(layer.id, layer)
      },
      removeScene: id => added.delete(id),
      hasScene: id => added.has(id),
      clearScenes: () => { added.clear(); calls.cleared++ },
      zoomToBbox: bbox => calls.zooms.push(bbox),
    },
    added,
    calls,
  }
}

const stacFor = id => ({
  type: 'Collection',
  id,
  item_assets: { visual: { type: 'image/tiff; application=geotiff; profile=cloud-optimized' } },
  getAssets: () => [{
    key: 'geoparquet-items',
    roles: ['stac-items'],
    type: 'application/vnd.apache.parquet',
    href: `https://example.com/${id}/items.parquet`,
    getKey: () => 'geoparquet-items',
    hasRole: role => role === 'stac-items',
  }],
  toJSON: () => ({ type: 'Collection', id, assets: { 'geoparquet-items': { href: './items.parquet', roles: ['stac-items'] } } }),
  getAbsoluteUrl: () => `https://example.com/${id}/collection.json`,
})

const stac = stacFor('c')

async function factory({ hasMosaic = false } = {}) {
  const map = makeMapApi()
  const wrapper = mount(SceneSearch, {
    props: { stac, mapApi: map.api, hasMosaic },
    global: {
      mocks: {
        $t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key),
        $te: () => false,
        $i18n: { locale: 'en' },
      },
      stubs: {
        BFormCheckbox: { template: '<label><slot /></label>' },
        BIconCheckLg: { template: '<i class="icon-check" />' },
        BIconPlusLg: { template: '<i class="icon-plus" />' },
        BIconZoomIn: { template: '<i class="icon-zoom" />' },
      },
    },
  })
  await flush(wrapper)
  return { wrapper, map }
}

// The panel awaits the module load, the warm and the search; three turns of
// the microtask queue settle all of them.
async function flush(wrapper) {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await wrapper.vm.$nextTick()
  }
}

const cards = wrapper => wrapper.findAll('.scene-card')
const addIcon = card => card.find('[aria-pressed]')

describe('SceneSearch', () => {
  beforeEach(() => {
    hooks.scenes = [scene('a'), scene('b', { bbox: box(0.1, 0) }), scene('c', { bbox: box(0.2, 0) })]
    hooks.searches = []
    hooks.specs = []
    hooks.failAdd = new Set()
    hooks.built = []
    hooks.closed = []
    hooks.pauseAdd = null
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reads the mirror and offers the filters the collection can answer', async () => {
    const { wrapper } = await factory()
    expect(wrapper.vm.ready).toBe(true)
    const labels = wrapper.findAll('.scene-field span').map(s => s.text())
    expect(labels).toContain('Cloud cover (%)')
  })

  it('shows one card per scene found, with a thumbnail where there is one', async () => {
    hooks.scenes = [scene('a', { thumbnail: 'https://example.com/a.png' }), scene('b')]
    const { wrapper } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)
    expect(cards(wrapper)).toHaveLength(2)
    expect(cards(wrapper)[0].find('img').attributes('src')).toBe('https://example.com/a.png')
    expect(cards(wrapper)[1].find('.scene-thumb-empty').exists()).toBe(true)
  })

  it('refuses a thumbnail that is not a picture over http(s)', async () => {
    hooks.scenes = [scene('a', { thumbnail: 'javascript:alert(1)' })]
    const { wrapper } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)
    expect(cards(wrapper)[0].find('img').exists()).toBe(false)
  })

  it('searches the current view and the dates on the form', async () => {
    const { wrapper } = await factory()
    hooks.searches = []
    await wrapper.setData({ start: '2026-08-01', end: '2026-08-31' })
    await wrapper.vm.runSearch()
    await flush(wrapper)
    const query = hooks.searches.at(-1)
    expect(query.time).toMatchObject({ start: '2026-08-01', end: '2026-08-31' })
    expect(query.area.geometry.type).toBe('Polygon')
  })

  it('searches everywhere when the view is not the area', async () => {
    const { wrapper } = await factory()
    await wrapper.setData({ viewOnly: false })
    hooks.searches = []
    await wrapper.vm.runSearch()
    await flush(wrapper)
    expect(hooks.searches.at(-1).area).toBe(null)
  })

  it('turns a cloud-cover limit into a predicate the search can prune on', async () => {
    const { wrapper } = await factory()
    await wrapper.setData({ filterValues: { 'eo:cloud_cover': '20' } })
    hooks.searches = []
    await wrapper.vm.runSearch()
    await flush(wrapper)
    const where = hooks.searches.at(-1).where
    expect(JSON.stringify(where)).toContain('"eo:cloud_cover"')
    expect(JSON.stringify(where)).toContain('20')
  })

  it('hands the footprints of its answer to the map', async () => {
    const { wrapper, map } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)
    const drawn = map.calls.footprints.at(-1)
    expect(drawn.features.map(f => f.properties.id)).toEqual(['a', 'b', 'c'])
  })

  // --- The interaction pattern (cng-map-widgets#23) ------------------------

  it('adds a scene when its card is clicked, and marks the icon pressed', async () => {
    const { wrapper, map } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)

    await cards(wrapper)[0].trigger('click', { detail: 1 })
    vi.advanceTimersByTime(300)
    await flush(wrapper)

    expect([...map.added.keys()]).toEqual(['c:a'])
    expect(addIcon(cards(wrapper)[0]).attributes('aria-pressed')).toBe('true')
    expect(cards(wrapper)[0].find('.icon-check').exists()).toBe(true)
  })

  // A click on the card body defers to the click delay, so a second click can
  // still make it a double click. A click on the icon does not wait, and the
  // deferred action from the card body must not go on to undo it.
  it('does not undo an icon click with the card body\'s own deferred click still pending', async () => {
    const { wrapper, map } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)

    await cards(wrapper)[0].trigger('click', { detail: 1 })
    await addIcon(cards(wrapper)[0]).trigger('click')
    await flush(wrapper)
    // The card body's own timer, if still armed, fires here.
    vi.advanceTimersByTime(300)
    await flush(wrapper)

    expect([...map.added.keys()]).toEqual(['c:a'])
    expect(addIcon(cards(wrapper)[0]).attributes('aria-pressed')).toBe('true')
  })

  it('takes the scene off again on the next click of the same card', async () => {
    const { wrapper, map } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)

    await cards(wrapper)[0].trigger('click', { detail: 1 })
    vi.advanceTimersByTime(300)
    await flush(wrapper)
    await cards(wrapper)[0].trigger('click', { detail: 1 })
    vi.advanceTimersByTime(300)
    await flush(wrapper)

    expect([...map.added.keys()]).toEqual([])
    expect(addIcon(cards(wrapper)[0]).attributes('aria-pressed')).toBe('false')
    expect(cards(wrapper)[0].find('.icon-plus').exists()).toBe(true)
  })

  it('goes to the scene on a double click, and adds nothing', async () => {
    const { wrapper, map } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)

    await cards(wrapper)[1].trigger('click', { detail: 1 })
    await cards(wrapper)[1].trigger('click', { detail: 2 })
    await cards(wrapper)[1].trigger('dblclick')
    vi.advanceTimersByTime(300)
    await flush(wrapper)

    expect(map.calls.zooms).toEqual([box(0.1, 0)])
    expect([...map.added.keys()]).toEqual([])
  })

  it('goes to the scene from the card\'s own zoom icon, and adds nothing', async () => {
    const { wrapper, map } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)

    await cards(wrapper)[2].findAll('.scene-icon')[1].trigger('click')
    vi.advanceTimersByTime(300)
    await flush(wrapper)

    expect(map.calls.zooms).toEqual([box(0.2, 0)])
    expect([...map.added.keys()]).toEqual([])
  })

  it('adds the top result under a click on the map', async () => {
    const { wrapper, map } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)

    // Three footprints under one point; the one nearest the top of the list
    // is the one that answers, not whichever was drawn last.
    await wrapper.setProps({ mapClick: { ids: ['c', 'b'], seq: 1 } })
    await flush(wrapper)

    expect([...map.added.keys()]).toEqual(['c:b'])
  })

  it('highlights the scene the pointer is over on the map', async () => {
    const { wrapper, map } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)

    await wrapper.setProps({ mapHover: ['c', 'b'] })
    await flush(wrapper)

    expect(wrapper.vm.hovered).toBe('b')
    const drawn = map.calls.footprints.at(-1)
    expect(drawn.features.find(f => f.properties.id === 'b').properties.hovered).toBe(true)
  })

  it('adds no more than the cap, one scene at a time', async () => {
    hooks.scenes = Array.from({ length: 14 }, (_, i) => scene(`s${i}`, { bbox: box(i / 10, 0) }))
    const { wrapper, map } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)

    await wrapper.vm.addAll()
    await flush(wrapper)

    expect(map.added.size).toBe(10)
    expect([...map.added.keys()][0]).toBe('c:s0')
    expect(wrapper.find('.scene-add-all').text()).toContain('sceneSearch.addTop')
  })

  // A collection change lands while "Add all" is still opening one of its
  // scenes — the same window the collection-change watch test above covers,
  // but mid-loop rather than mid-click. The loop's own bookkeeping must not
  // read this.addingAll, or go on to touch this.layerIds, for a reset() that
  // has already moved the panel on to another collection.
  it('does not throw, or touch the new collection\'s state, when it changes mid "Add all"', async () => {
    hooks.scenes = [scene('s0'), scene('s1', { bbox: box(0.1, 0) })]
    const { wrapper } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)

    let resumeAdd
    hooks.pauseAdd = new Promise(resolve => { resumeAdd = resolve })
    const addAllDone = wrapper.vm.addAll()
    await flush(wrapper)

    hooks.scenes = [scene('z')]
    await wrapper.setProps({ stac: stacFor('other') })
    await flush(wrapper)

    resumeAdd()
    await expect(addAllDone).resolves.toBeUndefined()
    await flush(wrapper)

    expect(wrapper.vm.ready).toBe(true)
    expect(hooks.built).toEqual(['c', 'other'])
    // Nothing the stale "Add all" did after the switch landed in state that
    // now belongs to "other".
    expect(wrapper.vm.layerIds.size).toBe(0)
    expect(wrapper.vm.addingAll).toBe(null)
  })

  it('says which scene could not be drawn, and leaves the rest alone', async () => {
    hooks.failAdd = new Set(['c:a'])
    const { wrapper } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)

    await cards(wrapper)[0].trigger('click', { detail: 1 })
    vi.advanceTimersByTime(300)
    await flush(wrapper)

    expect(cards(wrapper)[0].find('.scene-error').exists()).toBe(true)
    expect(addIcon(cards(wrapper)[0]).attributes('aria-pressed')).toBe('false')
  })

  // A collection page whose id changes is rebuilt around Catalog's own `:key`,
  // which unmounts this panel. A page that keeps its id and replaces its
  // document is not rebuilt, and the panel then has to follow the prop.
  it('builds the search again when the collection changes under it', async () => {
    const { wrapper, map } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)
    await cards(wrapper)[0].trigger('click', { detail: 1 })
    vi.advanceTimersByTime(300)
    await flush(wrapper)
    expect(hooks.built).toEqual(['c'])
    expect([...map.added.keys()]).toEqual(['c:a'])

    hooks.scenes = [scene('z')]
    await wrapper.setProps({ stac: stacFor('other') })
    await flush(wrapper)

    expect(hooks.built).toEqual(['c', 'other'])
    expect(hooks.closed).toEqual(['c'])
    expect(wrapper.vm.ready).toBe(true)
    // The first collection's answer, its scenes and its footprints are gone.
    expect(cards(wrapper)).toHaveLength(0)
    expect([...map.added.keys()]).toEqual([])
    expect(map.calls.cleared).toBe(1)
    expect(map.calls.footprints.at(-1)).toBe(null)

    // And a search now answers for the collection on screen.
    await wrapper.vm.runSearch()
    await flush(wrapper)
    expect(cards(wrapper)).toHaveLength(1)
    await cards(wrapper)[0].trigger('click', { detail: 1 })
    vi.advanceTimersByTime(300)
    await flush(wrapper)
    expect([...map.added.keys()]).toEqual(['other:z'])
  })

  it('ignores a prepare for a collection that has gone', async () => {
    // The first collection's warm is still in flight when the prop changes.
    // Its answer must not land on the panel the second collection owns.
    const { wrapper } = await factory()
    wrapper.vm.ready = false
    const first = wrapper.vm.prepare()
    await wrapper.setProps({ stac: stacFor('second') })
    await flush(wrapper)
    await first

    expect(hooks.built.at(-1)).toBe('second')
    expect(wrapper.vm.ready).toBe(true)
    await wrapper.vm.runSearch()
    await flush(wrapper)
    await cards(wrapper)[0].trigger('click', { detail: 1 })
    vi.advanceTimersByTime(300)
    await flush(wrapper)
    expect(wrapper.vm.added.has('a')).toBe(true)
  })

  it('takes its scenes and its footprints off the map when it closes', async () => {
    const { wrapper, map } = await factory()
    await wrapper.vm.runSearch()
    await flush(wrapper)
    wrapper.unmount()

    expect(map.calls.cleared).toBe(1)
    expect(map.calls.footprints.at(-1)).toBe(null)
  })
})

describe('SceneSearch over a wall-to-wall mosaic', () => {
  beforeEach(() => {
    // A tiling: one picture per place, which the mosaic already draws whole.
    hooks.scenes = [scene('a', { bbox: box(0, 0) }), scene('b', { bbox: box(1, 0) }), scene('c', { bbox: box(2, 0) })]
    hooks.searches = []
    hooks.specs = []
    hooks.failAdd = new Set()
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('offers no per-scene layer, and says why', async () => {
    const { wrapper } = await factory({ hasMosaic: true })
    await wrapper.vm.runSearch()
    await flush(wrapper)

    expect(wrapper.vm.canAddLayers).toBe(false)
    expect(cards(wrapper)[0].find('[aria-pressed]').exists()).toBe(false)
    expect(wrapper.find('.scene-add-all').exists()).toBe(false)
    expect(wrapper.find('.scene-search-note').text()).toBe('sceneSearch.mosaicNote')
  })

  it('takes the map to the result a reader chooses, on the card and on the map', async () => {
    const { wrapper, map } = await factory({ hasMosaic: true })
    await wrapper.vm.runSearch()
    await flush(wrapper)

    await cards(wrapper)[1].trigger('click', { detail: 1 })
    vi.advanceTimersByTime(300)
    await flush(wrapper)
    await wrapper.setProps({ mapClick: { ids: ['c'], seq: 1 } })
    await flush(wrapper)

    expect(map.calls.zooms).toEqual([box(1, 0), box(2, 0)])
    expect([...map.added.keys()]).toEqual([])
  })

  it('still draws the footprints of its answer', async () => {
    const { wrapper, map } = await factory({ hasMosaic: true })
    await wrapper.vm.runSearch()
    await flush(wrapper)
    expect(map.calls.footprints.at(-1).features).toHaveLength(3)
  })
})

describe('SceneSearch on a collection it cannot search', () => {
  it('says so rather than failing', async () => {
    const map = makeMapApi()
    const wrapper = mount(SceneSearch, {
      props: { stac: { type: 'Collection', id: 'c', getAssets: () => [] }, mapApi: map.api },
      global: {
        mocks: { $t: key => key, $te: () => false, $i18n: { locale: 'en' } },
        stubs: { BFormCheckbox: true, BIconCheckLg: true, BIconPlusLg: true, BIconZoomIn: true },
      },
    })
    await flush(wrapper)
    expect(wrapper.find('.scene-search-error').text()).toContain('sceneSearch.unsupported')
  })
})
