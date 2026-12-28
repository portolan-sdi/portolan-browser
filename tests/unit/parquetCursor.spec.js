import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mocks hyparquet the way parquetGeojson.spec.js does, so the cursor's read
// plan can be asserted without a real file: every call records the columns and
// the row range it asked for, and the rows come from a table in memory.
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
import {
  countMatchingRows,
  createParquetCursor,
  rowGroupMissesBbox,
} from '../../src/utils/parquet.js'

// Twelve rows in three row groups of four. Rows 1, 2, 6 and 9 are named 'hit'.
const HITS = [1, 2, 6, 9]
const table = Array.from({ length: 12 }, (_, i) => ({
  name: HITS.includes(i) ? 'hit' : `r${i}`,
  id: i,
  city: `c${i}`,
}))

// `bytes` gives each row group a compressed size per column, so a test can
// charge a read against the byte budget.
function fileMetadata(bytes = null) {
  return {
    num_rows: BigInt(table.length),
    row_groups: [0, 1, 2].map(() => ({
      num_rows: 4n,
      columns: Object.entries(bytes ?? {}).map(([name, size]) => ({
        meta_data: { path_in_schema: [name], total_compressed_size: BigInt(size) },
      })),
    })),
  }
}

const hit = [{ id: 1, column: 'name', kind: 'text', op: 'eq', value: 'hit' }]
const columns = ['name', 'id', 'city']
const reads = () => parquetRead.mock.calls.map(([o]) => ({
  columns: o.columns, rowStart: o.rowStart, rowEnd: o.rowEnd,
}))

beforeEach(() => {
  vi.clearAllMocks()
  parquetRead.mockImplementation(async (opts) => {
    opts.onComplete(table.slice(opts.rowStart, opts.rowEnd)
      .map(row => Object.fromEntries(opts.columns.map(c => [c, row[c]]))))
  })
})

describe('createParquetCursor, filtered', () => {
  const cursor = (options = {}) => createParquetCursor({
    file: {}, metadata: fileMetadata(), columns, conditions: hit, ...options,
  })

  it('hands back one batch at a time and reports the running count', async () => {
    const c = cursor({ batchSize: 2 })

    const first = await c.next()
    expect(first.indexes).toEqual([1, 2])
    expect(first.rows.map(row => row.id)).toEqual([1, 2])
    expect(first.done).toBe(false)
    expect(first.rowCount).toBe(2)

    // One batch spans row groups when a group holds fewer matches than the
    // batch: rows 6 and 9 come from the second and third group.
    const second = await c.next()
    expect(second.indexes).toEqual([6, 9])
    expect(second.rowCount).toBe(4)
    expect(second.done).toBe(true)
    expect(second.more).toBe(false)

    const past = await c.next()
    expect(past).toEqual({ rows: [], indexes: [], done: true, more: false, rowCount: 4 })
  })

  it('reads the tested column of each group and the other columns only at the matches', async () => {
    const c = cursor({ batchSize: 10 })
    await c.next()

    expect(reads()).toEqual([
      { columns: ['name'], rowStart: 0, rowEnd: 4 },
      { columns: ['name', 'id', 'city'], rowStart: 1, rowEnd: 3 },
      { columns: ['name'], rowStart: 4, rowEnd: 8 },
      { columns: ['name', 'id', 'city'], rowStart: 6, rowEnd: 7 },
      { columns: ['name'], rowStart: 8, rowEnd: 12 },
      { columns: ['name', 'id', 'city'], rowStart: 9, rowEnd: 10 },
    ])
  })

  it('reads no row group past the batch it was asked for', async () => {
    const c = cursor({ batchSize: 1 })
    await c.next()

    // The first row group only. Its two matches are read in one span, because
    // a read of one row fetches the whole chunk anyway, and the second row is
    // then served from memory.
    expect(reads()).toEqual([
      { columns: ['name'], rowStart: 0, rowEnd: 4 },
      { columns: ['name', 'id', 'city'], rowStart: 1, rowEnd: 3 },
    ])
    expect(c.done).toBe(false)

    parquetRead.mockClear()
    const second = await c.next()
    expect(second.indexes).toEqual([2])
    expect(reads()).toEqual([])
  })

  it('stops at `limit` and says that more rows match', async () => {
    const c = cursor({ batchSize: 10, limit: 2 })
    const batch = await c.next()

    expect(batch.indexes).toEqual([1, 2])
    expect(batch.more).toBe(true)
    expect(batch.done).toBe(true)
  })

  it('refuses a second batch while one is in flight', async () => {
    const c = cursor({ batchSize: 2 })
    const first = c.next()

    await expect(c.next()).rejects.toThrow(/one batch at a time/)
    await first
  })

  it('aborts a read in flight', async () => {
    const controller = new AbortController()
    const c = cursor({ batchSize: 10, signal: controller.signal })
    controller.abort()

    await expect(c.next()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('stops at the byte budget of the tested columns and reports the bytes', async () => {
    // A spatial filter puts the geometry column — most of the bytes of a vector
    // file — among the tested columns, so the first step alone can pass the
    // budget. 400 bytes a group, two groups, over a 500 byte budget.
    const c = createParquetCursor({
      file: {}, metadata: fileMetadata({ name: 400 }), columns, conditions: hit,
      batchSize: 10, maxBytes: 500,
    })
    const batch = await c.next()

    expect(batch.overBytes).toBe(800)
    expect(batch.done).toBe(true)
    // The first group was read and its matches kept; the second was not read.
    expect(batch.indexes).toEqual([1, 2])
    expect(reads().filter(read => read.columns.length === 1)).toHaveLength(1)
  })

  it('stops at the byte budget of the columns read at a match', async () => {
    const c = createParquetCursor({
      file: {}, metadata: fileMetadata({ id: 400, city: 400 }), columns, conditions: hit,
      batchSize: 10, maxBytes: 500,
    })
    const batch = await c.next()

    expect(batch.overBytes).toBe(800)
    expect(batch.rows).toEqual([])
  })

  it('serves later batches of a row group from memory, so the bytes do not depend on the batch size', async () => {
    // Every group costs 100 bytes of tested columns and 100 of the rest, so
    // the whole file is 600 bytes however the batches fall.
    const run = async (batchSize) => {
      vi.clearAllMocks()
      const c = createParquetCursor({
        file: {}, metadata: fileMetadata({ name: 100, id: 50, city: 50 }), columns,
        conditions: hit, batchSize, maxBytes: 700,
      })
      const indexes = []
      while (!c.done) {
        // eslint-disable-next-line no-await-in-loop -- one batch at a time is the contract
        const batch = await c.next()
        expect(batch.overBytes).toBeUndefined()
        indexes.push(...batch.indexes)
      }
      return { indexes, bytesRead: c.bytesRead, fetches: parquetRead.mock.calls.length }
    }

    const small = await run(2)
    const large = await run(100)
    expect(small.indexes).toEqual(HITS)
    expect(large.indexes).toEqual(HITS)
    expect(small.bytesRead).toBe(600)
    expect(large.bytesRead).toBe(600)
    // Six reads either way: the tested columns and one span per row group.
    expect(small.fetches).toBe(large.fetches)
  })

  it('hands back the rows it has when the budget stops the lookahead past the row cap', async () => {
    // The first group fills the cap. The lookahead over the second group would
    // pass the budget, which says nothing about the rows already read.
    const c = createParquetCursor({
      file: {}, metadata: fileMetadata({ name: 300 }), columns, conditions: hit,
      batchSize: 10, limit: 2, maxBytes: 500,
    })
    const batch = await c.next()

    expect(batch.overBytes).toBeUndefined()
    expect(batch.indexes).toEqual([1, 2])
    expect(batch.more).toBe(true)
    expect(batch.done).toBe(true)
  })

  it('skips a row group whose covering statistics miss the bbox', async () => {
    const metadata = fileMetadata()
    metadata.row_groups.forEach((group, i) => {
      group.columns = [
        { meta_data: { path_in_schema: ['bbox', 'xmin'], statistics: { min_value: i * 10 } } },
        { meta_data: { path_in_schema: ['bbox', 'ymin'], statistics: { min_value: 0 } } },
        { meta_data: { path_in_schema: ['bbox', 'xmax'], statistics: { max_value: i * 10 + 5 } } },
        { meta_data: { path_in_schema: ['bbox', 'ymax'], statistics: { max_value: 5 } } },
      ]
    })
    const bboxMapping = {
      xmin: 'bbox.xmin', ymin: 'bbox.ymin', xmax: 'bbox.xmax', ymax: 'bbox.ymax',
    }
    const c = createParquetCursor({
      file: {}, metadata, columns, conditions: hit, batchSize: 10,
      bbox: [0, 0, 6, 6], bboxMapping,
    })
    const batch = await c.next()

    // Only the first group is in the box, so only its rows are even tested.
    expect(batch.indexes).toEqual([1, 2])
    expect(reads().map(read => read.rowStart)).toEqual([0, 1])
  })
})

describe('createParquetCursor, unfiltered', () => {
  it('reads the file in batches, in file order', async () => {
    const c = createParquetCursor({
      file: {}, metadata: fileMetadata(), columns, batchSize: 5,
    })

    const first = await c.next()
    expect(first.indexes).toEqual([0, 1, 2, 3, 4])
    expect(first.done).toBe(false)
    expect(first.more).toBe(true)

    await c.next()
    const third = await c.next()
    expect(third.indexes).toEqual([10, 11])
    expect(third.done).toBe(true)
    expect(c.rowCount).toBe(12)
    expect(reads()).toEqual([
      { columns, rowStart: 0, rowEnd: 5 },
      { columns, rowStart: 5, rowEnd: 10 },
      { columns, rowStart: 10, rowEnd: 12 },
    ])
  })

  it('stops at `limit`', async () => {
    const c = createParquetCursor({
      file: {}, metadata: fileMetadata(), columns, batchSize: 100, limit: 3,
    })
    const batch = await c.next()

    expect(batch.indexes).toEqual([0, 1, 2])
    expect(batch.done).toBe(true)
  })
})

describe('rowGroupMissesBbox', () => {
  const mapping = { xmin: 'bbox.xmin', ymin: 'bbox.ymin', xmax: 'bbox.xmax', ymax: 'bbox.ymax' }
  const group = (xmin, ymin, xmax, ymax) => ({
    columns: [
      { meta_data: { path_in_schema: ['bbox', 'xmin'], statistics: { min_value: xmin } } },
      { meta_data: { path_in_schema: ['bbox', 'ymin'], statistics: { min_value: ymin } } },
      { meta_data: { path_in_schema: ['bbox', 'xmax'], statistics: { max_value: xmax } } },
      { meta_data: { path_in_schema: ['bbox', 'ymax'], statistics: { max_value: ymax } } },
    ],
  })

  it('keeps a group that overlaps the box', () => {
    expect(rowGroupMissesBbox(group(0, 0, 10, 10), mapping, [5, 5, 20, 20])).toBe(false)
  })

  it('skips a group east of the box', () => {
    expect(rowGroupMissesBbox(group(30, 0, 40, 10), mapping, [0, 0, 20, 20])).toBe(true)
  })

  it('skips a group north of the box', () => {
    expect(rowGroupMissesBbox(group(0, 30, 10, 40), mapping, [0, 0, 20, 20])).toBe(true)
  })

  it('keeps a group whose statistics are missing', () => {
    expect(rowGroupMissesBbox({ columns: [] }, mapping, [0, 0, 1, 1])).toBe(false)
  })

  it('keeps every group for a box that crosses the antimeridian', () => {
    // west 170, east -170: two boxes, not one interval. Pruning on it as one
    // interval would skip every group.
    expect(rowGroupMissesBbox(group(175, 0, 178, 10), mapping, [170, -20, -170, 20])).toBe(false)
    expect(rowGroupMissesBbox(group(0, 0, 10, 10), mapping, [170, -20, -170, 20])).toBe(false)
  })

  it('keeps every group when the file has no covering', () => {
    expect(rowGroupMissesBbox(group(30, 0, 40, 10), null, [0, 0, 20, 20])).toBe(false)
  })
})

describe('countMatchingRows', () => {
  it('counts every matching row, reading the tested column only', async () => {
    const result = await countMatchingRows({ file: {}, metadata: fileMetadata(), conditions: hit })

    expect(result).toEqual({ count: 4, exact: true, bytes: 0 })
    expect(reads()).toEqual([
      { columns: ['name'], rowStart: 0, rowEnd: 4 },
      { columns: ['name'], rowStart: 4, rowEnd: 8 },
      { columns: ['name'], rowStart: 8, rowEnd: 12 },
    ])
  })

  it('takes the count from the footer when there are no conditions', async () => {
    const result = await countMatchingRows({ file: {}, metadata: fileMetadata(), conditions: [] })

    expect(result).toEqual({ count: 12, exact: true, bytes: 0 })
    expect(parquetRead).not.toHaveBeenCalled()
  })

  it('reports a lower bound when the byte budget stops the scan', async () => {
    const result = await countMatchingRows({
      file: {}, metadata: fileMetadata({ name: 400 }), conditions: hit, maxBytes: 500,
    })

    expect(result).toMatchObject({ count: 2, exact: false, bytes: 800, overBytes: 800 })
  })

  it('reports the bytes it charged on the exact-success path', async () => {
    // Three row groups of 400 bytes of the tested column each. The count is
    // exact, and the figure is what a caller counting over several partitions
    // takes off one shared budget.
    const result = await countMatchingRows({
      file: {}, metadata: fileMetadata({ name: 400, id: 90 }), conditions: hit,
    })

    expect(result).toEqual({ count: 4, exact: true, bytes: 1200 })
  })

  it('charges only the row groups the bbox keeps', async () => {
    const mapping = { xmin: 'bbox.xmin', ymin: 'bbox.ymin', xmax: 'bbox.xmax', ymax: 'bbox.ymax' }
    const metadata = fileMetadata({ name: 400 })
    // Row group 1 alone sits inside the query box; the other two are far east.
    metadata.row_groups.forEach((group, index) => {
      const west = index === 1 ? 0 : 100
      group.columns.push(
        { meta_data: { path_in_schema: ['bbox', 'xmin'], statistics: { min_value: west } } },
        { meta_data: { path_in_schema: ['bbox', 'ymin'], statistics: { min_value: 0 } } },
        { meta_data: { path_in_schema: ['bbox', 'xmax'], statistics: { max_value: west + 1 } } },
        { meta_data: { path_in_schema: ['bbox', 'ymax'], statistics: { max_value: 1 } } },
      )
    })

    const result = await countMatchingRows({
      file: {}, metadata, conditions: hit, bbox: [0, 0, 2, 2], bboxMapping: mapping,
    })

    expect(result).toEqual({ count: 1, exact: true, bytes: 400 })
    expect(reads()).toEqual([{ columns: ['name'], rowStart: 4, rowEnd: 8 }])
  })

  it('aborts', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(countMatchingRows({
      file: {}, metadata: fileMetadata(), conditions: hit, signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' })
  })
})
