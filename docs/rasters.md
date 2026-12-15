# Raster rendering <!-- omit in toc -->

Portolan Browser decodes Cloud-Optimized GeoTIFF assets in the browser through
[deck.gl-geotiff](https://github.com/developmentseed/deck.gl-raster). The colour of every pixel is
then decided from the STAC metadata alone. This page records where that colour comes from.

The same colouring rules apply to a Zarr store, which the browser draws through
[deck.gl-zarr](https://developmentseed.org/deck.gl-raster/api/deck-gl-zarr/). See
[Zarr on the map](./zarr.md) for what a Zarr store needs beyond its colours.

These rules do not apply to a raster that a tile server renders. See
[Server-rendered rasters](#server-rendered-rasters).

## Table of contents <!-- omit in toc -->

- [Server-rendered rasters](#server-rendered-rasters)
- [Precedence](#precedence)
- [Class colour hints](#class-colour-hints)
- [Colormaps in a render](#colormaps-in-a-render)
  - [Discrete colormap](#discrete-colormap)
  - [Interval list](#interval-list)
  - [Linear stops](#linear-stops)
- [Legend](#legend)

## Server-rendered rasters

The central Portolan tile server can render tiles for COGs, COG mosaics and Zarr stores. Where it
renders an asset, the map adds a MapLibre raster source for those XYZ tiles instead of decoding the
file. The colours are then the server's. The preset that the server rendered decides them, and the
rules below describe nothing the reader sees.

The browser finds those tilesets through the `by_raster_href` map of the server's lookup document,
which keys them by the source URL. That key is the asset's own href for a COG or a Zarr store, and
the collection's item mirror for a collection-wide mosaic. The browser reads the TileJSON of one
preset before it ranks anything. A tileset that does not resolve to usable tiles then leaves the
browser to decode the file as before. See
[tileServerUrl](./options.md#tileserverurl) for the routes and for switching this off.

A mosaic renders a whole collection rather than one asset, so it draws beside the collection's
overview rather than in place of it. The overview is the low-zoom tier of the same ladder.

The browser reads a collection's mirror from the role `collection-mirror` first, and then from the
keys `geoparquet-items`, `items` and `quads` or the role `stac-items`. The server resolves it the
same way. Real catalogs do key their mirror correctly while they role it wrongly, and a browser
that read the role alone left served mosaics undrawn.

A collection of imagery with no served mosaic draws its scene footprints from that mirror. The
map says so, and names opening a scene as the way to its pixels.

The **Scenes** mode of the item table's toolbar searches a collection of imagery that has a mirror.
A reader draws one scene at a time from the answer. Whether the mode offers a per-scene layer
depends on the mosaic. See
[Scene layers and a served mosaic](./scene-search.md#scene-layers-and-a-served-mosaic).

Where the mosaic does draw, the item footprints draw over it as thin outlines. They come from the
same mirror the mosaic is keyed by, so the outlines and the pixels agree about which items the
collection has. A click opens the item the reader pointed at, from the `self` link of its own row.
The layer picker lists a row for the tier. A reader who wants the imagery alone switches the
outlines off there.

The tier starts nine zoom levels under the mosaic's `maxzoom`, and never under its `minzoom`. The
service derives that maximum from the items' ground resolution. At the zoom where the tier starts,
a scene covers enough of the screen to see and to click. The tier ladder in `@cngeo/stac` puts its own
footprints at the same place, three levels under the zoom where item pixels take over.

A tileset whose TileJSON holds it back from low zooms draws nothing there. The map says which zoom
its tiles start at rather than leaving a blank. Another tier can draw at that zoom instead: an
overview below the mosaic, and item COGs above it. A later raster layer makes that choice, and this
version does not.

## Precedence

The browser resolves the colouring of each COG asset in this order.

1. **Colour hints on the asset's own classes.** Where the first band of the asset holds
   `classification:classes` and every class resolves to a colour or to transparent, the browser
   builds a discrete colormap from the `color_hint` values. A render that lists the asset still
   supplies the layer title and the nodata values, and the browser ignores its colormap and its
   `bidx`. The hints describe band 1, so the browser reads band 1.
2. **A render that lists the asset.** The browser applies the `colormap` or `colormap_name`,
   `rescale`, `nodata`, and `bidx` fields of the first render whose `assets` list holds the asset key.
3. **The first declared render.** Where every render omits the asset, the browser reuses the first
   render in declaration order and stretches it to the band statistics of the asset.

An asset that matches none of these draws through the `viridis` ramp.

Class hints come first because they colour the pixels and name the classes at once. A categorical
mask then draws correctly in a catalog whose items carry no `renders` at all.

## Class colour hints

The [classification extension](https://github.com/stac-extensions/classification) describes the
values of a categorical raster. The browser reads the classes from `bands[0]` of the asset, from
`raster:bands[0]` for a STAC 1.0 asset, or from the asset itself.

```json
{
  "type": "image/tiff; application=geotiff; profile=cloud-optimized",
  "title": "3-class semantic mask",
  "raster:bands": [
    {
      "data_type": "uint8",
      "classification:classes": [
        { "value": 0, "name": "background", "color_hint": "000000" },
        { "value": 1, "name": "field", "color_hint": "009E73" },
        { "value": 2, "name": "boundary", "color_hint": "D55E00" }
      ]
    }
  ]
}
```

A `color_hint` is six hexadecimal digits without a leading `#`, as the extension defines it. The
match is exact. A class that sets `nodata` to `true` draws transparent. Classes named `background`,
`nodata`, `no_data`, or `no-data` also draw transparent, whatever their case. The class whose value
matches the `nodata` of the band draws transparent too. A transparent class needs no hint.

The browser reads the `nodata` flag of the class first. The class states the rule itself. The names
and the band value stay as a fallback for a catalog that writes no flag.

Every other class must carry a readable hint and a numeric `value`. One class without either sends
the whole asset to the render rules below. Partial hints cannot colour a mask. The browser would draw
a transparent hole for each class it cannot read, and it would ignore the render that colours those
classes correctly.

## Colormaps in a render

The [render extension](https://github.com/stac-extensions/render) specifies a colormap for one or
more assets. `colormap_name` selects a built-in ramp. `colormap` holds an explicit table, in any of
three forms.

### Discrete colormap

An object whose keys are pixel values and whose values are `[r, g, b]` or `[r, g, b, a]`. This is
the form the render extension documents, and the form titiler consumes. A key is a decimal integer.
A channel is an integer from 0 to 255.

```json
{
  "renders": {
    "labels": {
      "title": "3-class labels",
      "assets": ["semantic_3class_mask"],
      "rescale": [[0, 2]],
      "nodata": [0],
      "colormap": { "1": [0, 158, 115, 255], "2": [213, 94, 0, 255] }
    }
  }
}
```

The lookup reads the pixel value itself rather than the position of that value within `rescale`. A
value that the table omits draws transparent, as a nodata value does. An entry with an alpha of `0`
also draws transparent. Where the entry gives three channels, the browser reads the pixel as opaque.

### Interval list

A list of `[[min, max], [r, g, b(, a)]]` pairs, which is titiler's other discrete form. A pixel takes
the colour of the interval where `min <= value < max`. The interval with the highest `max` also
accepts a pixel equal to that `max`. The parser sorts the list, so write order does not matter.

The intervals must not overlap, and every `min` must be below its `max`. The browser rejects a list
that breaks either rule and falls back to the ramp. rio-tiler paints the last matching interval of an
overlapping pair, which the browser cannot reproduce, so it declines to guess and draw a different
map from the tile server.

```json
{
  "colormap": [
    [[0, 10], [255, 0, 0]],
    [[10, 20], [0, 255, 0]]
  ]
}
```

### Linear stops

A list of `[t, [r, g, b]]` stops, where `t` runs from 0 to 1 across the `rescale` range. The browser
interpolates between the stops, which suits a continuous band such as a distance map.

```json
{
  "colormap": [[0, [255, 0, 238]], [1, [0, 255, 0]]]
}
```

A colormap that the browser cannot parse falls back to the `viridis` ramp. The parser also rejects
a colormap of more than 1024 entries, because a catalog supplies untrusted input.

## Legend

The layer control lists one row per class under a raster layer that draws from a discrete colormap or
from class colour hints. Each row shows the swatch and the class name. The names come from
`classification:classes` whichever preceding rule chose the colours. A mask with named classes and
colours from a render still gets a named legend. Where the classes define no name for a
value, the row shows the pixel value instead. An interval row shows its range. A continuous ramp gets
no rows, because a list of swatches cannot describe one.

A row appears only for a colour the map draws. The browser leaves out a fully transparent entry, and
an entry whose value the render lists as `nodata`.

The list stops at 32 rows, and a row label stops at 64 characters.
