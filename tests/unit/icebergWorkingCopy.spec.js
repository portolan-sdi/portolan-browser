import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock icebird so the read runs without network or a real table.
const icebird = vi.hoisted(() => ({
  icebergMetadata: vi.fn(),
  icebergDataSource: vi.fn(),
  icebergQuery: vi.fn(),
  streamRowBatches: vi.fn(),
  urlResolver: vi.fn(() => ({ reader: vi.fn() })),
}))
vi.mock('icebird', () => icebird)

import { estimateIcebergCopy, fetchIcebergWorkingCopy } from '../../src/utils/iceberg.js'
import { clearReadCache } from '../../src/utils/icebergReadCache.js'
import {
  createCopyDefinition, GEOMETRY_AREA, SCOPE_ENTIRE, SCOPE_SAMPLE, SCOPE_SUBSET,
} from '../../src/utils/workingCopy.js'
import { GEOMETRY_NONE } from '../../src/utils/queryShape.js'
import { WORKING_COPY_BYTES } from '../../src/utils/parquetShared.js'

const URL = 'https://example.com/wh/tbl/metadata/v1.metadata.json'

const GEOM_FIELDS = [
  { id: 1, name: 'geom', type: 'geometry' },
  { id: 2, name: 'id', type: 'long' },
  { id: 3, name: 'name', type: 'string' },
]

function metadata(fields = GEOM_FIELDS, extra = {}) {
  return {
    'current-schema-id': 0,
    schemas: [{ 'schema-id': 0, fields }],
    'current-snapshot-id': 7n,
    snapshots: [{
      'snapshot-id': 7n,
      summary: { 'total-records': '3', 'total-files-size-in-bytes': '1024' },
    }],
    ...extra,
  }
}

const point = (x, y) => ({ type: 'Point', coordinates: [x, y] })

// Feeds the mocked query result as one or more batches of rows.
function rowsAre(...batches) {
  icebird.streamRowBatches.mockImplementation(async function* () {
    for (const batch of batches) { yield batch }
  })
}

// The SQL the read compiled, which is what a definition turns into.
const lastQuery = () => icebird.icebergQuery.mock.calls.at(-1)[0].query

// Let every microtask the read is waiting on settle. The read opens the table,
// its schema and its data source before it reaches the first batch, and each of
// those is an await over a mocked promise.
const flush = async (ticks = 20) => {
  for (let at = 0; at < ticks; at++) {
    await Promise.resolve()
  }
}

/**
 * A pause gate that holds every time it is entered, as a paused read's does.
 *
 * `held` counts the times the read reached it, which is how a test tells a read
 * that is waiting from one that has not got there yet.
 */
const holdingGate = () => {
  const waiting = []
  const gate = {
    held: 0,
    hold: () => new Promise((resolve) => { gate.held++; waiting.push(resolve) }),
    release: () => waiting.shift()?.(),
  }
  return gate
}

beforeEach(() => {
  clearReadCache()
  vi.clearAllMocks()
  icebird.urlResolver.mockReturnValue({ reader: vi.fn() })
  icebird.icebergDataSource.mockResolvedValue({ source: true })
  icebird.icebergQuery.mockResolvedValue({ result: true })
  icebird.icebergMetadata.mockResolvedValue(metadata())
  rowsAre([
    { geom: point(1, 2), id: 1n, name: 'a' },
    { geom: point(3, 4), id: 2n, name: 'b' },
    { geom: null, id: 3n, name: 'c' },
  ])
})

describe('fetchIcebergWorkingCopy', () => {
  it('reads the whole table as the entire dataset', async () => {
    const { copy, geoInfo, fields } = await fetchIcebergWorkingCopy(URL)

    expect(copy.rows).toHaveLength(3)
    expect(copy.columns).toEqual(['id', 'name'])
    expect(copy.provenance.scope).toBe(SCOPE_ENTIRE)
    expect(copy.provenance.complete).toBe(true)
    expect(copy.provenance.rowCount).toBe(3)
    // The snapshot summary states the table's own count, which a copy that no
    // filter narrows is complete against.
    expect(copy.provenance.totalRows).toBe(3)
    expect(copy.provenance.totalRowsExact).toBe(true)
    expect(copy.geometries[0]).toEqual(point(1, 2))
    // A row with no shape is still a row of the table.
    expect(copy.geometries[2]).toBeNull()
    expect(geoInfo.geometryColumn).toBe('geom')
    expect(fields.map(f => f.name)).toEqual(['geom', 'id', 'name'])
  })

  it('reads one row past its limit, so the copy knows it is complete', async () => {
    await fetchIcebergWorkingCopy(URL, { targetRows: 2 })

    expect(lastQuery()).toContain('LIMIT 3')
  })

  it('calls back the batch the copy was given in the shape a copy takes', async () => {
    rowsAre(
      [{ geom: point(1, 2), id: 1n, name: 'a' }],
      [{ geom: point(3, 4), id: 2n, name: 'b' }],
    )
    const batches = []

    await fetchIcebergWorkingCopy(URL, { onBatch: batch => batches.push(batch) })

    expect(batches).toHaveLength(2)
    expect(batches[0].rows).toEqual([{ id: 1n, name: 'a' }])
    expect(batches[0].geometries).toEqual([point(1, 2)])
    expect(batches[1].rows).toEqual([{ id: 2n, name: 'b' }])
    // The refs count from where the batch starts in the copy, so a streamed
    // copy names each row the same way a finished one does.
    expect(batches[0].refs).toEqual([{ file: URL, index: 0 }])
    expect(batches[1].refs).toEqual([{ file: URL, index: 1 }])
  })

  it('reports no batch for a batch that added no row', async () => {
    rowsAre([{ geom: point(1, 2), id: 1n, name: 'a' }], [])
    const batches = []

    await fetchIcebergWorkingCopy(URL, { onBatch: batch => batches.push(batch) })

    expect(batches).toHaveLength(1)
  })

  /**
   * A batch of a hundred and fifty thousand rows reaches the caller whole.
   *
   * The guard is against `onBatch(...rows)`-shaped code anywhere on this path:
   * spreading an array that long into a call passes one argument per row and
   * overruns the JavaScript stack. The GeoParquet preview met that failure on
   * a gazetteer of 172,694 places.
   */
  it('hands over a batch of 150,000 rows without overrunning the stack', async () => {
    const big = []
    for (let at = 0; at < 150000; at++) {
      big.push({ geom: point(at % 180, at % 90), id: BigInt(at), name: 'x' })
    }
    rowsAre(big)
    const batches = []

    const { copy } = await fetchIcebergWorkingCopy(URL, {
      onBatch: batch => batches.push(batch),
    })

    expect(copy.rows).toHaveLength(150000)
    expect(batches).toHaveLength(1)
    expect(batches[0].rows).toHaveLength(150000)
    expect(batches[0].geometries).toHaveLength(150000)
    expect(batches[0].refs.at(-1)).toEqual({ file: URL, index: 149999 })
  })

  it('stops at the row target and calls the copy a sample', async () => {
    const { copy } = await fetchIcebergWorkingCopy(URL, { targetRows: 2 })

    expect(copy.rows).toHaveLength(2)
    expect(copy.provenance.complete).toBe(false)
    expect(copy.provenance.scope).toBe(SCOPE_SAMPLE)
    // The rail and the budget are different facts about the copy, so the
    // provenance keeps them apart.
    expect(copy.provenance.rowLimited).toBe(true)
    expect(copy.provenance.byteLimited).toBe(false)
  })

  it('stops at the byte budget and says so', async () => {
    const { copy } = await fetchIcebergWorkingCopy(URL, { budget: 1 })

    expect(copy.provenance.byteLimited).toBe(true)
    expect(copy.provenance.scope).toBe(SCOPE_SAMPLE)
    expect(copy.provenance.totalBytes).toBeGreaterThan(0)
  })

  it('compiles a bounding geometry into the read and calls the copy a subset', async () => {
    const definition = createCopyDefinition({
      geometry: { kind: GEOMETRY_AREA, ring: [[0, 0], [5, 0], [5, 5], [0, 5], [0, 0]] },
    })

    const { copy } = await fetchIcebergWorkingCopy(URL, { definition })

    expect(lastQuery()).toContain('WHERE')
    expect(lastQuery()).toContain('ST_INTERSECTS')
    expect(copy.provenance.scope).toBe(SCOPE_SUBSET)
  })

  it('yields a copy of a table with no geometry column, and says why there are no shapes', async () => {
    icebird.icebergMetadata.mockResolvedValue(metadata([
      { id: 1, name: 'id', type: 'long' },
      { id: 2, name: 'name', type: 'string' },
    ]))
    rowsAre([{ id: 1n, name: 'a' }])

    const { copy, geoInfo } = await fetchIcebergWorkingCopy(URL)

    expect(geoInfo.geometryColumn).toBeNull()
    expect(copy.columns).toEqual(['id', 'name'])
    expect(copy.geometries).toEqual([null])
    expect(copy.provenance.reason).toBe(GEOMETRY_NONE)
    expect(copy.provenance.scope).toBe(SCOPE_ENTIRE)
  })

  it('reports the bytes it has decoded as it reads', async () => {
    const progress = []

    await fetchIcebergWorkingCopy(URL, { onProgress: p => progress.push(p) })

    expect(progress.at(-1).rows).toBe(3)
    expect(progress.at(-1).bytes).toBeGreaterThan(0)
  })

  it('rejects an aborted read', async () => {
    const abort = new AbortController()
    abort.abort()

    await expect(fetchIcebergWorkingCopy(URL, { signal: abort.signal }))
      .rejects.toThrow(/abort/i)
  })
})

describe('a read that can be taken up again', () => {
  it('reports no cursor for a copy that holds its whole definition', async () => {
    const { copy } = await fetchIcebergWorkingCopy(URL)

    expect(copy.provenance.complete).toBe(true)
    expect(copy.cursor).toBeNull()
  })

  /**
   * A read a rail stopped says where it stopped.
   *
   * The cursor names the snapshot as well as the place. An OFFSET into a
   * different set of rows would skip some and repeat others, which is the one
   * thing a cursor exists to prevent.
   */
  it('reports where to take up a read a rail cut short', async () => {
    const { copy } = await fetchIcebergWorkingCopy(URL, { targetRows: 2 })

    expect(copy.cursor).toEqual({ rowOffset: 2, snapshotId: '7' })
  })

  it('takes up the read at the cursor, with an OFFSET the engine can push down', async () => {
    rowsAre([{ geom: point(9, 9), id: 9n, name: 'i' }])

    const { copy } = await fetchIcebergWorkingCopy(URL, {
      startCursor: { rowOffset: 2, snapshotId: '7' },
    })

    expect(lastQuery()).toContain('OFFSET 2')
    expect(copy.rows).toEqual([{ id: 9n, name: 'i' }])
    // The rows a resumed read names count from where the earlier one stopped,
    // so a grown copy names each row once.
    expect(copy.refs).toEqual([{ file: URL, index: 2 }])
  })

  // The snapshot the rows came from, and not whatever the table's current one
  // has become. The read is pinned to it so the two halves of a grown copy are
  // halves of one set of rows.
  it('pins a resumed read to the snapshot its cursor names', async () => {
    await fetchIcebergWorkingCopy(URL, {
      snapshotId: '999',
      startCursor: { rowOffset: 1, snapshotId: '7' },
    })

    expect(icebird.icebergDataSource.mock.calls.at(-1)[0].snapshotId).toBe(7n)
  })

  it('counts a resumed read\'s cursor on from the rows it skipped', async () => {
    const { copy } = await fetchIcebergWorkingCopy(URL, {
      targetRows: 2,
      startCursor: { rowOffset: 4, snapshotId: '7' },
    })

    expect(copy.cursor).toEqual({ rowOffset: 6, snapshotId: '7' })
  })

  /**
   * The pause gate, which is how a reader holds a read still.
   *
   * The read awaits it between batches, so the rows already decoded stay
   * decoded and nothing in flight is thrown away. A gate that never resolves
   * holds the read for ever, which is exactly what a pause is.
   */
  it('waits at the gate between batches and carries on when it resolves', async () => {
    rowsAre(
      [{ geom: point(1, 2), id: 1n, name: 'a' }],
      [{ geom: point(3, 4), id: 2n, name: 'b' }],
    )
    const gate = holdingGate()
    let settled = false
    const read = fetchIcebergWorkingCopy(URL, { waitToContinue: gate.hold })
    read.then(() => { settled = true })

    await flush()
    // The read is held before its first batch and has reported nothing.
    expect(gate.held).toBe(1)
    expect(settled).toBe(false)

    gate.release()
    await flush()
    expect(gate.held).toBe(2)

    gate.release()
    const { copy } = await read

    expect(copy.rows).toHaveLength(2)
  })

  // An abort while the read is paused wins over the batch that was about to be
  // decoded, which is what lets a reader stop a paused read rather than resume
  // it.
  it('ends a paused read whose signal was aborted while it waited', async () => {
    rowsAre(
      [{ geom: point(1, 2), id: 1n, name: 'a' }],
      [{ geom: point(3, 4), id: 2n, name: 'b' }],
    )
    const abort = new AbortController()
    const gate = holdingGate()
    const read = fetchIcebergWorkingCopy(URL, {
      signal: abort.signal, waitToContinue: gate.hold,
    }).catch(err => err)

    await flush()
    expect(gate.held).toBe(1)

    abort.abort()
    gate.release()

    expect((await read).name).toBe('AbortError')
  })
})

describe('estimateIcebergCopy', () => {
  it('prices the whole snapshot as an exact figure', () => {
    const estimate = estimateIcebergCopy({ rows: 1000, bytes: 2048 })

    expect(estimate.rows).toBe(1000)
    expect(estimate.bytes).toBe(2048)
    expect(estimate.totalBytes).toBeGreaterThan(2048)
    expect(estimate.bound).toBe('exact')
  })

  /**
   * A narrowed definition gets an upper bound.
   *
   * A snapshot summary counts the whole table and says nothing about where its
   * rows are, so a copy of one area costs no more than this and usually far
   * less. "About" would be a number the reader could not trust.
   */
  it('bounds the figure from above once a definition narrows it', () => {
    const definition = createCopyDefinition({
      geometry: { kind: GEOMETRY_AREA, ring: [[0, 0], [1, 0], [1, 1], [0, 0]] },
    })

    expect(estimateIcebergCopy({ rows: 1000, bytes: 2048 }, definition).bound).toBe('upper')
  })

  it('answers with nothing when the summary states no size', () => {
    expect(estimateIcebergCopy({ rows: 1000, bytes: null })).toBeNull()
    expect(estimateIcebergCopy(null)).toBeNull()
  })

  /**
   * A size of nothing is not a size.
   *
   * A writer that states `total-files-size-in-bytes: 0` for a table of a
   * thousand rows has a summary that cannot price the copy, exactly as one that
   * states no size at all. "At most 0 B" reads as a copy that costs nothing,
   * which is the one thing it cannot be.
   */
  it('answers with nothing when the summary prices a table of rows at nothing', () => {
    expect(estimateIcebergCopy({ rows: 1000, bytes: 0 })).toBeNull()
    // An empty table is priced at nothing honestly.
    expect(estimateIcebergCopy({ rows: 0, bytes: 0 })).toMatchObject({ rows: 0, bytes: 0 })
  })

  /**
   * A row target bounds the read, so the estimate respects it.
   *
   * The query carries the target as a LIMIT, so the copy holds that many rows
   * and the bytes are the share of the table those rows are. An estimate of the
   * whole table described a read that would not happen.
   */
  it('respects a row target the read will stop at', () => {
    const estimate = estimateIcebergCopy({ rows: 1000, bytes: 2048 }, null, { targetRows: 250 })

    expect(estimate.rows).toBe(250)
    expect(estimate.bytes).toBe(512)
    expect(estimate.bound).toBe('upper')
  })

  it('ignores a target the table is already inside', () => {
    const estimate = estimateIcebergCopy({ rows: 10, bytes: 2048 }, null, { targetRows: 250 })

    expect(estimate.rows).toBe(10)
    expect(estimate.bytes).toBe(2048)
    expect(estimate.bound).toBe('exact')
  })

  it('prices a small table under the default budget', () => {
    const estimate = estimateIcebergCopy({ rows: 501, bytes: 20 * 1024 })

    expect(estimate.totalBytes).toBeLessThan(WORKING_COPY_BYTES)
  })
})
