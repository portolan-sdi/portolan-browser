import { describe, it, expect } from 'vitest';
import { catalogKey, parseRegistryExport, registryGenerated, splitTitle } from '../../src/utils/registry.js';

function child(props = {}) {
  return Object.assign({
    rel: 'child',
    href: 'https://stac.example/catalog.json',
    type: 'application/json',
    title: 'Example Catalog',
    'portolan_registry:id': 'example-catalog',
    'portolan_registry:status': 'valid',
    'portolan_registry:api_type': 'static',
    'portolan_registry:collection_count': 3,
    'portolan_registry:feature_count': 1234567
  }, props);
}

function exportDoc(links) {
  return { type: 'Catalog', id: 'portolan-registry', links };
}

describe('parseRegistryExport', () => {
  it('maps a child link to a catalog entry', () => {
    const [entry] = parseRegistryExport(exportDoc([child()]));
    expect(entry).toEqual({
      id: 'example-catalog',
      title: 'Example Catalog',
      url: 'https://stac.example/catalog.json',
      key: 'https://stac.example',
      isApi: false,
      logo: null,
      collectionCount: 3,
      featureCount: 1234567,
      countsPartial: false,
      totalSizeBytes: null,
      kind: null,
      producers: [],
      processors: [],
      host: null,
      updated: null
    });
  });

  it('reads the kind, the parties, the size and the update time', () => {
    const [entry] = parseRegistryExport(exportDoc([child({
      'portolan_registry:kind': 'official',
      'portolan_registry:producers': [
        { name: ' City of Philadelphia ', url: 'https://www.phila.gov/' },
        { name: '' },
        'not-an-object'
      ],
      'portolan_registry:processors': [{ name: 'Radiant Earth', url: 'javascript:alert(1)' }],
      'portolan_registry:host': { name: 'Source Cooperative', url: 'https://source.coop/' },
      'portolan_registry:total_size_bytes': 84938497,
      'portolan_registry:updated': '2026-11-24T18:37:19Z'
    })]));
    expect(entry.kind).toBe('official');
    expect(entry.producers).toEqual([{ name: 'City of Philadelphia', url: 'https://www.phila.gov/' }]);
    expect(entry.processors).toEqual([{ name: 'Radiant Earth', url: null }]);
    expect(entry.host).toEqual({ name: 'Source Cooperative', url: 'https://source.coop/' });
    expect(entry.totalSizeBytes).toBe(84938497);
    expect(entry.updated).toBe('2026-11-24T18:37:19Z');
  });

  it('drops an unknown kind, a negative size and a date that does not parse', () => {
    const [entry] = parseRegistryExport(exportDoc([child({
      'portolan_registry:kind': 'unofficial',
      'portolan_registry:total_size_bytes': -1,
      'portolan_registry:updated': 'yesterday'
    })]));
    expect(entry.kind).toBeNull();
    expect(entry.totalSizeBytes).toBeNull();
    expect(entry.updated).toBeNull();
  });

  it('ignores the root and self links', () => {
    const entries = parseRegistryExport(exportDoc([
      { rel: 'root', href: 'https://registry.example/catalogs.json' },
      { rel: 'self', href: 'https://registry.example/catalogs.json' },
      child()
    ]));
    expect(entries).toHaveLength(1);
  });

  it('drops removed catalogs but keeps stale ones', () => {
    const entries = parseRegistryExport(exportDoc([
      child({ 'portolan_registry:id': 'gone', 'portolan_registry:status': 'removed' }),
      child({ 'portolan_registry:id': 'stale', 'portolan_registry:status': 'stale' })
    ]));
    expect(entries.map(e => e.id)).toEqual(['stale']);
  });

  it('flags APIs', () => {
    const [entry] = parseRegistryExport(exportDoc([child({ 'portolan_registry:api_type': 'api' })]));
    expect(entry.isApi).toBe(true);
  });

  it('reports partial counts as partial', () => {
    const [entry] = parseRegistryExport(exportDoc([child({
      'portolan_registry:collection_count': 1,
      'portolan_registry:feature_count': 0,
      'portolan_registry:counts_partial': true
    })]));
    expect(entry).toMatchObject({ collectionCount: 1, featureCount: null, countsPartial: true });
  });

  it('leaves out counts the registry could not measure', () => {
    const [entry] = parseRegistryExport(exportDoc([child({
      'portolan_registry:collection_count': 0,
      'portolan_registry:feature_count': null
    })]));
    expect(entry).toMatchObject({ collectionCount: null, featureCount: null });
  });

  // The export is fetched from a host this repo does not control, and a click
  // follows the href, so anything the browser cannot read a catalog over is not
  // offered at all.
  it('refuses hrefs that are not plain http(s) URLs', () => {
    const entries = parseRegistryExport(exportDoc([
      child({ 'portolan_registry:id': 'js', href: 'javascript:alert(1)' }),
      child({ 'portolan_registry:id': 'data', href: 'data:text/html,<script>alert(1)</script>' }),
      child({ 'portolan_registry:id': 'file', href: 'file:///etc/passwd' }),
      child({ 'portolan_registry:id': 'blank', href: '   ' }),
      child({ 'portolan_registry:id': 'relative', href: '/catalog.json' }),
      child({ 'portolan_registry:id': 'ok', href: 'https://stac.example/catalog.json' })
    ]));
    expect(entries.map(e => e.id)).toEqual(['ok']);
  });

  it('refuses credentials embedded in the URL', () => {
    const entries = parseRegistryExport(exportDoc([
      child({ href: 'https://user:pw@stac.example/catalog.json' })
    ]));
    expect(entries).toEqual([]);
  });

  // The id keys the rendered list; a repeat would render the wrong row.
  it('keeps the ids it returns unique', () => {
    const entries = parseRegistryExport(exportDoc([
      child({ href: 'https://a.example/catalog.json' }),
      child({ href: 'https://b.example/catalog.json' })
    ]));
    expect(entries).toHaveLength(2);
    expect(new Set(entries.map(e => e.id)).size).toBe(2);
  });

  it('carries the logo the registry publishes', () => {
    const [entry] = parseRegistryExport(exportDoc([child({
      'portolan_registry:logo': {
        href: 'https://stac.example/_assets/mark.svg',
        type: 'image/svg+xml',
        title: 'Example Org'
      }
    })]));
    expect(entry.logo).toEqual({ href: 'https://stac.example/_assets/mark.svg', title: 'Example Org' });
  });

  // A logo href is fetched and rendered by the browser, so it gets the same
  // gate as the catalog href rather than being trusted for sitting elsewhere.
  it('refuses a logo that is not a plain http(s) URL', () => {
    for (const logo of [
      { href: 'javascript:alert(1)' },
      { href: 'data:image/svg+xml,<svg onload=alert(1)/>' },
      { href: '   ' },
      { href: 'https://user:pw@stac.example/mark.svg' },
      'not-an-object',
      null
    ]) {
      const [entry] = parseRegistryExport(exportDoc([child({ 'portolan_registry:logo': logo })]));
      expect(entry.logo).toBeNull();
    }
  });

  it('keeps a logo with no title', () => {
    const [entry] = parseRegistryExport(exportDoc([child({
      'portolan_registry:logo': { href: 'https://stac.example/mark.png' }
    })]));
    expect(entry.logo).toEqual({ href: 'https://stac.example/mark.png', title: null });
  });

  it('falls back to the registry id when a title is missing', () => {
    const [entry] = parseRegistryExport(exportDoc([child({ title: '' })]));
    expect(entry.title).toBe('example-catalog');
  });

  it('returns nothing for malformed input', () => {
    expect(parseRegistryExport(null)).toEqual([]);
    expect(parseRegistryExport({})).toEqual([]);
    expect(parseRegistryExport(exportDoc([{ rel: 'child' }]))).toEqual([]);
  });
});

describe('registryGenerated', () => {
  it('returns the time the export was made', () => {
    expect(registryGenerated({ generated: '2026-12-18T04:00:00Z' })).toBe('2026-12-18T04:00:00Z');
  });

  it('returns null for a missing or broken time', () => {
    expect(registryGenerated({})).toBeNull();
    expect(registryGenerated({ generated: 'soon' })).toBeNull();
    expect(registryGenerated(null)).toBeNull();
  });
});

describe('catalogKey', () => {
  it('gives one key for the forms of one catalog address', () => {
    const key = catalogKey('https://data.example/cat/catalog.json');
    expect(catalogKey('https://data.example/cat/')).toBe(key);
    expect(catalogKey('https://data.example/cat')).toBe(key);
    expect(catalogKey('https://data.example/cat/catalog.json?x=1#top')).toBe(key);
  });

  it('keeps two catalogs apart', () => {
    expect(catalogKey('https://data.example/a/catalog.json')).not.toBe(catalogKey('https://data.example/b/catalog.json'));
  });
});

describe('splitTitle', () => {
  it('splits at a spaced dash or a colon', () => {
    expect(splitTitle('Bologna Open Data - dati geografici')).toEqual({ name: 'Bologna Open Data', rest: 'dati geografici' });
    expect(splitTitle('California: statewide GIS layers')).toEqual({ name: 'California', rest: 'statewide GIS layers' });
    expect(splitTitle('AGEA – Agenzia')).toEqual({ name: 'AGEA', rest: 'Agenzia' });
  });

  it('keeps a title without a separator whole', () => {
    expect(splitTitle('AGEA Orthophotos of Italy, 2022–2024')).toEqual({ name: 'AGEA Orthophotos of Italy, 2022–2024', rest: null });
    expect(splitTitle('BAFU Portolan')).toEqual({ name: 'BAFU Portolan', rest: null });
  });
});
