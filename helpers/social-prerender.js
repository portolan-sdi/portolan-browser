// Bakes link-preview tags into static HTML, one page per STAC object.
//
// Crawlers that unfurl a shared link (Slack, X, Discord, LinkedIn, Facebook) do
// not run JavaScript, so the tags the app sets at runtime never reach them.
// This script runs after `vite build`. It crawls the configured catalog and
// writes dist/<browser route>/index.html for every object, with the tags
// already in place. Run it with `pnpm run build:social`, see docs/social-cards.md.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from "node:url";
import { toAbsolute } from 'stac-js/src/http.js';
import { absoluteUrl, catalogBrowserPath, socialMeta } from '../src/social/index.js';
import { injectMeta } from '../src/social/html.js';

export const DEFAULT_MAX_PAGES = 1000;
export const DEFAULT_CONCURRENCY = 6;
const FETCH_TIMEOUT_MS = 20000;
// Links to catalogs and collections (structure), and to items.
const STRUCTURAL_RELS = ['child', 'data'];
const ITEM_RELS = ['item', 'items'];
const OBJECT_TYPES = ['Catalog', 'Collection', 'Feature'];

const HELP = `Usage: node helpers/social-prerender.js --site-url <origin> [options]

Writes link-preview tags into dist/ for every object of the configured catalog.
Run "vite build" first, with catalogUrl and historyMode "history" configured.

  --site-url <origin>    Where the browser is served, e.g. https://example.com (or SOCIAL_SITE_URL)
  --max-pages <n>        Stop after n objects, default ${DEFAULT_MAX_PAGES} (or SOCIAL_MAX_PAGES)
  --concurrency <n>      Parallel requests, default ${DEFAULT_CONCURRENCY} (or SOCIAL_CONCURRENCY)
  --dist <dir>           Build output, default dist
  -h, --help             Show this text`;

function positiveInt(value, fallback, name) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`${name} must be a positive integer, got "${value}".`);
  }
  return number;
}

/**
 * @param {string[]} argv - Arguments after the script name
 * @param {Object} env - Environment variables
 * @returns {{help: boolean, siteUrl: (string|undefined), maxPages: number, concurrency: number, dist: string}}
 */
export function parseArgs(argv, env = {}) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    }
    else if (arg.startsWith('--')) {
      const [key, inline] = arg.slice(2).split(/=(.*)/s);
      flags[key] = inline ?? argv[++i];
    }
    else {
      throw new Error(`Unexpected argument "${arg}".`);
    }
  }
  return {
    help: Boolean(flags.help),
    siteUrl: flags['site-url'] ?? env.SOCIAL_SITE_URL,
    maxPages: positiveInt(flags['max-pages'] ?? env.SOCIAL_MAX_PAGES, DEFAULT_MAX_PAGES, 'max-pages'),
    concurrency: positiveInt(flags.concurrency ?? env.SOCIAL_CONCURRENCY, DEFAULT_CONCURRENCY, 'concurrency'),
    dist: flags.dist ?? 'dist'
  };
}

/**
 * Throws when the build cannot be prerendered, saying why.
 *
 * @param {Object} config - The build configuration
 * @param {Object} env - Environment variables
 * @param {string|undefined} siteUrl
 * @returns {{origin: string, appRoot: string}} The site origin and the URL the app root is served at
 */
export function checkPrerenderable(config, env, siteUrl) {
  if (!config.catalogUrl) {
    throw new Error('No catalogUrl is configured. Without one the browser opens any catalog the visitor enters, so there is nothing to prerender. Set catalogUrl (SB_catalogUrl) and build again.');
  }
  if (config.historyMode !== 'history') {
    throw new Error('historyMode must be "history". In hash mode the page is always /, and crawlers drop the part after "#". Set SB_historyMode=history and build again.');
  }
  if (['true', '1', 'yes'].includes(String(env.DYNAMIC_CONFIG || '').toLowerCase())) {
    throw new Error('DYNAMIC_CONFIG builds read catalogUrl at startup, so it is unknown at build time, and their assets are relative to the page, which breaks in nested folders.');
  }
  if (!siteUrl) {
    throw new Error('--site-url is required: link previews need absolute URLs. Pass the origin the browser is served from, e.g. --site-url https://example.com.');
  }
  let origin;
  try {
    origin = new URL(siteUrl).origin;
  } catch {
    throw new Error(`--site-url "${siteUrl}" is not a URL.`);
  }
  if (!['http://', 'https://'].some(scheme => origin.startsWith(scheme))) {
    throw new Error(`--site-url "${siteUrl}" must be an http(s) URL.`);
  }
  return { origin, appRoot: new URL(config.pathPrefix || '/', origin).href };
}

const RELATIVE_ASSET_PATTERN = /(?:src|href)=["']\.\/assets\//;
const BASE_TAG_PATTERN = /<base\b/i;

/**
 * Whether the built page loads its assets from the page's own folder, which
 * would break in the nested folders the prerender writes.
 *
 * Scans the text outside `<!-- ... -->` comments (the runtime-config block of
 * a normal build is a comment that holds a <base>) and tests each live
 * stretch for a relative asset or a <base> tag as soon as it is found. A
 * stretch is tested before it is ever joined to another: stitching the text
 * around a cut back into one string first, then testing that, could let the
 * leftovers of a cut spell out a new "<!--" that hides real, live markup
 * inside what then looks like a comment (js/incomplete-multi-character-sanitization).
 * An unterminated comment is treated as running to the end of the page, since
 * there is no closing marker to say otherwise.
 *
 * @param {string} html
 * @returns {boolean}
 */
export function hasRelativeAssets(html) {
  let pos = 0;
  for (;;) {
    const open = html.indexOf('<!--', pos);
    const live = html.slice(pos, open === -1 ? html.length : open);
    if (RELATIVE_ASSET_PATTERN.test(live) || BASE_TAG_PATTERN.test(live)) {
      return true;
    }
    if (open === -1) {
      return false;
    }
    const close = html.indexOf('-->', open + 4);
    if (close === -1) {
      return false;
    }
    pos = close + 3;
  }
}

/**
 * The file a browser route is written to, relative to dist.
 *
 * @param {string} routePath - A route such as /a/collection.json, / for the root
 * @returns {string|null} null if the route does not map to a safe folder
 */
export function routeFile(routePath) {
  const segments = routePath.split('?', 1)[0].split('/').filter(segment => segment !== '' && segment !== '.');
  const decoded = [];
  for (const segment of segments) {
    let name;
    try {
      name = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (name === '..' || /[/\\\0:]/.test(name)) {
      return null;
    }
    decoded.push(name);
  }
  return [...decoded, 'index.html'].join('/');
}

/**
 * Whether a STAC object is a catalog or a collection, as opposed to an item.
 *
 * @param {Object} data
 * @returns {boolean}
 */
export function isStructural(data) {
  return data?.type === 'Catalog' || data?.type === 'Collection';
}

function isStacObject(data) {
  return data !== null && typeof data === 'object' && OBJECT_TYPES.includes(data.type) && typeof data.id === 'string';
}

function selfOrDerivedUrl(data, listUrl) {
  const self = Array.isArray(data.links) ? data.links.find(link => link?.rel === 'self' && link.href) : null;
  if (self) {
    return absoluteUrl(self.href, listUrl);
  }
  return absoluteUrl(`${listUrl.split('?', 1)[0].replace(/\/+$/, '')}/${encodeURIComponent(data.id)}`);
}

/**
 * The objects a document points to: child and item links, and for a list
 * response (OGC API collections, an items FeatureCollection) the objects inside.
 * Following only one page of a list keeps the crawl bounded.
 *
 * @param {Object} data - The parsed document
 * @param {string} url - Where it was fetched from
 * @returns {Array<{url: string, structural: boolean, data: (Object|undefined)}>} `structural` is true for catalogs and collections
 */
export function discover(data, url) {
  const found = [];
  const links = Array.isArray(data?.links) ? data.links : [];
  for (const link of links) {
    const structural = STRUCTURAL_RELS.includes(link?.rel);
    const target = structural || ITEM_RELS.includes(link?.rel) ? absoluteUrl(link.href, url) : null;
    if (target) {
      found.push({ url: target, structural });
    }
  }
  const members = [...(Array.isArray(data?.collections) ? data.collections : []), ...(Array.isArray(data?.features) ? data.features : [])];
  for (const member of members) {
    const memberUrl = isStacObject(member) ? selfOrDerivedUrl(member, url) : null;
    if (memberUrl) {
      found.push({ url: memberUrl, structural: isStructural(member), data: member });
    }
  }
  return found;
}

/**
 * The next entry to fetch: structure first, items only once no structural
 * entry is queued or still being fetched (which could add more).
 *
 * @param {{structural: Array, items: Array}} queues
 * @param {number} activeStructural - Structural fetches in flight
 * @returns {Object|undefined}
 */
export function nextEntry(queues, activeStructural) {
  if (queues.structural.length > 0) {
    return queues.structural.shift();
  }
  return activeStructural === 0 ? queues.items.shift() : undefined;
}

/**
 * Walks the catalog from its root. Every catalog and collection is visited
 * before any item, so a cap spent on one big collection's items cannot
 * starve its siblings.
 *
 * @param {Object} options
 * @param {string} options.rootUrl
 * @param {(url: string) => Promise<Object>} options.load
 * @param {number} options.maxPages - Most documents to fetch
 * @param {number} options.concurrency
 * @param {(message: string) => void} [options.warn]
 * @returns {Promise<Array<{url: string, data: Object}>>} The STAC objects found
 */
export function crawl({ rootUrl, load, maxPages, concurrency, warn = () => {} }) {
  const key = url => toAbsolute(url, null);
  const seen = new Set([key(rootUrl)]);
  const queues = { structural: [{ url: rootUrl, structural: true }], items: [] };
  const objects = [];
  let started = 0;
  let active = 0;
  let activeStructural = 0;

  return new Promise(done => {
    const enqueue = entry => {
      const id = key(entry.url);
      if (!seen.has(id)) {
        seen.add(id);
        (entry.structural ? queues.structural : queues.items).push(entry);
      }
    };
    const handle = (entry, data) => {
      if (isStacObject(data)) {
        objects.push({ url: entry.url, data });
      }
      discover(data, entry.url).forEach(enqueue);
    };
    const hasRoom = () => active < concurrency && started < maxPages;
    function start(entry, onSettled) {
      // Objects that came inside a list response cost no request but count as pages.
      started++;
      active++;
      if (entry.structural) {
        activeStructural++;
      }
      Promise.resolve(entry.data ?? load(entry.url))
        .then(data => handle(entry, data))
        .catch(error => warn(`${entry.url}: ${error.message}`))
        .finally(() => {
          active--;
          if (entry.structural) {
            activeStructural--;
          }
          onSettled();
        });
    }
    function pump() {
      for (let entry = hasRoom() && nextEntry(queues, activeStructural); entry; entry = hasRoom() && nextEntry(queues, activeStructural)) {
        start(entry, pump);
      }
      if (active === 0) {
        const left = queues.structural.length + queues.items.length;
        if (left > 0) {
          warn(`stopped at ${maxPages} pages, ${left} discovered objects have no page`);
        }
        done(objects);
      }
    }
    pump();
  });
}

function fallbackImageUrl(site) {
  const image = site.socialImage;
  if (!image) {
    return null;
  }
  return image.startsWith('/') ? new URL(image.slice(1), site.appRoot).href : image;
}

/**
 * The page for one STAC object.
 *
 * @param {string} template - The built index.html
 * @param {{url: string, data: Object}} object
 * @param {Object} site
 * @param {string} site.catalogUrl
 * @param {string} site.appRoot - URL the app is served at, ends in /
 * @param {string} site.siteName
 * @param {string} site.locale
 * @param {string|null} site.socialImage - The configured fallback image
 * @returns {{path: string, html: string}|null} null if the object has no route
 */
export function renderPage(template, object, site) {
  const path = catalogBrowserPath(object.url, site.catalogUrl);
  if (path === null || /[?#]/.test(path)) {
    return null;
  }
  const isRoot = path === '/';
  const pageUrl = site.appRoot.replace(/\/+$/, '') + (isRoot ? '/' : path);
  const meta = socialMeta(object.data, {
    url: pageUrl,
    baseUrl: object.url,
    siteName: site.siteName,
    isRoot,
    locale: site.locale,
    fallbackImage: fallbackImageUrl(site)
  });
  const documentTitle = [...new Set([meta.title, site.siteName].filter(Boolean))].join(' - ');
  return { path, html: injectMeta(template, { ...meta, documentTitle }) };
}

async function fetchJson(url, headers) {
  const response = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

async function writePage(dist, page) {
  const relative = routeFile(page.path);
  const file = relative && resolve(dist, relative);
  if (!file || !file.startsWith(resolve(dist) + sep)) {
    throw new Error(`Route ${page.path} does not map to a folder in ${dist}.`);
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, page.html);
  return file;
}

async function readTemplate(dist) {
  const file = join(dist, 'index.html');
  let html;
  try {
    html = await readFile(file, 'utf8');
  } catch {
    throw new Error(`${file} not found. Run "vite build" first.`);
  }
  if (hasRelativeAssets(html)) {
    throw new Error(`${file} loads its assets relative to the page (DYNAMIC_CONFIG or a <base> tag), which breaks in the nested folders written here. Build with a pathPrefix and without DYNAMIC_CONFIG.`);
  }
  return html;
}

/**
 * @param {string[]} argv
 * @param {Object} env
 * @param {Object} [io]
 * @returns {Promise<number>} Exit code
 */
export async function main(argv, env, io = { log: console.log, warn: console.warn, error: console.error }) {
  try {
    const args = parseArgs(argv, env);
    if (args.help) {
      io.log(HELP);
      return 0;
    }
    // Loaded here, as the config loader reads files next to the script.
    const { loadEnv } = await import('vite');
    const { loadConfig } = await import('./load-config.js');
    const { config } = await loadConfig({ ...loadEnv('production', process.cwd(), ''), ...env });
    const { appRoot } = checkPrerenderable(config, env, args.siteUrl);
    const template = await readTemplate(args.dist);
    const headers = config.requestHeaders && typeof config.requestHeaders === 'object' ? config.requestHeaders : {};
    io.log(`Crawling ${config.catalogUrl} (at most ${args.maxPages} objects)...`);
    const objects = await crawl({
      rootUrl: config.catalogUrl,
      load: url => fetchJson(url, headers),
      maxPages: args.maxPages,
      concurrency: args.concurrency,
      warn: message => io.warn(message.startsWith('stopped at') ? message : `skipped ${message}`)
    });
    const root = objects.find(object => catalogBrowserPath(object.url, config.catalogUrl) === '/');
    if (!root) {
      throw new Error(`Could not read the root catalog at ${config.catalogUrl}.`);
    }
    const site = {
      catalogUrl: config.catalogUrl,
      appRoot,
      siteName: config.catalogTitle || root.data.title || '',
      locale: config.locale,
      socialImage: config.socialImage
    };
    const pages = objects.map(object => renderPage(template, object, site)).filter(Boolean);
    await Promise.all(pages.map(page => writePage(args.dist, page)));
    const written = pages.length;
    io.log(`Wrote ${written} pages to ${args.dist}.`);
    return 0;
  } catch (error) {
    io.error(`social-prerender: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}

