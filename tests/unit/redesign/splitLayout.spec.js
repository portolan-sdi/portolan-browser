import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import SplitLayout, { clampDrawer, DEFAULT_DRAWER, MIN_DRAWER, MIN_MAP } from '../../../src/components/layout/SplitLayout.vue'

const global = { mocks: { $t: key => key } }

describe('clampDrawer', () => {
  it('keeps the table between its minimum and what leaves the map its minimum', () => {
    expect(clampDrawer(10, 800)).toBe(MIN_DRAWER)
    expect(clampDrawer(700, 800)).toBe(800 - MIN_MAP)
    expect(clampDrawer(300.4, 800)).toBe(300)
  })
})

describe('SplitLayout drawer', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => vi.unstubAllGlobals())

  const factory = () => mount(SplitLayout, {
    slots: { panel: '<p>panel</p>', stage: '<p>map</p>', drawer: '<div class="drawer">table</div>' },
    global
  })

  it('gives the table its default height and offers a separator', () => {
    const wrapper = factory()
    const handle = wrapper.find('.drawer-resizer')
    expect(handle.attributes('role')).toBe('separator')
    expect(handle.attributes('aria-valuenow')).toBe(String(DEFAULT_DRAWER))
    expect(wrapper.find('.stage').attributes('style')).toContain(`--pb-drawer-height: ${DEFAULT_DRAWER}px`)
  })

  it('changes the height with the arrow keys and keeps it', async () => {
    const wrapper = factory()
    wrapper.vm.stageHeight = 800
    const handle = wrapper.find('.drawer-resizer')
    await handle.trigger('keydown', { key: 'ArrowUp' })
    expect(wrapper.vm.drawerHeight).toBe(DEFAULT_DRAWER + 24)
    await handle.trigger('keydown', { key: 'End' })
    expect(wrapper.vm.drawerHeight).toBe(MIN_DRAWER)
    await handle.trigger('keydown', { key: 'Home' })
    expect(wrapper.vm.drawerHeight).toBe(800 - MIN_MAP)
    expect(factory().vm.drawerHeight).toBe(800 - MIN_MAP)
  })

  it('applies at most one resize per animation frame while dragging', async () => {
    const frames = []
    vi.stubGlobal('requestAnimationFrame', cb => frames.push(cb))
    vi.stubGlobal('cancelAnimationFrame', () => {})
    const wrapper = factory()
    wrapper.vm.stageHeight = 800
    await wrapper.find('.drawer-resizer').trigger('pointerdown', { button: 0, clientY: 500 })
    const move = clientY => {
      const event = new Event('pointermove')
      event.clientY = clientY
      window.dispatchEvent(event)
    }
    move(490)
    move(460)
    // Two moves share one frame, and nothing resizes before the frame runs.
    expect(frames).toHaveLength(1)
    expect(wrapper.vm.drawerHeight).toBe(DEFAULT_DRAWER)
    frames[0]()
    expect(wrapper.vm.drawerHeight).toBe(DEFAULT_DRAWER + 40)
    window.dispatchEvent(new Event('pointerup'))
    expect(wrapper.vm.drawerHeight).toBe(DEFAULT_DRAWER + 40)
    wrapper.unmount()
  })

  it('offers no separator without a drawer', () => {
    const wrapper = mount(SplitLayout, { slots: { panel: '<p>panel</p>', stage: '<p>map</p>' }, global })
    expect(wrapper.find('.drawer-resizer').exists()).toBe(false)
  })
})
