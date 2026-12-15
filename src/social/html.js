import { META_TAGS } from './index.js';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * Escapes text for an HTML attribute or element.
 *
 * @param {*} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '').replaceAll(/[&<>"']/g, char => ESCAPES[char]);
}

function renderTag(tag, value) {
  const key = tag.property ? `property="${tag.property}"` : `name="${tag.name}"`;
  return `<meta ${key} id="${tag.id}" content="${escapeHtml(value)}">`;
}

function tagPattern(id) {
  return new RegExp(`<meta\\b[^>]*\\bid=["']${id}["'][^>]*>`, 'i');
}

function setTag(html, tag, value) {
  const rendered = renderTag(tag, value);
  const pattern = tagPattern(tag.id);
  if (pattern.test(html)) {
    // A function, so "$&" and friends in a title are not read as patterns.
    return html.replace(pattern, () => rendered);
  }
  return html.replace(/<\/head>/i, () => `    ${rendered}\n  </head>`);
}

/**
 * Writes link-preview metadata into the head of an HTML page, replacing the
 * tags that are there. Safe to run on its own output.
 *
 * @param {string} html - The page, e.g. the built index.html
 * @param {Object} meta - The result of socialMeta(), plus an optional `documentTitle` for the <title> element
 * @returns {string}
 */
export function injectMeta(html, meta) {
  let result = html;
  for (const tag of META_TAGS) {
    result = setTag(result, tag, meta[tag.field]);
  }
  if (meta.documentTitle) {
    result = result.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${escapeHtml(meta.documentTitle)}</title>`);
  }
  return result;
}
