import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mocks hyparquet the way parquetCursor.spec.js does, so the read plan of a
// working set can be asserted without a real file: every call records the
// columns and the row range it asked for, and the rows come from tables in
// memory, one per partition.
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
import { estimateWorkingSet, readRowGeometries, readWorkingSet } from '../../src/utils/parquetWorkingSet.js'
import { clearParquetReadCache, FOOTER_FETCH_BYTES } from '../../src/utils/parquet.js'
import { clearExtentCache, readExtentCache } from '../../src/utils/partitionExtent.js'
import {
  ESTIMATED_BYTES_PER_SECOND,
  estimateRead,
  fastCopyBudget,
  FAST_COPY_MIN_BYTES,
  FAST_COPY_TARGET_SECONDS,
  PARTITION_OPEN_SECONDS,
  ROW_GROUP_SECONDS,
  WORKING_COPY_BYTES,
} from '../../src/utils/parquetShared.js'

// Two partitions of twelve rows in three row groups of four. In partition A
// rows 1, 2, 6 and 9 are named 'hit'; in partition B rows 0 and 11 are.
const TABLES = {
  'a.parquet': Array.from({ length: 12 }, (_, i) => ({
    name: [1, 2, 6, 9].includes(i) ? 'hit' : `a${i}`, id: i,
  })),
  'b.parquet': Array.from({ length: 12 }, (_, i) => ({
    name: [0, 11].includes(i) ? 'hit' : `b${i}`, id: 100 + i,
  })),
}

function fileMetadata(bytes = null) {
  return {
    num_rows: 12n,
    row_groups: [0, 1, 2].map(() => ({
      num_rows: 4n,
      columns: Object.entries(bytes ?? {}).map(([name, size]) => ({
        meta_data: { path_in_schema: [name], total_compressed_size: BigInt(size) },
      })),
    })),
  }
}

// A partition the reader already has open, which is what readWorkingSet takes
// in place of a URL so no transport runs in the test.
function source(url, bytes = null) {
  return {
    url,
    file: { url },
    metadata: fileMetadata(bytes),
    columnNames: ['name', 'id'],
    geometryColumn: null,
    bboxMapping: null,
    crs: null,
    crsDefinition: null,
  }
}

// A partition whose geometry column states its decoded size per row group,
// which is the number the geometry budget is charged against.
function geoSource(url, geometryBytes) {
  return {
    ...source(url),
    columnNames: ['name', 'id', 'geom'],
    geometryColumn: 'geom',
    metadata: {
      num_rows: 12n,
      row_groups: [0, 1, 2].map(() => ({
        num_rows: 4n,
        columns: [{
          meta_data: {
            path_in_schema: ['geom'],
            total_compressed_size: 0n,
            total_uncompressed_size: BigInt(geometryBytes),
          },
        }],
      })),
    },
  }
}

function chunk(name, bytes) {
  return {
    meta_data: {
      path_in_schema: [name],
      total_compressed_size: BigInt(bytes),
      total_uncompressed_size: BigInt(bytes),
    },
  }
}

// A wide table of points, where the shapes are the smallest thing in the file
// and the attributes are most of what the browser holds. The decoded budget of
// a working copy is charged against all of them (see WORKING_COPY_BYTES).
function wideSource(url, { geometry, attribute }) {
  return {
    ...source(url),
    columnNames: ['name', 'id', 'geom'],
    geometryColumn: 'geom',
    metadata: {
      num_rows: 12n,
      row_groups: [0, 1, 2].map(() => ({
        num_rows: 4n,
        columns: [chunk('geom', geometry), chunk('name', attribute), chunk('id', attribute)],
      })),
    },
  }
}

// A partition whose row groups state covering statistics, so its own extent
// can be read from its footer. Group 0 holds x 0 to 3, group 1 x 4 to 7 and
// group 2 x 8 to 11, which makes the file's extent [0, 0, 11, 1].
function geoBoxSource(url) {
  const bound = (name, min, max) => ({
    meta_data: {
      path_in_schema: ['bbox', name],
      total_compressed_size: 0n,
      statistics: { min_value: min, max_value: max },
    },
  })
  return {
    ...source(url),
    columnNames: ['name', 'id', 'geom'],
    geometryColumn: 'geom',
    bboxMapping: { xmin: 'bbox.xmin', ymin: 'bbox.ymin', xmax: 'bbox.xmax', ymax: 'bbox.ymax' },
    metadata: {
      num_rows: 12n,
      row_groups: [0, 1, 2].map(at => ({
        num_rows: 4n,
        columns: [
          chunk('geom', 10), chunk('name', 10), chunk('id', 10),
          bound('xmin', at * 4, at * 4 + 3), bound('ymin', 0, 1),
          bound('xmax', at * 4, at * 4 + 3), bound('ymax', 0, 1),
        ],
      })),
    },
  }
}

// A partition whose numeric column states a minimum and a maximum per row
// group, which is what rules a group out by value. One range per group.
function yearSource(url, ranges, bytes = 1000) {
  return {
    ...source(url),
    columnNames: ['year', 'id'],
    metadata: {
      num_rows: BigInt(4 * ranges.length),
      row_groups: ranges.map(([min, max]) => ({
        num_rows: 4n,
        columns: [
          {
            meta_data: {
              path_in_schema: ['year'],
              total_compressed_size: BigInt(bytes),
              total_uncompressed_size: BigInt(bytes),
              statistics: { min_value: min, max_value: max },
            },
          },
          chunk('id', bytes),
        ],
      })),
    },
  }
}

// A filter on a numeric column, as the chip bar builds one.
const year = (op, value) => [{
  id: 1, kind: 'attribute', enabled: true, column: 'year', valueKind: 'number', op, value: String(value),
}]

const hit = [{ id: 1, column: 'name', kind: 'text', op: 'eq', value: 'hit' }]

beforeEach(() => {
  vi.clearAllMocks()
  // The three readers share one read cache, which outlives a test: without this
  // the second test over the same file and query counts the reads of the first.
  clearParquetReadCache()
  parquetRead.mockImplementation(async (opts) => {
    const table = TABLES[opts.file.url]
    opts.onComplete(table.slice(opts.rowStart, opts.rowEnd)
      .map(row => Object.fromEntries(opts.columns.map(c => [c, row[c]]))))
  })
})

describe('readWorkingSet over one partition', () => {
  it('reads every row of an unfiltered file and reports a complete set', async () => {
    const result = await readWorkingSet({ files: [source('a.parquet')] })

    expect(result.rows).toHaveLength(12)
    expect(result.indexes[0]).toEqual({ file: 'a.parquet', index: 0 })
    expect(result.complete).toBe(true)
    expect(result.totalMatched).toEqual({ count: 12, exact: true })
    expect(result.scanned.partitions).toBe(1)
    expect(result.scanned.rowGroups).toBe(3)
    expect(result.columns).toEqual(['name', 'id'])
  })

  it('keeps every match of a filtered file and names the rows by file', async () => {
    const result = await readWorkingSet({ files: [source('a.parquet')], conditions: hit })

    expect(result.rows.map(row => row.id)).toEqual([1, 2, 6, 9])
    expect(result.indexes).toEqual([1, 2, 6, 9].map(index => ({ file: 'a.parquet', index })))
    expect(result.complete).toBe(true)
  })

  it('finishes the row group that reaches the target instead of truncating it', async () => {
    // The target is met inside the first group, which holds four rows. All four
    // come back: their bytes are already spent.
    const result = await readWorkingSet({ files: [source('a.parquet')], targetRows: 2 })

    expect(result.rows).toHaveLength(4)
    expect(result.complete).toBe(false)
    expect(result.totalMatched.exact).toBe(false)
    expect(result.scanned.rowGroups).toBe(1)
  })

  it('cuts a row group short at the hard ceiling', async () => {
    const result = await readWorkingSet({ files: [source('a.parquet')], targetRows: 10, maxRows: 2 })

    expect(result.rows).toHaveLength(2)
    expect(result.complete).toBe(false)
    // The rail and a budget call for different words from the caller: a set the
    // budget cut short grows when the reader spends more bytes, and a set the
    // rail cut short is as large as this browser sorts and draws.
    expect(result.cappedByRows).toBe(true)
    expect(result.cappedByBytes).toBeUndefined()
  })

  it('says nothing about the rail for a set that reached the end of the file', async () => {
    const result = await readWorkingSet({ files: [source('a.parquet')] })

    expect(result.cappedByRows).toBeUndefined()
  })

  it('reports a set that ends exactly on the target as complete', async () => {
    // Four rows over three groups of four is the whole file, so there is
    // nothing left to fetch and the set is the result.
    const result = await readWorkingSet({ files: [source('a.parquet')], targetRows: 12 })

    expect(result.rows).toHaveLength(12)
    expect(result.complete).toBe(true)
  })

  it('stops on the byte budget and says how far it got', async () => {
    const result = await readWorkingSet({
      files: [source('a.parquet', { name: 100, id: 100 })], maxBytes: 150,
    })

    expect(result.complete).toBe(false)
    expect(result.overBytes).toBeGreaterThan(150)
  })

  it('answers with the first row group even when it costs more than the budget', async () => {
    // One row group of this file costs 200 bytes and the budget is 10. A
    // budget that refuses the first group hands back an empty set, and an
    // empty set is a dead end: the reader drew an area over data they can see
    // and got a blank table. So the group goes through and the read stops.
    const result = await readWorkingSet({
      files: [source('a.parquet', { name: 100, id: 100 })], maxBytes: 10,
    })

    expect(result.rows).toHaveLength(4)
    expect(result.complete).toBe(false)
    expect(result.overBytes).toBeGreaterThan(10)
  })

  it('keeps the byte reason when the group it paid for passes the target', async () => {
    // The target is one row and the group the budget bought holds four. The
    // set is still short of the result, so the reason must stay the budget:
    // "stopped at the target" would hide that Fetch all needs more bytes.
    const result = await readWorkingSet({
      files: [source('a.parquet', { name: 100, id: 100 })], maxBytes: 10, targetRows: 1,
    })

    expect(result.rows).toHaveLength(4)
    expect(result.overBytes).toBeGreaterThan(10)
  })
})

describe('readWorkingSet over several partitions', () => {
  const files = () => [source('a.parquet'), source('b.parquet')]

  it('scans partitions in order and keeps row identity per file', async () => {
    const result = await readWorkingSet({ files: files(), conditions: hit })

    expect(result.rows.map(row => row.id)).toEqual([1, 2, 6, 9, 100, 111])
    expect(result.indexes.at(-1)).toEqual({ file: 'b.parquet', index: 11 })
    expect(result.scanned.partitions).toBe(2)
    expect(result.complete).toBe(true)
    expect(result.unopened).toEqual([])
  })

  it('stops at the first partition that meets the target and names the rest', async () => {
    const result = await readWorkingSet({ files: files(), targetRows: 4 })

    expect(result.rows).toHaveLength(4)
    expect(result.scanned.partitions).toBe(1)
    expect(result.unopened).toEqual(['b.parquet'])
    expect(result.complete).toBe(false)
  })

  it('shares one byte budget across the partitions', async () => {
    const result = await readWorkingSet({
      files: [source('a.parquet', { name: 100, id: 100 }), source('b.parquet', { name: 100, id: 100 })],
      maxBytes: 900,
    })

    // Three groups of 200 bytes each is the whole first partition, which leaves
    // one group of the second inside the budget and stops in the middle of it.
    expect(result.scanned.partitions).toBe(2)
    expect(result.complete).toBe(false)
    expect(result.rows).toHaveLength(16)
    expect(result.overBytes).toBeGreaterThan(900)
  })

  it('reports progress per row group and per partition', async () => {
    const seen = []
    await readWorkingSet({ files: files(), onProgress: event => seen.push(event) })

    expect(seen.length).toBeGreaterThanOrEqual(6)
    expect(seen.at(-1)).toMatchObject({ rows: 24, partitionsScanned: 2, partitionsTotal: 2 })
    expect(seen[0]).toMatchObject({ partitionsTotal: 2 })
  })

  it('aborts wherever it has reached', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(readWorkingSet({ files: files(), signal: controller.signal }))
      .rejects.toThrow('Aborted')
  })
})

describe('estimateWorkingSet', () => {
  it('totals the compressed columns of every partition and times the read', () => {
    const bytes = { name: 5 * 1024 * 1024, id: 5 * 1024 * 1024 }
    const estimate = estimateWorkingSet({
      sources: [source('a.parquet', bytes), source('b.parquet', bytes)],
    })

    // Two partitions of three groups, each group 10 MB over the two columns,
    // plus the footer the one partition the unfiltered scan opens costs.
    // 63 MB at 2.5 MB/s is 25 seconds, one partition opens before it, and the
    // six row groups are six awaited round trips at 1.4 s each.
    expect(estimate.bytes).toBe(60 * 1024 * 1024 + FOOTER_FETCH_BYTES)
    expect(estimate.footerBytes).toBe(FOOTER_FETCH_BYTES)
    expect(estimate.rowGroups).toBe(6)
    expect(estimate.seconds).toBeCloseTo(34.59, 2)
    expect(estimate.slow).toBe(true)
    expect(estimate.rows).toBe(24)
  })

  it('warns about a wide scan that reads almost nothing', () => {
    // A box the first partition misses prunes every row group of the sample,
    // so there are no bytes to charge. The browser still opens all sixty
    // partitions to find that out, and that wait is the thing to warn about.
    const box = [{ id: 1, kind: 'extent', enabled: true, column: 'geometry', bbox: [10, 10, 11, 11] }]
    const estimate = estimateWorkingSet({
      sources: [source('a.parquet', { name: 100, id: 100 })], conditions: box, partitions: 60,
    })

    // Almost no data bytes: the figure is the sixty footers and little else.
    expect(estimate.footerBytes).toBe(60 * FOOTER_FETCH_BYTES)
    expect(estimate.bytes - estimate.footerBytes).toBeLessThan(estimate.footerBytes / 100)
    expect(estimate.slow).toBe(true)
    // One second per partition, from the scans that were measured. A box drawn
    // over the 58 partitions of vida/dre-atlas took 40 to 90 seconds.
    expect(estimate.seconds).toBeGreaterThan(60)
  })

  it('warns once the read passes fifteen seconds', () => {
    const estimate = estimateWorkingSet({
      sources: [source('a.parquet', { name: 50 * 1024 * 1024, id: 0 })],
    })

    expect(estimate.slow).toBe(true)
  })

  it('charges an unfiltered read for the fraction of the rows the target asks for', () => {
    const bytes = { name: 5 * 1024 * 1024, id: 5 * 1024 * 1024 }
    const estimate = estimateWorkingSet({
      sources: [source('a.parquet', bytes)], targetRows: 3, partitions: 50,
    })

    // Three of twelve rows, and no filter, so the scan never leaves the first
    // partition however many there are.
    expect(estimate.bytes).toBe(30 * 1024 * 1024 * 0.25 + FOOTER_FETCH_BYTES)
  })

  it('charges a filter for the tested column of every partition it scans', () => {
    const estimate = estimateWorkingSet({
      sources: [source('a.parquet', { name: 1024 * 1024, id: 1024 * 1024 })],
      conditions: hit,
      targetRows: 12,
      partitions: 10,
    })

    // Three groups of 1 MB of `name` and 1 MB of `id`, over ten partitions. The
    // selected column is charged per partition as well as the tested one: the
    // filter matches rows in every partition, so every partition's matching
    // rows are read.
    expect(estimate.bytes).toBe(60 * 1024 * 1024 + 10 * FOOTER_FETCH_BYTES)
    // Ten partitions of three row groups, each one an awaited round trip.
    expect(estimate.rowGroups).toBe(30)
  })

  it('counts only the partitions a prune leaves', () => {
    const sources = [source('a.parquet', { name: 1024 * 1024, id: 1024 * 1024 })]
    // The same query over the same sample: fifty-eight partitions before a
    // spatial prune, and the two whose extent touches the drawn box after it.
    const whole = estimateWorkingSet({ sources, conditions: hit, targetRows: 12, partitions: 58 })
    const pruned = estimateWorkingSet({ sources, conditions: hit, targetRows: 12, partitions: 2 })

    expect(whole.footerBytes).toBe(58 * FOOTER_FETCH_BYTES)
    expect(pruned.footerBytes).toBe(2 * FOOTER_FETCH_BYTES)
    // Three groups of 1 MB of `name` and 1 MB of `id` over the two partitions
    // that survive.
    expect(pruned.bytes).toBe(12 * 1024 * 1024 + 2 * FOOTER_FETCH_BYTES)
    expect(pruned.rows).toBe(24)
    expect(pruned.seconds).toBeLessThan(whole.seconds)
  })

  /**
   * How to read `rows` and `decodedBytes`.
   *
   * The read keeps the matching share of each row group it opens
   * (`groupDecoded * taken / inGroup`), and the footers can only total whole
   * groups. No covering statistic says how many rows of a group a box or a
   * value matches, so a filtered figure is a ceiling and nothing better is
   * knowable before the read. A caller that called it "about" would give the
   * reader a number they could not trust.
   */
  it('calls an unfiltered figure a count and a filtered one a ceiling', () => {
    const sources = [source('a.parquet', { name: 1024, id: 1024 })]

    expect(estimateWorkingSet({ sources }).bound).toBe('exact')
    expect(estimateWorkingSet({ sources, conditions: hit }).bound).toBe('upper')
  })
})

/**
 * What a filtered read is charged, and why no byte budget shortens it.
 *
 * The read charges the decoded budget the matching share of each row group
 * (`groupDecoded * share`), so a filter that matches one row in a hundred never
 * comes near that budget and reads every group of the file. The estimate used
 * to project the budget onto a row count and charge the selected columns for
 * the fraction it named, which made it smaller the more selective the filter
 * was — anti-correlated with the read it described. A filter over 1% of an
 * 11 million row file was priced at 59 MB against a real 803 MB.
 */
describe('what a filter is charged', () => {
  const columns = ['name', 'id', 'geom']
  const sources = () => [wideSource('a.parquet', { geometry: 10, attribute: 100 })]

  it('prices every surviving row group, whatever the decoded budget', () => {
    const tight = estimateWorkingSet({ sources: sources(), columns, conditions: hit, maxDecodedBytes: 100 })
    const roomy = estimateWorkingSet({ sources: sources(), columns, conditions: hit })

    // Three groups of `name` tested (300 bytes) and of `geom` and `id`
    // selected (330), over the one partition, and the budget takes nothing off.
    expect(roomy.bytes).toBe(630 + FOOTER_FETCH_BYTES)
    expect(tight.bytes).toBe(roomy.bytes)
    expect(tight.rowGroups).toBe(3)
  })

  it('still stops at the target, which the read does honour', () => {
    const whole = estimateWorkingSet({ sources: sources(), columns, conditions: hit })
    const partial = estimateWorkingSet({ sources: sources(), columns, conditions: hit, targetRows: 3 })

    // A quarter of the twelve rows: the tested columns are read whole either
    // way, and a quarter of the selected ones comes back.
    expect(partial.bytes).toBe(300 + 330 * 0.25 + FOOTER_FETCH_BYTES)
    expect(partial.bytes).toBeLessThan(whole.bytes)
  })

  it('charges the selected columns of every partition it scans', () => {
    const one = estimateWorkingSet({ sources: sources(), columns, conditions: hit, partitions: 1 })
    const ten = estimateWorkingSet({ sources: sources(), columns, conditions: hit, partitions: 10 })

    expect(ten.bytes - ten.footerBytes).toBe((one.bytes - one.footerBytes) * 10)
    expect(ten.rowGroups).toBe(30)
  })
})

describe('pruning a row group by attribute statistics', () => {
  // Years 1900-1950, 1979 alone, and 2000-2010.
  const spread = () => [yearSource('a.parquet', [[1900, 1950], [1979, 1979], [2000, 2010]])]

  it('leaves out a group whose range cannot hold the value', () => {
    const estimate = estimateWorkingSet({ sources: spread(), conditions: year('eq', 1979) })

    expect(estimate.rowGroups).toBe(1)
    expect(estimate.rows).toBe(4)
    expect(estimate.bytes).toBe(2000 + FOOTER_FETCH_BYTES)
  })

  it('leaves out every group when no range can hold the value', () => {
    const estimate = estimateWorkingSet({ sources: spread(), conditions: year('eq', 1850) })

    expect(estimate.rowGroups).toBe(0)
    expect(estimate.bytes).toBe(FOOTER_FETCH_BYTES)
  })

  it('prunes by a comparison as well as by equality', () => {
    expect(estimateWorkingSet({ sources: spread(), conditions: year('gt', 1990) }).rowGroups).toBe(1)
    expect(estimateWorkingSet({ sources: spread(), conditions: year('lte', 1950) }).rowGroups).toBe(1)
    expect(estimateWorkingSet({ sources: spread(), conditions: year('gte', 1979) }).rowGroups).toBe(2)
  })

  // The value is inside every group's range, which is the common case for a
  // year filter over data written in no particular order: on the 93 row groups
  // of the BAG collection, `bouwjaar = 1979` prunes none of them.
  it('prunes nothing when every range straddles the value', () => {
    const straddling = [yearSource('a.parquet', [[1200, 2027], [1200, 2027], [1200, 2027]])]

    expect(estimateWorkingSet({ sources: straddling, conditions: year('eq', 1979) }).rowGroups).toBe(3)
  })

  // A statistic the writer left out, a column of text, a date: the group is
  // read exactly as it was before. A prune that is not provable is a row the
  // reader never sees.
  it('fails open when the footer states no statistics', () => {
    const plain = [source('a.parquet', { name: 1000, id: 1000 })]
    const numeric = [{
      id: 1, kind: 'attribute', enabled: true, column: 'id', valueKind: 'number', op: 'eq', value: '5',
    }]

    expect(estimateWorkingSet({ sources: plain, conditions: numeric }).rowGroups).toBe(3)
  })

  // hyparquet decodes an int64 statistic to a BigInt, and `Number` rounds one
  // past 2^53 to the nearest even. A bound rounded towards the value it is
  // compared with reads as settling a comparison it does not settle, and the
  // group holding the matching row is dropped. Neither side of the comparison
  // prunes outside the safe range.
  it('fails open on an int64 bound too large to count in ones', () => {
    const huge = [yearSource('a.parquet', [[9007199254740993n, 9007199254740993n]])]
    // The row satisfies `> 9007199254740992`, but both sides round to ...992,
    // which read as `max <= value`.
    const over = [{
      id: 1, kind: 'attribute', enabled: true, column: 'year',
      valueKind: 'number', op: 'gt', value: '9007199254740992',
    }]

    expect(estimateWorkingSet({ sources: huge, conditions: over }).rowGroups).toBe(1)
  })

  it('fails open on a value too large to count in ones', () => {
    const edge = [yearSource('a.parquet', [[9007199254740992n, 9007199254740992n]])]
    // The row satisfies `< 9007199254740993`, but the value parses to ...992,
    // which reads as `min >= value`.
    const under = [{
      id: 1, kind: 'attribute', enabled: true, column: 'year',
      valueKind: 'number', op: 'lt', value: '9007199254740993',
    }]

    expect(estimateWorkingSet({ sources: edge, conditions: under }).rowGroups).toBe(1)
  })

  it('fails open on a text comparison, whose statistics no number can order', () => {
    const texts = [{
      ...yearSource('a.parquet', [[1900, 1950], [1979, 1979], [2000, 2010]]),
      columnNames: ['year', 'id'],
    }]
    const asText = [{
      id: 1, kind: 'attribute', enabled: true, column: 'year', valueKind: 'text', op: 'eq', value: '1979',
    }]

    expect(estimateWorkingSet({ sources: texts, conditions: asText }).rowGroups).toBe(3)
  })

  // The estimate and the read must prune the same groups, or the estimate
  // describes a read that does not happen.
  it('is applied by the scan as well as by the estimate', async () => {
    await readWorkingSet({ files: spread(), conditions: year('eq', 1979) })

    const ranges = parquetRead.mock.calls.map(([options]) => [options.rowStart, options.rowEnd])
    expect(ranges.length).toBeGreaterThan(0)
    // Only the second group, rows 4 to 8. The other two are never read.
    for (const [start, end] of ranges) {
      expect(start).toBeGreaterThanOrEqual(4)
      expect(end).toBeLessThanOrEqual(8)
    }
  })

  it('leaves the scan alone when nothing can be pruned', async () => {
    const straddling = [yearSource('a.parquet', [[1200, 2027], [1200, 2027], [1200, 2027]])]
    await readWorkingSet({ files: straddling, conditions: year('eq', 1979) })

    const starts = parquetRead.mock.calls.map(([options]) => options.rowStart)
    expect(new Set(starts)).toEqual(new Set([0, 4, 8]))
  })
})

/**
 * The time a read takes, which is round trips before it is bytes.
 *
 * `readWorkingSet` awaits one row group at a time, so each group costs a round
 * trip however few bytes it holds. Measured against data.source.coop: a scan of
 * one 7 MB column over 93 row groups took 137.6 seconds, and bytes alone priced
 * it at two.
 */
describe('estimateRead', () => {
  it('charges a round trip for every row group', () => {
    const bytes = ESTIMATED_BYTES_PER_SECOND
    const plain = estimateRead({ bytes })
    const grouped = estimateRead({ bytes, rowGroups: 10 })

    expect(plain.seconds).toBeCloseTo(1 + PARTITION_OPEN_SECONDS, 6)
    expect(grouped.seconds - plain.seconds).toBeCloseTo(10 * ROW_GROUP_SECONDS, 6)
  })

  it('prices a read that names no row groups exactly as before', () => {
    expect(estimateRead({ bytes: 1000, partitions: 3, rowGroups: 0 }).seconds)
      .toBe(estimateRead({ bytes: 1000, partitions: 3 }).seconds)
  })

  // The `bouwjaar` scan of the benchmark: 7.4 MB spread over 93 row groups,
  // measured at 137.6 seconds. Bytes alone call it three.
  it('warns about a read of few bytes over many row groups', () => {
    const estimate = estimateRead({ bytes: 7_383_291, rowGroups: 93 })

    expect(estimate.seconds).toBeGreaterThan(120)
    expect(estimate.seconds).toBeLessThan(150)
    expect(estimate.slow).toBe(true)
  })

  // The whole working-copy read of the same query: 802.7 MB over the same 93
  // groups, measured at about 465 seconds.
  it('prices the read a sparse filter actually makes', () => {
    const estimate = estimateRead({ bytes: 802_679_837, rowGroups: 93 })

    expect(estimate.seconds).toBeGreaterThan(420)
    expect(estimate.seconds).toBeLessThan(480)
  })
})

describe('the scan and the partition-extent cache', () => {
  /**
   * Every footer the scan opens is cached as that partition's extent.
   *
   * The footer is the only thing an extent costs, and the scan has it in hand.
   * An estimate that runs later prunes by the cache, so without this seed a
   * dialog prices a drawn box against the one partition a preview had open —
   * and a box outside that partition reads "about 0 rows".
   */
  it('remembers the extent of every partition it opens', async () => {
    clearExtentCache()
    await readWorkingSet({ files: [geoBoxSource('a.parquet')] })

    expect(readExtentCache('a.parquet')).toEqual({ bbox: [0, 0, 11, 1] })
  })
})

describe('readRowGeometries', () => {
  it('reads the geometry of rows from several files, one group at a time', async () => {
    const geo = url => ({ ...source(url), geometryColumn: 'geom', columnNames: ['name', 'id', 'geom'] })
    parquetRead.mockImplementation(async (opts) => {
      opts.onComplete(Array.from({ length: opts.rowEnd - opts.rowStart }, (_, i) => ({
        geom: { type: 'Point', coordinates: [opts.rowStart + i, 0] },
      })))
    })

    const { geometries } = await readRowGeometries({
      sources: [geo('a.parquet'), geo('b.parquet')],
      indexes: [{ file: 'a.parquet', index: 1 }, { file: 'b.parquet', index: 5 }],
      geometryColumn: 'geom',
    })

    expect(geometries.get('a.parquet\n1')).toEqual({ type: 'Point', coordinates: [1, 0] })
    expect(geometries.get('b.parquet\n5')).toEqual({ type: 'Point', coordinates: [5, 0] })
  })

  // The caller owns the one transform from the file's CRS to lon/lat. A
  // reprojection here would be the second one, and a working set half in
  // metres and half in degrees draws half of itself at the equator.
  it('returns the column values of a projected file untouched', async () => {
    const utm = {
      ...source('utm.parquet'),
      geometryColumn: 'geom',
      columnNames: ['name', 'id', 'geom'],
      crs: 'EPSG:32610',
      crsDefinition: null,
    }
    parquetRead.mockImplementation(async (opts) => {
      opts.onComplete([{ geom: { type: 'Point', coordinates: [525000, 5040000] } }])
    })

    const { geometries } = await readRowGeometries({
      sources: [utm],
      indexes: [{ file: 'utm.parquet', index: 0 }],
      geometryColumn: 'geom',
    })

    expect(geometries.get('utm.parquet\n0')).toEqual({
      type: 'Point', coordinates: [525000, 5040000],
    })
  })

  // A collection of long lines can hold one row group bigger than the whole
  // geometry allowance. Drawing nothing tells the reader less than a part of
  // the set does, so the first group is always read.
  it('reads the first group even when it alone passes the budget', async () => {
    const big = {
      ...source('big.parquet', { geom: 500 }),
      geometryColumn: 'geom',
      columnNames: ['name', 'id', 'geom'],
    }
    parquetRead.mockImplementation(async (opts) => {
      opts.onComplete(Array.from({ length: opts.rowEnd - opts.rowStart }, (_, i) => ({
        geom: { type: 'Point', coordinates: [opts.rowStart + i, 0] },
      })))
    })

    const { geometries, bytes, overBytes } = await readRowGeometries({
      sources: [big],
      indexes: [0, 4, 8].map(index => ({ file: 'big.parquet', index })),
      geometryColumn: 'geom',
      maxBytes: 10,
    })

    // One group read, and the two that follow refused with the size it would
    // have taken to read the next.
    expect(geometries.size).toBe(1)
    expect(geometries.get('big.parquet\n0')).toEqual({ type: 'Point', coordinates: [0, 0] })
    expect(bytes).toBe(500)
    expect(overBytes).toBe(1000)
  })
})

// A row count says little about what the map must hold: 100,000 points are a
// few megabytes and 10,000 coastlines are hundreds. So the read charges the
// geometry column's decoded size and stops on a row-group boundary.
describe('the geometry budget of a working set', () => {
  it('stops before the row group that would cross the budget', async () => {
    const result = await readWorkingSet({
      files: [geoSource('a.parquet', 100)], maxGeometryBytes: 150,
    })

    // One group of four rows fits. The second would make 200 of a budget of 150.
    expect(result.rows).toHaveLength(4)
    expect(result.scanned.rowGroups).toBe(1)
    expect(result.scanned.geometryBytes).toBe(100)
    expect(result.complete).toBe(false)
    expect(result.cappedByGeometry).toBe(true)
  })

  it('always completes the first row group, whatever it costs', async () => {
    const result = await readWorkingSet({
      files: [geoSource('a.parquet', 100)], maxGeometryBytes: 10,
    })

    expect(result.rows).toHaveLength(4)
    expect(result.cappedByGeometry).toBe(true)
  })

  it('reads the whole file when the budget leaves room', async () => {
    const result = await readWorkingSet({
      files: [geoSource('a.parquet', 100)], maxGeometryBytes: 10000,
    })

    expect(result.rows).toHaveLength(12)
    expect(result.complete).toBe(true)
    expect(result.cappedByGeometry).toBeUndefined()
  })

  it('charges a filter only for the share of the geometry it keeps', async () => {
    // Unfiltered, this budget stops the read after one group. The filter keeps
    // four rows of twelve, so the set holds a quarter of the column and every
    // group is read.
    const result = await readWorkingSet({
      files: [geoSource('a.parquet', 100)], conditions: hit, maxGeometryBytes: 120,
    })

    expect(result.rows.map(row => row.id)).toEqual([1, 2, 6, 9])
    expect(result.complete).toBe(true)
  })

  it('estimates the read the budget allows, not the one the target asks for', async () => {
    const sources = [{
      ...geoSource('a.parquet', 100),
      metadata: {
        num_rows: 12n,
        row_groups: [0, 1, 2].map(() => ({
          num_rows: 4n,
          columns: [
            { meta_data: { path_in_schema: ['geom'], total_compressed_size: 400n, total_uncompressed_size: 100n } },
            { meta_data: { path_in_schema: ['id'], total_compressed_size: 400n, total_uncompressed_size: 400n } },
          ],
        })),
      },
    }]

    const roomy = estimateWorkingSet({ sources, targetRows: 12, maxGeometryBytes: 10000 })
    const tight = estimateWorkingSet({ sources, targetRows: 12, maxGeometryBytes: 150 })

    expect(tight.bytes).toBeLessThan(roomy.bytes)
  })
})

// The budget a working copy spends. The geometry of a point table is the
// smallest thing in it, so a geometry-only budget let a wide table of points
// through and the row ceiling then bound it instead.
describe('the decoded budget of a working set', () => {
  // Three groups of four rows, each 10 bytes of shapes and 200 bytes of
  // attributes: 210 a group, 630 in the file.
  const wide = () => wideSource('a.parquet', { geometry: 10, attribute: 100 })
  // What a working copy asks for: every column, the geometry included. A plain
  // query run leaves the geometry out, because its table does not show it.
  const copyColumns = ['name', 'id', 'geom']

  it('charges every column the read fetches, not the geometry alone', async () => {
    const result = await readWorkingSet({ files: [wide()], columns: copyColumns, maxDecodedBytes: 500 })

    // Two groups make 420. A third would make 630 of a budget of 500.
    expect(result.rows).toHaveLength(8)
    expect(result.scanned.decodedBytes).toBe(420)
    expect(result.scanned.geometryBytes).toBe(20)
    expect(result.complete).toBe(false)
    expect(result.cappedByBytes).toBe(true)
  })

  it('always completes the first row group, whatever it costs', async () => {
    const result = await readWorkingSet({ files: [wide()], columns: copyColumns, maxDecodedBytes: 10 })

    expect(result.rows).toHaveLength(4)
    expect(result.cappedByBytes).toBe(true)
  })

  it('reads the whole file when the budget leaves room', async () => {
    const result = await readWorkingSet({ files: [wide()], columns: copyColumns, maxDecodedBytes: 10000 })

    expect(result.rows).toHaveLength(12)
    expect(result.complete).toBe(true)
    expect(result.cappedByBytes).toBeUndefined()
  })

  // The same file under a geometry budget of the same size reads whole: 30
  // bytes of shapes against a budget of 500. This is the case the change is
  // for.
  it('binds where a geometry budget of the same size does not', async () => {
    const byGeometry = await readWorkingSet({ files: [wide()], columns: copyColumns, maxGeometryBytes: 500 })
    const byDecoded = await readWorkingSet({ files: [wide()], columns: copyColumns, maxDecodedBytes: 500 })

    expect(byGeometry.rows).toHaveLength(12)
    expect(byDecoded.rows).toHaveLength(8)
  })

  // What a resume is charged. Every counter a read has starts at zero, so the
  // copy's own size has to be handed back in: without it the first row group of
  // every resume took the exemption meant for the first group of the copy, and
  // ten presses of "Get more" grew the copy by ten budgets.
  it('seeds the decoded budget with the bytes the copy already holds', async () => {
    const result = await readWorkingSet({
      files: [wide()],
      columns: copyColumns,
      maxDecodedBytes: 500,
      heldBytes: 420,
      startCursor: { fileIndex: 0, groupIndex: 2, rowOffset: 0 },
    })

    // The copy holds two groups' worth. The third would carry it to 630 of a
    // budget of 500, so the resume stops before reading it.
    expect(result.rows).toHaveLength(0)
    expect(result.cappedByBytes).toBe(true)
  })

  it('still reads the first group of a resume the copy has room for', async () => {
    const result = await readWorkingSet({
      files: [wide()],
      columns: copyColumns,
      maxDecodedBytes: 700,
      heldBytes: 420,
      startCursor: { fileIndex: 0, groupIndex: 2, rowOffset: 0 },
    })

    expect(result.rows).toHaveLength(4)
    expect(result.cappedByBytes).toBeUndefined()
  })

  it('charges a filter only for the share of the rows it keeps', async () => {
    // Unfiltered this budget stops after two groups. The filter keeps four rows
    // of twelve, so the set holds a third of the file and every group is read.
    const result = await readWorkingSet({
      files: [wide()], columns: copyColumns, conditions: hit, maxDecodedBytes: 500,
    })

    expect(result.rows.map(row => row.id)).toEqual([1, 2, 6, 9])
    expect(result.complete).toBe(true)
  })

  it('reports the decoded size of every column an estimate would read', () => {
    const estimate = estimateWorkingSet({ sources: [wide()], columns: copyColumns, targetRows: 12 })

    expect(estimate.decodedBytes).toBe(630)
  })

  it('estimates the read the decoded budget allows, not the one the target asks for', () => {
    const roomy = estimateWorkingSet({ sources: [wide()], columns: copyColumns, targetRows: 12, maxDecodedBytes: 10000 })
    const tight = estimateWorkingSet({ sources: [wide()], columns: copyColumns, targetRows: 12, maxDecodedBytes: 500 })

    expect(tight.bytes).toBeLessThan(roomy.bytes)
    // The whole size is reported either way. A caller compares it against the
    // budget to decide whether a collection comes down entire, so a figure the
    // budget had clipped would answer "it fits" for every collection.
    expect(tight.decodedBytes).toBe(roomy.decodedBytes)
  })
})

describe('the rows a read reports as it goes', () => {
  it('hands each row group over as it decodes, and each row once', async () => {
    const batches = []
    const result = await readWorkingSet({
      files: [source('a.parquet')],
      onProgress: event => (event.batch ? batches.push(event.batch) : null),
    })

    expect(batches.length).toBeGreaterThan(1)
    expect(batches.flatMap(batch => batch.rows.map(row => row.id)))
      .toEqual(result.rows.map(row => row.id))
    expect(batches.flatMap(batch => batch.indexes)).toEqual(result.indexes)
  })
})

// ---------------------------------------------------------------------------
// Resuming a read
// ---------------------------------------------------------------------------
//
// A copy the reader stopped, or one a fast opening budget kept small, is
// extended by reading on from where the first read left off. The contract these
// cover is the only one that matters: the rows of two reads joined by a cursor
// are exactly the rows of one read that was never stopped, in the same order,
// with no row twice and none missed.

const idsOf = result => result.rows.map(row => row.id)

describe('readWorkingSet resumes from a cursor', () => {
  it('reports where it stopped and nothing once the files are exhausted', async () => {
    const short = await readWorkingSet({ files: [source('a.parquet')], targetRows: 4 })
    const whole = await readWorkingSet({ files: [source('a.parquet')] })

    expect(short.cursor).toEqual({ fileIndex: 0, groupIndex: 1, rowOffset: 0 })
    expect(whole.cursor).toBeNull()
  })

  it('takes up an unfiltered read exactly where the target stopped it', async () => {
    const files = [source('a.parquet'), source('b.parquet')]
    const first = await readWorkingSet({ files, targetRows: 4 })
    const rest = await readWorkingSet({ files, startCursor: first.cursor })
    const whole = await readWorkingSet({ files })

    expect(idsOf(first)).toEqual([0, 1, 2, 3])
    expect([...idsOf(first), ...idsOf(rest)]).toEqual(idsOf(whole))
    expect(rest.complete).toBe(true)
    expect(rest.cursor).toBeNull()
  })

  it('takes up a filtered read on the same row the first one would have read', async () => {
    const files = [source('a.parquet'), source('b.parquet')]
    const first = await readWorkingSet({ files, conditions: hit, targetRows: 2 })
    clearParquetReadCache()
    const rest = await readWorkingSet({ files, conditions: hit, startCursor: first.cursor })
    clearParquetReadCache()
    const whole = await readWorkingSet({ files, conditions: hit })

    expect(idsOf(first)).toEqual([1, 2])
    expect([...idsOf(first), ...idsOf(rest)]).toEqual(idsOf(whole))
    expect(rest.complete).toBe(true)
  })

  // The row ceiling is the one place a group is cut short, so it is the one
  // place a cursor has to name a row inside a group rather than a group.
  it('skips the rows an earlier read already took from a group it cut short', async () => {
    const files = [source('a.parquet')]
    const first = await readWorkingSet({ files, maxRows: 2 })
    const rest = await readWorkingSet({ files, maxRows: 2, startCursor: first.cursor })

    expect(first.cursor).toEqual({ fileIndex: 0, groupIndex: 0, rowOffset: 2 })
    expect(idsOf(first)).toEqual([0, 1])
    expect(idsOf(rest)).toEqual([2, 3])
    expect(rest.cursor).toEqual({ fileIndex: 0, groupIndex: 1, rowOffset: 0 })
  })

  // Each read spends its own budget. Three reads of one group each cover the
  // file, and the joined rows are the file.
  it('charges the decoded budget per read and leaves no gap at the seam', async () => {
    // 500 bytes a column over the two columns a row carries, so each row group
    // costs the budget 1,000 of its 1,500 and only one of them fits a read.
    const files = [wideSource('a.parquet', { geometry: 10, attribute: 500 })]
    const budget = { maxDecodedBytes: 1500 }
    const reads = []
    let cursor = null
    for (let at = 0; at < 3; at++) {
      // eslint-disable-next-line no-await-in-loop -- each read starts where the last stopped
      const read = await readWorkingSet({ files, ...budget, startCursor: cursor })
      reads.push(read)
      cursor = read.cursor
    }

    expect(reads.map(read => read.rows.length)).toEqual([4, 4, 4])
    expect(reads.flatMap(idsOf)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(reads[0].cappedByBytes).toBe(true)
    expect(reads[2].complete).toBe(true)
    expect(reads[2].cursor).toBeNull()
  })

  it('carries the cursor on every progress event, beside the rows it belongs to', async () => {
    const seen = []
    await readWorkingSet({
      files: [source('a.parquet')],
      targetRows: 4,
      onProgress: event => (event.batch ? seen.push(event.cursor) : null),
    })

    expect(seen.at(-1)).toEqual({ fileIndex: 0, groupIndex: 1, rowOffset: 0 })
  })
})

describe('readWorkingSet holds at the pause gate', () => {
  const settle = () => new Promise(resolve => setTimeout(resolve, 0))

  it('reads nothing while the gate is held and carries on when it opens', async () => {
    let open = null
    const gate = new Promise((resolve) => { open = resolve })
    const seen = []
    const read = readWorkingSet({
      files: [source('a.parquet')],
      waitToContinue: () => gate,
      onProgress: event => seen.push(event.rows),
    })
    await settle()

    expect(parquetRead).not.toHaveBeenCalled()
    expect(seen.every(rows => rows === 0)).toBe(true)

    open()
    const result = await read

    expect(result.rows).toHaveLength(12)
    expect(result.complete).toBe(true)
  })

  // The gate resolves and the scan still ends, because the signal is read the
  // moment it does. A reader who stops a paused read must not have one more row
  // group fetched on their behalf.
  it('lets an abort win over the group it was about to read', async () => {
    const controller = new AbortController()
    let open = null
    const gate = new Promise((resolve) => { open = resolve })
    const read = readWorkingSet({
      files: [source('a.parquet')],
      signal: controller.signal,
      waitToContinue: () => gate,
    })
    await settle()
    controller.abort()
    open()

    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
    expect(parquetRead).not.toHaveBeenCalled()
  })
})

describe('fastCopyBudget sizes the copy a reader opens with', () => {
  // What the budget it picks is worth: the read it describes takes about as
  // long as the target says. This is the property the clamps are exceptions to.
  const secondsFor = (budget, { totalBytes, bytes, rowGroups, partitions, bytesPerSecond }) => {
    const share = budget / totalBytes
    return estimateRead({
      bytes: bytes * share,
      partitions,
      rowGroups: rowGroups * share,
      ...(bytesPerSecond ? { bytesPerSecond } : {}),
    }).seconds
  }

  it('leaves a collection that already fits the budget whole', () => {
    expect(fastCopyBudget({ totalBytes: 40 * 1024 * 1024, bytes: 10 * 1024 * 1024 }))
      .toBe(40 * 1024 * 1024)
  })

  it('cuts a large collection to the share that fits the target', () => {
    const read = { totalBytes: 500e6, bytes: 200e6, rowGroups: 0, partitions: 1 }
    const budget = fastCopyBudget(read)

    expect(budget).toBeLessThan(WORKING_COPY_BYTES)
    expect(budget).toBeGreaterThan(FAST_COPY_MIN_BYTES)
    expect(secondsFor(budget, read)).toBeCloseTo(FAST_COPY_TARGET_SECONDS, 1)
  })

  // The defect this is written against: a budget picked from bytes alone. These
  // 10 MB are four seconds of transfer and spread over 200 awaited round trips,
  // which is four and a half minutes. Bytes alone would have asked for all of it.
  it('is bound by the round trips when those are the wait', () => {
    const read = { totalBytes: 400e6, bytes: 10e6, rowGroups: 200, partitions: 1 }
    const budget = fastCopyBudget(read)

    expect(budget).toBeLessThan(20 * 1024 * 1024)
    expect(secondsFor(budget, read)).toBeCloseTo(FAST_COPY_TARGET_SECONDS, 1)
  })

  it('spends more on a connection that has measured faster', () => {
    const read = { totalBytes: 100e6, bytes: 200e6, rowGroups: 0, partitions: 1 }

    expect(fastCopyBudget({ ...read, bytesPerSecond: 25e6 }))
      .toBeGreaterThan(fastCopyBudget(read))
  })

  it('never goes under the floor, however long the partitions alone take', () => {
    expect(fastCopyBudget({ totalBytes: 500e6, bytes: 200e6, rowGroups: 90, partitions: 20 }))
      .toBe(FAST_COPY_MIN_BYTES)
  })

  it('never goes over the default budget', () => {
    expect(fastCopyBudget({ totalBytes: 500e6, bytes: 0, rowGroups: 0, partitions: 1 }))
      .toBe(WORKING_COPY_BYTES)
  })

  it('falls back to the floor when nothing is known about the size', () => {
    expect(fastCopyBudget()).toBe(FAST_COPY_MIN_BYTES)
  })
})
