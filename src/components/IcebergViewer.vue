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
          <p v-if="where || snapshotId" class="iceberg-filter">
            <span>
              <span v-if="snapshotId" class="iceberg-filter-snapshot">
                {{ $t('iceberg.query.snapshot') }} <code>{{ snapshotId }}</code>
              </span>
              <span v-if="where" class="iceberg-filter-where">
                {{ $t('iceberg.query.filteredBy') }} <code>{{ where }}</code>
              </span>
            </span>
            <button type="button" class="btn btn-sm btn-outline-secondary iceberg-filter-clear" @click="clearQuery">
              {{ $t('iceberg.query.clear') }}
            </button>
          </p>
          <p v-if="hasTiles && (where || snapshotId)" class="iceberg-tiles-note text-muted">
            {{ $t('query.overridesTiles') }}
          </p>
          <div v-if="loading" class="iceberg-loading">
            <div class="spinner-border spinner-border-sm text-primary" role="status">
              <span class="visually-hidden">{{ $t('loading') }}</span>
            </div>
            <span class="ms-2">{{ $t('parquet.loadingMetadata') }}</span>
          </div>
          <div v-else-if="error" class="iceberg-error alert alert-warning m-2">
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
                    <th>{{ $t('iceberg.snapshots.committed') }}</th>
                    <th>{{ $t('iceberg.snapshots.snapshot') }}</th>
                    <th>{{ $t('iceberg.snapshots.operation') }}</th>
                    <th class="text-end">{{ $t('iceberg.snapshots.rows') }}</th>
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
                        @click="queryAtSnapshot(snapshot)"
                      >
                        {{ $t('iceberg.snapshots.query') }}
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-else class="text-muted m-2">{{ $t('iceberg.snapshots.none') }}</p>
          </template>
        </b-tab>
        <b-tab :id="TAB_QUERY" :title="$t('iceberg.tabs.query')">
          <div class="iceberg-query">
            <div class="iceberg-query-snapshot">
              <label class="form-label" for="iceberg-query-snapshot">{{ $t('iceberg.query.snapshot') }}</label>
              <div class="iceberg-query-snapshot-row">
                <select
                  id="iceberg-query-snapshot"
                  v-model="querySnapshot"
                  class="form-select form-select-sm iceberg-snapshot-select"
                  :disabled="!snapshots || snapshots.length === 0"
                >
                  <option v-for="snapshot in snapshots || []" :key="snapshot.id" :value="snapshot.id">
                    {{ snapshotLabel(snapshot) }}
                  </option>
                </select>
                <button
                  type="button" class="btn btn-sm btn-outline-primary iceberg-sample-toggle"
                  :aria-expanded="sample.open ? 'true' : 'false'"
                  :title="$t('iceberg.sample.hint', { count: SAMPLE_ROWS })"
                  @click="toggleSample"
                >
                  {{ sample.open ? $t('iceberg.sample.hide') : $t('iceberg.sample.show') }}
                </button>
              </div>
            </div>
            <div v-if="sample.open" class="iceberg-sample">
              <div v-if="sample.loading" class="iceberg-loading">
                <div class="spinner-border spinner-border-sm text-primary" role="status">
                  <span class="visually-hidden">{{ $t('loading') }}</span>
                </div>
              </div>
              <div v-else-if="sample.error" class="iceberg-sample-error alert alert-warning mb-2">
                <p class="mb-1">{{ sample.error }}</p>
                <button class="btn btn-sm btn-outline-primary" @click="loadSample">{{ $t('parquet.retry') }}</button>
              </div>
              <template v-else-if="sample.data">
                <p class="iceberg-sample-caption">
                  {{ $t('iceberg.sample.caption', { count: sample.data.rows.length, snapshot: sample.snapshotId }, sample.data.rows.length) }}
                </p>
                <div v-if="sample.data.rows.length > 0" class="table-responsive">
                  <table class="table table-sm table-striped iceberg-sample-table">
                    <thead>
                      <tr>
                        <th v-for="column in sample.data.columns" :key="column">
                          <span class="iceberg-sample-name">{{ column }}</span>
                          <span v-if="sampleTypes[column]" class="iceberg-sample-type">{{ sampleTypes[column] }}</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="(row, index) in sample.data.rows" :key="index">
                        <td v-for="(value, column) in row" :key="column">{{ formatSampleValue(value) }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </template>
            </div>
            <QueryBuilder
              v-model="conditions"
              :columns="queryColumns"
              :disabled="loading"
              :canClear="Boolean(where || conditions.length > 0 || snapshotId || snapshotChanged)"
              :error="queryError || validationError"
              @run="runQuery"
              @clear="clearQuery"
            />
            <p class="iceberg-query-limit">{{ $t('iceberg.query.limit', { limit: pageSize }) }}</p>
          </div>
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
import { loadIcebergRows, loadIcebergSnapshots } from '../utils/iceberg';
import {
  icebergField, icebergMetadataUrl, isLoadableIcebergAsset, MAX_ICEBERG_PREVIEW_ROWS,
} from '../utils/icebergShared';
import { isParquetAsset } from '../utils/parquetShared';
import { hasTileAsset } from '../utils/mapAssets';
import {
  conditionsToSql, filterableColumns, validateConditions,
} from '../utils/queryBuilder';
import QueryBuilder from './QueryBuilder.vue';
import CopyButton from './CopyButton.vue';

// The tabs are named by id. The model of a tab group is the id of the tab that
// shows, and a number matches no tab.
const TAB_DATA = 'iceberg-tab-data';
const TAB_SNAPSHOTS = 'iceberg-tab-snapshots';
const TAB_QUERY = 'iceberg-tab-query';

// Rows in the sample on the Query tab. A few rows show the shape of the values,
// so the reader can write a condition without a change to the Data tab.
const SAMPLE_ROWS = 5;

const emptySample = () => ({ open: false, loading: false, error: null, data: null, snapshotId: '' });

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
    QueryBuilder,
    CopyButton,
    ParquetTable: defineAsyncComponent(() => import('./ParquetTable.vue')),
  },
  props: {
    assets: {
      type: Array,
      required: true
    }
  },
  emits: ['zoom-to-bbox', 'highlight-bbox', 'page-change', 'snapshots-change', 'query-start', 'query-failed'],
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
      // one. `querySnapshot` is the drop-down's choice before a run applies it.
      snapshotId: '',
      querySnapshot: '',
      // The columns of the table and their types, for the Query tab. They outlive
      // a failed query, which leaves no rows to read them from.
      columnInfo: [],
      activeTab: TAB_DATA,
      // The snapshots come from the metadata file alone, so they load apart
      // from the rows and a slow or failed row read does not hold them back.
      snapshots: null,
      snapshotsLoading: false,
      snapshotsError: null,
      // The sample rows on the Query tab, for the snapshot in the drop-down.
      sample: emptySample(),
      sampleLoadId: 0,
      sampleAbort: null,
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
    // The map draws the table from a tile asset when one is linked. Without
    // one, it draws the first rows of the table and the viewer says so.
    hasTiles() {
      return hasTileAsset(this.assets);
    },
    // The columns the builder offers. They come from the schema of the snapshot
    // the reader picked, because a table can change its columns between
    // snapshots and the STAC metadata lists one schema only. Until the
    // snapshots load, the columns of the rows already read stand in.
    queryColumns() {
      const snapshot = this.snapshots?.find(s => s.id === (this.querySnapshot || this.defaultSnapshotId));
      return filterableColumns(snapshot?.fields ?? this.columnInfo);
    },
    // What the snapshot picker on the map shows: the snapshots, newest first,
    // and the one the table is read at now. Null until the snapshots load.
    snapshotChoices() {
      if (!this.snapshots) {return null;}
      return {
        snapshots: this.snapshots.map(snapshot => ({ id: snapshot.id, label: this.snapshotLabel(snapshot) })),
        defaultId: this.defaultSnapshotId || '',
        hasTiles: this.hasTiles,
        queryActive: Boolean(this.snapshotId || this.where),
      };
    },
    // A failed query shows its message where the reader edits the query. The
    // Data tab shows the same message beside its Retry button.
    queryError() {
      return this.where || this.snapshotId ? this.error : null;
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
    // The drop-down shows a snapshot other than the one the table holds now.
    snapshotChanged() {
      return Boolean(this.querySnapshot) && this.querySnapshot !== (this.snapshotId || this.defaultSnapshotId);
    },
    // The type of each column of the sample, by name, for its header.
    sampleTypes() {
      return Object.fromEntries((this.sample.data?.fields ?? []).map(field => [field.name, field.type]));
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
    snapshotChoices: {
      immediate: true,
      handler(choices) {
        this.$emit('snapshots-change', choices);
      }
    },
    // An open sample follows the drop-down, so it always shows the snapshot
    // that a run would read.
    querySnapshot() {
      if (this.sample.open) {this.loadSample();}
    },
    // The drop-down starts on the default snapshot once the snapshots are known.
    defaultSnapshotId(id) {
      if (id && !this.snapshots.some(snapshot => snapshot.id === this.querySnapshot)) {
        this.querySnapshot = id;
      }
    },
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
          this.querySnapshot = '';
          this.columnInfo = [];
          this.sampleAbort?.abort();
          this.sampleLoadId++;
          this.sample = emptySample();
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
    this.TAB_QUERY = TAB_QUERY;
    this.SAMPLE_ROWS = SAMPLE_ROWS;
  },
  beforeUnmount() {
    this.loadAbort?.abort();
    this.snapshotsAbort?.abort();
    this.sampleAbort?.abort();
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
    // Apply the typed condition. The results go to the Data tab, where the table
    // and the map show them. An empty condition is the same as no filter.
    runQuery() {
      if (this.loading) {return;}
      const problem = validateConditions(this.conditions);
      if (problem) {
        this.validationError = this.$t(`query.errors.${problem.reason}`, { row: problem.index + 1 });
        return;
      }
      this.validationError = null;
      this.startMapQuery();
      this.where = conditionsToSql(this.conditions);
      // The default snapshot is stored as empty, so the loader picks it the way it always did.
      this.snapshotId = this.querySnapshot && this.querySnapshot !== this.defaultSnapshotId ? this.querySnapshot : '';
      this.offset = 0;
      this.activeTab = TAB_DATA;
      this.loadData();
    },
    // Take the old rows off the map while the new ones load.
    startMapQuery() {
      this.mapCleared = true;
      this.$emit('query-start');
    },
    clearQuery() {
      this.conditions = [];
      this.validationError = null;
      this.querySnapshot = this.defaultSnapshotId ?? '';
      if (!this.where && !this.snapshotId) {return;}
      this.startMapQuery();
      this.where = '';
      this.snapshotId = '';
      this.offset = 0;
      this.loadData();
    },
    // Read the table at another snapshot, from the map's snapshot picker. The
    // filter stays. The default snapshot is stored as empty, as a run does.
    // With `force`, the default snapshot is stored too. The map then draws the
    // table in place of its tiles, because a stored snapshot is a query.
    selectSnapshot(id, { force = false } = {}) {
      if (!this.snapshots?.some(snapshot => snapshot.id === id)) {return;}
      this.querySnapshot = id;
      this.snapshotId = force || id !== this.defaultSnapshotId ? id : '';
      this.offset = 0;
      this.startMapQuery();
      this.loadData();
    },
    // The Query button of a snapshot: open the Query tab with that snapshot
    // chosen in the drop-down. The reader adds a condition if they want one and
    // runs it, so nothing is read until then.
    queryAtSnapshot(snapshot) {
      this.querySnapshot = snapshot.id;
      this.activeTab = TAB_QUERY;
    },
    // Show or hide the sample rows on the Query tab.
    toggleSample() {
      if (this.sample.open) {
        this.sampleAbort?.abort();
        this.sampleLoadId++;
        this.sample = emptySample();
        return;
      }
      this.sample.open = true;
      this.loadSample();
    },
    // Read the first rows of the snapshot in the drop-down, with no filter. The
    // read is apart from the Data tab, so the table and the map do not change.
    async loadSample() {
      if (!this.selectedAsset) {return;}
      const loadId = ++this.sampleLoadId;
      this.sampleAbort?.abort();
      const abort = new AbortController();
      this.sampleAbort = abort;
      const snapshotId = this.querySnapshot || this.defaultSnapshotId
        || icebergField(this.selectedAsset, 'iceberg:current_snapshot_id') || '';
      this.sample = { open: true, loading: true, error: null, data: null, snapshotId: snapshotId ? String(snapshotId) : '' };
      try {
        const data = await loadIcebergRows(icebergMetadataUrl(this.selectedAsset), {
          signal: abort.signal,
          geometryColumn: icebergField(this.selectedAsset, 'table:primary_geometry'),
          snapshotId: snapshotId || undefined,
          maxRows: SAMPLE_ROWS,
        });
        if (loadId !== this.sampleLoadId) {return;}
        this.sample.data = data;
      } catch (err) {
        if (loadId !== this.sampleLoadId || abort.signal.aborted) {return;}
        console.error('IcebergViewer: failed to load the sample', err);
        this.sample.error = this.$t('iceberg.loadFailed', { message: err.message });
      } finally {
        if (loadId === this.sampleLoadId && !abort.signal.aborted) {
          this.sample.loading = false;
        }
      }
    },
    // A cell of the sample as text. A nested value shows as JSON, so the reader
    // sees its fields.
    formatSampleValue(value) {
      if (value == null) {return '';}
      if (value instanceof Uint8Array || value instanceof ArrayBuffer) {return '[binary]';}
      if (typeof value === 'bigint') {return value.toString();}
      if (typeof value === 'object') {
        try {
          return JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
        } catch {
          return String(value);
        }
      }
      return String(value);
    },
    // The tooltip of the copy button of a snapshot. It says when the link is the
    // current metadata file, because then the tool must name the snapshot id.
    metadataCopyTitle(snapshot) {
      return snapshot.metadataExact
        ? this.$t('iceberg.snapshots.copyMetadataExact')
        : this.$t('iceberg.snapshots.copyMetadataCurrent', { id: snapshot.id });
    },
    // One option of the drop-down: when it was committed, its id, and which
    // snapshot it is for the table and for the collection.
    snapshotLabel(snapshot) {
      const tags = [];
      if (snapshot.current) {tags.push(this.$t('iceberg.snapshots.tableCurrent'));}
      if (snapshot.id === this.pinnedSnapshotId) {tags.push(this.$t('iceberg.snapshots.collection'));}
      const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : '';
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
        this.$emit('highlight-bbox', { bbox, crs: this.tableData.crs, crsDefinition: null });
      }
    },
    onZoomToFeature({ origIndex }) {
      const bbox = this.bboxFor(origIndex);
      if (!bbox) {return;}
      this.$emit('zoom-to-bbox', { bbox, crs: this.tableData.crs, crsDefinition: null });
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

.iceberg-filter {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin: 0;
  padding: 0.5rem 0.75rem;
  font-size: 0.85rem;
}

.iceberg-query {
  padding: 0.75rem;

  .iceberg-query-snapshot {
    margin-bottom: 0.75rem;

    .form-label {
      margin-bottom: 0.25rem;
    }

    .iceberg-snapshot-select {
      font-family: $font-family-monospace;
    }
  }

  .iceberg-query-snapshot-row {
    display: flex;
    gap: 0.5rem;
    align-items: center;

    .iceberg-snapshot-select {
      flex: 1 1 auto;
      min-width: 0;
    }

    .iceberg-sample-toggle {
      white-space: nowrap;
    }
  }

  .iceberg-query-limit {
    margin: 0.75rem 0 0;
    font-size: 0.8rem;
    color: $secondary;
  }
}

.iceberg-sample {
  margin-bottom: 0.75rem;

  .iceberg-sample-caption {
    margin: 0 0 0.25rem;
    font-size: 0.8rem;
    color: $secondary;
  }

  .iceberg-sample-table {
    font-size: 0.8rem;
    margin-bottom: 0;

    th {
      white-space: nowrap;
      vertical-align: bottom;
    }

    td {
      max-width: 20rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }

  .iceberg-sample-name {
    display: block;
  }

  .iceberg-sample-type {
    display: block;
    font-family: $font-family-monospace;
    font-weight: normal;
    color: $secondary;
  }
}

.iceberg-snapshot-actions {
  white-space: nowrap;
}

.iceberg-tiles-note {
  margin: 0;
  padding: 0 0.75rem 0.5rem;
  font-size: 0.8rem;
}

.iceberg-filter-snapshot {
  margin-right: 0.75rem;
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
}
</style>
