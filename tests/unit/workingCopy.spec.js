import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mocks hyparquet the way parquetWorkingSet.spec.js does, so a copy can be
// fetched from tables in memory: every read records the columns and the row
// range it asked for, and the rows come from one table per partition.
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
import { clearParquetReadCache } from '../../src/utils/parquet.js'
import { clearExtentCache, writeExtentCache } from '../../src/utils/partitionExtent.js'
import {
  COVERS_INSIDE,
  COVERS_OUTSIDE,
  COVERS_PARTIAL,
  GEOMETRY_AREA,
  GEOMETRY_EXTENT,
  SCOPE_ENTIRE,
  SCOPE_SAMPLE,
  SCOPE_SUBSET,
  WORKING_COPY_BYTES,
  WORKING_COPY_MAX_ROWS,
  appendToWorkingCopy,
  compareValues,
  coversBbox,
  coversRing,
  createCopyDefinition,
  createProvenance,
  createWorkingCopy,
  definitionConditions,
  definitionIsEmpty,
  definitionRing,
  definitionShape,
  estimateCopy,
  fetchWorkingCopy,
  queryCopy,
  suggestDefaultBox,
  workingCopyColumns,
} from '../../src/utils/workingCopy.js'

// A point at `[lon, lat]`, which is what hyparquet hands back for a geometry
// column of a GeoParquet file.
function point(lon, lat) {
  return { type: 'Point', coordinates: [lon, lat] }
}

// A square polygon of side `size` with its south-west corner at `[lon, lat]`.
function square(lon, lat, size = 1) {
  return {
    type: 'Polygon',
    coordinates: [[
      [lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat],
    ]],
  }
}

// Twelve rows in three row groups of four. The points march east along the
// equator, one degree apart, so a box selects a known run of them.
const TABLE = Array.from({ length: 12 }, (_, i) => ({
  name: i % 2 === 0 ? 'even' : 'odd',
  id: i,
  geom: point(i, 0),
}))

const TABLES = { 'a.parquet': TABLE }

// `decoded` names the uncompressed size of the geometry column apart from its
// compressed one. The two budgets a read answers to count different things —
// `maxBytes` the bytes fetched and `maxDecodedBytes` the bytes kept — so a
// fixture that keeps them equal cannot tell which of them stopped a read.
function geoMetadata(geometryBytes = 100, attributeBytes = 10, decoded = null) {
  return {
    num_rows: 12n,
    row_groups: [0, 1, 2].map(at => ({
      num_rows: 4n,
      columns: [
        {
          meta_data: {
            path_in_schema: ['geom'],
            total_compressed_size: BigInt(geometryBytes),
            total_uncompressed_size: BigInt(decoded ?? geometryBytes),
          },
        },
        {
          meta_data: {
            path_in_schema: ['name'],
            total_compressed_size: BigInt(attributeBytes),
            total_uncompressed_size: BigInt(attributeBytes),
          },
        },
        {
          meta_data: {
            path_in_schema: ['id'],
            total_compressed_size: BigInt(attributeBytes),
            total_uncompressed_size: BigInt(attributeBytes),
          },
        },
        // The covering statistics of the group, which is what the default box
        // and the estimate both read. Group 0 holds x 0 to 3, group 1 x 4 to 7,
        // group 2 x 8 to 11.
        {
          meta_data: {
            path_in_schema: ['bbox', 'xmin'],
            total_compressed_size: 8n,
            total_uncompressed_size: 8n,
            statistics: { min_value: at * 4, max_value: at * 4 + 3 },
          },
        },
        {
          meta_data: {
            path_in_schema: ['bbox', 'ymin'],
            total_compressed_size: 8n,
            total_uncompressed_size: 8n,
            statistics: { min_value: 0, max_value: 0 },
          },
        },
        {
          meta_data: {
            path_in_schema: ['bbox', 'xmax'],
            total_compressed_size: 8n,
            total_uncompressed_size: 8n,
            statistics: { min_value: at * 4, max_value: at * 4 + 3 },
          },
        },
        {
          meta_data: {
            path_in_schema: ['bbox', 'ymax'],
            total_compressed_size: 8n,
            total_uncompressed_size: 8n,
            statistics: { min_value: 0, max_value: 0 },
          },
        },
      ],
    })),
  }
}

// A partition the caller already has open, which is what readWorkingSet takes
// in place of a URL so no transport runs in the test.
function geoSource(url = 'a.parquet', {
  geometryBytes = 100, attributeBytes = 10, decoded = null,
  columnNames = ['name', 'id', 'geom'],
} = {}) {
  return {
    url,
    file: { url },
    metadata: geoMetadata(geometryBytes, attributeBytes, decoded),
    columnNames,
    geometryColumn: 'geom',
    bboxMapping: { xmin: 'bbox.xmin', ymin: 'bbox.ymin', xmax: 'bbox.xmax', ymax: 'bbox.ymax' },
    crs: null,
    crsDefinition: null,
  }
}

function sourceOf(entry = geoSource(), extra = {}) {
  return {
    files: [entry],
    sources: [entry],
    geoInfo: { geometryColumn: 'geom', crs: null, crsDefinition: null },
    columns: entry.columnNames,
    totalRows: 12,
    ...extra,
  }
}

// A copy built straight from rows, for the tests of the local layer, which care
// about the arrays and not about the read that filled them.
function copyOf(rows, { definition = null, provenance = null } = {}) {
  return createWorkingCopy({
    definition: definition ?? createCopyDefinition(),
    rows: rows.map(({ geom: _geom, ...rest }) => rest),
    columns: ['name', 'id'],
    refs: rows.map((_, index) => ({ file: 'a.parquet', index })),
    geometries: rows.map(row => row.geom ?? null),
    provenance,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  clearParquetReadCache()
  clearExtentCache()
  parquetRead.mockImplementation(async (opts) => {
    const table = TABLES[opts.file.url]
    opts.onComplete(table.slice(opts.rowStart, opts.rowEnd)
      .map(row => Object.fromEntries(opts.columns.map(c => [c, row[c]]))))
  })
})

describe('the definition', () => {
  it('reads a box geometry as the rectangle that draws it', () => {
    const definition = createCopyDefinition({ geometry: { kind: GEOMETRY_EXTENT, bbox: [0, 0, 2, 2] } })

    expect(definitionRing(definition)).toEqual([[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]])
    expect(definitionIsEmpty(definition)).toBe(false)
  })

  it('drops a geometry that carries no usable shape', () => {
    expect(createCopyDefinition({ geometry: { kind: GEOMETRY_AREA, ring: [[0, 0]] } }).geometry).toBeNull()
    expect(createCopyDefinition({ geometry: { kind: GEOMETRY_EXTENT, bbox: 'nonsense' } }).geometry).toBeNull()
    expect(definitionIsEmpty(createCopyDefinition())).toBe(true)
  })

  it('compiles the geometry into a spatial condition on the geometry column', () => {
    const definition = createCopyDefinition({
      geometry: { kind: GEOMETRY_AREA, ring: [[0, 0], [2, 0], [2, 2]] },
      filters: [{ id: 1, column: 'name', kind: 'text', op: 'eq', value: 'even' }],
    })
    const conditions = definitionConditions(definition, 'geom')

    expect(conditions).toHaveLength(2)
    expect(conditions[0]).toMatchObject({ kind: 'area', column: 'geom' })
    expect(conditions[1]).toMatchObject({ column: 'name' })
  })

  /**
   * A boundary of several parts is held whole.
   *
   * The definition used to keep one ring, so a country reached the copy as the
   * largest part of itself: its islands were never fetched, the rows inside a
   * hole were fetched and kept, and `coversRing` — asked about the whole shape
   * — could never answer 'inside' over a boundary that held one part of it. The
   * reader was then offered an Update that produced the same copy, for ever.
   */
  it('holds a boundary of several parts, whole', () => {
    const mainland = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]
    const island = [[20, 0], [22, 0], [22, 2], [20, 2], [20, 0]]
    const shape = { type: 'MultiPolygon', coordinates: [[mainland], [island]] }
    const definition = createCopyDefinition({ geometry: { kind: GEOMETRY_AREA, geometry: shape } })

    expect(definitionShape(definition)).toEqual(shape)
    // The ring stays the one ring a tool can reopen: the largest part of it.
    expect(definitionRing(definition)).toEqual(mainland)

    const conditions = definitionConditions(definition, 'geom')
    expect(conditions[0]).toMatchObject({ kind: 'area', column: 'geom', ring: mainland, geometry: shape })
  })

  it('reads a definition that carries a ring alone as the polygon that ring is', () => {
    const ring = [[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]
    const definition = createCopyDefinition({ geometry: { kind: GEOMETRY_AREA, ring } })

    expect(definitionShape(definition)).toEqual({ type: 'Polygon', coordinates: [ring] })
    expect(definitionConditions(definition, 'geom')[0].geometry).toBeUndefined()
  })

  it('reads a box geometry as the rectangle it is, as a shape too', () => {
    const definition = createCopyDefinition({ geometry: { kind: GEOMETRY_EXTENT, bbox: [0, 0, 2, 2] } })

    expect(definitionShape(definition)).toEqual({
      type: 'Polygon',
      coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]],
    })
    expect(definitionShape(createCopyDefinition())).toBeNull()
  })

  it('leaves the shape out when the file has no geometry column', () => {
    const definition = createCopyDefinition({ geometry: { kind: GEOMETRY_EXTENT, bbox: [0, 0, 2, 2] } })

    expect(definitionConditions(definition, null)).toEqual([])
  })
})

describe('createWorkingCopy', () => {
  it('precomputes a lon/lat box per row and the bounds of the copy', () => {
    const copy = copyOf([
      { name: 'a', id: 0, geom: point(1, 2) },
      { name: 'b', id: 1, geom: square(10, 10, 2) },
      { name: 'c', id: 2, geom: null },
    ])

    expect([...copy.bboxes.slice(0, 4)]).toEqual([1, 2, 1, 2])
    expect([...copy.bboxes.slice(4, 8)]).toEqual([10, 10, 12, 12])
    expect(Number.isNaN(copy.bboxes[8])).toBe(true)
    expect(copy.bounds).toEqual([1, 2, 12, 12])
  })

  it('keeps the row, its identity and its geometry side by side', () => {
    const copy = copyOf([{ name: 'a', id: 7, geom: point(3, 4) }])

    expect(copy.rows[0]).toEqual({ name: 'a', id: 7 })
    expect(copy.refs[0]).toEqual({ file: 'a.parquet', index: 0 })
    expect(copy.geometries[0]).toEqual(point(3, 4))
  })
})

describe('fetchWorkingCopy', () => {
  it('calls a whole unbounded read the entire dataset', async () => {
    const copy = await fetchWorkingCopy(sourceOf(), createCopyDefinition())

    expect(copy.rows).toHaveLength(12)
    expect(copy.provenance).toMatchObject({
      complete: true,
      scope: SCOPE_ENTIRE,
      rowCount: 12,
      totalRows: 12,
      totalRowsExact: true,
      byteLimited: false,
    })
    // The geometry rode along with the row and now lives in its own array, in
    // lon/lat, and not in the row.
    expect(copy.rows[0]).toEqual({ name: 'even', id: 0 })
    expect(copy.geometries[0]).toEqual(point(0, 0))
    expect(copy.columns).toEqual(['name', 'id'])
  })

  it('calls a geometry-bounded read a subset and keeps its boundary', async () => {
    const definition = createCopyDefinition({ geometry: { kind: GEOMETRY_EXTENT, bbox: [0, -1, 3, 1] } })
    const copy = await fetchWorkingCopy(sourceOf(), definition)

    expect(copy.rows.map(row => row.id)).toEqual([0, 1, 2, 3])
    expect(copy.provenance.scope).toBe(SCOPE_SUBSET)
    expect(definitionRing(copy.definition)).toEqual(
      [[0, -1], [3, -1], [3, 1], [0, 1], [0, -1]],
    )
  })

  it('reports a byte-limited unbounded read as a sample', async () => {
    // One row group of geometry fits the budget and the next does not.
    const copy = await fetchWorkingCopy(sourceOf(geoSource('a.parquet', { geometryBytes: 400 })),
      createCopyDefinition(), { budget: 500 })

    expect(copy.rows).toHaveLength(4)
    expect(copy.provenance).toMatchObject({
      complete: false,
      scope: SCOPE_SAMPLE,
      byteLimited: true,
      rowCount: 4,
    })
  })

  it('keeps a byte-limited bounded read a subset, because its boundary is real', async () => {
    const definition = createCopyDefinition({ geometry: { kind: GEOMETRY_EXTENT, bbox: [-1, -1, 11, 1] } })
    const copy = await fetchWorkingCopy(sourceOf(geoSource('a.parquet', { geometryBytes: 400 })),
      definition, { budget: 500 })

    expect(copy.provenance.scope).toBe(SCOPE_SUBSET)
    expect(copy.provenance.byteLimited).toBe(true)
  })

  it('reads the shapes by identity when the file set names no columns', async () => {
    const copy = await fetchWorkingCopy(sourceOf(geoSource(), { columns: [] }), createCopyDefinition())

    expect(copy.rows).toHaveLength(12)
    expect(copy.rows[0]).toEqual({ name: 'even', id: 0 })
    expect(copy.geometries[11]).toEqual(point(11, 0))
  })

  it('stops at the row ceiling the caller names', async () => {
    const copy = await fetchWorkingCopy(sourceOf(), createCopyDefinition(), { maxRows: 5 })

    expect(copy.rows).toHaveLength(5)
    expect(copy.provenance.complete).toBe(false)
  })

  it('defaults its budget to the working-copy bytes and its ceiling to the max rows', () => {
    expect(WORKING_COPY_BYTES).toBe(50 * 1024 * 1024)
    expect(WORKING_COPY_MAX_ROWS).toBe(500000)
  })

  // The budget counts every column the copy fetches. A table of points states
  // little geometry and a great deal else, and a geometry-only budget let such
  // a table through and met the row rail instead.
  it('charges the budget with every column it fetched, and reports both figures', async () => {
    const source = sourceOf(geoSource('a.parquet', { geometryBytes: 10, attributeBytes: 100 }))
    const copy = await fetchWorkingCopy(source, createCopyDefinition(), { budget: 500 })

    // 210 a row group: 10 bytes of shapes and 200 of attributes. Two groups
    // fit a budget of 500 and the third does not.
    expect(copy.rows).toHaveLength(8)
    expect(copy.provenance.totalBytes).toBe(420)
    expect(copy.provenance.geometryBytes).toBe(20)
    expect(copy.provenance.byteLimited).toBe(true)
    expect(copy.provenance.scope).toBe(SCOPE_SAMPLE)
  })

  it('reads the same file whole when the budget covers every column of it', async () => {
    const source = sourceOf(geoSource('a.parquet', { geometryBytes: 10, attributeBytes: 100 }))
    const copy = await fetchWorkingCopy(source, createCopyDefinition(), { budget: 5000 })

    expect(copy.rows).toHaveLength(12)
    expect(copy.provenance.scope).toBe(SCOPE_ENTIRE)
    expect(copy.provenance.totalBytes).toBe(630)
    expect(copy.provenance.byteLimited).toBe(false)
  })

  // A reader who opens a large collection waits for it. The rows reach the
  // table as they decode rather than all at the end.
  it('hands over each batch of rows as the read decodes it', async () => {
    const batches = []
    const copy = await fetchWorkingCopy(sourceOf(), createCopyDefinition(), {
      onBatch: batch => batches.push(batch),
    })

    expect(batches.length).toBeGreaterThan(1)
    expect(batches.flatMap(batch => batch.rows)).toEqual(copy.rows)
    expect(batches.flatMap(batch => batch.refs)).toEqual(copy.refs)
    // In lon/lat and stripped of the geometry column, exactly as the finished
    // copy holds them: a batch the table shows must not differ from the rows
    // that replace it.
    expect(batches.flatMap(batch => batch.geometries)).toEqual(copy.geometries)
    expect(batches[0].rows[0]).toEqual({ name: 'even', id: 0 })
  })

  /**
   * The copy's budget is the only byte ceiling the copy meets.
   *
   * `readWorkingSet` carries a second budget, over the compressed bytes a scan
   * fetches, and it defaults to the same 50 MB a copy is allowed to hold. The
   * two count different things: a read that fetches 120 MB to keep 30 bytes is
   * well inside a 50 MB copy and three times over a 50 MB transfer. So a copy
   * stopped after one row group of one partition, reported the bytes it kept as
   * the figure it stopped at, and left its stated budget looking untouched. A
   * reader saw "stopped at 6.6 MB" beside a 50 MB allowance and rows missing
   * from inside the boundary the map had drawn for them.
   */
  it('completes a read whose transfer dwarfs the bytes the copy keeps', async () => {
    // 40 MB a row group over the wire, ten bytes of it decoded. Three groups
    // cost 120 MB to fetch, which is past the transfer budget, and 30 bytes to
    // hold, which is nothing at all against the copy's own.
    const source = sourceOf(geoSource('a.parquet', {
      geometryBytes: 40 * 1024 * 1024, attributeBytes: 0, decoded: 10,
    }))
    const copy = await fetchWorkingCopy(source, createCopyDefinition())

    expect(copy.rows).toHaveLength(12)
    expect(copy.provenance.complete).toBe(true)
    expect(copy.provenance.byteLimited).toBe(false)
    // The figure the reader is shown is what the copy holds, and nothing else.
    expect(copy.provenance.totalBytes).toBe(30)
  })

  /**
   * The row rail says so, in its own words.
   *
   * A geometry bounds this copy, so the map draws its boundary, and the
   * boundary reads as a promise about every row inside it. A read the rail cut
   * short cannot keep that promise, and `byteLimited` is the wrong word for it:
   * a copy the budget cut short grows when the reader spends more bytes.
   */
  it('marks a copy the row rail cut short, apart from a budget', async () => {
    const definition = createCopyDefinition({
      geometry: { kind: GEOMETRY_EXTENT, bbox: [-1, -1, 20, 1] },
    })
    const copy = await fetchWorkingCopy(sourceOf(), definition, { maxRows: 5 })

    expect(copy.rows).toHaveLength(5)
    expect(copy.provenance).toMatchObject({
      complete: false, scope: SCOPE_SUBSET, rowLimited: true, byteLimited: false,
    })
  })

  // A complete read says neither.
  it('marks a copy no rail and no budget stopped', async () => {
    const copy = await fetchWorkingCopy(sourceOf(), createCopyDefinition())

    expect(copy.provenance).toMatchObject({ rowLimited: false, byteLimited: false })
  })

  /**
   * The covering struct is not fetched and not charged.
   *
   * `createWorkingCopy` computes a box per row from the geometry itself, so the
   * `bbox` struct a GeoParquet covering writes buys the copy nothing. On a table
   * of points it is four doubles a row against one shape, which is budget the
   * reader paid for rows they could have had.
   */
  it('leaves the covering struct out of the columns it reads and charges', async () => {
    const entry = geoSource('a.parquet', { columnNames: ['name', 'id', 'bbox', 'geom'] })
    const copy = await fetchWorkingCopy(sourceOf(entry), createCopyDefinition())

    const asked = parquetRead.mock.calls.flatMap(([options]) => options.columns)
    expect(asked).not.toContain('bbox')
    expect(copy.columns).not.toContain('bbox')
    // The same list, before the read, for a caller that labels a partial copy.
    expect(workingCopyColumns(sourceOf(entry))).toEqual(copy.columns)
    // Three row groups of 100 bytes of geometry and 20 of attributes. The four
    // covering chunks are 8 bytes each and none of them is here.
    expect(copy.provenance.totalBytes).toBe(360)
  })

  // The shapes are not known per batch when they have to be read by identity
  // after the rows, so there is nothing honest to hand over.
  it('hands over no batch when the shapes are read after the rows', async () => {
    const batches = []
    await fetchWorkingCopy(sourceOf(geoSource(), { columns: [] }), createCopyDefinition(), {
      onBatch: batch => batches.push(batch),
    })

    expect(batches).toHaveLength(0)
  })
})

describe('queryCopy', () => {
  const rows = [
    { name: 'alpha', id: 1, geom: point(0, 0) },
    { name: 'beta', id: 2, geom: point(5, 5) },
    { name: 'gamma', id: 3, geom: square(10, 10, 2) },
    { name: 'alpha', id: 4, geom: null },
  ]

  /**
   * A reprojected condition cannot be asked of the copy.
   *
   * `projectConditions` reprojects a shape for the remote read only, and the
   * copy holds lon/lat, so such a condition never reaches here. If a future
   * wiring mistake sends one, its eastings would be read as longitudes and the
   * table would quietly answer about somewhere else: the guard says so once and
   * drops the condition rather than answer wrongly.
   */
  it('refuses a reprojected condition rather than read its eastings as degrees', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const copy = copyOf(rows)
    const projected = {
      id: 1,
      kind: 'area',
      enabled: true,
      column: 'geom',
      projected: true,
      // Metres in a projected CRS, which as degrees would be nowhere near the rows.
      ring: [[500000, 5000000], [600000, 5000000], [600000, 5100000], [500000, 5000000]],
    }

    const result = queryCopy(copy, { filters: [projected, projected] })

    expect(result.count).toBe(rows.length)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('answers an attribute filter exactly and counts without a qualifier', () => {
    const copy = copyOf(rows)
    const result = queryCopy(copy, {
      filters: [{ id: 1, column: 'name', valueKind: 'text', op: 'eq', value: 'alpha' }],
    })

    expect(result.rows).toEqual([0, 3])
    expect(result.count).toBe(2)
  })

  it('matches the operators the SQL compiles, case and all', () => {
    const copy = copyOf(rows)
    const ask = condition => queryCopy(copy, { filters: [{ id: 1, ...condition }] }).rows

    expect(ask({ column: 'name', valueKind: 'text', op: 'contains', value: 'PH' })).toEqual([0, 3])
    expect(ask({ column: 'name', valueKind: 'text', op: 'starts', value: 'be' })).toEqual([1])
    expect(ask({ column: 'id', valueKind: 'number', op: 'gte', value: '3' })).toEqual([2, 3])
    expect(ask({ column: 'id', valueKind: 'number', op: 'ne', value: '2' })).toEqual([0, 2, 3])
    expect(ask({ column: 'name', valueKind: 'text', op: 'notNull', value: '' })).toEqual([0, 1, 2, 3])
  })

  it('matches nothing for a filter on a column the copy does not hold', () => {
    const copy = copyOf(rows)
    const result = queryCopy(copy, {
      filters: [{ id: 1, column: 'absent', valueKind: 'text', op: 'eq', value: 'alpha' }],
    })

    expect(result.count).toBe(0)
  })

  it('tests an extent against the precomputed row boxes and reports the bounds', () => {
    const copy = copyOf(rows)
    const result = queryCopy(copy, { extentBbox: [-1, -1, 6, 6] })

    expect(result.rows).toEqual([0, 1])
    expect(result.bounds).toEqual([0, 0, 5, 5])
  })

  it('leaves a row with no geometry out of every spatial test', () => {
    const copy = copyOf(rows)

    expect(queryCopy(copy, { extentBbox: [-180, -90, 180, 90] }).rows).toEqual([0, 1, 2])
  })

  it('tests a drawn area exactly, not by its box', () => {
    const copy = copyOf([
      { name: 'in', id: 1, geom: point(1, 1) },
      // Inside the box of the triangle below, outside the triangle itself.
      { name: 'out', id: 2, geom: point(9, 9) },
    ])
    const result = queryCopy(copy, { areaRing: [[0, 0], [10, 0], [0, 10], [0, 0]] })

    expect(result.rows).toEqual([0])
  })

  it('ANDs the filters, the extent and the area together', () => {
    const copy = copyOf(rows)
    const result = queryCopy(copy, {
      filters: [{ id: 1, column: 'name', valueKind: 'text', op: 'eq', value: 'alpha' }],
      extentBbox: [-1, -1, 6, 6],
    })

    expect(result.rows).toEqual([0])
  })

  it('sorts the matching rows and keeps the read order on a tie', () => {
    const copy = copyOf(rows)

    expect(queryCopy(copy, { sort: { column: 'id', dir: 'desc' } }).rows).toEqual([3, 2, 1, 0])
    expect(queryCopy(copy, { sort: { column: 'name', dir: 'asc' } }).rows).toEqual([0, 3, 1, 2])
  })

  it('ignores a sort on a column the copy does not hold', () => {
    const copy = copyOf(rows)

    expect(queryCopy(copy, { sort: { column: 'absent', dir: 'asc' } }).rows).toEqual([0, 1, 2, 3])
  })

  it('puts nulls first and compares dates as dates', () => {
    expect(compareValues(null, 1)).toBe(-1)
    expect(compareValues(new Date('2020-01-01'), new Date('2021-01-01'))).toBe(-1)
    expect(compareValues(2n, 10n)).toBe(-1)
  })
})

describe('suggestDefaultBox', () => {
  it('grows a box around the densest cluster to about the target rows', () => {
    const suggestion = suggestDefaultBox(sourceOf(), { targetRows: 4 })

    expect(suggestion).not.toBeNull()
    expect(suggestion.estimatedRows).toBeGreaterThanOrEqual(4)
    // One row group of the three, so a third of the collection's own extent.
    expect(suggestion.bbox[2] - suggestion.bbox[0]).toBeLessThan(6)
    expect(suggestion.collectionBbox).toEqual([0, 0, 11, 0])
  })

  it('refuses a box that would cover most of the collection', () => {
    expect(suggestDefaultBox(sourceOf(), { targetRows: 11 })).toBeNull()
  })

  it('says nothing when the collection fits the target whole', () => {
    expect(suggestDefaultBox(sourceOf(), { targetRows: 5000 })).toBeNull()
  })

  it('says nothing when the footers state no covering at all', () => {
    const bare = geoSource()
    bare.bboxMapping = null
    bare.metadata = { num_rows: 12n, row_groups: [{ num_rows: 12n, columns: [] }] }

    expect(suggestDefaultBox(sourceOf(bare), { targetRows: 4 })).toBeNull()
  })

  it('reads a cached partition extent for a partition it never opened', () => {
    writeExtentCache('b.parquet', [100, 0, 101, 1])
    const suggestion = suggestDefaultBox({
      ...sourceOf(),
      sources: null,
      files: [geoSource(), 'b.parquet'],
    }, { targetRows: 4 })

    expect(suggestion).not.toBeNull()
    // The far partition is in the collection extent and not in the box.
    expect(suggestion.collectionBbox).toEqual([0, 0, 101, 1])
    expect(suggestion.bbox[2]).toBeLessThan(100)
  })
})

describe('estimateCopy', () => {
  it('prices a bounded copy from the footers the caller already holds', () => {
    const definition = createCopyDefinition({ geometry: { kind: GEOMETRY_EXTENT, bbox: [0, -1, 3, 1] } })
    const estimate = estimateCopy(sourceOf(), definition)

    // One row group of three survives the box, so four of twelve rows.
    expect(estimate.rows).toBe(4)
    expect(estimate.bytes).toBeGreaterThan(0)
    expect(estimate.seconds).toBeGreaterThan(0)
  })

  it('prices the whole collection when no geometry bounds it', () => {
    expect(estimateCopy(sourceOf(), createCopyDefinition()).rows).toBe(12)
  })

  it('prunes an unopened partition by its cached extent', () => {
    writeExtentCache('b.parquet', [100, 0, 101, 1])
    const definition = createCopyDefinition({ geometry: { kind: GEOMETRY_EXTENT, bbox: [0, -1, 3, 1] } })
    const estimate = estimateCopy({
      ...sourceOf(),
      files: [geoSource(), 'b.parquet'],
      partitions: 2,
    }, definition)

    expect(estimate.partitions).toBe(1)
  })

  it('throws for a signal the caller has already aborted', () => {
    const controller = new AbortController()
    controller.abort()

    expect(() => estimateCopy(sourceOf(), createCopyDefinition(), { signal: controller.signal }))
      .toThrow(/Aborted/)
  })

  // What the browser would store, decoded, over every column. The caller
  // compares this against the budget to decide whether a collection comes down
  // entire, so it must describe the whole collection.
  it('prices what the browser would store, over every column of the copy', () => {
    const estimate = estimateCopy(sourceOf(), createCopyDefinition())

    // Three row groups of 100 bytes of geometry and 20 of attributes.
    expect(estimate.totalBytes).toBe(360)
  })

  it('scales that size by the partitions the scan covers', () => {
    const estimate = estimateCopy({ ...sourceOf(), partitions: 58 }, createCopyDefinition())

    // One partition of 58 was opened, and the rest are taken to be like it.
    // Without this an unfiltered estimate prices a collection of 58 partitions
    // at the size of its first one, and a preview then calls 1.9 million rows
    // the entire dataset.
    expect(estimate.totalBytes).toBe(360 * 58)
  })

  /**
   * A box outside every opened partition still prices the copy.
   *
   * This is what a drawn box over a hive-partitioned atlas is on a first visit:
   * the preview has one partition open, the box lands in another, and every row
   * group of the open one is pruned out of the estimate. The dialog then offered
   * "about 0 rows · about 0 B" for an area the reader could see data in, and
   * the only honest reading of that figure was that the box held nothing.
   *
   * A partition the box rules out is no sample of the partitions it does not. So
   * the spatial part is dropped and the opened partitions are priced whole,
   * which is a ceiling and says so.
   */
  it('prices a box that misses every partition it has open, from the ones it has', () => {
    // The opened partition covers x 0 to 11; the cached one covers x 100 to 103
    // and is where the box lands.
    writeExtentCache('b.parquet', [100, 0, 103, 1])
    const definition = createCopyDefinition({
      geometry: { kind: GEOMETRY_EXTENT, bbox: [100, -1, 103, 1] },
    })
    const estimate = estimateCopy({
      ...sourceOf(), files: [geoSource(), 'b.parquet'], partitions: 2,
    }, definition)

    expect(estimate.partitions).toBe(1)
    expect(estimate.rows).toBeGreaterThan(0)
    expect(estimate.totalBytes).toBeGreaterThan(0)
    expect(estimate.bound).toBe('upper')
  })

  // The other half of the prune: a partition the box rules out is taken out of
  // the lane count whether or not the caller had it open.
  it('prunes an opened partition the box rules out', () => {
    writeExtentCache('b.parquet', [100, 0, 103, 1])
    const definition = createCopyDefinition({
      geometry: { kind: GEOMETRY_EXTENT, bbox: [100, -1, 103, 1] },
    })
    const estimate = estimateCopy({
      ...sourceOf(), files: [geoSource(), 'b.parquet'], partitions: 58,
    }, definition)

    // One of the 58 states an extent that misses the box. The other 57 state
    // none, so they are kept: a partition whose extent is unknown is opened.
    expect(estimate.partitions).toBe(57)
  })

  /**
   * How to read the figure.
   *
   * A read nothing narrows is counted exactly from the footers. Once a filter
   * narrows it the read keeps the matching share of each row group it opens and
   * the footers can only total whole groups, so the figure is a ceiling. The
   * read charges `groupDecoded * taken / inGroup` and no covering statistic says
   * what `taken` will be, so no selectivity is knowable before the read.
   */
  it('says whether the figure is a count or a ceiling', () => {
    const definition = createCopyDefinition({ geometry: { kind: GEOMETRY_EXTENT, bbox: [0, -1, 3, 1] } })

    expect(estimateCopy(sourceOf(), createCopyDefinition()).bound).toBe('exact')
    expect(estimateCopy(sourceOf(), definition).bound).toBe('upper')
  })
})

describe('appendToWorkingCopy', () => {
  // The batches a streaming read hands over, each in the shape `onBatch` uses.
  function batch(from, count) {
    return {
      rows: Array.from({ length: count }, (_, at) => ({ name: 'n', id: from + at })),
      refs: Array.from({ length: count }, (_, at) => ({ file: 'a.parquet', index: from + at })),
      geometries: Array.from({ length: count }, (_, at) => point(from + at, 1)),
    }
  }

  it('starts a copy from the first batch when there is none', () => {
    const copy = appendToWorkingCopy(null, batch(0, 2), { columns: ['name', 'id'] })

    expect(copy.rows).toHaveLength(2)
    expect(copy.columns).toEqual(['name', 'id'])
    expect([...copy.bboxes.slice(0, 4)]).toEqual([0, 1, 0, 1])
  })

  /**
   * The boxes of every row land at that row's own offset, across a growth.
   *
   * `bboxes` grows geometrically, so an append reallocates and copies. A box
   * written at the wrong offset after a reallocation sends a row's extent test
   * to another row's shape, which is the one failure the whole local layer is
   * built to avoid — and it would show up only as rows quietly missing from a
   * filter.
   */
  it('keeps every row box at its own offset through the growth', () => {
    let copy = appendToWorkingCopy(null, batch(0, 1), { columns: ['name', 'id'] })
    for (let from = 1; from < 50; from++) {copy = appendToWorkingCopy(copy, batch(from, 1))}

    expect(copy.rows).toHaveLength(50)
    // Reallocated rather than grown one row at a time.
    expect(copy.bboxes.length).toBeGreaterThan(50 * 4)
    for (let at = 0; at < 50; at++) {
      expect([...copy.bboxes.slice(at * 4, at * 4 + 4)]).toEqual([at, 1, at, 1])
      expect(copy.refs[at]).toEqual({ file: 'a.parquet', index: at })
    }
    expect(copy.bounds).toEqual([0, 1, 49, 1])
  })

  // The same copy a rebuild would have made. The append path is an optimization
  // and must answer identically, or a streamed copy and a finished one would
  // disagree about the rows between them.
  it('builds the copy a rebuild would have built', () => {
    const all = batch(0, 6)
    let appended = null
    for (let from = 0; from < 6; from += 2) {
      appended = appendToWorkingCopy(appended, batch(from, 2), { columns: ['name', 'id'] })
    }
    const rebuilt = createWorkingCopy({ columns: ['name', 'id'], ...all })

    expect(appended.rows).toEqual(rebuilt.rows)
    expect(appended.refs).toEqual(rebuilt.refs)
    expect(appended.geometries).toEqual(rebuilt.geometries)
    expect([...appended.bboxes.slice(0, 24)]).toEqual([...rebuilt.bboxes])
    expect(appended.bounds).toEqual(rebuilt.bounds)
  })

  it('brings the row count up to date and leaves the rest of the provenance', () => {
    const first = appendToWorkingCopy(null, batch(0, 2), {
      columns: ['name', 'id'],
      provenance: createProvenance({ scope: SCOPE_SAMPLE, rowCount: 2, complete: false }),
    })
    const grown = appendToWorkingCopy(first, batch(2, 3))

    expect(grown.provenance).toMatchObject({ scope: SCOPE_SAMPLE, rowCount: 5, complete: false })
  })

  // A new object over the same arrays, so a watcher sees the copy change.
  it('returns a new copy object', () => {
    const first = appendToWorkingCopy(null, batch(0, 1), { columns: ['name', 'id'] })
    const grown = appendToWorkingCopy(first, batch(1, 1))

    expect(grown).not.toBe(first)
    expect(grown.rows).toBe(first.rows)
  })

  it('leaves the copy alone for an empty batch', () => {
    const first = appendToWorkingCopy(null, batch(0, 2), { columns: ['name', 'id'] })
    const grown = appendToWorkingCopy(first, { rows: [], refs: [], geometries: [] })

    expect(grown.rows).toHaveLength(2)
    expect(grown.bounds).toEqual(first.bounds)
  })
})

describe('coversBbox and coversRing', () => {
  const inside = createCopyDefinition({ geometry: { kind: GEOMETRY_EXTENT, bbox: [0, 0, 10, 10] } })

  it('calls every question of an entire copy answerable', () => {
    const copy = copyOf([{ name: 'a', id: 1, geom: point(1, 1) }], {
      provenance: { scope: SCOPE_ENTIRE, complete: true },
    })

    expect(coversBbox(copy, [100, 100, 101, 101])).toBe(COVERS_INSIDE)
  })

  it('judges a subset copy against its own boundary', () => {
    const copy = copyOf([{ name: 'a', id: 1, geom: point(1, 1) }], {
      definition: inside,
      provenance: { scope: SCOPE_SUBSET, complete: true },
    })

    expect(coversBbox(copy, [1, 1, 2, 2])).toBe(COVERS_INSIDE)
    expect(coversBbox(copy, [5, 5, 15, 15])).toBe(COVERS_PARTIAL)
    expect(coversBbox(copy, [50, 50, 60, 60])).toBe(COVERS_OUTSIDE)
    expect(coversRing(copy, [[1, 1], [2, 1], [2, 2], [1, 1]])).toBe(COVERS_INSIDE)
  })

  /**
   * A subset copy the read cut short covers nothing, not even its own boundary.
   *
   * The boundary is drawn on the map and reads as a promise about every row
   * inside it. A copy stopped by the byte budget or by the row rail holds the
   * first part of that area, so a question wholly inside the boundary is still
   * a question the copy cannot answer: the count it would give has no qualifier
   * and the rows behind it are missing. Partial is the truth, and it is what
   * puts the Update offer in front of the reader.
   */
  /**
   * A copy whose boundary is several parts answers for every one of them.
   *
   * Judged against the largest part alone, a question about the whole boundary
   * was never 'inside', so the "update the copy" offer never went away however
   * many times the reader took it.
   */
  it('judges a subset copy against every part of its boundary', () => {
    const mainland = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]
    const island = [[20, 0], [22, 0], [22, 2], [20, 2], [20, 0]]
    const shape = { type: 'MultiPolygon', coordinates: [[mainland], [island]] }
    const copy = copyOf([{ name: 'a', id: 1, geom: point(1, 1) }], {
      definition: createCopyDefinition({ geometry: { kind: GEOMETRY_AREA, geometry: shape } }),
      provenance: { scope: SCOPE_SUBSET, complete: true },
    })

    // The whole boundary, which is the question the preview asks of it.
    expect(coversRing(copy, shape)).toBe(COVERS_INSIDE)
    expect(coversRing(copy, island)).toBe(COVERS_INSIDE)
    expect(coversBbox(copy, [50, 50, 60, 60])).toBe(COVERS_OUTSIDE)
    expect(coversBbox(copy, [21, 1, 30, 5])).toBe(COVERS_PARTIAL)
  })

  it('degrades a subset copy the read cut short to partial', () => {
    const copy = copyOf([{ name: 'a', id: 1, geom: point(1, 1) }], {
      definition: inside,
      provenance: { scope: SCOPE_SUBSET, complete: false, rowLimited: true },
    })

    expect(coversBbox(copy, [1, 1, 2, 2])).toBe(COVERS_PARTIAL)
    expect(coversBbox(copy, [50, 50, 60, 60])).toBe(COVERS_OUTSIDE)
  })

  // An entire copy is the whole collection however the read reached it, so its
  // answer never degrades.
  it('keeps an entire copy inside', () => {
    const copy = copyOf([{ name: 'a', id: 1, geom: point(1, 1) }], {
      provenance: { scope: SCOPE_ENTIRE, complete: false },
    })

    expect(coversBbox(copy, [100, 100, 101, 101])).toBe(COVERS_INSIDE)
  })

  it('promises nothing for a sample copy, wherever its rows reach', () => {
    const copy = copyOf([{ name: 'a', id: 1, geom: point(1, 1) }], {
      provenance: { scope: SCOPE_SAMPLE, complete: false },
    })

    expect(coversBbox(copy, [0, 0, 2, 2])).toBe(COVERS_PARTIAL)
    expect(coversBbox(copy, [50, 50, 60, 60])).toBe(COVERS_OUTSIDE)
  })
})

describe('the local layer is fast enough to answer a keystroke', () => {
  // A hundred thousand rows, which is the order of a working copy at the row
  // ceiling. The bound asserted is generous: the measured figures on a laptop
  // are a few milliseconds for the attribute pass and about twenty for the
  // extent pass, and CI runs on a shared machine.
  const COUNT = 100000
  const BUDGET_MS = 500

  function bigCopy() {
    const rows = new Array(COUNT)
    for (let at = 0; at < COUNT; at++) {
      rows[at] = {
        name: `name-${at % 997}`,
        id: at,
        geom: point(-180 + (at % 3600) / 10, -85 + (at % 1700) / 10),
      }
    }
    return copyOf(rows)
  }

  it('filters, searches and sorts a hundred thousand rows inside the budget', () => {
    const copy = bigCopy()

    const attributeStart = performance.now()
    const attribute = queryCopy(copy, {
      filters: [{ id: 1, column: 'id', valueKind: 'number', op: 'gte', value: String(COUNT / 2) }],
    })
    const attributeMs = performance.now() - attributeStart

    const extentStart = performance.now()
    const extent = queryCopy(copy, { extentBbox: [0, 0, 90, 45] })
    const extentMs = performance.now() - extentStart

    const textStart = performance.now()
    const text = queryCopy(copy, {
      filters: [{ id: 1, column: 'name', valueKind: 'text', op: 'contains', value: 'name-1' }],
    })
    const textMs = performance.now() - textStart

    const sortStart = performance.now()
    const sorted = queryCopy(copy, { sort: { column: 'name', dir: 'desc' } })
    const sortMs = performance.now() - sortStart

    expect(attribute.count).toBe(COUNT / 2)
    expect(extent.count).toBeGreaterThan(0)
    expect(text.count).toBeGreaterThan(0)
    expect(sorted.count).toBe(COUNT)

    // eslint-disable-next-line no-console -- the numbers are the point of this test
    console.log(`workingCopy 100k rows: attribute ${attributeMs.toFixed(1)} ms, `
      + `extent ${extentMs.toFixed(1)} ms, text ${textMs.toFixed(1)} ms, sort ${sortMs.toFixed(1)} ms`)

    expect(attributeMs).toBeLessThan(BUDGET_MS)
    expect(extentMs).toBeLessThan(BUDGET_MS)
    expect(textMs).toBeLessThan(BUDGET_MS)
    expect(sortMs).toBeLessThan(BUDGET_MS * 2)
  })

  // The row rail itself. Bytes decide what a copy is, and this number only
  // stops the table and the sort from taking on more rows than one keystroke
  // can walk, so the rail has to sit where a keystroke still answers. The
  // filter passes walk the rows once, so they scale with the count; the sort
  // is the one that does not, which is why it carries its own budget.
  it('filters and sorts the whole row rail inside the budget', () => {
    const rows = new Array(WORKING_COPY_MAX_ROWS)
    for (let at = 0; at < WORKING_COPY_MAX_ROWS; at++) {
      rows[at] = {
        name: `name-${at % 997}`,
        id: at,
        geom: point(-180 + (at % 3600) / 10, -85 + (at % 1700) / 10),
      }
    }
    const copy = copyOf(rows)

    const filterStart = performance.now()
    const filtered = queryCopy(copy, {
      filters: [{
        id: 1, column: 'id', valueKind: 'number', op: 'gte', value: String(WORKING_COPY_MAX_ROWS / 2),
      }],
    })
    const filterMs = performance.now() - filterStart

    const sortStart = performance.now()
    const sorted = queryCopy(copy, { sort: { column: 'name', dir: 'desc' } })
    const sortMs = performance.now() - sortStart

    expect(filtered.count).toBe(WORKING_COPY_MAX_ROWS / 2)
    expect(sorted.count).toBe(WORKING_COPY_MAX_ROWS)

    // eslint-disable-next-line no-console -- the numbers are the point of this test
    console.log(`workingCopy ${WORKING_COPY_MAX_ROWS} rows: `
      + `filter ${filterMs.toFixed(1)} ms, sort ${sortMs.toFixed(1)} ms`)

    expect(filterMs).toBeLessThan(BUDGET_MS * 5)
    expect(sortMs).toBeLessThan(BUDGET_MS * 10)
  })
})
