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
        <ShowOnMapToggle :modelValue="showOnMap" :showingQuery="showingQuery" :assets="assets" @update:model-value="$emit('update:showOnMap', $event)" />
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
      <div v-if="queryColumns.length > 0" class="parquet-chips">
        <ConditionChips
          v-model="conditions"
          :columns="queryColumns"
          :disabled="loading"
          :canDrawArea="canDrawArea"
          :drawing="drawing"
          :error="validationError"
          @draw-area="$emit('draw-area', $event)"
        />
      </div>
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
          :fields="columnFields"
          :totalRows="displayRows"
          :loadedRows="tableData.loadedRows"
          :geometryColumn="geoInfo.geometryColumn"
          :bboxMapping="geoInfo.bboxMapping"
          :sort="query.sort"
          :totalExact="matchExact"
          :counting="counting"
          :sortedWithinLoaded="sortedWithinLoaded"
          :fetching="fetching"
          :hasMore="hasMore"
          :budgetNote="budgetNote"
          :queryKey="queryKey"
          :storageKey="columnStorageKey"
          :hoveredIndex="hoveredRow"
          @zoom-to-feature="onZoomToFeature"
          @select-row="onSelectRow"
          @hover-row="onHoverRow"
          @sort="setSort"
          @fetch-more="fetchMore"
        />
        <QuerySql :sql="sql" />
      </template>
    </b-collapse>
  </section>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import { BCollapse } from 'bootstrap-vue-next';
import BIconChevronDown from '~icons/bi/chevron-down';
import BIconImages from '~icons/bi/images';
import {
  countMatchingRows,
  createPartitionPlaceholder,
  findParquetAssets,
  loadParquetMetadata,
  loadParquetRows,
  loadQueryGeometry,
  getBboxForRow,
  GLOB_UNRESOLVED,
  isLoadableParquetAsset,
  isParquetAsset,
  isPartitionPlaceholder,
  readMirrorRowTotal,
  resolveParquetGlob,
} from '../utils/parquet';
import {
  MAX_MAP_PARQUET_BYTES, MAX_ROWS,
  PARQUET_BYTE_BUDGET, PARQUET_FOOTER_TOO_LARGE, PARQUET_RANGE_IGNORED,
} from '../utils/parquetShared';
import { sortRowValues } from '../utils/rowSort';
import { formatBytes } from '../utils/format';
import { readPartitionMetadata } from '../utils/partitionList';
import { isLoadableIcebergAsset } from '../utils/icebergShared';
import {
  completeConditions, conditionBbox, conditionsKey, createExtentCondition, createQueryState,
  filterableColumns, orderByToSql, queryToSql, validateConditions,
} from '../utils/queryBuilder';
import { canSceneSearch } from '../utils/sceneSearch.js';
import { hasTileAsset } from '../utils/mapAssets';
import QueryChipsMixin from './QueryChipsMixin';
import ConditionChips from './ConditionChips.vue';
import QuerySql from './QuerySql.vue';
import ShowOnMapToggle from './ShowOnMapToggle.vue';

// What the row count may read. A count scans the columns the conditions test
// over every row group, and on a spatial filter that is the geometry column —
// most of the bytes of a vector file. The footer shows what the scan reached
// as "N+" rather than let a number beside the table cost the whole file.
const COUNT_BYTE_BUDGET = 50 * 1024 * 1024;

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
    // The STAC object the assets belong to. Scene mode reads the collection
    // itself — its item mirror and what its items carry — so it needs more
    // than the asset list.
    stac: {
      type: Object,
      default: null
    },
    // What the scene panel may ask of the map. Without one there is no scene
    // mode: every one of its answers is something on the map.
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
    // The map is in its drawing mode for this preview, so the field list offers
    // to leave it.
    drawing: {
      type: Boolean,
      default: false
    },
    // The shape the pointer is over on the map, by the feature id the loader
    // gave the row — its position in the file. Null for none.
    hoveredFeature: {
      type: [Number, String],
      default: null
    }
  },
  emits: [
    'zoom-to-bbox', 'highlight-bbox', 'query-change', 'query-start', 'query-failed',
    'rows-change', 'update:showOnMap', 'draw-area', 'highlight-feature',
    // Also declared by QueryChipsMixin, which eslint does not read from here.
    'zoom-to-results',
  ],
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
      columnNames: [],
      columnFields: [],
      // The URL of the file the table reads, which the map queries too.
      fileUrl: null,
      // The map holds no data, because a query started and has not answered yet.
      mapCleared: false,
      // The query the chips build: its conditions, its order and its row cap.
      // It applies itself, so there is no second "applied" copy of it — only
      // `appliedConditions`, which is what the map was last told.
      query: createQueryState(),
      appliedConditions: [],
      // Rows the current conditions match over the whole file, and whether the
      // byte budget let the count reach the end of it. The count runs beside
      // the first page rather than before it, so the table never waits.
      matchCount: null,
      matchExact: true,
      counting: false,
      countAbort: null,
      countId: 0,
      // Scene mode shows. The two panels are two ways of asking about the
      // same collection, so one at a time.
      sceneOpen: false,
      validationError: null,
      geoInfo: { geometryColumn: null, bboxMapping: null, crs: null, crsDefinition: null },
      // The read the table scrolls through. One per applied query: a change of
      // chip or of order starts a new one, and `feedId` is what tells a batch
      // of the old read to go nowhere.
      feed: null,
      feedId: 0,
      fetching: false,
      hasMore: false,
      // Why the scroll stopped short of the result. The byte budget is the one
      // reason there is, and the table shows it beside the count.
      budgetNote: null,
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
    queryColumns() {
      return filterableColumns(this.columnFields);
    },
    // The chips edit the conditions of the query state, and every change
    // re-queries. There is no Run button, so this setter is the whole of what
    // applying a filter means.
    conditions: {
      get() {
        return this.query.conditions;
      },
      set(conditions) {
        this.applyConditions(conditions);
      }
    },
    // Whether the rows this preview loads are bound for the map: the reader set
    // the "Show on map" box, or the collection publishes no tiles, so there is
    // nothing else for the map to draw. The same rule the map layer applies
    // (see _queriesShown); the preview reads it to decide whether reading the
    // geometry of the rows is work worth doing.
    mapWantsRows() {
      return Boolean(this.showOnMap) || !hasTileAsset(this.assets);
    },
    // The column a drawn area and the map view filter. See QueryChipsMixin.
    geometryColumnForQuery() {
      return this.geoInfo.geometryColumn;
    },
    // The row the pointer is over on the map, as a position in the table. A
    // filtered read holds rows from all over the file, so the feature id — the
    // row's place in the file — is not its place in the table.
    hoveredRow() {
      return this.rowForFeature(this.hoveredFeature);
    },
    // The reader can draw an area to filter by: there is a map to draw on and
    // a geometry column to filter.
    canDrawArea() {
      return Boolean(this.mapApi && this.geoInfo.geometryColumn);
    },
    // The statement the disclosure under the table shows. It names the file
    // the preview read, so it is one a reader can run elsewhere.
    sql() {
      return queryToSql(this.query, {
        table: this.sqlSource(),
        columns: this.tableData?.columns ?? null,
      });
    },
    // The table holds a part of what the query matches, so the order it shows
    // covers the loaded rows and not the whole result.
    sortedWithinLoaded() {
      return Boolean(this.query.sort) && Boolean(this.tableData)
        && this.tableData.loadedRows < this.displayRows;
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
    selectedAssetTitle() {
      if (!this.selectedAsset) {return '';}
      return this.selectedAsset.title || this.selectedAsset.getKey();
    },
    // Names the partition the table shows, so a row count that covers one file
    // of many does not read as the whole collection. It says which file the
    // preview read and how many files there are, which is true whatever the
    // query filters, so no filter suppresses it — and the default query always
    // filters, which would otherwise silence the note for good.
    partitionNote() {
      if (!this.partition) {return null;}
      return this.$t('parquet.partitionPreview', {
        name: this.partition.title,
        count: this.partition.count.toLocaleString(this.$i18n.locale)
      }, this.partition.count);
    },
    // Rows the query matches, which the footer under the table counts against
    // the rows it holds.
    //
    // An unfiltered read of one partition of many is the one case the count
    // must not win: it counts this file, and the collection's own total is the
    // bigger truth about what the reader is looking at. Under a filter there is
    // no such total, because no one has counted the matches over every
    // partition.
    displayRows() {
      if (!this.tableData) {return 0;}
      if (!this.isFiltered && this.collectionRows) {return this.collectionRows;}
      if (this.matchCount !== null) {return this.matchCount;}
      if (this.isFiltered) {return this.tableData.loadedRows;}
      return this.tableData.totalRows;
    },
    isFiltered() {
      return completeConditions(this.query.conditions).length > 0;
    },
    // Names the result set the table shows. A change means the rows that follow
    // replace the ones on screen rather than extend them, so the table scrolls
    // back to the top.
    queryKey() {
      return [
        this.fileUrl ?? '',
        conditionsKey(completeConditions(this.query.conditions)),
        orderByToSql(this.query.sort),
      ].join('\n');
    },
    // Where this table's column choice is kept: the collection (or the file,
    // for an item) and the asset within it, so one choice does not follow the
    // reader to another table.
    columnStorageKey() {
      const owner = this.stac?.id || this.fileUrl;
      const asset = this.selectedAsset?.getKey?.();
      return owner && asset ? `${owner}|${asset}` : null;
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
    // The reader set the "Show on map" box over rows that are already loaded.
    // Nothing read their geometry, because nothing needed it, so read it now
    // and hand the result over.
    mapWantsRows(wanted) {
      if (wanted && this.tableData) {this.publishRows();}
    }
  },
  beforeUnmount() {
    // The reader has navigated away: a bucket listing still walking its pages,
    // and a count still scanning the file, have nothing left to answer.
    this.loadAbort?.abort();
    this.countAbort?.abort();
  },
  methods: {
    // The FROM of the statement the disclosure shows: the file itself, so the
    // statement is one a reader can run in another tool. A quote in a URL is
    // doubled, because the statement is text a reader may paste anywhere.
    sqlSource() {
      const url = this.fileUrl;
      return url ? `'${String(url).replaceAll('\'', '\'\'')}'` : 'data';
    },

    openScenes() {
      this.sceneOpen = !this.sceneOpen;
    },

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
      this.query = createQueryState();
      this.validationError = null;
      this.columnFields = [];
      this.matchCount = null;
      this.matchExact = true;
      this.countAbort?.abort();
      this.counting = false;
      this.discardFeed();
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

        // The preview answers before the reader asks: the default query is the
        // map view, when there is a map and a geometry column to apply it to,
        // and no condition at all otherwise. Either way the first page renders
        // with no input, so there is no empty "add a condition" state.
        this.query = { ...createQueryState(), conditions: this.defaultConditions() };
        const count = Math.min(meta.totalRows, this.query.limit);
        this.loadingMessage = this.$t('parquet.loadingRows', {
          count: count.toLocaleString(this.$i18n.locale)
        }, count);
        const conditions = completeConditions(this.query.conditions);
        this.startCount(conditions);
        const data = await loadParquetRows(
          meta.file, meta.metadata, meta.columnNames, meta.geometryColumn,
          {
            conditions, limit: this.query.limit, ceiling: MAX_ROWS, feed: true,
            signal: abort.signal,
            // The map view is the default query, so the very first read of a
            // large file already skips the row groups it cannot match.
            bbox: this.pruneBbox(conditions), bboxMapping: this.geoInfo.bboxMapping,
          },
        );
        if (loadId !== this.loadId) {return;}
        // The map is not told about this query. The default conditions are the
        // preview's doing and not the reader's, so the map keeps showing what
        // the collection publishes until the reader changes a chip.
        await this.takeFirstBatch(data, abort);
        if (loadId !== this.loadId) {return;}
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
        } else if (this.transportMessage(err)) {
          this.error = this.transportMessage(err);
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
    // The default query of a freshly opened preview: the map view, when the
    // page has a map that knows where it is looking and the file has a
    // geometry column to compare against. Without either there is no extent
    // chip and the default query reads the first rows unconditioned.
    defaultConditions() {
      const column = this.geoInfo.geometryColumn;
      const bbox = column ? this.mapApi?.getBounds?.() : null;
      return bbox ? [createExtentCondition(column, bbox)] : [];
    },

    // The read the table was scrolling through has been replaced. A batch of it
    // that is still in flight lands on a `feedId` that has moved on, so its
    // rows go nowhere.
    discardFeed() {
      this.feedId += 1;
      this.feed = null;
      this.fetching = false;
      this.hasMore = false;
      this.budgetNote = null;
    },

    // The first batch of a new read, and the feed the rest of it comes from.
    // The order is applied here rather than inside the loader, so one pass
    // covers the first batch and every batch the scroll appends, and so the
    // rows' file positions ride through it — the map and "zoom to feature"
    // look a row up in the file by that position.
    async takeFirstBatch(data, abort) {
      const { feed, ...table } = data;
      this.discardFeed();
      const indexes = table.rowIndexes ?? table.rows.map((_, i) => i);
      const ordered = await sortRowValues({
        rows: table.rows, indexes, columns: table.columns,
        sort: this.query.sort, signal: abort?.signal,
      });
      this.feed = feed ?? null;
      this.hasMore = Boolean(feed) && !feed.done;
      this.tableData = { ...table, rows: ordered.rows, rowIndexes: ordered.indexes };
      // The rows are in hand, so the table shows them. What follows is for the
      // map, and the reader is already reading.
      this.loading = false;
      this.loadingMessage = '';
      await this.publishRows(abort);
    },

    // The table has scrolled to the end of the rows it holds. One batch at a
    // time: the cursor reads one batch at a time, and asking twice is not
    // merely wasteful.
    async fetchMore() {
      if (!this.feed || this.fetching || !this.hasMore) {return;}
      const feedId = this.feedId;
      const feed = this.feed;
      this.fetching = true;
      try {
        const batch = await feed.next(this.query.limit);
        if (feedId !== this.feedId) {return;}
        if (batch.overBytes !== undefined) {
          // Not a failure: the read reached the byte budget, so the rows the
          // table holds are the rows the budget allowed.
          this.hasMore = false;
          this.budgetNote = this.$t('parquet.queryTooLarge', {
            size: formatBytes(batch.overBytes, this.$i18n.locale),
            max: formatBytes(MAX_MAP_PARQUET_BYTES, this.$i18n.locale),
          });
          return;
        }
        await this.appendBatch(batch);
      } catch (err) {
        if (feedId !== this.feedId || this.loadAbort?.signal.aborted) {return;}
        console.warn('ParquetViewer: failed to read more rows', err);
        // The rows already on screen stand. The scroll stops, because the
        // cursor's position in the file is no longer something to trust.
        this.hasMore = false;
        this.validationError = this.transportMessage(err)
          || this.$t('parquet.loadFailed', { message: err.message });
      } finally {
        if (feedId === this.feedId) {this.fetching = false;}
      }
    },

    // The rows of a batch, added to the rows the table holds. With an order on,
    // the ORDER BY pass runs again over the whole loaded set: an order
    // established within a batch would interleave the batches. The reflow
    // happens once, as the batch lands, so rows do not move under the reader
    // between batches.
    async appendBatch(batch) {
      const data = this.tableData;
      if (!data) {return;}
      const base = data.rowIndexes ?? data.rows.map((_, i) => i);
      const added = batch.indexes ?? batch.rows.map((_, i) => data.rows.length + i);
      const ordered = await sortRowValues({
        rows: [...data.rows, ...batch.rows],
        indexes: [...base, ...added],
        columns: data.columns,
        sort: this.query.sort,
        signal: this.loadAbort?.signal,
      });
      const filtered = this.isFiltered;
      this.tableData = {
        ...data,
        rows: ordered.rows,
        rowIndexes: ordered.indexes,
        loadedRows: ordered.rows.length,
        // A filtered read has no total but the rows it found; an unfiltered one
        // keeps the file's own total.
        totalRows: filtered ? ordered.rows.length : data.totalRows,
        matchedAll: filtered ? !batch.more : data.matchedAll,
      };
      this.hasMore = !batch.done;
      await this.publishRows();
    },

    /**
     * The loaded rows have changed, so say so — and, when the map is going to
     * draw them, read their geometry first.
     *
     * The table needs no geometry: its cell for the column is a zoom button.
     * The map needs all of it, and the read is the expensive half of the whole
     * query, so it happens only when the rows are bound for the map. With tiles
     * and the box clear, they are not.
     */
    async publishRows(abort = this.loadAbort) {
      if (this.mapWantsRows) {
        const conditions = completeConditions(this.query.conditions);
        if (conditions.length > 0 && this.parquetFile) {
          try {
            await loadQueryGeometry(this.parquetFile, this.parquetMetadata, this.geoInfo.geometryColumn, this.tableData, {
              url: this.fileUrl, conditions, signal: abort?.signal,
            });
          } catch (err) {
            if (abort?.signal?.aborted) {return;}
            // The map then reads the matching rows of the file itself, as it
            // did before the preview started handing them over.
            console.warn('ParquetViewer: failed to read the geometry of the query', err);
          }
        }
      }
      this.emitRowsChange();
    },

    // The loaded result set has changed: a first batch landed, or a scroll
    // appended one. The map draws these rows when the reader asks it to, so it
    // needs to hear about every change to them and not only about a new query.
    emitRowsChange() {
      const data = this.tableData;
      if (!data) {return;}
      this.$emit('rows-change', {
        url: this.fileUrl,
        conditions: completeConditions(this.query.conditions),
        columns: data.columns,
        rows: data.rows,
        rowIndexes: data.rowIndexes ?? null,
        loadedRows: data.loadedRows,
        totalRows: this.displayRows,
        totalExact: this.matchExact,
        done: !this.hasMore,
        // The map moved and these are the rows for where it is now, so drawing
        // them must not move it again.
        viewOnly: this.viewOnlyChange,
        geometryColumn: this.geoInfo.geometryColumn,
        bboxMapping: this.geoInfo.bboxMapping,
        crs: this.geoInfo.crs || 'EPSG:4326',
        crsDefinition: this.geoInfo.crsDefinition ?? null,
      });
    },

    // A header click put a new order in the query state, which is a new read:
    // the engine orders the rows the read collected, so the table cannot
    // reorder what it already holds.
    setSort(sort) {
      this.query = { ...this.query, sort };
      this.runQuery();
    },

    // Count the rows the conditions match over the whole file, beside the page
    // the table shows rather than before it. A superseded query's count is
    // aborted, so a slow scan of the file the reader has moved on from spends
    // nothing more.
    async startCount(conditions) {
      const countId = ++this.countId;
      this.countAbort?.abort();
      const abort = new AbortController();
      this.countAbort = abort;
      this.counting = true;
      try {
        const { count, exact } = await countMatchingRows({
          file: this.parquetFile,
          metadata: this.parquetMetadata,
          conditions,
          maxBytes: COUNT_BYTE_BUDGET,
          signal: abort.signal,
          bbox: this.pruneBbox(conditions),
          bboxMapping: this.geoInfo.bboxMapping,
        });
        if (countId !== this.countId) {return;}
        this.matchCount = count;
        this.matchExact = exact;
      } catch (err) {
        if (countId !== this.countId || abort.signal.aborted) {return;}
        // A count is a label on the table, so a failed one leaves the table
        // alone: the footer then falls back to the rows it holds.
        console.warn('ParquetViewer: failed to count the matching rows', err);
        this.matchCount = null;
        this.matchExact = true;
      } finally {
        if (countId === this.countId && !abort.signal.aborted) {
          this.counting = false;
        }
      }
    },

    async runQuery() {
      if (!this.parquetFile) {return;}
      const problem = validateConditions(this.query.conditions);
      if (problem) {
        this.validationError = this.$t(`query.errors.${problem.reason}`, { row: problem.index + 1 });
        return;
      }
      this.validationError = null;
      await this.reloadRows(completeConditions(this.query.conditions));
    },
    // Read the rows again with the query as it now stands, from the file that
    // is already open. The map redraws with the same query.
    async reloadRows(conditions) {
      const loadId = ++this.loadId;
      this.loadAbort?.abort();
      const abort = new AbortController();
      this.loadAbort = abort;
      this.loading = true;
      // A query searches the file for rows. With no condition left it reads
      // the first rows again, as the first load does.
      if (conditions.length > 0) {
        this.loadingMessage = this.$t('query.running');
      } else {
        const count = Math.min(Number(this.parquetMetadata?.num_rows) || 0, this.query.limit);
        this.loadingMessage = this.$t('parquet.loadingRows', { count: count.toLocaleString(this.$i18n.locale) }, count);
      }
      // Take the old data off the map while the new rows load.
      this.mapCleared = true;
      this.$emit('query-start');
      this.startCount(conditions);
      try {
        const data = await loadParquetRows(
          this.parquetFile, this.parquetMetadata, this.columnNames, this.geoInfo.geometryColumn,
          {
            conditions, limit: this.query.limit, ceiling: MAX_ROWS, feed: true,
            signal: abort.signal,
            bbox: this.pruneBbox(conditions), bboxMapping: this.geoInfo.bboxMapping,
          }
        );
        if (loadId !== this.loadId) {return;}
        await this.takeFirstBatch(data, abort);
        if (loadId !== this.loadId) {return;}
        this.error = null;
        this.appliedConditions = conditions;
        // takeFirstBatch has shown the rows and read their geometry for the
        // map, so by here the map has the result too.
        this.mapCleared = false;
        this.$emit('query-change', { conditions, url: this.fileUrl });
      } catch (err) {
        if (loadId !== this.loadId || abort.signal.aborted) {return;}
        console.error('ParquetViewer: query failed', err);
        this.mapCleared = false;
        this.$emit('query-failed');
        // The chip bar is always on screen, so the message shows beneath it.
        this.validationError = this.transportMessage(err)
          || this.$t('parquet.loadFailed', { message: err.message });
      } finally {
        if (loadId === this.loadId && !abort.signal.aborted) {
          this.loading = false;
          this.loadingMessage = '';
        }
      }
    },
    // What a reader is told when the bounded transport stopped a read: a
    // budget or a server that ignored a range request is not a failed read, and
    // "Failed to load parquet data" would point at the network instead of at
    // the file. Null for any other error, which keeps its own message.
    transportMessage(err) {
      switch (err?.code) {
        case PARQUET_BYTE_BUDGET:
          return this.$t('parquet.queryTooLarge', {
            size: formatBytes(err.bytes, this.$i18n.locale),
            max: formatBytes(err.maxBytes, this.$i18n.locale),
          });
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
    // A filtered row sits elsewhere in the file than in the table.
    fileRow(origIndex) {
      return this.tableData?.rowIndexes?.[origIndex] ?? origIndex;
    },
    // A row reaches the map as a feature whose id is the row's position in the
    // file, which is what `rowIndexes` holds. See QueryChipsMixin.
    featureIdForRow(index) {
      return this.fileRow(index);
    },
    rowForFeature(id) {
      if (id === null || id === undefined) {return null;}
      const indexes = this.tableData?.rowIndexes;
      if (!indexes) {return Number(id);}
      const row = indexes.indexOf(Number(id));
      return row === -1 ? null : row;
    },
    // The pointer is over a row. The map marks its shape.
    onHoverRow(index) {
      this.$emit('highlight-feature', index === null ? null : this.featureIdForRow(index));
    },
    /**
     * The box a spatial condition of the query covers, for row-group pruning.
     * Pruning is all it does: a group the box keeps is read whole, and the
     * conditions still filter its rows — which is why this is read from the
     * conditions rather than passed beside them (see createParquetCursor).
     *
     * The first spatial condition wins. Two of them would both have to hold, so
     * pruning by either is correct, and the engine applies both regardless.
     */
    pruneBbox(conditions) {
      if (!this.geoInfo.bboxMapping) {return null;}
      for (const condition of conditions) {
        const box = conditionBbox(condition);
        if (box) {return box;}
      }
      return null;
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

.parquet-partition-note {
  margin: 0;
  padding: 0.5rem 0.75rem;
  font-size: 0.8125rem;
  color: var(--pb-ink-2);
}
</style>
