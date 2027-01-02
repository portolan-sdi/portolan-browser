// Which listings of a Zarr store a reader is actually offered.
//
// Two separate questions, answered here once for every caller rather than
// three times in three files:
//
//  - Can the browser fetch this store at all? A Zarr media type, and an href
//    that resolves to http(s) — through the asset's `alternate` where its own
//    href is an `s3://` one (see fetchableAssetHref).
//  - Is this listing the same store as that one? dynamical.org lists each
//    Icechunk repository twice, and without the dedupe below a 19-variable
//    store offers 38 rows (task 4 of PR 1).
//
// The map (components/maps/StacMapLayer) and the Zarr drawer
// (components/ZarrViewer.vue) both read this, so they cannot disagree about
// how many stores a collection publishes.

import { assetBands } from './renders.js';
import { fetchableAssetHref } from './fetchableHref.js';
import { isHttpZarrHref, isZarrAsset } from './zarrSource.js';

function assetKey(asset) {
  return asset.getKey?.() ?? asset.key;
}

/**
 * Whether the browser can read this asset as a Zarr store.
 *
 * @param asset A STAC asset (stac-js instance or plain object).
 * @returns {boolean}
 */
export function isReadableZarrAsset(asset) {
  const url = fetchableAssetHref(asset);
  return isZarrAsset(asset) && url !== null && isHttpZarrHref(url);
}

// Whether an asset's own metadata names its variables: `cube:variables` (the
// datacube extension) or `bands`/`raster:bands` (see assetBands). Used only to
// rank the two sides of a duplicate pair in dedupeZarrAssets — not a general
// richness score.
function hasZarrVariableMetadata(asset) {
  const cubeVars = asset?.['cube:variables'] ?? asset?.getMetadata?.('cube:variables');
  if (cubeVars && typeof cubeVars === 'object' && Object.keys(cubeVars).length > 0) {return true;}
  return assetBands(asset).length > 0;
}

// Strips a trailing slash so a store root and the same root written with one
// compare equal.
function normalizeStoreHref(url) {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

// dynamical.org (and other Icechunk publishers) list the same store twice:
// once as `icechunk` — an `s3://` href with an https `alternate` — and once as
// `icechunk-https` — the same store, written as a plain https href. Both
// resolve to the same fetchable URL through fetchableAssetHref, so without
// this a 19-variable store showed 38 layer rows (task 4).
//
// Callers pass only assets already filtered to a resolvable http(s) href (see
// _collectZarrAssets) — fetchableAssetHref is not re-checked for null here.
//
// Kept: the asset whose resolved href carries the richer metadata — see
// hasZarrVariableMetadata — so the surviving descriptors have titles/units/
// nodata rather than a bare variable name. A tie (including neither side
// having any) keeps the first one in asset order.
//
// Two things the dropped twin carried are not the survivor's to lose, because
// neither is a fact about one listing of the store:
//
// - `icechunk:virtual_chunk_containers`. The containers are the collection's
//   security declaration (see virtualChunkContainers), and a survivor that
//   declares none would have its chunk reads held to the http(s)-only rule
//   instead — the gate gone, silently. So a survivor that declares none adopts
//   the ones its twin declared. The adoption is made on a derived object
//   rather than by writing to the catalog's asset.
// - The asset key a declared render names. A collection may key its render to
//   either twin (`renders: { ..., assets: ["icechunk-https"] }`), and the
//   declared render has to win whichever one survived, so every key in the
//   group is reported alongside the survivor. See _buildZarrList.
//
// @returns The kept assets in their original order, and survivor -> the keys
//   of every asset that resolved to the same store.
export function dedupeZarrAssets(assets) {
  const groups = new Map();
  for (const asset of assets) {
    const href = normalizeStoreHref(fetchableAssetHref(asset));
    const group = groups.get(href);
    if (group) {group.push(asset);} else {groups.set(href, [asset]);}
  }

  const replacements = new Map();
  const aliasKeys = new Map();
  for (const group of groups.values()) {
    let best = group[0];
    for (const asset of group) {
      if (!hasZarrVariableMetadata(best) && hasZarrVariableMetadata(asset)) {best = asset;}
    }
    let survivor = best;
    const declaredBy = asset => {
      const declared = asset?.['icechunk:virtual_chunk_containers'];
      return Array.isArray(declared) && declared.length > 0 ? declared : null;
    };
    const declarations = group.map(declaredBy).filter(Boolean);
    // Compared by value, not by reference: the live dynamical pair declares the
    // same containers twice, as two equal arrays, and that is no difference.
    // A twin that declares none against one that declares some is, and it is
    // the case the adoption below covers.
    const signatures = new Set(group.map(asset => JSON.stringify(declaredBy(asset))));
    if (declarations.length > 0 && signatures.size > 1) {
      console.warn(
        'The duplicate listings of a Zarr store declare different virtual chunk containers '
        + `(${group.map(a => assetKey(a)).join(', ')}); keeping the declared gate.`,
      );
    }
    if (declarations.length > 0 && !declaredBy(survivor)) {
      // Delegates to the asset, so every method and field of it still answers;
      // the own property is what virtualChunkContainers then reads.
      survivor = Object.create(survivor);
      survivor['icechunk:virtual_chunk_containers'] = declarations[0];
    }
    replacements.set(best, survivor);
    aliasKeys.set(survivor, new Set(group.map(asset => assetKey(asset))));
  }

  return {
    assets: assets.filter(a => replacements.has(a)).map(a => replacements.get(a)),
    aliasKeys,
  };
}

/**
 * The Zarr stores of an asset list: readable, and one entry per store.
 *
 * The composition of the two above, which is what every caller wants — a
 * caller with its own exclusions (the map drops a store its tile server
 * already renders) filters them out before calling.
 *
 * @param assets The entity's assets.
 * @returns The kept assets in their original order, and survivor -> the keys
 *   of every asset that resolved to the same store.
 */
export function readableZarrAssets(assets) {
  return dedupeZarrAssets((assets || []).filter(isReadableZarrAsset));
}
