import { META_TAGS } from './index.js';

/**
 * Updates the link-preview tags of a live document.
 * A tag that is not in the page is skipped, as a custom index.html may leave some out.
 *
 * @param {Document} doc
 * @param {Object} meta - The result of socialMeta()
 */
export function applyMeta(doc, meta) {
  for (const tag of META_TAGS) {
    doc.getElementById(tag.id)?.setAttribute('content', meta[tag.field] ?? '');
  }
}
