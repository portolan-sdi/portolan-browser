// Small formatters for the counts, sizes and texts in the interface.

import Utils from '../utils';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

// One formatter per locale and number of digits. Building one costs more than
// formatting with it, and a long file list formats many sizes.
const numberFormats = new Map();

function numberFormat(locale, digits) {
  const key = `${locale || ''}|${digits}`;
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale || undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits });
    numberFormats.set(key, format);
  }
  return format;
}

/**
 * Formats a size in bytes with decimal units and one decimal place, for
 * example "1.4 GB". Returns an empty string for a value that is not a
 * non-negative number.
 *
 * @param {number} bytes
 * @param {string} [locale]
 * @returns {string}
 */
export function formatBytes(bytes, locale) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  let digits = unit === 0 || value >= 100 ? 0 : 1;
  // Rounding can carry the value up to 1000, so 999,999 B reads "1,000 KB".
  // Promote it, so no reader sees a number the next unit already covers.
  if (unit < UNITS.length - 1 && Number(value.toFixed(digits)) >= 1000) {
    value /= 1000;
    unit++;
    digits = value >= 100 ? 0 : 1;
  }
  const number = numberFormat(locale, digits).format(value);
  return `${number} ${UNITS[unit]}`;
}

/**
 * Formats an integer count with the grouping of the locale. Returns an empty
 * string for anything that is not a finite number.
 *
 * @param {number} value
 * @param {string} [locale]
 * @returns {string}
 */
export function formatCount(value, locale) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '';
  }
  return value.toLocaleString(locale || undefined);
}

/**
 * Returns the first sentence of a description, without Markdown. Returns the
 * whole text when it holds no sentence end.
 *
 * @param {string} text
 * @returns {string}
 */
export function firstSentence(text) {
  const plain = Utils.summarizeMd(text);
  if (!plain) {
    return '';
  }
  const match = /^(.+?[.!?])(\s|$)/u.exec(plain);
  return (match ? match[1] : plain).trim();
}

/**
 * Returns the text of an HTML string, for a formatter that returns markup.
 * DOMParser reads the string as an inert document, so no script runs and no
 * element reaches the page. textContent decodes the entities.
 */
export function htmlToText(html) {
  if (html === null || html === undefined) {
    return '';
  }
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  return (doc.body.textContent || '').replace(/\u00a0/g, ' ').trim();
}
