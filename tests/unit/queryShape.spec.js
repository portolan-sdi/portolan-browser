import { describe, expect, it } from 'vitest'
import proj4 from 'proj4'
import {
  canQueryGeometry,
  firstPruneBbox,
  GEOMETRY_CRS_UNKNOWN,
  GEOMETRY_NONE,
  GEOMETRY_SHAPE_UNPROJECTABLE,
  projectConditions,
  projectRing,
} from '../../src/utils/queryShape.js'
import { conditionsToSql, geometryPolygons, ringBbox, ringFromBbox } from '../../src/utils/queryBuilder.js'
import { createDomainGuard } from '../../src/utils/crs.js'

// NAD83 UTM zone 11N in metres, which is what the Summerland cultural-assets
// file declares. proj4 ships the WGS84 zones but no national datum, so the
// definition is registered here exactly as `ensureCrsDefinition` registers one
// it fetched, and as a file's own PROJJSON supplies one.
proj4.defs('EPSG:26911', '+proj=utm +zone=11 +datum=NAD83 +units=m +no_defs')

const UTM11N = { geometryColumn: 'geometry', crs: 'EPSG:26911', crsDefinition: null }
const LON_LAT = { geometryColumn: 'geometry', crs: null, crsDefinition: null }
// A box over Summerland, British Columbia.
const SUMMERLAND = [-119.75, 49.57, -119.6, 49.65]
// A map view that wraps the antimeridian: a span of twenty degrees, which the
// map reports with its west edge east of its east edge.
const CROSSING = [170, -10, -170, 10]
const utm1n = () => proj4('EPSG:32601', 'EPSG:4326')
// WGS84 UTM zone 10N, with the area of use EPSG publishes for it. proj4 ships
// the zone; the area of use is what a file's PROJJSON carries.
const UTM10N = {
  geometryColumn: 'geometry',
  crs: 'EPSG:32610',
  crsDefinition: {
    bbox: {
      west_longitude: -126, east_longitude: -120,
      south_latitude: 0, north_latitude: 84,
    },
  },
}
// Portland, Oregon in UTM zone 10N metres: a point any file in that zone could
// hold, which the pruning box has to keep.
const IN_ZONE_10N = [525000, 5040000]
const WEB_MERCATOR = { geometryColumn: 'geometry', crs: 'EPSG:3857', crsDefinition: null }

const extent = bbox => [{ id: 1, kind: 'extent', enabled: true, column: 'geometry', bbox }]

describe('canQueryGeometry', () => {
  it('accepts a lon/lat column', () => {
    expect(canQueryGeometry(LON_LAT)).toEqual({ ok: true, reason: null, crs: null })
  })

  it('accepts a projected column proj4 can build a transform for', () => {
    expect(canQueryGeometry(UTM11N)).toEqual({ ok: true, reason: null, crs: 'EPSG:26911' })
  })

  it('refuses a file with no geometry column', () => {
    expect(canQueryGeometry({ geometryColumn: null, crs: null })).toMatchObject({
      ok: false, reason: GEOMETRY_NONE,
    })
  })

  it('refuses a CRS proj4 cannot construct, and names it', () => {
    expect(canQueryGeometry({ geometryColumn: 'geom', crs: 'unidentified' })).toEqual({
      ok: false, reason: GEOMETRY_CRS_UNKNOWN, crs: 'unidentified',
    })
  })
})

describe('projectRing', () => {
  it('densifies each edge and lands in the data CRS', () => {
    const transform = proj4('EPSG:26911', 'EPSG:4326')
    const ring = projectRing(ringFromBbox(SUMMERLAND), transform, 20)

    // Four edges of twenty samples, plus the point that closes the ring.
    expect(ring).toHaveLength(81)
    for (const [x, y] of ring) {
      // Easting and northing of Summerland in UTM 11N, roughly.
      expect(x).toBeGreaterThan(300000)
      expect(x).toBeLessThan(330000)
      expect(y).toBeGreaterThan(5490000)
      expect(y).toBeLessThan(5510000)
    }
  })

  it('clips the ring to the transform\'s input domain before transforming it', () => {
    // Web Mercator has no answer for ±90, which is exactly what a map view
    // capture is clamped to. Unguarded, proj4 returns NaN and the whole ring
    // is lost; with the guard the ring is clipped and survives.
    const transform = proj4('EPSG:3857', 'EPSG:4326')
    const polar = ringFromBbox([-10, -90, 10, 90])

    expect(projectRing(polar, transform, 4)).toBeNull()
    const ring = projectRing(polar, transform, 4, createDomainGuard('EPSG:3857', null))
    expect(ring.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y))).toBe(true)
  })
})

describe('projectConditions', () => {
  it('leaves a lon/lat query alone and prunes by its own box', () => {
    const result = projectConditions(extent(SUMMERLAND), LON_LAT)

    expect(result.reprojected).toBeNull()
    expect(result.bbox).toEqual(SUMMERLAND)
    expect(result.conditions).toHaveLength(1)
  })

  it('rewrites a projected query as a reprojected polygon and prunes in its units', () => {
    const result = projectConditions(extent(SUMMERLAND), UTM11N)

    expect(result.ok).toBe(true)
    expect(result.reprojected).toBe('EPSG:26911')
    expect(result.conditions).toHaveLength(1)
    expect(result.conditions[0]).toMatchObject({ kind: 'area', projected: true })
    // The pruning box is the reprojected shape's box, in metres.
    expect(result.bbox[0]).toBeGreaterThan(300000)
    expect(result.bbox[3]).toBeGreaterThan(5490000)
    // And the SQL is one polygon test over the column, not an envelope in
    // degrees that would match no row.
    const sql = conditionsToSql(result.conditions)
    expect(sql).toContain('ST_INTERSECTS')
    expect(sql).toContain('ST_GEOMFROMTEXT')
    expect(sql).not.toContain('-119.7')
  })

  it('keeps the conditions and reports the reason for a CRS it cannot read', () => {
    const result = projectConditions(extent(SUMMERLAND), {
      geometryColumn: 'geometry', crs: 'unidentified',
    })

    expect(result.ok).toBe(false)
    expect(result.reason).toBe(GEOMETRY_CRS_UNKNOWN)
    expect(result.bbox).toBeNull()
  })

  it('reprojects a crossing box as one condition of two rings and prunes by neither', () => {
    // A view that wraps the antimeridian, over a projected column: the two
    // halves reproject on their own and the read runs without pruning. They
    // are one condition, because a row matches the shape when it lies in
    // either half — as two conditions they would AND, and the table would come
    // back empty over data the tiles plainly show.
    const result = projectConditions(extent(CROSSING), {
      geometryColumn: 'geometry', crs: 'EPSG:32601', crsDefinition: null,
    })

    expect(result.conditions).toHaveLength(1)
    expect(geometryPolygons(result.conditions[0].geometry)).toHaveLength(2)
    expect(result.bbox).toBeNull()

    // One shape of two parts, which is what a MultiPolygon is. The engine
    // decomposes it and a row that meets either part matches, where two
    // conditions would AND and no row would lie in both.
    const sql = conditionsToSql(result.conditions)
    expect(sql).not.toContain(' AND ')
    expect(sql.match(/ST_GEOMFROMTEXT/g)).toHaveLength(1)
    expect(sql).toContain('MULTIPOLYGON')
    expect(result.conditions[0].geometry.type).toBe('MultiPolygon')
    expect(result.conditions[0].geometry.coordinates).toHaveLength(2)
    // And each half of the shape covers its own side: a row east of the
    // antimeridian and one west of it each land inside one of the two rings.
    const boxes = geometryPolygons(result.conditions[0].geometry).map(rings => ringBbox(rings[0]))
    for (const [lon, lat] of [[175, 5], [-175, 5]]) {
      const [x, y] = utm1n().inverse([lon, lat])
      expect(boxes.some(box => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3])).toBe(true)
    }
  })

  it('refuses a shape that does not reach the ground the CRS covers', () => {
    // A box over Europe against a file in UTM zone 10N. Dropping the shape and
    // running the rest would answer over the whole collection and call it the
    // reader's area, so the caller is told instead.
    const result = projectConditions(extent([5, 45, 10, 50]), UTM10N)

    expect(result.ok).toBe(false)
    expect(result.reason).toBe(GEOMETRY_SHAPE_UNPROJECTABLE)
    expect(result.bbox).toBeNull()
    expect(conditionsToSql(result.conditions)).not.toContain('ST_GEOMFROMTEXT')
  })

  it('keeps the shape when a map view clamped to the pole meets Web Mercator', () => {
    // The capture a zoomed-out map hands over. proj4 answers ±90 with NaN, so
    // before the input clip every ring came back null, the spatial condition
    // was dropped, and the query answered over the whole collection.
    const result = projectConditions(extent([-10, -90, 10, 90]), WEB_MERCATOR)

    expect(result.ok).toBe(true)
    expect(result.conditions[0].ring.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)))
      .toBe(true)
    // And it still covers what the reader drew: the middle of the box is in it.
    const [x, y] = proj4('EPSG:3857', 'EPSG:4326').inverse([0, 45])
    const box = result.bbox
    expect(x).toBeGreaterThanOrEqual(box[0])
    expect(x).toBeLessThanOrEqual(box[2])
    expect(y).toBeGreaterThanOrEqual(box[1])
    expect(y).toBeLessThanOrEqual(box[3])
  })

  it('keeps a projected prune box over the data when the view spans the world', () => {
    // A UTM zone with its area of use declared, against a view of everything.
    // Transforming ±90 and ±180 unclipped returns finite garbage for a zone,
    // and the prune box it built excluded the zone's own data.
    const result = projectConditions(extent([-180, -85, 180, 85]), UTM10N)

    expect(result.ok).toBe(true)
    const [x, y] = IN_ZONE_10N
    const box = result.bbox
    expect(x).toBeGreaterThanOrEqual(box[0])
    expect(x).toBeLessThanOrEqual(box[2])
    expect(y).toBeGreaterThanOrEqual(box[1])
    expect(y).toBeLessThanOrEqual(box[3])
  })

  it('passes an attribute filter through untouched', () => {
    const conditions = [{ id: 2, kind: 'attribute', enabled: true, column: 'name', valueKind: 'text', op: 'eq', value: 'x' }]
    const result = projectConditions(conditions, UTM11N)

    expect(result.conditions).toEqual(conditions)
    expect(result.reprojected).toBeNull()
  })
})

describe('firstPruneBbox', () => {
  it('reads the box of a reprojected shape in its own units', () => {
    const projected = projectConditions(extent(SUMMERLAND), UTM11N)
    expect(firstPruneBbox(projected.conditions)).toEqual(projected.bbox)
  })

  it('prunes by nothing for a box that crosses the antimeridian', () => {
    expect(firstPruneBbox(extent([170, -10, -170, 10]))).toBeNull()
  })
})
