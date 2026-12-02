import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import SnapshotPicker from '../../src/components/maps/SnapshotPicker.vue'
import en from '../../src/locales/en/texts.json'

const snapshots = [{ id: '2', label: 'newer · 2' }, { id: '1', label: 'older · 1' }]
const picker = props => mount(SnapshotPicker, {
  props: { snapshots, selected: '2', ...props },
  global: { plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })] },
})

describe('SnapshotPicker', () => {
  it('shows an icon button and keeps the list closed', () => {
    const wrapper = picker()

    expect(wrapper.find('.snapshot-toggle').attributes('title')).toBe('Iceberg snapshot')
    expect(wrapper.find('.snapshot-list').exists()).toBe(false)
  })

  it('lists the snapshots when the icon is clicked, and marks the selected one', async () => {
    const wrapper = picker()

    await wrapper.find('.snapshot-toggle').trigger('click')

    expect(wrapper.findAll('.snapshot-option').map(o => o.text())).toEqual(['newer · 2', 'older · 1'])
    expect(wrapper.find('.snapshot-option.selected').text()).toBe('newer · 2')
  })

  it('emits the chosen snapshot and closes', async () => {
    const wrapper = picker()
    await wrapper.find('.snapshot-toggle').trigger('click')

    await wrapper.findAll('.snapshot-option')[1].trigger('click')

    expect(wrapper.emitted('select')).toEqual([['1']])
    expect(wrapper.find('.snapshot-list').exists()).toBe(false)
  })

  it('emits nothing when the selected snapshot is chosen again', async () => {
    const wrapper = picker()
    await wrapper.find('.snapshot-toggle').trigger('click')

    await wrapper.findAll('.snapshot-option')[0].trigger('click')

    expect(wrapper.emitted('select')).toBeUndefined()
  })

  it('hides when the table has one snapshot, because there is nothing to choose', () => {
    expect(picker({ snapshots: [snapshots[0]] }).find('.map-snapshotpicker').exists()).toBe(false)
  })
})
