import removeMd from 'remove-markdown';

/**
 * Turns Markdown into one line of plain text.
 *
 * Link previews show text, so the CommonMark syntax is removed on a best-effort
 * basis and all runs of whitespace collapse to a single space.
 *
 * @param {*} text - The Markdown, anything that is not a string gives ''
 * @returns {string}
 */
export function toPlainText(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return '';
  }
  return removeMd(text).replaceAll(/\s+/g, ' ').trim();
}

/**
 * Cuts a text down to about `maxLength` characters at a word boundary.
 * An ellipsis marks a cut text and counts toward the length. Counts and cuts
 * by Unicode code point, not UTF-16 code unit, so a surrogate pair (an emoji
 * or other character outside the Basic Multilingual Plane) is never split in
 * two, which would leave an unpaired surrogate in the result.
 *
 * @param {string} text - Plain text
 * @param {number} maxLength
 * @returns {string}
 */
export function truncateAtWord(text, maxLength) {
  if (!(maxLength > 0)) {
    return text;
  }
  const codePoints = Array.from(text);
  if (codePoints.length <= maxLength) {
    return text;
  }
  const room = maxLength - 1;
  const cut = codePoints.slice(0, room + 1).join('');
  const space = cut.lastIndexOf(' ');
  // A single very long word has no boundary to cut at, so cut inside it,
  // at a code point boundary rather than at the raw code unit count.
  const end = space > room / 2 ? space : codePoints.slice(0, room).join('').length;
  return text.slice(0, end).replace(/[\s,;:.\-–—]+$/, '') + '…';
}

/**
 * A short plain-text summary of Markdown, as shown in a link preview.
 *
 * @param {string} markdown
 * @param {number} [maxLength=200]
 * @returns {string}
 */
export function summarize(markdown, maxLength = 200) {
  return truncateAtWord(toPlainText(markdown), maxLength);
}
