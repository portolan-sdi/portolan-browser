import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import MapLegend from '../../../src/components/maps/MapLegend.vue'
import LayerControl from '../../../src/components/maps/LayerControl.vue'

vi.mock('../../../src/components/maps/StacMapLayer.js', () => ({ default: class {} }))

const global = { mocks: { $t: key => key }, stubs: { 'b-form-radio-group': true, 'b-form-radio': true, 'b-form-checkbox': true, 'b-icon-layers-fill': true, 'b-icon-zoom-in': true } }

const legend = [{ color: '#f00', label: 'One' }, { color: '#0f0', label: 'Two' }]
const styles = [{ title: 'Land use' }, { title: 'Density' }]

describe('MapLegend', () => {
  it('names the only style in its title', () => {
    const wrapper = mount(MapLegend, { props: { title: 'Land use', legend, styles: [styles[0]] }, global })
    expect(wrapper.find('select').exists()).toBe(false)
    expect(wrapper.find('header b').text()).toBe('Land use')
  })

  it('turns the title into a style picker when there are several styles', async () => {
    const wrapper = mount(MapLegend, { props: { legend, styles, activeIndex: 0 }, global })
    const select = wrapper.find('select')
    expect(select.findAll('option').map(o => o.text())).toEqual(['Land use', 'Density'])
    await select.setValue('1')
    expect(wrapper.emitted('select-style')).toEqual([[1]])
  })

  it('shows the layers only after the layers button is pressed', async () => {
    const wrapper = mount(MapLegend, {
      props: { legend, styles },
      slots: { layers: '<p class="layer-slot">layers</p>' },
      global
    })
    const button = wrapper.find('.layers-btn')
    expect(button.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.layer-slot').exists()).toBe(false)
    await button.trigger('click')
    expect(button.attributes('aria-expanded')).toBe('true')
    expect(wrapper.find('.layer-slot').exists()).toBe(true)
  })

  it('folds the legend', async () => {
    const wrapper = mount(MapLegend, { props: { legend }, global })
    expect(wrapper.findAll('.legend-items li')).toHaveLength(2)
    await wrapper.find('.legend-fold').trigger('click')
    expect(wrapper.find('.legend-items').exists()).toBe(false)
  })
})

describe('LayerControl embedded', () => {
  const stacLayer = {
    getCogOverflowCount: () => 0,
    getFootprintLayerIds: () => [],
    getChildrenLayerIds: () => [],
    getAssetOverlays: () => [{ id: 'a', title: 'Tiles', visible: true, asset: {} }]
  }

  it('renders the list in place, without a button, and reads the layers at once', () => {
    const wrapper = mount(LayerControl, {
      props: { embedded: true, stacLayer, basemaps: [{ title: 'A' }, { title: 'B' }] },
      global
    })
    expect(wrapper.find('button.layer-btn').exists()).toBe(false)
    expect(wrapper.find('.layer-embedded .layercontrol').exists()).toBe(true)
    expect(wrapper.vm.overlayLayers.map(l => l.title)).toEqual(['Tiles'])
  })

  it('re-reads the layers when the layer reports a change', async () => {
    // The layer is markRaw in MapView, so a change inside it reaches the list
    // only through the revision counter.
    const overlays = []
    const layer = { ...stacLayer, getAssetOverlays: () => overlays }
    const wrapper = mount(LayerControl, { props: { embedded: true, stacLayer: layer, layerRevision: 0 }, global })
    expect(wrapper.vm.overlayLayers).toEqual([])
    overlays.push({ id: 'a', title: 'Tiles', visible: true, asset: {} })
    await wrapper.setProps({ layerRevision: 1 })
    expect(wrapper.vm.overlayLayers.map(l => l.title)).toEqual(['Tiles'])
  })

  it('keeps the button when it is not embedded', () => {
    const wrapper = mount(LayerControl, { props: { stacLayer }, global })
    expect(wrapper.find('button.layer-btn').exists()).toBe(true)
  })
})
