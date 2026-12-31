<!-- Release headings are shortcut reference links (`## [5.0.0]`), the Keep a
     Changelog convention. package.json disables this rule by name, but under
     pnpm's strict layout that registers a second copy of the rule rather than
     turning off the one remark-preset-lint-recommended already enabled, so the
     disable never takes effect. This directive works by rule name instead. -->
<!-- lint disable no-shortcut-reference-link -->

# Changelog

All notable changes to Portolan Browser are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Portolan Browser is a fork of [STAC Browser](https://github.com/radiantearth/stac-browser) and versions
independently of it. Entries above [Upstream STAC Browser History](#upstream-stac-browser-history) belong
to this fork. The upstream history is kept below for reference, and its version numbers are upstream's.
Portolan Browser 0.1.0 forked from upstream 5.1.0-dev.

## [Unreleased][]

### Added

- An area chip can hold a polygon or a multipolygon, not only a box. The map outlines every part of the
  shape, the SQL names the same shape, and the local filter answers with the same rows. A single ring that
  crosses the antimeridian degrades to the two halves of its box, on both paths alike.
- "Draw a polygon" in the geometry menu arms a polygon tool on the map. The reader clicks corner by corner,
  and closing the ring files the shape as a chip. "Edit shape" opens vertex handles on the chip's largest
  part, and each drag reshapes the filter as the reader works. Both tools survive a basemap change.
- A place search sits on the collection map. It reads a published gazetteer index over range requests, and
  nothing is fetched until the reader focuses the box. Picking a place fits the map to its boundary and
  offers "Filter table to this area" and "Edit shape". The default index is Overture divisions (ODbL), the
  `areaSearchIndexUrl` option names another index, and `null` removes the control.
- A data file offers downloads in more formats. A small GeoParquet asset shows GeoJSON and GeoPackage
  beside its Download action, and "More formats…" adds FlatGeobuf, Shapefile, CSV and Esri JSON. A large
  asset keeps GeoParquet first, and its dialog explains that converted formats come from a subset the map
  and the table select.
- The table's working copy can be downloaded in any offered format, in the table's own sort order. The
  dialog says in words what it writes: the area, each filter, and the row count. It names the selection the
  file is bounded by and says that the map's own view does not change it, and the selection is held still
  while the dialog is open, so a map that refits itself does not move what the reader asked for. A copy that
  does not cover that selection blocks the download and offers one action: update the working copy and
  download, which fetches the copy for the selection and comes back on it.
- A selection the browser cannot hold streams from the published file instead, as GeoParquet, GeoJSON or
  CSV, filtered to the area and the chips, and saved through the browser's file picker. The two sources are
  one choice in the dialog, each stating how many formats it can write, so the narrower path is visible
  before it is taken and reversible after. A browser without a picker holds the whole file in memory, so the
  dialog caps that path and says so.
- A collection whose geometry is not in lon/lat is reprojected as it is read, rather than refused. A
  streamed conversion states WGS84 in every format it writes — GeoParquet by leaving the coordinate system
  out — so the whole-file download reads the published file into memory through the same reader the table
  uses, which moves every shape to lon/lat off the PROJJSON in the file's own footer, and writes the chosen
  format from those rows. The dialog names the coordinate system the rows came out of. A file too large to
  hold whole, or a coordinate system proj4 cannot construct, is still refused, in one sentence rather than
  one per writer. The published file still downloads as it is.
- The download dialog can echo the run as DuckDB SQL. Over a projected source the statement names the
  file's own coordinate system, and the area it carries is in it, so it selects the rows the table shows
  rather than none.
- New options gate the format offers: `downloadFormats`, `downloadSmallBytes`, `downloadSmallPolygonBytes`,
  `downloadMaxOutputBytes` and `downloadBlobMaxBytes`, each documented in docs/options.md.
- A GeoParquet preview holds a working copy: the rows the browser reads once over HTTP range requests, and
  the only network action in the preview. A control above the chips says what the copy is. It states "entire
  dataset", "this area" or "sample", by what the read covered. The line then names each attribute filter the
  copy was fetched under, the row count and the size. A rail that stops a read short makes the count read
  "first N rows", and a row ceiling qualifies the line exactly as a byte budget does. A collection too large
  to hold whole opens on a box the row-group statistics name, and the map outlines that boundary for as long
  as the copy lives. Data too scattered for any box to name a place opens on a labelled sample instead of an
  invented box. The rows reach the table as the read decodes them, so a large collection fills the drawer
  rather than show a spinner.
- The read of a working copy can be paused and carried on, or stopped outright, and the rows it has already
  decoded stay on the table either way. Where a byte budget cut a read short, "Get more" reads the next rows
  into the copy the reader already holds, from where the read left off, rather than fetching the copy again.
  A copy the row rail stopped is not offered more rows, because it already holds more than a filter can walk
  inside a keystroke.
- The budget of a working copy counts every column the copy fetches, the geometry column and the attribute
  columns alike. A budget on geometry alone priced a table of points far too low, and the row ceiling then
  bound such a collection first. The Czech place-name table of 438,738 rows opened as a sample of 250,000
  rows, and no label explained the cut. The same table now opens on a real area of 113,188 rows with its
  boundary drawn. `workingCopyBytes` and `workingCopyMaxBytes` set the two budgets in those terms, and
  `workingCopyMaxRows` rises to 500,000 and stays a safety rail for the table and the sort.
  See [options](docs/options.md).
- The read of a working copy charges the decoded geometry against its own byte budget and stops before the
  row group that would cross it, so a copy of large polygons is bounded by what the browser can hold rather
  than by a row count. The map draws the whole copy, so it no longer draws a prefix of it and the footer no
  longer apologizes for one. The `maxGeometryBytes` option sets that budget, and `maxMapFeatures` now applies
  only to a file the map draws whole, with no filter of its own. See [options](docs/options.md).
- An Iceberg preview reads a working copy too, with the same control, the same dialog and the same live chips
  as a GeoParquet one. The preview reads the rows of one definition once and answers every filter and every
  sort over them, so the map and the table always show the same rows. Two honest differences stand. The size
  of an Iceberg copy is measured as the read decodes, because an Iceberg table states no decoded size. The
  dialog estimate is an upper bound and says "at most", because a snapshot summary counts the whole table and
  says nothing about where its rows are. A table over the budget therefore opens on a labelled sample rather
  than on a suggested area, and a table with no geometry column still filters instantly on its attributes.
- An **Update** beside that control opens a dialog that defines the next copy. The dialog takes an area (the
  current area, the map extent, a drawn rectangle, or none) and the same filter chips as the bar. It
  recomputes the size, the row count and the wait on every change, from statistics it already holds. Under
  the budget it offers one button. Over it, it suggests a smaller area and offers both "Get the first rows"
  and "Get everything anyway". Past the ceiling it offers the first rows alone and names the ceiling. The
  dialog opens on the filters the standing copy was fetched under, so the reader edits what they have.
- A notice above the table when the live extent or a drawn area reaches past the copy. It says that part of
  the view is outside the copy, says so again in the empty state, and offers one action: update the working
  copy to this area. A local filter never answers for ground the browser never read.
- The map draws the working copy of a data preview. Showing it is the reader's choice: the map keeps the
  collection's tiles until they set "Show on map", and the first copy they ask for themselves sets it for
  them, once. The copy the preview fetches when it opens does not.
- "Zoom to results" in the toolbar above the chips moves the map to show every row the filters matched.
- "Add geometry" filters by an area. "Map extent" filters to the area the map shows and follows the map as
  it moves. "Draw an area" puts the map into a drawing mode where a drag draws a rectangle and Escape leaves
  it, and a drawn area stays where the reader drew it. Either way the area becomes a chip, and the map
  outlines it for as long as the chip is on, so the reader sees the area they filter by. One geometry chip
  exists at a time. With a chip on, the button reads "Edit geometry", and a new choice replaces the chip.
- A working copy over a partitioned collection reads every partition, and the footer says how many of them it
  read.
- A drawn area over a partitioned collection opens the partitions the area touches and no others. The browser
  reads each partition's extent from its footer, once, and keeps the extents in local storage, so a later read
  over the same collection prunes without a request. A partition that states no extent is kept and read. A box
  over Zimbabwe on the 58 partitions of `vida/dre-atlas` now opens three of them, and the read allowance no
  longer stops the scan before it reaches the area.
- Pointing at a row of a data preview marks its shape on the map, and pointing at a shape marks its row. A
  filtered view still links each row to the shape it describes.
- A GeoParquet read prunes row groups by the area the copy is defined over, so a copy of one area reads only
  the groups that area can touch.
- Parquet reads go through a bounded transport. The browser holds range requests to 16 at a time, joins
  adjacent ranges into one request, and rejects a host that answers a ranged request with the whole file. It
  refuses a metadata footer over 16 MB before it downloads it. A read charges the columns it fetches against a
  byte budget and says so where the budget stops it. The new `queryTargetRows` and `maxQueryRows` options set
  how many rows a read brings back and the ceiling on one copy. See [options](docs/options.md).

### Changed

- The size gate on the format offers is calibrated against live registry data. `downloadSmallBytes` rises
  to 80 MiB and `downloadSmallPolygonBytes` to 48 MiB: a 76 MB line table converted whole in under nine
  seconds, and a 44 MB polygon table well inside the browser's budget, so the old defaults refused files
  the browser handles with room to spare. A smoke suite in `tests/smoke/` holds the measurements.
- A data preview asks for nothing before it answers. It opens on a working copy of its first rows, with no
  filters, and the footer counts the rows the copy holds. Conditions are chips rather than a form behind a
  **Query** button: each chip reads "field op value", a click reopens it, and a checkbox switches it off
  without removing it. Two buttons add one, "Add filter" for a column and "Add geometry" for an area, and
  "Clear all" is still there beside the chips. An **SQL** section under the table shows the statement the
  preview ran and copies it.
- A chip over a GeoParquet working copy answers as it is edited. Adding, editing or removing one filters the
  rows the browser holds, in the same tick, and typing in a value box filters on every keystroke. An extent
  chip sits in the bar switched off. Switched on, it filters to the area the map shows and follows the map on
  every move, with no request. A drawn area filters the copy the same way. A column header still orders the
  view, and the order is instant too.
- A click on a column header orders the rows the preview holds. A GeoParquet preview sorts the copy in the
  browser, which costs no read. An Iceberg preview sorts in the statement it sends, because its copy can be
  part of the table and the order of a part is not the order of the whole.
- The footer of a GeoParquet preview counts exactly, and the copy is always the denominator: "3,214 of 17,335
  rows match" over a copy of the whole dataset, and "3,214 of the 7,874 rows in the working copy match" over a
  sample or an area. There is no "+", because the copy holds every row of its own definition.
- A read the reader asks for replaces the copy whole. A read that fails, or that they cancel, leaves the copy
  they had on the table and on the map, and says why above it.
- One working copy costs one read of the file. The rows, the count and the map share one read cache, so the
  columns a filter tests move once rather than three times, and the rows take those columns from the test that
  already read them. A file's metadata footer is parsed once per address. A spatial filter over a 9 MB
  GeoParquet partition made three ranged reads of about 9 MB each and now makes one.
- One read of an Iceberg table brings back 5,000 rows where it brought back 1,000, and the map that draws the
  table itself now stops at the same number as the table. The rows the footer counts and the rows the map
  draws are the same rows.
- The data preview scrolls instead of paging. The table loads the next rows as the reader reaches the end of
  the ones it holds, and says so while a batch is in flight. Only a window of the loaded rows is ever in the
  DOM, so a wide table costs no more to render than a narrow one. A **Columns** button in the footer chooses
  the columns the table shows, with a search box and Show all, Hide all and Reset; the browser keeps the
  choice per table. A hidden column is still a column the chips can filter on.

### Removed

- The **Run query** button from the data preview. A chip answers as it is typed, so there is nothing left to
  press.
- "Showing first N of M" from the GeoParquet footer, and the note that a byte budget cut a count short. A
  count over a working copy is exact.
- The pager under a data preview. First, Previous, Next and Last are gone, and the table scrolls instead.
- The text filter above a data preview. It filtered the rows the table held while the chips filter the data,
  and two filters that disagreed were one too many.
- The text that called the rows of a partitioned collection "a preview of the first partition". A read covers
  every partition now, and the footer says how many it read.
- Filtering by a geometry column from the field list. Four numbers typed into a box are not an area, so "Add
  geometry" takes the area from the map instead.

### Fixed

- The area a reader draws is clipped to the ground the data's own coordinate system covers before it is
  reprojected. A map view clamped to the pole used to reach proj4 as it was: Web Mercator answered with NaN
  and the area was silently dropped, so the rows answered for the whole collection, and a UTM zone answered
  with coordinates that excluded the data, so the table went blank over rows the tiles showed. An area that
  still cannot be reprojected is refused with a reason instead of widening the question.
- An area that crosses the antimeridian filters by either side of it. It used to compile to two conditions
  that both had to hold, which no row can.
- The map draws a shape whose coordinates fall partly outside its coordinate system's declared area of use.
  One vertex outside used to drop the whole shape, so rail lines in a state plane system and every shape of a
  UTM table reached the map as nothing. A shape with no valid part left is still refused whole.
- A collection's own style draws a working copy at the zoom the reader is at. The style bands its layers by
  zoom when its tiles generalize the data, points below the cut and polygons above it, because a tile at a low
  zoom carries no polygon worth drawing. GeoJSON carries the real polygon at every zoom, so a map of 8,000
  settlements was blank under a full table. A band is freed when the layers that can paint the copy leave a
  zoom with nothing drawn at all.
- A collection's own style draws the same data as a working copy. A style authored against vector tiles tests
  the geometry type for `Polygon` and means multipolygons too, because a vector tile has no multi geometries;
  the same data as GeoJSON reports `MultiPolygon`, and the layer drew nothing. A `BIGINT` column reaches the
  map as a number, so a style that sizes a circle by population paints it.
- A condition on a partition key prunes the files again when the URL encodes the separator. A glob resolves to
  `country_iso3%3DAGO`, where a split on a literal `=` finds nothing, so a filter on the key of a collection of
  fifty-eight countries opened all of them.
- An attribute condition on a hive partition key opens only the partitions whose path states a matching value.
  A condition on the key of a collection of fifty-eight countries used to walk all of them.
- A range the server answers with an empty body is read again before the read fails. One gateway does this
  with about one 8 MiB range in a long multi-partition read. The range goes out twice more, the second time in
  halves, and an abort ends the attempts where they are.
- A read of many partitions no longer fails on a large byte range. A single range over the request cap went out
  whole, because the cap was read only when ranges merge, and one gateway answered a 13 MB range with no body.
  A range over the cap is read as sequential pieces, and a short read is an error on every path.
- A superseded read stops spending. Its files leave the shared request pool and its queued ranges are never
  fetched, instead of competing with the read the reader is waiting for.
- The wait the dialog quotes times a partition open at one second, from the reads that were measured, and
  rounds the wait up. A drawn area over fifty-eight partitions took 40 to 90 seconds under an estimate that
  said 18.
- A partition footer is read 64 KB at a time instead of 512 KB. A drawn box over a collection of thousands of
  small partitions spent most of its time and bytes on footers it never used.
- A GeoParquet bbox covering declared over flat columns prunes row groups again. The covering path was built
  from its first two segments, so a flat covering became a column name no file has and every row group of such
  a file was read.
- The geometry of a working copy is read once, in the file's own coordinate system, and reprojected once. Both
  halves used to reproject, which put every row of a projected file on the equator.
- The statement under the table names every partition the read covered, as a `read_parquet` list. It named the
  first one, so a reader who ran it got a fraction of the rows above it.
- A sorted Iceberg table and the map show the same rows. The map read carried no `ORDER BY`, so a copy ordered
  one way was drawn in another. A snapshot without the sorted column drops the sort and says so, and a sort
  over a complete copy no longer blanks the map.
- The map says nothing about missing shapes under a table that matched no row. The two notices contradicted
  each other.
- The count beside the column picker holds the geometry column, which the table shows as the zoom button. A
  file of 27 columns read "Columns (25 of 26)" under a panel that said 27.
- A version such as `1.19` shows as the publisher wrote it. `Date` read it as a month and a day and the panel
  said "Current version Jan 19, 2001".
- The SQL disclosure takes its height from the drawer rather than from the table, which it used to leave with
  one or two rows.
- The outline of a captured area is drawn inside the area, so it reads as a rectangle over the data rather
  than as a ring around the map.
- The table takes a share of the window rather than a fixed 236 pixels, so a tall screen shows rows instead of
  empty map. A height the reader drags still wins, and "Reset" returns to the share.
- The loader over a data preview says "Loading file details" while it reads the file's own footer and "Loading
  data" once the rows are reading. The row read was labelled "Loading metadata", which on a large collection
  left a reader watching a ten-second loader for something that was not happening.
- A file the browser cannot read at all offers "Retry" only where another attempt could answer differently. A
  footer over the budget, a server that ignores ranges, and a pattern no item names answer the same way every
  time, and the notice now says why the query bar is gone.
- The two data previews of one page no longer mark each other's rows: a shape on the map says which preview it
  belongs to.
- The data preview of an Iceberg table counts its live rows. It subtracts the position deletes a
  merge-on-read writer leaves in `total-records`, so the row count matches the rows the table holds.
- A style now binds to the PMTiles archive its own `sources` URL names, when the catalog
  loads from a root-relative `catalogUrl`. The style href was then relative too, and the
  resolver could not use it as a base, so the match fell back to the position of the asset.
  An item with a footprints archive and a cells archive bound the cells style to the
  footprints archive, and MapLibre reported `Source layer "cells" does not exist`.
- The `mapping by position` warning names the style sources that fall back, and stays quiet
  when each source matched by URL. It fired on a count mismatch before, which is the normal
  shape of an item that carries more archives than one style names.
- A collection that registers its PMTiles through the `rel: "pmtiles"` link the Portolan
  specification requires, and publishes no matching asset, now renders those tiles. Until
  now only a PMTiles asset reached the map, and the specification makes that asset
  optional, so a conformant collection fell through to reading its GeoParquet instead.

## [0.3.0][] - 2026-12-23

Third release of the Portolan fork, and the reference implementation for
[Portolan 0.3](https://github.com/portolan-sdi/portolan-spec). The release moves raster
rendering to the central tile server, adds Iceberg tables and a scene-by-scene search of an
imagery collection, and gives a shared link a preview card.

### Added

- The app bar shows a language button when the data of the current page is available in more than one
  language. The button names the current language, or both languages when the interface and the data
  differ, such as "English + Nederlands". Data in one language keeps the button out of the bar, and the
  chooser in the "More" menu still switches the interface language.
- Language negotiation from upstream STAC Browser [#1128](https://github.com/radiantearth/stac-browser/pull/1128):
  data in several languages opens in the first supported language of the chosen language, the browser's
  languages, the interface locale, and the fallback locale. The same list is sent as `Accept-Language`.
  A chosen language that exists only for the data keeps the interface in the fallback locale, survives a
  catalog switch, and is restored from storage on the next visit.

- The map zooms to fit the rows of a GeoParquet or Iceberg query when it draws them. A page of the same query
  and a basemap switch do not move the map. A rerun of the query zooms again, and a failed rerun keeps the camera.
- Groundwork for link preview cards in chat and social apps. The page keeps Open Graph and X tags current as it
  navigates, `pnpm run build:social` bakes them into a page per STAC object, and the new `socialImage` option
  names the fallback card. The cards do not work yet: serving the baked pages to the apps that do not run
  JavaScript needs an infrastructure change that is not in place, so a shared link still previews as it did
  before. See [social cards](docs/social-cards.md).
- The Snapshots tab of an Iceberg table shows each tag of a snapshot as a badge next to the snapshot id. The
  snapshot drop-down above the data table also names the tags. A table with no tags looks the same as before.
- The map draws raster tiles the central tile server renders. It resolves a COG, a Zarr store or a
  collection's item mirror through the `by_raster_href` branch of the server's lookup document. It then
  reads the raster TileJSON of one preset and adds a MapLibre raster source for it. The browser no longer
  decodes an asset the server renders. A mosaic of a whole collection draws beside the collection's
  overview rather than in place of it. A tileset held back from low zooms says which zoom its tiles start
  at instead of leaving a blank map. An asset that names its own `{z}/{x}/{y}` picture template draws the
  same way, without the server.
- The item footprints of a collection draw over its server-rendered mosaic, as thin outlines from the
  same item mirror the mosaic is keyed by. A click opens the item the reader pointed at. The tier
  starts nine zoom levels under the mosaic's own maximum, where a scene covers enough of the screen
  to click, and the layer picker lists a row that switches it off.
- Groundwork for a **Scenes** mode beside **Query** in the item table's toolbar, which searches a collection
  of imagery that has an item mirror by viewport, time range and the filters of the mirror, such as cloud
  cover, platform and constellation, and answers with a list of cards. The mode is incomplete and should not
  be relied on: handling a raster result well is unfinished, and the mode offers no per-scene layer where the
  tile server's mosaic and the footprints of the answer do not overlap. Further work is to come.
  See [Scene search](docs/scene-search.md).
- A row of the layer picker shows a "zoom to" button where the layer knows its own extent. The button
  takes the map to the layer, and switches nothing on or off.

### Changed

- The Earth basemaps come from the Portolan tile service at `tiles.portolan-sdi.org`. Paper, Positron and Dark
  replace the three CARTO styles. The default is Portolan Paper, a cartography made for this interface. Every
  neutral on the map is the interface ink `#1B1A17` over its paper `#F6F5F1`, at the same opacities the
  interface uses for its own hairlines. The map holds no accent blue, so a STAC footprint reads as data. Labels
  are Inter, the interface typeface. The Satellite basemap keeps Esri World Imagery and draws the matching
  Portolan Paper Hybrid overlay on top. A basemap can name an `underlay` raster source, which the map adds
  below the style's first layer that is not a background. See [basemaps](docs/basemaps.md).
- A catalog page shows its child catalogs directly below the description. The links, the providers and the
  metadata move to a rail on the right, and each link is one line with an icon for its relation type. A button
  on the rail collapses it, and the browser remembers the choice. Below 1100 px the page is one column: the
  links are above the child catalogs and the metadata is below them. Collection and item pages do not change.
- The browser has a new layout and theme. The type is Inter and IBM Plex Mono, and the accent is the Portolan
  blue `#4163cc`. See [styling](docs/styling.md) for the design tokens.
  - One 52 px frosted bar holds the breadcrumb, a Jump field ("/" focuses it), the favorite star, Share and a
    More menu. The start page opens with the large title "Search the Portolan registry". When it scrolls away,
    the bar shows "Portolan registry".
    The More menu holds the source and validation, the service details, the browse tree, search, favorites,
    the language, sign-in, and the footer links. The header rows and the footer are gone.
  - The start page lists the registry as a table that sorts by name, collections, features and size, 25
    catalogs to a page. One field filters the list or, with a pasted address, opens a catalog. A star on each
    row adds the catalog to the favorites.
  - A collection page puts a panel beside a full-height map. The panel has the tabs Overview, Columns, Files and
    Items. The Overview gives the facts and "Use this data" with the URL, a DuckDB query and Python. The Files tab groups the assets as data, map tiles, documentation, styles and earlier versions.
    The table sits in a drawer under the map. Drag the line above it, or use the arrow keys, to change its
    height. The browser keeps the height. One card on the map holds the style picker, the legend, and the
    base map and layer switches. The 3D button sits with the zoom buttons. A second card shows the feature under
    the pointer.
  - A catalog page puts its panel, with a Favorite button, beside a grid of its children, 24 to a page. A tile
    shows the child's thumbnail. A child without one follows its first child down, at most 3 levels, and
    shows the first thumbnail it finds. The tiles get bigger as the children get fewer.
  - An item page takes the same layout as a collection page.
  - Below 900 px the panel goes above the map.
- The map legend describes a line layer. A collection of lines, such as a road network or a cycle network,
  names the classes its style colours. The legend still leaves out a line layer that only outlines a fill,
  because the fill describes the same features. A line swatch draws as a bar. An area swatch stays a box.
  A style that paints one constant colour gets one swatch. The name of the style labels it.

### Fixed

- The data preview and the map of an Iceberg snapshot count only its live rows. A snapshot with position
  deletes showed `total-records` as its size, for example 1,002 rows where 501 are live, and the preview then
  offered an empty page. A snapshot with equality deletes shows a row range, because its summary cannot give
  the live count.
- The map finds a collection's item mirror by key as well as by role, so a served mosaic of the collection
  draws. A mirror keyed `geoparquet-items`, `items` or `quads`, or roled `stac-items`, now reaches the tile
  server's raster index. Before, only the role `collection-mirror` did, and collections that role their
  mirror otherwise never asked the server about their mosaic.
- The warning under a collection of imagery no longer asks for a PMTiles asset. The map draws scene
  footprints from the mirror of such a collection, and tiles of footprints are still footprints, so the
  warning names opening a scene and a served mosaic instead. A collection of features is unchanged.
- The map opens an asset of type `application/vnd.zarr+icechunk` with the Icechunk reader first.
  Before, it tried the plain Zarr reader first, and five requests failed before the Icechunk reader opened the store.
- A GeoParquet file in an NTF (Paris) CRS, such as EPSG:27572, now lands on the map with the NTF to WGS84
  datum shift. proj4 2.23 applies the shift. Before, features sat about 50 m away from their true position.
- The data preview of a wide Parquet file loads. Naming its columns made hyparquet fetch every
  column chunk on its own, all at once: a 470-column file with 57 row groups sent thousands of
  parallel range requests for a few hundred bytes each, and a CDN answered part of the burst with
  503, which the preview reported as a cross-origin or network error. Reads now keep at most 16
  requests in flight and merge ranges that follow each other in the file (gaps up to 64 KiB,
  fetches up to 8 MiB): the same 1,000 rows take 20 fetches instead of 8,892
- The table preview reads up to 1,000 rows, ten pages of the table, instead of 10,000. It reads
  every column, so on a wide file each row costs far more than on the map, which keeps its
  10,000-feature cap

### Security

- The lockfile is refreshed. pnpm overrides move fflate, glob and minimatch to patched versions where a parent
  package pins a vulnerable range. 44 of the 46 open Dependabot alerts close.

## [0.2.0][] - 2026-11-24

Second release of the Portolan fork, and the reference implementation for
[Portolan 0.3](https://github.com/portolan-sdi/portolan-spec). The release also
draws Zarr and Icechunk stores client-side and syncs with upstream STAC Browser 5.1.0.

### Added

- An external URL that fails to load now offers a way out. A `source.coop` URL redirects to
  `data.source.coop`, which serves the data. Otherwise the browser probes `catalog.json` and
  `collection.json` beside the URL and beside its parent. One hit redirects after a countdown
  that the user can cancel, and several hits list the choices on the error page
- A search box on the start page filters the registry list. Every word of the query must appear
  in the catalog title, its registry id, or its URL. The catalog URL field no longer filters the list
- A categorical COG takes its colours from the `color_hint` values of its own `classification:classes`,
  ahead of any colormap in a render, where every class carries a hint. The layer control lists the
  class names as a legend, whichever rule supplies the colours
- The `colormap` field of a render accepts the discrete object and interval-list forms the render
  extension documents, besides the linear stops list read until now
- `portolan:render_order` names the renders an item opens with, bottom first, so a chip
  can show its true-colour imagery with a label mask drawn over it. The field is a
  browser-side hint pending a proposal in portolan-spec (see [docs/layers.md](docs/layers.md))
- An asset with three or more bands of statistics and no render of its own draws as a
  true-colour composite stretched to those statistics, instead of near-black through the
  default GPU path
- A render whose `bidx` names three bands draws as a true-colour composite, stretching
  each band by its own `rescale`, instead of ramping the first band through a colormap
- The layer picker says how many raster assets it could not list, instead of quietly
  showing a shorter list
- The data preview of a partitioned collection resolves a glob asset href to the
  collection's first partition and shows that file, with a note that names the partition.
  The row counts measure the whole collection, from `table:row_count` or from the
  item mirror, and fall back to the partition's own count when neither settles the total
- A Zarr or Icechunk asset draws on the map. The browser reads the chunks from object
  storage, reprojects them and colours them from the `renders` the catalog declares. No
  tile server takes part. A Zarr asset becomes one layer per variable, and the browser
  opens the store only when the user switches a layer on
- The map refuses a Zarr store that it cannot draw well, and the notice names the
  property of the store that stopped it. Five guards read the store metadata before the
  browser fetches a chunk: the chunk amplification, the request and pixel cost of the
  view, an unsupported codec, a CRS that proj4 cannot build a transform for, and a
  missing spatial reference. [docs/zarr.md](docs/zarr.md) states the rules for a publisher
- Support for catalogs published against Portolan spec v0.3.0:
  - A classification class that sets `nodata: true` draws transparent and stays out of
    the legend, whatever its name. The name set and the band `nodata` value stay as
    fallbacks for catalogs that write no flag
  - An asset whose href uses a scheme the browser cannot fetch, such as `s3://`, renders
    and downloads through its https `alternate`. The page still displays and copies the
    href the catalog states. An asset with neither stays off the map
  - A partitioned collection that declares `partition:glob` with no wildcard asset href
    previews its first partition. The browser lists the bucket behind the glob: an
    S3-compatible service from the `custom-s3` storage scheme, Amazon S3, Google Cloud
    Storage, or Azure Blob Storage with a storage scheme that names the endpoint
  - Parquet whose geometry column uses the native GEOMETRY or GEOGRAPHY logical type,
    with no GeoParquet `geo` key, renders as vector data. The CRS comes from the logical
    type: inline PROJJSON, a `projjson:<key>` reference, or an authority code
  - A COG with the `overview` role opens by default when no asset has the `visual` role

### Changed

- Synced with upstream STAC Browser 5.1.0 and its later fixes. SVG icons, thumbnails and previews
  now show, through `stac-js` 0.5.8
- A COG whose mask tiles sit beside its image tiles now paints in a fraction of the
  requests. The map opens the COG itself and reads tile data through a source that
  merges nearby reads into one HTTP range request. One screen of the Fields of the
  World global beta raster cost 514 range requests and now costs 66, for the same bytes
- The layer picker lists up to 16 raster assets, up from 8

### Fixed

- A COG whose west edge lies west of -180, such as a 0.5° grid with its origin at -180.3125,
  draws at its georeferenced position. Before, the whole raster drew shifted and stretched, and
  the console reported that the mesh refinement did not converge
- The map skips a Parquet asset whose href is a glob, such as the `./country=*/*.parquet`
  asset that portolan-cli adds to a partitioned collection. The map downloads one file,
  and a glob names many, so the asset no longer fails with `fetch head failed 404`
- A raster layer no longer paints over the map controls: the layer picker, the style
  picker and the map notices stayed clickable but became invisible behind an enabled COG
- Band statistics are read from `raster:bands` as well as `bands`, so a raster-extension
  1.x catalog gets a rescale stretched to its real values instead of a flat block of colour
- An asset only inherits the item's first render when its band metadata describes a
  single band, so a multi-band scene no longer draws as a false-colour ramp of its red
  band
- The render tile loaders hand deck.gl's decoder worker pool to the tile fetch and stop
  after a cancelled fetch, so a colormapped or composited COG no longer decodes on the
  main thread or colours tiles that left the viewport
- A render whose `bidx` names a band the COG does not have draws nothing, instead of
  reading the neighbouring pixel's samples as that band
- Hiding a raster layer and showing it again no longer fails with `deck.gl: assertion
  failed`. The map hands deck.gl a new layer instance each time instead of the one it
  had already finalized
- Without a declared `portolan:render_order`, one-band and classified rasters draw above
  the pictures on the item, so a label mask turned on is no longer hidden under a scene
  listed after it
- Styles declared on an item now render. A partitioned collection publishes one
  visual derivative and one style per partition, so those styles are assets of
  the item. The map read styles from a collection only, so an item drew in the
  default paint color.
- The legend now reads a ramp that switches on zoom. A style selects between
  whole ramps with `["step", ["zoom"], ...]`, because a tiled aggregate holds
  larger counts in its coarse cells than in its fine ones. The legend read the
  wrapper as a ramp, so it put expression arrays where the colors belong and
  drew empty swatches. It now reads the ramp that applies at the map zoom, and
  it follows the map when the zoom changes. It also describes a circle layer,
  which is what a style draws above the fill layer maximum zoom.

## [0.1.0][] - 2026-08-31

First release of the Portolan fork, and the reference implementation for
[Portolan 0.1](https://github.com/portolan-sdi/portolan-spec).

### Fork Highlights

These are the differences from upstream STAC Browser, accumulated since the fork.

- Collection MapLibre GL styles carried as `style`-role assets are discovered and applied, with a style
  picker and legend when a collection ships more than one
- GeoParquet assets are read in the browser with hyparquet and drawn on the map without a tile server,
  including reprojection to lon/lat for files in a projected CRS
- A data preview panel lists GeoParquet rows with a per-column filter
- COG assets decode client-side through deck.gl-geotiff in a Web Worker, and the STAC `render` extension
  supplies colormap, rescale, and nodata values as switchable named styles
- The start page is built from the Portolan registry rather than a list held in this repository
- MapLibre GL replaces OpenLayers as the mapping library, so publisher styles, PMTiles archives, and
  deck.gl layers all run on one renderer. Basemaps are MapLibre style documents
- The map expands in place instead of entering fullscreen

### Detailed Changes

The sections below list every change since upstream 5.0.0. Some arrived through upstream syncs rather
than fork work.

#### Added

- The catalog list on the start page is pulled from the [Portolan registry](https://github.com/portolan-sdi/portolan-registry), configurable via the new `registryUrl` option
- Catalogs on the start page show the publisher's logo where the registry has one
- Search filters are now preserved for collection and item searches
- Opening a collection from the collection search results carries the search criteria over into its item filters
- An indicator on the item filter toggle shows when the filters were changed but not applied yet
- Added basic support for the STAC API extensions Transactions (for Items) and Collection Transactions, including validation
  - Adds three new config options: `transactions`, `transactionsRequireLogin` and `transactionsRequirePreflight`
  - Support for external management UIs via `create-form` and `edit-form` links ([RFC 6861](https://www.rfc-editor.org/rfc/rfc6861.html)) in the "Manage" menu

#### Changed

- The catalog list on the start page names the Portolan registry and links to it

#### Removed

- The "Static Catalog" badge on the start page; only API entries carry a badge now
- The host line under each catalog on the start page, which repeated the same host down the whole list

#### Fixed

- Basemap place and street labels draw above collection data, and basemap buildings draw below it
- Collapsible section headers follow the theme palette instead of hardcoded colours, so a rebrand reaches them
- The map style picker lists each style once when a collection declares it both as an asset and in a `portolan:styles` manifest
- The GeoParquet data preview no longer freezes the tab on a wide table: rendering is paginated within a fixed cell budget and filtering is debounced
- The Search page restores the previous results when returning to it

## Upstream STAC Browser History

Everything below is the changelog of [STAC Browser](https://github.com/radiantearth/stac-browser), the
project this fork is based on. These version numbers are upstream's, not Portolan Browser's.

## Upstream Unreleased

### Added

- New config option `displayPreviewsForChildren` controls preview images on maps showing multiple Items
- SVG icons, thumbnails and previews (`image/svg+xml`) are shown, SVG files are offered for download instead of being opened
- Item Search: Support for the conformance class that requires the `collections` parameter (`item-search#require-collections`)

### Fixed

- Icons, logos and card thumbnails that fail to load are hidden
- A page that is still loading no longer replaces the page that was navigated to in the meantime
- "Search" on external content opens the search of the catalog instead of an error page
- The catalog keeps its capabilities (e.g. search, sorting, filters) after visiting external content
- Maps showing multiple Items now send the configured authentication (headers and query parameters) and apply the source/layer customizations and `maxDisplayPixels` for each Item
- The `crossOriginMedia` option now applies to images on maps
- The fallback description in the structured data (JSON-LD) shows the catalog title instead of "undefined"
- Scientific publications without a DOI show "n/a" instead of escaped HTML, and DOI links use HTTPS
- Typo in the label for processing instructions/code links
- Catalogs, collections and items of a configured catalog in folders that share their name with a page of STAC Browser
  (e.g. `validation/` or `external/`) open correctly, their paths start with `/browse/`

## [5.1.0] - 2026-09-07

### Added

- A "Back" button on pages with external content returns to the page in the catalog from which the external content was reached
- The source popover indicates when the shown data is not part of the configured catalog
- Widget `ExternalWarning`: Shows an information on the page of a catalog, collection or item that is not part of the configured catalog

### Changed

- Show favorite button in the search cards by default
- Maps don't trap page scrolling: scroll-wheel zoom and one-finger panning require a click/tap on the map first, indicated by a hint and a highlight

### Fixed

- The Docker entrypoint and Vite config now support both forms of the JSON Schema `type` keyword (a string or an array of strings), fixing a `jq` error when setting `SB_footerLinks` via environment variables
- Tile URL templates keep their variables intact instead of percent-encoding them
- `apiCatalogPriority: "childs"` doesn't hide collection items in the sidebar anymore
- The conformance classes of the configured catalog are no longer applied to external content,
  e.g. sorting and filtering are no longer offered for (and sent to) external APIs that may not support them
- The map renders very small footprints instead of staying empty
- Maps can be panned and zoomed with the keyboard after focusing them

## [5.1.0-rc.1] - 2026-08-15

### Added

- Search filters are now preserved for collection and item searches
- Opening a collection from the collection search results carries the search criteria over into its item filters
- An indicator on the item filter toggle shows when the filters were changed but not applied yet
- Added basic support for the STAC API extensions Transactions (for Items) and Collection Transactions, including validation
  - Adds three new config options: `transactions`, `transactionsRequireLogin` and `transactionsRequirePreflight`
  - Support for external management UIs via `create-form` and `edit-form` links ([RFC 6861](https://www.rfc-editor.org/rfc/rfc6861.html)) in the "Manage" menu
- Completed authentication support for all supported methods, loading the data with the respective credentials:
  - Thumbnails, icons and logos
  - Map data
  - External viewer actions are hidden when the data requires header-based credentials that external services can't receive
- AVIF support for thumbnails
- Improved metadata rendering for Zarr, Archive, Vector and more extensions
- STAC Actions: A new pluggable interface (`StacActionPlugin`) to add action buttons for catalogs, collections and items, configurable via `stacActions.config.js`. Ships with an optional (disabled by default) `StacMap` action to open items in [stac-map](https://developmentseed.org/stac-map/).
- Favorites: Catalogs, collections and items can be marked as favorites and revisited on a new Favorites page ([#630](https://github.com/radiantearth/stac-browser/issues/630))
  - Favorites are stored locally in the browser and can be exported and imported as JSON, CSV, or STAC Catalog
  - Adds a new config option `showFavorites` to disable the functionality
- Items can be shown in a list view in addition to the card view, with the same view toggle buttons as for catalogs and collections
- Search Example Code is now also available for curl and Go
- The map can display more Zarr datasets
- New config option `getStacLayerOptions` to customize the options of the individual map layers created for STAC assets and links, e.g. to style GeoTIFF/GeoZarr layers

### Changed

- The `cardViewMode` config option now applies to item lists as well
- Protection against map visualizations that load so much data that they could slow down or freeze the browser:
  - Datasets without sufficiently small overviews are not shown on the map automatically
  - Selecting such an asset through "Show on map" asks for confirmation before displaying it
  - Adds a new config option `maxDisplayPixels` to adjust the limit, which can also be set through the root catalog

### Removed

- `multihashes` dependency not required anymore for checksum migration
- `pl`, `sentinel`, and `xarray` extensions

### Fixed

- The Search page restores the previous results when returning to it
- Temporal extents were incomplete in non-English languages
- Don't show inline sort and filter options in Collection Search
- Preserve sort in Collection Search
- Show error message when search is not actually available although conformance classes are listed
- The `IN` operator for temporal filters shows a list of datepicker inputs instead of a free-text input
- Timestamps in `IN` filters are serialized as CQL2 temporal literals instead of plain strings

## [5.0.0] - 2026-07-31

### Added

- New Widget: `Featured`
- Allow widgets to be shown conditionally
- Added `relationTypes.config.js` to allow configuring link relation types that
  - are specifically STAC and should be used to navigate to and display in STAC Browser
  - should be hidden

### Changed

- Renamed SCSS variable `$logo-image-height` to `$logo-height` and CSS variable `--sb-logo-max-height` to `--sb-logo-height`
- Added SCSS variable `$header-background` to allow overriding the gradient background of the header via SCSS as well
- `buildTileUrlTemplate` can return `null` to not pass an asset to the tile server and use client-side rendering or no rendering at all

### Fixed

- URLs that were entered with a "wrong" trailing slash (e.g. `.../v1` although the server reports `.../v1/` as its URL) are corrected based on the self link of the server response and redirected.
- Widgets that provide a custom `component` without an `id` render correctly; widget definitions with neither are skipped with an error
- Use the Bootstrap z-index values to avoid overlay issues with the sticky header
- Fix logo size calculation, avoiding the site title wrapping into multiple lines
- Share button correctly shows with rounded borders on the right side
- Web-Optimized GeoZarr assets have "Show on Map" button
- The item filter panel reacts to programmatic open/close after the page has loaded

## [5.0.0-rc.2] - 2026-06-23

### Added

- The Browse menu also loads additional Collections on demand
- Minimal Docker build test and CI workflow.
- Docker: `pathPrefix` can be set at container startup via `SB_pathPrefix` when `DYNAMIC_CONFIG` is enabled (default)

### Changed

- `getBrowserPath` for STAC Objects is not available any longer, use `toBrowserPath` or other URL comparison mechanisms instead.
  **Note:** This is commonly used in `preprocessSTAC` config option, ensure to update your `config.js`.
- Internal rewrite of how API children are maintained
- Loaded collections are cached and no longer re-fetched when returning to a page
- Header stays at the top by default and has a different design. You can disable the sticky header in the `variables.scss` by setting `$header-position` to `static`.

### Fixed

- Alternate assets are considered as thumbnail and preview candidates if the original asset can't be shown in a browser
- Redirect bare `pathPrefix` URLs to their trailing-slash form in the Docker/nginx image (e.g. `/browser` → `/browser/`)
- Geometries that cross the antimeridian are split into multi-geometries so that footprints render correctly on the map
- Fix global error handling in certain edge-cases
- Improve speed of catalog/collection duplicate detection
- Fix search link detection
- The configured default collection and item sort is also applied to the Browse menu
- More requests that fail due to missing authentication are retried after login (incl. searches and downloads)
- A failed background load no longer switches the page after login

## [5.0.0-rc.1] - 2026-06-27

### Added
- Adding `extent`s to the root catalog will restrict the Search filters
- Support free-text search for Collections in list of collections
- Add a link to Collection Search from the Collections overview page for advanced filters
- New locales:
  - Swedish
  - Russian
- New config options:
  - `catalogTitleAfterImage`: Set a different title in the header after a logo.
  - `defaultCollectionSort`: Default sort order for Collections (replaces `cardViewSort`). The new default is different from the old default behaviour.
  - `defaultItemSort`: Default sort order for Items (replaces `cardViewSort`). The new default is different from the old default behaviour.
  - `preferredAssets`: Configure which (alternate) asset is shown by default. Defaults to preferring HTTP(S) alternates; set to `false` to revert back to the previous behaviour.

### Changed

- Only show language chooser when more than one locale is available
- Restrict Collection item search date picker to collection's temporal extent
- Focus temporal extent filter for Collection item search on end of temporal extent
- Disable temporal extent filter when a single date/time is provided as temporal extent in the Collection metadata
- Better default STAC title detection within not fully loaded lists where only a URL is available
- No search / sort functionality available when a static catalog has only a subset of children loaded
- The default value for `catalogTitle` is `null` instead of `STAC Browser`.
- Improved how the title is handled

### Removed

- Removed `cardViewSort` config option in favor of `defaultCollectionSort` and `defaultItemSort`

### Fixed

- Link color on data source list selection improved
- Improve the background color for dark mode on the map text controls.
- Improve the map control background colors on dark mode.
- CQL2 text representation of array operators (`a_overlaps`, `a_contains`, `a_equals`, `a_contained_by`) now uses function-call syntax as defined by the CQL2 text grammar
- Fix loading the root route when a `catalogUrl` is set
- Fix that in some cases the `catalogUrl` is lost

## [5.0.0-beta.1] - 2026-05-12

**THIS IS A BREAKING RELEASE - MAKE SURE TO UPDATE ALL YOUR CONFIG FILES!**

### Added

- Allow manually entering bounding boxes for search
- Generate code examples for Global Item Search, Collection Search, and collection-scoped Item Search
- Inputs to enter bounding boxes for search manually
- Plugin system for widgets
- Support for Sortables
- Support `SB_CONFIG` for loading a custom config module
  - Expose `SB_CONFIG` as a Docker build argument
- Support Vite `loadEnv` for `.env` config overrides
- CQL2 / Queryables:
  - Allow negating CQL2 filters (globally and per filter)
  - Support CQL2 Advanced Comparison Operators
  - Support CQL2 Array Functions
- Ignored metadata fields can be configured in `fields.config.js`
- PlayWright tests
- Add config option `displayOverviewsForChildren` to toggle visualizing overviews for maps showing many STAC Items
- Render GeoParquet files in a projected CRS by reprojecting them to lon/lat, using the PROJJSON definition in the file's own GeoParquet metadata. Positions outside the projection's input domain, or far outside the CRS's declared area of use, are dropped along with their feature and reported rather than drawn in the wrong place; a file that identifies a CRS but supplies no usable definition is refused outright.
- Apply a collection's MapLibre styles to GeoParquet assets rendered directly on the map, not just to its tiled assets. Only the attribute columns the styles reference are read from the file.
- Color modes:
  - Support for dark mode (defaults to auto-detection based on system settings of the user)
  - Added `enforcedColorMode` config option to enforce a specific color mode (e.g. always show "light" mode)
  - Added a color mode switch in the header (next to the language chooser)
  - Portolan pins `enforcedColorMode` to `light` for now: the MapLibre map stack does not follow the color mode yet
- Added more documentation around styling

### Changed

- Migrated from Vue.js 2 to 3 (incl. vue-router, vuex, vue-i18n, etc.)
- Migrated from vue-cli to Vite
- Migrated from BootstrapVue (Bootstrap 4) to BootstrapVueNext (Bootstrap 5)
  - Boostrap CSS variables might have been renamed, make sure to check your custom CSS
- Replaced the timepicker component, make sure to update the `datepicker.js` in any custom locales
- The config.js file needs to be updated, replace `module.exports =` with `export default`.
- The main HTML file (`public/index.html`) has moved to `index.html` and has various changes. Make sure to check any changes you made.
- The runtime config file (`public/config.js`) has been renamed to `public/runtime-config.js`
- Replaced `v-clipboard` with `@vueuse/core` clipboard support
- All link and asset actions must be updated, similarly also check all the config files for changes:
  - `i18n.t` must be replaced with `i18n.global.t`
  - You may also have to update imports of `Utils` or other constants.
    Most imports have moved to stac-js.
    For example, `Utils.isObject` is now `isObject` and can be imported from `stac-js/src/utils.js`.
- It is not needed any longer to update the path to the `runtime-config.js`, the `pathPrefix` is added automatically in the build process.
- User stay logged in across sessions (for OpenID Connect only)
- CSS declarations have been updated to reuse existing variables in favor of hardcoding certain colors etc.
- `configureBasemap` accepts an additional parameter, the VueX Store (e.g. for different basemaps depending on the color mode).

### Removed

- CLI parameters for npm commands (e.g. `npm run build -- --catalogUrl="https://example.com"`) as they are not supported by Vite. Make sure to check your CI scripts and Docker files.
- Support for customizing `authConfig` through the root catalog has been removed. Use the STAC Authentication extension instead.

### Fixed

- Discover MapLibre styles from assets carrying the `style` role, as Portolan's spec defines, instead of a `portolan:styles` manifest the spec no longer defines. The default style is the asset that also carries the `default` role, falling back to a `portolan:styles` manifest's order and then to asset document order for catalogs published before that rule; manifest entries the asset scan misses are still merged in, so half-migrated catalogs keep all their styles
- Handle state of downloads better and confirm leaving the page when downloading
- Better error on request to the `/collections` or `.../items` endpoints
- Collection list on Global Item Search was empty in certain situations
- Show an error message when no operator is supported for a queryable
- Don't show an "unsupported" error when only Collection Search is supported by the API
- Remove download button for ZARR assets
- Fixed authentication for assets when authentication methods is not configured in STAC Browser

## [4.0.1][] - 2026-02-11

- Added a config option `footerLinks` to add links to the footer (e.g. imprint, privacy policy, etc.)
- Alphabetical sorting of badges
- Update F3D preview URL in F3D action plugin
- Prevent item and catalog cards from stretching to the entire grid width
- Prevent keywords from overlapping with temporal extent in item and catalog cards
- Improved list layout for catalogs/collections
- Fix map layer title detection for STAC Links
- Fix resolving auth and storage schemes
- Small UI improvements (e.g. icons, spacing)
- Updated dependencies and translations

## [4.0.0][] - 2025-12-15

**THIS IS A BREAKING RELEASE - MAKE SURE TO UPDATE ALL YOUR CONFIG FILES!**

- Migrated from Leaflet (and stac-layer) to OpenLayers (and ol-stac)
  - New layer switcher
  - Support for multiple projections
  - Support for more advanced basemaps (e.g. Vector Tiles) - make sure to update your `basemap.config.js`, see new documentation for details
  - Support for more web-map-link types (WMS, WMTS KVP & REST, XYZ, PMTiles)
  - Read additional metadata for better default COG rendering
  - New or updated config options: `displayPreview`, `displayOverview`, `buildTileUrlTemplate`, `getMapSourceOptions`, `crs`
  - Removed config options: `geoTiffResolution`, `maxPreviewsOnMap`
  - and much more...
- Integration of stac-js into the codecase
  - Allows for more flexibility in Link and Asset actions
- Improved layout / design:
  - New header design with custom logo option (please provide feedback, we plan an even better version for v5.0)
  - New grid system for the item and catalog cards
- Locales:
  - Added Polish
  - Updated locales for several languages
- Collection Search shows a map of the results
- Support showing GeoJSON assets on the map (with a detail view)
- Improved sorting behavious in search requests with some small UI tweaks
- Show license for catalogs, if provided
- Sort the languages in the chooser using the native names
- Improved request error handling, e.g. show server error messages from response
- **BREAKING:** Configuration (in `config.js`) - see the documentation for details:
  - Removed deprecated options and related functionality for `redirectLegacyUrls` and `stacProxyUrl`
  - Renamed `maxItemsPerPage` to `maxEntriesPerPage`
  - Split config option `itemsPerPage` into `searchResultsPerPage`, `itemsPerPage`, `collectionsPerPage`
  - `allowedDomains` accepts more patterns
  - Config option `preprocessSTAC` now receives a stac-js object as parameter
  - New config option `catalogImage` to provide an logo for the header
- **Deprecation:** CLI parameters for npm commands (e.g. `npm run build -- --catalogUrl="https://example.com"`) are deprecated and will be removed in v5 as they are not supported by Vite
- Bug fixes, for example:
  - Search results display order did not match API response order #621
  - Fix number formatting in international English #639
  - Fix compatibility for OGC APIs #646
  - Make popovers work on MacOS (Safari) #655
  - Show links to prev/next/latest versions if deprecated is not set
  - CSS improvements for catalog/collection list layout
  - Handle thumbnails von S3 storage better
  - Fixed geojson.io action
  - Fixed the ability to define custom logos in the header
  - Avoid language reset after data source selection
  - Fixed item asset rendering
  - Fixed downloading of assets with relative URLs
  - `file:local_path` is correctly applied in alternative download mode
  - Fix confusing number representation in bullet point listings
  - Removed command `i18n:report`, which was not working anymore
  - Fix the default basemap config
  - Show only storage schemes that actually apply

## [3.3.5][] - 2025-07-05

For releases prior to v4.0.0, please refer to the
[release notes in the GitHub Releases](https://github.com/radiantearth/stac-browser/releases).

[Unreleased]: https://github.com/portolan-sdi/portolan-browser/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/portolan-sdi/portolan-browser/releases/tag/v0.3.0
[0.2.0]: https://github.com/portolan-sdi/portolan-browser/releases/tag/v0.2.0
[0.1.0]: https://github.com/portolan-sdi/portolan-browser/releases/tag/v0.1.0
[5.1.0]: https://github.com/radiantearth/stac-browser/compare/v5.1.0-rc.1...v5.1.0
[5.1.0-rc.1]: https://github.com/radiantearth/stac-browser/compare/v5.0.0...v5.1.0-rc.1
[5.0.0]: https://github.com/radiantearth/stac-browser/compare/v5.0.0-rc.2...v5.0.0
[5.0.0-rc.2]: https://github.com/radiantearth/stac-browser/compare/v5.0.0-rc.1...v5.0.0-rc.2
[5.0.0-rc.1]: https://github.com/radiantearth/stac-browser/compare/v5.0.0-beta.1...v5.0.0-rc.1
[5.0.0-beta.1]: https://github.com/radiantearth/stac-browser/compare/v4.0.1...v5.0.0-beta.1
[4.0.1]: https://github.com/radiantearth/stac-browser/compare/v4.0.0...v4.0.1
[4.0.0]: https://github.com/radiantearth/stac-browser/compare/v3.3.5...v4.0.0
[3.3.5]: https://github.com/radiantearth/stac-browser/releases/tag/v3.3.5
