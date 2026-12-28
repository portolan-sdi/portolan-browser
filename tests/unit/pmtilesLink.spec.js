import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('pmtiles', () => {
  class PMTiles {
    constructor(url) { this.url = url; this.source = { getKey: () => url } }
    async getHeader() { return { tileType: 1 } }
    async getMetadata() { return { vector_layers: [{ id: 'features' }] } }
  }
  class SharedPromiseCache {}
  class Protocol {
    constructor() { this.tile = () => {} }
    add() {}
  }
  return { PMTiles, SharedPromiseCache, Protocol }
})

import { Collection } from 'stac-js'
import StacMapLayer from '../../src/components/maps/StacMapLayer.js'
import { pmtilesLinks, renderableSources } from '../../src/utils/mapAssets.js'
import { resetLookupCache } from '../../src/utils/tileServer.js'
import linkOnlyCollection from '../fixtures/templates/collection/pmtiles-link-only.json'

// A Portolan collection MUST register its PMTiles through a collection-level
// `rel: "pmtiles"` link (PORTO-FMT-011) and MAY also publish the archive as an
// asset, which separately means the publisher offers it for download
// (PORTO-FMT-013). A conformant collection can therefore carry the link alone,
// and the map has to render from it.

const COLLECTION_URL = 'https://example.com/collection/collection.json'
const TILES_URL = 'https://example.com/collection/data.pmtiles'
const TILE_SERVER = 'https://tiles.test'

// Built on the committed link-only fixture, which is the shape issue #94
// reports: one `rel: "pmtiles"` link, one GeoParquet asset, no PMTiles asset.
// Every published catalog named in that issue has since had the workaround
// asset added, so the broken state only exists here now.
//
// A real stac-js Collection, not a hand-rolled fake. An earlier draft of this
// test used a fake whose link accessor was a plain `rel` filter; the real one
// (getStacLinksWithRel) keeps only STAC media types and silently dropped every
// PMTiles link, so the fake passed while the browser did not render. Building
// the real object is what makes these tests mean anything.
function collection({
  withPmtilesLink = true,
  withPmtilesAsset = false,
  withParquet = true,
  duplicateLink = false,
  linkTitle = 'Vector tiles',
} = {}) {
  const data = structuredClone(linkOnlyCollection)
  if (!withParquet) {delete data.assets.data}
  if (withPmtilesAsset) {
    data.assets.tiles = {
      href: 'data.pmtiles',
      type: 'application/vnd.pmtiles',
      roles: ['visual'],
      title: 'Vector tiles for download',
    }
  }
  // The fixture's href is relative, as a published collection's is, so these
  // tests also cover resolution against the collection's own URL.
  const link = data.links.find(l => l.rel === 'pmtiles')
  if (!withPmtilesLink) {
    data.links = data.links.filter(l => l.rel !== 'pmtiles')
  } else if (linkTitle === null) {
    delete link.title
  } else {
    link.title = linkTitle
  }
  if (duplicateLink) {
    data.links.push({
      rel: 'pmtiles',
      href: 'data.pmtiles',
      type: 'application/vnd.pmtiles',
      title: 'The same archive, declared twice',
    })
  }
  return new Collection(data, COLLECTION_URL)
}

function createFakeMap() {
  const sources = new Map()
  const layers = new Map()
  return {
    sources,
    layers,
    addSource(id, spec) { sources.set(id, spec) },
    getSource(id) { return sources.get(id) },
    removeSource(id) { sources.delete(id) },
    addLayer(spec) { layers.set(spec.id, spec) },
    getLayer(id) { return layers.get(id) },
    removeLayer(id) { layers.delete(id) },
    getStyle() { return { layers: [...layers.values()] } },
    getLayersOrder() { return [...layers.keys()] },
    moveLayer() {},
    getLayoutProperty(id, name) { return layers.get(id)?.layout?.[name] },
    setLayoutProperty(id, name, value) {
      const layer = layers.get(id)
      layer.layout = { ...layer.layout, [name]: value }
    },
  }
}

// Records whether the GeoParquet direct read ran. Rendering tiles must not
// trigger it: that is the whole point of shipping a tiled derivative.
function injectParquetSpy(layer) {
  const calls = []
  layer._loadParquetDeps = async () => {
    calls.push(true)
    return {
      readParquetAsGeoJSON: async () => ({ exceeded: false, featureCollection: { type: 'FeatureCollection', features: [] }, totalRows: 0 }),
    }
  }
  return calls
}

describe('pmtilesLinks', () => {
  it('returns the PMTiles a collection registers by link', () => {
    expect(pmtilesLinks(collection())).toHaveLength(1)
  })

  it('ignores a collection whose links register no tiles', () => {
    expect(pmtilesLinks(collection({ withPmtilesLink: false }))).toEqual([])
  })

  it('tolerates an object that exposes no links', () => {
    expect(pmtilesLinks({ getAssets: () => [] })).toEqual([])
    expect(pmtilesLinks(null)).toEqual([])
  })
})

describe('renderableSources', () => {
  it('adds a linked archive to the assets', () => {
    const sources = renderableSources(collection())
    expect(sources).toHaveLength(2)
    expect(sources.some(s => s.type === 'application/vnd.pmtiles')).toBe(true)
  })

  it('does not duplicate an archive declared as both a link and an asset', () => {
    // The specification lets the two coexist: the link says "render this", the
    // asset says "and you may download it". One archive, one source.
    const sources = renderableSources(collection({ withPmtilesAsset: true, withParquet: false }))
    expect(sources).toHaveLength(1)
    expect(sources[0].roles).toEqual(['visual'])
  })

  it('leaves a collection with no tile links untouched', () => {
    const sources = renderableSources(collection({ withPmtilesLink: false }))
    expect(sources).toHaveLength(1)
    expect(sources[0].type).toBe('application/vnd.apache.parquet')
  })

  it('yields one source when the same archive is registered by two links', () => {
    const tiles = renderableSources(collection({ duplicateLink: true }))
      .filter(s => s.type === 'application/vnd.pmtiles')
    expect(tiles).toHaveLength(1)
  })

  it('tolerates an object with no assets', () => {
    expect(renderableSources(null)).toEqual([])
    expect(renderableSources({})).toEqual([])
  })
})

describe('autoLoadVisualAssets with a link-registered archive', () => {
  it('renders tiles from the link and skips the GeoParquet read', async () => {
    const map = createFakeMap()
    // No tileServerUrl, so this is the direct-archive fallback path.
    const layer = new StacMapLayer(map)
    const parquetCalls = injectParquetSpy(layer)

    const stac = collection()
    layer.setStac(stac)
    await layer.autoLoadVisualAssets(stac)

    expect(map.sources.has('stac-tile-0')).toBe(true)
    // Resolved against the collection's own URL, not used as the raw href.
    expect(map.sources.get('stac-tile-0').url).toBe(`pmtiles://${TILES_URL}`)
    expect(parquetCalls).toHaveLength(0)
  })

  it('still falls back to GeoParquet when a collection registers no tiles', async () => {
    const map = createFakeMap()
    const layer = new StacMapLayer(map)
    const parquetCalls = injectParquetSpy(layer)

    const stac = collection({ withPmtilesLink: false })
    layer.setStac(stac)
    await layer.autoLoadVisualAssets(stac)

    expect(map.sources.has('stac-tile-0')).toBe(false)
    expect(parquetCalls).toHaveLength(1)
  })

  it('labels a title-less link in the layer picker', async () => {
    // A Link has no getKey() and no getMetadata(), unlike an Asset, so the
    // layer picker's label falls all the way through to its positional name.
    const map = createFakeMap()
    const layer = new StacMapLayer(map)
    injectParquetSpy(layer)

    const stac = collection({ linkTitle: null })
    layer.setStac(stac)
    await layer.autoLoadVisualAssets(stac)

    expect(layer._overlayAssetMeta).toHaveLength(1)
    expect(layer._overlayAssetMeta[0].title).toBe('Tiles 1')
  })

  it('renders one source, titled by the asset, when both declare the archive', async () => {
    // The publisher did both: the link registers the tiles, the asset offers
    // the same file for download. The map draws it once, under the asset's
    // title, because the asset is what carries roles and a title the picker
    // can show.
    const map = createFakeMap()
    const layer = new StacMapLayer(map)
    const parquetCalls = injectParquetSpy(layer)

    const stac = collection({ withPmtilesAsset: true })
    layer.setStac(stac)
    await layer.autoLoadVisualAssets(stac)

    const tileSources = [...map.sources.keys()].filter(id => id.startsWith('stac-tile-'))
    expect(tileSources).toEqual(['stac-tile-0'])
    expect(layer._overlayAssetMeta.map(m => m.title)).toEqual(['Vector tiles for download'])
    expect(parquetCalls).toHaveLength(0)
  })
})

describe('a link-registered archive against the central tile server', () => {
  // Production config sets tileServerUrl, so a linked archive reaches
  // _addTileServerSource before the direct pmtiles:// path. The lookup is by
  // resolved URL, which is the only form the service knows the archive by.
  let fetchMock

  beforeEach(() => {
    resetLookupCache()
    fetchMock = vi.fn(() => Promise.resolve({ ok: false }))
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetLookupCache()
  })

  it('looks the linked archive up by its resolved href and serves its tiles', async () => {
    fetchMock.mockImplementation(url => {
      if (url.includes('/lookup.json')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ by_href: { [TILES_URL]: ['tileset-1'] } }),
        })
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          vector_layers: [{ id: 'features' }],
          'portolan:source': TILES_URL,
          tiles: [`${TILE_SERVER}/vector/tileset-1/{z}/{x}/{y}.mvt`],
          minzoom: 0,
          maxzoom: 14,
        }),
      })
    })

    const map = createFakeMap()
    const layer = new StacMapLayer(map, { tileServerUrl: TILE_SERVER })
    const parquetCalls = injectParquetSpy(layer)

    const stac = collection()
    layer.setStac(stac)
    await layer.autoLoadVisualAssets(stac)

    const source = map.sources.get('stac-tile-0')
    expect(source.type).toBe('vector')
    expect(source.tiles).toEqual([`${TILE_SERVER}/vector/tileset-1/{z}/{x}/{y}.mvt`])
    expect(layer._sourceArchiveHref['stac-tile-0']).toBe(TILES_URL)
    expect(parquetCalls).toHaveLength(0)
  })
})

describe('the query gates on a link-registered archive', () => {
  // Drawing is not the whole fix. Two gates decide whether a query result
  // replaces what the map draws, and both read the collection's sources to
  // name the kind. Reading the assets alone calls a link-only collection a
  // GeoParquet one, which is the wrong answer in both places.
  async function drawnFromLink() {
    const map = createFakeMap()
    const layer = new StacMapLayer(map)
    injectParquetSpy(layer)
    const stac = collection()
    layer.setStac(stac)
    await layer.autoLoadVisualAssets(stac)
    return { map, layer }
  }

  it('redraws the tiles when a GeoParquet query clears', async () => {
    const { layer } = await drawnFromLink()
    // The reader ran a query, so the table drew in place of the tiles.
    layer._renderedKind = 'parquet'
    const redraws = []
    layer._redraw = async () => {redraws.push(true)}

    // The query is gone, so the map owes the reader its tiles again.
    await layer._onQueryChanged(null)

    expect(redraws).toHaveLength(1)
  })

  it('keeps a query off the map when the reader unsets "Show on map"', async () => {
    const { layer } = await drawnFromLink()
    layer._showQueries = false

    // The box only shows for a collection that has tiles, and this one does.
    expect(layer._queriesShown()).toBe(false)
  })
})
