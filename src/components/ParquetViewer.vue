<template>
  <section v-if="parquetAssets.length > 0" class="parquet-viewer mb-4">
    <div class="parquet-header" @click="open = !open">
      <span class="parquet-header-left">
        <BIconChevronDown v-if="open" />
        <BIconChevronRight v-else />
        <span class="parquet-title">{{ previewTitle }}</span>
        <b-badge variant="primary" class="parquet-file-badge">{{ selectedAssetTitle }}</b-badge>
      </span>
      <span class="parquet-header-right">
        <select
          v-if="parquetAssets.length > 1"
          v-model="selectedAssetKey"
          class="form-select form-select-sm parquet-asset-select"
          @click.stop
        >
          <option v-for="asset in parquetAssets" :key="asset.getKey()" :value="asset.getKey()">
            {{ asset.title || asset.getKey() }}
          </option>
        </select>
        <span v-if="rowInfo" class="parquet-meta-info">{{ rowInfo }}</span>
      </span>
    </div>
    <b-collapse v-model="open">
      <b-tabs v-model="activeTab" small class="parquet-tabs">
        <b-tab :id="TAB_DATA" :title="$t('parquet.tabs.data')">
          <p v-if="appliedConditions.length > 0" class="parquet-filter">
            <span class="parquet-filter-summary">
              {{ $t('parquet.filter.applied', { count: appliedConditions.length }, appliedConditions.length) }}
            </span>
            <button type="button" class="btn btn-sm btn-outline-secondary parquet-filter-clear" :disabled="loading" @click="clearQuery">
              {{ $t('query.clear') }}
            </button>
          </p>
          <p v-if="hasTiles && appliedConditions.length > 0" class="parquet-tiles-note text-muted">
            {{ $t('query.overridesTiles') }}
          </p>
          <div v-if="loading" class="parquet-loading">
            <div class="spinner-border spinner-border-sm text-primary" role="status">
              <span class="visually-hidden">{{ $t('loading') }}</span>
            </div>
            <span class="ms-2">{{ loadingMessage }}</span>
          </div>
          <div v-else-if="error" class="parquet-error alert alert-warning m-2">
            <p class="mb-1">{{ error }}</p>
            <button class="btn btn-sm btn-outline-primary" @click="loadData">{{ $t('parquet.retry') }}</button>
          </div>
          <template v-else-if="tableData">
            <p v-if="partitionNote" class="parquet-partition-note">{{ partitionNote }}</p>
            <ParquetTable
              :columns="tableData.columns"
              :rows="tableData.rows"
              :totalRows="displayRows"
              :loadedRows="tableData.loadedRows"
              :geometryColumn="geoInfo.geometryColumn"
              :bboxMapping="geoInfo.bboxMapping"
              @zoom-to-feature="onZoomToFeature"
              @select-row="onSelectRow"
            />
          </template>
        </b-tab>
        <b-tab v-if="queryColumns.length > 0" :id="TAB_QUERY" :title="$t('parquet.tabs.query')">
          <div class="parquet-query">
            <QueryBuilder
              v-model="conditions"
              :columns="queryColumns"
              :disabled="loading"
              :canClear="appliedConditions.length > 0 || conditions.length > 0"
              :error="validationError"
              @run="runQuery"
              @clear="clearQuery"
            />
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
import {
  createPartitionPlaceholder,
  findParquetAssets,
  loadParquetMetadata,
  loadParquetRows,
  getBboxForRow,
  MAX_ROWS,
  GLOB_UNRESOLVED,
  isLoadableParquetAsset,
  isParquetAsset,
  isPartitionPlaceholder,
  readMirrorRowTotal,
  resolveParquetGlob,
} from '../utils/parquet';
import { readPartitionMetadata } from '../utils/partitionList';
import { isLoadableIcebergAsset } from '../utils/icebergShared';
import { hasTileAsset } from '../utils/mapAssets';
import {
  completeConditions, filterableColumns, validateConditions,
} from '../utils/queryBuilder';
import QueryBuilder from './QueryBuilder.vue';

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

// The tabs of the preview, the same as the first and last tabs of IcebergViewer.
const TAB_DATA = 'parquet-tab-data';
const TAB_QUERY = 'parquet-tab-query';

export default {
  name: 'ParquetViewer',
  components: {
    BCollapse,
    BBadge,
    BTabs,
    BTab,
    BIconChevronDown,
    BIconChevronRight,
    QueryBuilder,
    ParquetTable: defineAsyncComponent(() => import('./ParquetTable.vue')),
  },
  props: {
    assets: {
      type: Array,
      required: true
    }
  },
  emits: ['zoom-to-bbox', 'highlight-bbox', 'query-change', 'query-start', 'query-failed'],
  data() {
    return {
      open: true,
      loading: false,
      loadingMessage: '',
      error: null,
      selectedAssetKey: null,
      parquetFile: null,
      parquetMetadata: null,
      partition: null,
      // Rows over every partition, so the counts below describe the
      // collection rather than the one file the table holds.
      collectionRows: null,
      // Identifies the current load. A late mirror total from a previous
      // asset must not land on the asset the user selected since.
      loadId: 0,
      // Cancels the requests of the load that loadId identifies. Expanding a
      // `partition:glob` walks every page of a bucket listing, which a
      // selection the reader has left behind must not keep spending.
      loadAbort: null,
      tableData: null,
      // The query. `conditions` is what the reader builds, and
      // `appliedConditions` is what the table and the map show now.
      columnNames: [],
      columnFields: [],
      // The URL of the file the table reads, which the map queries too.
      fileUrl: null,
      // The map holds no data, because a query started and has not answered yet.
      mapCleared: false,
      conditions: [],
      appliedConditions: [],
      activeTab: TAB_DATA,
      validationError: null,
      geoInfo: { geometryColumn: null, bboxMapping: null, crs: null, crsDefinition: null },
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
    // Any parquet data asset keeps winning, so this entry appears only for a
    // collection whose data is behind the glob and nowhere else. The entry is
    // then the default selection, and the open preview lists the bucket on
    // mount: a preview with nothing to read is itself the reason to look.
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
    hasTiles() {
      return hasTileAsset(this.assets);
    },
    queryColumns() {
      return filterableColumns(this.columnFields);
    },
    selectedAsset() {
      if (!this.selectedAssetKey) {return this.parquetAssets[0] || null;}
      return this.parquetAssets.find(a => a.getKey() === this.selectedAssetKey) || this.parquetAssets[0];
    },
    selectedAssetTitle() {
      if (!this.selectedAsset) {return '';}
      return this.selectedAsset.title || this.selectedAsset.getKey();
    },
    // Names the partition the table shows, so a row count that covers one file
    // of many does not read as the whole collection.
    partitionNote() {
      if (!this.partition || this.isFiltered) {return null;}
      return this.$t('parquet.partitionPreview', {
        name: this.partition.title,
        count: this.partition.count.toLocaleString(this.$i18n.locale)
      }, this.partition.count);
    },
    // Rows the reader can reach: the collection's count for a partitioned
    // asset, the file's own count otherwise. The table shows fewer than this
    // whenever it holds one partition of many, or the row cap cut the read.
    displayRows() {
      if (!this.tableData) {return 0;}
      if (this.isFiltered) {return this.tableData.loadedRows;}
      return this.collectionRows || this.tableData.totalRows;
    },
    isFiltered() {
      return Boolean(this.tableData?.rowIndexes);
    },
    rowInfo() {
      if (!this.tableData) {return null;}
      const loaded = this.tableData.loadedRows;
      if (this.isFiltered) {
        const count = loaded.toLocaleString(this.$i18n.locale);
        return this.tableData.matchedAll
          ? this.$t('query.matchingRows', { count }, loaded)
          : this.$t('query.matchingRowsCapped', { count });
      }
      // One partition, and no count for the rest of them. Every number here
      // is this file's, so every label says "in this partition" rather than
      // let a partition's rows read as the whole collection.
      if (this.partition && !this.collectionRows) {
        if (loaded < this.tableData.totalRows) {
          return this.$t('parquet.partitionLoadedRowCount', {
            loaded: loaded.toLocaleString(this.$i18n.locale),
            total: this.tableData.totalRows.toLocaleString(this.$i18n.locale)
          }, this.tableData.totalRows);
        }
        return this.$t('parquet.partitionRowCount', {
          count: loaded.toLocaleString(this.$i18n.locale)
        }, loaded);
      }
      if (loaded < this.displayRows) {
        return this.$t('parquet.loadedRowCount', {
          loaded: loaded.toLocaleString(this.$i18n.locale),
          total: this.displayRows.toLocaleString(this.$i18n.locale)
        }, this.displayRows);
      }
      return this.$t('parquet.rowCount', {
        count: this.displayRows.toLocaleString(this.$i18n.locale)
      }, this.displayRows);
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
    }
  },
  created() {
    this.TAB_DATA = TAB_DATA;
    this.TAB_QUERY = TAB_QUERY;
  },
  beforeUnmount() {
    // The reader has navigated away: a bucket listing still walking its pages
    // has nothing left to answer.
    this.loadAbort?.abort();
  },
  methods: {
    async loadData() {
      if (!this.selectedAsset) {return;}

      const loadId = ++this.loadId;
      // The load this one replaces stops where it stands: its answers are
      // dropped by the loadId checks below either way.
      this.loadAbort?.abort();
      const abort = new AbortController();
      this.loadAbort = abort;
      this.loading = true;
      this.error = null;
      this.tableData = null;
      this.partition = null;
      this.collectionRows = null;
      // Another file has other columns, so the query of the one before ends.
      this.conditions = [];
      this.validationError = null;
      this.columnFields = [];
      this.endQuery();

      try {
        this.loadingMessage = this.$t('parquet.loadingMetadata');
        // A partitioned collection points one asset at every partition with a
        // wildcard href. Resolve it to one partition the browser can read.
        const { url, partition } = await resolveParquetGlob(this.selectedAsset, {
          signal: abort.signal,
        });
        // Every await below re-checks loadId: the user may have selected
        // another asset meanwhile, and this load's results belong to the old
        // one. The same check guards the catch and finally blocks.
        if (loadId !== this.loadId) {return;}
        this.fileUrl = url;
        this.partition = partition;
        this.collectionRows = partition?.totalRows || null;
        if (partition?.mirrorUrl) {
          // Not awaited: the table is the point, and the total only labels it.
          this.loadCollectionRows(partition.mirrorUrl, loadId);
        }
        const meta = await loadParquetMetadata(url);
        if (loadId !== this.loadId) {return;}
        this.parquetFile = meta.file;
        this.parquetMetadata = meta.metadata;
        this.columnNames = meta.columnNames;
        this.columnFields = meta.columnFields;
        this.geoInfo = {
          geometryColumn: meta.geometryColumn,
          bboxMapping: meta.bboxMapping,
          crs: meta.crs,
          crsDefinition: meta.crsDefinition,
        };

        const count = Math.min(meta.totalRows, MAX_ROWS);
        this.loadingMessage = this.$t('parquet.loadingRows', {
          count: count.toLocaleString(this.$i18n.locale)
        }, count);
        const data = await loadParquetRows(
          meta.file, meta.metadata, meta.columnNames, meta.geometryColumn
        );
        if (loadId !== this.loadId) {return;}
        this.tableData = data;
      } catch (err) {
        if (loadId !== this.loadId) {return;}
        if (abort.signal.aborted) {
          // The reader navigated away (beforeUnmount aborts this very
          // controller) before the load settled. loadId is untouched by
          // that abort, so without this check the rejection would read as a
          // real failure on a component that is already torn down.
          return;
        }
        console.error('ParquetViewer: failed to load', err);
        if (err.code === GLOB_UNRESOLVED) {
          // The default pick fell on a glob that no item expands. Show
          // another asset instead; an error about the glob belongs to the
          // user's own pick, not to a pick they never made. Over the real
          // assets, so the synthetic partition entry is never the fallback
          // for its own failed expansion. When that entry was the pick, any
          // parquet asset will do, because every one of them reaches the data
          // by a path the listing did not take; when a wildcard href was the
          // pick, only an asset that names one file can help.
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
        } else if (err.message?.includes('Failed to fetch') || err.message?.includes('NetworkError')) {
          this.error = this.$t('parquet.networkError');
        } else {
          this.error = this.$t('parquet.loadFailed', { message: err.message });
        }
      } finally {
        // Same reasoning as the catch above: an unmount-triggered abort
        // leaves loadId unchanged, so these writes would otherwise land on
        // a torn-down component.
        if (loadId === this.loadId && !abort.signal.aborted) {
          this.loading = false;
          this.loadingMessage = '';
        }
      }
    },
    // Totals the partitions from the collection's item mirror. A failure
    // leaves the count at the one partition the table holds, because the
    // preview itself does not depend on this number.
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
    // Tell the map that no query is on. A query that started and did not
    // finish has emptied the map, so the map draws again in that case too.
    endQuery() {
      if (this.appliedConditions.length > 0) {
        this.appliedConditions = [];
        this.mapCleared = false;
        this.$emit('query-change', { conditions: [], url: this.fileUrl });
      } else if (this.mapCleared) {
        this.mapCleared = false;
        this.$emit('query-failed');
      }
    },
    async runQuery() {
      if (this.loading || !this.parquetFile) {return;}
      const problem = validateConditions(this.conditions);
      if (problem) {
        this.validationError = this.$t(`query.errors.${problem.reason}`, { row: problem.index + 1 });
        return;
      }
      this.validationError = null;
      const conditions = completeConditions(this.conditions);
      if (conditions.length === 0) {
        await this.clearQuery();
        return;
      }
      await this.reloadRows(conditions);
    },
    async clearQuery() {
      this.conditions = [];
      this.validationError = null;
      if (this.appliedConditions.length === 0) {return;}
      await this.reloadRows([]);
    },
    // Read the rows again with a query, from the file that is already open.
    // The map redraws with the same query.
    async reloadRows(conditions) {
      const loadId = ++this.loadId;
      this.loadAbort?.abort();
      const abort = new AbortController();
      this.loadAbort = abort;
      this.loading = true;
      this.loadingMessage = this.$t('parquet.loadingMetadata');
      // Take the old data off the map while the new rows load.
      this.mapCleared = true;
      this.$emit('query-start');
      try {
        const data = await loadParquetRows(
          this.parquetFile, this.parquetMetadata, this.columnNames, this.geoInfo.geometryColumn,
          { conditions, signal: abort.signal }
        );
        if (loadId !== this.loadId) {return;}
        this.tableData = data;
        this.error = null;
        this.appliedConditions = conditions;
        this.mapCleared = false;
        this.$emit('query-change', { conditions, url: this.fileUrl });
        // Show the rows of the query. A failed query stays on the Query tab,
        // where its message is.
        this.activeTab = TAB_DATA;
      } catch (err) {
        if (loadId !== this.loadId || abort.signal.aborted) {return;}
        console.error('ParquetViewer: query failed', err);
        this.mapCleared = false;
        this.$emit('query-failed');
        this.validationError = this.$t('parquet.loadFailed', { message: err.message });
        // The Query tab shows the message. A Clear on the Data tab fails here too.
        this.activeTab = TAB_QUERY;
      } finally {
        if (loadId === this.loadId && !abort.signal.aborted) {
          this.loading = false;
          this.loadingMessage = '';
        }
      }
    },
    // A filtered row sits elsewhere in the file than in the table.
    fileRow(origIndex) {
      return this.tableData?.rowIndexes?.[origIndex] ?? origIndex;
    },
    scrollToMap() {
      const mapEl = document.querySelector('.hero-map, .maps-preview');
      if (mapEl) {
        mapEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    },
    async onSelectRow({ origIndex, bbox }) {
      const crs = this.geoInfo.crs || 'EPSG:4326';
      const crsDefinition = this.geoInfo.crsDefinition;
      if (bbox) {
        this.$emit('highlight-bbox', { bbox, crs, crsDefinition });
        return;
      }
      if (this.geoInfo.geometryColumn && this.parquetFile && this.parquetMetadata) {
        try {
          const parsedBbox = await getBboxForRow(
            this.parquetFile, this.parquetMetadata,
            this.geoInfo.geometryColumn, this.fileRow(origIndex)
          );
          if (parsedBbox) {
            this.$emit('highlight-bbox', { bbox: parsedBbox, crs, crsDefinition });
          }
        } catch (err) {
          console.warn('Failed to parse geometry for highlight', err);
        }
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
      if (this.geoInfo.geometryColumn && this.parquetFile && this.parquetMetadata) {
        try {
          const parsedBbox = await getBboxForRow(
            this.parquetFile, this.parquetMetadata,
            this.geoInfo.geometryColumn, this.fileRow(origIndex)
          );
          if (parsedBbox) {
            this.$emit('zoom-to-bbox', { bbox: parsedBbox, crs, crsDefinition });
            this.scrollToMap();
          }
        } catch (err) {
          console.warn('Failed to parse geometry for zoom', err);
        }
      }
    }
  }
};
</script>

<style lang="scss">
@import "../theme/variables.scss";
@import "../theme/mixins.scss";

.parquet-viewer {
  border-radius: $border-radius;
}

.parquet-header {
  @include section-header(".parquet-title");
  gap: 0.5rem;
}

.parquet-header-left {
  display: flex;
  align-items: center;
  gap: 0.5rem;

  svg {
    color: $secondary;
    flex-shrink: 0;
  }
}

.parquet-file-badge {
  font-size: 0.75rem;
  font-weight: 500;
}

.parquet-header-right {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.parquet-asset-select {
  max-width: 180px;
  font-size: 0.8rem;
}

.parquet-meta-info {
  font-size: 0.8rem;
  color: $secondary;
  white-space: nowrap;
}

.parquet-loading {
  display: flex;
  align-items: center;
  padding: 1rem;
  color: $secondary;
  font-size: 0.9rem;
}

.parquet-error {
  font-size: 0.9rem;
}

.parquet-query {
  padding: 0.5rem 0.75rem;
}

.parquet-filter {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin: 0;
  padding: 0.5rem 0.75rem;
  font-size: 0.85rem;
}

.parquet-tabs {
  .nav {
    padding: 0 0.5rem;
  }
}

.parquet-tiles-note {
  margin: 0;
  padding: 0 0.75rem 0.5rem;
  font-size: 0.8rem;
}

.parquet-partition-note {
  margin: 0;
  padding: 0.5rem 0.75rem;
  font-size: 0.8rem;
  color: $secondary;
}

</style>
