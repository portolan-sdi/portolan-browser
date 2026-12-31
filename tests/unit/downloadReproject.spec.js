// The whole-file download of a projected file, end to end through the
// reprojecting reader: what comes out, and what happens when it cannot.
//
// Only the two network seams are mocked — the glob resolve, the footer read and
// the row read. Everything between them is the real thing: `fetchWorkingCopy`'s
// own projector, the real proj4 transform, and `createMemoryDataset` from
// `@cngeo/extract-core`. A test that faked the projection would prove nothing
// about the one claim this module makes, which is that the rows reach lon/lat.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import proj4 from 'proj4'

// RD New, which portolan-nl's `panden` collection declares. proj4 ships no
// national datum, so the definition is registered here as a file's own PROJJSON
// supplies one.
proj4.defs(
  'EPSG:28992',
  '+proj=sterea +lat_0=52.1561605555556 +lon_0=5.38763888888889 +k=0.9999079'
  + ' +x_0=155000 +y_0=463000 +ellps=bessel +units=m +no_defs',
)

import { loadParquetMetadata, resolveParquetGlob } from '../../src/utils/parquet'
import { readWorkingSet } from '../../src/utils/parquetWorkingSet'
import {
  REPROJECT_INCOMPLETE, REPROJECT_UNRESOLVED, reprojectedWholeFile,
} from '../../src/utils/download/reproject.js'

vi.mock('../../src/utils/parquet', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveParquetGlob: vi.fn(),
  loadParquetMetadata: vi.fn(),
}))

vi.mock('../../src/utils/parquetWorkingSet', async (importOriginal) => ({
  ...(await importOriginal()),
  readWorkingSet: vi.fn(),
}))

const URL_A = 'https://data.test/panden.parquet'
const point = (x, y) => ({ type: 'Point', coordinates: [x, y] })

// Two buildings in RD New metres, somewhere in Flevoland.
const rows = [
  { id: 1, name: 'one', geometry: point(165000, 495000) },
  { id: 2, name: 'two', geometry: point(175000, 505000) },
]

const metadataOf = (overrides = {}) => ({
  file: {},
  metadata: { num_rows: rows.length },
  columnNames: ['id', 'name', 'geometry'],
  columnFields: [
    { name: 'id', type: 'long' },
    { name: 'name', type: 'string' },
    { name: 'geometry', type: 'byte_array' },
  ],
  totalRows: rows.length,
  geometryColumn: 'geometry',
  bboxMapping: null,
  crs: 'EPSG:28992',
  crsDefinition: null,
  ...overrides,
})

const readOf = ({ list = rows, complete = true } = {}) => ({
  rows: list,
  indexes: list.map((_, index) => ({ file: URL_A, index })),
  columns: ['id', 'name', 'geometry'],
  totalMatched: { count: list.length, exact: complete },
  scanned: {
    rowGroups: 1, partitions: 1, bytes: 2048, decodedBytes: 2048, geometryBytes: 1024,
  },
  complete,
  sources: [{ url: URL_A, file: {}, metadata: { num_rows: list.length } }],
  unopened: [],
  reprojected: null,
  geometryColumn: 'geometry',
  reason: null,
  cursor: null,
})

const assetOf = () => ({ href: URL_A, getKey: () => 'data' })

beforeEach(() => {
  readWorkingSet.mockClear()
  resolveParquetGlob.mockImplementation(async () => ({
    url: URL_A, files: [URL_A], expandAll: async () => [URL_A], partition: null,
  }))
  loadParquetMetadata.mockImplementation(async () => metadataOf())
  readWorkingSet.mockImplementation(async () => readOf())
})

describe('reprojectedWholeFile moves a projected file into lon/lat', () => {
  // The whole point. The file holds metres and the dataset holds degrees, which
  // is what makes every writer's hardcoded WGS84 the truth rather than a label
  // over the wrong numbers.
  it('hands over a dataset whose geometries are degrees', async () => {
    const read = await reprojectedWholeFile(assetOf(), { title: 'Panden' })

    expect(read.reason).toBeUndefined()
    expect(read.rows).toBe(2)
    expect(read.crs).toBe('EPSG:28992')
    const [first] = read.dataset.source.geometries
    expect(first.coordinates[0]).toBeCloseTo(5.53474, 4)
    expect(first.coordinates[1]).toBeCloseTo(52.4435, 3)
    // Lon/lat, every one of them, and not only the one checked exactly.
    for (const geometry of read.dataset.source.geometries) {
      expect(Math.abs(geometry.coordinates[0])).toBeLessThan(180)
      expect(Math.abs(geometry.coordinates[1])).toBeLessThan(90)
    }
  })

  // The rows are the dataset, so the attributes have to travel with the shapes
  // and the geometry column must not be among them twice.
  it('carries the rows beside the shapes', async () => {
    const read = await reprojectedWholeFile(assetOf(), { title: 'Panden' })
    expect(read.dataset.source.rows).toEqual([
      { id: 1, name: 'one' }, { id: 2, name: 'two' },
    ])
  })

  // A file that was lon/lat all along is read the same way, and there is then
  // nothing to tell the reader: a note about a reprojection that was the
  // identity would be a claim about work nothing performed.
  it('reports no source CRS for a file already in lon/lat', async () => {
    loadParquetMetadata.mockImplementation(async () => metadataOf({ crs: null }))
    const read = await reprojectedWholeFile(assetOf(), { title: 'Panden' })
    expect(read.crs).toBeNull()
    expect(read.dataset).toBeTruthy()
  })
})

describe('reprojectedWholeFile refuses rather than ship a partial file', () => {
  // A copy that stopped short holds some of the file, and a download written
  // from it would be missing rows without saying which.
  it('reports the read that could not hold the whole file', async () => {
    readWorkingSet.mockImplementation(async () => readOf({ complete: false }))
    const read = await reprojectedWholeFile(assetOf(), { title: 'Panden' })
    expect(read).toEqual({ reason: REPROJECT_INCOMPLETE, crs: 'EPSG:28992' })
  })

  // A CRS proj4 cannot construct has no transform, and a read through it would
  // put every shape at null. Refused before a byte is fetched.
  it('reports a CRS no transform reaches lon/lat from', async () => {
    loadParquetMetadata.mockImplementation(async () => metadataOf({ crs: 'EPSG:999999' }))
    const read = await reprojectedWholeFile(assetOf(), { title: 'Panden' })
    expect(read).toEqual({ reason: REPROJECT_UNRESOLVED, crs: 'EPSG:999999' })
    expect(readWorkingSet).not.toHaveBeenCalled()
  })
})
