import { describe, expect, it } from 'vitest'
import { collect, executeSql } from 'squirreling'
import {
  columnKind, conditionsToSql, filterableColumns, parseBbox, sridGeometryColumns, validateConditions,
} from '../../src/utils/queryBuilder'

const c = (column, kind, op, value = '') => ({ column, kind, op, value })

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
