import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { ICEBIRD_PATCHES, locationPrefix, patchedResolver } from '../../src/utils/icebirdPatches/index.js'

describe('patchedResolver', () => {
  it('applies the patches in order, innermost first', () => {
    const calls = []
    const patch = name => ({
      name,
      wrap: base => ({ reader: (path) => { calls.push(name); return base.reader(path) } }),
    })
    const base = { reader: vi.fn(() => 'read') }
    const { resolver } = patchedResolver(base, 'https://host/t', [patch('inner'), patch('outer')])
    expect(resolver.reader('a.parquet')).toBe('read')
    expect(calls).toEqual(['outer', 'inner'])
  })

  it('returns the base resolver when the list of patches is empty', () => {
    const base = { reader: vi.fn() }
    expect(patchedResolver(base, 'https://host/t', []).resolver).toBe(base)
  })

  it('maps a path under the location after the caller sets rebase.from', async () => {
    const base = { reader: vi.fn(async () => ({ byteLength: 0, slice: async () => new ArrayBuffer(0) })) }
    const { resolver, rebase } = patchedResolver(base, 'https://host/t')
    rebase.from = 's3://bucket/t'
    await resolver.reader('s3://bucket/t/data/a.parquet')
    expect(base.reader).toHaveBeenCalledWith('https://host/t/data/a.parquet', undefined)
  })

  it('lists the patches that README.md documents', () => {
    // Read the names out of the README's patch table rather than repeating
    // them here, so a patch added or removed without a README update fails.
    // vitest runs from the repository root, and import.meta.url is not a file
    // URL under the happy-dom environment.
    const readme = readFileSync(resolve('src/utils/icebirdPatches/README.md'), 'utf8')
    const documented = [...readme.matchAll(/^\| `([a-z-]+)` \|/gm)].map(m => m[1])
    expect(documented.length).toBeGreaterThan(0)
    expect(ICEBIRD_PATCHES.map(p => p.name)).toEqual(documented)
  })
})

describe('locationPrefix', () => {
  it('returns the location without a trailing slash for a non-http scheme', () => {
    expect(locationPrefix({ location: 's3://bucket/t/' })).toBe('s3://bucket/t')
  })

  it('returns null for an http(s) location or a missing one', () => {
    expect(locationPrefix({ location: 'https://host/t' })).toBeNull()
    expect(locationPrefix({})).toBeNull()
  })
})
