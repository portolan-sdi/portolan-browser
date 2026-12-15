import { toAbsolute } from 'stac-js/src/http.js';
import { reservedBrowserPathSegments } from '../router/index.js';

/**
 * @param {string} relative - The object URL relative to the catalog URL
 * @returns {string|null}
 */
export function relativeBrowserPath(relative) {
  if (relative.startsWith('//') || relative.startsWith('../') || /^[a-z][a-z0-9+.-]*:/i.test(relative)) {
    return null;
  }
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
  return relativeBrowserPath(relative.toString());
}
