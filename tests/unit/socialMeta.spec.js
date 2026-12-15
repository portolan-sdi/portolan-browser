import { describe, expect, it } from 'vitest';
import { absoluteUrl, META_TAGS, runtimeFallbackImage, pickImage, socialMeta, summarize, truncateAtWord } from '../../src/social/index.js';
import { applyMeta } from '../../src/social/dom.js';
import { escapeHtml, injectMeta } from '../../src/social/html.js';
import { catalogBrowserPath, relativeBrowserPath } from '../../src/social/route.js';

const CATALOG = 'https://data.example.com/stac/catalog.json';
const FALLBACK = 'https://site.example.com/social-card.png';

describe('summarize', () => {
  it('strips Markdown and collapses whitespace', () => {
    const md = '# Heading\n\nSome **bold** text with a [link](https://example.com).\n\n- one\n- two';
    expect(summarize(md)).toBe('Heading Some bold text with a link. one two');
  });

  it('gives an empty string without a description', () => {
    expect(summarize(undefined)).toBe('');
    expect(summarize('   \n ')).toBe('');
    expect(summarize(42)).toBe('');
  });

  it('keeps a short text as it is', () => {
    expect(summarize('Short text.')).toBe('Short text.');
  });

  it('cuts at a word boundary and stays within the limit', () => {
    const text = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda';
    const out = truncateAtWord(text, 30);
    expect(out.length).toBeLessThanOrEqual(30);
    expect(out.endsWith('…')).toBe(true);
    expect(text.startsWith(out.slice(0, -1))).toBe(true);
    expect(text[out.length - 1]).toBe(' ');
  });

  it('truncates a long description to about 200 characters', () => {
    const out = summarize('word '.repeat(200));
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.length).toBeGreaterThan(150);
    expect(out.endsWith('…')).toBe(true);
  });

  it('cuts inside a single word that is longer than the limit', () => {
    expect(truncateAtWord('x'.repeat(50), 10)).toBe('x'.repeat(9) + '…');
  });

  it('cuts inside a long word without splitting a surrogate pair', () => {
    // U+1F600, outside the Basic Multilingual Plane: one code point, two UTF-16 code units.
    const emoji = '😀';
    const text = 'a'.repeat(18) + emoji + 'b'.repeat(20);
    for (let maxLength = 17; maxLength <= 22; maxLength++) {
      const out = truncateAtWord(text, maxLength);
      // A lone high or low surrogate means the pair got split.
      expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
});

describe('pickImage', () => {
  it('prefers a thumbnail asset over an overview asset and a preview link', () => {
    const data = {
      assets: {
        overview: { href: 'o.png', type: 'image/png', roles: ['overview'] },
        thumb: { href: 't.jpg', type: 'image/jpeg', roles: ['thumbnail'] }
      },
      links: [{ rel: 'preview', href: 'p.png' }]
    };
    expect(pickImage(data).href).toBe('t.jpg');
  });

  it('accepts the legacy "thumbnail" asset key without roles', () => {
    expect(pickImage({ assets: { thumbnail: { href: 't.png' } } }).href).toBe('t.png');
  });

  it('falls back to an overview, then to a preview link', () => {
    expect(pickImage({ assets: { o: { href: 'o.png', roles: ['overview'] } } }).href).toBe('o.png');
    expect(pickImage({ links: [{ rel: 'preview', href: 'p.png' }] }).href).toBe('p.png');
  });

  it('skips images an unfurler cannot show', () => {
    const data = {
      assets: {
        cog: { href: 'cog.tif', type: 'image/tiff; application=geotiff', roles: ['thumbnail'] },
        vector: { href: 'v.svg', type: 'image/svg+xml', roles: ['thumbnail'] },
        noType: { href: 'n.tiff', roles: ['overview'] }
      },
      links: [{ rel: 'preview', href: 'p.webp', type: 'image/webp' }]
    };
    expect(pickImage(data).href).toBe('p.webp');
  });

  it('judges by extension when the type is missing and allows extensionless URLs', () => {
    expect(pickImage({ assets: { a: { href: 'a.PNG?x=1', roles: ['thumbnail'] } } }).href).toBe('a.PNG?x=1');
    expect(pickImage({ assets: { a: { href: 'https://r.example.com/render/42', roles: ['thumbnail'] } } })).not.toBeNull();
  });

  it('returns null when there is nothing', () => {
    expect(pickImage({})).toBeNull();
    expect(pickImage(null)).toBeNull();
    expect(pickImage({ assets: { data: { href: 'd.tif', roles: ['data'] } } })).toBeNull();
  });
});

describe('absoluteUrl', () => {
  it('resolves against a base and only accepts web URLs', () => {
    expect(absoluteUrl('../t.png', 'https://a.example.com/x/y/item.json')).toBe('https://a.example.com/x/t.png');
    expect(absoluteUrl('data:image/png;base64,AAAA', 'https://a.example.com/')).toBeNull();
    expect(absoluteUrl('t.png')).toBeNull();
    expect(absoluteUrl('', 'https://a.example.com/')).toBeNull();
  });
});

describe('socialMeta', () => {
  const base = { url: 'https://site.example.com/a/collection.json/', siteName: 'Portolan', locale: 'en', fallbackImage: FALLBACK };

  it('describes a collection', () => {
    const collection = {
      type: 'Collection', id: 'c1', title: 'Roads', description: '**Roads** of the world.',
      assets: { thumbnail: { href: './thumb.png', type: 'image/png', title: 'Road map' } }
    };
    const meta = socialMeta(collection, { ...base, baseUrl: 'https://data.example.com/stac/a/collection.json' });
    expect(meta).toMatchObject({
      title: 'Roads',
      description: 'Roads of the world.',
      image: 'https://data.example.com/stac/a/thumb.png',
      imageAlt: 'Road map',
      url: 'https://site.example.com/a/collection.json/',
      type: 'website',
      twitterCard: 'summary_large_image',
      siteName: 'Portolan',
      locale: 'en'
    });
  });

  it('uses the id of an item without a title and resolves a relative thumbnail', () => {
    const item = {
      type: 'Feature', id: 'scene-1',
      assets: { thumbnail: { href: 'scene-1.jpg', roles: ['thumbnail'] } }
    };
    const meta = socialMeta(item, { ...base, baseUrl: 'https://data.example.com/stac/c/scene-1/scene-1.json' });
    expect(meta.title).toBe('scene-1');
    expect(meta.image).toBe('https://data.example.com/stac/c/scene-1/scene-1.jpg');
    expect(meta.imageAlt).toBe('scene-1');
    expect(meta.description).toBe('');
  });

  it('reads the title and description of an item from its properties', () => {
    const item = { type: 'Feature', id: 'i1', properties: { title: 'Scene', description: 'A *scene*.' } };
    const meta = socialMeta(item, base);
    expect(meta.title).toBe('Scene');
    expect(meta.description).toBe('A scene.');
  });

  it('uses the site name for a root catalog without a title', () => {
    expect(socialMeta({ type: 'Catalog', id: 'root' }, { ...base, isRoot: true }).title).toBe('Portolan');
    expect(socialMeta({ type: 'Catalog', id: 'sub' }, base).title).toBe('sub');
  });

  it('uses the page title when the asset title is generic', () => {
    for (const generic of ['Thumbnail', 'overview', ' Preview image ', 'Thumb', 'image']) {
      const data = { type: 'Collection', id: 'c1', title: 'Roads', assets: { thumbnail: { href: 't.png', title: generic } } };
      expect(socialMeta(data, base).imageAlt, generic).toBe('Roads');
    }
  });

  it('uses the page title when the asset title repeats its key or role', () => {
    const data = { type: 'Collection', id: 'c1', title: 'Roads', assets: { 'map-tile': { href: 't.png', roles: ['overview', 'visual'], title: 'Visual' } } };
    expect(socialMeta(data, base).imageAlt).toBe('Roads');
    const keyed = { type: 'Collection', id: 'c1', title: 'Roads', assets: { rendered_preview: { href: 't.png', roles: ['thumbnail'], title: 'rendered_preview' } } };
    expect(socialMeta(keyed, base).imageAlt).toBe('Roads');
  });

  it('keeps a meaningful asset title', () => {
    const data = { type: 'Collection', id: 'c1', title: 'Roads', assets: { thumbnail: { href: 't.png', title: 'Thumbnail of Amsterdam roads' } } };
    expect(socialMeta(data, base).imageAlt).toBe('Thumbnail of Amsterdam roads');
  });

  it('uses the fallback image when there is no usable image', () => {
    const meta = socialMeta({ id: 'x', assets: { d: { href: 'd.tif', roles: ['overview'] } } }, base);
    expect(meta.image).toBe(FALLBACK);
    expect(meta.imageAlt).toBe('x');
  });

  it('resolves a relative fallback image against the page URL', () => {
    const meta = socialMeta({ id: 'x' }, { ...base, fallbackImage: '/social-card.png' });
    expect(meta.image).toBe('https://site.example.com/social-card.png');
  });

  it('gives no image when neither exists', () => {
    const meta = socialMeta({ id: 'x' }, { url: 'https://site.example.com/' });
    expect(meta.image).toBe('');
    expect(meta.imageAlt).toBe('');
  });

  it('survives garbage input', () => {
    expect(socialMeta(null, base).title).toBe('');
    expect(socialMeta({ title: 5, description: {}, assets: 'no', links: 7 }, base).description).toBe('');
  });
});

describe('injectMeta', () => {
  const html = `<!DOCTYPE html><html><head>
    <meta name="description" id="meta-description" content="">
    <meta property="og:title" id="og-title" content="Old">
    <title>Old</title>
  </head><body></body></html>`;

  it('replaces tags by id and adds the ones that are missing', () => {
    const meta = socialMeta({ id: 'a', title: 'New', description: 'Desc' }, { url: 'https://s.example.com/a/', fallbackImage: FALLBACK });
    const out = injectMeta(html, { ...meta, documentTitle: 'New - Site' });
    expect(out).toContain('<meta property="og:title" id="og-title" content="New">');
    expect(out).toContain('<meta name="description" id="meta-description" content="Desc">');
    expect(out).toContain(`<meta property="og:image" id="og-image" content="${FALLBACK}">`);
    expect(out).toContain('<meta name="twitter:card" id="twitter-card" content="summary_large_image">');
    expect(out).toContain('<title>New - Site</title>');
    expect(out).not.toContain('content="Old"');
    // One tag per id, also after a second run.
    const twice = injectMeta(out, meta);
    for (const tag of META_TAGS) {
      expect(twice.match(new RegExp(`id="${tag.id}"`, 'g'))).toHaveLength(1);
    }
  });

  it('escapes everything', () => {
    const meta = { title: '"><script>alert(1)</script>', description: `Tom & Jerry's <b>`, image: 'https://x.example.com/a.png?a=1&b=2' };
    const out = injectMeta(html, { ...meta, documentTitle: '</title><script>' });
    expect(out).not.toContain('<script>');
    expect(out).toContain('content="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
    expect(out).toContain('Tom &amp; Jerry&#39;s &lt;b&gt;');
    expect(out).toContain('a.png?a=1&amp;b=2');
  });

  it('does not read replacement patterns in values', () => {
    const out = injectMeta(html, { title: "$& $1 $'", documentTitle: '$& $`' });
    expect(out).toContain('content="$&amp; $1 $&#39;"');
    expect(out).toContain('<title>$&amp; $`</title>');
  });

  it('escapeHtml handles non-strings', () => {
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(5)).toBe('5');
  });
});

describe('applyMeta', () => {
  it('writes every tag of a live document', () => {
    document.head.innerHTML = META_TAGS.map(t => `<meta id="${t.id}" content="">`).join('') ;
    applyMeta(document, { title: 'T', description: 'D', image: 'https://i.example.com/i.png', twitterCard: 'summary_large_image' });
    expect(document.getElementById('og-title').getAttribute('content')).toBe('T');
    expect(document.getElementById('twitter-description').getAttribute('content')).toBe('D');
    expect(document.getElementById('twitter-image').getAttribute('content')).toBe('https://i.example.com/i.png');
    expect(document.getElementById('og-locale').getAttribute('content')).toBe('');
  });

  it('skips tags a custom index.html does not have', () => {
    document.head.innerHTML = '';
    expect(() => applyMeta(document, { title: 'T' })).not.toThrow();
  });
});

describe('catalogBrowserPath', () => {
  it('maps the root and nested objects as the router does', () => {
    expect(catalogBrowserPath(CATALOG, CATALOG)).toBe('/');
    expect(catalogBrowserPath('https://data.example.com/stac/a/collection.json', CATALOG)).toBe('/a/collection.json');
    expect(catalogBrowserPath('b/item.json', CATALOG, 'https://data.example.com/stac/a/collection.json')).toBe('/a/b/item.json');
  });

  it('prefixes /browse where a first segment is a reserved route', () => {
    expect(catalogBrowserPath('https://data.example.com/stac/search/x.json', CATALOG)).toBe('/browse/search/x.json');
    expect(catalogBrowserPath('https://data.example.com/stac/Auth/x.json', CATALOG)).toBe('/browse/Auth/x.json');
  });

  it('keeps percent-encoding and refuses other origins and parents', () => {
    expect(catalogBrowserPath('https://data.example.com/stac/a%20b/i.json', CATALOG)).toBe('/a%20b/i.json');
    expect(catalogBrowserPath('https://other.example.com/x.json', CATALOG)).toBeNull();
    expect(catalogBrowserPath('https://data.example.com/other/x.json', CATALOG)).toBeNull();
  });
});

describe('relativeBrowserPath', () => {
  it('keeps a colon in the first segment, as the store did before the split', () => {
    expect(relativeBrowserPath('urn:x:1/item.json')).toBe('/urn:x:1/item.json');
    expect(catalogBrowserPath('https://data.example.com/stac/S2A:1/item.json', CATALOG)).toBe('/S2A:1/item.json');
  });
});

describe('runtimeFallbackImage', () => {
  it('applies the base path and resolves against the document base', () => {
    expect(runtimeFallbackImage('/social-card.png', '/browser/', 'https://x.org/browser/a/b.json')).toBe('https://x.org/browser/social-card.png');
    expect(runtimeFallbackImage('https://cdn.org/c.png', '/', 'https://x.org/')).toBe('https://cdn.org/c.png');
  });

  it('is not thrown by a relative base in a nested page', () => {
    expect(runtimeFallbackImage('/social-card.png', './', 'https://x.org/browser/')).toBe('https://x.org/browser/social-card.png');
  });

  it('gives null for nothing usable', () => {
    expect(runtimeFallbackImage('', '/', 'https://x.org/')).toBeNull();
    expect(runtimeFallbackImage(null, '/', 'https://x.org/')).toBeNull();
  });
});
