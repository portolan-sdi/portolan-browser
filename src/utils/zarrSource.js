// How a Zarr store is opened for the map, and what has to be true before it
// can be drawn.
//
// `@developmentseed/deck.gl-zarr` renders a GeoZarr group as a tiled raster.
// It needs three things the browser must supply:
//
//   1. An open zarrita node. The caller owns the store, so the transport
//      (plain HTTP, or an Icechunk repository) and the read optimisations
//      (consolidated metadata, range coalescing) are decided here.
//   2. GeoZarr metadata. A store that follows the `spatial` and `geo-proj`
//      conventions carries it in the group attributes. A CF-style store does
//      not, so this module builds the same metadata from the coordinate
//      arrays. See geoZarrAttrsFromCoordinates.
//   3. A path to one array per resolution level. A multiscale store may put
//      each level in a group rather than in a bare array, so the level paths
//      are checked and corrected. See resolveLevelPaths.
//
// It also answers the question the render path cannot: at which map zoom this
// store is cheap enough to draw. A Zarr array with no overviews is one level
// at full resolution, and drawing a global view of it would ask for every
// chunk in the file. See zarrMinZoom.

import * as zarr from 'zarrita';

import { registerGeostationary } from './projGeostationary.js';

/** Media types that identify a Zarr store. */
export const ZARR_MEDIA_TYPES = [
  'application/vnd.zarr',
  'application/vnd+zarr',
  'application/x-zarr',
];

/**
 * Media types that identify an Icechunk repository. Icechunk is a transaction
 * log over Zarr chunks, so the store reads as Zarr once it is open, but the
 * reader differs. dynamical.org publishes `application/x-icechunk`. The STAC
 * Zarr best practices and xpystac use `application/vnd.zarr+icechunk`. Its
 * prefix is a Zarr media type, so without this entry the repository is read
 * as a plain store first.
 */
export const ICECHUNK_MEDIA_TYPES = [
  'application/x-icechunk',
  'application/vnd.icechunk',
  'application/vnd.zarr+icechunk',
];

// A Zarr store is a directory, so its href has no file extension to match on.
// These suffixes are the convention publishers follow, and they are the only
// fallback when an asset states no media type.
const ZARR_HREF_SUFFIXES = ['.zarr', '.zarr/'];
const ICECHUNK_HREF_SUFFIXES = ['.icechunk', '.icechunk/', '/icechunk', '/icechunk/'];

function assetType(asset) {
  return typeof asset?.type === 'string' ? asset.type : '';
}

function assetUrl(asset) {
  return asset?.getAbsoluteUrl?.() || asset?.href || '';
}

function matchesSuffix(href, suffixes) {
  const path = href.split('?')[0].split('#')[0];
  return suffixes.some(suffix => path.endsWith(suffix));
}

/** Whether an asset is an Icechunk repository. */
export function isIcechunkAsset(asset) {
  const type = assetType(asset);
  if (ICECHUNK_MEDIA_TYPES.some(mt => type.startsWith(mt))) {return true;}
  if (type) {return false;}
  return matchesSuffix(assetUrl(asset), ICECHUNK_HREF_SUFFIXES);
}

/**
 * Whether an asset is a Zarr store this module can open, Icechunk included.
 *
 * The media type is matched by prefix because the Zarr types carry parameters
 * (`application/vnd.zarr; version=3; profile=multiscales`), and a store is
 * readable whatever its version or profile says.
 */
export function isZarrAsset(asset) {
  if (isIcechunkAsset(asset)) {return true;}
  const type = assetType(asset);
  if (ZARR_MEDIA_TYPES.some(mt => type.startsWith(mt))) {return true;}
  if (type) {return false;}
  return matchesSuffix(assetUrl(asset), ZARR_HREF_SUFFIXES);
}

// A store href comes from untrusted STAC metadata and is read over the
// network, so only http(s) is allowed. `s3://` is the other form publishers
// write (dynamical.org lists both); the browser cannot read it, so an asset
// that only offers one is skipped rather than reported as broken.
export function isHttpZarrHref(url) {
  try {
    const base = typeof location !== 'undefined' ? location.href : 'http://localhost/';
    const protocol = new URL(url, base).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

// --- Virtual chunk containers ------------------------------------------------
//
// A virtual Icechunk repository holds no chunk bytes of its own. Its manifests
// name a byte range inside somebody else's file, and a container declares
// where that file may be read from: `url_prefix` matches an absolute location,
// and `name` resolves a `vcc://name/...` one.
//
// The repository carries its own container list in its config, and icechunk-js
// reads that list by default. The browser does not trust it. A repository is
// remote data like any other, so a store whose config the publisher lost
// control of could point a chunk read at any host the reader can reach — an
// intranet address, a signed URL endpoint — and the reader would fetch it.
// What the catalog declares is the claim the reader came for, so that is what
// the fetches are held to: every virtual chunk URL has to fall under one of
// the asset's own `icechunk:virtual_chunk_containers` prefixes, whatever the
// repository's config resolved it to. An asset that declares no container
// cannot be held to a host — there is no list to check against — but the
// location it resolved still has to be an http(s) one.
//
// The gate sits on `fetchClient`, which icechunk-js calls for virtual chunk
// reads and nothing else, because that is the only place the public API lets a
// caller reach: `virtualChunkContainers` is an option of `ReadSession.open`,
// and resolving the snapshot a session needs is private to the library. The
// gate is the stronger half anyway — it checks the URL the reader actually
// resolved, rather than the list it resolved it from.

/**
 * The virtual chunk containers a STAC asset declares, in the shape icechunk-js
 * names them.
 *
 * A container over `s3://` or `gs://` is kept, not dropped. The browser never
 * fetches such a URL, but it is not the URL that reaches the network either:
 * icechunk translates a chunk location to https before it fetches one, so a
 * dropped container would install a gate that then refused the very chunks the
 * catalog declared. The translation is applied to the prefix instead. See
 * virtualChunkFetchClient.
 *
 * The longest prefix comes first, which is the order a match is looked up in:
 * a container nested inside another must win over the one that contains it.
 *
 * @param asset The STAC asset for the Icechunk repository.
 * @returns The containers, empty when the asset declares none.
 */
export function virtualChunkContainers(asset) {
  const declared = asset?.['icechunk:virtual_chunk_containers'];
  if (!Array.isArray(declared)) {return [];}
  return declared
    .filter(container => typeof container?.url_prefix === 'string' && container.url_prefix !== '')
    .map(container => ({
      name: typeof container.name === 'string' ? container.name : null,
      urlPrefix: container.url_prefix,
      // The endpoint, region and addressing style an `s3://` prefix resolves
      // through. These containers never reach icechunk — they only feed the
      // gate — but the field is named as icechunk-js names it, because
      // httpPrefixOf has to resolve the prefix the way icechunk would.
      ...(container.s3 && typeof container.s3 === 'object' ? { s3: container.s3 } : {}),
    }))
    .sort((a, b) => b.urlPrefix.length - a.urlPrefix.length);
}

// `abfs://container@account.dfs.core.windows.net/path` names its own storage
// account, so it resolves to `https://account.blob.core.windows.net/container/path`
// with nothing supplied. A form without the `@` names no account; icechunk
// leaves that one as it is, so it has no https prefix here either.
function abfsHttpPrefix(rest) {
  const at = rest.indexOf('@');
  if (at === -1) {return null;}
  const container = rest.slice(0, at);
  const hostAndPath = rest.slice(at + 1);
  const cut = hostAndPath.indexOf('/');
  const host = cut === -1 ? hostAndPath : hostAndPath.slice(0, cut);
  const path = cut === -1 ? '' : hostAndPath.slice(cut + 1);
  const dot = host.indexOf('.');
  const account = dot === -1 ? host : host.slice(0, dot);
  return `https://${account}.blob.core.windows.net/${path ? `${container}/${path}` : container}`;
}

function withTrailingSlash(prefix) {
  return prefix.endsWith('/') ? prefix : `${prefix}/`;
}

// The bucket and the key prefix of a `<scheme>://bucket/key...` location, with
// the key as a path that a URL pathname can be tested against.
function bucketAndKeyPath(rest) {
  const cut = rest.indexOf('/');
  const bucket = cut === -1 ? rest : rest.slice(0, cut);
  const key = cut === -1 ? '' : rest.slice(cut + 1);
  return { bucket, keyPath: key ? `/${withTrailingSlash(key)}` : '/' };
}

// The one https prefix a declared container's chunks are fetched from, for a
// container that states enough to name it: an http(s) prefix, an `abfs://` one
// (which carries its own account), or an `s3://` one that states a region or
// an endpoint of its own. A bucket named without either is not in this
// position — see containerMatcher, which handles that case and never calls
// this with one.
//
// This mirrors icechunk-js's own `translateToHttpUrl`, `buildS3HttpUrl` and
// the abfs branch (icechunk-js@0.7.1, `dist/index.js:3995-4068`), which are
// not exported. It has to agree with them, because what the gate compares
// against is the URL they produced.
//
// `az://` and `azure://` are the one scheme left out, and deliberately: they
// carry only the container name, so icechunk needs an `azureAccount` to build
// a host, the browser never passes one, and icechunk throws on such a
// location before the gate would see it.
//
// @returns The https prefix, or null when the scheme does not translate.
function httpPrefixOf({ urlPrefix, s3 }) {
  if (urlPrefix.startsWith('https://') || urlPrefix.startsWith('http://')) {return urlPrefix;}
  if (urlPrefix.startsWith('abfs://')) {return abfsHttpPrefix(urlPrefix.slice(7));}
  if (!urlPrefix.startsWith('s3://')) {return null;}
  const { bucket, keyPath } = bucketAndKeyPath(urlPrefix.slice(5));
  const key = keyPath.slice(1);
  if (s3?.endpointUrl) {return `${s3.endpointUrl.replace(/\/+$/, '')}/${bucket}/${key}`;}
  // A region outside the default partition has its own endpoint suffix, and a
  // bucket whose name holds a dot cannot be a subdomain of a wildcard
  // certificate, so it is addressed path-style.
  const suffix = s3.region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  if (s3.forcePathStyle === true || bucket.includes('.')) {
    return `https://s3.${s3.region}.${suffix}/${bucket}/${key}`;
  }
  return `https://${bucket}.s3.${s3.region}.${suffix}/${key}`;
}

// --- A bucket declared without a region --------------------------------------
//
// `s3://noaa-gfs-bdp-pds/` names a bucket and says nothing about which of S3's
// endpoints to reach it at. The region is in the *repository's* config, which
// the gate never sees — only the catalog's containers — so there is no way to
// predict the host: icechunk fetches from
// `noaa-gfs-bdp-pds.s3.us-east-1.amazonaws.com` while the obvious reading of
// the prefix gives `noaa-gfs-bdp-pds.s3.amazonaws.com`. Comparing against one
// host refused every GRIB chunk of the NOAA stores.
//
// So a region-less prefix is matched at bucket and key level, across the
// endpoint forms S3 legitimately serves that bucket from. What the catalog
// declared is *which objects* may be read, and that is what stays enforced;
// which endpoint they arrive through is transport. A prefix that does name a
// region, or an endpoint of its own, says where the data is, so it keeps the
// exact match — nothing has to be inferred for it.
//
// The forms are enumerated rather than pattern-matched loosely, and compared
// against the parsed host and path rather than as substrings, so a name that
// merely begins with a real endpoint — `bucket.s3.us-east-1.amazonaws.com.evil.example`
// — is a different host and is refused.

// A region as it appears in an endpoint host: `us-east-1`, `eu-central-1`,
// `cn-north-1`, `us-gov-west-1`. A token, not a wildcard.
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

// The region of an S3 endpoint host, `''` when it names none, or null when the
// host is not an S3 endpoint at all.
function s3EndpointRegion(host) {
  if (host === 's3.amazonaws.com') {return '';}
  for (const suffix of ['.amazonaws.com.cn', '.amazonaws.com']) {
    if (!host.endsWith(suffix)) {continue;}
    const middle = host.slice(0, -suffix.length);
    if (!middle.startsWith('s3.')) {return null;}
    const region = middle.slice(3);
    if (!AWS_REGION.test(region)) {return null;}
    // The China partition has its own suffix, and only its regions use it.
    if (region.startsWith('cn-') !== (suffix === '.amazonaws.com.cn')) {return null;}
    return region;
  }
  return null;
}

function parsedHttpUrl(location) {
  try {
    const url = new URL(location);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

// An http(s) location with its dot segments resolved, the form `fetch` reads
// it as, or null when it is not an http(s) URL.
function normalizedHttpHref(location) {
  return parsedHttpUrl(location)?.href ?? null;
}

/** Whether a URL reads an object under `bucket`/`keyPath` at any S3 endpoint. */
function matchesS3Bucket(location, bucket, keyPath) {
  const url = parsedHttpUrl(location);
  if (!url) {return false;}
  // Virtual-host: `<bucket>.s3[.<region>].amazonaws.com[.cn]/<key>`
  if (url.host.startsWith(`${bucket}.`)
    && s3EndpointRegion(url.host.slice(bucket.length + 1)) !== null) {
    return url.pathname.startsWith(keyPath);
  }
  // Path-style: `s3[.<region>].amazonaws.com[.cn]/<bucket>/<key>`
  if (s3EndpointRegion(url.host) !== null) {
    return url.pathname.startsWith(`/${bucket}${keyPath}`);
  }
  return false;
}

/** The same for Cloud Storage, which serves a bucket at two hosts. */
function matchesGcsBucket(location, bucket, keyPath) {
  const url = parsedHttpUrl(location);
  if (!url) {return false;}
  if (url.host === 'storage.googleapis.com') {
    return url.pathname.startsWith(`/${bucket}${keyPath}`);
  }
  if (url.host === `${bucket}.storage.googleapis.com`) {
    return url.pathname.startsWith(keyPath);
  }
  return false;
}

// What one declared container admits, or null when the browser cannot work it
// out. `describe` names the container in the refusal message.
function containerMatcher(container) {
  const { urlPrefix, s3 } = container;
  const located = Boolean(s3?.region || s3?.endpointUrl);
  if (urlPrefix.startsWith('s3://') && !located) {
    const { bucket, keyPath } = bucketAndKeyPath(urlPrefix.slice(5));
    if (!bucket) {return null;}
    return { describe: urlPrefix, test: at => matchesS3Bucket(at, bucket, keyPath) };
  }
  for (const [scheme, length] of [['gs://', 5], ['gcs://', 6]]) {
    if (!urlPrefix.startsWith(scheme)) {continue;}
    const { bucket, keyPath } = bucketAndKeyPath(urlPrefix.slice(length));
    if (!bucket) {return null;}
    return { describe: urlPrefix, test: at => matchesGcsBucket(at, bucket, keyPath) };
  }
  const prefix = httpPrefixOf(container);
  if (!prefix) {return null;}
  // Compared in resolved form, because `fetch` resolves dot segments before it
  // reaches the network: `https://host/chunks/../../elsewhere/0` begins with a
  // declared prefix as a string while fetching a path the catalog never
  // declared. The s3 and gcs matchers already compare a parsed `pathname`, so
  // only this branch needed it. A prefix that does not parse keeps the raw
  // comparison rather than losing its gate.
  const anchored = normalizedHttpHref(withTrailingSlash(prefix)) ?? withTrailingSlash(prefix);
  return { describe: prefix, test: at => (normalizedHttpHref(at) ?? at).startsWith(anchored) };
}

/**
 * An icechunk-js `FetchClient` that holds virtual chunk reads to what the
 * catalog declared.
 *
 * It is installed on every Icechunk open, because it has something to enforce
 * either way:
 *
 * - With containers declared, a chunk is fetched only from a URL under one of
 *   their prefixes. That covers a repository config naming a host the catalog
 *   does not.
 * - With none declared, or with one declared that has no https form, the
 *   reader's own resolution stands — there is no list to check a host against
 *   — but the location still has to be an http(s) one. That covers a `vcc://`
 *   reference the reader could not resolve: icechunk-js passes the literal
 *   `vcc://name/...` string through to `fetch` when the container list it read
 *   is empty, and a URL with that scheme is not one to hand to the network.
 *
 * Every prefix is compared in its http form, because icechunk resolves and
 * translates a location before it fetches it, so the translated URL is all the
 * gate ever sees. See httpPrefixOf.
 *
 * The refusal throws from inside a chunk read, so it surfaces as a tile that
 * failed to load rather than as a notice on the map. Nothing earlier can see
 * it: a chunk's location is in the manifest, which is not read until the tile
 * that needs it is.
 *
 * @param containers The containers from virtualChunkContainers.
 */
export function virtualChunkFetchClient(containers) {
  const translated = containers.map(container => [container, containerMatcher(container)]);
  const matchers = translated.filter(([, matcher]) => matcher).map(([, matcher]) => matcher);
  // A prefix with no https form is one the gate cannot represent, and
  // narrowing the allowlist to the rest would refuse chunks the catalog
  // declared properly — a store declared over one scheme this does not mirror
  // would lose every tile. So the host check is dropped altogether instead,
  // leaving the http(s) rule that stops a literal `vcc://`. Failing open is
  // never worse than the gate not existing, which is where such a store was
  // before; failing closed is a blank map, and the reason would be a
  // translation table copied out of another package. It is said out loud
  // rather than done quietly.
  const untranslatable = translated.filter(([, matcher]) => !matcher);
  if (untranslatable.length > 0) {
    console.warn(
      'Not holding virtual chunk reads to the declared containers: no https form for '
      + `${untranslatable.map(([container]) => container.urlPrefix).join(', ')}`,
    );
  }
  const declared = containers.length > 0 && untranslatable.length === 0;
  return {
    fetch(url, init) {
      const location = String(url);
      const allowed = declared
        ? matchers.some(matcher => matcher.test(location))
        : location.startsWith('https://') || location.startsWith('http://');
      if (!allowed) {
        const named = matchers.map(matcher => matcher.describe).join(', ');
        return Promise.reject(new Error(
          `Refusing to read a virtual chunk from ${location}: ${declared
            ? `the collection declares no virtual chunk container for it (${named || 'none'})`
            : 'only an http(s) location can be fetched'}`,
        ));
      }
      return globalThis.fetch(location, init);
    },
  };
}

/**
 * Open a Zarr store for the map and return its root node.
 *
 * Plain Zarr stores read through two wrappers. `withMaybeConsolidatedMetadata`
 * uses the store's consolidated metadata when it has it, which replaces one
 * HTTP request per array with one for the whole store. `withRangeCoalescing`
 * merges the reads that a sharded store issues close together, which matters
 * because reading one inner chunk of a shard costs an index read and a chunk
 * read.
 *
 * Which of the two readers a store needs is decided by trying one and falling
 * back to the other, because the metadata does not reliably say. An Icechunk
 * repository is a transaction log whose chunks are Zarr chunks, so catalogs
 * describe one either way: dynamical.org types its repositories
 * `application/x-icechunk`, while the GOES catalog on source.coop types its
 * own `application/vnd.zarr; version=3` and names the repository in the href.
 * Reading a repository as a plain store finds no `zarr.json` at the root and
 * fails at once, so the fallback costs one failed request in the case where
 * the declaration misleads, and nothing in the case where it does not.
 *
 * @param url The store root.
 * @param options.icechunk Try the Icechunk reader first.
 * @param options.virtualChunkContainers The containers the catalog declared,
 *   from virtualChunkContainers. Given any, virtual chunk reads are held to
 *   them. See virtualChunkFetchClient.
 * @param options.deps Injected module loaders, for tests.
 * @returns The opened root `zarr.Group` or `zarr.Array`.
 */
export async function openZarrRoot(
  url,
  { icechunk = false, virtualChunkContainers: containers = [], deps = null } = {},
) {
  const openIcechunk = async () => {
    const { IcechunkStore } = deps?.icechunk ?? await import('icechunk-js');
    return zarr.open(await IcechunkStore.open(url, {
      fetchClient: virtualChunkFetchClient(containers),
    }));
  };
  const openPlain = async () => {
    const store = await zarr.withMaybeConsolidatedMetadata(
      zarr.withRangeCoalescing(new zarr.FetchStore(url)),
    );
    return zarr.open(store);
  };

  const [first, second] = icechunk ? [openIcechunk, openPlain] : [openPlain, openIcechunk];
  try {
    return await first();
  } catch (err) {
    try {
      return await second();
    } catch {
      // Report the failure of the reader the metadata asked for, which is the
      // one whose error describes what the catalog said the store was.
      throw err;
    }
  }
}

// --- GeoZarr metadata from CF coordinates ------------------------------------
//
// A CF-style store (dynamical.org's, and most of what xarray writes) describes
// its grid with one coordinate array per spatial dimension and no affine
// transform. The coordinates hold cell centres, so the grid is regular when
// the spacing between them is constant, and the affine follows from the first
// coordinate and the spacing.
//
// Reading the coordinates is what settles the row direction, which STAC cannot
// state: `cube:dimensions` gives a `[min, max]` extent either way, while a
// latitude array that runs north to south needs a negative y spacing and one
// that runs south to north needs a positive one. Drawing the second as the
// first flips the image.

/** Dimension names that identify the x and y axes of a CF-style store. */
const Y_DIM_NAMES = ['y', 'lat', 'latitude'];
const X_DIM_NAMES = ['x', 'lon', 'long', 'longitude'];

// The subset of those names that states the axis is geographic. Only these
// settle the CRS on their own: `lat` and `lon` hold degrees by the CF
// conventions, while `y` and `x` hold whatever the grid's projection uses.
// rioxarray writes a UTM grid with dimensions named `y` and `x`, and reading
// its metres as degrees puts the data at longitude 499980.
const GEOGRAPHIC_Y_DIM_NAMES = ['lat', 'latitude'];
const GEOGRAPHIC_X_DIM_NAMES = ['lon', 'long', 'longitude'];

// Names a CF grid-mapping variable is written under. The variable carries no
// data; its attributes hold the CRS. rioxarray writes `spatial_ref`.
const GRID_MAPPING_NAMES = ['spatial_ref', 'crs'];

// The CF `grid_mapping_name` of an unprojected latitude-longitude grid. A
// grid-mapping variable that names it and carries no WKT has still said the
// grid is geographic, which is all the renderer needs. Google's WeatherNext 3
// stores are written this way.
const GEOGRAPHIC_GRID_MAPPING = 'latitude_longitude';

// CF units that say a coordinate axis holds degrees of latitude or longitude.
// The conventions allow `degrees_east`, `degree_east`, `degrees_E` and several
// more spellings, so the check is on the stem.
const DEGREE_UNITS = /^degrees?_?(north|south|east|west|[nsew])$/i;

// CF standard names for the two geographic axes.
const GEOGRAPHIC_STANDARD_NAMES = ['latitude', 'longitude'];

/** Whether a coordinate array's own attributes say it holds degrees. */
function statesDegrees(attrs) {
  if (!attrs) {return false;}
  if (typeof attrs.units === 'string' && DEGREE_UNITS.test(attrs.units.trim())) {return true;}
  return GEOGRAPHIC_STANDARD_NAMES.includes(String(attrs.standard_name || '').toLowerCase());
}

// The spacing between coordinates is floating point, so it is never exactly
// constant. A grid counts as regular when the sampled coordinate lands within
// this fraction of one cell of where constant spacing puts it.
const SPACING_TOLERANCE = 0.01;

// How much of its own magnitude a stored coordinate may be off by. A float32
// coordinate carries about 1.2e-7 of relative error, and the arithmetic that
// wrote it adds a few more of those, so a few float32 quanta is the floor
// below which no spacing check can tell a regular axis from an irregular one.
const COORDINATE_PRECISION = 1e-6;

/**
 * The y and x dimension names of an array, taken from the last two of its
 * named dimensions.
 *
 * The order is fixed, not guessed: `deck.gl-zarr` requires the two spatial
 * dimensions to be the last two, in y, x order, and rejects an array that
 * breaks that. The names are then checked against the CF conventions so a
 * store whose last two dimensions are not spatial at all is rejected here,
 * with a message that says so, rather than drawn as a picture of two
 * unrelated axes.
 */
export function spatialDimNames(dimensionNames) {
  const dims = Array.isArray(dimensionNames) ? dimensionNames : [];
  if (dims.length < 2) {return null;}
  const [yName, xName] = dims.slice(-2);
  // Zarr v3 allows a null entry in `dimension_names`, which names one axis and
  // leaves another unnamed. Only the last two axes are read here, so an
  // unnamed time or band axis in front of them is no reason to refuse the
  // store.
  if ([yName, xName].some(d => typeof d !== 'string' || d === '')) {return null;}
  const known = (name, list) => list.includes(String(name).toLowerCase());
  if (!known(yName, Y_DIM_NAMES) || !known(xName, X_DIM_NAMES)) {return null;}
  return [yName, xName];
}

/**
 * How an array's own axis order breaks the layer's contract, or null when it
 * keeps it.
 *
 * The layer requires the two spatial axes to be the last two, in y then x
 * order, and it cannot transpose an array. Two stores break that, and both
 * have to be refused for the reason they are refused for. Left to the
 * metadata routes below they fail as "no coordinate arrays to derive a
 * transform from", because the coordinate reader looks at the last two axes
 * and finds a band axis there — so a store with a perfectly good spatial
 * reference is told it has none.
 *
 * Tessera's global RGB mosaic is the first case, with dimensions
 * `[lat, lon, band]`. The second is an array whose last two axes are the
 * spatial ones the wrong way round.
 *
 * The fault is returned as named parts rather than as a sentence, because the
 * sentence is a translated message and only the dimension names belong in it.
 *
 * @param dimensionNames The array's `dimension_names`.
 * @returns `{ kind: 'axes', y, x }`, or null.
 */
export function spatialAxisFault(dimensionNames) {
  const dims = Array.isArray(dimensionNames) ? dimensionNames : [];
  if (dims.length < 2 || spatialDimNames(dims)) {return null;}
  const [lastY, lastX] = dims.slice(-2).map(d => String(d).toLowerCase());
  // The last two axes are the spatial ones the wrong way round, so those are
  // the names to report rather than the first ones that match.
  if (Y_DIM_NAMES.includes(lastX) && X_DIM_NAMES.includes(lastY)) {
    return { kind: 'axes', y: String(dims.at(-1)), x: String(dims.at(-2)) };
  }
  const named = list => dims.find(d => list.includes(String(d).toLowerCase()));
  const y = named(Y_DIM_NAMES);
  const x = named(X_DIM_NAMES);
  if (!y || !x) {return null;}
  return { kind: 'axes', y: String(y), x: String(x) };
}

// The origin and spacing implied by three cell centres of an axis of `length`
// cells. Only those three are needed, which is why the reader below fetches
// three slices rather than the whole axis.
//
// The step comes from the first and the last centre, not from the first two.
// A stored coordinate carries the rounding error of its own data type, and
// taking the difference of two adjacent values leaves that error whole in a
// step the size of one cell; measuring across the axis divides it by the
// `length - 1` cells it spans. MUR SST is the case: its 0.01-degree latitude
// axis is float32, whose values near 90 degrees are quantised to about 7.6e-6,
// so the difference of its first two cells is the step plus 0.08% of a cell —
// and projecting that over 17,998 cells misses the last coordinate by ten
// whole cells. Measured across the axis instead, the same error lands 0.0005
// of a cell from the second coordinate.
//
// The second centre is then what tests regularity: on a regular axis it sits
// one step from the origin, and on an irregular one — Gaussian latitudes, a
// stretched vertical grid — it does not.
function spacingFromSamples({ first, second, last, length }) {
  if (!(length >= 2)) {return null;}
  const origin = Number(first);
  const actualLast = Number(last);
  if (!Number.isFinite(origin) || !Number.isFinite(actualLast)) {return null;}
  const step = (actualLast - origin) / (length - 1);
  if (!Number.isFinite(step) || step === 0) {return null;}
  const actualSecond = Number(second);
  if (!Number.isFinite(actualSecond)) {return null;}
  // One cell is the scale the tolerance is about, but a coordinate far from
  // the origin — metres in a projected grid — is quantised more coarsely than
  // that, so the storage error of the value itself is allowed for as well.
  const tolerance = Math.max(
    Math.abs(step) * SPACING_TOLERANCE,
    Math.abs(actualSecond) * COORDINATE_PRECISION,
  );
  if (Math.abs(actualSecond - (origin + step)) > tolerance) {return null;}
  return { origin, step };
}

/**
 * The origin and spacing of a coordinate array, or null when its spacing is
 * not constant. `values` holds the cell centres in storage order.
 */
export function coordinateSpacing(values) {
  const length = values?.length ?? 0;
  return spacingFromSamples({
    first: values?.[0],
    second: values?.[1],
    last: values?.[length - 1],
    length,
  });
}

// The group paths a coordinate array may live under, nearest first.
//
// CF puts the coordinate arrays beside the variable they label, so a store
// that holds one variable per group keeps them in that group rather than at
// the store root. The root is tried second because a store that writes its
// coordinates once at the top is also common.
function coordinateBases(array) {
  const path = String(array?.path || '/').replace(/\/+$/, '');
  const cut = path.lastIndexOf('/');
  const parent = cut <= 0 ? '/' : path.slice(0, cut);
  return [...new Set([parent, '/'])];
}

function childPath(base, name) {
  return base === '/' ? `/${name}` : `${base}/${name}`;
}

/**
 * The CRS of a CF-style store that STAC does not declare one for.
 *
 * Geographic dimension names settle it: `lat` and `lon` hold degrees, so the
 * grid is EPSG:4326. Dimensions named `y` and `x` say nothing about the
 * projection on their own, so three weaker statements are read in turn: the
 * WKT of the CF grid-mapping variable, the units of the coordinate arrays
 * themselves, and the `grid_mapping_name` of that same variable. A store that
 * offers none is left undescribed, because guessing EPSG:4326 for a projected
 * grid draws it on the other side of the world.
 *
 * The WKT comes first because it is the only one of the three that can
 * describe a grid EPSG has no code for. Google's WeatherNext 2 grid is such a
 * case: a sphere of radius 6,371,229 m, close to EPSG:4326 but not it.
 *
 * @param options.coordinateAttrs The attributes of the y and x coordinate
 *   arrays, in that order. CF states the units of an axis there, and for a
 *   store whose dimensions are named `y` and `x` they are the only place that
 *   says the axis holds degrees. WeatherNext 3 is that store.
 * @returns `{ code }` or `{ wkt2 }`, or null when the CRS is unknown.
 */
async function inferCrs(root, array, [yName, xName], { coordinateAttrs = [] } = {}) {
  const geographic = GEOGRAPHIC_Y_DIM_NAMES.includes(String(yName).toLowerCase())
    && GEOGRAPHIC_X_DIM_NAMES.includes(String(xName).toLowerCase());
  if (geographic) {return { code: 'EPSG:4326' };}

  // The array may name its grid-mapping variable, which is the CF way; the
  // conventional names are tried after it.
  const declared = typeof array?.attrs?.grid_mapping === 'string' ? [array.attrs.grid_mapping] : [];
  const names = [...new Set([...declared, ...GRID_MAPPING_NAMES])];
  let namesGeographicGrid = false;
  for (const base of coordinateBases(array)) {
    for (const name of names) {
      try {
        // The names are tried in order of preference, and the first one that
        // answers settles the CRS.
        // eslint-disable-next-line no-await-in-loop -- see above
        const node = await zarr.open(root.resolve(childPath(base, name)), { kind: 'array' });
        const wkt2 = node.attrs?.crs_wkt ?? node.attrs?.spatial_ref;
        if (typeof wkt2 === 'string' && wkt2 !== '') {return { wkt2 };}
        namesGeographicGrid = namesGeographicGrid
          || String(node.attrs?.grid_mapping_name || '').toLowerCase() === GEOGRAPHIC_GRID_MAPPING;
      } catch {
        /* no grid-mapping variable under this name: try the next */
      }
    }
  }

  // The axes say they hold degrees. Two statements count, and both are CF's:
  // the units of each coordinate array, and its standard name.
  if (coordinateAttrs.length === 2 && coordinateAttrs.every(statesDegrees)) {
    return { code: 'EPSG:4326' };
  }

  // A grid-mapping variable that names a latitude-longitude grid and carries
  // no WKT has still ruled out a projection.
  return namesGeographicGrid ? { code: 'EPSG:4326' } : null;
}

/**
 * Build GeoZarr group attributes for a store that carries no spatial
 * conventions, by reading its coordinate arrays.
 *
 * The result is the `metadata` override that `ZarrLayer` accepts in place of
 * the group's own attributes. Registration is `node`, because CF coordinates
 * are cell centres and the renderer has to shift them by half a cell to get
 * the cell edges an affine describes.
 *
 * @param root The opened root group.
 * @param array The data array to describe.
 * @param options.crs The CRS as `{ code }` or `{ wkt2 }`. Omitted, it is read
 *   from the store. See inferCrs.
 * @returns The attributes, or null when the grid cannot be described.
 */
export async function geoZarrAttrsFromCoordinates(root, array, { crs = null } = {}) {
  const names = spatialDimNames(array?.dimensionNames);
  if (!names) {return null;}
  const [yName, xName] = names;
  const [height, width] = (array.shape || []).slice(-2);
  const bases = coordinateBases(array);

  // The coordinate array has to label this array's grid, so its length has to
  // match the spatial dimension it names. A store that holds a coarser copy of
  // an axis under the same name would otherwise give full-resolution spacing
  // over half the extent, which places every pixel wrongly and says nothing
  // about it.
  const read = async (name, cells) => {
    for (const base of bases) {
      try {
        // The places a coordinate array may live are tried nearest first, and
        // the nearest one that labels this array wins.
        // eslint-disable-next-line no-await-in-loop -- see above
        const coord = await zarr.open(root.resolve(childPath(base, name)), { kind: 'array' });
        if (coord.shape.length !== 1 || coord.shape[0] !== cells) {continue;}
        const n = coord.shape[0];
        if (n < 2) {return null;}
        // Three cell centres settle a regular axis, so three slices are read
        // rather than the axis itself: a 4-million-cell float64 axis is 32 MB.
        // eslint-disable-next-line no-await-in-loop -- see above
        const [head, tail] = await Promise.all([
          zarr.get(coord, [zarr.slice(0, 2)]),
          zarr.get(coord, [zarr.slice(n - 1, n)]),
        ]);
        const spacing = spacingFromSamples({
          first: head.data[0], second: head.data[1], last: tail.data[0], length: n,
        });
        // The axis's own attributes travel with its spacing: they are what
        // says the axis holds degrees, on a store whose dimensions are named
        // `y` and `x`. See inferCrs.
        return spacing && { ...spacing, attrs: coord.attrs ?? {} };
      } catch {
        /* no usable coordinate array here: try the next place it may live */
      }
    }
    // A store that names a spatial dimension but ships no coordinate array
    // for it cannot be placed on the map. The caller reports it.
    return null;
  };

  const [y, x] = await Promise.all([read(yName, height), read(xName, width)]);
  if (!y || !x) {return null;}

  const projection = (crs?.wkt2 || crs?.code)
    ? crs
    : await inferCrs(root, array, names, { coordinateAttrs: [y.attrs, x.attrs] });
  if (!projection) {return null;}

  const attrs = {
    'spatial:dimensions': [yName, xName],
    'spatial:transform': [x.step, 0, x.origin, 0, y.step, y.origin],
    'spatial:transform_type': 'affine',
    'spatial:shape': [height, width],
    // CF coordinates mark cell centres, which GeoZarr calls `node`.
    'spatial:registration': 'node',
  };
  if (projection.wkt2) {attrs['proj:wkt2'] = projection.wkt2;}
  else {attrs['proj:code'] = projection.code;}
  return attrs;
}

// --- Coordinate reference systems --------------------------------------------

/**
 * Whether the browser can build a transform from a GeoZarr CRS.
 *
 * `ZarrLayer` reprojects every chunk with proj4, so a CRS proj4 cannot
 * understand stops the layer inside its own metadata parse. Checked here, the
 * same failure becomes one message naming the projection.
 *
 * An EPSG code is resolved by the layer over the network, so it is taken on
 * trust. A WKT2 or PROJJSON definition is parsed now, because that is where
 * the gap is: `wkt-parser` maps the common WKT2 projection methods onto
 * proj4's names, and a method it does not know yields a definition proj4
 * rejects.
 *
 * A geostationary satellite grid was that case. `registerGeostationary` now
 * closes it, so the guard runs after the registration and passes such a
 * grid. See `utils/projGeostationary.js`.
 *
 * @param crs The `crs` of parsed GeoZarr metadata.
 * @returns The projection name when it cannot be used, or null when it can.
 */
export async function unusableCrs(crs) {
  if (!crs || crs.code) {return null;}
  const definition = crs.wkt2 ?? crs.projjson;
  if (!definition) {return 'none';}
  // The imports sit outside the try on purpose. A chunk that fails to load is
  // a deployment fault, not a fault in the store's CRS, and reporting it as
  // one would name a projection that is perfectly usable.
  const [{ default: proj4 }, { default: wktParser }] = await Promise.all([
    import('proj4'),
    import('wkt-parser'),
  ]);
  try {
    registerGeostationary(proj4);
    const parsed = wktParser(definition);
    // Building the transform is the test: proj4 throws when the definition
    // names no projection it implements, or lacks a parameter the projection
    // needs.
    proj4(parsed, 'EPSG:4326').forward([0, 0]);
    return null;
  } catch {
    const name = typeof definition === 'string'
      ? definition.match(/METHOD\["([^"]+)"/)?.[1]
      : definition?.conversion?.method?.name;
    return name || 'the declared projection';
  }
}

// --- Codecs ------------------------------------------------------------------
//
// A chunk is compressed with a chain of codecs the store names, and zarrita
// decodes a chunk only when it has every one of them. A store written for a
// Python reader may name a codec that exists only there.
//
// The case this exists for is virtual Zarr over GRIB. dynamical.org publishes
// an Icechunk repository whose chunks point into NOAA's GRIB files and are
// decoded by a `gribberish` codec, which zarrita does not ship. The store
// opens, the metadata parses, and every tile read then fails with "Unknown
// codec: gribberish". Checked up front, that becomes one message about the
// store instead of a map of failed tiles — or, for a codec the browser can
// fetch a decoder for, the fetch. See LAZY_CODECS.
//
// Codecs are not on zarrita's public `Array` — the metadata is a private field
// and the normalised codec list sits behind an internal symbol — so the
// array's own metadata document is read back through the store. It costs one
// small request, which the store has usually cached from opening the array.
//
// Both Zarr versions are read, because a v2 store names its codecs in a
// different document and under different keys. zarrita normalises a v2
// `compressor` or `filter` to a `numcodecs.<id>` codec and looks that name up
// in the same registry, so naming them the same way here puts both versions
// through one check. Reading `zarr.json` alone would pass every v2 store
// whatever it compresses with.

function metadataDocumentPath(array, document) {
  const path = String(array.path || '/').replace(/\/+$/, '');
  return `${path}/${document}`;
}

async function readJson(store, path) {
  const raw = await store.get(path);
  if (!raw) {return null;}
  return JSON.parse(new TextDecoder().decode(raw));
}

// Every codec name in a v3 array's metadata, including the ones nested inside
// a sharding codec's configuration.
function v3CodecNames(meta) {
  const names = [];
  const walk = (codecs) => {
    if (!Array.isArray(codecs)) {return;}
    for (const codec of codecs) {
      if (typeof codec?.name !== 'string') {continue;}
      names.push(codec.name);
      // `sharding_indexed` holds the codecs of the inner chunks.
      walk(codec.configuration?.codecs);
      walk(codec.configuration?.index_codecs);
    }
  };
  walk(meta.codecs);
  return names;
}

// The same, for a v2 array, named as zarrita names them after conversion.
function v2CodecNames(meta) {
  const names = [];
  if (meta.order === 'F') {names.push('transpose');}
  const numcodec = (spec) => {
    if (typeof spec?.id !== 'string') {return;}
    // A v2 filter id is written bare (`fixedscaleoffset`) or already
    // namespaced (`numcodecs.fixedscaleoffset`), and both spellings are in the
    // wild. The namespace is stripped first so one of them is checked, not
    // two: namespacing an already-namespaced id gives
    // `numcodecs.numcodecs.fixedscaleoffset`, which is in no registry, and the
    // store was refused for a codec zarrita implements.
    const id = spec.id.replace(/^numcodecs\./, '');
    // zarrita translates this one filter into native v3 codecs it implements,
    // so naming it after numcodecs would report a store it can read as
    // unreadable.
    if (id === 'fixedscaleoffset') {names.push('scale_offset');}
    else {names.push(`numcodecs.${id}`);}
  };
  for (const filter of Array.isArray(meta.filters) ? meta.filters : []) {numcodec(filter);}
  numcodec(meta.compressor);
  return names;
}

// The array's own metadata document and which Zarr version wrote it, or null
// when neither document can be read.
//
// Two guards below want this document, and reading it costs a request, so the
// read is memoised per array object. The promise is cached rather than its
// result, so two guards that ask at once share one request.
const metadataDocuments = new WeakMap();

function arrayMetadata(array) {
  const cached = metadataDocuments.get(array);
  if (cached) {return cached;}
  const read = (async () => {
    const v3 = await readJson(array.store, metadataDocumentPath(array, 'zarr.json'));
    if (v3) {return { version: 3, meta: v3 };}
    const v2 = await readJson(array.store, metadataDocumentPath(array, '.zarray'));
    return v2 ? { version: 2, meta: v2 } : null;
  })();
  metadataDocuments.set(array, read);
  return read;
}

async function codecNames(array) {
  const document = await arrayMetadata(array);
  if (!document) {return [];}
  return document.version === 3 ? v3CodecNames(document.meta) : v2CodecNames(document.meta);
}

/**
 * Why the renderer cannot index this array's samples, or null when it can.
 *
 * The colormap loop walks the trailing two axes of a chunk as rows of pixels,
 * one sample after the next, which only holds for an array stored row-major.
 * zarrita decodes a column-major array perfectly well and hands back a result
 * whose stride says so, and the loop then draws the tile transposed — or, with
 * the stride guard in `utils/renders.js`, draws nothing and says nothing,
 * because that guard can only warn to the console from inside a tile load.
 *
 * Both spellings of the fault are checked. A v2 array states `order: "F"`. A
 * v3 array states a `transpose` codec, whose `order` is a permutation of the
 * axes; the identity permutation reorders nothing and is fine.
 *
 * `transpose` is in zarrita's codec registry, so the codec check above passes
 * it. That is correct — zarrita can decode it — and is exactly why this is a
 * check of its own.
 *
 * The fault is returned as named parts rather than as a sentence, for the same
 * reason spatialAxisFault is: the sentence is a translated message.
 *
 * @param array The opened array.
 * @returns `{ kind: 'columnMajor' }`, `{ kind: 'transpose', order }`, or null.
 */
export async function unreadableArrayOrder(array) {
  let document;
  try {
    document = await arrayMetadata(array);
  } catch {
    // The metadata could not be read back. Let the tile reads decide rather
    // than refusing a store that may be fine.
    return null;
  }
  if (!document) {return null;}
  if (document.version === 2) {
    return document.meta.order === 'F' ? { kind: 'columnMajor' } : null;
  }
  const codecs = Array.isArray(document.meta.codecs) ? document.meta.codecs : [];
  const transpose = codecs.find(codec => codec?.name === 'transpose');
  const order = transpose?.configuration?.order;
  if (!Array.isArray(order)) {return null;}
  const identity = order.every((axis, i) => Number(axis) === i);
  return identity ? null : { kind: 'transpose', order: order.join(', ') };
}

// Codecs zarrita implements in its chunk pipeline rather than in the codec
// registry, so a registry lookup alone would report them missing. Sharding is
// the one that matters: both source.coop stores shard, and a false report
// would refuse the stores this feature exists to draw.
const BUILT_IN_CODECS = new Set(['sharding_indexed']);

// Codecs the browser can decode, but only after fetching a decoder that is too
// large to ship to every page.
//
// `gribberish` is the one: a virtual Icechunk store over GRIB names it, and
// the decoder is a 600 kB WebAssembly module. Importing it behind a dynamic
// `import()` rather than at the top of the file keeps it in its own build
// chunk, which a page that opens no GRIB-backed store never requests.
//
// Each entry both registers the codec into zarrita's registry — where the
// chunk pipeline looks a codec up while decoding a tile — and makes it ready
// to decode. Readiness is not a formality: zarrita resolves a codec lazily, so
// registering alone would leave the WebAssembly module to be fetched by the
// first decode, inside a tile load, from where a failure (a blocked asset, a
// content policy that forbids compiling WebAssembly) has no route to the map's
// notice. It would be a blank map with nothing said. Fetched here, it is still
// one load per page, and a failure is something the map can state.
//
// The key is the Zarr v3 spelling. A v2 store names the same codec
// `numcodecs.gribberish` and is deliberately not covered: Icechunk writes
// Zarr v3 only, so there is no such store to have tested against.
//
// The browser is ahead of the Portolan Zarr profile here; see docs/zarr.md.
const LAZY_CODECS = new Map([
  ['gribberish', async () => {
    const { loadGribberishCodec, registerGribberishCodec } = await import('@mattnucc/gribberish/zarr');
    registerGribberishCodec(zarr.registry);
    await loadGribberishCodec();
  }],
]);

// One load per codec per page, shared by every array that asks for it. The
// promise is cached rather than its result, so two arrays that ask at once
// wait on one load. A load that failed is dropped from the cache, so a store
// opened later asks again rather than inheriting the first refusal — though a
// browser caches a failed module fetch itself, so the second ask usually
// re-rejects from its module map.
const lazyCodecLoads = new Map();

function loadLazyCodec(name) {
  let pending = lazyCodecLoads.get(name);
  if (!pending) {
    pending = LAZY_CODECS.get(name)().catch((error) => {
      lazyCodecLoads.delete(name);
      throw error;
    });
    lazyCodecLoads.set(name, pending);
  }
  return pending;
}

/**
 * Whether the browser can decode chunks compressed with this codec.
 *
 * Three ways it can: zarrita's registry holds a decoder, the chunk pipeline
 * implements it outside the registry (see BUILT_IN_CODECS), or a decoder can
 * be fetched on demand (see LAZY_CODECS). `gribberish` is the third case, and
 * it counts as supported here — it is a heavier decode, not a refusal.
 *
 * Synchronous and name-only, so a caller that knows a codec's name from STAC
 * metadata alone can ask without opening the store. See
 * utils/displayReadiness.js, which pre-disables a variable on the strength of
 * it.
 *
 * @param name A codec name, in the Zarr v3 spelling.
 * @returns {boolean} `true` when a decoder is available or fetchable.
 */
export function codecSupported(name) {
  return zarr.registry.has(name) || BUILT_IN_CODECS.has(name) || LAZY_CODECS.has(name);
}

/**
 * The codec names an array uses that zarrita cannot decode.
 *
 * A codec the browser can fetch a decoder for is not among them. It is
 * supported pending a load, and loadCodecDecoders does the load — later, once
 * the guards that read metadata only have all passed, so that a GRIB store
 * refused for its grid has not paid for a decoder first.
 *
 * @param array The opened array.
 * @returns The unsupported codec names, empty when every one is available.
 */
export async function unsupportedCodecs(array) {
  let names;
  try {
    names = await codecNames(array);
  } catch {
    // The metadata could not be read back. Let the tile reads decide rather
    // than refusing a store that may be fine.
    return [];
  }
  return names.filter(name => !codecSupported(name));
}

/**
 * Fetch and ready the on-demand decoders this array's codecs need.
 *
 * Call it after the metadata guards have passed and before the layer is built.
 * A codec with no on-demand decoder is not its business: unsupportedCodecs has
 * already refused the store for that.
 *
 * @param array The opened array.
 * @returns The codec names whose decoder could not be loaded, empty when every
 *   one is ready to decode.
 */
export async function loadCodecDecoders(array) {
  let names;
  try {
    names = await codecNames(array);
  } catch {
    // As above: a store whose metadata will not read back is left to its tile
    // reads rather than refused here.
    return [];
  }
  const lazy = [...new Set(names.filter(name => LAZY_CODECS.has(name)))];
  const loaded = await Promise.all(lazy.map(name => loadLazyCodec(name).then(
    () => true,
    (error) => {
      console.warn(`Could not load the "${name}" Zarr codec:`, error);
      return false;
    },
  )));
  return lazy.filter((_, i) => !loaded[i]);
}

// --- Multiscale spellings ----------------------------------------------------

// Publishers write a pyramid two ways, and a reader meets both.
//
// The `zarr-conventions/multiscales` convention (v0.1, Pilot) makes
// `multiscales` an object with a `layout` array. Each entry names its level in
// `asset`. The GeoZarr v1 mini spec adopts this form, and the italy-aerial
// store declares it by schema URL in `zarr_conventions`.
//
// Earlier GeoZarr drafts make `multiscales` an array, after OME-NGFF. Each
// entry carries a `datasets` array, and each dataset names its level in
// `path`. The FTW global prediction store writes this form.
//
// `@developmentseed/geozarr` reads the object form only, and its schema
// rejects the array as the wrong type. So the array form is rewritten to the
// object form before the parser sees it. The two carry the same facts per
// level: a path, an affine transform, and a shape.

/** Whether the attributes declare a pyramid, in either spelling. */
export function declaresMultiscales(attrs) {
  const multiscales = attrs?.multiscales;
  if (!multiscales) {return false;}
  if (Array.isArray(multiscales)) {
    return multiscales.some(entry => Array.isArray(entry?.datasets) && entry.datasets.length > 0);
  }
  return Array.isArray(multiscales.layout) && multiscales.layout.length > 0;
}

// --- Per-level spatial metadata the convention leaves out --------------------
//
// The convention marks the per-level `spatial:shape` and `spatial:transform`
// optional: "at each resolution level, the spatial:* metadata can be
// overridden with level-specific values as needed". The vendored parser
// requires both of them on every level, so a store that leaves them out is
// refused with "a pyramid the browser cannot read" — which is four of the
// convention's own five geospatial examples.
//
// What a level leaves out is often still arithmetic. A level states its
// resampling in `transform.scale`, "the coordinate transformation from the
// source level (derived_from) to this level", so the scale from the base level
// is the product along the `derived_from` chain. With the group's own
// `spatial:shape` and `spatial:transform`, that gives the level's shape and
// transform. A level that states its transform but no shape can take the
// shape from the group's `spatial:bbox` instead.
//
// The earlier array form states the same thing as `factor`, which is already
// counted from the base level.
//
// Nothing is guessed. A level whose arithmetic is not well defined is left as
// it is, and the caller's "pyramid the browser cannot read" notice still
// reports it.

const SOURCE_SCALE = 1;

// Where the y and x axes sit in a per-axis array of length `length`. The
// convention orders such an array by `spatial:dimensions`.
function spatialAxisIndices(dimensions, length) {
  if (Array.isArray(dimensions) && dimensions.length === length) {
    const find = list => dimensions.findIndex(d => list.includes(String(d).toLowerCase()));
    const y = find(Y_DIM_NAMES);
    const x = find(X_DIM_NAMES);
    return y >= 0 && x >= 0 ? [y, x] : null;
  }
  // A two-element array can only be [y, x]: the convention's spatial
  // conventions put y before x.
  return length === 2 ? [0, 1] : null;
}

// The y and x scale of one level relative to its source level, or null when
// the level states none that can be used.
function relativeScale(entry, dimensions) {
  const scale = entry?.transform?.scale;
  if (!Array.isArray(scale)) {return null;}
  const axes = spatialAxisIndices(dimensions, scale.length);
  if (!axes) {return null;}
  const [sy, sx] = axes.map(axis => Number(scale[axis]));
  if (!(sy > 0) || !(sx > 0)) {return null;}
  // A translation moves the level's origin, and the convention states it in
  // the source level's coordinates rather than in the grid's. Deriving an
  // origin from it would be a guess, so such a level is left alone.
  const translation = entry?.transform?.translation;
  if (Array.isArray(translation) && translation.some(value => Number(value) !== 0)) {return null;}
  return [sy, sx];
}

// The y and x scale of every level counted from the base level, by asset.
function scalesFromBase(entries, dimensions) {
  const byAsset = new Map(entries.map(entry => [entry.asset, entry]));
  const resolved = new Map();
  const walk = (entry, seen) => {
    if (!entry) {return null;}
    if (resolved.has(entry.asset)) {return resolved.get(entry.asset);}
    // A `derived_from` cycle is malformed metadata, and following it would not
    // terminate.
    if (seen.has(entry.asset)) {return null;}
    seen.add(entry.asset);
    let scale = null;
    const factor = Number(entry.factor);
    if (Number.isFinite(factor) && factor > 0) {
      // The array form counts `factor` from the base level already.
      scale = [factor, factor];
    } else {
      // A level derived from nothing is the base level, whose scale is 1 by
      // definition. The convention does not ask it to say so — it is the level
      // the others are scaled from — and treating a silent base as a level of
      // unknown scale poisoned the whole pyramid, because every other level's
      // scale is the product along its `derived_from` chain.
      const stated = relativeScale(entry, dimensions);
      const base = typeof entry.derived_from !== 'string';
      const relative = stated ?? (base ? [SOURCE_SCALE, SOURCE_SCALE] : null);
      if (relative) {
        const source = base
          ? [SOURCE_SCALE, SOURCE_SCALE]
          : walk(byAsset.get(entry.derived_from), seen);
        if (source) {scale = [relative[0] * source[0], relative[1] * source[1]];}
      }
    }
    resolved.set(entry.asset, scale);
    return scale;
  };
  for (const entry of entries) {walk(entry, new Set());}
  return resolved;
}

function affine(value) {
  return Array.isArray(value) && value.length === 6 && value.every(n => Number.isFinite(Number(n)))
    ? value.map(Number)
    : null;
}

function shape2d(value) {
  return Array.isArray(value) && value.length === 2
    && value.every(n => Number.isInteger(Number(n)) && Number(n) >= 1)
    ? value.map(Number)
    : null;
}

// The group's affine scaled by a level's own scale. An affine maps column and
// row to x and y, so a level whose cells are `sx` by `sy` of the base's
// multiplies the column terms by `sx` and the row terms by `sy`.
function scaledAffine(base, [sy, sx]) {
  const [a, b, c, d, e, f] = base;
  return [a * sx, b * sy, c, d * sx, e * sy, f];
}

function scaledShape([height, width], [sy, sx]) {
  const scaled = [Math.ceil(height / sy), Math.ceil(width / sx)];
  return scaled.every(n => Number.isFinite(n) && n >= 1) ? scaled : null;
}

// A level's shape from the group's bounding box and the level's own affine.
// Only a `pixel`-registered grid can be measured this way, because its box
// covers whole cells; a `node`-registered box covers one cell less.
function shapeFromBbox(bbox, transform, registration) {
  if (registration !== 'pixel') {return null;}
  if (!Array.isArray(bbox) || bbox.length < 4) {return null;}
  const [west, south, east, north] = bbox.slice(0, 4).map(Number);
  const [a, b, , d, e] = transform;
  // A rotated or skewed affine does not measure a box axis by axis.
  if (b !== 0 || d !== 0 || a === 0 || e === 0) {return null;}
  const width = Math.round(Math.abs((east - west) / a));
  const height = Math.round(Math.abs((north - south) / e));
  return [height, width].every(n => Number.isFinite(n) && n >= 1) ? [height, width] : null;
}

// The source `multiscales`, read out of either spelling, or null when it
// declares no pyramid this module can rewrite.
function multiscalesSource(multiscales) {
  if (Array.isArray(multiscales)) {
    const source = multiscales.find(entry => Array.isArray(entry?.datasets) && entry.datasets.length > 0);
    if (!source) {return null;}
    const entries = source.datasets
      .filter(dataset => typeof dataset?.path === 'string')
      .map(dataset => ({ ...dataset, asset: dataset.path }));
    if (entries.length === 0) {return null;}
    return { entries, minimal: true, resamplingMethod: source.resampling_method };
  }
  const layout = multiscales?.layout;
  if (!Array.isArray(layout) || layout.length === 0) {return null;}
  if (!layout.every(entry => typeof entry?.asset === 'string')) {return null;}
  return { entries: layout, minimal: false, resamplingMethod: multiscales.resampling_method };
}

/**
 * The attributes with their `multiscales` in the object form the convention
 * defines, every per-level `spatial:shape` and `spatial:transform` that is
 * derivable filled in, and the levels ordered finest first.
 *
 * Returns the attributes unchanged when they need no rewrite, so a caller can
 * compare by identity.
 */
export function withMultiscalesLayout(attrs) {
  const source = multiscalesSource(attrs?.multiscales);
  if (!source) {return attrs;}

  const dimensions = attrs['spatial:dimensions'];
  const baseAffine = affine(attrs['spatial:transform']);
  const baseShape = shape2d(attrs['spatial:shape']);
  const bbox = attrs['spatial:bbox'];
  const registration = attrs['spatial:registration'] ?? 'pixel';
  const scales = scalesFromBase(source.entries, dimensions);

  let changed = Array.isArray(attrs.multiscales);
  const layout = source.entries.map((entry) => {
    const level = source.minimal ? { asset: entry.asset } : { ...entry };
    const scale = scales.get(entry.asset);
    let transform = affine(entry['spatial:transform']);
    if (transform) {level['spatial:transform'] = entry['spatial:transform'];}
    else if (baseAffine && scale) {
      transform = scaledAffine(baseAffine, scale);
      level['spatial:transform'] = transform;
      changed = true;
    }
    const declaredShape = shape2d(entry['spatial:shape']);
    if (declaredShape) {level['spatial:shape'] = entry['spatial:shape'];}
    else {
      const derived = (baseShape && scale && scaledShape(baseShape, scale))
        || (transform && shapeFromBbox(bbox, transform, registration));
      if (derived) {
        level['spatial:shape'] = derived;
        changed = true;
      }
    }
    return level;
  });

  // The levels are ordered finest first, which is what the parser and every
  // consumer of `meta.levels` reads them as. No order is safe to assume:
  // GeoZarr 0.4 mandates coarsest first, this convention states no order at
  // all, and its own DEM example puts its finest level last.
  const widths = layout.map(level => shape2d(level['spatial:shape']));
  if (widths.every(Boolean)) {
    const order = layout.map((level, i) => i)
      .sort((a, b) => widths[b][1] - widths[a][1] || widths[b][0] - widths[a][0]);
    if (order.some((i, at) => i !== at)) {
      changed = true;
      const sorted = order.map(i => layout[i]);
      layout.length = 0;
      layout.push(...sorted);
    }
  }

  if (!changed) {return attrs;}
  const rewritten = { layout };
  if (source.resamplingMethod) {rewritten.resampling_method = source.resamplingMethod;}
  return { ...attrs, multiscales: rewritten };
}

// --- Level paths -------------------------------------------------------------

// Child array names of a group. A store with consolidated metadata lists them
// without a request; one without it cannot be listed over plain HTTP, so there
// is nothing to return.
function childArrayNames(group) {
  const contents = typeof group.store?.contents === 'function' ? group.store.contents() : null;
  if (!contents) {return [];}
  // A group reached through `resolve('')` carries a trailing slash in its
  // path, because that is what URL resolution leaves there. Appending another
  // separator would make a prefix no listed path starts with.
  const prefix = `${String(group.path || '/').replace(/\/+$/, '')}/`;
  return contents
    .filter(entry => entry.kind === 'array' && entry.path.startsWith(prefix))
    .map(entry => entry.path.slice(prefix.length))
    .filter(name => name !== '' && !name.includes('/'));
}

// The data array inside a level group. A level group holds the data array and
// the coordinate arrays that label it, so the coordinate arrays are discarded
// by name: they are named after the dimensions, and the data array is not.
//
// `preferred` is the variable the caller wants, which settles a level group
// holding more than one. In a level-first pyramid the variable names the array
// inside each level rather than a group of its own, so `rgba` picks `0/rgba`.
function soleArrayName(levelGroup, preferred = null) {
  const names = childArrayNames(levelGroup);
  if (names.length === 0) {return null;}
  if (preferred && names.includes(preferred)) {return preferred;}
  if (names.length === 1) {return names[0];}
  const dimLike = new Set([...Y_DIM_NAMES, ...X_DIM_NAMES, 'band', 'bands', 'time', 'spatial_ref']);
  const data = names.filter(name => !dimLike.has(name.toLowerCase()));
  return data.length === 1 ? data[0] : null;
}

// The data array inside a level group, including the case where the group
// cannot be listed.
//
// Nothing lists the children of an Icechunk repository through zarrita — the
// repository offers `listChildren` and `listNodes`, not `contents` — and plain
// HTTP without consolidated metadata lists nothing at all. The caller already
// knows which variable it wants in those cases, so the name is tried against
// the store instead of looked up in a listing. One failed request settles it.
async function levelArrayName(levelGroup, variable, level) {
  const name = soleArrayName(levelGroup, variable);
  if (name) {return name;}
  if (variable) {
    try {
      await zarr.open(levelGroup.resolve(variable), { kind: 'array' });
      return variable;
    } catch {
      /* the variable is not an array inside this level either */
    }
  }
  throw new Error(`Zarr level "${level}" is a group with no single data array to render`);
}

// Where a level path points.
//
// The convention states that "all paths are relative to the group containing
// the multiscales metadata", and `.` names that group. The paths are resolved
// that way: zarrita's `Location.resolve` reads a leading slash as a path from
// the store root, so a pyramid in a variable group would probe `/0` instead of
// `/temperature/0` — which finds nothing, or finds an unrelated array of the
// same name at the root.
function levelLocation(group, path) {
  return path === '.' ? group : group.resolve(path);
}

/**
 * Correct the level paths of parsed GeoZarr metadata so each one names an
 * array.
 *
 * A multiscale store may write each level as a group that holds the data array
 * beside its coordinate arrays, which is how source.coop's italy-aerial store
 * is laid out: level `0` is a group and the pixels are in `0/rgba`. GeoZarr
 * permits it, and `ZarrLayer` opens each level path as an array, so the paths
 * need the array name appended before it sees them.
 *
 * Every level of a pyramid holds the same variable, so the name is resolved
 * once from the finest level and applied to all of them. A level that is
 * already an array is left alone.
 *
 * @param group The group the level paths are relative to.
 * @param levels The parsed `meta.levels`, finest first.
 * @param variable The variable to pick inside a level group, when the level
 *   holds more than one array.
 * @returns The level paths to use, in the same order.
 */
export async function resolveLevelPaths(group, levels, variable = null) {
  const paths = levels.map(level => level.path);
  if (paths.length === 0) {return paths;}
  const first = paths[0];
  const location = levelLocation(group, first);
  try {
    await zarr.open(location, { kind: 'array' });
    return paths;
  } catch {
    /* not an array: fall through and look for one inside it */
  }
  const levelGroup = await zarr.open(location, { kind: 'group' });
  const name = await levelArrayName(levelGroup, variable, first);
  return paths.map(path => (path === '.' ? name : `${path}/${name}`));
}

// --- A pyramid described only by its levels' coordinate arrays ---------------
//
// An ndpyramid store declares `multiscales` in the array spelling with nothing
// in it but a path per level: no transform, no shape, no CRS anywhere on the
// root. Each level is a group holding its data array beside its own `x`, `y`
// and `spatial_ref` arrays, CF style. CarbonPlan's climate pyramids are this
// shape, and so is everything the `ndpyramid` library writes.
//
// So the pyramid is real and the spatial description is real, but they are in
// different places, and neither of the two routes above can join them:
// withMultiscalesLayout needs a base transform to scale, and
// geoZarrAttrsFromCoordinates describes one array. This reads each level's own
// coordinate arrays, which is exactly what the multiscales convention asks a
// level to state, and gives the group the finest level's description.
//
// Nothing is derived across levels. A pyramid whose coarse level covers a
// different extent — a reprojection that trimmed the edges, a level written
// from a different source — gets that level's own transform, not a scaled copy
// of the finest one's.

function projectionOf(attrs) {
  if (typeof attrs?.['proj:wkt2'] === 'string') {return { wkt2: attrs['proj:wkt2'] };}
  if (typeof attrs?.['proj:code'] === 'string') {return { code: attrs['proj:code'] };}
  return null;
}

function sameProjection(a, b) {
  return (a?.wkt2 ?? a?.code ?? null) === (b?.wkt2 ?? b?.code ?? null);
}

/**
 * Build GeoZarr group attributes for a multiscale store whose levels are
 * described only by their own coordinate arrays.
 *
 * @param root The opened store root, which the coordinate arrays are found
 *   relative to.
 * @param group The group the level paths are relative to.
 * @param attrs The group's attributes, already through withMultiscalesLayout.
 * @param options.variable The variable to pick inside a level group.
 * @param options.crs The CRS as `{ code }` or `{ wkt2 }`, when STAC states one.
 * @returns The attributes, or null when the pyramid cannot be described this
 *   way.
 */
export async function geoZarrAttrsFromLevelCoordinates(
  root, group, attrs, { variable = null, crs = null } = {},
) {
  const source = multiscalesSource(attrs?.multiscales);
  if (!source) {return null;}

  let paths;
  try {
    paths = await resolveLevelPaths(group, source.entries.map(e => ({ path: e.asset })), variable);
  } catch {
    // A level that resolves to no array is not a pyramid this can describe.
    return null;
  }

  const describe = async (path, projection) => {
    try {
      const array = await zarr.open(path === '.' ? group : group.resolve(path), { kind: 'array' });
      const own = await geoZarrAttrsFromCoordinates(root, array, { crs: projection });
      return own ? { path, own } : null;
    } catch {
      return null;
    }
  };

  // The first level is described on its own, because its grid-mapping variable
  // settles the CRS for the whole pyramid: every level names the same
  // projection, and reading one per level would cost a request each to learn
  // the same thing.
  const first = await describe(paths[0], crs);
  if (!first) {return null;}
  const projection = crs ?? projectionOf(first.own);
  const rest = await Promise.all(paths.slice(1).map(path => describe(path, projection)));
  if (rest.some(level => !level)) {return null;}

  const described = [first, ...rest];
  // A pyramid whose levels disagree about their axes or their projection is
  // not one grid at several resolutions, so it is left to the caller's notice
  // rather than drawn as if it were.
  const axes = String(first.own['spatial:dimensions']);
  if (described.some(level => String(level.own['spatial:dimensions']) !== axes)) {return null;}
  if (described.some(level => !sameProjection(projectionOf(level.own), projection))) {return null;}

  // Finest first: the widest level leads, which is the order the parser and
  // every consumer of `meta.levels` reads them as. ndpyramid writes its levels
  // coarsest first, so this is a reversal for every store of that shape.
  const order = [...described].sort(
    (a, b) => b.own['spatial:shape'][1] - a.own['spatial:shape'][1]
      || b.own['spatial:shape'][0] - a.own['spatial:shape'][0],
  );
  const layout = order.map(level => ({
    asset: level.path,
    'spatial:transform': level.own['spatial:transform'],
    'spatial:shape': level.own['spatial:shape'],
  }));
  const multiscales = { layout };
  if (source.resamplingMethod) {multiscales.resampling_method = source.resamplingMethod;}
  return { ...order[0].own, multiscales };
}



// --- The zoom at which a store is cheap enough to draw -----------------------

// A view costs two things, and a Zarr store can be expensive in either one.
//
// Every chunk is a separate HTTP request, so a level with many small chunks is
// expensive in round trips however little data it holds. Every chunk is also
// decompressed and colormapped on the main thread, so a level with few large
// chunks is expensive in pixels however few requests it takes. A budget on one
// alone misjudges the other: 48 chunks is miserly for the 250-pixel chunks of
// the GOES store, whose whole CONUS grid is 60 of them and 3.75 megapixels, and
// generous for the 4096-pixel chunks of a global store, where 48 of them is
// 800 megapixels.
//
// So both are bounded, and the stricter of the two sets the zoom.

/** How many chunk requests one view may cost. */
export const MAX_CHUNKS_PER_VIEW = 256;

/**
 * How many pixels one view may decode. A map window is about one megapixel, so
 * this allows a view to be built from some tens of times the pixels it shows,
 * which covers a partly-covered viewport and the edge chunks around it.
 */
export const MAX_PIXELS_PER_VIEW = 32 * 1024 * 1024;

// How many Web Mercator tiles fit across a typical map window. deck.gl works
// in 512-pixel tiles, so a window around 1,300 pixels wide holds about this
// many, and the viewport spans that many tiles' worth of the world.
export const TILES_ACROSS_SCREEN = 2.5;

/**
 * The lowest map zoom at which a Zarr store may be drawn.
 *
 * deck.gl asks a tiled layer for every tile that meets the viewport at the
 * level it picks for the current zoom, and it picks the coarsest level when
 * zoomed out. A Zarr array with no overviews has one level at full
 * resolution, so a world view of a 4,000,000 by 1,500,000 pixel array asks
 * for its ~375,000 chunks at once. The request never completes and the tab
 * does not survive it.
 *
 * `ZarrLayer` takes `minZoom` and returns no tiles below it, so the guard is a
 * zoom rather than a refusal: the store stays listed, draws nothing while the
 * view is too wide, and draws normally once the view is narrow enough.
 *
 * The derivation. At zoom z the viewport spans `TILES_ACROSS_SCREEN / 2^z` of
 * the world's width, never more than all of it. The data holds `chunksAcross`
 * chunks over `worldFraction` of that width, so it holds
 * `chunksAcross / worldFraction` of them per full world width, and the
 * viewport meets that many times the fraction it spans — but never more than
 * the `chunksAcross` that exist, which is what keeps a small dataset cheap at
 * every zoom however finely it is chunked. A view is square enough that its
 * chunk count is the square of the count across it, so each budget becomes a
 * number of chunks allowed across the view, and the zoom follows from the
 * smaller of the two.
 *
 * @param options.chunksAcross How many chunks the coarsest level spans across
 *   the full width of the data.
 * @param options.worldFraction How much of the world's width the data spans,
 *   from 0 to 1.
 * @param options.chunkPixels How many pixels one chunk holds. Omitted, only
 *   the request budget applies.
 * @returns The minimum zoom, 0 when the level is already cheap at a world view.
 */
export function zarrMinZoom({
  chunksAcross,
  worldFraction,
  chunkPixels = 0,
  maxChunks = MAX_CHUNKS_PER_VIEW,
  maxPixels = MAX_PIXELS_PER_VIEW,
  tilesAcrossScreen = TILES_ACROSS_SCREEN,
}) {
  if (!(chunksAcross > 0) || !(worldFraction > 0)) {return 0;}
  // Each budget, as a number of chunks the view may span.
  const byRequests = Math.sqrt(maxChunks);
  const byPixels = chunkPixels > 0 ? Math.sqrt(maxPixels / chunkPixels) : Infinity;
  const allowedAcross = Math.min(byRequests, byPixels);
  // A chunk bigger than the whole pixel budget can never be afforded by
  // zooming, because one chunk is the least a view can ask for. Hold it to the
  // request budget alone rather than returning an unreachable zoom.
  if (!(allowedAcross >= 1)) {
    return zarrMinZoom({ chunksAcross, worldFraction, maxChunks, tilesAcrossScreen });
  }
  // The whole dataset is already within budget, so no zoom can make it worse.
  if (chunksAcross <= allowedAcross) {return 0;}
  const chunksPerWorld = chunksAcross / Math.min(worldFraction, 1);
  // Chunks across the viewport at zoom z, before the cap:
  //   chunksPerWorld * tilesAcrossScreen / 2^z <= allowedAcross
  const zoom = Math.log2(chunksPerWorld * tilesAcrossScreen / allowedAcross);
  return Math.max(0, Math.ceil(zoom));
}

// How many degrees of longitude a bounding box spans, from 0 exclusive to 360.
function longitudeSpan(bbox) {
  if (!Array.isArray(bbox) || bbox.length < 4) {return 360;}
  // A box with elevation is [west, south, low, east, north, high].
  const west = Number(bbox[0]);
  const east = Number(bbox.length >= 6 ? bbox[3] : bbox[2]);
  if (!Number.isFinite(west) || !Number.isFinite(east)) {return 360;}
  const span = west > east ? east - west + 360 : east - west;
  return span > 0 && span <= 360 ? span : 360;
}

/**
 * The minimum zoom for a parsed GeoZarr pyramid, and whether the store needs
 * one at all.
 *
 * @param meta Parsed GeoZarr metadata.
 * @param chunkSizes The chunk width and height per level, in the same order as
 *   `meta.levels`.
 * @param bbox The data's bounding box in EPSG:4326, used to tell how much of
 *   the world the data covers.
 * @returns `{ minZoom, hasOverviews }`.
 */
export function zarrZoomGuard(meta, chunkSizes, bbox) {
  const levels = meta?.levels || [];
  const hasOverviews = levels.length > 1;
  // The coarsest level is the narrowest one, found by measuring rather than by
  // position: GeoZarr 0.4 orders its levels coarsest first, the multiscales
  // convention states no order at all, and a store may list them either way.
  // `chunkSizes` runs parallel to `levels`, so the chunk comes from the same
  // index as the level it belongs to.
  let at = -1;
  levels.forEach((level, i) => {
    if (!(level?.arrayWidth > 0)) {return;}
    if (at < 0 || level.arrayWidth < levels[at].arrayWidth) {at = i;}
  });
  const coarsest = at >= 0 ? levels[at] : null;
  const chunk = at >= 0 ? chunkSizes[at] : null;
  if (!coarsest || !chunk?.width) {return { minZoom: 0, hasOverviews };}
  const chunksAcross = Math.ceil(coarsest.arrayWidth / chunk.width);
  // A bounding box that crosses the antimeridian has its west edge east of its
  // east edge, which RFC 7946 states and both GeoJSON and STAC follow. Taking
  // the difference then measures the rest of the world instead of the data,
  // and the guard lets a global-resolution store draw at a world view.
  const lonSpan = longitudeSpan(bbox);
  const minZoom = zarrMinZoom({
    chunksAcross,
    worldFraction: Math.min(lonSpan / 360, 1) || 1,
    chunkPixels: chunk.width * (chunk.height || chunk.width),
  });
  return { minZoom, hasOverviews };
}
