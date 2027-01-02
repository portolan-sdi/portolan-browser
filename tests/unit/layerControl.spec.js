import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import LayerControl from '../../src/components/maps/LayerControl.vue'

// The control renders its list inside a popover that loads asynchronously and
// teleports. Stub it down to its slot so the test can read the markup, and
// drive `update()` the way the popover's @show does.
const factory = async (overlays, overflow = 0) => {
  const stacLayer = {
    getFootprintLayerIds: () => [],
    getChildrenLayerIds: () => [],
    getAssetOverlays: () => overlays,
    getCogOverflowCount: () => overflow,
    setCogVisible: () => {},
    setOverlayVisible: vi.fn(),
  }
  const wrapper = mount(LayerControl, {
    props: { basemaps: [], activeBasemapIndex: 0, stacLayer },
    global: {
      mocks: { $t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key) },
      stubs: {
        BPopover: { template: '<div><slot /></div>' },
        BFormCheckbox: { template: '<label><slot /></label>' },
        BIconLayersFill: true,
      },
    },
  })
  await wrapper.setProps({ map: {} })  // the watcher assigns the popover target
  wrapper.vm.update()
  await wrapper.vm.$nextTick()
  return wrapper
}

const cogOverlay = (legend) => ({
  id: 'mask', title: '3-class mask', type: 'deckgl', visible: true, legend,
})

describe('LayerControl legend', () => {
  it('lists one swatch row per class under the layer', async () => {
    const wrapper = await factory([cogOverlay([
      { color: 'rgb(0, 158, 115)', label: 'field' },
      { color: 'rgb(213, 94, 0)', label: 'boundary' },
    ])])
    const rows = wrapper.findAll('.layer-legend li')
    expect(rows).toHaveLength(2)
    expect(rows.map(r => r.text())).toEqual(['field', 'boundary'])
    expect(rows[0].find('.legend-swatch').attributes('style'))
      .toContain('background-color: rgb(0, 158, 115)')
  })

  it('renders no list at all for a layer with no legend', async () => {
    const wrapper = await factory([cogOverlay([])])
    expect(wrapper.find('.layer-legend').exists()).toBe(false)
  })

  it('renders no list for an overlay that carries no legend field', async () => {
    const wrapper = await factory([
      { id: 'vec', title: 'Vector', type: 'maplibre', visible: true, layerIds: ['a'] },
    ])
    expect(wrapper.find('.layer-legend').exists()).toBe(false)
  })

  it('renders a class name as text, never as markup', async () => {
    const wrapper = await factory([cogOverlay([
      { color: 'rgb(1, 2, 3)', label: '<img src=x onerror=alert(1)>' },
    ])])
    const row = wrapper.find('.layer-legend li')
    expect(row.find('img').exists()).toBe(false)
    expect(row.text()).toContain('<img src=x onerror=alert(1)>')
  })
})

describe('LayerControl overflow', () => {
  it('says how many COG assets the cap left out', async () => {
    const wrapper = await factory([cogOverlay([])], 3)
    const line = wrapper.find('.layer-overflow')
    expect(line.exists()).toBe(true)
    expect(line.text()).toBe('mapping.layers.overflow:{"count":3}')
  })

  it('renders no overflow line when every asset is listed', async () => {
    const wrapper = await factory([cogOverlay([])], 0)
    expect(wrapper.find('.layer-overflow').exists()).toBe(false)
  })
})

describe('LayerControl asset toggles', () => {
  it('records an asset overlay toggle on the map layer', async () => {
    const overlay = { id: 'stac-tile-1', title: 'Fields 2025', type: 'maplibre', asset: true, visible: false, layerIds: ['a'] }
    const wrapper = await factory([overlay])
    wrapper.vm.toggleOverlay(overlay, true)
    expect(wrapper.props('stacLayer').setOverlayVisible).toHaveBeenCalledWith('stac-tile-1', true)
  })
})

// The footprints over a server mosaic sit over the imagery, thin as they are,
// so the reader gets a row of their own to switch them off.
describe('LayerControl mosaic footprints', () => {
  const footprintLayer = async ({ ids, visibility = 'visible' }) => {
    const set = []
    const map = {
      getLayer: id => ({ id }),
      getLayoutProperty: () => visibility,
      setLayoutProperty: (id, prop, value) => set.push([id, prop, value]),
    }
    const stacLayer = {
      getFootprintLayerIds: () => [],
      getChildrenLayerIds: () => [],
      getMosaicFootprintLayerIds: () => ids,
      getAssetOverlays: () => [],
      getCogOverflowCount: () => 0,
      setCogVisible: () => {},
      setOverlayVisible: vi.fn(),
    }
    // Mounted without `map`, as the other factory is: the watcher that gives
    // the popover its target only fires on the change.
    const wrapper = mount(LayerControl, {
      props: { basemaps: [], activeBasemapIndex: 0, stacLayer },
      global: {
        mocks: { $t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key) },
        stubs: {
          BPopover: { template: '<div><slot /></div>' },
          BFormCheckbox: { template: '<label><slot /></label>' },
          BIconLayersFill: true,
        },
      },
    })
    await wrapper.setProps({ map })
    wrapper.vm.update()
    await wrapper.vm.$nextTick()
    return { wrapper, set }
  }

  it('offers a row for the footprints of a mosaiced collection', async () => {
    const { wrapper } = await footprintLayer({ ids: ['fp-fill', 'fp-line'] })
    expect(wrapper.text()).toContain('mapping.layers.sceneFootprints')
  })

  it('offers no row where no mirror has been read', async () => {
    const { wrapper } = await footprintLayer({ ids: [] })
    expect(wrapper.text()).not.toContain('mapping.layers.sceneFootprints')
  })

  it('switches every footprint layer off together', async () => {
    const { wrapper, set } = await footprintLayer({ ids: ['fp-fill', 'fp-line'] })
    const row = wrapper.vm.overlayLayers.find(l => l.id === 'mosaic-footprints')

    expect(row.visible).toBe(true)
    wrapper.vm.toggleOverlay(row, false)

    expect(set).toEqual([
      ['fp-fill', 'visibility', 'none'],
      ['fp-line', 'visibility', 'none'],
    ])
    expect(row.visible).toBe(false)
  })

  it('reads a switched-off tier as switched off', async () => {
    const { wrapper } = await footprintLayer({ ids: ['fp-fill'], visibility: 'none' })
    const row = wrapper.vm.overlayLayers.find(l => l.id === 'mosaic-footprints')
    expect(row.visible).toBe(false)
  })
})

// A Zarr variable whose own metadata already proves the map would refuse it is
// listed, but greyed and unclickable, with the reason in the row's tooltip.
// The map notices stay the backstop for what only opening the store reveals.
describe('LayerControl refused variables', () => {
  // The shared factory stubs BFormCheckbox down to a bare <label>, so any
  // attribute the control passes lands on that label rather than on an input.
  // These tests are about where `aria-disabled` and `aria-describedby` end up,
  // so the stub here mirrors what bootstrap-vue-next 0.42 actually renders:
  // inheritAttrs off, the undeclared attrs merged onto the <input>.
  const faithfulCheckbox = {
    inheritAttrs: false,
    template: '<div class="form-check"><input type="checkbox" class="form-check-input" v-bind="$attrs"><label class="form-check-label"><slot /></label></div>',
  }

  const refusedWrapper = async (overlays) => {
    const stacLayer = {
      getFootprintLayerIds: () => [],
      getChildrenLayerIds: () => [],
      getAssetOverlays: () => overlays,
      getCogOverflowCount: () => 0,
      setCogVisible: vi.fn(),
      setOverlayVisible: vi.fn(),
    }
    const wrapper = mount(LayerControl, {
      props: { basemaps: [], activeBasemapIndex: 0, stacLayer },
      global: {
        mocks: { $t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key) },
        stubs: {
          BPopover: { template: '<div><slot /></div>' },
          BFormCheckbox: faithfulCheckbox,
          BIconLayersFill: true,
        },
      },
    })
    await wrapper.setProps({ map: {} })
    wrapper.vm.update()
    await wrapper.vm.$nextTick()
    return wrapper
  }

  const zarrOverlay = (refusal) => ({
    id: 'zarr:store:temperature_2m',
    title: '2 metre temperature',
    type: 'deckgl',
    visible: false,
    legend: [],
    ...(refusal ? { refusal } : {}),
  })

  it('greys the row of a variable chunked past the amplification cap', async () => {
    const wrapper = await factory([zarrOverlay({ reason: 'heavy', factor: 1440 })])
    const row = wrapper.find('.layer-row')
    expect(row.classes()).toContain('layer-refused')
    expect(row.attributes('title')).toBe('readiness.refusal.heavy:{"factor":"1,440"}')
  })

  it('marks the refused checkbox aria-disabled rather than disabling it', async () => {
    // Disabling the input would drop it out of the tab order, and the reason is
    // what a keyboard reader came to the row for.
    const wrapper = await refusedWrapper([zarrOverlay({ reason: 'grid' })])
    const input = wrapper.find('.layer-row input')
    expect(input.attributes('aria-disabled')).toBe('true')
    expect(input.attributes('disabled')).toBeUndefined()
  })

  // `title` on an ancestor is a mouse tooltip, not part of the accessible
  // description: the accname computation reads `title` off the element itself
  // and never inherits it. So the reason is also rendered, visually hidden,
  // and pointed at from the input — the pattern ShowOnMapToggle.vue uses.
  it('describes the refused checkbox with the reason, from the input itself', async () => {
    const wrapper = await refusedWrapper([zarrOverlay({ reason: 'heavy', factor: 1440 })])
    const describedBy = wrapper.find('.layer-row input').attributes('aria-describedby')
    expect(describedBy).toBeTruthy()

    const note = wrapper.find(`#${CSS.escape(describedBy)}`)
    expect(note.exists()).toBe(true)
    expect(note.classes()).toContain('visually-hidden')
    expect(note.text()).toBe('readiness.refusal.heavy:{"factor":"1,440"}')
  })

  it('gives each refused row its own description id', async () => {
    const wrapper = await refusedWrapper([
      { ...zarrOverlay({ reason: 'grid' }), id: 'zarr:store:a' },
      { ...zarrOverlay({ reason: 'codec', codec: 'imagecodecs_jpegxl' }), id: 'zarr:store:b' },
    ])
    const ids = wrapper.findAll('.layer-row input').map(i => i.attributes('aria-describedby'))
    expect(new Set(ids).size).toBe(2)
  })

  it('points a drawable row at no description at all', async () => {
    const wrapper = await refusedWrapper([zarrOverlay(null)])
    expect(wrapper.find('.layer-row input').attributes('aria-describedby')).toBeUndefined()
    expect(wrapper.find('.visually-hidden').exists()).toBe(false)
  })

  it('names the codec a refused variable needs', async () => {
    const wrapper = await factory([zarrOverlay({ reason: 'codec', codec: 'imagecodecs_jpegxl' })])
    expect(wrapper.find('.layer-row').attributes('title'))
      .toBe('readiness.refusal.codec:{"codec":"imagecodecs_jpegxl"}')
  })

  it('will not switch a refused variable on', async () => {
    const overlay = zarrOverlay({ reason: 'heavy', factor: 1440 })
    const wrapper = await factory([overlay])
    const setCogVisible = vi.fn()
    wrapper.props('stacLayer').setCogVisible = setCogVisible

    wrapper.vm.toggleOverlay(overlay, true)

    expect(setCogVisible).not.toHaveBeenCalled()
    expect(overlay.visible).toBe(false)
  })

  it('swallows the click that would have toggled a refused row', async () => {
    const wrapper = await factory([zarrOverlay({ reason: 'heavy', factor: 1440 })])
    let prevented = false
    wrapper.vm.blockRefused(zarrOverlay({ reason: 'heavy', factor: 1440 }), {
      preventDefault: () => { prevented = true },
    })
    expect(prevented).toBe(true)
    expect(wrapper.vm.blockRefused(zarrOverlay(null), {
      preventDefault: () => { prevented = 'again' },
    })).toBeUndefined()
    expect(prevented).toBe(true)
  })

  it('leaves a variable with no refusal exactly as it was', async () => {
    const overlay = zarrOverlay(null)
    const wrapper = await factory([overlay])
    const row = wrapper.find('.layer-row')
    expect(row.classes()).not.toContain('layer-refused')
    expect(row.attributes('title')).toBeUndefined()
    expect(row.find('label').attributes('aria-disabled')).toBeUndefined()

    wrapper.vm.toggleOverlay(overlay, true)
    expect(overlay.visible).toBe(true)
  })
})
