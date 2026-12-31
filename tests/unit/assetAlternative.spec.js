// The shape of one asset's card: where the format offer sits relative to the
// download actions, and whether the asset's metadata is open to begin with.

import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { createStore } from 'vuex'

import AssetAlternative from '../../src/components/AssetAlternative.vue'
import en from '../../src/locales/en/texts.json'

const asset = {
  href: 'https://data.test/places.parquet',
  type: 'application/vnd.apache.parquet',
  description: 'Every place.',
}

const card = (props = {}) => mount(AssetAlternative, {
  props: { asset, ...props },
  slots: { formats: '<div class="formats-stub" />' },
  global: {
    plugins: [
      createI18n({ legacy: true, locale: 'en', messages: { en } }),
      createStore({ state: { uiLanguage: 'en' } }),
    ],
    stubs: { HrefActions: true, MetadataGroups: true, Description: true },
  },
})

describe('AssetAlternative groups the formats with the download', () => {
  it('renders the formats slot inside the actions group', () => {
    expect(card().find('.get-data .formats-stub').exists()).toBe(true)
  })
})

describe('AssetAlternative keeps the panel card short', () => {
  // The Files panel shows one of these per file, and the asset's metadata runs
  // to a full-width checksum field. Compact puts it behind one press.
  it('hides the metadata behind a closed disclosure when compact', () => {
    const details = card({ compact: true }).find('details')
    expect(details.exists()).toBe(true)
    expect(details.attributes('open')).toBeUndefined()
  })

  it('shows the metadata outright by default', () => {
    const wrapper = card()
    expect(wrapper.find('details').exists()).toBe(false)
    expect(wrapper.find('metadata-groups-stub').exists()).toBe(true)
  })
})
