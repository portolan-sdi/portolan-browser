import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  lookupUrl,
  tilejsonUrl,
  loadLookup,
  resetLookupCache,
  resolveTileset,
  loadVectorTilejson,
  tilejsonLayerNames,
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
});
