// Polygons in the condition model: a shape that is more than one ring.
//
// A rectangle and a hand-drawn ring were all an area condition ever held. A
// boundary the place search returns is a Polygon with holes — a region around
// an enclave — or a MultiPolygon of dozens of parts, a country and its islands.
// This covers what the model does with those, and the one invariant the whole
// query stack rests on: **the SQL and the local test answer the same question.**
// A copy that answered a filter differently from the read that filled it would
// show the reader one answer before the fetch and another after it.

import { describe, expect, it } from 'vitest'
import { collect, executeSql } from 'squirreling'
import {
  CONDITION_AREA,
  areaGeometry,
  areaShapeFields,
  conditionGeometry,
  conditionRings,
  conditionsKey,
  conditionsToSql,
  createAreaCondition,
  geometryPolygons,
  geometryWkt,
  isCompleteCondition,
  newConditionId,
  validateConditions,
  QUERY_ERROR_AREA,
} from '../../src/utils/queryBuilder'
import { createCopyDefinition, createWorkingCopy, queryCopy } from '../../src/utils/workingCopy'
import { firstPruneBbox, projectConditions } from '../../src/utils/queryShape.js'

const area = (column, fields) => ({
  id: newConditionId(), kind: CONDITION_AREA, enabled: true, column, ...fields,
})

const point = (lon, lat) => ({ type: 'Point', coordinates: [lon, lat] })

// A closed square ring of side `size` with its south-west corner at [lon, lat].
const ring = (lon, lat, size) => [
  [lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat],
]

// A 10×10 square with a 4×4 hole punched out of its middle.
const SQUARE_WITH_HOLE = {
  type: 'Polygon',
  coordinates: [ring(0, 0, 10), ring(3, 3, 4)],
}

// Two squares far apart, as a boundary with an island is.
const TWO_SQUARES = {
  type: 'MultiPolygon',
  coordinates: [[ring(0, 0, 10)], [ring(100, 0, 10)]],
}

// A country whose file lists a small offshore island before its mainland, which
// is how plenty of boundaries come back from the place search. The island is a
// 1×1 square and the mainland a 20×20 one.
const ISLAND_FIRST = {
  type: 'MultiPolygon',
  coordinates: [[ring(100, 0, 1)], [ring(0, 0, 20)]],
}
const ISLAND = ring(100, 0, 1)
const MAINLAND = ring(0, 0, 20)

function copyOf(rows) {
  return createWorkingCopy({
    definition: createCopyDefinition(),
    rows: rows.map(({ geom: _geom, ...rest }) => rest),
    columns: ['id'],
    refs: rows.map((_, index) => ({ file: 'a.parquet', index })),
    geometries: rows.map(row => row.geom ?? null),
  })
}

/**
 * The ids the SQL selects and the ids the local layer selects, for one
 * condition over the same rows. The two lists are the parity assertion: they
 * come from two separate compilers of the same vocabulary, and nothing but a
 * bug can make them differ.
 */
async function bothWays(condition, rows) {
  const where = conditionsToSql([condition])
  const selected = await collect(executeSql({
    tables: { t: rows.map(row => ({ id: row.id, geom: row.geom })) },
    query: `SELECT id FROM t WHERE (${where})`,
  }))
  const copy = copyOf(rows)
  const local = queryCopy(copy, { filters: [condition] })
  return {
    sql: selected.map(row => Number(row.id)),
    local: local.rows.map(index => Number(copy.rows[index].id)),
  }
}

describe('areaGeometry', () => {
  it('reads a ring, open or closed, as the polygon it is', () => {
    expect(areaGeometry([[0, 0], [1, 0], [1, 1]]))
      .toEqual({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] })
    expect(areaGeometry([[0, 0], [1, 0], [1, 1], [0, 0]]))
      .toEqual({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] })
  })

  it('keeps the holes of a polygon and closes every ring', () => {
    const open = { type: 'Polygon', coordinates: [ring(0, 0, 10).slice(0, -1), ring(3, 3, 4).slice(0, -1)] }

    expect(areaGeometry(open)).toEqual(SQUARE_WITH_HOLE)
  })

  it('reads the geometry out of a Feature or an Area', () => {
    expect(areaGeometry({ type: 'Feature', properties: {}, geometry: TWO_SQUARES })).toEqual(TWO_SQUARES)
    expect(areaGeometry({ name: 'Somewhere', geometry: TWO_SQUARES, bbox: [0, 0, 110, 10] }))
      .toEqual(TWO_SQUARES)
  })

  // Two shapes over the same ground compile to the same text and key the same,
  // so a cache cannot hold one answer under two names.
  it('reads a MultiPolygon of one part as the Polygon it is', () => {
    expect(areaGeometry({ type: 'MultiPolygon', coordinates: [[ring(0, 0, 10)]] }))
      .toEqual({ type: 'Polygon', coordinates: [ring(0, 0, 10)] })
  })

  it('describes no area for anything that is not a shape', () => {
    for (const value of [null, undefined, [], {}, 'POLYGON', [[0, 0], [1, 1]], { type: 'Point', coordinates: [0, 0] }]) {
      expect(areaGeometry(value)).toBeNull()
    }
  })

  // A polygon *is* its exterior ring: with that gone there is nothing left to
  // describe. A hole that is not a ring is dropped instead, because the shape
  // without it is the shape the reader can see on the map.
  it('drops a hole that is not a ring and refuses an exterior that is not', () => {
    expect(areaGeometry({ type: 'Polygon', coordinates: [ring(0, 0, 10), [[1, 1]]] }))
      .toEqual({ type: 'Polygon', coordinates: [ring(0, 0, 10)] })
    expect(areaGeometry({ type: 'Polygon', coordinates: [[[1, 1]], ring(0, 0, 10)] })).toBeNull()
  })
})

describe('areaShapeFields', () => {
  // `ring` is what the outline and the drawing tool read; `geometry` is the
  // shape. One ring needs no `geometry` of its own, because the ring is it.
  it('leaves a single ring in `ring` alone', () => {
    expect(areaShapeFields([[0, 0], [1, 0], [1, 1]]))
      .toEqual({ ring: [[0, 0], [1, 0], [1, 1]], geometry: null })
  })

  it('keeps the whole shape beside the exterior ring it picked out', () => {
    expect(areaShapeFields(TWO_SQUARES)).toEqual({ ring: ring(0, 0, 10), geometry: TWO_SQUARES })
    expect(areaShapeFields(SQUARE_WITH_HOLE))
      .toEqual({ ring: ring(0, 0, 10), geometry: SQUARE_WITH_HOLE })
  })

  // The outline on the map and the ring the edit tool opens both come from
  // `ring`. Taking the first part handed a reader who picked a country with a
  // small offshore island the island to look at and to edit, and left the
  // mainland undrawn.
  it('picks the largest part and not the first one', () => {
    expect(areaShapeFields(ISLAND_FIRST)).toEqual({ ring: MAINLAND, geometry: ISLAND_FIRST })
    expect(createAreaCondition('geom', ISLAND_FIRST).ring).toEqual(MAINLAND)
  })

  // "Largest" is the ground the exterior ring encloses, holes and all: a part
  // is as big as the ring around it. A region hollowed out by an enclave is
  // still the part a reader means by the shape.
  it('measures a part by its exterior ring, with the holes left in', () => {
    // The hollowed part covers 400 square degrees inside its exterior ring and
    // only 76 once its 18×18 hole is taken off it, so a ranking that subtracted
    // the hole would pick the solid 10×10 part beside it.
    const holed = [ring(0, 0, 20), ring(1, 1, 18)]
    const shape = { type: 'MultiPolygon', coordinates: [holed, [ring(100, 0, 10)]] }

    expect(areaShapeFields(shape).ring).toEqual(ring(0, 0, 20))
  })

  // Equal parts keep the order they came in, which is what every shape of
  // same-sized parts did before the parts were ranked at all.
  it('keeps the earlier part when two are the same size', () => {
    expect(areaShapeFields(TWO_SQUARES).ring).toEqual(ring(0, 0, 10))
  })

  it('says nothing for a shape that describes no area', () => {
    expect(areaShapeFields(null)).toEqual({ ring: null, geometry: null })
  })
})

describe('an area condition that carries a polygon', () => {
  it('is complete, sound, and knows its own rings', () => {
    const condition = createAreaCondition('geom', TWO_SQUARES)

    expect(condition.kind).toBe(CONDITION_AREA)
    expect(condition.geometry).toEqual(TWO_SQUARES)
    expect(isCompleteCondition(condition)).toBe(true)
    expect(validateConditions([condition])).toBeNull()
    expect(conditionRings(condition)).toEqual([ring(0, 0, 10), ring(100, 0, 10)])
    expect(geometryPolygons(conditionGeometry(condition)))
      .toEqual([[ring(0, 0, 10)], [ring(100, 0, 10)]])
  })

  it('is named as a problem when its shape describes no area', () => {
    const condition = area('geom', { geometry: { type: 'Polygon', coordinates: [[[1, 1]]] } })

    expect(isCompleteCondition(condition)).toBe(false)
    expect(validateConditions([condition])).toEqual({ index: 0, reason: QUERY_ERROR_AREA })
  })

  // Two boundaries can share an exterior ring and differ only in their holes.
  // A key that could not tell them apart would serve one's rows for the other.
  it('keys apart from the same exterior ring with no hole', () => {
    const holed = conditionsKey([createAreaCondition('geom', SQUARE_WITH_HOLE)])
    const solid = conditionsKey([createAreaCondition('geom', { type: 'Polygon', coordinates: [ring(0, 0, 10)] })])

    expect(holed).not.toBe(solid)
  })

  it('prunes by a box that covers every part, never by the first alone', () => {
    expect(firstPruneBbox([createAreaCondition('geom', TWO_SQUARES)])).toEqual([0, 0, 110, 10])
  })
})

describe('the WKT a shape compiles to', () => {
  it('writes a polygon with holes as one POLYGON of several rings', () => {
    expect(geometryWkt(SQUARE_WITH_HOLE)).toBe(
      'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (3 3, 7 3, 7 7, 3 7, 3 3))',
    )
  })

  it('writes several parts as one MULTIPOLYGON', () => {
    expect(geometryWkt(TWO_SQUARES)).toBe(
      'MULTIPOLYGON (((0 0, 10 0, 10 10, 0 10, 0 0)), ((100 0, 110 0, 110 10, 100 10, 100 0)))',
    )
  })

  it('writes a single ring the way a lone ring has always been written', () => {
    expect(geometryWkt([[0, 0], [1, 0], [1, 1]])).toBe('POLYGON ((0 0, 1 0, 1 1, 0 0))')
  })

  // The engine has to read back what this writes, or the SQL beside the table
  // is text the reader cannot run.
  it('round-trips through the engine', async () => {
    const rows = [{ id: 1n, geom: point(5, 1) }, { id: 2, geom: point(5, 5) }]
    const result = await collect(executeSql({
      tables: { t: rows },
      query: `SELECT id FROM t WHERE ST_INTERSECTS(geom, ST_GEOMFROMTEXT('${geometryWkt(SQUARE_WITH_HOLE)}'))`,
    }))

    expect(result.map(row => Number(row.id))).toEqual([1])
  })
})

// The invariant. Each case runs the compiled SQL on the rows and asks the local
// layer the same question over a copy of them, and the two answers must match.
describe('the SQL and the local test answer the same question', () => {
  const inside = { id: 1, geom: point(1, 1) }
  const inHole = { id: 2, geom: point(5, 5) }
  const onIsland = { id: 3, geom: point(105, 5) }
  const faraway = { id: 4, geom: point(-50, -50) }
  const noShape = { id: 5, geom: null }
  const rows = [inside, inHole, onIsland, faraway, noShape]

  it('leaves the hole of a polygon out, both ways', async () => {
    const answer = await bothWays(createAreaCondition('geom', SQUARE_WITH_HOLE), rows)

    expect(answer.sql).toEqual([1])
    expect(answer.local).toEqual(answer.sql)
  })

  it('takes every part of a shape, both ways', async () => {
    const answer = await bothWays(createAreaCondition('geom', TWO_SQUARES), rows)

    expect(answer.sql).toEqual([1, 2, 3])
    expect(answer.local).toEqual(answer.sql)
  })

  // Which part lands in `ring` is a question about what the map draws, and
  // neither compiler may answer a row by it: both read the whole shape. So a
  // boundary that lists its island first and one that lists its mainland first
  // select the same rows, and the SQL and the local test agree on them.
  it('answers by the whole shape and not by the part `ring` holds, both ways', async () => {
    const islandFirst = { type: 'MultiPolygon', coordinates: [[ISLAND], [MAINLAND]] }
    const mainlandFirst = { type: 'MultiPolygon', coordinates: [[MAINLAND], [ISLAND]] }
    const straddling = [
      { id: 1, geom: point(5, 5) },
      { id: 2, geom: point(100.5, 0.5) },
      { id: 3, geom: point(-50, -50) },
    ]

    const island = await bothWays(createAreaCondition('geom', islandFirst), straddling)
    expect(island.sql).toEqual([1, 2])
    expect(island.local).toEqual(island.sql)

    const mainland = await bothWays(createAreaCondition('geom', mainlandFirst), straddling)
    expect(mainland.sql).toEqual(island.sql)
    expect(mainland.local).toEqual(island.sql)
  })

  it('still answers a lone ring the way it always did', async () => {
    const answer = await bothWays(createAreaCondition('geom', ring(0, 0, 10)), rows)

    expect(answer.sql).toEqual([1, 2])
    expect(answer.local).toEqual(answer.sql)
  })

  // A shape of several parts is not split at the antimeridian: splitting a
  // general polygon there is clipping, and nothing here clips. The parts of a
  // boundary already lie each side of the line, so each one tests on its own
  // side and the rows on both sides come back.
  it('finds the rows each side of the antimeridian, both ways', async () => {
    const across = {
      type: 'MultiPolygon',
      coordinates: [[ring(170, -5, 10)], [ring(-180, -5, 10)]],
    }
    const straddling = [
      { id: 1, geom: point(175, 0) },
      { id: 2, geom: point(-175, 0) },
      { id: 3, geom: point(0, 0) },
    ]
    const answer = await bothWays(createAreaCondition('geom', across), straddling)

    expect(answer.sql).toEqual([1, 2])
    expect(answer.local).toEqual(answer.sql)
  })
})

describe('a polygon reprojected into the data’s own CRS', () => {
  // A hole is ground the shape excludes. Reprojected as a part of its own it
  // would be ORed back in, and the shape would gain the enclave the reader
  // drew it to leave out.
  it('keeps a hole a hole rather than ORing it back in', () => {
    const condition = createAreaCondition('geometry', {
      type: 'Polygon',
      coordinates: [ring(8, 48, 2), ring(8.4, 48.4, 0.6)],
    })
    const result = projectConditions([condition], {
      geometryColumn: 'geometry', crs: 'EPSG:32632', crsDefinition: null,
    })

    expect(result.ok).toBe(true)
    expect(result.conditions).toHaveLength(1)
    const projected = result.conditions[0]
    expect(projected.projected).toBe(true)
    expect(projected.geometry.type).toBe('Polygon')
    // Exterior plus the one hole, both densified, and no second part.
    expect(projected.geometry.coordinates).toHaveLength(2)
    expect(conditionsToSql([projected])).toContain('POLYGON ((')
    expect(conditionsToSql([projected])).not.toContain('MULTIPOLYGON')
    // The hole is inside the exterior in the data's units too.
    const xs = projected.geometry.coordinates.map(part => part.map(([x]) => x))
    expect(Math.min(...xs[1])).toBeGreaterThan(Math.min(...xs[0]))
    expect(Math.max(...xs[1])).toBeLessThan(Math.max(...xs[0]))
  })

  it('carries every part of a MultiPolygon across', () => {
    const result = projectConditions([createAreaCondition('geometry', {
      type: 'MultiPolygon',
      coordinates: [[ring(8, 48, 1)], [ring(9, 49, 1)]],
    })], { geometryColumn: 'geometry', crs: 'EPSG:32632', crsDefinition: null })

    expect(result.conditions[0].geometry.type).toBe('MultiPolygon')
    expect(result.conditions[0].geometry.coordinates).toHaveLength(2)
    expect(conditionsToSql(result.conditions)).toContain('MULTIPOLYGON')
  })

  // The projected path hand-built its own `{ ring, geometry }` pair, which made
  // it a second writer of a pair that only works while one writer owns it, and
  // it set a `rings` field besides that nothing ever read. Both fields now come
  // from `areaShapeFields`, so a reprojected condition carries exactly what a
  // drawn one does: the whole shape, the exterior ring of its largest part, and
  // no third field.
  it('takes its shape fields from the one writer of them', () => {
    const result = projectConditions([createAreaCondition('geometry', {
      type: 'MultiPolygon',
      coordinates: [[ring(8, 48, 0.1)], [ring(9, 49, 1)]],
    })], { geometryColumn: 'geometry', crs: 'EPSG:32632', crsDefinition: null })

    const projected = result.conditions[0]
    expect(projected).toEqual({
      id: expect.anything(),
      kind: CONDITION_AREA,
      enabled: true,
      column: 'geometry',
      ...areaShapeFields(projected.geometry),
      projected: true,
    })
    expect('rings' in projected).toBe(false)
    // And the ring is the larger part's, in the data's own metres: the 1°
    // square, not the 0.1° one the shape lists first.
    expect(projected.ring).toEqual(projected.geometry.coordinates[1][0])
  })

  // A reprojected shape of one ring is one ring like any other: `geometry` is
  // absent because `ring` already is the shape, and every reader falls back to
  // it through `conditionGeometry`.
  it('leaves a single reprojected ring in `ring` with no `geometry` beside it', () => {
    const result = projectConditions(
      [createAreaCondition('geometry', ring(8, 48, 1))],
      { geometryColumn: 'geometry', crs: 'EPSG:32632', crsDefinition: null },
    )

    const projected = result.conditions[0]
    expect(projected.geometry).toBeNull()
    expect(projected.ring.length).toBeGreaterThan(4)
    expect(conditionRings(projected)).toEqual([projected.ring])
    expect(conditionGeometry(projected)).toEqual({ type: 'Polygon', coordinates: [projected.ring] })
    expect(conditionsToSql([projected])).toContain('POLYGON ((')
    expect(firstPruneBbox([projected])).toEqual(result.bbox)
  })
})
