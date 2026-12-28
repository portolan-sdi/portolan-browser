import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock icebird so the loaders run without network or a real table.
const icebird = vi.hoisted(() => ({
  icebergMetadata: vi.fn(),
  icebergDataSource: vi.fn(),
  icebergQuery: vi.fn(),
  streamRowBatches: vi.fn(),
  urlResolver: vi.fn(() => ({ reader: vi.fn() })),
}))
vi.mock('icebird', () => icebird)

import { countIcebergRows, loadIcebergRows } from '../../src/utils/iceberg.js'
import { clearReadCache } from '../../src/utils/icebergReadCache.js'

const URL = 'https://example.com/wh/tbl/metadata/v1.metadata.json'

const FIELDS = [
  { id: 1, name: 'id', type: 'long' },
  { id: 2, name: 'name', type: 'string' },
]

function metadata(summary) {
  return {
    'current-schema-id': 0,
    schemas: [{ 'schema-id': 0, fields: FIELDS }],
    'current-snapshot-id': 7n,
    snapshots: [{ 'snapshot-id': 7n, summary }],
  }
}

// Feeds the mocked query result as one or more batches of rows.
function rowsAre(...batches) {
  icebird.streamRowBatches.mockImplementation(async function* () {
    for (const batch of batches) { yield batch }
  })
}

beforeEach(() => {
  // The loaders share a read cache per table, and each test builds its own table.
  clearReadCache()
  vi.clearAllMocks()
  icebird.urlResolver.mockReturnValue({ reader: vi.fn() })
  icebird.icebergDataSource.mockResolvedValue({ source: true })
  icebird.icebergQuery.mockResolvedValue({ result: true })
  icebird.icebergMetadata.mockResolvedValue(metadata({ 'total-records': '250' }))
  rowsAre([])
})

describe('countIcebergRows', () => {
  it('reads the live total out of the snapshot summary without running a query', async () => {
    icebird.icebergMetadata.mockResolvedValue(metadata({
      'total-records': '250',
      'total-position-deletes': '10',
    }))

    expect(await countIcebergRows(URL)).toEqual({ count: 240, exact: true })
    expect(icebird.icebergQuery).not.toHaveBeenCalled()
    expect(icebird.icebergDataSource).not.toHaveBeenCalled()
  })

  it('is not exact when the snapshot has equality deletes', async () => {
    icebird.icebergMetadata.mockResolvedValue(metadata({
      'total-records': '250',
      'total-equality-deletes': '4',
    }))

    expect(await countIcebergRows(URL)).toEqual({ count: 250, exact: false })
    expect(icebird.icebergQuery).not.toHaveBeenCalled()
  })

  it('has no count at all when the writer left total-records out', async () => {
    icebird.icebergMetadata.mockResolvedValue(metadata({ operation: 'append' }))

    expect(await countIcebergRows(URL)).toEqual({ count: null, exact: false })
    expect(icebird.icebergQuery).not.toHaveBeenCalled()
  })

  it('counts through the engine when a condition filters the rows', async () => {
    rowsAre([{ n: 42 }])

    expect(await countIcebergRows(URL, { where: 'id > 1' })).toEqual({ count: 42, exact: true })
    expect(icebird.icebergQuery.mock.calls[0][0].query)
      .toBe('SELECT COUNT(*) AS n FROM t WHERE (id > 1)')
  })

  it('takes a count the engine returns as a BigInt', async () => {
    rowsAre([{ n: 42n }])

    expect(await countIcebergRows(URL, { where: 'id > 1' })).toEqual({ count: 42, exact: true })
  })

  it('counts zero when the filtered result has no rows', async () => {
    rowsAre()

    expect(await countIcebergRows(URL, { where: "name = 'nobody'" })).toEqual({ count: 0, exact: true })
    expect(icebird.icebergQuery.mock.calls[0][0].query)
      .toBe("SELECT COUNT(*) AS n FROM t WHERE (name = 'nobody')")
  })
})

describe('loadIcebergRows order', () => {
  it('puts the compiled ORDER BY between the WHERE and the LIMIT', async () => {
    await loadIcebergRows(URL, { where: 'id > 1', orderBy: '"name" ASC', maxRows: 50, offset: 100 })

    expect(icebird.icebergQuery.mock.calls[0][0].query)
      .toBe('SELECT "id", "name" FROM t WHERE (id > 1) ORDER BY "name" ASC LIMIT 50 OFFSET 100')
  })

  it('leaves the statement unchanged without an order', async () => {
    await loadIcebergRows(URL, { where: 'id > 1', maxRows: 50, offset: 100 })

    expect(icebird.icebergQuery.mock.calls[0][0].query)
      .toBe('SELECT "id", "name" FROM t WHERE (id > 1) LIMIT 50 OFFSET 100')
  })
})
