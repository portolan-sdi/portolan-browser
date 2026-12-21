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
      <span v-if="rowInfo" class="iceberg-meta-info">{{ rowInfo }}</span>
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
            <ShowOnMapToggle :modelValue="showOnMap" :showingQuery="showingQuery" :assets="assets" @update:model-value="setShowOnMap" />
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
              :disabled="loading"
              :canDrawArea="canDrawArea"
              :drawing="drawing"
              :error="queryError || validationError"
              @draw-area="$emit('draw-area', $event)"
            />
          </div>
          <div v-if="error && !queryError && !loading" class="iceberg-error alert alert-warning m-2">
            <p class="mb-1">{{ error }}</p>
            <button class="btn btn-sm btn-outline-primary" @click="loadData">{{ $t('parquet.retry') }}</button>
          </div>
          <template v-else-if="tableData">
            <!-- The table stays mounted while the next read runs. The map-view
                 chip re-reads the table on every camera move. An unmount would
                 lose the scroll position and shut an open column picker. -->
            <div class="iceberg-table-area">
              <ParquetTable
                :columns="tableData.columns"
                :rows="tableData.rows"
                :fields="shownFields"
                :totalRows="displayRows"
                :loadedRows="tableData.loadedRows"
                :geometryColumn="tableData.geometryColumn"
                :sort="query.sort"
                :totalExact="matchExact"
                :rowsStale="rowsStale"
                :budgetNote="rowCapNote"
                :counting="counting"
                :fetching="fetching"
                :hasMore="hasMore"
                :queryKey="queryKey"
                :storageKey="columnStorageKey"
                :hoveredIndex="hoveredRow"
                @zoom-to-feature="onZoomToFeature"
                @select-row="onSelectRow"
                @hover-row="onHoverRow"
                @sort="setSort"
                @fetch-more="fetchMore"
              />
              <!-- The spinner covers the rows and does not replace them. It
                 takes no clicks, so the footer controls under it stay live. -->
              <div v-if="loading" class="iceberg-loading iceberg-loading-veil" aria-live="polite">
                <div class="spinner-border spinner-border-sm text-primary" role="status">
                  <span class="visually-hidden">{{ $t('loading') }}</span>
                </div>
                <span class="ms-2">{{ where ? $t('query.running') : $t('iceberg.loadingRows') }}</span>
              </div>
            </div>
            <QuerySql :sql="sql" />
          </template>
          <!-- The first read of a table has no rows to overlay yet. -->
          <div v-else-if="loading" class="iceberg-loading">
            <div class="spinner-border spinner-border-sm text-primary" role="status">
              <span class="visually-hidden">{{ $t('loading') }}</span>
            </div>
            <span class="ms-2">{{ where ? $t('query.running') : $t('iceberg.loadingRows') }}</span>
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
import { isParquetAsset, MAX_ROWS } from '../utils/parquetShared';
import {
  completeConditions, conditionsToSql, createExtentCondition, createQueryState, filterableColumns,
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
      // A page is being appended to the rows on screen. Unlike `loading`, this
      // leaves the table where it is: the reader is reading it.
      fetching: false,
      // Rows the last page returned. A short page is the end of the table when
      // the snapshot summary gives no total to compare against.
      lastPage: 0,
      // Rows the last page asked for. A page that comes back short of its ask
      // is the end of the result. The row cap can shrink an ask below the page
      // size, so the ask and not the page size is what a short page is short of.
      lastAsk: 0,
      // The SQL condition the table and the map are filtered by. `where` is what
      // the last run applied.
      where: '',
      // The query the chips build: its conditions, its order and its row cap.
      // `where` and `orderBy` are what the last read compiled it to.
      query: createQueryState(),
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
      // The first read of this table has had its chance to name a geometry
      // column the collection does not declare. Once is enough: a reader who
      // then clears every chip must not get the map view back.
      triedReadExtent: false,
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
      return filterableColumns(this.shownFields);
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
    // The chips edit the conditions of the query state, and every change
    // re-reads the table. There is no Run button, so this setter is the whole
    // of what applying a filter means.
    conditions: {
      get() {
        return this.query.conditions;
      },
      set(conditions) {
        this.applyConditions(conditions);
      }
    },
    // The column a drawn area and the map view filter. See QueryChipsMixin.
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
    // The reader can draw an area to filter by: there is a map to draw on and
    // a geometry column to compare against.
    canDrawArea() {
      return Boolean(this.mapApi && this.geometryColumn);
    },
    // The rows on screen answer the read before this one. Every read of a
    // table replaces all of its rows, so while one runs the rows below are the
    // last read's. See ParquetTable.countText.
    rowsStale() {
      return Boolean(this.loading && this.tableData);
    },
    // Whether a map-view chip is still owed to this table. A geometry column
    // is known, there is a map to read a view from, and the reader has no
    // chips of their own.
    //
    // Two tables arrive here. One declares no geometry column, so the default
    // query could not name one and the first read did. The other declares one,
    // but the map was still building itself when the default query asked it
    // where it was looking. Both are owed the chip they could not have.
    canAdoptExtent() {
      return !this.triedReadExtent
        && Boolean(this.mapApi)
        && Boolean(this.geometryColumn)
        && Boolean(this.tableData)
        && this.query.conditions.length === 0;
    },
    // The geometry column the collection names. This is the only statement of
    // one the preview has before its first read, because the snapshot schemas
    // load beside the rows rather than before them. See `adoptReadExtent` for
    // the collection that names none.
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
    // rows loaded have reached it. That test keeps the scroll from asking for a
    // page past the end.
    moreRowsRemain() {
      const data = this.tableData;
      if (!data || this.lastPage < this.lastAsk) {return false;}
      return !data.totalKnown || data.loadedRows < data.totalRows;
    },
    // The preview holds every row the `maxTableRows` cap allows, and the result
    // holds more. The scroll stops here, however many rows the filter matches.
    atRowCap() {
      return this.moreRowsRemain && (this.tableData?.loadedRows ?? 0) >= MAX_ROWS;
    },
    // Says what the cap stopped, where the footer counts the rows. Without it
    // the rows on screen read as the whole result.
    rowCapNote() {
      if (!this.atRowCap) {return null;}
      return this.$t('iceberg.rowCap', { count: MAX_ROWS.toLocaleString(this.$i18n.locale) });
    },
    // Another page follows: rows remain and the cap allows them.
    hasMore() {
      return this.moreRowsRemain && !this.atRowCap;
    },
    // A sort is in effect over the whole table. The map reads the same table
    // without one, so the two views hold the rows in different orders.
    sorted() {
      return Boolean(this.orderBy);
    },
    // The rows loaded, against the table size when the summary gives it.
    rowInfo() {
      if (!this.tableData) {return null;}
      const { loadedRows, totalRows, totalKnown } = this.tableData;
      const format = n => n.toLocaleString(this.$i18n.locale);
      const count = n => this.$t('parquet.rowCount', { count: format(n) }, n);
      if (loadedRows === 0) {return count(totalRows);}
      // Without a total from the snapshot summary, the rows loaded are all the
      // preview can say about the table's size.
      if (!totalKnown) {
        return this.moreRowsRemain
          ? this.$t('iceberg.rowRange', { from: format(1), to: format(loadedRows) })
          : count(loadedRows);
      }
      // The whole table is loaded, so the range says nothing the count does not.
      // A read that stopped short of the total keeps the range, whether it
      // stopped because the reader has not scrolled further or because a filter
      // matched fewer rows than the summary counts.
      if (loadedRows >= totalRows) {return count(totalRows);}
      return this.$t('parquet.pageRows', {
        from: format(1), to: format(loadedRows), total: format(totalRows),
      }, totalRows);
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
          this.orderBy = '';
          this.matchCount = null;
          this.matchExact = false;
          this.triedReadExtent = false;
          this.countAbort?.abort();
          this.counting = false;
          this.validationError = null;
          this.snapshotId = '';
          this.droppedNote = null;
          this.columnInfo = [];
          // The preview answers before the reader asks: the default query is
          // the map view, when the page has a map and the collection names a
          // geometry column to compare against. `appliedList` records it, so a
          // snapshot that lacks that geometry column drops the chip and says
          // so, rather than leave the read carrying a condition the bar no
          // longer shows.
          this.query = { ...createQueryState(), conditions: this.defaultConditions() };
          this.where = conditionsToSql(this.query.conditions);
          this.appliedList = completeConditions(this.query.conditions);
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
      this.emitRowsChange(icebergMetadataUrl(this.selectedAsset), this.where, this.snapshotId);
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

    async loadData() {
      if (!this.selectedAsset) {return;}

      const loadId = ++this.loadId;
      this.loadAbort?.abort();
      const abort = new AbortController();
      this.loadAbort = abort;
      this.loading = true;
      this.fetching = false;
      this.error = null;
      // A failed scroll put its message in the chip bar. This read replaces the
      // rows it failed to extend, so the message goes with them.
      this.validationError = null;
      // The rows of the last read stay on screen under the spinner. The
      // map-view chip re-reads the table on every camera move, and a reader
      // who loses their place on every pan cannot read a table at all. The
      // footer stops counting them against this read. See `rowsStale`.
      this.lastPage = 0;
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
        // The read named a geometry column the collection does not declare, so
        // the map view can filter this table after all. The read it starts is
        // the one the reader sees.
        if (this.adoptReadExtent()) {return;}
        // The map draws the geometries of the rows the table now shows.
        this.mapCleared = false;
        // `url` names the table, so the map draws the one the preview shows.
        this.$emit('page-change', { offset: data.offset, where, snapshotId, url });
        this.emitRowsChange(url, where, snapshotId);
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
        }
      }
    },
    // The default query of a freshly opened preview: the map view, when the
    // page has a map that knows where it is looking and the collection names a
    // geometry column. Without either there is no extent chip and the default
    // query reads the first page unconditioned.
    defaultConditions() {
      const column = this.declaredGeometryColumn;
      const bbox = column ? this.mapApi?.getBounds?.() : null;
      return bbox ? [createExtentCondition(column, bbox)] : [];
    },

    // Most collections declare no geometry column, so the preview opens with no
    // map-view chip and the reader cannot filter by the view at all. The first
    // read names the column it drew the boxes from, which is that statement
    // arriving late. Put it in the chip bar and read again, as a declared
    // column does before the first read. Returns whether a read started.
    adoptReadExtent() {
      if (!this.canAdoptExtent) {return false;}
      // The map may still be building itself, and then it knows no view to
      // take. The latch stays open for the page to try again with the first
      // view the map settles on. See `canAdoptExtent` and `adoptExtent`.
      const bbox = this.mapApi?.getBounds?.();
      return bbox ? this.adoptExtent(bbox) : false;
    },

    // Put this view in a map-view chip of its own and read the table again.
    //
    // Once per table: the latch closes here and not before, so a read that
    // lands before the map has a view leaves the chance open. An empty chip
    // bar after that is the reader clearing it, and their bar is theirs.
    adoptExtent(bbox) {
      if (!this.canAdoptExtent || !bbox) {return false;}
      this.triedReadExtent = true;
      // Not through `applyConditions`: this is the preview's own doing, so it
      // must not switch "Show on map" on for the reader.
      this.query = { ...this.query, conditions: [createExtentCondition(this.geometryColumn, bbox)] };
      this.where = conditionsToSql(this.query.conditions);
      this.appliedList = completeConditions(this.query.conditions);
      this.loadData();
      return true;
    },

    // Read the table again with the query as it now stands, at the snapshot the
    // table shows. The map shows the same rows. A read always starts at the
    // first page: a filter or an order makes a page number mean something else.
    runQuery() {
      const problem = validateConditions(this.query.conditions);
      if (problem) {
        this.validationError = this.$t(`query.errors.${problem.reason}`, { row: problem.index + 1 });
        return;
      }
      this.validationError = null;
      this.droppedNote = null;
      this.startMapQuery();
      this.where = conditionsToSql(this.query.conditions);
      this.orderBy = orderByToSql(this.query.sort);
      this.appliedList = completeConditions(this.query.conditions);
      this.loadData();
    },

    // A header click puts a new order in the query state. Unlike the GeoParquet
    // preview, the order goes into the SQL, so it covers the whole table and
    // the pages stay in one order.
    setSort(sort) {
      this.query = { ...this.query, sort };
      this.runQuery();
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
    // A snapshot can lack a column of the filter, because a table can drop or
    // rename a column. A read with that filter fails, so the conditions on
    // missing columns go before the read. The rest of the filter stays.
    keepConditionsFor(snapshot) {
      if (!snapshot?.fields) {return;}
      const names = new Set(snapshot.fields.map(field => field.name));
      const fits = condition => !condition.column || names.has(condition.column);
      // Set on the state and not through the `conditions` setter: this runs
      // just before a read of the new snapshot, which the setter would make a
      // second read of.
      this.query = { ...this.query, conditions: this.query.conditions.filter(fits) };
      const kept = this.appliedList.filter(fits);
      const dropped = this.appliedList.length - kept.length;
      if (dropped === 0) {return;}
      this.appliedList = kept;
      this.where = conditionsToSql(kept);
      this.droppedNote = this.$t('iceberg.query.dropped', { count: dropped }, dropped);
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
    // The table has scrolled to the end of the rows it holds, so the next page
    // is appended to them. A page is one query with an OFFSET, and the ORDER BY
    // is in the SQL, so the pages of one read stay in one order and a page
    // needs none of the pages before it.
    //
    // `loadId` is the generation: a read of another snapshot, filter or table
    // bumps it, and the page in flight for the old one then lands nowhere.
    async fetchMore() {
      if (this.loading || this.fetching || !this.hasMore || !this.selectedAsset) {return;}
      const loadId = this.loadId;
      const data = this.tableData;
      const offset = data.loadedRows;
      const where = this.where;
      const snapshotId = this.snapshotId;
      this.fetching = true;
      // The signal this page carries. A read that replaces this result swaps
      // the controller, so the catch must test the one the page was given.
      const signal = this.loadAbort?.signal;
      // The cap is on the rows the preview holds, so the last page reads only
      // the room that is left under it.
      const ask = Math.min(this.query.limit, MAX_ROWS - offset);
      try {
        const url = icebergMetadataUrl(this.selectedAsset);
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
          // The summary's total stands; without one, the rows seen are all the
          // table can say about its size.
          totalRows: data.totalKnown ? data.totalRows : data.loadedRows + page.loadedRows,
        };
        this.emitRowsChange(url, where, snapshotId);
      } catch (err) {
        if (loadId !== this.loadId || isAbort(err, signal)) {return;}
        console.warn('IcebergViewer: failed to read more rows', err);
        // The rows on screen stand; the scroll stops, because the next offset
        // is no longer something to trust. The message goes to the chip bar
        // rather than to `error`, which swaps the table out for a Retry box:
        // the reader was reading those rows when the next page failed.
        this.lastPage = 0;
        this.validationError = this.$t('iceberg.loadFailed', { message: err.message });
      } finally {
        if (loadId === this.loadId) {this.fetching = false;}
      }
    },

    // The loaded result set has changed: a first page landed, or a scroll
    // appended one. The map draws these rows when the reader asks it to, so it
    // needs to hear about every change to them and not only about a new query.
    emitRowsChange(url, where, snapshotId) {
      const data = this.tableData;
      if (!data) {return;}
      this.$emit('rows-change', {
        url,
        where,
        snapshotId,
        columns: data.columns,
        rows: data.rows,
        bboxes: data.bboxes ?? null,
        loadedRows: data.loadedRows,
        totalRows: this.displayRows,
        totalExact: this.matchExact,
        done: !this.hasMore,
        // The map moved and these are the rows for where it is now, so drawing
        // them must not move it again.
        viewOnly: this.viewOnlyChange,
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
    // QueryChipsMixin. The map reads this table itself, in manifest order and
    // with no ORDER BY, so under a sort the table's third row is not the map's
    // third feature. There is no honest linkage then, and a wrong row marked on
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
  gap: 0.5rem;
  padding: 0.5rem 0.75rem;

  .iceberg-toolbar-label {
    margin: 0;
    font-size: 0.85rem;
    color: $secondary;
  }

  .iceberg-snapshot-select {
    flex: 0 1 28rem;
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
