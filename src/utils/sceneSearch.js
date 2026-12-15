// Scene search: the glue between a collection's STAC-GeoParquet item mirror
// and the Query panel's scene mode.
//
// The reading of the mirror is `@cngeo/stac`'s `ImagerySearch`, and the state
// of a search is `@cngeo/maplibre`'s `createImagerySearchModel`. Neither is
// imported at the top of this module: `loadSceneSearchDeps` imports them on
// demand, so a page that never opens scene mode never loads them, and a test
// can hand the component a double instead. The same seam is why the browser's
// own hyparquet is injected there rather than at startup.
//
// Everything else here is the part that is this browser's own: which asset is
// the mirror, whether a collection can be searched for scenes at all, and
// whether adding one scene to the map shows anything the map is not already
// showing.

import { isImageryCollection, pickCollectionMirror } from './mapAssets.js';

// Most scenes one search puts on screen. The same default the imagery-search
// widget uses, so one collection answers with the same list in either host.
export const MAX_SCENE_RESULTS = 200;

// Most scenes "Add all" draws. Each one is a COG this browser opens and reads
// tiles from for as long as it is on the map, so the answer to a 200-scene
// search is not something to hand a browser whole. cng-map-widgets#23 caps
// its own at the same number.
export const MAX_SCENE_LAYERS = 10;

// Most matching rows a search reads before it stops. The mirror is publisher
// data of unbounded size, and this bounds the read the way MAX_MIRROR_BYTES
// bounds the footprint tier's. Unlike that cap this is a row count, because
// the search reads row groups over ranged requests and never the whole file.
export const MAX_SCENE_SCAN_ROWS = 5000;

// How long one search may run.
export const SCENE_SEARCH_TIMEOUT_MS = 60_000;

// How much of the smaller of two footprints the larger must cover before the
// two count as pictures of the same ground. Scenes that tile an area share
// their edges and a sliver beyond them; scenes that are repeat looks at one
// place share most of it.
export const SCENE_OVERLAP_FRACTION = 0.2;

/**
 * The asset a scene search reads: the collection's STAC-GeoParquet mirror, by
 * the same role-or-key order the tile service resolves it in. Null where the
 * collection publishes none.
 */
export function sceneSearchMirror(stac) {
  const assets = typeof stac?.getAssets === 'function' ? stac.getAssets() : [];
  return pickCollectionMirror(assets);
}

/**
 * Whether this STAC object can be searched for scenes: a collection whose
 * items carry pictures (`item_assets` declares a COG) and which publishes the
 * mirror that lists them. Both halves are needed — a mirror of features is a
 * table to query, and imagery with no mirror has nothing to search.
 */
export function canSceneSearch(stac) {
  if (!stac || stac.type !== 'Collection') {return false;}
  if (!isImageryCollection(stac)) {return false;}
  return Boolean(sceneSearchMirror(stac));
}

/**
 * The collection as a plain STAC document, which is what `imageryProfile`
 * reads. A stac-js object carries the document's own fields, and the copy
 * keeps the reader away from the live object the store holds.
 */
export function collectionDocument(stac) {
  if (!stac) {return null;}
  const raw = typeof stac.toJSON === 'function' ? stac.toJSON() : stac;
  return JSON.parse(JSON.stringify(raw));
}

/**
 * The collection document with the mirror this browser resolved carrying the
 * `collection-mirror` role.
 *
 * `@cngeo/stac` 0.5.0 reads an item table from that role (or from a `data`
 * role beside declared STAC columns), and real catalogs key their mirror
 * correctly while rolling it `stac-items` — the same break portolan-browser
 * widened its own rule for in #177. Rather than keep two rules, the browser
 * resolves the mirror its own way and hands the reader a document that names
 * it the way the reader asks. Nothing else in the document changes, and the
 * copy never goes back to the store.
 */
export function withMirrorRole(document, mirrorKey) {
  if (!document?.assets || !mirrorKey) {return document;}
  const asset = document.assets[mirrorKey];
  if (!asset) {return document;}
  const roles = Array.isArray(asset.roles) ? asset.roles : [];
  if (roles.includes('collection-mirror')) {return document;}
  return {
    ...document,
    assets: { ...document.assets, [mirrorKey]: { ...asset, roles: [...roles, 'collection-mirror'] } },
  };
}

/**
 * A thumbnail URL a card may load. The hrefs in a mirror row are publisher
 * metadata and this one ends up in an `img` element, so only http(s) comes
 * back; anything else gets the placeholder.
 */
export function safeThumbnail(href) {
  if (typeof href !== 'string' || href === '') {return null;}
  try {
    const url = new URL(href);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function geometryRings(geometry) {
  if (geometry?.type === 'Polygon') {return geometry.coordinates;}
  if (geometry?.type === 'MultiPolygon') {return geometry.coordinates.flat();}
  return null;
}

function bboxOfGeometry(geometry) {
  const rings = geometryRings(geometry);
  if (!Array.isArray(rings)) {return null;}
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (const ring of rings) {
    for (const position of ring ?? []) {
      const [x, y] = position ?? [];
      if (!Number.isFinite(x) || !Number.isFinite(y)) {continue;}
      west = Math.min(west, x); east = Math.max(east, x);
      south = Math.min(south, y); north = Math.max(north, y);
    }
  }
  return Number.isFinite(west) && Number.isFinite(south) ? [west, south, east, north] : null;
}

/**
 * The box of a scene, from its own bbox or its footprint. Null where it has
 * neither, or where it crosses the antimeridian — a box that wraps is two
 * boxes, and the callers here (an overlap test and a map fit) want one.
 */
export function sceneBbox(scene) {
  const box = Array.isArray(scene?.bbox) ? scene.bbox : bboxOfGeometry(scene?.geometry);
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) {return null;}
  const [west, south, east, north] = box;
  if (!(west <= east) || !(south <= north)) {return null;}
  return [west, south, east, north];
}

function boxArea(box) {
  return Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
}

/**
 * How much of the smaller of two boxes the other covers, from 0 to 1. Degrees
 * throughout: this compares two footprints of one search, which are neighbours
 * on the globe, so the distortion is the same for both and cancels.
 */
export function overlapFraction(a, b) {
  if (!a || !b) {return 0;}
  const west = Math.max(a[0], b[0]);
  const south = Math.max(a[1], b[1]);
  const east = Math.min(a[2], b[2]);
  const north = Math.min(a[3], b[3]);
  if (!(west < east) || !(south < north)) {return 0;}
  const smaller = Math.min(boxArea(a), boxArea(b));
  if (smaller <= 0) {return 0;}
  return boxArea([west, south, east, north]) / smaller;
}

/**
 * Whether the scenes of a search are repeat looks at the same ground rather
 * than a tiling of it. True as soon as two of them share more than
 * `fraction` of the smaller one.
 *
 * This is what tells a scene archive from a wall-to-wall mosaic without
 * asking the publisher to declare anything. A collection that tiles an area
 * once has one picture per place; a collection of scenes has several, and a
 * mosaic of it can only draw one of them.
 */
export function resultsOverlap(scenes, fraction = SCENE_OVERLAP_FRACTION) {
  const boxes = (scenes ?? []).map(sceneBbox).filter(Boolean);
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (overlapFraction(boxes[i], boxes[j]) > fraction) {return true;}
    }
  }
  return false;
}

/**
 * Whether adding one found scene to the map draws something the map is not
 * already drawing.
 *
 * A collection the tile service renders as a mosaic already has its pixels on
 * screen. Where its scenes overlap, the mosaic shows one of them per place and
 * the others are hidden, so adding a scene is how a reader sees that
 * acquisition. Where they tile instead — a wall-to-wall collection — the mosaic
 * is every pixel there is, and a per-scene layer would redraw what is under it.
 * Selecting a result then moves the map to it and nothing else.
 *
 * With no served mosaic the scene's own file is the only way to its pixels, so
 * a layer is always worth adding.
 */
export function sceneLayersUseful({ hasMosaic = false, scenes = [], overlap = null } = {}) {
  if (!hasMosaic) {return true;}
  if (typeof overlap === 'boolean') {return overlap;}
  return resultsOverlap(scenes);
}

/**
 * Of the scene ids under one point of the map, the one highest in the result
 * list — the scene whose card is nearest the top, not whichever polygon the
 * map drew last. cng-map-widgets#23 settles that a click on the map does what
 * that card does, and this is the same rule on this side.
 */
export function topSceneId(scenes, ids) {
  const wanted = new Set([...(ids ?? [])].filter(id => typeof id === 'string'));
  if (wanted.size === 0) {return null;}
  for (const scene of scenes ?? []) {
    if (wanted.has(scene.id)) {return scene.id;}
  }
  return null;
}

// The loaded modules, so a second open of the panel pays nothing and the
// browser's hyparquet is injected once.
let depsPromise = null;

/**
 * The scene-search modules, with this app's own parquet reader injected into
 * them.
 *
 * `@cngeo/extract-core` loads hyparquet from a CDN by default. The browser
 * bundles its own, and two copies of a parquet reader is both a second
 * download and a second set of caches, so the host's modules are handed over
 * here. `@cngeo/extract-core` is a direct dependency for exactly this call:
 * the injection has to reach the same module instance `@cngeo/stac` reads,
 * which under pnpm's layout means asking for it by name at the same version.
 */
export function loadSceneSearchDeps() {
  if (!depsPromise) {
    depsPromise = (async () => {
      const [stac, maplibre, core, hyparquet, compressors] = await Promise.all([
        import('@cngeo/stac'),
        import('@cngeo/maplibre'),
        import('@cngeo/extract-core'),
        import('hyparquet'),
        import('hyparquet-compressors'),
      ]);
      core.setHyparquetModules({ hyparquet, compressors: compressors.compressors });
      return {
        imageryProfile: stac.imageryProfile,
        ImagerySearch: stac.ImagerySearch,
        mosaicProfile: stac.mosaicProfile,
        createImagerySearchModel: maplibre.createImagerySearchModel,
        areaFromBounds: maplibre.areaFromBounds,
        defaultTimeWindow: maplibre.defaultTimeWindow,
        footprintsGeoJson: maplibre.footprintsGeoJson,
        whereFromFilters: maplibre.whereFromFilters,
      };
    })().catch((err) => {
      // A failed load is not remembered: the panel offers a retry, and the
      // next open of it should try the network again.
      depsPromise = null;
      throw err;
    });
  }
  return depsPromise;
}

// For tests: forget the loaded modules.
export function clearSceneSearchDeps() {
  depsPromise = null;
}
