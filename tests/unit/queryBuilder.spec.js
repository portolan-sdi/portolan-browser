import { describe, expect, it } from 'vitest'
import {
  columnKind, conditionsToPredicate, conditionsToSql, filterableColumns, validateConditions,
} from '../../src/utils/queryBuilder'

const c = (column, kind, op, value = '') => ({ column, kind, op, value })

describe('columnKind', () => {
  it.each([
    ['long', 'number'], ['int', 'number'], ['double', 'number'], ['decimal(9,2)', 'number'],
    ['string', 'text'], ['uuid', 'text'], ['boolean', 'boolean'],
    ['date', 'date'], ['timestamp', 'date'], ['timestamptz', 'date'],
    ['geometry', 'other'], ['geography(EPSG:4326)', 'other'], ['struct', 'other'], ['interval', 'other'],
  ])('reads %s as %s', (type, kind) => {
    expect(columnKind(type)).toBe(kind)
  })

  it('offers only the columns a condition can read', () => {
    expect(filterableColumns([{ name: 'g', type: 'geometry' }, { name: 'id', type: 'long' }]))
      .toEqual([{ name: 'id', type: 'long', kind: 'number' }])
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

describe('validateConditions', () => {
  it('names the first condition with a value of the wrong type', () => {
    expect(validateConditions([c('a', 'text', 'eq', 'x'), c('n', 'number', 'eq', 'abc')]))
      .toEqual({ index: 1, reason: 'invalidNumber' })
    expect(validateConditions([c('d', 'date', 'gt', 'soon')])).toEqual({ index: 0, reason: 'invalidDate' })
    expect(validateConditions([c('n', 'number', 'isNull')])).toBeNull()
    expect(validateConditions([c('n', 'number', 'eq', '1e3')])).toBeNull()
  })
})

describe('conditionsToPredicate', () => {
  const match = (conditions, row) => conditionsToPredicate(conditions)(row)

  it('matches all the conditions, like the SQL', () => {
    const conditions = [c('n', 'number', 'gt', '5'), c('s', 'text', 'contains', 'AB')]
    expect(match(conditions, { n: 6, s: 'xabx' })).toBe(true)
    expect(match(conditions, { n: 5, s: 'xabx' })).toBe(false)
    expect(match(conditions, { n: 6, s: 'x' })).toBe(false)
  })

  it('compares a 64-bit integer with a number', () => {
    expect(match([c('n', 'number', 'eq', '7')], { n: 7n })).toBe(true)
  })

  it('compares a date column with a date', () => {
    const row = { d: new Date('2024-03-01T00:00:00Z') }
    expect(match([c('d', 'date', 'gte', '2024-03-01')], row)).toBe(true)
    expect(match([c('d', 'date', 'lt', '2024-03-01')], row)).toBe(false)
  })

  it('matches a null only with the null check', () => {
    expect(match([c('n', 'number', 'ne', '1')], { n: null })).toBe(false)
    expect(match([c('n', 'number', 'isNull')], { n: null })).toBe(true)
    expect(match([c('n', 'number', 'notNull')], { n: null })).toBe(false)
    expect(match([c('s', 'text', 'starts', 'a')], { s: null })).toBe(false)
  })

  it('reads a boolean', () => {
    expect(match([c('f', 'boolean', 'eq', 'true')], { f: true })).toBe(true)
    expect(match([c('f', 'boolean', 'eq', 'true')], { f: false })).toBe(false)
  })
})
