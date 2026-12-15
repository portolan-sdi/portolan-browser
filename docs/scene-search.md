# Scene search <!-- omit in toc -->

A collection of imagery contains pictures of overlapping ground, taken at
different times. The item table lists those items row by row. A reader who
wants one place, in one week, under a cloud limit must read the rows. Scene
search asks the mirror that question instead, and it puts the answer on the
map.

The toolbar of the item table shows a **Scenes** button beside **Query**. One
panel serves both modes. The query builder filters the rows of the item table.
The Scenes mode filters the pictures.

## Table of contents <!-- omit in toc -->

- [The gate](#the-gate)
- [The search and its answer](#the-search-and-its-answer)
- [Scene layers and a served mosaic](#scene-layers-and-a-served-mosaic)
- [Reads and caps](#reads-and-caps)
- [The @cngeo packages](#the-cngeo-packages)

## The gate

The **Scenes** button appears on a collection page under two conditions.

- The collection publishes a STAC-GeoParquet item mirror. The browser accepts
  the role `collection-mirror`, the keys `geoparquet-items`, `items` and
  `quads`, and the role `stac-items`. The mosaic draw uses the same rule, in
  `pickCollectionMirror`, so one mirror serves both.
- The collection declares imagery in `item_assets`. At least one of those
  assets must have a COG media type. The browser draws a scene by decoding
  that file. A collection that declares no `item_assets` appears in the item
  table as before, and the toolbar shows no **Scenes** button. NAIP's
  quarter-quads are such a collection.

An item page offers no scene search, and neither does a catalog page. The
search runs over the items of one collection.

## The search and its answer

A search takes three inputs. The area is the current viewport, and a checkbox
widens it to the whole collection. The time range starts from the collection's
temporal extent. The filters are the ones the mirror can answer, such as
`eo:cloud_cover`, `platform` and `constellation`.

The answer is a list of cards, newest first. A card shows the time of the
scene and its filter values. It also shows a thumbnail where the table has a
thumbnail column.

The gestures come from
[cng-map-widgets#23](https://github.com/cholmes/cng-map-widgets/pull/23). A
reader who knows the imagery-search widget finds the same gestures here.

| Gesture | Result |
| --- | --- |
| Click a card | The scene goes on the map, or comes off it. The icon shows a plus or a tick, and it carries the `aria-pressed` state. |
| Double-click a card | The map goes to the scene, and it adds no layer. |
| The zoom icon on a card | The map goes to the scene, without the double click. |
| Hover a card or a footprint | The scene is highlighted in both places. |
| Click a footprint | The map acts on the top result under the pointer, as that scene's card does, and the item page does not open. |
| "Add all" | Up to ten scenes go on the map, one after another, with progress. |
| "Zoom to" in the layer picker | The map goes to a layer that knows its own extent. A scene knows its extent. |

The browser draws a scene through the same deck.gl path as any other COG on
the map. A scene then gets the renders, the nodata values and the masks of
the collection. The layer picker lists each scene, and a reader switches one
off there.

Every scene on the map belongs to the panel. A reader who closes the panel, or
who switches to the query builder, gets a clean map.

A scene whose COG fails to open reports the failure on its own card and stays
switched off. One failure leaves the other scenes alone.

## Scene layers and a served mosaic

The tile service renders a mosaic for some collections. The map then shows the
pixels of every item already. A scene layer over those pixels can repeat what
a reader sees. The exception is a collection whose scenes overlap, because the
mosaic shows one scene per pixel.

`sceneLayersUseful` in `src/utils/sceneSearch.js` reads the answer and decides.

| Mosaic | Footprints of the answer | Behavior |
| --- | --- | --- |
| none | any | A click on a card draws the scene. |
| drawn | two results overlap by more than 0.2 of the smaller box | A click on a card draws the scene. The mosaic shows one look, and the reader asked for another look. |
| drawn | no overlap | The panel offers no add icon and no "Add all". A click on a card takes the map to the result, over the pixels the mosaic draws. A note says why. |

A collection that declares `mosaic:overlap` overrides the measurement.

The collections of `planet-disasterdata` show the first case. The service
renders their mosaic, and their strips overlap over one valley. The panel
offers the layers there. `gwl-fcs30d` reaches the same outcome by another
route. Its tiles of one year do not overlap. The collection repeats the
same grid for 23 years. One cell then appears in the answer once per
year.

## Reads and caps

The search reads the mirror over ranged requests. It prunes row groups by
their statistics, and it never downloads the whole file. The footprint tier of
a mosaic works differently, because it materializes every geometry.
`MAX_MIRROR_BYTES` caps that tier at 10 MB. The cap does not apply to the
search. A search over a 200 MB mirror reads only the row groups whose
statistics match its area and its time.

These caps are in `src/utils/sceneSearch.js`.

| Cap | Value | Reason |
| --- | --- | --- |
| `MAX_SCENE_RESULTS` | 200 | A list a reader can read. The panel reports a larger answer as truncated. |
| `MAX_SCENE_LAYERS` | 10 | Ten decoded COGs already take many workers and much memory. "Add all" stops there. |
| `MAX_SCENE_SCAN_ROWS` | 5000 | Rows read before the search stops and reports a partial answer. |
| `SCENE_SEARCH_TIMEOUT_MS` | 60 s | A slow mirror returns what it has. The panel does not hang. |

The panel shows a thumbnail only for an `http(s)` URL.

## The @cngeo packages

The search core is [`@cngeo/stac`](https://www.npmjs.com/package/@cngeo/stac),
through `imageryProfile`, `ImagerySearch` and `mosaicProfile`. The state model
is `createImagerySearchModel` from
[`@cngeo/maplibre`](https://www.npmjs.com/package/@cngeo/maplibre). The
browser writes the interface, the layer manager and the gestures. The panel
therefore lives in the toolbar of the item table, speaks through vue-i18n in
both locales, and draws a scene through the decode path of the browser.

Both packages load on demand, when a reader first opens the panel. A reader
who never opens it downloads neither.

`@cngeo/extract-core` reads parquet through hyparquet, and its default fetches
hyparquet from a CDN. `loadSceneSearchDeps` calls `setHyparquetModules` with
the copy of hyparquet the app already bundles. The panel then makes no
third-party request, and it reads parquet with the reader the rest of the app
uses.
