import { describe, it, expect } from 'vitest'
import {
  icebergMetadataUrl,
  isIcebergAsset,
  isLoadableIcebergAsset,
  MAX_ICEBERG_MAP_ROWS,
  MAX_ICEBERG_PREVIEW_ROWS,
  splitMetadataUrl,
} from '../../src/utils/icebergShared.js'
import { MAX_MAP_FEATURES, MAX_QUERY_ROWS, QUERY_TARGET_ROWS } from '../../src/utils/parquetShared.js'
import { isMapRenderableAsset } from '../../src/utils/mapAssets.js'

const HREF = 'https://example.com/wh/tbl/metadata/v1.metadata.json'
const asset = (props = {}) => ({ href: HREF, type: 'application/vnd.apache.iceberg+json', ...props })

describe('isIcebergAsset', () => {
  it('matches the extension media type, including parameters', () => {
    expect(isIcebergAsset(asset())).toBe(true)
    expect(isIcebergAsset(asset({ type: 'application/vnd.apache.iceberg+json; charset=utf-8' }))).toBe(true)
  })

  it('matches an untyped asset whose href is a metadata.json', () => {
    expect(isIcebergAsset({ href: HREF })).toBe(true)
    expect(isIcebergAsset({ href: 'https://example.com/00001-abc.metadata.json.gz' })).toBe(true)
  })

  it('does not match other JSON or parquet assets', () => {
    expect(isIcebergAsset({ href: 'https://example.com/collection.json', type: 'application/json' })).toBe(false)
    expect(isIcebergAsset({ href: 'https://example.com/a.parquet' })).toBe(false)
    expect(isIcebergAsset(null)).toBe(false)
  })
})

describe('isLoadableIcebergAsset', () => {
  it('refuses a URL that the loader cannot address', () => {
    expect(isLoadableIcebergAsset(asset({ href: 'https://example.com/v1.metadata.json' }))).toBe(false)
    expect(isLoadableIcebergAsset(asset({ href: `${HREF}?sig=abc` }))).toBe(false)
    expect(isLoadableIcebergAsset(asset({ href: 'https://proxy.example.com/read?file=x' }))).toBe(false)
  })

  it('accepts a static catalog and one that does not say', () => {
    expect(isLoadableIcebergAsset(asset())).toBe(true)
    expect(isLoadableIcebergAsset(asset({ 'iceberg:catalog_type': 'static' }))).toBe(true)
  })

  it('accepts a table in any kind of catalog, because the browser reads the files and not the catalog', () => {
    for (const type of ['static', 'rest', 'glue', 'hive', 'sql', 'dynamodb']) {
      expect(isLoadableIcebergAsset(asset({ 'iceberg:catalog_type': type }))).toBe(true)
    }
  })

  it('does not depend on the catalog type the parent declares', () => {
    const fromParent = asset({ getMetadata: name => (name === 'iceberg:catalog_type' ? 'rest' : undefined) })
    expect(isLoadableIcebergAsset(fromParent)).toBe(true)
  })

  it('refuses an asset whose metadata file a browser cannot fetch', () => {
    const private_ = asset({ href: 's3://bucket/tbl/metadata/v1.metadata.json' })
    expect(isLoadableIcebergAsset(private_)).toBe(false)
    expect(isLoadableIcebergAsset(asset({
      href: 's3://bucket/tbl/metadata/v1.metadata.json',
      alternate: { https: { href: HREF } },
    }))).toBe(true)
  })

  it('refuses a wildcard href', () => {
    expect(isLoadableIcebergAsset(asset({ href: 'https://example.com/wh/*/metadata/v1.metadata.json' }))).toBe(false)
  })

  it('is part of what the map can render', () => {
    expect(isMapRenderableAsset(asset())).toBe(true)
    expect(isMapRenderableAsset(asset({ 'iceberg:catalog_type': 'rest' }))).toBe(true)
    expect(isMapRenderableAsset(asset({ href: 's3://bucket/tbl/metadata/v1.metadata.json' }))).toBe(false)
  })
})

describe('icebergMetadataUrl', () => {
  it('uses the asset href', () => {
    expect(icebergMetadataUrl(asset())).toBe(HREF)
  })

  it('falls back to an https alternate for a non-browser href', () => {
    const s3 = asset({
      href: 's3://bucket/tbl/metadata/v1.metadata.json',
      alternate: { https: { href: HREF } },
    })
    expect(icebergMetadataUrl(s3)).toBe(HREF)
  })

  it('falls back to an absolute iceberg:metadata_location', () => {
    const only = asset({ href: 's3://bucket/tbl/metadata/v1.metadata.json', 'iceberg:metadata_location': HREF })
    expect(icebergMetadataUrl(only)).toBe(HREF)
  })

  it('returns null when nothing is fetchable from a browser', () => {
    const relative = asset({ href: 's3://bucket/x.metadata.json', 'iceberg:metadata_location': './metadata/v1.metadata.json' })
    expect(icebergMetadataUrl(relative)).toBe(null)
  })
})

describe('splitMetadataUrl', () => {
  it('splits a metadata.json URL into the table root and the file name', () => {
    expect(splitMetadataUrl(HREF)).toEqual({
      tableUrl: 'https://example.com/wh/tbl',
      metadataFileName: 'v1.metadata.json',
    })
  })

  it('keeps a compressed metadata file name', () => {
    expect(splitMetadataUrl('https://x/t/metadata/00002-abc.metadata.json.gz')).toEqual({
      tableUrl: 'https://x/t',
      metadataFileName: '00002-abc.metadata.json.gz',
    })
  })

  it('returns null for a layout icebird cannot address', () => {
    expect(splitMetadataUrl('https://x/t/v1.metadata.json')).toBe(null)
    expect(splitMetadataUrl('https://x/t/metadata/v1.metadata.json?sig=1')).toBe(null)
    expect(splitMetadataUrl('https://x/t/metadata/readme.txt')).toBe(null)
  })
})

// "Fetch all" grows an Iceberg working set to MAX_QUERY_ROWS. A map ceiling at
// the working-set target would then draw a fraction of the rows the table
// lists, while the toolbar claimed it drew the set.
describe('the Iceberg row ceilings', () => {
  it('starts a run at the working-set target', () => {
    expect(MAX_ICEBERG_PREVIEW_ROWS).toBe(QUERY_TARGET_ROWS)
  })

  it('lets the map draw the whole fetched set', () => {
    expect(MAX_ICEBERG_MAP_ROWS).toBe(MAX_QUERY_ROWS)
    expect(MAX_ICEBERG_MAP_ROWS).toBeGreaterThan(MAX_ICEBERG_PREVIEW_ROWS)
  })

  // The map draws the set, never a prefix of it. A feature cap of the map's own
  // would put the table and the map in two states again.
  it('does not bound the map by the feature cap of a whole-file draw', () => {
    expect(MAX_ICEBERG_MAP_ROWS).toBeGreaterThan(MAX_MAP_FEATURES)
  })
})
