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
          :assets="selectedAssets" externalStyleControl hoverCard placeSearch
          @changed="dataChanged"
          @area-drawn="onAreaDrawn" @draw-cancel="cancelDraw"
          @area-edited="onAreaEdited" @edit-ended="onEditEnded"
          @filter-area="filterToArea" @edit-area="editSearchArea"
          @feature-hover="onFeatureHover"
        />
      </template>
      <template #drawer>
        <div v-if="hasAssets" class="data-previews">
          <ParquetViewer
            ref="parquetViewer"
            v-model:showOnMap="showQueryOnMap" :showingQuery="mapShowsQuery" :assets="assets"
            :mapApi="previewMapApi" :columnDescriptions="columnDescriptions"
            :drawing="drawing && drawingSource === 'parquet'"
            :drawingTool="drawingSource === 'parquet' ? drawingTool : null"
            :editing="editing && editingSource === 'parquet'"
            :hoveredFeature="hoveredFeatureFor('parquet')"
            @zoom-to-bbox="zoomToBbox"
            @highlight-bbox="highlightBbox"
            @query-start="clearMapForQuery"
            @query-failed="restoreMapAfterQuery"
            @rows-change="onRowsChange('parquet', $event)"
            @area-overlay="onAreaOverlay('parquet', $event)"
            @copy-overlay="onAreaOverlay('parquet-copy', $event)"
            @vue:unmounted="forgetArea('parquet'); forgetArea('parquet-copy')"
            @request-show-on-map="onRequestShowOnMap"
            @draw-area="startDraw('parquet', $event)"
            @zoom-to-results="zoomToResults"
            @highlight-feature="onHighlightFeature"
          />
          <IcebergViewer
            ref="icebergViewer"
            v-model:showOnMap="showQueryOnMap" :showingQuery="mapShowsQuery" :assets="assets"
            :mapApi="previewMapApi" :columnDescriptions="columnDescriptions"
            :drawing="drawing && drawingSource === 'iceberg'"
            :drawingTool="drawingSource === 'iceberg' ? drawingTool : null"
            :editing="editing && editingSource === 'iceberg'"
            :hoveredFeature="hoveredFeatureFor('iceberg')"
            @zoom-to-bbox="zoomToBbox"
            @highlight-bbox="highlightBbox" @query-start="clearMapForQuery" @query-failed="restoreMapAfterQuery"
            @rows-change="onRowsChange('iceberg', $event)"
            @area-overlay="onAreaOverlay('iceberg', $event)"
            @copy-overlay="onAreaOverlay('iceberg-copy', $event)"
            @vue:unmounted="forgetArea('iceberg'); forgetArea('iceberg-copy')"
            @request-show-on-map="onRequestShowOnMap"
            @draw-area="startDraw('iceberg', $event)"
            @zoom-to-results="zoomToResults"
            @highlight-feature="onHighlightFeature"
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
import QueryMapMixin from './QueryMapMixin';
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
    ShowAssetLinkMixin,
    QueryMapMixin
  ],
  computed: {
    // What the data previews may ask of the map. The extent chip reads the
    // view through it, which is all a preview needs of a map on an item page.
    previewMapApi() {
      return {
        getBounds: () => this.$refs.mapView?.getBoundsArray?.() ?? null,
        styleFields: () => this.$refs.mapView?.queryStyleFields?.() ?? [],
        // The live extent filter follows the camera, so it hears about every
        // view the camera settles in. Returns the unsubscribe, or null when
        // the page has no map yet. A no-op unsubscribe read as a live
        // subscription, and the filter then never heard the camera at all.
        onSettled: handler => this.$refs.mapView?.onSettled?.(handler) ?? null,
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
    this.stopPendingRows();
  },
  methods: {
    // The data previews, which QueryMapMixin drives. They are this page's own
    // template refs, so naming them is the page's job.
    previewFor(format) {
      return format === 'iceberg' ? this.$refs.icebergViewer : this.$refs.parquetViewer;
    },
    previewRefs() {
      return [this.$refs.parquetViewer, this.$refs.icebergViewer].filter(Boolean);
    },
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
