<template>
  <div class="item" :key="data.id">
    <section class="hero-map">
      <b-card no-body class="maps-preview">
        <!-- eslint-disable-next-line vue/no-unused-refs -- read by ShowAssetLinkMixin.showAsset() -->
        <b-tabs v-model="tab" ref="tabs" card pills vertical end>
          <b-tab :title="$t('map')" :id="tabIds.map" no-body>
            <MapView
              ref="mapView" :stac="data" :assets="selectedAssets" :icebergSnapshots="icebergSnapshots"
              @select-snapshot="selectIcebergSnapshot" @show-tiles="showIcebergTiles" @changed="dataChanged" @empty="handleEmptyMap"
            />
          </b-tab>
          <b-tab v-if="hasThumbnails" :id="tabIds.thumbnails" :title="$t('thumbnails')" no-body>
            <Thumbnails :thumbnails="thumbnails" />
          </b-tab>
        </b-tabs>
      </b-card>
    </section>
    <b-row>
      <b-col class="left">
        <WidgetHook id="view-item-primary-start" />
        <Assets v-if="hasAssets" :assets="assets" :shown="selectedReferences" @show-asset="showAsset" autoExpand />
        <ParquetViewer
          v-if="hasAssets" ref="parquetViewer" :assets="assets" @zoom-to-bbox="zoomToBbox"
          @highlight-bbox="highlightBbox"
          @query-change="setParquetQuery" @query-start="clearMapForQuery"
          @query-failed="restoreMapAfterQuery"
        />
        <IcebergViewer
          v-if="hasAssets" ref="icebergViewer" :assets="assets" @zoom-to-bbox="zoomToBbox"
          @highlight-bbox="highlightBbox" @page-change="setIcebergView" @query-start="clearMapForQuery" @query-failed="restoreMapAfterQuery"
          @snapshots-change="icebergSnapshots = $event"
        />
        <LinkList v-if="additionalLinks.length > 0" :title="$t('additionalResources')" :links="additionalLinks" />
        <WidgetHook id="view-item-primary-end" />
      </b-col>
      <b-col class="right">
        <WidgetHook id="view-item-secondary-start" />
        <section class="intro">
          <h2 v-if="data.properties.description">{{ $t('description') }}</h2>
          <DeprecationNotice v-if="showDeprecation" :data="data" />
          <AnonymizedNotice v-if="data.properties['anon:warning']" :warning="data.properties['anon:warning']" />
          <ReadMore v-if="data.properties.description" :lines="10" :text="$t('read.more')" :text-less="$t('read.less')">
            <Description :description="data.properties.description" />
          </ReadMore>
          <Keywords v-if="Array.isArray(data.properties.keywords) && data.properties.keywords.length > 0" :keywords="data.properties.keywords" class="mb-3" />
        </section>
        <CollectionLink v-if="collectionLink" :link="collectionLink" />
        <Providers v-if="data.properties.providers" :providers="data.properties.providers" />
        <MetadataGroups :data="data" type="Item" :ignoreFields="ignoredMetadataFields" />
        <WidgetHook id="view-item-secondary-end" />
      </b-col>
    </b-row>
  </div>
</template>

<script>
import { defineComponent, defineAsyncComponent } from 'vue';
import { mapState, mapGetters } from 'vuex';
import { BTab, BTabs, BCard } from 'bootstrap-vue-next';
import Description from '../components/Description.vue';
import ReadMore from "../components/ReadMore.vue";
import ShowAssetLinkMixin from '../components/ShowAssetLinkMixin';
import DeprecationMixin from '../components/DeprecationMixin';
import { addSchemaToDocument, createItemSchema } from '../schema-org';
import { getIgnoredFields } from '../ignored-metadata.js';

export default defineComponent({
  name: "Item",
  components: {
    BTab,
    BTabs,
    BCard,
    AnonymizedNotice: defineAsyncComponent(() => import('../components/AnonymizedNotice.vue')),
    Assets: defineAsyncComponent(() => import('../components/Assets.vue')),
    CollectionLink: defineAsyncComponent(() => import('../components/CollectionLink.vue')),
    Description,
    DeprecationNotice: defineAsyncComponent(() => import('../components/DeprecationNotice.vue')),
    Keywords: defineAsyncComponent(() => import('../components/Keywords.vue')),
    LinkList: defineAsyncComponent(() => import('../components/LinkList.vue')),
    MapView: defineAsyncComponent(() => import('../components/MapView.vue')),
    MetadataGroups: defineAsyncComponent(() => import('../components/MetadataGroups.vue')),
    Providers: defineAsyncComponent(() => import('../components/Providers.vue')),
    ReadMore,
    Thumbnails: defineAsyncComponent(() => import('../components/Thumbnails.vue')),
    IcebergViewer: defineAsyncComponent(() => import('../components/IcebergViewer.vue')),
    ParquetViewer: defineAsyncComponent(() => import('../components/ParquetViewer.vue'))
  },
  mixins: [
    ShowAssetLinkMixin,
    DeprecationMixin
  ],
  data() {
    return {
      // The snapshots of the Iceberg table in the data preview, for the map's picker.
      icebergSnapshots: null,
    };
  },
  computed: {
    ...mapState(['data']),
    ...mapGetters(['collectionLink', 'parentLink']),
    ignoredMetadataFields() {
      return getIgnoredFields(this.data);
    }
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
  methods: {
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
    selectIcebergSnapshot(id, options) {
      this.$refs.icebergViewer?.selectSnapshot?.(id, options);
    },
    // The map's snapshot picker asked for the tiles again. A query in either
    // data preview hides the tiles, so both queries are cleared.
    showIcebergTiles() {
      this.$refs.icebergViewer?.clearQuery?.();
      this.$refs.parquetViewer?.clearQuery?.();
    },
    setIcebergView(view) {
      if (this.$refs.mapView?.setIcebergView) {
        this.$refs.mapView.setIcebergView(view);
      }
    },
    setParquetQuery(query) {
      if (this.$refs.mapView?.setParquetQuery) {
        this.$refs.mapView.setParquetQuery(query);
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
@import 'bootstrap/scss/mixins';
@import "../theme/variables.scss";

#stac-browser .item {
  .hero-map {
    margin: -155px (-$block-gap) $block-gap;

    .map {
      height: 555px;
    }

    .maplibregl-ctrl-top-right {
      top: 150px;
    }

    // The notice sits at the top left of the map, which the site header
    // covers in the hero layout. Push it down by the same offset, or the
    // reason a layer does not draw never reaches the screen.
    .map-textcontrol,
    .map-snapshotpicker {
      top: 160px;
    }

    // The hero map is pulled up underneath the site header (z-index 10),
    // which would otherwise cover the map/thumbnails tab pills and block
    // clicks on them. Push the pills below the header, mirroring the
    // offset applied to the MapLibre controls above.
    .tabs .card-header {
      padding-top: 150px;
    }
  }

  .left, .right {
    max-width: 50%;
    @include media-breakpoint-down(md) {
      max-width: 100%;
      min-width: 100%;
    }
  }

  .metadata .card-columns {
    column-count: 1;

    &:not(.count-1) {
      @include media-breakpoint-up(xxxl) {
        column-count: 2;
      }
    }
  }
}
</style>
