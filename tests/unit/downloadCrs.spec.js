// A download from a file whose coordinates are not lon/lat.
//
// Two halves, and they pull in opposite directions. The area a REQUEST carries
// has to be in the file's own CRS, because nothing on the remote path
// transforms anything and a lon/lat box over metres matches no row at all. The
// FILE a download writes cannot be in anything but lon/lat, because every
// writer in the library states WGS84 and the one that does not states it by
// omission. So the area is reprojected and the formats are refused, and this
// spec holds both rules to their numbers.

import { describe, expect, it } from 'vitest'
import proj4 from 'proj4'

import {
  areaDocumentInCrs,
  crsFormatRefusal,
  descriptorInCrs,
  isLonLatCrs,
  stacSourceCrs,
  UNKNOWN_CRS,
  REFUSAL_CRS_MISLABEL,
  REFUSAL_CRS_SILENT,
  REFUSAL_CRS_WGS84,
} from '../../src/utils/download/crs.js'
import { areaFromConditions, filterFromConditions } from '../../src/utils/download/filter.js'
import { projectConditions } from '../../src/utils/queryShape.js'

// RD New, the Dutch national grid, which is what portolan-nl's `panden`
// collection declares. proj4 ships no national datum, so the definition is
// registered here exactly as a file's own PROJJSON supplies one.
proj4.defs(
  'EPSG:28992',
  '+proj=sterea +lat_0=52.1561605555556 +lon_0=5.38763888888889 +k=0.9999079'
  + ' +x_0=155000 +y_0=463000 +ellps=bessel +units=m +no_defs',
)

const RD_NEW = { geometryColumn: 'geometry', crs: 'EPSG:28992', crsDefinition: null }
const LON_LAT = { geometryColumn: 'geometry', crs: null, crsDefinition: null }

// A box over Flevoland, the area the live benchmark filtered `panden` by.
const FLEVOLAND = [5.4, 52.4, 5.8, 52.6]
const extent = bbox => [{ id: 1, kind: 'extent', enabled: true, column: 'geometry', bbox }]

describe('isLonLatCrs', () => {
  it('takes an undeclared CRS as lon/lat, which is what both specifications say', () => {
    expect(isLonLatCrs(null)).toBe(true)
    expect(isLonLatCrs(undefined)).toBe(true)
    expect(isLonLatCrs('')).toBe(true)
  })

  it('accepts every spelling of lon/lat a publisher writes', () => {
    for (const crs of ['OGC:CRS84', 'EPSG:4326', 'CRS84', 'urn:ogc:def:crs:OGC:1.3:CRS84']) {
      expect(isLonLatCrs(crs)).toBe(true)
    }
  })

  it('refuses a projected CRS, Web Mercator included', () => {
    expect(isLonLatCrs('EPSG:28992')).toBe(false)
    expect(isLonLatCrs('EPSG:3857')).toBe(false)
  })

  // A `srid:0` column holds plain numbers in no coordinate system at all. A
  // GeoJSON of those is as wrong as a GeoJSON of metres, so it is not lon/lat.
  it('refuses a column that declares no coordinate system', () => {
    expect(isLonLatCrs('srid:0')).toBe(false)
  })
})

describe('crsFormatRefusal', () => {
  it('refuses nothing over a lon/lat source', () => {
    for (const id of ['geojson', 'geoparquet', 'gpkg', 'flatgeobuf', 'shapefile', 'csv', 'esrijson']) {
      expect(crsFormatRefusal(id, null)).toBeNull()
      expect(crsFormatRefusal(id, 'OGC:CRS84')).toBeNull()
    }
  })

  // The whole matrix, because the reason is the only thing a reader can act
  // on: "GeoJSON cannot hold this" sends them to another format, and "this
  // writer mislabels it" sends them to the published file.
  it('says which of the three lies each writer would tell', () => {
    const matrix = {
      geojson: REFUSAL_CRS_WGS84,
      csv: REFUSAL_CRS_SILENT,
      esrijson: REFUSAL_CRS_MISLABEL,
      geoparquet: REFUSAL_CRS_MISLABEL,
      gpkg: REFUSAL_CRS_MISLABEL,
      flatgeobuf: REFUSAL_CRS_MISLABEL,
      shapefile: REFUSAL_CRS_MISLABEL,
    }
    for (const [id, reason] of Object.entries(matrix)) {
      expect(crsFormatRefusal(id, 'EPSG:28992')).toBe(reason)
    }
  })

  // A writer this app has never seen is assumed to do what all seven of the
  // ones it has seen do, rather than be offered on the strength of not being
  // in a list.
  it('refuses a format it has never heard of', () => {
    expect(crsFormatRefusal('geobuf', 'EPSG:28992')).toBe(REFUSAL_CRS_MISLABEL)
  })
})

describe('the area a request for a projected file carries', () => {
  // The numbers are the point. 5.4E–5.8E, 52.4N–52.6N is 155837–183061 easting
  // and 490127–512458 northing in RD New: a box the file's own coordinates can
  // be compared against. A lon/lat box of 5.4–5.8 would match nothing in a
  // column whose values run to six figures, and the download would be an empty
  // file reported as a success.
  it('is stated in the data CRS, not in degrees', () => {
    const shaped = projectConditions(extent(FLEVOLAND), RD_NEW)
    expect(shaped.ok).toBe(true)
    expect(shaped.reprojected).toBe('EPSG:28992')

    const area = areaFromConditions(shaped.conditions, { name: 'Flevoland' })
    expect(area.bbox[0]).toBeCloseTo(155837.37, 1)
    expect(area.bbox[1]).toBeCloseTo(490127.16, 1)
    expect(area.bbox[2]).toBeCloseTo(183061.04, 1)
    expect(area.bbox[3]).toBeCloseTo(512457.67, 1)
  })

  // `projectConditions` densifies each edge, because a projection bends a
  // straight lon/lat edge and the four corners alone would cut kilometres off
  // the box the reader drew.
  it('follows the bent edges rather than joining the corners', () => {
    const shaped = projectConditions(extent(FLEVOLAND), RD_NEW)
    const area = areaFromConditions(shaped.conditions, { name: 'Flevoland' })
    expect(area.vertexCount.filter).toBeGreaterThan(4)
    // Well under the simplification ceiling, so the shape the filter uses is
    // the shape that was projected.
    expect(area.filterGeometry).not.toBeNull()
  })

  // An extent chip is a box, and a box needs no exact test — but the
  // reprojected shape is no longer a box in the data's units, so the filter
  // has to say `intersects` or the download would take the box the bent shape
  // sits inside.
  it('asks for the exact test once the box has been bent', () => {
    const shaped = projectConditions(extent(FLEVOLAND), RD_NEW)
    const { filter } = filterFromConditions(shaped.conditions)
    expect(filter.spatial.mode).toBe('intersects')
    expect(filter.area).toEqual({ ref: 'area' })
  })

  it('leaves a lon/lat source alone', () => {
    const shaped = projectConditions(extent(FLEVOLAND), LON_LAT)
    expect(shaped.reprojected).toBeNull()
    const area = areaFromConditions(shaped.conditions, { name: 'Flevoland' })
    expect(area.bbox).toEqual(FLEVOLAND)
  })
})

describe('areaDocumentInCrs', () => {
  // `buildArea` writes `crs: 'EPSG:4326'` as a constant, so a document built
  // over a reprojected shape carries metres under a lon/lat label. The echo is
  // what a reader takes to DuckDB; it has to say which numbers these are.
  it('states the CRS the document\'s coordinates are really in', () => {
    const document = { type: 'Feature', properties: { 'area:crs': 'EPSG:4326' }, geometry: null }
    expect(areaDocumentInCrs(document, 'EPSG:28992').properties['area:crs']).toBe('EPSG:28992')
  })

  it('leaves a lon/lat document and a missing one alone', () => {
    const document = { type: 'Feature', properties: { 'area:crs': 'EPSG:4326' }, geometry: null }
    expect(areaDocumentInCrs(document, null)).toBe(document)
    expect(areaDocumentInCrs(null, 'EPSG:28992')).toBeNull()
  })
})

describe('descriptorInCrs', () => {
  // `deriveTable` in the library tests the declared CRS for truthiness and
  // writes 'OGC:CRS84' whatever it finds, so every descriptor claims lon/lat.
  it('corrects the CRS the library laundered', () => {
    const descriptor = { id: 'panden', table: { geometryColumn: 'geometry', crs: 'OGC:CRS84' } }
    expect(descriptorInCrs(descriptor, 'EPSG:28992').table.crs).toBe('EPSG:28992')
    // The rest of the table is untouched.
    expect(descriptorInCrs(descriptor, 'EPSG:28992').table.geometryColumn).toBe('geometry')
  })

  it('leaves a lon/lat descriptor and a tableless one alone', () => {
    const descriptor = { id: 'places', table: { crs: 'OGC:CRS84' } }
    expect(descriptorInCrs(descriptor, null)).toBe(descriptor)
    expect(descriptorInCrs({ id: 'x' }, 'EPSG:28992')).toEqual({ id: 'x' })
  })
})

describe('stacSourceCrs', () => {
  it('reads the Projection extension\'s own field', () => {
    expect(stacSourceCrs({ 'proj:code': 'EPSG:28992' })).toBe('EPSG:28992')
  })

  it('spells the deprecated numeric field as a code', () => {
    expect(stacSourceCrs({ 'proj:epsg': 28992 })).toBe('EPSG:28992')
  })

  it('reads an item\'s properties, where an item carries the field', () => {
    expect(stacSourceCrs({ type: 'Feature', properties: { 'proj:code': 'EPSG:2237' } })).toBe('EPSG:2237')
  })

  // A collection can publish assets in different projections, so the asset
  // wins over the collection when it says anything at all.
  it('prefers the asset\'s own CRS', () => {
    const entity = { 'proj:code': 'EPSG:4326' }
    expect(stacSourceCrs(entity, { 'proj:code': 'EPSG:28992' })).toBe('EPSG:28992')
  })

  // The copy of the file's own `geo` payload, whose `crs` is PROJJSON.
  it('reads the authority and code out of geoparquet metadata', () => {
    const entity = {
      'geoparquet:metadata': {
        primary_column: 'geom',
        columns: { geom: { crs: { id: { authority: 'EPSG', code: 28992 }, name: 'Amersfoort / RD New' } } },
      },
    }
    expect(stacSourceCrs(entity)).toBe('EPSG:28992')
  })

  // PROJJSON with no `id` is legal and cannot be assumed to be lon/lat, so it
  // normalizes to the UNKNOWN marker -- the same value `normalizeDeclaredCrs`
  // in @cngeo/extract-core produces, so the gate here and the library's own
  // refuse the same sources.
  it('normalizes a PROJJSON with no code and an unrecognized name to UNKNOWN', () => {
    const entity = {
      'geoparquet:metadata': { columns: { geometry: { crs: { name: 'Luxembourg 1930 / Gauss' } } } },
    }
    expect(stacSourceCrs(entity)).toBe(UNKNOWN_CRS)
    expect(isLonLatCrs(stacSourceCrs(entity))).toBe(false)
  })

  it('normalizes a PROJJSON with neither code nor name to UNKNOWN', () => {
    const entity = {
      'geoparquet:metadata': { columns: { geometry: { crs: { type: 'GeographicCRS' } } } },
    }
    expect(stacSourceCrs(entity)).toBe(UNKNOWN_CRS)
  })

  // GeoParquet 1.1: an explicit `null` crs means "no CRS assigned to this
  // column (CRS is undefined or unknown)" -- NOT the absent key, which means
  // CRS84. The two must land on opposite sides of the gate.
  it('normalizes an explicit null crs to UNKNOWN', () => {
    const entity = {
      'geoparquet:metadata': { columns: { geometry: { crs: null } } },
    }
    expect(stacSourceCrs(entity)).toBe(UNKNOWN_CRS)
    expect(crsFormatRefusal('geojson', stacSourceCrs(entity))).toBe(REFUSAL_CRS_WGS84)
  })

  it('takes an absent crs key as lon/lat, the GeoParquet default', () => {
    const entity = {
      'geoparquet:metadata': { columns: { geometry: { encoding: 'WKB' } } },
    }
    expect(stacSourceCrs(entity)).toBeNull()
  })

  // The spec's own shortcut identifiers for CRS84, and its other name.
  it('reads a lon/lat PROJJSON id as lon/lat', () => {
    for (const id of [{ authority: 'EPSG', code: 4326 }, { authority: 'OGC', code: 'CRS84' }]) {
      const entity = { 'geoparquet:metadata': { columns: { geometry: { crs: { id } } } } }
      expect(isLonLatCrs(stacSourceCrs(entity))).toBe(true)
    }
  })

  it('reads the WGS84 PROJJSON names as lon/lat when there is no id', () => {
    for (const name of ['WGS 84', 'WGS 84 (CRS84)']) {
      const entity = { 'geoparquet:metadata': { columns: { geometry: { crs: { name } } } } }
      expect(stacSourceCrs(entity)).toBeNull()
    }
  })

  it('returns null for a collection that declares nothing', () => {
    expect(stacSourceCrs({ id: 'places' })).toBeNull()
    expect(stacSourceCrs(null)).toBeNull()
  })
})
