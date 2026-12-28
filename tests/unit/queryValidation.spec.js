import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import QueryChipsMixin from '../../src/components/QueryChipsMixin.js'
import { createAttributeCondition, createExtentCondition } from '../../src/utils/queryBuilder.js'

// A chip answers as it is typed, so a value the compilers cannot read has to be
// named while the reader is looking at it. The compilers DROP such a chip, so
// the only other sign would be a filter that silently does nothing — which is
// indistinguishable from a filter that matched everything.
//
// `$t` is stubbed to echo its key and parameters, so these cases pin WHICH
// message names WHICH chip rather than the wording of any locale.
const host = (conditions = []) => mount({
  mixins: [QueryChipsMixin],
  data() {
    return { query: { conditions, sort: null, limit: 100 }, validationError: null };
  },
  computed: {
    geometryColumnForQuery() {return 'geom';},
    mapApi() {return { getBounds: () => [0, 0, 10, 10] };},
  },
  template: '<div />',
}, {
  global: {
    mocks: { $t: (key, params) => `${key}:${params?.row}` },
  },
})

const numberChip = value => ({ ...createAttributeCondition('year', 'number'), value })
const dateChip = value => ({ ...createAttributeCondition('taken', 'date'), value })

describe('naming a chip the engine cannot read', () => {
  it('names a number chip that carries something that is not a number', () => {
    const wrapper = host()

    wrapper.vm.applyConditions([numberChip('abc')])

    expect(wrapper.vm.validationError).toBe('query.errors.invalidNumber:1')
  })

  it('names a date chip that carries something that is not a date', () => {
    const wrapper = host()

    wrapper.vm.applyConditions([dateChip('last tuesday')])

    expect(wrapper.vm.validationError).toBe('query.errors.invalidDate:1')
  })

  it('counts the chips as the bar shows them, so the reader is pointed at one', () => {
    const wrapper = host()

    // The extent chip is first in the bar, so the bad number is the second.
    wrapper.vm.applyConditions([createExtentCondition('geom', [0, 0, 1, 1]), numberChip('abc')])

    expect(wrapper.vm.validationError).toBe('query.errors.invalidNumber:2')
  })

  it('says nothing about a chip the reader has not finished', () => {
    const wrapper = host()

    wrapper.vm.applyConditions([numberChip('')])

    expect(wrapper.vm.validationError).toBeNull()
  })

  it('says nothing once the reader corrects the value', () => {
    const wrapper = host()

    wrapper.vm.applyConditions([numberChip('abc')])
    expect(wrapper.vm.validationError).toBe('query.errors.invalidNumber:1')

    wrapper.vm.applyConditions([numberChip('1979')])

    expect(wrapper.vm.validationError).toBeNull()
  })

  it('says nothing about a sound chip', () => {
    const wrapper = host()

    wrapper.vm.applyConditions([numberChip('1979')])

    expect(wrapper.vm.validationError).toBeNull()
  })
})
