import { describe, expect, it } from 'vitest'
import { bytesByGroup, uncompressedBytesByGroup } from '../../src/utils/parquet.js'

// Every decoded byte budget in the app compares against the numbers these two
// functions total, so a footer that understates its chunks switches those
// budgets off. hyparquet passes the footer through as written: it neither
// validates the sizes nor checks them against where the chunks actually sit.
// So the subject here is a hostile or broken footer, not a well-formed one.

// One row group whose chunks sit where `offsets` says and declare what
// `chunks` says. `total_byte_size` is the group's own compressed extent, which
// is what the last chunk of the group reaches.
const group = (chunks, { totalByteSize = null, numRows = 100 } = {}) => ({
  num_rows: BigInt(numRows),
  ...(totalByteSize === null ? {} : { total_byte_size: BigInt(totalByteSize) }),
  columns: chunks.map(chunk => ({
    meta_data: {
      path_in_schema: [chunk.column],
      ...(chunk.offset === undefined ? {} : { data_page_offset: BigInt(chunk.offset) }),
      ...(chunk.compressed === undefined ? {} : { total_compressed_size: BigInt(chunk.compressed) }),
      ...(chunk.uncompressed === undefined
        ? {}
        : { total_uncompressed_size: BigInt(chunk.uncompressed) }),
    },
  })),
})

const metadata = groups => ({ num_rows: 100n, row_groups: groups })

describe('the bytes a footer declares per column chunk', () => {
  it('totals the sizes a well-formed footer states', () => {
    const meta = metadata([group([
      { column: 'geom', offset: 4, compressed: 1000, uncompressed: 4000 },
      { column: 'name', offset: 1004, compressed: 200, uncompressed: 500 },
    ], { totalByteSize: 1200 })])

    expect(bytesByGroup(meta, ['geom'])).toEqual([1000])
    expect(uncompressedBytesByGroup(meta, ['geom', 'name'])).toEqual([4500])
  })

  it('charges the compressed size when the uncompressed size is absent', () => {
    const meta = metadata([group([
      { column: 'geom', offset: 4, compressed: 1000 },
    ], { totalByteSize: 1000 })])

    expect(uncompressedBytesByGroup(meta, ['geom'])).toEqual([1000])
  })

  it('charges the compressed size when the uncompressed size is zero', () => {
    const meta = metadata([group([
      { column: 'geom', offset: 4, compressed: 1000, uncompressed: 0 },
    ], { totalByteSize: 1000 })])

    expect(uncompressedBytesByGroup(meta, ['geom'])).toEqual([1000])
  })

  it('refuses a declared size the chunk is too large to hold', () => {
    // The chunk begins at 4 and the next one at 1004, so it occupies 1000
    // bytes of the file however little the footer claims for it.
    const meta = metadata([group([
      { column: 'geom', offset: 4, compressed: 8, uncompressed: 8 },
      { column: 'name', offset: 1004, compressed: 200, uncompressed: 500 },
    ], { totalByteSize: 1400 })])

    expect(bytesByGroup(meta, ['geom'])).toEqual([1000])
    expect(uncompressedBytesByGroup(meta, ['geom'])).toEqual([1000])
  })

  it('reaches the end of the group for its last chunk', () => {
    // The group starts at 4 and is 1400 bytes long, so the second chunk runs
    // from 1004 to 1404: 400 bytes, whatever its own entry claims.
    const meta = metadata([group([
      { column: 'geom', offset: 4, compressed: 1000, uncompressed: 1000 },
      { column: 'name', offset: 1004, compressed: 0, uncompressed: 0 },
    ], { totalByteSize: 1400 })])

    expect(uncompressedBytesByGroup(meta, ['name'])).toEqual([400])
  })

  it('leaves a group with no offsets to its declared sizes', () => {
    // Nothing to cross-check against, so the footer stands. A fail-open answer
    // here is the one the reader can act on: the row ceiling still bounds it.
    const meta = metadata([group([{ column: 'geom', compressed: 1000, uncompressed: 0 }])])

    expect(uncompressedBytesByGroup(meta, ['geom'])).toEqual([1000])
  })
})
