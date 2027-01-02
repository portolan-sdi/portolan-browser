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
          <!-- Display only in this task: nothing here reaches the map yet. -->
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
                     pin itself stays the zero-based index the renderer takes. -->
                <input
                  :id="`zarr-pin-${dim.name}`"
                  type="number" min="1" :max="dim.size != null ? dim.size : undefined"
                  class="form-control form-control-sm zarr-pin-index"
                  :value="dim.index + 1"
                  @change="setPin(dim.name, Number($event.target.value) - 1)"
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
// The selection this emits is display only as of this task. Task 12 wires it
// to the map.
import { BCollapse } from 'bootstrap-vue-next';
import BIconChevronDown from '~icons/bi/chevron-down';
import { isHttpZarrHref, isZarrAsset } from '../utils/zarrSource.js';
import { fetchableAssetHref } from '../utils/fetchableHref.js';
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
  emits: ['update:selection'],
  data() {
    return {
      // Stacked drawers share one `--pb-drawer-height`, so a store that also
      // publishes a table preview opens shut: two open drawers leave neither
      // the map nor the rows a readable height. See ParquetViewer, which names
      // its own preview the same way when an Iceberg one sits beside it.
      open: !this.assets.some(asset => isParquetAsset(asset) || isLoadableIcebergAsset(asset)),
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
    // The same three tests StacMapLayer's _collectZarrAssets applies: a Zarr
    // media type, and an href the browser can actually fetch from.
    zarrAssets() {
      return this.assets.filter(asset => {
        const url = fetchableAssetHref(asset);
        return isZarrAsset(asset) && url !== null && isHttpZarrHref(url);
      });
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
      return zarrVariables(this.selectedAsset, this.stac).map(variable => {
        const refusal = zarrVariableRefusal(variable, this.stac, this.selectedAsset);
        return {
          ...variable,
          refusal,
          chunking: zarrVariableChunking(variable, this.stac, this.selectedAsset),
          label: variable.longName || variable.shortName || variable.name,
          // A level the key spells out. Shown only where a sibling of the same
          // standard name would otherwise read identically — see `groups`.
          level: levelFromKey(variable.name),
          chip: refusal?.reason === 'heavy' ? this.$t('readiness.timeSeries') : null,
          reason: this.refusalText(refusal)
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
          size: chunking.shape?.[at],
          index: this.pins[name]?.index ?? 0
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
    // Which index of each pinned axis the selection stands on. The defaults are
    // `zarrSelection`'s own — the last index of every non-band axis, which for
    // an archive that grows forward in time is the most recent slice — so the
    // panel opens on what the map would draw rather than on a guess of its own.
    pins() {
      const chunking = this.variable?.chunking;
      if (!chunking) {
        return {};
      }
      const { selection } = zarrSelection(chunking.dimensions, chunking.shape);
      const cubeDimensions = this.cubeDimensions;
      const pins = {};
      for (const [name, fallback] of Object.entries(selection)) {
        // A band axis, which zarrSelection marks with null: composited, not
        // pinned, so it is not part of the selection's pins either.
        if (fallback === null) {
          continue;
        }
        const values = cubeDimensions?.[name]?.values;
        const length = Array.isArray(values)
          ? values.length
          : (cubeDimensions?.[name]?.size ?? fallback + 1);
        // A remembered pin outlives the variable it was set on, so it is
        // clamped to the axis of the variable it is read for.
        const index = Math.min(
          Math.max(0, this.pinIndexes[name] ?? fallback),
          Math.max(0, length - 1)
        );
        pins[name] = Array.isArray(values) ? { index, value: values[index] } : { index };
      }
      return pins;
    },
    selection() {
      return { variable: this.selectedVariable, pins: this.pins };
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
    // The sentence EntityPanel puts over a heavy collection, over the numbers
    // the table below it lists. Same call, so the two cannot disagree.
    heavyNotice() {
      const { state, factor } = zarrDisplayReadiness(this.stac);
      if (state !== 'heavy') {
        return '';
      }
      return this.$t('readiness.heavyNotice', { factor: this.formatted(Math.round(factor)) });
    }
  },
  watch: {
    selection: {
      immediate: true,
      deep: true,
      handler(selection) {
        this.$emit('update:selection', selection);
      }
    },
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
    }
  },
  methods: {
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
    setPin(name, index) {
      if (!Number.isFinite(index)) {
        return;
      }
      this.pinIndexes = { ...this.pinIndexes, [name]: Math.max(0, Math.trunc(index)) };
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
