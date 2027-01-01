import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  lookupUrl,
  tilejsonUrl,
  loadLookup,
  resetLookupCache,
  resolveTileset,
  loadVectorTilejson,
  tilejsonLayerNames,
  shardUrl,
  shardPrefix,
  markTileServerUnusable,
  isTileServerUnusable,
  rasterTilejsonUrl,
  resolveRasterTilesets,
  resolveRasterTileset,
  rasterPreset,
  rasterTilejsonFields,
  loadRasterTilejson,
  rasterSourceSpec,
} from '../../src/utils/tileServer.js';

const BASE = 'https://tiles.portolan-sdi.org';

// A minimal stand-in for a fetch Response: just enough for the module's
// `res.ok` / `res.json()` usage.
function okJson(body) {
  return { ok: true, json: () => Promise.resolve(body) };
}

function notOk() {
  return { ok: false, status: 404 };
}

describe('tileServer', () => {
  beforeEach(() => {
    resetLookupCache();
  });

  describe('lookupUrl / tilejsonUrl', () => {
    it('builds the lookup document URL', () => {
      expect(lookupUrl(BASE)).toBe(`${BASE}/lookup.json`);
    });

    it('builds the TileJSON URL for a tileset id', () => {
      expect(tilejsonUrl(BASE, 'tileset-1')).toBe(`${BASE}/vector/tileset-1/tilejson.json`);
    });

    it('tolerates a base URL with a trailing slash', () => {
      expect(lookupUrl(`${BASE}/`)).toBe(`${BASE}/lookup.json`);
      expect(tilejsonUrl(`${BASE}/`, 'tileset-1')).toBe(`${BASE}/vector/tileset-1/tilejson.json`);
    });
  });

  describe('loadLookup', () => {
    it('fetches once and shares one promise across concurrent callers', async () => {
      const fetchStub = vi.fn(() => Promise.resolve(okJson({ by_href: {} })));

      const results = await Promise.all(
        Array.from({ length: 5 }, () => loadLookup(BASE, fetchStub))
      );

      expect(fetchStub).toHaveBeenCalledTimes(1);
      for (const result of results) {
        expect(result).toEqual({});
      }
    });

    it('resolves to null and stays cached when the response is not ok', async () => {
      const fetchStub = vi.fn(() => Promise.resolve(notOk()));

      expect(await loadLookup(BASE, fetchStub)).toBeNull();
      expect(await loadLookup(BASE, fetchStub)).toBeNull();

      expect(fetchStub).toHaveBeenCalledTimes(1);
    });

    it('resolves to null and stays cached when fetch throws', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const fetchStub = vi.fn(() => Promise.reject(new Error('network down')));

      expect(await loadLookup(BASE, fetchStub)).toBeNull();
      expect(await loadLookup(BASE, fetchStub)).toBeNull();

      expect(fetchStub).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });
  });

  describe('resetLookupCache', () => {
    it('clears the cache so the next call re-fetches', async () => {
      const fetchStub = vi.fn(() => Promise.resolve(okJson({ by_href: {} })));

      await loadLookup(BASE, fetchStub);
      resetLookupCache();
      await loadLookup(BASE, fetchStub);

      expect(fetchStub).toHaveBeenCalledTimes(2);
    });
  });

  describe('resolveTileset', () => {
    const HREF = 'https://example.com/data.pmtiles';

    it('returns the first id on a hit', async () => {
      const fetchStub = vi.fn(() => Promise.resolve(okJson({
        by_href: { [HREF]: ['tileset-1', 'tileset-2'] },
      })));

      expect(await resolveTileset(BASE, HREF, fetchStub)).toBe('tileset-1');
    });

    it('returns null on a miss', async () => {
      const fetchStub = vi.fn(() => Promise.resolve(okJson({ by_href: {} })));

      expect(await resolveTileset(BASE, HREF, fetchStub)).toBeNull();
    });

    it('returns null for a falsy baseUrl', async () => {
      const fetchStub = vi.fn();

      expect(await resolveTileset('', HREF, fetchStub)).toBeNull();
      expect(await resolveTileset(null, HREF, fetchStub)).toBeNull();
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('returns null for a falsy href', async () => {
      const fetchStub = vi.fn();

      expect(await resolveTileset(BASE, '', fetchStub)).toBeNull();
      expect(await resolveTileset(BASE, null, fetchStub)).toBeNull();
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it('returns null when by_href is missing from the lookup document', async () => {
      const fetchStub = vi.fn(() => Promise.resolve(okJson({})));

      expect(await resolveTileset(BASE, HREF, fetchStub)).toBeNull();
    });

    it('returns null when by_href is not an object', async () => {
      const fetchStub = vi.fn(() => Promise.resolve(okJson({ by_href: 'nope' })));

      expect(await resolveTileset(BASE, HREF, fetchStub)).toBeNull();
    });
  });

  describe('loadVectorTilejson', () => {
    const URL = `${BASE}/vector/tileset-1/tilejson.json`;

    it('returns the document when vector_layers and tiles are both present', async () => {
      const doc = { vector_layers: [{ id: 'fields' }], tiles: [`${BASE}/t/{z}/{x}/{y}.mvt`] };
      const fetchStub = vi.fn(() => Promise.resolve(okJson(doc)));

      expect(await loadVectorTilejson(URL, fetchStub)).toEqual(doc);
    });

    // The caller inlines the templates into the MapLibre source, so a
    // document that names layers but no tiles is unusable.
    it('returns null when the document has no tiles array', async () => {
      const doc = { vector_layers: [{ id: 'fields' }] };
      const fetchStub = vi.fn(() => Promise.resolve(okJson(doc)));

      expect(await loadVectorTilejson(URL, fetchStub)).toBeNull();
    });

    it('returns null for a non-ok response', async () => {
      const fetchStub = vi.fn(() => Promise.resolve(notOk()));

      expect(await loadVectorTilejson(URL, fetchStub)).toBeNull();
    });

    it('returns null when fetch throws', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const fetchStub = vi.fn(() => Promise.reject(new Error('network down')));

      expect(await loadVectorTilejson(URL, fetchStub)).toBeNull();
      warn.mockRestore();
    });

    it('returns null for a document with no vector_layers', async () => {
      const fetchStub = vi.fn(() => Promise.resolve(okJson({ tiles: ['https://x/{z}/{x}/{y}.pbf'] })));

      expect(await loadVectorTilejson(URL, fetchStub)).toBeNull();
    });

    it('returns null for an empty vector_layers array (the raster guard)', async () => {
      const fetchStub = vi.fn(() => Promise.resolve(okJson({ vector_layers: [] })));

      expect(await loadVectorTilejson(URL, fetchStub)).toBeNull();
    });
  });

  describe('tilejsonLayerNames', () => {
    it('extracts ids from vector_layers', () => {
      const doc = { vector_layers: [{ id: 'fields' }, { id: 'roads' }] };

      expect(tilejsonLayerNames(doc)).toEqual(['fields', 'roads']);
    });

    it('drops entries without a usable string id', () => {
      const doc = {
        vector_layers: [
          { id: 'fields' },
          { id: '' },
          { id: 42 },
          { notId: 'roads' },
          null,
        ],
      };

      expect(tilejsonLayerNames(doc)).toEqual(['fields']);
    });

    it('returns an empty array for a doc with no vector_layers', () => {
      expect(tilejsonLayerNames({})).toEqual([]);
      expect(tilejsonLayerNames(null)).toEqual([]);
    });
  });
  describe('sharded href index', () => {
    const HREF = 'https://example.com/a.pmtiles';
    // Verified against an independent SHA-256 of the same bytes.
    const PREFIX = '5e';

    it('builds a shard url from a 2 hex character prefix', () => {
      expect(shardUrl(BASE, '0f')).toBe(`${BASE}/lookup/0f.json`);
      expect(shardUrl(`${BASE}/`, 'ff')).toBe(`${BASE}/lookup/ff.json`);
    });

    it('hashes the href to its shard prefix', async () => {
      expect(await shardPrefix(HREF)).toBe(PREFIX);
      expect(await shardPrefix('https://example.com/b.pmtiles')).toBe('98');
    });

    it('reads the shard, not the whole lookup document', async () => {
      const fetchImpl = vi.fn(url => {
        if (url === shardUrl(BASE, PREFIX)) {
          return okJson({ by_href: { [HREF]: ['cat/a'] } });
        }
        return notOk();
      });
      expect(await resolveTileset(BASE, HREF, fetchImpl)).toBe('cat/a');
      const asked = fetchImpl.mock.calls.map(c => c[0]);
      expect(asked).toContain(shardUrl(BASE, PREFIX));
      expect(asked).not.toContain(lookupUrl(BASE));
    });

    it('treats the shard as authoritative for its own prefix', async () => {
      // The shard loads and does not list the href. The service does not hold
      // the archive, so the whole document must not be read as a second try.
      const fetchImpl = vi.fn(url => {
        if (url === shardUrl(BASE, PREFIX)) {
          return okJson({ by_href: {} });
        }
        return okJson({ by_href: { [HREF]: ['cat/a'] } });
      });
      expect(await resolveTileset(BASE, HREF, fetchImpl)).toBeNull();
      expect(fetchImpl.mock.calls.map(c => c[0])).not.toContain(lookupUrl(BASE));
    });

    it('falls back to the whole document when the shard does not load', async () => {
      const fetchImpl = vi.fn(url => {
        if (url === shardUrl(BASE, PREFIX)) {
          return notOk();
        }
        return okJson({ by_href: { [HREF]: ['cat/a'] } });
      });
      expect(await resolveTileset(BASE, HREF, fetchImpl)).toBe('cat/a');
      expect(fetchImpl.mock.calls.map(c => c[0])).toContain(lookupUrl(BASE));
    });

    it('fetches one shard once for several assets', async () => {
      const fetchImpl = vi.fn(() => okJson({ by_href: { [HREF]: ['cat/a'] } }));
      await Promise.all([
        resolveTileset(BASE, HREF, fetchImpl),
        resolveTileset(BASE, HREF, fetchImpl),
      ]);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });

  // The raster branch of the same documents: `by_raster_href` maps a COG,
  // Zarr or item-mirror URL to typed records, and each record's presets
  // address a static TileJSON under /raster. See tiles.portolan-sdi.org#47.
  describe('raster lookup', () => {
    // A COG href and its shard prefix, from the same SHA-256 the vector
    // branch uses — the two indexes share one document per shard.
    const COG = 'https://example.com/a.pmtiles';
    const PREFIX = '5e';
    const cogRecord = {
      id: 'cat/col/overview',
      kind: 'cog',
      asset_key: 'image',
      presets: ['natural', 'nir'],
    };

    it('builds the TileJSON URL for a tileset and a preset', () => {
      expect(rasterTilejsonUrl(BASE, 'cat/col/overview', 'natural'))
        .toBe(`${BASE}/raster/cat/col/overview/natural/tilejson.json`);
      expect(rasterTilejsonUrl(`${BASE}/`, 'x', 'y')).toBe(`${BASE}/raster/x/y/tilejson.json`);
    });

    it('reads the raster index out of the shard', async () => {
      const fetchImpl = vi.fn(url => {
        if (url === shardUrl(BASE, PREFIX)) {
          return okJson({ by_href: {}, by_raster_href: { [COG]: [cogRecord] } });
        }
        return notOk();
      });

      expect(await resolveRasterTilesets(BASE, COG, fetchImpl)).toEqual([{
        id: 'cat/col/overview',
        kind: 'cog',
        assetKey: 'image',
        presets: ['natural', 'nir'],
      }]);
      expect(fetchImpl.mock.calls.map(c => c[0])).not.toContain(lookupUrl(BASE));
    });

    // One shard carries both indexes, so a page with a PMTiles archive and a
    // COG of the same prefix must not fetch it twice.
    it('shares one document read with the vector branch', async () => {
      const fetchImpl = vi.fn(() => okJson({
        by_href: { [COG]: ['tileset-1'] },
        by_raster_href: { [COG]: [cogRecord] },
      }));

      const [tileset, rasters] = await Promise.all([
        resolveTileset(BASE, COG, fetchImpl),
        resolveRasterTilesets(BASE, COG, fetchImpl),
      ]);

      expect(tileset).toBe('tileset-1');
      expect(rasters).toHaveLength(1);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    // A service that predates the raster branch answers its shard without a
    // `by_raster_href` map. Reading the whole index then would cost a large
    // download to learn the same nothing, so the loaded shard is the answer.
    it('does not read the whole index when the shard carries no raster map', async () => {
      const fetchImpl = vi.fn(url => {
        if (url === shardUrl(BASE, PREFIX)) {
          return okJson({ by_href: { [COG]: ['tileset-1'] } });
        }
        return okJson({ by_raster_href: { [COG]: [cogRecord] } });
      });

      expect(await resolveRasterTilesets(BASE, COG, fetchImpl)).toEqual([]);
      expect(fetchImpl.mock.calls.map(c => c[0])).not.toContain(lookupUrl(BASE));
    });

    it('falls back to the whole index when the shard does not load', async () => {
      const fetchImpl = vi.fn(url => {
        if (url === shardUrl(BASE, PREFIX)) {
          return notOk();
        }
        return okJson({ by_raster_href: { [COG]: [cogRecord] } });
      });

      expect(await resolveRasterTilesets(BASE, COG, fetchImpl)).toHaveLength(1);
      expect(fetchImpl.mock.calls.map(c => c[0])).toContain(lookupUrl(BASE));
    });

    it('returns nothing for a miss, a falsy argument, or a malformed index', async () => {
      const fetchImpl = vi.fn(() => okJson({ by_raster_href: {} }));
      expect(await resolveRasterTilesets(BASE, COG, fetchImpl)).toEqual([]);
      expect(await resolveRasterTilesets('', COG, fetchImpl)).toEqual([]);
      expect(await resolveRasterTilesets(BASE, '', fetchImpl)).toEqual([]);

      resetLookupCache();
      const notAMap = vi.fn(() => okJson({ by_raster_href: 'nope' }));
      expect(await resolveRasterTilesets(BASE, COG, notAMap)).toEqual([]);
    });

    it('drops a record this client cannot request', async () => {
      const fetchImpl = vi.fn(() => okJson({
        by_raster_href: {
          [COG]: [
            { id: 'no-presets', kind: 'cog', presets: [] },
            { id: 'no-kind', presets: ['natural'] },
            { id: 'future-kind', kind: 'pointcloud', presets: ['natural'] },
            { kind: 'cog', presets: ['natural'] },
            null,
            cogRecord,
          ],
        },
      }));

      expect(await resolveRasterTilesets(BASE, COG, fetchImpl))
        .toEqual([{ id: 'cat/col/overview', kind: 'cog', assetKey: 'image', presets: ['natural', 'nir'] }]);
    });

    // A mosaic renders the collection the asset belongs to; a `cog` record
    // renders this asset's own pixels. The exact one wins where both exist.
    it('prefers a single-dataset record to a mosaic', async () => {
      const mosaic = { id: 'cat/col/mosaic', kind: 'cog-mosaic', presets: ['natural'] };
      const fetchImpl = vi.fn(() => okJson({ by_raster_href: { [COG]: [mosaic, cogRecord] } }));

      expect((await resolveRasterTileset(BASE, COG, fetchImpl)).id).toBe('cat/col/overview');
    });

    it('takes the mosaic when it is the only record', async () => {
      const mosaic = { id: 'cat/col/mosaic', kind: 'cog-mosaic', presets: ['natural'] };
      const fetchImpl = vi.fn(() => okJson({ by_raster_href: { [COG]: [mosaic] } }));

      expect(await resolveRasterTileset(BASE, COG, fetchImpl)).toEqual({
        id: 'cat/col/mosaic', kind: 'cog-mosaic', assetKey: null, presets: ['natural'],
      });
    });

    it('resolves to null for a source the service does not render', async () => {
      const fetchImpl = vi.fn(() => okJson({ by_raster_href: {} }));
      expect(await resolveRasterTileset(BASE, COG, fetchImpl)).toBeNull();
    });

    describe('rasterPreset', () => {
      const record = { id: 'x', kind: 'cog', presets: ['natural', 'nir'] };

      it('takes the first preset by default', () => {
        expect(rasterPreset(record)).toBe('natural');
      });

      it('takes a preferred preset the record offers', () => {
        expect(rasterPreset(record, 'nir')).toBe('nir');
      });

      it('ignores a preferred preset the record does not offer', () => {
        expect(rasterPreset(record, 'swir')).toBe('natural');
      });

      it('returns null without presets', () => {
        expect(rasterPreset(null)).toBeNull();
        expect(rasterPreset({ id: 'x', presets: [] })).toBeNull();
      });
    });
  });

  describe('raster TileJSON', () => {
    const URL = `${BASE}/raster/cat/col/overview/natural/tilejson.json`;
    const doc = {
      tilejson: '3.0.0',
      tiles: [`${BASE}/raster/cat/col/overview/natural/{z}/{x}/{y}.png`],
      minzoom: 8,
      maxzoom: 16,
      bounds: [-91, 38, -89, 39],
      attribution: 'USDA NAIP',
      tileSize: 256,
      'portolan:source': 'https://example.com/overview.tif',
    };

    it('returns the fields a MapLibre raster source needs', async () => {
      const fetchStub = vi.fn(() => Promise.resolve(okJson(doc)));

      expect(await loadRasterTilejson(URL, fetchStub)).toEqual({
        tiles: doc.tiles,
        tileSize: 256,
        minzoom: 8,
        maxzoom: 16,
        bounds: [-91, 38, -89, 39],
        attribution: 'USDA NAIP',
        source: 'https://example.com/overview.tif',
      });
    });

    // MapLibre's own default is 512, and the service bakes 256, so the
    // fallback has to be stated rather than left out.
    it('defaults the tile size to 256', () => {
      expect(rasterTilejsonFields({ tiles: doc.tiles }).tileSize).toBe(256);
    });

    it('leaves out a zoom range, bounds or attribution the document omits', () => {
      expect(rasterTilejsonFields({ tiles: doc.tiles })).toEqual({ tiles: doc.tiles, tileSize: 256 });
    });

    it('leaves out bounds that are not four numbers', () => {
      expect(rasterTilejsonFields({ tiles: doc.tiles, bounds: [-91, 38, -89] }).bounds).toBeUndefined();
      expect(rasterTilejsonFields({ tiles: doc.tiles, bounds: ['a', 'b', 'c', 'd'] }).bounds).toBeUndefined();
    });

    // MapLibre clamps a raster source's bounds into the WGS84 range and then
    // asks every tile whether it falls inside. Metre bounds clamp to an empty
    // box, so the map requests no tile at all and draws nothing, with no
    // error anywhere. Observed on the AGEA Zarr mosaic, whose TileJSON
    // carries its bounds in EPSG:3857.
    it('converts bounds the service published in Web Mercator metres', () => {
      const fields = rasterTilejsonFields({
        tiles: doc.tiles,
        bounds: [732113.8597653955, 4227273.410113395, 2072513.5879580292, 5959030.723179791],
      });

      // The collection's own bbox is [6.62, 35.49, 18.54, 47.09].
      expect(fields.bounds[0]).toBeCloseTo(6.5767, 3);
      expect(fields.bounds[1]).toBeCloseTo(35.4651, 3);
      expect(fields.bounds[2]).toBeCloseTo(18.6177, 3);
      expect(fields.bounds[3]).toBeCloseTo(47.1038, 3);
    });

    it('leaves out bounds it cannot read as degrees or as metres', () => {
      // Past the Web Mercator extent, so neither reading holds.
      expect(rasterTilejsonFields({
        tiles: doc.tiles,
        bounds: [-1e9, -1e9, 1e9, 1e9],
      }).bounds).toBeUndefined();
      // Degrees in range, and the box is empty.
      expect(rasterTilejsonFields({
        tiles: doc.tiles,
        bounds: [-89, 39, -91, 38],
      }).bounds).toBeUndefined();
      expect(rasterTilejsonFields({
        tiles: doc.tiles,
        bounds: [Number.NaN, 38, -89, 39],
      }).bounds).toBeUndefined();
    });

    it('refuses a document with no tile templates', () => {
      expect(rasterTilejsonFields({ minzoom: 0 })).toBeNull();
      expect(rasterTilejsonFields({ tiles: [] })).toBeNull();
      expect(rasterTilejsonFields(null)).toBeNull();
    });

    // The two routes must not be able to feed each other's source. The vector
    // guard refuses a raster document; this is the other half of that pair.
    it('refuses a vector document', () => {
      expect(rasterTilejsonFields({
        vector_layers: [{ id: 'fields' }],
        tiles: [`${BASE}/vector/t/{z}/{x}/{y}.mvt`],
      })).toBeNull();
    });

    it('returns null for a non-ok response', async () => {
      expect(await loadRasterTilejson(URL, vi.fn(() => Promise.resolve(notOk())))).toBeNull();
    });

    it('returns null when fetch throws', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const fetchStub = vi.fn(() => Promise.reject(new Error('network down')));

      expect(await loadRasterTilejson(URL, fetchStub)).toBeNull();
      warn.mockRestore();
    });

    describe('rasterSourceSpec', () => {
      it('builds a raster source and drops this module\'s own bookkeeping', () => {
        expect(rasterSourceSpec(rasterTilejsonFields(doc))).toEqual({
          type: 'raster',
          tiles: doc.tiles,
          tileSize: 256,
          minzoom: 8,
          maxzoom: 16,
          bounds: [-91, 38, -89, 39],
          attribution: 'USDA NAIP',
        });
      });

      it('returns null without tiles', () => {
        expect(rasterSourceSpec(null)).toBeNull();
        expect(rasterSourceSpec({ tiles: [] })).toBeNull();
      });
    });
  });

  describe('archives the service cannot serve', () => {
    const HREF = 'https://example.com/a.pmtiles';

    it('reports nothing for an archive marked unusable', async () => {
      const fetchImpl = vi.fn(() => okJson({ by_href: { [HREF]: ['cat/a'] } }));
      expect(await resolveTileset(BASE, HREF, fetchImpl)).toBe('cat/a');

      markTileServerUnusable(HREF);
      expect(isTileServerUnusable(HREF)).toBe(true);
      expect(await resolveTileset(BASE, HREF, fetchImpl)).toBeNull();
    });

    it('leaves other archives alone', async () => {
      const other = 'https://example.com/b.pmtiles';
      const fetchImpl = vi.fn(() => okJson({ by_href: { [other]: ['cat/b'] } }));
      markTileServerUnusable(HREF);
      expect(await resolveTileset(BASE, other, fetchImpl)).toBe('cat/b');
    });

    it('clears the marks on reset', () => {
      markTileServerUnusable(HREF);
      resetLookupCache();
      expect(isTileServerUnusable(HREF)).toBe(false);
    });
  });
});
