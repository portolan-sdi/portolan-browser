import { describe, expect, it } from 'vitest'
import { collect, executeSql } from 'squirreling'
import {
  CONDITION_AREA, CONDITION_ATTRIBUTE, CONDITION_EXTENT, DEFAULT_LIMIT, QUERY_ERROR_AREA,
  bboxCrossesDateline, bboxFromRing, closedRing, columnKind, conditionValueKind,
  conditionsKey,
  conditionRings, mergeBoxes,
  conditionsToSql, conditionType, createAreaCondition, createAttributeCondition,
  attributeColumns, createExtentCondition, createQueryState, filterableColumns, isCompleteCondition,
  isEnabledCondition, newConditionId, normalizeBbox, normalizeLongitude, orderByToSql, parseBbox,
  polygonWkt, queryToSql, ringFromBbox, splitBbox, sridGeometryColumns,
  validateConditions,
} from '../../src/utils/queryBuilder'

const c = (column, kind, op, value = '') => ({ column, kind, op, value })

// The three condition shapes of the query state, written out rather than built,
// so a test states the exact condition the compiler reads.
const attr = (column, valueKind, op, value = '', rest = {}) => ({
  id: newConditionId(), kind: CONDITION_ATTRIBUTE, enabled: true, column, valueKind, op, value, ...rest,
})
const extent = (column, bbox, rest = {}) => ({
  id: newConditionId(), kind: CONDITION_EXTENT, enabled: true, column, bbox, ...rest,
})
const area = (column, ring, rest = {}) => ({
  id: newConditionId(), kind: CONDITION_AREA, enabled: true, column, ring, ...rest,
})

describe('columnKind', () => {
  it.each([
    ['long', 'number'], ['int', 'number'], ['double', 'number'], ['decimal(9,2)', 'number'],
    ['string', 'text'], ['uuid', 'text'], ['boolean', 'boolean'],
    ['date', 'date'], ['timestamp', 'date'], ['timestamptz', 'date'],
    ['geometry', 'geometry'], ['geometry(EPSG:4326)', 'geometry'], ['geometry(OGC:CRS84)', 'geometry'],
    ['geometry(EPSG:3857)', 'other'], ['geography(EPSG:4326)', 'other'], ['struct', 'other'], ['interval', 'other'],
    // The browser does not read the srid: spelling, so the builder offers no
    // filter on such a column. See sridGeometryColumns for the warning.
    ['geometry(srid:4326)', 'other'], ['geometry(SRID:4326)', 'other'],
    // srid:0 says the column has no CRS. The map cannot place it, but a box in
    // the column's own numbers still filters it.
    ['geometry(srid:0)', 'geometry'], ['geometry(SRID:0)', 'geometry'],
  ])('reads %s as %s', (type, kind) => {
    expect(columnKind(type)).toBe(kind)
  })

  it('offers attribute filters over every column but the geometry', () => {
    expect(attributeColumns([
      { name: 'g', type: 'geometry' }, { name: 'id', type: 'long' },
    ])).toEqual([{ name: 'id', type: 'long', kind: 'number' }])
  })

  it('offers only the columns a condition can read, a lon/lat geometry among them', () => {
    expect(filterableColumns([
      { name: 'g', type: 'geometry' }, { name: 'p', type: 'geometry(EPSG:3857)' }, { name: 'id', type: 'long' },
    ])).toEqual([
      { name: 'g', type: 'geometry', kind: 'geometry' },
      { name: 'id', type: 'long', kind: 'number' },
    ])
  })
})

describe('sridGeometryColumns', () => {
  it('names each srid column with the EPSG spelling to recommend', () => {
    expect(sridGeometryColumns([
      { name: 'g', type: 'geometry(srid:4326)' },
      { name: 'h', type: 'geography(SRID:3857, spherical)' },
      { name: 'ok', type: 'geometry(EPSG:4326)' },
      { name: 'id', type: 'long' },
    ])).toEqual([
      { name: 'g', crs: 'SRID:4326', recommend: 'EPSG:4326' },
      { name: 'h', crs: 'SRID:3857', recommend: 'EPSG:3857' },
    ])
  })

  it('leaves out srid:0, which names no code to resolve', () => {
    expect(sridGeometryColumns([{ name: 'g', type: 'geometry(srid:0)' }])).toEqual([])
  })

  it('finds nothing when every column spells its CRS in a way the browser reads', () => {
    expect(sridGeometryColumns([{ name: 'g', type: 'geometry(EPSG:4326)' }, { name: 'id', type: 'long' }])).toEqual([])
    expect(sridGeometryColumns()).toEqual([])
  })
})

describe('conditionsToSql', () => {
  it('joins the conditions with AND and quotes names and text', () => {
    expect(conditionsToSql([c('id', 'number', 'gte', '10'), c('na"me', 'text', 'eq', "O'Brien")]))
      .toBe('"id" >= 10 AND "na""me" = \'O\'\'Brien\'')
  })

  it('gives no condition for an empty list and skips an unfinished row', () => {
    expect(conditionsToSql([])).toBe('')
    expect(conditionsToSql([c('id', 'number', 'eq', '  ')])).toBe('')
  })

  it('writes the null checks, the text matches and the booleans', () => {
    expect(conditionsToSql([c('a', 'text', 'isNull')])).toBe('"a" IS NULL')
    expect(conditionsToSql([c('a', 'text', 'notNull')])).toBe('"a" IS NOT NULL')
    expect(conditionsToSql([c('a', 'text', 'contains', '50%')])).toBe('STRPOS(LOWER("a"), LOWER(\'50%\')) > 0')
    expect(conditionsToSql([c('a', 'text', 'starts', 'x')])).toBe('STRPOS(LOWER("a"), LOWER(\'x\')) = 1')
    expect(conditionsToSql([c('flag', 'boolean', 'eq', 'false')])).toBe('"flag" = FALSE')
    expect(conditionsToSql([c('a', 'text', 'ne', 'x')])).toBe('"a" <> \'x\'')
  })

  it('cannot carry SQL out of a text value', () => {
    expect(conditionsToSql([c('a', 'text', 'eq', "x' OR 1=1 --")])).toBe('"a" = \'x\'\' OR 1=1 --\'')
  })
})

describe('validateConditions date formats', () => {
  // The SQL engine accepts YYYY-MM-DD with an optional THH:MM:SS and throws on
  // anything else, so the validator must refuse the rest and let the viewer
  // show query.errors.invalidDate.
  // Every form the engine resolves to a timestamp must pass the validator.
  it.each([
    '2024-03-01',
    '2024-03-01T10:30:00',
    '2024-03-01 10:30:00',
    '2024-03-01T10:30:00Z',
    '2024-03-01T10:30:00.000Z',
    '2024-03-01T10:30',
  ])('accepts %s', (value) => {
    expect(validateConditions([c('d', 'date', 'eq', value)])).toBeNull()
  })

  // Every form the engine throws on must fail the validator.
  it.each([
    'Jan 5 2024',
    '2024/03/01',
    '2024-3-1',
    '2024',
    '01-03-2024',
    '2024-03-01T',
    '0000-00-00',
    '9999-99-99',
  ])('refuses %s', (value) => {
    expect(validateConditions([c('d', 'date', 'eq', value)]))
      .toEqual({ index: 0, reason: 'invalidDate' })
  })

  it('refuses a date the engine would throw on, rather than passing it through', async () => {
    const rows = [{ d: new Date('2024-03-01T00:00:00Z') }]
    const conditions = [c('d', 'date', 'eq', '2024/03/01')]
    expect(validateConditions(conditions)).not.toBeNull()
    // Proof the guard is needed: the SQL this would have produced throws.
    const query = `SELECT * FROM t WHERE (${conditionsToSql(conditions)})`
    await expect(collect(executeSql({ tables: { t: rows }, query }))).rejects.toThrow(/TIMESTAMP/)
  })
})

describe('validateConditions', () => {
  it('names the first condition with a value of the wrong type', () => {
    expect(validateConditions([c('a', 'text', 'eq', 'x'), c('n', 'number', 'eq', 'abc')]))
      .toEqual({ index: 1, reason: 'invalidNumber' })
    expect(validateConditions([c('d', 'date', 'gt', 'soon')])).toEqual({ index: 0, reason: 'invalidDate' })
    expect(validateConditions([c('n', 'number', 'isNull')])).toBeNull()
    expect(validateConditions([c('n', 'number', 'eq', '1e3')])).toBeNull()
  })
})

describe('parseBbox', () => {
  it('reads four numbers split by commas or spaces', () => {
    expect(parseBbox('-71.2, 42.2, -70.9 42.4')).toEqual([-71.2, 42.2, -70.9, 42.4])
  })

  it.each(['', '1,2,3', '1,2,3,x', '5,0,1,1', '0,5,1,1'])('refuses "%s"', (text) => {
    expect(parseBbox(text)).toBeNull()
  })
})

describe('a geometry condition', () => {
  it('compiles to the spatial functions of the engine', () => {
    expect(conditionsToSql([c('geom', 'geometry', 'intersects', '0, 1, 2, 3')]))
      .toBe('ST_INTERSECTS("geom", ST_MAKEENVELOPE(0, 1, 2, 3))')
    expect(conditionsToSql([c('geom', 'geometry', 'within', '0 1 2 3')]))
      .toBe('ST_WITHIN("geom", ST_MAKEENVELOPE(0, 1, 2, 3))')
    expect(conditionsToSql([c('geom', 'geometry', 'geoContains', '0,1,2,3')]))
      .toBe('ST_CONTAINS("geom", ST_MAKEENVELOPE(0, 1, 2, 3))')
  })

  it('names a box that is not a box', () => {
    expect(validateConditions([c('geom', 'geometry', 'intersects', '1,2,3')]))
      .toEqual({ index: 0, reason: 'invalidBbox' })
  })

  // A reader types a box one number at a time, so "1,2" is a state the SQL
  // disclosure renders on every keystroke. A compiler that threw on it took
  // the whole view down.
  it('compiles a half-typed box to no predicate and counts the chip unfinished', () => {
    const half = attr('geom', 'geometry', 'intersects', '1,2')

    expect(isCompleteCondition(half)).toBe(false)
    expect(conditionsToSql([half])).toBe('')
    expect(() => queryToSql({ conditions: [half] })).not.toThrow()
    expect(queryToSql({ conditions: [half] })).toBe('SELECT *\nFROM data')
    expect(conditionsToSql([half, attr('id', 'number', 'gte', '10')])).toBe('"id" >= 10')
  })

  it('still names the half-typed box, so the chip carries a reason', () => {
    expect(validateConditions([attr('geom', 'geometry', 'intersects', '1,2')]))
      .toEqual({ index: 0, reason: 'invalidBbox' })
    expect(validateConditions([attr('geom', 'geometry', 'intersects', '')])).toBeNull()
  })
})

// The map view has no bound on its longitudes: a reader can pan east without
// end, and the map then reports a west edge of 190 or a span past a full turn.
describe('longitudes that leave the map', () => {
  it('folds a longitude into the bounds of the world', () => {
    expect(normalizeLongitude(190)).toBe(-170)
    expect(normalizeLongitude(-190)).toBe(170)
    expect(normalizeLongitude(530)).toBe(170)
    expect(normalizeLongitude(10)).toBe(10)
    expect(normalizeLongitude(180)).toBe(180)
    expect(normalizeLongitude(-180)).toBe(-180)
    expect(normalizeLongitude('x')).toBeNull()
  })

  it('normalizes a box and clamps its latitudes to the poles', () => {
    expect(normalizeBbox([10, -10, 20, 10])).toEqual([10, -10, 20, 10])
    expect(normalizeBbox('10, -95, 20, 95')).toEqual([10, -90, 20, 90])
    expect(normalizeBbox([185, 0, 190, 10])).toEqual([-175, 0, -170, 10])
    expect(normalizeBbox('x')).toBeNull()
    expect(normalizeBbox(null)).toBeNull()
  })

  // Two pans east and the west edge is 190, which names the same meridian as
  // -170. The box then reads west of its east edge, and that is the only way a
  // box of four numbers can say that it covers two sides of the map.
  it('reads a box that crosses the antimeridian as a crossing box', () => {
    expect(normalizeBbox([170, -10, 190, 10])).toEqual([170, -10, -170, 10])
    expect(bboxCrossesDateline([170, -10, 190, 10])).toBe(true)
    expect(bboxCrossesDateline([10, -10, 20, 10])).toBe(false)
    expect(bboxCrossesDateline(null)).toBe(false)
  })

  // A reader who zooms out asks for everything, and the map reports a span of
  // a full turn or more. Folding its edges alone would leave a box of nothing.
  it('clamps a span of a full turn to the whole world', () => {
    expect(normalizeBbox([-200, -90, 200, 90])).toEqual([-180, -90, 180, 90])
    expect(normalizeBbox([0, -10, 360, 10])).toEqual([-180, -90, 180, 90])
    expect(splitBbox([-200, -90, 200, 90])).toEqual([[-180, -90, 180, 90]])
  })

  it('splits a crossing box into two boxes that stop at the antimeridian', () => {
    expect(splitBbox([170, -10, 190, 10]))
      .toEqual([[170, -10, 180, 10], [-180, -10, -170, 10]])
    expect(splitBbox([10, -10, 20, 10])).toEqual([[10, -10, 20, 10]])
    expect(splitBbox(null)).toEqual([])
  })
})

describe('a spatial condition over the antimeridian', () => {
  // One envelope would cover the wrong half of the planet, so the condition is
  // two envelopes. The conditions join with AND, which binds tighter than OR,
  // so the pair carries its own brackets.
  it('compiles the map view to two envelopes, OR-ed and bracketed', () => {
    expect(conditionsToSql([extent('geom', [170, -10, 190, 10])])).toBe(
      '(ST_INTERSECTS("geom", ST_MAKEENVELOPE(170, -10, 180, 10))'
      + ' OR ST_INTERSECTS("geom", ST_MAKEENVELOPE(-180, -10, -170, 10)))',
    )
    expect(conditionsToSql([extent('geom', [170, -10, 190, 10]), attr('id', 'number', 'gte', '10')]))
      .toBe(
        '(ST_INTERSECTS("geom", ST_MAKEENVELOPE(170, -10, 180, 10))'
        + ' OR ST_INTERSECTS("geom", ST_MAKEENVELOPE(-180, -10, -170, 10)))'
        + ' AND "id" >= 10',
      )
  })

  // Run on rows, because the complement of the box is what the old compiler
  // asked for: every row but the two the reader can see.
  it('finds the rows on both sides of the antimeridian and no others', async () => {
    const rows = [
      { id: 1n, geom: { type: 'Point', coordinates: [179, 0] } },
      { id: 2n, geom: { type: 'Point', coordinates: [-179, 0] } },
      { id: 3n, geom: { type: 'Point', coordinates: [0, 0] } },
    ]
    const where = conditionsToSql([extent('geom', [170, -10, 190, 10])])
    const result = await collect(executeSql({
      tables: { t: rows }, query: `SELECT id FROM t WHERE (${where})`,
    }))

    expect(result.map(row => Number(row.id))).toEqual([1, 2])
  })

  // The map hands its view over normalized, so a view that crosses arrives as
  // a west edge east of its east edge. That is the form the chip holds, and
  // every check on the chip has to read it as the crossing box it is. Through
  // `parseBbox`, which forbids it, the chip read as an unfinished one and the
  // reader was told their view "needs a box as four numbers".
  it('takes the normalized crossing box the map view arrives as', () => {
    const condition = extent('geom', [170, -10, -170, 10])

    expect(isCompleteCondition(condition)).toBe(true)
    expect(validateConditions([condition])).toBeNull()
    expect(conditionsToSql([condition])).toBe(
      '(ST_INTERSECTS("geom", ST_MAKEENVELOPE(170, -10, 180, 10))'
      + ' OR ST_INTERSECTS("geom", ST_MAKEENVELOPE(-180, -10, -170, 10)))',
    )
  })

  it('leaves a box that stays on one side as one envelope', () => {
    expect(conditionsToSql([extent('geom', [170, -10, 175, 10])]))
      .toBe('ST_INTERSECTS("geom", ST_MAKEENVELOPE(170, -10, 175, 10))')
  })

  // The chip holds the rectangle as the ring the reader drew, and the drawing
  // tool re-opens it from the box this reads back. A ring whose east corners
  // are numerically west of its west corners is a crossing box: the smallest
  // and largest number in it describe the exact complement, which is all of
  // the world but the strip the reader drew.
  it('round-trips a crossing box through a ring', () => {
    const ring = ringFromBbox([170, -10, 190, 10])

    expect(bboxFromRing(ring)).toEqual([170, -10, -170, 10])
    expect(bboxFromRing(ringFromBbox([1, 2, 3, 4]))).toEqual([1, 2, 3, 4])
  })

  it('compiles a drawn rectangle that crosses to two rectangles', () => {
    expect(conditionsToSql([area('geom', ringFromBbox([170, -10, 190, 10]))])).toBe(
      '(ST_INTERSECTS("geom", ST_GEOMFROMTEXT(\'POLYGON ((170 -10, 180 -10, 180 10, 170 10, 170 -10))\'))'
      + ' OR ST_INTERSECTS("geom",'
      + ' ST_GEOMFROMTEXT(\'POLYGON ((-180 -10, -170 -10, -170 10, -180 10, -180 -10))\')))',
    )
  })
})

// The SQL is what both formats run, so run it on rows the way the loaders do.
describe('the SQL that a query builds, run on rows', () => {
  const poly = (x0, y0, x1, y1) => ({
    type: 'Polygon', coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]],
  })
  const rows = [
    { id: 1n, name: 'Alpha', flag: true, day: new Date('2024-03-01T00:00:00Z'), geom: { type: 'Point', coordinates: [1, 1] } },
    { id: 2n, name: 'beta', flag: false, day: new Date('2024-04-01T00:00:00Z'), geom: poly(0, 0, 10, 10) },
    { id: 3n, name: null, flag: null, day: null, geom: poly(20, 20, 30, 30) },
    { id: 4n, name: '50% off', flag: true, day: new Date('2024-05-01T00:00:00Z'), geom: null },
  ]
  const ids = async (...conditions) => {
    const where = conditionsToSql(conditions)
    const result = await collect(executeSql({ tables: { t: rows }, query: `SELECT id FROM t WHERE (${where})` }))
    return result.map(row => Number(row.id))
  }

  it('compares numbers, dates and booleans, and a null matches no comparison', async () => {
    expect(await ids(c('id', 'number', 'gt', '1'))).toEqual([2, 3, 4])
    expect(await ids(c('day', 'date', 'gte', '2024-04-01'))).toEqual([2, 4])
    expect(await ids(c('flag', 'boolean', 'eq', 'true'))).toEqual([1, 4])
    expect(await ids(c('name', 'text', 'ne', 'beta'))).toEqual([1, 4])
  })

  it('matches text without regard to case, and a % matches itself', async () => {
    expect(await ids(c('name', 'text', 'contains', 'ALP'))).toEqual([1])
    expect(await ids(c('name', 'text', 'starts', 'be'))).toEqual([2])
    expect(await ids(c('name', 'text', 'contains', '%'))).toEqual([4])
  })

  it('checks for nulls', async () => {
    expect(await ids(c('name', 'text', 'isNull'))).toEqual([3])
    expect(await ids(c('name', 'text', 'notNull'))).toEqual([1, 2, 4])
  })

  it('requires all the conditions', async () => {
    expect(await ids(c('id', 'number', 'gt', '1'), c('flag', 'boolean', 'eq', 'true'))).toEqual([4])
  })

  it('finds the geometries that intersect, lie within, or contain a box', async () => {
    expect(await ids(c('geom', 'geometry', 'intersects', '0.5, 0.5, 2, 2'))).toEqual([1, 2])
    expect(await ids(c('geom', 'geometry', 'within', '0, 0, 5, 5'))).toEqual([1])
    expect(await ids(c('geom', 'geometry', 'geoContains', '1, 1, 2, 2'))).toEqual([2])
  })

  it('cannot carry SQL out of a text value', async () => {
    expect(await ids(c('name', 'text', 'eq', "x' OR 1=1 --"))).toEqual([])
  })

  it('keeps every digit of an integer past the safe range', async () => {
    const big = [{ id: 9007199254740993n }, { id: 9007199254740992n }, { id: -9007199254740993n }]
    const run = async condition => (await collect(executeSql({
      tables: { t: big }, query: `SELECT id FROM t WHERE (${conditionsToSql([condition])})`,
    }))).map(row => String(row.id))

    expect(conditionsToSql([c('id', 'number', 'eq', '9007199254740993')])).toBe('"id" = 9007199254740993n')
    expect(await run(c('id', 'number', 'eq', '9007199254740993'))).toEqual(['9007199254740993'])
    expect(await run(c('id', 'number', 'eq', '-9007199254740993'))).toEqual(['-9007199254740993'])
    expect(conditionsToSql([c('id', 'number', 'eq', '12')])).toBe('"id" = 12')
  })
})

describe('the query state', () => {
  it('starts empty, unordered, and capped at the default', () => {
    expect(DEFAULT_LIMIT).toBe(100)
    expect(createQueryState()).toEqual({ conditions: [], sort: null, limit: DEFAULT_LIMIT })
    expect(createQueryState({ limit: 5 })).toEqual({ conditions: [], sort: null, limit: 5 })
  })

  it('gives each condition an id of its own', () => {
    expect(newConditionId()).not.toBe(newConditionId())
  })

  it('builds an attribute condition from a column type', () => {
    const condition = createAttributeCondition('id', 'long')
    expect(condition).toMatchObject({
      kind: CONDITION_ATTRIBUTE, enabled: true, column: 'id', valueKind: 'number', op: 'eq', value: '',
    })
    expect(createAttributeCondition('flag', 'boolean')).toMatchObject({ valueKind: 'boolean', value: 'true' })
    expect(createAttributeCondition('geom', 'geometry')).toMatchObject({ valueKind: 'geometry', op: 'intersects' })
  })

  it('builds an extent and an area condition, each holding nothing until it is given one', () => {
    expect(createExtentCondition('geom', [0, 1, 2, 3]))
      .toMatchObject({ kind: CONDITION_EXTENT, enabled: true, column: 'geom', bbox: [0, 1, 2, 3] })
    expect(createExtentCondition('geom')).toMatchObject({ bbox: null })
    expect(createAreaCondition('geom', [[0, 0], [1, 0], [1, 1]]))
      .toMatchObject({ kind: CONDITION_AREA, enabled: true, column: 'geom', ring: [[0, 0], [1, 0], [1, 1]] })
    expect(createAreaCondition('geom')).toMatchObject({ ring: null })
  })

  it('reads the type and the value kind of every condition shape', () => {
    expect(conditionType(extent('geom', [0, 1, 2, 3]))).toBe(CONDITION_EXTENT)
    expect(conditionType(area('geom', [[0, 0], [1, 0], [1, 1]]))).toBe(CONDITION_AREA)
    expect(conditionType(attr('id', 'number', 'eq', '1'))).toBe(CONDITION_ATTRIBUTE)
    expect(conditionValueKind(attr('id', 'number', 'eq', '1'))).toBe('number')
    expect(conditionValueKind(extent('geom', [0, 1, 2, 3]))).toBe('other')
    expect(conditionValueKind()).toBe('other')
  })

  it('reads a condition the reader switched off', () => {
    expect(isEnabledCondition(attr('id', 'number', 'eq', '1'))).toBe(true)
    expect(isEnabledCondition(attr('id', 'number', 'eq', '1', { enabled: false }))).toBe(false)
    // A condition from before the model carries no `enabled` and counts as on.
    expect(isEnabledCondition(c('id', 'number', 'eq', '1'))).toBe(true)
  })
})

describe('an extent condition', () => {
  it('compiles through the envelope path a typed box uses', () => {
    expect(conditionsToSql([extent('geom', [-71.2, 42.2, -70.9, 42.4])]))
      .toBe('ST_INTERSECTS("geom", ST_MAKEENVELOPE(-71.2, 42.2, -70.9, 42.4))')
    expect(conditionsToSql([extent('na"me', [0, 1, 2, 3])]))
      .toBe('ST_INTERSECTS("na""me", ST_MAKEENVELOPE(0, 1, 2, 3))')
  })

  it('is unfinished until it holds a box', () => {
    expect(conditionsToSql([extent('geom', null)])).toBe('')
    expect(conditionsToSql([extent('geom', [1, 2, 3])])).toBe('')
    expect(conditionsToSql([extent('', [0, 1, 2, 3])])).toBe('')
  })
})

describe('an area condition', () => {
  it('compiles to an intersection with the polygon the reader drew', () => {
    expect(conditionsToSql([area('geom', [[0, 0], [10, 0], [10, 10]])]))
      .toBe('ST_INTERSECTS("geom", ST_GEOMFROMTEXT(\'POLYGON ((0 0, 10 0, 10 10, 0 0))\'))')
  })

  it('is unfinished until it holds a ring', () => {
    expect(conditionsToSql([area('geom', null)])).toBe('')
    expect(conditionsToSql([area('geom', [[0, 0], [1, 1]])])).toBe('')
  })
})

describe('a query of several conditions', () => {
  it('joins an attribute filter and the map view with AND', () => {
    expect(conditionsToSql([attr('id', 'number', 'gte', '10'), extent('geom', [0, 1, 2, 3])]))
      .toBe('"id" >= 10 AND ST_INTERSECTS("geom", ST_MAKEENVELOPE(0, 1, 2, 3))')
  })

  it('leaves a switched-off condition of every kind out of the SQL', () => {
    const off = { enabled: false }
    expect(conditionsToSql([
      attr('id', 'number', 'gte', '10', off),
      attr('name', 'text', 'eq', 'Alpha'),
    ])).toBe('"name" = \'Alpha\'')
    expect(conditionsToSql([
      extent('geom', [0, 1, 2, 3], off),
      attr('name', 'text', 'eq', 'Alpha'),
    ])).toBe('"name" = \'Alpha\'')
    expect(conditionsToSql([
      area('geom', [[0, 0], [1, 0], [1, 1]], off),
      attr('name', 'text', 'eq', 'Alpha'),
    ])).toBe('"name" = \'Alpha\'')
  })

  it('gives no filter at all when every condition is switched off', () => {
    expect(conditionsToSql([
      attr('id', 'number', 'gte', '10', { enabled: false }),
      extent('geom', [0, 1, 2, 3], { enabled: false }),
    ])).toBe('')
  })
})

describe('polygonWkt', () => {
  it('writes each corner as "x y" and closes an open ring', () => {
    expect(polygonWkt([[0, 0], [1, 0], [1, 1]])).toBe('POLYGON ((0 0, 1 0, 1 1, 0 0))')
    expect(closedRing([[0, 0], [1, 0], [1, 1]])).toEqual([[0, 0], [1, 0], [1, 1], [0, 0]])
  })

  it('does not close a ring that is closed already', () => {
    expect(polygonWkt([[0, 0], [1, 0], [1, 1], [0, 0]])).toBe('POLYGON ((0 0, 1 0, 1 1, 0 0))')
    expect(closedRing([[0, 0], [1, 0], [1, 1], [0, 0]])).toEqual([[0, 0], [1, 0], [1, 1], [0, 0]])
  })

  it.each([
    ['a ring of two corners', [[0, 0], [1, 1]]],
    ['a closed ring of two distinct corners', [[0, 0], [1, 1], [0, 0]]],
    ['a point', [[0, 0]]],
    ['an empty ring', []],
    ['a corner of one number', [[0], [1, 0], [1, 1]]],
    ['a non-numeric corner', [['x', 0], [1, 0], [1, 1]]],
    ['an infinite corner', [[Infinity, 0], [1, 0], [1, 1]]],
    ['a NaN corner', [[NaN, 0], [1, 0], [1, 1]]],
    ['a corner that is not a pair', [0, [1, 0], [1, 1]]],
    ['a ring that is not an array', 'POLYGON ((0 0, 1 0, 1 1, 0 0))'],
    ['nothing at all', null],
  ])('refuses %s', (_name, ring) => {
    expect(closedRing(ring)).toBeNull()
    expect(polygonWkt(ring)).toBeNull()
  })

  // Every corner is a finite number by the time closedRing has passed it, so
  // the WKT holds digits, signs, dots, spaces and commas and nothing else.
  // There is no quote in it to escape, which is why a drawn area skips the
  // quoting rules an attribute value goes through.
  it('writes nothing that would need escaping', () => {
    const wkt = polygonWkt([[-71.25, 42.2], [-70.9, 42.2], [-70.9, 42.45]])
    expect(wkt).toBe('POLYGON ((-71.25 42.2, -70.9 42.2, -70.9 42.45, -71.25 42.2))')
    expect(wkt).toMatch(/^POLYGON \(\([-0-9., ]+\)\)$/)
  })

  it('refuses a corner carrying a quote rather than quoting it into the statement', () => {
    const hostile = [["0' OR 1=1 --", 0], [1, 0], [1, 1]]
    expect(polygonWkt(hostile)).toBeNull()
    expect(conditionsToSql([area('geom', hostile)])).toBe('')
  })
})

describe('orderByToSql', () => {
  it('writes the column and the direction', () => {
    expect(orderByToSql({ column: 'id', dir: 'asc' })).toBe('"id" ASC')
    expect(orderByToSql({ column: 'id', dir: 'desc' })).toBe('"id" DESC')
    // Anything but desc is ascending, so a half-built sort still reads.
    expect(orderByToSql({ column: 'id' })).toBe('"id" ASC')
  })

  it('quotes a column name that needs it', () => {
    expect(orderByToSql({ column: 'na"me', dir: 'desc' })).toBe('"na""me" DESC')
  })

  it('gives an empty string when the reader has picked no order', () => {
    expect(orderByToSql(null)).toBe('')
    expect(orderByToSql()).toBe('')
    expect(orderByToSql({ dir: 'desc' })).toBe('')
  })
})

describe('queryToSql', () => {
  it('writes the empty query as a plain SELECT', () => {
    expect(queryToSql(createQueryState())).toBe('SELECT *\nFROM data\nLIMIT 100')
    expect(queryToSql()).toBe('SELECT *\nFROM data')
  })

  it('writes the WHERE, the ORDER BY and the LIMIT the state compiles to', () => {
    expect(queryToSql({
      conditions: [attr('id', 'number', 'gte', '10'), extent('geom', [0, 1, 2, 3])],
      sort: { column: 'id', dir: 'desc' },
      limit: 50,
    })).toBe([
      'SELECT *',
      'FROM data',
      'WHERE "id" >= 10 AND ST_INTERSECTS("geom", ST_MAKEENVELOPE(0, 1, 2, 3))',
      'ORDER BY "id" DESC',
      'LIMIT 50',
    ].join('\n'))
  })

  it('names the table and the columns the reader is shown', () => {
    expect(queryToSql(
      { conditions: [attr('id', 'number', 'eq', '1')], limit: 100 },
      { table: 'read_parquet(\'data.parquet\')', columns: ['id', 'na"me'] },
    )).toBe([
      'SELECT "id", "na""me"',
      'FROM read_parquet(\'data.parquet\')',
      'WHERE "id" = 1',
      'LIMIT 100',
    ].join('\n'))
  })

  it('leaves out the LIMIT when there is none and truncates one that is not whole', () => {
    expect(queryToSql({ conditions: [], limit: null })).toBe('SELECT *\nFROM data')
    expect(queryToSql({ conditions: [], limit: 0 })).toBe('SELECT *\nFROM data')
    expect(queryToSql({ conditions: [], limit: 25.7 })).toBe('SELECT *\nFROM data\nLIMIT 25')
  })

  it('leaves out a switched-off condition, so the statement matches the table', () => {
    expect(queryToSql({ conditions: [attr('id', 'number', 'eq', '1', { enabled: false })], limit: 100 }))
      .toBe('SELECT *\nFROM data\nLIMIT 100')
  })
})

describe('validateConditions on an extent and an area', () => {
  it('passes a box and a ring the compilers can read', () => {
    expect(validateConditions([extent('geom', [0, 1, 2, 3])])).toBeNull()
    expect(validateConditions([area('geom', [[0, 0], [1, 0], [1, 1]])])).toBeNull()
  })

  // A box or a ring the compilers cannot read has to be named. The compilers
  // drop such a condition, so without an error the only sign of it would be a
  // filter that silently does nothing.
  it.each([
    ['a box of three numbers', extent('geom', [1, 2, 3]), 'invalidBbox'],
    // A box whose corners are crossed is not here: the map view is the only
    // writer of an extent box, and it states a view that crosses the
    // antimeridian by putting its west edge east of its east edge. See "takes
    // the normalized crossing box the map view arrives as".
    ['a box of text', extent('geom', 'over there'), 'invalidBbox'],
    ['a ring of two corners', area('geom', [[0, 0], [1, 1]]), 'invalidArea'],
    ['a ring with a non-numeric corner', area('geom', [['x', 0], [1, 0], [1, 1]]), 'invalidArea'],
  ])('names %s', (_name, condition, reason) => {
    expect(isCompleteCondition(condition)).toBe(false)
    expect(validateConditions([condition])).toEqual({ index: 0, reason })
    expect(conditionsToSql([condition])).toBe('')
  })

  // A chip mid-edit is not a problem to scold the reader about.
  it.each([
    ['a box the reader has not drawn', extent('geom', null)],
    ['a ring the reader has not drawn', area('geom', null)],
  ])('says nothing about %s', (_name, condition) => {
    expect(isCompleteCondition(condition)).toBe(false)
    expect(validateConditions([condition])).toBeNull()
    expect(conditionsToSql([condition])).toBe('')
  })

  it('counts the chips as the bar shows them, disabled ones included', () => {
    const off = { ...extent('geom', [0, 1, 2, 3]), enabled: false }
    expect(validateConditions([off, area('geom', [[0, 0], [1, 1]])]))
      .toEqual({ index: 1, reason: 'invalidArea' })
  })

  it('says nothing about a condition the reader switched off', () => {
    expect(validateConditions([{ ...area('geom', [[0, 0], [1, 1]]), enabled: false }])).toBeNull()
  })

  it('names the reason for an area with the locale key the viewer reads', () => {
    expect(QUERY_ERROR_AREA).toBe('invalidArea')
  })
})

describe('parseBbox from an array', () => {
  it('takes the four numbers the extent chip holds', () => {
    expect(parseBbox([-71.2, 42.2, -70.9, 42.4])).toEqual([-71.2, 42.2, -70.9, 42.4])
  })

  it.each([
    [[1, 2, 3]],
    [[1, 2, 3, 4, 5]],
    [[1, 2, 3, 'x']],
    [[1, 2, 3, Infinity]],
    [[5, 0, 1, 1]],
    [[]],
  ])('refuses %j', (box) => {
    expect(parseBbox(box)).toBeNull()
  })
})

describe('conditionsKey', () => {
  it('tells two map views over the same column apart', () => {
    expect(conditionsKey([extent('geom', [0, 1, 2, 3])]))
      .not.toBe(conditionsKey([extent('geom', [0, 1, 2, 4])]))
    expect(conditionsKey([extent('geom', [0, 1, 2, 3])]))
      .toBe(conditionsKey([extent('geom', [0, 1, 2, 3])]))
  })

  it('tells two drawn areas apart', () => {
    expect(conditionsKey([area('geom', [[0, 0], [1, 0], [1, 1]])]))
      .not.toBe(conditionsKey([area('geom', [[0, 0], [2, 0], [2, 2]])]))
  })

  it('tells an attribute filter from the same filter over another column', () => {
    expect(conditionsKey([attr('id', 'number', 'eq', '1')]))
      .not.toBe(conditionsKey([attr('other', 'number', 'eq', '1')]))
  })

  it('tells a condition that is on from the same condition switched off', () => {
    const on = attr('id', 'number', 'eq', '1')
    expect(conditionsKey([on])).not.toBe(conditionsKey([{ ...on, enabled: false }]))
    const box = extent('geom', [0, 1, 2, 3])
    expect(conditionsKey([box])).not.toBe(conditionsKey([{ ...box, enabled: false }]))
  })

  it('does not depend on the id a chip carries', () => {
    expect(conditionsKey([attr('id', 'number', 'eq', '1')]))
      .toBe(conditionsKey([attr('id', 'number', 'eq', '1')]))
  })
})

// The map layer keeps conditions in its own state and can hand one back after
// the viewer has moved on, so a condition written against the older model —
// the column kind in `kind`, no condition type, no `enabled` — must still
// compile, validate and count exactly as it did.
describe('a condition from before the query state', () => {
  it('still compiles as an attribute filter', () => {
    expect(conditionsToSql([c('id', 'number', 'gte', '10')])).toBe('"id" >= 10')
    expect(conditionsToSql([c('name', 'text', 'contains', 'x')]))
      .toBe('STRPOS(LOWER("name"), LOWER(\'x\')) > 0')
    expect(conditionsToSql([c('geom', 'geometry', 'intersects', '0,1,2,3')]))
      .toBe('ST_INTERSECTS("geom", ST_MAKEENVELOPE(0, 1, 2, 3))')
  })

  it('still validates by its column kind', () => {
    expect(validateConditions([c('n', 'number', 'eq', 'abc')])).toEqual({ index: 0, reason: 'invalidNumber' })
    expect(validateConditions([c('n', 'number', 'eq', '10')])).toBeNull()
  })

  it('is still counted as finished and as switched on', () => {
    expect(isCompleteCondition(c('id', 'number', 'eq', '1'))).toBe(true)
    expect(isCompleteCondition(c('id', 'number', 'eq', '  '))).toBe(false)
    expect(isEnabledCondition(c('id', 'number', 'eq', '1'))).toBe(true)
  })

  it('mixes with a condition of the new shape', () => {
    expect(conditionsToSql([c('id', 'number', 'gte', '10'), extent('geom', [0, 1, 2, 3])]))
      .toBe('"id" >= 10 AND ST_INTERSECTS("geom", ST_MAKEENVELOPE(0, 1, 2, 3))')
  })
})

// The spatial SQL is what both formats run, so run it the way the loaders do.
describe('the spatial SQL that a query builds, run on rows', () => {
  const poly = (x0, y0, x1, y1) => ({
    type: 'Polygon', coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]],
  })
  const rows = [
    { id: 1n, geom: { type: 'Point', coordinates: [1, 1] } },
    { id: 2n, geom: poly(0, 0, 10, 10) },
    { id: 3n, geom: poly(20, 20, 30, 30) },
  ]
  const ids = async (...conditions) => {
    const where = conditionsToSql(conditions)
    const result = await collect(executeSql({ tables: { t: rows }, query: `SELECT id FROM t WHERE (${where})` }))
    return result.map(row => Number(row.id))
  }

  it('finds the rows the map view covers', async () => {
    expect(await ids(extent('geom', [0.5, 0.5, 2, 2]))).toEqual([1, 2])
    expect(await ids(extent('geom', [25, 25, 26, 26]))).toEqual([3])
  })

  it('finds the rows a drawn area covers', async () => {
    expect(await ids(area('geom', [[0.5, 0.5], [2, 0.5], [2, 2]]))).toEqual([1, 2])
    expect(await ids(area('geom', [[21, 21], [29, 21], [29, 29]]))).toEqual([3])
  })

  it('requires the map view and the drawn area together', async () => {
    expect(await ids(extent('geom', [0, 0, 100, 100]), area('geom', [[21, 21], [29, 21], [29, 29]])))
      .toEqual([3])
  })
})

describe('a crossing box narrower than a full turn', () => {
  // The world box is for a reader who zoomed out past a full turn. A view that
  // merely wraps the antimeridian is a narrow strip, and collapsing it to the
  // world would answer with every row on the planet.
  it('stays two windows rather than collapsing to the world', () => {
    expect(normalizeBbox([170, -10, -170, 10])).toEqual([170, -10, -170, 10])
    expect(bboxCrossesDateline([170, -10, -170, 10])).toBe(true)
    expect(splitBbox([170, -10, -170, 10]))
      .toEqual([[170, -10, 180, 10], [-180, -10, -170, 10]])
  })

  it('keeps the world only for a span of a full turn or more', () => {
    expect(normalizeBbox([-180, -10, 180, 10])).toEqual([-180, -90, 180, 90])
    expect(normalizeBbox([170, -10, 530, 10])).toEqual([-180, -90, 180, 90])
    // One degree short of a turn is still a strip, not the world.
    expect(normalizeBbox([170, -10, 529, 10])).toEqual([170, -10, 169, 10])
  })
})

describe('a condition built by hand from a list of rings', () => {
  // `rings` is the fallback `conditionGeometry` keeps for a condition a caller
  // assembled itself: the rings are parts, not holes, so a row matches when it
  // lies in either — as two conditions they would AND, and no row lies in both.
  // Nothing in the app writes the field; `areaShapeFields` owns `ring` and
  // `geometry` and writes no third one.
  const west = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]
  const east = [[90, 0], [100, 0], [100, 10], [90, 10], [90, 0]]
  const projected = area('geom', west, { rings: [west, east], projected: true })

  it('reads both rings off the condition, and a lone ring as a list of one', () => {
    expect(conditionRings(projected)).toEqual([west, east])
    expect(conditionRings({ ring: west })).toEqual([west])
    expect(conditionRings({})).toEqual([])
  })

  it('compiles the rings as one shape of two parts, not two conditions', () => {
    const sql = conditionsToSql([projected])
    expect(sql.match(/ST_GEOMFROMTEXT/g)).toHaveLength(1)
    expect(sql).toContain('MULTIPOLYGON')
    // Both parts are in the one shape, and nothing ANDs them: a row that meets
    // either matches, which is what the engine's own decompose does to a
    // MultiPolygon. As two conditions no row would lie in both.
    expect(sql).toContain('0 0, 10 0')
    expect(sql).toContain('90 0, 100 0')
    expect(sql).not.toContain(' AND ')
  })

  it('covers both rings with one box', () => {
    expect(mergeBoxes(null, [1, 2, 3, 4])).toEqual([1, 2, 3, 4])
    expect(mergeBoxes([1, 2, 3, 4], null)).toEqual([1, 2, 3, 4])
  })

  it('finds the rows in either ring, run on rows', async () => {
    const rows = [
      { id: 1n, geom: { type: 'Point', coordinates: [5, 5] } },
      { id: 2n, geom: { type: 'Point', coordinates: [95, 5] } },
      { id: 3n, geom: { type: 'Point', coordinates: [50, 5] } },
    ]
    const result = await collect(executeSql({
      tables: { t: rows }, query: `SELECT id FROM t WHERE (${conditionsToSql([projected])})`,
    }))

    expect(result.map(row => Number(row.id))).toEqual([1, 2])
  })
})
