import { describe, it, expect } from 'vitest'
import { groupAssets, groupOf, primaryDataAsset, versionTime } from '../../../src/utils/assetGroups.js'
import { useDataSnippets } from '../../../src/utils/useData.js'

const asset = (key, props) => ({ key, ...props })

// The assets of the phl-housing-demo Land Use collection.
const landUse = [
  asset('land_use', { href: 'https://x/land_use.parquet', type: 'application/vnd.apache.parquet', roles: ['data'] }),
  asset('land_use-tiles', { href: 'https://x/land_use.pmtiles', type: 'application/vnd.pmtiles', roles: ['visual'] }),
  asset('styles/default', { href: 'https://x/styles/default.json', type: 'application/vnd.mapbox.style+json', roles: ['style', 'default'] }),
  asset('documentation', { href: 'https://x/README.md', type: 'text/markdown', roles: ['documentation'] }),
  asset('version-2026-08-26', { href: 'https://x/v1.parquet', type: 'application/vnd.apache.parquet', roles: ['archive'], datetime: '2026-08-26T12:27:17Z' }),
  asset('version-2026-05-01', { href: 'https://x/v0.parquet', type: 'application/vnd.apache.parquet', roles: ['archive'], datetime: '2026-05-01T00:00:00Z' }),
  asset('version-undated', { href: 'https://x/vx.parquet', roles: ['archive'] }),
  asset('misc', { href: 'https://x/misc.bin', type: 'application/octet-stream' })
]

describe('groupAssets', () => {
  it('sorts each asset into one group, in a fixed order', () => {
    const groups = groupAssets(landUse)
    expect(groups.map(g => g.key)).toEqual(['data', 'tiles', 'docs', 'styles', 'archive', 'other'])
    expect(groups[0].assets.map(a => a.key)).toEqual(['land_use'])
    expect(groups.flatMap(g => g.assets)).toHaveLength(landUse.length)
  })

  it('lists earlier versions newest first, undated last', () => {
    const archive = groupAssets(landUse).find(g => g.key === 'archive')
    expect(archive.assets.map(a => a.key)).toEqual(['version-2026-08-26', 'version-2026-05-01', 'version-undated'])
  })

  it('leaves out empty groups', () => {
    expect(groupAssets([landUse[0]]).map(g => g.key)).toEqual(['data'])
    expect(groupAssets(null)).toEqual([])
  })

  it('reads a readme by its file name and a COG as data', () => {
    expect(groupOf({ href: 'https://x/AGENTS.md' })).toBe('docs')
    expect(groupOf({ href: 'https://x/README.md' })).toBe('docs')
    expect(groupOf({ href: 'https://x/readme' })).toBe('docs')
    expect(groupOf({ href: 'https://x/a.tif', type: 'image/tiff; application=geotiff; profile=cloud-optimized' })).toBe('data')
  })

  it('keeps a declared data asset in the data group whatever it is served as', () => {
    // A catalog that serves its data as text or PDF still declared it data.
    // Filing it under Documentation would also drop it from "Use this data".
    expect(groupOf({ href: 'https://x/a.txt', type: 'text/plain', roles: ['data'] })).toBe('data')
    expect(groupOf({ href: 'https://x/a.html', type: 'text/html', roles: ['data'] })).toBe('data')
    expect(groupOf({ href: 'https://x/a.csv', type: 'text/plain', roles: ['data', 'metadata'] })).toBe('data')
    expect(primaryDataAsset([asset('a', { href: 'https://x/a.txt', type: 'text/plain', roles: ['data'] })]).key).toBe('a')
    // A sidecar that claims no data role still reads as documentation.
    expect(groupOf({ href: 'https://x/a.json', type: 'text/plain', roles: ['metadata'] })).toBe('docs')
  })

  it('reads the version time from the asset fields', () => {
    expect(versionTime({ created: '2026-01-02T00:00:00Z' })).toBe(Date.parse('2026-01-02T00:00:00Z'))
    expect(versionTime({ datetime: 'soon' })).toBeNull()
  })
})

describe('primaryDataAsset', () => {
  it('prefers a Parquet data asset to an archived one', () => {
    expect(primaryDataAsset(landUse).key).toBe('land_use')
  })

  it('returns null without a data asset', () => {
    expect(primaryDataAsset([landUse[2]])).toBeNull()
  })
})

describe('useDataSnippets', () => {
  it('gives the URL, DuckDB and geopandas for GeoParquet', () => {
    const stac = { 'geoparquet:geometry_type': 'MultiPolygon' }
    const snippets = useDataSnippets(landUse[0], stac)
    expect(snippets.map(s => s.id)).toEqual(['url', 'duckdb', 'python'])
    expect(snippets[0].code).toBe('https://x/land_use.parquet')
    expect(snippets[1].code).toBe("INSTALL spatial;\nLOAD spatial;\nSELECT * FROM read_parquet('https://x/land_use.parquet') LIMIT 10;")
    expect(snippets[2].code).toContain('gpd.read_parquet("https://x/land_use.parquet")')
  })

  it('gives pandas and no spatial extension for plain Parquet', () => {
    const snippets = useDataSnippets(landUse[0], {})
    expect(snippets[1].code).not.toContain('spatial')
    expect(snippets[2].code).toContain('pd.read_parquet')
  })

  it('escapes a quote in the address', () => {
    const snippets = useDataSnippets({ href: "https://x/it's.parquet", type: 'application/vnd.apache.parquet' })
    expect(snippets[1].code).toContain("read_parquet('https://x/it''s.parquet')")
  })

  it('gives rasterio for a COG and xarray for Zarr', () => {
    const cog = useDataSnippets({ href: 'https://x/a.tif', type: 'image/tiff; application=geotiff; profile=cloud-optimized' })
    expect(cog.map(s => s.id)).toEqual(['url', 'python'])
    expect(cog[1].code).toContain('rasterio.open')
    const zarr = useDataSnippets({ href: 'https://x/a.zarr', type: 'application/vnd.zarr; version=3' })
    expect(zarr[1].code).toContain('xr.open_zarr')
  })

  it('gives only the URL for other formats, and nothing without an address', () => {
    expect(useDataSnippets({ href: 'https://x/a.csv', type: 'text/csv' }).map(s => s.id)).toEqual(['url'])
    expect(useDataSnippets({})).toEqual([])
    expect(useDataSnippets(null)).toEqual([])
  })

  it('leaves out the URL snippet for an address a terminal cannot take as one line', () => {
    const newline = useDataSnippets({ href: 'https://x/a.parquet\nrm -rf ~', type: 'application/vnd.apache.parquet' })
    expect(newline.map(s => s.id)).toEqual(['duckdb', 'python'])
    const space = useDataSnippets({ href: 'https://x/a b.csv', type: 'text/csv' })
    expect(space.map(s => s.id)).toEqual([])
    expect(useDataSnippets({ href: 'javascript:alert(1)', type: 'text/csv' })).toEqual([])
  })
})
