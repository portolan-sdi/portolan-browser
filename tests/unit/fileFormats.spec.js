// The Files panel's "other formats" offer: whether it appears at all, which
// of its two shapes it takes, and which file it would actually convert.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { createStore } from 'vuex'

import FileFormats from '../../src/components/panel/FileFormats.vue'
import CONFIG from '../../src/merged-config.js'
import en from '../../src/locales/en/texts.json'
import { describeDataset } from '../../src/utils/download/descriptor.js'

// The authoritative derivation is `@cngeo/extract-core`'s, behind a dynamic
// import. The panel's own job is which asset it hands over, so that is what
// the fake descriptor echoes back.
vi.mock('../../src/utils/download/descriptor.js', () => ({
  describeDataset: vi.fn((data, { assetKey } = {}) => ({
    supported: true,
    descriptor: { source: { kind: 'parquet', url: `https://data.test/${assetKey}.parquet` } },
  })),
}))

const KEYS = ['downloadFormats', 'downloadSmallBytes', 'downloadSmallPolygonBytes']
const held = Object.fromEntries(KEYS.map(key => [key, CONFIG[key]]))

const assetOf = (key, overrides = {}) => ({
  href: `https://data.test/${key}.parquet`,
  type: 'application/vnd.apache.parquet',
  roles: ['data'],
  'file:size': 1048576,
  getKey: () => key,
  ...overrides,
})

const dialogStub = {
  name: 'DownloadDialog',
  props: ['modelValue', 'scope', 'explain', 'title', 'plan', 'rowCount', 'schema', 'preferFormat', 'echo'],
  template: '<div class="dialog-stub" />',
}

const panel = (asset, data = { title: 'Places' }) => mount(FileFormats, {
  props: { asset },
  global: {
    plugins: [
      createI18n({ legacy: true, locale: 'en', messages: { en } }),
      createStore({ state: { data } }),
    ],
    stubs: { DownloadDialog: dialogStub },
  },
})

beforeEach(() => {
  describeDataset.mockClear()
})

afterEach(() => {
  for (const key of KEYS) {CONFIG[key] = held[key]}
})

describe('FileFormats honours downloadFormats', () => {
  // The switch that turns the whole feature off. docs/options.md promises the
  // reader is then left with the plain download of the published file.
  it('offers nothing at all when a deployment set it to false', () => {
    CONFIG.downloadFormats = false
    expect(panel(assetOf('a')).find('.file-formats').exists()).toBe(false)
  })

  it('offers the two format buttons for a small file by default', () => {
    const wrapper = panel(assetOf('a'))
    expect(wrapper.findAll('button').map(button => button.text()))
      .toEqual(['GeoJSON', 'GeoPackage', 'More formats…'])
  })
})

describe('FileFormats validates the size thresholds it is configured with', () => {
  // `downloadSmallBytes: 0` would otherwise make every file large, which puts
  // every dataset behind explain mode and offers no format at all up front.
  it.each([0, -1, 'lots'])('ignores %p and keeps the default threshold', (value) => {
    CONFIG.downloadSmallBytes = value
    expect(panel(assetOf('a')).findAll('button').map(button => button.text()))
      .toEqual(['GeoJSON', 'GeoPackage', 'More formats…'])
  })

  it('still calls a file over a real threshold large', () => {
    CONFIG.downloadSmallBytes = 1024
    expect(panel(assetOf('a')).findAll('button').map(button => button.text()))
      .toEqual(['Other formats…'])
  })
})

describe('FileFormats names the asset the reader is looking at', () => {
  // `asset` is a prop, and FileRow hands over whichever alternate is current.
  // `open()` keeps a plan it has already built, so without this the reader
  // switches distribution, presses GeoPackage, and downloads the first one.
  it('rebuilds the plan when the asset changes under it', async () => {
    const wrapper = panel(assetOf('first'))
    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()
    expect(wrapper.vm.plan.dataset.source.url).toBe('https://data.test/first.parquet')

    await wrapper.setProps({ asset: assetOf('second') })
    expect(wrapper.vm.plan).toBeNull()
    expect(wrapper.vm.echo).toBeNull()

    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()
    expect(wrapper.vm.plan.dataset.source.url).toBe('https://data.test/second.parquet')
    expect(wrapper.vm.echo.dataset.source.url).toBe('https://data.test/second.parquet')
  })

  it('builds the plan once for one asset, however often it is opened', async () => {
    const wrapper = panel(assetOf('first'))
    await wrapper.findAll('button')[0].trigger('click')
    await flushPromises()
    await wrapper.findAll('button')[1].trigger('click')
    await flushPromises()

    expect(describeDataset).toHaveBeenCalledTimes(1)
  })
})
