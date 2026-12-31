import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ShowOnMapToggle from '../../src/components/ShowOnMapToggle.vue'
import en from '../../src/locales/en/texts.json'

const pmtiles = { href: 'https://example.com/a.pmtiles', type: 'application/vnd.pmtiles' }
const tilejson = { href: 'https://example.com/tiles.json', type: 'application/json', roles: ['tiles'] }
const table = { href: 'https://example.com/t/metadata/v1.metadata.json', type: 'application/vnd.apache.iceberg+json' }
const toggle = props => mount(ShowOnMapToggle, {
  props,
  global: { plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })] },
})

describe('ShowOnMapToggle', () => {
  it('does not show without tiles', () => {
    expect(toggle({ assets: [table] }).find('.show-on-map').exists()).toBe(false)
  })

  it('starts clear, and says in italics that the map shows the PMTiles', () => {
    const wrapper = toggle({ assets: [table, pmtiles] })

    expect(wrapper.find('label').text()).toBe('Show on map')
    expect(wrapper.find('input').element.checked).toBe(false)
    expect(wrapper.find('em.show-on-map-state .show-on-map-current').text()).toBe('(Currently showing PMTiles)')
  })

  it('says the PMTiles while the box is set and no query shows yet', () => {
    const wrapper = toggle({ assets: [table, pmtiles], modelValue: true, showingQuery: false })
    expect(wrapper.find('.show-on-map-current').text()).toBe('(Currently showing PMTiles)')
  })

  it('says the query when the map shows it', () => {
    const wrapper = toggle({ assets: [table, pmtiles], modelValue: true, showingQuery: true })
    expect(wrapper.find('.show-on-map-current').text()).toBe('(Showing query)')
  })

  // The map used to claim the PMTiles while the layer held a query with
  // nothing in it, which read as the box having done nothing at all.
  it('says the rows are reading while the run is in flight', () => {
    const wrapper = toggle({
      assets: [table, pmtiles], modelValue: true, showingQuery: false, drawnRows: -1,
    })
    expect(wrapper.find('.show-on-map-current').text()).toBe('(Loading rows)')
  })

  // A result on the map with no shape in it is the map's own notice to give,
  // and it gives it with the numbers behind it (see MapView.vectorNoticeText).
  // Two messages about one empty map is one too many.
  it('leaves an empty result on the map to the map notice', () => {
    const wrapper = toggle({
      assets: [table, pmtiles], modelValue: true, showingQuery: true, drawnRows: 0,
    })
    expect(wrapper.find('.show-on-map-current').text()).toBe('(Showing query)')
  })

  // Nothing of the read reached the map at all, which is what a failed read
  // leaves behind. The map posts no notice for that, so the box says it.
  it('says there is nothing to show when nothing reached the map', () => {
    const wrapper = toggle({
      assets: [table, pmtiles], modelValue: true, showingQuery: false, drawnRows: 0,
    })
    expect(wrapper.find('.show-on-map-current').text()).toBe('(Nothing to show)')
  })

  it('says the tiles again once the reader clears the box, rows or not', () => {
    const wrapper = toggle({
      assets: [table, pmtiles], modelValue: false, showingQuery: false, drawnRows: -1,
    })
    expect(wrapper.find('.show-on-map-current').text()).toBe('(Currently showing PMTiles)')
  })

  it('says the PMTiles when the box is clear, whatever the map drew before', () => {
    const wrapper = toggle({ assets: [table, pmtiles], modelValue: false, showingQuery: true })
    expect(wrapper.find('.show-on-map-current').text()).toBe('(Currently showing PMTiles)')
  })

  it('says tiles when the map draws other tiles than PMTiles', () => {
    const wrapper = toggle({ assets: [table, pmtiles, tilejson], modelValue: false })
    expect(wrapper.find('.show-on-map-current').text()).toBe('(Currently showing tiles)')
  })

  it('sends the new value', async () => {
    const wrapper = toggle({ assets: [table, pmtiles] })

    await wrapper.find('input').setValue(true)

    expect(wrapper.emitted('update:modelValue')).toEqual([[true]])
  })
})
