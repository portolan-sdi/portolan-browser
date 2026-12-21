import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ConditionChips from '../../src/components/ConditionChips.vue'
import en from '../../src/locales/en/texts.json'
import { conditionsToSql } from '../../src/utils/queryBuilder'

// As `filterableColumns` hands them over: the schema label the reader sees,
// and the kind the operators and the value input come from.
const columns = [
  { name: 'name', type: 'string', kind: 'text' },
  { name: 'population', type: 'long', kind: 'number' },
  { name: 'capital', type: 'boolean', kind: 'boolean' },
  { name: 'geometry', type: 'geometry', kind: 'geometry' },
]

const attribute = (overrides = {}) => ({
  id: 1,
  kind: 'attribute',
  enabled: true,
  column: 'name',
  valueKind: 'text',
  op: 'eq',
  value: 'Oslo',
  ...overrides,
})

const extent = (overrides = {}) => ({
  id: 9,
  kind: 'extent',
  enabled: true,
  column: 'geometry',
  bbox: [4, 59, 11, 61],
  ...overrides,
})

const chips = (props = {}) => mount(ConditionChips, {
  props: { modelValue: [], columns, ...props },
  global: { plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })] },
  attachTo: document.body,
})

const labels = wrapper => wrapper.findAll('.chip-label').map(chip => chip.text())
const lastModel = wrapper => wrapper.emitted('update:modelValue').at(-1)[0]

// The bar is a `v-model`, so a parent applies what it emits. Without that the
// chip never sees its own edit.
const apply = async wrapper => {
  await wrapper.setProps({ modelValue: lastModel(wrapper) })
}

const openFields = async wrapper => {
  await wrapper.find('.chip-add').trigger('click')
  await wrapper.vm.$nextTick()
}

describe('ConditionChips', () => {
  describe('what a chip reads', () => {
    it('says the field, the operator and the value', () => {
      const wrapper = chips({ modelValue: [attribute()] })
      expect(labels(wrapper)).toEqual(['name is Oslo'])
    })

    it('leaves the value out of an operator that takes none', () => {
      const wrapper = chips({ modelValue: [attribute({ op: 'isNull', value: '' })] })
      expect(labels(wrapper)).toEqual(['name is empty'])
    })

    it('names the spatial chips rather than spelling out a box', () => {
      const wrapper = chips({
        modelValue: [extent(), { id: 2, kind: 'area', enabled: true, column: 'geometry', ring: [[0, 0], [1, 0], [1, 1], [0, 0]] }],
      })
      expect(labels(wrapper)).toEqual(['Map view', 'Drawn area'])
    })
  })

  describe('adding a filter', () => {
    it('opens a searchable field list that names each field and its type', async () => {
      const wrapper = chips()
      expect(wrapper.find('.chip-fields').exists()).toBe(false)

      await openFields(wrapper)
      expect(wrapper.find('.chip-search').exists()).toBe(true)
      expect(wrapper.findAll('.chip-field-name').map(field => field.text()))
        .toEqual(['name', 'population', 'capital', 'geometry'])
      expect(wrapper.findAll('.chip-field-type').map(field => field.text()))
        .toEqual(['string', 'long', 'boolean', 'geometry'])
    })

    it('narrows the list to what was typed', async () => {
      const wrapper = chips()
      await openFields(wrapper)

      await wrapper.find('.chip-search').setValue('pop')
      expect(wrapper.findAll('.chip-field-name').map(field => field.text())).toEqual(['population'])

      await wrapper.find('.chip-search').setValue('nothing')
      expect(wrapper.findAll('.chip-field-name')).toHaveLength(0)
      expect(wrapper.find('.chip-field-none').text()).toBe('No field matches "nothing".')
    })

    it('appends a condition on the field and opens its editor', async () => {
      const wrapper = chips({ modelValue: [attribute()] })
      await openFields(wrapper)
      await wrapper.findAll('.chip-field')[1].trigger('click')

      const model = lastModel(wrapper)
      expect(model).toHaveLength(2)
      expect(model[0]).toEqual(attribute())
      expect(model[1]).toMatchObject({ kind: 'attribute', column: 'population', valueKind: 'number', value: '' })
      expect(wrapper.find('.chip-fields').exists()).toBe(false)

      await apply(wrapper)
      expect(wrapper.find('.chip-editor').exists()).toBe(true)
      expect(wrapper.vm.editing).toBe(model[1].id)
    })

    it('offers no field picker when the table has no column a filter can read', () => {
      const wrapper = chips({ columns: [] })
      expect(wrapper.find('.chip-add').attributes('disabled')).toBeDefined()
      expect(wrapper.find('.chip-add').attributes('title')).toBe(en.query.noColumns)
    })
  })

  describe('editing a chip', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('sends the new operator at once', async () => {
      const wrapper = chips({ modelValue: [attribute()] })
      await wrapper.find('.chip-label').trigger('click')

      await wrapper.find('.chip-operator').setValue('contains')
      expect(lastModel(wrapper)).toEqual([attribute({ op: 'contains' })])
    })

    it('drops the value of an operator that reads none', async () => {
      const wrapper = chips({ modelValue: [attribute()] })
      await wrapper.find('.chip-label').trigger('click')

      await wrapper.find('.chip-operator').setValue('isNull')
      expect(lastModel(wrapper)).toEqual([attribute({ op: 'isNull', value: '' })])
    })

    it('keeps a typed value, still a draft, when the operator changes before it settles', async () => {
      const wrapper = chips({ modelValue: [attribute({ value: '' })] })
      await wrapper.find('.chip-label').trigger('click')
      await wrapper.find('.chip-value').setValue('Oslo')
      // The debounce has not fired: the typed value is still only a draft,
      // not yet in `modelValue`. A chip interaction must still carry it
      // through to the model the operator change emits.
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()

      await wrapper.find('.chip-operator').setValue('contains')

      // One model for one reader action, and the SQL it compiles to reads
      // the typed value rather than discarding it for the stale prop.
      expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
      const model = lastModel(wrapper)
      expect(model).toEqual([attribute({ op: 'contains', value: 'Oslo' })])
      expect(conditionsToSql(model)).toBe('STRPOS(LOWER("name"), LOWER(\'Oslo\')) > 0')
    })

    // Every change re-queries, so a burst of typing has to settle before the
    // file is read again.
    it('waits for the typing to settle before sending a value', async () => {
      const wrapper = chips({ modelValue: [attribute({ value: '' })] })
      await wrapper.find('.chip-label').trigger('click')
      const input = wrapper.find('.chip-value')

      for (const value of ['O', 'Os', 'Osl', 'Oslo']) {
        await input.setValue(value)
      }
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()
      // The chip itself follows every keystroke, so typing never looks stuck.
      expect(labels(wrapper)).toEqual(['name is Oslo'])

      vi.advanceTimersByTime(300)
      expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
      expect(lastModel(wrapper)).toEqual([attribute({ value: 'Oslo' })])
    })

    it('sends a typed value the moment Done is pressed', async () => {
      const wrapper = chips({ modelValue: [attribute({ value: '' })] })
      await wrapper.find('.chip-label').trigger('click')
      await wrapper.find('.chip-value').setValue('Oslo')
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()

      await wrapper.find('.chip-done').trigger('click')
      expect(lastModel(wrapper)).toEqual([attribute({ value: 'Oslo' })])
      expect(wrapper.find('.chip-editor').exists()).toBe(false)
    })

    it('sends a boolean the moment it is picked, with no wait', async () => {
      const wrapper = chips({ modelValue: [attribute({ column: 'capital', valueKind: 'boolean', value: 'true' })] })
      await wrapper.find('.chip-label').trigger('click')

      await wrapper.find('select.chip-value').setValue('false')
      expect(lastModel(wrapper))
        .toEqual([attribute({ column: 'capital', valueKind: 'boolean', value: 'false' })])
    })
  })

  describe('switching a chip off and removing it', () => {
    it('keeps a chip the reader switched off, dimmed and in the bar', async () => {
      const wrapper = chips({ modelValue: [attribute()] })
      const toggle = wrapper.find('.chip-toggle')
      expect(toggle.element.checked).toBe(true)
      expect(toggle.attributes('title')).toBe('Stop using the filter name is Oslo')

      await toggle.setValue(false)
      expect(lastModel(wrapper)).toEqual([attribute({ enabled: false })])

      await apply(wrapper)
      expect(labels(wrapper)).toEqual(['name is Oslo'])
      expect(wrapper.find('.chip').classes()).toContain('chip-off')
      expect(wrapper.find('.chip-toggle').attributes('title')).toBe('Use the filter name is Oslo')
    })

    it('removes the chip the × belongs to and leaves the rest', async () => {
      const wrapper = chips({ modelValue: [extent(), attribute(), attribute({ id: 2, column: 'population' })] })
      const remove = wrapper.findAll('.chip-remove')
      expect(remove).toHaveLength(2)
      expect(remove[0].attributes('title')).toBe('Remove the filter name is Oslo')

      await remove[0].trigger('click')
      expect(lastModel(wrapper)).toEqual([extent(), attribute({ id: 2, column: 'population' })])
    })
  })

  describe('the map view chip', () => {
    it('cannot be removed or edited, and says what it does', () => {
      const wrapper = chips({ modelValue: [extent()] })
      expect(wrapper.find('.chip-remove').exists()).toBe(false)

      const label = wrapper.find('.chip-label')
      expect(label.attributes('disabled')).toBeDefined()
      expect(label.attributes('title')).toBe(en.query.chips.mapViewHelp)
    })

    it('can still be switched off like any other chip', async () => {
      const wrapper = chips({ modelValue: [extent()] })
      await wrapper.find('.chip-toggle').setValue(false)
      expect(lastModel(wrapper)).toEqual([extent({ enabled: false })])
    })
  })

  describe('Clear all', () => {
    it('stays away until the reader has added a filter of their own', async () => {
      const wrapper = chips({ modelValue: [extent()] })
      expect(wrapper.find('.chip-clear').exists()).toBe(false)

      await wrapper.setProps({ modelValue: [extent(), attribute()] })
      expect(wrapper.find('.chip-clear').text()).toBe('Clear all')
    })

    it('keeps the map view chip, which the reader never added', async () => {
      const wrapper = chips({ modelValue: [extent(), attribute()] })
      await wrapper.find('.chip-clear').trigger('click')
      expect(lastModel(wrapper)).toEqual([extent()])
    })

    it('empties the bar when there is no map view chip to keep', async () => {
      const wrapper = chips({ modelValue: [attribute()] })
      await wrapper.find('.chip-clear').trigger('click')
      expect(lastModel(wrapper)).toEqual([])
    })
  })

  describe('Draw an area', () => {
    it('asks the map for an area and changes no condition', async () => {
      const wrapper = chips({ modelValue: [attribute()], canDrawArea: true })
      await openFields(wrapper)

      const draw = wrapper.find('.chip-draw-area')
      expect(draw.text()).toBe('Draw an area')
      await draw.trigger('click')

      expect(wrapper.emitted('draw-area')).toHaveLength(1)
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()
      expect(wrapper.find('.chip-fields').exists()).toBe(false)
    })

    it('is absent when there is no map or no geometry to draw against', async () => {
      const wrapper = chips()
      await openFields(wrapper)
      expect(wrapper.find('.chip-draw-area').exists()).toBe(false)
    })
  })

  it('shows the error the parent reports', () => {
    const wrapper = chips({ modelValue: [attribute()], error: 'Condition 1 needs a number.' })
    expect(wrapper.find('.chip-error').text()).toBe('Condition 1 needs a number.')
  })

  it('locks every control while a query is running', () => {
    const wrapper = chips({ modelValue: [attribute()], disabled: true })
    expect(wrapper.find('.condition-chips').classes()).toContain('is-disabled')
    expect(wrapper.find('.chip-toggle').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.chip-label').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.chip-remove').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.chip-add').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.chip-clear').attributes('disabled')).toBeDefined()
  })
})
