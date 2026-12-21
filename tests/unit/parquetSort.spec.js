import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mocks hyparquet the way parquetCursor.spec.js does, with one difference: this
// mock honours `rowFormat`, because the two paths of `loadParquetRows` differ in
// exactly that. The filtered path goes through parquetReadObjects and collects
// row objects; the unfiltered path goes through parquetRead and collects value
// arrays. squirreling itself is not mocked — the order under test is its own.
vi.mock('hyparquet', () => {
  const parquetRead = vi.fn()
  return {
    asyncBufferFromUrl: vi.fn(),
    parquetMetadataAsync: vi.fn(),
    parquetRead,
    parquetReadObjects: vi.fn(options => new Promise((resolve, reject) => {
      parquetRead({ ...options, rowFormat: 'object', onComplete: resolve }).catch(reject)
    })),
    parquetSchema: vi.fn(),
  }
})
vi.mock('hyparquet-compressors', () => ({ compressors: {} }))

import { parquetRead } from 'hyparquet'
import { loadParquetRows } from '../../src/utils/parquet.js'

// Five rows in two row groups, three then two. `name` is out of order and holds
// a null, and `id` is out of order across the group boundary, so an order that
// was established inside a group could not produce the expected result.
const table = [
  { name: 'pear', id: 3, city: 'c0' },
  { name: 'apple', id: 1, city: 'c1' },
  { name: null, id: 5, city: 'c2' },
  { name: 'fig', id: 2, city: 'c3' },
  { name: 'date', id: 4, city: 'c4' },
]

const metadata = {
  num_rows: BigInt(table.length),
  row_groups: [3n, 2n].map(num_rows => ({ num_rows, columns: [] })),
}

const columns = ['name', 'id', 'city']
// Rows 0, 2, 3 and 4: every row but 'apple'. Spans both row groups.
const bigIds = [{ id: 1, column: 'id', kind: 'number', op: 'gte', value: '2' }]

// The value of one column, for each row of a result, in result order.
const valuesOf = (data, column) => data.rows.map(row => row[data.columns.indexOf(column)])

beforeEach(() => {
  vi.clearAllMocks()
  parquetRead.mockImplementation(async (opts) => {
    const slice = table.slice(opts.rowStart, opts.rowEnd)
    opts.onComplete(opts.rowFormat === 'object'
      ? slice.map(row => Object.fromEntries(opts.columns.map(c => [c, row[c]])))
      : slice.map(row => opts.columns.map(c => row[c])))
  })
})

describe('loadParquetRows sort, unfiltered', () => {
  it('orders the rows ascending and keeps the value-array shape', async () => {
    const data = await loadParquetRows({}, metadata, columns, null, {
      sort: { column: 'id', dir: 'asc' },
    })

    expect(valuesOf(data, 'id')).toEqual([1, 2, 3, 4, 5])
    // Still a value array per row, in `columns` order, and the rest of the
    // result is untouched by the order.
    expect(data.rows[0]).toEqual(['apple', 1, 'c1'])
    expect(data.columns).toEqual(columns)
    expect(data.loadedRows).toBe(5)
    expect(data.totalRows).toBe(5)
  })

  // The order moves the rows out of file order, so "zoom to this row" can no
  // longer take the row number for a file position. The read reports the real
  // positions, and a viewer that fabricated them would read another row's
  // geometry: row 0 of this result is file row 1.
  it('reports the file position of every row', async () => {
    const data = await loadParquetRows({}, metadata, columns, null, {
      sort: { column: 'id', dir: 'asc' },
    })

    expect(data.rowIndexes).toEqual([1, 3, 0, 4, 2])
    expect(valuesOf(data, 'id')).toEqual([1, 2, 3, 4, 5])
  })

  it('reports no positions without a sort, where row i is file row i', async () => {
    const plain = await loadParquetRows({}, metadata, columns, null, {})
    const unread = await loadParquetRows({}, metadata, columns, null, {
      sort: { column: 'nope', dir: 'asc' },
    })

    expect(plain.rowIndexes).toBeUndefined()
    expect(unread.rowIndexes).toBeUndefined()
  })

  it('orders the rows descending', async () => {
    const data = await loadParquetRows({}, metadata, columns, null, {
      sort: { column: 'id', dir: 'desc' },
    })

    expect(valuesOf(data, 'id')).toEqual([5, 4, 3, 2, 1])
    expect(valuesOf(data, 'city')).toEqual(['c2', 'c4', 'c0', 'c3', 'c1'])
  })

  it('puts nulls first', async () => {
    const data = await loadParquetRows({}, metadata, columns, null, {
      sort: { column: 'name', dir: 'asc' },
    })

    expect(valuesOf(data, 'name')).toEqual([null, 'apple', 'date', 'fig', 'pear'])
  })

  it('leaves the file order alone for a sort on a column it does not read', async () => {
    const geometry = await loadParquetRows({}, metadata, [...columns, 'geom'], 'geom', {
      sort: { column: 'geom', dir: 'asc' },
    })
    const unknown = await loadParquetRows({}, metadata, columns, null, {
      sort: { column: 'nope', dir: 'desc' },
    })

    expect(valuesOf(geometry, 'id')).toEqual([3, 1, 5, 2, 4])
    expect(valuesOf(unknown, 'id')).toEqual([3, 1, 5, 2, 4])
  })

  it('leaves the file order alone with no sort', async () => {
    const data = await loadParquetRows({}, metadata, columns, null, {})

    expect(valuesOf(data, 'id')).toEqual([3, 1, 5, 2, 4])
    expect(data.rows[0]).toEqual(['pear', 3, 'c0'])
  })
})

describe('loadParquetRows sort, filtered', () => {
  it('reorders `rowIndexes` with the rows', async () => {
    const data = await loadParquetRows({}, metadata, columns, null, {
      conditions: bigIds, sort: { column: 'id', dir: 'asc' },
    })

    // Row 3 (id 2) is in the second group and row 0 (id 3) in the first, so the
    // order crosses the group boundary: one pass over the collected set, not a
    // pass inside each group.
    expect(valuesOf(data, 'id')).toEqual([2, 3, 4, 5])
    expect(data.rowIndexes).toEqual([3, 0, 4, 2])
    expect(data.loadedRows).toBe(4)
    expect(data.matchedAll).toBe(true)
  })

  it('keeps `rowIndexes` aligned when the order is descending', async () => {
    const data = await loadParquetRows({}, metadata, columns, null, {
      conditions: bigIds, sort: { column: 'id', dir: 'desc' },
    })

    expect(valuesOf(data, 'id')).toEqual([5, 4, 3, 2])
    expect(data.rowIndexes).toEqual([2, 4, 0, 3])
  })

  it('carries no sort column into the rows it hands back', async () => {
    const data = await loadParquetRows({}, metadata, columns, null, {
      conditions: bigIds, sort: { column: 'id', dir: 'asc' },
    })

    // The file position rides through the query on a column of its own, which
    // must not reach the table: every row is as wide as `columns`.
    expect(data.rows.every(row => row.length === columns.length)).toBe(true)
  })

  // The engine reads the column names off the rows it is given, so an ORDER BY
  // over no rows answers "Unknown columns" and the viewer paints a failed read
  // where "0 rows" is the answer. A filter that matches nothing is an ordinary
  // result, not a failure.
  it('sorts a result of no rows to a result of no rows', async () => {
    const none = [{ id: 9, column: 'id', kind: 'number', op: 'gt', value: '100' }]
    const data = await loadParquetRows({}, metadata, columns, null, {
      conditions: none, sort: { column: 'id', dir: 'asc' },
    })

    expect(data.rows).toEqual([])
    expect(data.rowIndexes).toEqual([])
    expect(data.loadedRows).toBe(0)
    expect(data.matchedAll).toBe(true)
  })

  it('leaves the match order alone with no sort', async () => {
    const data = await loadParquetRows({}, metadata, columns, null, { conditions: bigIds })

    expect(valuesOf(data, 'id')).toEqual([3, 5, 2, 4])
    expect(data.rowIndexes).toEqual([0, 2, 3, 4])
  })

  it('leaves the match order alone for a sort on a column it does not read', async () => {
    const data = await loadParquetRows({}, metadata, columns, null, {
      conditions: bigIds, sort: { column: 'nope', dir: 'asc' },
    })

    expect(data.rowIndexes).toEqual([0, 2, 3, 4])
  })
})
