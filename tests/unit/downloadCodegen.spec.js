// The download feature's reproducibility generators: the serialized
// DownloadRequest, and its DuckDB SQL equivalent (@cngeo design doc §2.3
// and §2.9). Ported out of the download-widget branch's combined
// downloadWidget.spec.js -- this file keeps only the generator tests;
// everything about the old widget's Vue components (the map host, the
// bbox-draw and polygon-draw interactions) is dropped, since those are not
// what this file is about.
//
// The requests below are hand-built, which is right for a generator spec --
// each one states a wire shape and asks what SQL it compiles to. It is also
// why they could not catch a dialog that echoed a DIFFERENT shape from the one
// the app builds: that is what downloadDialog.spec.js's "echoes the request the
// app actually builds" covers, through the real filter builders.
//
// Fixtures are trimmed from real Portolan catalogs: geoboundaries-catalog's
// adm0 collection (single GeoParquet, relative hrefs, bbox covering) and
// firms-catalog's hive-partitioned detections collection (no parquet asset
// at all, an s3:// partition glob, one item per year).

import { describe, it, expect } from 'vitest'
import { Collection } from 'stac-js'
import { describeDataset } from '../../src/utils/download/descriptor.js'
import DownloadRequestGenerator from '../../src/codegen/DownloadRequestGenerator.js'
import DuckDbSqlGenerator from '../../src/codegen/DuckDbSqlGenerator.js'

const COLLECTION_URL = 'https://data.example.org/geoboundaries/adm0/collection.json'

function adm0() {
  return new Collection({
    type: 'Collection',
    stac_version: '1.1.0',
    id: 'adm0',
    title: 'CGAZ ADM0 - Country Boundaries',
    description: 'Country boundaries.',
    license: 'CC-BY-4.0',
    extent: { spatial: { bbox: [[-180, -90, 180, 83.6]] }, temporal: { interval: [[null, null]] } },
    providers: [{ name: 'geoBoundaries', roles: ['producer', 'licensor'], url: 'https://www.geoboundaries.org/' }],
    'table:primary_geometry': 'geometry',
    'table:row_count': 218,
    'table:columns': [
      { name: 'shapeName', type: 'string' },
      { name: 'shapeGroup', type: 'string' },
      { name: 'area_km2', type: 'double' },
      { name: 'bbox', type: 'struct' },
      { name: 'geometry', type: 'geometry' }
    ],
    assets: {
      data: { href: './cgaz_adm0.parquet', type: 'application/vnd.apache.parquet', roles: ['data'] },
      pmtiles: { href: './adm0.pmtiles', type: 'application/vnd.pmtiles', roles: ['visual', 'data'] },
      thumbnail: { href: './adm0.thumb.png', type: 'image/png', roles: ['thumbnail'] }
    },
    links: [{ rel: 'self', href: COLLECTION_URL }]
  })
}

function firmsCollection() {
  return new Collection({
    type: 'Collection',
    stac_version: '1.1.0',
    id: 'detections',
    title: 'Active Fire Detections',
    description: 'Fires.',
    license: 'CC0-1.0',
    extent: { spatial: { bbox: [[-180, -90, 180, 90]] }, temporal: { interval: [[null, null]] } },
    'partition:scheme': 'hive',
    'partition:glob': 's3://portolan-mirrors/firms-catalog/detections/year=*/*.parquet',
    'partition:keys': [{ name: 'year', type: 'int32' }],
    'partition:file_count': 28,
    'table:primary_geometry': 'geometry',
    'table:columns': [
      { name: 'geometry', type: 'geometry' },
      { name: 'acq_datetime', type: 'timestamp' },
      { name: 'frp', type: 'double' }
    ],
    assets: {
      pmtiles: { href: './fire-latest.pmtiles', type: 'application/vnd.pmtiles', roles: ['visual', 'data'] }
    },
    links: [{ rel: 'self', href: 'https://data.example.org/firms/detections/collection.json' }]
  })
}

const AREA_DOCUMENT = {
  type: 'Feature',
  bbox: [9.47, 47.04, 9.64, 47.27],
  geometry: { type: 'Polygon', coordinates: [[[9.47, 47.04], [9.64, 47.04], [9.64, 47.27], [9.47, 47.27], [9.47, 47.04]]] },
  properties: {
    'area:name': 'Liechtenstein',
    'area:bboxes': [[9.47, 47.04, 9.64, 47.27]],
    'area:vertex_count': { display: 5, filter: 5 },
    'area:filter_geometry': {
      type: 'Polygon',
      coordinates: [[[9.47, 47.04], [9.64, 47.04], [9.64, 47.27], [9.47, 47.27], [9.47, 47.04]]]
    }
  }
}

function request(overrides = {}) {
  const { descriptor } = describeDataset(adm0())
  return {
    spec: 'cng-request/1.0',
    dataset: descriptor,
    filter: {
      spec: 'cng-filter/1.0',
      area: AREA_DOCUMENT,
      spatial: { mode: 'intersects' },
      where: [{ col: 'area_km2', op: '>=', value: 10 }],
      limit: 100000,
      ...overrides.filter
    },
    output: { spec: 'cng-output/1.0', format: 'geoparquet', filename: 'adm0.parquet' },
    generator: { name: 'portolan-browser/AreaDownload', version: 'test', at: '2026-11-12T00:00:00Z' }
  }
}

describe('DownloadRequestGenerator', () => {
  it('emits the request as JSON that round-trips', () => {
    const generator = new DownloadRequestGenerator()
    const code = generator.generate(request())
    expect(generator.outputFile).toBe('download-request.json')
    expect(generator.highlightLanguage).toBe('json')
    expect(generator.labelKey).toBe('download.code.request')
    expect(JSON.parse(code).spec).toBe('cng-request/1.0')
    expect(JSON.parse(code).dataset.source.url).toMatch(/cgaz_adm0\.parquet$/)
  })

  it('emits nothing when there is no request yet', () => {
    expect(new DownloadRequestGenerator().generate(null)).toBe('')
  })
})

describe('DuckDbSqlGenerator names a coordinate system that is not lon/lat', () => {
  // Nothing in the statement transforms anything, which is exactly what the
  // widget does too — so the inlined area is in the file's own units, and a
  // reader who read those numbers as degrees would conclude the dataset is
  // somewhere else entirely.
  it('says so in the header, and says the area shares it', () => {
    const base = request()
    const sql = new DuckDbSqlGenerator().generate({
      ...base,
      dataset: { ...base.dataset, table: { ...base.dataset.table, crs: 'EPSG:28992' } },
    })
    expect(sql).toContain('-- Coordinates are in EPSG:28992, not lon/lat.')
    expect(sql).toContain('-- The area below is stated in EPSG:28992 as well, so the two compare directly.')
  })

  it('says nothing about an area the request does not carry', () => {
    const base = request()
    const sql = new DuckDbSqlGenerator().generate({
      ...base,
      dataset: { ...base.dataset, table: { ...base.dataset.table, crs: 'EPSG:28992' } },
      filter: { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } },
    })
    expect(sql).toContain('-- Coordinates are in EPSG:28992, not lon/lat.')
    expect(sql).not.toContain('The area below')
  })

  it('stays quiet for a lon/lat table', () => {
    expect(new DuckDbSqlGenerator().generate(request())).not.toContain('not lon/lat')
  })

  // `UNKNOWN` is the app's marker for a source that declares a CRS it does
  // not name, not a system a reader could look up -- so the header says what
  // is actually known instead of naming the marker.
  it('says the source declares no coordinate system, not "in UNKNOWN"', () => {
    const base = request()
    const sql = new DuckDbSqlGenerator().generate({
      ...base,
      dataset: { ...base.dataset, table: { ...base.dataset.table, crs: 'UNKNOWN' } },
    })
    expect(sql).not.toContain('UNKNOWN')
    expect(sql).toContain('-- The source does not declare its coordinate system.')
    expect(sql).toContain('-- The coordinates in this statement are whatever the file holds.')
    expect(sql).toContain('-- The area below is stated in those same coordinates, so the two compare directly.')
  })

  it('skips the area line for an UNKNOWN table when the request has no area', () => {
    const base = request()
    const sql = new DuckDbSqlGenerator().generate({
      ...base,
      dataset: { ...base.dataset, table: { ...base.dataset.table, crs: 'UNKNOWN' } },
      filter: { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } },
    })
    expect(sql).toContain('-- The source does not declare its coordinate system.')
    expect(sql).not.toContain('The area below')
  })
})

describe('DuckDbSqlGenerator', () => {
  it('translates the request into the §2.9 SQL shape', () => {
    const generator = new DuckDbSqlGenerator()
    expect(generator.labelKey).toBe('download.code.sql')
    const sql = generator.generate(request())
    expect(sql).toContain('INSTALL spatial;')
    expect(sql).toContain("read_parquet('https://data.example.org/geoboundaries/adm0/cgaz_adm0.parquet')")
    // Covering prune, then the exact test, then the attribute predicate.
    // Strict inequalities: the reader's own bbox test is strictly open
    // when `includeBboxTouch` is unset, and the SQL must select the same
    // rows (a doubled "<==" shipped here once -- invalid SQL).
    expect(sql).toContain('"bbox"."xmin" < 9.64')
    expect(sql).not.toContain('<==')
    expect(sql).toContain('ST_Intersects(ST_GeomFromWKB("geometry"), ST_GeomFromGeoJSON(')
    expect(sql).toContain('"area_km2" >= 10')
    expect(sql).toContain('LIMIT 100000')
    expect(sql).toContain('(FORMAT PARQUET, COMPRESSION ZSTD)')
    // The geometry column is projected through ST_GeomFromWKB, and the
    // declared columns become an explicit SELECT list.
    expect(sql).toContain('"shapeName"')
    expect(sql).not.toContain('SELECT *')
  })

  it('emits closed bbox comparisons only when the filter includes touch', () => {
    const touching = request()
    touching.filter.spatial = { ...touching.filter.spatial, includeBboxTouch: true }
    const sql = new DuckDbSqlGenerator().generate(touching)
    expect(sql).toContain('"bbox"."xmin" <= 9.64')
    expect(sql).not.toContain('<==')
  })

  it('keeps the covering column out of the SELECT list, as the engine does', () => {
    // resolveOutputColumns drops the covering column unless
    // columns.includeBbox asks for it; the snippet must match.
    const sql = new DuckDbSqlGenerator().generate(request())
    const select = sql.slice(sql.indexOf('SELECT'), sql.indexOf('FROM'))
    expect(select).not.toContain('"bbox"')
    expect(select).toContain('"shapeName"')
  })

  it('selects * EXCLUDE when no columns are declared, never a duplicate geometry', () => {
    const bare = request()
    delete bare.dataset.table.columns
    const sql = new DuckDbSqlGenerator().generate(bare)
    expect(sql).toContain('* EXCLUDE ("geometry", "bbox")')
    // Exactly one output column named "geometry": the decoded one.
    const select = sql.slice(sql.indexOf('SELECT'), sql.indexOf('FROM'))
    expect(select.match(/AS "geometry"/g)).toHaveLength(1)
  })

  it('names the right GDAL driver per format, and owns up where GDAL has none', () => {
    const forFormat = format => {
      const req = request()
      req.output = { spec: 'cng-output/1.0', format, filename: `adm0.${format}` }
      return new DuckDbSqlGenerator().generate(req)
    }
    expect(forFormat('gpkg')).toContain("DRIVER 'GPKG'")
    expect(forFormat('shapefile')).toContain("DRIVER 'ESRI Shapefile'")
    expect(forFormat('flatgeobuf')).toContain("DRIVER 'FlatGeobuf'")
    expect(forFormat('csv')).toContain("GEOMETRY=AS_WKT")
    const esri = forFormat('esrijson')
    expect(esri).toContain("DRIVER 'GeoJSON'")
    expect(esri).toContain('cannot write Esri JSON')
  })

  it('reads a parquet-set source as a file list, not a placeholder', () => {
    const req = request()
    req.dataset = {
      ...req.dataset,
      source: {
        kind: 'parquet-set',
        parts: [{ url: 'https://d.example/a.parquet' }, { url: 'https://d.example/b.parquet' }]
      }
    }
    const sql = new DuckDbSqlGenerator().generate(req)
    expect(sql).toContain("read_parquet(['https://d.example/a.parquet', 'https://d.example/b.parquet'])")
    expect(sql).not.toContain("read_parquet('?')")
  })

  it('stands the exact test in for the bbox prune when a bbox-mode dataset declares no covering', () => {
    const req = request()
    req.dataset = { ...req.dataset, table: { ...req.dataset.table, bbox: { kind: 'none' } } }
    req.filter.spatial = { mode: 'bbox' }
    const sql = new DuckDbSqlGenerator().generate(req)
    expect(sql).toContain('ST_Intersects')
    expect(sql).toContain('stands in for the bbox prune')
  })

  it('refuses to fake SQL row filtering for the raw passthrough', () => {
    const req = request()
    req.output = { spec: 'cng-output/1.0', format: 'parquet-raw', filename: 'adm0.parquet' }
    const sql = new DuckDbSqlGenerator().generate(req)
    expect(sql).toContain('byte for byte')
    expect(sql).not.toContain('COPY')
    expect(sql).not.toContain('WHERE')
    // It still shows how to open the original file.
    expect(sql).toContain("read_parquet('https://data.example.org/geoboundaries/adm0/cgaz_adm0.parquet')")
  })

  it('uses the filter geometry, not the display geometry', () => {
    const marker = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]
    const doc = {
      ...AREA_DOCUMENT,
      geometry: { type: 'Polygon', coordinates: [[[9, 47], [9.1, 47], [9.1, 47.1], [9, 47.1], [9, 47]]] },
      properties: { ...AREA_DOCUMENT.properties, 'area:filter_geometry': { type: 'Polygon', coordinates: [marker] } }
    }
    const sql = new DuckDbSqlGenerator().generate(request({ filter: { area: doc } }))
    expect(sql).toContain(JSON.stringify({ type: 'Polygon', coordinates: [marker] }))
  })

  it('bbox mode emits no geometry test', () => {
    const sql = new DuckDbSqlGenerator().generate(request({ filter: { spatial: { mode: 'bbox' } } }))
    expect(sql).toContain('"bbox"."xmin"')
    expect(sql).not.toContain('ST_Intersects')
  })

  it('clip mode cuts the geometry in the projection', () => {
    const sql = new DuckDbSqlGenerator().generate(request({ filter: { spatial: { mode: 'clip' } } }))
    expect(sql).toContain('ST_Intersection(ST_GeomFromWKB("geometry")')
  })

  it('escapes string literals rather than concatenating them raw', () => {
    const sql = new DuckDbSqlGenerator().generate(request({
      filter: { where: [{ col: 'shapeName', op: '=', value: "Côte d'Ivoire" }] }
    }))
    expect(sql).toContain('"shapeName" = \'Côte d\'\'Ivoire\'')
  })

  it('falls back to the bbox test when the geometry is too large to inline', () => {
    // Past ~5,000 vertices the inlined GeoJSON stops being a readable
    // snippet, so the generator drops to the bbox test and says why.
    const ring = []
    for (let i = 0; i < 6000; i += 1) {
      ring.push([9 + i / 1000000, 47 + i / 1000000])
    }
    ring.push(ring[0])
    const doc = {
      ...AREA_DOCUMENT,
      properties: {
        ...AREA_DOCUMENT.properties,
        'area:filter_geometry': { type: 'Polygon', coordinates: [ring] },
        'area:vertex_count': { display: 6001, filter: 6001 }
      }
    }
    const sql = new DuckDbSqlGenerator().generate(request({ filter: { area: doc } }))
    expect(sql).not.toContain('ST_GeomFromGeoJSON')
    expect(sql).toContain('6001 vertices')
    expect(sql).toContain('download-request.json')
  })

  it('reads a hive partition glob with hive_partitioning', () => {
    const { descriptor } = describeDataset(firmsCollection())
    const req = request()
    const sql = new DuckDbSqlGenerator().generate({
      ...req,
      dataset: { ...descriptor, table: { ...descriptor.table, bbox: { kind: 'none' } } },
      filter: { ...req.filter, partitions: { year: { op: 'in', values: [2020, 2021] } } }
    })
    expect(sql).toContain('hive_partitioning = true')
    expect(sql).toContain('"year" IN (2020, 2021)')
    expect(sql).toContain('declares no bbox covering columns')
  })

  it('emits a time window honouring the interval closure', () => {
    const req = request()
    const sql = new DuckDbSqlGenerator().generate({
      ...req,
      filter: { ...req.filter, time: { column: 'acq_datetime', start: '2020-01-01', end: '2021-01-01', closed: '[)' } }
    })
    expect(sql).toContain('"acq_datetime" >= \'2020-01-01\'')
    expect(sql).toContain('"acq_datetime" < \'2021-01-01\'')
  })
})
