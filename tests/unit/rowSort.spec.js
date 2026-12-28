import { describe, expect, it } from 'vitest'

// The order of a working set, over the sorter the previews actually call.
// squirreling is not mocked: the order under test is the engine's own, and a
// mock of it would test the mock. These cases came from parquetSort.spec.js,
// which drove the same pass through the read path that the working-set engine
// replaced.
import { sortCollectedRows, sortRowValues } from '../../src/utils/rowSort.js'

// Five rows as the table holds them: a value array per row, in `columns` order.
// `name` is out of order and holds a null, and `id` is out of order across the
// third row, so an order established over part of the set could not produce the
// expected result.
const columns = ['name', 'id', 'city']
const rows = [
  ['pear', 3, 'c0'],
  ['apple', 1, 'c1'],
  [null, 5, 'c2'],
  ['fig', 2, 'c3'],
  ['date', 4, 'c4'],
]
// The rows' positions in the file, which the map and "zoom to this row" look a
// row up by. Here they are the positions a plain read gives.
const indexes = [0, 1, 2, 3, 4]

// The value of one column, for each row of a result, in result order.
const valuesOf = (result, column) => result.rows.map(row => row[columns.indexOf(column)])

describe('sortRowValues', () => {
  it('orders the rows ascending and keeps the value-array shape', async () => {
    const result = await sortRowValues({ rows, columns, sort: { column: 'id', dir: 'asc' } })

    expect(valuesOf(result, 'id')).toEqual([1, 2, 3, 4, 5])
    // Still a value array per row, in `columns` order.
    expect(result.rows[0]).toEqual(['apple', 1, 'c1'])
  })

  it('orders the rows descending', async () => {
    const result = await sortRowValues({ rows, columns, sort: { column: 'id', dir: 'desc' } })

    expect(valuesOf(result, 'id')).toEqual([5, 4, 3, 2, 1])
    expect(valuesOf(result, 'city')).toEqual(['c2', 'c4', 'c0', 'c3', 'c1'])
  })

  it('puts nulls first', async () => {
    const result = await sortRowValues({ rows, columns, sort: { column: 'name', dir: 'asc' } })

    expect(valuesOf(result, 'name')).toEqual([null, 'apple', 'date', 'fig', 'pear'])
  })

  // The order moves the rows out of file order, so "zoom to this row" can no
  // longer take the row number for a file position. The positions come back
  // reordered with the rows, and a viewer that fabricated them would read
  // another row's geometry: row 0 of this result is file row 1.
  it('reorders the file positions with the rows', async () => {
    const result = await sortRowValues({
      rows, indexes, columns, sort: { column: 'id', dir: 'asc' },
    })

    expect(valuesOf(result, 'id')).toEqual([1, 2, 3, 4, 5])
    expect(result.indexes).toEqual([1, 3, 0, 4, 2])
  })

  it('keeps the file positions aligned when the order is descending', async () => {
    const result = await sortRowValues({
      rows, indexes, columns, sort: { column: 'id', dir: 'desc' },
    })

    expect(valuesOf(result, 'id')).toEqual([5, 4, 3, 2, 1])
    expect(result.indexes).toEqual([2, 4, 0, 3, 1])
  })

  it('carries no sort column into the rows it hands back', async () => {
    const result = await sortRowValues({
      rows, indexes, columns, sort: { column: 'id', dir: 'asc' },
    })

    // The file position rides through the query on a column of its own, which
    // must not reach the table: every row is as wide as `columns`.
    expect(result.rows.every(row => row.length === columns.length)).toBe(true)
  })

  it('leaves the order alone for a sort on a column the set does not hold', async () => {
    // The geometry column, which the table never reads, and a column the
    // reader has since hidden both arrive here. Neither is an order.
    const geometry = await sortRowValues({
      rows, indexes, columns, sort: { column: 'geom', dir: 'asc' },
    })
    const unknown = await sortRowValues({
      rows, indexes, columns, sort: { column: 'nope', dir: 'desc' },
    })

    expect(valuesOf(geometry, 'id')).toEqual([3, 1, 5, 2, 4])
    expect(geometry.indexes).toEqual(indexes)
    expect(valuesOf(unknown, 'id')).toEqual([3, 1, 5, 2, 4])
    expect(unknown.indexes).toEqual(indexes)
  })

  it('leaves the order alone with no sort', async () => {
    const result = await sortRowValues({ rows, indexes, columns, sort: null })

    expect(valuesOf(result, 'id')).toEqual([3, 1, 5, 2, 4])
    expect(result.rows[0]).toEqual(['pear', 3, 'c0'])
    expect(result.indexes).toEqual(indexes)
  })

  // The engine reads the column names off the rows it is given, so an ORDER BY
  // over no rows answers "Unknown columns" and the viewer paints a failed read
  // where "0 rows" is the answer. A filter that matches nothing is an ordinary
  // result, not a failure.
  it('sorts a set of no rows to a set of no rows', async () => {
    const result = await sortRowValues({
      rows: [], indexes: [], columns, sort: { column: 'id', dir: 'asc' },
    })

    expect(result.rows).toEqual([])
    expect(result.indexes).toEqual([])
  })

  // The whole point of the pass: one ORDER BY over the collected set, never
  // inside a row group. A group is a slice of the file, so an order
  // established within one would interleave the slices.
  it('orders across the whole set rather than within its parts', async () => {
    const result = await sortRowValues({ rows, columns, sort: { column: 'id', dir: 'asc' } })

    // Row 3 (id 2) and row 0 (id 3) sit either side of the middle of the set,
    // so this order crosses it.
    expect(valuesOf(result, 'id')).toEqual([1, 2, 3, 4, 5])
  })
})

describe('sortCollectedRows', () => {
  const objects = rows.map(values => Object.fromEntries(columns.map((n, i) => [n, values[i]])))

  it('orders row objects and strips the position carrier', async () => {
    const result = await sortCollectedRows({
      rows: objects, indexes, columns, sort: { column: 'id', dir: 'asc' },
    })

    expect(result.rows.map(row => row.id)).toEqual([1, 2, 3, 4, 5])
    expect(result.indexes).toEqual([1, 3, 0, 4, 2])
    expect(result.rows.every(row => Object.keys(row).every(k => columns.includes(k)))).toBe(true)
  })

  it('hands back what it was given when the sort names no column of the set', async () => {
    const result = await sortCollectedRows({
      rows: objects, indexes, columns, sort: { column: 'nope', dir: 'asc' },
    })

    expect(result.rows).toBe(objects)
    expect(result.indexes).toBe(indexes)
  })
})
