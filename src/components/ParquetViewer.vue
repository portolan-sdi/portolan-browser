<template>
  <section v-if="parquetAssets.length > 0" class="parquet-viewer table-drawer" :class="{ shut: !open }">
    <div class="parquet-header drawer-bar">
      <button
        type="button" class="icon-btn drawer-fold" :aria-expanded="open ? 'true' : 'false'"
        aria-controls="parquet-drawer-body" :title="open ? $t('parquet.hideTable') : $t('parquet.showTable')"
        @click="open = !open"
      >
        <BIconChevronDown class="chev" :class="{ shut: !open }" aria-hidden="true" />
      </button>
      <span class="parquet-title">{{ previewTitle }}</span>
      <select
        v-if="parquetAssets.length > 1"
        :value="selectedAsset?.getKey()"
        class="form-select form-select-sm parquet-asset-select"
        :aria-label="$t('parquet.chooseFile')"
        @change="selectedAssetKey = $event.target.value"
      >
        <option v-for="asset in parquetAssets" :key="asset.getKey()" :value="asset.getKey()">
          {{ asset.title || asset.getKey() }}
        </option>
      </select>
      <span class="grow" />
      <div v-if="queryColumns.length > 0 || sceneSearchable || assets.length > 0" class="parquet-toolbar">
        <ShowOnMapToggle
          :modelValue="showOnMap" :showingQuery="showingQuery" :drawnRows="drawnRows" :assets="assets"
          @update:model-value="$emit('update:showOnMap', $event)"
        />
        <!-- The result is on the map but may be off the screen: a filter can
             answer with rows from one corner of the collection. -->
        <button
          v-if="showingQuery"
          type="button"
          class="btn btn-sm btn-outline-primary parquet-zoom-results"
          :title="$t('query.zoomToResultsHelp')"
          @click="$emit('zoom-to-results')"
        >
          {{ $t('query.zoomToResults') }}
        </button>
        <!-- Scene mode. A collection of imagery that publishes the mirror of
             its items is searched for scenes rather than for rows: the reader
             is after pictures of a place and a time, not a table. -->
        <button
          v-if="sceneSearchable"
          type="button"
          class="btn btn-sm parquet-scene-toggle"
          :class="sceneOpen ? 'btn-primary' : 'btn-outline-primary'"
          :aria-expanded="sceneOpen ? 'true' : 'false'"
          aria-controls="parquet-scene-panel"
          :title="$t('sceneSearch.toggle')"
          @click="openScenes"
        >
          <BIconImages />
          <span class="ms-1">{{ $t('sceneSearch.button') }}</span>
        </button>
      </div>
    </div>
    <b-collapse id="parquet-drawer-body" v-model="open" class="drawer-body">
      <div v-if="sceneOpen && sceneSearchable" id="parquet-scene-panel" class="parquet-query">
        <SceneSearch
          :stac="stac" :mapApi="mapApi" :hasMosaic="hasMosaic"
          :mapClick="sceneClick" :mapHover="sceneHover"
        />
      </div>
      <div v-if="queryColumns.length > 0 || geoInfo.geometryColumn" class="parquet-chips">
        <ConditionChips
          v-model="conditions"
          :columns="queryColumns"
          :dirty="queryDirty"
          :running="running"
          :showGeometry="Boolean(geoInfo.geometryColumn)"
          :canAddGeometry="canDrawArea && geometryQueryGate.ok"
          :geometryNote="geometryNote"
          :drawing="drawing"
          :warning="warning"
          :progress="progress"
          :error="validationError"
          @run="onRun"
          @cancel-warning="warning = null"
          @use-extent="captureExtent"
          @draw-area="$emit('draw-area', $event)"
        />
      </div>
      <!-- The file cannot be read at all. Retry is offered only where another
           attempt could answer differently: a network that dropped the
           request. A footer over the budget, a server that ignores ranges and
           a pattern no item names answer the same way every time, and a button
           that cannot work is worse than no button. -->
      <div v-if="error" class="parquet-error alert alert-warning m-2">
        <p class="mb-1">{{ error }}</p>
        <p class="mb-1 parquet-unreadable-note">{{ $t('parquet.unreadableNote') }}</p>
        <button
          v-if="errorRetryable"
          class="btn btn-sm btn-outline-primary"
          @click="loadData"
        >
          {{ $t('parquet.retry') }}
        </button>
      </div>
      <!-- A run that could not finish. The rows of the last run that did are
           still on the table and on the map, so this says what went wrong
           without taking them away. -->
      <div v-if="queryError && !error" class="parquet-error alert alert-warning m-2" role="alert">
        <span>{{ queryError }}</span>
        <button class="btn btn-sm btn-outline-primary ms-2" @click="onRun">{{ $t('parquet.retry') }}</button>
      </div>
      <template v-if="workingSet && !error">
        <!-- The table stays mounted while the next run reads. An unmount would
             lose the scroll position and shut an open column picker. -->
        <div class="parquet-table-area">
          <ParquetTable
            :columns="workingSet.columns"
            :rows="workingSet.rows"
            :fields="columnFields"
            :loadedRows="workingSet.rows.length"
            :totalRows="displayRows"
            :complete="workingSet.complete"
            :totalExact="totalExact"
            :counting="counting"
            :geometryColumn="geoInfo.geometryColumn"
            :bboxMapping="geoInfo.bboxMapping"
            :sort="query.sort"
            :sorting="sorting"
            :partitionNote="partitionNote"
            :budgetNote="footerNote"
            :canFetchAll="canFetchAll"
            :running="running"
            :queryKey="queryKey"
            :storageKey="columnStorageKey"
            :hoveredIndex="hoveredRow"
            @zoom-to-feature="onZoomToFeature"
            @select-row="onSelectRow"
            @hover-row="onHoverRow"
            @sort="setSort"
            @fetch-all="fetchAll"
          />
        </div>
        <QuerySql :sql="sql" :reprojected="sqlReprojected" />
      </template>
      <!-- Before the first working set there is no table to put a loader over.
           The chip bar carries the progress of a run, so this covers the footer
           pass alone. -->
      <div v-else-if="loadingMeta && !error" class="parquet-loading">
        <div class="spinner-border spinner-border-sm text-primary" role="status">
          <span class="visually-hidden">{{ $t('loading') }}</span>
        </div>
        <!-- Reading the footer is reading the file's own details. The rows
             come after it, and the chip bar carries their progress. Saying
             "Loading metadata" over the row read made a reader wait ten
             seconds for something that was not happening. -->
        <span class="ms-2">{{ running ? $t('parquet.loadingData') : $t('parquet.loadingFileDetails') }}</span>
      </div>
    </b-collapse>
  </section>
</template>

<script>
import { defineAsyncComponent, markRaw } from 'vue';
import { BCollapse } from 'bootstrap-vue-next';
import BIconChevronDown from '~icons/bi/chevron-down';
import BIconImages from '~icons/bi/images';
import {
  createPartitionPlaceholder,
  findParquetAssets,
  loadParquetMetadata,
  getBboxForRow,
  GLOB_UNRESOLVED,
  isLoadableParquetAsset,
  isParquetAsset,
  isPartitionPlaceholder,
  readMirrorRowTotal,
  resolveParquetGlob,
} from '../utils/parquet';
import {
  countWorkingSet, estimateWorkingSet, readRowGeometries, readWorkingSet, rowRefKey,
  MAX_WORKING_SET_BYTES,
} from '../utils/parquetWorkingSet';
import {
  FETCH_ALL_BYTE_FACTOR, MAX_GEOMETRY_BYTES, MAX_QUERY_ROWS, QUERY_TARGET_ROWS,
  PARQUET_FOOTER_TOO_LARGE, PARQUET_RANGE_IGNORED,
} from '../utils/parquetShared';
import { createRangeLimiter } from '../utils/parquetTransport';
import { sortRowValues } from '../utils/rowSort';
import { formatBytes } from '../utils/format';
import { readPartitionMetadata } from '../utils/partitionList';
import { prunePartitions } from '../utils/partitionPrune';
import { prunePartitionsByExtent } from '../utils/partitionExtent';
import { isLoadableIcebergAsset } from '../utils/icebergShared';
import {
  attributeColumns, completeConditions, CONDITION_AREA, CONDITION_EXTENT, createQueryState,
  queryToSql, validateConditions,
} from '../utils/queryBuilder';
import {
  canQueryGeometry, GEOMETRY_CRS_UNKNOWN, GEOMETRY_SHAPE_UNPROJECTABLE, projectConditions,
} from '../utils/queryShape.js';
import {
  createDomainGuard, createLonLatTransform, MAP_RENDERABLE_CRS, reprojectGeometry,
} from '../utils/crs';
import { canSceneSearch } from '../utils/sceneSearch.js';
import { hasTileAsset } from '../utils/mapAssets';
import QueryChipsMixin from './QueryChipsMixin';
import ConditionChips from './ConditionChips.vue';
import QuerySql from './QuerySql.vue';
import ShowOnMapToggle from './ShowOnMapToggle.vue';

// Which row of the table each ordinal of the working set is, which is the way
// back from a feature on the map to a row. Built once per order, because the
// pointer asks many times a second and the set can hold tens of thousands of
// rows.
function reverseOrdinals(ordinals) {
  const index = new Map();
  ordinals.forEach((ordinal, row) => index.set(ordinal, row));
  return index;
}

// The least of a run's byte allowance the geometry read may have, as a
// fraction of it. See takeWorkingSet.
const GEOMETRY_FLOOR_FRACTION = 0.25;

/**
 * One attribute of a row, as a map feature's property.
 *
 * A Parquet BIGINT column reads as a JS BigInt, which a MapLibre data-driven
 * expression cannot compare, interpolate or step over: the expression fails
 * silently and the layer paints its fallback, so a circle sized by population
 * comes out at radius zero and the map looks empty. A BigInt past the safe
 * integer range is clamped rather than dropped, because the styles that read
 * such a column read it for its size.
 *
 * `undefined` becomes null: a property MapLibre is given as undefined reads as
 * absent, and `["has", name]` then disagrees with the table.
 */
function mapPropertyValue(value) {
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {return Number.MAX_SAFE_INTEGER;}
    if (value < BigInt(-Number.MAX_SAFE_INTEGER)) {return -Number.MAX_SAFE_INTEGER;}
    return Number(value);
  }
  if (value === undefined) {return null;}
  // A Date, a Uint8Array or any other object reaches the style as a string it
  // can compare. MapLibre accepts a string, a number, a boolean or null.
  if (value !== null && typeof value === 'object') {return String(value);}
  return value;
}

// The role is read both ways, because a plain STAC asset object carries
// `roles` while a stac-js Asset answers hasRole.
function hasDataRole(asset) {
  if (typeof asset.hasRole === 'function') {
    return asset.hasRole('data');
  }
  return Array.isArray(asset.roles) && asset.roles.includes('data');
}

// An asset that already names the collection's data, and so settles whether
// the collection needs the synthetic entry below. A wildcard href counts: a
// v0.2 partitioned collection declares `partition:glob` beside such an asset,
// and the resolver expands it through the collection's items, which is the
// proven path for those catalogs.
function isParquetDataAsset(asset) {
  return isParquetAsset(asset) && hasDataRole(asset);
}

export default {
  name: 'ParquetViewer',
  components: {
    BCollapse,
    BIconChevronDown,
    BIconImages,
    ConditionChips,
    QuerySql,
    // Loaded on demand: the scene search brings the @cngeo packages and the
    // parquet reader they drive with it, which a page that never opens it
    // must not pay for.
    SceneSearch: defineAsyncComponent(() => import('./SceneSearch.vue')),
    ShowOnMapToggle,
    ParquetTable: defineAsyncComponent(() => import('./ParquetTable.vue')),
  },
  mixins: [QueryChipsMixin],
  props: {
    assets: {
      type: Array,
      required: true
    },
    // The "Show on map" box next to the query bar. The page shares it between
    // the data previews and the map.
    showOnMap: {
      type: Boolean,
      default: false
    },
    // The map draws a query result now, for the note next to the box.
    showingQuery: {
      type: Boolean,
      default: false
    },
    // The STAC object the assets belong to. Scene mode reads the collection
    // itself — its item mirror and what its items carry — so it needs more
    // than the asset list.
    stac: {
      type: Object,
      default: null
    },
    // What the scene panel and the query bar may ask of the map: where it is
    // looking, and which attributes its styles paint by. Without one there is
    // no scene mode and no "Draw an area".
    mapApi: {
      type: Object,
      default: null
    },
    // The tile service renders a mosaic of this collection.
    hasMosaic: {
      type: Boolean,
      default: false
    },
    // A click, and the pointer, on a scene footprint drawn by the panel.
    sceneClick: {
      type: Object,
      default: null
    },
    sceneHover: {
      type: Array,
      default: () => []
    },
    // The map is in its drawing mode for this preview, so the geometry menu
    // offers to leave it.
    drawing: {
      type: Boolean,
      default: false
    },
    // The shape the pointer is over on the map, by the feature id the viewer
    // gave the row — its ordinal in the working set. Null for none.
    hoveredFeature: {
      type: [Number, String],
      default: null
    }
  },
  emits: [
    'zoom-to-bbox', 'highlight-bbox', 'query-start', 'query-failed',
    'rows-change', 'update:showOnMap', 'draw-area', 'highlight-feature',
    // Also declared by QueryChipsMixin, which eslint does not read from here.
    'zoom-to-results',
  ],
  data() {
    return {
      open: true,
      // The footer and the schema of the file are loading. The rows have their
      // own progress, in the chip bar, because a run is the reader's doing.
      loadingMeta: false,
      error: null,
      // Whether another attempt at the same file could answer differently.
      errorRetryable: false,
      selectedAssetKey: null,
      // Identifies the current file selection. A late answer from a previous
      // asset must not land on the asset the reader selected since.
      loadId: 0,
      // Cancels the requests of the selection that loadId identifies.
      loadAbort: null,
      // Cancels the reads of the open files themselves. It outlives loadAbort.
      // Hyparquet keeps this signal in the file handle and uses it for every
      // ranged read, so a run that aborted this controller would leave the
      // files unreadable. Only another selection, or the reader leaving, ends
      // it.
      fileAbort: null,
      // The partitions this preview covers. `files` are the URLs known without
      // further requests, and `expandAll` resolves the rest (see
      // utils/parquetGlob.js). `openSource` is the first partition, already
      // open, which a read takes in place of its URL.
      files: [],
      expandAll: null,
      allFiles: null,
      openSource: null,
      partition: null,
      // The URL of the first partition, which names the result for the map and
      // keys the reader's column choice.
      fileUrl: null,
      // Rows over every partition, so a total can describe the collection
      // rather than the one file the preview opened.
      collectionRows: null,
      columnNames: [],
      columnFields: [],
      geoInfo: { geometryColumn: null, bboxMapping: null, crs: null, crsDefinition: null },
      // The query the chips draft. Nothing reads a file until Run.
      query: createQueryState({ limit: QUERY_TARGET_ROWS }),
      /**
       * The rows of the last run, which are the rows the table scrolls and
       * sorts, the rows the footer counts, and the rows the map draws.
       *
       * `rows` are value arrays in the order on screen and `ordinals` their
       * positions in the set as it was read. `refs` and `geometries` are by
       * ordinal and never reorder, so a sort moves no shape on the map.
       */
      workingSet: null,
      // Names the run that produced the working set. The map keys its result
      // off it: two runs of the same query are two results, and the second
      // redraws and refits.
      generation: 0,
      runId: 0,
      runAbort: null,
      running: false,
      progress: null,
      sorting: false,
      // What the run about to start costs, when that is worth saying first,
      // and the run it is about.
      warning: null,
      heldRun: null,
      // Why the set stopped short of the result: the byte budget.
      budgetNote: null,
      // How much of the set reached the map, when that is less than all of it.
      drawNote: null,
      // Features the map was handed for the current set. Null before a set is
      // published, which is not the same as a set that drew nothing.
      drawnFeatures: null,
      validationError: null,
      // A run that could not complete. The set it failed to replace still
      // stands, so this says why rather than take the rows away.
      queryError: null,
      // Rows the conditions match over every partition. Runs beside the read
      // rather than before it, so the table never waits for it.
      matchCount: null,
      matchExact: true,
      counting: false,
      countAbort: null,
      countId: 0,
      // The applied conditions as the engine compiled them, for the statement
      // under the table. Not reactive-deep: it holds whole rings.
      appliedShape: null,
      // The run each of the two numbers belongs to. A count is a label on one
      // working set, and the set of the run before must never be labelled with
      // the partial count of the run in flight.
      countRunId: null,
      shownRunId: null,
      // The partitions the last run covered, and the partitions a key
      // condition ruled out before it opened any of them.
      runPartitions: null,
      prunedPartitions: 0,
      // Scene mode shows. The two panels are two ways of asking about the
      // same collection, so one at a time.
      sceneOpen: false,
    };
  },
  computed: {
    // The STAC object the assets belong to. A partitioned collection declares
    // `partition:glob` once and stac-js hands every one of its assets the same
    // context, so the first asset that knows its context answers for all.
    partitionContext() {
      return this.assets.map(asset => asset.getContext?.()).find(Boolean) || null;
    },
    // Portolan v0.3 forbids a wildcard href, so a partitioned collection may
    // publish no parquet data asset at all: `partition:glob` is the only
    // statement of where the data lives. One synthetic entry gives the reader
    // something to select, and the resolver expands the glob when they do.
    partitionPlaceholder() {
      const metadata = readPartitionMetadata(this.partitionContext);
      if (!metadata || this.assets.some(isParquetDataAsset)) {
        return null;
      }
      const count = Number(metadata.fileCount) || 0;
      return createPartitionPlaceholder(this.partitionContext, {
        title: this.$t('parquet.partitionedData', {
          count: count.toLocaleString(this.$i18n.locale)
        }, count),
      });
    },
    parquetAssets() {
      const assets = findParquetAssets(this.assets);
      // First, so the default selection previews the collection's data rather
      // than a side asset such as its item mirror.
      return this.partitionPlaceholder ? [this.partitionPlaceholder, ...assets] : assets;
    },
    // Names the format when an Iceberg preview sits beside this one, so the two
    // can be told apart. Alone, the preview keeps the plain title.
    previewTitle() {
      return this.assets.some(isLoadableIcebergAsset)
        ? this.$t('parquet.parquetDataPreview')
        : this.$t('parquet.dataPreview');
    },
    // The columns "Add filter" offers. Not the geometry column: that one is
    // filtered by area, through "Add geometry".
    queryColumns() {
      return attributeColumns(this.columnFields);
    },
    // The chips draft the query. Editing one changes this and nothing else.
    conditions: {
      get() {
        return this.query.conditions;
      },
      set(conditions) {
        this.applyConditions(conditions);
      }
    },
    // Whether the rows this preview reads are bound for the map: the reader set
    // the "Show on map" box, or the collection publishes no tiles, so there is
    // nothing else for the map to draw. The same rule the map layer applies
    // (see _queriesShown); the preview reads it to decide whether reading the
    // geometry of the rows is work worth doing.
    mapWantsRows() {
      return Boolean(this.showOnMap) || !hasTileAsset(this.assets);
    },
    // Whether a geometry column can be filtered by area at all.
    //
    // Every shape a chip holds is in lon/lat, and the engine compares the two
    // sets of numbers as they are. A column in a projected CRS, such as the UTM
    // zone a municipal export often carries, holds metres, so the shape is
    // reprojected into the column's own units before it reaches the SQL (see
    // utils/queryShape.js). Only a CRS proj4 cannot construct leaves the column
    // unfilterable.
    geometryQueryGate() {
      return canQueryGeometry(this.geoInfo);
    },
    // Why "Add geometry" is disabled, for its tooltip. Null when it is not.
    geometryNote() {
      if (this.geometryQueryGate.ok || this.geometryQueryGate.reason !== GEOMETRY_CRS_UNKNOWN) {
        return null;
      }
      return this.$t('query.chips.geometryCrsUnknown', { crs: this.geometryQueryGate.crs || '?' });
    },
    geometryColumnForQuery() {
      return this.geometryQueryGate.ok ? this.geoInfo.geometryColumn : null;
    },
    // The row the pointer is over on the map, as a position in the table.
    hoveredRow() {
      return this.rowForFeature(this.hoveredFeature);
    },
    // The reader can filter by an area: there is a map to take one from and a
    // geometry column to compare it against. Both entries of "Add geometry"
    // read the map, the current extent as much as a drawn rectangle, so this
    // governs the whole menu.
    canDrawArea() {
      return Boolean(this.mapApi && this.geometryColumnForQuery);
    },
    // How many rows the map draws for this preview now, so the "Show on map"
    // note does not claim tiles while the layer shows nothing. -1 means the
    // rows are on their way.
    drawnRows() {
      if (!this.mapWantsRows) {return null;}
      if (this.running || !this.workingSet) {return -1;}
      // The shapes the map was handed, not the rows the table holds. A row
      // whose geometry is null, or outside the CRS's own domain, is a row the
      // map cannot draw, and counting it here would make the note claim a map
      // full of rows over an empty one.
      return this.drawnFeatures ?? -1;
    },
    // The statement the disclosure under the table shows. It names the file
    // the preview read, so it is one a reader can run elsewhere.
    sql() {
      // The query the rows answer, never the draft. A chip the reader edited
      // and has not run yet is a question, and disclosing it as the statement
      // behind the table said the table had answered it.
      const applied = {
        conditions: this.workingSet?.conditions ?? [],
        // The order is applied the moment the reader clicks a header: no file
        // is read for it, so it belongs to the rows on screen.
        sort: this.query.sort,
        limit: this.query.limit,
      };
      return queryToSql(applied, {
        table: this.sqlSource(),
        columns: this.workingSet?.columns ?? null,
        // The predicate the run actually executes. For a column in metres the
        // draft compares a lon/lat ring against a column of eastings, which
        // matches no row in any other engine, so disclosing it would hand the
        // reader a statement that cannot work.
        projectedConditions: this.appliedShape?.conditions ?? null,
      });
    },
    // The CRS the applied shapes were reprojected into, for the note beside
    // the statement. Null when the column is already lon/lat.
    sqlReprojected() {
      return this.appliedShape?.reprojected ?? null;
    },
    // Whether this collection can be searched for scenes: imagery whose items
    // a mirror lists, with a map to show them on.
    sceneSearchable() {
      return Boolean(this.mapApi) && canSceneSearch(this.stac);
    },
    selectedAsset() {
      if (!this.selectedAssetKey) {return this.parquetAssets[0] || null;}
      return this.parquetAssets.find(a => a.getKey() === this.selectedAssetKey) || this.parquetAssets[0];
    },
    // How many partitions the collection has. The resolver counts them, even
    // when only the first has been opened.
    partitionCount() {
      return this.partition?.count ?? this.files.length;
    },
    // How much of the collection the working set covers, when it covers part of
    // it. Null for a collection of one file, or for a set that covers all of
    // them: there is then nothing to qualify.
    partitionNote() {
      // What the run covered, not what the collection holds: a key condition
      // that ruled out fifty-seven partitions did not leave the answer short,
      // and "from 1 of 58" would say it did.
      const total = this.runPartitions ?? this.partitionCount;
      const scanned = this.workingSet?.scanned?.partitions ?? 0;
      if (total < 2 || scanned === 0 || scanned >= total) {return null;}
      return this.$t('parquet.fromPartitions', {
        scanned: scanned.toLocaleString(this.$i18n.locale),
        count: total.toLocaleString(this.$i18n.locale),
      }, total);
    },
    // The count, when it is the count of the set on screen. A count runs beside
    // its read, so the run in flight has one of its own, and labelling the
    // standing set with a partial number of another query is the one thing the
    // footer must never do.
    countedRows() {
      if (this.matchCount === null) {return null;}
      return this.countRunId === this.shownRunId ? this.matchCount : null;
    },
    // Rows the query matches, which the footer counts the working set against.
    //
    // Never fewer than the rows in hand: a count stopped by its own budget is a
    // lower bound, and "the first 29,808 of 12,000" is not a thing to say.
    displayRows() {
      const rows = this.workingSet?.rows?.length ?? 0;
      if (!this.workingSet || this.workingSet.complete) {return rows;}
      if (this.countedRows !== null) {return Math.max(this.countedRows, rows);}
      // The collection states its own row total in its metadata, and an
      // unfiltered set is a prefix of it.
      if (!this.workingSet.filtered && this.collectionRows) {
        return Math.max(this.collectionRows, rows);
      }
      return rows;
    },
    // Whether the number beside the table is the whole truth.
    totalExact() {
      if (!this.workingSet) {return false;}
      if (this.workingSet.complete) {return true;}
      if (this.countedRows !== null) {return this.matchExact && !this.counting;}
      // `table:row_count` is a statement, not an estimate. An unfiltered set
      // counted against it needs no "at least".
      return Boolean(!this.workingSet.filtered && this.collectionRows);
    },
    // Whether the reader can have the rest of the result.
    //
    // Not for a set that is already the whole result, and not at the hard
    // ceiling, where pressing it would read the same rows again and change
    // nothing. The ceiling says so itself, in `fetchAllNote`.
    canFetchAll() {
      if (!this.workingSet || this.workingSet.complete) {return false;}
      // The geometry budget is the other ceiling. A set it stopped holds as
      // much shape as the browser draws, so growing it would hand the reader a
      // frozen tab instead of more rows. `fetchAllNote` says so.
      if (this.workingSet.cappedByGeometry) {return false;}
      return this.workingSet.rows.length < MAX_QUERY_ROWS;
    },
    // What the footer says about the set beyond its count: why it is short of
    // the result, how much of it the map could draw, and why there is no
    // "Fetch all". At most one of the three is usually true at once.
    footerNote() {
      return [this.budgetNote, this.drawNote, this.fetchAllNote].filter(Boolean).join(' · ') || null;
    },
    // Why "Fetch all" is not on offer: the browser's own ceiling, in rows or
    // in the geometry the map must hold.
    fetchAllNote() {
      if (!this.workingSet || this.workingSet.complete) {return null;}
      if (this.workingSet.cappedByGeometry) {
        return this.$t('parquet.atGeometryBudget', {
          size: formatBytes(MAX_GEOMETRY_BYTES, this.$i18n.locale),
        });
      }
      if (this.workingSet.rows.length < MAX_QUERY_ROWS) {return null;}
      // The count is left out. The line above the note already states it, and
      // a reader does not need "100,000" twice in two sentences.
      return this.$t('query.footer.atCeiling');
    },
    // Names the result set the table shows. A change means the rows that follow
    // replace the ones on screen, so the table scrolls back to the top.
    queryKey() {
      return `${this.fileUrl ?? ''}\n${this.generation}`;
    },
    // Where this table's column choice is kept. The file the table reads keys
    // it, as the Iceberg preview keys its own.
    columnStorageKey() {
      return this.fileUrl;
    }
  },
  watch: {
    selectedAsset: {
      immediate: true,
      handler() {
        if (this.selectedAsset) {
          this.loadData();
        }
      }
    },
    // The reader set the "Show on map" box over rows that are already read.
    // Nothing read their geometry, because nothing needed it, so read it now
    // and hand the result over.
    mapWantsRows(wanted) {
      if (wanted && this.workingSet) {this.publishRows();}
    },
    // The map mounted after this preview published. It has the collection's
    // styles now, so the set goes over again with the attributes they read.
    mapApi(api, before) {
      if (api && !before && this.workingSet) {this.publishRows();}
    }
  },
  created() {
    // One request budget for every partition this preview opens, so a scan of
    // fifty files does not open fifty times the connections one file would.
    // Not reactive: it holds in-flight requests.
    this.limiter = createRangeLimiter();
    // The partitions a run opened, which readRowGeometries and "zoom to this
    // row" read from.
    this.sources = null;
  },
  beforeUnmount() {
    // The reader has navigated away: a bucket listing still walking its pages,
    // a run still scanning, and a count still counting have nothing left to
    // answer.
    this.loadAbort?.abort();
    this.fileAbort?.abort();
    this.runAbort?.abort();
    this.countAbort?.abort();
  },
  methods: {
    /**
     * The FROM of the statement the disclosure shows: the files themselves, so
     * the statement is one a reader can run in another tool.
     *
     * Every partition the run scanned, not the first of them. A scan over a
     * partitioned collection answers from all of the partitions it opened, and
     * a FROM that named only the first described a statement whose rows are a
     * fraction of the ones above it. The list is the run's own, so a run the
     * byte budget stopped names the partitions it reached and no more.
     *
     * A quote in a URL is doubled, because the statement is text a reader may
     * paste anywhere.
     */
    sqlSource() {
      const quote = url => `'${String(url).replaceAll('\'', '\'\'')}'`;
      const scanned = this.workingSet?.files ?? [];
      if (scanned.length > 1) {
        return `read_parquet([${scanned.map(quote).join(', ')}])`;
      }
      const url = scanned[0] ?? this.fileUrl;
      return url ? quote(url) : 'data';
    },

    openScenes() {
      this.sceneOpen = !this.sceneOpen;
    },

    // See QueryChipsMixin.clearRunNotices.
    clearRunNotices() {
      this.warning = null;
      this.heldRun = null;
      this.queryError = null;
      this.validationError = null;
    },

    /**
     * Open the selected asset: resolve its partitions, read the footer of the
     * first, and run the default query.
     *
     * The default query is the one run nobody asks for. It has no conditions,
     * so the reader sees the collection's own first rows and gets a sense of
     * the table before they ask it anything. Every run after it is theirs.
     */
    async loadData() {
      if (!this.selectedAsset) {return;}

      const loadId = ++this.loadId;
      this.loadAbort?.abort();
      // The files the preview is leaving have nothing left to answer either.
      this.fileAbort?.abort();
      this.runAbort?.abort();
      this.countAbort?.abort();
      // An abort is not enough on its own. A run already past its last await
      // writes its rows without ever reading the signal, and they would land
      // on the asset the reader selected since, under the new asset's URL.
      // Every write checks the id, so bumping both ends that run here.
      this.runId++;
      this.countId++;
      // The limiter holds the files of the asset being left. Nothing reads
      // them again, and a scan of fifty partitions leaves fifty handles.
      this.limiter?.release?.();
      const abort = new AbortController();
      this.loadAbort = abort;
      const fileAbort = new AbortController();
      this.fileAbort = fileAbort;
      this.loadingMeta = true;
      this.error = null;
      this.errorRetryable = false;
      this.workingSet = null;
      this.appliedKey = null;
      this.askedShowOnMap = false;
      this.partition = null;
      this.files = [];
      this.expandAll = null;
      this.allFiles = null;
      this.openSource = null;
      this.sources = null;
      this.collectionRows = null;
      this.budgetNote = null;
      this.warning = null;
      this.heldRun = null;
      // Another file has other columns, so the query of the one before ends.
      this.query = createQueryState({ limit: QUERY_TARGET_ROWS });
      this.validationError = null;
      this.queryError = null;
      this.drawNote = null;
      this.drawnFeatures = null;
      this.columnFields = [];
      this.matchCount = null;
      this.matchExact = true;
      this.countRunId = null;
      this.shownRunId = null;
      this.runPartitions = null;
      this.prunedPartitions = 0;
      this.appliedShape = null;
      this.counting = false;
      this.endQuery();

      try {
        // A partitioned collection points one asset at every partition. Resolve
        // it to the files the browser can read.
        const resolved = await resolveParquetGlob(this.selectedAsset, { signal: abort.signal });
        // Every await below re-checks loadId: the reader may have selected
        // another asset meanwhile, and this load's results belong to the old
        // one. The same check guards the catch and finally blocks.
        if (loadId !== this.loadId) {return;}
        this.fileUrl = resolved.url;
        this.files = resolved.files ?? [resolved.url];
        this.expandAll = resolved.expandAll ?? null;
        this.partition = resolved.partition;
        this.collectionRows = resolved.partition?.totalRows || null;
        if (resolved.partition?.mirrorUrl) {
          // Not awaited: the table is the point, and the total only labels it.
          this.loadCollectionRows(resolved.partition.mirrorUrl, loadId);
        }
        // Warm the rest of the expansion in the background, so a run that
        // covers every partition does not then wait on one request per item.
        if (this.files.length < this.partitionCount && this.expandAll) {
          this.expandAll().then((all) => {
            if (loadId === this.loadId) {this.allFiles = all;}
          }).catch(() => {});
        }

        // With the file's own signal. A file the reader has left behind must
        // stop reading its footer too.
        const meta = await loadParquetMetadata(resolved.url, {
          signal: fileAbort.signal, limiter: this.limiter,
        });
        if (loadId !== this.loadId) {return;}
        this.openSource = { ...meta, url: resolved.url };
        this.columnNames = meta.columnNames;
        this.columnFields = meta.columnFields;
        this.geoInfo = {
          geometryColumn: meta.geometryColumn,
          bboxMapping: meta.bboxMapping,
          crs: meta.crs,
          crsDefinition: meta.crsDefinition,
        };
        this.loadingMeta = false;
        await this.runQuery({ initial: true });
      } catch (err) {
        if (loadId !== this.loadId) {return;}
        if (abort.signal.aborted || err?.name === 'AbortError') {
          // The reader navigated away (beforeUnmount aborts this very
          // controller) before the load settled. loadId is untouched by that
          // abort, so without this check the rejection would read as a real
          // failure on a component that is already torn down.
          return;
        }
        console.error('ParquetViewer: failed to load', err);
        if (err.code === GLOB_UNRESOLVED) {
          // The default pick fell on a glob that no item expands. Show another
          // asset instead; an error about the glob belongs to the reader's own
          // pick, not to a pick they never made.
          const assets = findParquetAssets(this.assets);
          const fallback = !this.selectedAssetKey
            && (isPartitionPlaceholder(this.selectedAsset)
              ? assets[0]
              : assets.find(a => isLoadableParquetAsset(a)));
          if (fallback) {
            this.selectedAssetKey = fallback.getKey();
            return;
          }
          this.error = this.$t('parquet.globUnresolved');
        } else if (this.transportMessage(err)) {
          this.error = this.transportMessage(err);
        } else if (err.message?.includes('Failed to fetch') || err.message?.includes('NetworkError')) {
          this.error = this.$t('parquet.networkError');
          this.errorRetryable = true;
        } else {
          this.error = this.$t('parquet.loadFailed', { message: err.message });
          this.errorRetryable = true;
        }
      } finally {
        // Same reasoning as the catch above: an unmount-triggered abort leaves
        // loadId unchanged, so these writes would otherwise land on a
        // torn-down component.
        if (loadId === this.loadId && !abort.signal.aborted) {
          this.loadingMeta = false;
        }
      }
    },

    // Totals the partitions from the collection's item mirror. A failure leaves
    // the count at the partitions the working set covers, because the preview
    // itself does not depend on this number.
    async loadCollectionRows(mirrorUrl, loadId) {
      try {
        const total = await readMirrorRowTotal(mirrorUrl);
        if (total && loadId === this.loadId) {
          this.collectionRows = total;
        }
      } catch (err) {
        console.warn('ParquetViewer: failed to total the partitions', err);
      }
    },

    // Tell the map that this preview draws nothing.
    endQuery() {
      this.$emit('rows-change', { url: this.fileUrl, featureCollection: null, generation: null });
    },

    // The reader pressed Run, or chose "Run anyway" under the warning.
    onRun(options = {}) {
      const held = this.heldRun;
      this.warning = null;
      this.heldRun = null;
      this.queryError = null;
      return this.runRequested(options.force ? { ...held, force: true } : {});
    },

    /**
     * Read one working set, which is one explicit query run.
     *
     * @param options.initial The default run of a freshly opened file, which
     *   the preview makes and not the reader.
     * @param options.all "Fetch all": every matching row, up to the hard
     *   ceiling, with a raised byte allowance.
     * @param options.force The reader saw the cost and asked for it anyway.
     */
    async runQuery(options = {}) {
      if (!this.openSource) {return;}
      const problem = validateConditions(this.query.conditions);
      if (problem) {
        this.validationError = this.$t(`query.errors.${problem.reason}`, { row: problem.index + 1 });
        return;
      }
      this.validationError = null;
      const conditions = completeConditions(this.query.conditions);
      // A shape the data's CRS cannot hold. Running the attribute filters
      // alone would answer over the whole collection and look like an answer
      // to the area the reader drew, so the run does not start.
      const shaped = projectConditions(conditions, this.geoInfo);
      if (!shaped.ok) {
        const key = shaped.reason === GEOMETRY_SHAPE_UNPROJECTABLE
          ? 'query.chips.geometryOutsideCrs'
          : 'query.chips.geometryCrsUnknown';
        this.validationError = this.$t(key, { crs: this.geoInfo.crs || '?' });
        return;
      }
      const targetRows = options.all ? MAX_QUERY_ROWS : QUERY_TARGET_ROWS;
      const maxBytes = options.all
        ? MAX_WORKING_SET_BYTES * FETCH_ALL_BYTE_FACTOR
        : MAX_WORKING_SET_BYTES;

      // Every partition, for a run that filters: a drawn area finds its rows
      // wherever in the collection they live. An unconditioned run stops at the
      // first partition that fills the target, so it needs no expansion.
      let files = this.files;
      if (conditions.length > 0 || options.all) {
        files = this.allFiles ?? this.files;
        if (files.length < this.partitionCount && this.expandAll) {
          this.running = true;
          this.progress = this.$t('parquet.listingPartitions');
          try {
            this.allFiles = await this.expandAll();
            files = this.allFiles;
          } catch (err) {
            console.warn('ParquetViewer: failed to list every partition', err);
          }
        }
      }
      // A condition on a partition key answers from the partitions whose path
      // states a matching value, and the rest cannot hold a matching row. On a
      // collection keyed by country this is the difference between opening one
      // partition and opening fifty-eight.
      const { files: kept, pruned: keyPruned } = prunePartitions(
        files, conditions, readPartitionMetadata(this.partitionContext)?.keyNames,
      );
      files = kept;
      let pruned = keyPruned;
      // A drawn area prunes too, from each partition's own extent. The path
      // states nothing a box can be compared with, so the extents come from the
      // footers, once per file and cached after that. Without this a box over
      // one country opens every partition of the collection in file order and
      // the read cap stops the scan before it reaches the country.
      if (shaped.bbox && files.length > 1) {
        const runSeq = this.runId;
        this.running = true;
        this.progress = this.$t('parquet.checkingExtents');
        // No limiter of the preview's: the pass reads a 64 KB footer per
        // partition and nothing else, so it is given its own wider request
        // budget (see utils/partitionExtent.js) and the scan has not started.
        const spatial = await prunePartitionsByExtent(files, shaped.bbox, {
          onProgress: ({ checked, total }) => {
            if (this.runId !== runSeq) {return;}
            this.progress = this.$t('parquet.checkingExtentsOf', {
              checked: Number(checked).toLocaleString(this.$i18n.locale),
              count: Number(total).toLocaleString(this.$i18n.locale),
            }, total);
          },
        });
        // A run started while the footers were read owns the preview now.
        if (this.runId !== runSeq) {return;}
        files = spatial.files;
        pruned += spatial.pruned;
      }
      // The partitions this run covers, which is what its set is complete
      // against. Pruning takes partitions out because they cannot hold a
      // matching row, so a scan of the one that survives is the whole answer.
      // Without pruning the collection's own count stands, because a legacy
      // partitioned collection declares more partitions than the preview could
      // list and a scan of the one it opened is not the whole result.
      this.runPartitions = pruned > 0 ? files.length : this.partitionCount;
      this.prunedPartitions = pruned;
      // The partition that is already open goes in as it is, so the scan does
      // not read its footer twice.
      const sources = files.map(url => (url === this.openSource.url ? this.openSource : url));

      // What the run costs, from the footers alone. Not a refusal: the reader
      // decides, and the numbers are what they decide on.
      if (!options.force) {
        const estimate = estimateWorkingSet({
          sources: [this.openSource],
          conditions,
          targetRows: options.all ? null : targetRows,
          partitions: files.length,
        });
        if (estimate.slow || estimate.bytes > maxBytes) {
          // The run the reader asked for replaces the one still reading,
          // whether or not they then accept the cost. Without the abort the
          // bar says nothing is running while a scan goes on spending.
          this.runAbort?.abort();
          this.runId++;
          this.running = false;
          this.progress = null;
          this.heldRun = options;
          this.warning = this.estimateWarning(estimate, files.length);
          return;
        }
      }

      // The run reads from here on, so this is where the map is worth asking
      // for. A run the warning held above reads nothing and asks nothing.
      if (!options.initial) {this.askShowOnMap();}

      const runId = ++this.runId;
      this.runAbort?.abort();
      const abort = new AbortController();
      this.runAbort = abort;
      this.running = true;
      this.queryError = null;
      // Filter B's rows must never sit beside filter A's count. The count of
      // the set on screen stands until this run's own set replaces it, because
      // the set on screen is still the set on screen: `countRunId` is what
      // keeps the two apart, not a number thrown away here.
      this.progress = this.progressText({ rows: 0, partitionsScanned: 0, partitionsTotal: files.length, bytes: 0 });
      // Take the old data off the map while the new rows read. The default run
      // is the preview's own, so it leaves the map as it found it.
      if (!options.initial) {
        this.$emit('query-start');
      }
      // The collection's own partition count, not the files this run opened: a
      // default run over the first of fifty-four partitions must not report
      // that one partition's footer as the collection's total.
      // The run's own allowance, so a count of a "Fetch all" is not stopped by
      // the allowance of the ordinary run it replaced.
      this.startCount(conditions, sources, this.runPartitions ?? this.partitionCount, maxBytes, runId);
      try {
        const result = await readWorkingSet({
          files: sources,
          conditions,
          targetRows,
          maxRows: MAX_QUERY_ROWS,
          maxBytes,
          limiter: this.limiter,
          signal: abort.signal,
          onProgress: (progress) => {
            if (runId === this.runId) {this.progress = this.progressText(progress);}
          },
        });
        if (runId !== this.runId) {return;}
        await this.takeWorkingSet(result, conditions, abort, maxBytes);
        if (runId !== this.runId) {return;}
        this.error = null;
      } catch (err) {
        if (runId !== this.runId || abort.signal.aborted || err?.name === 'AbortError') {return;}
        console.error('ParquetViewer: the query failed', err);
        // The rows of the run before are still the rows of the last query that
        // answered, so they stay: on the table, in the footer and on the map.
        // This says why the reader did not get the ones they asked for.
        this.queryError = this.transportMessage(err)
          // Without the trim the banner reads "...with 0 bytes.. The rows": the
          // message ends its own sentence, and so does the one it goes into.
          || this.$t('query.run.failed', { message: String(err.message ?? '').replace(/\.+$/, '') });
        if (this.workingSet) {
          // The map was emptied for this run. The set that still stands goes
          // back on it, as a result of its own: the map keys a result off the
          // generation, so drawing the same set again is a new draw.
          this.generation += 1;
          await this.publishRows(abort, maxBytes);
        } else {
          // Nothing to fall back to, so the map returns to what it drew before
          // the query ran.
          this.$emit('query-failed');
        }
      } finally {
        if (runId === this.runId && !abort.signal.aborted) {
          this.running = false;
          this.progress = null;
        }
      }
    },

    // "Fetch all" in the footer, and under the cost warning.
    //
    // Never over a run in flight. That run is already reading the set the
    // footer describes, and starting another aborts it: the reader loses every
    // partition it scanned and gets back the count they pressed the button to
    // grow. The footer greys the press out, and this keeps the rule where the
    // run is made.
    fetchAll() {
      if (this.running) {return;}
      return this.runRequested({ all: true });
    },

    /**
     * What to say before a run that costs a lot.
     *
     * Pruning can leave a scan with almost no bytes to read and still send it
     * through every partition of a collection. "Reads about 0 B" is then true
     * and useless, so the wait is described by what makes it: the partitions
     * the browser opens.
     */
    estimateWarning(estimate, partitions) {
      // Rounded up. A reader who waits one second less than the warning said
      // has lost nothing, and one who waits a minute more has been misled.
      const seconds = Math.max(1, Math.ceil(estimate.seconds)).toLocaleString(this.$i18n.locale);
      // The data bytes, not the footers. A walk over two thousand footers is a
      // wait made of round trips, and "reads about 130 MB" describes it less
      // well than the number of partitions it opens.
      const dataBytes = estimate.bytes - (estimate.footerBytes ?? 0);
      if (dataBytes < 1024 * 1024 && partitions > 1) {
        return this.$t('query.run.estimateScan', {
          partitions: partitions.toLocaleString(this.$i18n.locale), seconds,
        });
      }
      return this.$t('query.run.estimate', {
        size: formatBytes(estimate.bytes, this.$i18n.locale), seconds,
      });
    },

    // How far the run has got. The engine's reading event matters: one row
    // group of a large file can take tens of seconds, and without it the
    // loader would stand still through the whole of it.
    progressText({ rows, partitionsScanned, partitionsTotal, bytes }) {
      const n = value => Number(value || 0).toLocaleString(this.$i18n.locale);
      const parts = [this.$t('parquet.loadingData')];
      if (rows > 0) {parts.push(this.$t('parquet.rowCount', { count: n(rows) }, rows));}
      if (partitionsTotal > 1) {
        parts.push(this.$t('parquet.fromPartitions', {
          scanned: n(partitionsScanned), count: n(partitionsTotal),
        }, partitionsTotal));
      }
      if (bytes > 0) {parts.push(formatBytes(bytes, this.$i18n.locale));}
      return parts.join(' · ');
    },

    /**
     * The rows a run brought back become the working set.
     *
     * The order is applied here and not in the engine: an ORDER BY inside a row
     * group would interleave the groups, and the set is in hand whole, so one
     * pass over it is both correct and instant.
     */
    async takeWorkingSet(result, conditions, abort, maxBytes = MAX_WORKING_SET_BYTES) {
      const runId = this.runId;
      const loadId = this.loadId;
      const columns = result.columns;
      const geometryColumn = result.geometryColumn ?? this.geoInfo.geometryColumn;
      const values = result.rows.map(row => columns.map(name => row[name]));
      // The geometry a spatial condition already read: a row's shape rides
      // along with it, because the filter had to read the column to test it.
      const geometries = result.rows.map(row => (geometryColumn ? row[geometryColumn] ?? null : null));
      const ordered = await sortRowValues({
        rows: values, indexes: values.map((_, i) => i), columns, sort: this.query.sort, signal: abort?.signal,
      });
      // Checked after the sort as well as before it: a run the reader has moved
      // on from can be inside that await when the next one starts, and a
      // selection the reader has left behind takes its rows with it.
      if (runId !== this.runId || loadId !== this.loadId) {return;}
      this.sources = result.sources;
      // A legacy partitioned collection declares more partitions than the
      // preview could list, and a scan of the one it opened is not the whole
      // result however the engine's own file list ended.
      const everyPartition = result.scanned.partitions >= (this.runPartitions ?? this.partitionCount);
      this.workingSet = markRaw({
        columns,
        rows: ordered.rows,
        ordinals: ordered.indexes,
        rowByOrdinal: reverseOrdinals(ordered.indexes),
        refs: result.indexes,
        // Raw on purpose, and the reason the whole set is: a reactive proxy
        // over tens of thousands of geometries costs a walk of every
        // coordinate on every read, and nothing here is edited in place for a
        // template to watch.
        geometries,
        complete: result.complete && everyPartition,
        scanned: result.scanned,
        // The geometry budget ended the read, so the set cannot grow: the
        // rows "Fetch all" would add are the ones the budget refused.
        cappedByGeometry: Boolean(result.cappedByGeometry),
        // The partitions the run read, which the statement under the table
        // names in its FROM.
        files: (result.sources ?? []).map(source => source?.url).filter(Boolean),
        // What the run asked, so the footer describes the set and not the
        // draft the reader has moved on to.
        filtered: conditions.length > 0,
        conditions,
      });
      this.generation += 1;
      this.shownRunId = runId;
      this.appliedShape = markRaw(projectConditions(conditions, this.geoInfo));
      this.markApplied(conditions);
      this.budgetNote = this.shortReadNote(result, conditions);
      // The rows are in hand, so the table shows them. What follows is for the
      // map, and the reader is already reading.
      this.running = false;
      this.progress = null;
      this.drawNote = null;
      this.drawnFeatures = null;
      // The geometry read spends what is left of this run's allowance, and not
      // a budget of its own: the shapes of a working set are part of what the
      // query costs, and charging them separately turns a read the reader
      // agreed to into twice that.
      //
      // The floor is why there is a `Math.max` here. A run stopped by the
      // budget has nothing left, and a geometry read with nothing to spend
      // hands the map an empty collection — a blank map over a table full of
      // rows, which is the one answer worse than a slow one. The floor buys
      // the first few row groups of shapes, and `drawNote` says the rest are
      // missing.
      const spent = Number(result.scanned?.bytes ?? 0);
      await this.publishRows(abort, Math.max(maxBytes - spent, maxBytes * GEOMETRY_FLOOR_FRACTION));
    },

    /**
     * Why a run stopped short of the result, for the note beside the count.
     *
     * The bytes alone are not the whole story on a spatial query. A scan over a
     * partitioned collection opens the partitions in the order the listing
     * gives, which is alphabetical and has nothing to do with the area the
     * reader drew. A byte-capped run over a box across Malawi and Zambia read
     * 34 of 58 partitions, never opened the Zambian one, and drew the
     * Mozambique corner of the box. The reader has to be told that part of
     * their area is not in the answer, not only that the read was large.
     *
     * Returns null for a run that read the whole result.
     */
    shortReadNote(result, conditions) {
      if (result.overBytes === undefined) {return null;}
      const size = formatBytes(result.overBytes, this.$i18n.locale);
      const unopened = result.unopened?.length ?? 0;
      const spatial = conditions.some(
        condition => condition.kind === CONDITION_EXTENT || condition.kind === CONDITION_AREA,
      );
      if (unopened === 0 || !spatial) {
        return this.$t('parquet.stoppedAtBudget', { size });
      }
      return this.$t('parquet.stoppedUncovered', {
        size,
        count: unopened.toLocaleString(this.$i18n.locale),
        total: (this.runPartitions ?? this.partitionCount).toLocaleString(this.$i18n.locale),
      });
    },

    /**
     * Hand the working set to the map — and, when the map is going to draw it,
     * read the geometry of the rows that have none yet.
     *
     * The table needs no geometry: its cell for the column is a zoom button.
     * The map needs all of it, and the read is the expensive half of the whole
     * query, so it happens only when the rows are bound for the map. With tiles
     * and the box clear, they are not.
     */
    async publishRows(abort = this.runAbort, maxBytes = MAX_WORKING_SET_BYTES) {
      const set = this.workingSet;
      if (!set) {return;}
      // The conditions the SET answers, never the draft. The reader may have
      // edited a chip since the run landed, and the map would then be told
      // that these rows answer a query they do not.
      const conditions = set.conditions ?? [];
      if (!this.mapWantsRows) {
        this.endQuery();
        return;
      }
      // Which attributes a feature carries is an input to this, and the map
      // reads them off the collection's styles when it mounts. A preview that
      // publishes first would hand over features with no attributes, and every
      // data-driven expression in the style would paint its fallback.
      await this.mapApi?.awaitStyleFields?.();
      if (this.workingSet !== set) {return;}
      if (this.geoInfo.geometryColumn && set.geometries.some(geometry => geometry === null)) {
        try {
          // Every row of the set, with no cap of the map's own. The set is
          // already bounded by MAX_GEOMETRY_BYTES, so what the table holds is
          // what the map can draw, and one state governs both.
          const missing = set.refs.filter((_, i) => set.geometries[i] === null);
          const { geometries, overBytes } = await readRowGeometries({
            sources: this.sources ?? [this.openSource],
            indexes: missing,
            geometryColumn: this.geoInfo.geometryColumn,
            // The run's own remaining allowance, not a third budget of its
            // own: the geometry of a working set is part of what the query
            // cost, and charging it separately is how a read the reader was
            // warned about becomes three times the size they agreed to.
            maxBytes,
            signal: abort?.signal,
          });
          if (this.workingSet !== set) {return;}
          set.refs.forEach((ref, i) => {
            if (set.geometries[i] === null) {
              set.geometries[i] = geometries.get(rowRefKey(ref)) ?? null;
            }
          });
          this.drawNote = overBytes === undefined ? null : this.$t('parquet.shapesOverBudget', {
            size: formatBytes(overBytes, this.$i18n.locale),
          });
        } catch (err) {
          if (abort?.signal?.aborted || err?.name === 'AbortError') {return;}
          console.warn('ParquetViewer: failed to read the geometry of the working set', err);
        }
      }
      // The geometry read is an await of its own. Another run has started
      // since, so the map must not draw these rows.
      if (abort?.signal?.aborted || this.workingSet !== set) {return;}
      const featureCollection = this.featureCollection(set);
      this.drawnFeatures = featureCollection.features.length;
      this.$emit('rows-change', {
        url: this.fileUrl,
        generation: this.generation,
        conditions,
        featureCollection,
        // Every row of the set. The map draws the whole set, so a shape the
        // map does not have is a row with no geometry, which is what the map's
        // own notice then says.
        loadedRows: set.rows.length,
      });
    },

    /**
     * The working set as GeoJSON, with the attributes the collection's styles
     * paint by and no others: a set of thirty thousand rows times every column
     * of a wide table is a copy of the table nobody looks at.
     *
     * A feature's id is the row's ordinal in the set as it was read, which a
     * sort never changes, so an order over the table costs the map nothing.
     */
    featureCollection(set) {
      const fields = (this.mapApi?.styleFields?.() ?? []).filter(name => set.columns.includes(name));
      const positions = fields.map(name => set.columns.indexOf(name));
      // The rows hold the geometry in the file's own CRS. The map reads
      // lon/lat, so a file in metres draws nowhere and a fit to it throws.
      // One transform serves the whole set: the CRS is the file's, not the
      // row's. The guard drops a position the transform is not defined for.
      const project = this.lonLatProjection();
      // By ordinal, which is the read order, so a sorted table and the map
      // still name the same row by the same id.
      const byOrdinal = new Array(set.rows.length);
      set.ordinals.forEach((ordinal, row) => { byOrdinal[ordinal] = set.rows[row]; });
      const features = [];
      for (let ordinal = 0; ordinal < set.geometries.length; ordinal++) {
        const geometry = project(set.geometries[ordinal]);
        // A geometry with no coordinates is not a shape. MapLibre reads the
        // member without checking, and one null member of a feature
        // collection throws inside its own render loop, once per frame, for
        // as long as the source is on the map.
        if (!geometry?.type || !(geometry.coordinates || geometry.geometries)) {continue;}
        const properties = {};
        fields.forEach((name, i) => {
          properties[name] = mapPropertyValue(byOrdinal[ordinal]?.[positions[i]]);
        });
        features.push({ type: 'Feature', id: ordinal, geometry, properties });
      }
      return { type: 'FeatureCollection', features };
    },

    /**
     * How to put a row's geometry on the map: a function from the file's CRS
     * to lon/lat.
     *
     * A file the map can read already needs nothing, so that is the identity.
     * For any other CRS this builds the proj4 transform once and reuses it
     * over the set. A CRS proj4 cannot resolve has no transform, and then no
     * row draws: a shape in the wrong units lands in the wrong place, which
     * is worse than a shape the reader does not see.
     */
    lonLatProjection() {
      const { crs, crsDefinition } = this.geoInfo;
      if (MAP_RENDERABLE_CRS.includes(crs)) {return geometry => geometry ?? null;}
      const transform = createLonLatTransform(crs, crsDefinition);
      if (!transform) {return () => null;}
      const guard = createDomainGuard(crs, crsDefinition);
      return geometry => (geometry ? reprojectGeometry(geometry, transform, guard) : null);
    },

    /**
     * A header click reorders the working set, in place and at once.
     *
     * The set is the rows the run found, held whole, so the order covers all of
     * them. No file is read: a sort is not a question about the data, it is a
     * question about the answer.
     */
    async setSort(sort) {
      this.query = { ...this.query, sort };
      const set = this.workingSet;
      if (!set) {return;}
      this.sorting = true;
      try {
        const ordered = await sortRowValues({
          rows: set.rows, indexes: set.ordinals, columns: set.columns, sort,
        });
        if (this.workingSet !== set) {return;}
        this.workingSet = markRaw({
          ...set,
          rows: ordered.rows,
          ordinals: ordered.indexes,
          rowByOrdinal: reverseOrdinals(ordered.indexes),
        });
      } catch (err) {
        console.warn('ParquetViewer: failed to sort the working set', err);
      } finally {
        this.sorting = false;
      }
    },

    // Count the rows the conditions match over every partition, beside the run
    // rather than before it. A superseded count is aborted, so a slow scan of a
    // query the reader has moved on from spends nothing more.
    async startCount(conditions, sources, partitions, maxBytes = MAX_WORKING_SET_BYTES, runId = this.runId) {
      const countId = ++this.countId;
      const loadId = this.loadId;
      this.countAbort?.abort();
      // An unconditioned query over one file needs no count: the footer states
      // the file's row total, and the collection's own total labels a
      // partitioned one.
      if (conditions.length === 0) {
        this.matchCount = partitions > 1 ? null : Number(this.openSource?.metadata?.num_rows) || 0;
        this.matchExact = partitions <= 1;
        this.countRunId = runId;
        this.counting = false;
        return;
      }
      const abort = new AbortController();
      this.countAbort = abort;
      this.counting = true;
      try {
        const { count, exact } = await countWorkingSet({
          files: sources, conditions, limiter: this.limiter, signal: abort.signal, maxBytes,
        });
        if (countId !== this.countId || loadId !== this.loadId) {return;}
        this.matchCount = count;
        this.matchExact = exact;
        this.countRunId = runId;
      } catch (err) {
        if (countId !== this.countId || loadId !== this.loadId || abort.signal.aborted) {return;}
        // A count is a label on the table, so a failed one leaves the table
        // alone: the footer then counts the rows it holds and claims no total.
        console.warn('ParquetViewer: failed to count the matching rows', err);
        this.matchCount = null;
        this.matchExact = false;
        this.countRunId = runId;
      } finally {
        if (countId === this.countId && !abort.signal.aborted) {
          this.counting = false;
        }
      }
    },

    // What a reader is told when the bounded transport stopped a read: a server
    // that ignored a range request is not a failed read, and "Failed to load
    // parquet data" would point at the network instead of at the file. Null for
    // any other error, which keeps its own message.
    transportMessage(err) {
      switch (err?.code) {
        case PARQUET_FOOTER_TOO_LARGE:
          return this.$t('parquet.footerTooLarge', {
            size: formatBytes(err.bytes, this.$i18n.locale),
          });
        case PARQUET_RANGE_IGNORED:
          return this.$t('parquet.rangeIgnored');
        default:
          return null;
      }
    },

    // A row reaches the map as a feature whose id is its ordinal in the working
    // set. See `featureCollection`.
    featureIdForRow(position) {
      return this.workingSet?.ordinals?.[position] ?? null;
    },
    rowForFeature(id) {
      if (id === null || id === undefined) {return null;}
      // Through the reverse index, not a scan. The pointer moves over the map
      // many times a second, and a walk of fifty thousand ordinals per move is
      // the whole frame budget.
      return this.workingSet?.rowByOrdinal?.get(Number(id)) ?? null;
    },
    // The pointer is over a row. The map marks its shape.
    onHoverRow(index) {
      this.$emit('highlight-feature', index === null ? null : this.featureIdForRow(index));
    },
    scrollToMap() {
      const mapEl = document.querySelector('.hero-map, .maps-preview');
      if (mapEl) {
        mapEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    },
    // The box around the shape of one row of the table, read from the partition
    // the row came from. Null when the table holds no such row.
    rowBbox(position) {
      const set = this.workingSet;
      const ordinal = set?.ordinals?.[position];
      if (ordinal === undefined || !this.geoInfo.geometryColumn) {return null;}
      const ref = set.refs[ordinal];
      const source = (this.sources ?? [this.openSource]).find(entry => entry?.url === ref?.file);
      if (!source) {return null;}
      return getBboxForRow(source.file, source.metadata, this.geoInfo.geometryColumn, ref.index);
    },
    async onSelectRow({ origIndex, bbox }) {
      const crs = this.geoInfo.crs || 'EPSG:4326';
      const crsDefinition = this.geoInfo.crsDefinition;
      if (bbox) {
        this.$emit('highlight-bbox', { bbox, crs, crsDefinition });
        return;
      }
      if (origIndex === null) {return;}
      try {
        const parsed = await this.rowBbox(origIndex);
        if (parsed) {this.$emit('highlight-bbox', { bbox: parsed, crs, crsDefinition });}
      } catch (err) {
        console.warn('Failed to parse geometry for highlight', err);
      }
    },
    async onZoomToFeature({ origIndex, bbox }) {
      const crs = this.geoInfo.crs || 'EPSG:4326';
      const crsDefinition = this.geoInfo.crsDefinition;
      if (bbox) {
        this.$emit('zoom-to-bbox', { bbox, crs, crsDefinition });
        this.scrollToMap();
        return;
      }
      if (origIndex === null) {return;}
      try {
        const parsed = await this.rowBbox(origIndex);
        if (parsed) {
          this.$emit('zoom-to-bbox', { bbox: parsed, crs, crsDefinition });
          this.scrollToMap();
        }
      } catch (err) {
        console.warn('Failed to parse geometry for zoom', err);
      }
    }
  }
};
</script>

<style lang="scss">
// The drawer bar and body are styled in theme/custom.scss, shared with the
// Iceberg viewer.
.parquet-asset-select {
  max-width: 180px;
}

.parquet-loading {
  display: flex;
  align-items: center;
  padding: 1rem;
  color: var(--pb-ink-2);
  font-size: 0.8125rem;
}

// Holds the table. The drawer gives this element its leftover height. The
// element passes that height to the table.
.parquet-table-area {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

.parquet-error {
  font-size: 0.8125rem;
}

.parquet-chips {
  padding: 8px 12px;
}

.parquet-query {
  margin: 0 12px 8px;
  padding: 12px;
  background: var(--pb-raised);
  border: 1px solid var(--pb-line-2);
  border-radius: 11px;
}
</style>
