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

    // A boundary the place search found carries the place's own name, and a
    // chip that says "Bern" says what the filter is.
    it('calls an area by the name it came with', () => {
      const wrapper = chips({ modelValue: [area({ name: 'Bern/Berne' })] })
      expect(labels(wrapper)).toEqual(['Bern/Berne'])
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
      expect(wrapper.find('.chip-geometry-menu').exists()).toBe(false)
    })

    it('asks the map for a new area, naming no chip', async () => {
      const wrapper = chips({ showGeometry: true, canAddGeometry: true, canDrawArea: true })
      await openGeometry(wrapper)

      await wrapper.find('.chip-draw-area').trigger('click')

      expect(wrapper.emitted('draw-area')).toEqual([[{ id: null, tool: 'rectangle' }]])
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

    // A rectangle is one drag and a polygon is a click per corner, so the two
    // are separate entries rather than a mode switch inside one.
    it('offers a polygon beside the rectangle and names the tool it asks for', async () => {
      const wrapper = chips({ showGeometry: true, canAddGeometry: true, canDrawArea: true })
      await openGeometry(wrapper)

      expect(wrapper.find('.chip-draw-polygon').text()).toContain('Draw a polygon')

      await wrapper.find('.chip-draw-polygon').trigger('click')

      expect(wrapper.emitted('draw-area')).toEqual([[{ id: null, tool: 'polygon' }]])
    })

    // Only the entry the reader picked offers to cancel. Both offering it at
    // once would read as two drawings being on, which no map can be.
    it('offers to leave only the mode the map is actually in', async () => {
      const wrapper = chips({
        showGeometry: true,
        canAddGeometry: true,
        canDrawArea: true,
        drawing: true,
        drawingTool: 'polygon',
      })
      await openGeometry(wrapper)

      expect(wrapper.find('.chip-draw-polygon').text()).toBe('Stop drawing')
      expect(wrapper.find('.chip-draw-area').text()).toContain('Draw an area')
    })

    // Only an area has a shape to take hold of. A captured extent is the
    // camera's own box, and the reader takes another rather than drag it about.
    it('offers to reshape a held area and not a held extent', async () => {
      const wrapper = chips({
        showGeometry: true, canAddGeometry: true, canDrawArea: true, modelValue: [area()],
      })
      await openGeometry(wrapper)

      expect(wrapper.find('.chip-edit-shape').exists()).toBe(true)
      expect(wrapper.find('.chip-edit-shape').text()).toContain('Edit shape')

      await wrapper.setProps({ modelValue: [extent()] })
      expect(wrapper.find('.chip-edit-shape').exists()).toBe(false)

      await wrapper.setProps({ modelValue: [] })
      expect(wrapper.find('.chip-edit-shape').exists()).toBe(false)
    })

    // The limitation is in the words, not in a surprise: a reader dragging the
    // coast of the mainland should not have to discover that the islands did
    // not follow.
    it('says in the menu that only the largest part moves', async () => {
      const wrapper = chips({
        showGeometry: true, canAddGeometry: true, canDrawArea: true, modelValue: [area()],
      })
      await openGeometry(wrapper)

      expect(wrapper.find('.chip-edit-shape').text()).toContain('largest part')
    })

    it('names the held area and asks for the handles', async () => {
      const wrapper = chips({
        showGeometry: true, canAddGeometry: true, canDrawArea: true, modelValue: [area()],
      })
      await openGeometry(wrapper)

      await wrapper.find('.chip-edit-shape').trigger('click')

      expect(wrapper.emitted('draw-area')).toEqual([[{ id: area().id, tool: 'edit' }]])
    })

    it('offers to finish while the handles are on', async () => {
      const wrapper = chips({
        showGeometry: true,
        canAddGeometry: true,
        canDrawArea: true,
        modelValue: [area()],
        editingShape: true,
      })
      await openGeometry(wrapper)

      expect(wrapper.find('.chip-edit-shape').text()).toBe('Finish editing')
    })

    // Asking for the armed tool again is the reader cancelling, and the payload
    // says so with a null tool rather than by the host guessing.
    it('asks for no tool at all when it offers to cancel', async () => {
      const wrapper = chips({
        showGeometry: true,
        canAddGeometry: true,
        canDrawArea: true,
        drawing: true,
        drawingTool: 'polygon',
      })
      await openGeometry(wrapper)

      await wrapper.find('.chip-draw-polygon').trigger('click')

      expect(wrapper.emitted('draw-area')).toEqual([[{ id: null, tool: null }]])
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

      expect(wrapper.emitted('draw-area')).toEqual([[{ id: area().id, tool: 'rectangle' }]])
    })

    it('names no chip when the held geometry is a captured extent', async () => {
      const wrapper = chips({
        showGeometry: true, canAddGeometry: true, canDrawArea: true, modelValue: [extent()],
      })
      await openGeometry(wrapper)

      await wrapper.find('.chip-draw-area').trigger('click')

      expect(wrapper.emitted('draw-area')).toEqual([[{ id: null, tool: 'rectangle' }]])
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
    })

    // The reader typed the value they want rows for, and the rows below have
    // already changed, so Enter only puts the editor away.
    it('finishes the chip on Enter', async () => {
      const wrapper = chips({ modelValue: [attribute({ value: '' })] })
      await wrapper.find('.chip-label').trigger('click')
      await wrapper.find('.chip-value').setValue('Oslo')
      await apply(wrapper)

      await wrapper.find('.chip-value').trigger('keydown.enter')

      expect(lastModel(wrapper)).toEqual([attribute({ value: 'Oslo' })])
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

    // The handles and not the drawing tool: a polygon redrawn as a rectangle
    // is the shape thrown away, and reshaping is how a reader adjusts one.
    it('sends a drawn area back to the map, which is where it was made', async () => {
      const wrapper = chips({ modelValue: [area()], canDrawArea: true })

      await wrapper.find('.chip-label').trigger('click')

      expect(wrapper.emitted('draw-area')).toEqual([[{ id: area().id, tool: 'edit' }]])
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
    })
  })

  it('shows the error the parent reports', () => {
    const wrapper = chips({ modelValue: [attribute()], error: 'Condition 1 needs a number.' })
    expect(wrapper.find('.chip-error').text()).toBe('Condition 1 needs a number.')
  })
})
