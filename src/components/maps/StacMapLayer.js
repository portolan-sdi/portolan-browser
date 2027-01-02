import { STACReference } from 'stac-js';
import { PMTiles, SharedPromiseCache } from 'pmtiles';
import { pmtilesProtocol } from './MapMixin.js';
import {
  resolveTileset,
  tilejsonUrl,
  loadVectorTilejson,
  tilejsonLayerNames,
  markTileServerUnusable,
  resolveRasterTileset,
  rasterTilejsonUrl,
  loadRasterTilejson,
  rasterPreset,
  rasterSourceSpec,
  RASTER_NOTICE_ZOOM_IN,
} from '../../utils/tileServer.js';
import {
  resolveRenders, makeRenderTileLoader, renderFromClassification,
  classificationClasses, discreteLegend, assetBands, synthesizeRgbRender, canInheritRender,
  withAssetEmptiness,
} from '../../utils/renders.js';
import { orderedRenderLayers } from '../../utils/renderOrder.js';
import { acceptMultiGeometries, unbandGeojsonLayer } from '../../utils/portolanStyles.js';
import { isZarrAsset } from '../../utils/zarrSource.js';
import { readableZarrAssets } from '../../utils/zarrAssets.js';
import { zarrVariableRefusal } from '../../utils/displayReadiness.js';
import { fetchableAssetHref } from '../../utils/fetchableHref.js';
import { registerGeostationary } from '../../utils/projGeostationary.js';
import {
  makeZarrLayerProps, zarrDescriptors, MAX_CHUNK_AMPLIFICATION, MAX_ZARR_STEP_BACK,
  ZARR_NOTICE_CHUNK_SHAPE, ZARR_NOTICE_CODEC, ZARR_NOTICE_EMPTY, ZARR_NOTICE_ERROR,
  ZARR_NOTICE_NO_GEO, ZARR_NOTICE_ZOOM_IN,
} from '../../utils/zarrLayers.js';
import { openCog } from '../../utils/cogSource.js';
import { allowWebMercatorOverflow } from '../../utils/cogProjection.js';
// Import the @developmentseed/geotiff decode worker via Vite's `?worker` suffix
// (not a side-effect `import`): the library declares `sideEffects: false`, so a
// bare re-export gets tree-shaken to an empty worker in production builds. The
// `?worker` form makes the library's worker module the bundle entry, preserving
// its top-level `self.addEventListener` handler. Vite emits it as a separate
// chunk loaded only when a Worker is constructed. See getDecoderPool / vite.config.
import CogDecoderWorker from '@developmentseed/geotiff/pool/worker?worker';
// parquetShared is hyparquet-free, so importing it statically keeps hyparquet
// out of the map bundle (it stays behind the lazy _loadParquetDeps chunk).
import {
  isLoadableParquetAsset,
  MAX_MAP_FEATURES,
  MAX_MAP_PARQUET_BYTES,
  VECTOR_NOTICE_ERROR,
  VECTOR_NOTICE_REPROJECTION,
  VECTOR_NOTICE_TILE_SERVER,
  VECTOR_NOTICE_TOO_BIG,
  VECTOR_NOTICE_NO_GEOMETRY_IN_ROWS,
  VECTOR_NOTICE_NO_TILES,
  VECTOR_NOTICE_TOO_LARGE,
} from '../../utils/parquetShared.js';
// icebergShared is icebird-free for the same reason: icebird stays behind the
// lazy _loadIcebergDeps chunk.
import {
  icebergField,
  icebergMetadataUrl,
  isLoadableIcebergAsset,
  MAX_ICEBERG_MAP_ROWS,
} from '../../utils/icebergShared.js';
import { completeConditions, conditionsKey } from '../../utils/queryBuilder.js';
// The asset predicates live in utils/mapAssets.js so HrefActions can share
// them (its "Show on map" button must track what this layer renders) without
// importing this module and the map bundle behind it.
import {
  assetHref,
  isCogAsset,
  isPmtilesAsset,
  isXyzVectorAsset,
  isXyzRasterAsset,
  isTileJsonAsset,
  isImageryCollection,
  pickCollectionMirror,
  renderableSources,
  serverRasterTileset,
  hasServerRaster,
} from '../../utils/mapAssets.js';

const sharedCache = new SharedPromiseCache(300);

// A single DecoderPool shared across COGLayers. We decode tiles off the main
// thread via the bundled CogDecoderWorker so codec decompression doesn't block
// the UI. The library's own `defaultDecoderPool()` can't be used because its
// `new Worker(new URL('./worker.js', import.meta.url))` lives inside the dep and
// Vite can't bundle it (the tiles then hang). If the Worker can't be constructed
// (e.g. no `Worker` global, SSR, older browser) we fall back to a worker-less
// pool that decodes on the main thread.
const DECODER_POOL_SIZE = 4;
let _decoderPool = null;
function getDecoderPool(DecoderPool) {
  if (_decoderPool) {return _decoderPool;}
  try {
    _decoderPool = new DecoderPool({
      size: DECODER_POOL_SIZE,
      createWorker: () => new CogDecoderWorker(),
    });
  } catch (err) {
    console.warn('COG decoder worker unavailable; decoding on the main thread', err);
    _decoderPool = new DecoderPool({});
  }
  return _decoderPool;
}

const STAC_SOURCE = 'stac-footprint';
const STAC_FILL_LAYER = 'stac-footprint-fill';
const STAC_LINE_LAYER = 'stac-footprint-line';
const CHILDREN_SOURCE = 'stac-children';
const CHILDREN_FILL_LAYER = 'stac-children-fill';
const CHILDREN_LINE_LAYER = 'stac-children-line';
const CHILDREN_POINT_LAYER = 'stac-children-point';

// Style source types that can never stand in for a collection's data source.
// A raster backdrop or a DEM the publisher shipped in the style document is
// its own thing; only a vector source (or a URL-bearing geojson one) is a
// candidate for being remapped onto a loaded asset.
const SELF_CONTAINED_SOURCE_TYPES = ['raster', 'raster-dem', 'image', 'video'];

// How many decoded parquet FeatureCollections one layer instance retains. The
// working set a basemap switch or a style change needs is one or two; the cap
// exists so the field dimension of the cache key cannot accumulate a copy per
// style the user tries.
const PARQUET_CACHE_MAX = 3;

// How many source URLs one draw asks the tile server's raster index about.
// Each href lands in its own shard of the index, so this is a request budget,
// not a layer cap. A collection's overview, its item mirror and a handful of
// bands fit inside it.
const RASTER_LOOKUP_CAP = 8;

// The footprint tier over a server mosaic: one outline per item of the
// collection, from the same mirror the mosaic is keyed by, so a reader can see
// which scene they are looking at and open it.
const MOSAIC_FOOTPRINT_SOURCE = 'stac-mosaic-footprints';

// The colour the @cngeo seamless layer draws its own footprint tier in. Shared
// so one collection looks the same in either host.
const MOSAIC_FOOTPRINT_COLOR = '#e8590c';

// How far under a mosaic's own maximum zoom the footprint tier starts.
//
// The seamless ladder puts its footprint tier at `itemZoom - 3`, and derives
// `itemZoom` as three-to-six levels under the items' native zoom (@cngeo/stac
// seamless.js). The service sets a mosaic's `maxzoom` from the same gsd, by
// the same formula, so nine levels under `maxzoom` is that number on this
// side of the contract. At nine levels under native resolution a scene is a
// few hundred pixels across: large enough to see and to click.
const FOOTPRINT_TIER_DROP = 9;

// The zoom the footprint tier starts at, from the mosaic's own TileJSON.
//
// Never under the mosaic's `minzoom`: this tier marks up imagery, and
// outlines over a basemap with no imagery under them are a different feature
// (the no-tiles fallback draws those). A document without a zoom range gets
// the defaults a MapLibre raster source would use.
export function footprintTierZoom(fields) {
  const min = typeof fields?.minzoom === 'number' ? fields.minzoom : 0;
  const max = typeof fields?.maxzoom === 'number' ? fields.maxzoom : 22;
  return Math.max(min, max - FOOTPRINT_TIER_DROP);
}

// The footprints of a scene search's answer, over the collection the search
// read. One source, as the imagery-search widget draws its own
// (`cng-layer-imagery-footprints`), in the colour the footprint tier above
// uses, because they outline the same items.
const SCENE_RESULT_SOURCE = 'stac-scene-results';

// The media type a scene's display asset is drawn as. The search hands over a
// GeoTIFF href (`@cngeo/stac` refuses anything else), and the COG list reads
// the type off the asset it is given.
const SCENE_ASSET_TYPE = 'image/tiff; application=geotiff; profile=cloud-optimized';

// What `_syncCogLayers` answers when another draw superseded it. The run then
// stops before it opens anything, so its caller cannot read the outcome of an
// open from the props cache. A caller that waits on one descriptor — only
// `addSceneLayer` does — asks again instead of reporting a failure.
const SYNC_SUPERSEDED = 'superseded';

// A scene's id in the raster list. Prefixed so a scene and a collection asset
// of the same name cannot collide in the layer picker or the props cache.
function sceneDescriptorId(sceneId) {
  return `scene:${sceneId}`;
}

// GeoParquet asset hrefs come straight from untrusted STAC metadata and are
// downloaded whole, so only http(s) is allowed — a `data:` URL would inline
// an arbitrary payload and skip the HEAD size probe entirely. Relative URLs
// are fine: they resolve against the page origin (a fixed base keeps the
// check working where `location` is absent, e.g. unit tests in node).
function isHttpHref(url) {
  try {
    const base = typeof location !== 'undefined' ? location.href : 'http://localhost/';
    const protocol = new URL(url, base).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

// A raster that reads as an overlay rather than a picture: one band of
// metadata, or classification classes. Drawn above the pictures when the item
// declares no order of its own.
function isOverlayAsset(asset) {
  return assetBands(asset).length === 1 || classificationClasses(asset).length > 0;
}

// Pick the cheapest COG asset to display. Prefers display-optimized assets:
// the `visual`/`overview` role, Web Mercator (EPSG:3857 → no client reprojection),
// and an 8-bit data type (cheap decode). Higher score wins; ties keep input order.
function pickDisplayAsset(cogAssets) {
  const score = (a) => {
    let s = 0;
    const roles = a.roles || [];
    if (roles.includes('visual')) {s += 8;}
    if (roles.includes('overview')) {s += 4;}
    const code = a['proj:code'] || a.proj_code;
    if (code === 'EPSG:3857') {s += 2;}
    const dtype = assetBands(a)[0]?.data_type;
    if (dtype === 'uint8') {s += 1;}
    return s;
  };
  return [...cogAssets].sort((a, b) => score(b) - score(a))[0];
}

// A near-global dataset spans most of the world's longitude. At the zoom that
// fits such bounds the web-mercator map repeats horizontally and the full
// latitude range fits the viewport, which locks vertical panning. We detect
// this from the bbox alone (driven by longitude span) so fit() can start a
// couple of zoom levels in instead.
export function isGlobalBbox(bbox) {
  if (!Array.isArray(bbox) || bbox.length < 4) {return false;}
  const lonSpan = Math.abs(bbox[2] - bbox[0]);
  return lonSpan >= 300;
}

// The bounding box [west, south, east, north] of the geometries in a GeoJSON
// FeatureCollection, or null when no feature has a coordinate. The map fits a
// query result to this box.
export function featureCollectionBbox(collection) {
  let xmin = Infinity;
  let ymin = Infinity;
  let xmax = -Infinity;
  let ymax = -Infinity;
  const visit = (coords) => {
    if (!Array.isArray(coords)) {return;}
    if (typeof coords[0] === 'number') {
      const [x, y] = coords;
      if (!Number.isFinite(x) || !Number.isFinite(y)) {return;}
      if (x < xmin) {xmin = x;}
      if (x > xmax) {xmax = x;}
      if (y < ymin) {ymin = y;}
      if (y > ymax) {ymax = y;}
      return;
    }
    for (const part of coords) {visit(part);}
  };
  const visitGeometry = (geometry) => {
    if (!geometry) {return;}
    if (Array.isArray(geometry.geometries)) {
      for (const member of geometry.geometries) {visitGeometry(member);}
      return;
    }
    visit(geometry.coordinates);
  };
  for (const feature of collection?.features ?? []) {visitGeometry(feature?.geometry);}
  return xmin === Infinity ? null : [xmin, ymin, xmax, ymax];
}

function cogKey(asset) {
  return asset.getKey?.() ?? asset.key;
}


// The layer picker lists at most this many COG overlays. "Show on map" for a
// COG beyond the cap swaps it in, evicting the last (non-active) listed entry.
// Listing is cheap (a descriptor decodes only once it is switched on), so the
// cap keeps the picker readable rather than bounding memory. Dropped entries
// are counted (see getCogOverflowCount).
const COG_LAYER_CAP = 16;

// The same cap over a store's variables.
//
// A Zarr store names one variable per measurement, and a weather archive names
// twenty-five of them. Listing them all is cheap, but the picker stops being
// readable and every entry switched on costs a 64 MB tile cache and sixteen
// requests in flight, so the Zarr variables are counted against the COG cap
// too.
//
// A visible descriptor is kept whatever the cap says: it is either the
// variable the user selected or the one the render was written for, and
// dropping it would leave the map blank with a layer switched on. The rest
// fill what is left of the cap in list order.
//
// The cap is shared with the COGs the picker already lists, not granted again:
// one picker has one budget, and counting the variables against a cap of their
// own listed sixteen of them beside sixteen COGs.
//
// @param listed How many entries the picker already holds.
// @returns The descriptors to list, and how many were left out.
function capZarrList(list, listed = 0) {
  const cap = Math.max(0, COG_LAYER_CAP - listed);
  if (list.length <= cap) {return { descriptors: list, overflow: 0 };}
  const kept = [];
  let budget = cap - list.filter(d => d.visible).length;
  for (const descriptor of list) {
    if (descriptor.visible) {
      kept.push(descriptor);
    } else if (budget > 0) {
      kept.push(descriptor);
      budget--;
    }
  }
  return { descriptors: kept, overflow: list.length - kept.length };
}

// Normalize a PMTiles source URL for comparison. Strips the `pmtiles://`
// prefix and resolves relative URLs to absolute so that a style source URL
// can be matched against a loaded source's URL regardless of form.
//
// `base` is the URL the relative form should resolve against. For a style
// document that is the style's own href — formats.md specifies
// `sources.data.url` as "the relative path from `styles/` to the data", so
// `pmtiles://../x.pmtiles` is relative to the style file, not to the page.
// Resolving against the page URL (the old behaviour, and still the fallback
// for loaded sources, whose URLs MapLibre has already absolutized) points at
// the browser's own origin and matches nothing.
// The base is itself resolved against the page first, because it is often
// relative. A catalog reached through a root-relative `catalogUrl` gives its
// documents root-relative hrefs, so the style's own href arrives here as
// `/catalog/C/styles/x.json`. `new URL(relative, relativeBase)` throws, and
// swallowing that left the URL unresolved -- which does not fail loudly, it
// falls through to matching sources by position. For an item with one PMTiles
// archive that is invisible; for one with two it binds the style to the wrong
// archive, and MapLibre rejects the layer with "Source layer does not exist".
function normalizePmtilesUrl(url, base) {
  if (typeof url !== 'string' || url === '') {return null;}
  let u = url.startsWith('pmtiles://') ? url.slice('pmtiles://'.length) : url;
  const page = typeof window !== 'undefined' ? window.location.href : undefined;
  let against = page;
  if (base) {
    try {
      against = new URL(base, page).href;
    } catch {
      against = page;
    }
  }
  try {
    u = new URL(u, against).href;
  } catch {
    /* leave as-is if it can't be resolved */
  }
  return u;
}

// Feature count declared in STAC metadata (asset first, then its collection/
// item via stac-js getMetadata fallback). Lets the size gate run without
// touching the parquet file at all. Null when nothing is declared.
// `geoparquet:feature_count` is a Portolan-catalog convention (this browser
// is Portolan's STAC Browser fork), not a published STAC extension field;
// the published equivalent is the table extension's `table:row_count`, which
// is read first. The panel's feature-count helper shares this precedence, so
// the map and the panel report one count for the same collection.
function declaredFeatureCount(asset) {
  const count = asset['table:row_count']
    ?? asset['geoparquet:feature_count']
    ?? asset.getMetadata?.('table:row_count')
    ?? asset.getMetadata?.('geoparquet:feature_count');
  return typeof count === 'number' ? count : null;
}

function declaredFileSize(asset) {
  const size = asset['file:size'] ?? asset.getMetadata?.('file:size');
  return typeof size === 'number' ? size : null;
}

// Prefer TileJSON > XYZ > PMTiles. If a server-rendered tile endpoint exists,
// drop the PMTiles asset so we only load one set of tiles.
function preferredTileAssets(assets) {
  const tilejson = assets.filter(isTileJsonAsset);
  const xyz = assets.filter(isXyzVectorAsset);
  if (tilejson.length > 0 || xyz.length > 0) {
    return [...tilejson, ...xyz];
  }
  return assets.filter(isPmtilesAsset);
}

// The raster tilesets to draw, as `{ asset, record }` pairs. `record` is the
// rendering the service resolved for the asset — its record, the preset, and
// the raster TileJSON — or null where the asset itself names an XYZ raster
// template, a publisher's own endpoint, which wins over the service exactly
// as its vector endpoint does.
//
// `serverRasters` is href -> rendering, as _resolveServerRasters resolved it.
// An asset that is in it is drawn by the service and not decoded in the
// browser (see hasServerRaster); a mosaic keyed by the collection's item
// mirror draws as well, and replaces nothing, because the overview COG beside
// it is the low-zoom tier of the same ladder rather than a second copy of it.
function preferredRasterTileAssets(assets, serverRasters) {
  const declared = assets.filter(isXyzRasterAsset).map(asset => ({ asset, record: null }));
  const served = serverRasters
    ? assets
      .filter(asset => !isXyzRasterAsset(asset))
      .map(asset => ({ asset, record: serverRasterTileset(asset, serverRasters) }))
      .filter(entry => entry.record)
    : [];
  return [...declared, ...served];
}

// The assets whose URL is `target`, or all of them when none matches.
function onlyTarget(assets, target, urlOf) {
  if (!target) {return assets;}
  const matches = assets.filter(asset => urlOf(asset) === target);
  return matches.length > 0 ? matches : assets;
}

// The render-priority policy, defined once for both setAssets and
// autoLoadVisualAssets: tiles beat Iceberg, and Iceberg beats GeoParquet. When
// any tile asset exists (ranked TileJSON > XYZ > PMTiles by
// preferredTileAssets), only tiles render. Otherwise a readable Iceberg table
// renders its first rows and GeoParquet is skipped, because the table already
// represents the Parquet files. GeoParquet is the fallback when neither exists.
//
// A query the reader runs overrides that order. The tiles and the first rows
// show the whole table, so they cannot show a filtered result. `query.format`
// is the format of the table the reader queried, 'iceberg' or 'parquet', or
// null when no query is on. That format alone renders, with the query applied.
// A query for a format with no readable asset changes nothing.
//
// `query.icebergTarget` and `query.parquetTarget` name the table or file that
// the data preview shows, by the URL the loaders read. When an asset matches,
// the map draws that asset and no other, so the map and the preview show the
// same data. A GeoParquet query on a file that no asset names, such as one
// partition of a `partition:glob`, draws that file directly.
// `serverRasters` adds the raster channel: href -> the tile server's raster
// record. Raster tiles rank with the vector tiles rather than against them —
// the two draw different data — and they suppress a client-side read of the
// same collection for the reason the tiles do: a server-rendered picture of
// the whole collection shows more than a capped read of one file can.
function preferredVisualAssets(assets, query = {}, serverRasters = null) {
  const { format = null, icebergTarget = null, parquetTarget = null } = query;
  const icebergs = () => onlyTarget(assets.filter(isLoadableIcebergAsset), icebergTarget, icebergMetadataUrl);
  const parquets = () => onlyTarget(assets.filter(isLoadableParquetAsset), parquetTarget, fetchableAssetHref);
  const none = { tileAssets: [], rasterTileAssets: [], icebergAssets: [], parquetAssets: [] };
  if (format === 'iceberg') {
    const icebergAssets = icebergs();
    if (icebergAssets.length > 0) {return { ...none, icebergAssets };}
  } else if (format === 'parquet') {
    let parquetAssets = parquets();
    const named = parquetAssets.some(asset => fetchableAssetHref(asset) === parquetTarget);
    if (!named && parquetTarget && isHttpHref(parquetTarget)) {
      parquetAssets = [{ href: parquetTarget, type: 'application/vnd.apache.parquet', roles: ['data'] }];
    }
    if (parquetAssets.length > 0) {return { ...none, parquetAssets };}
  }
  const tileAssets = preferredTileAssets(assets);
  const rasterTileAssets = preferredRasterTileAssets(assets, serverRasters);
  const drawsTiles = tileAssets.length > 0 || rasterTileAssets.length > 0;
  const icebergAssets = drawsTiles ? [] : icebergs();
  // isLoadableParquetAsset, not isParquetAsset: the direct renderer downloads
  // one file, so a glob asset stays off the map and in the table preview.
  const parquetAssets = drawsTiles || icebergAssets.length > 0 ? [] : parquets();
  return { tileAssets, rasterTileAssets, icebergAssets, parquetAssets };
}

// What a selection draws, so a layer can tell whether a query changes it.
function renderKind({ tileAssets, rasterTileAssets = [], icebergAssets, parquetAssets }) {
  if (tileAssets.length > 0 || rasterTileAssets.length > 0) {return 'tiles';}
  if (icebergAssets.length > 0) {return 'iceberg';}
  return parquetAssets.length > 0 ? 'parquet' : 'none';
}

export default class StacMapLayer {
  constructor(map, options = {}) {
    this.map = map;
    this.options = options;
    this.stac = null;
    this.children = null;
    this.assets = null;
    this.layerIds = [];
    this.sourceIds = [];
    // How many times this instance has changed its own layer set. A host that
    // lists the layers reads it to tell that its snapshot is stale. Vue holds
    // this object with markRaw, so the property is not reactive and the host
    // needs `onLayersChanged` to learn when to look. See MapView.
    this.revision = 0;
    this._onLayersChanged = options.onLayersChanged || null;
    // getDataLayerIds answers once per revision. The hover card asks for every
    // pointer frame, and the answer only changes with the layer set.
    this._dataLayerIds = null;
    this._cogList = [];
    // The scenes a reader added from the scene search, in the same descriptor
    // shape as the COG list and drawn by the same deck overlay. Kept apart
    // from it because the two have different lifetimes: the COG list is
    // rebuilt by every draw of the collection, while a scene stays on the map
    // until the reader takes it off.
    this._sceneList = [];
    // The footprints of the current scene-search answer, and the layers that
    // draw them. The GeoJSON is kept so a basemap change can put them back.
    this._sceneFootprints = null;
    this._sceneFootprintLayerIds = [];
    // COG assets the layer picker had to leave out (see COG_LAYER_CAP).
    this._cogOverflow = 0;
    // The notice currently on the map, and whether a Zarr refusal is what put
    // it there. See _postNotice.
    this._activeNotice = null;
    this._zarrRefusalShown = false;
    // COG id -> a promise of its COGLayer props. The promise, not the resolved
    // props, so two overlapping syncs share one header open: the second finds
    // the first's entry and awaits it instead of opening the COG again. An
    // open that fails deletes its entry, so the next sync retries it.
    this._cogLayerCache = new Map();
    // Bumped by every _syncCogLayers call. A run whose number is no longer the
    // current one was superseded while it awaited, and stops. The overlay
    // epoch does not cover this: setCogVisible toggles a layer without any
    // teardown, so it never bumps the epoch.
    this._cogSyncSeq = 0;
    // True when the last sync failed to open at least one visible COG. setAssets
    // reads it, so a failed run does not record its signature as a success.
    this._cogSyncFailed = false;
    // Zarr layers held back below their minimum zoom, and the one map listener
    // that re-checks them as the user zooms. See _noticeZarrZoom.
    this._zarrHeld = [];
    // Surviving Zarr asset -> the keys of every duplicate listing it stands
    // for, as the last _collectZarrAssets left it. See dedupeZarrAssets.
    this._zarrAliasKeys = null;
    this._zarrZoomHandler = null;
    this._zarrZoomNoticeShown = false;
    // What the reader picked in the store drawer: `{ asset, variable, pins }`
    // as ZarrViewer emits it, or null while they have picked nothing. An
    // explicit pick beats every automatic choice the list-building makes. See
    // setZarrSelection.
    this._zarrSelection = null;
    // How many slices back from its default each Zarr layer's time pin has
    // been walked, because the head of that axis decoded empty. Keyed by
    // descriptor id. See _stepZarrPinBack.
    this._zarrStepBack = new Map();
    // The walk that ran out of slices, as the notice it owes, keyed by
    // descriptor id. Kept rather than posted once, because the one message
    // explaining a blank map must outlive the next sync. See
    // _zarrEmptyNotice.
    this._zarrEmpty = new Map();
    // Re-asks the store whether its head slice is written once the reader has
    // moved the camera somewhere else. Registered only while a walk is in
    // effect.
    this._zarrStepResetHandler = null;
    // Where the camera stood when the walk in effect began, as the coarse mark
    // _zarrCameraMark makes of it. A `moveend` that lands on the same mark is
    // the same view, and re-asking the store there would be free of charge to
    // nobody. See _armZarrStepReset.
    this._zarrStepCamera = null;
    // How many steps are rebuilding right now, and whether a camera move
    // arrived while they were. A walk mid-flight is not interrupted: it is let
    // finish and then reconsidered, so a reset cannot strand it on a stale
    // step. See _stepZarrPinBack.
    this._zarrStepPending = 0;
    this._zarrStepRecheck = false;
    // The same hold for a server-rendered raster tileset, which draws nothing
    // below its TileJSON's `minzoom`. See _noticeRasterZoom. This is the seam
    // the seamless raster layer takes over: it will switch tiers at that zoom
    // instead of reporting it, once the @cngeo layer lands.
    this._rasterHeld = [];
    this._rasterZoomHandler = null;
    this._rasterZoomNoticeShown = false;
    // Source href -> the tile server's raster record for it, for the assets
    // this layer has resolved. `_serverRasterProbes` is the one probe per
    // href, resolved or not, so a redraw re-reads nothing: whether the service
    // renders an asset is a fact about the asset, not about this draw.
    this._serverRasters = {};
    this._serverRasterProbes = new Map();
    // The footprint tier over a mosaic: the layers it owns, and one read of
    // each mirror it has drawn. The cache is per layer instance, as the
    // parquet cache is, because a redraw of one collection wants the same
    // outlines it had.
    this._mosaicFootprintLayerIds = [];
    this._footprintCache = new Map();
    // The read in flight, for a test to await. Production never awaits it:
    // see _addMosaicFootprints.
    this._footprintPending = null;
    // Called once the footprint tier is on the map, so a host can bind the
    // click and hover handlers its layers need. MapView passes one.
    this._onMosaicFootprints = options.onMosaicFootprints || null;
    // Called when a served mosaic of the collection's own items goes on the
    // map, whether or not the footprint tier follows it. The two are separate
    // facts: the tier reads the mirror and can refuse it (a CRS the map cannot
    // draw, a file over the byte cap), while the pixels are already there. A
    // host that asks "does this collection draw wall to wall?" wants this one.
    this._onMosaic = options.onMosaic || null;
    this._assetsSig = null;
    this._deckOverlay = null;
    this._overlayLayerIds = [];
    this._overlaySourceIds = [];
    this._overlayAssetMeta = [];
    // source id -> the PMTiles archive URL the source stands for. A
    // tile-server source carries a TileJSON URL, not a `pmtiles://` one, so
    // the style matcher in applyGlStyle cannot find it by its own URL. This
    // map keeps the archive URL a collection's style refers to, on both the
    // tile-server path and the direct PMTiles path.
    this._sourceArchiveHref = {};
    // Source ids the central tile server serves, and the one map listener
    // that watches them for tile errors. See _watchTileServerErrors.
    this._tileServerSourceIds = new Set();
    this._tileServerErrorHandler = null;
    // sourceId -> the layer ids currently on the map for it. Ownership is
    // explicit because style-authored ids follow no naming convention of ours.
    this._overlayLayerIdsBySource = new Map();
    // Asset URL -> the visibility the user chose in the layer control. It
    // survives teardown: a basemap or style switch rebuilds every overlay
    // layer, and each rebuild would otherwise show every asset again.
    this._overlayVisibility = new Map();
    // URLs of the assets the active style binds to. It also survives teardown,
    // so a rebuild picks the same default asset before the style re-binds.
    this._styledAssetKeys = new Set();
    // `${url}\n${fields}` → loadGeoJsonFromParquet result, for successful and
    // over-cap results (both deterministic per key); errors are never cached
    // so a transient failure can be retried. Lives for the lifetime of this
    // layer instance (like _cogLayerCache), so readdAfterStyleChange — which
    // re-runs setAssets on the same instance — re-renders from memory
    // instead of re-downloading and re-decoding the file. Bounded by
    // PARQUET_CACHE_MAX in insertion order: entries are whole decoded
    // FeatureCollections, and the field dimension of the key means one URL
    // can occupy several of them.
    this._parquetResultCache = new Map();
    // Same key → { promise, controller } for a download still in flight, so a
    // second run wanting the identical bytes joins it rather than starting
    // over. A basemap switch tears down and re-runs setAssets with the same
    // URLs and the same fields; aborting there would throw away a nearly
    // complete multi-MB fetch and restart it from byte zero. Entries are
    // aborted only when nothing wants them any more (_abortInflightParquet).
    this._parquetInflight = new Map();
    // The rows of an Iceberg table the map draws: a page, as the rows to skip,
    // of the rows that match a SQL condition, as the table stood at a snapshot.
    // An empty snapshot id means the default one, which the loader works out from
    // the asset. The data preview pages, filters and time travels the table and
    // tells the layer (setIcebergView). `_icebergDrawnView` is the
    // view the source holds now, so a change that arrives during the first draw
    // is not lost. `_icebergPageSeq` marks the newest request, and an older one
    // that finishes late is dropped.
    this._icebergOffset = 0;
    this._icebergWhere = '';
    this._icebergSnapshotId = '';
    // The ORDER BY the preview read the table with, already compiled. The map
    // and the table are two reads of one engine, so an incomplete set ordered
    // one way and drawn the other shows different rows in the two places.
    this._icebergOrderBy = '';
    // The rows the preview holds now, which says whether the map draws a
    // query at all. Recorded whether or not the box is set, so the box can
    // draw the set the preview already has (see setQueryRows).
    this._icebergResult = null;
    // Rows of the table the map draws. The preview scrolls, and the map grows
    // with it, so this follows the rows the preview holds rather than staying
    // at one page. Capped by MAX_ICEBERG_MAP_ROWS, as every read of the table
    // is. Part of the view key: more rows are other rows to draw.
    this._icebergMaxRows = MAX_ICEBERG_MAP_ROWS;
    this._icebergDrawnView = this._icebergViewKey();
    this._icebergPageSeq = 0;
    // The conditions of a GeoParquet query, as the viewer builds them. An empty
    // list means no query. `_renderedKind` is what the last setAssets drew, and
    // `_autoStac` is the STAC object when autoLoadVisualAssets chose the assets,
    // so a query can redraw with the assets the new priority picks.
    this._parquetConditions = [];
    // The working set a GeoParquet preview last handed over: the rows of one
    // explicit query run, as a FeatureCollection the viewer built, with the
    // generation that names the run. Null means no query is on the map. The
    // map draws this collection as it is — it reads no file of its own, so a
    // working set that spans partitions, or that no condition narrowed, draws
    // as readily as a filtered one.
    this._parquetResult = null;
    // The URLs of the table and the file that the data previews show. See
    // preferredVisualAssets.
    this._icebergTarget = null;
    this._parquetTarget = null;
    this._renderedKind = 'none';
    // `_lastQueried` is the format the reader queried last, 'iceberg' or
    // 'parquet', or null before any query. The tiles draw first. While
    // `_showQueries` is set, the last query draws in place of the tiles, until
    // the reader clears it. `_showQueries` is the "Show on map" box of the data
    // previews. Without tiles the box does not show, and the map draws the last
    // query always. See _queriesShown.
    this._showQueries = true;
    this._lastQueried = null;
    // True from clearForQuery until the next setAssets, while the map holds no data.
    this._clearedForQuery = false;
    // The key of the query result that the map last zoomed to, or null. The map
    // zooms to a query result once, so a basemap switch or a page of the same
    // query does not move the map again. See _fitQueryResult.
    this._fittedQueryKey = null;
    // True from clearForQuery until the preview reports the result or the
    // failure of the query. See _takeRerun.
    this._queryPending = false;
    // True from the result of a rerun until the map zooms to it. A rerun of the
    // same query zooms again. A failed rerun keeps the camera, and so does a
    // redraw while the rerun reads, such as a basemap switch.
    this._refitQuery = false;
    // The rows the map draws for the current query, as the FeatureCollection
    // the last draw or refresh put in the source. "Zoom to results" reads its
    // bounds, which no spatial aggregate of the engine gives us.
    this._drawnQueryCollection = null;
    // The feature the pointer or a hovered row marks, by feature id, so the
    // state can be cleared before the next one is set.
    this._hoveredQueryFeature = null;
    this._autoStac = null;
    this._overlayEpoch = 0;
    this._glStyleLayerIds = [];
    this._glStyleSourceIds = [];
    this._activeGlStyle = null;
    this._activeGlStyleBaseUrl = null;
    this._glStyleApplyCount = 0;
    // Attribute columns the collection's styles read, so a GeoParquet asset
    // rendered directly carries the properties those styles match on. Set by
    // MapView (see setStyleFields / expectStyleFields).
    this._styleFields = [];
    this._styleFieldsReady = null;
    this._resolveStyleFields = null;
  }

  // Declare that style fields are coming, so a parquet read cannot start
  // before it knows which columns to keep.
  //
  // The dependency used to be temporal — "MapView happens to call
  // setStyleFields first" — which several callers can defeat: the `assets`
  // watcher, and MapMixin's unawaited initial basemap load reaching
  // readdAfterStyleChange. Losing that race is not a transient glitch: the
  // attribute-less FeatureCollection is cached, `_assetsSig` is recorded, and
  // every later setAssets no-ops on the idempotency guard, so the collection
  // stays unstyled for the life of the layer.
  //
  // Call synchronously, before any await. Every path that then fails to
  // produce fields MUST still call setStyleFields([]) or the read waits
  // forever — see MapView.loadStyles, whose early returns all do.
  expectStyleFields() {
    if (this._styleFieldsReady) {return;}
    this._styleFieldsReady = new Promise(resolve => { this._resolveStyleFields = resolve; });
  }

  // The attribute names the collection's styles read. A data preview asks for
  // them so the features it hands over carry the properties the active style
  // paints by, and no more: a working set of thirty thousand rows times every
  // column of a wide table is a copy of the table nobody looks at.
  styleFields() {
    return [...this._styleFields];
  }

  /**
   * Resolves once the field set is settled, for a caller that builds features
   * for the map and needs to know which attributes to carry.
   *
   * A data preview can hand over a working set before MapView has read the
   * collection's styles, which it does on mount. The features would then carry
   * no attributes at all and every data-driven expression in the style would
   * paint its fallback. Waiting here costs nothing once the fields are known.
   */
  awaitStyleFields() {
    return this._styleFieldsReady ?? Promise.resolve();
  }

  // The union of attribute names referenced by the collection's styles (see
  // utils/portolanStyles.extractStyleFields).
  setStyleFields(fields) {
    const next = Array.isArray(fields) ? [...fields].sort() : [];
    const changed = next.join(',') !== this._styleFields.join(',');
    this._styleFields = next;
    // Belt and braces for a read that already happened with a different field
    // set: drop the idempotency signature so the next setAssets rebuilds
    // rather than no-opping on an attribute-less result.
    if (changed) {this._assetsSig = null;}
    this.releaseStyleFields();
  }

  // Let a waiting parquet read proceed without changing the field set — used
  // by every path that ends without producing fields. Idempotent, and a no-op
  // once the fields have been set.
  releaseStyleFields() {
    this._resolveStyleFields?.();
    this._resolveStyleFields = null;
  }

  setStac(stac) {
    // The reader's pick belongs to the entity whose drawer they made it in.
    // Cleared here rather than in _removeCogLayers, which a restyle re-runs
    // for the same entity and must not forget it. Two collections keying a
    // store as `data` or `zarr` is the common case, so without this the
    // previous entity's variable and pins would apply to the next one for the
    // window before its drawer mounts and emits.
    if (stac !== this.stac) {this._zarrSelection = null;}
    this.stac = stac;
    this._clearLayers();

    if (!stac) {return;}

    const geojson = stac.toGeoJSON();
    if (!geojson) {return;}

    let featureCollection;
    if (geojson.type === 'FeatureCollection') {
      featureCollection = geojson;
    } else if (geojson.type === 'Feature') {
      featureCollection = { type: 'FeatureCollection', features: [geojson] };
    } else {
      featureCollection = { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: geojson, properties: {} }] };
    }

    featureCollection.features = featureCollection.features.filter(f => f.geometry);
    if (featureCollection.features.length === 0) {return;}

    this._addSource(STAC_SOURCE, { type: 'geojson', data: featureCollection });

    this._addLayer({
      id: STAC_FILL_LAYER,
      type: 'fill',
      source: STAC_SOURCE,
      paint: {
        'fill-color': '#4163cc',
        'fill-opacity': 0.1,
      },
    });

    this._addLayer({
      id: STAC_LINE_LAYER,
      type: 'line',
      source: STAC_SOURCE,
      paint: {
        'line-color': '#4163cc',
        'line-width': 2,
      },
    });

  }

  async autoLoadVisualAssets(stac) {
    if (!stac || typeof stac.getAssets !== 'function') {return;}
    // renderableSources, not getAssets: a Portolan collection is required to
    // register its PMTiles through a `rel: "pmtiles"` link and may publish no
    // matching asset, and then the link is the only place the tiles appear.
    // The raster probe below filters to COG and Zarr assets, so the extra
    // PMTiles entries never reach the tile server lookup.
    const assets = renderableSources(stac);
    // `stac` rather than `this.stac`: this call chooses the assets of the STAC
    // object it was handed, which on a navigation is not yet the one the layer
    // holds. See _rasterLookupCandidates.
    const pendingRasters = this._pendingServerRasters(assets, stac);
    const serverRasters = pendingRasters ? await pendingRasters : this._serverRasters;
    const { tileAssets, rasterTileAssets, icebergAssets, parquetAssets } =
      preferredVisualAssets(assets, this._query(), serverRasters);
    // Tiles and raster tiles draw together: a vector tileset and a mosaic of
    // the same collection are different data, so one does not stand in for
    // the other. setAssets ranks the list again and reaches the same answer.
    const tiles = [...tileAssets, ...rasterTileAssets.map(entry => entry.asset)];
    const visualAssets = [tiles, icebergAssets, parquetAssets].find(list => list.length > 0) ?? [];
    if (visualAssets.length > 0) {
      this._autoStac = stac;
      await this.setAssets(visualAssets, { auto: true, stac });
    }
  }

  setChildren(children) {
    this.children = children;
    this._removeLayersById([CHILDREN_FILL_LAYER, CHILDREN_LINE_LAYER, CHILDREN_POINT_LAYER]);
    this._removeSourceById(CHILDREN_SOURCE);

    if (!children) {return;}

    const geojson = children.toGeoJSON();
    if (!geojson) {return;}

    const featureCollection = geojson.type === 'FeatureCollection'
      ? geojson
      : { type: 'FeatureCollection', features: [geojson] };

    const items = children.isItemCollection
      ? children.features
      : children.collections;

    for (let i = 0; i < featureCollection.features.length; i++) {
      const feature = featureCollection.features[i];
      if (!feature.properties) {feature.properties = {};}
      feature.properties._stacIndex = i;
      const item = items?.[i];
      if (item) {
        feature.properties._stacId = item.id;
        feature.properties._stacTitle = item.getMetadata?.('title') || item.id;
      }
    }

    featureCollection.features = featureCollection.features.filter(f => f.geometry);
    if (featureCollection.features.length === 0) {return;}

    this._addSource(CHILDREN_SOURCE, { type: 'geojson', data: featureCollection });

    this._addLayer({
      id: CHILDREN_FILL_LAYER,
      type: 'fill',
      source: CHILDREN_SOURCE,
      filter: ['==', '$type', 'Polygon'],
      paint: {
        'fill-color': '#4163cc',
        'fill-opacity': 0.15,
      },
    });

    this._addLayer({
      id: CHILDREN_LINE_LAYER,
      type: 'line',
      source: CHILDREN_SOURCE,
      filter: ['any', ['==', '$type', 'Polygon'], ['==', '$type', 'LineString']],
      paint: {
        'line-color': '#4163cc',
        'line-width': 1.5,
      },
    });

    this._addLayer({
      id: CHILDREN_POINT_LAYER,
      type: 'circle',
      source: CHILDREN_SOURCE,
      filter: ['==', '$type', 'Point'],
      paint: {
        'circle-radius': 4,
        'circle-color': '#4163cc',
        'circle-stroke-color': '#fff',
        'circle-stroke-width': 1,
      },
    });
  }

  // `stac` names the STAC object the assets were chosen from, for a caller
  // that holds one this layer has not been given yet. Only the raster probe
  // reads it, and only to widen its batch to the right collection — see
  // _rasterLookupCandidates. Every other caller leaves it out and gets
  // `this.stac`.
  async setAssets(assets, { auto = false, stac = null } = {}) {
    // A caller that names the assets ends the automatic choice of them.
    if (!auto) {this._autoStac = null;}
    this._clearedForQuery = false;
    // Idempotent: MapView calls this from both addStacLayer() and the `assets`
    // watcher, which would otherwise tear down and recreate the deck overlay and
    // abort in-flight COG tiles. Skip when the asset set is unchanged.
    const sig = (assets || []).map(a => assetHref(a)).sort().join('|');
    if (sig && sig === this._assetsSig) {return;}

    // The layer owns the vector-fallback notice's full lifecycle: clear it at
    // the start of every real run (synchronously, before any await, so it is
    // current-epoch by construction) and let _addParquetAssets re-emit at the
    // end of the run if this run's assets warrant one. Without this, a stale
    // "too large"/error banner from a previous run would outlive the state it
    // described (e.g. after switching to a tile asset, or after a retry
    // succeeds). Skipped-by-signature calls above never reach this: their
    // previous successful run's notice still describes the current map.
    this._postNotice(null);

    this.assets = assets;
    this._removeCogLayers();
    this._removeOverlayLayers();

    if (!assets || assets.length === 0) {
      // The teardown above took the deck overlay with it, and the scenes a
      // reader added are not this collection's assets: nothing below would
      // put them back, so they are redrawn here.
      if (this._sceneList.length > 0) {await this._syncCogLayers(this._overlayEpoch);}
      return;
    }

    // Captured synchronously, right after this call's own teardown bumped it:
    // any later setAssets teardown bumps it again, marking this run stale.
    // The epoch is re-checked after every awaited stage: a stage's internal
    // stale-epoch bail only exits that stage, so without these checks a
    // superseded run would resume here and keep mutating (e.g. rebuild the
    // COG list from its stale asset set) on top of the newer call's state.
    const epoch = this._overlayEpoch;
    // preferredVisualAssets holds the render-priority policy: icebergAssets is
    // empty whenever a tile asset exists, and parquetAssets is empty whenever a
    // tile or Iceberg asset exists. At most one of the two lists is non-empty,
    // so one call handles whichever applies. A single call also keeps the
    // in-flight bookkeeping in one place: an empty list aborts every read.
    //
    // The raster branch of the tile server's lookup is read first, because the
    // ranking depends on it: an asset the service renders is drawn from its
    // tiles instead of being decoded here. The read is one small shard per
    // href, shared with the vector branch and memoised per href, so a redraw
    // pays nothing for it.
    const pendingRasters = this._pendingServerRasters(assets, stac ?? this.stac);
    const serverRasters = pendingRasters ? await pendingRasters : this._serverRasters;
    if (epoch !== this._overlayEpoch) {return;}
    const preferred = preferredVisualAssets(assets, this._query(), serverRasters);
    const { tileAssets, rasterTileAssets, icebergAssets, parquetAssets } = preferred;
    this._renderedKind = renderKind(preferred);
    await this._addTileAssets(tileAssets, epoch);
    if (epoch !== this._overlayEpoch) {return;}
    this._addRasterTileAssets(rasterTileAssets);
    const parquetLoaded = icebergAssets.length > 0
      ? await this._addParquetAssets(icebergAssets, epoch, 'iceberg')
      : await this._addParquetAssets(parquetAssets, epoch);
    if (epoch !== this._overlayEpoch) {return;}
    await this._addCogAssets(assets, epoch);
    if (epoch !== this._overlayEpoch) {return;}

    // Teardown cleared `_assetsSig`; only a still-current run that rendered
    // what it attempted re-records it. A failed load (e.g. a transient 503 on
    // the parquet download, or on a COG header read) must not cache its
    // signature as success, or an identical retry would no-op on the guard
    // above forever. Where this run drew COGs, they settle it: a parquet
    // failure alongside them doesn't withhold the signature. `visible` is only
    // the picker's flag, so `_cogSyncFailed` is what says whether the layers
    // were built.
    const cogsAttempted = this._cogList.some(d => d.visible);
    if (cogsAttempted ? !this._cogSyncFailed : parquetLoaded) {
      this._assetsSig = sig;
    }

    // The active style outlives the asset set it was bound to: this run's
    // teardown dropped the style's layers along with the old sources, and the
    // stages above gave the new sources default paint. Re-bind, or a style
    // applied before these sources existed silently stops being shown. That
    // ordering is routine — MapView resolves the styles up front (the
    // GeoParquet reader needs their attribute names before it reads), and a
    // superseded run hands the tail off to whichever call is still current.
    if (this._activeGlStyle) {
      this.applyGlStyle(this._activeGlStyle, this._activeGlStyleBaseUrl);
    }
  }

  // Lazily load the parquet utilities (hyparquet behind them). Split out as an
  // overridable seam so unit tests can inject a test double, mirroring
  // _loadDeckDeps, and so hyparquet stays out of the map bundle.
  // eslint-disable-next-line require-await -- async keeps the seam's signature stable for test doubles
  async _loadParquetDeps() {
    return import('../../utils/parquet.js');
  }

  // The same seam for Iceberg, which keeps icebird out of the map bundle.
  // eslint-disable-next-line require-await -- async keeps the seam's signature stable for test doubles
  async _loadIcebergDeps() {
    return import('../../utils/iceberg.js');
  }

  // A decoded result is only reusable by a run that asked for the same columns,
  // so the requested fields are part of the identity of the read.
  _parquetCacheKey(url, kind = 'parquet') {
    const key = `${url}\n${this._styleFields.join(',')}`;
    // A page of an Iceberg table, under one filter, is its own result.
    if (kind === 'iceberg') {return `${key}\n@${this._icebergViewKey()}`;}
    // So is a GeoParquet file under one query.
    return this._parquetConditions.length > 0 ? `${key}\n?${conditionsKey(this._parquetConditions)}` : key;
  }

  // Cache read that also refreshes recency, so PARQUET_CACHE_MAX evicts the
  // least recently used entry rather than the oldest-inserted one: a Map
  // iterates in insertion order, and re-inserting moves the key to the end.
  _readCachedParquet(key) {
    const hit = this._parquetResultCache.get(key);
    if (hit) {
      this._parquetResultCache.delete(key);
      this._parquetResultCache.set(key, hit);
    }
    return hit;
  }

  _writeCachedParquet(key, value) {
    this._parquetResultCache.delete(key);
    this._parquetResultCache.set(key, value);
    while (this._parquetResultCache.size > PARQUET_CACHE_MAX) {
      const oldest = this._parquetResultCache.keys().next().value;
      this._parquetResultCache.delete(oldest);
    }
  }

  // Start a read and register it as in-flight, so a concurrent or superseding
  // run wanting the same key joins this download instead of restarting it.
  //
  // The hyparquet chunk is loaded inside the registered promise rather than
  // awaited by the caller, so the in-flight lookup and this registration are
  // never separated by an await. They were: two setAssets calls in the same
  // tick (autoLoadVisualAssets racing the `assets` watcher) both missed the
  // map, both awaited the chunk, and both started a read of the same file.
  // Overlapping reads share hyparquet's decompressors, and the loser decodes
  // its geometry column to undefined — a featureless result that then lands in
  // the cache and blanks the map for the rest of the session.
  _startParquetRead(key, url, asset = null, kind = 'parquet') {
    const controller = new AbortController();
    // Read the fields now: they are part of `key`, and a later run may replace
    // them before the chunk resolves.
    const fields = this._styleFields;
    const offset = this._icebergOffset;
    const maxRows = this._icebergMaxRows;
    const where = this._icebergWhere;
    const orderBy = this._icebergOrderBy;
    const snapshotOverride = this._icebergSnapshotId;
    const conditions = this._parquetConditions;
    // `kind` picks the loader. Both resolve to the same result shape, so the
    // cache, the in-flight map and the abort handling serve either one.
    const promise = kind === 'iceberg'
      ? this._loadIcebergDeps().then(deps => deps.loadGeoJsonFromIceberg(url, {
        signal: controller.signal,
        fields,
        geometryColumn: icebergField(asset, 'table:primary_geometry'),
        // The snapshot the reader chose, else the one the collection names.
        snapshotId: snapshotOverride || icebergField(asset, 'iceberg:current_snapshot_id'),
        offset,
        maxRows,
        where,
        orderBy,
      }))
      : this._loadParquetDeps().then(deps => deps.loadGeoJsonFromParquet(url, {
        signal: controller.signal,
        fields,
        conditions,
      }));
    const pending = { promise, controller };
    this._parquetInflight.set(key, pending);
    promise.then(
      // Cache successful and over-cap results alike — both are deterministic
      // for a given key. Errors (including aborts) are never cached, so
      // transient failures stay retryable.
      value => this._writeCachedParquet(key, value),
      () => {},
    ).finally(() => {
      // Only clear our own entry: a retry after a rejection may already have
      // registered a newer read under the same key.
      if (this._parquetInflight.get(key) === pending) {
        this._parquetInflight.delete(key);
      }
    });
    return pending;
  }

  // Abort every in-flight parquet read except the keys still wanted. The epoch
  // check that supersedes a run is cooperative and would let a discarded
  // multi-MB fetch stream to completion; this stops it. Passing no keep set
  // aborts all of them.
  _abortInflightParquet(keep = null) {
    for (const [key, pending] of [...this._parquetInflight]) {
      if (keep?.has(key)) {continue;}
      this._parquetInflight.delete(key);
      pending.controller.abort();
    }
  }

  // Render a GeoParquet asset as a MapLibre geojson source with the default
  // vector styling. Gates cheapest-first: STAC-declared feature count and file
  // size (no fetch), then the parquet footer's row count (ranged read), before
  // downloading the whole file. Assets are ranked (`data` role first) and the
  // first one that passes the gates wins — the rest are not downloaded, which
  // bounds the worst case of several large parquet assets on one item to a
  // single whole-file download. Over-cap or failed assets surface a notice via
  // options.onVectorNotice instead of rendering. The callback also receives
  // `null`, fired by setAssets at the start of every run, to clear any notice
  // from a previous run — consumers must treat null as "no notice".
  // Concurrent setAssets calls can interleave across the parquet download
  // (e.g. autoLoadVisualAssets racing the `assets` watcher in MapView). The
  // caller must pass the epoch it captured before its first await; the
  // teardown in a newer call bumps the epoch, and when this run sees a stale
  // epoch after an await it must stop touching the map.
  // Returns whether this run counts as loaded: true when nothing was attempted
  // or an asset rendered, false when every attempted asset failed or was
  // over-cap — so the caller knows not to cache the asset signature.
  //
  // `kind` is 'parquet' (the default) or 'iceberg'. An Iceberg table goes
  // through the same cache, in-flight, epoch and notice machinery. It differs
  // in three ways: the URL comes from icebergMetadataUrl, the STAC-declared
  // size gates do not apply (the loader reads its own row cap instead of
  // refusing the table), and a notice names its format so MapView picks
  // Iceberg wording. A table cut at the row cap draws without a map notice.
  // The data preview says that the table holds more rows.
  async _addParquetAssets(parquetAssets, epoch, kind = 'parquet') {
    const iceberg = kind === 'iceberg';
    // A GeoParquet query draws the rows the preview handed over, not a read of
    // its own. The preview has the working set in hand, with the geometry of
    // every row, so reading the file again would be the same bytes twice and
    // would answer for one partition where the set may span many.
    if (!iceberg && this._parquetResult && this._queryFormat() === 'parquet') {
      return this._drawParquetResult(epoch, parquetAssets);
    }
    const urlOf = iceberg ? icebergMetadataUrl : fetchableAssetHref;
    const label = iceberg ? 'Iceberg' : 'GeoParquet';
    if (parquetAssets.length === 0) {
      // Nothing here will want them: this run renders tiles, or nothing.
      this._abortInflightParquet();
      return true;
    }

    // Prefer assets with the `data` role, keeping input order otherwise.
    const sorted = [...parquetAssets].sort((a, b) =>
      Number(b.roles?.includes('data') ?? false) - Number(a.roles?.includes('data') ?? false)
    );

    // Which columns to keep is an *input* to the read, so wait for it rather
    // than racing it (see expectStyleFields). Resolved immediately when
    // nothing declared an interest, so a layer with no styles is unaffected.
    if (this._styleFieldsReady) {
      await this._styleFieldsReady;
      if (epoch !== this._overlayEpoch) {return false;}
    }

    // Now that the fields are known, the keys this run may want are known too.
    // Anything still downloading under a different key is bytes nobody will
    // read — abort those, and only those.
    // Keyed by the URL each asset would be downloaded from, which is the
    // resolved one — an asset with nothing fetchable downloads nothing.
    const wanted = new Set(sorted
      .map(a => urlOf(a))
      .filter(url => url !== null)
      .map(url => this._parquetCacheKey(url, kind)));
    this._abortInflightParquet(wanted);

    let rendered = 0;
    let firstNotice = null;
    let noGeometryNotice = null;
    let drawnRows = 0;
    let drawnCollection = null;
    let drawnQueryKey = null;
    const notice = (n) => { if (!firstNotice) {firstNotice = { format: iceberg ? 'iceberg' : 'geoparquet', ...n };} };

    for (let i = 0; i < sorted.length && rendered === 0; i++) {
      const asset = sorted[i];
      // What the browser can actually download: the asset's own href when it
      // is http(s), otherwise its https alternate. A Portolan v0.3 catalog may
      // list an `s3://` store as the href and the readable URL beside it.
      const url = urlOf(asset);
      const sourceId = `stac-${iceberg ? 'iceberg' : 'parquet'}-${i}`;

      try {
        if (!url || !isHttpHref(url)) {
          console.warn(`Refusing non-http(s) ${label} asset URL`, assetHref(asset));
          notice({ reason: VECTOR_NOTICE_ERROR });
          continue;
        }
        // The STAC-declared gates run before _loadParquetDeps so a rejected
        // asset downloads neither the parquet file nor the hyparquet chunk.
        // They are cheap early-outs only; the authoritative bounds on actual
        // byte length and row count live in loadGeoJsonFromParquet.
        // An Iceberg table skips both gates: its row count and size say
        // nothing about how many geometries one capped load returns.
        // A query can narrow a large file to a few rows, so the declared count
        // does not gate it. The loader counts the rows that match.
        const count = iceberg || this._parquetConditions.length > 0 ? null : declaredFeatureCount(asset);
        if (count !== null && count > MAX_MAP_FEATURES) {
          notice({ reason: VECTOR_NOTICE_TOO_LARGE, totalRows: count, max: MAX_MAP_FEATURES });
          continue;
        }
        // A query skips the declared size too. The table preview read only the
        // matching rows, and the map draws those (see loadGeoJsonFromParquet).
        const size = iceberg || this._parquetConditions.length > 0 ? null : declaredFileSize(asset);
        if (size !== null && size > MAX_MAP_PARQUET_BYTES) {
          notice({ reason: VECTOR_NOTICE_TOO_BIG, byteLength: size, maxBytes: MAX_MAP_PARQUET_BYTES });
          continue;
        }

        // Consult the instance cache before downloading anything (or even
        // loading the hyparquet chunk): a basemap switch re-runs setAssets
        // with the same URLs and must not re-fetch the file. The requested
        // columns are part of the key — a result decoded without a style's
        // attributes can't satisfy a later run that needs them.
        const cacheKey = this._parquetCacheKey(url, kind);
        // The view this read is for, kept to compare with the view wanted when it ends.
        const readView = this._icebergViewKey();
        // The query result this read is for. A read that ends after the query
        // changed holds old rows, and the map does not zoom to them.
        const readQueryKey = this._queryResultKey();
        // The Iceberg preview has already read these rows and handed them over
        // as its working copy. Reading the table again would fetch the same
        // shapes a second time and then be overwritten by the copy.
        const copied = kind === 'iceberg' ? this._icebergResult?.featureCollection ?? null : null;
        let result = copied
          ? { featureCollection: copied, totalRows: copied.features.length }
          : this._readCachedParquet(cacheKey);
        // Only a fresh load should report dropped features: a basemap switch
        // re-runs setAssets against the cache, and re-warning there would
        // repeat the same message for every toggle.
        const firstLoad = !result;
        if (!result) {
          // A run this one superseded may already be downloading these exact
          // bytes; join it rather than starting from zero. No await between
          // the lookup and the start — see _startParquetRead.
          const pending = this._parquetInflight.get(cacheKey) ?? this._startParquetRead(cacheKey, url, asset, kind);
          // eslint-disable-next-line no-await-in-loop -- joining an in-flight read, one asset at a time
          result = await pending.promise;
        }
        if (epoch !== this._overlayEpoch) {return false;}
        if (result.exceeded) {
          if (result.reason === VECTOR_NOTICE_TOO_BIG) {
            notice({ reason: VECTOR_NOTICE_TOO_BIG, byteLength: result.byteLength, maxBytes: MAX_MAP_PARQUET_BYTES });
          } else {
            notice({ reason: VECTOR_NOTICE_TOO_LARGE, totalRows: result.totalRows, max: MAX_MAP_FEATURES });
          }
          continue;
        }
        // A style asked for columns this file does not deliver — absent from
        // the schema, or present but null/unusable on every row. MapLibre only
        // falls back gracefully for `match`/`case`; `step` and `interpolate`
        // discard the errored expression and substitute the style-spec default,
        // which for `fill-color` is solid black. Name them, so a black map is
        // traceable to the mismatch instead of looking like a style bug. Warned
        // once per read, for the same reason the dropped-feature warning is.
        if (firstLoad && result.missingFields?.length) {
          console.warn(
            `${label} ${url} does not provide the style attribute(s): ${result.missingFields.join(', ')}`
          );
        }
        if (result.droppedFeatures) {
          // Reprojection put these outside the transform's usable domain, so
          // either the coordinates fall outside the declared CRS's area of use
          // or the declared CRS is wrong for the file. Drawing them would
          // streak shapes across the map rather than fail visibly.
          if (firstLoad) {
            console.warn(
              `Dropped ${result.droppedFeatures} feature(s) from ${url} that could not be reprojected from ${result.reprojectedFrom}`
            );
          }
          if (result.featureCollection.features.length === 0) {
            // Nothing survived — an empty source renders a blank map with no
            // explanation, so surface it as a failure instead. This is not a
            // load error: the file downloaded and parsed fine, so it gets its
            // own reason rather than the generic one.
            notice({ reason: VECTOR_NOTICE_REPROJECTION, crs: result.reprojectedFrom });
            continue;
          }
        }

        this._overlayAssetMeta.push({
          title: asset.title || asset.getKey?.() || asset.key || `${label} ${i + 1}`,
          sourceId,
          key: url,
        });
        this._addOverlaySource(sourceId, { type: 'geojson', data: result.featureCollection });
        this._addDefaultVectorLayers(sourceId, [], { useSourceLayer: false });
        if (iceberg) {
          this._icebergDrawnView = readView;
          // Rows came back and none has a geometry. Draw the empty source, which
          // clears the old rows, and say why the map is empty.
          if (result.featureCollection.features.length === 0) {
            noGeometryNotice = { format: 'iceberg', reason: VECTOR_NOTICE_NO_GEOMETRY_IN_ROWS };
          }
        }
        // The rows the map shows. An Iceberg read is capped, so it reads at most one page.
        drawnRows = iceberg
          ? Math.min(result.totalRows ?? MAX_ICEBERG_MAP_ROWS, MAX_ICEBERG_MAP_ROWS)
          : result.featureCollection.features.length;
        drawnCollection = result.featureCollection;
        drawnQueryKey = readQueryKey;
        this._drawnQueryCollection = result.featureCollection;
        rendered++;
      } catch (err) {
        if (err?.name === 'AbortError') {
          // A newer setAssets (or teardown) aborted this run's download —
          // the run is superseded, so bail silently: no warn, no notice.
          return false;
        }
        console.warn(`Failed to render ${label} asset`, url, err);
        // A loader error can name its own reason, such as a table with no geometry
        // column, and can carry the CRS it refused with a spelling to recommend.
        notice({
          reason: err?.noticeReason ?? VECTOR_NOTICE_ERROR,
          crs: err?.crs,
          recommend: err?.recommend,
        });
      }
    }

    if (rendered === 0 && firstNotice && epoch === this._overlayEpoch) {
      this._postNotice(firstNotice);
    } else if (rendered > 0 && noGeometryNotice && epoch === this._overlayEpoch) {
      this._postNotice(noGeometryNotice);
    } else if (rendered > 0 && epoch === this._overlayEpoch && !this._queryFormat()) {
      // No query and no tiles: the map draws the table itself, and says so.
      this._postNotice({
        format: iceberg ? 'iceberg' : 'geoparquet',
        reason: VECTOR_NOTICE_NO_TILES,
        count: drawnRows,
        offset: iceberg ? this._icebergOffset : 0,
        imagery: isImageryCollection(this.stac),
      });
    }
    // Rows of a page that the reader has since left do not move the map. The
    // refresh below draws the current page and zooms to it.
    if (rendered > 0 && epoch === this._overlayEpoch
      && (!iceberg || this._icebergDrawnView === this._icebergViewKey())) {
      this._fitQueryResult(iceberg ? 'iceberg' : 'parquet', drawnCollection, drawnQueryKey);
    }
    // The reader paged or filtered the table while this draw was reading. The
    // source holds the old rows now, so bring it to the view that is wanted.
    if (iceberg && rendered > 0 && epoch === this._overlayEpoch && this._icebergDrawnView !== this._icebergViewKey()) {
      this._refreshIcebergPage();
    }
    return rendered > 0;
  }

  /**
   * Draw the working set a GeoParquet preview handed over.
   *
   * One source, whatever the assets are: the rows are the answer, and which
   * asset they came from is already settled by the time the preview reports
   * them. An empty set still draws, so the map says "no rows here" rather than
   * keep the rows of the run before.
   */
  _drawParquetResult(epoch, parquetAssets = []) {
    const collection = this._parquetResult?.featureCollection;
    if (!collection || epoch !== this._overlayEpoch) {return false;}
    const sourceId = 'stac-parquet-0';
    const url = this._parquetResult.url ?? '';
    // The layer picker names the overlay. The rows came from a file, and when
    // an asset names that file the reader knows it by the asset's title. A
    // partition of a glob names no asset, so it falls back to the format.
    const asset = parquetAssets.find(one => fetchableAssetHref(one) === url);
    this._overlayAssetMeta.push({
      title: asset?.title || asset?.getKey?.() || asset?.key || 'GeoParquet 1',
      sourceId,
      key: url,
    });
    this._addOverlaySource(sourceId, { type: 'geojson', data: collection });
    this._addDefaultVectorLayers(sourceId, [], { useSourceLayer: false });
    this._drawnQueryCollection = collection;
    // Fewer shapes than rows: the reader ran a query, got rows, and the map
    // shows less than the table. It has to say so, and with the numbers — a
    // map that is blank or thin under a full table reads as a broken map.
    const drawn = collection.features.length;
    const rows = Number(this._parquetResult.loadedRows ?? drawn);
    // A set with no rows in it is a query that matched nothing, and the footer
    // under the table says so. "The query found rows, and none of them has a
    // shape to draw" beside "No row matched" is the map contradicting the
    // table, and one of the two has to be wrong.
    if (rows > 0 && drawn < rows) {
      this._postNotice({
        format: 'geoparquet', reason: VECTOR_NOTICE_NO_GEOMETRY_IN_ROWS, drawn, rows,
      });
    }
    this._fitQueryResult('parquet', collection, this._queryResultKey());
    this._unbandGeojsonSource(sourceId, collection);
    return true;
  }

  /**
   * Free the zoom bands of a collection's own style over a GeoJSON source.
   *
   * The style is applied before any row lands, so `applyGlStyle` cannot see
   * what geometry the set holds and leaves every band alone. The bands exist
   * for the collection's tile pyramid, which generalizes a polygon to a point
   * at a low zoom, and GeoJSON holds the real geometry at every zoom. Once the
   * rows are on the source the bands can be judged, and the ones that would
   * leave a zoom blank are freed.
   *
   * Each layer's own band is kept, so a later set with both halves of a
   * handoff gets the style back as its author wrote it.
   *
   * @param {string} sourceId the GeoJSON source the working set is on
   * @param {object} collection the set itself, which names the geometry types
   */
  _unbandGeojsonSource(sourceId, collection) {
    if (!this.map?.getStyle || !this.map.setLayerZoomRange) {return;}
    const present = new Set();
    for (const feature of collection?.features ?? []) {
      if (feature?.geometry?.type) {present.add(feature.geometry.type);}
    }

    // The band each layer was authored with. A layer the style re-adds comes
    // back with its own band, which is the one to judge, so the record is
    // refreshed whenever the live band is not one this method set.
    this._styleBands ??= new Map();
    const mine = this.map.getStyle().layers.filter(one => one.source === sourceId);
    const authored = mine.map((one) => {
      const kept = this._styleBands.get(one.id);
      const freedEarlier = kept
        && (one.minzoom ?? 0) === 0 && (one.maxzoom ?? 24) === 24
        && (kept.minzoom !== undefined || kept.maxzoom !== undefined);
      if (!freedEarlier) {
        this._styleBands.set(one.id, { minzoom: one.minzoom, maxzoom: one.maxzoom });
      }
      return { ...one, ...this._styleBands.get(one.id) };
    });

    for (const layer of authored) {
      const freed = unbandGeojsonLayer(layer, authored, present);
      const live = this.map.getLayer?.(layer.id);
      if (!live) {continue;}
      // setLayerZoomRange takes the whole range, so the authored band is what
      // restores a layer this freed for an earlier set.
      const min = freed.minzoom ?? 0;
      const max = freed.maxzoom ?? 24;
      if (live.minzoom === min && live.maxzoom === max) {continue;}
      this.map.setLayerZoomRange?.(layer.id, min, max);
    }
  }

  // The one string that names a view: a page, of a snapshot, under a filter.
  // The page is a number, the snapshot id holds digits, and the filter is text
  // that may hold anything. It comes last, and the separators come before it,
  // so two views cannot share a key.
  _icebergViewKey() {
    return [
      this._icebergOffset, this._icebergMaxRows, this._icebergSnapshotId,
      this._icebergOrderBy, this._icebergWhere,
    ].join('|');
  }

  // The format of the query that the map draws in place of its usual order,
  // or null when the map draws in that order, tiles first. A cleared query is
  // no query. For Iceberg, a snapshot other than the default is a query too.
  _queryFormat() {
    if (!this._queriesShown()) {return null;}
    if (this._lastQueried === 'iceberg') {
      // A set the reader asked for is a query whether or not a condition
      // narrowed it, exactly as a GeoParquet working set is. Keying off the
      // filter alone meant an unconditioned Iceberg set could never draw.
      return this._icebergResult || this._icebergWhere || this._icebergSnapshotId ? 'iceberg' : null;
    }
    if (this._lastQueried === 'parquet') {
      // A working set is a query whether or not a condition narrowed it: the
      // reader asked for these rows, and they are what the map draws.
      return this._parquetResult ? 'parquet' : null;
    }
    return null;
  }

  // The string that names the query result the map draws, or null when the map
  // draws no query. A page of an Iceberg query is the same result.
  _queryResultKey() {
    const format = this._queryFormat();
    if (format === 'iceberg') {
      // A working copy names itself by its generation: the preview fetched
      // these rows once, and two fetches of the same definition are two
      // results, exactly as on the GeoParquet side.
      if (this._icebergResult?.generation != null) {
        return `iceberg|${this._icebergTarget ?? ''}|${this._icebergResult.generation}`;
      }
      return [
        'iceberg', this._icebergTarget ?? '', this._icebergSnapshotId,
        this._icebergOrderBy, this._icebergWhere,
      ].join('|');
    }
    if (format === 'parquet') {
      return `parquet|${this._parquetResult?.generation ?? ''}`;
    }
    return null;
  }

  // Zoom the map to the rows of a query result that the map now draws, so the
  // reader sees all of the result. `format` is the format of the drawn rows.
  // The map zooms once for each result. A result with no geometry does not
  // move the map.
  // `readKey` is the key of the query that the rows came from. Rows of a query
  // that the reader has since changed do not move the map.
  _fitQueryResult(format, collection, readKey) {
    if (this._queryFormat() !== format) {return;}
    // A run is in flight and this is not its result. A redraw can put the
    // previous result back on the map — after a basemap switch, say — and
    // fitting to it would move the camera away from the area the reader is
    // waiting on rows for.
    if (this._queryPending) {return;}
    const key = this._queryResultKey();
    if (readKey !== key) {return;}
    if (key === this._fittedQueryKey && !this._refitQuery) {return;}
    // Consume the one-shot rerun permission as soon as it is used, even when
    // this particular draw has no geometry to fit. Left armed, it would let a
    // later, unrelated draw of the same key — a page the reader only turned
    // to, not a rerun — move the map, which breaks "paging does not zoom".
    this._refitQuery = false;
    const bbox = featureCollectionBbox(collection);
    if (!bbox) {return;}
    this._fittedQueryKey = key;
    try {
      // Fit the bounds of the result exactly. The overview zoom of fit() can
      // put the rows of a result that spans the world off the screen.
      this._fitBbox(bbox, undefined, { overview: false });
    } catch (e) {
      console.warn('Map fit to the query result failed', e);
    }
  }

  // The format of the query the map draws, for a caller that has to tell which
  // of two previews a drawn shape belongs to. Null when the map draws no query.
  queryFormat() {
    return this._queryFormat();
  }

  // Whether a query draws on the map: the "Show on map" box is set, or there
  // are no tiles, so the box does not show.
  _queriesShown() {
    if (this._showQueries) {return true;}
    // renderableSources, as in autoLoadVisualAssets: a collection whose tiles
    // come only from a `rel: "pmtiles"` link does have tiles, so an unset box
    // must hold its query off the map.
    const candidates = (this._autoStac ? renderableSources(this._autoStac) : this.assets) ?? [];
    return preferredTileAssets(candidates).length === 0;
  }

  // Whether the map draws the result of a query now, in place of what it draws
  // with no query. The table or the file must be on the map: a query whose
  // read failed draws nothing.
  isShowingQuery() {
    const format = this._queryFormat();
    if (!format) {return false;}
    return this._overlayAssetMeta.some(meta => meta.sourceId.startsWith(`stac-${format}-`));
  }

  // The "Show on map" box of a data preview. Set, the map draws the result of
  // the last query in place of the tiles. Clear, the map draws the tiles.
  setShowQueries(show) {
    const next = Boolean(show);
    if (next === this._showQueries) {return Promise.resolve();}
    this._showQueries = next;
    // A result that shows again gets a new zoom, and nothing holds it back.
    this._fittedQueryKey = null;
    // The sources that carried the mark are about to be replaced either way.
    this._hoveredQueryFeature = null;
    return this._onQueryChanged(this._queryFormat());
  }

  // A query changed in a data preview. The map draws its result while queries show.
  _queried(format) {
    this._lastQueried = format;
  }

  // The input to preferredVisualAssets.
  _query() {
    return { format: this._queryFormat(), icebergTarget: this._icebergTarget, parquetTarget: this._parquetTarget };
  }

  // Draw what the query now asks for. `format` is the format whose query
  // changed. A query can change which asset type draws (tiles give way to a
  // table, and the tiles return when the query ends), and that needs a new
  // setAssets. A table that already draws takes the new rows in place.
  async _onQueryChanged(format, { retarget = false } = {}) {
    // renderableSources, matching autoLoadVisualAssets: this gate decides
    // whether a query start or a query clear needs a fresh setAssets. Reading
    // the assets alone would call a link-only PMTiles collection a GeoParquet
    // one, and clearing a query would then never bring the tiles back.
    const candidates = this._autoStac ? renderableSources(this._autoStac) : this.assets;
    if (!candidates?.length) {return;}
    const next = renderKind(preferredVisualAssets(candidates, this._query(), this._serverRasters));
    // A GeoParquet read has no in-place refresh, so its query redraws. So does a
    // map that clearForQuery emptied.
    // So does a draw of another table or file than the one on the map.
    if (this._clearedForQuery || next !== this._renderedKind || (format === 'parquet' && next === 'parquet')
      || (retarget && next === format)) {
      await this._redraw();
      return;
    }
    if (format === 'iceberg' && next === 'iceberg') {
      await this._refreshIcebergPage();
    }
  }

  // Draw the assets again from nothing, under the query now on.
  async _redraw() {
    this._assetsSig = null;
    if (this._autoStac) {
      await this.autoLoadVisualAssets(this._autoStac);
    } else if (this.assets) {
      await this.setAssets(this.assets);
    }
  }

  // The reader runs a query. Take the old data off the map at once, so the map
  // never shows old data as if it were the answer. The rows that come back are
  // drawn by setIcebergView or setParquetQuery. A read that fails calls
  // restoreAfterQuery.
  clearForQuery() {
    if (!this.assets?.length && !this._autoStac) {return;}
    // With "Show on map" clear, the query does not change the map.
    if (!this._queriesShown()) {return;}
    this._clearedForQuery = true;
    // The result of this run arms the zoom. See _takeRerun.
    this._queryPending = true;
    // The rows are off the map, so there is nothing left to zoom to or to mark.
    this._drawnQueryCollection = null;
    this._hoveredQueryFeature = null;
    this._abortInflightParquet();
    this._postNotice(null);
    this._removeCogLayers();
    this._removeOverlayLayers();
    this._renderedKind = 'none';
  }

  // The query failed, so draw what the map showed before it.
  async restoreAfterQuery() {
    // The map draws the old result again, and the camera stays where it is.
    this._queryPending = false;
    if (!this._clearedForQuery) {return;}
    await this._redraw();
  }

  // Whether the preview reports the result of a run that clearForQuery
  // started. The flag is then clear. A redraw can draw the old result before
  // the result comes, for example after a basemap switch. The map then has the
  // same filter as the run, but the run must still draw and zoom.
  _takeRerun() {
    const rerun = this._queryPending;
    this._queryPending = false;
    return rerun;
  }

  // Draw other rows of the Iceberg table: another page, the rows that match
  // another SQL condition, or the table at another snapshot. The data preview
  // calls this when the reader pages, filters or picks a snapshot. A filter or
  // a snapshot is a query, and it replaces the tiles and the first rows until
  // the reader clears it. Within one table only the source data changes. The
  // layers, the style and the map position stay, so the rows swap without a
  // teardown. When the first draw is still running, the view is kept for the
  // draw that follows.
  //
  // `url` is the metadata URL of the table that the preview shows. When the
  // collection has more than one table, the map draws the same one.
  setIcebergView({ offset = 0, where = '', snapshotId = '', orderBy = '', url = null } = {}) {
    const nextOffset = Math.max(0, Number(offset) || 0);
    const nextWhere = typeof where === 'string' ? where.trim() : '';
    const nextSnapshot = snapshotId ? String(snapshotId) : '';
    const nextOrderBy = typeof orderBy === 'string' ? orderBy.trim() : '';
    const nextTarget = url || this._icebergTarget;
    const retarget = nextTarget !== this._icebergTarget;
    const rerun = this._takeRerun();
    // A new filter, snapshot or order is a query, and the map draws its
    // result. A page is not a query, so it does not change what the map draws.
    // The order counts because it runs before the LIMIT: over a set that is
    // part of the result, ordering it another way picks other rows.
    // A query run that the map cleared for is a query too, even with the same
    // filter, so a rerun draws this table again after a GeoParquet query.
    const sameQuery = nextWhere === this._icebergWhere
      && nextSnapshot === this._icebergSnapshotId
      && nextOrderBy === this._icebergOrderBy;
    if (this._clearedForQuery || rerun || !sameQuery || this._icebergResult) {
      this._queried('iceberg');
    }
    if (!this._clearedForQuery && !rerun && !retarget && sameQuery && nextOffset === this._icebergOffset) {
      return Promise.resolve();
    }
    this._icebergOffset = nextOffset;
    this._icebergWhere = nextWhere;
    this._icebergSnapshotId = nextSnapshot;
    this._icebergOrderBy = nextOrderBy;
    this._icebergTarget = nextTarget;
    // The result of a rerun zooms the map again.
    if (rerun) {this._refitQuery = this._queryFormat() === 'iceberg';}
    return this._onQueryChanged('iceberg', { retarget });
  }

  /**
   * The working set a GeoParquet preview now holds, or null to end the query.
   *
   * `result` is `{ generation, featureCollection, url, conditions }`. The
   * generation names one explicit query run: a run is the only thing that
   * replaces the rows, so it is the whole identity of the result, and two runs
   * with the same conditions are two results. Keying off it rather than off the
   * conditions is what lets the map draw an unconditioned working set, and what
   * makes a second Run of the same query redraw and refit rather than be taken
   * for a no-op.
   *
   * The collection is part of that identity. A live filter over a working copy
   * keeps the generation and hands over fewer rows, which is a new view of one
   * fetch rather than a new fetch. Judged on the generation alone, every such
   * publish was dropped: the table filtered and the map kept all of the rows,
   * so the footer counted a few thousand under a map of every shape the copy
   * held. The generation still decides the refit, so narrowing the view leaves
   * the camera where the reader put it.
   *
   * `url` is the partition the preview opened, so preferredVisualAssets can
   * pin the map to the same data. The end of a query releases that pin: the
   * map then draws every GeoParquet asset again, which is what it draws before
   * any query runs.
   */
  setParquetResult(result = null) {
    const rerun = this._takeRerun();
    const next = result ?? null;
    const same = (next?.generation ?? null) === (this._parquetResult?.generation ?? null)
      && (next?.featureCollection ?? null) === (this._parquetResult?.featureCollection ?? null);
    if (!this._clearedForQuery && !rerun && same) {return Promise.resolve();}
    this._queried('parquet');
    this._parquetResult = next;
    this._parquetTarget = next?.url ?? null;
    this._parquetConditions = completeConditions(next?.conditions ?? []);
    return this._onQueryChanged('parquet');
  }

  /**
   * The working set a data preview now holds, which one explicit query run
   * produced.
   *
   * The "Show on map" box decides whether the set draws, not whether it is
   * recorded: a GeoParquet set is kept either way, so the box can draw the set
   * the preview already holds instead of waiting for the next run. Without
   * tiles there is nothing else the map could draw, so the rows of a freshly
   * opened preview go on it at once (see _queriesShown).
   *
   * `payload` is what the previews emit as `rows-change`: `{ url, loadedRows }`
   * plus `{ generation, featureCollection, conditions }` for GeoParquet and
   * `{ where, snapshotId }` for Iceberg.
   */
  setQueryRows(format, payload = {}) {
    if (format === 'iceberg' && 'featureCollection' in payload) {
      return this.setIcebergCollection(payload);
    }
    if (format === 'iceberg') {
      // Recorded before the box is consulted. The set the preview holds is a
      // set whether or not the map is drawing it, so ticking the box later can
      // draw the set that is already there instead of waiting for a new run.
      const previous = this._icebergResult;
      this._icebergResult = payload.loadedRows === undefined ? this._icebergResult : payload;
      if (!this._queriesShown()) {return Promise.resolve();}
      const rows = Math.min(Math.max(0, Number(payload.loadedRows) || 0) || MAX_ICEBERG_MAP_ROWS, MAX_ICEBERG_MAP_ROWS);
      const capMoved = rows !== this._icebergMaxRows;
      this._icebergMaxRows = rows;
      const view = this.setIcebergView({
        offset: 0,
        where: payload.where ?? '',
        snapshotId: payload.snapshotId ?? '',
        orderBy: payload.orderBy ?? '',
        url: payload.url ?? null,
      });
      // A result the preview just reported refreshes the page in place, even
      // when setIcebergView saw nothing new in it. The result is the identity,
      // never the row count: once a run fills the ceiling the count sits there
      // for every run, and a cap that stopped moving must not stop the map. A
      // moved cap alone refreshes too, for a payload that carried no set of
      // its own.
      const fresh = this._icebergResult !== previous || capMoved;
      return fresh ? view.then(() => this._refreshIcebergPage()) : view;
    }
    // A working set with nothing drawable in it still ends the query: the map
    // must not keep the rows of the run before as if they answered this one.
    if (!payload.featureCollection) {return this.setParquetResult(null);}
    return this.setParquetResult({
      generation: payload.generation ?? null,
      featureCollection: payload.featureCollection,
      url: payload.url ?? null,
      conditions: payload.conditions ?? [],
      // The rows the preview holds, which may be more than the shapes it could
      // hand over. See _drawParquetResult.
      loadedRows: Number(payload.loadedRows ?? 0) || payload.featureCollection.features.length,
    });
  }

  /**
   * The working copy an Iceberg preview now holds, as GeoJSON, or a null
   * collection to end the query.
   *
   * The preview reads its rows once and answers every question after that
   * locally, so it hands the shapes over rather than asking the map to read the
   * table again. `generation` names one fetch, the way it does for GeoParquet:
   * two fetches of the same definition are two results, and the second redraws
   * and refits. A live filter keeps the generation and only changes the rows,
   * which is why the collection itself is the data and the key is not.
   *
   * One fetch is one target, so a filter over it swaps the rows on the source
   * that already draws them. A retarget tears every source and layer down and
   * builds them again, and doing that per publish meant a reader who held a
   * key in a filter chip tore the map down per keystroke.
   */
  setIcebergCollection(payload = {}) {
    const rerun = this._takeRerun();
    const next = payload.featureCollection ? payload : null;
    const held = this._icebergResult;
    const sameFetch = Boolean(next) && Boolean(held)
      && (next.generation ?? null) !== null
      && (next.generation ?? null) === (held.generation ?? null)
      && (next.url ?? null) === (this._icebergTarget ?? null);
    const same = sameFetch && next.featureCollection === held.featureCollection;
    if (!this._clearedForQuery && !rerun && same) {return Promise.resolve();}
    this._icebergResult = next;
    this._icebergTarget = next?.url ?? null;
    this._icebergSnapshotId = next?.snapshotId ? String(next.snapshotId) : '';
    // A copy is not a page, a filter or an order the map re-reads. Those three
    // describe a read the map makes itself, and this one is already read.
    this._icebergOffset = 0;
    this._icebergWhere = '';
    this._icebergOrderBy = '';
    this._queried('iceberg');
    if (rerun) {this._refitQuery = this._queryFormat() === 'iceberg';}
    return this._onQueryChanged('iceberg', { retarget: !sameFetch });
  }

  // The bounds of the rows the map draws for the current query, or null when it
  // draws no query or the rows carry no geometry.
  queryResultBbox() {
    if (!this._queryFormat()) {return null;}
    return featureCollectionBbox(this._drawnQueryCollection);
  }

  /**
   * Move the map to show every row of the query it draws. This is the "Zoom to
   * results" button of a data preview; the automatic zoom after a query is
   * _fitQueryResult, which fits the same bounds and fires once per result.
   * Returns whether the map moved.
   */
  zoomToQueryResult() {
    const bbox = this.queryResultBbox();
    if (!bbox) {return false;}
    try {
      this._fitBbox(bbox, undefined, { overview: false });
    } catch (e) {
      console.warn('Map fit to the query result failed', e);
      return false;
    }
    // The reader asked for this view, so it is the one the result has been
    // fitted to. Without this a later redraw of the same result would fit it
    // again over whatever they did next.
    this._fittedQueryKey = this._queryResultKey();
    return true;
  }

  // The source ids that draw the rows of a query, for the pointer and the
  // feature state. Empty while the map draws no query.
  queryLayerIds() {
    const format = this._queryFormat();
    if (!format) {return [];}
    const prefix = `stac-${format}-`;
    return this._overlayAssetMeta
      .filter(meta => meta.sourceId.startsWith(prefix))
      .flatMap(meta => this._overlayLayerIdsBySource.get(meta.sourceId) ?? [])
      .filter(id => this.map?.getLayer?.(id));
  }

  /**
   * Mark one row of the query result on the map, by the feature id the loaders
   * give a row — its position in the file for GeoParquet, in the result for
   * Iceberg. Null clears the mark.
   *
   * The mark is a feature state, which the default vector layers paint (see
   * _addDefaultVectorLayers). A collection with its own GL style paints
   * whatever that style says, so there the state is set and nothing shows.
   */
  setQueryFeatureHover(id) {
    const next = id === null || id === undefined ? null : id;
    if (next === this._hoveredQueryFeature) {return;}
    const format = this._queryFormat();
    const sources = format
      ? this._overlayAssetMeta.filter(meta => meta.sourceId.startsWith(`stac-${format}-`)).map(meta => meta.sourceId)
      : [];
    for (const sourceId of sources) {
      if (!this.map?.getSource?.(sourceId)) {continue;}
      try {
        if (this._hoveredQueryFeature !== null) {
          this.map.removeFeatureState({ source: sourceId, id: this._hoveredQueryFeature }, 'hover');
        }
        if (next !== null) {
          this.map.setFeatureState({ source: sourceId, id: next }, { hover: true });
        }
      } catch (e) {
        console.warn('Failed to mark the query feature', e);
      }
    }
    this._hoveredQueryFeature = next;
  }

  async _refreshIcebergPage() {
    const targets = this._overlayAssetMeta.filter(meta => meta.sourceId.startsWith('stac-iceberg-'));
    if (targets.length === 0) {return;}
    const epoch = this._overlayEpoch;
    const seq = ++this._icebergPageSeq;
    const view = this._icebergViewKey();
    const viewQueryKey = this._queryResultKey();
    const viewOffset = this._icebergOffset;
    // True while no newer page request and no teardown has replaced this one.
    const current = () => epoch === this._overlayEpoch && seq === this._icebergPageSeq;
    // The preview handed its working copy over as GeoJSON, so the shapes are
    // already here and nothing is read. See setIcebergCollection.
    const held = this._icebergResult?.featureCollection ?? null;

    for (const meta of targets) {
      if (held) {
        this.map.getSource(meta.sourceId)?.setData(held);
        this._icebergDrawnView = view;
        this._drawnQueryCollection = held;
        this._fitQueryResult('iceberg', held, viewQueryKey);
        if (this._activeNotice?.format === 'iceberg') {this._postNotice(null);}
        if (held.features.length === 0) {
          this._postNotice({ format: 'iceberg', reason: VECTOR_NOTICE_NO_GEOMETRY_IN_ROWS });
        }
        continue;
      }
      const asset = (this.assets || []).find(a => icebergMetadataUrl(a) === meta.key);
      if (!asset) {continue;}
      const key = this._parquetCacheKey(meta.key, 'iceberg');
      // A page the reader has already left is bytes nobody will read.
      this._abortInflightParquet(new Set([key]));
      try {
        let result = this._readCachedParquet(key);
        if (!result) {
          const pending = this._parquetInflight.get(key) ?? this._startParquetRead(key, meta.key, asset, 'iceberg');
          // eslint-disable-next-line no-await-in-loop -- one table at a time, and each page is the unit of work
          result = await pending.promise;
        }
        if (!current()) {return;}
        this.map.getSource(meta.sourceId)?.setData(result.featureCollection);
        this._icebergDrawnView = view;
        this._drawnQueryCollection = result.featureCollection;
        this._fitQueryResult('iceberg', result.featureCollection, viewQueryKey);
        // The notice of the rows before these is out of date. Say again, below,
        // if these rows hold no geometry either.
        if (this._activeNotice?.format === 'iceberg') {this._postNotice(null);}
        if (result.featureCollection.features.length === 0) {
          this._postNotice({ format: 'iceberg', reason: VECTOR_NOTICE_NO_GEOMETRY_IN_ROWS });
        } else if (!this._queryFormat()) {
          const left = result.totalRows == null ? MAX_ICEBERG_MAP_ROWS : result.totalRows - viewOffset;
          this._postNotice({
            format: 'iceberg',
            reason: VECTOR_NOTICE_NO_TILES,
            count: Math.max(0, Math.min(left, MAX_ICEBERG_MAP_ROWS)),
            offset: viewOffset,
            imagery: isImageryCollection(this.stac),
          });
        }
      } catch (err) {
        if (err?.name === 'AbortError' || !current()) {return;}
        console.warn('Failed to load the next rows of the Iceberg table', meta.key, err);
        // The map keeps the rows it has. The notice says the new rows failed.
        this._postNotice({
          format: 'iceberg',
          reason: err?.noticeReason ?? VECTOR_NOTICE_ERROR,
          crs: err?.crs,
          recommend: err?.recommend,
        });
      }
    }
  }

  // Concurrent setAssets calls can interleave across the awaits below (the
  // TileJSON fetch, PMTiles header/metadata reads). Mirrors _addParquetAssets:
  // the caller passes the epoch it captured, and after every await this run
  // must bail before touching meta/sources/layers if a newer setAssets has
  // torn it down — a stale remove-then-add would otherwise clobber the newer
  // call's sources and push duplicate layer ids.
  async _addTileAssets(assets, epoch) {
    for (let i = 0; i < assets.length; i++) {
      // A previous iteration's await may have handed control to a newer call.
      if (epoch !== this._overlayEpoch) {return;}
      const asset = assets[i];
      const url = assetHref(asset);
      const sourceId = `stac-tile-${i}`;

      this._overlayAssetMeta.push({
        title: asset.title || asset.getKey?.() || asset.key || `Tiles ${i + 1}`,
        sourceId,
        key: url,
        tile: true,
      });

      try {
        if (isTileJsonAsset(asset)) {
          // eslint-disable-next-line no-await-in-loop -- layers are added in order; the epoch check between assets is the abort seam
          await this._addTileJsonSource(url, sourceId, epoch);
        } else if (isXyzVectorAsset(asset)) {
          this._addXyzVectorSource(url, sourceId, asset);
        } else if (isPmtilesAsset(asset)) {
          // Try the central tile server first. It serves the same tiles from a
          // CDN and needs no archive header or directory read, so the happy
          // path drops two serial round trips to the publisher's origin.
          // eslint-disable-next-line no-await-in-loop -- see above
          const served = await this._addTileServerSource(url, sourceId, epoch);
          if (epoch !== this._overlayEpoch) {return;}

          if (!served) {
            if (!this._pmtilesFallbackAllowed()) {
              this._postNotice({ reason: VECTOR_NOTICE_TILE_SERVER });
              continue;
            }
            const pm = new PMTiles(url, sharedCache);
            pmtilesProtocol.add(pm);
            // eslint-disable-next-line no-await-in-loop -- see above
            const header = await pm.getHeader();
            if (epoch !== this._overlayEpoch) {return;}

            if (header.tileType === 1) {
              // eslint-disable-next-line no-await-in-loop -- see above
              await this._addVectorPmtiles(pm, url, sourceId, epoch);
            } else {
              this._addRasterPmtiles(url, sourceId);
            }
          }
        }
      } catch (err) {
        console.warn('Failed to add tile asset', url, err);
      }
    }
  }

  // Whether a tile-server miss may fall back to reading the archive directly.
  // Default true: a fallback is not an error the reader needs to see.
  _pmtilesFallbackAllowed() {
    return this.options.tileServerFallbackToPmtiles !== false;
  }

  // Add a vector source served by the central tile server, for the PMTiles
  // archive at `href`. Returns true when it added one.
  //
  // Returns false, so the caller takes the direct PMTiles path, when the
  // feature is off, when the service does not hold the archive, when the
  // TileJSON does not load, or when the TileJSON carries no `vector_layers`.
  // That last case is also the raster guard: a raster tileset declares no
  // vector layers, and this stack needs the layer names to build its default
  // layers.
  async _addTileServerSource(href, sourceId, epoch) {
    const baseUrl = this.options.tileServerUrl;
    if (!baseUrl || !href) {
      return false;
    }

    const tilesetId = await resolveTileset(baseUrl, href);
    if (epoch !== this._overlayEpoch || !tilesetId) {
      return false;
    }

    const url = tilejsonUrl(baseUrl, tilesetId);
    const doc = await loadVectorTilejson(url);
    if (epoch !== this._overlayEpoch || !doc) {
      return false;
    }

    // The document names the archive it came from. A mismatch means the
    // lookup and the tileset disagree, so leave the tiles alone and read the
    // archive directly.
    const declared = doc['portolan:source'];
    if (typeof declared === 'string' && declared !== href) {
      console.warn('Tile server tileset reports a different source', url, declared);
      return false;
    }

    // Inline the document we already hold instead of handing MapLibre the
    // TileJSON url. Given a url, MapLibre fetches the same document a second
    // time, which costs a round trip per layer before the first tile.
    const spec = { type: 'vector', tiles: doc.tiles };
    if (typeof doc.minzoom === 'number') {spec.minzoom = doc.minzoom;}
    if (typeof doc.maxzoom === 'number') {spec.maxzoom = doc.maxzoom;}
    if (Array.isArray(doc.bounds) && doc.bounds.length === 4) {spec.bounds = doc.bounds;}
    if (typeof doc.attribution === 'string') {spec.attribution = doc.attribution;}

    this._addOverlaySource(sourceId, spec);
    this._sourceArchiveHref[sourceId] = href;
    this._tileServerSourceIds.add(sourceId);
    // Add the layers before the watcher. The source draws nothing until its
    // layers land, so that step must not sit behind anything that can throw.
    this._addDefaultVectorLayers(sourceId, tilejsonLayerNames(doc));
    this._watchTileServerErrors();
    return true;
  }

  // Fall back to the archive when the service resolves an archive but cannot
  // then serve its tiles. The lookup and the TileJSON come from the CDN's
  // static documents, and the tiles come from the gateway, so the gateway
  // alone can fail after this layer commits to the tile-server path. MapLibre
  // reports that as a source error, which is the only signal of it.
  //
  // One listener serves every tile-server source. It records the archive as
  // unusable and rebuilds. The rebuild resolves no tileset for that archive,
  // so it reads the archive directly, and it re-applies the active style.
  _watchTileServerErrors() {
    // `typeof` rather than truthiness, to match the Zarr zoom listener: a map
    // object without `on` must not throw here and strand the layers above.
    if (this._tileServerErrorHandler || typeof this.map?.on !== 'function') {
      return;
    }
    this._tileServerErrorHandler = event => {
      const sourceId = event && event.sourceId;
      if (!sourceId || !this._tileServerSourceIds.has(sourceId)) {
        return;
      }
      const href = this._sourceArchiveHref[sourceId];
      if (!href) {
        return;
      }
      if (!this._pmtilesFallbackAllowed()) {
        // The reader chose the service alone. Report the failure rather than
        // leave an empty map, which is what the option documents.
        this._tileServerSourceIds.delete(sourceId);
        this._postNotice({ reason: VECTOR_NOTICE_TILE_SERVER });
        return;
      }
      // Drop the source first. Every later tile error for it is the same
      // fault, and a rebuild for each one would restart the map repeatedly.
      this._tileServerSourceIds.delete(sourceId);
      markTileServerUnusable(href);
      console.warn('Tile server cannot serve tiles, reading the archive', href, event && event.error);
      this.readdAfterStyleChange().catch(err => {
        console.warn('Fallback to the archive failed', href, err);
      });
    };
    this.map.on('error', this._tileServerErrorHandler);
  }

  async _addTileJsonSource(url, sourceId, epoch) {
    this._addOverlaySource(sourceId, { type: 'vector', url });

    let layerNames = [];
    try {
      const resp = await fetch(url);
      if (resp.ok) {
        const tj = await resp.json();
        if (Array.isArray(tj.vector_layers)) {
          layerNames = tj.vector_layers.map(l => l.id);
        }
      }
    } catch {
      /* TileJSON metadata may be unavailable; fall back to default layer */
    }
    if (epoch !== this._overlayEpoch) {return;}

    this._addDefaultVectorLayers(sourceId, layerNames);
  }

  _addXyzVectorSource(url, sourceId, asset) {
    const spec = { type: 'vector', tiles: [url] };
    if (typeof asset.minzoom === 'number') {spec.minzoom = asset.minzoom;}
    if (typeof asset.maxzoom === 'number') {spec.maxzoom = asset.maxzoom;}
    this._addOverlaySource(sourceId, spec);

    this._addDefaultVectorLayers(sourceId, []);
  }

  async _addVectorPmtiles(pm, url, sourceId, epoch) {
    this._addOverlaySource(sourceId, {
      type: 'vector',
      url: `pmtiles://${url}`,
    });
    this._sourceArchiveHref[sourceId] = url;

    let layerNames = [];
    try {
      const metadata = await pm.getMetadata();
      if (metadata.vector_layers && metadata.vector_layers.length > 0) {
        layerNames = metadata.vector_layers.map(l => l.id);
      }
    } catch {
      /* metadata may not be available */
    }
    if (epoch !== this._overlayEpoch) {return;}

    this._addDefaultVectorLayers(sourceId, layerNames);
  }

  // `useSourceLayer: false` is for geojson sources, which have no source
  // layers — MapLibre rejects a `source-layer` key on them.

  // Record a layer as belonging to an overlay source. Ownership is tracked
  // explicitly rather than inferred from the `<sourceId>-` id prefix: once a
  // style binds, the ids on the map are the publisher's (`provincies-fill`),
  // which no prefix rule can recognise — and getAssetOverlays would then drop
  // the asset from the layer control entirely.
  _trackOverlayLayer(sourceId, layerId) {
    this._overlayLayerIds.push(layerId);
    const existing = this._overlayLayerIdsBySource.get(sourceId);
    if (existing) {existing.push(layerId);}
    else {this._overlayLayerIdsBySource.set(sourceId, [layerId]);}
    // Set as the layer lands, so a hidden asset never draws for a frame.
    if (!this._isOverlayVisible(sourceId)) {
      this.map.setLayoutProperty(layerId, 'visibility', 'none');
    }
    this._bumpRevision();
  }

  // The user's choice wins. Without one, a tile asset shows only when it is
  // the default tile asset, and every other overlay shows.
  _isOverlayVisible(sourceId) {
    const meta = this._overlayAssetMeta.find(m => m.sourceId === sourceId);
    if (!meta) {return true;}
    const chosen = this._overlayVisibility.get(meta.key);
    if (chosen !== undefined) {return chosen;}
    return !meta.tile || sourceId === this._defaultTileSourceId();
  }

  // Several tile assets are usually variants of one layer (one per year, say),
  // and together they draw over each other. Show one: the first asset the
  // active style binds to, else the first asset in the list.
  _defaultTileSourceId() {
    const tiles = this._overlayAssetMeta.filter(m => m.tile);
    const styled = tiles.find(m => this._styledAssetKeys.has(m.key));
    return (styled || tiles[0])?.sourceId;
  }

  _applyOverlayVisibility() {
    for (const [sourceId, layerIds] of this._overlayLayerIdsBySource) {
      const val = this._isOverlayVisible(sourceId) ? 'visible' : 'none';
      for (const id of layerIds) {
        if (this.map.getLayer(id)) {this.map.setLayoutProperty(id, 'visibility', val);}
      }
    }
  }

  // Record the choice by asset URL, not source id, so it holds through the
  // rebuild that a basemap or style switch does. The first toggle also fixes
  // the state of every other asset. Otherwise a later style switch moves the
  // default to another asset, and the user sees a layer they did not choose.
  setOverlayVisible(sourceId, visible) {
    const meta = this._overlayAssetMeta.find(m => m.sourceId === sourceId);
    if (!meta) {return;}
    for (const other of this._overlayAssetMeta) {
      if (!this._overlayVisibility.has(other.key)) {
        this._overlayVisibility.set(other.key, this._isOverlayVisible(other.sourceId));
      }
    }
    this._overlayVisibility.set(meta.key, visible);
    this._applyOverlayVisibility();
  }

  _addDefaultVectorLayers(sourceId, layerNames, { useSourceLayer = true } = {}) {
    const names = layerNames.length > 0 ? layerNames : ['default'];
    // Remember a tile source's resolved source-layer names. applyGlStyle needs
    // them to restore default paint when a style never binds to the source,
    // and by then the tile metadata they came from is no longer re-readable.
    if (useSourceLayer) {
      const meta = this._overlayAssetMeta.find(m => m.sourceId === sourceId);
      if (meta) {meta.layerNames = layerNames;}
    }
    const colors = ['#4163cc', '#cc6341', '#41cc63', '#cc41a8', '#ccb341'];
    // A row of a data preview and its shape on the map are the same thing seen
    // twice, so pointing at either marks the other. The mark is a feature
    // state, which only a geojson source can carry an id for — a tiled source
    // has no stable id per feature — so only the query sources get this paint.
    // `marked` wraps a paint value in the state check; see setQueryFeatureHover.
    const marked = useSourceLayer
      ? (normal) => normal
      : (normal, highlight) => ['case', ['boolean', ['feature-state', 'hover'], false], highlight, normal];

    for (let j = 0; j < names.length; j++) {
      const sourceLayer = names[j];
      const color = colors[j % colors.length];
      const fillLayerId = `${sourceId}-${sourceLayer}-fill`;
      const lineLayerId = `${sourceId}-${sourceLayer}-line`;
      const pointLayerId = `${sourceId}-${sourceLayer}-point`;
      const sourceLayerSpec = useSourceLayer ? { 'source-layer': sourceLayer } : {};

      this._addLayerBelowLabels({
        id: fillLayerId,
        type: 'fill',
        source: sourceId,
        ...sourceLayerSpec,
        filter: ['==', '$type', 'Polygon'],
        paint: {
          'fill-color': marked(color, '#ffc800'),
          'fill-opacity': marked(0.3, 0.6),
        },
      });
      this._trackOverlayLayer(sourceId, fillLayerId);

      this._addLayerBelowLabels({
        id: lineLayerId,
        type: 'line',
        source: sourceId,
        ...sourceLayerSpec,
        filter: ['any', ['==', '$type', 'LineString'], ['==', '$type', 'Polygon']],
        paint: {
          'line-color': marked(color, '#c89600'),
          'line-width': marked(1, 3),
        },
      });
      this._trackOverlayLayer(sourceId, lineLayerId);

      this._addLayerBelowLabels({
        id: pointLayerId,
        type: 'circle',
        source: sourceId,
        ...sourceLayerSpec,
        filter: ['==', '$type', 'Point'],
        paint: {
          'circle-radius': marked(3, 7),
          'circle-color': marked(color, '#ffc800'),
          'circle-stroke-color': marked('#fff', '#c89600'),
          'circle-stroke-width': marked(0.5, 2),
        },
      });
      this._trackOverlayLayer(sourceId, pointLayerId);
    }
  }

  _addRasterPmtiles(url, sourceId) {
    this._addOverlaySource(sourceId, {
      type: 'raster',
      url: `pmtiles://${url}`,
      tileSize: 256,
    });
    this._sourceArchiveHref[sourceId] = url;

    const layerId = `${sourceId}-raster`;
    this._addLayerBelowLabels({
      id: layerId,
      type: 'raster',
      source: sourceId,
    });
    this._trackOverlayLayer(sourceId, layerId);
  }

  // The source URLs the tile server's raster index might hold for this draw:
  // every COG and Zarr asset of the item or collection, which the index keys
  // by its own href, and the collection's item mirror, which is the key of a
  // mosaic of the whole collection.
  //
  // Capped, because each href is a separate shard of the index: a scene with
  // thirteen bands would otherwise cost thirteen reads to learn what one of
  // them answers.
  //
  // The item mirror is taken first, whatever the declaration order, and the
  // cap then bounds what follows it. A mosaic is the one record that covers
  // every item of the collection, so losing it costs the whole collection its
  // tiles, while losing the thirteenth band costs that band a decode. A
  // collection has one mirror, so this reserves one read of the budget, and
  // takes the one asset the service itself would read as that mirror.
  //
  // `stac` is passed in rather than read off `this`, because the caller may be
  // choosing assets for a STAC object this layer has not been given yet. The
  // previous item's assets would otherwise widen the batch and spend the
  // budget on hrefs this draw never looks at.
  _rasterLookupCandidates(assets, stac = this.stac) {
    const all = typeof stac?.getAssets === 'function' ? stac.getAssets() : [];
    const pool = [...(assets || []), ...all];
    const hrefs = [];
    const seen = new Set();
    const take = asset => {
      const href = assetHref(asset);
      if (!href || seen.has(href)) {return;}
      seen.add(href);
      hrefs.push(href);
    };
    const mirror = pickCollectionMirror(pool);
    if (mirror) {take(mirror);}
    for (const asset of pool) {
      if (hrefs.length >= RASTER_LOOKUP_CAP) {break;}
      if (isCogAsset(asset) || isZarrAsset(asset)) {take(asset);}
    }
    return hrefs;
  }

  // The raster-index read this draw needs, or null when it needs none — the
  // service is switched off, or the assets hold nothing it could render.
  //
  // Null rather than a resolved promise, because the caller must not await
  // what it does not need: a draw that waits even one microtask before it
  // starts reading changes where an interleaved page change lands, and the
  // Iceberg and GeoParquet paths are written around that ordering.
  _pendingServerRasters(assets, stac = this.stac) {
    if (!this.options.tileServerUrl) {return null;}
    const hrefs = this._rasterLookupCandidates(assets, stac);
    return hrefs.length > 0 ? this._resolveServerRasters(hrefs) : null;
  }

  // Resolve the raster branch of the lookup for those URLs, and return the
  // href -> rendering map the ranking reads. Always a map, never null: a
  // service that is switched off, or that holds no raster record, is the same
  // answer as far as the ranking is concerned.
  async _resolveServerRasters(hrefs) {
    const baseUrl = this.options.tileServerUrl;
    if (!baseUrl) {return this._serverRasters;}
    await Promise.all(hrefs.map(async href => {
      if (!this._serverRasterProbes.has(href)) {
        this._serverRasterProbes.set(
          href,
          this._probeServerRaster(baseUrl, href).catch(err => {
            console.warn('Tile server raster lookup failed', href, err);
            return null;
          }),
        );
      }
      const rendering = await this._serverRasterProbes.get(href);
      if (rendering) {this._serverRasters[href] = rendering;}
    }));
    return this._serverRasters;
  }

  // One source URL resolved all the way to tiles the map can draw: a record
  // from the lookup, a preset of that record, and the raster TileJSON of that
  // preset. Null unless all three hold.
  //
  // The TileJSON is read here, before the ranking, and not when the source is
  // added, so that the ranking cannot suppress a client-side decode in favour
  // of tiles that then fail to materialise. The vector path can commit early
  // and fall back later because a tile error tells it to; a raster tileset
  // answers a tile outside its coverage with a miss by design, so there is no
  // such signal to fall back on, and the check has to come first.
  //
  // `options.rasterPreset` is a seam, not a configuration option: nothing
  // wires it from config.js today. The render picker (#135) and the seamless
  // raster layer are what will set it, and until then the record's first
  // preset is what draws.
  async _probeServerRaster(baseUrl, href) {
    const record = await resolveRasterTileset(baseUrl, href);
    const preset = rasterPreset(record, this.options.rasterPreset ?? null);
    if (!record || !preset) {
      return null;
    }

    const url = rasterTilejsonUrl(baseUrl, record.id, preset);
    const fields = await loadRasterTilejson(url);
    if (!fields) {
      return null;
    }

    // The document names the source it was rendered from, as the vector
    // TileJSON does. The service guarantees that this field equals the key the
    // record sits under in `by_raster_href`, whatever the kind: the asset href
    // for a single dataset, and the item-mirror URL for a mosaic
    // (tiles.portolan-sdi.org#47). `href` is that key, so one check covers
    // every kind.
    //
    // A document that names no source at all is refused too, and that is the
    // whole of the rule: these tiles replace a decode of the publisher's own
    // file, so the only thing that ties them to that file is this field. An
    // absent field is an unverified claim, not a weaker one. A server that
    // does not set it serves no raster tiles here, and docs/options.md states
    // the field as a requirement for a self-hosted server. There is no option
    // to accept an unnamed source: a silent one would draw the wrong pixels
    // over a collection and say nothing.
    if (fields.source !== href) {
      console.warn(
        fields.source
          ? 'Tile server raster tileset reports a different source'
          : 'Tile server raster tileset names no source',
        url, fields.source ?? null,
      );
      return null;
    }

    return { ...record, preset, fields };
  }

  // Draw the raster tilesets of this selection: one MapLibre raster source
  // each, from the raster TileJSON the probe already read, or from the asset's
  // own XYZ template where the publisher ships one.
  //
  // Nothing is fetched here, so nothing can be superseded mid-flight and this
  // needs no epoch check. The source ids are their own series, so a collection
  // can carry vector tiles and raster tiles at once without the two colliding.
  _addRasterTileAssets(entries) {
    for (let i = 0; i < entries.length; i++) {
      const { asset, record } = entries[i];
      const href = assetHref(asset);
      const sourceId = `stac-raster-${i}`;

      this._overlayAssetMeta.push({
        title: asset.title || asset.getKey?.() || asset.key || `Raster tiles ${i + 1}`,
        sourceId,
        key: href,
        tile: true,
      });

      try {
        // A publisher's own tile endpoint carries no document, so its zoom
        // range is whatever the asset declares.
        const fields = record ? record.fields : {
          tiles: [href],
          tileSize: typeof asset.tileSize === 'number' ? asset.tileSize : 256,
          ...(typeof asset.minzoom === 'number' ? { minzoom: asset.minzoom } : {}),
          ...(typeof asset.maxzoom === 'number' ? { maxzoom: asset.maxzoom } : {}),
        };
        this._addXyzRasterSource(fields, sourceId, href);
        // A mosaic renders the items of the collection, and `href` is the
        // mirror that lists them. The footprint tier comes from that same
        // file, so the outlines and the pixels cannot disagree about which
        // items the collection has.
        if (record?.kind === 'cog-mosaic') {
          this._onMosaic?.();
          this._footprintPending = this._addMosaicFootprints(href, fields, i, this._overlayEpoch);
        }
      } catch (err) {
        console.warn('Failed to add raster tile asset', href, err);
      }
    }
  }

  // The item footprints of a collection whose mosaic is on the map, read from
  // the mirror the mosaic is keyed by and drawn as thin outlines over the
  // imagery.
  //
  // Deliberately not awaited by the draw. The imagery is the point of the
  // page and it is already on the map; the outlines arrive when the mirror
  // has been read. The epoch check is what keeps a superseded read off the
  // map, as it does for every other asynchronous add here. `_footprintPending`
  // is the seam a test awaits.
  async _addMosaicFootprints(mirrorHref, fields, index, epoch) {
    if (!mirrorHref) {return;}
    try {
      const deps = await this._loadParquetDeps();
      if (epoch !== this._overlayEpoch) {return;}
      // One read per mirror per layer instance. A basemap switch or a style
      // change re-runs the draw against the same collection, and the outlines
      // are the same outlines.
      // A refusal is remembered as well. A mirror in a CRS the map cannot draw,
      // or one over the byte cap, refuses the same way on every redraw, and
      // the metadata read that reaches that answer is a request each time.
      let data;
      if (this._footprintCache.has(mirrorHref)) {
        data = this._footprintCache.get(mirrorHref);
      } else {
        data = await deps.loadMirrorFootprints(mirrorHref);
        if (epoch !== this._overlayEpoch) {return;}
        this._footprintCache.set(mirrorHref, data ?? null);
      }
      if (!data || data.features.length === 0) {return;}

      const sourceId = `${MOSAIC_FOOTPRINT_SOURCE}-${index}`;
      const minzoom = footprintTierZoom(fields);
      this._addOverlaySource(sourceId, { type: 'geojson', data });

      // A fill this faint is not a layer the reader sees as a layer. It is
      // there because a click has to land on the scene rather than on its
      // 1 px edge, and MapLibre hit-tests what it draws.
      const fillLayerId = `${sourceId}-fill`;
      this._addLayerBelowLabels({
        id: fillLayerId,
        type: 'fill',
        source: sourceId,
        minzoom,
        paint: { 'fill-color': MOSAIC_FOOTPRINT_COLOR, 'fill-opacity': 0.04 },
      });
      this._trackOverlayLayer(sourceId, fillLayerId);

      const lineLayerId = `${sourceId}-line`;
      this._addLayerBelowLabels({
        id: lineLayerId,
        type: 'line',
        source: sourceId,
        minzoom,
        paint: {
          'line-color': MOSAIC_FOOTPRINT_COLOR,
          'line-width': 1,
          'line-opacity': 0.9,
        },
      });
      this._trackOverlayLayer(sourceId, lineLayerId);
      this._mosaicFootprintLayerIds.push(fillLayerId, lineLayerId);
      this._onMosaicFootprints?.();
    } catch (err) {
      console.warn('Failed to read the item footprints of a mosaiced collection', mirrorHref, err);
    }
  }

  /**
   * The layers of the footprint tier over a server mosaic, for the layer
   * control's own row and for the click and hover handlers in MapView. Empty
   * until a mirror has been read.
   */
  getMosaicFootprintLayerIds() {
    return this._mosaicFootprintLayerIds.filter(id => this.map?.getLayer(id));
  }

  /**
   * Show or hide the footprint tier over a mosaic.
   *
   * The scene search draws the footprints of its own answer in the same
   * colour, over the same items. Two sets of outlines on one collection read
   * as a drawing error, so the panel switches this tier off while its results
   * are on the map and back on when they go.
   */
  setMosaicFootprintsVisible(visible) {
    const value = visible ? 'visible' : 'none';
    for (const id of this.getMosaicFootprintLayerIds()) {
      try { this.map.setLayoutProperty(id, 'visibility', value); } catch { /* layer went with a redraw */ }
    }
  }

  /**
   * Draw one scene the reader chose in the scene search.
   *
   * The scene's own COG, read in this browser: the tile service's raster index
   * keys a collection's own files and its item mirror, never a per-item asset
   * href, so there are no server tiles to prefer here (verified against
   * tiles.portolan-sdi.org, and the same finding cng-map-widgets#23 records).
   * The descriptor is the shape the COG list uses, so one deck overlay, one
   * decoder pool and one layer picker serve the collection's own rasters and
   * the scenes alike.
   *
   * Resolves once the layer has been built, and throws when the COG cannot be
   * opened, so the panel can say which scene failed. A scene already on the
   * map is left alone.
   */
  async addSceneLayer({ id, title, href, bbox } = {}) {
    if (!id || typeof href !== 'string') {throw new Error('A scene layer needs an id and an href');}
    if (!isHttpHref(href)) {throw new Error(`Refusing a scene asset that is not http(s): ${href}`);}
    if (this.hasSceneLayer(id)) {return;}
    this._sceneList.push({
      id: sceneDescriptorId(id),
      sceneId: id,
      scene: true,
      bbox: Array.isArray(bbox) ? bbox : null,
      title: title || id,
      asset: { href, type: SCENE_ASSET_TYPE, roles: ['data'] },
      render: null,
      legend: [],
      visible: true,
    });
    this._bumpRevision();
    // The open happens inside the sync, which swallows a failure so one bad
    // COG cannot take the others off the map. The panel needs the answer for
    // this one scene, so its cache entry is read back here.
    //
    // A sync that another draw superseded — a basemap switch, a new
    // collection, the picker switching a layer — returns before it opens
    // anything, and leaves no cache entry. That is not a failure of this
    // scene, so ask once more. The second run is the newest, which is what
    // makes one retry enough.
    let synced = await this._syncCogLayers();
    let pending = this._cogLayerCache.get(sceneDescriptorId(id));
    if (!pending && synced === SYNC_SUPERSEDED) {
      synced = await this._syncCogLayers();
      pending = this._cogLayerCache.get(sceneDescriptorId(id));
    }
    if (!pending) {
      // A second superseded run leaves the scene listed: it is in the raster
      // list, the sync that superseded this one draws it, and the panel's own
      // `hasScene` reports it. Dropping it here would take a drawn layer out
      // of the picker.
      if (synced === SYNC_SUPERSEDED) {return;}
      this._dropSceneDescriptor(id);
      throw new Error(`The scene "${id}" could not be drawn`);
    }
    try {
      await pending;
    } catch (err) {
      this._dropSceneDescriptor(id);
      throw err;
    }
  }

  /** Take a scene off the map. True when one was there. */
  removeSceneLayer(id) {
    if (!this._dropSceneDescriptor(id)) {return false;}
    this._cogLayerCache.delete(sceneDescriptorId(id));
    this._syncCogLayers();
    return true;
  }

  hasSceneLayer(id) {
    return this._sceneList.some(d => d.sceneId === id);
  }

  /** The scenes on the map now, as the ids the search knows them by. */
  getSceneLayerIds() {
    return this._sceneList.map(d => d.sceneId);
  }

  /** Take every scene off the map. */
  clearSceneLayers() {
    if (this._sceneList.length === 0) {return;}
    for (const descriptor of this._sceneList) {this._cogLayerCache.delete(descriptor.id);}
    this._sceneList = [];
    this._bumpRevision();
    this._syncCogLayers();
  }

  _dropSceneDescriptor(id) {
    const before = this._sceneList.length;
    this._sceneList = this._sceneList.filter(d => d.sceneId !== id);
    const dropped = this._sceneList.length !== before;
    if (dropped) {this._bumpRevision();}
    return dropped;
  }

  /**
   * The footprints of a scene search's answer: one outline per scene found,
   * with the hovered one picked out. Replaces whatever the last search drew,
   * and an empty answer (or null) takes them off the map.
   *
   * These are the layers a click on the map resolves against — the top result
   * under the pointer is what that click adds, as cng-map-widgets#23 settles.
   */
  setSceneFootprints(geojson) {
    this._removeSceneFootprintLayers();
    this._sceneFootprints = geojson?.features?.length ? geojson : null;
    if (!this._sceneFootprints || !this.map) {return;}

    this._addSource(SCENE_RESULT_SOURCE, { type: 'geojson', data: this._sceneFootprints });
    const fillLayerId = `${SCENE_RESULT_SOURCE}-fill`;
    this._addLayerBelowLabels({
      id: fillLayerId,
      type: 'fill',
      source: SCENE_RESULT_SOURCE,
      paint: {
        'fill-color': MOSAIC_FOOTPRINT_COLOR,
        // The hovered scene is the one the reader is pointing at, in the list
        // or on the map. The rest stay faint enough to see the picture under
        // them, and solid enough for a click to land on the scene itself.
        'fill-opacity': ['case', ['boolean', ['get', 'hovered'], false], 0.25, 0.06],
      },
    });
    const lineLayerId = `${SCENE_RESULT_SOURCE}-line`;
    this._addLayerBelowLabels({
      id: lineLayerId,
      type: 'line',
      source: SCENE_RESULT_SOURCE,
      paint: {
        'line-color': MOSAIC_FOOTPRINT_COLOR,
        'line-width': ['case', ['boolean', ['get', 'hovered'], false], 3, 1.5],
        'line-opacity': 0.9,
      },
    });
    this._sceneFootprintLayerIds = [fillLayerId, lineLayerId];
  }

  /** The layers of the scene-search footprints, for hover and click handling. */
  getSceneFootprintLayerIds() {
    return this._sceneFootprintLayerIds.filter(id => this.map?.getLayer(id));
  }

  _removeSceneFootprintLayers() {
    if (this._sceneFootprintLayerIds.length === 0 && !this._sceneFootprints) {return;}
    this._removeLayersById(this._sceneFootprintLayerIds);
    this._removeSourceById(SCENE_RESULT_SOURCE);
    this._sceneFootprintLayerIds = [];
    this._sceneFootprints = null;
  }

  // A MapLibre raster source for server-rendered XYZ tiles, modeled on
  // _addRasterPmtiles: one raster source, one raster layer, both tracked as an
  // overlay so the layer control can switch them.
  //
  // `fields` is a raster TileJSON as tileServer normalised it. Its zoom range
  // is carried through to the source: below `minzoom` MapLibre draws nothing,
  // which _noticeRasterZoom then reports, and above `maxzoom` it overzooms the
  // last level it has, which is what a mosaic's GSD-derived maximum means.
  //
  // Unlike the vector path, these sources are not watched for tile errors.
  // A raster tileset answers a tile outside its coverage with a miss by
  // design, and falling back to a client-side decode of the whole collection
  // on one such miss would trade a working map for a slow one.
  _addXyzRasterSource(fields, sourceId, href = null) {
    const spec = rasterSourceSpec(fields);
    if (!spec) {
      return false;
    }

    this._addOverlaySource(sourceId, spec);
    if (href) {this._sourceArchiveHref[sourceId] = href;}

    const layerId = `${sourceId}-raster`;
    this._addLayerBelowLabels({
      id: layerId,
      type: 'raster',
      source: sourceId,
    });
    this._trackOverlayLayer(sourceId, layerId);

    if (typeof spec.minzoom === 'number' && spec.minzoom > 0) {
      this._rasterHeld.push({ sourceId, minZoom: spec.minzoom });
    }
    this._noticeRasterZoom();
    return true;
  }

  // All COG assets of the current item — the full set the layer picker draws
  // from, independent of which one is selected/active.
  //
  // A COG the tile server renders is left out: its pixels are on the map
  // already, as tiles, and decoding the same file here would draw a second
  // copy of one dataset. See hasServerRaster for why that ranking is the way
  // round it is.
  //
  // The probe this reads is settled by then, and nothing has to re-run the
  // picker when one resolves: `_cogList` is built in _addCogAssets alone, and
  // setAssets awaits every probe of the draw before it reaches that stage. The
  // layer control holds no copy of its own either — it rebuilds the list from
  // getAssetOverlays each time the user opens it. A test pins both facts.
  _collectCogAssets() {
    const all = typeof this.stac?.getAssets === 'function'
      ? this.stac.getAssets()
      : (this.assets || []);
    return all.filter(asset => isCogAsset(asset) && !hasServerRaster(asset, this._serverRasters));
  }

  // Zarr assets of the current item that the browser can read. An `s3://`
  // store is listed by many catalogs beside its https twin; the browser cannot
  // read it, so it is left out rather than listed as a layer that fails —
  // unless the asset names a readable URL in its `alternate`, which is then
  // the one the store opens at (see makeZarrLayerProps).
  //
  // A publisher that lists the *readable* form of a store twice — dynamical.org's
  // `icechunk` + `icechunk-https` pair — is deduped here too, before any
  // descriptor is built and before the shared COG/Zarr cap sees the list. See
  // dedupeZarrAssets.
  _collectZarrAssets() {
    const all = typeof this.stac?.getAssets === 'function'
      ? this.stac.getAssets()
      : (this.assets || []);
    // A store the tile server renders is left out for the reason a rendered
    // COG is: the tiles already show it. See _collectCogAssets. The readable
    // test and the dedupe are utils/zarrAssets's, shared with the drawer.
    const own = all.filter(a => !hasServerRaster(a, this._serverRasters));
    const { assets: kept, aliasKeys } = readableZarrAssets(own);
    // The keys of the listings each survivor stands for, so _buildZarrList can
    // match a render the collection keyed to the one that was dropped.
    this._zarrAliasKeys = aliasKeys;
    return kept;
  }

  async _addCogAssets(assets, epoch) {
    const allCogs = this._collectCogAssets();
    if (allCogs.length === 0) {
      const { descriptors, overflow } = this._buildZarrList(assets);
      this._cogList = descriptors;
      this._cogOverflow = overflow;
      this._bumpRevision();
      await this._syncCogLayers(epoch);
      return;
    }

    // STAC render extension: each render names a colormap/rescale + the asset(s)
    // it applies to. Renders are used only for the colormap. `assets` carries the
    // selection ("show on map"); when none is a COG we default to the
    // display-optimized asset.
    const renders = resolveRenders(this.stac);
    const activeCogs = (assets || []).filter(isCogAsset);
    // `portolan:render_order` declares a stack. Its assets lead the list (list
    // order is draw order) and carry their declared render. Without the field
    // nothing moves and nothing is preferred.
    const stack = orderedRenderLayers(this.stac, renders, allCogs);
    const stacked = new Set(stack.map(l => l.asset));
    const unselected = stacked.size ? [...stacked] : [pickDisplayAsset(allCogs)];
    const active = activeCogs.length ? activeCogs : unselected;
    const rest = allCogs.filter(a => !stacked.has(a));
    // Undeclared assets keep item order among themselves, except that a mask
    // draws above a picture: a one-band or classified raster is an overlay, and
    // a scene listed after it would otherwise cover it.
    const ordered = [...stacked, ...rest.filter(a => !isOverlayAsset(a)), ...rest.filter(isOverlayAsset)];
    const preferred = new Map(stack.map(l => [cogKey(l.asset), l]));
    // Rasters share one deck overlay and one layer picker, whatever format
    // they arrive in. Zarr layers follow the COGs, so a COG the item ships for
    // display stays the default view.
    // The COG list is built first, because the Zarr variables share the
    // picker's cap with it rather than getting one of their own.
    const cogList = this._buildCogList(ordered, active, renders, preferred);
    const { descriptors: zarrDescs, overflow: zarrOverflow } =
      this._buildZarrList(assets, cogList.length);
    this._cogList = [...cogList, ...zarrDescs];
    // _buildCogList records the COGs it had to leave out; the Zarr list adds
    // the variables it had to leave out to the same count.
    this._cogOverflow += zarrOverflow;
    this._bumpRevision();
    await this._syncCogLayers(epoch);
  }

  // Descriptors for the item's Zarr assets: one per variable of each store.
  // No store is opened here — see zarrDescriptors — so listing twenty-five
  // variables of a weather archive costs nothing until one is switched on.
  //
  // `assets` carries the user's "show on map" selection. A Zarr variable is
  // visible when its asset was selected, or, with nothing selected, when it is
  // the variable the asset's render was written for (see defaultVariable).
  //
  // The list is capped the way the COG list is — see capZarrList — so the
  // return carries the descriptors and the count that did not fit.
  _buildZarrList(assets, listed = 0) {
    const zarrAssets = this._collectZarrAssets();
    if (zarrAssets.length === 0) {return { descriptors: [], overflow: 0 };}
    const renders = resolveRenders(this.stac);
    const entries = Object.entries(renders).filter(([, r]) => r && typeof r === 'object');
    const selectedKeys = new Set((assets || []).filter(isZarrAsset).map(a => cogKey(a)));
    const anySelected = selectedKeys.size > 0;

    const list = [];
    for (const asset of zarrAssets) {
      const key = cogKey(asset);
      // A declared render always wins, and a collection that lists the store
      // twice may have keyed it to either listing — so it is matched against
      // every key of the deduped group, not the survivor's alone. See
      // dedupeZarrAssets.
      const keys = this._zarrAliasKeys?.get(asset) ?? new Set([key]);
      const render = entries.find(([, r]) =>
        Array.isArray(r.assets) && r.assets.some(named => keys.has(named)))?.[1] ?? null;
      const forAsset = [];
      for (const descriptor of zarrDescriptors(asset, this.stac, render)) {
        // What the store's own metadata already proves the map would refuse.
        // A refused variable is listed — the reader is owed the reason — but
        // it starts switched off and the layer control will not let it be
        // switched on, so the refusal is read in the row rather than in a
        // notice that arrives after the store opens. See zarrVariableRefusal.
        const refusal = zarrVariableRefusal(descriptor.variable, this.stac, asset);
        forAsset.push({
          ...descriptor,
          refusal,
          legend: discreteLegend(descriptor.render, []),
          visible: !refusal && (anySelected
            ? selectedKeys.has(key) && descriptor.preferred !== false
            : Boolean(descriptor.preferred ?? true)),
        });
      }
      // The reader's pick from the store drawer, applied before the fallback
      // below so that it wins over it. Whether this store is on the map at
      // all is not yet written into the descriptors at this point — the
      // fallback has still to run — so the asset selection is what answers
      // that here. See _pickZarrVariable.
      this._pickZarrVariable(asset, forAsset, anySelected ? selectedKeys.has(key) : true);
      // defaultVariable picks by the render's no-data value, knowing nothing
      // of refusals, so on a mixed store it can prefer the one variable that
      // cannot be drawn. Switched off and left there, the map would draw
      // nothing and say nothing: the at-open chunk-shape notice cannot fire
      // for a store that is never opened, and the collection-level panel
      // notice reads the *least*-wasteful variable, which a mixed store
      // passes. So the default falls to the first variable that can be drawn.
      // Only a refusal triggers this — a store with none keeps exactly the
      // selection it had.
      if (forAsset.some(d => d.refusal) && !forAsset.some(d => d.visible)
        && (!anySelected || selectedKeys.has(key))) {
        const fallback = forAsset.find(d => !d.refusal);
        if (fallback) {
          fallback.visible = true;
        }
      }
      list.push(...forAsset);
    }
    return capZarrList(list, listed);
  }

  // Build the capped, ordered list of COG descriptors. List order is preserved
  // (and is also the draw order, bottom first); active assets are always kept,
  // even past the cap; remaining slots fill with other COGs in order until
  // COG_LAYER_CAP, dropping trailing ("last") entries. `visible` mirrors the
  // active set, so re-selecting a single asset solos it.
  _buildCogList(allCogs, activeAssets, renders, preferred) {
    const activeKeys = new Set(activeAssets.map(cogKey));
    const kept = [];
    let othersBudget = COG_LAYER_CAP - activeKeys.size;
    for (const asset of allCogs) {
      if (activeKeys.has(cogKey(asset))) {
        kept.push(asset);
      } else if (othersBudget > 0) {
        kept.push(asset);
        othersBudget--;
      }
    }
    this._cogOverflow = allCogs.length - kept.length;
    return kept.map(asset => {
      const key = cogKey(asset);
      const resolved = this._resolveCogRender(asset, renders, preferred.get(key));
      return {
        id: key,
        asset,
        title: resolved.title || asset.title || key,
        render: resolved.render,
        // Names the colours for the layer picker. Empty for a continuous ramp.
        legend: discreteLegend(resolved.render, classificationClasses(asset)),
        visible: activeKeys.has(key),
      };
    });
  }

  /**
   * Resolve which render (colormap/rescale) to apply to a display asset, in
   * this order:
   *
   * 1. The asset's own `classification:classes` colour hints, where every class
   *    carries one. They colour the pixels and name the classes, so a
   *    categorical mask draws and legends correctly with no render at all. The
   *    render chosen below still supplies the title and the nodata sentinels;
   *    its colormap is ignored, because the class hints are more specific, and
   *    its `bidx` is ignored because the hints describe band 1.
   * 2. The chosen render: the one `portolan:render_order` named for this layer
   *    where the item declared a stack — which settles it even when several
   *    renders list the asset — otherwise the first render that lists it.
   * 3. A true-colour render synthesized from the asset's own band statistics,
   *    where it has three bands' worth — see synthesizeRgbRender.
   * 4. The item's first render, stretched to the asset's own band statistics so
   *    an 8-bit derivative matches the colours of its full-resolution source.
   *    Only for an asset whose metadata describes exactly one band — see
   *    canInheritRender.
   *
   * "First render" means the first in the render extension's declaration order
   * (`renders` is a JSON object whose key order is preserved through parsing).
   * This is deterministic for a given document; multi-render items where no
   * render targets the display asset fall back to that first declared render.
   * Steps 3 and 4 are mutually exclusive (three or more bands versus exactly
   * one), so their order is immaterial.
   */
  _resolveCogRender(asset, renders, preferred) {
    const key = cogKey(asset);
    const entries = Object.entries(renders).filter(([, r]) => r && typeof r === 'object');
    const direct = preferred
      ? [preferred.id, preferred.render]
      : entries.find(([, r]) => Array.isArray(r.assets) && r.assets.includes(key));

    const classified = renderFromClassification(asset);
    if (classified) {
      const targeting = direct?.[1];
      // `concat` appends a scalar as-is and flattens an array by one level,
      // which are the two shapes `nodata` takes. `makeRenderTileLoader` caps,
      // dedupes, and drops the nulls, so doing any of that again here only
      // built an uncapped Set out of whatever the catalog sent.
      const nodata = classified.nodata.concat(targeting?.nodata ?? []);
      return {
        asset,
        render: { ...classified, nodata },
        title: targeting?.title || asset.title || key,
      };
    }

    if (direct) {
      // A declared render states colour, not coverage. The asset's bands keep
      // their say about where it holds no data. See withAssetEmptiness.
      const render = withAssetEmptiness(direct[1], asset);
      return { asset, render, title: direct[1].title || direct[0] };
    }
    const rgb = synthesizeRgbRender(asset);
    if (rgb) {
      return { asset, render: rgb, title: asset.title || key };
    }
    const first = entries[0]?.[1];
    if (first && canInheritRender(asset)) {
      const band0 = assetBands(asset)[0] || {};
      const min = band0.statistics?.minimum ?? 0;
      const max = band0.statistics?.maximum ?? 255;
      // Drop both the source render's "empty" sentinel (e.g. 0) and the display
      // asset's own physical no-data, so a rescaled 8-bit visual matches the
      // full-res render (otherwise empty cells colour as the ramp's low end).
      const nodata = [...new Set([first.nodata, band0.nodata].flat().filter(v => v != null))];
      const render = {
        colormap_name: first.colormap_name,
        colormap: first.colormap,
        rescale: [[min, max]],
        nodata,
        bidx: [1],
      };
      return { asset, render, title: asset.title || key };
    }
    return { asset, render: null, title: asset.title || key };
  }

  // Lazily load the deck.gl backend (overlay + COG layer + decoder pool). Split
  // out as an overridable seam so unit tests can inject a test double and
  // exercise the reconciliation below without WebGL.
  async _loadDeckDeps() {
    const [{ MapboxOverlay }, { COGLayer, COGSource }, { DecoderPool, GeoTIFF }, { default: proj4 }] =
      await Promise.all([
        import('@deck.gl/mapbox'),
        import('@developmentseed/deck.gl-geotiff'),
        import('@developmentseed/geotiff'),
        import('proj4'),
      ]);
    // A layer builds its own proj4 transform from the asset's CRS. The alias
    // has to exist before that, or a geostationary grid fails inside the
    // layer. vite.config.js dedupes proj4, so this is the layer's instance.
    registerGeostationary(proj4);
    // COGLayer reads the EPSG:3857 definition when it opens a COG. See
    // utils/cogProjection for the grids west of -180 that need this.
    allowWebMercatorOverflow();
    return { MapboxOverlay, COGLayer, COGSource, DecoderPool, GeoTIFF };
  }

  // The Zarr backend, loaded only when a Zarr layer is actually switched on.
  // zarrita and the GeoZarr parser are a separate chunk from the COG reader,
  // so an item with no Zarr asset never downloads them. Split out as an
  // overridable seam, like _loadDeckDeps.
  async _loadZarrDeps() {
    const [{ ZarrLayer }, zarr, { default: proj4 }] = await Promise.all([
      import('@developmentseed/deck.gl-zarr'),
      import('zarrita'),
      import('proj4'),
    ]);
    // See the note in _loadDeckDeps. ZarrLayer reprojects every chunk, so it
    // needs the geostationary alias before it reads the store's CRS.
    registerGeostationary(proj4);
    return { ZarrLayer, zarr };
  }

  // Reconcile the deck.gl overlay with `_cogList`: one COGLayer per visible
  // descriptor, reusing cached instances so toggling one COG doesn't abort
  // another's in-flight tiles. Off descriptors stay in the picker but aren't
  // rendered (lazy), so listing 8 COGs only decodes the ones turned on.
  // Loading the deck backend is async; the caller-captured epoch (same
  // contract as _addParquetAssets) stops a superseded run from repointing a
  // newer call's overlay at its stale layer set.
  // The epoch default exists for genuine non-setAssets callers (setCogVisible
  // toggling a COG from the layer picker): they run outside any teardown, so
  // the current epoch is the correct one by definition. setAssets-driven
  // paths must always pass their captured epoch explicitly.
  // Every raster the deck overlay draws: the collection's own COGs and Zarr
  // variables, then the scenes a reader added on top of them. Draw order is
  // list order, so a scene chosen from the search draws over the collection's
  // mosaic or overview rather than under it.
  _rasterDescriptors() {
    return this._sceneList.length > 0 ? [...this._cogList, ...this._sceneList] : this._cogList;
  }

  async _syncCogLayers(epoch = this._overlayEpoch) {
    this._cogSyncFailed = false;
    // A deck overlay needs a map that can host a control. Tests exercise the
    // reconciliation by supplying such a map plus an injected `_loadDeckDeps`.
    if (!this.map || typeof this.map.addControl !== 'function') {return;}

    // Opening a COG reads its header over the network, so a sync can be in
    // flight for seconds. Anything that changes what should be on the map
    // starts another sync, and this run must then stop: without this, a COG
    // the user turned off while its header was loading still gets added, and
    // the picker cannot remove it because it already reads as off.
    const seq = ++this._cogSyncSeq;
    const stale = () => epoch !== this._overlayEpoch || seq !== this._cogSyncSeq;

    const visible = this._rasterDescriptors().filter(d => d.visible);
    if (visible.length === 0) {
      if (this._deckOverlay) {
        try { this.map.removeControl(this._deckOverlay); } catch { /* already removed */ }
        this._deckOverlay = null;
      }
      this._cogLayerCache.clear();
      // Nothing is on the map. Either the store's own metadata refused every
      // variable it has — in which case the reason is owed here, because no
      // store opens and the at-open guards never fire — or the reader simply
      // switched the layers off, and then any message about them has to come
      // down with them, or it stays on screen for a layer that is no longer
      // there and the next zoom puts it back.
      const refusal = this._zarrPreflightNotice();
      if (refusal) {
        this._zarrHeld = [];
        this._postNotice(refusal);
        this._zarrRefusalShown = true;
        return;
      }
      this._clearZarrRefusal();
      this._noticeZarrZoom([]);
      return;
    }

    try {
      const { MapboxOverlay, COGLayer, COGSource, DecoderPool, GeoTIFF } = await this._loadDeckDeps();
      if (stale()) {return SYNC_SUPERSEDED;}

      // Drop cached props no longer listed (e.g. evicted by the cap).
      const liveIds = new Set(this._rasterDescriptors().map(d => d.id));
      for (const id of [...this._cogLayerCache.keys()]) {
        if (!liveIds.has(id)) {this._cogLayerCache.delete(id);}
      }

      // A fresh COGLayer instance every sync, built from cached props. deck
      // matches instances by id and carries state across, so an unchanged
      // props object costs nothing. Reusing an instance is what breaks: deck
      // finalizes a layer it stops receiving, and refuses that instance if it
      // comes back ("finalized layer cannot be reused"), which is what a
      // hide-then-show of one layer did.
      //
      // Building props reads the COG header (see _makeCogLayerProps), so the
      // descriptors are opened in parallel. One COG that fails to open is
      // dropped on its own and leaves the others on the map.
      let failed = false;
      let zarrNotice = null;
      const built = await Promise.all(visible.map(async d => {
        // The entry goes in before the await, so a sync that starts while this
        // open is in flight joins it. Two opens of one COG would read the
        // header twice and give deck a second `source` object, which makes it
        // discard the layer's decoded tiles.
        let pending = this._cogLayerCache.get(d.id);
        if (!pending) {
          pending = d.kind === 'zarr'
            ? this._makeZarrLayerProps(d)
            : this._makeCogLayerProps(d, DecoderPool, GeoTIFF, COGSource)
              .then(props => ({ Layer: COGLayer, props }));
          this._cogLayerCache.set(d.id, pending);
        }
        try {
          return { id: d.id, ...await pending };
        } catch (err) {
          const label = d.kind === 'zarr' ? 'Zarr' : 'COG';
          console.warn(`Failed to open ${label} "${d.id}"`, err);
          // Drop the failed open so an identical retry opens it again. Only
          // this attempt's own entry: a later sync may have replaced it.
          if (this._cogLayerCache.get(d.id) === pending) {this._cogLayerCache.delete(d.id);}
          failed = true;
          // A Zarr layer that failed to open says why. A refusal carries the
          // reason it was refused for — the store's chunking, its projection,
          // its missing spatial metadata — and anything else falls back to the
          // generic reason, because a layer switched on that draws nothing and
          // says nothing reads as a bug in the browser.
          if (d.kind === 'zarr' && !zarrNotice) {
            zarrNotice = {
              format: 'zarr',
              reason: err?.reason ?? ZARR_NOTICE_ERROR,
              title: d.title,
              ...err?.detail,
            };
          }
          return null;
        }
      }));
      if (stale()) {return SYNC_SUPERSEDED;}
      this._cogSyncFailed = failed;
      if (zarrNotice) {
        // The refusal takes the one notice slot. The held-back list is dropped
        // with it, because a zoomend that still found the old list there would
        // replace this refusal with the zoom notice of a layer that is gone.
        this._zarrHeld = [];
        this._postNotice(zarrNotice);
        this._zarrRefusalShown = true;
      } else {
        // A walk that ran out of slices owes the reader a sentence for as
        // long as its layer is on the map drawing nothing. Nothing refused
        // that layer — it opened and every guard passed — so without this the
        // clear below would take the message down and leave a blank map with
        // no explanation. See _zarrEmptyNotice.
        const empty = this._zarrEmptyNotice();
        if (empty) {
          this._zarrHeld = [];
          this._postNotice(empty);
          this._zarrRefusalShown = true;
        } else {
          // Nothing was refused this time, so a refusal still on screen is
          // about a layer that is no longer there — the user switched the
          // refused variable off, or switched to one that draws.
          this._clearZarrRefusal();
          this._noticeZarrZoom(built);
        }
      }

      const layers = built.filter(Boolean).map(entry => new entry.Layer(entry.props));
      // Every visible COG failed to open, so there is nothing to draw. Empty
      // the overlay rather than leave an earlier sync's rasters on the map,
      // which the picker would no longer list. The next sync rebuilds it.
      if (layers.length === 0) {
        this._deckOverlay?.setProps({ layers: [] });
        return;
      }

      if (this._deckOverlay) {
        this._deckOverlay.setProps({ layers });
      } else {
        this._deckOverlay = new MapboxOverlay({ interleaved: false, layers });
        this.map.addControl(this._deckOverlay);
      }
    } catch (err) {
      console.warn('Failed to load COG layer via deck.gl', err);
    }
  }

  async _makeCogLayerProps(descriptor, DecoderPool, GeoTIFF, COGSource) {
    const { asset, render } = descriptor;
    const url = asset.getAbsoluteUrl?.() || asset.href;
    const props = {
      id: `stac-cog-${descriptor.id}`,
      // Opened here rather than handed to COGLayer as a URL, so tile reads go
      // through a GeoTIFF that merges a tile with its adjacent mask tile into
      // one range request. A URL would have COGLayer open it with the raw HTTP
      // source, which costs two requests per masked tile. See utils/cogSource.
      //
      // The opened GeoTIFF is then wrapped in a `COGSource` here rather than
      // left to the layer, for the same reason the Zarr path opens its own
      // source: an open that fails inside the layer fails where nothing is
      // watching, while one that fails here is caught by `_syncCogLayers` —
      // which logs it, drops the cache entry so a retry re-opens, and
      // withholds the asset signature so that retry is not treated as a
      // no-op. (The on-screen notice is the Zarr path's; a COG failure is
      // quiet.) The layer takes the opened source as `source`; it has taken
      // no `geotiff` prop since deck.gl-geotiff 0.10.
      source: await COGSource.open(await openCog(GeoTIFF, url)),
      // Off-main-thread codec decode via a first-party worker pool (see
      // getDecoderPool). The CPU colormap loop in makeRenderTileLoader still runs
      // on the main thread, so it stays bounded there (see renders.js).
      pool: getDecoderPool(DecoderPool),
      opacity: 0.9,
      // Keep the best-available coarser tiles visible until the finer level has
      // decoded, rather than blanking the area while decode is in flight.
      refinementStrategy: 'best-available',
      // Bound tile-fetch concurrency per layer so a viewport change across
      // several visible COGs doesn't flood the decoder pool.
      maxRequests: 4,
      // Bound cache by bytes, not tile count: a few large-tile COGs would blow a
      // count-based budget. ~64 MB of decoded RGBA per layer.
      maxCacheByteSize: 64 * 1024 * 1024,
    };
    if (render) {
      const { getTileData, renderTile } = makeRenderTileLoader(render);
      props.getTileData = getTileData;
      props.renderTile = renderTile;
    }
    return props;
  }

  // Open a Zarr descriptor's store and build its layer. Unlike a COG, which
  // is one picture whose header says how to draw it, a Zarr store has to be
  // inspected before the browser knows whether it can be drawn at all — see
  // makeZarrLayerProps, which throws a ZarrUnsuitableError when it cannot.
  async _makeZarrLayerProps(descriptor) {
    // The bounding box is read before the await. Loading the Zarr backend is a
    // chunk download, and the item can be navigated away from while it is in
    // flight: `this.stac` is then null, and a missing box would widen the zoom
    // guard from the item's own extent to the whole world. See issue #73.
    const bbox = this.stac?.getBoundingBox?.();
    const { ZarrLayer, zarr } = await this._loadZarrDeps();
    // A Zarr variable with no declared range reads one from the first chunk
    // that carries enough data to state one. Tiles drawn before that are held
    // uncoloured, so settling the range asks for a redraw: the props object is
    // cached here, its update trigger has already been bumped, and a sync
    // rebuilds the layer from it without reopening the store.
    const { props, minZoom, hasOverviews } = await makeZarrLayerProps(descriptor, {
      zarr,
      bbox,
      // Which slice of each non-spatial axis to draw: the reader's pins where
      // they set any, and the defaults otherwise. See setZarrSelection.
      pins: this._zarrPinsFor(descriptor),
      stepBack: this._zarrStepBack.get(descriptor.id) ?? 0,
      onEmptySlice: info => this._stepZarrPinBack(descriptor, info),
      onRepaint: () => { this._syncCogLayers(); },
    });
    return { Layer: ZarrLayer, props, minZoom, hasOverviews };
  }

  // Every chunk of this layer decoded with nothing drawable in it, so the
  // slice it is pinned to was allocated and never written.
  //
  // google-weathernext3 publishes its newest `init_time` as all-NaN for the
  // hours between the slice being allocated and the forecast landing in it.
  // "The latest slice" is what the default pin means, and on that store it
  // means a blank map with a layer switched on and nothing to say about it.
  //
  // So the pin walks back, one slice at a time, and each step rebuilds the
  // layer — which is the only way to change `selection`, a layer prop. The
  // next layer asks the same question of the slice it lands on, which is what
  // makes this a walk rather than a single step. The walk is bounded twice
  // over: by the number of steps, and by the start of the axis.
  //
  // At the layer, not at the drawer: a reader who never opens the drawer, or
  // who never touches a pin in it, sees the written slice too. The drawer is
  // not told — it goes on reporting "the latest", which is what the map is
  // looking for. Saying which slice it settled on would be a back-channel the
  // drawer has no prop for.
  //
  // @param info `{ axis, index }` — the pin the empty layer was drawn at.
  _stepZarrPinBack(descriptor, info) {
    const steps = this._zarrStepBack.get(descriptor.id) ?? 0;
    // Only about the layer the reader is still looking at. A step-back that
    // lands after the variable was switched off, or after the page moved on,
    // must not put it back on the map.
    if (!this._rasterDescriptors().some(d => d.id === descriptor.id && d.visible)) {return;}
    if (steps >= MAX_ZARR_STEP_BACK || !(info?.index > 0)) {
      // Nowhere left to walk. The store really does hold nothing at the end of
      // this axis — the loader's reference read has already ruled out an empty
      // view — and a layer switched on that draws nothing has to say why.
      const notice = {
        format: 'zarr',
        reason: ZARR_NOTICE_EMPTY,
        title: descriptor.title,
        axis: info?.axis ?? '',
      };
      this._zarrEmpty.set(descriptor.id, notice);
      this._armZarrStepReset();
      this._zarrHeld = [];
      this._postNotice(notice);
      this._zarrRefusalShown = true;
      return;
    }
    this._zarrStepBack.set(descriptor.id, steps + 1);
    this._armZarrStepReset();
    // The props carry the old pin, and the id they are cached against does
    // not, so the entry has to go or the rebuild would hand back the same
    // layer.
    this._cogLayerCache.delete(descriptor.id);
    this._zarrStepPending += 1;
    return Promise.resolve(this._syncCogLayers()).finally(() => {
      this._zarrStepPending -= 1;
      if (this._zarrStepPending === 0 && this._zarrStepRecheck) {
        this._zarrStepRecheck = false;
        this._resetZarrStepBack();
      }
    });
  }

  // The camera's position, coarse enough that holding still reads as still.
  //
  // Rounded to the zoom level and to quarter-viewports of longitude and
  // latitude, which is about the distance at which a Zarr store hands back
  // other chunks. Two marks that match are the same view for the purpose this
  // serves, and null means the map cannot say — in which case nothing here
  // claims the view changed.
  _zarrCameraMark() {
    const zoom = this.map?.getZoom?.();
    const centre = this.map?.getCenter?.();
    if (!Number.isFinite(zoom)) {return null;}
    if (!Number.isFinite(centre?.lng) || !Number.isFinite(centre?.lat)) {return null;}
    const z = Math.round(zoom);
    const step = 360 / Math.pow(2, z) / 4;
    return `${z}:${Math.round(centre.lng / step)}:${Math.round(centre.lat / step)}`;
  }

  // Drop the walks in effect and re-open the stores from the head.
  _resetZarrStepBack() {
    if (this._zarrStepBack.size === 0 && this._zarrEmpty.size === 0) {
      this._disarmZarrStepReset();
      return undefined;
    }
    this._forgetZarrStepBack();
    this._zarrStepCamera = null;
    return this._syncCogLayers();
  }

  // Undo the walks and let the store be asked again.
  //
  // A step is a claim about the store as it was when the walk ran, and a
  // growing archive fills its head slice mid-session — so the claim has to
  // expire. Dropping the cached props is what makes the next sync re-open
  // from the head and re-run the check; without that the rebuild would hand
  // back the stepped layer unchanged.
  //
  // @param ids The descriptors to forget, or every walk when omitted.
  _forgetZarrStepBack(ids = null) {
    const forget = ids ?? [...this._zarrStepBack.keys(), ...this._zarrEmpty.keys()];
    for (const id of forget) {
      if (this._zarrStepBack.delete(id) || this._zarrEmpty.delete(id)) {
        this._cogLayerCache.delete(id);
      }
    }
    if (this._zarrStepBack.size === 0 && this._zarrEmpty.size === 0) {
      this._disarmZarrStepReset();
    }
  }

  // The camera moved, so ask the store again.
  //
  // A walk is a fact about one slice, not about one view, so panning does not
  // invalidate it on its own — but the reader who comes back to a store after
  // the publisher filled its head slice must not be left four slices behind
  // with nothing saying so, and a move is the cheapest honest moment to
  // re-check. The listener exists only while a walk does, so a store that
  // never stepped pays nothing for it.
  //
  // Only a move that went somewhere counts. `moveend` fires for every gesture,
  // a click that nudged nothing included, and forgetting a walk there would
  // re-open the store and re-run the whole bounded walk — four re-opens and
  // three reference reads — per gesture, on stores chunked whole-globe where
  // the view has no bearing on what decodes. So the mark taken when the walk
  // began is compared with the mark now, and a walk still rebuilding is left
  // alone until it settles.
  _armZarrStepReset() {
    this._zarrStepCamera ??= this._zarrCameraMark();
    if (this._zarrStepResetHandler || typeof this.map?.on !== 'function') {return;}
    this._zarrStepResetHandler = () => {
      if (this._zarrStepBack.size === 0 && this._zarrEmpty.size === 0) {
        this._disarmZarrStepReset();
        return;
      }
      const mark = this._zarrCameraMark();
      if (mark !== null && mark === this._zarrStepCamera) {return;}
      if (this._zarrStepPending > 0) {
        this._zarrStepRecheck = true;
        return;
      }
      this._resetZarrStepBack();
    };
    this.map.on('moveend', this._zarrStepResetHandler);
  }

  _disarmZarrStepReset() {
    this._zarrStepCamera = null;
    this._zarrStepRecheck = false;
    if (!this._zarrStepResetHandler) {return;}
    try { this.map?.off?.('moveend', this._zarrStepResetHandler); } catch { /* map already gone */ }
    this._zarrStepResetHandler = null;
  }

  // The notice a walk that ran out of slices still owes, or null.
  //
  // Re-read on every sync rather than posted once. `_clearZarrRefusal` drops
  // whatever this layer put up as soon as a pass finds nothing refused, and a
  // store whose newest slices are unwritten refuses nothing — it opens, it
  // draws nothing, and this sentence is the only thing on screen saying why.
  // It comes down when the variable is switched off or the walk is forgotten,
  // which is to say when the blank it explains is gone.
  _zarrEmptyNotice() {
    for (const descriptor of this._rasterDescriptors()) {
      if (descriptor.visible && this._zarrEmpty.has(descriptor.id)) {
        return this._zarrEmpty.get(descriptor.id);
      }
    }
    return null;
  }

  // Tell the user why a Zarr layer that loaded fine is drawing nothing.
  //
  // A store with no overviews is held back below the zoom where its one level
  // is affordable (see zarrMinZoom), and deck.gl's answer to a viewport below
  // a layer's `minZoom` is an empty tile list. That is correct but silent, and
  // a blank map with a layer switched on reads as a bug.
  //
  // The message has to follow the viewport, so the held-back layers are kept
  // and re-checked on every zoom: the notice clears itself once the user
  // zooms in far enough for the data to draw.
  _noticeZarrZoom(built) {
    this._zarrHeld = built.filter(entry => entry && entry.minZoom > 0);
    if (this._zarrHeld.length === 0) {
      // Nothing is held back any more: the held layer was switched off, or the
      // user switched to a variable that draws at this zoom. Either way a zoom
      // notice this layer put up is now about nothing, so it comes down here
      // rather than waiting for a zoom that may never happen.
      this._clearZarrZoomNotice();
      return;
    }
    if (!this._zarrZoomHandler && typeof this.map?.on === 'function') {
      this._zarrZoomHandler = () => this._applyZarrZoomNotice();
      this.map.on('zoomend', this._zarrZoomHandler);
    }
    this._applyZarrZoomNotice();
  }

  // Take down a zoom notice this layer put up, and only that one. The flag is
  // what says the notice on screen is ours; without it a clear would wipe
  // whatever another format had put there.
  _clearZarrZoomNotice() {
    if (!this._zarrZoomNoticeShown) {return;}
    this._zarrZoomNoticeShown = false;
    this._postNotice(null);
  }

  // The notice for a store whose every variable the metadata already refused.
  //
  // Task 9 pre-disables a refused variable, which is what keeps a reader from
  // switching on a layer that cannot draw. For a store with one drawable
  // variable left that is the whole story — the fallback in _buildZarrList
  // draws it. For a store with none, nothing opens, so the guards in
  // makeZarrLayerProps that used to throw this very message never run, and the
  // map goes blank with the reason readable only inside the layer-control
  // popover. The refusal already carries it: the same three reasons, in the
  // same notice shapes MapView reads (see zarrNoticeText).
  //
  // Null unless every listed Zarr variable is refused, so a reader who simply
  // switched a drawable layer off is not told something is wrong.
  _zarrPreflightNotice() {
    const zarrDescs = this._cogList.filter(d => d.kind === 'zarr');
    if (zarrDescs.length === 0 || !zarrDescs.every(d => d.refusal)) {return null;}
    // The first listed variable's reason. A store whose variables refuse for
    // different reasons has one notice slot, and the first row is the one a
    // reader opening the popover reads first.
    const { refusal, title } = zarrDescs[0];
    const notice = { format: 'zarr', title };
    if (refusal.reason === 'heavy') {
      return {
        ...notice,
        reason: ZARR_NOTICE_CHUNK_SHAPE,
        amplification: Math.round(refusal.factor),
        max: MAX_CHUNK_AMPLIFICATION,
      };
    }
    if (refusal.reason === 'codec') {
      return { ...notice, reason: ZARR_NOTICE_CODEC, codecs: refusal.codec };
    }
    return { ...notice, reason: ZARR_NOTICE_NO_GEO };
  }

  // Take down a refusal notice this layer put up, and only that one. The flag
  // is what says the notice on screen is ours; without it a clear would wipe
  // whatever another format had put there.
  _clearZarrRefusal() {
    if (!this._zarrRefusalShown) {return;}
    this._zarrRefusalShown = false;
    this._postNotice(null);
  }

  // Every notice this layer puts on the map goes through here.
  //
  // There is one notice slot and three messages competing for it: a GeoParquet
  // file too large to draw, a Zarr store that was refused, and a Zarr store
  // held back below its minimum zoom. Only the last of those re-posts on its
  // own — on every zoomend — so without a record of what is already on screen
  // it overwrote the other two the moment the user zoomed. See
  // _applyZarrZoomNotice, which is the one emission that defers.
  //
  // Posting also drops both Zarr flags, and the two emissions that own one set
  // it again straight after. That is what keeps a flag meaning "this message
  // of mine is the one on screen" rather than "I posted one once": a stale
  // flag would have a later clear wipe whatever had replaced it.
  _postNotice(notice) {
    this._activeNotice = notice ?? null;
    this._zarrRefusalShown = false;
    this._zarrZoomNoticeShown = false;
    this._rasterZoomNoticeShown = false;
    this.options.onVectorNotice?.(notice ?? null);
  }

  // The same hold, for a raster tileset the service holds back from low zooms.
  //
  // A raster source draws nothing below its `minzoom` — a mosaic whose tiles
  // start at z8 is blank at z4 — and a blank map under a layer that is
  // switched on reads as a bug. So the message follows the viewport exactly as
  // the Zarr one does: the held sources are kept and re-checked on every zoom,
  // and the notice clears itself once the data draws.
  //
  // This is deliberately a report, not a switch. Choosing another tier at that
  // zoom — an overview COG below the mosaic, item COGs above it — is the
  // seamless raster layer's job (cng-map-widgets#19), and it will replace this
  // notice with the tier it draws instead.
  _noticeRasterZoom() {
    if (this._rasterHeld.length === 0) {
      this._clearRasterZoomNotice();
      return;
    }
    if (!this._rasterZoomHandler && typeof this.map?.on === 'function') {
      this._rasterZoomHandler = () => this._applyRasterZoomNotice();
      this.map.on('zoomend', this._rasterZoomHandler);
    }
    this._applyRasterZoomNotice();
  }

  // Take down a raster zoom notice this layer put up, and only that one — the
  // flag is what says the notice on screen is ours. See _clearZarrZoomNotice.
  _clearRasterZoomNotice() {
    if (!this._rasterZoomNoticeShown) {return;}
    this._rasterZoomNoticeShown = false;
    this._postNotice(null);
  }

  _applyRasterZoomNotice() {
    const zoom = this.map?.getZoom?.();
    if (typeof zoom !== 'number') {return;}
    // With nothing held back there is no notice of ours to put up or take
    // down, and clearing here would wipe another format's. _noticeRasterZoom
    // owns the clearing, as it does on the Zarr path.
    if (!this._rasterHeld?.length) {return;}
    const held = this._rasterHeld.find(entry => entry.minZoom > zoom);
    if (!held) {
      this._clearRasterZoomNotice();
      return;
    }
    // Another format's message holds the slot. This notice re-posts on every
    // zoom, so it waits rather than replacing one that does not.
    if (this._activeNotice && this._activeNotice.format !== 'raster') {return;}
    this._postNotice({
      format: 'raster',
      reason: RASTER_NOTICE_ZOOM_IN,
      minZoom: held.minZoom,
    });
    this._rasterZoomNoticeShown = true;
  }

  _applyZarrZoomNotice() {
    const zoom = this.map?.getZoom?.();
    if (typeof zoom !== 'number') {return;}
    // With nothing held back there is no zoom notice to put up or take down.
    // Taking the notice down here anyway would wipe another format's notice —
    // a GeoParquet file too large to draw — on the next zoom the user makes.
    // _noticeZarrZoom owns the clearing, because it is what knows the held
    // list just became empty.
    if (!this._zarrHeld?.length) {return;}
    const held = this._zarrHeld.find(entry => entry.minZoom > zoom);
    if (!held) {
      // Only clear a notice this check is responsible for. Another format's
      // notice (a GeoParquet file that was too large) must survive a zoom.
      this._clearZarrZoomNotice();
      return;
    }
    // Another format's message holds the slot. A GeoParquet file too large to
    // draw is still too large at the next zoom, and this notice re-posts on
    // every one of them, so it waits rather than replacing it.
    if (this._activeNotice && this._activeNotice.format !== 'zarr') {return;}
    this._postNotice({
      format: 'zarr',
      reason: ZARR_NOTICE_ZOOM_IN,
      minZoom: held.minZoom,
      hasOverviews: held.hasOverviews,
    });
    this._zarrZoomNoticeShown = true;
  }

  fit(padding = { top: 50, bottom: 50, left: 50, right: 60 }) {
    if (!this.stac || !this.map) {return;}
    const bbox = this.stac.getBoundingBox();
    if (!bbox || bbox.length < 4) {return;}
    this._fitBbox(bbox, padding);
  }

  // Move the map to show the bbox [west, south, east, north]. With `overview`,
  // a bbox that spans the world starts 2 zoom levels in.
  _fitBbox(bbox, padding = { top: 50, bottom: 50, left: 50, right: 60 }, { overview = true } = {}) {
    if (!this.map || typeof this.map.fitBounds !== 'function') {return;}
    const bounds = [[bbox[0], bbox[1]], [bbox[2], bbox[3]]];
    // For global/near-global data, fitBounds lands at z0–1 where the world
    // repeats and vertical panning is locked. Start 2 levels in: compute the
    // fit camera and jump there with a higher zoom.
    if (overview && isGlobalBbox(bbox) && typeof this.map.cameraForBounds === 'function') {
      const cam = this.map.cameraForBounds(bounds, { padding });
      if (cam && cam.center) {
        // Center on the geographic midpoint of the bbox. cameraForBounds'
        // own center sits far north because web-mercator stretches high
        // latitudes, which leaves the view looking too northern.
        const center = [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2];
        this.map.jumpTo({
          center,
          zoom: Math.min((cam.zoom ?? 0) + 2, 16),
        });
        return;
      }
    }

    this.map.fitBounds(bounds, { padding, maxZoom: 16 });
  }

  isEmpty() {
    return this.layerIds.length === 0 && this._cogList.length === 0 && this._overlayLayerIds.length === 0;
  }

  getChildrenLayerIds() {
    return [CHILDREN_FILL_LAYER, CHILDREN_LINE_LAYER, CHILDREN_POINT_LAYER].filter(id =>
      this.layerIds.includes(id)
    );
  }

  getFootprintLayerIds() {
    return [STAC_FILL_LAYER, STAC_LINE_LAYER].filter(id =>
      this.layerIds.includes(id)
    );
  }

  // The layers that draw the data itself, from a style or the default
  // layers: what a pointer over the map can point at. Footprints and
  // children are left out.
  // The pointer asks once per frame, so the answer is held until the layer set
  // changes (see _bumpRevision).
  getDataLayerIds() {
    if (this._dataLayerIds) {return this._dataLayerIds;}
    // The mosaic footprint tier is tracked as an overlay too, so it has to be
    // named here as well. Left in, it is the topmost hit over a mosaiced
    // collection and the hover card reads the mirror's item attributes
    // instead of the data under the pointer.
    const skip = new Set([
      ...this.getFootprintLayerIds(),
      ...this.getChildrenLayerIds(),
      ...this.getMosaicFootprintLayerIds()
    ]);
    this._dataLayerIds = [...new Set([...this._glStyleLayerIds, ...this._overlayLayerIds])]
      .filter(id => !skip.has(id) && this.map?.getLayer?.(id));
    return this._dataLayerIds;
  }

  getAllOverlayLayerIds() {
    return [...this.getFootprintLayerIds(), ...this.getChildrenLayerIds(), ...this._overlayLayerIds];
  }

  /**
   * How many raster layers the layer picker could not list: COG assets, plus
   * the variables of a Zarr store past the same cap. See COG_LAYER_CAP.
   */
  getCogOverflowCount() {
    return this._cogOverflow;
  }

  getAssetOverlays() {
    const overlays = [];
    for (let i = 0; i < this._overlayAssetMeta.length; i++) {
      const meta = this._overlayAssetMeta[i];
      // Tracked explicitly rather than matched on an id prefix: once a style
      // binds, the layers over this source carry the publisher's own ids, and
      // a prefix rule would find none of them — dropping the asset from the
      // layer control and leaving the user unable to toggle it off.
      const layerIds = this._overlayLayerIdsBySource.get(meta.sourceId) || [];
      if (layerIds.length > 0) {
        const vis = this.map?.getLayoutProperty(layerIds[0], 'visibility');
        overlays.push({
          id: meta.sourceId,
          title: meta.title,
          type: 'maplibre',
          asset: true,
          visible: vis !== 'none',
          layerIds,
        });
      }
    }
    for (const d of this._rasterDescriptors()) {
      overlays.push({
        id: d.id,
        title: d.title || d.id,
        type: 'deckgl',
        visible: d.visible,
        legend: d.legend || [],
        // Why the map will not draw this one, where its metadata already said
        // so. The layer control greys the row and names the reason.
        ...(d.refusal ? { refusal: d.refusal } : {}),
        // A scene a reader added carries its own extent, so the layer picker
        // can offer "zoom to" for it the way cng-map-widgets#23 does.
        ...(d.scene ? { scene: true, bbox: d.bbox } : {}),
      });
    }
    return overlays;
  }

  setCogVisible(id, visible) {
    const descriptor = this._rasterDescriptors().find(d => d.id === id);
    if (!descriptor || descriptor.visible === visible) {return;}
    // A variable the metadata already refused stays off, whoever asks. The
    // layer control greys its row, and this is the same answer for any other
    // caller. See _buildZarrList.
    if (visible && descriptor.refusal) {return;}
    descriptor.visible = visible;
    return this._syncCogLayers();
  }

  /**
   * The reader picked a variable, or moved a pin, in the Zarr store drawer.
   *
   * The same shape as setQueryRows: the page hears the drawer's event and
   * hands it here, and this is where it becomes what the map draws. The
   * drawer knows the store's metadata and nothing else; only the map has the
   * layers, the list and the opened arrays.
   *
   * Two things come out of one selection, and they land in two places:
   *
   *  - which variable is drawn, which _buildZarrList applies, because it is
   *    the only thing that decides what is visible;
   *  - which slice it is drawn at, which _makeZarrLayerProps passes into the
   *    layer's `selection` prop.
   *
   * So the list the picked store owns is patched in place rather than rebuilt:
   * a rebuild would take every other layer's visibility with it, and the
   * reader's layer-picker toggles are theirs. A pin change moves nothing in
   * the list at all, but the props built from the old pin are cached against
   * the descriptor's id — which does not carry the pin — so they are dropped
   * here or the new pin would never reach a layer.
   *
   * @param selection `{ asset, variable, pins }`, as ZarrViewer emits it. A
   *   store whose every variable the metadata refused emits a null
   *   `variable`, which leaves the map's own choice alone.
   */
  async setZarrSelection(selection) {
    const next = selection
      ? {
        asset: selection.asset ?? null,
        variable: selection.variable ?? null,
        pins: selection.pins ?? {},
      }
      : null;
    // The drawer re-emits on any upstream invalidation it cannot tell from a
    // real change, and each rebuild here costs a store open. Compared by
    // value, which is what the drawer's own key does.
    if (JSON.stringify(this._zarrSelection ?? null) === JSON.stringify(next)) {return;}
    // The drawer's first emit, on mount, describes what the map already draws:
    // it arrives with no selection before it and names no slice of any axis
    // (`moved` is how a pin says the reader chose it). Nothing downstream of a
    // pin changed, so the purge and the forget below would re-open the store
    // and restart an in-flight walk for a selection that asked for the same
    // picture. The variable it names is still applied, further down.
    const namesNoSlice = this._zarrSelection == null
      && Object.values(next?.pins ?? {}).every(pin => !pin?.moved);
    const pinsMoved = !namesNoSlice
      && JSON.stringify(this._zarrSelection?.pins ?? null)
        !== JSON.stringify(next?.pins ?? null);
    this._zarrSelection = next;
    if (this._cogList.every(d => d.kind !== 'zarr')) {return;}
    if (pinsMoved) {
      // The named store's layers only. Another store on the same page takes
      // no pins from this selection, so dropping its props would re-open it
      // for nothing.
      for (const d of this._cogList) {
        if (d.kind === 'zarr' && this._zarrSelectionNames(d.asset)) {
          this._cogLayerCache.delete(d.id);
        }
      }
    }
    // A new selection is a new question for the store, so the walk back off
    // an unwritten slice starts again rather than being re-applied on trust.
    // A growing archive fills its head slice mid-session, and a count kept
    // from before would jump the reader N slices back without asking. Not for
    // a first selection that names no slice: see `namesNoSlice` above.
    if (!namesNoSlice) {
      this._forgetZarrStepBack(this._cogList.filter(
        d => d.kind === 'zarr' && this._zarrSelectionNames(d.asset)).map(d => d.id));
    }
    if (this._applyZarrSelectionToList()) {this._bumpRevision();}
    await this._syncCogLayers();
  }

  // Whether the reader's selection names this store.
  //
  // Matched against every key of the deduped group, not the survivor's alone.
  // The drawer and the map each run the dedupe over their own asset list — the
  // map drops a store its tile server already renders first — so the listing
  // that survived there may be the one that was dropped here. A selection
  // naming it must still find the store it means, rather than silently
  // selecting nothing. See dedupeZarrAssets.
  _zarrSelectionNames(asset) {
    const named = this._zarrSelection?.asset;
    if (!named) {return false;}
    const key = cogKey(asset);
    if (named === key) {return true;}
    return Boolean(this._zarrAliasKeys?.get(asset)?.has(named));
  }

  // Move the drawn variable of one store onto the one the reader picked.
  //
  // Over `preferred`, and over the drawable-sibling fallback: both exist to
  // choose for a reader who has not, and this reader has.
  //
  // Which variable, not whether the store draws at all. The drawer emits a
  // selection as soon as it mounts, before the reader has touched anything,
  // so reading that as "show this store" would put back a store they left out
  // of their asset selection. `shown` is the caller's answer to that
  // question, because the two callers know it differently.
  //
  // A variable the metadata refused is left where it is. The drawer disables
  // those rows, so this is only reachable through a stale selection, and
  // blanking the map over one would say less than drawing the sibling that
  // works.
  //
  // @returns Whether anything moved.
  _pickZarrVariable(asset, descriptors, shown) {
    const picked = this._zarrSelection?.variable;
    if (!picked || !shown || !this._zarrSelectionNames(asset)) {return false;}
    const chosen = descriptors.find(d => d.variable?.name === picked && !d.refusal);
    if (!chosen) {return false;}
    let moved = false;
    for (const d of descriptors) {
      if (d.visible !== (d === chosen)) {
        d.visible = d === chosen;
        moved = true;
      }
    }
    return moved;
  }

  // The same pick, applied to the list that is already on the map.
  //
  // A selection change must not rebuild the raster list. `_addCogAssets`
  // recomputes every descriptor's `visible` from the asset selection, which
  // is right on the setAssets path and wrong here: a COG the reader switched
  // off in the layer picker would come back on because they moved a pin in
  // the Zarr drawer. The pick only ever moves visibility inside one store, so
  // that is all this touches.
  //
  // `shown` is read off the descriptors here: by this point the fallback has
  // run and the reader may since have switched the store off, and either way
  // the list says what is on the map better than the asset selection does.
  _applyZarrSelectionToList() {
    const group = this._cogList.filter(
      d => d.kind === 'zarr' && this._zarrSelectionNames(d.asset));
    if (group.length === 0) {return false;}
    return this._pickZarrVariable(group[0].asset, group, group.some(d => d.visible));
  }

  // The pins to draw this descriptor's variable at: the reader's, when their
  // selection names its store, and otherwise none. Pins are keyed by dimension
  // name, which is a fact about the store rather than about one variable of
  // it, so they apply to every variable of the store the reader set them on.
  _zarrPinsFor(descriptor) {
    return this._zarrSelectionNames(descriptor.asset)
      ? (this._zarrSelection?.pins ?? null)
      : null;
  }

  setFootprintVisible(visible) {
    const val = visible ? 'visible' : 'none';
    for (const id of this.getFootprintLayerIds()) {
      if (this.map.getLayer(id)) {
        this.map.setLayoutProperty(id, 'visibility', val);
      }
    }
  }

  getVisibleStacReferences() {
    if (!this.children) {return [];}
    const items = this.children.isItemCollection
      ? this.children.features
      : this.children.collections;
    if (!items) {return [];}
    return items.filter(item => item instanceof STACReference);
  }

  remove() {
    this._clearLayers();
    // The scenes go with the map they were added to. A new map belongs to
    // another collection, and its own search starts from nothing added.
    this._sceneList = [];
    this._sceneFootprintLayerIds = [];
    this._sceneFootprints = null;
    this._removeCogLayers();
    this._removeOverlayLayers();
    if (this._zarrZoomHandler) {
      try { this.map?.off?.('zoomend', this._zarrZoomHandler); } catch { /* map already gone */ }
      this._zarrZoomHandler = null;
    }
    this._disarmZarrStepReset();
    if (this._rasterZoomHandler) {
      try { this.map?.off?.('zoomend', this._rasterZoomHandler); } catch { /* map already gone */ }
      this._rasterZoomHandler = null;
    }
    if (this._tileServerErrorHandler) {
      try { this.map?.off?.('error', this._tileServerErrorHandler); } catch { /* map already gone */ }
      this._tileServerErrorHandler = null;
    }
    // The instance is done for: nothing will read these bytes, so stop paying
    // for them, and release the decoded FeatureCollections.
    this._abortInflightParquet();
    this._parquetResultCache.clear();
  }

  async readdAfterStyleChange() {
    const { stac, children, assets, _activeGlStyle, _activeGlStyleBaseUrl, _autoStac } = this;
    // The footprints of a scene search survive a basemap change: they describe
    // the answer the panel still shows, not the style under it. _clearLayers
    // below takes their source with everything else, so they are re-added once
    // the collection's own layers are back.
    const sceneFootprints = this._sceneFootprints;
    // A basemap/style change may leave some of our sources and layers behind
    // (MapLibre's setStyle does not always wipe imperatively-added sources).
    // Tear them down through the removal helpers, which both delete the map
    // objects and reset the id-tracking arrays. We must NOT zero those arrays
    // first: the helpers iterate them to know what to remove, so clearing them
    // early leaks the sources and makes the re-add throw "source already
    // exists" (e.g. stac-tile-0 for PMTiles assets).
    // _removeCogLayers() clears the setAssets idempotency signature, so the
    // upcoming setAssets() rebuilds from scratch rather than no-opping on the
    // unchanged asset set (which would leave layers gone — issue #13 regression).
    this._clearLayers();
    this._removeCogLayers();
    this._removeOverlayLayers();
    if (stac) {this.setStac(stac);}
    if (children) {this.setChildren(children);}
    // The re-add below is only needed if the asset path didn't already do it.
    // It usually does — setAssets re-binds the active style in its tail — and
    // each application costs a full re-tessellation of every loaded geojson
    // tile, so paying it twice per basemap switch is worth avoiding.
    const appliedBefore = this._glStyleApplyCount;
    // Assets that autoLoadVisualAssets chose are only the format it preferred.
    // Choose again from the whole collection, so a query can still swap tiles
    // for a table after the basemap changes.
    if (_autoStac) {
      await this.autoLoadVisualAssets(_autoStac);
    } else if (assets) {
      await this.setAssets(assets);
    } else if (stac) {
      await this.autoLoadVisualAssets(stac);
    }
    // The exception the count catches: a collection whose only renderable
    // content is the style's own inline sources never reaches that tail, and
    // neither does a setAssets that bailed early (no assets, stale epoch).
    if (_activeGlStyle && this._glStyleApplyCount === appliedBefore) {
      this.applyGlStyle(_activeGlStyle, _activeGlStyleBaseUrl);
    }
    if (sceneFootprints) {
      this._sceneFootprintLayerIds = [];
      this.setSceneFootprints(sceneFootprints);
    }
  }

  // Record a change to the layer set. Every method that adds or removes a
  // layer, or rebuilds the raster list, calls this. A host listener may run
  // several times for one draw: a draw passes through several of them.
  _bumpRevision() {
    this.revision++;
    this._dataLayerIds = null;
    this._onLayersChanged?.(this.revision);
  }

  _addSource(id, spec) {
    if (this.map.getSource(id)) {
      const style = this.map.getStyle();
      if (style?.layers) {
        for (const layer of style.layers) {
          if (layer.source === id) {
            this.map.removeLayer(layer.id);
          }
        }
      }
      this.map.removeSource(id);
    }
    this.map.addSource(id, spec);
    if (!this.sourceIds.includes(id)) {this.sourceIds.push(id);}
  }

  // Every layer this object owns, by id. Used to tell our own layers apart from
  // the basemap's when working out where in the stack new layers belong.
  //
  // `extra` covers the layer currently being inserted: the callers push into
  // the tracking arrays only after the add succeeds, so without it the layer
  // that triggered the reorder would not be counted as ours.
  _ownLayerIds(extra = null) {
    const ids = new Set([...this.layerIds, ...this._overlayLayerIds, ...this._glStyleLayerIds]);
    if (extra) {ids.add(extra);}
    return ids;
  }

  // Draw order, cheaply. getLayersOrder avoids serialising the whole style,
  // which getStyle() would do on every insert.
  _layerOrder() {
    return this.map.getLayersOrder();
  }

  // Data belongs above the basemap's ground and below its labels, so place
  // names and street names stay legible instead of being drawn over. This only
  // gets the data close — see _sinkBasemapGeometry for why that is not enough.
  _labelInsertionPoint(extra = null) {
    const ours = this._ownLayerIds(extra);
    for (const id of this._layerOrder()) {
      if (ours.has(id)) {continue;}
      if (this.map.getLayer(id)?.type === 'symbol') {return id;}
    }
    return undefined;
  }

  // Anchoring before the first symbol layer is only an approximation of "below
  // the labels", because a basemap's first symbol layer need not be the bottom
  // of its label band. The Carto styles this pass was written against opened
  // their labels with `waterway_label` at index 13 of 93, beneath every tunnel,
  // road and building layer, so anchoring there alone buried the data under 53
  // of them, `building` and `building-top` included.
  //
  // The Protomaps styles the app ships now do not need the pass: their label
  // band is contiguous and last, `address_label` onward at index 57 of 71 in
  // Light, Positron and Dark and at 41 of 55 in the hybrid, with no other kind
  // of layer above it. The pass stays because a basemap is configurable, and
  // because a style revision can split the band again without warning.
  //
  // So the anchor only gets the data close, and this pass finishes the job:
  // every basemap layer still drawn above the data that is not a label sinks
  // below it. What remains above is exactly the symbol layers, which is the
  // stack we want — ground, buildings, data, labels — on any basemap, whether
  // its labels arrive in one band or several.
  //
  // Idempotent: it only moves a layer currently drawn after our data, so once
  // the stack is right this costs a couple of array scans and no moves.
  _sinkBasemapGeometry(extra = null) {
    const ours = this._ownLayerIds(extra);
    if (ours.size === 0) {return;}
    const order = this._layerOrder();
    const firstOursAt = order.findIndex(id => ours.has(id));
    if (firstOursAt === -1) {return;}
    const firstOurs = order[firstOursAt];
    for (let i = firstOursAt + 1; i < order.length; i++) {
      const id = order[i];
      if (ours.has(id)) {continue;}
      const layer = this.map.getLayer(id);
      // Labels stay above the data; everything else sinks below it.
      if (!layer || layer.type === 'symbol') {continue;}
      try {
        this.map.moveLayer(id, firstOurs);
      }
      catch (err) {
        // A basemap we cannot reorder is not worth failing the render over.
        console.warn(`Failed to move basemap layer "${id}" below the data`, err);
      }
    }
  }

  // Single seam for adding a data layer. Geometry goes below the basemap's
  // labels so place and street names stay readable over it. A collection's own
  // symbol layers are the exception: those are the data's labels, and burying
  // them under the basemap's would defeat the point of a labelled style.
  _addLayerBelowLabels(spec) {
    if (this.map.getLayer(spec.id)) {
      this.map.removeLayer(spec.id);
    }
    const beforeId = spec.type === 'symbol' ? undefined : this._labelInsertionPoint(spec.id);
    this.map.addLayer(spec, beforeId);
    this._sinkBasemapGeometry(spec.id);
    this._bumpRevision();
  }

  _addLayer(spec) {
    this._addLayerBelowLabels(spec);
    if (!this.layerIds.includes(spec.id)) {this.layerIds.push(spec.id);}
  }

  // Guarded add for tile (PMTiles/TileJSON/XYZ/raster) sources. Like
  // _addSource, but tracks into _overlaySourceIds. Removing any pre-existing
  // source (and its layers) first means a re-add after a style change can
  // never throw "source already exists".
  _addOverlaySource(id, spec) {
    if (this.map.getSource(id)) {
      const style = this.map.getStyle();
      if (style?.layers) {
        for (const layer of style.layers) {
          if (layer.source === id) {
            try { this.map.removeLayer(layer.id); } catch { /* ignore */ }
          }
        }
      }
      try { this.map.removeSource(id); } catch { /* ignore */ }
    }
    this.map.addSource(id, spec);
    if (!this._overlaySourceIds.includes(id)) {this._overlaySourceIds.push(id);}
  }

  _removeLayersById(ids) {
    for (const id of ids) {
      if (this.map.getLayer(id)) {
        this.map.removeLayer(id);
      }
      this.layerIds = this.layerIds.filter(lid => lid !== id);
    }
    this._bumpRevision();
  }

  _removeSourceById(id) {
    if (this.map.getSource(id)) {
      this._removeLayersOf(id);
      this.map.removeSource(id);
    }
    this.sourceIds = this.sourceIds.filter(sid => sid !== id);
  }

  // Every layer of the style that draws from one source. MapLibre refuses to
  // remove a source a layer still uses, and this instance does not track each
  // layer it adds: a footprint layer is deliberately out of `layerIds`, so the
  // layer picker does not list it. The style itself is the record that holds
  // either way.
  _removeLayersOf(sourceId) {
    for (const layer of this.map.getStyle()?.layers ?? []) {
      if (layer.source !== sourceId) {continue;}
      if (this.map.getLayer(layer.id)) {this.map.removeLayer(layer.id);}
      this.layerIds = this.layerIds.filter(lid => lid !== layer.id);
    }
    this._bumpRevision();
  }

  _clearLayers() {
    for (const id of [...this.layerIds]) {
      if (this.map.getLayer(id)) {
        this.map.removeLayer(id);
      }
    }
    for (const id of [...this.sourceIds]) {
      if (this.map.getSource(id)) {
        // A layer of this source that `layerIds` does not hold is still on the
        // map, and MapLibre refuses the source while it is.
        this._removeLayersOf(id);
        this.map.removeSource(id);
      }
    }
    this.layerIds = [];
    this.sourceIds = [];
    this._bumpRevision();
  }

  _removeCogLayers() {
    if (this._deckOverlay && this.map) {
      try { this.map.removeControl(this._deckOverlay); } catch { /* already removed */ }
      this._deckOverlay = null;
    }
    this._cogList = [];
    this._cogOverflow = 0;
    this._cogLayerCache.clear();
    // No Zarr layer is held back any more, and no zoom notice of ours is on
    // screen. Leaving the flag set would have the next zoomend clear a notice
    // that by then belongs to another format. See _applyZarrZoomNotice.
    this._zarrHeld = [];
    this._zarrZoomNoticeShown = false;
    // The walk back off an unwritten slice is a fact about one store's layers,
    // and those layers are gone. A new entity opens on its own head slice.
    this._zarrStepBack.clear();
    this._zarrEmpty.clear();
    this._disarmZarrStepReset();
    // Invalidate the setAssets idempotency signature here so every teardown path
    // (setAssets, remove, readdAfterStyleChange) forces the next setAssets to
    // rebuild. A successful setAssets run re-records the signature at its end;
    // failed runs leave it cleared so an identical retry actually retries.
    this._assetsSig = null;
    this._bumpRevision();
  }

  _removeOverlayLayers() {
    // Invalidate in-flight async adds (e.g. a GeoParquet download): they check
    // the epoch after each await and bail if a newer setAssets has taken over,
    // instead of pushing duplicate meta/layers on top of the new state.
    this._overlayEpoch++;
    // Deliberately *not* aborting the in-flight parquet read here. The run
    // that supersedes this one usually wants the identical bytes — a basemap
    // switch re-runs setAssets with the same URLs and the same fields — and
    // aborting would discard a nearly complete multi-MB download only to start
    // it again from zero. The successor prunes what it genuinely doesn't want
    // once it knows its own keys (_addParquetAssets), and remove() aborts
    // everything. Until then the epoch check keeps a stale run off the map.
    this._clearOverlayLayers();
    for (const id of [...this._overlaySourceIds]) {
      try { if (this.map.getSource(id)) {this.map.removeSource(id);} } catch { /* ignore */ }
    }
    this._overlaySourceIds = [];
    this._overlayAssetMeta = [];
    // source id -> the PMTiles archive URL the source stands for. A
    // tile-server source carries a TileJSON URL, not a `pmtiles://` one, so
    // the style matcher in applyGlStyle cannot find it by its own URL. This
    // map keeps the archive URL a collection's style refers to, on both the
    // tile-server path and the direct PMTiles path.
    this._sourceArchiveHref = {};
    this._tileServerSourceIds.clear();
    // The raster sources are gone with them, so nothing is held back below its
    // minimum zoom any more, and no raster zoom notice of ours is on screen.
    // Leaving the flag set would have the next zoomend clear a notice that by
    // then belongs to another format. See _applyRasterZoomNotice.
    this._rasterHeld = [];
    this._rasterZoomNoticeShown = false;
  }

  _clearOverlayLayers() {
    for (const id of [...this._overlayLayerIds]) {
      try { if (this.map.getLayer(id)) {this.map.removeLayer(id);} } catch { /* ignore */ }
    }
    this._overlayLayerIds = [];
    this._overlayLayerIdsBySource.clear();
    // The footprint tier goes with them, on this path as on the teardown one.
    // Its ids would otherwise name layers this map no longer has, and the list
    // would grow by two on every style change.
    this._mosaicFootprintLayerIds = [];
    this._clearGlStyleExtras();
  }

  _clearGlStyleExtras() {
    for (const id of [...this._glStyleLayerIds]) {
      try { if (this.map.getLayer(id)) {this.map.removeLayer(id);} } catch { /* ignore */ }
    }
    this._glStyleLayerIds = [];
    for (const id of [...this._glStyleSourceIds]) {
      try { if (this.map.getSource(id)) {this.map.removeSource(id);} } catch { /* ignore */ }
    }
    this._glStyleSourceIds = [];
    this._bumpRevision();
  }

  // Bind a MapLibre GL style document to the loaded overlay sources.
  //
  // Portolan styles are authored against the collection's PMTiles asset, but a
  // collection may ship GeoParquet only, in which case the same data is on the
  // map as a geojson source (see _addParquetAssets). Both kinds are bound
  // here: the style's paint and layout are what the publisher intended for
  // this data, independent of the transport it arrived over. The one
  // incompatibility is `source-layer`, which names a layer inside a vector
  // tile and which MapLibre rejects on a geojson source — it is dropped when
  // the style layer lands on one. Attribute expressions (`["get", "naam"]`)
  // work either way, provided the parquet was read with those columns; that is
  // what setStyleFields arranges.
  //
  // `baseUrl` is the style document's own href, used to resolve its relative
  // source URLs (see normalizePmtilesUrl).
  applyGlStyle(glStyle, baseUrl = null) {
    if (!glStyle || !glStyle.layers) {return;}

    // Bumped on every real application so callers that may have triggered one
    // indirectly can tell whether they still need to apply it themselves — see
    // readdAfterStyleChange.
    this._glStyleApplyCount++;
    this._clearOverlayLayers();

    const sources = glStyle.sources || {};
    const styleSourceNames = Object.keys(sources);
    const isGeojsonSource = (id) => this.map.getSource(id)?.type === 'geojson';

    // A style source either carries its own data or stands in for the
    // collection's. Only the latter — a vector source, which in a Portolan
    // style names the collection's PMTiles asset — is mapped onto a loaded
    // asset source. Everything else (an inline geojson annotation overlay, a
    // raster backdrop the publisher shipped) is added under its own name.
    //
    // The distinction matters: with every source type eligible for positional
    // mapping, a style declaring a raster source ahead of its vector one would
    // bind the raster layer to the GeoParquet source and drop the actual data
    // layer, leaving the map showing a basemap over nothing.
    const directSourceIds = new Set();
    const mappedStyleSourceNames = [];
    for (const name of styleSourceNames) {
      const src = sources[name];
      const selfContained = src && (
        (src.type === 'geojson' && src.data) || SELF_CONTAINED_SOURCE_TYPES.includes(src.type)
      );
      if (selfContained) {
        try {
          this.map.addSource(name, src);
          this._glStyleSourceIds.push(name);
          directSourceIds.add(name);
        } catch (err) {
          console.warn(`Failed to add source "${name}" from style`, err);
        }
      } else {
        mappedStyleSourceNames.push(name);
      }
    }

    const mappableSourceIds = [...this._overlaySourceIds];

    // Build a lookup from each loaded tile source's underlying URL to its
    // source ID, so style sources can be matched by URL when they specify one.
    // Parquet-backed geojson sources have no URL and are only ever reached by
    // the positional fallback below.
    const loadedUrlToSourceId = {};
    for (const sourceId of mappableSourceIds) {
      const loaded = this.map.getSource(sourceId);
      // The archive href first. A tile-server source's own url is a TileJSON
      // document, which no style names; the archive it was built from is what
      // a collection's style refers to. Falls back to the live source url for
      // sources added straight from a pmtiles:// archive or a TileJSON asset.
      const archive = this._sourceArchiveHref[sourceId];
      const norm = normalizePmtilesUrl(archive || (loaded && loaded.url));
      if (norm) {loadedUrlToSourceId[norm] = sourceId;}
    }

    // Match style sources to loaded sources by URL first, falling back to
    // positional mapping for sources that don't carry a matching URL. This
    // matters when an item has multiple PMTiles assets and a style references
    // a specific one by its pmtiles:// URL.
    const sourceMapping = {};
    const usedSourceIds = new Set();
    const unmatchedStyleNames = [];
    for (const name of mappedStyleSourceNames) {
      const norm = normalizePmtilesUrl(sources[name] && sources[name].url, baseUrl);
      const matched = norm ? loadedUrlToSourceId[norm] : undefined;
      if (matched) {
        sourceMapping[name] = matched;
        usedSourceIds.add(matched);
      } else {
        unmatchedStyleNames.push(name);
      }
    }
    const remainingSourceIds = mappableSourceIds.filter(id => !usedSourceIds.has(id));
    for (let i = 0; i < unmatchedStyleNames.length; i++) {
      if (i < remainingSourceIds.length) {
        sourceMapping[unmatchedStyleNames[i]] = remainingSourceIds[i];
      }
    }

    // Only a source that actually fell back to position is worth reporting,
    // and only once the assets are there to match against: MapView applies a
    // style as soon as it has one, which can be while they are still
    // downloading, and the setAssets tail re-binds when they arrive.
    //
    // Reported after the matching rather than before it. Warning on a count
    // mismatch alone said "mapping by position" every time an item carried
    // more archives than the style names -- which is the normal shape of an
    // item with footprints and cells archives and a style for each -- so the
    // one case that is genuinely ambiguous was indistinguishable from the
    // common one. That is what hid a real mismatch for as long as it did.
    if (unmatchedStyleNames.length > 0 && mappableSourceIds.length > 0) {
      console.warn(`Style source(s) ${unmatchedStyleNames.map(n => `"${n}"`).join(', ')} name no loaded asset — mapping by position`);
    }

    this._styledAssetKeys = new Set(Object.values(sourceMapping)
      .map(id => this._overlayAssetMeta.find(m => m.sourceId === id)?.key)
      .filter(Boolean));

    const styledSourceIds = new Set();
    for (const layer of glStyle.layers) {
      let layerSpec;
      if (directSourceIds.has(layer.source)) {
        layerSpec = { ...layer };
      } else {
        const mappedSource = sourceMapping[layer.source];
        if (!mappedSource) {continue;}
        layerSpec = { ...layer, source: mappedSource };
        if (isGeojsonSource(mappedSource)) {
          delete layerSpec['source-layer'];
          // A vector tile has no multi geometries, so a style authored against
          // the collection's tiles tests for `Polygon` and means multipolygons
          // too. The same data as GeoJSON reports `MultiPolygon`, and the
          // layer would then draw nothing at all.
          if (layerSpec.filter !== undefined) {
            layerSpec.filter = acceptMultiGeometries(layerSpec.filter);
          }
        }
      }

      try {
        this._addLayerBelowLabels(layerSpec);
      } catch (err) {
        // One unusable layer (a symbol layer when the basemap provides no
        // glyphs, say) must not cost the rest of the style.
        console.warn(`Failed to add style layer "${layerSpec.id}"`, err);
        continue;
      }
      if (directSourceIds.has(layer.source)) {
        this._glStyleLayerIds.push(layerSpec.id);
      } else {
        this._trackOverlayLayer(layerSpec.source, layerSpec.id);
        styledSourceIds.add(layerSpec.source);
      }
    }

    // An asset source the style never reached — because the style only defines
    // inline sources, or because its layers all failed to add — would be left
    // invisible, since _clearOverlayLayers dropped the default layers it had.
    // Give those their default styling back.
    //
    // Tile sources need the `source-layer` names from the tile metadata, which
    // isn't re-readable here; they are taken from the asset meta recorded when
    // the source was added, so a tile-backed collection is restored just as a
    // parquet-backed one is rather than silently vanishing under a style whose
    // sources are all inline.
    for (const sourceId of mappableSourceIds) {
      if (styledSourceIds.has(sourceId)) {continue;}
      if (isGeojsonSource(sourceId)) {
        this._addDefaultVectorLayers(sourceId, [], { useSourceLayer: false });
        continue;
      }
      const layerNames = this._overlayAssetMeta.find(m => m.sourceId === sourceId)?.layerNames;
      if (layerNames) {
        this._addDefaultVectorLayers(sourceId, layerNames);
      }
    }

    // The style's own zoom bands come back with the style, so the working set
    // the map already draws has to free them again. A collection's style is
    // applied after the rows land, not before.
    for (const sourceId of styledSourceIds) {
      if (isGeojsonSource(sourceId)) {
        this._unbandGeojsonSource(sourceId, this._drawnQueryCollection);
      }
    }

    this._applyOverlayVisibility();
    this._activeGlStyle = glStyle;
    this._activeGlStyleBaseUrl = baseUrl;
  }

}
