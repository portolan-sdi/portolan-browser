import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ConditionChips from '../../src/components/ConditionChips.vue'
import en from '../../src/locales/en/texts.json'
import { attributeColumns, conditionsToSql } from '../../src/utils/queryBuilder'

// The schema a preview reads its fields from, geometry column and all.
const fields = [
  { name: 'name', type: 'string' },
  { name: 'population', type: 'long' },
  { name: 'capital', type: 'boolean' },
  { name: 'geometry', type: 'geometry' },
]

// What the parent hands over: the attribute columns alone. The geometry column
// is filtered through "Add geometry", so it is not a field a filter can name.
const columns = attributeColumns(fields)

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

const area = (overrides = {}) => ({
  id: 2,
  kind: 'area',
  enabled: true,
  column: 'geometry',
  ring: [[0, 0], [1, 0], [1, 1], [0, 0]],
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

const filterAdder = wrapper => wrapper.findAll('.chip-add')[0]

const openFields = async wrapper => {
  await filterAdder(wrapper).trigger('click')
  await wrapper.vm.$nextTick()
}

const openGeometry = async wrapper => {
  await wrapper.find('.chip-add-geometry').trigger('click')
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
      const wrapper = chips({ modelValue: [extent(), area()] })
      expect(labels(wrapper)).toEqual(['Current extent', 'Drawn area'])
    })
  })

  describe('adding a filter', () => {
    it('opens a searchable field list that names each field and its type', async () => {
      const wrapper = chips()
      expect(wrapper.find('.chip-fields').exists()).toBe(false)

      await openFields(wrapper)
      expect(wrapper.find('.chip-search').exists()).toBe(true)
      expect(wrapper.findAll('.chip-field-name').map(field => field.text()))
        .toEqual(['name', 'population', 'capital'])
      expect(wrapper.findAll('.chip-field-type').map(field => field.text()))
        .toEqual(['string', 'long', 'boolean'])
    })

    // The reader used to find the geometry column here, and picking it asked
    // them to type four numbers into a text box.
    it('does not offer the geometry column, which is filtered by area', async () => {
      const wrapper = chips()
      await openFields(wrapper)

      expect(wrapper.findAll('.chip-field-name').map(field => field.text()))
        .not.toContain('geometry')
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

    it('runs nothing by itself: the chip is a draft until Run', async () => {
      const wrapper = chips({ modelValue: [attribute()] })
      await openFields(wrapper)
      await wrapper.findAll('.chip-field')[1].trigger('click')

      expect(wrapper.emitted('run')).toBeUndefined()
    })

    it('offers no field picker when the table has no column a filter can read', () => {
      const wrapper = chips({ columns: [] })
      expect(filterAdder(wrapper).attributes('disabled')).toBeDefined()
      expect(filterAdder(wrapper).attributes('title')).toBe(en.query.noColumns)
    })
  })

  describe('adding a geometry', () => {
    it('stays away when the file has no geometry column', () => {
      const wrapper = chips({ showGeometry: false })
      expect(wrapper.find('.chip-add-geometry').exists()).toBe(false)
    })

    it('offers the current extent and a drawn area', async () => {
      const wrapper = chips({ showGeometry: true, canAddGeometry: true, canDrawArea: true })
      expect(wrapper.find('.chip-geometry-menu').exists()).toBe(false)

      await openGeometry(wrapper)
      expect(wrapper.find('.chip-use-extent').text()).toContain('Current extent')
      expect(wrapper.find('.chip-draw-area').text()).toContain('Draw an area')
    })

    it('shuts the adder when there is no map to take an area from', async () => {
      // Both entries read the map. Offering the current extent of a page that
      // has no map is offering a button that does nothing.
      const wrapper = chips({ showGeometry: true, canAddGeometry: false })

      expect(wrapper.find('.chip-add-geometry').attributes('disabled')).toBeDefined()
    })

    // The parent reads the camera: only it knows the map. The bar says that the
    // reader asked, and changes no condition itself.
    it('asks the parent for the area the map shows now', async () => {
      const wrapper = chips({ showGeometry: true, canAddGeometry: true })
      await openGeometry(wrapper)

      await wrapper.find('.chip-use-extent').trigger('click')

      expect(wrapper.emitted('use-extent')).toHaveLength(1)
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()
      expect(wrapper.emitted('run')).toBeUndefined()
      expect(wrapper.find('.chip-geometry-menu').exists()).toBe(false)
    })

    it('asks the map for a new area, naming no chip', async () => {
      const wrapper = chips({ showGeometry: true, canAddGeometry: true, canDrawArea: true })
      await openGeometry(wrapper)

      await wrapper.find('.chip-draw-area').trigger('click')

      expect(wrapper.emitted('draw-area')).toEqual([[null]])
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()
      expect(wrapper.find('.chip-geometry-menu').exists()).toBe(false)
    })

    it('offers to leave the drawing mode while the map is in it', async () => {
      const wrapper = chips({
        showGeometry: true, canAddGeometry: true, canDrawArea: true, drawing: true,
      })
      await openGeometry(wrapper)

      expect(wrapper.find('.chip-draw-area').text()).toBe('Stop drawing')
    })

    // One geometry chip at most. While one stands, the adder offers to edit it,
    // and its choices replace the chip rather than adding another.
    it('says "Add geometry" without a geometry chip and "Edit geometry" with one', async () => {
      const wrapper = chips({ showGeometry: true, canAddGeometry: true })
      expect(wrapper.find('.chip-add-geometry').text()).toBe('+ Add geometry')

      await wrapper.setProps({ modelValue: [extent()] })
      expect(wrapper.find('.chip-add-geometry').text()).toBe('Edit geometry')

      await wrapper.setProps({ modelValue: [area()] })
      expect(wrapper.find('.chip-add-geometry').text()).toBe('Edit geometry')
    })

    it('offers to add again once the geometry chip is removed', async () => {
      const wrapper = chips({ showGeometry: true, canAddGeometry: true, modelValue: [extent()] })
      expect(wrapper.find('.chip-add-geometry').text()).toBe('Edit geometry')

      await wrapper.find('.chip-remove').trigger('click')
      await apply(wrapper)

      expect(wrapper.find('.chip-add-geometry').text()).toBe('+ Add geometry')
    })

    // Redrawing starts from the rectangle the chip is, so the held area's id
    // rides along. A held extent has no rectangle to start from: the drawn
    // area replaces it in the mixin all the same.
    it('names the held drawn area when the reader redraws', async () => {
      const wrapper = chips({
        showGeometry: true, canAddGeometry: true, canDrawArea: true, modelValue: [area()],
      })
      await openGeometry(wrapper)

      await wrapper.find('.chip-draw-area').trigger('click')

      expect(wrapper.emitted('draw-area')).toEqual([[area().id]])
    })

    it('names no chip when the held geometry is a captured extent', async () => {
      const wrapper = chips({
        showGeometry: true, canAddGeometry: true, canDrawArea: true, modelValue: [extent()],
      })
      await openGeometry(wrapper)

      await wrapper.find('.chip-draw-area').trigger('click')

      expect(wrapper.emitted('draw-area')).toEqual([[null]])
    })

    // A CRS the browser cannot build a transform for. The adder says why rather
    // than letting the reader add a chip that can never match a row.
    it('is disabled, with the reason, when the geometry cannot be filtered', () => {
      const note = 'The geometry is in EPSG:3857. Filter by area is unavailable.'
      const wrapper = chips({ showGeometry: true, canAddGeometry: false, geometryNote: note })
      const adder = wrapper.find('.chip-add-geometry')

      expect(adder.attributes('disabled')).toBeDefined()
      expect(adder.attributes('title')).toBe(note)
    })
  })

  describe('editing a chip', () => {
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

    // Nothing reads a file until the reader presses Run, so there is nothing
    // for a debounce to save and a keystroke goes straight into the draft.
    it('sends every keystroke, with no wait', async () => {
      const wrapper = chips({ modelValue: [attribute({ value: '' })] })
      await wrapper.find('.chip-label').trigger('click')
      const input = wrapper.find('.chip-value')

      for (const value of ['O', 'Os', 'Osl', 'Oslo']) {
        await input.setValue(value)
        await apply(wrapper)
      }

      expect(wrapper.emitted('update:modelValue')).toHaveLength(4)
      expect(lastModel(wrapper)).toEqual([attribute({ value: 'Oslo' })])
      expect(labels(wrapper)).toEqual(['name is Oslo'])
      expect(wrapper.emitted('run')).toBeUndefined()
    })

    it('carries a typed value through the next change of operator', async () => {
      const wrapper = chips({ modelValue: [attribute({ value: '' })] })
      await wrapper.find('.chip-label').trigger('click')
      await wrapper.find('.chip-value').setValue('Oslo')
      await apply(wrapper)

      await wrapper.find('.chip-operator').setValue('contains')

      const model = lastModel(wrapper)
      expect(model).toEqual([attribute({ op: 'contains', value: 'Oslo' })])
      expect(conditionsToSql(model)).toBe('STRPOS(LOWER("name"), LOWER(\'Oslo\')) > 0')
    })

    it('shuts the editor when Done is pressed', async () => {
      const wrapper = chips({ modelValue: [attribute()] })
      await wrapper.find('.chip-label').trigger('click')

      await wrapper.find('.chip-done').trigger('click')

      expect(wrapper.find('.chip-editor').exists()).toBe(false)
      expect(wrapper.emitted('run')).toBeUndefined()
    })

    // The reader typed the value they want rows for. Asking them to then find
    // a button is asking them twice.
    it('finishes the chip and runs the query on Enter', async () => {
      const wrapper = chips({ modelValue: [attribute({ value: '' })] })
      await wrapper.find('.chip-label').trigger('click')
      await wrapper.find('.chip-value').setValue('Oslo')
      await apply(wrapper)

      await wrapper.find('.chip-value').trigger('keydown.enter')

      expect(lastModel(wrapper)).toEqual([attribute({ value: 'Oslo' })])
      expect(wrapper.emitted('run')).toHaveLength(1)
      expect(wrapper.find('.chip-editor').exists()).toBe(false)
    })

    it('sends a boolean the moment it is picked', async () => {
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
      const wrapper = chips({ modelValue: [attribute(), attribute({ id: 2, column: 'population' })] })
      const remove = wrapper.findAll('.chip-remove')
      expect(remove[0].attributes('title')).toBe('Remove the filter name is Oslo')

      await remove[0].trigger('click')
      expect(lastModel(wrapper)).toEqual([attribute({ id: 2, column: 'population' })])
    })
  })

  describe('the captured extent chip', () => {
    it('says what it holds', () => {
      const wrapper = chips({ modelValue: [extent()] })

      expect(wrapper.find('.chip-label').attributes('title')).toBe(en.query.chips.currentExtentChip)
    })

    /**
     * It has no editor: its box is the map's own view, so there is nothing to
     * type. The label is the largest part of the chip, and a reader aiming for
     * the box hits it. Dead, it read as a dead chip, so it toggles the box.
     */
    it('toggles the box from its label', async () => {
      const wrapper = chips({ modelValue: [extent()] })

      await wrapper.find('.chip-label').trigger('click')
      expect(lastModel(wrapper)).toEqual([extent({ enabled: false })])
    })

    // The reader took this box themselves, so they can drop it themselves.
    it('can be removed and switched off like any other chip', async () => {
      const wrapper = chips({ modelValue: [extent()] })

      await wrapper.find('.chip-toggle').setValue(false)
      expect(lastModel(wrapper)).toEqual([extent({ enabled: false })])

      await wrapper.find('.chip-remove').trigger('click')
      expect(lastModel(wrapper)).toEqual([])
    })

    it('sends a drawn area back to the map, which is where it was made', async () => {
      const wrapper = chips({ modelValue: [area()], canDrawArea: true })

      await wrapper.find('.chip-label').trigger('click')

      expect(wrapper.emitted('draw-area')).toEqual([[area().id]])
      expect(wrapper.find('.chip-editor').exists()).toBe(false)
    })
  })

  describe('Clear all', () => {
    it('stays away until there is a chip to clear', async () => {
      const wrapper = chips()
      expect(wrapper.find('.chip-clear').exists()).toBe(false)

      await wrapper.setProps({ modelValue: [attribute()] })
      expect(wrapper.find('.chip-clear').text()).toBe('Clear all')
    })

    // Every chip in the bar is one the reader added, the extent among them, so
    // Clear all leaves nothing behind.
    it('empties the bar', async () => {
      const wrapper = chips({ modelValue: [extent(), attribute()] })
      await wrapper.find('.chip-clear').trigger('click')

      expect(lastModel(wrapper)).toEqual([])
      expect(wrapper.emitted('run')).toBeUndefined()
    })
  })

  describe('the Run button', () => {
    it('reads what it does, and asks the parent to run', async () => {
      const wrapper = chips({ modelValue: [attribute()] })
      const run = wrapper.find('.chip-run')

      expect(run.text()).toContain(en.query.run.button)
      expect(run.attributes('title')).toBe(en.query.run.help)
      expect(run.attributes('disabled')).toBeUndefined()

      await run.trigger('click')
      expect(wrapper.emitted('run')).toEqual([[]])
    })

    // The rows on screen are still a real answer, to the query that ran before.
    // So the bar says the draft has moved on rather than veiling the table.
    it('says the chips have moved on since the last run', () => {
      const wrapper = chips({ modelValue: [attribute()], dirty: true })

      expect(wrapper.find('.chip-run').classes()).toContain('chip-run-dirty')
      expect(wrapper.find('.chip-run-note').text()).toBe(en.query.run.edited)
      expect(wrapper.find('.chip-run').attributes('title')).toBe(en.query.run.edited)
    })

    it('says nothing about edits while the rows answer the chips', () => {
      const wrapper = chips({ modelValue: [attribute()] })

      expect(wrapper.find('.chip-run').classes()).not.toContain('chip-run-dirty')
      expect(wrapper.find('.chip-run-note').exists()).toBe(false)
    })

    it('spins and refuses a second click while the run it started is in flight', () => {
      const wrapper = chips({ modelValue: [attribute()], running: true })

      expect(wrapper.find('.chip-run .spinner-border').exists()).toBe(true)
      expect(wrapper.find('.chip-run').attributes('disabled')).toBeDefined()
    })

    // A newer query is worth starting even while the older one reads: that
    // click replaces the run rather than repeating it.
    it('still takes a click while the chips are dirty', async () => {
      const wrapper = chips({ modelValue: [attribute()], running: true, dirty: true })

      expect(wrapper.find('.chip-run').attributes('disabled')).toBeUndefined()
      await wrapper.find('.chip-run').trigger('click')
      expect(wrapper.emitted('run')).toHaveLength(1)
    })
  })

  describe('a run that reads a lot', () => {
    const warning = 'This query reads about 57 MB and can take about 12 seconds.'

    it('says what it costs and lets the reader decide', async () => {
      const wrapper = chips({ modelValue: [attribute()], warning })

      expect(wrapper.find('.chip-warning-text').text()).toBe(warning)

      await wrapper.find('.chip-warning .btn-warning').trigger('click')
      expect(wrapper.emitted('run')).toEqual([[{ force: true }]])
    })

    it('drops the run when the reader cancels', async () => {
      const wrapper = chips({ modelValue: [attribute()], warning })

      await wrapper.find('.chip-warning .btn-outline-secondary').trigger('click')

      expect(wrapper.emitted('cancel-warning')).toHaveLength(1)
      expect(wrapper.emitted('run')).toBeUndefined()
    })

    it('hands the run to the warning while the warning stands', () => {
      // Pressing the ordinary Run button would raise the same warning again.
      // "Run anyway" is the only way past it, and it is right there.
      const wrapper = chips({ modelValue: [attribute()], warning })

      expect(wrapper.find('.chip-run').attributes('disabled')).toBeDefined()
    })

    // The warning is about a query the reader has since edited, so it is about
    // nothing. Run must offer the run that answers what the bar now says.
    it('frees the run button once the draft moves past the warning', () => {
      const wrapper = chips({ modelValue: [attribute()], warning, dirty: true })

      expect(wrapper.find('.chip-run').attributes('disabled')).toBeUndefined()
    })

    it('says nothing when the parent reports no cost worth saying', () => {
      const wrapper = chips({ modelValue: [attribute()] })
      expect(wrapper.find('.chip-warning').exists()).toBe(false)
    })
  })

  describe('while the rows read', () => {
    it('reports how far the run has got', () => {
      const text = 'Loading data… 12,400 rows · 3 of 58 partitions · 18 MB'
      const wrapper = chips({ modelValue: [attribute()], progress: text })

      const progress = wrapper.find('.chip-progress')
      expect(progress.text()).toContain(text)
      expect(progress.attributes('role')).toBe('status')
      expect(progress.find('.spinner-border').exists()).toBe(true)
    })

    it('reports nothing when no run is in flight', () => {
      const wrapper = chips({ modelValue: [attribute()] })
      expect(wrapper.find('.chip-progress').exists()).toBe(false)
    })
  })

  it('shows the error the parent reports', () => {
    const wrapper = chips({ modelValue: [attribute()], error: 'Condition 1 needs a number.' })
    expect(wrapper.find('.chip-error').text()).toBe('Condition 1 needs a number.')
  })
})
