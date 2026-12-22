import { describe, expect, it } from 'vitest'
import proj4 from 'proj4'
import {
  canQueryGeometry,
  firstPruneBbox,
  GEOMETRY_CRS_UNKNOWN,
  GEOMETRY_NONE,
  projectConditions,
  projectRing,
} from '../../src/utils/queryShape.js'
import { conditionsToSql, ringFromBbox } from '../../src/utils/queryBuilder.js'

// NAD83 UTM zone 11N in metres, which is what the Summerland cultural-assets
// file declares. proj4 ships the WGS84 zones but no national datum, so the
// definition is registered here exactly as `ensureCrsDefinition` registers one
// it fetched, and as a file's own PROJJSON supplies one.
proj4.defs('EPSG:26911', '+proj=utm +zone=11 +datum=NAD83 +units=m +no_defs')

const UTM11N = { geometryColumn: 'geometry', crs: 'EPSG:26911', crsDefinition: null }
const LON_LAT = { geometryColumn: 'geometry', crs: null, crsDefinition: null }
// A box over Summerland, British Columbia.
const SUMMERLAND = [-119.75, 49.57, -119.6, 49.65]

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

  it('reprojects a crossing box as two shapes and prunes by neither', () => {
    // A view that wraps the antimeridian, over a projected column: the two
    // halves reproject on their own and the read runs without pruning.
    const result = projectConditions(extent([170, -10, -170, 10]), {
      geometryColumn: 'geometry', crs: 'EPSG:32601', crsDefinition: null,
    })

    expect(result.conditions.length).toBe(2)
    expect(result.bbox).toBeNull()
    expect(conditionsToSql(result.conditions)).toContain('ST_INTERSECTS')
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
