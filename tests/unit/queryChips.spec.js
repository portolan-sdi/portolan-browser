import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import QueryChipsMixin from '../../src/components/QueryChipsMixin.js'
import {
  CONDITION_AREA, CONDITION_EXTENT, bboxFromRing, createAreaCondition,
  createAttributeCondition, createExtentCondition, isCompleteCondition, ringFromBbox,
} from '../../src/utils/queryBuilder.js'

// A stand-in for the two data previews: everything QueryChipsMixin asks of its
// host and nothing else, so what is tested here is the mixin and not a viewer's
// own loading, counting or paging.
const host = (conditions = [], { showOnMap = false, column = 'geom', bounds = [0, 0, 10, 10] } = {}) => mount({
  mixins: [QueryChipsMixin],
  props: {
    showOnMap: { type: Boolean, default: false },
  },
  emits: ['update:showOnMap', 'request-show-on-map', 'area-overlay'],
  data() {
    return { query: { conditions, sort: null, limit: 100 }, bounds };
  },
  computed: {
    geometryColumnForQuery() {return column;},
    mapApi() {return { getBounds: () => this.bounds };},
  },
  template: '<div />',
}, { props: { showOnMap } })

const extent = (bbox = [0, 0, 10, 10]) => createExtentCondition('geom', bbox)
const attribute = () => ({ ...createAttributeCondition('name', 'string'), value: 'park' })
const typeOf = condition => condition.kind
const extentOf = list => list.find(c => typeOf(c) === CONDITION_EXTENT)
const areaOf = list => list.find(c => typeOf(c) === CONDITION_AREA)
const overlays = wrapper => (wrapper.emitted('area-overlay') ?? []).map(call => call[0]?.ring ?? null)
const origins = wrapper => (wrapper.emitted('area-overlay') ?? []).map(call => call[0]?.origin ?? null)

describe('the box of a drawn rectangle', () => {
  it('closes the ring of the box the drawing tool hands back', () => {
    const ring = ringFromBbox([1, 2, 3, 4])

    expect(ring).toEqual([[1, 2], [3, 2], [3, 4], [1, 4], [1, 2]])
    expect(isCompleteCondition({ kind: CONDITION_AREA, column: 'geom', ring })).toBe(true)
  })

  it('refuses a box that is not a box', () => {
    expect(ringFromBbox(null)).toBeNull()
    expect(ringFromBbox([1, 2, 3])).toBeNull()
    expect(ringFromBbox([3, 2, 1, 4])).toBeNull()
  })

  it('gives the box back, so re-entering the drawing mode shows the rectangle', () => {
    expect(bboxFromRing(ringFromBbox([1, 2, 3, 4]))).toEqual([1, 2, 3, 4])
    expect(bboxFromRing(null)).toBeNull()
  })
})

// Editing a chip reads nothing: the host filters the working copy it holds.
describe('editing the chips', () => {
  it('reads nothing by itself', () => {
    const wrapper = host([])
    const draft = attribute()

    wrapper.vm.applyConditions([draft])

    expect(wrapper.vm.query.conditions).toEqual([draft])
  })

  it('says nothing is edited before the first run, while the bar is empty', () => {
    const wrapper = host([])

    expect(wrapper.vm.queryDirty).toBe(false)
  })

  it('offers the run when a chip is written and no run has landed', () => {
    // A first read that failed leaves no applied query. The chip the reader
    // then writes is still a question the rows do not answer, so the button
    // must offer to run it.
    const wrapper = host([])

    wrapper.vm.applyConditions([attribute()])

    expect(wrapper.vm.queryDirty).toBe(true)
  })

  it('says the draft has moved on once the rows answer another query', () => {
    const wrapper = host([])
    wrapper.vm.markApplied([])

    wrapper.vm.applyConditions([attribute()])

    expect(wrapper.vm.queryDirty).toBe(true)
  })

  it('says nothing when a run lands on the draft that asked for it', () => {
    const wrapper = host([attribute()])

    wrapper.vm.markApplied(wrapper.vm.query.conditions)

    expect(wrapper.vm.queryDirty).toBe(false)
  })

  // Picking a column from "Add filter" leaves a chip with no value yet. It
  // filters nothing, so the rows on screen still answer the reader's question.
  it('says nothing for a chip the reader has started and not finished', () => {
    const wrapper = host([])
    wrapper.vm.markApplied([])

    wrapper.vm.applyConditions([createAttributeCondition('name', 'string')])

    expect(wrapper.vm.queryDirty).toBe(false)
  })

  it('says the draft has moved on when a chip is switched off', () => {
    const wrapper = host([attribute()])
    wrapper.vm.markApplied(wrapper.vm.query.conditions)

    wrapper.vm.applyConditions(wrapper.vm.query.conditions.map(c => ({ ...c, enabled: false })))

    expect(wrapper.vm.queryDirty).toBe(true)
  })

  it('says nothing when a chip that was already off is removed', () => {
    const off = { ...attribute(), enabled: false }
    const wrapper = host([off, attribute()])
    wrapper.vm.markApplied(wrapper.vm.query.conditions)

    wrapper.vm.applyConditions([attribute()])

    expect(wrapper.vm.queryDirty).toBe(false)
  })
})

// The preview only asks. The page answers, because the box is one box for the
// page and the once-per-page latch cannot live in a component there are two of.
// See QueryMapMixin.onRequestShowOnMap.
describe('asking the page to show the rows', () => {
  // The host calls this when a fetch starts reading. Editing a chip is not
  // such a fetch, and ticking the box for it would take the collection's
  // tiles away for no rows.
  it('says nothing until a fetch reads', () => {
    const wrapper = host([attribute()])

    wrapper.vm.applyConditions([attribute()])

    expect(wrapper.emitted('request-show-on-map')).toBeUndefined()
  })

  it('asks on the first fetch that reads', () => {
    const wrapper = host([attribute()])

    wrapper.vm.askShowOnMap()

    expect(wrapper.emitted('request-show-on-map')).toHaveLength(1)
  })

  it('asks once and then leaves the box to the reader', () => {
    const wrapper = host([attribute()])

    wrapper.vm.askShowOnMap()
    wrapper.vm.askShowOnMap()

    expect(wrapper.emitted('request-show-on-map')).toHaveLength(1)
  })

  it('says nothing when the box is already set', () => {
    const wrapper = host([attribute()], { showOnMap: true })

    wrapper.vm.askShowOnMap()

    expect(wrapper.emitted('request-show-on-map')).toBeUndefined()
  })
})

describe('one geometry chip at a time', () => {
  // Two areas would both have to hold, which is an intersection nobody asked
  // for. So the bar holds one geometry chip, and choosing again replaces it.
  it('replaces a captured extent when an area is drawn', () => {
    const wrapper = host([extent(), attribute()])

    expect(wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))).toBe(true)

    const conditions = wrapper.vm.query.conditions
    expect(extentOf(conditions)).toBeUndefined()
    expect(areaOf(conditions)).toMatchObject({ column: 'geom', enabled: true })
    expect(conditions.filter(c => typeOf(c) !== CONDITION_AREA)).toHaveLength(1)
  })

  it('replaces a drawn area when the extent is captured', () => {
    const wrapper = host([], { bounds: [1, 2, 3, 4] })
    wrapper.vm.setDrawnArea(ringFromBbox([20, 20, 30, 30]))

    expect(wrapper.vm.captureExtent()).toBe(true)

    const conditions = wrapper.vm.query.conditions
    expect(areaOf(conditions)).toBeUndefined()
    expect(extentOf(conditions)).toMatchObject({ bbox: [1, 2, 3, 4], enabled: true })
    expect(conditions).toHaveLength(1)
  })

  // The reader switched the chip off and then chose an area again. The replace
  // is them asking for this area, so the chip it leaves is in effect.
  it('leaves an enabled chip when it replaces a disabled one', () => {
    const wrapper = host([{ ...extent(), enabled: false }])

    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))

    expect(areaOf(wrapper.vm.query.conditions).enabled).toBe(true)
    expect(wrapper.vm.query.conditions).toHaveLength(1)
  })

  it('redraws the chip the reader was editing rather than adding a second one', () => {
    const wrapper = host([])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))
    const drawn = areaOf(wrapper.vm.query.conditions)

    wrapper.vm.setDrawnArea(ringFromBbox([5, 6, 7, 8]), drawn.id)

    const areas = wrapper.vm.query.conditions.filter(c => typeOf(c) === CONDITION_AREA)
    expect(areas).toHaveLength(1)
    expect(bboxFromRing(areas[0].ring)).toEqual([5, 6, 7, 8])
  })

  // A host can still seed two spatial chips of its own. Enabling the second
  // switches the first off rather than intersecting the two.
  it('reconciles a seeded pair to the one the reader just enabled', () => {
    const drawnChip = { ...createAreaCondition('geom', ringFromBbox([5, 6, 7, 8])), enabled: false }
    const wrapper = host([extent(), drawnChip])
    const drawn = wrapper.vm.query.conditions[1]

    wrapper.vm.applyConditions(wrapper.vm.query.conditions
      .map(c => (c.id === drawn.id ? { ...c, enabled: true } : c)))

    const conditions = wrapper.vm.query.conditions
    expect(conditions[0].enabled).toBe(false)
    expect(conditions[1].enabled).toBe(true)
  })

  it('offers the rectangle a chip holds, so editing starts from what it is', () => {
    const wrapper = host([])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))
    const drawn = areaOf(wrapper.vm.query.conditions)

    expect(wrapper.vm.areaBbox(drawn.id)).toEqual([1, 2, 3, 4])
    expect(wrapper.vm.areaBbox(drawn.id + 999)).toBeNull()
  })

  // The place search names the area it hands over, and the chip is what the
  // reader reads. A name given, null included, replaces whatever the chip was
  // called; left out, the chip keeps its name — which is what reshaping a
  // named boundary is.
  it('takes the name of the area it was given', () => {
    const wrapper = host([])

    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]), null, 'Bern')

    expect(areaOf(wrapper.vm.query.conditions).name).toBe('Bern')
  })

  it('keeps the name while the reader reshapes the area it belongs to', () => {
    const wrapper = host([])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]), null, 'Bern')
    const drawn = areaOf(wrapper.vm.query.conditions)

    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 5]), drawn.id)

    expect(areaOf(wrapper.vm.query.conditions).name).toBe('Bern')
  })

  // A shape drawn over that chip is a new area, and the name of the old one
  // goes with the shape it described.
  it('drops the name when a drawn shape replaces the named area', () => {
    const wrapper = host([])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]), null, 'Bern')
    const drawn = areaOf(wrapper.vm.query.conditions)

    wrapper.vm.setDrawnArea(ringFromBbox([5, 6, 7, 8]), drawn.id, null)

    expect(areaOf(wrapper.vm.query.conditions).name).toBeNull()
  })

  it('draws nothing without a geometry column to filter', () => {
    const wrapper = host([], { column: null })

    expect(wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))).toBe(false)
    expect(wrapper.vm.query.conditions).toEqual([])
  })
})

describe('taking the area the map shows', () => {
  it('reads the camera once, into a chip', () => {
    const wrapper = host([], { bounds: [1, 2, 3, 4] })

    expect(wrapper.vm.captureExtent()).toBe(true)

    expect(extentOf(wrapper.vm.query.conditions))
      .toMatchObject({ column: 'geom', bbox: [1, 2, 3, 4], enabled: true })
  })

  // Not a subscription. The rows answer for the box that was captured, and a
  // chip that followed the camera would make the table lie.
  it('does not follow the map after the capture', () => {
    const wrapper = host([], { bounds: [1, 2, 3, 4] })
    wrapper.vm.captureExtent()

    wrapper.vm.bounds = [50, 50, 60, 60]

    expect(extentOf(wrapper.vm.query.conditions).bbox).toEqual([1, 2, 3, 4])
  })

  // The reader clicked "Current extent" twice. One chip reads "Current extent",
  // so two of them would say the same thing about different boxes.
  it('replaces the box it took before rather than adding a second chip', () => {
    const wrapper = host([], { bounds: [1, 2, 3, 4] })
    wrapper.vm.captureExtent()
    wrapper.vm.bounds = [5, 6, 7, 8]

    wrapper.vm.captureExtent()

    const held = wrapper.vm.query.conditions.filter(c => typeOf(c) === CONDITION_EXTENT)
    expect(held).toHaveLength(1)
    expect(held[0].bbox).toEqual([5, 6, 7, 8])
  })

  it('takes nothing without a geometry column to filter', () => {
    const wrapper = host([], { column: null })

    expect(wrapper.vm.captureExtent()).toBe(false)
    expect(wrapper.vm.query.conditions).toEqual([])
  })

  it('takes nothing when the map reports no box', () => {
    const wrapper = host([], { bounds: null })

    expect(wrapper.vm.captureExtent()).toBe(false)
    expect(wrapper.vm.query.conditions).toEqual([])
  })

  // A view that crosses the antimeridian comes back with its west edge east of
  // its east edge. The chip holds such a view as it is.
  it('keeps a view that crosses the antimeridian as the two sides it is', () => {
    const wrapper = host([], { bounds: [170, -10, -170, 10] })

    wrapper.vm.captureExtent()

    expect(extentOf(wrapper.vm.query.conditions).bbox).toEqual([170, -10, -170, 10])
  })
})

// An area the reader cannot see is a filter they cannot check, so the chip in
// effect is outlined on the map for exactly as long as it is in effect.
describe('the outline of the area in effect', () => {
  it('draws nothing while no area is in effect', () => {
    expect(overlays(host([]))).toEqual([null])
    expect(overlays(host([attribute()]))).toEqual([null])
  })

  it('draws the box of a captured extent as the preview opens', () => {
    const wrapper = host([extent([1, 2, 3, 4])])

    expect(overlays(wrapper)).toEqual([[[1, 2], [3, 2], [3, 4], [1, 4], [1, 2]]])
    // A captured extent says so, because only a captured extent draws inset.
    expect(origins(wrapper)).toEqual(['extent'])
  })

  it('draws the ring of a drawn area', async () => {
    const wrapper = host([])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))
    await wrapper.vm.$nextTick()

    expect(overlays(wrapper).at(-1)).toEqual(ringFromBbox([1, 2, 3, 4]))
    // A drawn area says so, so the map draws it exactly where it was drawn.
    expect(origins(wrapper).at(-1)).toBe('area')
  })

  it('takes the outline away when the reader unticks the chip', async () => {
    const wrapper = host([extent([1, 2, 3, 4])])

    wrapper.vm.applyConditions(wrapper.vm.query.conditions.map(c => ({ ...c, enabled: false })))
    await wrapper.vm.$nextTick()

    expect(overlays(wrapper).at(-1)).toBeNull()
  })

  it('takes the outline away when the reader removes the chip', async () => {
    const wrapper = host([extent([1, 2, 3, 4])])

    wrapper.vm.applyConditions([])
    await wrapper.vm.$nextTick()

    expect(overlays(wrapper).at(-1)).toBeNull()
  })

  it('draws it again when the reader re-ticks the chip', async () => {
    const wrapper = host([extent([1, 2, 3, 4])])
    wrapper.vm.applyConditions(wrapper.vm.query.conditions.map(c => ({ ...c, enabled: false })))
    await wrapper.vm.$nextTick()

    wrapper.vm.applyConditions(wrapper.vm.query.conditions.map(c => ({ ...c, enabled: true })))
    await wrapper.vm.$nextTick()

    expect(overlays(wrapper).at(-1)).toEqual([[1, 2], [3, 2], [3, 4], [1, 4], [1, 2]])
  })

  // The ring is a new array whenever any chip changes. Redrawing the outline on
  // every keystroke in an unrelated filter is work the map does not need.
  it('leaves the outline alone while the reader edits a filter', async () => {
    const wrapper = host([extent([1, 2, 3, 4])])
    const before = overlays(wrapper).length

    wrapper.vm.applyConditions([...wrapper.vm.query.conditions, attribute()])
    await wrapper.vm.$nextTick()

    expect(overlays(wrapper)).toHaveLength(before)
  })

  // A box that wraps the antimeridian is two boxes. The outline follows the
  // half the reader drew.
  it('draws one half of a view that crosses the antimeridian', () => {
    const wrapper = host([createExtentCondition('geom', [170, -10, -170, 10])])

    expect(overlays(wrapper).at(-1))
      .toEqual([[170, -10], [180, -10], [180, 10], [170, 10], [170, -10]])
  })
})

describe('which feature of the map a row is', () => {
  it('is the row itself for a preview that keeps the order it read', () => {
    const wrapper = host()

    expect(wrapper.vm.featureIdForRow(7)).toBe(7)
    expect(wrapper.vm.rowForFeature(7)).toBe(7)
    expect(wrapper.vm.rowForFeature(null)).toBeNull()
  })
})

// A guard on the one thing a reader can do that must never reach the engine as
// text: the ring of a drawn area is numbers by the time it compiles.
describe('a drawn area compiles to numbers only', () => {
  it('builds its polygon from finite coordinates', async () => {
    const { conditionsToSql } = await import('../../src/utils/queryBuilder.js')
    const wrapper = host([])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))

    const sql = conditionsToSql(wrapper.vm.query.conditions)

    expect(sql).toBe("ST_INTERSECTS(\"geom\", ST_GEOMFROMTEXT('POLYGON ((1 2, 3 2, 3 4, 1 4, 1 2))'))")
  })
})

// The mixin never provides these itself; the host does. Named here so a
// rename cannot quietly break the contract the two previews rely on.
describe('what the mixin asks of its host', () => {
  it('reads the query, the camera and the geometry column from it', () => {
    const wrapper = host([])

    wrapper.vm.captureExtent()

    expect(extentOf(wrapper.vm.query.conditions)).toBeDefined()
    expect(wrapper.vm.geometryColumnForQuery).toBe('geom')
  })
})
