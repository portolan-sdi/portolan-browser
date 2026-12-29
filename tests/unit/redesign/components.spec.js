import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import SegmentedControl from '../../../src/components/layout/SegmentedControl.vue'
import ColumnList, { FILTER_THRESHOLD } from '../../../src/components/panel/ColumnList.vue'
import FactList from '../../../src/components/panel/FactList.vue'
import Disclosure from '../../../src/components/layout/Disclosure.vue'

vi.mock('../../../src/components/maps/StacMapLayer.js', () => ({ default: class {} }))

const global = { mocks: { $t: (key, values) => (values ? `${key}:${JSON.stringify(values)}` : key) } }

const options = [
  { value: 'overview', label: 'Overview', controls: 'p-overview' },
  { value: 'columns', label: 'Columns', count: 16 },
  { value: 'files', label: 'Files', count: 8 }
]

describe('SegmentedControl', () => {
  const factory = (modelValue = 'overview') => mount(SegmentedControl, {
    props: { modelValue, options, label: 'Sections' },
    attachTo: document.body
  })

  it('marks the chosen tab and keeps only it in the tab order', () => {
    const wrapper = factory('columns')
    const tabs = wrapper.findAll('[role=tab]')
    expect(tabs.map(t => t.attributes('aria-selected'))).toEqual(['false', 'true', 'false'])
    expect(tabs.map(t => t.attributes('tabindex'))).toEqual(['-1', '0', '-1'])
    expect(tabs[0].attributes('aria-controls')).toBe('p-overview')
    expect(tabs[1].find('.count').text()).toBe('16')
    wrapper.unmount()
  })

  it('moves the choice with the arrow keys, Home and End', async () => {
    const wrapper = factory('overview')
    const list = wrapper.find('[role=tablist]')
    await list.trigger('keydown', { key: 'ArrowRight' })
    await list.trigger('keydown', { key: 'ArrowLeft' })
    await list.trigger('keydown', { key: 'End' })
    await list.trigger('keydown', { key: 'Home' })
    expect(wrapper.emitted('update:modelValue').map(e => e[0])).toEqual(['columns', 'files', 'files'])
    wrapper.unmount()
  })

  it('emits nothing for a click on the chosen tab', async () => {
    const wrapper = factory('overview')
    await wrapper.find('.seg-overview').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    await wrapper.find('.seg-files').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([['files']])
    wrapper.unmount()
  })
})

describe('ColumnList', () => {
  const columns = n => Array.from({ length: n }, (_, i) => ({ name: `col_${i}`, type: 'int32', description: i === 3 ? 'Parcel number' : '' }))

  it('shows a filter field only past the threshold', () => {
    expect(mount(ColumnList, { props: { columns: columns(FILTER_THRESHOLD) }, global }).find('input').exists()).toBe(false)
    expect(mount(ColumnList, { props: { columns: columns(FILTER_THRESHOLD + 1) }, global }).find('input').exists()).toBe(true)
  })

  it('filters by name and by description', async () => {
    const wrapper = mount(ColumnList, { props: { columns: columns(20) }, global })
    await wrapper.find('input').setValue('parcel')
    expect(wrapper.findAll('.col b').map(b => b.text())).toEqual(['col_3'])
    await wrapper.find('input').setValue('nothing-matches')
    expect(wrapper.find('.none').exists()).toBe(true)
  })

  it('skips columns without a name', () => {
    const wrapper = mount(ColumnList, { props: { columns: [{ type: 'x' }, { name: 'ok' }] }, global })
    expect(wrapper.findAll('.col')).toHaveLength(1)
  })
})

describe('FactList', () => {
  it('renders a link, linked values and plain values', () => {
    const wrapper = mount(FactList, {
      props: {
        facts: [
          { key: 'features', label: 'Features', value: '608,310' },
          { key: 'source', label: 'Source', value: 'opendataphilly.org', href: 'https://opendataphilly.org/' },
          {
            key: 'license',
            label: 'License',
            value: 'CC-BY-4.0',
            links: [{ href: 'https://spdx.org/licenses/CC-BY-4.0.html', text: 'CC-BY-4.0' }]
          }
        ]
      }
    })
    expect(wrapper.find('.fact-features dd').text()).toBe('608,310')
    expect(wrapper.find('.fact-source a').attributes('href')).toBe('https://opendataphilly.org/')
    expect(wrapper.find('.fact-license dd a').text()).toBe('CC-BY-4.0')
  })
})

describe('Disclosure', () => {
  it('keeps its content in the DOM and shows it once it opens', async () => {
    const wrapper = mount(Disclosure, { props: { title: 'More details' }, slots: { default: '<p class="inside">x</p>' } })
    expect(wrapper.find('.inside').exists()).toBe(true)
    expect(wrapper.find('.disclosure-body').isVisible()).toBe(false)
    wrapper.find('details').element.open = true
    await wrapper.find('details').trigger('toggle')
    expect(wrapper.find('.disclosure-body').isVisible()).toBe(true)
  })
})
