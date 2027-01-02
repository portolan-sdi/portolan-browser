<template>
  <section v-if="zarrAssets.length > 0" class="zarr-viewer table-drawer" :class="{ shut: !open }">
    <div class="zarr-header drawer-bar">
      <button
        type="button" class="icon-btn drawer-fold" :aria-expanded="open ? 'true' : 'false'"
        aria-controls="zarr-drawer-body"
        :title="open ? $t('zarrViewer.hidePanel') : $t('zarrViewer.showPanel')"
        @click="open = !open"
      >
        <BIconChevronDown class="chev" :class="{ shut: !open }" aria-hidden="true" />
      </button>
      <span class="zarr-title">{{ $t('zarrViewer.title') }}</span>
      <select
        v-if="zarrAssets.length > 1"
        :value="selectedAsset?.getKey()"
        class="form-select form-select-sm zarr-asset-select"
        :aria-label="$t('zarrViewer.chooseStore')"
        @change="selectedAssetKey = $event.target.value"
      >
        <option v-for="asset in zarrAssets" :key="asset.getKey()" :value="asset.getKey()">
          {{ asset.title || asset.getKey() }}
        </option>
      </select>
      <span class="grow" />
      <div class="zarr-toolbar">
        <input
          v-model="search" type="search"
          class="form-control form-control-sm zarr-search"
          :placeholder="$t('zarrViewer.searchVariables')"
          :aria-label="$t('zarrViewer.searchVariables')"
        >
      </div>
    </div>
    <b-collapse id="zarr-drawer-body" v-model="open" class="drawer-body">
      <div class="zarr-body">
        <div class="zarr-variables">
          <p v-if="groups.length === 0" class="zarr-empty text-muted">{{ emptyNote }}</p>
          <div v-for="group in groups" :key="group.key" class="zarr-group">
            <h3 class="zarr-group-title">{{ group.title }}</h3>
            <button
              v-for="row in group.rows" :key="row.name"
              type="button" class="zarr-row"
              :class="{ selected: row.name === selectedVariable, refused: Boolean(row.refusal) }"
              :disabled="Boolean(row.refusal)"
              :aria-pressed="row.name === selectedVariable ? 'true' : 'false'"
              @click="selectVariable(row.name)"
            >
              <span class="zarr-row-head">
                <span class="zarr-row-name">{{ row.label }}</span>
                <span v-if="row.level" class="zarr-row-level">{{ row.level }}</span>
                <span v-if="row.unit" class="zarr-row-unit">{{ row.unit }}</span>
                <span v-if="row.chip" class="pb-mark readiness-chip">{{ row.chip }}</span>
              </span>
              <span v-if="row.reason" class="zarr-row-reason">{{ row.reason }}</span>
            </button>
          </div>
        </div>
        <div class="zarr-side">
          <section v-if="pinDimensions.length > 0" class="zarr-pins">
            <h3 class="zarr-side-title">{{ $t('zarrViewer.pins') }}</h3>
            <div v-for="dim in pinDimensions" :key="dim.name" class="zarr-pin">
              <label class="zarr-pin-label" :for="`zarr-pin-${dim.name}`">{{ dim.label }}</label>
              <select
                v-if="dim.values"
                :id="`zarr-pin-${dim.name}`"
                class="form-select form-select-sm zarr-pin-select"
                :value="dim.index"
                @change="setPin(dim.name, Number($event.target.value))"
              >
                <option v-for="(value, index) in dim.values" :key="index" :value="index">
                  {{ value }}
                </option>
              </select>
              <template v-else>
                <!-- Counted from one, because "208 of 209" reads as an
                     off-by-one to everyone who is not holding the array. The
                     pin itself stays the zero-based index the renderer takes.
                     Empty means the latest, which is the only honest reading
                     an axis of unknown length can open on; clearing the box
                     goes back to it. -->
                <input
                  :id="`zarr-pin-${dim.name}`"
                  type="number" min="1" :max="dim.size != null ? dim.size : undefined"
                  class="form-control form-control-sm zarr-pin-index"
                  :value="dim.index < 0 ? '' : dim.index + 1"
                  :placeholder="$t('zarrViewer.latest')"
                  @change="setPinFromBox(dim.name, $event)"
                >
                <span v-if="dim.size != null" class="zarr-pin-of">
                  {{ $t('zarrViewer.ofCount', { count: formatted(dim.size) }) }}
                </span>
              </template>
            </div>
          </section>
          <section v-if="chunkRows.length > 0" class="zarr-chunking">
            <h3 class="zarr-side-title">{{ $t('zarrViewer.optimizedFor') }}</h3>
            <p v-if="heavyNotice" class="readiness-notice">{{ heavyNotice }}</p>
            <div class="table-responsive">
              <table class="table table-sm zarr-chunk-table">
                <thead>
                  <tr>
                    <th scope="col">{{ $t('zarrViewer.variable') }}</th>
                    <th scope="col">{{ $t('zarrViewer.chunkShape') }}</th>
                    <th scope="col">{{ $t('zarrViewer.arrayShape') }}</th>
                    <th scope="col" class="text-end">{{ $t('zarrViewer.tileRead') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in chunkRows" :key="row.key">
                    <td class="zarr-chunk-name">{{ row.name }}</td>
                    <td>{{ row.chunks }}</td>
                    <td>{{ row.shape }}</td>
                    <td class="text-end">{{ row.factor }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    </b-collapse>
  </section>
</template>

<script>
// The Zarr drawer: what a store holds and how it is laid out, read from its
// STAC metadata alone.
//
// Nothing here opens a store or makes a request. A Zarr store names dozens of
// variables across several non-spatial axes, and a reader who only wants to
// find "2 metre temperature at the latest forecast hour" should not have to
// switch 25 layer rows on to get there. So the rows are grouped by the CF
// `standard_name` they share, the level that tells siblings apart is spelled
// out beside each one, and the axes the renderer pins are shown as the pins
// they are.
//
// The readiness marks are the same claim EntityPanel's chip makes, one scale
// down: `zarrVariableRefusal` per row, `zarrDisplayReadiness` for the store.
// Neither is recomputed here from the raw JSON, so a row and the panel above
// it cannot name different reasons for one store.
//
// ## The emitted selection
//
// `selection-change` carries `{ asset, variable, pins }`. The map consumes it
// through the page: see StacMapLayer.setZarrSelection, which is what turns it
// into the variable that is drawn and the slice it is drawn at. The contract:
//
//  - `asset` is the key of the store the selection belongs to. A collection
//    may publish several, and the drawer shows one at a time, so a variable
//    name alone would not say which store it came out of. The map resolves it
//    through the dedupe's alias keys, because its own survivor of a duplicate
//    pair may not be the one this drawer picked (see dedupeZarrAssets).
//  - `variable` is the `cube:variables` key, or null when no variable of the
//    store can be drawn. Never a component object.
//  - `pins` is `{ [dimensionName]: { index, value? } }`, one entry per
//    non-spatial, non-band axis of that variable, in no particular order.
//    `index` is a plain number, which a consumer uses as-is; `value` is
//    present only for an axis whose `cube:dimensions` entry lists literal
//    `values`, and is that list's entry at `index`.
//  - `moved: true` marks a pin whose slice the reader named. A pin without it
//    is the default for that axis, reported so the panel and the map agree
//    about every axis rather than only the touched ones. Asking for "the
//    latest" — which is what clearing the index box does — is not naming a
//    slice, so it carries no mark. The field is load-bearing, not advisory:
//    the map's step-back off an unwritten head slice skips an axis that
//    carries it, so a consumer that drops the field on its way through widens
//    that walk onto axes the reader named — moving their chosen slice out from
//    under them — rather than narrowing it. Preserve it, whole, per pin.
//  - `index` is absolute from the start of the axis, except for the one
//    sentinel: **-1 means the last index**, for an axis whose length the
//    metadata does not give (dynamical.org writes `init_time.size: null` on a
//    growing archive). A consumer resolves -1 against the opened array's real
//    shape. Defaulting such an axis to 0 would pin the *oldest* init time
//    while claiming to show the latest, so the panel says "latest" and means
//    it rather than guessing a number.
//
// The event fires only when that object actually changes: each one is a layer
// rebuild on the map, so an identical one would cost a refetch.
import { BCollapse } from 'bootstrap-vue-next';
import BIconChevronDown from '~icons/bi/chevron-down';
import { readableZarrAssets } from '../utils/zarrAssets.js';
import { zarrSelection, zarrVariables } from '../utils/zarrLayers.js';
import {
  zarrDisplayReadiness, zarrVariableChunking, zarrVariableRefusal,
} from '../utils/displayReadiness.js';
import { isParquetAsset } from '../utils/parquetShared.js';
import { isLoadableIcebergAsset } from '../utils/icebergShared.js';
import { formatCount } from '../utils/format';

// Where a group with no `standard_name` of its own sorts: last, under the
// fallback heading. A real standard name never collides with it.
const UNGROUPED = '\uffff';

// The pin index that means "the last one", for an axis whose length the
// metadata does not give. See the contract at the top of this file.
const LATEST = -1;

// A vertical level written into a variable's key, which is how a store that
// keeps no level dimension tells `temperature_2m` from `temperature_500hPa`.
// Matched only at the end of the key, and only against units that measure
// height or pressure, so `precipitation_1h` (an accumulation window) and
// `wind_speed_10m` are told apart.
const LEVEL_UNITS = {
  m: 'm', cm: 'cm', km: 'km', ft: 'ft',
  hpa: 'hPa', mb: 'mb', pa: 'Pa', k: 'K', sigma: 'sigma',
};
const LEVEL_SUFFIX = /_(\d+(?:\.\d+)?)(m|cm|km|ft|hpa|mb|pa|k|sigma)$/i;
// Named levels, which carry no number at all.
const LEVEL_WORDS = new Set([
  'surface', 'sea_level', 'mean_sea_level', 'msl', 'toa',
  'atmosphere', 'entire_atmosphere', 'cloud_top', 'tropopause',
]);

// The level a variable is measured at, from its key, or null when the key
// names none.
function levelFromKey(name) {
  const match = LEVEL_SUFFIX.exec(name);
  if (match) {
    return `${match[1]} ${LEVEL_UNITS[match[2].toLowerCase()]}`;
  }
  for (const word of LEVEL_WORDS) {
    if (name.toLowerCase().endsWith(`_${word}`)) {
      return word.replaceAll('_', ' ');
    }
  }
  return null;
}

// Dimension names that are a vertical axis rather than a grid or a time axis.
// A store that keeps its levels in a dimension names that dimension, and the
// level then belongs in the pins rather than in the row.
const VERTICAL_DIM_NAMES = new Set([
  'level', 'levels', 'height', 'depth', 'altitude', 'isobaric',
  'pressure_level', 'vertical', 'z',
]);

function isVerticalDim(name) {
  return VERTICAL_DIM_NAMES.has(String(name).toLowerCase());
}

// A band axis is composited rather than pinned — see zarrSelection, which
// takes every band of it — so it is not offered as a pin.
function isBandDim(name) {
  const lower = String(name).toLowerCase();
  return lower === 'band' || lower === 'bands';
}

export default {
  name: 'ZarrViewer',
  components: { BCollapse, BIconChevronDown },
  props: {
    // The entity's assets, as the sibling previews take them.
    assets: {
      type: Array,
      required: true
    },
    // The item or collection that owns them. The cube metadata this panel
    // reads lives here as often as on the asset itself.
    stac: {
      type: Object,
      default: null
    }
  },
  emits: ['selection-change'],
  data() {
    return {
      // Stacked drawers share one `--pb-drawer-height`, so a store that also
      // publishes a table preview opens shut: two open drawers leave neither
      // the map nor the rows a readable height. See ParquetViewer, which names
      // its own preview the same way when an Iceberg one sits beside it.
      //
      // Decided again on every entity change (see the `stac` watcher below),
      // not only here. `router-view` carries no `:key` (StacBrowser.vue), and
      // the drawer sits behind a `v-if="hasAssets"` that stays true for any
      // entity with assets, so nothing *requires* this instance to be torn
      // down between entities — Catalog.vue and Item.vue currently key their
      // own template root on `data.id`, which has the same effect today, but
      // a `data()` default taken once is correct only as long as something
      // upstream happens to remount this component on every entity change,
      // and nothing here would catch it if that ever stopped being true.
      open: this.defaultOpenFor(this.assets),
      search: '',
      selectedAssetKey: null,
      selectedVariable: null,
      // Index per dimension name, for the pins the reader has moved. Keyed by
      // name rather than by variable: `init_time` is the same axis in every
      // variable of a store, so a pin set on one holds when another is picked.
      pinIndexes: {}
    };
  },
  computed: {
    // The stores the reader is offered, from utils/zarrAssets — the same
    // readable test and the same dedupe the map's layer control applies, so
    // dynamical.org's `icechunk` + `icechunk-https` pair is one store here
    // too rather than two identically titled rows in the select.
    zarrAssets() {
      return readableZarrAssets(this.assets).assets;
    },
    selectedAsset() {
      const byKey = this.zarrAssets.find(asset => asset.getKey?.() === this.selectedAssetKey);
      return byKey || this.zarrAssets[0] || null;
    },
    // Every variable of the selected store, with the readiness judgment and
    // the chunk arithmetic each row needs, before the search narrows them.
    variables() {
      if (!this.selectedAsset) {
        return [];
      }
      // Whether the notice above the chunk table already says, once, what
      // every `heavy` row below would otherwise say again on its own —
      // noaa-gfs-analysis chips and refuses all 25 of its rows the same way,
      // directly under a notice that states the same factor. See `heavyNotice`.
      const wholeStoreIsHeavy = this.readiness.state === 'heavy';
      return zarrVariables(this.selectedAsset, this.stac).map(variable => {
        const refusal = zarrVariableRefusal(variable, this.stac, this.selectedAsset);
        const repeatsTheStoreNotice = wholeStoreIsHeavy && refusal?.reason === 'heavy';
        return {
          ...variable,
          refusal,
          chunking: zarrVariableChunking(variable, this.stac, this.selectedAsset),
          // `title` is the name the map's layer control shows, and it already
          // folds in a variable's `description` and its band's title. It sits
          // behind the CF names rather than in front of them, so a store that
          // declares both gets the human name here and there.
          label: variable.longName || variable.shortName || variable.title || variable.name,
          // A level the key spells out. Shown only where a sibling of the same
          // standard name would otherwise read identically — see `groups`.
          level: levelFromKey(variable.name),
          chip: refusal?.reason === 'heavy' ? this.$t('readiness.timeSeries') : null,
          reason: repeatsTheStoreNotice ? null : this.refusalText(refusal)
        };
      });
    },
    shownVariables() {
      const query = this.search.trim().toLowerCase();
      if (query === '') {
        return this.variables;
      }
      return this.variables.filter(variable => [
        variable.name, variable.label, variable.standardName, variable.unit, variable.level
      ].some(field => typeof field === 'string' && field.toLowerCase().includes(query)));
    },
    // The rows, grouped by the standard name they share. A group of one still
    // gets its heading: the heading is what says which quantity the row
    // measures, and a store where every variable measures something different
    // is the common case.
    groups() {
      const byName = new Map();
      for (const variable of this.shownVariables) {
        const key = variable.standardName || UNGROUPED;
        if (!byName.has(key)) {
          byName.set(key, []);
        }
        byName.get(key).push(variable);
      }
      // Alphabetical, with the variables that claim no standard name last:
      // they are the leftovers, and a heading that names no quantity belongs
      // under the ones that do. Not left to `localeCompare` and the sentinel,
      // whose collation order is the locale's business rather than ours.
      return [...byName.entries()]
        .sort(([a], [b]) => {
          if (a === UNGROUPED || b === UNGROUPED) {
            return a === UNGROUPED ? 1 : -1;
          }
          return a.localeCompare(b);
        })
        .map(([key, rows]) => ({
          key,
          title: key === UNGROUPED
            ? this.$t('zarrViewer.ungrouped')
            : key.replaceAll('_', ' '),
          rows: this.distinguished(rows)
        }));
    },
    emptyNote() {
      return this.search.trim() === ''
        ? this.$t('zarrViewer.noVariables')
        : this.$t('zarrViewer.noMatches');
    },
    variable() {
      return this.variables.find(candidate => candidate.name === this.selectedVariable) || null;
    },
    // The axes the renderer pins, in the order the array holds them: every
    // named dimension but the trailing grid pair and the band axis, which is
    // composited rather than pinned.
    pinDimensions() {
      const chunking = this.variable?.chunking;
      const dimensions = chunking?.dimensions;
      if (!Array.isArray(dimensions)) {
        return [];
      }
      const cubeDimensions = this.cubeDimensions;
      const pins = [];
      for (let at = 0; at < Math.max(0, dimensions.length - 2); at++) {
        const name = dimensions[at];
        if (typeof name !== 'string' || name === '' || isBandDim(name)) {
          continue;
        }
        const dimension = cubeDimensions?.[name] ?? {};
        const values = Array.isArray(dimension.values) ? dimension.values : null;
        pins.push({
          name,
          label: isVerticalDim(name)
            ? this.$t('zarrViewer.levelLabel', { name: name.replaceAll('_', ' ') })
            : name.replaceAll('_', ' '),
          values,
          size: this.axisLength(name, chunking),
          index: this.pins[name]?.index ?? LATEST
        });
      }
      return pins;
    },
    cubeDimensions() {
      const asset = this.selectedAsset;
      return asset?.['cube:dimensions']
        ?? asset?.getMetadata?.('cube:dimensions')
        ?? this.stac?.['cube:dimensions']
        ?? this.stac?.properties?.['cube:dimensions']
        ?? null;
    },
    // Which index of each pinned axis the selection stands on.
    //
    // The defaults are `zarrSelection`'s own — the last index of every
    // non-band axis, which for an archive that grows forward in time is the
    // most recent slice — so the panel opens on what the map would draw
    // rather than on a guess of its own.
    //
    // With one divergence, and it is a correction rather than a difference of
    // opinion. `zarrSelection` reads an axis whose length the metadata
    // withholds as one, so its default there is index 0. dynamical.org writes
    // `init_time.size: null` on every growing archive, and index 0 of that
    // axis is the *oldest* init time — the opposite of the latest slice the
    // rule means. Such an axis gets LATEST instead, which says what is meant
    // and leaves the number to whoever opens the store.
    pins() {
      const chunking = this.variable?.chunking;
      if (!chunking) {
        return {};
      }
      const { selection } = zarrSelection(chunking.dimensions, chunking.shape);
      const pins = {};
      for (const [name, fallback] of Object.entries(selection)) {
        // A band axis, which zarrSelection marks with null: composited, not
        // pinned, so it is not part of the selection's pins either.
        if (fallback === null) {
          continue;
        }
        const values = this.cubeDimensions?.[name]?.values;
        const length = this.axisLength(name, chunking);
        const remembered = this.pinIndexes[name];
        // A remembered pin outlives the variable it was set on, so it is
        // clamped to the axis of the variable it is read for. An axis of
        // unknown length has nothing to clamp against and nothing to resolve
        // LATEST into, so both pass through untouched.
        let index = remembered ?? (length === null ? LATEST : fallback);
        if (length !== null) {
          index = Math.min(Math.max(0, index === LATEST ? length - 1 : index), length - 1);
        }
        pins[name] = Array.isArray(values) ? { index, value: values[index] } : { index };
        // Whether the reader has named a slice of this axis. Every axis gets
        // an entry either way, because the panel shows every axis — but a
        // consumer that would otherwise read a default as a choice has to be
        // able to tell them apart. The map does: it walks a defaulted time pin
        // back off an unwritten head slice, and leaves a named one where the
        // reader put it.
        //
        // Clearing the box is not naming a slice. "The latest" is the same
        // thing the default means, so a cleared axis is left as a default —
        // the reader asked for the newest data, not for index N.
        if (remembered !== undefined && remembered !== LATEST) {
          pins[name].moved = true;
        }
      }
      return pins;
    },
    selection() {
      return {
        asset: this.selectedAsset?.getKey?.() ?? null,
        variable: this.selectedVariable,
        pins: this.pins,
      };
    },
    // What makes one emitted selection different from the last. `pins` is
    // built by walking the variable's dimensions in array order, so two equal
    // selections always serialize the same way.
    selectionKey() {
      return JSON.stringify(this.selection);
    },
    // The store's layout: the chunk shape each variable is written in against
    // the array shape it covers, and what a tile read of it costs.
    //
    // One row per layout, not one per variable. GFS's forecast store writes
    // all 274 of its variables the same way, and 274 identical rows say no
    // more about the store than one does — so variables that share a layout
    // share a row, which is counted rather than named.
    chunkRows() {
      const byLayout = new Map();
      for (const variable of this.variables) {
        const chunking = variable.chunking;
        if (!chunking?.chunks) {
          continue;
        }
        // A variable with no y/x grid has no map tile to read, so there is no
        // tile read to price. `chunkAmplification` would still return a
        // number for it — it counts the trailing two axes as the grid, which
        // for GFS's level-last variables makes `latitude` look like an axis
        // being over-fetched, and prints a 721x against variables the row
        // beside it has just called undrawable. A heading that claims to say
        // what the store is optimized for must not carry a figure that means
        // nothing.
        if (variable.refusal?.reason === 'grid') {
          continue;
        }
        const chunks = this.shapeText(chunking.chunks);
        const shape = this.shapeText(chunking.shape);
        const factor = Math.round(chunking.factor);
        const key = `${chunks}|${shape}|${factor}`;
        if (!byLayout.has(key)) {
          byLayout.set(key, { key, names: [], chunks, shape, factor });
        }
        byLayout.get(key).names.push(variable.name);
      }
      return [...byLayout.values()].map(row => ({
        key: row.key,
        name: row.names.length === 1
          ? row.names[0]
          : this.$t('zarrViewer.variableCount', { count: this.formatted(row.names.length) }),
        chunks: row.chunks,
        shape: row.shape,
        factor: this.$t('zarrViewer.factor', { factor: this.formatted(row.factor) })
      }));
    },
    // The store-wide grade `variables` and `heavyNotice` both read, computed
    // once so the two cannot disagree about whether this store is wholly
    // heavy. Same call EntityPanel makes over a collection listing.
    readiness() {
      return zarrDisplayReadiness(this.stac);
    },
    // The sentence EntityPanel puts over a heavy collection, over the numbers
    // the table below it lists. Same call, so the two cannot disagree.
    heavyNotice() {
      const { state, factor } = this.readiness;
      if (state !== 'heavy') {
        return '';
      }
      return this.$t('readiness.heavyNotice', { factor: this.formatted(Math.round(factor)) });
    }
  },
  watch: {
    // Declared before the selection watcher below, and that order is
    // load-bearing: Vue creates option watchers in declaration order, so an
    // `immediate` handler here runs before an `immediate` handler there. Both
    // fire on mount, and if the selection went first it would emit a
    // null-variable selection and then the settled one — two layer rebuilds
    // on the map for one mount, the first of which says nothing true.
    //
    // A store with nothing refused opens on the variable the map would draw
    // first. One whose every variable is refused opens on none: a row that
    // cannot be drawn is not a selection.
    variables: {
      immediate: true,
      handler(variables) {
        if (variables.some(variable => variable.name === this.selectedVariable)) {
          return;
        }
        this.selectedVariable = variables.find(variable => !variable.refusal)?.name ?? null;
      }
    },
    // Watched through its serialization, not through the object: `selection`
    // allocates a fresh one on every recompute, so a watcher on the object
    // itself fires whenever anything upstream invalidates — a locale change,
    // any touch of `stac` — and re-emits a selection that has not changed.
    // Each emit is a layer rebuild on the map, so an identical one costs a
    // refetch. The keys are a handful of names and small numbers, so the
    // stringify is cheaper than what it saves.
    selectionKey: {
      immediate: true,
      handler() {
        this.$emit('selection-change', this.selection);
      }
    },
    // The component must not *rely* on being torn down between entities (see
    // the note on `open` in `data()`), so a new entity's default is decided
    // again here too. Compared by id, not by reference: the same entity's
    // `stac` is re-fetched and replaced more often than its id changes (a
    // restyle, a locale switch), and none of those should undo a reader's
    // own toggle.
    stac(newStac, oldStac) {
      if (newStac?.id === oldStac?.id) {
        return;
      }
      this.open = this.defaultOpenFor(this.assets);
    }
  },
  methods: {
    // Whether the drawer should open on mount, or on the next entity: shut
    // when a table preview sits beside it (see the note on `open` above),
    // open otherwise.
    defaultOpenFor(assets) {
      return !assets.some(asset => isParquetAsset(asset) || isLoadableIcebergAsset(asset));
    },
    // What tells one row of a group from the next.
    //
    // A group of one needs nothing: the heading already says what it measures,
    // and a bare "surface" beside the only precipitation variable of a store
    // is noise. Siblings need something, and the level a key spells out is the
    // best of it — `temperature_2m` against `temperature_500hPa`.
    //
    // GFS's nine air-pressure variables carry no level in their keys and all
    // declare the `long_name` "Pressure", so nine identical rows is what a
    // level alone would leave. Their keys do differ, and a key the reader can
    // tell apart beats a label they cannot, so a label shared with a sibling
    // falls back to it.
    distinguished(rows) {
      if (rows.length < 2) {
        return rows.map(row => ({ ...row, level: null }));
      }
      const seen = new Map();
      for (const row of rows) {
        seen.set(row.label, (seen.get(row.label) ?? 0) + 1);
      }
      // A shared label takes the key over its own level, even where it has
      // one: half a group reading "Pressure — cloud top" and the other half
      // reading "Pressure — pressure_high_cloud_bottom" is harder to scan
      // than all of them reading their keys.
      return rows.map(row => ({
        ...row,
        level: seen.get(row.label) > 1 ? row.name : row.level
      }));
    },
    selectVariable(name) {
      this.selectedVariable = name;
    },
    // How long an axis is, or null where the metadata says neither a `size`
    // nor a list of `values` — dynamical.org's growing `init_time`. Taken
    // from the chunking's own shape, which is where `zarrVariableChunking`
    // already read `cube:dimensions` for it, so one read of the metadata
    // answers the refusal, the chunk table and this.
    axisLength(name, chunking) {
      const values = this.cubeDimensions?.[name]?.values;
      if (Array.isArray(values)) {
        return values.length;
      }
      const at = chunking.dimensions.indexOf(name);
      const length = chunking.shape?.[at];
      return typeof length === 'number' ? length : null;
    },
    // Move one pin. `index` is already the zero-based index the renderer
    // takes, or LATEST for the end of the axis.
    setPin(name, index) {
      if (!Number.isFinite(index)) {
        return;
      }
      this.pinIndexes = { ...this.pinIndexes, [name]: Math.trunc(index) };
    },
    // What the index box typed into it means.
    //
    // The box counts from one, so the pin is one less. Only an *empty* box
    // means "the latest": clearing it is how a reader goes back to the end of
    // the axis, and it is the only input that says nothing about where on the
    // axis they want to be.
    //
    // A typed 0 is not empty. It is below the box's own minimum, and what the
    // reader meant by it is the start of the axis — so it clamps to index 0.
    // Read as the latest instead, typing 0 into a bounded picker jumped to the
    // *last* slice, which is the opposite of what the number says.
    //
    // Letters never reach here — a number input's own value sanitization
    // blanks them before a `change` fires, which the empty-box branch above
    // already handles. What it does *not* catch is text the sanitizer
    // accepts as number-shaped but `Number` cannot parse to a finite value: a
    // pasted "5.5.5", or an exponent large enough to read as `Infinity`. That
    // names no slice either, and leaving it alone — a bare "ignore this", as
    // this used to do — left the box showing text the pin did not reflect,
    // with nothing to repaint it: the index has not changed, so nothing
    // re-renders to force the input's value back. The box is reset here
    // instead, to what the pin it is bound to already reads.
    setPinFromBox(name, event) {
      const text = String(event.target.value ?? '').trim();
      if (text === '') {
        this.setPin(name, LATEST);
        return;
      }
      const typed = Number(text);
      if (!Number.isFinite(typed)) {
        const dim = this.pinDimensions.find(candidate => candidate.name === name);
        event.target.value = dim && dim.index >= 0 ? String(dim.index + 1) : '';
        return;
      }
      this.setPin(name, Math.max(0, Math.trunc(typed) - 1));
    },
    refusalText(refusal) {
      if (!refusal) {
        return null;
      }
      return this.$t(`readiness.refusal.${refusal.reason}`, {
        factor: this.formatted(Math.round(refusal.factor ?? 0)),
        codec: refusal.codec ?? ''
      });
    },
    // A shape as the metadata writes it. An axis whose length the metadata
    // does not give reads as a question mark rather than as a 1: the panel
    // does not know it, and saying 1 would be a claim.
    shapeText(shape) {
      return (shape || []).map(length => (typeof length === 'number' ? length : '?')).join(' × ');
    },
    formatted(value) {
      return formatCount(value, this.$i18n.locale);
    }
  }
};
</script>
