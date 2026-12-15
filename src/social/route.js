import { toAbsolute } from 'stac-js/src/http.js';
import { reservedBrowserPathSegments } from '../router/index.js';

/**
 * @param {string} relative - The object URL relative to the catalog URL
 * @returns {string}
 */
export function relativeBrowserPath(relative) {
  const firstSegment = relative.split(/[/?#]/, 1)[0];
  return reservedBrowserPathSegments.includes(firstSegment.toLowerCase()) ? `/browse/${relative}` : `/${relative}`;
}

/**
 * The browser route of a STAC object inside the configured catalog.
 *
 * This is the one place that decides it: the store's `toBrowserPath` getter
 * and the prerender script both call it, so a prerendered page lives exactly
 * where the single-page app looks for it.
 *
 * @param {string|Object} url - Absolute or relative URL of the object (a urijs object is fine)
 * @param {string} catalogUrl - The URL of the root catalog
 * @param {string} [base] - What a relative `url` is relative to, the catalog URL by default
 * @returns {string|null} A path like `/a/collection.json`, `/` for the root, null if the object is outside the catalog
 */
export function catalogBrowserPath(url, catalogUrl, base = catalogUrl) {
  const absolute = toAbsolute(url, base, false);
  const relative = absolute.relativeTo(catalogUrl);
  const path = relative.toString();
  // Another origin comes back absolute; a sibling or parent folder starts with "../".
  // A colon in a folder name, as in "S2A:1/item.json", is a normal relative path.
  if (relative.is('absolute') || path.startsWith('//') || path.startsWith('../')) {
    return null;
  }
  return relativeBrowserPath(path);
}
