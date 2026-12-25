import { describe, it, expect, vi } from 'vitest'
import create from 'stac-js'
import { tileDensity } from '../../../src/components/Catalogs.vue'
import { findInheritedThumbnail } from '../../../src/components/panel/ChildTile.vue'

vi.mock('../../../src/components/maps/StacMapLayer.js', () => ({ default: class {} }))

const BASE = 'https://example.com/root'

function catalog(id, childHrefs, url) {
  return create({
    type: 'Catalog', stac_version: '1.1.0', id, description: id,
    links: childHrefs.map(href => ({ rel: 'child', href }))
  }, false, false, url)
}

function collection(id, url, withThumbnail) {
  const data = {
    type: 'Collection', stac_version: '1.1.0', id, description: id, license: 'other',
    extent: { spatial: { bbox: [[0, 0, 1, 1]] }, temporal: { interval: [[null, null]] } },
    links: [],
    assets: withThumbnail ? { thumbnail: { href: './thumb.png', type: 'image/png', roles: ['thumbnail'] } } : {}
  }
  const stac = create(data, false, false)
  stac.setAbsoluteUrl(url)
  return stac
}

describe('tileDensity', () => {
  it('grows the tiles as the children get fewer', () => {
    expect([1, 2, 3, 4, 5, 12, 13].map(tileDensity)).toEqual(['one', 'two', 'few', 'few', 'some', 'some', 'many'])
  })
})

describe('findInheritedThumbnail', () => {
  it('asks for the first child of a catalog before it can look further', () => {
    const root = catalog('a', ['./x/collection.json', './y/collection.json'])
    root.setAbsoluteUrl(`${BASE}/a/catalog.json`)
    const result = findInheritedThumbnail(root, () => null)
    expect(result.thumbnail).toBeNull()
    expect(result.pending).toEqual([`${BASE}/a/x/collection.json`])
  })

  it('takes the thumbnail of the first child', () => {
    const root = catalog('a', ['./x/collection.json', './y/collection.json'])
    root.setAbsoluteUrl(`${BASE}/a/catalog.json`)
    const db = { [`${BASE}/a/x/collection.json`]: collection('x', `${BASE}/a/x/collection.json`, true) }
    const result = findInheritedThumbnail(root, url => db[url] || null)
    expect(result.thumbnail.src).toBe(`${BASE}/a/x/thumb.png`)
  })

  it('does not look at the second child of a level', () => {
    const root = catalog('a', ['./x/collection.json', './y/collection.json'])
    root.setAbsoluteUrl(`${BASE}/a/catalog.json`)
    const getStac = vi.fn(url => ({
      [`${BASE}/a/x/collection.json`]: collection('x', `${BASE}/a/x/collection.json`, false),
      [`${BASE}/a/y/collection.json`]: collection('y', `${BASE}/a/y/collection.json`, true)
    })[url] || null)
    expect(findInheritedThumbnail(root, getStac)).toEqual({ thumbnail: null, pending: [] })
    expect(getStac.mock.calls.map(call => call[0])).toEqual([`${BASE}/a/x/collection.json`])
  })

  it('stops after three levels', () => {
    const urls = ['b', 'b/c', 'b/c/d', 'b/c/d/e'].map(path => `${BASE}/a/${path}/catalog.json`)
    const root = catalog('a', ['./b/catalog.json'])
    root.setAbsoluteUrl(`${BASE}/a/catalog.json`)
    const db = {}
    urls.forEach((url, i) => {
      db[url] = i < 3 ? catalog(`n${i}`, [i < 2 ? `./${['c', 'd'][i]}/catalog.json` : './e/catalog.json'], url) : collection('e', url, true)
      db[url].setAbsoluteUrl?.(url)
    })
    const getStac = vi.fn(url => db[url] || null)
    // The thumbnail is four levels down, one level past the limit.
    expect(findInheritedThumbnail(root, getStac)).toEqual({ thumbnail: null, pending: [] })
    expect(getStac).toHaveBeenCalledTimes(3)
  })

  it('looks one level further down when no child has a thumbnail', () => {
    const root = catalog('a', ['./b/catalog.json'])
    root.setAbsoluteUrl(`${BASE}/a/catalog.json`)
    const middle = catalog('b', ['./c/collection.json'])
    middle.setAbsoluteUrl(`${BASE}/a/b/catalog.json`)
    const db = {
      [`${BASE}/a/b/catalog.json`]: middle,
      [`${BASE}/a/b/c/collection.json`]: collection('c', `${BASE}/a/b/c/collection.json`, true)
    }
    const result = findInheritedThumbnail(root, url => db[url] || null)
    expect(result.thumbnail.src).toBe(`${BASE}/a/b/c/thumb.png`)
  })

  it('gives up without a request when nothing below has a thumbnail', () => {
    const root = catalog('a', ['./x/collection.json'])
    root.setAbsoluteUrl(`${BASE}/a/catalog.json`)
    const db = { [`${BASE}/a/x/collection.json`]: collection('x', `${BASE}/a/x/collection.json`, false) }
    expect(findInheritedThumbnail(root, url => db[url] || null)).toEqual({ thumbnail: null, pending: [] })
  })
})
