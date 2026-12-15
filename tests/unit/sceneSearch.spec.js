import { describe, it, expect } from 'vitest'
import {
  canSceneSearch,
  collectionDocument,
  overlapFraction,
  resultsOverlap,
  safeThumbnail,
  sceneBbox,
  sceneLayersUseful,
  sceneSearchMirror,
  topSceneId,
  withMirrorRole,
} from '../../src/utils/sceneSearch.js'

// A stac-js-ish asset: the panel reads `getKey`/`hasRole` where they exist and
// the plain fields where they do not, as the mirror rule does.
const asset = (key, { type = 'application/vnd.apache.parquet', roles = [] } = {}) => ({
  key,
  roles,
  type,
  href: `https://example.com/${key}.parquet`,
  getKey: () => key,
  hasRole: role => roles.includes(role),
})

const cogItemAsset = () => ({ type: 'image/tiff; application=geotiff; profile=cloud-optimized' })

const collection = (assets, { item_assets = { visual: cogItemAsset() } } = {}) => ({
  type: 'Collection',
  id: 'c',
  item_assets,
  getAssets: () => assets,
})

describe('scene search gating', () => {
  it('finds the mirror a catalog rolled its own way', () => {
    const mirror = asset('geoparquet-items', { roles: ['metadata', 'stac-items'] })
    const found = sceneSearchMirror(collection([asset('data', { roles: ['data'] }), mirror]))
    expect(found).toBe(mirror)
  })

  it('offers scene search for imagery whose items a mirror lists', () => {
    expect(canSceneSearch(collection([asset('geoparquet-items', { roles: ['collection-mirror'] })]))).toBe(true)
  })

  it('offers nothing for a collection of features', () => {
    const vector = collection([asset('geoparquet-items', { roles: ['collection-mirror'] })], { item_assets: {} })
    expect(canSceneSearch(vector)).toBe(false)
  })

  it('offers nothing for imagery with no mirror to search', () => {
    expect(canSceneSearch(collection([asset('data', { roles: ['data'], type: 'image/png' })]))).toBe(false)
  })

  it('offers nothing on an item page', () => {
    const item = collection([asset('geoparquet-items', { roles: ['collection-mirror'] })])
    expect(canSceneSearch({ ...item, type: 'Feature' })).toBe(false)
  })
})

describe('withMirrorRole', () => {
  // @cngeo/stac 0.5.0 reads an item table off the `collection-mirror` role, and
  // real catalogs role theirs `stac-items`. The browser resolves the mirror its
  // own way and names it the way the reader asks.
  it('adds the role the reader looks for, and changes nothing else', () => {
    const document = {
      id: 'c',
      assets: {
        'geoparquet-items': { href: './items.parquet', roles: ['metadata', 'stac-items'] },
        thumbnail: { href: './thumb.png', roles: ['thumbnail'] },
      },
    }
    const out = withMirrorRole(document, 'geoparquet-items')
    expect(out.assets['geoparquet-items'].roles).toEqual(['metadata', 'stac-items', 'collection-mirror'])
    expect(out.assets['geoparquet-items'].href).toBe('./items.parquet')
    expect(out.assets.thumbnail).toEqual(document.assets.thumbnail)
    // The copy never goes back to the store.
    expect(document.assets['geoparquet-items'].roles).toEqual(['metadata', 'stac-items'])
  })

  it('leaves a document whose mirror already carries the role', () => {
    const document = { assets: { items: { roles: ['collection-mirror'] } } }
    expect(withMirrorRole(document, 'items')).toBe(document)
  })

  it('leaves a document with no such asset', () => {
    const document = { assets: { items: { roles: [] } } }
    expect(withMirrorRole(document, 'absent')).toBe(document)
  })

  it('copies a collection out of the store as plain JSON', () => {
    const stac = { type: 'Collection', id: 'c', toJSON: () => ({ type: 'Collection', id: 'c' }) }
    expect(collectionDocument(stac)).toEqual({ type: 'Collection', id: 'c' })
  })
})

describe('scene thumbnails', () => {
  it('takes an http(s) picture', () => {
    expect(safeThumbnail('https://example.com/a.png')).toBe('https://example.com/a.png')
  })

  it('refuses anything else, because the href ends up in an img element', () => {
    expect(safeThumbnail('javascript:alert(1)')).toBe(null)
    expect(safeThumbnail('data:image/png;base64,AAA')).toBe(null)
    expect(safeThumbnail('')).toBe(null)
    expect(safeThumbnail(null)).toBe(null)
  })
})

describe('sceneBbox', () => {
  it('takes the scene\'s own box', () => {
    expect(sceneBbox({ bbox: [1, 2, 3, 4] })).toEqual([1, 2, 3, 4])
  })

  it('reads a box off the footprint where the scene has none', () => {
    const geometry = { type: 'Polygon', coordinates: [[[1, 2], [3, 2], [3, 5], [1, 5], [1, 2]]] }
    expect(sceneBbox({ geometry })).toEqual([1, 2, 3, 5])
  })

  it('reads every part of a multipolygon', () => {
    const geometry = {
      type: 'MultiPolygon',
      coordinates: [
        [[[1, 2], [2, 2], [2, 3], [1, 2]]],
        [[[5, 0], [6, 0], [6, 1], [5, 0]]],
      ],
    }
    expect(sceneBbox({ geometry })).toEqual([1, 0, 6, 3])
  })

  it('refuses a box that wraps the antimeridian, which is two boxes', () => {
    expect(sceneBbox({ bbox: [170, 0, -170, 10] })).toBe(null)
  })

  it('refuses a scene with no extent at all', () => {
    expect(sceneBbox({})).toBe(null)
    expect(sceneBbox({ bbox: [1, 2, 3] })).toBe(null)
  })
})

describe('overlapFraction', () => {
  it('is zero for boxes that only touch', () => {
    expect(overlapFraction([0, 0, 1, 1], [1, 0, 2, 1])).toBe(0)
  })

  it('is one for a box inside another', () => {
    expect(overlapFraction([0, 0, 10, 10], [1, 1, 2, 2])).toBe(1)
  })

  it('measures against the smaller of the two', () => {
    expect(overlapFraction([0, 0, 2, 1], [1, 0, 5, 1])).toBeCloseTo(0.5)
  })
})

describe('telling scenes from a tiling', () => {
  const scene = (id, bbox) => ({ id, bbox })

  it('reads repeat looks at one place as scenes', () => {
    expect(resultsOverlap([
      scene('a', [0, 0, 1, 1]),
      scene('b', [0.1, 0.1, 1.1, 1.1]),
    ])).toBe(true)
  })

  it('reads a tiling as one picture per place', () => {
    expect(resultsOverlap([
      scene('a', [0, 0, 1, 1]),
      scene('b', [1, 0, 2, 1]),
      scene('c', [0, 1, 1, 2]),
    ])).toBe(false)
  })

  it('reads a sliver of shared edge as a tiling', () => {
    expect(resultsOverlap([
      scene('a', [0, 0, 1, 1]),
      scene('b', [0.95, 0, 1.95, 1]),
    ])).toBe(false)
  })
})

describe('sceneLayersUseful', () => {
  const overlapping = [{ id: 'a', bbox: [0, 0, 1, 1] }, { id: 'b', bbox: [0.1, 0, 1.1, 1] }]
  const tiled = [{ id: 'a', bbox: [0, 0, 1, 1] }, { id: 'b', bbox: [1, 0, 2, 1] }]

  it('always adds a layer where no mosaic draws the pixels', () => {
    expect(sceneLayersUseful({ hasMosaic: false, scenes: tiled })).toBe(true)
  })

  it('adds a layer over a mosaic of overlapping scenes, which hides all but one', () => {
    expect(sceneLayersUseful({ hasMosaic: true, scenes: overlapping })).toBe(true)
  })

  it('adds nothing over a mosaic of a tiling, which is every pixel there is', () => {
    expect(sceneLayersUseful({ hasMosaic: true, scenes: tiled })).toBe(false)
  })

  it('takes the collection\'s own word where it declares one', () => {
    expect(sceneLayersUseful({ hasMosaic: true, overlap: false, scenes: overlapping })).toBe(false)
    expect(sceneLayersUseful({ hasMosaic: true, overlap: true, scenes: tiled })).toBe(true)
  })
})

describe('topSceneId', () => {
  const scenes = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]

  it('takes the result nearest the top of the list, not the one drawn last', () => {
    expect(topSceneId(scenes, ['c', 'b'])).toBe('b')
  })

  it('answers nothing for a point over no result', () => {
    expect(topSceneId(scenes, [])).toBe(null)
    expect(topSceneId(scenes, ['zz'])).toBe(null)
  })
})
