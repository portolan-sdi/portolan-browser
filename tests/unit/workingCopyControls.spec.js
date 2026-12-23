import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'

import WorkingCopyControl from '../../src/components/WorkingCopyControl.vue'
import WorkingCopyDialog from '../../src/components/WorkingCopyDialog.vue'
import { SCOPE_ENTIRE, SCOPE_SAMPLE, SCOPE_SUBSET } from '../../src/utils/workingCopy'

// Both controls serve every source of a working copy, GeoParquet and Iceberg
// alike. These tests cover what the two sources need of them differently: a
// size a source may not know, and an estimate a source can only bound.

const TEXTS = {
  'query.copy.entire': 'entire dataset ({count} rows)',
  'query.copy.entireSized': 'entire dataset · {count} rows · {size}',
  'query.copy.sample': 'sample of the first {count} rows ({size})',
  'query.copy.area': 'this area · {count} rows',
  'query.copy.areaLimited': 'this area · first {count} rows ({size})',
  'query.copy.estimate': 'About {rows} rows · about {size} · about {seconds} s',
  'query.copy.estimateUpper': 'At most {rows} rows · at most {size} · up to {seconds} s',
  'query.copy.estimateUnknown': 'unknown',
}

const translate = (key, params) => {
  const text = TEXTS[key] ?? key
  if (!params) {return text}
  return Object.entries(params)
    .reduce((out, [name, value]) => out.replaceAll(`{${name}}`, value), text)
}

const mocks = { $t: translate, $i18n: { locale: 'en' } }

const control = props => mount(WorkingCopyControl, {
  props, global: { mocks },
})

const dialog = props => mount(WorkingCopyDialog, {
  props: { modelValue: true, ...props },
  global: {
    mocks,
    stubs: {
      BModal: { template: '<div><slot /><slot name="footer" /></div>' },
      BButton: { template: '<button><slot /></button>' },
      ConditionChips: true,
    },
  },
})

describe('WorkingCopyControl states its size where it knows one', () => {
  it('names the size of the entire dataset', () => {
    const wrapper = control({ scope: SCOPE_ENTIRE, rowCount: 17335, totalBytes: 4404019 })

    expect(wrapper.find('.working-copy-label').text()).toBe('entire dataset · 17,335 rows · 4.4 MB')
  })

  // A source that cannot measure itself reports zero. The count alone is then
  // the honest line, because "0 B" would be a size the copy does not have.
  it('leaves the size out when the source states none', () => {
    const wrapper = control({ scope: SCOPE_ENTIRE, rowCount: 501, totalBytes: 0 })

    expect(wrapper.find('.working-copy-label').text()).toBe('entire dataset (501 rows)')
  })

  it('states the size a budget stopped a sample at', () => {
    const wrapper = control({ scope: SCOPE_SAMPLE, rowCount: 350990, totalBytes: 50 * 1024 * 1024 })

    expect(wrapper.find('.working-copy-label').text())
      .toBe('sample of the first 350,990 rows (52.4 MB)')
  })

  it('keeps an area that the budget cut short an area, and states how far it got', () => {
    const wrapper = control({
      scope: SCOPE_SUBSET, rowCount: 2048, totalBytes: 1048576, byteLimited: true,
    })

    expect(wrapper.find('.working-copy-label').text()).toBe('this area · first 2,048 rows (1.0 MB)')
  })
})

describe('WorkingCopyDialog bounds an estimate it cannot make exact', () => {
  const estimate = { rows: 501, bytes: 36962, totalBytes: 36962, seconds: 1 }

  // GeoParquet footers state row groups and their covering boxes, so the
  // estimate follows the definition.
  it('calls a footer-backed estimate an "about"', () => {
    const wrapper = dialog({ estimate, estimateBound: 'exact' })

    expect(wrapper.find('.working-copy-estimate').text()).toContain('About 501 rows')
  })

  // An Iceberg snapshot summary counts the whole table and says nothing about
  // where its rows are. A copy of one area of it costs no more than this.
  it('calls a summary-backed estimate an "at most"', () => {
    const wrapper = dialog({ estimate, estimateBound: 'upper' })

    expect(wrapper.find('.working-copy-estimate').text()).toContain('At most 501 rows')
  })

  it('offers no area fieldset when there is no area to choose between', () => {
    const wrapper = dialog({ estimate, hasGeometry: false, canUseGeometry: false })

    expect(wrapper.find('.working-copy-geometry').exists()).toBe(false)
  })

  it('offers the fieldset as soon as there is a second choice', () => {
    const wrapper = dialog({ estimate, hasGeometry: false, canUseGeometry: true })

    expect(wrapper.find('.working-copy-geometry').exists()).toBe(true)
  })
})
