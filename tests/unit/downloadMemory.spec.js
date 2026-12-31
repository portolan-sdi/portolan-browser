import { describe, expect, it } from 'vitest'
import { markRaw } from 'vue'
import { download, isMemoryDataset, memorySink } from '@cngeo/extract-core'

import {
  datasetFromCopy,
  datasetFromCopyView,
} from '../../src/utils/download/memory.js'
// The honesty gate lives beside the three engine roles it guards, in scope.js:
// it needs no part of the memory engine, and the table toolbar reads it on
// every keystroke without pulling the extract library into that chunk.
import { copyDownloadScope } from '../../src/utils/download/scope.js'
import {
  CONDITION_AREA,
  CONDITION_ATTRIBUTE,
  CONDITION_EXTENT,
  OPERATORS,
  newConditionId,
} from '../../src/utils/queryBuilder.js'
import {
  GEOMETRY_AREA,
  GEOMETRY_EXTENT,
  createCopyDefinition,
  createProvenance,
  createWorkingCopy,
  queryCopy,
  SCOPE_SUBSET,
} from '../../src/utils/workingCopy.js'

// The filter a memory download is given when the host has already filtered its
// rows: a spatial mode by shape, and nothing else.
const PASS_THROUGH = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } }

const point = (lon, lat) => ({ type: 'Point', coordinates: [lon, lat] })

const attr = (column, valueKind, op, value) => ({
  id: newConditionId(), kind: CONDITION_ATTRIBUTE, enabled: true, column, valueKind, op, value,
})
const extent = (column, bbox) => ({
  id: newConditionId(), kind: CONDITION_EXTENT, enabled: true, column, bbox,
})

// Six rows marching east along the equator, alternating in `name`, so a box and
// a value chip each select a known run of them.
const ROWS = Array.from({ length: 6 }, (_, i) => ({
  id: `r${i}`,
  name: i % 2 === 0 ? 'even' : 'odd',
  pop: (i + 1) * 100,
}))
const GEOMETRIES = ROWS.map((_, i) => point(i, 0))

function copyOf({ definition = null, provenance = null } = {}) {
  return createWorkingCopy({
    definition: definition ?? createCopyDefinition({ geometry: { kind: GEOMETRY_EXTENT, bbox: [-1, -1, 6, 1] } }),
    rows: ROWS.map(row => ({ ...row })),
    columns: ['id', 'name', 'pop'],
    refs: ROWS.map((_, i) => ({ file: 'f', index: i })),
    geometries: [...GEOMETRIES],
    fields: [{ name: 'id', type: 'string' }, { name: 'name', type: 'string' }, { name: 'pop', type: 'long' }],
    provenance: provenance ?? createProvenance({ complete: true, scope: SCOPE_SUBSET, rowCount: ROWS.length }),
  })
}

function bytesOf(result) {
  const chunks = result.sink.chunks
  const total = chunks.reduce((n, chunk) => n + chunk.byteLength, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

const featuresOf = result => JSON.parse(new TextDecoder().decode(bytesOf(result))).features

describe('datasetFromCopy', () => {
  it('wraps the copy\'s own arrays, by reference, with its columns typed', () => {
    const copy = copyOf()
    const dataset = datasetFromCopy(copy, { id: 'mem', title: 'Six rows' })
    expect(isMemoryDataset(dataset)).toBe(true)
    expect(dataset.source.rows).toBe(copy.rows)
    expect(dataset.source.geometries).toBe(copy.geometries)
    expect(dataset.title).toBe('Six rows')
    expect(dataset.table.rowCount).toBe(6)
    // The geometry column is declared even though the copy's rows carry none:
    // the library adds it, because that is the column the output writes.
    expect(dataset.table.columns.map(c => c.name)).toEqual(['id', 'name', 'pop', 'geometry'])
    expect(dataset.table.columns.find(c => c.name === 'pop').type).toBe('number')
    // A copy's geometries are lon/lat, and the library says so in its own words.
    expect(dataset.table.crs).toBe('OGC:CRS84')
  })

  it('survives markRaw, which is how a Vue caller must hold it', () => {
    const dataset = markRaw(datasetFromCopy(copyOf(), { id: 'mem' }))
    expect(dataset.source.rows.length).toBe(6)
  })

  it('writes every row of the copy', async () => {
    const sink = memorySink()
    const handle = download(
      datasetFromCopy(copyOf(), { id: 'mem' }),
      null,
      PASS_THROUGH,
      { format: 'geojson', filename: 'copy.geojson' },
      { sink },
    )
    const result = await handle.result
    expect(result.rows).toBe(6)
    expect(featuresOf(result).map(f => f.properties.id)).toEqual(ROWS.map(row => row.id))
  })
})

describe('datasetFromCopyView', () => {
  it('holds only the named rows, as references into the copy', () => {
    const copy = copyOf()
    const dataset = datasetFromCopyView(copy, [1, 3], { id: 'mem' })
    expect(dataset.table.rowCount).toBe(2)
    expect(dataset.source.rows[0]).toBe(copy.rows[1])
    expect(dataset.source.geometries[1]).toBe(copy.geometries[3])
  })

  it('keeps a null geometry rather than dropping the row', () => {
    const copy = createWorkingCopy({
      rows: [{ id: 'a' }, { id: 'b' }],
      columns: ['id'],
      geometries: [null, point(1, 1)],
    })
    const dataset = datasetFromCopyView(copy, [0, 1], { id: 'mem' })
    expect(dataset.source.rows.length).toBe(2)
    expect(dataset.source.geometries[0]).toBeNull()
  })

  // The test this seam exists for: the file holds the table's rows exactly,
  // because the table's own answer is what the download was handed. No filter
  // runs at download time at all.
  it('exports exactly the rows queryCopy matched for the same chips', async () => {
    const copy = copyOf()
    const chips = [
      attr('name', 'text', OPERATORS.eq, 'even'),
      extent('geometry', [1.5, -1, 4.5, 1]),
    ]
    const view = queryCopy(copy, { filters: chips })
    expect(view.rows).toEqual([2, 4])

    const sink = memorySink()
    const handle = download(
      datasetFromCopyView(copy, view.rows, { id: 'mem' }),
      // No area and no `where`: the host has already filtered.
      null,
      PASS_THROUGH,
      { format: 'geojson', filename: 'view.geojson' },
      { sink },
    )
    const result = await handle.result
    const estimate = await handle.estimate

    expect(result.rows).toBe(view.count)
    const features = featuresOf(result)
    expect(features.length).toBe(view.count)
    expect(features.map(f => f.properties.id)).toEqual(view.rows.map(index => copy.rows[index].id))
    expect(features.map(f => f.geometry)).toEqual(view.rows.map(index => copy.geometries[index]))

    // The library's own documented quirks of this path. Asserted rather than
    // the ordering of the progress phases, which interleave: `writing` can
    // precede the first `reading`.
    expect(result.requests).toBe(0)
    expect(result.readBytes).toBe(0)
    expect(estimate.metadataSource).toBe('memory')
    expect(handle.state).toBe('done')
  })

  it('follows the reader\'s own sort, because the indexes carry it', async () => {
    const copy = copyOf()
    const view = queryCopy(copy, { sort: { column: 'pop', dir: 'desc' } })
    const sink = memorySink()
    const result = await download(
      datasetFromCopyView(copy, view.rows, { id: 'mem' }),
      null,
      PASS_THROUGH,
      { format: 'geojson' },
      { sink },
    ).result
    expect(featuresOf(result).map(f => f.properties.pop)).toEqual([600, 500, 400, 300, 200, 100])
  })
})

describe('copyDownloadScope', () => {
  it('refuses when there is no copy', () => {
    expect(copyDownloadScope(null, {})).toEqual({ ok: false, reason: 'noCopy' })
  })

  it('refuses an incomplete copy whatever it covers', () => {
    const copy = copyOf({
      provenance: createProvenance({ complete: false, scope: SCOPE_SUBSET, rowCount: 6, byteLimited: true }),
    })
    expect(copyDownloadScope(copy, { liveExtentBbox: [0, -1, 1, 1] }))
      .toEqual({ ok: false, reason: 'incomplete' })
  })

  it('accepts a complete copy whose boundary covers the question', () => {
    expect(copyDownloadScope(copyOf(), { liveExtentBbox: [0, -0.5, 2, 0.5] }))
      .toEqual({ ok: true, reason: null })
  })

  it('refuses a box the copy only reaches into, and one it never held', () => {
    const copy = copyOf()
    expect(copyDownloadScope(copy, { liveExtentBbox: [4, -1, 20, 1] }).reason).toBe('partial')
    expect(copyDownloadScope(copy, { liveExtentBbox: [40, -1, 50, 1] }).reason).toBe('outside')
  })

  it('asks about the whole area shape, islands included', () => {
    // A copy bounded by a box over the mainland only.
    const copy = copyOf({
      definition: createCopyDefinition({
        geometry: { kind: GEOMETRY_AREA, ring: [[-1, -1], [6, -1], [6, 1], [-1, 1], [-1, -1]] },
      }),
    })
    const mainland = [[[0, -0.5], [2, -0.5], [2, 0.5], [0, 0.5], [0, -0.5]]]
    const island = [[[40, -0.5], [41, -0.5], [41, 0.5], [40, 0.5], [40, -0.5]]]
    // The exterior ring of the largest part alone is covered.
    expect(copyDownloadScope(copy, { liveAreaShape: { type: 'Polygon', coordinates: mainland } }))
      .toEqual({ ok: true, reason: null })
    // The whole shape is not, because the far part is ground the copy never held.
    expect(copyDownloadScope(copy, {
      liveAreaShape: { type: 'MultiPolygon', coordinates: [mainland, island] },
    }).ok).toBe(false)
  })

  it('prefers the area chip over the extent chip, as the host does', () => {
    const copy = copyOf()
    const answer = copyDownloadScope(copy, {
      liveAreaShape: { type: 'Polygon', coordinates: [[[0, -0.5], [2, -0.5], [2, 0.5], [0, 0.5], [0, -0.5]]] },
      // An extent the copy cannot cover. The area wins, so this is not asked.
      liveExtentBbox: [40, -1, 50, 1],
    })
    expect(answer).toEqual({ ok: true, reason: null })
  })
})

// Guards against a chip kind drifting out of this spec's fixtures.
describe('fixtures', () => {
  it('builds the chip kinds the query model names', () => {
    expect(attr('a', 'text', OPERATORS.eq, 'x').kind).toBe(CONDITION_ATTRIBUTE)
    expect(extent('geometry', [0, 0, 1, 1]).kind).toBe(CONDITION_EXTENT)
    expect(CONDITION_AREA).toBe('area')
  })
})
