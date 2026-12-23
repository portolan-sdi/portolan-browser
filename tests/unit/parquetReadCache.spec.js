import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The subject is how many times bytes move, so hyparquet is mocked the way
// parquetWorkingSet.spec.js mocks it: every read records the file, the columns
// and the row range it asked for, and the rows come from a table in memory.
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

import { asyncBufferFromUrl, parquetMetadataAsync, parquetRead, parquetSchema } from 'hyparquet'
import { clearParquetReadCache, loadParquetMetadata } from '../../src/utils/parquet.js'
import {
  countWorkingSet, readRowGeometries, readWorkingSet,
} from '../../src/utils/parquetWorkingSet.js'
import {
  FOOTER_CACHE_MAX_FILES,
  MATCH_CACHE_MAX_BYTES,
  PARQUET_CACHE_TTL_MS,
  parquetReadCacheStats,
  sharedGroupMatches,
  VALUES_CACHE_MAX_BYTES,
} from '../../src/utils/parquetReadCache.js'

// Twelve rows in three row groups of four. Rows 1, 2, 6 and 9 are named 'hit',
// and every row carries a shape. The geometry column is the expensive one, as
// it is in a real vector file, so the byte sizes below make it so.
const COLUMNS = ['name', 'id', 'geom']
const TABLE = Array.from({ length: 12 }, (_, i) => ({
  name: [1, 2, 6, 9].includes(i) ? 'hit' : `a${i}`,
  id: i,
  geom: { type: 'Point', coordinates: [i, i] },
}))

const BYTES = { name: 1000, id: 1000, geom: 900000 }

function fileMetadata() {
  return {
    num_rows: 12n,
    row_groups: [0, 1, 2].map(() => ({
      num_rows: 4n,
      columns: Object.entries(BYTES).map(([name, size]) => ({
        meta_data: { path_in_schema: [name], total_compressed_size: BigInt(size) },
      })),
    })),
  }
}

// A partition the reader already has open, which is what the working-set
// readers take in place of a URL so no transport runs.
function source(url) {
  return {
    url,
    file: { url },
    metadata: fileMetadata(),
    columnNames: COLUMNS,
    geometryColumn: 'geom',
    bboxMapping: null,
    crs: null,
    crsDefinition: null,
  }
}

const onName = [{ id: 1, column: 'name', kind: 'text', op: 'eq', value: 'hit' }]
const onShape = [{ id: 2, kind: 'extent', column: 'geom', bbox: [-1, -1, 20, 20] }]

// Every read of `column` from `url`, as `[rowStart, rowEnd]` pairs.
function readsOf(column, url = 'a.parquet') {
  return parquetRead.mock.calls
    .map(([options]) => options)
    .filter(options => options.file.url === url && options.columns.includes(column))
    .map(options => [options.rowStart, options.rowEnd])
}

beforeEach(() => {
  vi.clearAllMocks()
  clearParquetReadCache()
  parquetRead.mockImplementation(async (opts) => {
    const table = TABLE
    opts.onComplete(table.slice(opts.rowStart, opts.rowEnd)
      .map(row => Object.fromEntries(opts.columns.map(c => [c, row[c]]))))
  })
})

describe('the footer of a file is parsed once', () => {
  beforeEach(() => {
    asyncBufferFromUrl.mockImplementation(async ({ byteLength }) => ({
      byteLength: byteLength ?? 4096,
      slice: vi.fn(),
    }))
    parquetMetadataAsync.mockImplementation(async () => fileMetadata())
    parquetSchema.mockImplementation(() => ({
      children: COLUMNS.map(name => ({ element: { name, type: 'BYTE_ARRAY' } })),
    }))
  })

  it('parses one footer however many readers open the same URL', async () => {
    const first = await loadParquetMetadata('https://example.com/a.parquet')
    const second = await loadParquetMetadata('https://example.com/a.parquet')

    expect(parquetMetadataAsync).toHaveBeenCalledTimes(1)
    expect(parquetSchema).toHaveBeenCalledTimes(1)
    expect(second.metadata).toBe(first.metadata)
    expect(second.columnNames).toEqual(COLUMNS)
  })

  it('gives the second reader a handle of its own, opened with the known size', async () => {
    const first = await loadParquetMetadata('https://example.com/a.parquet')
    const second = await loadParquetMetadata('https://example.com/a.parquet')

    // A handle carries the signal of the run that opened it, so it is never
    // shared. Opening it again costs no HEAD: the size is already known.
    expect(second.file).not.toBe(first.file)
    expect(asyncBufferFromUrl.mock.calls[0][0].byteLength).toBeUndefined()
    expect(asyncBufferFromUrl.mock.calls[1][0].byteLength).toBe(4096)
  })

  it('parses one footer for two readers that open a URL together', async () => {
    await Promise.all([
      loadParquetMetadata('https://example.com/a.parquet'),
      loadParquetMetadata('https://example.com/a.parquet'),
    ])

    expect(parquetMetadataAsync).toHaveBeenCalledTimes(1)
  })

  it('parses a footer per URL and not one for the collection', async () => {
    await loadParquetMetadata('https://example.com/a.parquet')
    await loadParquetMetadata('https://example.com/b.parquet')

    expect(parquetMetadataAsync).toHaveBeenCalledTimes(2)
  })

  it('reads the footer again when the parse failed', async () => {
    parquetMetadataAsync.mockRejectedValueOnce(new Error('boom'))
    await expect(loadParquetMetadata('https://example.com/a.parquet')).rejects.toThrow('boom')

    await loadParquetMetadata('https://example.com/a.parquet')

    expect(parquetMetadataAsync).toHaveBeenCalledTimes(2)
  })

  it('keeps no more footers than its budget', async () => {
    for (let at = 0; at <= FOOTER_CACHE_MAX_FILES; at++) {
      // eslint-disable-next-line no-await-in-loop -- the order is the subject
      await loadParquetMetadata(`https://example.com/${at}.parquet`)
    }

    expect(parquetReadCacheStats().footers).toBe(FOOTER_CACHE_MAX_FILES)
  })

  it('reads the footer again once the cached parse is stale', async () => {
    vi.useFakeTimers()
    try {
      await loadParquetMetadata('https://example.com/a.parquet')
      vi.advanceTimersByTime(PARQUET_CACHE_TTL_MS + 1)
      await loadParquetMetadata('https://example.com/a.parquet')
    } finally {
      vi.useRealTimers()
    }

    expect(parquetMetadataAsync).toHaveBeenCalledTimes(2)
  })
})

describe('the tested columns of a query move once', () => {
  it('tests the geometry column once for the rows and the count together', async () => {
    const files = [source('a.parquet')]
    const [set, count] = await Promise.all([
      readWorkingSet({ files, conditions: onShape }),
      countWorkingSet({ files, conditions: onShape }),
    ])

    // Three row groups, one read of the tested column each, between the two
    // readers rather than each.
    expect(readsOf('geom')).toEqual([[0, 4], [4, 8], [8, 12]])
    expect(count).toEqual({ count: 12, exact: true })
    expect(set.rows).toHaveLength(12)
  })

  it('carries the tested columns into the rows instead of reading them again', async () => {
    const set = await readWorkingSet({ files: [source('a.parquet')], conditions: onShape })

    // The span that carries a row asks for the other columns only.
    const spans = parquetRead.mock.calls
      .map(([options]) => options.columns)
      .filter(columns => !columns.includes('geom'))
    expect(spans.every(columns => columns.join() === 'name,id')).toBe(true)
    expect(set.rows[0].geom).toEqual({ type: 'Point', coordinates: [0, 0] })
    expect(set.rows[0].name).toBe('a0')
  })

  it('tests an attribute column once for the rows, the count and the map', async () => {
    const files = [source('a.parquet')]
    const [set] = await Promise.all([
      readWorkingSet({ files, conditions: onName }),
      countWorkingSet({ files, conditions: onName }),
    ])
    const { geometries } = await readRowGeometries({
      sources: files, indexes: set.indexes, geometryColumn: 'geom',
    })

    expect(readsOf('name')).toEqual([[0, 4], [4, 8], [8, 12]])
    expect(geometries.size).toBe(4)
  })

  it('tests once when the count runs after the rows have landed', async () => {
    const files = [source('a.parquet')]
    await readWorkingSet({ files, conditions: onShape })
    await countWorkingSet({ files, conditions: onShape })

    expect(readsOf('geom')).toEqual([[0, 4], [4, 8], [8, 12]])
  })

  it('reads one span when two readers ask for the same shapes together', async () => {
    const files = [source('a.parquet')]
    const indexes = [{ file: 'a.parquet', index: 1 }, { file: 'a.parquet', index: 2 }]
    const both = await Promise.all([
      readRowGeometries({ sources: files, indexes, geometryColumn: 'geom' }),
      readRowGeometries({ sources: files, indexes, geometryColumn: 'geom' }),
    ])

    expect(readsOf('geom')).toEqual([[1, 3]])
    expect(both[0].geometries.size).toBe(2)
    expect(both[1].geometries.size).toBe(2)
  })

  it('does not answer one query with the matches of another', async () => {
    const files = [source('a.parquet')]
    const hits = await readWorkingSet({ files, conditions: onName })
    const all = await readWorkingSet({ files, conditions: onShape })

    expect(hits.rows.map(row => row.id)).toEqual([1, 2, 6, 9])
    expect(all.rows).toHaveLength(12)
    // Each query tested the columns it names, over every group.
    expect(readsOf('name')).toHaveLength(6)
  })

  it('does not answer one partition with the matches of another', async () => {
    const files = [source('a.parquet'), source('b.parquet')]
    await countWorkingSet({ files, conditions: onName })

    expect(readsOf('name', 'a.parquet')).toEqual([[0, 4], [4, 8], [8, 12]])
    expect(readsOf('name', 'b.parquet')).toEqual([[0, 4], [4, 8], [8, 12]])
  })
})

describe('the match cache stays inside its budget', () => {
  // The budget reads nothing of a positions array but its length, so a test
  // that must pass the budget stands one in rather than building millions of
  // numbers.
  const heavy = length => () => Promise.resolve({ positions: { length }, values: null })
  const third = Math.floor(MATCH_CACHE_MAX_BYTES / 8 / 3)

  afterEach(() => {
    clearParquetReadCache()
  })

  it('forgets the oldest row group once the positions pass the budget', async () => {
    await sharedGroupMatches('a\n0-4\nname\nq', heavy(third))
    await sharedGroupMatches('a\n4-8\nname\nq', heavy(third))
    expect(parquetReadCacheStats().groups).toBe(2)

    await sharedGroupMatches('a\n8-12\nname\nq', heavy(third))

    const stats = parquetReadCacheStats()
    expect(stats.groupBytes).toBeLessThanOrEqual(MATCH_CACHE_MAX_BYTES)
    expect(stats.groups).toBe(2)
  })

  it('keeps the decoded columns of a row group only inside the value budget', async () => {
    const read = () => Promise.resolve({ positions: [1, 2], values: new Map([[1, {}], [2, {}]]) })
    const bytes = Math.ceil(VALUES_CACHE_MAX_BYTES / 2) + 1
    await sharedGroupMatches('a\n0-4\nname\nq', read, { bytes })
    expect(parquetReadCacheStats().values).toBe(1)

    await sharedGroupMatches('a\n4-8\nname\nq', read, { bytes })

    const stats = parquetReadCacheStats()
    expect(stats.valueBytes).toBeLessThanOrEqual(VALUES_CACHE_MAX_BYTES)
    // The positions of both groups are still there: the expensive half goes
    // first, and the cheap half is what most readers came for.
    expect(stats.groups).toBe(2)
    expect(stats.values).toBe(1)
  })

  it('keeps no decoded columns for a reader that states no size', async () => {
    const read = () => Promise.resolve({ positions: [1], values: new Map([[1, {}]]) })
    await sharedGroupMatches('a\n0-4\nname\nq', read)

    expect(parquetReadCacheStats().values).toBe(0)
    expect(parquetReadCacheStats().valueBytes).toBe(0)
  })

  it('shares nothing when there is no key to share by', async () => {
    const read = vi.fn(() => Promise.resolve({ positions: [1], values: null }))
    await sharedGroupMatches(null, read)
    await sharedGroupMatches(null, read)

    expect(read).toHaveBeenCalledTimes(2)
    expect(parquetReadCacheStats().groups).toBe(0)
  })

  it('leaves a waiting reader with its own abort and the read with the next one', async () => {
    const controller = new AbortController()
    let settle
    const read = vi.fn(() => new Promise((resolve) => { settle = resolve }))
    const waiting = sharedGroupMatches('a\n0-4\nname\nq', read, { signal: controller.signal })
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })

    settle({ positions: [3], values: null })
    const joined = await sharedGroupMatches('a\n0-4\nname\nq', read)

    expect(read).toHaveBeenCalledTimes(1)
    expect(joined.positions).toEqual([3])
  })
})
