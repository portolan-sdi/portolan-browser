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
      <!-- What the reader has locally, and the one action that changes it.
           Above the chips because everything the chips do is bounded by it. -->
      <div v-if="copy || copyFetching" class="parquet-copy-bar">
        <WorkingCopyControl
          :scope="copy?.provenance?.scope ?? null"
          :rowCount="copy?.provenance?.rowCount ?? 0"
          :totalBytes="copyBytes"
          :byteLimited="Boolean(copy?.provenance?.byteLimited)"
          :complete="copy?.provenance?.complete !== false"
          :filters="copyFilters"
          :fetching="copyFetching"
          :progressBytes="copyProgressBytes"
          :progressRows="copyProgressRows"
          :paused="copyPaused"
          canPause
          :canGetMore="canGetMoreCopy"
          :canUpdate="canUpdateCopy"
          updateWhileFetching
          @update="openDialog()"
          @cancel="stopCopy"
          @pause="pauseCopy"
          @resume="resumeCopy"
          @get-more="fetchMoreCopy"
        />
        <!-- The rows the reader is looking at, written to a file. Beside the
             line that says what those rows are, because that line is the only
             honest label a subset download has: "Download 1,240 rows" means
             the 1,240 the table holds and nothing else. -->
        <!-- Disabled rather than removed when there is nothing to write:
             panning over empty ground takes the live count to zero, and a
             link that vanished reflowed the row under the pointer that was
             about to press it. The reason goes in the tooltip. -->
        <button
          v-if="downloadOffered"
          type="button"
          class="btn btn-sm btn-link working-copy-download p-0"
          :disabled="!canDownloadCopy || downloadPreparing"
          :title="downloadButtonTitle"
          @click="openDownload"
        >
          {{ $t('download.subsetButton', { count: downloadRowCountText }, downloadRowCount) }}
        </button>
      </div>
      <div v-if="queryColumns.length > 0 || geoInfo.geometryColumn" class="parquet-chips">
        <ConditionChips
          v-model="conditions"
          live
          :columns="queryColumns"
          :showGeometry="Boolean(geoInfo.geometryColumn)"
          :canAddGeometry="canDrawArea && geometryQueryGate.ok"
          :geometryNote="geometryNote"
          :drawing="drawing"
          :drawingTool="drawingTool"
          :editingShape="editing"
          :error="validationError"
          @draw-area="$emit('draw-area', $event)"
          @use-extent="captureLiveExtent"
        />
      </div>
      <!-- The question has left the copy. The rows below are still a true
           answer over the rows the browser holds, and that is exactly why this
           has to be said: an empty table here means "not fetched", not "no
           such row". -->
      <div v-if="outsideCopyNotice" class="parquet-outside alert alert-warning m-2 py-1" role="status">
        <span class="parquet-outside-text">{{ outsideCopyNotice }}</span>
        <button type="button" class="btn btn-sm btn-warning ms-2" @click="updateToLiveArea">
          {{ $t('query.copy.updateToArea') }}
        </button>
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
      <!-- A fetch that could not finish. The copy it failed to replace still
           stands, with every row it held, so this says what went wrong without
           taking the rows away. -->
      <div v-if="copyError && !error" class="parquet-error alert alert-warning m-2" role="alert">
        <span>{{ copyError }}</span>
        <button class="btn btn-sm btn-outline-primary ms-2" @click="retryCopy">{{ $t('parquet.retry') }}</button>
      </div>
      <template v-if="copy && !error">
        <!-- The table stays mounted while the next fetch reads. An unmount
             would lose the scroll position and shut an open column picker. -->
        <div class="parquet-table-area">
          <ParquetTable
            :columns="copy.columns"
            :rows="tableRows"
            :fields="columnFields"
            :descriptions="columnDescriptions"
            :footerCount="footerCountText"
            :geometryColumn="geoInfo.geometryColumn"
            :bboxMapping="geoInfo.bboxMapping"
            :sort="query.sort"
            :partitionNote="partitionNote"
            :budgetNote="footerNote"
            :queryKey="queryKey"
            :storageKey="columnStorageKey"
            :hoveredIndex="hoveredRow"
            @zoom-to-feature="onZoomToFeature"
            @select-row="onSelectRow"
            @hover-row="onHoverRow"
            @sort="setSort"
          />
        </div>
        <QuerySql :sql="sql" :reprojected="sqlReprojected" />
      </template>
      <!-- Before the first copy there is no table to put a loader over. -->
      <div v-else-if="(loadingMeta || copyFetching) && !error" class="parquet-loading">
        <div class="spinner-border spinner-border-sm text-primary" role="status">
          <span class="visually-hidden">{{ $t('loading') }}</span>
        </div>
        <!-- Reading the footer is reading the file's own details. The rows
             come after it, and the copy control carries their progress. -->
        <span class="ms-2">{{ copyFetching ? $t('parquet.loadingData') : $t('parquet.loadingFileDetails') }}</span>
      </div>
    </b-collapse>
    <!-- Mounted only once the reader has opened it. The dialog brings a modal
         with it, and most readers never need one. -->
    <WorkingCopyDialog
      v-if="dialogMounted"
      v-model="dialogOpen"
      :columns="queryColumns"
      :initialFilters="dialogFilters"
      :hasGeometry="Boolean(copy && definitionRing(copy.definition))"
      :canUseGeometry="canDrawArea && geometryQueryGate.ok"
      :drawnShape="dialogDrawnShape"
      :preferGeometry="dialogPreferGeometry"
      :estimate="dialogEstimate"
      :estimateBound="dialogEstimate?.bound ?? 'exact'"
      :tier="dialogTier"
      @change="onDialogChange"
      @draw="onDialogDraw"
      @fetch="onDialogFetch"
    />
    <!-- Mounted only once the reader has asked for a download: it brings the
         extract engine and seven format writers behind it. -->
    <DownloadDialog
      v-if="downloadMounted"
      v-model="downloadOpen"
      :scope="SCOPE_COPY"
      :title="downloadTitle"
      :plan="downloadPlan"
      :rowCount="downloadRowCount"
      :totalRows="copy?.rows?.length ?? null"
      :schema="columnFields"
      :filterLabels="downloadFilterLabels"
      :streamFilterLabels="downloadStreamFilterLabels"
      :areaFiltered="downloadAreaFiltered"
      :blocked="downloadBlocked"
      :unexpressed="downloadUnexpressed"
      :streamPlan="downloadStreamPlan"
      :streamUnexpressed="downloadStreamUnexpressed"
      :streamRefusal="downloadStreamRefusal"
      :echo="downloadEcho"
      @update-copy="updateCopyForDownload"
    />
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
  GLOB_UNRESOLVED,
  isLoadableParquetAsset,
  isParquetAsset,
  isPartitionPlaceholder,
  readMirrorRowTotal,
  resolveParquetGlob,
} from '../utils/parquet';
import {
  FAST_COPY_TARGET_SECONDS, fastCopyBudget, PARQUET_BYTE_BUDGET, PARQUET_FOOTER_TOO_LARGE,
  PARQUET_RANGE_IGNORED, QUERY_TARGET_ROWS, remainingCopyBytes,
} from '../utils/parquetShared';
import { createRangeLimiter, observedBytesPerSecond } from '../utils/parquetTransport';
import { formatBytes } from '../utils/format';
import { readPartitionMetadata } from '../utils/partitionList';
import { prunePartitions } from '../utils/partitionPrune';
import { prunePartitionsByExtent } from '../utils/partitionExtent';
import { isLoadableIcebergAsset } from '../utils/icebergShared';
import {
  attributeColumns, completeConditions, conditionType, createExtentCondition, createQueryState,
  isEnabledCondition, needsValue, normalizeBbox, closedRing, conditionGeometry, queryToSql,
  CONDITION_AREA, CONDITION_ATTRIBUTE, CONDITION_EXTENT,
} from '../utils/queryBuilder';
import {
  canQueryGeometry, GEOMETRY_CRS_UNKNOWN, projectConditions,
} from '../utils/queryShape.js';
import {
  appendToWorkingCopy, copyRowAt, coversBbox, coversRing, createCopyDefinition, createProvenance,
  definitionConditions, definitionRing, mergeProvenance, workingCopyColumns,
  estimateCopy, fetchWorkingCopy, queryCopy, suggestDefaultBox,
  COVERS_INSIDE, COVERS_OUTSIDE, GEOMETRY_AREA, GEOMETRY_AUTO, GEOMETRY_EXTENT,
  SCOPE_ENTIRE, SCOPE_SAMPLE, SCOPE_SUBSET,
  WORKING_COPY_BYTES, WORKING_COPY_MAX_BYTES, WORKING_COPY_MAX_ROWS,
} from '../utils/workingCopy';
// The honesty gate and the scope names only: ./memory.js and ./filter.js pull
// the extract library in, so they are imported on demand inside `openDownload`.
import { copyDownloadScope, SCOPE_COPY } from '../utils/download/scope.js';
import { downloadFormatsEnabled } from '../utils/download/limits.js';
import { canSceneSearch } from '../utils/sceneSearch.js';
import { hasTileAsset } from '../utils/mapAssets';
import QueryChipsMixin from './QueryChipsMixin';
import ConditionChips from './ConditionChips.vue';
import QuerySql from './QuerySql.vue';
import ShowOnMapToggle from './ShowOnMapToggle.vue';
import WorkingCopyControl from './WorkingCopyControl.vue';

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

const isExtentChip = condition => conditionType(condition) === CONDITION_EXTENT;
const isAreaChip = condition => conditionType(condition) === CONDITION_AREA;

/**
 * The GeoParquet preview, over a working copy.
 *
 * One idea runs through the whole component: **fetching is the only network
 * action.** The reader's copy — the entire dataset when it fits, one area of it
 * when it does not — is read once, and every question after that is arithmetic
 * over the rows in hand. So there is no Run button, no "showing the first N of
 * M+", and no wait between a keystroke and an answer. A filter typed into a
 * chip, an extent that follows the map, a sort, the count in the footer: all of
 * them are `queryCopy` over an array (see utils/workingCopy.js).
 *
 * What that model owes the reader is honesty about the boundary. Two things pay
 * that debt:
 *
 *   - The copy's own geometry is drawn on the map, dashed, for as long as the
 *     copy lives (`copy-overlay`). It is a boundary, not an echo of a past
 *     view, so it draws exactly where it is.
 *   - A live extent or a drawn area that reaches past that boundary raises
 *     `outsideCopyNotice`, with the one action that fixes it. A local filter
 *     that silently answers the wrong question is the failure mode this whole
 *     design exists to avoid.
 */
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
    WorkingCopyControl,
    // The dialog brings a modal with it, and most readers never open it.
    WorkingCopyDialog: defineAsyncComponent(() => import('./WorkingCopyDialog.vue')),
    // And this one brings the extract engine and seven format writers.
    DownloadDialog: defineAsyncComponent(() => import('./DownloadDialog.vue')),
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
    // looking, when it comes to rest, and which attributes its styles paint
    // by. Without one there is no scene mode, no live extent and no
    // "Draw an area".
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
    // Which tool the map is armed with, so the geometry menu offers to cancel
    // the entry the reader picked and not every entry at once.
    drawingTool: {
      type: String,
      default: null
    },
    // The map is in its editing mode for this preview, so the geometry menu
    // offers to finish rather than to start.
    editing: {
      type: Boolean,
      default: false
    },
    // The shape the pointer is over on the map, by the feature id the viewer
    // gave the row — its index in the working copy. Null for none.
    hoveredFeature: {
      type: [Number, String],
      default: null
    },
    // What each column means, by name, from the entity's `table:columns`.
    // Shown as the tooltip of the table's column headers.
    columnDescriptions: {
      type: Object,
      default: () => ({})
    }
  },
  emits: [
    'zoom-to-bbox', 'highlight-bbox', 'query-start', 'query-failed',
    'rows-change', 'update:showOnMap', 'draw-area', 'highlight-feature',
    // The copy's own boundary, which outlives any one question asked of it.
    'copy-overlay',
    // Also declared by QueryChipsMixin, which eslint does not read from here.
    'zoom-to-results',
  ],
  data() {
    return {
      open: true,
      // The footer and the schema of the file are loading.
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
      // ranged read, so a fetch that aborted this controller would leave the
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
      // The live question asked of the copy: chips and an order. Nothing here
      // reads a file.
      query: createQueryState({ limit: null }),
      /**
       * The working copy: every row the browser holds, their geometry in
       * lon/lat, and the provenance that says what they are. Raw on purpose —
       * a reactive proxy over a hundred thousand geometries costs a walk of
       * every coordinate on every read.
       */
      copy: null,
      // Names the copy the map draws. Two fetches of the same definition are
      // two results, and the second redraws and refits.
      generation: 0,
      copyId: 0,
      copyAbort: null,
      copyFetching: false,
      copyProgressBytes: 0,
      // Rows and decoded bytes the read in flight has brought back, which is
      // what a paused read states and what a stopped one keeps as its size.
      copyProgressRows: 0,
      copyProgressDecoded: 0,
      // The reader is holding the read still. The rows read so far stay on
      // screen and the scan takes up where it left off.
      copyPaused: false,
      // A fetch that could not finish. The copy it failed to replace still
      // stands, so this says why rather than take the rows away.
      copyError: null,
      // What to fetch again when the reader presses Retry.
      lastRequest: null,
      // How much of the copy reached the map, when that is less than all of it.
      drawnFeatures: null,
      validationError: null,
      // The partitions the last fetch covered, and the partitions a key or a
      // box ruled out before it opened any of them.
      runPartitions: null,
      partitionsScanned: 0,
      // The partitions the last fetch read, which the statement under the
      // table names in its FROM.
      copyFiles: [],
      // The update dialog, and the definition it proposes. It mounts on the
      // first open and stays mounted after that.
      dialogMounted: false,
      dialogOpen: false,
      SCOPE_COPY,
      // The download dialog, mounted only once asked for. `downloadPlan` holds
      // a memory dataset over the copy's own live arrays, so it is markRaw'd:
      // a reactive proxy over it would install getters on every row.
      downloadMounted: false,
      downloadOpen: false,
      /**
       * `openDownload()` from the press to the dialog opening.
       *
       * It imports the memory and filter modules and then builds the remote
       * plan, which is several awaits. Both the re-entry guard — two presses
       * used to build two plans and race them — and the reason the link is
       * disabled while it runs, which is the only feedback a cold cache gives.
       */
      downloadPreparing: false,
      /**
       * A download is waiting for a working copy that can answer it.
       *
       * Set from the moment the reader presses "Update the working copy and
       * download" until the dialog comes back, and read by `onMapSettled`: the
       * map refits itself to every new copy, and a live extent chip that
       * followed that refit would hand the reopened dialog a wider question
       * than the one the reader asked — which is the block they just answered,
       * raised again by the answer.
       */
      downloadPending: false,
      downloadPlan: null,
      downloadUnexpressed: [],
      // The same question asked of the source file, for a copy that cannot
      // answer it. Null when there is no area to stream against.
      downloadStreamPlan: null,
      downloadStreamUnexpressed: [],
      // Why there is no streamed read to offer, when the reason is worth
      // saying: a projected source, which no writer in the library can label
      // honestly. Null when a streamed read is offered or when there is simply
      // no area to stream against.
      downloadStreamRefusal: null,
      // The same download as a portable request, over the published file. The
      // copy download runs on a memory dataset that cannot be serialized, so
      // the echo is deliberately the remote equivalent of it.
      downloadEcho: null,
      dialogFilters: [],
      dialogChoice: null,
      dialogDrawnShape: null,
      dialogPreferGeometry: null,
      /**
       * The box the dialog's "map extent" option means, when the dialog was
       * opened on one in particular.
       *
       * The extent the reader asked to be covered, not the one the camera
       * happens to be in when they press Fetch: those are the same box until
       * the map moves, and a copy fetched for a box a pixel wider or narrower
       * than the chip's cannot answer the chip. Null for a dialog the reader
       * opened themselves, where "map extent" means the live view.
       */
      dialogExtentBox: null,
      dialogEstimate: null,
      // The reader has already been offered the live extent chip for this
      // file, so removing it is their decision and it stays removed.
      extentSeeded: false,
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
    // The saved file is named after the file its rows came from: a reader who
    // downloads from stops.parquet gets stops-subset.gpkg, not a name built
    // from the panel's own label. The panel label is the fallback for the rare
    // asset whose URL names no file at all.
    downloadTitle() {
      let base = String(this.fileUrl ?? '').split(/[?#]/)[0].split('/').pop() ?? '';
      try {
        base = decodeURIComponent(base);
      } catch {
        // A malformed escape keeps the raw name; the slug strips it anyway.
      }
      const stem = base.replace(/\.[^.]*$/, '');
      return stem || this.selectedAsset?.title || this.previewTitle;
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
    // The chips are the live question. Editing one changes this, and the view
    // below follows in the same tick.
    conditions: {
      get() {
        return this.query.conditions;
      },
      set(conditions) {
        this.applyConditions(conditions);
      }
    },
    /**
     * What a fetch reads from: the partitions, the open one among them, and
     * what the collection says about itself.
     *
     * `estimateCopy` and `fetchWorkingCopy` both take this shape, so the
     * number the dialog shows and the read it leads to describe the same
     * files.
     */
    source() {
      if (!this.openSource) {return null;}
      return {
        files: this.files.map(url => (url === this.openSource.url ? this.openSource : url)),
        sources: [this.openSource],
        geoInfo: this.geoInfo,
        columns: this.columnNames,
        totalRows: this.collectionRows || Number(this.openSource.metadata?.num_rows) || null,
        partitions: this.partitionCount,
      };
    },
    // Whether the rows this preview reads are bound for the map: the reader set
    // the "Show on map" box, or the collection publishes no tiles, so there is
    // nothing else for the map to draw.
    mapWantsRows() {
      return Boolean(this.showOnMap) || !hasTileAsset(this.assets);
    },
    // How many chips the reader has switched on, enabled and only enabled:
    // the number grows exactly when they ask a narrower question.
    enabledChipCount() {
      return this.query.conditions.filter(isEnabledCondition).length;
    },
    // Whether a geometry column can be filtered by area at all.
    //
    // Every shape a chip holds is in lon/lat. A column in a projected CRS, such
    // as the UTM zone a municipal export often carries, holds metres, so the
    // shape is reprojected into the column's own units before it reaches the
    // read (see utils/queryShape.js). Only a CRS proj4 cannot construct leaves
    // the column unfilterable.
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
    // geometry column to compare it against.
    canDrawArea() {
      return Boolean(this.mapApi && this.geometryColumnForQuery);
    },

    // --- The live view over the copy ---------------------------------------

    /**
     * The rows of the copy the current question matches, in the order the
     * table shows them.
     *
     * A computed and not a method, so every input the reader can touch — a
     * chip's value, the extent chip's box, the order — recomputes it in the
     * same tick as the edit. `queryCopy` is a few milliseconds over a hundred
     * thousand rows, which is what makes a Run button unnecessary rather than
     * merely unfashionable.
     */
    view() {
      if (!this.copy) {return { rows: [], count: 0, bounds: null };}
      return queryCopy(this.copy, {
        // Every chip, the spatial one included: the engine answers an extent
        // and a drawn ring from the copy's own boxes and geometry.
        filters: this.query.conditions,
        sort: this.query.sort,
      });
    },
    // The rows the table renders, as value arrays in its own column order.
    // One array lookup per row: the values themselves were built once, when
    // the copy landed.
    tableRows() {
      const values = this.copy?.values ?? [];
      return this.view.rows.map(index => values[index]);
    },
    // The live extent chip's box, when the reader has switched it on. The box
    // follows the map (see `onMapSettled`), so this is where the camera is.
    liveExtentBbox() {
      const chip = this.query.conditions.find(c => isExtentChip(c) && isEnabledCondition(c));
      return chip ? normalizeBbox(chip.bbox) : null;
    },
    // The ring of an enabled drawn-area chip: the exterior ring of its largest
    // part, which is the rectangle the drawing tool re-opens.
    liveAreaRing() {
      const chip = this.query.conditions.find(c => isAreaChip(c) && isEnabledCondition(c));
      return chip ? closedRing(chip.ring) : null;
    },
    // The whole shape of that chip, holes, islands and all. The coverage
    // question is asked of this and not of the ring: a boundary's far island is
    // ground the copy may never have held, and the exterior ring of its largest
    // part does not ask about it.
    liveAreaShape() {
      const chip = this.query.conditions.find(c => isAreaChip(c) && isEnabledCondition(c));
      return chip ? conditionGeometry(chip) : null;
    },
    /**
     * Whether the copy can answer the question the reader is asking of it:
     * 'inside', 'partial' or 'outside'.
     *
     * An extent chip that follows the map will sooner or later be asked about
     * ground the copy never held. This is how the preview knows.
     */
    copyCoverage() {
      if (!this.copy) {return COVERS_INSIDE;}
      if (this.liveAreaShape) {return coversRing(this.copy, this.liveAreaShape);}
      if (this.liveExtentBbox) {return coversBbox(this.copy, this.liveExtentBbox);}
      return COVERS_INSIDE;
    },
    // What to say when the question has left the copy, and nothing when it has
    // not. An empty table inside the copy is a real answer; an empty table
    // outside it is a gap, and the two must never read the same.
    outsideCopyNotice() {
      if (!this.copy || this.copyCoverage === COVERS_INSIDE) {return null;}
      const parts = [this.$t(this.copyCoverage === COVERS_OUTSIDE
        ? 'query.copy.outsideAll'
        : 'query.copy.outsidePart')];
      if (this.view.count === 0) {parts.push(this.$t('query.copy.outsideEmpty'));}
      return parts.join(' ');
    },
    /**
     * What the footer says about the rows: a count with the copy as its
     * denominator, and never the remote dataset.
     *
     * Exact, with no "+". The copy holds every row of its own definition, so
     * the only honest total to count against is the copy itself — except where
     * the copy is the whole dataset, and then the two coincide.
     */
    footerCountText() {
      if (!this.copy) {return null;}
      const count = this.view.count;
      const total = this.copy.rows.length;
      const format = n => Number(n).toLocaleString(this.$i18n.locale);
      if (count === total) {
        return this.$t('query.footer.all', { count: format(count) }, count);
      }
      const key = this.copy.provenance.scope === SCOPE_ENTIRE
        ? 'query.copy.footerMatch'
        : 'query.copy.footerMatchCopy';
      return this.$t(key, { count: format(count), total: format(total) }, count);
    },
    // There is a copy to narrow or widen. Not for the whole dataset: every
    // question is already answerable, and a narrower copy would answer the
    // same questions with fewer rows.
    canUpdateCopy() {
      return Boolean(this.source) && this.copy?.provenance?.scope !== SCOPE_ENTIRE;
    },
    /**
     * The copy can be extended from where its read left off.
     *
     * Three things have to hold. The copy is short of its own definition, so
     * there are rows to add; the read reported where it would carry on, so they
     * can be added without reading what is already held again; and the row rail
     * is not what stopped it, because past that rail the browser holds more rows
     * than one keystroke can walk and a wider copy is the wrong offer.
     */
    canGetMoreCopy() {
      const provenance = this.copy?.provenance ?? null;
      return Boolean(this.source)
        && !this.copyFetching
        && Boolean(this.copy?.cursor)
        && provenance?.complete === false
        && provenance?.rowLimited !== true
        // A copy at the byte ceiling can grow no further, so the control does
        // not offer a read that would return nothing.
        && remainingCopyBytes(provenance?.totalBytes) > 0;
    },

    // --- Downloading what the table holds -----------------------------------

    /**
     * The rows a download from here would write: the ones the table shows.
     *
     * Never the copy's own count when a chip narrows it, and never the remote
     * dataset's. The button says this number, the dialog's first sentence says
     * it, and the file holds exactly it — which is the whole promise of
     * downloading a working copy rather than re-reading the source.
     */
    downloadRowCount() {
      return this.copy ? this.view.count : 0;
    },
    downloadRowCountText() {
      return Number(this.downloadRowCount).toLocaleString(this.$i18n.locale);
    },
    /**
     * Why this download would not be honest, or null when it would be.
     *
     * The same two questions the notice above the table asks — is the copy
     * whole, and does it cover what the chips ask about — asked through the
     * one function that owns the rule.
     */
    downloadBlocked() {
      const answer = copyDownloadScope(this.copy, {
        liveAreaShape: this.liveAreaShape,
        liveExtentBbox: this.liveExtentBbox,
      });
      return answer.ok ? null : answer.reason;
    },
    // An area bounds the rows the download would write: a live area or extent
    // chip, or the copy's own boundary, whichever kind of shape that is. The
    // selection is by intersection either way, which is what the dialog says.
    downloadAreaFiltered() {
      return Boolean(this.liveAreaShape || this.liveExtentBbox || this.copy?.definition?.geometry);
    },
    // `downloadFormats: false` turns the feature off, and this is one of its
    // entry points: the Files panel honoured the switch and the table did not,
    // so a deployment that said no still had a working Download button here.
    canDownloadCopy() {
      if (!downloadFormatsEnabled()) {return false;}
      return Boolean(this.copy) && !this.copyFetching && this.downloadRowCount > 0;
    },
    /**
     * Whether the offer belongs on screen at all, which is a different
     * question from whether it can be pressed right now.
     *
     * A copy exists and the deployment allows downloads: that is structural
     * and changes rarely. Whether the filters currently select any rows is
     * not, and must not take the control off the page — see the template.
     */
    downloadOffered() {
      return downloadFormatsEnabled() && Boolean(this.copy);
    },
    /** Why the download cannot be pressed, or what it would do when it can. */
    downloadButtonTitle() {
      if (this.copyFetching) {return this.$t('download.subsetFetching');}
      if (this.downloadRowCount < 1) {return this.$t('download.subsetEmpty');}
      return this.$t('download.subsetHelp');
    },
    /**
     * What the download is filtered by, worded as the chip bar words it: the
     * copy's own definition filters first, then the live chips over them.
     *
     * The spatial conditions lead, and they are named. A reader who has just
     * watched the map refit itself has no way of telling whether the file is
     * the area they chose or the view they are looking at, and the one
     * sentence that settles it is the one that names the area.
     */
    downloadFilterLabels() {
      return [
        ...this.spatialLabelsOf(this.appliedConditions),
        ...this.filterLabelsOf(this.appliedConditions),
      ];
    },
    /**
     * What a STREAMED read is filtered by: the live chips alone.
     *
     * `buildRemotePlan` compiles the streamed filter from `query.conditions`
     * and not from `appliedConditions`, because a read that bypasses the copy
     * owes the copy's definition nothing. The dialog has to list the same
     * conditions that read applies, or it names a filter the streamed file does
     * not hold to.
     */
    downloadStreamFilterLabels() {
      return [
        ...this.spatialLabelsOf(this.query.conditions),
        ...this.filterLabelsOf(this.query.conditions),
      ];
    },
    // How many rows the map draws for this preview now, so the "Show on map"
    // note does not claim tiles while the layer shows nothing. -1 means the
    // rows are on their way.
    drawnRows() {
      if (!this.mapWantsRows) {return null;}
      if (this.copyFetching || !this.copy) {return -1;}
      // The shapes the map was handed, not the rows the view holds. A row
      // whose geometry is null is a row the map cannot draw, and counting it
      // here would make the note claim a map full of rows over an empty one.
      return this.drawnFeatures ?? -1;
    },

    // --- The disclosure under the table -------------------------------------

    // Everything the rows on screen answer: the copy's own definition, then the
    // live chips over it. The reader can run this statement elsewhere and get
    // the same rows.
    appliedConditions() {
      const bounding = definitionConditions(this.copy?.definition, this.geoInfo.geometryColumn);
      return [...bounding, ...completeConditions(this.query.conditions)];
    },
    appliedShape() {
      return markRaw(projectConditions(this.appliedConditions, this.geoInfo));
    },
    /**
     * The row cap the disclosed statement carries, or null for none.
     *
     * A live view answers over rows the browser already holds, so there is no
     * cap to disclose: the statement above a filtered table ran with no LIMIT
     * at all. A copy that a rail stopped short is the exception. Its rows are
     * the first N of its definition, so the statement states that N and a
     * reader who runs it elsewhere gets the same rows.
     */
    sqlLimit() {
      const provenance = this.copy?.provenance ?? null;
      if (!provenance || provenance.complete !== false) {return null;}
      return this.copy.rows.length || null;
    },
    sql() {
      return queryToSql({
        conditions: this.appliedConditions,
        sort: this.query.sort,
        limit: this.sqlLimit,
      }, {
        table: this.sqlSource(),
        columns: this.copy?.columns ?? null,
        // The predicate a read would actually execute. For a column in metres
        // the chips compare a lon/lat ring against a column of eastings, which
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
    // How much of the collection the copy covers, when it covers part of it.
    // Null for a collection of one file, or for a copy that covers all of
    // them: there is then nothing to qualify.
    partitionNote() {
      // What the fetch covered, not what the collection holds: a key condition
      // that ruled out fifty-seven partitions did not leave the answer short,
      // and "from 1 of 58" would say it did.
      const total = this.runPartitions ?? this.partitionCount;
      const scanned = this.partitionsScanned;
      if (total < 2 || scanned === 0 || scanned >= total) {return null;}
      return this.$t('parquet.fromPartitions', {
        scanned: scanned.toLocaleString(this.$i18n.locale),
        count: total.toLocaleString(this.$i18n.locale),
      }, total);
    },
    /**
     * What the copy costs the browser, decoded, over every column it holds.
     *
     * The one figure the labels and the footer both state, so a reader never
     * sees two sizes for the same rows. A copy read before this field existed
     * reports its geometry instead, which is the smaller of the two and the
     * only number such a copy has.
     */
    copyBytes() {
      const provenance = this.copy?.provenance ?? null;
      if (!provenance) {return 0;}
      return Number(provenance.totalBytes) || Number(provenance.geometryBytes) || 0;
    },
    /**
     * The attribute filters the standing copy was fetched under.
     *
     * The copy control states them, because they bound the rows exactly as the
     * area does. A reader who filtered on a column and then forgot has no
     * other way to tell a copy of one value from a copy of the lot.
     */
    copyFilters() {
      return completeConditions(this.copy?.definition?.filters ?? []);
    },
    // What the footer says beyond its count. The copy control already states
    // the scope, so this is only the rail the read stopped at.
    footerNote() {
      const provenance = this.copy?.provenance ?? null;
      if (!provenance) {return null;}
      if (provenance.byteLimited) {
        return this.$t('query.copy.budgetNote', {
          size: formatBytes(this.copyBytes, this.$i18n.locale),
        });
      }
      // A row ceiling stops a read the budget never reached. The count is then
      // the only figure that says how far it got.
      if (provenance.complete === false) {
        return this.$t('query.copy.rowNote', {
          count: Number(provenance.rowCount || 0).toLocaleString(this.$i18n.locale),
        });
      }
      return null;
    },
    // Names the copy the table shows. A change means the rows that follow
    // replace the ones on screen, so the table scrolls back to the top. A live
    // filter is not such a change: the reader is narrowing the same copy, and
    // throwing their scroll position away for that would be rude.
    queryKey() {
      return `${this.fileUrl ?? ''}\n${this.generation}`;
    },
    // Where this table's column choice is kept. The file the table reads keys
    // it, as the Iceberg preview keys its own.
    columnStorageKey() {
      return this.fileUrl;
    },
    /**
     * The outline the chips ask for, which over a working copy is a drawn area
     * and nothing else.
     *
     * The mixin outlines whichever spatial chip is in effect. A live extent
     * chip is the map's own view, and outlining the frame of the canvas says
     * nothing the reader cannot already see; worse, it would compete with the
     * copy's boundary, which is the one outline that matters here. A drawn
     * area is a shape they made, so it stays.
     *
     * Through the mixin and not rebuilt here: the area it reports carries the
     * whole shape beside its ring, and an outline built from the ring alone
     * would draw the largest part of a boundary and leave its islands and
     * holes off the map.
     */
    activeArea() {
      const area = QueryChipsMixin.computed.activeArea.call(this);
      return area?.origin === 'area' ? area : null;
    },
    // Which of the three the estimate falls in. The dialog's buttons follow.
    //
    // Judged on what the browser would hold, not on what the read would move.
    // A compressed figure called a 60 MB table small, and the reader then met
    // a row rail they were never warned about.
    dialogTier() {
      const bytes = Number(this.dialogEstimate?.totalBytes ?? this.dialogEstimate?.bytes) || 0;
      if (bytes <= WORKING_COPY_BYTES) {return 'under';}
      return bytes > WORKING_COPY_MAX_BYTES ? 'ceiling' : 'over';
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
    // The reader set the "Show on map" box over rows that are already held, or
    // the map mounted after this preview published. Either way the copy goes
    // over again.
    mapWantsRows(wanted) {
      if (wanted && this.copy) {this.publishRows();}
    },
    // The reader switched a chip on while the map still painted tiles. Tiles
    // draw every row, the table no longer holds every row, and the two must
    // not disagree, which sets the "Show on map" box for them. It never goes
    // back off by itself: unchecking it is the reader's own call to keep.
    enabledChipCount(count, before) {
      if (count > before && !this.mapWantsRows) {
        this.$emit('update:showOnMap', true);
      }
    },
    mapApi(api, before) {
      if (api && !before && this.copy) {this.publishRows();}
      // A map the page built after the chip went on. The chip follows this one.
      if (api && this.liveExtentBbox) {this.watchMap();}
    },
    // The drawing mode ended. A ring that was drawn has already been handed
    // over and claimed, so anything left here is a draw that was cancelled:
    // Escape, or a second request that cancelled the first. The dialog is no
    // longer waiting for a ring, and a flag left standing would swallow the
    // next area the chip bar asks for and reopen the dialog over it.
    drawing(now, before) {
      if (before && !now) {this._dialogWantsRing = false;}
    },
    // The view changed, so the map's rows did. Every filter keystroke lands
    // here, which is why the publish itself is deferred to the next frame.
    view() {
      this.schedulePublish();
    },
    // The live extent chip went on or off. On, it follows the camera; off, it
    // stops. Arming is cheap and repeats are no-ops, so every view the chip
    // reports arms it again: an attempt that found no map left nothing
    // recorded, and the next one has to stand in for it.
    liveExtentBbox(box, before) {
      if (box) {this.watchMap();}
      else if (before) {this.unwatchMap();}
    },
    // The download is done with the selection it was opened on, so the chip
    // that follows the map catches up with wherever the map went meanwhile.
    // Not while an update is pending: the dialog is coming back, on this same
    // selection, and the copy behind it is still being read.
    downloadOpen(open) {
      if (!open) {this.syncExtentToMap();}
    },
    // The reader closed the update dialog without fetching anything, so the
    // download that sent them there is waiting on a copy that is never coming.
    // Nothing is held still for it.
    dialogOpen(open) {
      if (!open && this.downloadPending && !this._downloadAwaitsCopy) {
        this.downloadPending = false;
        this.syncExtentToMap();
      }
    }
  },
  created() {
    // One request budget for every partition this preview opens, so a scan of
    // fifty files does not open fifty times the connections one file would.
    // Not reactive: it holds in-flight requests.
    this.limiter = createRangeLimiter();
    // Unsubscribes the live extent chip from the map's own settle event.
    this._unwatchMap = null;
    // The frame the next publish is queued on, the frame the next streamed
    // take runs on, and the reverse index the pointer reads. None is state the
    // template renders.
    this._publishFrame = null;
    this._streamFrame = null;
    this._reverse = null;
    this._reverseFor = null;
    // The copy on screen is part of a read still in flight. Not reactive: the
    // template reads the copy's own provenance, and this only decides what a
    // cancelled or failed read leaves behind.
    this.streamedPartial = false;
    // Where the read in flight would carry on, as its last progress event
    // reported it, and the batches it has handed over. Both are what a stopped
    // read keeps: the rows, and the place they end. Not reactive — nothing
    // renders them, and the stream holds row objects by the hundred thousand.
    this._readCursor = null;
    this._resumeBaseBytes = 0;
    this._stream = null;
    // The gate a paused read awaits, as `{ promise, release }`, or null while
    // nothing is paused.
    this._pauseGate = null;
    // The reader left the dialog to draw a rectangle, so the ring they draw
    // belongs to the dialog rather than to the chip bar.
    this._dialogWantsRing = false;
    // A download is waiting on the copy this fetch is reading. Not reactive:
    // nothing renders it, and it only tells a dialog the reader closed apart
    // from a dialog that started a fetch.
    this._downloadAwaitsCopy = false;
  },
  beforeUnmount() {
    // The reader has navigated away: a bucket listing still walking its pages
    // and a fetch still scanning have nothing left to answer.
    this.loadAbort?.abort();
    this.fileAbort?.abort();
    this.copyAbort?.abort();
    // A read held at the pause gate would otherwise never settle, so its
    // promise and everything it closes over would outlive the component.
    this.releasePause();
    this.unwatchMap();
    this.cancelPublish();
    this.cancelStream();
  },
  methods: {
    /**
     * The FROM of the statement the disclosure shows: the files themselves, so
     * the statement is one a reader can run in another tool.
     *
     * Every partition the fetch scanned, not the first of them. A scan over a
     * partitioned collection answers from all of the partitions it opened, and
     * a FROM that named only the first described a statement whose rows are a
     * fraction of the ones above it.
     *
     * A quote in a URL is doubled, because the statement is text a reader may
     * paste anywhere.
     */
    sqlSource() {
      const quote = url => `'${String(url).replaceAll('\'', '\'\'')}'`;
      const scanned = this.copyFiles ?? [];
      if (scanned.length > 1) {
        return `read_parquet([${scanned.map(quote).join(', ')}])`;
      }
      const url = scanned[0] ?? this.fileUrl;
      return url ? quote(url) : 'data';
    },

    openScenes() {
      this.sceneOpen = !this.sceneOpen;
    },

    // See QueryChipsMixin.clearRunNotices. A live bar keeps only the one
    // notice that belongs to a chip: a shape the data's CRS cannot hold.
    clearRunNotices() {
      this.validationError = null;
    },

    /**
     * Open the selected asset: resolve its partitions, read the footer of the
     * first, and fetch the copy the reader opens with.
     */
    async loadData() {
      if (!this.selectedAsset) {return;}

      const loadId = ++this.loadId;
      this.loadAbort?.abort();
      // The files the preview is leaving have nothing left to answer either.
      this.fileAbort?.abort();
      this.copyAbort?.abort();
      // An abort is not enough on its own. A fetch already past its last await
      // writes its rows without ever reading the signal, and they would land
      // on the asset the reader selected since, under the new asset's URL.
      // Every write checks the id, so bumping it ends that fetch here.
      this.copyId++;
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
      this.setCopy(null);
      this.askedShowOnMap = false;
      this.partition = null;
      this.files = [];
      this.expandAll = null;
      this.allFiles = null;
      this.openSource = null;
      this.collectionRows = null;
      this.releasePause();
      this.copyFetching = false;
      this.copyProgressBytes = 0;
      this.copyProgressRows = 0;
      this.copyProgressDecoded = 0;
      this.copyPaused = false;
      this._readCursor = null;
      this._stream = null;
      this.copyError = null;
      this.lastRequest = null;
      this.copyFiles = [];
      this.extentSeeded = false;
      this.unwatchMap();
      // Another file has other columns, so the question asked of the one
      // before ends with it.
      this.query = createQueryState({ limit: null });
      this.validationError = null;
      this.drawnFeatures = null;
      this.columnFields = [];
      this.runPartitions = null;
      this.partitionsScanned = 0;
      this.dialogOpen = false;
      this.dialogDrawnShape = null;
      this.dialogEstimate = null;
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
        // Warm the rest of the expansion in the background, so a fetch that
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
        await this.openDefaultCopy();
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
    // the count at the partitions the copy covers, because the preview itself
    // does not depend on this number.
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

    /**
     * The copy a reader opens a collection with, which they did not ask for.
     *
     * Three outcomes, in order of how good an answer they are:
     *
     *   1. The whole dataset fits the default budget. Fetch all of it, and
     *      every question the reader can ask is answerable for ever after.
     *   2. It does not, but the collection's own footers describe a real
     *      cluster of rows. Fetch that box as an ordinary geometry-bounded
     *      copy: the boundary is drawn, and the control says "this area".
     *   3. The statistics cannot name a place (see `suggestDefaultBox`, which
     *      returns null rather than invent one). Fetch the first rows and call
     *      them a sample, which is what they are.
     *
     * Outcomes 2 and 3 are bounded by `copyOpeningBudget` rather than by the
     * default 50 MB. The whole 50 MB of a cluster is minutes of ranged requests
     * on a collection of many partitions, and the reader is waiting on a page
     * they have not asked anything of yet. A smaller copy that lands in seconds
     * answers most of what they will ask, and "Get more" and the update dialog
     * are there for the rest. Outcome 1 is untouched: the whole collection
     * already fits the budget, so there is nothing to trade.
     */
    openDefaultCopy() {
      if (!this.source) {return;}
      const whole = createCopyDefinition();
      let estimate = null;
      try {
        estimate = estimateCopy(this.source, whole, { budget: WORKING_COPY_BYTES });
      } catch (err) {
        console.warn('ParquetViewer: failed to estimate the collection', err);
      }
      if (estimate && Number(estimate.totalBytes ?? estimate.bytes) <= WORKING_COPY_BYTES) {
        return this.fetchCopy(whole, { initial: true });
      }
      const budget = this.copyOpeningBudget(estimate);
      const suggestion = suggestDefaultBox(this.source, { targetRows: QUERY_TARGET_ROWS });
      if (suggestion?.bbox) {
        const definition = createCopyDefinition({
          geometry: { kind: GEOMETRY_AUTO, bbox: suggestion.bbox },
        });
        // The box is the better copy only when its scan is about as fast as
        // the first rows would be. A spatial read pays for every geometry in
        // the row groups the box touches, kept or not, so the kept-byte
        // budget cannot bound its time: a box over a dense single-file
        // collection read sixty megabytes to keep a handful of rows. The
        // box's own estimate prices that scan, and a box that cannot land
        // soon gives way to the first rows, which cost exactly what they
        // keep.
        let placed = null;
        try {
          placed = estimateCopy(this.source, definition, { budget });
        } catch (err) {
          console.warn('ParquetViewer: failed to estimate the default box', err);
        }
        if (placed && placed.seconds <= FAST_COPY_TARGET_SECONDS * 1.5) {
          return this.fetchCopy(definition, { initial: true, budget });
        }
      }
      // No place to name, or none worth its scan. The first rows, labelled as
      // the sample they are.
      return this.fetchCopy(whole, { initial: true, targetRows: QUERY_TARGET_ROWS, budget });
    },

    /**
     * The decoded budget a copy the reader did not ask for may spend, from what
     * this reader's own connection has been measured at.
     *
     * Without an estimate there is nothing to scale and nothing is known to be
     * too large, so the default budget stands exactly as it did before.
     */
    copyOpeningBudget(estimate) {
      if (!estimate) {return WORKING_COPY_BYTES;}
      return fastCopyBudget({
        totalBytes: Number(estimate.totalBytes ?? 0),
        bytes: Number(estimate.bytes ?? 0),
        rowGroups: Number(estimate.rowGroups ?? 0),
        partitions: Number(estimate.partitions ?? 1),
        bytesPerSecond: observedBytesPerSecond(),
      });
    },

    /**
     * Which partitions a definition has to open, and which it cannot hold a
     * matching row in.
     *
     * A condition on a partition key answers from the partitions whose path
     * states a matching value. A box prunes too, from each partition's own
     * extent: the path states nothing a box can be compared with, so the
     * extents come from the footers, once per file and cached after that.
     * Without this a box over one country opens every partition of the
     * collection in file order, and the budget stops the read before it
     * reaches the country.
     */
    async prepareSource(definition, copyId) {
      const conditions = definitionConditions(definition, this.geoInfo.geometryColumn);
      let files = this.files;
      if (conditions.length > 0) {
        files = this.allFiles ?? this.files;
        if (files.length < this.partitionCount && this.expandAll) {
          try {
            this.allFiles = await this.expandAll();
            files = this.allFiles;
          } catch (err) {
            console.warn('ParquetViewer: failed to list every partition', err);
          }
        }
      }
      if (copyId !== this.copyId) {return null;}
      const { files: kept, pruned: keyPruned } = prunePartitions(
        files, conditions, readPartitionMetadata(this.partitionContext)?.keyNames,
      );
      files = kept;
      let pruned = keyPruned;
      // The box in the data's own CRS, which is what a partition's extent is
      // measured in.
      const shaped = projectConditions(conditions, this.geoInfo);
      if (shaped.bbox && files.length > 1) {
        // No limiter of the preview's: the pass reads a 64 KB footer per
        // partition and nothing else, so it is given its own wider request
        // budget (see utils/partitionExtent.js).
        const spatial = await prunePartitionsByExtent(files, shaped.bbox, {});
        if (copyId !== this.copyId) {return null;}
        files = spatial.files;
        pruned += spatial.pruned;
      }
      // The partitions this fetch covers, which is what its copy is complete
      // against. Pruning takes partitions out because they cannot hold a
      // matching row, so a scan of the ones that survive is the whole answer.
      // Without pruning the collection's own count stands, because a legacy
      // partitioned collection declares more partitions than the preview could
      // list.
      this.runPartitions = pruned > 0 ? files.length : this.partitionCount;
      return {
        ...this.source,
        files: files.map(url => (url === this.openSource.url ? this.openSource : url)),
        partitions: this.runPartitions,
      };
    },

    /**
     * Fetch a working copy. The one network action in the whole preview.
     *
     * The copy is replaced atomically: the rows, their geometry and the
     * provenance that describes them land together, or the copy that stood
     * stays exactly as it was and `copyError` says why.
     *
     * @param options.initial The preview's own opening fetch, which the reader
     *   did not ask for, so it neither empties the map nor ticks the box.
     * @param options.budget Decoded bytes the copy may hold, over every column.
     * @param options.maxRows Hard row ceiling.
     * @param options.targetRows Rows the read aims for, for a labelled sample.
     * @param options.resume A cursor from an earlier read of the same
     *   definition. The rows this read brings back are **appended** to the copy
     *   that stands rather than replacing it, which is what "Get more" is.
     *
     * The first copy of a preview fills the table as it reads. A reader who
     * opens a large collection waits tens of seconds for the whole of it, and
     * a spinner over an empty drawer for that long says nothing about what is
     * coming. A fetch that replaces a copy does not stream: the rows on screen
     * are a true answer until the new ones are all here, and swapping them
     * group by group would make the table flicker through answers nobody asked
     * for. A resume streams whatever else is true, because its rows are added
     * to the ones on screen and never replace them.
     */
    async fetchCopy(definition, options = {}) {
      if (!this.source) {return;}
      const {
        initial = false, budget = WORKING_COPY_BYTES,
        maxRows = WORKING_COPY_MAX_ROWS, targetRows = null, resume = null,
      } = options;
      // The copy a resume grows. Read before anything else: every branch below
      // has to know whether there is a copy being extended or replaced.
      const base = resume ? this.copy : null;
      if (resume && !base) {return;}
      // A shape the data's CRS cannot hold. Fetching the attribute filters
      // alone would answer over the whole collection and look like an answer
      // to the area the reader chose, so the fetch does not start.
      const shaped = projectConditions(
        definitionConditions(definition, this.geoInfo.geometryColumn), this.geoInfo,
      );
      if (!shaped.ok) {
        this.copyError = this.$t('query.chips.geometryOutsideCrs', { crs: this.geoInfo.crs || '?' });
        return;
      }
      this.lastRequest = { definition, options: { ...options, initial: false } };

      const copyId = ++this.copyId;
      this.copyAbort?.abort();
      // A superseded read may be sitting at the pause gate. Its signal is
      // aborted now, so letting it through ends it rather than resuming it.
      this.releasePause();
      const abort = new AbortController();
      this.copyAbort = abort;
      this.copyFetching = true;
      this.copyProgressBytes = 0;
      this.copyProgressRows = 0;
      this.copyProgressDecoded = 0;
      this.copyError = null;
      // A read that supersedes a paused one is not paused. Its `finally` never
      // runs — the id has moved on — so the flag is cleared here, or the
      // control offers Resume for a read that is running at full speed.
      this.copyPaused = false;
      this._readCursor = resume ?? null;
      // What the copy held before this read, so a stop part way through a
      // resume can state the size of everything kept, not of the one read the
      // progress counter was watching.
      this._resumeBaseBytes = resume ? Number(base?.provenance?.totalBytes) || 0 : 0;
      if (!initial && !resume) {
        this.askShowOnMap();
        // Take the old rows off the map while the new ones read. The opening
        // fetch is the preview's own, so it leaves the map as it found it. A
        // resume adds to what is drawn, so it leaves the map alone too.
        this.$emit('query-start');
      }
      // A copy that is itself part of a read in flight is not a copy the reader
      // has. The read that was filling it is over, so it goes now. Kept, it
      // would stop this read from streaming, and a failure here would label its
      // rows "the copy you had". A resume is the one case that keeps it: those
      // rows are the copy it is extending.
      if (this.streamedPartial && !resume) {this.setCopy(null);}
      // Nothing stands behind this fetch, so its rows go on screen as they
      // decode. See the note above.
      const streaming = Boolean(resume) || !this.copy;
      // The batches the read hands over, and the copy they build. Made once the
      // partitions are known, because the columns a batch carries come from
      // them; `stopCopy` finds it null until then, which is right, since a read
      // that has not opened a partition has handed nothing over.
      let stream = null;
      try {
        const prepared = await this.prepareSource(definition, copyId);
        if (!prepared || copyId !== this.copyId) {return;}
        // The columns the read fetches, which are not every column the file
        // declares: the GeoParquet bbox covering struct describes the geometry
        // rather than the feature, and the read leaves it behind.
        stream = {
          definition,
          copy: base,
          columns: base?.columns ?? workingCopyColumns(prepared),
          values: base?.values ?? [],
          pending: [],
        };
        this._stream = stream;
        const copy = await fetchWorkingCopy(prepared, definition, {
          budget,
          maxRows,
          targetRows,
          startCursor: resume,
          // What the reader already holds, so the budget bounds the copy and
          // not each read of it. `fetchMoreCopy` clamps the budget itself the
          // same way, from `remainingCopyBytes`; this is the other half of it,
          // because a resume that fits its clamped budget can still carry the
          // copy past the ceiling on the group it reads first.
          heldBytes: this._resumeBaseBytes,
          waitToContinue: () => this.waitWhilePaused(),
          onProgress: (progress) => {
            if (copyId === this.copyId) {
              this.copyProgressBytes = Number(progress?.bytes ?? 0);
              this.copyProgressDecoded = Number(progress?.decodedBytes ?? 0);
              this.copyProgressRows = (base?.rows?.length ?? 0) + Number(progress?.rows ?? 0);
              // Where a read starting now would carry on. Reported with the
              // batch it belongs to, so the rows the reader has and the place
              // they end can never describe different reads.
              this._readCursor = progress?.cursor ?? this._readCursor;
            }
          },
          onBatch: streaming
            ? (batch) => {
              if (copyId !== this.copyId) {return;}
              stream.pending.push(batch);
              this.scheduleStream(definition, stream, copyId);
            }
            : null,
          signal: abort.signal,
        });
        if (copyId !== this.copyId) {return;}
        this.copyFiles = (prepared.files ?? [])
          .map(entry => (typeof entry === 'string' ? entry : entry?.url))
          .filter(Boolean);
        // A frame still queued would put the partial copy back over the
        // finished one.
        this.cancelStream();
        if (resume) {
          // The batches no frame reached. The read hands its last batch over
          // and resolves in the microtask after it, so one is nearly always
          // waiting; dropped, those rows are gone for good, because the cursor
          // the grown copy takes has already moved past them.
          this.drainStream(stream);
          this.takeGrownCopy(base, copy, stream);
        } else {this.takeCopy(copy);}
        this.error = null;
      } catch (err) {
        if (copyId !== this.copyId || abort.signal.aborted || err?.name === 'AbortError') {return;}
        console.error('ParquetViewer: the working copy failed', err);
        // A resume that failed part way still leaves the reader with every row
        // it added to the copy they had. Those rows are honest, so they are
        // kept and labelled, and the banner says what went wrong above them.
        if (resume) {
          this.cancelStream();
          this.drainStream(stream);
          if (this.copy) {this.keepPartialCopy(this.copy);}
        } else if (streaming && this.copy) {
          // A streamed copy is part of the read that just failed, not a copy the
          // reader had. It goes, so the banner's "the rows below are from the copy
          // you had" never describes rows from the failure itself.
          this.setCopy(null);
        }
        // Without the trim the banner reads "...with 0 bytes.. The rows": the
        // message ends its own sentence, and so does the one it goes into. The
        // key follows the clear above: with no copy left there are no rows
        // below to send the reader to.
        const reason = String(err.message ?? '').replace(/\.+$/, '');
        this.copyError = this.transportMessage(err)
          || this.$t(this.copy ? 'query.copy.failed' : 'query.copy.failedNoCopy', { message: reason });
        if (this.copy) {
          // The map was emptied for this fetch. The copy that still stands goes
          // back on it, as a result of its own: the map keys a result off the
          // generation, so drawing the same rows again is a new draw.
          this.generation += 1;
          this.schedulePublish();
        } else {
          // Nothing to fall back to, so the map returns to what it drew before.
          this.$emit('query-failed');
        }
      } finally {
        if (copyId === this.copyId && !abort.signal.aborted) {
          this.copyFetching = false;
          this.copyPaused = false;
          this.copyProgressBytes = 0;
          this.copyProgressRows = 0;
          this.copyProgressDecoded = 0;
          this._stream = null;
        }
      }
    },

    /**
     * The reader stopped a fetch.
     *
     * Stopping keeps what the read had already brought back. A reader who
     * stops a long fetch has decided the wait is not worth the rest of it, not
     * that the rows on screen were a mistake: throwing them away sent them
     * back to an empty drawer and a second wait for the same first rows. So the
     * streamed rows become a copy of their own, labelled as the first N rows
     * they are, with the place the read stopped kept so "Get more" can take it
     * up again.
     *
     * A read that has streamed nothing — a replacement fetch over a copy that
     * stands — leaves that copy exactly as it was, which is what it already did.
     */
    stopCopy() {
      if (!this.copyFetching) {return;}
      // Whatever the read has handed over but not yet put on screen. Those rows
      // are as much the reader's as the ones already there.
      this.cancelStream();
      this.drainStream(this._stream);
      const kept = this.streamedPartial ? this.copy : null;
      this.copyId++;
      this.copyAbort?.abort();
      this.releasePause();
      this.copyFetching = false;
      this.copyPaused = false;
      this.copyProgressBytes = 0;
      this.copyProgressRows = 0;
      this._stream = null;
      if (kept) {
        this.keepPartialCopy(kept);
        return;
      }
      if (this.copy) {
        this.generation += 1;
        this.schedulePublish();
      }
    },

    /**
     * Hold the read still, between row groups.
     *
     * The scan awaits `waitWhilePaused` before each row group and each
     * partition, so a pause takes effect as soon as the request in flight comes
     * back and costs nothing that was already paid for. Nothing is thrown away:
     * the rows stay on screen, the place is kept, and Resume carries on from it.
     */
    pauseCopy() {
      if (!this.copyFetching || this.copyPaused) {return;}
      let release = null;
      const promise = new Promise((resolve) => { release = resolve; });
      this._pauseGate = { promise, release };
      this.copyPaused = true;
    },

    resumeCopy() {
      if (!this.copyPaused) {return;}
      this.copyPaused = false;
      this.releasePause();
    },

    // What the read awaits between row groups. Undefined when nothing is
    // paused, which awaits in one microtask and costs the scan nothing.
    waitWhilePaused() {
      return this._pauseGate?.promise;
    },

    // Let a held read through, whatever happens to it next. A read whose signal
    // has been aborted ends at the abort check the gate is followed by, so this
    // is how a stopped or superseded read stops sitting on a promise.
    releasePause() {
      const gate = this._pauseGate;
      this._pauseGate = null;
      gate?.release?.();
    },

    /**
     * Extend the copy the reader has, from where its read left off.
     *
     * The same definition and the same file list, resumed at the cursor the
     * copy carries, for another opening budget's worth of rows. The rows are
     * appended, so the reader keeps every answer they already had and simply
     * has more of them.
     */
    fetchMoreCopy() {
      const cursor = this.copy?.cursor ?? null;
      if (!cursor || this.copyFetching || !this.source) {return;}
      let estimate = null;
      try {
        estimate = estimateCopy(this.source, this.copy.definition, { budget: WORKING_COPY_BYTES });
      } catch (err) {
        console.warn('ParquetViewer: failed to estimate the rest of the copy', err);
      }
      // Each resume measures its own budget from zero, so without this the
      // copy could grow past the ceiling one press at a time. The rail is
      // what the browser can still filter inside a keystroke, which is the
      // promise the whole working copy rests on.
      const remaining = remainingCopyBytes(this.copy?.provenance?.totalBytes);
      if (remaining <= 0) {return;}
      return this.fetchCopy(this.copy.definition, {
        resume: cursor,
        budget: Math.min(this.copyOpeningBudget(estimate), remaining),
      });
    },

    retryCopy() {
      if (!this.lastRequest) {return this.openDefaultCopy();}
      // A failed resume kept the rows it added, so its stored cursor is
      // stale: replaying it would append the same stretch twice. The copy
      // carries the cursor those kept rows end at, and `fetchMoreCopy` reads
      // that one.
      if (this.lastRequest.options?.resume) {return this.fetchMoreCopy();}
      return this.fetchCopy(this.lastRequest.definition, this.lastRequest.options);
    },

    /**
     * Put the rows read so far on screen, at most once per frame.
     *
     * One batch of a working copy can be a whole row group of a hundred
     * thousand rows, and a read of fifty-eight partitions reports many of
     * them. A take per batch rebuilt every row read so far, once per batch,
     * which is quadratic in the rows of the copy and froze the drawer. One
     * take per frame costs one rebuild per frame, which is the most a reader
     * can see.
     */
    scheduleStream(definition, stream, copyId) {
      if (this._streamFrame !== null) {return;}
      const run = () => {
        this._streamFrame = null;
        if (copyId !== this.copyId) {return;}
        this.takeStreamedCopy(definition, stream);
      };
      this._streamFrame = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(run)
        : setTimeout(run, 0);
    },
    cancelStream() {
      if (this._streamFrame === null) {return;}
      if (typeof cancelAnimationFrame === 'function') {cancelAnimationFrame(this._streamFrame);}
      else {clearTimeout(this._streamFrame);}
      this._streamFrame = null;
    },
    /**
     * The copy the batches read so far make up.
     *
     * `appendToWorkingCopy` extends the arrays the copy already holds, and the
     * table's value arrays grow beside them, so a batch costs its own rows and
     * not the rows before it. The copy object it returns is new, so the view
     * recomputes; the arrays inside it are the ones that were passed in, so
     * nothing may hold an older copy's arrays and expect them to stand still.
     */
    takeStreamedCopy(definition, stream) {
      for (const batch of stream.pending) {
        stream.copy = appendToWorkingCopy(stream.copy, batch, stream.copy ? {} : {
          definition,
          columns: stream.columns,
          fields: this.columnFields,
          // A copy still reading is no scope at all. It is labelled "Updating…"
          // while `copyFetching` holds, and the scope the read turned out to be
          // lands with the finished copy. The appends that follow carry this
          // provenance on, with the row count brought up to date.
          provenance: createProvenance({
            scope: SCOPE_SAMPLE, rowCount: batch.rows.length, complete: false,
          }),
        });
        for (const row of batch.rows) {
          stream.values.push(stream.columns.map(name => row[name]));
        }
      }
      stream.pending.length = 0;
      this.takeCopy(stream.copy, { streaming: true, values: stream.values });
    },

    // Every batch the read handed over but no frame has shown yet. A reader who
    // stops a fetch between two frames has paid for those rows, so they go on
    // screen rather than into the bin.
    drainStream(stream) {
      if (!stream || stream.pending.length === 0) {return;}
      this.takeStreamedCopy(stream.definition, stream);
    },

    /**
     * The copy a resume produced: what stood, plus the rows this read added.
     *
     * The streamed path has already appended every batch into `stream.copy`, so
     * the rows are in place and only the provenance and the cursor are left to
     * settle. The read that cannot stream — the one that reads geometry by row
     * identity afterwards — hands its rows over whole, and they are appended
     * here instead.
     */
    takeGrownCopy(base, added, stream) {
      let grown = stream.copy;
      let values = stream.values;
      if (!grown || grown === base) {
        grown = appendToWorkingCopy(base, {
          rows: added.rows, refs: added.refs, geometries: added.geometries,
        }, {});
        values = [
          ...(base.values ?? []),
          ...added.rows.map(row => grown.columns.map(name => row[name])),
        ];
      }
      this.takeCopy({
        ...grown,
        cursor: added.cursor ?? null,
        provenance: mergeProvenance(base.provenance, added.provenance, grown.rows.length),
      }, { values });
    },

    /**
     * The rows a stopped or failed read had already streamed, settled as a copy.
     *
     * They are not the copy the reader defined — the read never finished — so
     * the provenance says `complete: false` and the control says "first N rows"
     * over the boundary the definition drew. The cursor the read reported last
     * rides along, which is what lets "Get more" take up exactly where the
     * reader stopped it.
     */
    keepPartialCopy(copy) {
      const stated = Number(this.source?.totalRows);
      const rowCount = copy.rows.length;
      this.takeCopy({
        ...copy,
        cursor: this._readCursor ?? null,
        provenance: createProvenance({
          ...copy.provenance,
          complete: false,
          // The boundary the definition drew is still the truth about where
          // these rows came from, whatever stopped the read.
          scope: definitionRing(copy.definition) ? SCOPE_SUBSET : SCOPE_SAMPLE,
          rowCount,
          totalBytes: this.copyProgressDecoded
            ? (this._resumeBaseBytes || 0) + this.copyProgressDecoded
            : copy.provenance?.totalBytes || 0,
          totalRows: Number.isFinite(stated) && stated > rowCount ? stated : rowCount,
          // A read that was stopped counted only what it read, so no total it
          // reports is a total of the definition.
          totalRowsExact: false,
          partitionsScanned: copy.provenance?.partitionsScanned || this.partitionsScanned,
        }),
      }, { values: copy.values });
    },

    /**
     * A fetched copy becomes the copy. The one place `this.copy` is written.
     *
     * The table's value arrays are built here, once: the view maps indexes
     * through them on every keystroke, and building a row object per rendered
     * row on a wide table costs more than the render.
     */
    takeCopy(copy, { streaming = false, values = null } = {}) {
      // A frame that adds rows to a copy already streaming is the same result
      // going on, not a new one. The generation names one result: bumped per
      // frame, the table would scroll back to the top and drop the reader's
      // selected row per row group, and the map would refit and tear its
      // layers down just as often. The first frame of a read is a new result
      // and must bump, or the map never draws it at all.
      const appending = streaming && this.streamedPartial;
      const built = values ?? copy.rows.map(row => copy.columns.map(name => row[name]));
      this.setCopy(markRaw({ ...copy, values: built }));
      this.streamedPartial = streaming;
      this.partitionsScanned = copy.provenance.partitionsScanned ?? 0;
      if (!appending) {this.generation += 1;}
      // Only a finished copy offers the extent chip. A read still in flight
      // would offer it once per row group, and a reader who took it away would
      // watch it come back.
      if (!streaming) {this.seedExtentChip();}
      this.schedulePublish();
    },

    // The copy, and the boundary the map draws for it. One write, so the
    // outline can never describe a copy the preview no longer holds.
    setCopy(copy) {
      this.copy = copy;
      this.streamedPartial = false;
      this.drawnFeatures = null;
      this._reverse = null;
      this._reverseFor = null;
      const ring = copy ? definitionRing(copy.definition) : null;
      // 'area' and not 'extent', whatever chose the box. This is a boundary
      // now: the rows inside it are the rows the browser holds, so the outline
      // has to sit exactly on it. The inset of a captured view belongs to a
      // shape that only echoes where the reader was looking.
      this.$emit('copy-overlay', ring ? { ring, origin: 'area' } : null);
    },

    /**
     * Offer the live extent chip, switched off.
     *
     * Off by default on purpose. A reader who has just opened a collection is
     * looking at a map that was fitted to the data, so an extent filter would
     * match everything and teach them nothing; the first time they pan, it
     * would silently start hiding rows. Off, it is a thing they turn on when
     * they want it, and from then on it follows the map.
     *
     * Once per file. A chip the reader removed stays removed.
     */
    seedExtentChip() {
      if (this.extentSeeded || !this.canDrawArea) {return;}
      const held = this.query.conditions.find(c => isExtentChip(c) || isAreaChip(c));
      if (held) {return;}
      const box = normalizeBbox(this.mapApi?.getBounds?.());
      if (!box) {return;}
      this.extentSeeded = true;
      this.query = {
        ...this.query,
        conditions: [
          ...this.query.conditions,
          { ...createExtentCondition(this.geometryColumnForQuery, box), enabled: false },
        ],
      };
    },

    // The reader chose "Map extent" from the geometry menu. In the live tier
    // that means: filter to the view, and keep following it.
    captureLiveExtent() {
      if (!this.captureExtent()) {return false;}
      this.extentSeeded = true;
      return true;
    },

    // --- The map's own view -------------------------------------------------

    /**
     * Follow the camera, for as long as the extent chip is on.
     *
     * Every view the map settles in re-filters the copy. No request is made:
     * the box is compared against boxes the browser already holds, which is
     * what makes a filter that follows the map affordable at all.
     */
    watchMap() {
      if (this._unwatchMap || !this.mapApi?.onSettled) {return;}
      const off = this.mapApi.onSettled(bounds => this.onMapSettled(bounds));
      // No map to subscribe to yet. Nothing is recorded, so the next view the
      // chip reports arms the watch again. A no-op unsubscribe recorded here
      // read as a live subscription, and the filter never followed the map.
      if (typeof off !== 'function') {return;}
      this._unwatchMap = off;
      // The chip may have been switched on over a map that has not moved
      // since, so take the view it is showing now.
      this.onMapSettled(this.mapApi.getBounds?.());
    },
    unwatchMap() {
      this._unwatchMap?.();
      this._unwatchMap = null;
    },
    /**
     * The camera came to rest, so the chip that follows it moves with it.
     *
     * Unless a download is on the table. The map refits itself to every
     * working copy that lands, with padding, so the view that follows an
     * update is wider than the copy that caused it — and a chip that followed
     * it there would ask the fresh copy about ground outside its boundary, put
     * the block the reader has just answered back up, and send them round the
     * same loop for as long as they kept pressing Update. The selection the
     * download was opened on is held still until the download is done with it;
     * `syncExtentToMap` hands the chip back to the camera afterwards.
     */
    onMapSettled(bounds) {
      if (this.downloadOpen || this.downloadPending) {return;}
      const box = normalizeBbox(bounds ?? this.mapApi?.getBounds?.());
      if (!box) {return;}
      const chip = this.query.conditions.find(c => isExtentChip(c) && isEnabledCondition(c));
      if (!chip) {return;}
      const same = Array.isArray(chip.bbox) && chip.bbox.length === box.length
        && box.every((value, index) => value === chip.bbox[index]);
      if (same) {return;}
      // Not through `applyConditions`: the reader did not edit anything, the
      // map moved, so this must not clear the notice that says their view has
      // left the copy.
      this.query = {
        ...this.query,
        conditions: this.query.conditions.map(c => (c.id === chip.id ? { ...c, bbox: box } : c)),
      };
    },

    /**
     * Give the chip back to the camera.
     *
     * Called when a download lets go of the selection. Without it the chip
     * would sit on the box the download was opened on until the reader moved
     * the map themselves, and the table under a map they can see would answer
     * for a view they have left.
     */
    syncExtentToMap() {
      if (this.downloadOpen || this.downloadPending) {return;}
      this.onMapSettled(this.mapApi?.getBounds?.());
    },

    // --- The update dialog --------------------------------------------------

    /**
     * Open the dialog. `prefer` forces the geometry it opens on, which is how
     * "Update working copy to this area" lands on the area that raised it
     * rather than on the copy the reader is replacing. `box` is the extent
     * that area is, when the caller has one in particular: see
     * `dialogExtentBox`.
     */
    openDialog({ prefer = null, shape = null, box = null } = {}) {
      // The copy's own filters come first. They are part of what the reader
      // has, so the dialog shows them rather than let an Update quietly drop
      // them. The live chips follow, which is what the reader is asking of
      // those rows now.
      const live = completeConditions(this.query.conditions)
        .filter(condition => !isExtentChip(condition) && !isAreaChip(condition));
      this.dialogFilters = [...this.copyFilters, ...live].map(condition => ({ ...condition }));
      this.dialogDrawnShape = shape;
      this.dialogPreferGeometry = prefer;
      this.dialogExtentBox = box ? normalizeBbox(box) : null;
      this.dialogEstimate = null;
      this.dialogMounted = true;
      this.dialogOpen = true;
    },

    /**
     * The spatial conditions, named for the dialog's own list.
     *
     * One line per KIND, not per condition: the copy's own boundary and a live
     * chip over it are two conditions and one question, and a list that said
     * "Inside the map extent you captured" twice would read as a bug. Which of
     * the two a reader is looking at is what the wording says; whether both
     * reach the remote reader is what the unexpressed notes say.
     */
    spatialLabelsOf(conditions) {
      const labels = completeConditions(conditions)
        .map((condition) => {
          const kind = conditionType(condition);
          if (kind === CONDITION_AREA) {return this.$t('download.selection.area');}
          if (kind === CONDITION_EXTENT) {return this.$t('download.selection.extent');}
          return null;
        })
        .filter(Boolean);
      return [...new Set(labels)];
    },

    // Attribute chips as the chip bar words them, for the dialog's filter list.
    filterLabelsOf(conditions) {
      return completeConditions(conditions)
        .filter(condition => conditionType(condition) === CONDITION_ATTRIBUTE)
        .map((condition) => {
          const op = this.$t(`query.operators.${condition.op}`);
          if (!needsValue(condition.op)) {return `${condition.column} ${op}`;}
          return `${condition.column} ${op} ${condition.value ?? ''}`.trim();
        });
    },

    /**
     * Download the rows the table shows.
     *
     * The dataset is built from the copy's own arrays and the indexes
     * `queryCopy` just returned, so the file holds exactly the rows on screen,
     * in exactly the order they are sorted in — no filter is sent to the
     * engine at all, because a second evaluation of the same chips is a second
     * chance for the two to disagree. That is the whole reason this path
     * exists rather than re-reading the source file.
     *
     * The library is imported here and not at the top of this component: it
     * carries the extract planner and seven format writers, and a reader who
     * only looks at a table must not fetch them.
     */
    async openDownload() {
      if (!this.canDownloadCopy || this.downloadPreparing) {return;}
      this.downloadPreparing = true;
      try {
        await this.prepareDownload();
      } finally {
        this.downloadPreparing = false;
      }
      this.downloadOpen = true;
    },

    /** Everything `openDownload` has to have in place before the dialog opens. */
    async prepareDownload() {
      this.downloadMounted = true;
      const [{ datasetFromCopy, datasetFromCopyView }, { filterFromConditions }] = await Promise.all([
        import('../utils/download/memory.js'),
        import('../utils/download/filter.js'),
      ]);
      const narrowed = this.view.count !== this.copy.rows.length
        || Boolean(this.query.sort?.column);
      const options = { id: this.fileUrl ?? undefined, title: this.previewTitle };
      const dataset = narrowed
        ? datasetFromCopyView(this.copy, this.view.rows, options)
        : datasetFromCopy(this.copy, options);
      // Nothing to express: the rows are already the answer. The conditions are
      // still run through the filter builder so the dialog can say which of
      // them a reader could NOT have sent to a remote reader — the code echo
      // beside it is a remote request, and that request would differ.
      const { unexpressed } = filterFromConditions(this.appliedConditions);
      this.downloadUnexpressed = unexpressed;
      this.downloadPlan = markRaw({
        dataset,
        area: null,
        filter: { spec: 'cng-filter/1.0' },
      });
      this.downloadStreamPlan = null;
      this.downloadStreamUnexpressed = [];
      this.downloadStreamRefusal = null;
      this.downloadEcho = null;
      await this.buildRemotePlan();
    },

    /**
     * The remote half of a download: the portable request, and the streamed
     * read when the copy cannot answer.
     *
     * Both are derived from the published collection and cost no request of
     * their own — `describeDataset` reads the collection JSON the page already
     * has. A failure here is not fatal: the copy download still works, the
     * code echo is simply absent, and a blocked copy is left with Update
     * working copy, which is the other honest answer.
     *
     * The copy cannot answer — it stopped short, or the chips reach past its
     * boundary — so this reads the remote parquet again and writes the output
     * as it goes. Only the two streaming formats can be written that way, and
     * the dialog says so.
     *
     * The area it filters on is the chip's WHOLE geometry, holes and islands
     * and all, and not the exterior ring a working-copy fetch uses. That is
     * the one place in this feature where the two differ on purpose: a fetch
     * by the exterior ring is a safe superset the copy then filters exactly,
     * and a streamed read has no second pass to correct it with.
     *
     * A failure here is not fatal to the dialog: the reader is left with
     * Update working copy, which is the other honest answer.
     *
     * ## A source whose coordinates are not lon/lat
     *
     * Both halves change, and in opposite directions.
     *
     * The echo is the remote equivalent of what the table shows, and a remote
     * read compares the area against the file's own numbers with no transform
     * anywhere — so the area has to be stated in the file's CRS or the
     * statement selects nothing at all. `appliedShape` has already moved every
     * spatial chip into that CRS for the table's own SQL, so the echo is built
     * from the same conditions, and the descriptor and the area document both
     * say which CRS the numbers are in. A shape that does not go into the CRS
     * at all leaves the echo with no area rather than a lon/lat one.
     *
     * The streamed read is refused outright. The library writes WGS84 into
     * every output it can label and omits the CRS from the one it cannot, so a
     * streamed GeoParquet of a projected file would assert lon/lat over metres
     * (see utils/download/crs.js). A reader is left with Update working copy,
     * which reprojects on the way in and is therefore the honest route to every
     * format.
     */
    async buildRemotePlan() {
      try {
        const [{ describeDataset }, { areaFromConditions, filterFromConditions }, crs, spec] = await Promise.all([
          import('../utils/download/descriptor.js'),
          import('../utils/download/filter.js'),
          import('../utils/download/crs.js'),
          import('@cngeo/spec'),
        ]);
        const support = describeDataset(this.stac, { assetKey: this.selectedAsset?.getKey?.() });
        if (!support.supported) {return;}
        const sourceCrs = this.geoInfo.crs;
        const lonLat = crs.isLonLatCrs(sourceCrs);
        // Everything the rows on screen answer, not only the live chips: the
        // copy's own definition bounds them too, and a request that left it
        // out would read more of the file than the table ever showed. Over a
        // projected file these are the reprojected conditions, which are also
        // the ones the statement under the table runs.
        const shaped = this.appliedShape;
        const echoConditions = lonLat ? this.appliedConditions : shaped.conditions;
        const area = shaped.ok
          ? areaFromConditions(echoConditions, { name: this.$t('query.chips.drawnArea') })
          : null;
        const { filter } = filterFromConditions(echoConditions);
        this.downloadEcho = markRaw({
          dataset: crs.descriptorInCrs(support.descriptor, sourceCrs),
          area: area ? crs.areaDocumentInCrs(spec.toAreaDocument(area), sourceCrs) : null,
          filter,
        });
        // `echoRequest` drops an area ref it cannot inline, so a shape that
        // would not go into the file's CRS leaves the statement with its
        // attribute filters and NO spatial test — a statement that reads the
        // whole collection under a sentence naming an area. Never quietly: the
        // dialog lists this beside the other filters it cannot carry.
        if (filter.area && !area) {
          this.downloadUnexpressed = [
            ...this.downloadUnexpressed,
            { kind: 'area', reason: crs.UNEXPRESSED_AREA_CRS, crs: sourceCrs ?? '' },
          ];
        }
        /*
         * The streamed read answers the LIVE question and not the copy's own.
         *
         * A read that bypasses the copy owes nothing to the boundary that copy
         * was fetched under — and that boundary is carried as the exterior
         * ring of its largest part, which is a safe superset for a fetch the
         * copy then filters exactly and the wrong shape for a download that
         * has no second pass. The live chip carries the whole geometry, holes
         * and islands and all, so that is what filters this one.
         *
         * Offered only when there is a shape to stream against: a filter with
         * no area at all would read the entire file.
         *
         * And only over a file whose coordinates are lon/lat. The area could be
         * reprojected into the file's CRS — the echo's is — but nothing the
         * library can write would then say so: the GeoParquet writer omits the
         * CRS, which *means* lon/lat, and every other writer states WGS84
         * outright. A streamed read of a projected file is therefore refused
         * with a reason rather than offered with a caveat.
         */
        const live = areaFromConditions(this.query.conditions, {
          name: this.$t('query.chips.drawnArea'),
        });
        if (this.downloadBlocked && live && !lonLat) {
          this.downloadStreamRefusal = crs.REFUSAL_CRS_STREAM;
        } else if (this.downloadBlocked && live) {
          const compiled = filterFromConditions(this.query.conditions);
          this.downloadStreamUnexpressed = compiled.unexpressed;
          this.downloadStreamPlan = markRaw({
            dataset: support.descriptor, area: live, filter: compiled.filter,
          });
        }
      } catch (err) {
        console.error(err);
      }
    },

    /**
     * The reader pressed Update working copy from inside the download dialog.
     *
     * The download dialog has to close, and its plan has to go with it. That
     * plan holds a memory dataset over the copy's **live arrays**: `setCopy`
     * replaces the copy wholesale, leaving the plan pointing at arrays nothing
     * else holds, and `appendToWorkingCopy` grows the arrays in place while the
     * memory engine is still reading them a batch at a time. Either way a
     * dialog left standing says one row count over a file that holds another.
     * The plan is cheap to rebuild and is rebuilt when the dialog reopens.
     *
     * `updateToLiveArea`, not a bare `openDialog`: what blocked the download is
     * the live area or extent, so the update dialog has to open on that shape
     * rather than on the boundary of the copy being replaced — otherwise the
     * reader fetches the same copy again and the block stands.
     *
     * One action, and the download is part of it. The reader asked for a file,
     * not for a working copy, so the copy is fetched and the dialog comes back
     * on the same selection rather than leaving them to find the Download
     * button again — and `downloadPending` holds that selection still while the
     * map refits itself to the copy that just landed.
     */
    updateCopyForDownload() {
      this.downloadPending = true;
      this.downloadOpen = false;
      this.downloadPlan = null;
      this.downloadStreamPlan = null;
      this.downloadUnexpressed = [];
      this.downloadStreamUnexpressed = [];
      this.downloadStreamRefusal = null;
      this.downloadEcho = null;
      this.updateToLiveArea();
    },

    /**
     * The copy has answered the download's question, or it never will.
     *
     * Either way the selection stops being held: the chip follows the map
     * again from the next view the camera settles in. A failed or superseded
     * fetch leaves the reader at the table with the banner that says so, and
     * no dialog over it claiming a file it cannot write.
     */
    resumeDownload() {
      this.downloadPending = false;
      this._downloadAwaitsCopy = false;
      if (this.copyError || !this.canDownloadCopy) {
        this.syncExtentToMap();
        return undefined;
      }
      return this.openDownload();
    },

    // The live extent or drawn area has left the copy, and the reader wants a
    // copy that covers it.
    updateToLiveArea() {
      // The whole shape, not the ring of its largest part: the copy has to
      // cover the islands and respect the holes of the area the reader is
      // asking about, and a copy defined by one ring of it could never answer
      // `copyCoverage` with 'inside' — the notice and its button would stand
      // there for ever, one Update after another.
      if (this.liveAreaShape) {
        this.openDialog({ prefer: 'drawn', shape: this.liveAreaShape });
        return;
      }
      // The chip's own box, not the camera's. They are the same box while the
      // chip is following the map, and they are not the same box the moment
      // anything holds the chip still — which is exactly what a download does.
      this.openDialog({ prefer: 'extent', box: this.liveExtentBbox });
    },

    // The definition the dialog proposes now, from the choice it reports and
    // what only this component knows: where the map is looking.
    definitionFor({ geometry, filters }) {
      const current = this.copy?.definition ?? null;
      let shape = null;
      if (geometry === 'keep') {
        shape = current?.geometry ?? null;
      } else if (geometry === 'extent') {
        // The box the dialog was opened on, where there is one. A copy fetched
        // for the camera's box rather than the chip's cannot contain the
        // chip's, and the download it was fetched for stays blocked.
        const box = this.dialogExtentBox ?? normalizeBbox(this.mapApi?.getBounds?.());
        shape = box ? { kind: GEOMETRY_EXTENT, bbox: box } : null;
      } else if (geometry === 'drawn' && this.dialogDrawnShape) {
        shape = { kind: GEOMETRY_AREA, geometry: this.dialogDrawnShape };
      }
      return createCopyDefinition({ geometry: shape, filters });
    },

    // The dialog changed, so the number it shows has to. `estimateCopy` reads
    // footers already in hand and never fetches one, which is what makes this
    // safe to call on every keystroke.
    onDialogChange(proposal) {
      this.dialogChoice = proposal;
      if (!this.source) {
        this.dialogEstimate = null;
        return;
      }
      try {
        // Null target: the whole result, which is the figure the reader is
        // deciding about. "The first rows" is a budget, not a smaller read.
        this.dialogEstimate = estimateCopy(this.source, this.definitionFor(proposal), {
          targetRows: null, budget: WORKING_COPY_MAX_BYTES,
        });
      } catch (err) {
        console.warn('ParquetViewer: failed to estimate the copy', err);
        this.dialogEstimate = null;
      }
    },

    // The reader asked to draw. The map is behind the dialog, so the dialog
    // closes, the drawing starts, and `setDrawnArea` opens it again.
    onDialogDraw({ filters }) {
      this.dialogFilters = (filters ?? []).map(condition => ({ ...condition }));
      this.dialogOpen = false;
      this._dialogWantsRing = true;
      this.$emit('draw-area', { id: null, tool: 'rectangle' });
    },

    /**
     * The reader pressed one of the dialog's buttons.
     *
     * 'default' is the copy as defined, inside the default budget. 'first' is
     * the same definition bounded by that budget, which is the honest offer
     * when the whole of it will not fit. 'everything' raises the budget to the
     * ceiling, which is the most this browser holds.
     *
     * A fetch a download is waiting on hands the dialog back when the rows are
     * in. The flag is taken here and not read off `downloadPending` later: the
     * reader may close this dialog without fetching anything, and the watcher
     * that notices that has to be able to tell the two apart.
     */
    onDialogFetch({ mode, geometry, filters }) {
      const definition = this.definitionFor({ geometry, filters });
      this._downloadAwaitsCopy = this.downloadPending;
      this.dialogOpen = false;
      // The copy's own filters become the copy's. The chips below the table
      // start again from nothing, because every row they would filter is now
      // a row the copy holds by definition.
      this.query = {
        ...this.query,
        conditions: this.query.conditions.filter(c => isExtentChip(c) || isAreaChip(c)),
      };
      const options = mode === 'everything'
        ? { budget: WORKING_COPY_MAX_BYTES, maxRows: WORKING_COPY_MAX_ROWS }
        : { budget: WORKING_COPY_BYTES, maxRows: WORKING_COPY_MAX_ROWS };
      const fetching = this.fetchCopy(definition, options);
      if (!this._downloadAwaitsCopy) {return fetching;}
      return fetching.then(() => this.resumeDownload());
    },

    /**
     * The reader settled on an area: a shape they drew on the map, or a
     * boundary the place search found.
     *
     * A shape drawn for the dialog goes back to the dialog, which reopens with
     * it. Anything else is a live filter over the copy, and the mixin turns it
     * into the one geometry chip the bar holds.
     *
     * The flag is cleared the moment the drawing is called off, by
     * `onDrawCancelled` and not by the `drawing` watcher, which is a tick too
     * late: "Filter table to this area" cancels the draw and hands the
     * boundary over in the same breath, and a flag still standing would send
     * that boundary to the dialog instead of to the chip bar.
     */
    setDrawnArea(shape, id = null) {
      if (this._dialogWantsRing) {
        this._dialogWantsRing = false;
        if (!shape) {return false;}
        this.openDialog({ prefer: 'drawn', shape });
        return true;
      }
      return QueryChipsMixin.methods.setDrawnArea.call(this, shape, id);
    },

    // The drawing the dialog was waiting for was called off, so the next area
    // the reader settles on belongs to the chip bar again. The page calls this
    // as it cancels, before anything else can hand an area over.
    onDrawCancelled() {
      this._dialogWantsRing = false;
    },

    // --- The map ------------------------------------------------------------

    // Tell the map that this preview draws nothing.
    endQuery() {
      this.$emit('rows-change', { url: this.fileUrl, featureCollection: null, generation: null });
    },

    /**
     * Publish the view on the next frame.
     *
     * Every keystroke in a filter changes the view, and handing MapLibre a
     * fresh feature collection per keystroke is the one thing in the live tier
     * that is not cheap. One publish per frame keeps the table instant and the
     * map no more than a frame behind it.
     */
    schedulePublish() {
      if (this._publishFrame !== null) {return;}
      const run = () => {
        this._publishFrame = null;
        this.publishRows();
      };
      this._publishFrame = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(run)
        : setTimeout(run, 0);
    },
    cancelPublish() {
      if (this._publishFrame === null) {return;}
      if (typeof cancelAnimationFrame === 'function') {cancelAnimationFrame(this._publishFrame);}
      else {clearTimeout(this._publishFrame);}
      this._publishFrame = null;
    },

    /**
     * Hand the rows the view holds to the map.
     *
     * No geometry is read here, and that is the point of the copy: every shape
     * was read once, in lon/lat, when the copy landed. What the map draws is
     * exactly the filtered view, so the marks on it and the rows in the table
     * are always the same rows.
     */
    async publishRows() {
      const copy = this.copy;
      if (!copy) {return;}
      if (!this.mapWantsRows) {
        this.endQuery();
        return;
      }
      // Which attributes a feature carries is an input to this, and the map
      // reads them off the collection's styles when it mounts. A preview that
      // publishes first would hand over features with no attributes, and every
      // data-driven expression in the style would paint its fallback.
      await this.mapApi?.awaitStyleFields?.();
      if (this.copy !== copy) {return;}
      const featureCollection = this.featureCollection(copy, this.view.rows);
      this.drawnFeatures = featureCollection.features.length;
      this.$emit('rows-change', {
        url: this.fileUrl,
        generation: this.generation,
        conditions: this.appliedConditions,
        featureCollection,
        loadedRows: this.view.count,
      });
    },

    /**
     * The rows of the view as GeoJSON, with the attributes the collection's
     * styles paint by and no others: a view of thirty thousand rows times every
     * column of a wide table is a copy of the table nobody looks at.
     *
     * A feature's id is the row's index in the copy, which no filter and no
     * sort changes, so the map and the table always name the same row by the
     * same id.
     */
    featureCollection(copy, indexes) {
      const fields = (this.mapApi?.styleFields?.() ?? []).filter(name => copy.columns.includes(name));
      const positions = fields.map(name => copy.columns.indexOf(name));
      const features = [];
      for (const index of indexes) {
        const geometry = copy.geometries[index];
        // A geometry with no coordinates is not a shape. MapLibre reads the
        // member without checking, and one null member of a feature
        // collection throws inside its own render loop, once per frame, for
        // as long as the source is on the map.
        if (!geometry?.type || !(geometry.coordinates || geometry.geometries)) {continue;}
        const properties = {};
        fields.forEach((name, at) => {
          properties[name] = mapPropertyValue(copy.values[index]?.[positions[at]]);
        });
        features.push({ type: 'Feature', id: index, geometry, properties });
      }
      return { type: 'FeatureCollection', features };
    },

    /**
     * A header click reorders the view, in place and at once.
     *
     * No file is read, and nothing is sorted here: the order is part of the
     * question, and `queryCopy` answers it in the same tick.
     */
    setSort(sort) {
      this.query = { ...this.query, sort };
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
        // The transfer ceiling, which is the preview's own bound and not a
        // failure of the file or the network. The reader is told the size it
        // stopped at and the two things that make the question answerable.
        case PARQUET_BYTE_BUDGET:
          return this.$t('parquet.byteBudget', {
            size: formatBytes(err.maxBytes, this.$i18n.locale),
          });
        default:
          return null;
      }
    },

    // A row reaches the map as a feature whose id is its index in the copy.
    featureIdForRow(position) {
      return this.view.rows[position] ?? null;
    },
    rowForFeature(id) {
      if (id === null || id === undefined || !this.copy) {return null;}
      // Through a reverse index, built when the pointer first asks for this
      // view. The pointer asks many times a second, and a walk of fifty
      // thousand indexes per move is the whole frame budget; building the
      // index for every keystroke that nobody hovers over is no better.
      if (this._reverseFor !== this.view) {
        this._reverse = new Map(this.view.rows.map((index, row) => [index, row]));
        this._reverseFor = this.view;
      }
      return this._reverse.get(Number(id)) ?? null;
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
    /**
     * The box around the shape of one row of the table.
     *
     * The copy holds it: every geometry was projected to lon/lat and boxed when
     * the copy landed, so this reads an array rather than the file. The
     * column-derived box the table offers is in the file's own CRS, and is the
     * fallback for a row the copy has no shape for.
     */
    rowTarget(position, bbox) {
      const index = this.view.rows[position];
      const held = index === undefined ? null : copyRowAt(this.copy, index);
      if (held?.bbox) {
        return { bbox: held.bbox, crs: 'EPSG:4326', crsDefinition: null };
      }
      if (!bbox) {return null;}
      return { bbox, crs: this.geoInfo.crs || 'EPSG:4326', crsDefinition: this.geoInfo.crsDefinition };
    },
    onSelectRow({ origIndex, bbox }) {
      if (origIndex === null) {return;}
      const target = this.rowTarget(origIndex, bbox);
      if (target) {this.$emit('highlight-bbox', target);}
    },
    onZoomToFeature({ origIndex, bbox }) {
      if (origIndex === null) {return;}
      const target = this.rowTarget(origIndex, bbox);
      if (!target) {return;}
      this.$emit('zoom-to-bbox', target);
      this.scrollToMap();
    },
    // The template draws the copy's own boundary, so it needs the ring the
    // definition describes.
    definitionRing,
  },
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

.parquet-outside {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
  align-items: center;
  font-size: 0.8125rem;
}

.parquet-copy-bar {
  padding: 8px 12px 0;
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
