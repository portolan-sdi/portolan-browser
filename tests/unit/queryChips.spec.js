import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import QueryChipsMixin from '../../src/components/QueryChipsMixin.js'
import {
  CONDITION_AREA, CONDITION_EXTENT, bboxFromRing, conditionBbox, createAttributeCondition,
  createExtentCondition, isCompleteCondition, ringFromBbox,
} from '../../src/utils/queryBuilder.js'

// A stand-in for the two data previews: everything QueryChipsMixin asks of its
// host and nothing else, so what is tested here is the mixin and not a viewer's
// own loading, counting or paging.
const host = (conditions = [], { showOnMap = false, open = true, column = 'geom' } = {}) => mount({
  mixins: [QueryChipsMixin],
  props: {
    showOnMap: { type: Boolean, default: false },
  },
  emits: ['update:showOnMap', 'request-show-on-map'],
  data() {
    return { open, query: { conditions, sort: null, limit: 100 }, runs: 0 };
  },
  computed: {
    geometryColumnForQuery() {return column;},
  },
  methods: {
    runQuery() {this.runs += 1;},
  },
  template: '<div />',
}, { props: { showOnMap } })

const extent = (bbox = [0, 0, 10, 10]) => createExtentCondition('geom', bbox)
const attribute = () => ({ ...createAttributeCondition('name', 'string'), value: 'park' })
const typeOf = condition => condition.kind
const extentOf = list => list.find(c => typeOf(c) === CONDITION_EXTENT)
const areaOf = list => list.find(c => typeOf(c) === CONDITION_AREA)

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

  // Pruning reads this box: a row group whose covering misses it holds no row
  // that any of these conditions can match.
  it('is the box a spatial condition covers, whatever kind of condition it is', () => {
    expect(conditionBbox(extent([0, 0, 1, 1]))).toEqual([0, 0, 1, 1])
    expect(conditionBbox({ kind: CONDITION_AREA, column: 'geom', ring: ringFromBbox([1, 2, 3, 4]) }))
      .toEqual([1, 2, 3, 4])
    expect(conditionBbox({ column: 'geom', valueKind: 'geometry', op: 'intersects', value: '0,0,2,2' }))
      .toEqual([0, 0, 2, 2])
    expect(conditionBbox(attribute())).toBeNull()
    expect(conditionBbox({ column: 'geom', valueKind: 'geometry', op: 'notNull' })).toBeNull()
  })
})

// The preview only asks. The page answers, because the box is one box for the
// page and the once-per-page latch cannot live in a component there are two of.
// See QueryMapMixin.onRequestShowOnMap.
describe('asking the page to show the rows', () => {
  it('says nothing for the extent-only state a preview opens in', () => {
    const wrapper = host([extent()])

    // What the preview itself did, replayed: the default query is not the
    // reader asking about their own rows.
    wrapper.vm.applyConditions([extent([1, 1, 2, 2])])

    expect(wrapper.emitted('request-show-on-map')).toBeUndefined()
  })

  it('asks when the reader adds a filter of their own', () => {
    const wrapper = host([extent()])

    wrapper.vm.applyConditions([extent(), attribute()])

    expect(wrapper.emitted('request-show-on-map')).toHaveLength(1)
  })

  // Picking a column from "Add filter" leaves a chip with no value yet. It
  // filters nothing, so the rows behind it are still the preview's own.
  it('says nothing for a chip the reader has started and not finished', () => {
    const wrapper = host([extent()])

    wrapper.vm.applyConditions([extent(), createAttributeCondition('name', 'string')])

    expect(wrapper.emitted('request-show-on-map')).toBeUndefined()
  })

  it('asks when the reader switches the map view back on by hand', () => {
    const off = { ...extent(), enabled: false }
    const wrapper = host([off])

    wrapper.vm.applyConditions([{ ...off, enabled: true }])

    expect(wrapper.emitted('request-show-on-map')).toHaveLength(1)
  })

  it('says nothing when the reader switches the map view off', () => {
    const on = extent()
    const wrapper = host([on])

    wrapper.vm.applyConditions([{ ...on, enabled: false }])

    expect(wrapper.emitted('request-show-on-map')).toBeUndefined()
  })

  it('says nothing when the box is already set', () => {
    const wrapper = host([extent()], { showOnMap: true })

    wrapper.vm.applyConditions([extent(), attribute()])

    expect(wrapper.emitted('request-show-on-map')).toBeUndefined()
  })
})

describe('a drawn area and the map view', () => {
  it('switches the map view off while an area is drawn', () => {
    const wrapper = host([extent()])

    expect(wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))).toBe(true)

    const conditions = wrapper.vm.query.conditions
    expect(extentOf(conditions).enabled).toBe(false)
    expect(areaOf(conditions)).toMatchObject({ column: 'geom', enabled: true })
    expect(wrapper.vm.runs).toBe(1)
  })

  it('switches the map view back on when the area goes', () => {
    const wrapper = host([extent()])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))
    const drawn = areaOf(wrapper.vm.query.conditions)

    wrapper.vm.applyConditions(wrapper.vm.query.conditions.filter(c => c.id !== drawn.id))

    const conditions = wrapper.vm.query.conditions
    expect(areaOf(conditions)).toBeUndefined()
    expect(extentOf(conditions).enabled).toBe(true)
  })

  // The newest thing the reader did wins. Re-ticking the map view while an
  // area is drawn used to leave both filters on, which asked for the rows in
  // the view AND in the rectangle: two spatial filters, almost never a result.
  it('switches the area off when the reader re-ticks the map view', () => {
    const wrapper = host([extent()])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))
    const off = extentOf(wrapper.vm.query.conditions)

    wrapper.vm.applyConditions(wrapper.vm.query.conditions
      .map(c => (c.id === off.id ? { ...c, enabled: true } : c)))

    const conditions = wrapper.vm.query.conditions
    expect(extentOf(conditions).enabled).toBe(true)
    expect(areaOf(conditions).enabled).toBe(false)
  })

  // And unticking the area used to leave neither on, so the preview answered
  // about the whole file while the map showed one corner of it.
  it('switches the map view back on when the reader unticks the area', () => {
    const wrapper = host([extent()])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))
    const drawn = areaOf(wrapper.vm.query.conditions)

    wrapper.vm.applyConditions(wrapper.vm.query.conditions
      .map(c => (c.id === drawn.id ? { ...c, enabled: false } : c)))

    const conditions = wrapper.vm.query.conditions
    expect(extentOf(conditions).enabled).toBe(true)
    expect(areaOf(conditions).enabled).toBe(false)
  })

  // Reconciling reads the two lists, so the same conditions always reconcile to
  // the same thing however often they are applied.
  it('leaves a reconciled list alone when it is applied again', () => {
    const wrapper = host([extent()])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))
    const once = wrapper.vm.query.conditions

    wrapper.vm.applyConditions(once)

    expect(wrapper.vm.query.conditions).toEqual(once)
  })

  it('redraws the chip the reader was editing rather than adding a second one', () => {
    const wrapper = host([extent()])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))
    const drawn = areaOf(wrapper.vm.query.conditions)

    wrapper.vm.setDrawnArea(ringFromBbox([5, 6, 7, 8]), drawn.id)

    const areas = wrapper.vm.query.conditions.filter(c => typeOf(c) === CONDITION_AREA)
    expect(areas).toHaveLength(1)
    expect(bboxFromRing(areas[0].ring)).toEqual([5, 6, 7, 8])
  })

  it('offers the rectangle a chip holds, so editing starts from what it is', () => {
    const wrapper = host([extent()])
    wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))
    const drawn = areaOf(wrapper.vm.query.conditions)

    expect(wrapper.vm.areaBbox(drawn.id)).toEqual([1, 2, 3, 4])
    expect(wrapper.vm.areaBbox(drawn.id + 999)).toBeNull()
  })

  it('draws nothing without a geometry column to filter', () => {
    const wrapper = host([], { column: null })

    expect(wrapper.vm.setDrawnArea(ringFromBbox([1, 2, 3, 4]))).toBe(false)
    expect(wrapper.vm.query.conditions).toEqual([])
  })
})

describe('the map view follows the map', () => {
  it('puts the view in the chip and reads the file again', () => {
    const wrapper = host([extent([0, 0, 10, 10])])

    expect(wrapper.vm.applyExtent([1, 2, 3, 4])).toBeTruthy()

    expect(extentOf(wrapper.vm.query.conditions).bbox).toEqual([1, 2, 3, 4])
    expect(wrapper.vm.runs).toBe(1)
  })

  // The reader moved a map. They did not ask about their own rows, so this is
  // not the one automatic "Show on map".
  it('does not ask for the box by itself', () => {
    const wrapper = host([extent([0, 0, 10, 10])])

    wrapper.vm.applyExtent([1, 2, 3, 4])

    expect(wrapper.emitted('request-show-on-map')).toBeUndefined()
  })

  it('reads nothing when the view has not actually changed', () => {
    const wrapper = host([extent([0, 0, 10, 10])])

    expect(wrapper.vm.applyExtent([0, 0, 10, 10])).toBe(false)
    expect(wrapper.vm.runs).toBe(0)
  })

  it('reads nothing when the chip is switched off', () => {
    const wrapper = host([{ ...extent(), enabled: false }])

    expect(wrapper.vm.applyExtent([1, 2, 3, 4])).toBe(false)
    expect(wrapper.vm.runs).toBe(0)
  })

  it('reads nothing when there is no map-view chip at all', () => {
    const wrapper = host([attribute()])

    expect(wrapper.vm.applyExtent([1, 2, 3, 4])).toBe(false)
    expect(wrapper.vm.runs).toBe(0)
  })

  it('refuses a view that is not a box', () => {
    const wrapper = host([extent()])

    expect(wrapper.vm.applyExtent(null)).toBe(false)
    expect(wrapper.vm.applyExtent([1, 2])).toBe(false)
  })
})

describe('whether the map view is in effect', () => {
  it('is reported as the preview opens, so the page knows whether to sync', () => {
    expect(host([extent()]).emitted('extent-state')).toEqual([[true]])
    expect(host([attribute()]).emitted('extent-state')).toEqual([[false]])
  })

  it('ends when the chip is switched off', async () => {
    const wrapper = host([extent()])

    wrapper.vm.applyConditions([{ ...extent(), enabled: false }])
    await wrapper.vm.$nextTick()

    expect(wrapper.emitted('extent-state')).toEqual([[true], [false]])
  })

  it('ends when the preview is shut', async () => {
    const wrapper = host([extent()])

    wrapper.vm.open = false
    await wrapper.vm.$nextTick()

    expect(wrapper.emitted('extent-state')).toEqual([[true], [false]])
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

// The mixin never calls these itself; the host does. Named here so a rename
// cannot quietly break the contract the two previews rely on.
describe('what the mixin asks of its host', () => {
  it('reads the query, the box and the geometry column from it', () => {
    const wrapper = host([extent()])
    const spy = vi.spyOn(wrapper.vm, 'runQuery')

    wrapper.vm.applyConditions([extent(), attribute()])

    expect(spy).toHaveBeenCalledTimes(1)
  })
})

// The map view re-runs the query on every pan, and the map must not then zoom
// to each answer: the camera is where the reader put it.
describe('whether a result may move the camera', () => {
  it('says no for the rows of a view the reader panned to', () => {
    const wrapper = host([extent([0, 0, 10, 10])])

    wrapper.vm.applyExtent([5, 5, 15, 15])

    expect(wrapper.vm.viewOnlyChange).toBe(true)
  })

  it('says yes for a filter the reader applied', () => {
    const wrapper = host([extent([0, 0, 10, 10])])
    wrapper.vm.applyExtent([5, 5, 15, 15])

    wrapper.vm.applyConditions([extent([5, 5, 15, 15]), attribute()])

    expect(wrapper.vm.viewOnlyChange).toBe(false)
  })

  it('says yes once the reader asks to see the rows', async () => {
    const wrapper = host([extent([0, 0, 10, 10])])
    wrapper.vm.applyExtent([5, 5, 15, 15])

    await wrapper.setProps({ showOnMap: true })

    expect(wrapper.vm.viewOnlyChange).toBe(false)
  })

  // Held by query and not as a flag. A flag set by a move and never cleared
  // would follow the reader into the next query and refuse it its zoom.
  it('says yes again as soon as the query is another query', () => {
    const wrapper = host([extent([0, 0, 10, 10])])
    wrapper.vm.applyExtent([5, 5, 15, 15])
    expect(wrapper.vm.viewOnlyChange).toBe(true)

    wrapper.vm.query = {
      ...wrapper.vm.query,
      conditions: [extent([5, 5, 15, 15]), attribute()],
    }

    expect(wrapper.vm.viewOnlyChange).toBe(false)
  })
})
