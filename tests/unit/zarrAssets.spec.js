import { describe, expect, it } from 'vitest'
import { dedupeZarrAssets, isReadableZarrAsset, readableZarrAssets } from '../../src/utils/zarrAssets.js'

// The gate and the dedupe the map's layer control and the Zarr drawer share.
// Both were private to StacMapLayer until the drawer needed the same answers;
// these cover the module's own contract, not either caller's use of it.

const asset = (key, href, extra = {}) => ({
  getKey: () => key,
  getAbsoluteUrl: () => href,
  href,
  type: 'application/vnd+zarr',
  ...extra,
})

describe('isReadableZarrAsset', () => {
  it('accepts a Zarr asset on an https href', () => {
    expect(isReadableZarrAsset(asset('z', 'https://example.com/store.zarr'))).toBe(true)
  })

  it('accepts an s3 href that carries an https alternate', () => {
    expect(isReadableZarrAsset(asset('z', 's3://bucket/store.zarr', {
      alternate: { https: { href: 'https://example.com/store.zarr' } },
    }))).toBe(true)
  })

  it('rejects an s3 href with no alternate', () => {
    expect(isReadableZarrAsset(asset('z', 's3://bucket/store.zarr'))).toBe(false)
  })

  it('rejects an asset that is not a Zarr store', () => {
    expect(isReadableZarrAsset(asset('p', 'https://example.com/x.parquet', {
      type: 'application/vnd.apache.parquet',
    }))).toBe(false)
  })
})

describe('dedupeZarrAssets', () => {
  // dynamical.org's pair: one store, listed as `icechunk` (s3 + alternate)
  // and as `icechunk-https`.
  const twins = () => [
    asset('icechunk', 's3://bucket/store.zarr/', {
      alternate: { https: { href: 'https://example.com/store.zarr/' } },
    }),
    asset('icechunk-https', 'https://example.com/store.zarr'),
  ]

  it('keeps one asset per store, and reports the keys it stands for', () => {
    const { assets, aliasKeys } = dedupeZarrAssets(twins())
    expect(assets).toHaveLength(1)
    expect([...aliasKeys.get(assets[0])]).toEqual(['icechunk', 'icechunk-https'])
  })

  it('keeps the twin whose own metadata names the variables', () => {
    const [plain, rich] = twins()
    rich['cube:variables'] = { temperature_2m: { type: 'data', dimensions: ['y', 'x'] } }
    const { assets } = dedupeZarrAssets([plain, rich])
    expect(assets[0].getKey()).toBe('icechunk-https')
  })

  // The containers are the store's security declaration, and they are a fact
  // about the store rather than about one listing of it.
  it('lets the survivor adopt its twin\'s virtual chunk containers', () => {
    const [declaring, plain] = twins()
    const containers = [{ url_prefix: 'https://wn.example.com/chunks/' }]
    declaring['icechunk:virtual_chunk_containers'] = containers
    const { assets } = dedupeZarrAssets([declaring, plain])
    expect(assets[0]['icechunk:virtual_chunk_containers']).toEqual(containers)
  })

  it('leaves two genuinely different stores alone', () => {
    const { assets } = dedupeZarrAssets([
      asset('a', 'https://example.com/one.zarr'),
      asset('b', 'https://example.com/two.zarr'),
    ])
    expect(assets.map(a => a.getKey())).toEqual(['a', 'b'])
  })
})

describe('readableZarrAssets', () => {
  it('drops what cannot be read and folds the rest into one per store', () => {
    const { assets } = readableZarrAssets([
      asset('parquet', 'https://example.com/x.parquet', { type: 'application/vnd.apache.parquet' }),
      asset('unreachable', 's3://bucket/other.zarr'),
      asset('icechunk', 's3://bucket/store.zarr/', {
        alternate: { https: { href: 'https://example.com/store.zarr/' } },
      }),
      asset('icechunk-https', 'https://example.com/store.zarr'),
    ])
    expect(assets.map(a => a.getKey())).toEqual(['icechunk'])
  })

  it('answers empty for no assets at all', () => {
    expect(readableZarrAssets(null).assets).toEqual([])
  })
})
