// The area tools the browser borrows from cng-map-widgets: drawing a polygon,
// editing one vertex by vertex, and searching for a place by name.
//
// None of the three is imported at the top of this module. `loadAreaTools`
// imports them on demand, exactly as utils/sceneSearch.js loads its own, so a
// reader who never asks for an area pays nothing for them — `@cngeo/maplibre`
// pulls in a timeline, a deck.gl loader and a layer manager this browser does
// not use here, and `@cngeo/geocoder-core` brings a parquet reader of its own.
//
// That reader is the reason `@cngeo/geocoder-core` is a direct dependency and
// not merely a transitive one: the gazetteer is a parquet file read over ranged
// requests, and the package fetches hyparquet from a CDN unless a host hands
// over its own. The browser already bundles hyparquet for its own table and map
// layers, so a second copy would be both a second download and a second set of
// caches. The injection has to reach the same module instance the geocoder
// reads, which under pnpm's layout means asking for it by name at the version
// the geocoder asks for.

/**
 * The default place index: the Overture gazetteer mirror.
 *
 * 5.6 million names over five levels, from countries down to localities, so a
 * reader looking for a city finds one — `@cngeo/geocoder-core`'s own default is
 * geoBoundaries, which holds administrative units alone. Neither needs a key
 * and neither is an API: the index is a published parquet file, read over
 * ranged requests, and only the rows a search matches are ever fetched.
 *
 * Overture is ODbL, which is share-alike. The search control states the
 * attribution of whatever index it is given, and the licence tag it shows comes
 * from the index's own manifest. A deployment that would rather not carry the
 * share-alike terms sets `areaSearchIndexUrl` to GEOBOUNDARIES_INDEX_URL below,
 * which is CC-BY, or to null, which takes the search box away.
 */
export const OVERTURE_INDEX_URL
  = 'https://data.source.coop/portolan-mirrors/cn-gazetteer-overture/names/index.json';

/**
 * The CC-BY alternative: geoBoundaries' CGAZ names index, 52,000
 * administrative units with a 3.9 MB table behind it. Documented in
 * docs/options.md as the fallback for `areaSearchIndexUrl`.
 */
export const GEOBOUNDARIES_INDEX_URL
  = 'https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json';

// The loaded modules, so a second draw pays nothing and the browser's
// hyparquet is injected once.
let depsPromise = null;

/**
 * The area-tool modules, with this app's own parquet reader injected into the
 * place search.
 *
 * Returns `{ createDrawTool, createEditTool, GeocoderControl, fitAreaBounds,
 * Geocoder }`.
 */
export function loadAreaTools() {
  if (!depsPromise) {
    depsPromise = (async () => {
      const [maplibre, geocoder, hyparquet, compressors] = await Promise.all([
        import('@cngeo/maplibre'),
        import('@cngeo/geocoder-core'),
        import('hyparquet'),
        import('hyparquet-compressors'),
      ]);
      geocoder.setHyparquetModules({ hyparquet, compressors: compressors.compressors });
      return {
        createDrawTool: maplibre.createDrawTool,
        createEditTool: maplibre.createEditTool,
        fitAreaBounds: maplibre.fitAreaBounds,
        GeocoderControl: maplibre.GeocoderControl,
        Geocoder: geocoder.Geocoder,
      };
    })().catch((err) => {
      // A failed load is not remembered: the next request should try the
      // network again rather than repeat a stale failure for the rest of the
      // session.
      depsPromise = null;
      throw err;
    });
  }
  return depsPromise;
}

// For tests: forget the loaded modules.
export function clearAreaTools() {
  depsPromise = null;
}

/**
 * The shape an `Area` from the drawing, editing or search tools stands for, as
 * plain GeoJSON this browser's own condition model reads.
 *
 * `filterGeometry` is the Area's own name for the shape meant for filtering: the
 * display shape simplified to a bounded area drift, so that a country boundary
 * of a hundred thousand vertices is a predicate an engine can run and a
 * statement a reader can read. It is preferred where the Area carries one, and
 * `geometry` stands in where it does not — which is every shape drawn by hand,
 * and any boundary simple enough to need no simplifying.
 *
 * Whichever it is, it is the shape the condition carries, so the outline on the
 * map is drawn from it too (see `activeArea` in QueryChipsMixin). The reader is
 * never shown one boundary and filtered by another.
 */
export function areaShape(area) {
  if (!area) {return null;}
  return area.filterGeometry ?? area.geometry ?? null;
}
