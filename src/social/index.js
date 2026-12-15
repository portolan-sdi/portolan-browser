// Link-preview ("social card") metadata for a STAC object.
//
// Pure and framework-free: no Vue, no DOM. The app uses it to keep the tags in
// the document head current, and the prerender script (helpers/) uses it to
// bake them into static HTML for unfurlers that do not run JavaScript.

import { pickImage } from './image.js';
import { summarize } from './text.js';

export { pickImage, isWebImage } from './image.js';
export { summarize, toPlainText, truncateAtWord } from './text.js';
export { catalogBrowserPath, relativeBrowserPath } from './route.js';

export const DESCRIPTION_LENGTH = 200;

/**
 * The tags of a link preview. `id` is the element id in index.html, `field`
 * the property of the object socialMeta() returns.
 */
export const META_TAGS = [
  { id: 'meta-description', name: 'description', field: 'description' },
  { id: 'og-type', property: 'og:type', field: 'type' },
  { id: 'og-url', property: 'og:url', field: 'url' },
  { id: 'og-title', property: 'og:title', field: 'title' },
  { id: 'og-description', property: 'og:description', field: 'description' },
  { id: 'og-locale', property: 'og:locale', field: 'locale' },
  { id: 'og-site-name', property: 'og:site_name', field: 'siteName' },
  { id: 'og-image', property: 'og:image', field: 'image' },
  { id: 'og-image-alt', property: 'og:image:alt', field: 'imageAlt' },
  { id: 'twitter-card', name: 'twitter:card', field: 'twitterCard' },
  { id: 'twitter-title', name: 'twitter:title', field: 'title' },
  { id: 'twitter-description', name: 'twitter:description', field: 'description' },
  { id: 'twitter-image', name: 'twitter:image', field: 'image' },
  { id: 'twitter-image-alt', name: 'twitter:image:alt', field: 'imageAlt' }
];

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Resolves a URL against a base, null if either is unusable or the result is
 * not a web URL.
 *
 * @param {string} href
 * @param {string} [base]
 * @returns {string|null}
 */
export function absoluteUrl(href, base) {
  if (!text(href)) {
    return null;
  }
  try {
    const url = new URL(href, base || undefined);
    return (url.protocol === 'http:' || url.protocol === 'https:') ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The configured fallback image as an absolute URL, for the running app.
 * A root-relative path gets the deployment's base path, and the result is
 * resolved against the document's base, not the page: with a relative base
 * (a DYNAMIC_CONFIG build) the page URL is nested and would point into a
 * folder that does not exist.
 *
 * @param {string} image - The `socialImage` option
 * @param {string} basePath - import.meta.env.BASE_URL
 * @param {string} documentBase - document.baseURI
 * @returns {string|null}
 */
export function runtimeFallbackImage(image, basePath, documentBase) {
  if (typeof image !== 'string' || !image) {
    return null;
  }
  const path = image.startsWith('/') && !image.startsWith('//') ? basePath + image.replace(/^\//, '') : image;
  return absoluteUrl(path, documentBase);
}

// An Item keeps its title and description in `properties`.
function field(data, name) {
  return data[name] ?? (data.properties !== null && typeof data.properties === 'object' ? data.properties[name] : undefined);
}

function titleOf(data, { siteName, isRoot }) {
  return text(field(data, 'title')) || (isRoot && text(siteName)) || text(data.id);
}

// Titles that name the kind of image, not what it shows.
const GENERIC_ALTS = ['thumbnail', 'thumb', 'overview', 'preview', 'image', 'thumbnail image', 'overview image', 'preview image'];

const normalize = value => text(value).toLowerCase().replace(/[\s_-]+/g, ' ');

// An asset title is worth keeping when it says more than its key, its roles, or "Thumbnail".
function isMeaningfulAlt(picked) {
  const alt = normalize(picked.title);
  const names = [picked.key, ...(Array.isArray(picked.roles) ? picked.roles : [])].map(normalize);
  return alt !== '' && !GENERIC_ALTS.includes(alt) && !names.includes(alt);
}

function imageOf(data, { baseUrl, url, fallbackImage }) {
  const picked = pickImage(data);
  const image = picked && absoluteUrl(picked.href, baseUrl || url);
  if (image) {
    return { image, alt: isMeaningfulAlt(picked) ? picked.title : undefined };
  }
  return { image: absoluteUrl(fallbackImage, url) || '', alt: undefined };
}

/**
 * The link-preview metadata of a STAC object.
 *
 * @param {Object} stacData - A STAC Catalog, Collection or Item as plain JSON
 * @param {Object} [options]
 * @param {string} [options.url] - The URL of the page that gets shared
 * @param {string} [options.baseUrl] - What relative hrefs in `stacData` are relative to, the STAC object's own URL (defaults to `url`)
 * @param {string} [options.siteName] - Name of the site, also the title of the root catalog when it has none
 * @param {boolean} [options.isRoot] - Whether the object is the root catalog
 * @param {string} [options.locale] - Language of the page
 * @param {string} [options.fallbackImage] - Used when the object has no usable image, resolved against `url`
 * @param {number} [options.descriptionLength=200]
 * @returns {{title: string, description: string, image: string, imageAlt: string, url: string, type: string, twitterCard: string, siteName: string, locale: string}}
 */
export function socialMeta(stacData, options = {}) {
  const data = (stacData !== null && typeof stacData === 'object') ? stacData : {};
  const title = titleOf(data, options);
  const { image, alt } = imageOf(data, options);
  return {
    title,
    description: summarize(field(data, 'description'), options.descriptionLength || DESCRIPTION_LENGTH),
    image,
    imageAlt: image ? (text(alt) || title) : '',
    url: text(options.url),
    type: 'website',
    twitterCard: 'summary_large_image',
    siteName: text(options.siteName),
    locale: text(options.locale)
  };
}
