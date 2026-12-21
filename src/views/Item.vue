<template>
  <div class="item" :key="data.id">
    <SplitLayout :panelLabel="$t('panel.label')" :stageLabel="$t('panel.mapLabel')">
      <template #panel>
        <EntityPanel
          :data="data" :assets="assets" :shown="selectedReferences" :hasFileExtras="hasThumbnails"
          :additionalLinks="additionalLinks" :collectionLink="collectionLink" isPageEntity
          @show-asset="showAsset"
        >
          <template #overview-start>
            <WidgetHook id="view-item-secondary-start" />
          </template>
          <template #overview-end>
            <WidgetHook id="view-item-secondary-end" />
          </template>
          <template #files-start>
            <WidgetHook id="view-item-primary-start" />
          </template>
          <template #files-end>
            <section v-if="hasThumbnails" class="file-thumbnails">
              <h2>{{ $t('thumbnails') }}</h2>
              <Thumbnails :thumbnails="thumbnails" />
            </section>
            <WidgetHook id="view-item-primary-end" />
          </template>
        </EntityPanel>
      </template>
      <template #stage>
        <MapView
          ref="mapView" :stac="data" :showQueries="showQueryOnMap" @query-shown="mapShowsQuery = $event"
          :assets="selectedAssets" externalStyleControl hoverCard
          @changed="dataChanged"
        />
      </template>
      <template #drawer>
        <div v-if="hasAssets" class="data-previews">
          <ParquetViewer
            v-model:showOnMap="showQueryOnMap" :showingQuery="mapShowsQuery" :assets="assets"
            :mapApi="previewMapApi"
            @zoom-to-bbox="zoomToBbox"
            @highlight-bbox="highlightBbox"
            @query-change="setParquetQuery" @query-start="clearMapForQuery"
            @query-failed="restoreMapAfterQuery"
          />
          <IcebergViewer
            v-model:showOnMap="showQueryOnMap" :showingQuery="mapShowsQuery" :assets="assets"
            :mapApi="previewMapApi"
            @zoom-to-bbox="zoomToBbox"
            @highlight-bbox="highlightBbox" @page-change="setIcebergView" @query-start="clearMapForQuery" @query-failed="restoreMapAfterQuery"
          />
        </div>
      </template>
    </SplitLayout>
  </div>
</template>

<script>
import { defineComponent, defineAsyncComponent } from 'vue';
import { mapState, mapGetters } from 'vuex';
import EntityPanel from '../components/panel/EntityPanel.vue';
import SplitLayout from '../components/layout/SplitLayout.vue';
import ShowAssetLinkMixin from '../components/ShowAssetLinkMixin';
import { addSchemaToDocument, createItemSchema } from '../schema-org';

export default defineComponent({
  name: "Item",
  components: {
    EntityPanel,
    MapView: defineAsyncComponent(() => import('../components/MapView.vue')),
    SplitLayout,
    Thumbnails: defineAsyncComponent(() => import('../components/Thumbnails.vue')),
    IcebergViewer: defineAsyncComponent(() => import('../components/IcebergViewer.vue')),
    ParquetViewer: defineAsyncComponent(() => import('../components/ParquetViewer.vue'))
  },
  mixins: [
    ShowAssetLinkMixin
  ],
  data() {
    return {
      // The "Show on map" box of the data previews, which both previews share.
      showQueryOnMap: false,
      // The map draws a query result now, in place of the tiles.
      mapShowsQuery: false
    };
  },
  computed: {
    // What the data previews may ask of the map. The extent chip reads the
    // view through it, which is all a preview needs of a map on an item page.
    previewMapApi() {
      return {
        getBounds: () => this.$refs.mapView?.getBoundsArray?.() ?? null,
      };
    },
    ...mapState(['data']),
    ...mapGetters(['collectionLink', 'parentLink'])
  },
  watch: {
    data: {
      immediate: true,
      handler(data) {
        try {
          let schema = createItemSchema(data, [this.collectionLink, this.parentLink], this.$store);
          addSchemaToDocument(document, schema);
        } catch (error) {
          console.error(error);
        }
      }
    }
  },
  created() {
    // The map is the stage of this page, so the asset list reads what the map
    // shows. See the note on `tab` in ShowAssetLinkMixin.
    this.tab = this.tabIds.map;
  },
  beforeUnmount() {
    clearTimeout(this.parquetQueryTimer);
  },
  methods: {
    // The map is the whole stage, and the thumbnails sit in the Files tab.
    // Showing a thumbnail scrolls to them. Any other asset goes on the map.
    showAsset(asset) {
      if (this.isThumbnail(asset)) {
        const el = this.$el?.querySelector?.('.file-thumbnails');
        if (el) {
          el.scrollIntoView({ block: 'nearest' });
        }
        return;
      }
      this.selectedAssets = [asset];
    },
    zoomToBbox({ bbox, crs, crsDefinition }) {
      if (this.$refs.mapView?.zoomToBbox) {
        this.$refs.mapView.zoomToBbox(bbox, crs, crsDefinition);
      }
    },
    clearMapForQuery() {
      this.$refs.mapView?.clearForQuery?.();
    },
    restoreMapAfterQuery() {
      this.$refs.mapView?.restoreAfterQuery?.();
    },
    setIcebergView(view) {
      if (this.$refs.mapView?.setIcebergView) {
        this.$refs.mapView.setIcebergView(view);
      }
    },
    setParquetQuery(query) {
      if (this.$refs.mapView?.setParquetQuery) {
        this.$refs.mapView.setParquetQuery(query);
        return;
      }
      // MapView loads as its own chunk, which can resolve after the data
      // preview sends its first query. Hold the query for the map.
      this.pendingParquetQuery = { query };
      this.sendPendingParquetQuery();
    },
    sendPendingParquetQuery(tries = 40) {
      clearTimeout(this.parquetQueryTimer);
      if (!this.pendingParquetQuery) {
        return;
      }
      const map = this.$refs.mapView;
      if (map?.setParquetQuery) {
        const { query } = this.pendingParquetQuery;
        this.pendingParquetQuery = null;
        map.setParquetQuery(query);
      }
      else if (tries > 0) {
        this.parquetQueryTimer = setTimeout(() => this.sendPendingParquetQuery(tries - 1), 50);
      }
      else {
        this.pendingParquetQuery = null;
      }
    },
    highlightBbox({ bbox, crs, crsDefinition }) {
      if (this.$refs.mapView?.highlightBbox) {
        this.$refs.mapView.highlightBbox(bbox, crs, crsDefinition);
      }
    }
  }
});
</script>

<style lang="scss">
#stac-browser .item .file-thumbnails h2 {
  margin: 0 0 6px;
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--pb-ink-3);
}
</style>
