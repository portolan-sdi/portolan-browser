// Hrefs in catalog JSON are input, not configuration. A link the page renders
// or copies is followed by the visitor, so only the two schemes the browser
// reads a catalog over are accepted, and credentials in the URL are refused.
// Twin of catalogUrl() in ./registry.js, kept apart so the panel components
// do not pull in the registry module.

/**
 * @param {*} href A link href from a catalog.
 * @returns {string|null} The href when it is a plain http(s) URL, else null.
 */
export function safeHref(href) {
  if (typeof href !== 'string' || href.trim().length === 0) {
    return null;
  }
  let url;
  try {
    url = new URL(href.trim());
  }
  catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }
  if (url.username || url.password) {
    return null;
  }
  return href;
}
