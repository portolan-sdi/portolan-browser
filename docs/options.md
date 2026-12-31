# Options <!-- omit in toc -->

STAC Browser exposes a wide variety of configuration options.
The following options can be provided in various ways to STAC Browser, either when running it or when building it.

The following ways to set config options are possible:

- Customize the **[config file](../config.js)** (recommended)
- Load an **external config file** via `SB_CONFIG`
- Additionally, some options can be [provided through the **root catalog**](#customization-through-root-catalog) for consistency across multiple deployments
- Set **environment variables**, all options need a `SB_` prefix.
  So you could for example set the catalog URL via the environment variable `SB_catalogUrl`.
  Vite loads `.env`, `.env.local`, `.env.[mode]` and `.env.[mode].local` automatically, so `SB_*` variables can be stored there.
  Options that expect an array or an object must be provided as a JSON string, e.g.
  `SB_footerLinks='[{"label":"Imprint","url":"https://example.com/imprint"}]'` or
  `SB_requestHeaders='{"Authorization":"Bearer …"}'`.
  For convenience, array options that only contain strings may also be given as a comma-separated list, e.g. `SB_supportedLocales=en,de,fr`.
- Optionally, you can also set options after the build, basically **at "runtime"**.
  Enable this by removing the `<!--RC` and `RC-->` around the tags that load the `runtime-config.js` (and the `<base>` tag) in the [`index.html`](../index.html).
  Then run the build procedure and after completion, you can fill the `dist/runtime-config.js` with any options that you want to customize.

> [!TIP]  
> To enable the usage of a local configuration file, follow these steps:
>
> 1. Create a `.env` file with the following content:
>
>    ```bash
>    SB_CONFIG=config.local.mjs
>    ```
>
> 2. Create a `config.local.mjs` and add options from the `config.js` as needed, for example:
>
>    ```js
>    export default {
>      catalogUrl: 'https://stac.example.com'
>    }
>    ```

The override order for the configuration is:

`config.js` (lowest priority) -> config from `SB_CONFIG` -> `SB_*` env vars -> `runtime-config.js` (highest priority)

> [!CAUTION]  
> Appending configuration options as CLI parameters to the CLI command (e.g. `npm run build -- --catalogUrl="https://example.com"`) has been removed in  STAC Browser v5.
> The reason is that such parameters are [not supported by Vite](https://github.com/vitejs/vite/issues/7065).

## Table of Contents <!-- omit in toc -->

- [Basic configuration](#basic-configuration)
  - [catalogUrl](#catalogurl)
  - [registryUrl](#registryurl)
  - [catalogTitle](#catalogtitle)
  - [catalogTitleAfterImage](#catalogtitleafterimage)
  - [catalogImage](#catalogimage)
  - [socialImage](#socialimage)
  - [footerLinks](#footerlinks)
  - [apiCatalogPriority](#apicatalogpriority)
- [Deployment](#deployment)
- [Customization Through Root Catalog](#customization-through-root-catalog)
  - [historyMode](#historymode)
    - [`history`](#history)
    - [`hash`](#hash)
  - [pathPrefix](#pathprefix)
- [Security](#security)
  - [allowExternalAccess](#allowexternalaccess)
  - [allowedDomains](#alloweddomains)
  - [crossOriginMedia](#crossoriginmedia)
    - [Vector images](#vector-images)
  - [authConfig](#authconfig)
    - [API Keys](#api-keys)
    - [HTTP Basic](#http-basic)
    - [OpenID Connect](#openid-connect)
    - [What gets authenticated](#what-gets-authenticated)
- [Internationalization and Localization](#internationalization-and-localization)
  - [locale](#locale)
  - [fallbackLocale](#fallbacklocale)
  - [supportedLocales](#supportedlocales)
  - [detectLocaleFromBrowser](#detectlocalefrombrowser)
  - [storeLocale](#storelocale)
- [Mapping](#mapping)
  - [areaSearchIndexUrl](#areasearchindexurl)
  - [buildTileUrlTemplate](#buildtileurltemplate)
  - [useTileLayerAsFallback](#usetilelayerasfallback)
  - [tileServerUrl](#tileserverurl)
  - [tileServerFallbackToPmtiles](#tileserverfallbacktopmtiles)
  - [displayPreview](#displaypreview)
  - [displayOverview](#displayoverview)
  - [displayPreviewsForChildren](#displaypreviewsforchildren)
  - [displayOverviewsForChildren](#displayoverviewsforchildren)
  - [displayGeoTiffByDefault](#displaygeotiffbydefault)
  - [maxDisplayPixels](#maxdisplaypixels)
  - [queryTargetRows](#querytargetrows)
  - [maxQueryRows](#maxqueryrows)
  - [maxTableRows](#maxtablerows)
  - [maxGeometryBytes](#maxgeometrybytes)
  - [workingCopyBytes](#workingcopybytes)
  - [workingCopyMaxBytes](#workingcopymaxbytes)
  - [workingCopyMaxRows](#workingcopymaxrows)
  - [maxMapFeatures](#maxmapfeatures)
  - [crs](#crs)
  - [getMapSourceOptions](#getmapsourceoptions)
  - [getStacLayerOptions](#getstaclayeroptions)
- [Downloads](#downloads)
  - [downloadFormats](#downloadformats)
  - [downloadSmallBytes](#downloadsmallbytes)
  - [downloadSmallPolygonBytes](#downloadsmallpolygonbytes)
  - [downloadMaxOutputBytes](#downloadmaxoutputbytes)
  - [downloadBlobMaxBytes](#downloadblobmaxbytes)
- [User Interface](#user-interface)
  - [enforcedColorMode](#enforcedcolormode)
  - [cardViewMode](#cardviewmode)
  - [showFavorites](#showfavorites)
  - [showKeywordsInItemCards](#showkeywordsinitemcards)
  - [showKeywordsInCatalogCards](#showkeywordsincatalogcards)
  - [defaultThumbnailSize](#defaultthumbnailsize)
- [Metadata Retrieval](#metadata-retrieval)
  - [searchResultsPerPage](#searchresultsperpage)
  - [itemsPerPage](#itemsperpage)
  - [collectionsPerPage](#collectionsperpage)
  - [maxEntriesPerPage](#maxentriesperpage)
  - [defaultCollectionSort](#defaultcollectionsort)
  - [defaultItemSort](#defaultitemsort)
- [Assets](#assets)
  - [preferredAssets](#preferredassets)
  - [showThumbnailsAsAssets](#showthumbnailsasassets)
- [Transactions](#transactions)
  - [transactions](#transactions-1)
  - [transactionsRequireLogin](#transactionsrequirelogin)
  - [transactionsRequirePreflight](#transactionsrequirepreflight)
- [Service Integration](#service-integration)
  - [socialSharing](#socialsharing)
- [Advanced](#advanced)
  - [preprocessSTAC](#preprocessstac)
  - [requestHeaders](#requestheaders)
  - [requestQueryParameters](#requestqueryparameters)

## Basic configuration

### catalogUrl

The URL of the catalog to show by default.

The URL provided here **must** match exactly with the `href` that is provided as `self` link in the response body of the URL.

This is usually a URL provided as string, but in the config file you can also provide a function without parameters that returns the URL, e.g. `() => window.origin.toString().replace(/\/?$/, '/')`.

If `catalogUrl` is empty or set to `null` STAC Browser switches to a mode where it defaults to a screen where you can either insert a catalog URL or select one of the catalogs listed by [`registryUrl`](#registryurl).

### registryUrl

The URL of the [Portolan registry](https://github.com/portolan-sdi/portolan-registry) export listing the catalogs to offer on that screen.

The registry publishes its list as a STAC Catalog whose child links are the registered catalogs, each carrying `portolan_registry:*` metadata. Catalogs the registry has marked as removed are left out of the list, as are any whose `href` is not a plain `http`/`https` URL.

The default points at the registry on GitHub, so the start page fetches it at runtime. A deployment that must not reach the public internet should host a copy of the export and point `registryUrl` at that, or set it to `null` to offer no catalogs and only accept a URL typed in by the user.

The start page lists the entries in a table that sorts by name, collections, features and size. A by-line under each name gives the producer and the host, or "Official catalog from" for an official catalog. These values come from the registry's nightly crawl, since the registry stores no prose about a catalog. The Jump field in the bar and the by-line of a root catalog page read the same export.

### catalogTitle

The default title shown if no title can be read from the root STAC catalog.

### catalogTitleAfterImage

A title to use in the bar after the `catalogImage`. The bar shows the title on the start page, and on every page when no catalog is open. Elsewhere the breadcrumb names the page, and the title stays in the bar for screen readers only.
This can be useful in the following cases:

- The image already contains the name and we do not want to show it twice
- Removing the title in favor of the image - set this value to an empty string then.

Only applies when `catalogImage` is not `null`.

### catalogImage

URL to an image to use as a logo with the title.
Should be an image that browsers can display, e.g. PNG, JPEG, WebP, or SVG.

### socialImage

The image a link preview shows for a page that has no thumbnail of its own. Defaults to `/social-card.png`, a 1200 × 630 pixel PNG
in `public/`. A path that starts with `/` is relative to the deployment's `pathPrefix`, anything else is used as given, so use a full URL
if you host the image elsewhere. Should be a PNG or JPEG, as most social networks do not show SVG or WebP.
Set it to `null` to show no fallback image. See [social cards](social-cards.md).

### footerLinks

Array of links to display in the About section of the More menu (the "…" button at the right of the bar), above the "Powered by STAC Browser" text. Each link requires a `label` and `url`.

Example:

```js
footerLinks: [
  { label: "Imprint", url: "https://example.com/imprint" },
  { label: "Terms of use", url: "https://example.com/terms" },
  { label: "Accessibility", url: "https://example.com/accessibility" },
  { label: "Privacy", url: "https://example.com/privacy" }
]
```

As an environment variable, provide the same value as a JSON string:

```bash
SB_footerLinks='[{"label":"Imprint","url":"https://example.com/imprint"},{"label":"Privacy","url":"https://example.com/privacy"}]'
```

### apiCatalogPriority

For STAC APIs there are two potential sources for catalogs and collections:

1. Collections loaded from `/collections` and detected through the `data` link
2. Childs (i.e. Catalogs and Collections) loaded from various sources and detected through the `child` links

By default, STAC Browser loads and shows data from both sources, but tries to eliminate duplicates.
If you only want to show the data from one of the sources, you can use this option.
The following options are available:

- `collections`: Show only collections
- `childs`: Show only children
- `null`: Default behavior

This option only applies to catalogs and collections, it never hides items.

## Deployment

### historyMode

***build-only option***

This options handles how navigation between two pages is handled in this single-page application.
There are two options available:

#### `history`

STAC Browser defaults to and recommends *history mode* when possible (value `history` in the config file), which is based on
[HTML5 History Mode](https://v3.router.vuejs.org/guide/essentials/history-mode.html#html5-history-mode).
It gives the best experience and allows search engines to better crawl STAC Browser so that it can be found in search engines.

**History mode requires that you enable custom URL rewriting rules on your host/server**, otherwise people can not reload pages
or share URLs without getting a "page not found" error (404).
The following link explains the details and provides examples for various common server software:
**<https://v3.router.vuejs.org/guide/essentials/history-mode.html#example-server-configurations>**

Please note that you can't host any other files in the folder that STAC Browser is in as the URL rewriting
will redirect all requests to these (sub)-folders and included files to STAC Browser.
This also excludes hosting your STAC catalog in the STAC Browser (sub-)folders.

#### `hash`

If your host/server doesn't support URL rewriting or you experience other related problems, you can enable *hash mode*.
Either set this option to `hash` in the config file or as environment variable (`SB_historyMode`) when running or building.
Known hosts that require hash mode are Amazon S3 and GitHub Pages.

### pathPrefix

If you don't deploy the STAC Browser instance at the root path of your (sub) domain, then you need to set the path prefix
when building (or running) STAC Browser.

Either set this option to the respective path (e.g. `/browser/`) in the config file or as environment variable (`SB_pathPrefix`) when running or building.

With `DYNAMIC_CONFIG` (default in the [Docker image](./docker.md)), `pathPrefix` can instead be set at startup via `SB_pathPrefix` / `runtime-config.js`. Outside Docker, also set the `href` of `<base id="stac-browser-base">` in `dist/index.html` to match.

This will build STAC Browser in a way that it can be hosted at `https://example.com/browser` for example.
Using this parameter for the dev server will make STAC Browser available at `http://localhost:8080/browser`.

## Security

### allowExternalAccess

This allows or disallows loading and browsing external STAC data.
External STAC data is any data that is not a child of the given `catalogUrl`.
Must be set to `true` if a `catalogUrl` is not given as otherwise you won't be able to browse anything.

### allowedDomains

You can list additional domains or patterns that private data (query parameters and headers) is sent to, e.g. authentication data.

The provided patterns can be one of the following:

- A regular expression (i.e. a JavaScript `RegExp` object) that will be tested against the normalized absolute URL.
  (Note: Can't be provided through CLI/ENV).
- A domain (e.g. `example.com`): Matches for example.com and any subdomains (case insensitive).
- A subdomain (e.g. `stac.example.com`): Matches for stac.example.com and any subdomains (case insensitive).

Domain and subdomain patterns ignore schema, userinfo, port, path, query and fragment.

### crossOriginMedia

The value for the [`crossorigin` attribute](https://developer.mozilla.org/en-US/docs/Web/HTML/Attributes/crossorigin) that is sent when loading images through the browser. Default to `null`. If you encounter issues with loading images, you may want to try setting this to `anonymous`.

#### Vector images

STAC Browser shows SVG images (`image/svg+xml`), such as icons and thumbnails.
SVG files can contain scripts, which don't run when the image is shown in STAC Browser, but may run when a user opens the file directly.
We recommend serving SVG data from a different origin (domain) than STAC Browser.
Otherwise, serve the SVG files with a [Content Security Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP) that blocks scripts, e.g. `script-src 'none'`.

If STAC Browser is served with a Content Security Policy, `img-src` must allow `blob:` and `data:`, as images that require authentication headers are shown from such URLs.

### authConfig

***experimental***

This allows to enable some authentication methods. Currently the supported methods are:

- API Keys (`type: apiKey`) via query parameter or HTTP Header
- HTTP Basic (`type: http`, `scheme: basic`)
- OpenID Connect (`type: openIdConnect`)

Authentication is disabled by default (`null`).

The options you can set in the `authConfig` object are defined in the
[Authentication Scheme Object of the STAC Authentication Extension](https://github.com/stac-extensions/authentication?tab=readme-ov-file#authentication-scheme-object) (limited by the supported methods listed above).

**Note:** Before STAC Browser 3.2.0 a different type of object was supported.
The old way is deprecated, but will be converted to the new object internally.
Please migrate to the new configuration options now.

In addition the following properties are supported:

- `formatter` (function|string|null): You can optionally specify a formatter for the query string value or HTTP header value respectively. If the string `"Bearer"` is provided formats as a Bearer token according to RFC 6750. If not given, the token is sent as provided by the user.
- `description` (string|null): Optionally a description that is shown to the user. This should explain how the credentials can be obtained for example. CommonMark is allowed.
    **Note:** You can leave the description empty in the config file and instead provide a localized string with the key `authConfig` -> `description` in the file for custom phrases (`src/locales/custom.js`).

Authentication is generally affected by the [`allowedDomains`](#alloweddomains) option.

#### API Keys

API keys can be configured to be sent via HTTP header or query parameter:

- For query parameters you need to set `in: query` with a respective `name` for the query parameter
- For HTTP headers you need to set `in: header` with a respective `name` for the header field

##### Example 1: HTTP Request Header Value <!-- omit in toc -->

```js
{
  type: 'apiKey',
  in: 'header',
  name: 'Authorization',
  formatter: token => `Bearer ${token}`, // This is an example, there's also the simpler variant to just provide the string 'Bearer' in this case
  description: `Please retrieve the token from our [API console](https://example.com/api-console).\n\nFor further questions contact <mailto:support@example.com>.`
}
```

For a given token `123` this results in the following additional HTTP Header:
`Authorization: Bearer 123`

##### Example 2: Query Parameter Value <!-- omit in toc -->

```js
{
  type: 'apiKey',
  in: 'query',
  name: 'API_KEY'
}
```

For a given token `123` this results in the following query parameter:
`https://example.com/stac/catalog.json?API_KEY=123`

#### HTTP Basic

HTTP Basic is supported according to [RFC 7617](https://datatracker.ietf.org/doc/html/rfc7617).

**Example:**

```js
{
  type: 'http',
  scheme: 'basic'
}
```

#### OpenID Connect

**IMPORTANT: OpenID Connect is only supported if `historyMode` is set to `history`!**

For OpenID Connect some additional options must be provided, which currently follow the
[oidc-client-ts `UserManagerSettings`](https://authts.github.io/oidc-client-ts/interfaces/UserManagerSettings.html).
These options (except for `issuer`) must be provided in the property `oidcConfig`.
The `client_id` option defaults to `stac-browser`.

The redirect URL for the OIDC client must be the STAC Browser URL, e.g. `https://mycompany.com/browser`, plus an appended `/auth`, so for example `https://mycompany.com/browser/auth`.

##### Example <!-- omit in toc -->

```js
{
  type: 'openIdConnect',
  openIdConnectUrl: 'https://stac.example/.well-known/openid-configuration',
  oidcConfig: {
    client_id: 'abc123'
  }
}
```

For a given token `123` this results in the following additional HTTP Header:
`Authorization: Bearer 123`

You can change the default behaviour to send it as a Bearer token by providing `in`, `name` and `format`.

#### What gets authenticated

The credentials (query parameters or HTTP headers) are attached to all requests for URLs that are
part of the catalog (see [`allowedDomains`](#alloweddomains)), external URLs never receive credentials:

- STAC documents (catalogs, collections, items, API requests)
- Downloads
- Thumbnails, icons and logos: As `<img>` elements can't send HTTP headers, images that require
  header-based credentials are loaded through an authenticated request and shown via an object URL.
  A failed image request does NOT open the login form; the image falls back to loading without headers.
- The map (not in Portolan Browser, whose MapLibre map adds no credentials): GeoTIFF/COG, GeoZarr and PMTiles requests, preview images, XYZ/TileJSON/WMS/WMTS tiles,
  TileJSON manifests, WMTS capabilities requests (incl. basemaps), and vector tile basemaps
  (via a default ol-mapbox-style `transformRequest`, see [Basemaps](basemaps.md)).
- External viewer actions (e.g. geojson.io, see `assetActions.config.js`) are hidden when the data
  requires header-based credentials, as external services can't receive them. With query-based
  credentials the actions remain available (the credentials are part of the URL that is passed on).

Known limitations:

- Header-based credentials for images and tiles require the server to allow the headers in
  CORS preflight requests (the Fetch API is stricter than plain `<img>` elements).
- Cookie-based authentication works independently of all this via [`crossOriginMedia: 'use-credentials'`](#crossoriginmedia).

## Internationalization and Localization

### locale

The default language to use for STAC Browser, defaults to `en` (English).
The language given here must be present in `supportedLocales`.

### fallbackLocale

The language to use if individual phrases are not available in the default language, defaults to `en` (English).
The language given here must be present in `supportedLocales`.
It's also preferred for data that is available in several languages, if none of the user's languages is available.

### supportedLocales

A list of languages to show in the STAC Browser UI.
The languages given here must have a corresponding JS and JSON file in the `src/locales` folder,
e.g. provide `en` (English) for the files in `src/locales/en`.

In CLI, please provide the languages separated by a space, e.g. `--supportedLocales en de fr it`

Please note that only left-to-right languages have been tested.
I'd need help to test support for right-to-left languages.

### detectLocaleFromBrowser

If set to `true`, tries to detect the preferred language of the user from the Browser.
Otherwise, defaults to the language set for `locale`.

### storeLocale

If set to `true` (default), stores the locale selected by the user in the storage of the browser.
If set to `false`, doesn't store the locale across browser sessions.

Depending on the browser settings, this may store in either:

- `localStorage`
- `sessionStorage`
- cookies

In some countries this may have implications with regards to GDPR etc.
If you want to avoid this, disable this setting.

## Mapping

All the mapping-related options are passed through to [ol-stac](https://ol-stac.moregeo.it/).
More information on these configuration options may be found in the [ol-stac documentation](https://ol-stac.moregeo.it/en/latest/apidoc/module-ol_layer_STAC-STACLayer.html).

### areaSearchIndexUrl

The gazetteer the map's place search reads, as the URL of its index manifest.

The search box sits on the map of a collection or an item that holds a data preview.
A reader types a place name, picks it from the list, and the map moves there.
They are then offered two things: filter the table to the boundary, or reshape it first.
Neither happens on its own, and plain navigation is untouched.

The index is not an API and needs no key.
It is a published parquet table read over ranged requests, so only the rows a search matches are ever fetched.
Nothing is read from it until the reader types a search: a page nobody searches on makes no request to the gazetteer at all.

The default is the [Overture](https://overturemaps.org/) division names mirror:

```js
areaSearchIndexUrl: "https://data.source.coop/portolan-mirrors/cn-gazetteer-overture/names/index.json",
```

It holds 5.6 million names over five levels, from countries down to localities, so a reader searching for a city finds one.
Its data is ODbL, which is share-alike, and the search states that attribution under an information button on the map.

The alternative is the geoBoundaries CGAZ names index, which is CC-BY:

```js
areaSearchIndexUrl: "https://data.source.coop/portolan-mirrors/geoboundaries-catalog/names/index.json",
```

It holds 52,000 administrative units and no settlements, so a search for a city finds the district that contains it.

Set the option to `null` to take the search box away.
The map, the drawing tools and the shape editor are unaffected.

Filtering by an area selects the rows that *meet* it, not only the rows wholly inside it.
A river that reaches into a region is a row of that region.

A hand-drawn area of one ring that crosses the antimeridian is filtered as the two halves of its bounding box.
Both the generated SQL and the in-browser filter degrade it that way.
The rows it selects follow those two halves, not the drawn outline.
A boundary from the place search is unaffected, because its parts already lie each side of the line.

### buildTileUrlTemplate

This can be used to enable the usage of a tile server.
It allows rendering imagery such as (cloud-optimized) GeoTiffs through a tile server instead of doing the visualization on the client-side.

If the option `useTileLayerAsFallback` is set to `true`, the tile server is only used as a fallback.

`buildTileUrlTemplate` is disabled by default (i.e. set to `null`) since v4.0.0.

You can enable this option by providing a function with a single parameter that returns a tile server template url.
The given function can optionally be async (i.e. return a Promise).
The parameter passed into the function is an [Asset object](https://stac-js.moregeo.it/latest/#asset) as defined in stac-js.

**Example**:

```js
buildTileUrlTemplate: (asset) => "https://tiles.rdnt.io/tiles/{z}/{x}/{y}@2x?url=" + encodeURIComponent(asset.getAbsoluteUrl()),
```

The function can also return `null` to not pass the given asset to the tile server,
e.g. to filter by media type or protocol based on the given Asset object.
In this case client-side rendering is used if supported, or no visualization will be provided.
For async functions (i.e. functions that return a Promise) the "Show on map" button
may appear with a slight delay, once the Promise has been resolved.

> [!NOTE]  
> The function is called for every asset that is shown in the user interface, not only for the assets
> that are actually shown on the map. Avoid heavy work such as network requests in the function,
> otherwise pages with many assets may render slowly.

**Example**:

```js
buildTileUrlTemplate: (asset) => {
  if (!asset.isCOG || !asset.getAbsoluteUrl().startsWith("https://")) {
    return null;
  }
  return "https://tiles.rdnt.io/tiles/{z}/{x}/{y}@2x?url=" + encodeURIComponent(asset.getAbsoluteUrl());
},
```

Please note that this option can only be provided through a config file and is not available via CLI/ENV.

### useTileLayerAsFallback

Depending on this option, either client-side or server-side rendering of imagery such as (cloud-optimized) GeoTiffs can be enabled/disabled.

If `buildTileUrlTemplate` is given, server-side rendering of GeoTiffs is enabled.
If server-side rendering should only be used as a fallback for client-side rendering, enable the boolean `useTileLayerAsFallback` option.

To clarify the behavior, please have a look at the following table:

| `useTileLayerAsFallback` | `buildTileUrlTemplate` | primary imagery renderer | fallback  imagery renderer |
| ----- | ---------------------- | ----------- | ----------- |
| true  | function | client-side | tile-server |
| false | function | tile-server | none        |
| true  | null     | client-side | none        |
| false | null     | none        | none        |

<!-- vale Portolan-Mechanics.Headings = NO -->
### tileServerUrl
<!-- vale Portolan-Mechanics.Headings = YES -->

The base URL of a central Portolan tile server. Portolan Browser renders a
PMTiles collection through this server instead of reading the archive in the
browser.

The default is `"https://tiles.portolan-sdi.org"`. Set it to `null` to switch
the feature off. The map then reads every PMTiles archive directly, which is
the behavior of version 0.2.0 and earlier.

The server serves vector tiles from PMTiles archives, and it renders raster
tiles for COGs, COG mosaics and Zarr stores. Where it renders an asset, the map
draws those tiles instead of decoding the file in the browser. The server reads
the file once and serves a cached picture of it, so the map would otherwise
draw the same dataset twice. A COG, a Zarr store or a GeoParquet file the
server does not render still draws in the browser, as it always has.

A mosaic is the exception to that replacement. It renders a whole collection,
and the index keys it by the collection's item mirror instead of by one asset.
It draws beside the collection's own overview rather than in place of it.

The browser reads that mirror from the role `collection-mirror` first, and then
from the keys `geoparquet-items`, `items` and `quads` or the role `stac-items`.
The server resolves it the same way. Real catalogs do key their mirror correctly
while they role it wrongly.

The browser resolves a collection's source URL to a tileset through the
server's href index. It reads one shard of that index, at
`/lookup/{prefix}.json`. The prefix is the first 2 hex characters of the
SHA-256 digest of the source URL. A shard is small, so this costs much less
than the whole index. The browser reads the whole `/lookup.json` document
instead where it cannot compute the prefix. A page served over plain HTTP is
such a case, because the Web Crypto digest needs a secure context.

The same shard contains the vector index under `by_href` and the raster index
under `by_raster_href`. A shard without a raster index is a server without the
raster branch. The browser takes that as the answer, because the whole document
lacks the raster index for the same reason.

The server serves the catalogs in the Portolan registry. A collection that the
server does not serve falls back to the archive. See
[tileServerFallbackToPmtiles](#tileserverfallbacktopmtiles).

The browser does not use this server for a collection that declares its own
TileJSON asset, or an asset with a `{z}/{x}/{y}` tile template. A publisher's
own tile endpoint wins.

**Example**, to use a tile server of your own:

```js
tileServerUrl: "https://tiles.example.com",
```

The server must serve the same routes as `tiles.portolan-sdi.org`:
`/lookup.json` with a `by_href` map, `/lookup/{prefix}.json` with a `by_href`
map for one shard, and `/vector/{tileset}/tilejson.json`. A server without
the shard route still works, because the browser then reads `/lookup.json`.

To serve raster tiles it must also include a `by_raster_href` map in those same
documents, and serve `/raster/{tileset}/{preset}/tilejson.json` for every
preset the map names. Each record of that map is
`{ "id": ..., "kind": "cog" | "cog-mosaic" | "zarr", "presets": [...] }`. The
TileJSON must state the tile templates and the zoom range. It must also give a
`portolan:source` with the URL of the source it renders. The browser refuses a
raster tileset whose TileJSON omits that field, or reports another URL in it,
and it draws the publisher's file in the browser instead. A server that serves
no raster tiles needs none of this.

<!-- vale Portolan-Mechanics.Headings = NO -->
### tileServerFallbackToPmtiles
<!-- vale Portolan-Mechanics.Headings = YES -->

Whether the map reads a PMTiles archive directly when the tile server does not
serve it. The default is `true`.

The map falls back in these cases:

- The server's lookup has no entry for the archive URL.
- The lookup or the TileJSON does not load.
- The TileJSON declares no vector layers, which a raster tileset does.
- The TileJSON reports a different source archive than the asset.
- The server resolves the archive but then fails to serve its tiles.

The last case needs a reload of the layer. The browser commits to the server
before it requests a tile, so only a tile request shows this fault. The
browser then rebuilds the layer from the archive and applies the style again.

The browser records that archive for the rest of the page's life. It sends
every later view of the archive to the archive itself, and it does not try the
server again. A page reload clears the record. The browser applies the record
to the archive URL, so a second collection that uses the same archive also
reads the archive directly. This trades a slower path for a predictable one,
because a server that fails one tile often fails the next.

With this option set to `false` the browser reports a notice for the failure.
It does not read the archive.

Set this to `false` to render only what the tile server serves. The map then
reports a notice for a collection that the server does not serve, and draws
nothing for it. This suits a deployment that must not read from publishers' origins.

This option is about PMTiles archives only. A raster tileset needs no such
option, because the browser reads the raster TileJSON before it ranks the
assets. An asset that the server does not render all the way to tiles draws in
the browser, whatever this option is set to.

This option has no effect when [tileServerUrl](#tileserverurl) is `null`.

### displayPreview

> Portolan Browser uses a MapLibre map instead of OpenLayers. This option has no effect in Portolan Browser.

If set to `true` (default), displays preview images that a browser can display (e.g. PNG, JPEG) on the map as default visualization, i.e. from assets with any of the roles `thumbnail`, `overview`, or a link with relation type `preview`.
The previews are often not covering the full extents and as such may be placed incorrectly on the map.

If both `displayPreview` and `displayOverview` (see below) are enabled, STAC Browser prefers the overviews (COGs) over the previews (PNG, JPEG, ...).

### displayOverview

> Portolan Browser uses a MapLibre map instead of OpenLayers. This option has no effect in Portolan Browser.

If set to `true` (default), allows to display COGs and, if `displayGeoTiffByDefault` is enabled, GeoTiffs on the map as default visualization, usually from an asset with role `overview` or `visual`.

### `displayPreviewsForChildren`

> Portolan Browser uses a MapLibre map instead of OpenLayers. This option has no effect in Portolan Browser.

Similar to `displayPreview` (see above), but applies only to maps that show multiple STAC entities, such as lists of items for a Collection or Search. Defaults to `true`.

### displayOverviewsForChildren

> Portolan Browser uses a MapLibre map instead of OpenLayers. This option has no effect in Portolan Browser.

Similar to `displayOverview` (see above), but defaults to `false`.
Applies only to maps that show multiple STAC entitieies, i.e. lists of items for a Collection or Search.
Displaying a large number of COGs or Zarrs at the same time on a map, can be slow.
Thus, this is disabled by default.

### displayGeoTiffByDefault

> Portolan Browser uses a MapLibre map instead of OpenLayers. This option has no effect in Portolan Browser.

If set to `true`, the map also shows non-cloud-optimized GeoTiff files by default. Otherwise (`false`, default), it only shows COGs and you can only enforce showing GeoTiffs to be loaded with the "Show on map" button but they are never loaded automatically.
Loading non-cloud-optimized GeoTiffs only works reliably for smaller files (< 1MB) with a certain structure. It may also work for larger files, but it depends a lot on the underlying client hardware and software.

Related OpenLayers issue: [openlayers#16961](https://github.com/openlayers/openlayers/issues/16961)

### `maxDisplayPixels`

> Portolan Browser uses a MapLibre map instead of OpenLayers. This option has no effect in Portolan Browser.

Corresponds to the ol-stac parameter `maxDisplayPixels`.

The maximum number of pixels the coarsest resolution level of a GeoTIFF or Zarr asset may have to be displayed on the map, as displaying the full extent of an asset loads every tile of that level. Files without (sufficient) overviews, such as GeoTIFFs that are not cloud-optimized or single-resolution Zarr stores, can easily exceed this limit.

Larger assets are not shown on the map automatically. When such an asset is selected through the "Show on map" button, STAC Browser asks for confirmation before displaying it.

If set to `null` (default), the ol-stac default (16 megapixels) applies. Set to a higher number to allow larger assets, or to `Infinity` to display assets of any size without confirmation.

<!-- vale Portolan-Mechanics.Headings = NO -->
### queryTargetRows
<!-- vale Portolan-Mechanics.Headings = YES -->

The number of matching rows one query run brings back from a Parquet or GeoParquet file, or from an Iceberg table (`5000` by default).

A query run produces one working set. The table scrolls and sorts over that set, and the map draws the same rows.
This is a target and not a cap.
The read stops once it holds this many rows, and it finishes the row group it is in, because the bytes of that group are already paid for.
A reader who wants more rows asks for a larger copy in the update dialog.

Must be a positive whole number. Any other value falls back to the default.

<!-- vale Portolan-Mechanics.Headings = NO -->
### maxQueryRows
<!-- vale Portolan-Mechanics.Headings = YES -->

The ceiling on one working set, whatever the reader asked for (`100000` by default).

Past this the browser stores more rows than it can sort and draw.
The read stops there even in the middle of a row group.
A working copy the reader asked for anyway is bounded by [workingCopyMaxRows](#workingcopymaxrows) instead, which is the larger of the two.

Must be a positive whole number. Any other value falls back to the default.

<!-- vale Portolan-Mechanics.Headings = NO -->
### maxTableRows
<!-- vale Portolan-Mechanics.Headings = YES -->

The older spelling of [queryTargetRows](#querytargetrows), kept for deployments that set it (`null` by default).

> Portolan Browser accepts this option and nothing reads it. A deployment that sets it sees no change in behaviour.

The table shows the rows of the working copy the reader holds, and no separate row cap applies to it.
Set [queryTargetRows](#querytargetrows) for the rows a query run brings back, and [workingCopyMaxRows](#workingcopymaxrows) for the rail on a copy.

<!-- vale Portolan-Mechanics.Headings = NO -->
### maxGeometryBytes
<!-- vale Portolan-Mechanics.Headings = YES -->

The decoded geometry one working set may hold, in bytes (`134217728`, which is 128 MB, by default).

A row count alone bounds a working set poorly.
100,000 points are a few megabytes, and 10,000 coastline polygons are hundreds.
So a query run also charges the geometry column's own uncompressed size, which the Parquet footer states per row group, and it stops before the row group that would cross this budget.
The set is then short of the result, exactly as it is at [maxQueryRows](#maxqueryrows).
The preview says so, and it offers no way to grow the set, because the rows a larger read would add are the rows the budget refused.
The first row group always completes, whatever it costs.
The table then shows rows for the data the reader can see.

The default is 128 MB because the browser stores that geometry about three times over.
The decoded column is the first copy.
The GeoJSON that the map builds from the column is the second.
MapLibre then indexes that GeoJSON into tiles.
GeoJSON arrays of JavaScript numbers cost several times the packed bytes they come from, so 128 MB of column is already close to a gigabyte of live heap.
The browser stops a desktop tab that uses much more memory than that.
Points and small polygons stay far under the budget.
The budget stops only the reads that would freeze the tab.

An Iceberg table states no per-row geometry size before a read, so there the figure is measured from the geometry the map received.
The budget then limits growth only, and the first read completes at any cost.

Must be a positive whole number. Any other value falls back to the default.

<!-- vale Portolan-Mechanics.Headings = NO -->
### workingCopyBytes
<!-- vale Portolan-Mechanics.Headings = YES -->

The decoded size of a default working copy, in bytes (`52428800`, which is 50 MB, by default).

A working copy is the set of rows the browser keeps in memory.
The fetch of a copy is the only network action the preview takes.
Every filter, sort and count after that runs over those rows.
The result appears inside a keystroke.

The budget counts every column the copy fetches, the geometry column and the attribute columns alike.
The Parquet footer states the uncompressed size of each column for each row group.
The read prices the fetch from those figures before it decodes anything.
A budget on the geometry column alone priced a table of points far too low, because geometry is the smallest column in such a table.

A collection that fits this budget comes down whole, and the preview then calls the copy the entire dataset.
Past the budget the copy covers one area.
The map draws the boundary of that area, and the control states the row count.
Where the row-group statistics state no area, the copy is the first rows of the collection.
The label then states both figures, as in "sample of the first 350,990 rows (48 MB)".

The copy a reader opens a collection with does not spend this whole budget.
Its size comes from the transfer rate the browser has measured on this reader's connection.
The aim is a copy that arrives in about eight seconds.
The page is then useful at once.
The reader presses "Get more" for the next rows, or defines a larger copy in the update dialog.
A collection that fits the budget whole is untouched by this, because the whole of it is already the answer.

The estimate in the update dialog is coarse on a file of few row groups.
A read prunes by row group.
The estimate counts every row of every group the area touches.
The Czech place-name table states 438,738 rows in five row groups.
The dialog estimated 352,256 rows for an area whose read returned 113,188.

The read copies every vertex of a feature whose bounding box touches the area.
One member of a MultiPoint feature can then draw outside the boundary the map shows.
The row belongs in the copy because part of it falls inside the area, and the read keeps every part of a row it took.

An Iceberg table bounds its copy by the same budget, with two differences.
The read measures the size as it decodes, because an Iceberg table states no decoded size anywhere.
The estimate is an upper bound, because a snapshot summary counts the whole table and says nothing about where its rows are.
The update dialog says "at most" for such a figure rather than "about".
An Iceberg table over the budget also opens on a labelled sample rather than on a suggested area, because no Iceberg statistic states a location.

Must be a positive whole number. Any other value falls back to the default.

<!-- vale Portolan-Mechanics.Headings = NO -->
### workingCopyMaxBytes
<!-- vale Portolan-Mechanics.Headings = YES -->

The decoded size of a working copy when the reader asks for the whole definition anyway (`268435456`, which is 256 MB, by default).

This budget counts the same columns [workingCopyBytes](#workingcopybytes) counts.

The update dialog offers this choice for a definition over [workingCopyBytes](#workingcopybytes).
Past this ceiling the dialog offers the first rows only.

The dialog also watches the compressed bytes a read would move over the network.
That figure is an honest upper bound.
The dialog states waits in seconds, minutes or hours.
A definition with no area cannot prune the scan by location.
When such a scan tops 150 MB of transfer, the dialog withholds "Get everything anyway".
It asks for an area or a narrower filter instead.

Must be a positive whole number. Any other value falls back to the default.

<!-- vale Portolan-Mechanics.Headings = NO -->
### workingCopyMaxRows
<!-- vale Portolan-Mechanics.Headings = YES -->

The row ceiling on one working copy (`500000` by default).

Bytes decide what a copy covers, and this number is a safety rail for the table and the sort.
Most collections never meet it.
A filter over 500,000 rows takes about 16 ms and a sort over them takes about 234 ms.
At this count the preview still updates inside a keystroke.

Must be a positive whole number. Any other value falls back to the default.

<!-- vale Portolan-Mechanics.Headings = NO -->
### maxMapFeatures
<!-- vale Portolan-Mechanics.Headings = YES -->

The maximum number of features the map draws from a GeoParquet file or an Iceberg table that has no tiled asset and that no query narrows (`10000` by default).

Above this count the map shows a notice instead of the features, because the download and the decode both happen on the main thread. The browser also refuses a file over 50 MB, whatever its row count.

This option does not bound a query result. One fetch makes one working copy, the table and the map both show that whole copy, and [maxGeometryBytes](#maxgeometrybytes) is what bounds it.

Must be a positive whole number. Any other value falls back to the default.

### crs

An object of coordinate reference systems that the system needs to know.
The key is the code for the CRS, the value is the CRS definition as OGC WKT string (WKT2 is not supported).
`EPSG:3857` (Web Mercator) and `EPSG:4326` (WGS 84) don't need to be registered, they are included by default.

This is primarily useful for CRS that are used for the basemaps (see `basemaps.config.js`).
All CRS not listed here will be requested from an external service over HTTP, which is slower.

Example for EPSG:2056:

```js
{
  'EPSG:2056': 'PROJCS["CH1903+ / LV95",GEOGCS["CH1903+",DATUM["CH1903+",SPHEROID["Bessel 1841",6377397.155,299.1528128,AUTHORITY["EPSG","7004"]],AUTHORITY["EPSG","6150"]],PRIMEM["Greenwich",0,AUTHORITY["EPSG","8901"]],UNIT["degree",0.0174532925199433,AUTHORITY["EPSG","9122"]],AUTHORITY["EPSG","4150"]],PROJECTION["Hotine_Oblique_Mercator_Azimuth_Center"],PARAMETER["latitude_of_center",46.9524055555556],PARAMETER["longitude_of_center",7.43958333333333],PARAMETER["azimuth",90],PARAMETER["rectified_grid_angle",90],PARAMETER["scale_factor",1],PARAMETER["false_easting",2600000],PARAMETER["false_northing",1200000],UNIT["metre",1,AUTHORITY["EPSG","9001"]],AXIS["Easting",EAST],AXIS["Northing",NORTH],AUTHORITY["EPSG","2056"]]'
}
```

### getMapSourceOptions

> Portolan Browser uses a MapLibre map instead of OpenLayers. This option has no effect in Portolan Browser.

Corresponds to the ol-stac parameter `getSourceOptions`:

> Optional function that can be used to configure the underlying sources. The function can do any additional work and return the completed options or a promise for the same. The function will be called with the current source options and the STAC Asset or Link.

STAC Browser applies the configured query parameters (incl. query-based credentials from
[`authConfig`](#authconfig)) to the URLs through the ol-stac option `getRequestUrl`, which runs
before the function provided here, so the options already contain the final URLs. Header-based
credentials are attached separately through the ol-stac option `getRequestHeaders`.
This function does not need to handle them.

The function that can be provided for getMapSourceOptions has the following signature:

```js
async getSourceOptions(type, options) => options
```

For example, the following code would set the `jsonp` option for the OpenLayers TileJSON layer:

```js
getSourceOptions: async (type, options) => {
  if (type.name === 'TileJSON') {
    options.jsonp = true;
  }
  return options;
}
```

### `getStacLayerOptions`

> Portolan Browser uses a MapLibre map instead of OpenLayers. This option has no effect in Portolan Browser.

A function that can customize the options of the individual OpenLayers layers that
[ol-stac](https://ol-stac.moregeo.it/) creates for the assets and links of a STAC object.
It is passed through to the [`getLayerOptions` option of the ol-stac `STACLayer`](https://ol-stac.moregeo.it/en/latest/apidoc/module-ol_layer_STAC-STACLayer.html)
and is called right before each individual layer is created:

```js
getStacLayerOptions(type, options, reference) => options | Promise<options>
```

- `type` is the [layer type](https://ol-stac.moregeo.it/en/latest/apidoc/module-ol_layer_type.html)
  that is going to be created (compare with `String(type)`, such as `'WebGLTile'` for GeoTIFF and GeoZarr layers).
- `options` are the assembled layer options.
- `reference` is the STAC Asset or Link the layer is created for.

The function can be asynchronous to load a style definition that the STAC metadata references.
This only delays the creation of the individual layer.

Use this function to customize the map rendering per asset or link.
One use is a raster [style](https://openlayers.org/en/latest/apidoc/module-ol_layer_WebGLTile.html#~Style)
that rescales single-band data, which otherwise renders without contrast.

The following code applies a grayscale style to all GeoZarr/GeoTIFF layers
of a specific collection:

```js
getStacLayerOptions: (type, options, reference) => {
  if (String(type) === 'WebGLTile' && reference.getContext()?.collection === 'my-datacubes') {
    options.style = {
      color: ['array', ['/', ['band', 1], 4000], ['/', ['band', 1], 4000], ['/', ['band', 1], 4000], 1]
    };
  }
  return options;
}
```

## Downloads

The browser can write a collection's vector data to other formats in the page itself.
No server converts anything.
The reader's own browser range-reads the published GeoParquet and writes GeoJSON, GeoPackage, FlatGeobuf, Shapefile, CSV or Esri JSON from it.

A collection whose geometry is not in lon/lat is read a different way.
A streamed conversion never reprojects, and no writer here can say which coordinate system a file is in.
Each one states WGS84 instead.
The GeoParquet writer states it by leaving the coordinate system out, which the GeoParquet specification reads as WGS84.
So a streamed conversion would carry the source's eastings and northings under a label that says degrees.
The browser therefore reads such a file into memory first, reprojecting every shape as it decodes it.
It transforms with the PROJJSON beside the geometry column in the file's own footer.
The download is written from those rows, so every format is on offer.
The dialog names the coordinate system the rows came out of.
A file too large to hold whole, or a coordinate system proj4 cannot construct, is still refused.
The dialog then says which of the two it is, in one sentence rather than one per writer.
The plain Download button still hands over the published file as it is.

A projected source therefore passes two size gates rather than one.
The thresholds below decide whether converted formats are offered at all, and the working-copy budget decides whether the whole file fits in memory for the reprojecting read.

These options bound that work.
Their defaults come from a benchmark run over nineteen live registry datasets (December 2026, `tests/smoke/export.smoke.js`).
The run measured streamed lon/lat sources, and the reprojecting read is the working copy's own, measured with it.
Geometry bytes a row, and not the row count, is what decides whether a conversion finishes in a browser tab.
A collection of 343 country outlines at 2.2 MB a row costs far more than 7 million points.
The registry's RESOLVE ecoregions prove it: 175 MB for 847 rows, 206 KB of boundary a row.

### downloadFormats

Whether to offer the other formats at all (`true` by default).

Set it to `false` to leave only the plain download of the published file.
The reader then gets the bytes as the catalog publishes them and nothing else.
This covers both entry points: the format buttons in the Files panel, and the table's own download of the rows it holds.

<!-- vale Portolan-Mechanics.Headings = NO -->
### downloadSmallBytes
<!-- vale Portolan-Mechanics.Headings = YES -->

The `file:size` at or under which a parquet file counts as small (`83886080`, 80 MiB, by default).

A small file gets the formats as a prominent offer beside its Download button.
A larger one gets a single "Other formats" link, which explains that GeoParquet is the whole dataset and that a conversion is for a part of it.

The default is calibrated so the prominent offer stays snappy.
At 76 MB (us-ntad rail-lines, 303 thousand lines) the slowest offered format measured 8.6 seconds whole.
Just past the threshold both 96 MB cases measured over it: Vermont parcels at 13 seconds and gridfinder's 3.7 million tiny lines at 20 seconds for GeoJSON.
Those two carry the same bytes and a 12-fold row difference, so bytes cannot split them; the line sits under both.

A file that declares no `file:size` counts as large.
Most published collections carry `file:size` but not `geoparquet:geometry_type`, so this is the threshold that decides almost every case.

Must be a positive whole number. Any other value falls back to the default.

<!-- vale Portolan-Mechanics.Headings = NO -->
### downloadSmallPolygonBytes
<!-- vale Portolan-Mechanics.Headings = YES -->

The same threshold for a file whose declared geometry is polygons (`50331648`, 48 MiB, by default).

A polygon file of a given size holds far more vertices to decode and rewrite than a point file of that size.
The threshold is therefore lower.
In the calibration run, 42 MB of wildfire perimeters converted in 3.4 seconds at worst, while 92 MB of cadastral parcels took 13; the default sits between the two.

It applies only when the collection or the asset declares `geoparquet:geometry_type` and that value names a polygon type.
Without that field [downloadSmallBytes](#downloadsmallbytes) applies.

Must be a positive whole number. Any other value falls back to the default.

<!-- vale Portolan-Mechanics.Headings = NO -->
### downloadMaxOutputBytes
<!-- vale Portolan-Mechanics.Headings = YES -->

The largest file a download may write (`4294967296`, 4 GiB, by default).

Past this size the dialog stops and asks before it goes on.
A reader who means it can still say "Download anyway".
The refusal is cheap: in the calibration run, blocking a 6 GB GeoJSON of 7 million points cost three requests and under half a megabyte of metadata.
Streamed subset writes measured around 6 MB of output a second, so 4 GiB marks roughly where a download becomes a project rather than a click.

The reader's browser applies a tighter limit of its own for a buffering format, from the memory that format holds per byte it writes.
This option is the deployment's own ceiling over that.

Must be a positive whole number. Any other value falls back to the default.

<!-- vale Portolan-Mechanics.Headings = NO -->
### downloadBlobMaxBytes
<!-- vale Portolan-Mechanics.Headings = YES -->

The cap on a download in a browser that cannot write straight to disk (`268435456`, 256 MiB, by default).

Chrome and Edge open a save dialog and the file is written into it as it is read.
Firefox and Safari have no such dialog, so the whole file is held in memory until it is finished.
This is the cap on that, and the dialog says it before the reader starts rather than refusing part way through.
It stays at the browsers' own practical blob ceiling: in the calibration run a 232 MB in-memory output already peaked past a gigabyte of heap, counting the decode buffers beside it.

Must be a positive whole number. Any other value falls back to the default.

## User Interface

### enforcedColorMode

STAC Browser supports light and dark modes since v5.0.0.
By default, this value is set to `auto`, which detects the user preference based on the system settings.
This config option allows to enforce a specific color mode, either `light` (default before v5.0.0) or `dark`.

### cardViewMode

The default view mode for lists of catalogs, collections and items. Either `"list"` or `"cards"` (default).

The panel of a catalog page always lists its children as compact rows, and the panel lists items as a list. The option applies to the other lists, such as search results and favorites.

### `showFavorites`

Enables the favorites functionality if set to `true` (default).
Users can mark any STAC entity as a favorite and revisit it
on a separate page, which is available through the More menu in the bar.
The star button in the bar adds or removes the open page.
The favorites are only stored locally in the web browser of the user,
they are not synchronized across devices or browsers.
Users can export the favorites to a file and import them elsewhere.
Set this option to `false` to disable the functionality.

### showKeywordsInItemCards

Enables keywords in the lists of items if set to `true`. Defaults to `false`.

### showKeywordsInCatalogCards

Enables keywords in the lists of catalogs/collections if set to `true`. Defaults to `false`.

### defaultThumbnailSize

The default size \[Height, Width\] for thumbnails which is reserved in card and list views so that the items don't jump when loading the images.
This can be overridden per thumbnail by declaring the [`proj:shape`](https://github.com/stac-extensions/projection/#item-properties-or-asset-fields) on the asset or link.

## Metadata Retrieval

### searchResultsPerPage

The number of items requested and shown per page by default for search results, i.e. global item search and collection search.
If set to `null`, the server's default will be used.

This applies to the following requests:

- `GET /search`
- `GET /collections` (in Collection Search only - see `collectionsPerPage` for other cases)

### itemsPerPage

The number of items requested and shown per page by default for item lists, except for item search.
If set to `null`, the server's default will be used.

This applies to the following requests:

- `GET /collection/{collectionId}/items`

### collectionsPerPage

The number of collections requested and shown per page by default for collection lists, except for collection search.
If set to `null`, the server's default will be used.

This applies to the following requests:

- `GET /collections` (for collection lists while browsing the API/catalog - see `searchResultsPerPage` for collection search)

### maxEntriesPerPage

The maximum number of items per page that a user can request through the `limit` query parameter (`1000` by default).

### defaultCollectionSort

The default sorting for lists of catalogs/collections.

This value must conform to the textual representation of `sortby` in STAC APIs.

So if your property for sorting is "title" you have to use:

- `"title"`: ascending sort (default)
- `"-title"`: descending sort
- `null`: sorted as in the source

Doesn't apply when the catalog is static and not all information is loaded yet.

### defaultItemSort

The default sorting for lists of items.

This value must conform to the textual representation of `sortby` in STAC APIs.

So if your property for sorting is "datetime" you have to use:

- `"properties.datetime"`: ascending sort
- `"-properties.datetime"`: descending sort

So if your property for sorting is "id" you have to use:

- `"id"`: ascending sort
- `"-id"`: descending sort

Alternatively, you can use `null` to keep it sorted as in the source (default).

Doesn't apply when the catalog is static and not all information is loaded yet.

## Assets

### preferredAssets

Allows you to configure how asset alternatives should be displayed by default when a STAC Asset within an Item or Collection has multiple alternatives.

The following options are supported:

- `false`: The main asset is shown first, alternates are displayed as additional tabs.
- `true` (default): HTTP(S) assets are preferred. If the main asset uses HTTP(S), it's selected by default. Otherwise, the first HTTP(S) alternative is selected.
- `"assetKeyName"` (string): Specifies the key of the preferred asset to display by default. The value `"s3"` pre-selects the asset with key `s3` if it exists as an alternative.

This is useful when you want to automatically display a specific asset variant (such as the HTTPS version accessible directly through the browser) instead of the main asset.

Whichever variant the page shows, the browser reads an asset from a URL it can fetch. The shown asset's href can use a scheme the browser cannot fetch, such as `s3://`. The browser then uses the HTTPS alternate of that asset. The map draws that URL. The download button loads it. The page still displays the href the catalog states. The copy button still copies that href. An asset with no HTTP or HTTPS href and no HTTPS alternate stays off the map.

### showThumbnailsAsAssets

Defines whether thumbnails are shown in the lists of assets (`true`) or not (`false`, default).

## Transactions

These options configure how the management of STAC entities should work in STAC Browser.
There are two ways to manage STAC entities:

- **Internal**: The management user interface built into STAC Browser,
  which uses the STAC API transaction extensions and is only offered if the API
  advertises the corresponding conformance classes.
- **External**: A web-based management user interface provided by the server through links with the
  relation types `create-form` and `edit-form` (see [RFC 6861](https://www.rfc-editor.org/rfc/rfc6861.html))
  on the current catalog, collection or item.
  The first link per relation type that has no media type or a HTML media type (`text/html`) is used.
  The links are shown in the "Manage" menu, open in a new tab, and use the link `title` as the label.
  STAC Browser does no permission handling for external links; the target server is expected to handle
  authentication and permissions itself.

### transactions

Defines which management capabilities are offered in STAC Browser:

- `auto` (default): Prefer external links per action if present, i.e. a `create-form` link replaces the
  internal "Add Collection" / "Add Item" actions and an `edit-form` link replaces the internal "Edit" action.
  Otherwise, fall back to the internal user interface if supported by the API.
  The internal "Delete" action is offered independently as there's no external counterpart.
- `external`: Only offer the external links, if present.
- `internal`: Only offer the internal user interface, if supported by the API.
- `off`: Disable all management capabilities.

### transactionsRequireLogin

This option only affects the internal management user interface.

By default (option set to `true`), management capabilities will not be shown to unauthenticated users.
You can disable this check by setting this option to `false` and allow anyone to make transactional requests.

Disabling this is usually only reasonable for testing purposes or internal STAC APIs.
This only works in STAC Browser if the server is also configured this way.

### transactionsRequirePreflight

This option only affects the internal management user interface.

By default (option set to `true`), STAC Browser will check whether a user has permissions to make transactional requests through an `OPTIONS` HTTP request to the same resource that it checks the permissions for.
STAC Browser reads the permitted methods from the `Allow` response header.
See [ogcapi-features issue 1005](https://github.com/opengeospatial/ogcapi-features/issues/1005) for details.
You can disable this check by setting this option to `false` and allow any authenticated user to make transactional requests.

For APIs served from a different origin, the server must also expose the `Allow` header to the browser via CORS (it must send `Access-Control-Expose-Headers: Allow`), otherwise the browser hides it from STAC Browser and no management actions will be offered.

Disabling this is usually only reasonable for testing purposes or internal STAC APIs.
This only works in STAC Browser if the server is also configured this way.

## Service Integration

### socialSharing

Lists the social sharing service for which buttons should be shown in the "Share" panel.

The following services are supported:

- `email` (Send via e-email)
- `bsky` (Bluesky)
- `mastodon` (Mastodon.social)
- `x` (X, formerly Twitter)
## Advanced

### preprocessSTAC

***experimental***

This allows to preprocess the STAC Items, Catalogs and Collections that are requested from the servers using a function.
The function receives two parameters:

- `stac` (object of type `STAC`)
- `state` (the vuex state)

Please note that this option can only be provided through a config file and is not available via CLI/ENV.

### requestHeaders

***experimental***

The headers given in this option are added to all requests that are sent to the selected STAC catalog or API.
This is affected by [`allowedDomains`](#alloweddomains).

Example: `{'Authorization': 'Bearer 134567984623223'}` adds a Bearer token to the HTTP headers.

### requestQueryParameters

***experimental***

The query parameters given in this option are added to all requests that are sent to the selected STAC catalog or API.
This is affected by [`allowedDomains`](#alloweddomains).

Example: `{'f': 'json'}` adds a `f` query parameter to the HTTP URL, which gives `https://example.com?f=json`.

#### Example: Update root catalog <!-- omit in toc -->

Some root catalogs in implementations don't have very useful titles, descriptions and are not a nice "intro" for new users.
Thus, it may make sense to change the root catalog to provide more useful information.
Of course, ideally you'd want to update the root catalog itself, but until then you can use this.

```js
preprocessSTAC: (stac, state, getters) => {
    if (getters.toBrowserPath(stac.getAbsoluteUrl()) === '/') {
        stac.title = state.catalogTitle;
        stac.description = 'This is a **much** more useful description for this catalog!';
    }
    return stac;
}
```

## Customization Through Root Catalog

A root catalog can carry some of these options itself, which keeps them consistent across every
deployment that reads it. Add a `stac_browser` field to the root catalog and set any of the following:

- `apiCatalogPriority`
- `cardViewMode`
- `crossOriginMedia`
- `defaultCollectionSort`
- `defaultItemSort`
- `defaultThumbnailSize`
- `displayGeoTiffByDefault`
- `preferredAssets`
- `showThumbnailsAsAssets`

Separately, an `extent` object placed **outside** the `stac_browser` field declares the bounding box and
temporal extent of the catalog or API, following the
[Extent Object](https://github.com/radiantearth/stac-spec/blob/master/collection-spec/collection-spec.md#extent-object)
in the Collection specification. Collection Search and Global Item Search use it to bound their bounding
box and temporal selections. Where the root catalog cannot be edited, [`preprocessSTAC`](#preprocessstac)
can add it at runtime.
