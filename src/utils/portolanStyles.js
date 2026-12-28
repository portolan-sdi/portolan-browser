import { toAbsolute } from 'stac-js/src/http.js';
import { isMediaType } from 'stac-js/src/mediatypes.js';

// Media types a MapLibre GL style may be published under. `application/json`
// is accepted because catalogs published before the media type was pinned use
// it, and an absent type is accepted because some writers omit it: the `style`
// role is the normative signal, and loadStyleJson still rejects anything that
// is not a GL v8 document.
const STYLE_MEDIA_TYPES = ['application/vnd.mapbox.style+json', 'application/json'];

// Style hrefs come from untrusted catalog JSON and are handed straight to
// fetch(), so restrict them to schemes a style can legitimately live on. This
// keeps `file:`, `data:`, `blob:` and `javascript:` out of the fetch.
const FETCHABLE_SCHEMES = ['http:', 'https:'];

// Works on stac-js Assets (which expose hasRole) and on bare STAC JSON alike,
// and tolerates a malformed `roles` of any shape.
function hasRole(asset, role) {
  if (typeof asset?.hasRole === 'function') {return asset.hasRole(role);}
  return Array.isArray(asset?.roles) && asset.roles.includes(role);
}

// core.md, "Visualization Styles": "each style MUST be registered as a
// collection-level asset carrying the `style` role … A client or agent
// discovers a collection's styles by filtering assets on that role, so no
// separate manifest is needed and this specification defines none."
export function isStyleAsset(asset) {
  // isMediaType handles a non-string type, media-type parameters and case;
  // the third argument allows an absent type.
  return hasRole(asset, 'style') && isMediaType(asset?.type ?? undefined, STYLE_MEDIA_TYPES, true);
}

function isFetchableHref(href) {
  if (typeof href !== 'string' || href.length === 0) {return false;}
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href);
  // Relative and protocol-relative hrefs resolve against the page origin.
  if (!scheme) {return true;}
  return FETCHABLE_SCHEMES.includes(`${scheme[1].toLowerCase()}:`);
}

// toAbsolute throws on a missing or unparseable href, and a style asset with
// no usable href must not take out discovery for the whole collection.
function absoluteHref(href, baseUrl) {
  if (typeof href !== 'string' || href.length === 0) {return null;}
  let absolute;
  try {
    absolute = toAbsolute(href, baseUrl);
  } catch {
    return null;
  }
  return isFetchableHref(absolute) ? absolute : null;
}

// stac-js Assets resolve their own href against the collection; a definition
// or an unresolvable href yields null, so fall back to explicit resolution.
function assetHref(asset, baseUrl) {
  const own = asset?.getAbsoluteUrl?.();
  if (typeof own === 'string' && isFetchableHref(own)) {return own;}
  return absoluteHref(asset?.href, baseUrl);
}

// Titles reach the DOM and commonPrefix, so they must be strings. The `styles/`
// prefix is stripped anchored — an unanchored strip would mangle a key like
// `basemap/styles/dark`.
function styleTitle(key, asset) {
  const title = asset?.title;
  if (typeof title === 'string' && title.length > 0) {return title;}
  return String(key).replace(/^styles\//, '');
}

// The single constructor for a style record, so the three discovery paths
// cannot drift apart. Returns null for anything not renderable.
function styleRecord(key, asset, href) {
  if (typeof key !== 'string' || key.length === 0 || !href) {return null;}
  return { name: key, title: styleTitle(key, asset), href };
}

// stac-js hydrates Collection.assets into {key: Asset}, so Object.entries
// yields the very Asset instances getAssets() returns, with their keys — and
// the same expression still works on bare STAC JSON.
function assetEntries(stac) {
  return stac?.assets ? Object.entries(stac.assets) : [];
}

function styleAssetEntries(stac) {
  return assetEntries(stac).filter(([, asset]) => isStyleAsset(asset));
}

// core.md: "when a collection provides more than one style, exactly one style
// asset MUST carry both `style` and `default` in its `roles`."
function defaultStyleAssetKey(stac) {
  const entry = styleAssetEntries(stac).find(([, asset]) => hasRole(asset, 'default'));
  return entry ? entry[0] : null;
}

// Styles declared the spec way: collection assets carrying the `style` role,
// in document order. Ordering precedence is applied by resolveStyles.
function stylesFromAssets(stac, baseUrl) {
  return styleAssetEntries(stac)
    .map(([key, asset]) => styleRecord(key, asset, assetHref(asset, baseUrl)))
    .filter(Boolean);
}

// Pre-spec Portolan catalogs listed their styles in a `portolan:styles`
// manifest instead of tagging the assets. The spec defines no manifest, so it
// is consulted only to fill in styles the asset scan did not already find —
// keeping already-published and half-migrated catalogs rendering.
function stylesFromLegacyManifest(stac, baseUrl) {
  const styleEntries = stac.properties?.['portolan:styles']
    || stac['portolan:styles']
    || [];

  if (!Array.isArray(styleEntries) || styleEntries.length === 0) {return [];}

  return styleEntries
    .map(entry => {
      if (typeof entry === 'string') {
        const asset = stac.assets?.[entry];
        if (!asset) {return null;}
        return styleRecord(entry, asset, assetHref(asset, baseUrl));
      }

      if (entry && typeof entry === 'object' && typeof entry.href === 'string') {
        const key = entry.name || entry.href;
        // The asset this entry is the manifest's name for, if the catalog
        // declares it both ways. Carried on the record so the merge can match
        // the two by the key they share rather than by their hrefs agreeing
        // character for character.
        const assetKey = `styles/${entry.name}`;
        const matchingAsset = stac.assets?.[assetKey];
        const record = styleRecord(String(key), matchingAsset, absoluteHref(entry.href, baseUrl));
        return record && matchingAsset ? { ...record, assetKey } : record;
      }

      return null;
    })
    .filter(Boolean);
}

function commonPrefix(strings) {
  if (strings.length === 0) {return '';}
  let prefix = strings[0];
  for (let i = 1; i < strings.length; i++) {
    while (!strings[i].startsWith(prefix)) {
      prefix = prefix.slice(0, -1);
      if (prefix.length === 0) {return '';}
    }
  }
  // Trim to last separator (space, dash, colon) so we don't cut mid-word
  const lastSep = Math.max(prefix.lastIndexOf(' '), prefix.lastIndexOf('—'), prefix.lastIndexOf('-'), prefix.lastIndexOf(':'));
  if (lastSep > 0) {prefix = prefix.slice(0, lastSep + 1);}
  else {prefix = '';}
  return prefix;
}

export function resolveStyles(stac) {
  if (!stac) {return [];}
  const baseUrl = stac.getAbsoluteUrl?.() || '';

  const fromAssets = stylesFromAssets(stac, baseUrl);
  const legacy = stylesFromLegacyManifest(stac, baseUrl);

  // Merge rather than replace. A half-migrated catalog can tag some styles as
  // assets while others are still only named in the manifest; letting a single
  // tagged asset suppress the manifest would silently drop the rest.
  //
  // The two sources name the same style differently: an asset by its key
  // ("styles/default"), a manifest entry by `entry.name` ("default"). Deduping
  // on the name alone therefore never matches, and a collection that declares
  // its styles both ways — which is what a half-migrated catalog looks like —
  // gets every style listed twice. So a manifest entry is the same style as an
  // asset when it names it, when it points at it, or when its resolved href is
  // the same. Matching on the name it implies as well as on the href matters
  // because the two hrefs need only differ by a query string to slip past.
  const seen = new Set(fromAssets.flatMap(s => [s.name, s.href]));
  const styles = fromAssets.concat(
    legacy.filter(s => !seen.has(s.name) && !seen.has(s.assetKey) && !seen.has(s.href))
  );
  if (styles.length === 0) {return [];}

  // Ordering precedence, strongest first:
  //   1. the asset carrying the `default` role — the spec's signal
  //   2. the legacy `portolan:styles` manifest order — the publisher curated it
  //   3. asset document order — which STAC does not actually guarantee
  //
  // Manifest order is applied as a stable sort, so styles the manifest does
  // not list keep their relative document order behind the ones it does.
  if (legacy.length > 0) {
    // Ranked by every key a manifest entry can be recognised by, for the same
    // reason the dedupe is: when a style is declared both ways the surviving
    // record is the asset one, whose name the manifest never uses. First
    // mention wins, so a manifest that lists a style twice does not reorder
    // everything after it.
    const rank = new Map();
    legacy.forEach((style, index) => {
      for (const key of [style.assetKey, style.name, style.href]) {
        if (key && !rank.has(key)) {rank.set(key, index);}
      }
    });
    const last = Number.MAX_SAFE_INTEGER;
    const rankOf = style => rank.get(style.name) ?? rank.get(style.href) ?? last;
    styles.sort((a, b) => rankOf(a) - rankOf(b));
  }

  const defaultName = defaultStyleAssetKey(stac);
  if (defaultName) {
    const index = styles.findIndex(s => s.name === defaultName);
    if (index > 0) {styles.unshift(...styles.splice(index, 1));}
  }

  if (styles.length > 1) {
    const prefix = commonPrefix(styles.map(s => s.title));
    if (prefix.length > 0) {
      return styles.map(s => ({ ...s, title: s.title.slice(prefix.length) }));
    }
  }

  return styles;
}

// Layout properties in which MapLibre still honours the legacy `{token}` form.
const TOKEN_PROPERTIES = ['text-field', 'icon-image'];
const TOKEN_PATTERN = /\{([^{}]+)\}/g;

/**
 * Feature attribute names a style reads, as a sorted array.
 *
 * A style authored against vector tiles gets its attributes from the tiles.
 * When the same style is bound to a GeoParquet-backed geojson source instead,
 * those attributes have to be read out of the parquet file — and the reader
 * prunes columns aggressively, so it needs to be told which ones matter.
 *
 * Two syntaxes are recognised:
 *
 *   - **Expressions** — `["get", <field>]` and `["has", <field>]`, wherever
 *     they appear (paint, layout, filter, nested inside `match`/`step`/`case`).
 *   - **Tokens** — `"text-field": "{naam}"`, which MapLibre expands to
 *     `["concat", ["get", "naam"]]`. Only scanned inside the layout properties
 *     where MapLibre honours it (see TOKEN_PROPERTIES), so a stray brace in an
 *     unrelated string can't invent a column. Seven of the published Portolan
 *     styles reference their label attribute exclusively this way.
 *
 * MapLibre's deprecated legacy *filter* form (`["==", "naam", "Utrecht"]`) is
 * still not recognised: telling its property operand apart from a literal is
 * ambiguous, and Portolan styles are expression-based (formats.md pins
 * MapLibre GL style spec v8). Note the consequence is more severe than for a
 * missed paint field — a filter that matches nothing removes the features
 * altogether, rather than falling back to default paint.
 */
export function extractStyleFields(glStyle) {
  const fields = new Set();

  // Iterative rather than recursive: a style is JSON.parse output, so it can
  // nest as deeply as the document does, and V8's parser is iterative where a
  // recursive walk would blow the stack.
  const walkExpressions = (root) => {
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (Array.isArray(node)) {
        const [op, arg] = node;
        if ((op === 'get' || op === 'has') && typeof arg === 'string' && node.length === 2) {
          // The 2-argument form reads the feature's own properties. The
          // 3-argument form (`["get", key, object]`) indexes into some other
          // object, so the key is not a feature attribute.
          fields.add(arg);
          continue;
        }
        for (const item of node) {stack.push(item);}
        continue;
      }
      if (node && typeof node === 'object') {
        for (const value of Object.values(node)) {stack.push(value);}
      }
    }
  };

  // Tokens can sit directly in the property (`"{naam}"`), be interpolated into
  // a longer label (`"{naam} ({code})"`), or appear in a `format` array's
  // string sections, so every string leaf of the subtree is scanned.
  const walkTokens = (root) => {
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (typeof node === 'string') {
        for (const match of node.matchAll(TOKEN_PATTERN)) {fields.add(match[1]);}
        continue;
      }
      if (Array.isArray(node)) {
        for (const item of node) {stack.push(item);}
        continue;
      }
      if (node && typeof node === 'object') {
        for (const value of Object.values(node)) {stack.push(value);}
      }
    }
  };

  for (const layer of glStyle?.layers || []) {
    walkExpressions(layer.paint);
    walkExpressions(layer.layout);
    walkExpressions(layer.filter);
    for (const property of TOKEN_PROPERTIES) {
      walkTokens(layer.layout?.[property]);
    }
  }

  return [...fields].sort();
}

// The Multi* partner of each simple geometry type. A vector tile reports
// `Polygon` for a multipolygon, because MVT has no multi geometries: a
// multipart feature is one feature with several rings. GeoJSON reports
// `MultiPolygon`. So a style layer authored against the collection's tiles,
// and filtered on the geometry type, matches nothing at all once the same data
// arrives as a working set of GeoJSON features.
const MULTI_GEOMETRY_TYPE = {
  Point: 'MultiPoint',
  LineString: 'MultiLineString',
  Polygon: 'MultiPolygon',
};

// The partner of a Multi* type, so a filter written either way accepts both.
const SIMPLE_GEOMETRY_TYPE = Object.fromEntries(
  Object.entries(MULTI_GEOMETRY_TYPE).map(([simple, multi]) => [multi, simple]),
);

const GEOMETRY_TYPE_PARTNER = { ...MULTI_GEOMETRY_TYPE, ...SIMPLE_GEOMETRY_TYPE };

// Whether an expression reads the geometry type: `["geometry-type"]`, or the
// legacy `$type` operand a filter may still use.
function readsGeometryType(node) {
  if (Array.isArray(node)) {return node.length === 1 && node[0] === 'geometry-type';}
  return node === '$type';
}

/**
 * A style filter rewritten so every geometry-type test accepts the Multi*
 * partner of the type it names, and the simple partner of a Multi* type.
 *
 * Applied when a style authored against a collection's vector tiles is bound to
 * the same data as GeoJSON — see StacMapLayer.applyGlStyle. Both equality forms
 * are rewritten, `["==", ["geometry-type"], "Polygon"]` and the legacy
 * `["==", "$type", "Polygon"]`, and so is `["in", ...]` over a list of types.
 * `!=` is rewritten to exclude both members of the pair, because a filter that
 * keeps everything but polygons must keep everything but multipolygons too.
 * Anything else passes through untouched: a filter this cannot read is a filter
 * it must not change.
 *
 * Returns a new filter; the input is never mutated.
 */
export function acceptMultiGeometries(filter) {
  if (!Array.isArray(filter) || filter.length === 0) {return filter;}
  const [op, ...rest] = filter;

  if ((op === '==' || op === '!=') && rest.length === 2 && readsGeometryType(rest[0])) {
    const partner = GEOMETRY_TYPE_PARTNER[rest[1]];
    if (!partner) {return filter;}
    const match = type => [op, rest[0], type];
    // `==` becomes "either of the pair"; `!=` becomes "neither of the pair".
    return [op === '==' ? 'any' : 'all', match(rest[1]), match(partner)];
  }

  if (op === 'in' && rest.length >= 2 && readsGeometryType(rest[0])) {
    const types = new Set(rest.slice(1));
    for (const type of rest.slice(1)) {
      const partner = GEOMETRY_TYPE_PARTNER[type];
      if (partner) {types.add(partner);}
    }
    return ['in', rest[0], ...types];
  }

  // A combinator ('any', 'all', '!') carries filters of its own. Every other
  // array is an expression whose members are values, and walking into those
  // would rewrite an operand that only looks like a filter.
  if (op === 'any' || op === 'all' || op === '!') {
    return [op, ...rest.map(acceptMultiGeometries)];
  }
  return filter;
}

/**
 * The geometry types a filter can accept, or null when it tests none.
 *
 * Reads only the forms `acceptMultiGeometries` writes and the ones it reads.
 * A filter it cannot follow returns null, which the caller reads as "this
 * layer may draw anything".
 */
export function geometryTypesOf(filter) {
  if (!Array.isArray(filter) || filter.length === 0) {return null;}
  const [op, ...rest] = filter;

  if (op === '==' && rest.length === 2 && readsGeometryType(rest[0])) {
    return new Set([rest[1]]);
  }
  if (op === 'in' && rest.length >= 2 && readsGeometryType(rest[0])) {
    return new Set(rest.slice(1));
  }
  if (op === 'any' || op === 'all') {
    const parts = rest.map(geometryTypesOf);
    // Under `any` a layer draws a type if some branch accepts it. Under `all`
    // every branch must, and a branch that tests no type constrains nothing.
    const tested = parts.filter(Boolean);
    if (tested.length === 0) {return null;}
    if (op === 'any') {
      // A branch that tests no type lets anything through, so the union is
      // unbounded.
      if (tested.length < parts.length) {return null;}
      return new Set(tested.flatMap(set => [...set]));
    }
    return tested.reduce((kept, set) => new Set([...kept].filter(t => set.has(t))));
  }
  return null;
}

// The zoom range MapLibre itself allows a layer.
const MIN_STYLE_ZOOM = 0;
const MAX_STYLE_ZOOM = 24;

/**
 * The zoom band to give a layer bound to GeoJSON in place of vector tiles.
 *
 * A collection's style bands its layers by zoom when its tiles generalize the
 * data: points below the cut, polygons above it, because a tile at a low zoom
 * carries no polygon worth drawing. GeoJSON carries the real geometry at every
 * zoom, so the band is the pyramid's and not the data's.
 *
 * The band is freed only when the layers that can paint the set leave a zoom
 * with nothing drawn at all. A style whose bands already cover every zoom is a
 * real choice between things the data has, and it is left alone.
 *
 * Returns the layer itself when nothing changes.
 *
 * @param {object} layer a style layer, already mapped to the GeoJSON source
 * @param {object[]} siblings every layer of that same source, this one included
 * @param {Set<string>} present the geometry types the set actually holds
 */
export function unbandGeojsonLayer(layer, siblings, present) {
  const banded = layer.minzoom !== undefined || layer.maxzoom !== undefined;
  if (!banded || !(present?.size > 0)) {return layer;}

  // A layer that tests no geometry type can draw anything, so it counts as
  // painting the set.
  const paintsTheSet = (one) => {
    const types = geometryTypesOf(one.filter);
    return types === null || [...types].some(type => present.has(type));
  };
  if (!paintsTheSet(layer)) {return layer;}

  // The zooms that at least one of those layers covers.
  const bands = siblings.filter(paintsTheSet)
    .map(one => [one.minzoom ?? MIN_STYLE_ZOOM, one.maxzoom ?? MAX_STYLE_ZOOM])
    .sort((a, b) => a[0] - b[0]);
  let reached = MIN_STYLE_ZOOM;
  for (const [from, to] of bands) {
    if (from > reached) {break;}
    reached = Math.max(reached, to);
  }
  if (reached >= MAX_STYLE_ZOOM) {return layer;}

  const freed = { ...layer };
  delete freed.minzoom;
  delete freed.maxzoom;
  return freed;
}

// The paint property each layer type colours its features with. A symbol layer
// is left out: its colour paints a label, not a class of features.
const LEGEND_COLOR_PROPERTIES = {
  fill: 'fill-color',
  circle: 'circle-color',
  line: 'line-color',
};

// The layer types that draw a feature as an area. A line layer over the same
// features is then the outline of that area.
const AREA_TYPES = new Set(['fill', 'circle']);

function layerColor(layer) {
  return layer?.paint?.[LEGEND_COLOR_PROPERTIES[layer?.type]];
}

// The features a layer draws, as the source and the layer inside it. Two
// layers with the same key draw the same features.
function featureKey(layer) {
  return `${layer?.source ?? ''}\u0000${layer?.['source-layer'] ?? ''}`;
}

/**
 * True when a fill or circle layer draws the same features as `layer`.
 *
 * A line layer is one of two things. It is the feature itself, as in a road
 * network or a cycle network, and then it is the only layer that can carry the
 * legend. Or it is the outline of a fill, and then the fill already describes
 * these features. A second legend for the outline repeats the first, and its
 * colours often say something else, such as one grey for every border.
 *
 * The area layer must hold a colour of its own. A fill with only an opacity is
 * there to catch a click, and it describes nothing, so its outline keeps the
 * legend.
 *
 * The test reads a source layer as one set of features. A source layer that
 * mixes polygons and lines breaks that, and the fill then takes the legend.
 * A Portolan style draws one collection, so this does not arise.
 */
function outlinesAnArea(layer, layers) {
  const key = featureKey(layer);
  return layers.some(other => AREA_TYPES.has(other?.type)
    && layerColor(other) !== undefined
    && featureKey(other) === key);
}

function isLegendCandidate(layer, layers) {
  if (!LEGEND_COLOR_PROPERTIES[layer?.type]) {return false;}
  if (layer.type === 'line' && outlinesAnArea(layer, layers)) {return false;}
  return true;
}

// The style names its own swatch, because a layer id is written for the
// renderer. Catalog JSON supplies both, so neither is a string by right.
function constantLabel(glStyle, layer) {
  const name = glStyle?.name;
  if (typeof name === 'string' && name.trim()) {return name;}
  const id = layer?.id;
  return typeof id === 'string' && id.trim() ? id : null;
}

// An entry with no `shape` draws as an area swatch. Both legend producers
// default to that, so only a line states its shape. A stroke is the one mark
// a box swatch describes wrongly.
function withShape(items, layer) {
  if (layer?.type !== 'line') {return items;}
  return items.map(item => ({ ...item, shape: 'line' }));
}

// MapLibre's own defaults when a layer declares no zoom range.
const MIN_ZOOM = 0;
const MAX_ZOOM = 24;

function layerDrawnAt(layer, zoom) {
  const min = typeof layer.minzoom === 'number' ? layer.minzoom : MIN_ZOOM;
  const max = typeof layer.maxzoom === 'number' ? layer.maxzoom : MAX_ZOOM;
  // Half-open, as MapLibre treats it: a layer stops drawing AT its maxzoom.
  return zoom >= min && zoom < max;
}

// A ramp may be wrapped in a zoom step, which selects between whole ramps:
//
//   ["step", ["zoom"], <ramp below z3>, 3, <ramp from z3>]
//
// A tiled aggregate needs this, because its coarse cells hold larger counts
// than its fine ones, so one set of breaks cannot describe both. The wrapper
// is not a ramp, and reading it as one puts the inner arrays where the colours
// belong. Return the branch that applies at `zoom` instead.
//
// Bounded rather than open recursion: the input is catalog JSON, and a style
// that nests zoom steps without end must not take out the legend.
function resolveZoomBranch(expression, zoom, depth = 0) {
  if (depth > 4 || !Array.isArray(expression) || expression[0] !== 'step') {return expression;}
  const input = expression[1];
  if (!Array.isArray(input) || input[0] !== 'zoom' || input.length !== 1) {return expression;}

  let branch = expression[2];
  for (let i = 3; i < expression.length - 1; i += 2) {
    if (zoom >= expression[i]) {branch = expression[i + 1];}
    else {break;}
  }
  return resolveZoomBranch(branch, zoom, depth + 1);
}

// Every swatch reaches the DOM as a CSS colour, so a legend is emitted only
// when each of its colours is a string. An entry that is still an expression
// means the shape was not understood, and a wrong legend is worse than none.
function legendOf(items) {
  return items.every(item => typeof item.color === 'string') ? items : [];
}

function legendFromColor(color) {
  if (!Array.isArray(color)) {return [];}

  if (color[0] === 'step') {
    // ["step", <input>, defaultColor, stop1, color1, stop2, color2, ...]
    const items = [];
    const stops = color.slice(3);
    items.push({ color: color[2], label: `< ${stops[0]}` });
    for (let i = 0; i < stops.length; i += 2) {
      const value = stops[i];
      const nextValue = stops[i + 2];
      items.push({
        color: stops[i + 1],
        label: nextValue != null ? `${value}–${nextValue}` : `${value}+`,
      });
    }
    return legendOf(items);
  }

  if (color[0] === 'match') {
    // ["match", <input>, val1, color1, val2, color2, ..., fallback]
    const items = [];
    const pairs = color.slice(2, -1);
    for (let i = 0; i < pairs.length; i += 2) {
      items.push({ color: pairs[i + 1], label: String(pairs[i]) });
    }
    return legendOf(items);
  }

  return [];
}

/**
 * Legend entries for the data the map draws at `zoom`, as {color, label}.
 *
 * A style draws one collection through several layers, each covering its own
 * zoom range — an aggregate fill at low zoom, the features themselves as
 * circles further in. The legend describes whichever of them the map is
 * drawing now, so it takes the zoom and is recomputed when the zoom changes.
 */
export function extractLegend(glStyle, zoom = MIN_ZOOM) {
  const layers = glStyle?.layers;
  if (!Array.isArray(layers)) {return [];}

  const candidates = layers.filter(layer => isLegendCandidate(layer, layers));
  const drawn = candidates.filter(layer => layerDrawnAt(layer, zoom));
  // The layers drawn at this zoom come first. The rest still follow, so a
  // style whose zoom ranges leave a gap gets a legend rather than nothing.
  const ordered = drawn.concat(candidates);

  // A ramp names the classes it colours, so it is the legend wherever a style
  // holds one. The constant pass below runs only when no ramp resolves.
  for (const layer of ordered) {
    const items = legendFromColor(resolveZoomBranch(layerColor(layer), zoom));
    if (items.length > 0) {return withShape(items, layer);}
  }

  // Most catalog styles paint one constant colour. One swatch then says which
  // colour on the map is this collection, which a stack of layers needs.
  //
  // A constant states a colour and names nothing, so it must come from a layer
  // the map draws. A swatch off a layer that starts at another zoom would name
  // a colour that is nowhere on the screen, which is worse than no legend.
  // Where the style draws no layer at all, every candidate is read again, as
  // the ramp pass does.
  //
  // The first drawn constant wins. A style that gives each class its own layer
  // and a constant colour therefore shows only the first of those colours.
  // A style of that shape needs a `match` expression to legend in full.
  for (const layer of (drawn.length > 0 ? drawn : candidates)) {
    const color = resolveZoomBranch(layerColor(layer), zoom);
    const label = constantLabel(glStyle, layer);
    if (typeof color !== 'string' || !label) {continue;}
    return withShape([{ color, label }], layer);
  }
  return [];
}

export async function loadStyleJson(href) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(href, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Failed to fetch style: ${response.status} ${href}`);
    }
    // The signal stays armed across the body read: clearing it once the
    // headers arrive leaves response.json() unbounded, so a slow-drip or
    // endless body could buffer without limit.
    const data = await response.json();
    if (!data || data.version !== 8) {
      throw new Error(`Invalid Mapbox GL style (version !== 8) at ${href}`);
    }
    return data;
  } finally {
    clearTimeout(timeout);
  }
}
