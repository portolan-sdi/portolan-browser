// Facts that the panel, the rows and the tiles read out of a STAC object.

import { STAC } from 'stac-js';

/**
 * The number of features of a collection or an item, or null when it states
 * none.
 *
 * `table:row_count` comes first: it is the count of the table extension, which
 * covers every tabular asset, and the map stack reads it first too. A catalog
 * that states only `geoparquet:feature_count` falls back to that.
 *
 * @param {object} stac
 * @returns {number|null}
 */
export function featureCount(stac) {
  if (!stac) {
    return null;
  }
  const read = key => stac.getMetadata?.(key) ?? stac[key];
  const count = read('table:row_count') ?? read('geoparquet:feature_count');
  return typeof count === 'number' ? count : null;
}

/**
 * States whether a list of children holds collections.
 *
 * The first loaded child answers for the rest. The children of one catalog are
 * of one type in practice, and reading every child makes each child that loads
 * rescan the whole list.
 *
 * @param {Array} children The children, as links or as loaded STAC objects.
 * @param {Function} [resolve] Returns the loaded object of a child, if any.
 * @returns {boolean}
 */
export function childrenAreCollections(children, resolve = child => child) {
  for (const child of children) {
    const stac = resolve(child);
    if (stac instanceof STAC) {
      return Boolean(stac.isCollection);
    }
  }
  return false;
}
