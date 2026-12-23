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
          <div class="iceberg-chips">
            <ConditionChips
              v-model="conditions"
              :columns="queryColumns"
              :dirty="queryDirty"
              :running="loading"
              :showGeometry="Boolean(geometryColumn)"
              :canAddGeometry="canDrawArea"
              :drawing="drawing"
              :progress="progress"
              :error="queryError || validationError"
              @run="runRequested"
              @use-extent="captureExtent"
              @draw-area="$emit('draw-area', $event)"
            />
          </div>
          <div v-if="error && !queryError && !loading" class="iceberg-error alert alert-warning m-2">
            <p class="mb-1">{{ error }}</p>
            <button class="btn btn-sm btn-outline-primary" @click="loadData">{{ $t('parquet.retry') }}</button>
          </div>
          <template v-else-if="tableData">
            <!-- The table stays mounted while the next run reads. An unmount
                 would lose the scroll position and shut an open column
                 picker. -->
            <div class="iceberg-table-area">
              <ParquetTable
                :columns="tableData.columns"
                :rows="tableData.rows"
                :fields="shownFields"
                :totalRows="displayRows"
                :loadedRows="tableData.loadedRows"
                :complete="setComplete"
                :geometryColumn="tableData.geometryColumn"
                :sort="query.sort"
                :totalExact="matchExact"
                :budgetNote="rowCapNote"
                :counting="counting"
                :canFetchAll="canFetchAll"
                :running="loading"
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
            <QuerySql :sql="sql" />
          </template>
          <!-- The first read of a table has no rows to overlay yet. The chip
               bar carries the progress of a run. -->
          <div v-else-if="loading" class="iceberg-loading">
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
  </section>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import { BCollapse, BBadge, BTabs, BTab } from 'bootstrap-vue-next';
import BIconChevronDown from '~icons/bi/chevron-down';
import { countIcebergRows, loadIcebergRows, loadIcebergSnapshots } from '../utils/iceberg';
import { icebergField, icebergMetadataUrl, isLoadableIcebergAsset } from '../utils/icebergShared';
import {
  isParquetAsset, MAX_GEOMETRY_BYTES, MAX_QUERY_ROWS, QUERY_TARGET_ROWS,
} from '../utils/parquetShared';
import { formatBytes } from '../utils/format';
import {
  attributeColumns, completeConditions, conditionsToSql, createQueryState,
  orderByToSql, queryToSql, sridGeometryColumns, validateConditions,
} from '../utils/queryBuilder';
import QueryChipsMixin from './QueryChipsMixin';
import ConditionChips from './ConditionChips.vue';
import QuerySql from './QuerySql.vue';
import ShowOnMapToggle from './ShowOnMapToggle.vue';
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

// The preview of an Iceberg table: its first rows in the same table the
// GeoParquet preview uses. The asset is the table's metadata.json, so this
// reads the table through icebird and not through a Parquet file.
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
    CopyButton,
    ParquetTable: defineAsyncComponent(() => import('./ParquetTable.vue')),
  },
  mixins: [QueryChipsMixin],
  props: {
    assets: {
      type: Array,
      required: true
    },
    // The "Show on map" box next to the query button. The page shares it
    // between the data previews and the map.
    showOnMap: {
      type: Boolean,
      default: false
    },
    // The map draws a query result now, for the note next to the box.
    showingQuery: {
      type: Boolean,
      default: false
    },
    // What the preview may ask of the map. The extent chip reads the view
    // through it; without a map there is no extent chip.
    mapApi: {
      type: Object,
      default: null
    },
    // The map is in its drawing mode for this preview.
    drawing: {
      type: Boolean,
      default: false
    },
    // The shape the pointer is over on the map, by the feature id the loader
    // gave the row — its position in the result. Null for none.
    hoveredFeature: {
      type: [Number, String],
      default: null
    }
  },
  emits: [
    'zoom-to-bbox', 'highlight-bbox', 'page-change', 'query-start', 'query-failed',
    'rows-change', 'update:showOnMap', 'draw-area', 'highlight-feature',
    // Also declared by QueryChipsMixin, which eslint does not read from here.
    'zoom-to-results',
  ],
  data() {
    return {
      open: true,
      loading: false,
      error: null,
      selectedAssetKey: null,
      // Identifies the current load, so a late answer for an asset the reader
      // has since left does not land on the one they selected.
      loadId: 0,
      snapshotsLoadId: 0,
      snapshotsAbort: null,
      loadAbort: null,
      // The map holds no data, because a query started and has not answered yet.
      mapCleared: false,
      tableData: null,
      // How far the run in flight has got, for the loader in the chip bar.
      progress: null,
      // Rows the last page returned. A short page is the end of the table when
      // the snapshot summary gives no total to compare against.
      lastPage: 0,
      // Rows the last page asked for. A page that comes back short of its ask
      // is the end of the result. The row cap can shrink an ask below the page
      // size, so the ask and not the page size is what a short page is short of.
      lastAsk: 0,
      // A "Fetch all" stopped on a failed page. The set is the pages that did
      // land, and the rest of the result is still out there, so the footer
      // keeps offering the fetch: pressing it again is the retry.
      fetchFailed: false,
      // The SQL condition the table and the map are filtered by. `where` is what
      // the last run applied.
      where: '',
      // The query the chips draft. Nothing reads the table until Run.
      // `where` and `orderBy` are what the last run compiled it to.
      query: createQueryState({ limit: QUERY_TARGET_ROWS }),
      orderBy: '',
      // Rows the current filter matches over the whole table, and whether that
      // number is exact. The count runs beside the page rather than before it.
      matchCount: null,
      matchExact: true,
      counting: false,
      countAbort: null,
      countId: 0,
      validationError: null,
      // The snapshot the table and the map are read at. Empty means the default,
      // which is the snapshot the collection names, or else the table's current
      // one. The drop-down above the table sets it and loads the table at once.
      snapshotId: '',
      // The conditions of the filter on the table, as the last run applied them.
      appliedList: [],
      // Says that a change of snapshot removed conditions on missing columns.
      droppedNote: null,
      // The columns of the table and their types, for the query builder. They outlive
      // a failed query, which leaves no rows to read them from.
      columnInfo: [],
      // The reader set the "Show on map" box from this preview's own toolbar,
      // and the flip that follows has not landed yet. The page shares one box
      // between both previews, so this is how this one tells its own doing
      // from the other preview's.
      boxSetHere: false,
      activeTab: TAB_DATA,
      // The snapshots come from the metadata file alone, so they load apart
      // from the rows and a slow or failed row read does not hold them back.
      snapshots: null,
      snapshotsLoading: false,
      snapshotsError: null,
    };
  },
  computed: {
    // A static-catalog table the browser can read. Other Iceberg assets have
    // nothing to preview, so they do not appear.
    icebergAssets() {
      return this.assets.filter(isLoadableIcebergAsset);
    },
    // Names the format when a GeoParquet preview sits beside this one, so the two
    // can be told apart. Alone, the preview keeps the plain title.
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
    // The columns the builder offers. They come from the schema of the snapshot
    // the reader picked, because a table can change its columns between
    // snapshots and the STAC metadata lists one schema only. Until the
    // snapshots load, the columns of the rows already read stand in.
    queryColumns() {
      return attributeColumns(this.shownFields);
    },
    // The fields of the snapshot the reader picked, because a table can change
    // its columns between snapshots and the STAC metadata lists one schema
    // only. Until the snapshots load, the columns of the rows already read
    // stand in.
    shownFields() {
      const snapshot = this.snapshots?.find(s => s.id === this.shownSnapshot);
      return snapshot?.fields ?? this.columnInfo;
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
    // The chips draft the query. Editing one changes this and nothing else:
    // the table holds the rows of the last run until the reader presses Run.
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
    // The geometry column the preview filters by: the one the collection
    // names, or else the one the first read found. Most collections declare
    // nothing, and the read names the column it drew the boxes from, so the
    // map view can filter those tables too.
    geometryColumn() {
      return this.declaredGeometryColumn || this.tableData?.geometryColumn || null;
    },
    // The row the pointer is over on the map. A page of an Iceberg table keeps
    // the order it was read in, so the feature id is the row's own position.
    // Null under a sort, where the two orders part. See `rowForFeature`.
    hoveredRow() {
      return this.rowForFeature(this.hoveredFeature);
    },
    // The reader can filter by an area: there is a map to take one from and a
    // geometry column to compare it against. Both entries of "Add geometry"
    // read the map, the current extent as much as a drawn rectangle, so this
    // governs the whole menu.
    canDrawArea() {
      return Boolean(this.mapApi && this.geometryColumn);
    },
    // How many rows the map draws for this preview now, so the "Show on map"
    // note does not claim tiles while the layer shows nothing. -1 means the
    // rows are on their way.
    drawnRows() {
      if (!this.showOnMap) {return null;}
      // The rows of the last run stay on the map while the next one reads, and
      // a fetch adds to them, so a read in flight is no reason to disown them.
      if (this.tableData) {return this.tableData.loadedRows;}
      return this.loading ? -1 : 0;
    },
    // The geometry column the collection names. This is the only statement of
    // one the preview has before its first read, because the snapshot schemas
    // load beside the rows rather than before them.
    declaredGeometryColumn() {
      return this.selectedAsset ? icebergField(this.selectedAsset, 'table:primary_geometry') : null;
    },
    // Rows the filter matches, which the footer under the table counts the
    // page against. The count of the filter wins once it answers.
    displayRows() {
      if (!this.tableData) {return 0;}
      return this.matchCount ?? this.tableData.totalRows;
    },
    // The statement the disclosure under the table shows, over the table the
    // preview read.
    sql() {
      return queryToSql(this.query, {
        table: this.sqlSource(),
        columns: this.tableData?.columns ?? null,
      });
    },
    // A failed filter shows its message under the chip bar, next to the
    // conditions. Any other failure shows above the table with a Retry button.
    queryError() {
      return this.where ? this.error : null;
    },
    // The snapshot a read uses when the reader picks none. This matches the
    // loader, which pins the snapshot the collection names when the table still
    // has it, and otherwise reads the table's current snapshot.
    defaultSnapshotId() {
      if (!this.snapshots?.length) {return null;}
      const pinned = this.pinnedSnapshotId;
      if (pinned && this.snapshots.some(snapshot => snapshot.id === pinned)) {return pinned;}
      return (this.snapshots.find(snapshot => snapshot.current) ?? this.snapshots[0]).id;
    },
    // The snapshot the table shows. The drop-down above the table reads it, and
    // a choice in the drop-down loads the table at that snapshot.
    shownSnapshot: {
      get() {
        return this.snapshotId || this.defaultSnapshotId || '';
      },
      set(id) {
        this.selectSnapshot(id);
      }
    },
    // Rows of this result are still unread. A page that filled its ask is the
    // sign of that, unless the snapshot summary gives the table size and the
    // rows loaded have reached it.
    moreRowsRemain() {
      const data = this.tableData;
      if (!data || this.lastPage < this.lastAsk) {return false;}
      return !data.totalKnown || data.loadedRows < data.totalRows;
    },
    // The working set is the whole result: the run read every matching row.
    setComplete() {
      return Boolean(this.tableData) && !this.moreRowsRemain;
    },
    // The set holds every row the hard ceiling allows, and the result holds
    // more. "Fetch all" stops here, however many rows the filter matches.
    atRowCap() {
      return this.moreRowsRemain && (this.tableData?.loadedRows ?? 0) >= MAX_QUERY_ROWS;
    },
    /**
     * The shapes the map holds for this set already reach the geometry budget.
     *
     * An Iceberg table states no geometry size a reader can charge a budget
     * against before it reads, so the figure is measured: the map reports what
     * the shapes of the drawn set cost, and this compares it with the budget
     * the GeoParquet side charges from the footers (see MAX_GEOMETRY_BYTES).
     * The first run always goes through, whatever it costs, as the first row
     * group of a GeoParquet read does. What the budget governs is growth.
     */
    atByteCap() {
      if (!this.tableData || !this.showOnMap) {return false;}
      const bytes = Number(this.mapApi?.queryGeometryBytes?.() ?? 0);
      return bytes >= MAX_GEOMETRY_BYTES;
    },
    // The footer offers to read the rest of the result. A failed fetch left
    // rows unread, so it still offers it: that button is the retry.
    canFetchAll() {
      return this.fetchFailed || (!this.setComplete && !this.atRowCap && !this.atByteCap);
    },
    // Says what the ceiling stopped, where the footer counts the rows.
    rowCapNote() {
      if (this.atByteCap && !this.setComplete) {
        return this.$t('parquet.atGeometryBudget', {
          size: formatBytes(MAX_GEOMETRY_BYTES, this.$i18n.locale),
        });
      }
      if (!this.atRowCap) {return null;}
      return this.$t('iceberg.rowCap', { count: MAX_QUERY_ROWS.toLocaleString(this.$i18n.locale) });
    },
    // A sort is in effect over the whole table. The map reads the table in the
    // same order, so it holds the same rows, but two runs of one ORDER BY need
    // not break ties the same way: see `featureIdForRow`.
    sorted() {
      return Boolean(this.orderBy);
    },
    // Names the result set the table shows. A change means the rows that follow
    // replace the ones on screen rather than extend them.
    queryKey() {
      return [this.selectedAsset?.getKey() ?? '', this.shownSnapshot, this.where, this.orderBy].join('\n');
    },
    // Where this table's column choice is kept. The metadata file names the
    // table, so one choice does not follow the reader to another table.
    columnStorageKey() {
      return this.selectedAsset ? icebergMetadataUrl(this.selectedAsset) : null;
    }
  },
  watch: {
    selectedAsset: {
      immediate: true,
      handler() {
        if (this.selectedAsset) {
          // Another table starts at its first rows. Its columns are not the
          // columns of the one before, so nothing of the old query carries
          // over.
          this.lastPage = 0;
          this.fetchFailed = false;
          this.orderBy = '';
          this.matchCount = null;
          this.matchExact = false;
          this.appliedKey = null;
          this.askedShowOnMap = false;
          this.countAbort?.abort();
          this.counting = false;
          this.validationError = null;
          this.snapshotId = '';
          this.droppedNote = null;
          this.columnInfo = [];
          // The default run of a freshly opened table: no conditions, so the
          // reader sees the table's own first rows and gets a sense of it
          // before they ask it anything. Every run after it is theirs.
          this.query = createQueryState({ limit: QUERY_TARGET_ROWS });
          this.where = '';
          this.appliedList = [];
          this.loadData();
          this.loadSnapshots();
        }
      }
    },
    // The reader set the "Show on map" box over rows that are already loaded.
    // Say what they are, so the map draws these rows and not the page it last
    // heard about.
    //
    // Both previews of a page share one box, so a flip can be the reader at
    // work in the other preview. Publishing then puts this preview's unasked
    // default rows on the map. No prop says which preview the reader is in, so
    // this goes by this preview's own toolbar having set the box. A filter the
    // reader applies here switches the box on through QueryChipsMixin, and the
    // read it starts publishes its own rows, so that path needs nothing here.
    showOnMap(value) {
      // Consumed either way. The next flip is the other preview's until this
      // toolbar sets the box again.
      const setHere = this.boxSetHere;
      this.boxSetHere = false;
      if (!value || !setHere || !this.open || !this.tableData || !this.selectedAsset) {return;}
      this.emitRowsChange(icebergMetadataUrl(this.selectedAsset), this.where, this.snapshotId, this.orderBy);
    }
  },
  created() {
    // Read by the template, which names each tab by these ids.
    this.TAB_DATA = TAB_DATA;
    this.TAB_SNAPSHOTS = TAB_SNAPSHOTS;
  },
  beforeUnmount() {
    this.loadAbort?.abort();
    this.snapshotsAbort?.abort();
    this.countAbort?.abort();
  },
  methods: {
    // The FROM of the statement the disclosure shows: the file itself, so the
    // statement is one a reader can run in another tool. A quote in a URL is
    // doubled, because the statement is text a reader may paste anywhere.
    sqlSource() {
      const url = this.selectedAsset ? icebergMetadataUrl(this.selectedAsset) : null;
      return url ? `'${String(url).replaceAll('\'', '\'\'')}'` : 'data';
    },

    /**
     * Read one working set: the rows of the query as it now stands.
     *
     * `options.tellMap` is false for a run that cannot change which rows the
     * map holds — a sort over a set that is already the whole result. The map
     * then hears nothing, and so neither blanks nor re-reads the table for an
     * answer it is already drawing. Bound to the Retry button as well, which
     * calls it with a MouseEvent, so the flag reads as "not false".
     */
    async loadData(options = {}) {
      if (!this.selectedAsset) {return;}
      const tellMap = options.tellMap !== false;

      const loadId = ++this.loadId;
      this.loadAbort?.abort();
      const abort = new AbortController();
      this.loadAbort = abort;
      this.loading = true;
      this.progress = this.$t('parquet.loadingData');
      this.error = null;
      // A failed scroll put its message in the chip bar. This read replaces the
      // rows it failed to extend, so the message goes with them.
      this.validationError = null;
      // The rows of the run before stay on screen while this one reads: a
      // draft is not a reason to take away an answer.
      this.lastPage = 0;
      // This read replaces the set a failed fetch stopped short of filling.
      this.fetchFailed = false;
      // The filter and snapshot this load runs. A later run may change them before it ends.
      const where = this.where;
      const snapshotId = this.snapshotId;
      const orderBy = this.orderBy;

      try {
        const url = icebergMetadataUrl(this.selectedAsset);
        this.startCount(url, where, snapshotId);
        const data = await loadIcebergRows(url, {
          signal: abort.signal,
          geometryColumn: this.geometryColumn,
          snapshotId: snapshotId || icebergField(this.selectedAsset, 'iceberg:current_snapshot_id'),
          offset: 0,
          maxRows: this.query.limit,
          where,
          orderBy,
        });
        if (loadId !== this.loadId) {return;}
        this.tableData = data;
        this.lastPage = data.loadedRows;
        this.lastAsk = this.query.limit;
        this.columnInfo = data.fields;
        this.markApplied(this.query.conditions);
        // The map draws the geometries of the rows the table now shows.
        this.mapCleared = false;
        if (tellMap) {
          // `url` names the table, so the map draws the one the preview shows.
          this.$emit('page-change', { offset: data.offset, where, snapshotId, orderBy, url });
          this.emitRowsChange(url, where, snapshotId, orderBy);
        }
      } catch (err) {
        // A superseded or unmounted load is not a failure the reader should see.
        if (loadId !== this.loadId || isAbort(err, abort.signal)) {return;}
        console.error('IcebergViewer: failed to load', err);
        // The map was cleared for this read, so it shows what it showed before.
        if (this.mapCleared) {
          this.mapCleared = false;
          this.$emit('query-failed');
        }
        if (err.message?.includes('Failed to fetch') || err.message?.includes('NetworkError')) {
          this.error = this.$t('parquet.networkError');
        } else {
          this.error = this.$t('iceberg.loadFailed', { message: err.message });
        }
      } finally {
        if (loadId === this.loadId && !abort.signal.aborted) {
          this.loading = false;
          this.progress = null;
        }
      }
    },

    /**
     * Read the table again with the query as it now stands, at the snapshot the
     * table shows. The map shows the same rows. A run always starts at the
     * first page: a filter or an order makes a page number mean something else.
     *
     * `options.sortOnly` marks a run that only reorders: a header click, not a
     * question about the data. The reader is looking at an answer and asked for
     * it the other way up, so nothing prompts them about the map.
     */
    runQuery(options = {}) {
      const problem = validateConditions(this.query.conditions);
      if (problem) {
        this.validationError = this.$t(`query.errors.${problem.reason}`, { row: problem.index + 1 });
        return;
      }
      this.validationError = null;
      this.droppedNote = null;
      // A sort over a set that is already the whole result cannot change which
      // rows are in it, so the map keeps drawing the rows it holds: no blank,
      // and no re-read. An incomplete set is the other case. There the ORDER BY
      // runs before the LIMIT, so another order hands back other rows, and the
      // map has to follow or it draws rows the table no longer lists.
      const reorderOnly = Boolean(options.sortOnly) && this.setComplete;
      // The run reads from here on, so this is where the map is worth asking
      // for — for a question about the data, which a sort is not.
      if (!options.sortOnly) {this.askShowOnMap();}
      if (!reorderOnly) {this.startMapQuery();}
      this.where = conditionsToSql(this.query.conditions);
      this.orderBy = orderByToSql(this.query.sort);
      this.appliedList = completeConditions(this.query.conditions);
      this.loadData({ tellMap: !reorderOnly });
    },

    /**
     * A header click puts a new order in the query state and runs the query.
     *
     * The order goes into the SQL, unlike the GeoParquet preview's, which
     * orders the set it holds. A working set of an Iceberg table can be a part
     * of the result, and an ORDER BY over the part is not the order of the
     * table: the engine orders the whole table and hands back the first rows of
     * it, which is the honest answer and worth one more read.
     */
    setSort(sort) {
      this.query = { ...this.query, sort };
      // `sortOnly` says what kind of run this is: the reader reordered an
      // answer rather than asked a new question. See `runQuery`.
      this.runQuery({ sortOnly: true });
    },

    // Count the rows the filter matches over the whole table, beside the page
    // the table shows. Unfiltered, the snapshot summary answers without a read;
    // filtered, icebird runs a COUNT(*) that prunes manifests. A superseded
    // query's count is aborted, so the reader never pays for a stale number.
    async startCount(url, where, snapshotId) {
      const countId = ++this.countId;
      this.countAbort?.abort();
      const abort = new AbortController();
      this.countAbort = abort;
      this.counting = true;
      // The count of the query before this one says nothing about this one, and
      // a count still running promises nothing at all. Until this one answers,
      // the footer counts against the read and marks the total inexact.
      this.matchCount = null;
      this.matchExact = false;
      try {
        const { count, exact } = await countIcebergRows(url, {
          signal: abort.signal,
          snapshotId: snapshotId || icebergField(this.selectedAsset, 'iceberg:current_snapshot_id'),
          where,
        });
        if (countId !== this.countId) {return;}
        this.matchCount = count;
        this.matchExact = exact;
      } catch (err) {
        if (countId !== this.countId || isAbort(err, abort.signal)) {return;}
        // A count is a label on the table, so a failed one leaves the table
        // alone: the footer then falls back to what the page read reports. That
        // fallback is a floor and not a total, so it is marked inexact.
        console.warn('IcebergViewer: failed to count the matching rows', err);
        this.matchCount = null;
        this.matchExact = false;
      } finally {
        if (countId === this.countId && !abort.signal.aborted) {
          this.counting = false;
        }
      }
    },
    // Take the old rows off the map while the new ones load.
    startMapQuery() {
      this.mapCleared = true;
      this.$emit('query-start');
    },
    // Read the table at another snapshot, from the drop-down above the table or
    // a Load button. The filter stays. The default snapshot is stored as empty,
    // so the loader picks it the way it always did.
    selectSnapshot(id) {
      if (!this.snapshots?.some(snapshot => snapshot.id === id)) {return;}
      const next = id !== this.defaultSnapshotId ? id : '';
      if (next === this.snapshotId && !this.error) {return;}
      this.keepConditionsFor(this.snapshots.find(snapshot => snapshot.id === id));
      this.snapshotId = next;
      this.startMapQuery();
      this.loadData();
    },
    // A snapshot can lack a column of the query, because a table can drop or
    // rename a column. A read that names that column fails, so everything that
    // names one goes before the read: the conditions on it, and the sort if it
    // orders by it. The rest of the query stays.
    keepConditionsFor(snapshot) {
      if (!snapshot?.fields) {return;}
      const names = new Set(snapshot.fields.map(field => field.name));
      const fits = condition => !condition.column || names.has(condition.column);
      // An ORDER BY on a column the snapshot does not have is the same failure
      // as a WHERE on one, so the sort goes too and the table reads in the
      // snapshot's own order.
      const sortColumn = this.query.sort?.column;
      const sortDropped = Boolean(sortColumn) && !names.has(sortColumn);
      // Set on the state and not through the `conditions` setter: this runs
      // just before a read of the new snapshot, which the setter would make a
      // second read of.
      this.query = {
        ...this.query,
        conditions: this.query.conditions.filter(fits),
        sort: sortDropped ? null : this.query.sort,
      };
      if (sortDropped) {this.orderBy = '';}
      const kept = this.appliedList.filter(fits);
      const dropped = this.appliedList.length - kept.length;
      if (dropped === 0 && !sortDropped) {return;}
      this.appliedList = kept;
      this.where = conditionsToSql(kept);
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
    /**
     * "Fetch all": read every remaining matching row into the working set.
     *
     * One page at a time, by OFFSET, up to MAX_QUERY_ROWS. The ORDER BY is in
     * the SQL, so the pages of one run stay in one order and a page needs none
     * of the pages before it. The rows land as each page arrives, so a long
     * fetch is something the reader can watch rather than wait out.
     *
     * The map hears once, when the fetch stops. Each page is a row cap it
     * would re-read the whole table for, so telling it per page would read the
     * table twenty times over and blank it in between. The set the map draws is
     * the set the fetch finished with.
     *
     * `loadId` is the generation: a run of another snapshot, filter or table
     * bumps it, and the page in flight for the old one then lands nowhere.
     */
    async fetchAll() {
      // Nothing left to read is nothing to do, and the map hears nothing: the
      // set it draws has not moved.
      if (this.loading || !this.selectedAsset || this.setComplete || this.atRowCap) {return;}
      const loadId = this.loadId;
      this.loading = true;
      // A retry of a fetch that failed. It stands or falls on its own.
      this.fetchFailed = false;
      this.validationError = null;
      const where = this.where;
      const snapshotId = this.snapshotId;
      // The signal this fetch carries. A run that replaces this result swaps
      // the controller, so the catch must test the one the fetch was given.
      const signal = this.loadAbort?.signal;
      try {
        const url = icebergMetadataUrl(this.selectedAsset);
        while (loadId === this.loadId && this.moreRowsRemain && !this.atRowCap) {
          const data = this.tableData;
          const offset = data.loadedRows;
          // The ceiling is on the rows the set holds, so the last page reads
          // only the room that is left under it.
          const ask = Math.min(this.query.limit, MAX_QUERY_ROWS - offset);
          this.progress = this.progressText(offset);
          // eslint-disable-next-line no-await-in-loop -- one page at a time, and each page is the unit of work
          const page = await loadIcebergRows(url, {
            signal,
            geometryColumn: this.geometryColumn,
            snapshotId: snapshotId || icebergField(this.selectedAsset, 'iceberg:current_snapshot_id'),
            offset,
            maxRows: ask,
            where,
            orderBy: this.orderBy,
          });
          if (loadId !== this.loadId) {return;}
          this.lastPage = page.loadedRows;
          this.lastAsk = ask;
          this.tableData = {
            ...data,
            rows: [...data.rows, ...page.rows],
            bboxes: [...(data.bboxes ?? []), ...(page.bboxes ?? [])],
            loadedRows: data.loadedRows + page.loadedRows,
            // The summary's total stands; without one, the rows seen are all
            // the table can say about its size.
            totalRows: data.totalKnown ? data.totalRows : data.loadedRows + page.loadedRows,
          };
        }
      } catch (err) {
        if (loadId !== this.loadId || isAbort(err, signal)) {return;}
        console.warn('IcebergViewer: failed to read more rows', err);
        // The rows on screen stand, and the set stays what it was: the pages
        // that landed, with the rest of the result still unread. The fetch
        // stops, because the next offset is no longer something to trust, but
        // the footer keeps offering it so the reader can press it again. The
        // message goes to the chip bar rather than to `error`, which swaps the
        // table out for a Retry box: the reader was reading those rows when the
        // next page failed.
        this.fetchFailed = true;
        this.validationError = this.$t('iceberg.fetchAllFailed', { message: err.message });
      } finally {
        if (loadId === this.loadId) {
          this.loading = false;
          this.progress = null;
          // One re-read of the map, over the set the fetch leaves behind,
          // whether it ran out of rows or stopped on a failure.
          this.emitRowsChange(
            icebergMetadataUrl(this.selectedAsset), this.where, this.snapshotId, this.orderBy
          );
        }
      }
    },

    // How far a fetch has got.
    progressText(rows) {
      const count = Number(rows || 0);
      return [
        this.$t('parquet.loadingData'),
        this.$t('parquet.rowCount', { count: count.toLocaleString(this.$i18n.locale) }, count),
      ].join(' \u00b7 ');
    },

    // The working set has changed: a run landed, or a "Fetch all" finished.
    // The map draws these rows when the reader asks it to, so it needs to hear
    // about every change to the set and not only about a new query. Once per
    // run, never per page: see `fetchAll`.
    emitRowsChange(url, where, snapshotId, orderBy = '') {
      const data = this.tableData;
      if (!data) {return;}
      this.$emit('rows-change', {
        url,
        where,
        snapshotId,
        // The order the set was read in. The map reads the table itself, and
        // an ORDER BY runs before the LIMIT, so without this the map's own
        // read would pick other rows whenever the set is a part of the result.
        orderBy,
        columns: data.columns,
        rows: data.rows,
        bboxes: data.bboxes ?? null,
        loadedRows: data.loadedRows,
        totalRows: this.displayRows,
        totalExact: this.matchExact,
        done: this.setComplete,
        geometryColumn: data.geometryColumn,
        crs: data.crs,
        crsDefinition: data.crsDefinition ?? null,
      });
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
    // UTC, to the second, like `2026-10-08 14:54:16Z`.
    formatCommitted(date) {
      return date ? date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '';
    },
    // An empty cell for a count the writer did not record.
    formatCount(count) {
      return count === null ? '' : count.toLocaleString(this.$i18n.locale);
    },
    // The loader computed one box per row, so the table's row index is enough.
    bboxFor(origIndex) {
      return this.tableData?.bboxes?.[origIndex] ?? null;
    },
    onSelectRow({ origIndex }) {
      // Deselecting sends a null index. A row with no geometry has no box.
      const bbox = origIndex === null ? null : this.bboxFor(origIndex);
      if (bbox) {
        this.$emit('highlight-bbox', { bbox, crs: this.tableData.crs, crsDefinition: this.tableData.crsDefinition ?? null });
      }
    },
    // The pointer is over a row. The map marks its shape.
    onHoverRow(index) {
      this.$emit('highlight-feature', index === null ? null : this.featureIdForRow(index));
    },
    // Which feature of the map a row is, and which row a feature is. See
    // QueryChipsMixin. The map reads this table itself, with the same filter
    // and the same ORDER BY, so a feature id is a position in the same ordered
    // result as a row index. Withheld under a sort all the same: an ORDER BY
    // does not say how to break ties, and the two reads are two runs of the
    // engine, so tied rows can come back in either order. A wrong row marked on
    // the map is worse than none.
    featureIdForRow(index) {
      return this.sorted ? null : index;
    },
    rowForFeature(id) {
      if (this.sorted || id === null || id === undefined) {return null;}
      return id;
    },
    // The reader set the "Show on map" box from this preview's own toolbar.
    setShowOnMap(value) {
      this.boxSetHere = true;
      this.$emit('update:showOnMap', value);
    },
    onZoomToFeature({ origIndex }) {
      const bbox = this.bboxFor(origIndex);
      if (!bbox) {return;}
      this.$emit('zoom-to-bbox', { bbox, crs: this.tableData.crs, crsDefinition: this.tableData.crsDefinition ?? null });
      document.querySelector('.hero-map, .maps-preview')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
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

// Holds the table and the overlay over it, the way the GeoParquet preview
// does. The drawer gives this element its leftover height, and the element
// passes that height to the table.
.iceberg-table-area {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

// The next read runs over rows the reader can still read.
.iceberg-loading-veil {
  position: absolute;
  inset: 0;
  align-items: flex-start;
  justify-content: center;
  padding-top: 0.75rem;
  background: rgba(255, 255, 255, 0.62);
  pointer-events: none;
}

.iceberg-error,
.iceberg-snapshots-error,
.iceberg-snapshots-note {
  font-size: 0.9rem;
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

  .iceberg-query-toggle {
    display: inline-flex;
    align-items: center;
    white-space: nowrap;
  }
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
