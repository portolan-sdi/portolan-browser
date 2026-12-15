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
