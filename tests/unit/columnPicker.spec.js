import { beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ColumnPicker from '../../src/components/ColumnPicker.vue'
import ParquetTable from '../../src/components/ParquetTable.vue'
import BrowserStorage from '../../src/browser-store'
import en from '../../src/locales/en/texts.json'

const i18n = () => createI18n({ legacy: true, locale: 'en', messages: { en } })

const COLUMNS = [
  { name: 'id', type: 'long' },
  { name: 'name', type: 'string' },
  { name: 'country', type: 'string' },
]

const picker = (props = {}) => mount(ColumnPicker, {
  props: { columns: COLUMNS, hidden: [], ...props },
  global: { plugins: [i18n()] },
})

const open = async (wrapper) => {
  await wrapper.find('.column-picker-toggle').trigger('click')
  return wrapper
}

const names = wrapper => wrapper.findAll('.column-picker-name').map(el => el.text())
const boxes = wrapper => wrapper.findAll('.column-picker-item input')
const lastHidden = wrapper => wrapper.emitted('update:hidden').at(-1)[0]

describe('ColumnPicker', () => {
  it('says how many of the columns are shown', () => {
    expect(picker({ hidden: ['name'] }).find('.column-picker-toggle').text())
      .toBe('Columns (2 of 3)')
  })

  // A column the table shows whatever the choice says — the geometry, whose
  // cell is the zoom button — is a column of the table, so the count holds it.
  it('counts the columns the table shows outside the choice', () => {
    expect(picker({ hidden: ['name'], alwaysShown: 1 }).find('.column-picker-toggle').text())
      .toBe('Columns (3 of 4)')
  })

  it('opens and shuts, and says so to a screen reader', async () => {
    const wrapper = picker()
    const toggle = wrapper.find('.column-picker-toggle')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.column-picker-panel').exists()).toBe(false)

    await open(wrapper)
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(toggle.attributes('aria-controls')).toBe(wrapper.find('.column-picker-panel').attributes('id'))

    await toggle.trigger('click')
    expect(wrapper.find('.column-picker-panel').exists()).toBe(false)
  })

  it('shuts on Escape, so the keyboard is not trapped in the panel', async () => {
    const wrapper = await open(picker())
    await wrapper.find('.column-picker-panel').trigger('keydown.esc')

    expect(wrapper.find('.column-picker-panel').exists()).toBe(false)
  })

  // Every checkbox is addressed by a label, which is what makes the panel
  // readable without sight of the layout.
  it('labels every checkbox with its column name and type', async () => {
    const wrapper = await open(picker())
    const item = wrapper.find('.column-picker-item')

    expect(item.find('label').attributes('for')).toBe(item.find('input').attributes('id'))
    expect(item.find('label').text()).toContain('id')
    expect(item.find('.column-picker-type').text()).toBe('long')
  })

  it('lists the columns in schema order, not alphabetically', async () => {
    expect(names(await open(picker()))).toEqual(['id', 'name', 'country'])
  })

  it('searches the columns by name', async () => {
    const wrapper = await open(picker())
    await wrapper.find('.column-picker-search').setValue('NAM')

    expect(names(wrapper)).toEqual(['name'])
    expect(wrapper.find('.column-picker-empty').exists()).toBe(false)
  })

  it('says when the search matches no column', async () => {
    const wrapper = await open(picker())
    await wrapper.find('.column-picker-search').setValue('zzz')

    expect(names(wrapper)).toEqual([])
    expect(wrapper.find('.column-picker-empty').text()).toContain('zzz')
  })

  // The picker sits in the footer of the drawer, at the bottom of the window.
  // A panel laid out below it would hang off the end of the screen, where the
  // rows are unreachable, so it opens into whichever side has the room.
  describe('where the panel opens', () => {
    const at = (wrapper, top, height = 30) => {
      wrapper.vm.$refs.trigger.getBoundingClientRect = () => ({
        top, bottom: top + height, left: 100, right: 260, width: 160, height,
      })
    }
    const style = wrapper => wrapper.find('.column-picker-panel').attributes('style') || ''

    it('opens upward when the trigger is near the bottom of the window', async () => {
      const wrapper = picker()
      at(wrapper, window.innerHeight - 60)

      await open(wrapper)

      expect(style(wrapper)).toContain('bottom:')
      expect(style(wrapper)).not.toContain('top:')
    })

    it('opens downward when there is no room above it', async () => {
      const wrapper = picker()
      at(wrapper, 20)

      await open(wrapper)

      expect(style(wrapper)).toContain('top:')
      expect(style(wrapper)).not.toContain('bottom:')
    })

    // Whichever way it opens, the panel is told how tall it may be, so it
    // scrolls its own list instead of running past the edge of the window.
    it('holds the panel to the room it opened into', async () => {
      const wrapper = picker()
      at(wrapper, window.innerHeight - 60)

      await open(wrapper)

      const max = Number(/max-height:\s*(\d+)px/.exec(style(wrapper))[1])
      expect(max).toBeLessThanOrEqual(window.innerHeight - 60)
      expect(max).toBeGreaterThan(0)
    })
  })

  it('shows the columns that are not hidden as checked', async () => {
    const wrapper = await open(picker({ hidden: ['name'] }))

    expect(boxes(wrapper).map(b => b.element.checked)).toEqual([true, false, true])
  })

  it('hides a column the reader unchecks and shows one they check', async () => {
    const wrapper = await open(picker({ hidden: ['name'] }))
    await boxes(wrapper)[0].setValue(false)
    expect(lastHidden(wrapper)).toEqual(['id', 'name'])

    await wrapper.setProps({ hidden: ['id', 'name'] })
    await boxes(wrapper)[1].setValue(true)
    expect(lastHidden(wrapper)).toEqual(['id'])
  })

  it('shows all and hides all', async () => {
    const wrapper = await open(picker({ hidden: ['name'] }))
    await wrapper.findAll('.column-picker-actions button')[0].trigger('click')
    expect(lastHidden(wrapper)).toEqual([])

    await wrapper.findAll('.column-picker-actions button')[1].trigger('click')
    expect(lastHidden(wrapper)).toEqual(['id', 'name', 'country'])
  })

  // The search narrows what is listed, not what Show all and Hide all cover: a
  // reader who searched for one column and pressed Hide all means that column.
  it('keeps a hidden column hidden when the search does not list it', async () => {
    const wrapper = await open(picker({ hidden: ['country'] }))
    await wrapper.find('.column-picker-search').setValue('name')
    await boxes(wrapper)[0].setValue(false)

    expect(lastHidden(wrapper)).toEqual(['name', 'country'])
  })

  it('offers a reset only when there is a choice to reset', async () => {
    const wrapper = await open(picker())
    expect(wrapper.find('.column-picker-reset').attributes('disabled')).toBeDefined()

    await wrapper.setProps({ customized: true })
    await wrapper.find('.column-picker-reset').trigger('click')
    expect(wrapper.emitted('reset')).toHaveLength(1)
  })
})

// The table seeds the picker with its own guess and keeps what the reader
// changes, per collection and asset.
describe('ParquetTable columns', () => {
  const STORAGE = 'parquetColumns:collection|data'

  const table = (props = {}) => mount(ParquetTable, {
    props: {
      columns: ['id', 'name', 'bbox', 'geometry'],
      fields: [{ name: 'id', type: 'long' }, { name: 'name', type: 'string' }],
      rows: [[1, 'a', null, null]],
      totalRows: 1,
      loadedRows: 1,
      geometryColumn: 'geometry',
      storageKey: 'collection|data',
      ...props,
    },
    global: { plugins: [i18n()] },
  })

  const headers = wrapper => wrapper.findAll('th').map(th => th.text().replace(/[↕↑↓]/g, '').trim())

  beforeEach(() => {
    new BrowserStorage().remove(STORAGE)
  })

  it('seeds the choice with the geometry and bbox columns hidden', () => {
    const wrapper = table()

    // The geometry keeps its own header, whose cell is the zoom button.
    expect(headers(wrapper)).toEqual(['geometry', 'id', 'name'])
  })

  // The geometry column's cell is a zoom button and its value is a blob of WKB,
  // so it is not a column anyone can choose to read.
  it('leaves the geometry column out of the picker', async () => {
    const wrapper = await open(table())

    expect(names(wrapper)).toEqual(['id', 'name', 'bbox'])
  })

  // The count has to describe the table. It left the geometry column out of
  // both halves, so a file of 27 columns read "Columns (25 of 26)" under a
  // panel that said 27.
  it('counts every column of the table, the geometry one included', () => {
    const wrapper = table()

    expect(headers(wrapper)).toHaveLength(3)
    expect(wrapper.find('.column-picker-toggle').text()).toBe('Columns (3 of 4)')
  })

  it('hides a column the reader unchecks, and keeps the choice for the table', async () => {
    const wrapper = await open(table())
    await boxes(wrapper)[1].setValue(false)

    expect(headers(wrapper)).toEqual(['geometry', 'id'])
    expect(new BrowserStorage().get(STORAGE)).toEqual({
      // The geometry column is not in the choice: it is hidden whatever the
      // choice says, because its cell is the zoom button.
      known: ['id', 'name', 'bbox', 'geometry'], hidden: ['name', 'bbox'],
    })
  })

  it('restores the choice when the table opens again', () => {
    new BrowserStorage().set(STORAGE, {
      known: ['id', 'name', 'bbox', 'geometry'], hidden: ['id', 'geometry'],
    })

    // `bbox` was known and not hidden, so the reader had shown it.
    expect(headers(table())).toEqual(['geometry', 'name', 'bbox'])
  })

  // A file can gain a column after the choice was made, and a new bbox or
  // geometry column must not appear just because an old choice said nothing
  // about it.
  it('falls back to the table guess for a column the choice did not cover', () => {
    new BrowserStorage().set(STORAGE, { known: ['id', 'name'], hidden: ['name'] })

    expect(headers(table())).toEqual(['geometry', 'id'])
  })

  it('keeps one table choice out of another', async () => {
    const wrapper = await open(table())
    await boxes(wrapper)[0].setValue(false)
    expect(headers(wrapper)).toEqual(['geometry', 'name'])

    await wrapper.setProps({ storageKey: 'collection|other' })
    expect(headers(wrapper)).toEqual(['geometry', 'id', 'name'])
  })

  it('resets to the table guess and forgets the stored choice', async () => {
    const wrapper = await open(table())
    await boxes(wrapper)[0].setValue(false)
    expect(headers(wrapper)).toEqual(['geometry', 'name'])

    await wrapper.find('.column-picker-reset').trigger('click')

    expect(headers(wrapper)).toEqual(['geometry', 'id', 'name'])
    expect(new BrowserStorage().get(STORAGE)).toBeNull()
  })

  it('keeps the choice in memory when there is nowhere to store it', async () => {
    const wrapper = await open(table({ storageKey: null }))
    await boxes(wrapper)[0].setValue(false)

    expect(headers(wrapper)).toEqual(['geometry', 'name'])
    expect(new BrowserStorage().get(STORAGE)).toBeNull()
  })
})
