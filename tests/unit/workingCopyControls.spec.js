import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'

import WorkingCopyControl from '../../src/components/WorkingCopyControl.vue'
import WorkingCopyDialog, { formatDuration } from '../../src/components/WorkingCopyDialog.vue'
import { SCOPE_ENTIRE, SCOPE_SAMPLE, SCOPE_SUBSET } from '../../src/utils/workingCopy'

// Both controls serve every source of a working copy, GeoParquet and Iceberg
// alike. These tests cover what the two sources need of them differently: a
// size a source may not know, and an estimate a source can only bound.

const TEXTS = {
  'query.copy.label': 'Working copy: {text}',
  'query.copy.scopeEntire': 'entire dataset',
  'query.copy.scopeArea': 'this area',
  'query.copy.scopeSample': 'sample',
  'query.copy.rows': '{count} rows',
  'query.copy.rowsFirst': 'first {count} rows',
  'query.copy.estimate': 'About {rows} rows · about {size} · about {duration}',
  'query.copy.estimateUpper': 'At most {rows} rows · at most {size} · up to {duration}',
  'query.copy.estimateUnknown': 'unknown',
  'query.copy.getEverything': 'Get everything anyway (about {duration})',
  'query.copy.getFirst': 'Get the first rows',
  'query.copy.scanNudge': 'Answering this filter means scanning about {size}. Pick an area or a narrower filter.',
  'query.copy.scanNudgeNoArea': 'This data cannot be narrowed without downloading about {size}.',
  'query.copy.update': 'Update',
  'query.copy.updating': 'Updating working copy… {size}',
  'query.copy.updatingPlain': 'Updating working copy…',
  'query.copy.pause': 'Pause',
  'query.copy.resume': 'Resume',
  'query.copy.paused': 'Paused · {count} rows so far',
  'query.copy.pausedPlain': 'Paused',
  'query.copy.pausedSize': 'Paused · {count} rows · {size} so far',
  'query.copy.stop': 'Stop',
  'query.copy.getMore': 'Get more',
  'query.operators.eq': 'is',
  'query.operators.gt': 'is greater than',
  'query.operators.notNull': 'is not empty',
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

const labelOf = wrapper => wrapper.find('.working-copy-label').text()

describe('WorkingCopyControl states its size where it knows one', () => {
  it('names the size of the entire dataset', () => {
    const wrapper = control({ scope: SCOPE_ENTIRE, rowCount: 17335, totalBytes: 4404019 })

    expect(labelOf(wrapper)).toBe('Working copy: entire dataset · 17,335 rows · 4.4 MB')
  })

  // A source that cannot measure itself reports zero. The count alone is then
  // the honest line, because "0 B" would be a size the copy does not have.
  it('leaves the size out when the source states none', () => {
    const wrapper = control({ scope: SCOPE_ENTIRE, rowCount: 501, totalBytes: 0 })

    expect(labelOf(wrapper)).toBe('Working copy: entire dataset · 501 rows')
  })

  it('states the size a budget stopped a sample at', () => {
    const wrapper = control({ scope: SCOPE_SAMPLE, rowCount: 350990, totalBytes: 50 * 1024 * 1024 })

    expect(labelOf(wrapper)).toBe('Working copy: sample · first 350,990 rows · 52.4 MB')
  })

  it('keeps an area that the budget cut short an area, and states how far it got', () => {
    const wrapper = control({
      scope: SCOPE_SUBSET, rowCount: 2048, totalBytes: 1048576, byteLimited: true,
    })

    expect(labelOf(wrapper)).toBe('Working copy: this area · first 2,048 rows · 1.0 MB')
  })

  // An area the budget had room for and the row rail stopped. Qualified on
  // bytes alone, the line called the first 500,000 rows of a country "this
  // area", and the reader had no way to know rows were missing.
  it('qualifies an area that any rail cut short', () => {
    const wrapper = control({
      scope: SCOPE_SUBSET, rowCount: 500000, totalBytes: 2097152, complete: false,
    })

    expect(labelOf(wrapper)).toBe('Working copy: this area · first 500,000 rows · 2.1 MB')
  })

  // A size the copy knows is stated whatever its scope. Without this an area
  // was the one copy whose cost the reader could not see.
  it('states the size of an area it holds all of', () => {
    const wrapper = control({ scope: SCOPE_SUBSET, rowCount: 8012, totalBytes: 1048576 })

    expect(labelOf(wrapper)).toBe('Working copy: this area · 8,012 rows · 1.0 MB')
  })
})

/**
 * An attribute filter bounds the copy exactly as the area does. Left off the
 * line, a copy of one value of one column read as a copy of the whole area,
 * and nothing on screen said otherwise.
 */
describe('WorkingCopyControl names the filters the copy was fetched under', () => {
  const filter = extra => ({
    id: 1, kind: 'attribute', enabled: true, column: 'localtype', valueKind: 'text',
    op: 'eq', value: 'Potok', ...extra,
  })

  it('names a filter between the area and the count', () => {
    const wrapper = control({ scope: SCOPE_SUBSET, rowCount: 8255, filters: [filter()] })

    expect(labelOf(wrapper)).toBe('Working copy: this area · localtype is Potok · 8,255 rows')
  })

  it('names every filter the definition holds', () => {
    const wrapper = control({
      scope: SCOPE_SUBSET,
      rowCount: 12,
      filters: [filter(), filter({ id: 2, column: 'pop', op: 'gt', value: '500' })],
    })

    expect(labelOf(wrapper)).toContain('localtype is Potok · pop is greater than 500')
  })

  // An operator that tests for a value at all carries no value to state.
  it('leaves the value out of an operator that needs none', () => {
    const wrapper = control({
      scope: SCOPE_SUBSET, rowCount: 7, filters: [filter({ op: 'notNull', value: '' })],
    })

    expect(labelOf(wrapper)).toContain('localtype is not empty')
  })

  // The progress of a read replaces the line: what the reader has is about to
  // change, and the filters of the copy it replaces describe neither.
  it('says nothing about filters while a read is in flight', () => {
    const wrapper = control({
      scope: SCOPE_SUBSET, rowCount: 8255, filters: [filter()], fetching: true,
    })

    expect(labelOf(wrapper)).not.toContain('localtype')
  })
})

// ---------------------------------------------------------------------------
// What the one line offers while a read runs, and after one stops short
// ---------------------------------------------------------------------------
//
// A read the reader can only abandon is a read they wait out. These cover the
// three things that make a long fetch bearable: holding it, ending it without
// losing what it brought, and extending what it left.

describe('WorkingCopyControl offers what a read in flight allows', () => {
  const reading = props => control({
    fetching: true,
    canPause: true,
    canUpdate: true,
    updateWhileFetching: true,
    progressBytes: 2000000,
    ...props,
  })

  it('offers pause, stop and update while a read runs', () => {
    const wrapper = reading()

    expect(wrapper.find('.working-copy-pause').text()).toBe('Pause')
    expect(wrapper.find('.working-copy-cancel').text()).toBe('Stop')
    expect(wrapper.find('.working-copy-update').text()).toBe('Update')
    expect(wrapper.find('.working-copy-more').exists()).toBe(false)
  })

  // The reader who decides part way through a long fetch that they wanted a
  // different copy should not have to wait for the one they no longer want.
  it('emits the update it offers during a read', async () => {
    const wrapper = reading()
    await wrapper.find('.working-copy-update').trigger('click')

    expect(wrapper.emitted('update')).toHaveLength(1)
  })

  // A host whose fetches cannot supersede each other says so, and the control
  // then offers nothing it would have to refuse.
  it('withholds the update from a host that cannot take one mid-read', () => {
    const wrapper = reading({ updateWhileFetching: false })

    expect(wrapper.find('.working-copy-update').exists()).toBe(false)
    expect(wrapper.find('.working-copy-cancel').exists()).toBe(true)
  })

  it('offers no pause where the source cannot hold a read still', () => {
    const wrapper = reading({ canPause: false })

    expect(wrapper.find('.working-copy-pause').exists()).toBe(false)
    expect(wrapper.find('.working-copy-cancel').exists()).toBe(true)
  })

  // A spinner over a read that is not reading is the one thing that would make
  // a pause look like a hang.
  it('states the rows and the size it is holding, without a spinner', () => {
    const wrapper = reading({ paused: true, progressRows: 4000 })

    expect(labelOf(wrapper)).toBe('Paused · 4,000 rows · 2.0 MB so far')
    // The spinner's slot stays, so Pause does not shift the line; its pixels
    // go, so the pause cannot look like a hang.
    expect(wrapper.find('.spinner-border').element.style.visibility).toBe('hidden')
    expect(wrapper.find('.working-copy-pause').text()).toBe('Resume')
  })

  it('says only that it is paused before any row has arrived', () => {
    const wrapper = reading({ paused: true, progressRows: 0, progressBytes: 0 })

    expect(labelOf(wrapper)).toBe('Paused')
  })
})

describe('WorkingCopyControl offers more rows where a read left some', () => {
  it('offers to get more beside the update', () => {
    const wrapper = control({
      scope: SCOPE_SUBSET, rowCount: 4000, complete: false, canGetMore: true, canUpdate: true,
    })

    expect(wrapper.find('.working-copy-more').text()).toBe('Get more')
    expect(wrapper.find('.working-copy-update').exists()).toBe(true)
  })

  it('emits the request for more rows', async () => {
    const wrapper = control({ scope: SCOPE_SUBSET, complete: false, canGetMore: true })
    await wrapper.find('.working-copy-more').trigger('click')

    expect(wrapper.emitted('get-more')).toHaveLength(1)
  })

  // A copy that holds every row of its own definition has nothing more to get.
  it('offers nothing more for a copy that is complete', () => {
    const wrapper = control({ scope: SCOPE_SUBSET, rowCount: 4000, canUpdate: true })

    expect(wrapper.find('.working-copy-more').exists()).toBe(false)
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

  /**
   * Past the ceiling an exact estimate rules the copy out, so "everything" is
   * a button that cannot work. An upper bound rules nothing out: a copy of one
   * area of an Iceberg table can sit far under a ceiling the snapshot summary
   * puts it over, and the reader is the one who knows their area.
   */
  it('offers everything past the ceiling when the estimate is only a bound', () => {
    // An area bounds the scan, so the transfer rail stays out of this test.
    const huge = { rows: 9e6, bytes: 9e9, totalBytes: 9e9, seconds: 900 }
    const wrapper = dialog({ estimate: huge, estimateBound: 'upper', tier: 'ceiling', hasGeometry: true })

    expect(wrapper.text()).toContain('Get everything anyway')
    expect(wrapper.text()).toContain('Get the first rows')
  })

  it('offers only the first rows past a ceiling it knows exactly', () => {
    const huge = { rows: 9e6, bytes: 9e9, totalBytes: 9e9, seconds: 900 }
    const wrapper = dialog({ estimate: huge, estimateBound: 'exact', tier: 'ceiling' })

    expect(wrapper.text()).not.toContain('Get everything anyway')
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

/**
 * An attribute filter with no area prunes nothing: answering it scans the
 * whole collection. Past the transfer rail the dialog refuses "everything"
 * whatever the bound, and asks for an area or a narrower filter instead.
 */
describe('WorkingCopyDialog holds a transfer rail over an unbounded scan', () => {
  // Well past the 150 MB transfer rail, and a wait of minutes.
  const huge = { rows: 2e6, bytes: 9e8, totalBytes: 9e8, seconds: 452, slow: true }

  it('withholds everything when no area bounds the scan and none is on offer', () => {
    const wrapper = dialog({ estimate: huge, estimateBound: 'upper', tier: 'over' })

    expect(wrapper.text()).not.toContain('Get everything anyway')
    expect(wrapper.text()).toContain('Get the first rows')
    expect(wrapper.find('.working-copy-nudge').text())
      .toBe('This data cannot be narrowed without downloading about 900 MB.')
  })

  it('asks for an area when the reader can pick one', async () => {
    const wrapper = dialog({ estimate: huge, tier: 'over', canUseGeometry: true })

    // The dialog opens on the map extent, which bounds the scan.
    expect(wrapper.text()).toContain('Get everything anyway')

    // Dropping the area is what lets the rail bite.
    await wrapper.find('#copy-geometry-none').setValue()

    expect(wrapper.text()).not.toContain('Get everything anyway')
    expect(wrapper.find('.working-copy-nudge').text())
      .toBe('Answering this filter means scanning about 900 MB. Pick an area or a narrower filter.')
  })

  it('states the wait of a slow bounded scan in minutes', () => {
    const wrapper = dialog({ estimate: huge, estimateBound: 'upper', tier: 'over', hasGeometry: true })

    expect(wrapper.find('.working-copy-estimate').text()).toContain('up to 8 min')
    expect(wrapper.text()).toContain('Get everything anyway (about 8 min)')
  })
})

describe('formatDuration states a wait in the unit a reader thinks in', () => {
  it('keeps short waits in seconds', () => {
    expect(formatDuration(13, 'en')).toBe('13 s')
    expect(formatDuration(89, 'en')).toBe('89 s')
  })

  it('rounds minutes up from 90 seconds', () => {
    expect(formatDuration(90, 'en')).toBe('2 min')
    expect(formatDuration(452, 'en')).toBe('8 min')
    expect(formatDuration(5400, 'en')).toBe('90 min')
  })

  it('moves to hours past 90 minutes', () => {
    expect(formatDuration(5460, 'en')).toBe('2 h')
    expect(formatDuration(7200, 'en')).toBe('2 h')
  })

  it('never states less than a second', () => {
    expect(formatDuration(0, 'en')).toBe('1 s')
    expect(formatDuration(undefined, 'en')).toBe('1 s')
  })
})
