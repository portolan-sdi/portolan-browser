<template>
  <section v-if="icebergAssets.length > 0" class="iceberg-viewer mb-4">
    <div class="iceberg-header" @click="open = !open">
      <span class="iceberg-header-left">
        <BIconChevronDown v-if="open" />
        <BIconChevronRight v-else />
        <span class="iceberg-title">{{ previewTitle }}</span>
        <b-badge variant="primary" class="iceberg-badge">{{ selectedAssetTitle }}</b-badge>
      </span>
      <span class="iceberg-header-right">
        <select
          v-if="icebergAssets.length > 1"
          v-model="selectedAssetKey"
          class="form-select form-select-sm iceberg-asset-select"
          @click.stop
        >
          <option v-for="asset in icebergAssets" :key="asset.getKey()" :value="asset.getKey()">
            {{ asset.title || asset.getKey() }}
          </option>
        </select>
        <span v-if="rowInfo" class="iceberg-meta-info">{{ rowInfo }}</span>
      </span>
    </div>
    <b-collapse v-model="open">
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
            <button
              type="button"
              class="btn btn-sm iceberg-query-toggle"
              :class="queryOpen ? 'btn-primary' : 'btn-outline-primary'"
              :aria-expanded="queryOpen ? 'true' : 'false'"
              aria-controls="iceberg-query-panel"
              :title="$t('query.toggle')"
              @click="queryOpen = !queryOpen"
            >
              <BIconSearch />
              <span class="ms-1">{{ $t('query.button') }}</span>
              <b-badge v-if="appliedCount > 0" variant="light" class="ms-1 iceberg-query-count">{{ appliedCount }}</b-badge>
            </button>
            <ShowOnMapToggle :modelValue="showOnMap" :showingQuery="showingQuery" :assets="assets" @update:model-value="$emit('update:showOnMap', $event)" />
          </div>
          <p v-if="droppedNote" class="iceberg-dropped-note text-muted" role="status" aria-live="polite">{{ droppedNote }}</p>
          <p v-if="sridNote" class="iceberg-dropped-note text-muted">{{ sridNote }}</p>
          <div v-if="queryOpen" id="iceberg-query-panel" class="iceberg-query">
            <QueryBuilder
              v-model="conditions"
              :columns="queryColumns"
              :disabled="loading"
              :canClear="Boolean(where || conditions.length > 0)"
              :error="queryError || validationError"
              :help="$t('query.limitHelp', { limit: pageSize.toLocaleString($i18n.locale) })"
              @run="runQuery"
              @clear="clearQuery"
            />
          </div>
          <div v-if="loading" class="iceberg-loading">
            <div class="spinner-border spinner-border-sm text-primary" role="status">
              <span class="visually-hidden">{{ $t('loading') }}</span>
            </div>
            <span class="ms-2">{{ where ? $t('query.running') : $t('iceberg.loadingRows') }}</span>
          </div>
          <div v-else-if="error && !queryError" class="iceberg-error alert alert-warning m-2">
            <p class="mb-1">{{ error }}</p>
            <button class="btn btn-sm btn-outline-primary" @click="loadData">{{ $t('parquet.retry') }}</button>
          </div>
          <template v-else-if="tableData">
            <ParquetTable
              :columns="tableData.columns"
              :rows="tableData.rows"
              :totalRows="tableData.loadedRows"
              :loadedRows="tableData.loadedRows"
              :geometryColumn="tableData.geometryColumn"
              @zoom-to-feature="onZoomToFeature"
              @select-row="onSelectRow"
            />
          </template>
          <div v-if="offset > 0 || hasNext" class="iceberg-pager">
            <button
              type="button" class="btn btn-sm btn-outline-primary iceberg-previous"
              :disabled="loading || offset === 0"
              @click="previousPage"
            >
              {{ $t('iceberg.pager.previous', { count: pageSize.toLocaleString($i18n.locale) }) }}
            </button>
            <span class="iceberg-pager-info" role="status" aria-live="polite">{{ rowInfo }}</span>
            <button
              type="button" class="btn btn-sm btn-outline-primary iceberg-next"
              :disabled="loading || !hasNext"
              @click="nextPage"
            >
              {{ $t('iceberg.pager.next', { count: pageSize.toLocaleString($i18n.locale) }) }}
            </button>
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
import BIconChevronRight from '~icons/bi/chevron-right';
import BIconSearch from '~icons/bi/search';
import { loadIcebergRows, loadIcebergSnapshots } from '../utils/iceberg';
import {
  icebergField, icebergMetadataUrl, isLoadableIcebergAsset, MAX_ICEBERG_PREVIEW_ROWS,
} from '../utils/icebergShared';
import { isParquetAsset } from '../utils/parquetShared';
import {
  completeConditions, conditionsToSql, filterableColumns, sridGeometryColumns, validateConditions,
} from '../utils/queryBuilder';
import QueryBuilder from './QueryBuilder.vue';
import ShowOnMapToggle from './ShowOnMapToggle.vue';
import CopyButton from './CopyButton.vue';

// The tabs are named by id. The model of a tab group is the id of the tab that
// shows, and a number matches no tab.
const TAB_DATA = 'iceberg-tab-data';
const TAB_SNAPSHOTS = 'iceberg-tab-snapshots';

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
    BIconChevronRight,
    BIconSearch,
    QueryBuilder,
    ShowOnMapToggle,
    CopyButton,
    ParquetTable: defineAsyncComponent(() => import('./ParquetTable.vue')),
  },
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
    }
  },
  emits: ['zoom-to-bbox', 'highlight-bbox', 'page-change', 'query-start', 'query-failed', 'update:showOnMap'],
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
      // Rows before the page the table shows. Page one starts at 0.
      offset: 0,
      // The SQL condition the table and the map are filtered by. `where` is what
      // the last run applied.
      where: '',
      // The conditions the reader has built, which `where` is made from on a run.
      conditions: [],
      validationError: null,
      // The snapshot the table and the map are read at. Empty means the default,
      // which is the snapshot the collection names, or else the table's current
      // one. The drop-down above the table sets it and loads the table at once.
      snapshotId: '',
      // The query builder above the table shows.
      queryOpen: false,
      // The conditions of the filter on the table, as the last run applied them.
      appliedList: [],
      // Says that a change of snapshot removed conditions on missing columns.
      droppedNote: null,
      // The columns of the table and their types, for the query builder. They outlive
      // a failed query, which leaves no rows to read them from.
      columnInfo: [],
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
    selectedAssetTitle() {
      if (!this.selectedAsset) {return '';}
      return this.selectedAsset.title || this.selectedAsset.getKey();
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
    // A failed filter shows its message in the open query builder, next to the
    // conditions. Any other failure shows above the table with a Retry button.
    queryError() {
      return this.where && this.queryOpen ? this.error : null;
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
    // The conditions of the filter on the table, for the badge on the button.
    appliedCount() {
      return this.where ? this.appliedList.length : 0;
    },
    // Rows per page. The map draws the geometries of the page on screen.
    pageSize() {
      return MAX_ICEBERG_PREVIEW_ROWS;
    },
    // Another page follows. A full page is the sign of that, unless the snapshot
    // summary gives the table size and the rows seen have reached it.
    hasNext() {
      const data = this.tableData;
      if (!data || data.loadedRows < this.pageSize) {return false;}
      return !data.totalKnown || data.offset + data.loadedRows < data.totalRows;
    },
    // The rows on the page, against the table size when the summary gives it.
    rowInfo() {
      if (!this.tableData) {return null;}
      const { offset, loadedRows, totalRows, totalKnown } = this.tableData;
      const format = n => n.toLocaleString(this.$i18n.locale);
      if (loadedRows === 0 || (offset === 0 && !this.hasNext)) {
        return this.$t('parquet.rowCount', { count: format(totalRows) }, totalRows);
      }
      const range = { from: format(offset + 1), to: format(offset + loadedRows) };
      if (!totalKnown) {return this.$t('iceberg.rowRange', range);}
      return this.$t('parquet.pageRows', { ...range, total: format(totalRows) }, totalRows);
    }
  },
  watch: {
    selectedAsset: {
      immediate: true,
      handler() {
        if (this.selectedAsset) {
          // Another table starts on its first page, with no filter. Its columns
          // are not the columns of the one before.
          this.offset = 0;
          this.where = '';
          this.conditions = [];
          this.validationError = null;
          this.snapshotId = '';
          this.appliedList = [];
          this.droppedNote = null;
          this.columnInfo = [];
          this.loadData();
          this.loadSnapshots();
        }
      }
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
  },
  methods: {
    async loadData() {
      if (!this.selectedAsset) {return;}

      const loadId = ++this.loadId;
      this.loadAbort?.abort();
      const abort = new AbortController();
      this.loadAbort = abort;
      this.loading = true;
      this.error = null;
      this.tableData = null;
      // The filter and snapshot this load runs. A later run may change them before it ends.
      const where = this.where;
      const snapshotId = this.snapshotId;

      try {
        const url = icebergMetadataUrl(this.selectedAsset);
        const data = await loadIcebergRows(url, {
          signal: abort.signal,
          geometryColumn: icebergField(this.selectedAsset, 'table:primary_geometry'),
          snapshotId: snapshotId || icebergField(this.selectedAsset, 'iceberg:current_snapshot_id'),
          offset: this.offset,
          where,
        });
        if (loadId !== this.loadId) {return;}
        this.tableData = data;
        this.columnInfo = data.fields;
        // The map draws the geometries of the rows the table now shows.
        this.mapCleared = false;
        // `url` names the table, so the map draws the one the preview shows.
        this.$emit('page-change', { offset: data.offset, where, snapshotId, url });
      } catch (err) {
        // A superseded or unmounted load is not a failure the reader should see.
        if (loadId !== this.loadId || abort.signal.aborted) {return;}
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
    // Apply the conditions to the table below the builder, at the snapshot the
    // table shows. The map shows the same rows. No conditions means no filter.
    runQuery() {
      if (this.loading) {return;}
      const problem = validateConditions(this.conditions);
      if (problem) {
        this.validationError = this.$t(`query.errors.${problem.reason}`, { row: problem.index + 1 });
        return;
      }
      this.validationError = null;
      this.droppedNote = null;
      this.startMapQuery();
      this.where = conditionsToSql(this.conditions);
      this.appliedList = this.where ? completeConditions(this.conditions) : [];
      this.offset = 0;
      this.loadData();
    },
    // Take the old rows off the map while the new ones load.
    startMapQuery() {
      this.mapCleared = true;
      this.$emit('query-start');
    },
    // Remove the filter. The snapshot stays, because the drop-down shows it.
    clearQuery() {
      this.conditions = [];
      this.validationError = null;
      this.droppedNote = null;
      if (!this.where) {return;}
      this.startMapQuery();
      this.where = '';
      this.appliedList = [];
      this.offset = 0;
      this.loadData();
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
      this.offset = 0;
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
      this.conditions = this.conditions.filter(fits);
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
    // A page is one query with an OFFSET, so any page loads without the pages
    // before it. The rows keep one order for one metadata file.
    nextPage() {
      if (!this.hasNext || this.loading) {return;}
      this.offset += this.pageSize;
      this.loadData();
    },
    previousPage() {
      if (this.offset === 0 || this.loading) {return;}
      this.offset = Math.max(0, this.offset - this.pageSize);
      this.loadData();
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
        if (loadId !== this.snapshotsLoadId || abort.signal.aborted) {return;}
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

.iceberg-viewer {
  border-radius: $border-radius;
}

.iceberg-header {
  @include section-header(".iceberg-title");
  gap: 0.5rem;
}

.iceberg-header-left {
  display: flex;
  align-items: center;
  gap: 0.5rem;

  svg {
    color: $secondary;
    flex-shrink: 0;
  }
}

.iceberg-badge {
  font-size: 0.75rem;
  font-weight: 500;
}

.iceberg-header-right {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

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

.iceberg-query {
  margin: 0 0.75rem 0.5rem;
  padding: 0.75rem;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: $border-radius;
}

.iceberg-snapshot-actions {
  white-space: nowrap;
}

.iceberg-dropped-note {
  margin: 0;
  padding: 0 0.75rem 0.5rem;
  font-size: 0.8rem;
}

.iceberg-pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  flex-wrap: wrap;
  padding: 0.5rem;
}

.iceberg-pager-info {
  font-size: 0.8rem;
  color: $secondary;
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
