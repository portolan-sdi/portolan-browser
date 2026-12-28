import { collect, executeSql } from 'squirreling'
import { describe, expect, it } from 'vitest'

import { conditionsToSql, orderByToSql } from '../../src/utils/queryBuilder.js'
import { createCopyDefinition, createWorkingCopy, queryCopy } from '../../src/utils/workingCopy.js'

// The host's zone, pinned away from UTC for the whole file. A zoneless
// timestamp read host local and the same one read as UTC agree exactly when the
// host is UTC, which is what CI runs in, so a case that compared the two there
// would pass whatever the code did.
process.env.TZ = 'Europe/Amsterdam'

/**
 * The local query layer against the engine it mirrors.
 *
 * utils/workingCopy.js compiles a filter and an order to JavaScript, because a
 * copy answers inside one keystroke and an engine is asynchronous. That is a
 * second implementation of the same semantics, and a second implementation
 * drifts. So each case here runs the question both ways — through `queryCopy`
 * over the copy, and through squirreling over the same rows, from the SQL
 * utils/queryBuilder.js compiles — and asserts the two answers are the same
 * rows in the same order.
 *
 * The engine is the authority. It is what the disclosure under the table shows,
 * what the remote read ran to fill the copy, and what a reader reproduces with
 * their own tools. A copy that answered differently would show one answer before
 * a fetch and another after it.
 */

// The rows as a copy holds them, and as a table the engine reads. One source of
// rows for both, so the two answers differ only where the semantics do.
function bothWays(rows, { filters = [], sort = null, fields = null, geometries = null } = {}) {
  const copy = createWorkingCopy({
    definition: createCopyDefinition(),
    rows,
    columns: Object.keys(rows[0] ?? {}),
    refs: rows.map((_, index) => ({ file: 't', index })),
    geometries: geometries ?? rows.map(() => null),
    fields,
  })
  const local = queryCopy(copy, { filters, sort }).rows

  const where = conditionsToSql(filters)
  const order = orderByToSql(sort)
  // The row's own position rides through the query, so the engine's answer can
  // be compared with the copy's, which is a list of positions. The geometry is
  // a column of the table the engine reads and an array beside the copy's rows,
  // which is where each layer keeps it.
  const tagged = rows.map((row, index) => ({
    ...row,
    ...(geometries ? { geom: geometries[index] } : {}),
    at: index,
  }))
  const sql = ['SELECT * FROM t']
  if (where) {sql.push(`WHERE ${where}`)}
  if (order) {sql.push(`ORDER BY ${order}`)}
  return collect(executeSql({ tables: { t: tagged }, query: sql.join(' ') }))
    .then(engine => ({ local, engine: engine.map(row => row.at) }))
}

describe('the local layer answers as the engine answers', () => {
  /**
   * A text column of digits orders as text.
   *
   * Every one of '10', '9', '007' and '7' parses as a number, and comparing
   * them as numbers both reorders the column and ties '007' with '7'. The
   * engine orders the column as text, which is what the type says it is.
   */
  it('orders a text column of digits as text', async () => {
    const rows = [{ code: '10' }, { code: '9' }, { code: '007' }, { code: '7' }]
    const { local, engine } = await bothWays(rows, {
      sort: { column: 'code', dir: 'asc' },
      fields: [{ name: 'code', type: 'string' }],
    })

    expect(engine).toEqual([2, 0, 3, 1])
    expect(local).toEqual(engine)
  })

  // The same column with no schema in hand. The decoded values are strings, so
  // they say what the column is and the order still matches.
  it('orders a text column of digits as text with no schema given', async () => {
    const rows = [{ code: '10' }, { code: '9' }, { code: '007' }, { code: '7' }]
    const { local, engine } = await bothWays(rows, { sort: { column: 'code', dir: 'asc' } })

    expect(local).toEqual(engine)
  })

  // A real number column still orders as numbers, which is the other half of
  // the rule: the kind decides, and these values are numbers.
  it('orders a number column as numbers', async () => {
    const rows = [{ n: 10 }, { n: 9 }, { n: 7 }]
    const { local, engine } = await bothWays(rows, {
      sort: { column: 'n', dir: 'asc' },
      fields: [{ name: 'n', type: 'long' }],
    })

    expect(engine).toEqual([2, 1, 0])
    expect(local).toEqual(engine)
  })

  /**
   * A null boolean matches neither `= FALSE` nor `<> TRUE`.
   *
   * Both comparisons are NULL in SQL and neither row comes back. `Boolean(null)`
   * is false, so a test built on it matched the null row twice over: a row with
   * no value is not a row whose value is false.
   */
  it('leaves a null boolean out of an equality against false', async () => {
    const rows = [{ flag: true }, { flag: false }, { flag: null }]
    const { local, engine } = await bothWays(rows, {
      filters: [{ id: 1, column: 'flag', valueKind: 'boolean', op: 'eq', value: 'false' }],
    })

    expect(engine).toEqual([1])
    expect(local).toEqual(engine)
  })

  it('leaves a null boolean out of an inequality against true', async () => {
    const rows = [{ flag: true }, { flag: false }, { flag: null }]
    const { local, engine } = await bothWays(rows, {
      filters: [{ id: 1, column: 'flag', valueKind: 'boolean', op: 'ne', value: 'true' }],
    })

    expect(engine).toEqual([1])
    expect(local).toEqual(engine)
  })

  /**
   * Text equality trims what the reader typed and not what the column holds.
   *
   * `sqlValue` quotes the trimmed text, so a typed trailing space reaches the
   * engine as the trimmed value and matches the row that holds it exactly. An
   * untrimmed target matched the row with the trailing space instead, which is
   * the opposite row.
   */
  it('trims the typed value of a text equality, as the SQL does', async () => {
    const rows = [{ name: 'Potok' }, { name: 'Potok ' }]
    const { local, engine } = await bothWays(rows, {
      filters: [{ id: 1, column: 'name', valueKind: 'text', op: 'eq', value: 'Potok ' }],
    })

    expect(engine).toEqual([0])
    expect(local).toEqual(engine)
  })

  it('leaves the stored trailing space alone', async () => {
    const rows = [{ name: 'Potok' }, { name: 'Potok ' }]
    const { local, engine } = await bothWays(rows, {
      filters: [{ id: 1, column: 'name', valueKind: 'text', op: 'ne', value: 'Potok' }],
    })

    expect(engine).toEqual([1])
    expect(local).toEqual(engine)
  })
  /**
   * A descending sort keeps the nulls first.
   *
   * The engine decides where a null goes before it negates for DESC, and
   * negates only the order of two values. A comparator that negated the null
   * case along with them read the same ascending order and then put every null
   * at the other end of it.
   */
  it('keeps nulls first in a descending sort of numbers', async () => {
    const rows = [{ n: 3 }, { n: null }, { n: 1 }]
    const { local, engine } = await bothWays(rows, {
      sort: { column: 'n', dir: 'desc' },
      fields: [{ name: 'n', type: 'long' }],
    })

    expect(engine).toEqual([1, 0, 2])
    expect(local).toEqual(engine)
  })

  it('keeps nulls first in a descending sort of text', async () => {
    const rows = [{ s: 'b' }, { s: null }, { s: 'a' }]
    const { local, engine } = await bothWays(rows, {
      sort: { column: 's', dir: 'desc' },
      fields: [{ name: 's', type: 'string' }],
    })

    expect(engine).toEqual([1, 0, 2])
    expect(local).toEqual(engine)
  })

  it('keeps nulls first in a descending sort of booleans', async () => {
    const rows = [{ b: true }, { b: false }, { b: null }]
    const { local, engine } = await bothWays(rows, {
      sort: { column: 'b', dir: 'desc' },
      fields: [{ name: 'b', type: 'boolean' }],
    })

    expect(engine).toEqual([2, 0, 1])
    expect(local).toEqual(engine)
  })

  // The ascending half of the same three, which agreed all along and must keep
  // agreeing: the fix moves the nulls of a descending sort and nothing else.
  it('keeps nulls first in an ascending sort of numbers', async () => {
    const rows = [{ n: 3 }, { n: null }, { n: 1 }]
    const { local, engine } = await bothWays(rows, {
      sort: { column: 'n', dir: 'asc' },
      fields: [{ name: 'n', type: 'long' }],
    })

    expect(engine).toEqual([1, 2, 0])
    expect(local).toEqual(engine)
  })
  /**
   * An int64 past the safe range of a double keeps every digit.
   *
   * `numberLiteral` emits a BigInt literal for such an integer on purpose, so
   * the engine never matches 9007199254740993 against 9007199254740992. A local
   * test that read both sides through `Number` did exactly that, and showed a
   * row the SQL excluded.
   */
  it('matches an int64 past the safe range digit for digit', async () => {
    const rows = [{ n: 9007199254740992n }, { n: 9007199254740993n }]
    const { local, engine } = await bothWays(rows, {
      filters: [{ id: 1, column: 'n', valueKind: 'number', op: 'eq', value: '9007199254740993' }],
      fields: [{ name: 'n', type: 'long' }],
    })

    expect(engine).toEqual([1])
    expect(local).toEqual(engine)
  })

  // The other way round: rounding hid a row the SQL returns.
  it('orders an int64 past the safe range above its neighbour', async () => {
    const rows = [{ n: 9007199254740993n }]
    const { local, engine } = await bothWays(rows, {
      filters: [{ id: 1, column: 'n', valueKind: 'number', op: 'gt', value: '9007199254740992' }],
      fields: [{ name: 'n', type: 'long' }],
    })

    expect(engine).toEqual([0])
    expect(local).toEqual(engine)
  })

  it('sorts two int64 values past the safe range apart', async () => {
    const rows = [{ n: 9007199254740993n }, { n: 9007199254740992n }]
    const { local, engine } = await bothWays(rows, {
      sort: { column: 'n', dir: 'asc' },
      fields: [{ name: 'n', type: 'long' }],
    })

    expect(engine).toEqual([1, 0])
    expect(local).toEqual(engine)
  })

  // An int64 inside the safe range still compares as the number it is, which is
  // the behaviour the BigInt path must leave alone.
  it('matches an int64 inside the safe range against a typed number', async () => {
    const rows = [{ n: 3n }, { n: 4n }]
    const { local, engine } = await bothWays(rows, {
      filters: [{ id: 1, column: 'n', valueKind: 'number', op: 'gte', value: '4' }],
      fields: [{ name: 'n', type: 'long' }],
    })

    expect(engine).toEqual([1])
    expect(local).toEqual(engine)
  })
  /**
   * A typed timestamp with no zone is read as UTC.
   *
   * `Date.parse` reads a zoneless date-time host local, where the engine's
   * `toDate` appends a Z. A reader east of Greenwich asking for rows at or
   * after 09:00 therefore got the rows from 08:00Z locally and the rows from
   * 09:00Z out of the SQL beside the table.
   */
  it('reads a typed timestamp with no zone as UTC', async () => {
    const rows = [{ d: new Date('2024-03-02T08:30:00Z') }]
    const { local, engine } = await bothWays(rows, {
      filters: [{ id: 1, column: 'd', valueKind: 'date', op: 'gte', value: '2024-03-02T09:00:00' }],
      fields: [{ name: 'd', type: 'timestamp' }],
    })

    expect(engine).toEqual([])
    expect(local).toEqual(engine)
  })

  it('reads the same timestamp written with a space as UTC', async () => {
    const rows = [{ d: new Date('2024-03-02T08:30:00Z') }]
    const { local, engine } = await bothWays(rows, {
      filters: [{ id: 1, column: 'd', valueKind: 'date', op: 'gte', value: '2024-03-02 09:00:00' }],
      fields: [{ name: 'd', type: 'timestamp' }],
    })

    expect(engine).toEqual([])
    expect(local).toEqual(engine)
  })

  // A stated offset still means what it says, whatever the host's zone is.
  it('honours a stated offset on a typed timestamp', async () => {
    const rows = [{ d: new Date('2024-03-02T08:30:00Z') }]
    const { local, engine } = await bothWays(rows, {
      filters: [{ id: 1, column: 'd', valueKind: 'date', op: 'gte', value: '2024-03-02T09:00:00+02:00' }],
      fields: [{ name: 'd', type: 'timestamp' }],
    })

    expect(engine).toEqual([0])
    expect(local).toEqual(engine)
  })

  // A date-only value, which both sides read as UTC midnight all along.
  it('reads a typed date as UTC midnight', async () => {
    const rows = [{ d: new Date('2024-03-01T23:30:00Z') }]
    const { local, engine } = await bothWays(rows, {
      filters: [{ id: 1, column: 'd', valueKind: 'date', op: 'gte', value: '2024-03-02' }],
      fields: [{ name: 'd', type: 'timestamp' }],
    })

    expect(engine).toEqual([])
    expect(local).toEqual(engine)
  })
  /**
   * A drawn rectangle that wraps the antimeridian is two rectangles.
   *
   * `map.unproject` does not fold its longitudes, so a rectangle drawn after
   * panning east arrives as `[170, -5, 190, 5]`. The SQL splits it at the line
   * and ORs the halves, so the read fills the copy with rows on both sides. The
   * local test read the raw ring on a plane and hid the rows past 180.
   */
  it('splits a drawn area that wraps the antimeridian', async () => {
    const rows = [{ name: 'east' }, { name: 'west' }]
    const geometries = [
      { type: 'Point', coordinates: [175, 0] },
      { type: 'Point', coordinates: [-175, 0] },
    ]
    const { local, engine } = await bothWays(rows, {
      geometries,
      filters: [{
        id: 1,
        kind: 'area',
        column: 'geom',
        ring: [[170, -5], [190, -5], [190, 5], [170, 5]],
      }],
    })

    expect(engine).toEqual([0, 1])
    expect(local).toEqual(engine)
  })

  // A rectangle that stays one side of the line still compiles and answers as
  // the single polygon it is.
  it('leaves a drawn area clear of the antimeridian whole', async () => {
    const rows = [{ name: 'in' }, { name: 'out' }]
    const geometries = [
      { type: 'Point', coordinates: [175, 0] },
      { type: 'Point', coordinates: [-175, 0] },
    ]
    const { local, engine } = await bothWays(rows, {
      geometries,
      filters: [{
        id: 1,
        kind: 'area',
        column: 'geom',
        ring: [[170, -5], [179, -5], [179, 5], [170, 5]],
      }],
    })

    expect(engine).toEqual([0])
    expect(local).toEqual(engine)
  })
})
