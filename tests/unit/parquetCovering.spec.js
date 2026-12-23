import { beforeEach, describe, expect, it, vi } from 'vitest'

// The footer is the whole subject here, so hyparquet's reader is mocked and the
// metadata handed in by hand: `loadParquetMetadata` is asserted on the covering
// it builds and on how many bytes it asks for to read one.
vi.mock('hyparquet', () => ({
  asyncBufferFromUrl: vi.fn(),
  parquetMetadataAsync: vi.fn(),
  parquetRead: vi.fn(),
  parquetReadObjects: vi.fn(),
  parquetSchema: vi.fn(),
}))
vi.mock('hyparquet-compressors', () => ({ compressors: {} }))
vi.mock('../../src/utils/parquetTransport.js', async (importOriginal) => ({
  ...(await importOriginal()),
  openParquetFile: vi.fn(async () => ({ byteLength: 46_000_000, slice: vi.fn() })),
}))

import { parquetMetadataAsync, parquetSchema } from 'hyparquet'
import {
  clearParquetReadCache,
  FOOTER_FETCH_BYTES,
  loadParquetMetadata,
  rowGroupMissesBbox,
} from '../../src/utils/parquet.js'

// The schema of the FEMA flood layer, cut to what the loader reads: a geometry
// column and the bbox struct its covering points at.
const COLUMNS = ['state', 'flood_zone', 'geometry', 'bbox']

function footer(covering) {
  return {
    num_rows: 127_289n,
    row_groups: [],
    schema: [],
    key_value_metadata: [{
      key: 'geo',
      value: JSON.stringify({
        version: '1.1.0',
        primary_column: 'geometry',
        columns: { geometry: { encoding: 'WKB', covering: covering ? { bbox: covering } : undefined } },
      }),
    }],
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  // A footer is parsed once per URL and the parse is kept, so a test that hands
  // in a footer of its own starts from an empty cache.
  clearParquetReadCache()
  parquetSchema.mockImplementation(() => ({
    children: COLUMNS.map(name => ({ element: { name, type: 'BYTE_ARRAY' } })),
  }))
})

describe('loadParquetMetadata: the covering it builds', () => {
  it('reads the nested bbox struct the FEMA flood layer declares', async () => {
    parquetMetadataAsync.mockResolvedValue(footer({
      xmin: ['bbox', 'xmin'], ymin: ['bbox', 'ymin'], xmax: ['bbox', 'xmax'], ymax: ['bbox', 'ymax'],
    }))

    const { bboxMapping } = await loadParquetMetadata('https://host/01001C.parquet')

    expect(bboxMapping).toEqual({
      xmin: 'bbox.xmin', ymin: 'bbox.ymin', xmax: 'bbox.xmax', ymax: 'bbox.ymax',
    })
  })

  it('reads a covering over four flat columns, which has one segment per path', async () => {
    // The old reader joined the first two elements of each path, so a
    // one-element path became `xmin.undefined`: it matched no chunk, nothing
    // was ever pruned, and the read looked exactly like a file with no
    // covering at all.
    parquetMetadataAsync.mockResolvedValue(footer({
      xmin: ['xmin'], ymin: ['ymin'], xmax: ['xmax'], ymax: ['ymax'],
    }))

    const { bboxMapping } = await loadParquetMetadata('https://host/flat.parquet')

    expect(bboxMapping).toEqual({ xmin: 'xmin', ymin: 'ymin', xmax: 'xmax', ymax: 'ymax' })
  })

  it('keeps every segment of a covering nested deeper than one struct', async () => {
    parquetMetadataAsync.mockResolvedValue(footer({
      xmin: ['meta', 'bbox', 'xmin'], ymin: ['meta', 'bbox', 'ymin'],
      xmax: ['meta', 'bbox', 'xmax'], ymax: ['meta', 'bbox', 'ymax'],
    }))

    const { bboxMapping } = await loadParquetMetadata('https://host/deep.parquet')

    expect(bboxMapping.xmin).toBe('meta.bbox.xmin')
    expect(bboxMapping.ymax).toBe('meta.bbox.ymax')
  })

  it('reports no covering when one of the four paths is missing or empty', async () => {
    parquetMetadataAsync.mockResolvedValue(footer({
      xmin: ['bbox', 'xmin'], ymin: ['bbox', 'ymin'], xmax: [], ymax: ['bbox', 'ymax'],
    }))

    const { bboxMapping } = await loadParquetMetadata('https://host/partial.parquet')

    expect(bboxMapping).toBeNull()
  })
})

describe('loadParquetMetadata: the bytes one footer costs', () => {
  it('asks for the footer budget and not hyparquet\'s 512 KB default', async () => {
    parquetMetadataAsync.mockResolvedValue(footer(null))

    await loadParquetMetadata('https://host/01001C.parquet')

    expect(parquetMetadataAsync).toHaveBeenCalledWith(
      expect.anything(), { initialFetchSize: FOOTER_FETCH_BYTES }
    )
  })

  it('keeps the budget well under hyparquet\'s default and over every real footer', () => {
    // Measured on the published files: 5 KB on a 4.6 MB partition of the FEMA
    // flood layer, 15 KB on a 46 MB one, 21 KB on an 86 MB one.
    expect(FOOTER_FETCH_BYTES).toBeLessThan(512 * 1024)
    expect(FOOTER_FETCH_BYTES).toBeGreaterThan(32 * 1024)
  })
})

// The covering this file builds is only worth building if the pruning reads it,
// so the two are asserted together: the mapping of a nested struct against a
// row group whose chunks carry exactly the `path_in_schema` hyparquet reports
// for the FEMA flood layer.
describe('rowGroupMissesBbox over a nested bbox struct covering', () => {
  const mapping = { xmin: 'bbox.xmin', ymin: 'bbox.ymin', xmax: 'bbox.xmax', ymax: 'bbox.ymax' }
  // Autauga County, Alabama: row group 0 of state=AL/01001C.parquet.
  const autauga = {
    columns: [
      { meta_data: { path_in_schema: ['geometry'], statistics: {} } },
      { meta_data: { path_in_schema: ['bbox', 'xmin'], type: 'DOUBLE', statistics: { min_value: -86.85828166841797, max_value: -86.66625729790672 } } },
      { meta_data: { path_in_schema: ['bbox', 'ymin'], type: 'DOUBLE', statistics: { min_value: 32.30742060589978, max_value: 32.50759885651619 } } },
      { meta_data: { path_in_schema: ['bbox', 'xmax'], type: 'DOUBLE', statistics: { min_value: -86.85354424328133, max_value: -86.65390127180729 } } },
      { meta_data: { path_in_schema: ['bbox', 'ymax'], type: 'DOUBLE', statistics: { min_value: 32.32880936744499, max_value: 32.51834940811031 } } },
    ],
  }

  it('skips the group for a box over another metro', () => {
    // Houston, Texas.
    expect(rowGroupMissesBbox(autauga, mapping, [-95.6, 29.6, -95.2, 29.9])).toBe(true)
  })

  it('keeps the group for a box over the county it covers', () => {
    expect(rowGroupMissesBbox(autauga, mapping, [-86.8, 32.4, -86.7, 32.5])).toBe(false)
  })

  it('keeps the group when the covering was not resolved', () => {
    // What a one-segment covering used to come to: `xmin.undefined` resolves
    // to no chunk, so nothing is pruned and the file is read whole.
    const broken = { xmin: 'xmin.undefined', ymin: 'ymin.undefined', xmax: 'xmax.undefined', ymax: 'ymax.undefined' }
    expect(rowGroupMissesBbox(autauga, broken, [-95.6, 29.6, -95.2, 29.9])).toBe(false)
  })
})
