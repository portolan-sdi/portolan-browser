import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import SnapshotPicker from '../../src/components/maps/SnapshotPicker.vue'
import en from '../../src/locales/en/texts.json'

const snapshots = [{ id: '2', label: 'newer · 2' }, { id: '1', label: 'older · 1' }]
const picker = props => mount(SnapshotPicker, {
  props: { snapshots, onMapId: '2', ...props },
  global: { plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })] },
})

describe('SnapshotPicker', () => {
  it('shows an icon button and keeps the list closed', () => {
    const wrapper = picker()

    expect(wrapper.find('.snapshot-toggle').attributes('title')).toBe('Iceberg snapshot for the map')
    expect(wrapper.find('.snapshot-list').exists()).toBe(false)
  })

  it('lists the snapshots when the icon is clicked, and marks the selected one', async () => {
    const wrapper = picker()

    await wrapper.find('.snapshot-toggle').trigger('click')

    expect(wrapper.findAll('.snapshot-option').map(o => o.text())).toEqual(['newer · 2 (on the map)', 'older · 1'])
    expect(wrapper.find('.snapshot-option.selected').text()).toBe('newer · 2 (on the map)')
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

  it('shows no header when the map draws the table', async () => {
    const wrapper = picker()
    await wrapper.find('.snapshot-toggle').trigger('click')

    expect(wrapper.find('.snapshot-header').exists()).toBe(false)
  })

  describe('when the map draws tiles', () => {
    it('shows, heads the list with the override, and marks no snapshot', async () => {
      const wrapper = picker({ tilesShown: true, onMapId: '' })
      await wrapper.find('.snapshot-toggle').trigger('click')

      expect(wrapper.find('.snapshot-header').text()).toBe('Override PMTiles and show a specific Iceberg snapshot')
      expect(wrapper.find('.snapshot-option.selected').exists()).toBe(false)
    })

    it('emits the default snapshot too, so the table replaces the tiles', async () => {
      const wrapper = picker({ tilesShown: true, onMapId: '' })
      await wrapper.find('.snapshot-toggle').trigger('click')

      await wrapper.findAll('.snapshot-option')[0].trigger('click')

      expect(wrapper.emitted('select')).toEqual([['2']])
    })

    it('shows for a table with one snapshot', () => {
      expect(picker({ snapshots: [snapshots[0]], tilesShown: true, onMapId: '' }).find('.map-snapshotpicker').exists()).toBe(true)
    })
  })

  describe('when the map draws a snapshot in place of tiles', () => {
    it('starts the list with a PMTiles entry', async () => {
      const wrapper = picker({ tilesAvailable: true })
      await wrapper.find('.snapshot-toggle').trigger('click')

      const options = wrapper.findAll('.snapshot-option')
      expect(options[0].text()).toBe('PMTiles')
      expect(options[0].classes()).toContain('snapshot-tiles')
      expect(wrapper.find('.snapshot-option.selected').text()).toBe('newer · 2 (on the map)')
    })

    it('emits show-tiles and closes when the PMTiles entry is chosen', async () => {
      const wrapper = picker({ tilesAvailable: true })
      await wrapper.find('.snapshot-toggle').trigger('click')

      await wrapper.find('.snapshot-tiles').trigger('click')

      expect(wrapper.emitted('show-tiles')).toHaveLength(1)
      expect(wrapper.emitted('select')).toBeUndefined()
      expect(wrapper.find('.snapshot-list').exists()).toBe(false)
    })

    it('shows for a table with one snapshot, so the tiles can come back', () => {
      expect(picker({ snapshots: [snapshots[0]], tilesAvailable: true }).find('.map-snapshotpicker').exists()).toBe(true)
    })
  })

  it('has no PMTiles entry while the tiles are on the map', async () => {
    const wrapper = picker({ tilesAvailable: true, tilesShown: true, onMapId: '' })
    await wrapper.find('.snapshot-toggle').trigger('click')

    expect(wrapper.find('.snapshot-tiles').exists()).toBe(false)
  })

  it('marks no snapshot when the map draws none, for example after a failed map read', async () => {
    const wrapper = picker({ onMapId: '', tilesAvailable: true })
    await wrapper.find('.snapshot-toggle').trigger('click')

    expect(wrapper.find('.snapshot-option.selected').exists()).toBe(false)
    expect(wrapper.find('.snapshot-tiles').exists()).toBe(true)
  })
})
