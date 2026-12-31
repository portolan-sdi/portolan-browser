// What the panel shows for a collection's `license`, as values the template
// renders itself. The panel used to take this as ready-made HTML from
// stac-fields and hand it to `v-html`. That trusted the dependency's scheme
// denylist, which lets `data:` and every unlisted scheme through to a live
// href, and it made a catalog string the one input the panel rendered as
// markup. The href an entry carries is still checked by `safeHref` where the
// link is drawn, so the allowlist decides, not this module.

import { safeHref } from './safeHref';

// An SPDX identifier, which the registry publishes a page for. `other`,
// `proprietary` and `various` are the spec's words for "no identifier", so
// they name no page even though they fit the shape.
const SPDX_ID = /^[\w.-]+$/;
const NOT_SPDX = ['other', 'proprietary', 'various'];

function spdxUrl(license) {
  return `https://spdx.org/licenses/${encodeURIComponent(license)}.html`;
}

/**
 * The license fact for `FactList`, or null when there is nothing to show.
 *
 * An SPDX identifier links to its page on spdx.org. Otherwise the collection's
 * own `rel: "license"` links are shown, each labelled by its title, falling
 * back to the license string. A license with neither is shown as text.
 *
 * @param {*} license The `license` field of a catalog, collection or item.
 * @param {*} links The entity's `links` array.
 * @returns {{value: string, links?: {href: string, text: string}[]}|null}
 */
export function licenseFact(license, links) {
  if (typeof license !== 'string' || license.trim().length === 0) {
    return null;
  }
  const value = license.trim();
  if (!NOT_SPDX.includes(value.toLowerCase()) && SPDX_ID.test(value)) {
    return { value, links: [{ href: spdxUrl(value), text: value }] };
  }
  const declared = (Array.isArray(links) ? links : [])
    .filter(link => link && link.rel === 'license' && safeHref(link.href))
    .map(link => ({
      href: link.href,
      text: typeof link.title === 'string' && link.title.trim().length > 0
        ? link.title.trim()
        : value,
    }));
  return declared.length > 0 ? { value, links: declared } : { value };
}
