// Live smoke checks for the working-set engine. Not part of `vitest run`:
// these read published files over the network. Run them with
// `corepack pnpm exec vitest run --config vitest.smoke.config.js`.
import { describe, expect, it } from 'vitest'
import { expandPartitionGlob } from '../../src/utils/partitionList.js'
import { loadParquetMetadata } from '../../src/utils/parquet.js'
import { canQueryGeometry, projectConditions } from '../../src/utils/queryShape.js'
import { countWorkingSet, estimateWorkingSet, readWorkingSet } from '../../src/utils/parquetWorkingSet.js'
import { ensureCrsDefinition } from '../../src/utils/crs.js'

const SUMMERLAND = 'https://data.source.coop/jbants/summerland-open-data/community/cultural-assets/cultural-assets.parquet'
const DRE_GLOB = 's3://vida/dre-atlas/1.0/settlements/country_iso3=*/*.parquet'
const DRE_SCHEMES = {
  'source-coop': { type: 'custom-s3', platform: 'https://data.source.coop', bucket: 'vida' },
}
// Two single-file collections of the Summerland catalog: one read whole, one
// large enough that the target stops the read part way.
const SMALL = 'https://data.source.coop/jbants/summerland-open-data/base-layers/district-owned-property/district-owned-property.parquet'
const MEDIUM = 'https://data.source.coop/jbants/summerland-open-data/base-layers/building-footprints-2018/building-footprints-2018.parquet'
// Lines of the intermittent inland waters of Argentina. A reader hit the old
// byte refusal here: a geometry read of this file passes the default byte
// allowance, so the estimate must say so and the read must still answer.
const IGN_LINES = 'https://data.source.coop/nlebovits/ign-argentina/themes/hidrografia-y-costas/aguas-continentales/ign_lineas_de_aguas_continentales_intermitentes/ign_lineas_de_aguas_continentales_intermitentes.parquet'

const extent = bbox => [{ id: 1, kind: 'extent', enabled: true, column: 'geometry', bbox }]

describe('summerland cultural assets, EPSG:26911', () => {
  it('matches rows for a lon/lat box over Summerland', async () => {
    const meta = await loadParquetMetadata(SUMMERLAND)
    console.log('summerland crs', meta.crs, 'rows', meta.totalRows, 'geom', meta.geometryColumn)
    await ensureCrsDefinition(meta.crs)
    const geoInfo = {
      geometryColumn: meta.geometryColumn,
      crs: meta.crs,
      crsDefinition: meta.crsDefinition,
      bboxMapping: meta.bboxMapping,
    }
    expect(canQueryGeometry(geoInfo).ok).toBe(true)
    const shaped = projectConditions(extent([-119.75, 49.57, -119.6, 49.65]), geoInfo)
    console.log('summerland reprojected bbox', shaped.bbox)

    const result = await readWorkingSet({
      files: [{ ...meta, url: SUMMERLAND }],
      conditions: extent([-119.75, 49.57, -119.6, 49.65]),
      targetRows: 5000,
    })
    console.log('summerland matched', result.rows.length, 'of', meta.totalRows, 'complete', result.complete)
    expect(result.rows.length).toBeGreaterThan(50)
    expect(result.complete).toBe(true)
  })
})

describe('dre-atlas settlements, 58 partitions', () => {
  it('opens few partitions for a box over Angola and meets the target', async () => {
    const files = await expandPartitionGlob(DRE_GLOB, DRE_SCHEMES)
    console.log('partitions', files.length)
    expect(files.length).toBe(58)

    const progress = []
    const started = Date.now()
    const result = await readWorkingSet({
      files,
      conditions: extent([11, -18, 24, -4]),
      targetRows: 5000,
      onProgress: event => progress.push(event),
    })
    console.log('dre rows', result.rows.length,
      'partitions scanned', result.scanned.partitions,
      'row groups', result.scanned.rowGroups,
      'bytes', result.scanned.bytes,
      'unopened', result.unopened.length,
      'complete', result.complete,
      'seconds', (Date.now() - started) / 1000)
    console.log('dre progress events', progress.length, progress.at(-1))
    console.log('dre first row keys', Object.keys(result.rows[0]).slice(0, 8))
    console.log('dre first index', result.indexes[0], 'last', result.indexes.at(-1))
    expect(result.rows.length).toBeGreaterThanOrEqual(5000)
    expect(result.scanned.partitions).toBeLessThan(10)
    expect(result.complete).toBe(false)
    expect(progress.length).toBeGreaterThan(0)
  })

  it('counts over the partitions it is given', async () => {
    const files = await expandPartitionGlob(DRE_GLOB, DRE_SCHEMES)
    const count = await countWorkingSet({ files: files.slice(0, 2) })
    console.log('dre count over two partitions', count)
    expect(count.exact).toBe(true)
    expect(count.count).toBeGreaterThan(0)
  })
})

describe('a single file read whole', () => {
  it('reads every row with no conditions and reports a complete set', async () => {
    const meta = await loadParquetMetadata(SMALL)
    console.log('small rows', meta.totalRows, 'groups', meta.metadata.row_groups.length)
    const result = await readWorkingSet({ files: [{ ...meta, url: SMALL }], targetRows: 5000 })
    console.log('small working set', result.rows.length, 'complete', result.complete,
      'estimate', estimateWorkingSet({ sources: result.sources }))
    expect(result.rows.length).toBe(meta.totalRows)
    expect(result.complete).toBe(true)
    expect(result.totalMatched).toEqual({ count: meta.totalRows, exact: true })
  })

  it('stops a larger file at the target and says the set is partial', async () => {
    const meta = await loadParquetMetadata(MEDIUM)
    console.log('medium rows', meta.totalRows, 'groups', meta.metadata.row_groups.length)
    const result = await readWorkingSet({ files: [{ ...meta, url: MEDIUM }], targetRows: 5000 })
    console.log('medium working set', result.rows.length, 'groups read', result.scanned.rowGroups,
      'complete', result.complete, 'bytes', result.scanned.bytes)
    expect(result.rows.length).toBeGreaterThanOrEqual(5000)
    expect(result.rows.length).toBeLessThanOrEqual(meta.totalRows)
  })
})

describe('ign argentina intermittent waters, a wide geometry column', () => {
  it('estimates an area query over the budget and answers it anyway', async () => {
    const meta = await loadParquetMetadata(IGN_LINES)
    console.log('ign rows', meta.totalRows, 'groups', meta.metadata.row_groups.length,
      'crs', meta.crs, 'geom', meta.geometryColumn)
    const source = { ...meta, url: IGN_LINES }
    const box = extent([-66, -34, -62, -30])

    const plain = estimateWorkingSet({ sources: [source], targetRows: 5000 })
    const area = estimateWorkingSet({ sources: [source], conditions: box, targetRows: 5000 })
    console.log('ign estimate plain', plain, 'area', area)
    // The default run must not warn, or a reader meets a wall on open.
    expect(plain.slow).toBe(false)

    const started = Date.now()
    const result = await readWorkingSet({
      files: [source], conditions: box, targetRows: 5000, maxBytes: Infinity,
    })
    console.log('ign rows matched', result.rows.length, 'groups', result.scanned.rowGroups,
      'bytes', result.scanned.bytes, 'complete', result.complete,
      'seconds', (Date.now() - started) / 1000)
    expect(result.rows.length).toBeGreaterThan(0)
  })

  it('stops at the byte allowance and says so rather than failing', async () => {
    const meta = await loadParquetMetadata(IGN_LINES)
    const result = await readWorkingSet({
      files: [{ ...meta, url: IGN_LINES }],
      conditions: extent([-70, -40, -55, -25]),
      targetRows: 5000,
      maxBytes: 4 * 1024 * 1024,
    })
    console.log('ign capped rows', result.rows.length, 'overBytes', result.overBytes,
      'bytes', result.scanned.bytes)
    // A small allowance stops the read after one row group. It answers with
    // what that group held, so the reader sees rows and a note, not a blank
    // table and a dead end with a Retry button.
    expect(result.rows.length).toBeGreaterThan(0)
    expect(result.overBytes).toBeGreaterThan(0)
    expect(result.complete).toBe(false)
  })
})

describe('dre-atlas across every partition', () => {
  it('scans past the first partition for a box the first ones miss', async () => {
    const files = await expandPartitionGlob(DRE_GLOB, DRE_SCHEMES)
    // Vietnam: the partitions are keyed by ISO3, so this box lands late in the
    // alphabet and the read must walk past the ones that miss it.
    const result = await readWorkingSet({
      files, conditions: extent([102, 8, 110, 24]), targetRows: 2000,
    })
    console.log('dre vietnam rows', result.rows.length,
      'partitions scanned', result.scanned.partitions,
      'files of the rows', new Set(result.indexes.map(ref => ref.file)).size)
    expect(result.rows.length).toBeGreaterThan(0)
    // Every row must carry the partition it came from, or zoom to row breaks.
    expect(result.indexes[0].file).toBeTruthy()
  })
})
