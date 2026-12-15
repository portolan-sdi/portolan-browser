import { describe, expect, it } from 'vitest';
import {
  checkPrerenderable, crawl, discover, isStructural, hasRelativeAssets, parseArgs, renderPage, routeFile,
  DEFAULT_CONCURRENCY, DEFAULT_MAX_PAGES
} from '../../helpers/social-prerender.js';

const CATALOG = 'https://data.example.com/stac/catalog.json';
const TEMPLATE = `<!DOCTYPE html><html><head>
<meta name="description" id="meta-description" content="">
<meta property="og:title" id="og-title" content="Portolan Browser">
<title>Portolan Browser</title>
<script type="module" src="/browser/assets/index.js"></script>
</head><body></body></html>`;
const SITE = {
  catalogUrl: CATALOG, appRoot: 'https://site.example.com/browser/', siteName: 'My Catalog',
  locale: 'en', socialImage: '/social-card.png'
};

describe('parseArgs', () => {
  it('reads flags, environment variables and defaults', () => {
    expect(parseArgs([], {})).toMatchObject({ maxPages: DEFAULT_MAX_PAGES, concurrency: DEFAULT_CONCURRENCY, dist: 'dist', siteUrl: undefined });
    expect(parseArgs(['--site-url', 'https://a.example.com', '--max-pages=5', '--concurrency', '2', '--dist', 'out'], {}))
      .toMatchObject({ siteUrl: 'https://a.example.com', maxPages: 5, concurrency: 2, dist: 'out' });
    expect(parseArgs([], { SOCIAL_SITE_URL: 'https://e.example.com', SOCIAL_MAX_PAGES: '7' }))
      .toMatchObject({ siteUrl: 'https://e.example.com', maxPages: 7 });
  });

  it('prefers a flag over the environment', () => {
    expect(parseArgs(['--max-pages', '3'], { SOCIAL_MAX_PAGES: '9' }).maxPages).toBe(3);
  });

  it('rejects bad numbers and stray arguments', () => {
    expect(() => parseArgs(['--max-pages', '0'], {})).toThrow(/positive integer/);
    expect(() => parseArgs(['--concurrency', 'x'], {})).toThrow(/positive integer/);
    expect(() => parseArgs(['oops'], {})).toThrow(/Unexpected/);
  });
});

describe('checkPrerenderable', () => {
  const good = { catalogUrl: CATALOG, historyMode: 'history', pathPrefix: '/browser/' };

  it('returns the app root', () => {
    expect(checkPrerenderable(good, {}, 'https://site.example.com/ignored/path')).toEqual({
      origin: 'https://site.example.com', appRoot: 'https://site.example.com/browser/'
    });
  });

  it('says why a build cannot be prerendered', () => {
    expect(() => checkPrerenderable({ ...good, catalogUrl: null }, {}, 'https://s.example.com')).toThrow(/catalogUrl/);
    expect(() => checkPrerenderable({ ...good, historyMode: 'hash' }, {}, 'https://s.example.com')).toThrow(/historyMode/);
    expect(() => checkPrerenderable(good, { DYNAMIC_CONFIG: 'true' }, 'https://s.example.com')).toThrow(/DYNAMIC_CONFIG/);
    expect(() => checkPrerenderable(good, {}, undefined)).toThrow(/--site-url/);
    expect(() => checkPrerenderable(good, {}, 'nonsense')).toThrow(/not a URL/);
    expect(() => checkPrerenderable(good, {}, 'ftp://s.example.com')).toThrow(/http/);
  });
});

describe('hasRelativeAssets', () => {
  it('spots page-relative assets and a base tag', () => {
    expect(hasRelativeAssets('<script src="./assets/index.js"></script>')).toBe(true);
    expect(hasRelativeAssets('<base href="/x/">')).toBe(true);
    expect(hasRelativeAssets(TEMPLATE)).toBe(false);
    expect(hasRelativeAssets('<!--RC\n<base href="/x/">\nRC-->' + TEMPLATE)).toBe(false);
  });

  it('does not let a cut join its surroundings into a comment', () => {
    expect(hasRelativeAssets('<!<!-- x -->-- <base href="/x/"> -->')).toBe(true);
    expect(hasRelativeAssets('<!-- a --><base href="/x/"><!-- b -->')).toBe(true);
  });

  it('treats an unterminated comment as running to the end', () => {
    expect(hasRelativeAssets(TEMPLATE + '<!-- <base href="/x/">')).toBe(false);
    expect(hasRelativeAssets('<base href="/x/"><!-- open')).toBe(true);
  });

  it('never reports a comment-only input as live, even when a cut could spell a new marker', () => {
    // Removing "<!-- -->" from "<!-<!-- -->-->" with a single joined-string pass
    // leaves "<!---->", which still reads as "<!--": js/incomplete-multi-character-sanitization.
    // There is no real <base> or asset reference here, so the right answer is false either way;
    // this guards against a fix that joins live stretches back into one string, which an
    // adjacent test (above) shows can hide a real, live <base> tag instead.
    expect(hasRelativeAssets('<!-<!-- -->-->')).toBe(false);
  });
});

describe('routeFile', () => {
  it('turns a route into a folder with an index.html', () => {
    expect(routeFile('/')).toBe('index.html');
    expect(routeFile('/a/collection.json')).toBe('a/collection.json/index.html');
    expect(routeFile('/browse/search/x.json')).toBe('browse/search/x.json/index.html');
    expect(routeFile('/a%20b/i.json')).toBe('a b/i.json/index.html');
    expect(routeFile('/./a/')).toBe('a/index.html');
  });

  it('refuses routes that leave dist or are not valid folder names', () => {
    expect(routeFile('/../etc/passwd')).toBeNull();
    expect(routeFile('/a/%2e%2e/b')).toBeNull();
    expect(routeFile('/a%2Fb/c.json')).toBeNull();
    expect(routeFile('/a%5Cb/c.json')).toBeNull();
    expect(routeFile('/%E0%A4%A')).toBeNull();
  });
});

describe('discover', () => {
  it('follows child, item, items and data links, resolved against the document', () => {
    const data = { links: [
      { rel: 'child', href: './a/collection.json' },
      { rel: 'item', href: 'item.json' },
      { rel: 'items', href: 'items' },
      { rel: 'data', href: '../collections' },
      { rel: 'parent', href: '../up.json' },
      { rel: 'self', href: 'catalog.json' },
      { rel: 'child' }
    ] };
    expect(discover(data, CATALOG).map(f => f.url)).toEqual([
      'https://data.example.com/stac/a/collection.json',
      'https://data.example.com/stac/item.json',
      'https://data.example.com/stac/items',
      'https://data.example.com/collections'
    ]);
  });

  it('takes the objects of a list response, by their self link or id', () => {
    const list = { collections: [
      { type: 'Collection', id: 'c1', links: [{ rel: 'self', href: 'https://api.example.com/collections/c1' }] },
      { type: 'Collection', id: 'c 2', links: [] },
      { id: 'not-stac' }
    ], features: [{ type: 'Feature', id: 'f1', links: [] }] };
    const found = discover(list, 'https://api.example.com/collections?limit=10');
    expect(found.map(f => f.url)).toEqual([
      'https://api.example.com/collections/c1',
      'https://api.example.com/collections/c%202',
      'https://api.example.com/collections/f1'
    ]);
    expect(found[0].data.id).toBe('c1');
  });

  it('survives a document without links', () => {
    expect(discover({}, CATALOG)).toEqual([]);
    expect(discover(null, CATALOG)).toEqual([]);
  });
});

describe('crawl', () => {
  const docs = {
    [CATALOG]: { type: 'Catalog', id: 'root', links: [
      { rel: 'child', href: 'a/collection.json' }, { rel: 'child', href: 'b/collection.json' }
    ] },
    'https://data.example.com/stac/a/collection.json': { type: 'Collection', id: 'a', links: [
      { rel: 'item', href: 'item1/item1.json' }, { rel: 'parent', href: '../catalog.json' }, { rel: 'child', href: '../b/collection.json' }
    ] },
    'https://data.example.com/stac/b/collection.json': { type: 'Collection', id: 'b', links: [] },
    'https://data.example.com/stac/a/item1/item1.json': { type: 'Feature', id: 'item1', links: [] }
  };
  const load = async url => {
    if (!docs[url]) {
      throw new Error('HTTP 404');
    }
    return docs[url];
  };

  it('finds every object once', async () => {
    const objects = await crawl({ rootUrl: CATALOG, load, maxPages: 100, concurrency: 3 });
    expect(objects.map(o => o.data.id).sort()).toEqual(['a', 'b', 'item1', 'root']);
  });

  it('stops at the page limit', async () => {
    const objects = await crawl({ rootUrl: CATALOG, load, maxPages: 2, concurrency: 1 });
    expect(objects).toHaveLength(2);
  });

  it('never runs more requests than the concurrency', async () => {
    let running = 0;
    let peak = 0;
    const slow = async url => {
      running++;
      peak = Math.max(peak, running);
      await new Promise(resolve => setTimeout(resolve, 5));
      running--;
      return load(url);
    };
    await crawl({ rootUrl: CATALOG, load: slow, maxPages: 100, concurrency: 2 });
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('reports a failed document and carries on', async () => {
    const warnings = [];
    const broken = { ...docs, [CATALOG]: { ...docs[CATALOG], links: [...docs[CATALOG].links, { rel: 'child', href: 'gone.json' }] } };
    const objects = await crawl({
      rootUrl: CATALOG, load: async url => (broken[url] ?? Promise.reject(new Error('HTTP 404'))), maxPages: 100, concurrency: 2,
      warn: message => warnings.push(message)
    });
    expect(objects).toHaveLength(4);
    expect(warnings).toEqual(['https://data.example.com/stac/gone.json: HTTP 404']);
  });

  it('gives nothing when the root cannot be read', async () => {
    expect(await crawl({ rootUrl: CATALOG, load: async () => { throw new Error('boom'); }, maxPages: 5, concurrency: 1 })).toEqual([]);
  });

  it('does not loop on cycles', async () => {
    const cyc = { type: 'Catalog', id: 'c', links: [{ rel: 'child', href: 'catalog.json' }] };
    const objects = await crawl({ rootUrl: CATALOG, load: async () => cyc, maxPages: 50, concurrency: 2 });
    expect(objects).toHaveLength(1);
  });
});

describe('isStructural', () => {
  it('tells catalogs and collections from items', () => {
    expect(isStructural({ type: 'Catalog' })).toBe(true);
    expect(isStructural({ type: 'Collection' })).toBe(true);
    expect(isStructural({ type: 'Feature' })).toBe(false);
  });
});

describe('discover tiers', () => {
  it('marks child links and collections as structural, item links and features as items', () => {
    const data = {
      links: [{ rel: 'child', href: 'a.json' }, { rel: 'data', href: 'collections' }, { rel: 'item', href: 'i.json' }, { rel: 'items', href: 'items' }],
      collections: [{ type: 'Collection', id: 'c', links: [] }],
      features: [{ type: 'Feature', id: 'f', links: [] }]
    };
    const tiers = discover(data, CATALOG).map(f => [f.url.split('/').pop(), f.structural]);
    expect(tiers).toEqual([['a.json', true], ['collections', true], ['i.json', false], ['items', false], ['c', true], ['f', false]]);
  });
});

describe('crawl priority', () => {
  const root = 'https://data.example.com/stac/catalog.json';
  const u = path => `https://data.example.com/stac/${path}`;
  const docs = {
    [root]: { type: 'Catalog', id: 'root', links: [{ rel: 'child', href: 'a/collection.json' }, { rel: 'child', href: 'b/collection.json' }] },
    [u('a/collection.json')]: { type: 'Collection', id: 'a', links: [1, 2, 3, 4].map(n => ({ rel: 'item', href: `i${n}.json` })) },
    [u('b/collection.json')]: { type: 'Collection', id: 'b', links: [{ rel: 'child', href: 'sub/collection.json' }] },
    [u('b/sub/collection.json')]: { type: 'Collection', id: 'sub', links: [] },
    ...Object.fromEntries([1, 2, 3, 4].map(n => [u(`a/i${n}.json`), { type: 'Feature', id: `i${n}`, links: [] }]))
  };
  const load = async url => docs[url];

  it('visits every catalog and collection before any item', async () => {
    const order = [];
    await crawl({ rootUrl: root, load: async url => { order.push(docs[url].id); return docs[url]; }, maxPages: 100, concurrency: 1 });
    expect(order.slice(0, 4)).toEqual(['root', 'a', 'b', 'sub']);
    expect(order.slice(4).sort()).toEqual(['i1', 'i2', 'i3', 'i4']);
  });

  it('spends the cap on structure first and reports what was left', async () => {
    const warnings = [];
    const objects = await crawl({ rootUrl: root, load, maxPages: 5, concurrency: 2, warn: m => warnings.push(m) });
    const ids = objects.map(o => o.data.id);
    expect(ids).toEqual(expect.arrayContaining(['root', 'a', 'b', 'sub']));
    expect(objects).toHaveLength(5);
    expect(warnings).toEqual(['stopped at 5 pages, 3 discovered objects have no page']);
  });

  it('stays quiet when the cap is not reached', async () => {
    const warnings = [];
    await crawl({ rootUrl: root, load, maxPages: 100, concurrency: 2, warn: m => warnings.push(m) });
    expect(warnings).toEqual([]);
  });
});

describe('renderPage', () => {
  const collection = {
    url: 'https://data.example.com/stac/a/collection.json',
    data: { type: 'Collection', id: 'a', title: 'Roads & "Rails"', description: 'See [docs](https://x.example.com).',
      assets: { thumbnail: { href: 'thumb.png', type: 'image/png' } } }
  };

  it('writes the tags of a collection at the route the app uses', () => {
    const page = renderPage(TEMPLATE, collection, SITE);
    expect(page.path).toBe('/a/collection.json');
    expect(page.html).toContain('<meta property="og:title" id="og-title" content="Roads &amp; &quot;Rails&quot;">');
    expect(page.html).toContain('<meta name="description" id="meta-description" content="See docs.">');
    expect(page.html).toContain('<meta property="og:image" id="og-image" content="https://data.example.com/stac/a/thumb.png">');
    expect(page.html).toContain('<meta property="og:url" id="og-url" content="https://site.example.com/browser/a/collection.json">');
    expect(page.html).toContain('<meta name="twitter:card" id="twitter-card" content="summary_large_image">');
    expect(page.html).toContain('<title>Roads &amp; &quot;Rails&quot; - My Catalog</title>');
    expect(page.html).toContain('/browser/assets/index.js');
  });

  it('uses the fallback card, resolved against the app root, when there is no image', () => {
    const page = renderPage(TEMPLATE, { url: 'https://data.example.com/stac/b/c.json', data: { type: 'Collection', id: 'b' } }, SITE);
    expect(page.html).toContain('content="https://site.example.com/browser/social-card.png"');
    expect(page.html).toContain('<title>b - My Catalog</title>');
  });

  it('keeps an absolute fallback image and omits a null one', () => {
    const url = 'https://data.example.com/stac/b/c.json';
    const data = { type: 'Collection', id: 'b' };
    expect(renderPage(TEMPLATE, { url, data }, { ...SITE, socialImage: 'https://cdn.example.com/card.png' }).html)
      .toContain('id="og-image" content="https://cdn.example.com/card.png"');
    expect(renderPage(TEMPLATE, { url, data }, { ...SITE, socialImage: null }).html).toContain('id="og-image" content=""');
  });

  it('maps the root catalog to /, titled by the site name when it has no title', () => {
    const page = renderPage(TEMPLATE, { url: CATALOG, data: { type: 'Catalog', id: 'root' } }, SITE);
    expect(page.path).toBe('/');
    expect(page.html).toContain('<meta property="og:title" id="og-title" content="My Catalog">');
    expect(page.html).toContain('<title>My Catalog</title>');
    expect(page.html).toContain('id="og-url" content="https://site.example.com/browser/"');
  });

  it('skips objects outside the catalog or with a query string', () => {
    const data = { type: 'Collection', id: 'x' };
    expect(renderPage(TEMPLATE, { url: 'https://other.example.com/x.json', data }, SITE)).toBeNull();
    expect(renderPage(TEMPLATE, { url: 'https://data.example.com/stac/x.json?page=2', data }, SITE)).toBeNull();
  });

  it('prefixes /browse for reserved first segments, like the router', () => {
    const page = renderPage(TEMPLATE, { url: 'https://data.example.com/stac/search/c.json', data: { type: 'Collection', id: 's' } }, SITE);
    expect(page.path).toBe('/browse/search/c.json');
  });
});
