# Scene search <!-- omit in toc -->

A collection of imagery is a pile of pictures taken at different times over
overlapping ground. Reading its item table row by row answers "what is in the
collection"; it does not answer "show me this place, this week, with less
cloud". Scene search is the second question, asked on the collection page and
answered on the map.

It appears as a **Scenes** mode beside **Query** in the toolbar of the item
table. The two are one panel's worth of space and only one is open at a time:
the query builder filters rows of a table, scene search filters pictures.

## Table of contents <!-- omit in toc -->

- [When the panel appears](#when-the-panel-appears)
- [What the panel does](#what-the-panel-does)
- [Scenes and mosaics](#scenes-and-mosaics)
- [What it reads, and how much](#what-it-reads-and-how-much)
- [The @cngeo packages](#the-cngeo-packages)

## When the panel appears

The **Scenes** button is on a collection page when both of these hold.

- The collection publishes a **STAC-GeoParquet item mirror**: an asset roled
  `collection-mirror`, or keyed `geoparquet-items`, `items` or `quads`, or
  roled `stac-items`. This is the same rule the mosaic draw uses, in
  `pickCollectionMirror`, so a collection whose mosaic the browser draws can
  also be searched.
- The collection declares **per-item imagery** in `item_assets`: at least one
  asset whose media type is a COG. The scenes are drawn by decoding those
  files, so a collection that does not say its items carry them cannot be
  searched for them. A collection of imagery that declares no `item_assets` —
  NAIP's quarter-quads, for one — is readable in the item table but not here.

Neither the item page nor a catalog page offers the mode: the search is over a
collection's items, and an item is one of them.

## What the panel does

A search takes the current **viewport** as its area (a checkbox widens it to
the whole collection), a **time range** seeded from the collection's temporal
extent, and whichever **filters the mirror can answer** — cloud cover where the
table has `eo:cloud_cover`, platform and constellation where it has them. The
answer is a list of cards, newest first, each with the scene's time, its
filters' values, and a thumbnail where the table carries one.

The interaction follows
[cng-map-widgets#23](https://github.com/cholmes/cng-map-widgets/pull/23), so a
reader who has used the imagery-search widget finds the same gestures here.

| Gesture | What happens |
| --- | --- |
| Click a card | Adds the scene to the map, or takes it off again. The icon is a plus or a tick, and carries `aria-pressed`. |
| Double-click a card | Takes the map to the scene. Adds nothing. |
| The zoom icon on a card | The same, without the double click. |
| Hover a card or a footprint | Highlights the scene in both places. |
| Click a footprint on the map | Does what that scene's card does, for the **top** result under the pointer. The item page does not open from under it. |
| "Add all" | Adds the answer, up to ten scenes, one at a time, reporting progress. |
| "Zoom to" in the layer picker | Takes the map to a layer that knows its own extent — a scene does. |

Scene layers are drawn by the same deck.gl path as any other COG on the map, so
they carry the collection's renders, nodata and masks, and they appear in the
layer picker where they can be switched off one at a time. They are the panel's
for as long as it is open: closing the panel, or switching to the query
builder, takes them off the map.

A scene whose COG cannot be opened says so on its own card and stays switched
off. One failure does not stop the others.

## Scenes and mosaics

Where the tile service renders a **mosaic** of the collection's items, the
pixels of every item are on the map already. Adding a scene over them can only
repeat what is there — unless the scenes genuinely overlap, where the mosaic
can show only one of them at a time.

So the panel measures its own answer. Where a mosaic draws **and** the
footprints of the answer are a tiling (no two results overlap by more than a
fifth of the smaller box), the panel offers no per-scene layer at all: a click
takes the map to the result over the mosaic that already draws it, and says so
in a note. Where the results overlap — repeat looks at one place, which is what
a disaster response collection is — the layers are offered, because the mosaic
shows one look and the reader asked for another. A collection that declares
`mosaic:overlap` is believed over the measurement.

Two collections make the distinction concrete.

- `planet-disasterdata`'s PlanetScope collections: a served mosaic, and nine
  overlapping strips over the same valley. Layers are offered.
- `gwl-fcs30d`: wall-to-wall class tiles, one per year per cell. The tiles of
  one year are a tiling, but the collection holds 23 years of them over the
  same ground, so the answer overlaps and layers are offered — the mosaic can
  only draw one year per pixel.

A collection whose results tile and whose mosaic draws is the zoom-only case.
It is covered by the unit tests; no registry collection answered that way
during the live probe.

## What it reads, and how much

The search reads the mirror over **ranged requests**, pruning row groups by
their statistics, and never downloads the whole file. That is what makes it
usable on a mirror the footprint tier refuses: the tier materializes every
geometry and is capped at `MAX_MIRROR_BYTES` (10 MB), while a search over a
200 MB mirror reads only the row groups its area and time can be in.

The caps the panel does keep, in `src/utils/sceneSearch.js`:

| Cap | Value | Why |
| --- | --- | --- |
| `MAX_SCENE_RESULTS` | 200 | A list a reader can look through. The panel says when there are more. |
| `MAX_SCENE_LAYERS` | 10 | Ten COGs decoded at once is already a lot of workers and memory. "Add all" stops there. |
| `MAX_SCENE_SCAN_ROWS` | 5000 | Rows read before the search gives up and says the answer is partial. |
| `SCENE_SEARCH_TIMEOUT_MS` | 60 s | A slow mirror returns what it has rather than hanging the panel. |

A thumbnail is shown only for an `http(s)` URL.

## The @cngeo packages

The search core is [`@cngeo/stac`](https://www.npmjs.com/package/@cngeo/stac)
(`imageryProfile`, `ImagerySearch`, `mosaicProfile`) and the state machine is
`createImagerySearchModel` from
[`@cngeo/maplibre`](https://www.npmjs.com/package/@cngeo/maplibre). The user
interface, the layer manager and the four gestures above are the browser's, so
that the panel lives in the item table's toolbar, speaks through vue-i18n in
both locales, and draws scenes through the deck.gl path the browser already
has.

Both are loaded on demand, when the panel is first opened, so a reader who
never opens it never downloads them.

`@cngeo/extract-core` reads parquet through hyparquet, which it fetches from a
CDN by default. The browser injects its own copy with
`setHyparquetModules` in `loadSceneSearchDeps`, so the panel makes no
third-party request and uses the same reader as the rest of the app.
