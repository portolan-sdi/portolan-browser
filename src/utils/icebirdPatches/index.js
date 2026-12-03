// Local patches for defects in icebird and the libraries it uses.
//
// The icebird maintainers do not plan to fix these defects upstream. Each
// patch wraps the icebird resolver and lives in its own module. README.md in
// this folder lists the defects, the check for each patch, and the removal
// steps. iceberg.js gets its resolver from `patchedResolver` and from no
// other place.

import { avroSafeResolver } from './avroDeflate.js';
import { locationPrefix, rebasedResolver } from './rebaseLocation.js';
import { verifiedResolver } from './shortReads.js';

export { locationPrefix };

/**
 * The patches in the order they wrap the resolver, innermost first. Each
 * `wrap` takes the resolver below it and the rebase target that
 * `patchedResolver` makes.
 *
 * To remove a patch, delete its entry here and its module. Keep the order of
 * the remaining entries.
 */
export const ICEBIRD_PATCHES = Object.freeze([
  { name: 'rebase-location', wrap: (base, rebase) => rebasedResolver(base, rebase) },
  { name: 'short-reads', wrap: base => verifiedResolver(base) },
  { name: 'avro-deflate', wrap: base => avroSafeResolver(base) },
]);

/**
 * Wrap an icebird resolver with every patch in `patches`.
 *
 * Returns the resolver and a `rebase` object. Set `rebase.from` to
 * `locationPrefix(metadata)` after the metadata read. Before that, the
 * rebase-location patch passes every path through.
 *
 * @param {{reader: (path: string, byteLength?: number) => any}} base
 * @param {string} tableUrl the URL of the table root, without a trailing slash
 * @param {ReadonlyArray<{name: string, wrap: Function}>} [patches] for the patch check script only
 */
export function patchedResolver(base, tableUrl, patches = ICEBIRD_PATCHES) {
  const rebase = { from: null, to: tableUrl };
  const resolver = patches.reduce((inner, patch) => patch.wrap(inner, rebase), base);
  return { resolver, rebase };
}
