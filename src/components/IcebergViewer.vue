<template>
  <section v-if="icebergAssets.length > 0" class="iceberg-viewer table-drawer" :class="{ shut: !open }">
    <div class="iceberg-header drawer-bar">
      <button
        type="button" class="icon-btn drawer-fold" :aria-expanded="open ? 'true' : 'false'"
        aria-controls="iceberg-drawer-body" :title="open ? $t('parquet.hideTable') : $t('parquet.showTable')"
        @click="open = !open"
      >
        <BIconChevronDown class="chev" :class="{ shut: !open }" aria-hidden="true" />
      </button>
      <span class="iceberg-title">{{ previewTitle }}</span>
      <select
        v-if="icebergAssets.length > 1"
        :value="selectedAsset?.getKey()"
        class="form-select form-select-sm iceberg-asset-select"
        :aria-label="$t('parquet.chooseFile')"
        @change="selectedAssetKey = $event.target.value"
      >
        <option v-for="asset in icebergAssets" :key="asset.getKey()" :value="asset.getKey()">
          {{ asset.title || asset.getKey() }}
        </option>
      </select>
    </div>
    <b-collapse id="iceberg-drawer-body" v-model="open" class="drawer-body">
      <b-tabs v-model="activeTab" small class="iceberg-tabs">
        <b-tab :id="TAB_DATA" :title="$t('iceberg.tabs.data')">
          <div class="iceberg-toolbar">
            <label class="iceberg-toolbar-label" for="iceberg-snapshot-select">{{ $t('iceberg.query.snapshot') }}</label>
            <select
              id="iceberg-snapshot-select"
              v-model="shownSnapshot"
              class="form-select form-select-sm iceberg-snapshot-select"
              :disabled="!snapshots || snapshots.length === 0"
            >
              <option v-for="snapshot in snapshots || []" :key="snapshot.id" :value="snapshot.id">
                {{ snapshotLabel(snapshot) }}
              </option>
            </select>
            <ShowOnMapToggle
              :modelValue="showOnMap" :showingQuery="showingQuery" :drawnRows="drawnRows" :assets="assets"
              @update:model-value="setShowOnMap"
            />
            <button
              v-if="showingQuery"
              type="button"
              class="btn btn-sm btn-outline-primary iceberg-zoom-results"
              :title="$t('query.zoomToResultsHelp')"
              @click="$emit('zoom-to-results')"
            >
              {{ $t('query.zoomToResults') }}
            </button>
          </div>
          <p v-if="droppedNote" class="iceberg-dropped-note text-muted" role="status" aria-live="polite">{{ droppedNote }}</p>
          <p v-if="sridNote" class="iceberg-dropped-note text-muted">{{ sridNote }}</p>
          <!-- What the reader has locally, and the one action that changes it.
               Above the chips because everything the chips do is bounded by
               it. -->
          <div v-if="copy || copyFetching" class="iceberg-copy-bar">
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
          </div>
          <div class="iceberg-chips">
            <ConditionChips
              v-model="conditions"
              live
              :columns="queryColumns"
              :showGeometry="Boolean(geometryColumn)"
              :canAddGeometry="canDrawArea"
              :drawing="drawing"
              :drawingTool="drawingTool"
              :editingShape="editing"
              :error="validationError"
              @use-extent="captureLiveExtent"
              @draw-area="$emit('draw-area', $event)"
            />
          </div>
          <!-- The question has left the copy. The rows below are still a true
               answer over the rows the browser holds, and that is exactly why
               this has to be said: an empty table here means "not fetched",
               not "no such row". -->
          <div v-if="outsideCopyNotice" class="iceberg-outside alert alert-warning m-2 py-1" role="status">
            <span class="iceberg-outside-text">{{ outsideCopyNotice }}</span>
            <button type="button" class="btn btn-sm btn-warning ms-2" @click="updateToLiveArea">
              {{ $t('query.copy.updateToArea') }}
            </button>
          </div>
          <div v-if="error" class="iceberg-error alert alert-warning m-2">
            <p class="mb-1">{{ error }}</p>
            <button class="btn btn-sm btn-outline-primary" @click="retryCopy">{{ $t('parquet.retry') }}</button>
          </div>
          <!-- A fetch that could not finish. The copy it failed to replace
               still stands, with every row it held, so this says what went
               wrong without taking the rows away. -->
          <div v-else-if="copyError" class="iceberg-error alert alert-warning m-2" role="alert">
            <span>{{ copyError }}</span>
            <button class="btn btn-sm btn-outline-primary ms-2" @click="retryCopy">{{ $t('parquet.retry') }}</button>
          </div>
          <template v-if="copy && !error">
            <!-- The table stays mounted while the next fetch reads. An unmount
                 would lose the scroll position and shut an open column
                 picker. -->
            <div class="iceberg-table-area">
              <ParquetTable
                :columns="copy.columns"
                :rows="tableRows"
                :fields="shownFields"
                :descriptions="columnDescriptions"
                :footerCount="footerCountText"
                :geometryColumn="geoInfo.geometryColumn"
                :sort="query.sort"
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
          <div v-else-if="copyFetching && !error" class="iceberg-loading">
            <div class="spinner-border spinner-border-sm text-primary" role="status">
              <span class="visually-hidden">{{ $t('loading') }}</span>
            </div>
            <span class="ms-2">{{ $t('parquet.loadingData') }}</span>
          </div>
        </b-tab>
        <b-tab :id="TAB_SNAPSHOTS" :title="$t('iceberg.tabs.snapshots')">
          <div v-if="snapshotsLoading" class="iceberg-loading">
            <div class="spinner-border spinner-border-sm text-primary" role="status">
              <span class="visually-hidden">{{ $t('loading') }}</span>
            </div>
          </div>
          <div v-else-if="snapshotsError" class="iceberg-snapshots-error alert alert-warning m-2">
            <p class="mb-1">{{ snapshotsError }}</p>
            <button class="btn btn-sm btn-outline-primary" @click="loadSnapshots">{{ $t('parquet.retry') }}</button>
          </div>
          <template v-else-if="snapshots">
            <div v-if="pinnedMismatch" class="iceberg-snapshots-note alert alert-warning m-2">
              {{ $t('iceberg.snapshots.pinnedMismatch', { id: pinnedSnapshotId }) }}
            </div>
            <div v-if="snapshots.length > 0" class="table-responsive">
              <table class="table table-sm table-striped iceberg-snapshots">
                <thead>
                  <tr>
                    <th scope="col">{{ $t('iceberg.snapshots.committed') }}</th>
                    <th scope="col">{{ $t('iceberg.snapshots.snapshot') }}</th>
                    <th scope="col">{{ $t('iceberg.snapshots.operation') }}</th>
                    <th scope="col" class="text-end">{{ $t('iceberg.snapshots.rows') }}</th>
                    <th class="text-end">{{ $t('iceberg.snapshots.files') }}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="snapshot in snapshots" :key="snapshot.id">
                    <td class="iceberg-committed">{{ formatCommitted(snapshot.timestamp) }}</td>
                    <td>
                      <code>{{ snapshot.id }}</code>
                      <b-badge v-if="snapshot.current" variant="success" class="ms-1">{{ $t('iceberg.snapshots.tableCurrent') }}</b-badge>
                      <b-badge v-if="snapshot.id === pinnedSnapshotId" variant="info" class="ms-1">{{ $t('iceberg.snapshots.collection') }}</b-badge>
                      <b-badge
                        v-for="tag in snapshot.tags" :key="tag"
                        variant="secondary" class="ms-1 iceberg-snapshot-tag"
                        :title="$t('iceberg.snapshots.tagTitle', { name: tag })"
                      >
                        {{ tag }}
                      </b-badge>
                    </td>
                    <td>{{ snapshot.operation }}</td>
                    <td class="text-end">{{ formatCount(snapshot.rows) }}</td>
                    <td class="text-end">{{ formatCount(snapshot.files) }}</td>
                    <td class="text-end iceberg-snapshot-actions">
                      <CopyButton
                        v-if="snapshot.metadataUrl"
                        :copyText="snapshot.metadataUrl"
                        size="sm" variant="outline-secondary"
                        class="iceberg-snapshot-copy me-1"
                        :buttonProps="{ title: metadataCopyTitle(snapshot), 'aria-label': metadataCopyTitle(snapshot) }"
                      >
                        {{ $t('iceberg.snapshots.copyMetadata') }}
                      </CopyButton>
                      <button
                        type="button" class="btn btn-sm btn-outline-primary iceberg-snapshot-query"
                        @click="openSnapshot(snapshot)"
                      >
                        {{ $t('iceberg.snapshots.load') }}
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-else class="text-muted m-2">{{ $t('iceberg.snapshots.none') }}</p>
          </template>
        </b-tab>
      </b-tabs>
    </b-collapse>
    <!-- Mounted only once the reader has opened it. The dialog brings a modal
         with it, and most readers never need one. -->
    <WorkingCopyDialog
      v-if="dialogMounted"
      v-model="dialogOpen"
      :columns="queryColumns"
      :initialFilters="dialogFilters"
      :hasGeometry="Boolean(copy && definitionRing(copy.definition))"
      :canUseGeometry="canDrawArea"
      :drawnShape="dialogDrawnShape"
      :preferGeometry="dialogPreferGeometry"
      :estimate="dialogEstimate"
      :tier="dialogTier"
      :estimateBound="dialogEstimate?.bound ?? 'upper'"
      @change="onDialogChange"
      @draw="onDialogDraw"
      @fetch="onDialogFetch"
    />
  </section>
</template>

<script>
import { defineAsyncComponent, markRaw } from 'vue';
import { BCollapse, BBadge, BTabs, BTab } from 'bootstrap-vue-next';
import BIconChevronDown from '~icons/bi/chevron-down';
import { estimateIcebergCopy, fetchIcebergWorkingCopy, loadIcebergSnapshots } from '../utils/iceberg';
import { icebergField, icebergMetadataUrl, isLoadableIcebergAsset } from '../utils/icebergShared';
import { fastCopyBudget, isParquetAsset } from '../utils/parquetShared';
import { observedBytesPerSecond } from '../utils/parquetTransport';
import { formatBytes } from '../utils/format';
import {
  attributeColumns, completeConditions, conditionType, createExtentCondition, createQueryState,
  closedRing, conditionGeometry, isEnabledCondition, normalizeBbox, queryToSql,
  sridGeometryColumns,
  CONDITION_AREA, CONDITION_EXTENT,
} from '../utils/queryBuilder';
import {
  appendToWorkingCopy, copyRowAt, coversBbox, coversRing, createCopyDefinition, createProvenance,
  definitionConditions, definitionRing, mergeProvenance, queryCopy,
  COVERS_INSIDE, COVERS_OUTSIDE, GEOMETRY_AREA, GEOMETRY_EXTENT,
  SCOPE_ENTIRE, SCOPE_SAMPLE, SCOPE_SUBSET,
  WORKING_COPY_BYTES, WORKING_COPY_MAX_BYTES, WORKING_COPY_MAX_ROWS,
} from '../utils/workingCopy';
import { projectConditions } from '../utils/queryShape.js';
import QueryChipsMixin from './QueryChipsMixin';
import ConditionChips from './ConditionChips.vue';
import QuerySql from './QuerySql.vue';
import ShowOnMapToggle from './ShowOnMapToggle.vue';
import WorkingCopyControl from './WorkingCopyControl.vue';
import CopyButton from './CopyButton.vue';

// The tabs are named by id. The model of a tab group is the id of the tab that
// shows, and a number matches no tab.
const TAB_DATA = 'iceberg-tab-data';
const TAB_SNAPSHOTS = 'iceberg-tab-snapshots';

// A read the preview itself cancelled, which is not a failure to report. The
// signal is the one the read carried, because a newer read has already put its
// own controller in its place.
function isAbort(err, signal) {
  return err?.name === 'AbortError' || Boolean(signal?.aborted);
}

/**
 * One attribute of a row, as a map feature's property.
 *
 * An Iceberg long column reads as a JS BigInt, which a MapLibre data-driven
 * expression cannot compare, interpolate or step over: the expression fails
 * silently and the layer paints its fallback. A BigInt past the safe integer
 * range is clamped rather than dropped, because the styles that read such a
 * column read it for its size. `undefined` becomes null, because a property
 * MapLibre is given as undefined reads as absent and `["has", name]` then
 * disagrees with the table.
 */
function mapPropertyValue(value) {
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {return Number.MAX_SAFE_INTEGER;}
    if (value < BigInt(-Number.MAX_SAFE_INTEGER)) {return -Number.MAX_SAFE_INTEGER;}
    return Number(value);
  }
  if (value === undefined) {return null;}
  if (value !== null && typeof value === 'object') {return String(value);}
  return value;
}

const isExtentChip = condition => conditionType(condition) === CONDITION_EXTENT;
const isAreaChip = condition => conditionType(condition) === CONDITION_AREA;

/**
 * The Iceberg preview, over a working copy.
 *
 * The same model as the GeoParquet preview beside it: **fetching is the only
 * network action.** The reader's copy — the whole table when it fits, one area
 * of it when they narrow it, or a labelled sample — is read once, and every
 * question after that is arithmetic over the rows in hand. No Run button and no
 * fetch behind a filter: a copy that holds part of the table says so, as the
 * first N rows it is, and "Get more" reads on from where it stopped.
 *
 * Two places where an Iceberg table honestly cannot match the GeoParquet tier,
 * and says so rather than pretending:
 *
 *   - The estimate in the update dialog is an upper bound. A snapshot summary
 *     counts the whole table and says nothing about where its rows are, so a
 *     copy of one area of it costs no more than the figure and usually far
 *     less. The dialog states it as "at most" (`estimateBound`).
 *   - There is no suggested opening area. GeoParquet footers describe clusters
 *     of rows, so the preview there can open on a real place when the whole of
 *     it will not fit. An Iceberg snapshot summary cannot name a place, so a
 *     table over the budget opens as a sample and is labelled one.
 *
 * A table with no geometry column is not a degradation either: it gets instant
 * attribute filtering, no extent chip and no area option, which is the honest
 * shape of a table with no shapes in it.
 */
export default {
  name: 'IcebergViewer',
  components: {
    BCollapse,
    BBadge,
    BTabs,
    BTab,
    BIconChevronDown,
    ConditionChips,
    QuerySql,
    ShowOnMapToggle,
    WorkingCopyControl,
    CopyButton,
    // The dialog brings a modal with it, and most readers never open it.
    WorkingCopyDialog: defineAsyncComponent(() => import('./WorkingCopyDialog.vue')),
    ParquetTable: defineAsyncComponent(() => import('./ParquetTable.vue')),
  },
  mixins: [QueryChipsMixin],
  props: {
    assets: {
      type: Array,
      required: true
    },
    // The "Show on map" box next to the toolbar. The page shares it between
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
    // What the preview may ask of the map: where it is looking, when it comes
    // to rest, and which attributes its styles paint by. Without one there is
    // no live extent and no "Draw an area".
    mapApi: {
      type: Object,
      default: null
    },
    // The map is in its drawing mode for this preview.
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
      error: null,
      selectedAssetKey: null,
      // Identifies the current table selection, so a late answer for an asset
      // the reader has since left does not land on the one they selected.
      loadId: 0,
      snapshotsLoadId: 0,
      snapshotsAbort: null,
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
      // How many rows the read in flight has brought back, which is what a
      // paused read states: a reader deciding whether to go on is deciding
      // about rows and not about bytes.
      copyProgressRows: 0,
      // The reader is holding the read still. The rows read so far stay on
      // screen and the read takes up where it left off.
      copyPaused: false,
      // A fetch that could not finish. The copy it failed to replace still
      // stands, so this says why rather than take the rows away.
      copyError: null,
      // What to fetch again when the reader presses Retry.
      lastRequest: null,
      // How much of the copy reached the map, when that is less than all of it.
      drawnFeatures: null,
      // The live question asked of the copy: chips and an order. Nothing here
      // reads a file.
      query: createQueryState({ limit: null }),
      validationError: null,
      // The geometry column of the copy and the CRS its shapes were read from.
      // The copy itself holds lon/lat.
      geoInfo: { geometryColumn: null, crs: null, crsDefinition: null },
      // The snapshot the copy was read at. Empty means the default, which is
      // the snapshot the collection names, or else the table's current one.
      snapshotId: '',
      // Says that a change of snapshot removed conditions on missing columns.
      droppedNote: null,
      // The columns of the table and their types, for the query builder. They
      // outlive a failed fetch, which leaves no rows to read them from.
      columnInfo: [],
      // The reader set the "Show on map" box from this preview's own toolbar,
      // and the flip that follows has not landed yet. The page shares one box
      // between both previews, so this is how this one tells its own doing
      // from the other preview's.
      boxSetHere: false,
      activeTab: TAB_DATA,
      // The snapshots come from the metadata file alone, so a reader sees them
      // and the schema of each before any data file is read.
      snapshots: null,
      snapshotsLoading: false,
      snapshotsError: null,
      // The update dialog, and the definition it proposes. It mounts on the
      // first open and stays mounted after that.
      dialogMounted: false,
      dialogOpen: false,
      dialogFilters: [],
      dialogDrawnShape: null,
      dialogPreferGeometry: null,
      dialogEstimate: null,
      // The reader has already been offered the live extent chip for this
      // table, so removing it is their decision and it stays removed.
      extentSeeded: false,
    };
  },
  computed: {
    // A static-catalog table the browser can read. Other Iceberg assets have
    // nothing to preview, so they do not appear.
    icebergAssets() {
      return this.assets.filter(isLoadableIcebergAsset);
    },
    // Names the format when a GeoParquet preview sits beside this one, so the
    // two can be told apart. Alone, the preview keeps the plain title.
    previewTitle() {
      return this.assets.some(isParquetAsset)
        ? this.$t('iceberg.dataPreview')
        : this.$t('parquet.dataPreview');
    },
    selectedAsset() {
      if (!this.selectedAssetKey) {return this.icebergAssets[0] || null;}
      return this.icebergAssets.find(a => a.getKey() === this.selectedAssetKey) || this.icebergAssets[0];
    },
    // The snapshot the collection names, as a string: the extension types it as
    // a string because a 64-bit id loses precision as a JSON number.
    pinnedSnapshotId() {
      const declared = this.selectedAsset && icebergField(this.selectedAsset, 'iceberg:current_snapshot_id');
      return declared == null ? null : String(declared);
    },
    // The collection names a snapshot that is not the table's current one: the
    // table moved on, or the snapshot is gone. Either way the collection's
    // description of the table may be out of date.
    pinnedMismatch() {
      if (!this.snapshots || this.pinnedSnapshotId === null) {return false;}
      const current = this.snapshots.find(snapshot => snapshot.current);
      return Boolean(current) && current.id !== this.pinnedSnapshotId;
    },
    // The columns "Add filter" offers. Not the geometry column: that one is
    // filtered by area, through "Add geometry".
    queryColumns() {
      return attributeColumns(this.shownFields);
    },
    // The fields of the snapshot the reader picked, because a table can change
    // its columns between snapshots and the STAC metadata lists one schema
    // only. Until the snapshots load, the columns of the copy stand in.
    shownFields() {
      const snapshot = this.snapshots?.find(s => s.id === this.shownSnapshot);
      return snapshot?.fields ?? this.columnInfo;
    },
    // The summary of the snapshot the copy is read at, which is the only thing
    // an Iceberg table states about its size before anything reads it.
    shownSnapshotSummary() {
      return this.snapshots?.find(s => s.id === this.shownSnapshot) ?? null;
    },
    // A geometry column that names its CRS with the `srid:` spelling. The
    // browser reads the `EPSG:` spelling, so the map cannot draw the column and
    // the builder cannot filter on it. Say so, and name the spelling to ask the
    // publisher for.
    sridNote() {
      const columns = sridGeometryColumns(this.shownFields);
      if (columns.length === 0) {return null;}
      const [first] = columns;
      return this.$t('query.sridColumn', {
        columns: columns.map(column => column.name).join(', '),
        count: columns.length,
        crs: first.crs,
        recommend: first.recommend,
      }, columns.length);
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
    // The column an area filters. See QueryChipsMixin.
    geometryColumnForQuery() {
      return this.geometryColumn;
    },
    // The geometry column the preview filters by: the one the copy was read
    // with, or else the one the collection names. Most collections declare
    // nothing, and the fetch reports the column it read, so the map view can
    // filter those tables too.
    geometryColumn() {
      return this.geoInfo.geometryColumn || this.declaredGeometryColumn || null;
    },
    // The geometry column the collection names. This is the only statement of
    // one the preview has before its first fetch.
    declaredGeometryColumn() {
      return this.selectedAsset ? icebergField(this.selectedAsset, 'table:primary_geometry') : null;
    },
    // The row the pointer is over on the map, as a position in the table.
    hoveredRow() {
      return this.rowForFeature(this.hoveredFeature);
    },
    // The reader can filter by an area: there is a map to take one from and a
    // geometry column to compare it against. A column whose CRS the browser
    // cannot build a transform for never reaches a copy at all: the fetch
    // refuses it, so a copy with a geometry column is a filterable one.
    canDrawArea() {
      return Boolean(this.mapApi && this.geometryColumn);
    },

    // --- The live view over the copy ---------------------------------------

    /**
     * The rows of the copy the current question matches, in the order the
     * table shows them.
     *
     * A computed and not a method, so every input the reader can touch — a
     * chip's value, the extent chip's box, the order — recomputes it in the
     * same tick as the edit.
     */
    view() {
      if (!this.copy) {return { rows: [], count: 0, bounds: null };}
      return queryCopy(this.copy, {
        filters: this.query.conditions,
        sort: this.query.sort,
      });
    },
    // The rows the table renders, as value arrays in its own column order.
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
     * denominator, and never the remote table.
     *
     * Exact, with no "+". The copy holds every row of its own definition, so
     * the only honest total to count against is the copy itself — except where
     * the copy is the whole table, and then the two coincide.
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
    /**
     * What the copy costs the browser, decoded, over every column it holds.
     *
     * Measured as the rows arrive. An Iceberg table states no decoded size
     * anywhere, so this is the only honest figure there is, and it is the one
     * the label and the footer both state.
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
    // There is a copy to narrow or widen. Not for the whole table: every
    // question is already answerable, and a narrower copy would answer the
    // same questions with fewer rows.
    canUpdateCopy() {
      return Boolean(this.selectedAsset) && this.copy?.provenance?.scope !== SCOPE_ENTIRE;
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
      return Boolean(this.selectedAsset)
        && !this.copyFetching
        && Boolean(this.copy?.cursor)
        && provenance?.complete === false
        && provenance?.rowLimited !== true;
    },
    // How many rows the map draws for this preview now, so the "Show on map"
    // note does not claim tiles while the layer shows nothing. -1 means the
    // rows are on their way.
    drawnRows() {
      if (!this.showOnMap) {return null;}
      if (this.copyFetching || !this.copy) {return -1;}
      return this.drawnFeatures ?? -1;
    },
    // How many chips the reader has switched on, enabled and only enabled:
    // the number grows exactly when they ask a narrower question.
    enabledChipCount() {
      return this.query.conditions.filter(isEnabledCondition).length;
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
    // The snapshot a fetch uses when the reader picks none. This matches the
    // loader, which pins the snapshot the collection names when the table still
    // has it, and otherwise reads the table's current snapshot.
    defaultSnapshotId() {
      if (!this.snapshots?.length) {return null;}
      const pinned = this.pinnedSnapshotId;
      if (pinned && this.snapshots.some(snapshot => snapshot.id === pinned)) {return pinned;}
      return (this.snapshots.find(snapshot => snapshot.current) ?? this.snapshots[0]).id;
    },
    // The snapshot the table shows. The drop-down above the table reads it, and
    // a choice in the drop-down defines a new copy at that snapshot.
    shownSnapshot: {
      get() {
        return this.snapshotId || this.defaultSnapshotId || '';
      },
      set(id) {
        this.selectSnapshot(id);
      }
    },
    // Names the copy the table shows. A change means the rows that follow
    // replace the ones on screen, so the table scrolls back to the top. A live
    // filter is not such a change: the reader is narrowing the same copy.
    queryKey() {
      return `${this.selectedAsset?.getKey() ?? ''}\n${this.shownSnapshot}\n${this.generation}`;
    },
    // Where this table's column choice is kept. The metadata file names the
    // table, so one choice does not follow the reader to another table.
    columnStorageKey() {
      return this.selectedAsset ? icebergMetadataUrl(this.selectedAsset) : null;
    },
    /**
     * The outline the chips ask for, which over a working copy is a drawn area
     * and nothing else. A live extent chip is the map's own view, and outlining
     * the frame of the canvas says nothing the reader cannot already see.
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
        if (this.selectedAsset) {this.loadTable();}
      }
    },
    // The reader set the "Show on map" box over rows that are already held, or
    // the map mounted after this preview published.
    //
    // Both previews of a page share one box, so a flip can be the reader at
    // work in the other preview. Publishing then puts this preview's unasked
    // rows on the map, so this goes by this preview's own toolbar having set
    // the box.
    showOnMap(value) {
      const setHere = this.boxSetHere;
      this.boxSetHere = false;
      if (!value || !setHere || !this.copy) {return;}
      this.schedulePublish();
    },
    // The reader switched a chip on while the map still painted tiles. Tiles
    // draw every row, the table no longer holds every row, and the two must
    // not disagree, which sets the "Show on map" box for them. It never goes
    // back off by itself: unchecking it is the reader's own call to keep.
    enabledChipCount(count, before) {
      if (count > before && !this.showOnMap) {
        this.setShowOnMap(true);
      }
    },
    mapApi(api, before) {
      if (api && !before && this.copy) {this.schedulePublish();}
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
    }
  },
  created() {
    // Read by the template, which names each tab by these ids.
    this.TAB_DATA = TAB_DATA;
    this.TAB_SNAPSHOTS = TAB_SNAPSHOTS;
    // Unsubscribes the live extent chip from the map's own settle event.
    this._unwatchMap = null;
    // The frame the next publish is queued on, the frame the next streamed
    // take runs on, and the reverse index the pointer reads. None is state the
    // template renders.
    this._publishFrame = null;
    this._streamFrame = null;
    this._reverse = null;
    this._reverseFor = null;
    // The copy on screen is part of a read still in flight.
    this.streamedPartial = false;
    // Where the read in flight would carry on, as its last progress event
    // reported it, and the batches it has handed over. Both are what a stopped
    // read keeps: the rows, and the place they end. Not reactive — nothing
    // renders them, and the stream holds row objects by the hundred thousand.
    this._readCursor = null;
    // What the copy held before this read, so a stop part way through a resume
    // can state the size of everything kept, not of the one read the progress
    // counter was watching.
    this._resumeBaseBytes = 0;
    this._stream = null;
    // The gate a paused read awaits, as `{ promise, release }`, or null while
    // nothing is paused.
    this._pauseGate = null;
    // The reader left the dialog to draw a rectangle, so the ring they draw
    // belongs to the dialog rather than to the chip bar.
    this._dialogWantsRing = false;
  },
  beforeUnmount() {
    this.copyAbort?.abort();
    this.snapshotsAbort?.abort();
    // A read held at the pause gate would otherwise never settle, so its
    // promise and everything it closes over would outlive the component.
    this.releasePause();
    this.unwatchMap();
    this.cancelPublish();
    this.cancelStream();
  },
  methods: {
    // The FROM of the statement the disclosure shows: the file itself, so the
    // statement is one a reader can run in another tool. A quote in a URL is
    // doubled, because the statement is text a reader may paste anywhere.
    sqlSource() {
      const url = this.selectedAsset ? icebergMetadataUrl(this.selectedAsset) : null;
      return url ? `'${String(url).replaceAll('\'', '\'\'')}'` : 'data';
    },

    // See QueryChipsMixin.clearRunNotices. A live bar keeps only the one
    // notice that belongs to a chip.
    clearRunNotices() {
      this.validationError = null;
    },

    /**
     * Open the selected table: read its snapshots, then fetch the copy the
     * reader opens with.
     *
     * The snapshots come first and are awaited. They are one small metadata
     * file, the fetch below reuses it from the table's own read cache, and they
     * carry the schema and the size the opening copy is decided on.
     */
    async loadTable() {
      const loadId = ++this.loadId;
      this.copyAbort?.abort();
      // An abort is not enough on its own. A fetch already past its last await
      // writes its rows without ever reading the signal, and they would land
      // on the table the reader selected since.
      this.copyId++;
      this.error = null;
      this.setCopy(null);
      this.askedShowOnMap = false;
      this.releasePause();
      this.copyFetching = false;
      this.copyProgressBytes = 0;
      this.copyProgressRows = 0;
      this.copyPaused = false;
      this._readCursor = null;
      this._stream = null;
      this.copyError = null;
      this.lastRequest = null;
      this.snapshotId = '';
      this.droppedNote = null;
      this.columnInfo = [];
      this.geoInfo = { geometryColumn: null, crs: null, crsDefinition: null };
      this.extentSeeded = false;
      this.unwatchMap();
      // Another table has other columns, so the question asked of the one
      // before ends with it.
      this.query = createQueryState({ limit: null });
      this.validationError = null;
      this.dialogOpen = false;
      this.dialogDrawnShape = null;
      this.dialogEstimate = null;
      this.endQuery();

      await this.loadSnapshots();
      if (loadId !== this.loadId) {return;}
      await this.openDefaultCopy();
    },

    /**
     * The copy a reader opens a table with, which they did not ask for.
     *
     * The whole table, bounded by the default byte budget. A read that fits it
     * is the entire dataset and every question is answerable for ever after; a
     * read that fills it stops there and is labelled a sample, which is what it
     * is.
     *
     * No suggested area, unlike the GeoParquet preview. That one reads row
     * groups and their covering boxes from the footers, so it can open on a
     * real cluster of rows. A snapshot summary counts the table and cannot name
     * a place, and inventing one would be worse than a labelled sample.
     *
     * A table the budget cannot hold opens inside `copyOpeningBudget` instead,
     * so the wait is one a reader will sit through. "Get more" and the update
     * dialog are there for the rest.
     */
    openDefaultCopy() {
      return this.fetchCopy(createCopyDefinition(), {
        initial: true,
        budget: this.copyOpeningBudget(estimateIcebergCopy(this.shownSnapshotSummary)),
      });
    },

    /**
     * The decoded budget a copy the reader did not ask for may spend, from what
     * this reader's own connection has been measured at.
     *
     * Only a table that will not fit the default budget is cut, and only by
     * what the connection says. A table the estimate puts inside the budget
     * keeps the whole of it: the estimate is a snapshot summary times a decode
     * factor of three (see ICEBERG_DECODE_FACTOR), so a table that decodes
     * larger than the guess would otherwise be cut short by a figure that was
     * never a measurement, and a copy that was complete would stop being so.
     *
     * The read charges one table open and the bytes themselves, and no round
     * trip per row group: icebird streams whole data files and the summary
     * cannot say how many of them a bounded read would touch. So on a connection
     * at or above the default rate this leaves the budget alone, and it is a
     * slow connection that it shortens the opening wait for. That is the whole
     * of what the Iceberg figures honestly support.
     */
    copyOpeningBudget(estimate) {
      if (!estimate) {return WORKING_COPY_BYTES;}
      const decoded = Number(estimate.totalBytes ?? 0);
      if (!(decoded > WORKING_COPY_BYTES)) {return WORKING_COPY_BYTES;}
      return fastCopyBudget({
        totalBytes: decoded,
        bytes: Number(estimate.bytes ?? 0),
        partitions: 1,
        bytesPerSecond: observedBytesPerSecond(),
      });
    },

    /**
     * Fetch a working copy. The one network action in the whole preview.
     *
     * The copy is replaced atomically: the rows, their geometry and the
     * provenance that describes them land together, or the copy that stood
     * stays exactly as it was and `copyError` says why.
     *
     * The first copy of a table fills the table as it reads. A reader who opens
     * a large table waits for the whole of it, and a spinner over an empty
     * drawer for that long says nothing about what is coming. A fetch that
     * replaces a copy does not stream: the rows on screen are a true answer
     * until the new ones are all here. A resume streams whatever else is true,
     * because its rows are added to the ones on screen and never replace them.
     *
     * @param options.resume A cursor from an earlier read of the same
     *   definition. The rows this read brings back are **appended** to the copy
     *   that stands rather than replacing it, which is what "Get more" is.
     */
    async fetchCopy(definition, options = {}) {
      if (!this.selectedAsset) {return;}
      const {
        initial = false, budget = WORKING_COPY_BYTES,
        maxRows = WORKING_COPY_MAX_ROWS, targetRows = null, resume = null,
      } = options;
      // The copy a resume grows. Read before anything else: every branch below
      // has to know whether there is a copy being extended or replaced.
      const base = resume ? this.copy : null;
      if (resume && !base) {return;}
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
      this.copyError = null;
      // A read that supersedes a paused one is not paused. Its `finally` never
      // runs — the id has moved on — so the flag is cleared here, or the
      // control offers Resume for a read that is running at full speed.
      this.copyPaused = false;
      this._readCursor = resume ?? null;
      // What the copy held before this read, so a stop part way through a
      // resume states the size of everything kept, not of this read alone.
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
      const stream = {
        definition,
        copy: base,
        columns: base?.columns ?? null,
        values: base?.values ?? [],
        pending: [],
      };
      this._stream = stream;
      const url = icebergMetadataUrl(this.selectedAsset);
      try {
        const result = await fetchIcebergWorkingCopy(url, {
          signal: abort.signal,
          definition,
          geometryColumn: this.declaredGeometryColumn ?? undefined,
          snapshotId: this.shownSnapshot || this.pinnedSnapshotId || undefined,
          budget,
          maxRows,
          targetRows,
          startCursor: resume,
          waitToContinue: () => this.waitWhilePaused(),
          onProgress: (progress) => {
            if (copyId === this.copyId) {
              this.copyProgressBytes = Number(progress?.bytes ?? 0);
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
        });
        if (copyId !== this.copyId) {return;}
        this.geoInfo = result.geoInfo;
        this.columnInfo = result.fields;
        // A frame still queued would put the partial copy back over the
        // finished one.
        this.cancelStream();
        if (resume) {
          // The batches no frame reached. The read hands its last batch over
          // and resolves in the microtask after it, so one is nearly always
          // waiting; dropped, those rows are gone for good, because the cursor
          // the grown copy takes has already moved past them.
          this.drainStream(stream);
          this.takeGrownCopy(base, result.copy, stream);
        } else {this.takeCopy(result.copy);}
        this.error = null;
      } catch (err) {
        if (copyId !== this.copyId || isAbort(err, abort.signal)) {return;}
        console.error('IcebergViewer: the working copy failed', err);
        // The trim keeps the banner from reading "...hung up.. The rows": the
        // message ends its own sentence, and so does the one it goes into.
        const reason = String(err.message ?? '').replace(/\.+$/, '');
        // A shape the table's CRS cannot hold. The loader states it in English
        // and names the CRS, so the preview says it in the reader's language.
        const message = err.shapeReason
          ? this.$t('query.chips.geometryOutsideCrs', { crs: err.crs || '?' })
          : null;
        // A resume that failed part way still leaves the reader with every row
        // it added to the copy they had. Those rows are honest, so they are
        // kept and labelled, and the banner says what went wrong above them.
        if (resume) {
          this.cancelStream();
          this.drainStream(stream);
          if (this.copy) {this.keepPartialCopy(this.copy);}
        }
        // A streamed copy is part of the read that just failed, not a copy the
        // reader had. It goes, so the banner's "the rows below are from the
        // copy you had" never describes rows from the failure itself.
        const streamedAway = !resume && streaming && Boolean(this.copy);
        if (streamedAway) {this.setCopy(null);}
        if (this.copy) {
          this.copyError = message ?? this.$t('query.copy.failed', { message: reason });
          // The map was emptied for this fetch. The copy that still stands goes
          // back on it, as a result of its own.
          this.generation += 1;
          this.schedulePublish();
        } else if (streamedAway || message) {
          // No copy stands behind this one, so the banner says what failed and
          // promises nothing about rows below it.
          this.copyError = message ?? this.$t('query.copy.failedNoCopy', { message: reason });
          this.$emit('query-failed');
        } else if (err.message?.includes('Failed to fetch') || err.message?.includes('NetworkError')) {
          this.error = this.$t('parquet.networkError');
          this.$emit('query-failed');
        } else {
          this.error = this.$t('iceberg.loadFailed', { message: err.message });
          this.$emit('query-failed');
        }
      } finally {
        if (copyId === this.copyId && !abort.signal.aborted) {
          this.copyFetching = false;
          this.copyPaused = false;
          this.copyProgressBytes = 0;
          this.copyProgressRows = 0;
          this._stream = null;
        }
      }
    },

    /**
     * The reader stopped a fetch.
     *
     * Stopping keeps what the read had already brought back. A reader who stops
     * a long fetch has decided the wait is not worth the rest of it, not that
     * the rows on screen were a mistake: throwing them away sent them back to an
     * empty drawer and a second wait for the same first rows. So the streamed
     * rows become a copy of their own, labelled as the first N rows they are,
     * with the place the read stopped kept so "Get more" can take it up again.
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
      // What the read had decoded, read before the controls are cleared: it is
      // the size the kept copy states, and the progress it came from is about
      // to be reset.
      const decoded = this.copyProgressBytes;
      this.copyId++;
      this.copyAbort?.abort();
      this.releasePause();
      this.copyFetching = false;
      this.copyPaused = false;
      this.copyProgressBytes = 0;
      this.copyProgressRows = 0;
      this._stream = null;
      if (kept) {
        this.keepPartialCopy(kept, decoded);
        return;
      }
      if (this.copy) {
        this.generation += 1;
        this.schedulePublish();
      }
    },

    /**
     * Hold the read still, between row batches.
     *
     * The read awaits `waitWhilePaused` before each batch of rows the engine
     * hands over, so a pause takes effect as soon as the batch in flight is
     * decoded and costs nothing that was already paid for. Nothing is thrown
     * away: the rows stay on screen, the place is kept, and Resume carries on
     * from it.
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

    // What the read awaits between batches. Undefined when nothing is paused,
    // which awaits in one microtask and costs the read nothing.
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
     * The same definition, resumed at the cursor the copy carries, for another
     * opening budget's worth of rows. The rows are appended, so the reader keeps
     * every answer they already had and simply has more of them.
     */
    fetchMoreCopy() {
      const cursor = this.copy?.cursor ?? null;
      if (!cursor || this.copyFetching || !this.selectedAsset) {return;}
      return this.fetchCopy(this.copy.definition, {
        resume: cursor,
        budget: this.copyOpeningBudget(
          estimateIcebergCopy(this.shownSnapshotSummary, this.copy.definition),
        ),
      });
    },

    retryCopy() {
      this.error = null;
      this.copyError = null;
      if (!this.lastRequest) {return this.openDefaultCopy();}
      // A resume that failed part way kept the rows it had added, so its own
      // cursor now names rows the copy already holds. Retrying it goes through
      // "Get more", which reads the cursor the copy carries now; retrying the
      // stale one would append a stretch of rows twice.
      if (this.lastRequest.options?.resume) {return this.fetchMoreCopy();}
      return this.fetchCopy(this.lastRequest.definition, this.lastRequest.options);
    },

    /**
     * Put the rows read so far on screen, at most once per frame.
     *
     * One batch of a working copy can be a whole row group of a hundred
     * thousand rows. A take per batch rebuilt every row read so far, once per
     * batch, which is quadratic in the rows of the copy and froze the drawer.
     * One take per frame costs one rebuild per frame, which is the most a
     * reader can see.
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
        // The rows themselves name their columns: the read builds each one with
        // exactly the columns the copy holds, so the first row is the schema a
        // streamed copy needs.
        stream.columns ??= Object.keys(batch.rows[0] ?? {});
        stream.copy = appendToWorkingCopy(stream.copy, batch, stream.copy ? {} : {
          definition,
          columns: stream.columns,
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
     * settle. A resume that handed over no batch at all — the engine matched
     * nothing past the cursor — leaves the copy that stood with the later read's
     * answer about where the scan now stands, which is that it is done.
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
    keepPartialCopy(copy, decodedBytes = null) {
      const stated = Number(this.shownSnapshotSummary?.rows);
      const rowCount = copy.rows.length;
      // What this read brought back, which over a resume is only the part the
      // copy grew by. The copy holds the bytes it already held as well.
      const read = decodedBytes || this.copyProgressBytes || 0;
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
          totalBytes: read ? (this._resumeBaseBytes || 0) + read : copy.provenance?.totalBytes || 0,
          totalRows: Number.isFinite(stated) && stated > rowCount ? stated : rowCount,
          // A read that was stopped counted only what it read, so no total it
          // reports is a total of the definition.
          totalRowsExact: false,
          partitionsScanned: 1,
        }),
      }, { values: copy.values });
    },

    /**
     * A fetched copy becomes the copy. The one place `this.copy` is written
     * with rows.
     *
     * The table's value arrays are built here, once: the view maps indexes
     * through them on every keystroke, and building a row object per rendered
     * row on a wide table costs more than the render.
     */
    takeCopy(copy, { streaming = false, values = null } = {}) {
      // A frame that adds rows to a copy already streaming is the same result
      // going on, not a new one. The generation names one result: bumped per
      // frame, the table would scroll back to the top and drop the reader's
      // selected row per batch, and the map would refit and tear its layers
      // down just as often. The first frame of a read is a new result and must
      // bump, or the map never draws it at all.
      const appending = streaming && this.streamedPartial;
      const built = values ?? copy.rows.map(row => copy.columns.map(name => row[name]));
      this.setCopy(markRaw({ ...copy, values: built }));
      this.streamedPartial = streaming;
      if (!appending) {this.generation += 1;}
      // Only a finished copy offers the extent chip. A read still in flight
      // would offer it once per batch, and a reader who took it away would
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
      // has to sit exactly on it.
      this.$emit('copy-overlay', ring ? { ring, origin: 'area' } : null);
    },

    /**
     * Offer the live extent chip, switched off.
     *
     * Off by default on purpose. A reader who has just opened a table is
     * looking at a map that was fitted to the data, so an extent filter would
     * match everything and teach them nothing. Off, it is a thing they turn on
     * when they want it, and from then on it follows the map. Once per table: a
     * chip the reader removed stays removed.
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
     * the box is compared against boxes the browser already holds.
     */
    watchMap() {
      if (this._unwatchMap || !this.mapApi?.onSettled) {return;}
      const off = this.mapApi.onSettled(bounds => this.onMapSettled(bounds));
      // No map to subscribe to yet. Nothing is recorded, so the next view the
      // chip reports arms the watch again. A no-op unsubscribe recorded here
      // read as a live subscription, and the filter never followed the map.
      if (typeof off !== 'function') {return;}
      this._unwatchMap = off;
      this.onMapSettled(this.mapApi.getBounds?.());
    },
    unwatchMap() {
      this._unwatchMap?.();
      this._unwatchMap = null;
    },
    onMapSettled(bounds) {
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

    // --- The snapshots ------------------------------------------------------

    /**
     * Define a new copy at another snapshot, from the drop-down above the table
     * or a Load button. The filters the reader wrote stay, except any on a
     * column this snapshot does not have.
     */
    selectSnapshot(id) {
      if (!this.snapshots?.some(snapshot => snapshot.id === id)) {return;}
      const next = id !== this.defaultSnapshotId ? id : '';
      if (next === this.snapshotId && !this.error && !this.copyError) {return;}
      this.keepConditionsFor(this.snapshots.find(snapshot => snapshot.id === id));
      this.snapshotId = next;
      this.error = null;
      // Another snapshot is another table as far as the copy is concerned, so
      // the rows on screen go and the new ones stream in behind them. The
      // reader asked for this, so the map is emptied for it: the opening fetch
      // of the new copy is the preview's own and says nothing to the map.
      this.setCopy(null);
      this.$emit('query-start');
      return this.openDefaultCopy();
    },
    // A snapshot can lack a column of the question, because a table can drop or
    // rename a column. A filter that names that column matches nothing, so
    // everything that names one goes before the fetch: the conditions on it, and
    // the sort if it orders by it. The rest of the question stays.
    keepConditionsFor(snapshot) {
      if (!snapshot?.fields) {return;}
      const names = new Set(snapshot.fields.map(field => field.name));
      const fits = condition => !condition.column || names.has(condition.column);
      const sortColumn = this.query.sort?.column;
      const sortDropped = Boolean(sortColumn) && !names.has(sortColumn);
      const kept = this.query.conditions.filter(fits);
      const dropped = this.query.conditions.length - kept.length;
      // Set on the state and not through the `conditions` setter: this runs
      // just before a fetch of the new snapshot.
      this.query = {
        ...this.query,
        conditions: kept,
        sort: sortDropped ? null : this.query.sort,
      };
      if (dropped === 0 && !sortDropped) {
        this.droppedNote = null;
        return;
      }
      // Two sentences, because a dropped sort is not a dropped filter and the
      // one wording for both called the order a condition.
      const notes = [];
      if (dropped > 0) {
        notes.push(this.$t('iceberg.query.dropped', { count: dropped }, dropped));
      }
      if (sortDropped) {
        notes.push(this.$t('iceberg.query.droppedSort', { column: sortColumn }));
      }
      this.droppedNote = notes.join(' ');
    },
    // The Load button of a snapshot: show the Data tab with the table read at
    // that snapshot.
    openSnapshot(snapshot) {
      this.activeTab = TAB_DATA;
      this.selectSnapshot(snapshot.id);
    },
    // The tooltip of the copy button of a snapshot. It says when the link is the
    // current metadata file, because then the tool must name the snapshot id.
    metadataCopyTitle(snapshot) {
      return snapshot.metadataExact
        ? this.$t('iceberg.snapshots.copyMetadataExact')
        : this.$t('iceberg.snapshots.copyMetadataCurrent', { id: snapshot.id });
    },
    // One option of the drop-down: when it was committed, its id, which
    // snapshot it is for the table and for the collection, and its tags.
    snapshotLabel(snapshot) {
      const notes = [];
      if (snapshot.current) {notes.push(this.$t('iceberg.snapshots.tableCurrent'));}
      if (snapshot.id === this.pinnedSnapshotId) {notes.push(this.$t('iceberg.snapshots.collection'));}
      for (const tag of snapshot.tags ?? []) {notes.push(this.$t('iceberg.snapshots.tagLabel', { name: tag }));}
      const suffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';
      return `${this.formatCommitted(snapshot.timestamp)} · ${snapshot.id}${suffix}`;
    },
    async loadSnapshots() {
      if (!this.selectedAsset) {return;}

      const loadId = ++this.snapshotsLoadId;
      this.snapshotsAbort?.abort();
      const abort = new AbortController();
      this.snapshotsAbort = abort;
      this.snapshotsLoading = true;
      this.snapshotsError = null;
      this.snapshots = null;

      try {
        const { snapshots } = await loadIcebergSnapshots(icebergMetadataUrl(this.selectedAsset), {
          signal: abort.signal,
        });
        if (loadId !== this.snapshotsLoadId) {return;}
        this.snapshots = snapshots;
      } catch (err) {
        if (loadId !== this.snapshotsLoadId || isAbort(err, abort.signal)) {return;}
        console.error('IcebergViewer: failed to load snapshots', err);
        this.snapshotsError = this.$t('iceberg.loadFailed', { message: err.message });
      } finally {
        if (loadId === this.snapshotsLoadId && !abort.signal.aborted) {
          this.snapshotsLoading = false;
        }
      }
    },

    // --- The update dialog --------------------------------------------------

    /**
     * Open the dialog. `prefer` forces the geometry it opens on, which is how
     * "Update working copy to this area" lands on the area that raised it
     * rather than on the copy the reader is replacing.
     */
    openDialog({ prefer = null, shape = null } = {}) {
      // The copy's own filters come first. They are part of what the reader
      // has, so the dialog shows them rather than let an Update quietly drop
      // them. The live chips follow, which is what the reader is asking of
      // those rows now.
      const live = completeConditions(this.query.conditions)
        .filter(condition => !isExtentChip(condition) && !isAreaChip(condition));
      this.dialogFilters = [...this.copyFilters, ...live].map(condition => ({ ...condition }));
      this.dialogDrawnShape = shape;
      this.dialogPreferGeometry = prefer;
      this.dialogEstimate = null;
      this.dialogMounted = true;
      this.dialogOpen = true;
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
      this.openDialog({ prefer: 'extent' });
    },

    // The definition the dialog proposes now, from the choice it reports and
    // what only this component knows: where the map is looking.
    definitionFor({ geometry, filters }) {
      const current = this.copy?.definition ?? null;
      let shape = null;
      if (geometry === 'keep') {
        shape = current?.geometry ?? null;
      } else if (geometry === 'extent') {
        const box = normalizeBbox(this.mapApi?.getBounds?.());
        shape = box ? { kind: GEOMETRY_EXTENT, bbox: box } : null;
      } else if (geometry === 'drawn' && this.dialogDrawnShape) {
        shape = { kind: GEOMETRY_AREA, geometry: this.dialogDrawnShape };
      }
      return createCopyDefinition({ geometry: shape, filters });
    },

    /**
     * The dialog changed, so the number it shows has to.
     *
     * `estimateIcebergCopy` reads the snapshot summary the snapshots tab
     * already holds and never fetches anything, which is what makes this safe
     * to call on every keystroke. The figure is an upper bound: the summary
     * counts the whole table, so the dialog states it as "at most".
     */
    onDialogChange(proposal) {
      this.dialogEstimate = estimateIcebergCopy(
        this.shownSnapshotSummary, this.definitionFor(proposal),
      );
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
     */
    onDialogFetch({ mode, geometry, filters }) {
      const definition = this.definitionFor({ geometry, filters });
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
      return this.fetchCopy(definition, options);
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
    setDrawnArea(shape, id = null, name) {
      if (this._dialogWantsRing) {
        this._dialogWantsRing = false;
        if (!shape) {return false;}
        this.openDialog({ prefer: 'drawn', shape });
        return true;
      }
      return QueryChipsMixin.methods.setDrawnArea.call(this, shape, id, name);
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
      this.$emit('rows-change', {
        url: this.selectedAsset ? icebergMetadataUrl(this.selectedAsset) : null,
        featureCollection: null,
        generation: null,
      });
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
      if (!copy || !this.selectedAsset) {return;}
      if (!this.showOnMap) {
        this.endQuery();
        return;
      }
      // Which attributes a feature carries is an input to this, and the map
      // reads them off the collection's styles when it mounts.
      await this.mapApi?.awaitStyleFields?.();
      if (this.copy !== copy) {return;}
      const featureCollection = this.featureCollection(copy, this.view.rows);
      this.drawnFeatures = featureCollection.features.length;
      this.$emit('rows-change', {
        url: icebergMetadataUrl(this.selectedAsset),
        snapshotId: this.snapshotId,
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
        // member without checking, and one null member of a feature collection
        // throws inside its own render loop, once per frame.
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
     * question, and `queryCopy` answers it in the same tick. The old preview
     * put the order in the SQL and read the table again, because its working
     * set was a part of the result and an ORDER BY over a part is not the order
     * of the table. A copy holds every row of its own definition, so the order
     * of the copy is the honest one.
     */
    setSort(sort) {
      this.query = { ...this.query, sort };
    },

    // UTC, to the second, like `2026-10-08 14:54:16Z`.
    formatCommitted(date) {
      return date ? date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '';
    },
    // An empty cell for a count the writer did not record.
    formatCount(count) {
      return count === null ? '' : count.toLocaleString(this.$i18n.locale);
    },

    // A row reaches the map as a feature whose id is its index in the copy.
    featureIdForRow(position) {
      return this.view.rows[position] ?? null;
    },
    rowForFeature(id) {
      if (id === null || id === undefined || !this.copy) {return null;}
      // Through a reverse index, built when the pointer first asks for this
      // view. The pointer asks many times a second, and a walk of fifty
      // thousand indexes per move is the whole frame budget.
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
    /**
     * The box around the shape of one row of the table.
     *
     * The copy holds it: every geometry was projected to lon/lat and boxed when
     * the copy landed, so this reads an array rather than the table.
     */
    rowTarget(position) {
      const index = this.view.rows[position];
      const held = index === undefined ? null : copyRowAt(this.copy, index);
      if (!held?.bbox) {return null;}
      return { bbox: held.bbox, crs: 'EPSG:4326', crsDefinition: null };
    },
    onSelectRow({ origIndex }) {
      if (origIndex === null) {return;}
      const target = this.rowTarget(origIndex);
      if (target) {this.$emit('highlight-bbox', target);}
    },
    onZoomToFeature({ origIndex }) {
      if (origIndex === null) {return;}
      const target = this.rowTarget(origIndex);
      if (!target) {return;}
      this.$emit('zoom-to-bbox', target);
      document.querySelector('.hero-map, .maps-preview')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
    // The reader set the "Show on map" box from this preview's own toolbar.
    setShowOnMap(value) {
      this.boxSetHere = true;
      this.$emit('update:showOnMap', value);
    },
    // The template draws the copy's own boundary, so it needs the ring the
    // definition describes.
    definitionRing,
  }
};
</script>

<style lang="scss">
@import "../theme/variables.scss";
@import "../theme/mixins.scss";

.iceberg-asset-select {
  max-width: 180px;
  font-size: 0.8rem;
}

.iceberg-meta-info {
  font-size: 0.8rem;
  color: $secondary;
  white-space: nowrap;
}

.iceberg-loading {
  display: flex;
  align-items: center;
  padding: 1rem;
  color: $secondary;
  font-size: 0.9rem;
}

// Holds the table. The drawer gives this element its leftover height, and the
// element passes that height to the table.
.iceberg-table-area {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

.iceberg-error,
.iceberg-snapshots-error,
.iceberg-snapshots-note {
  font-size: 0.9rem;
}

.iceberg-outside {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
  align-items: center;
  font-size: 0.8125rem;
}

.iceberg-toolbar {
  display: flex;
  align-items: center;
  // A snapshot label, a drop-down of 64-bit ids, the "Show on map" box and
  // "Zoom to results" do not fit one line in a narrow drawer. They wrap rather
  // than squeeze the drop-down down to its arrow.
  flex-wrap: wrap;
  gap: 0.5rem;
  padding: 0.5rem 0.75rem;

  .iceberg-toolbar-label {
    margin: 0;
    font-size: 0.85rem;
    color: $secondary;
  }

  // Takes the room that is left and gives it up first: the drop-down is the
  // one control here that reads well at any width, and the only one that can
  // grow to show a long snapshot id.
  .iceberg-snapshot-select {
    flex: 1 1 18rem;
    min-width: 0;
    font-family: $font-family-monospace;
  }
}

.iceberg-copy-bar {
  padding: 0 0.75rem 0.25rem;
}

.iceberg-chips {
  padding: 0 0.75rem 0.5rem;
}

.iceberg-snapshot-actions {
  white-space: nowrap;
}

.iceberg-dropped-note {
  margin: 0;
  padding: 0 0.75rem 0.5rem;
  font-size: 0.8rem;
}


.iceberg-tabs {
  .nav {
    padding: 0 0.5rem;
  }
}

.iceberg-snapshots {
  font-size: 0.85rem;

  .iceberg-committed {
    white-space: nowrap;
  }

  // A tag name is free text. Keep a long one from widening the table.
  .iceberg-snapshot-tag {
    max-width: 16rem;
    overflow: hidden;
    text-overflow: ellipsis;
    vertical-align: middle;
  }
}
</style>
