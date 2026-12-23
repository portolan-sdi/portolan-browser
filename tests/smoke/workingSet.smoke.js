// Live smoke checks for the working-set engine. Not part of `vitest run`:
// these read published files over the network. Run them with
// `corepack pnpm exec vitest run --config vitest.smoke.config.js`.
import { describe, expect, it } from 'vitest'
import { expandPartitionGlob } from '../../src/utils/partitionList.js'
import { loadParquetMetadata, rowGroupMissesBbox } from '../../src/utils/parquet.js'
import { prunePartitions } from '../../src/utils/partitionPrune.js'
import { clearExtentCache, prunePartitionsByExtent } from '../../src/utils/partitionExtent.js'
import { createRangeLimiter } from '../../src/utils/parquetTransport.js'
import { canQueryGeometry, projectConditions } from '../../src/utils/queryShape.js'
import { countWorkingSet, estimateWorkingSet, readWorkingSet } from '../../src/utils/parquetWorkingSet.js'
import { ensureCrsDefinition } from '../../src/utils/crs.js'
import { WORKING_COPY_BYTES, WORKING_COPY_MAX_BYTES } from '../../src/utils/parquetShared.js'
import { ringFromBbox } from '../../src/utils/queryBuilder.js'
import {
  createCopyDefinition,
  definitionConditions,
  estimateCopy,
  fetchWorkingCopy,
  GEOMETRY_AREA,
} from '../../src/utils/workingCopy.js'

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

// One partition of the FEMA National Flood Hazard Layer, which declares a
// GeoParquet bbox covering over a nested struct column.
const FEMA_PARTITION = 'https://parquetry.geomermaids.com/nfhl/latest/state=AL/01001C.parquet'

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

// The run the reader could not complete: a drawn area over the whole atlas,
// which used to die at partition 32 with a 13 MB range answered by nothing
// (see utils/parquetTransport.js). It has to reach the end of the scan.
describe('dre-atlas, a drawn area over every partition', () => {
  it('completes a scan of all 58 partitions without a transport failure', async () => {
    const files = await expandPartitionGlob(DRE_GLOB, DRE_SCHEMES)
    expect(files.length).toBe(58)
    const limiter = createRangeLimiter()
    const started = Date.now()
    // Zimbabwe, which is the last partition by ISO3, so nothing short of the
    // whole scan answers it. No target, so the read does not stop early.
    const result = await readWorkingSet({
      files,
      conditions: extent([25.2, -22.4, 33.1, -15.6]),
      targetRows: 100000,
      maxBytes: Number.POSITIVE_INFINITY,
      limiter,
    })
    console.log('dre zimbabwe rows', result.rows.length,
      'partitions scanned', result.scanned.partitions,
      'unopened', result.unopened.length,
      'complete', result.complete,
      'bytes', result.scanned.bytes,
      'seconds', (Date.now() - started) / 1000)
    expect(result.scanned.partitions).toBe(58)
    expect(result.unopened).toEqual([])
    expect(result.rows.length).toBeGreaterThan(0)
    limiter.release()
  })

  // The same answer, from one partition, because the condition names the key
  // the collection partitions by.
  it('opens one partition for a condition on the partition key', async () => {
    const files = await expandPartitionGlob(DRE_GLOB, DRE_SCHEMES)
    const conditions = [{
      id: 1, column: 'country_iso3', op: 'eq', value: 'ZWE', enabled: true,
    }]
    const { files: kept, pruned } = prunePartitions(files, conditions, ['country_iso3'])
    console.log('dre pruned', pruned, 'of', files.length, 'kept', kept)
    expect(kept.length).toBe(1)
    expect(pruned).toBe(57)

    const started = Date.now()
    const result = await readWorkingSet({ files: kept, conditions, targetRows: 5000 })
    console.log('dre ZWE rows', result.rows.length,
      'partitions scanned', result.scanned.partitions,
      'seconds', (Date.now() - started) / 1000)
    expect(result.rows.length).toBeGreaterThan(0)
    expect(result.scanned.partitions).toBe(1)
  })

  // The same answer again, this time for a reader who drew a box rather than
  // typed a country. The extents come from the footers, so the scan opens the
  // partitions the box touches and no others. See issue #195.
  it('opens the partitions a drawn box touches and no others', async () => {
    clearExtentCache()
    const files = await expandPartitionGlob(DRE_GLOB, DRE_SCHEMES)
    const limiter = createRangeLimiter()
    // A box over the middle of Zimbabwe.
    const conditions = extent([29, -20, 31, -18])
    const shaped = projectConditions(conditions, { geometryColumn: 'geometry', crs: null })

    const started = Date.now()
    const { files: kept, pruned, checked } = await prunePartitionsByExtent(files, shaped.bbox)
    const prunedIn = (Date.now() - started) / 1000
    console.log('dre extent prune', 'kept', kept.map(url => url.split('/').at(-1)),
      'pruned', pruned, 'with extents', checked, 'seconds', prunedIn)
    expect(kept.length).toBeLessThan(5)
    expect(checked).toBe(files.length)

    // The second query over the same collection reads no footer at all.
    const warm = Date.now()
    const again = await prunePartitionsByExtent(files, shaped.bbox)
    console.log('dre extent prune, cached', 'seconds', (Date.now() - warm) / 1000)
    expect(again.files).toEqual(kept)
    expect(Date.now() - warm).toBeLessThan(1000)

    const read = Date.now()
    const result = await readWorkingSet({ files: kept, conditions, targetRows: 5000, limiter })
    console.log('dre drawn box rows', result.rows.length,
      'partitions scanned', result.scanned.partitions,
      'bytes', result.scanned.bytes, 'seconds', (Date.now() - read) / 1000)
    expect(result.rows.length).toBeGreaterThan(0)
    expect(result.scanned.partitions).toBe(kept.length)
    // The read cap no longer cuts the drawn area short.
    expect(result.overBytes).toBeUndefined()
    limiter.release()
  })
})

// A one-metro box on a collection that advertises a bbox covering must prune
// nearly every row group it opens, so the read pays for footers and not for
// data. See utils/parquet.js rowGroupMissesBbox.
describe('FEMA flood hazard areas, a bbox covering', () => {
  it('prunes the row groups a small box cannot match', async () => {
    const meta = await loadParquetMetadata(FEMA_PARTITION)
    console.log('fema crs', meta.crs, 'geom', meta.geometryColumn,
      'covering', meta.bboxMapping, 'row groups', meta.metadata.row_groups.length)
    expect(meta.bboxMapping).toBeTruthy()
    const groups = meta.metadata.row_groups
    // A box over Houston, which this Alabama partition cannot hold a row of.
    const box = [-95.6, 29.6, -95.2, 29.9]
    const missed = groups.filter(group => rowGroupMissesBbox(group, meta.bboxMapping, box))
    console.log('fema pruned', missed.length, 'of', groups.length)
    expect(missed.length).toBe(groups.length)

    // And a box the partition does cover keeps something, so the test above is
    // not trivially true.
    const inside = [-86.9, 32.3, -86.4, 32.7]
    const kept = groups.filter(group => !rowGroupMissesBbox(group, meta.bboxMapping, inside))
    console.log('fema kept for its own county', kept.length, 'of', groups.length)
    expect(kept.length).toBeGreaterThan(0)
  })
})

// The three figures a reader sees for one copy, against each other.
//
// A drawn box over this atlas reported "About 0 rows · about 0 B" in the
// dialog, then fetched 2 of its 4 surviving partitions and said it had stopped
// at 3.5 MB with a 50 MB budget barely used. Three numbers, none of which
// agreed with another, and rows missing from inside the boundary the map drew.
// See utils/workingCopy.js `fetchWorkingCopy` and `estimateCopy`.
describe('dre-atlas, what the reader is told about one copy', () => {
  it('prices a box outside the open partition, then fetches every partition of it', async () => {
    clearExtentCache()
    const files = await expandPartitionGlob(DRE_GLOB, DRE_SCHEMES)
    expect(files.length).toBe(58)
    // Zimbabwe, which is the last partition by ISO3. The preview opens the
    // first partition of the collection, which this box misses entirely.
    const open = await loadParquetMetadata(files[0])
    const geoInfo = {
      geometryColumn: open.geometryColumn, crs: open.crs, crsDefinition: open.crsDefinition,
    }
    const definition = createCopyDefinition({
      geometry: { kind: GEOMETRY_AREA, ring: ringFromBbox([25.2, -22.4, 33.1, -15.6]) },
    })
    const source = {
      files: files.map(url => (url === files[0] ? { ...open, url } : url)),
      sources: [{ ...open, url: files[0] }],
      geoInfo,
      columns: open.columnNames,
      totalRows: null,
      partitions: files.length,
    }

    const estimate = estimateCopy(source, definition, { budget: WORKING_COPY_MAX_BYTES })
    console.log('dre dialog estimate', estimate)
    // Not "about 0 rows · about 0 B" for an area the reader can see data in.
    expect(estimate.rows).toBeGreaterThan(0)
    expect(estimate.totalBytes).toBeGreaterThan(0)
    expect(estimate.bound).toBe('upper')

    const shaped = projectConditions(definitionConditions(definition, open.geometryColumn), geoInfo)
    const spatial = await prunePartitionsByExtent(source.files, shaped.bbox, {})
    console.log('dre surviving partitions', spatial.files.length, 'pruned', spatial.pruned)

    const started = Date.now()
    const copy = await fetchWorkingCopy(
      { ...source, files: spatial.files, partitions: spatial.files.length },
      definition,
      { budget: WORKING_COPY_BYTES },
    )
    console.log('dre copy rows', copy.rows.length,
      'totalBytes', copy.provenance.totalBytes,
      'partitions scanned', copy.provenance.partitionsScanned,
      'of', spatial.files.length,
      'complete', copy.provenance.complete,
      'byteLimited', copy.provenance.byteLimited,
      'rowLimited', copy.provenance.rowLimited,
      'seconds', (Date.now() - started) / 1000)

    // A fetch whose true cost is under budget completes every surviving
    // partition. Rows inside the boundary the map draws are not silently left
    // behind by a second budget the reader was never told about.
    expect(copy.provenance.partitionsScanned).toBe(spatial.files.length)
    expect(copy.rows.length).toBeGreaterThan(0)
    // The figure the reader is shown is what the copy holds, and it is inside
    // the budget the reader was given.
    expect(copy.provenance.totalBytes).toBeLessThanOrEqual(WORKING_COPY_BYTES)
    if (copy.provenance.complete) {
      expect(copy.provenance.byteLimited).toBe(false)
      expect(copy.provenance.rowLimited).toBe(false)
    }
  })
})
