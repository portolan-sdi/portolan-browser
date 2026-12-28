import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

// Only the footer read is mocked. `rowGroupBbox` and the rest of the loader
// stay real, so the covering statistics are read exactly as a file states them.
vi.mock('../../src/utils/parquet.js', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, loadParquetMetadata: vi.fn() }
})

import { loadParquetMetadata } from '../../src/utils/parquet.js'
import {
  clearExtentCache,
  EXTENT_CACHE_PREFIX,
  extentOfSource,
  partitionExtent,
  partitionMissesBbox,
  prunePartitionsByExtent,
  readExtentCache,
} from '../../src/utils/partitionExtent.js'

// The covering every Portolan writer emits: a bbox struct of four fields.
const COVERING = { xmin: 'bbox.xmin', ymin: 'bbox.ymin', xmax: 'bbox.xmax', ymax: 'bbox.ymax' }

// One row group whose covering statistics bound `[xmin, ymin, xmax, ymax]`.
function rowGroup([xmin, ymin, xmax, ymax], { missing = null } = {}) {
  const column = (name, min, max) => ({
    meta_data: { path_in_schema: ['bbox', name], statistics: { min_value: min, max_value: max } },
  })
  const columns = [
    column('xmin', xmin, xmax), column('ymin', ymin, ymax),
    column('xmax', xmin, xmax), column('ymax', ymin, ymax),
  ]
  return { num_rows: 4n, columns: columns.filter(c => c.meta_data.path_in_schema[1] !== missing) }
}

// A partition as `loadParquetMetadata` reports one.
function source(boxes, extra = {}) {
  return {
    metadata: { row_groups: boxes.map(box => rowGroup(box)) },
    bboxMapping: COVERING,
    fileBbox: null,
    crs: null,
    crsDefinition: null,
    ...extra,
  }
}

// The three countries of the atlas this prune was built for, far enough apart
// that a box over one touches neither of the others.
const AGO = 'https://example.test/country_iso3%3DAGO/part-0.parquet'
const KEN = 'https://example.test/country_iso3%3DKEN/part-0.parquet'
const ZWE = 'https://example.test/country_iso3%3DZWE/part-0.parquet'
const EXTENTS = {
  [AGO]: [11.6, -18.1, 24.1, -4.3],
  [KEN]: [33.9, -4.7, 41.9, 5.5],
  [ZWE]: [25.2, -22.4, 33.1, -15.6],
}
// A box drawn over the middle of Zimbabwe.
const OVER_ZWE = [29, -20, 31, -18]

beforeEach(() => {
  clearExtentCache()
  loadParquetMetadata.mockImplementation(async url => source([EXTENTS[url]]))
})

afterEach(() => vi.clearAllMocks())

describe('extentOfSource', () => {
  it('unions the row-group boxes of a file', () => {
    const extent = extentOfSource(source([[0, 0, 1, 1], [5, -2, 6, 3]]))

    expect(extent).toEqual([0, -2, 6, 3])
  })

  it('states no extent when one row group has no statistics', () => {
    const partial = source([[0, 0, 1, 1]])
    partial.metadata.row_groups.push(rowGroup([5, 5, 6, 6], { missing: 'xmax' }))

    // A union short of the file would prune partitions that hold rows.
    expect(extentOfSource(partial)).toBeNull()
  })

  it('states no extent for a file with no covering', () => {
    expect(extentOfSource(source([[0, 0, 1, 1]], { bboxMapping: null }))).toBeNull()
  })

  it('reads the bbox the geo key states for a lon/lat column', () => {
    const stated = source([[0, 0, 1, 1]], { fileBbox: [10, -20, 12, -18] })

    // One field, already parsed, and it covers a file with no covering at all.
    expect(extentOfSource(stated)).toEqual([10, -20, 12, -18])
  })

  it('takes the horizontal part of a 3D bbox', () => {
    const stated = source([[0, 0, 1, 1]], { fileBbox: [10, -20, 0, 12, -18, 100] })

    expect(extentOfSource(stated)).toEqual([10, -20, 12, -18])
  })

  it('ignores the stated bbox of a column in a projected CRS', () => {
    const projected = source([[400000, 7000000, 500000, 7100000]], {
      crs: 'EPSG:32735', fileBbox: [25.2, -22.4, 33.1, -15.6],
    })

    // The spec does not settle which units that bbox is in, and a lon/lat box
    // compared against metres prunes the whole collection away.
    expect(extentOfSource(projected)).toEqual([400000, 7000000, 500000, 7100000])
  })

  it('reads the stated bbox of a column declared as lon/lat', () => {
    const stated = source([[0, 0, 1, 1]], { crs: 'EPSG:4326', fileBbox: [10, -20, 12, -18] })

    expect(extentOfSource(stated)).toEqual([10, -20, 12, -18])
  })
})

describe('partitionMissesBbox', () => {
  it('rules out a partition whose extent misses the box', () => {
    expect(partitionMissesBbox(EXTENTS[AGO], OVER_ZWE)).toBe(true)
    expect(partitionMissesBbox(EXTENTS[KEN], OVER_ZWE)).toBe(true)
  })

  it('keeps a partition whose extent touches the box', () => {
    expect(partitionMissesBbox(EXTENTS[ZWE], OVER_ZWE)).toBe(false)
  })

  it('keeps a partition that only shares an edge with the box', () => {
    expect(partitionMissesBbox([31, -18, 40, -10], OVER_ZWE)).toBe(false)
  })

  it('keeps a partition with no extent at all', () => {
    expect(partitionMissesBbox(null, OVER_ZWE)).toBe(false)
    expect(partitionMissesBbox([Number.NaN, 0, 1, 1], OVER_ZWE)).toBe(false)
  })

  it('keeps every partition when there is no box', () => {
    expect(partitionMissesBbox(EXTENTS[AGO], null)).toBe(false)
    expect(partitionMissesBbox(EXTENTS[AGO], [1, 2, 3])).toBe(false)
  })

  it('keeps every partition for a box that crosses the antimeridian', () => {
    expect(partitionMissesBbox(EXTENTS[AGO], [170, -10, -170, 10])).toBe(false)
  })

  // RFC 7946 writes a box across the antimeridian with xmin above xmax, and a
  // GeoParquet `geo` bbox is read verbatim. Read as one interval that box is
  // empty and misses every query, so the file over Fiji was pruned away for
  // both hemispheres and never opened. Fail open: an inverted extent prunes
  // nothing.
  it('keeps a partition whose extent crosses the antimeridian', () => {
    const fiji = [170, -5, -170, 5]

    expect(partitionMissesBbox(fiji, [175, -1, 179, 1])).toBe(false)
    expect(partitionMissesBbox(fiji, [-179, -1, -175, 1])).toBe(false)
  })
})

describe('prunePartitionsByExtent', () => {
  it('leaves the partitions a drawn box touches and reports the rest', async () => {
    const result = await prunePartitionsByExtent([AGO, KEN, ZWE], OVER_ZWE)

    expect(result.files).toEqual([ZWE])
    expect(result.pruned).toBe(2)
    expect(result.checked).toBe(3)
  })

  it('keeps a partition whose footer cannot be read', async () => {
    loadParquetMetadata.mockImplementation(async (url) => {
      if (url === AGO) {throw new Error('network')}
      return source([EXTENTS[url]])
    })

    const result = await prunePartitionsByExtent([AGO, KEN, ZWE], OVER_ZWE)

    // Fail open: a wrong skip is a missing row, a kept partition costs time.
    expect(result.files).toEqual([AGO, ZWE])
    expect(result.checked).toBe(2)
  })

  it('fetches nothing when there is no box to prune by', async () => {
    const result = await prunePartitionsByExtent([AGO, KEN, ZWE], null)

    expect(result).toEqual({ files: [AGO, KEN, ZWE], pruned: 0, checked: 0 })
    expect(loadParquetMetadata).not.toHaveBeenCalled()
  })

  it('fetches nothing for a single file', async () => {
    const result = await prunePartitionsByExtent([AGO], OVER_ZWE)

    expect(result.files).toEqual([AGO])
    expect(loadParquetMetadata).not.toHaveBeenCalled()
  })

  it('reads the extent of a partition the caller already has open', async () => {
    const open = { url: ZWE, ...source([EXTENTS[ZWE]]) }

    const result = await prunePartitionsByExtent([AGO, open], OVER_ZWE)

    expect(result.files).toEqual([open])
    expect(loadParquetMetadata).toHaveBeenCalledTimes(1)
    expect(loadParquetMetadata).toHaveBeenCalledWith(AGO, expect.anything())
  })

  it('reports progress as the footers come back', async () => {
    const seen = []

    await prunePartitionsByExtent([AGO, KEN, ZWE], OVER_ZWE, {
      onProgress: event => seen.push(event),
    })

    expect(seen.at(-1)).toEqual({ checked: 3, total: 3, pruned: 2 })
    expect(seen.filter(event => event.total === 3).length).toBeGreaterThan(1)
  })

  it('stops at an aborted signal', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(prunePartitionsByExtent([AGO, KEN, ZWE], OVER_ZWE, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' })
  })

  it('reads one footer per partition however many queries run', async () => {
    await prunePartitionsByExtent([AGO, KEN, ZWE], OVER_ZWE)
    await prunePartitionsByExtent([AGO, KEN, ZWE], [34, -4, 36, 0])

    expect(loadParquetMetadata).toHaveBeenCalledTimes(3)
  })
})

describe('the extent cache', () => {
  it('stores each extent in localStorage under a versioned key', async () => {
    await partitionExtent(ZWE)

    expect(JSON.parse(localStorage.getItem(EXTENT_CACHE_PREFIX + ZWE)))
      .toEqual({ bbox: EXTENTS[ZWE] })
  })

  it('answers from storage without a footer read', async () => {
    localStorage.setItem(EXTENT_CACHE_PREFIX + ZWE, JSON.stringify({ bbox: [1, 2, 3, 4] }))

    expect(await partitionExtent(ZWE)).toEqual([1, 2, 3, 4])
    expect(loadParquetMetadata).not.toHaveBeenCalled()
  })

  it('remembers a file that states no extent', async () => {
    loadParquetMetadata.mockResolvedValue(source([[0, 0, 1, 1]], { bboxMapping: null }))

    expect(await partitionExtent(ZWE)).toBeNull()
    expect(readExtentCache(ZWE)).toEqual({ bbox: null })
    // A second query asks again for nothing: the "no extent" answer is cached,
    // which is what stops a collection with no covering re-reading every footer.
    clearMemoryOnly()
    expect(await partitionExtent(ZWE)).toBeNull()
    expect(loadParquetMetadata).toHaveBeenCalledTimes(1)
  })

  it('does not remember a footer that failed', async () => {
    loadParquetMetadata.mockRejectedValue(new Error('network'))

    expect(await partitionExtent(ZWE)).toBeNull()
    expect(localStorage.getItem(EXTENT_CACHE_PREFIX + ZWE)).toBeNull()
  })

  it('ignores a stored value that is not a box', async () => {
    localStorage.setItem(EXTENT_CACHE_PREFIX + ZWE, 'not json')

    expect(await partitionExtent(ZWE)).toEqual(EXTENTS[ZWE])
  })

  it('works without localStorage at all', async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() { throw new Error('storage is blocked') },
    })
    try {
      const result = await prunePartitionsByExtent([AGO, KEN, ZWE], OVER_ZWE)

      expect(result.files).toEqual([ZWE])
      // The in-memory copy still serves this page's own queries.
      await prunePartitionsByExtent([AGO, KEN, ZWE], OVER_ZWE)
      expect(loadParquetMetadata).toHaveBeenCalledTimes(3)
    } finally {
      if (real) {Object.defineProperty(globalThis, 'localStorage', real)}
    }
  })

  it('keeps going when storage refuses to store', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError')
    })
    try {
      expect(await partitionExtent(ZWE)).toEqual(EXTENTS[ZWE])
    } finally {
      set.mockRestore()
    }
  })
})

// The storage copy outlives `clearExtentCache`'s caller in one test above, so
// the memory copy alone is dropped there. `clearExtentCache` would take both.
function clearMemoryOnly() {
  const stored = localStorage.getItem(EXTENT_CACHE_PREFIX + ZWE)
  clearExtentCache()
  if (stored) {localStorage.setItem(EXTENT_CACHE_PREFIX + ZWE, stored)}
}
