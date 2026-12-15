<template>
  <div :class="{cc: true, [cssStacType]: true, empty: !hasCatalogs && !hasItems}" :key="data.id">
    <section v-if="isCollection" class="hero-map">
      <MapView
        ref="mapView" :stac="data" :showQueries="showQueryOnMap" @query-shown="mapShowsQuery = $event"
        v-bind="mapData"
        @changed="dataChanged"
        @empty="handleEmptyMap" popover
        hideFootprint
        @mosaic="hasMosaic = $event"
        @scene-hover="sceneHover = $event"
        @scene-click="onSceneFootprintClick"
      />
    </section>
    <b-row>
      <b-col class="meta">
        <WidgetHook id="view-catalog-meta-start" />
        <section class="intro">
          <h2>{{ $t('description') }}</h2>
          <DeprecationNotice v-if="showDeprecation" :data="data" />
          <AnonymizedNotice v-if="data['anon:warning']" :warning="data['anon:warning']" />
          <ReadMore v-if="data.description" :lines="10" :text="$t('read.more')" :text-less="$t('read.less')">
            <Description :description="data.description" />
          </ReadMore>
          <Keywords v-if="Array.isArray(data.keywords) && data.keywords.length > 0" :keywords="data.keywords" class="mb-3" />
          <CollectionLink v-if="collectionLink" :link="collectionLink" />
          <section v-if="isCollection" class="metadata mb-4">
            <b-row v-if="licenses">
              <b-col md="4" class="label">{{ $t('catalog.license') }}</b-col>
              <b-col md="8" class="value"><span v-html="licenses" /></b-col>
            </b-row>
            <b-row v-if="temporalExtents">
              <b-col md="4" class="label">{{ $t('catalog.temporalExtent') }}</b-col>
              <b-col md="8" class="value"><span v-html="temporalExtents" /></b-col>
            </b-row>
          </section>
          <LinkList v-if="linkPosition === 'left'" :title="$t('additionalResources')" :links="additionalLinks" />
        </section>
        <section v-if="hasThumbnails" class="mb-4 thumbnail-section">
          <div class="thumbnail-header" @click="thumbnailOpen = !thumbnailOpen">
            <h3 class="mb-0">{{ $t('thumbnails') }}</h3>
            <BIconChevronDown v-if="!thumbnailOpen" />
            <BIconChevronUp v-else />
          </div>
          <b-collapse v-model="thumbnailOpen">
            <Thumbnails :thumbnails="thumbnails" class="mt-2" />
          </b-collapse>
        </section>
        <Assets v-if="hasAssets" :assets="assets" :shown="selectedReferences" @show-asset="showAsset" />
        <Assets v-if="hasItemAssets && !hasItems" :assets="itemAssets" :definition="true" />
        <div class="data-previews">
          <ParquetViewer
            v-if="hasAssets" v-model:showOnMap="showQueryOnMap" :showingQuery="mapShowsQuery" :assets="assets"
            :stac="data" :mapApi="sceneMapApi" :hasMosaic="hasMosaic"
            :sceneClick="sceneClick" :sceneHover="sceneHover"
            @zoom-to-bbox="zoomToBbox"
            @highlight-bbox="highlightBbox"
            @query-change="setParquetQuery" @query-start="clearMapForQuery"
            @query-failed="restoreMapAfterQuery"
          />
          <IcebergViewer
            v-if="hasAssets" v-model:showOnMap="showQueryOnMap" :showingQuery="mapShowsQuery" :assets="assets"
            @zoom-to-bbox="zoomToBbox"
            @highlight-bbox="highlightBbox" @page-change="setIcebergView" @query-start="clearMapForQuery" @query-failed="restoreMapAfterQuery"
          />
        </div>
        <Providers v-if="providers && isCollection" :providers="providers" />
        <MetadataGroups v-if="isCollection" class="mb-4" :type="data.type" :data="data" :ignoreFields="ignoredMetadataFields" />
        <LinkList v-if="linkPosition === 'right'" :title="$t('additionalResources')" :links="additionalLinks" />
        <WidgetHook id="view-catalog-meta-end" />
      </b-col>
      <CatalogRail v-if="!isCollection">
        <CompactLinkList v-if="linkPosition === 'rail'" :title="$t('additionalResources')" :links="additionalLinks" />
        <Providers v-if="providers" :providers="providers" />
        <MetadataGroups class="mb-4" :type="data.type" :data="data" :ignoreFields="ignoredMetadataFields" />
      </CatalogRail>
      <b-col class="catalogs-container" v-if="hasCatalogs">
        <WidgetHook id="view-catalog-catalogs-start" />
        <Catalogs
          :apiSearch="hasApiCollections" :catalogs="catalogs" :hasMore="hasMore"
          showControls
          @load-more="loadMoreCollections" @search="searchCollections"
          :loading="Boolean(loadingCollections) || loadingNextCollectionsPage" :loadingMore="loadingCollections === 'more' || loadingNextCollectionsPage"
        />
        <WidgetHook id="view-catalog-catalogs-end" />
      </b-col>
      <b-col class="items-container" v-if="hasItems || hasItemAssets">
        <WidgetHook id="view-catalog-items-start" />
        <Items
          :stac="data" :items="items" :api="hasApiItems" allowFilter
          showControls :showFilters="showFilters" :apiFilters="filters"
          :pagination="itemPages" :loading="apiItemsLoading"
          :count="apiItemsNumberMatched"
          @paginate="paginateItems" @filter-items="filterItems"
          @filters-shown="filtersShown"
        />
        <Assets v-if="hasItemAssets" :assets="itemAssets" :definition="true" />
        <WidgetHook id="view-catalog-items-end" />
      </b-col>
    </b-row>
  </div>
</template>

<script>
import { defineComponent, defineAsyncComponent } from 'vue';
import { mapState, mapGetters } from 'vuex';
import CatalogRail from '../components/CatalogRail.vue';
import Catalogs from '../components/Catalogs.vue';
import Description from '../components/Description.vue';
import Items from '../components/Items.vue';
import ReadMore from "../components/ReadMore.vue";
import ShowAssetLinkMixin from '../components/ShowAssetLinkMixin';
import StacFieldsMixin from '../components/StacFieldsMixin';
import { formatLicense, formatTemporalExtents } from '@radiantearth/stac-fields/formatters';
import BIconChevronDown from '~icons/bi/chevron-down';
import BIconChevronUp from '~icons/bi/chevron-up';
import Utils from '../utils';
import { hasText, isObject, size } from 'stac-js/src/utils.js';
import { addSchemaToDocument, createCatalogSchema } from '../schema-org';
import { ItemCollection } from 'stac-js';
import DeprecationMixin from '../components/DeprecationMixin.js';
import { BCollapse } from 'bootstrap-vue-next';
import { getIgnoredFields } from '../ignored-metadata.js';
import { fetchQueryablesForLink, fetchSortablesForLink } from '../store/utils';

export default defineComponent({
  name: "Catalog",
  components: {
    AnonymizedNotice: defineAsyncComponent(() => import('../components/AnonymizedNotice.vue')),
    Assets: defineAsyncComponent(() => import('../components/Assets.vue')),
    BCollapse,
    BIconChevronDown,
    BIconChevronUp,
    CatalogRail,
    Catalogs,
    CollectionLink: defineAsyncComponent(() => import('../components/CollectionLink.vue')),
    CompactLinkList: defineAsyncComponent(() => import('../components/CompactLinkList.vue')),
    DeprecationNotice: defineAsyncComponent(() => import('../components/DeprecationNotice.vue')),
    Description,
    Items,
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
    StacFieldsMixin({ formatLicense, formatTemporalExtents }),
    DeprecationMixin
  ],
  data() {
    return {
      // The "Show on map" box of the data previews, which both previews share.
      showQueryOnMap: false,
      // The map draws a query result now, in place of the tiles.
      mapShowsQuery: false,
      thumbnailOpen: false,
      // The tile service renders a mosaic of this collection, which the map
      // reports once it has resolved one.
      hasMosaic: false,
      // A click on a scene footprint the search drew: the scenes under the
      // pointer, and a sequence number so two clicks on one scene are two
      // events. `sceneHover` is the same list as the pointer moves.
      sceneClick: null,
      sceneHover: [],
      filters: {},
      loadingCollections: null,
      isSearchingCollections: false,
      currentSearchRequestId: 0,
    };
  },
  computed: {
    // What the scene-search panel may ask of the map. The panel never touches
    // a MapLibre map itself, and this is the whole of what it can do to one:
    // draw the footprints of its answer, add and remove a scene, and go to a
    // box. Built once; each call reads the map view as it stands.
    sceneMapApi() {
      return {
        getBounds: () => this.$refs.mapView?.getBoundsArray?.() ?? null,
        setFootprints: geojson => this.$refs.mapView?.setSceneFootprints?.(geojson),
        // The panel reports a scene it could not draw, so an absent map is an
        // error here rather than a silent no-op, unlike its siblings.
        addScene: (scene) => {
          const add = this.$refs.mapView?.addSceneLayer;
          if (!add) {return Promise.reject(new Error('The page has no map to draw a scene on'));}
          return add.call(this.$refs.mapView, scene);
        },
        removeScene: id => Boolean(this.$refs.mapView?.removeSceneLayer?.(id)),
        hasScene: id => Boolean(this.$refs.mapView?.hasSceneLayer?.(id)),
        clearScenes: () => this.$refs.mapView?.clearSceneLayers?.(),
        zoomToBbox: bbox => this.$refs.mapView?.zoomToBbox?.(bbox, 'EPSG:4326'),
      };
    },
    ...mapState(['data', 'apiCatalogPriority', 'apiItemsLink', 'apiItemsPagination', 'apiItemsNumberMatched', 'nextCollectionsLink', 'stateQueryParameters']),
    ...mapGetters(['catalogs', 'collectionLink', 'isApiChildrenLoading', 'isCollection', 'items', 'getApiItemsLoading', 'parentLink', 'rootLink']),
    ignoredMetadataFields() {
      return getIgnoredFields(this.data, 'CatalogLike');
    },
    cssStacType() {
      if (hasText(this.data?.type)) {
        return this.data?.type.toLowerCase();
      }
      return null;
    },
    showFilters() {
      return Boolean(this.stateQueryParameters.itemFilterOpen);
    },
    linkPosition() {
      if (this.additionalLinks.length === 0) {
        return null;
      }
      // A catalog page shows the links in the side rail.
      if (!this.isCollection) {
        return "rail";
      }
      if (this.isCollection || !this.hasThumbnails) {
        return "right";
      }
      else {
        return "left";
      }
    },
    apiItemsLoading() {
      return this.getApiItemsLoading(this.data);
    },
    hasMore() {
      return this.apiCatalogPriority !== 'childs' && Boolean(this.nextCollectionsLink);
    },
    loadingNextCollectionsPage() {
      // Pages may also be loading through other components, e.g. the tree
      return this.isApiChildrenLoading(this.data);
    },
    licenses() {
      if (this.data.license) {
        return this.formatLicense(this.data.license, null, null, this.data);
      }
      return null;
    },
    providers() {
      let providers = [];
      if (Array.isArray(this.data.providers) && this.data.providers.length > 0) {
        providers = this.data.providers;
      }
      else if (this.isCollection && isObject(this.data.summaries) && Array.isArray(this.data.summaries.providers)) {
        providers = this.data.summaries.providers;
      }
      return providers.length > 0 ? providers : null;
    },
    temporalExtents() {
      if (this.isCollection && this.data.extent.temporal.interval.length > 0) {
        let extents = this.data.extent.temporal.interval;
        if (extents.length > 1) {
          // Remove union temporal extent in favor of more concrete extents
          extents = extents.slice(1);
        }
        return this.formatTemporalExtents(extents);
      }
      return null;
    },
    hasItemAssets() {
      return this.itemAssets.length > 0;
    },
    itemAssets() {
      if (!this.data || !isObject(this.data.item_assets)) {
        return [];
      }
      return Object.values(this.data.item_assets);
    },
    itemPages() {
      let pages = Object.assign({}, this.apiItemsPagination);
      // If first link is not available, add the items link as first link
      if (!pages.first && this.data && this.apiItemsLink && this.apiItemsLink.rel !== 'items') {
        pages.first = Utils.addFiltersToLink(this.data.getApiItemsLink(), this.filters);
      }
      return pages;
    },
    hasApiItems() {
      return Boolean(this.apiItemsLink);
    },
    hasApiCollections() {
      return Boolean(this.data.getApiCollectionsLink()) && this.apiCatalogPriority !== 'childs';
    },
    hasItems() {
      return this.items.length > 0 || this.hasApiItems;
    },
    hasCatalogs() {
      return this.catalogs.length > 0 || this.hasApiCollections || this.isSearchingCollections;
    },
    mapData() {
      const data = {};
      if (this.selectedAssets.length > 0) {
        data.assets = this.selectedAssets;
      }
      else {
        const items = this.items.filter(item => item.type === 'Feature');
        if (items.length > 0) {
          data.children = new ItemCollection({
            type: 'FeatureCollection',
            features: items
          });
        }
      }
      return data;
    }
  },
  watch: {
    data: {
      immediate: true,
      async handler(newData, oldData) {
        try {
          let schema = createCatalogSchema(newData, [this.parentLink, this.rootLink], this.$store);
          addSchemaToDocument(document, schema);
        } catch (error) {
          console.error(error);
        }

        if (!newData?.isCollection) {
          return;
        }
        if (oldData?.id === newData?.id) {
          return;
        }

        // Carry the collection search over into the item filters, but only
        // when the user explicitly jumped here from the collection search
        // results (clicking a link there arms the one-shot flag), so that
        // plain browsing is not affected by unrelated leftover filters.
        if (!this.$store.state.search.carryOnNextNavigation) {
          return;
        }
        this.$store.commit('search/setCarryOnNextNavigation', false);

        if (this.$store.getters['search/hasCollectionSearchCriteria']) {
          // In-collection item search is Features, not item-search
          await this.$store.dispatch('search/carryToItemSearch', {
            collection: newData,
            fetchQueryables: (collection) => fetchQueryablesForLink(this.$store, collection.getQueryablesLink?.()),
            fetchSortables: (collection) => fetchSortablesForLink(this.$store, collection.getSortablesLink?.()),
            targetType: 'Items',
          });

          this.filters = this.$store.getters['search/itemSearchParams'];
          // Open the filter panel so that the user can see which filters are
          // applied to the item list instead of filtering it silently
          this.$store.commit('updateState', {type: 'itemFilterOpen', value: 1});
        }
      }
    }
  },
  methods: {
    filtersShown(show) {
      this.$store.commit('updateState', {type: 'itemFilterOpen', value: show ? 1 : null});
    },
    async loadMoreCollections() {
      const requestId = this.currentSearchRequestId;
      this.loadingCollections = "more";
      try {
        const params = {
          show: true,
          searching: this.isSearchingCollections
        };
        if (this.isSearchingCollections) {
          params.searchRequestId = requestId;
        }
        await this.$store.dispatch('loadNextApiCollections', {
          ...params
        });
      } catch (error) {
        this.$store.commit('showGlobalError', {
          error,
          message: this.$t('errors.loadApiCollectionsFailed')
        });
      } finally {
        if (requestId === this.currentSearchRequestId && this.loadingCollections === 'more') {
          this.loadingCollections = null;
        }
      }
    },
    async searchCollections(searchTerms) {
      this.loadingCollections = "all";
      this.isSearchingCollections = size(searchTerms) > 0;
      // Increment request ID to invalidate any in-flight requests from previous searches
      const requestId = ++this.currentSearchRequestId;
      try {
        await this.$store.dispatch('loadNextApiCollections', {
          stac: this.data, show: true, q: searchTerms, searching: this.isSearchingCollections, searchRequestId: requestId
        });
      } catch (error) {
        this.$store.commit('showGlobalError', {
          error,
          message: this.$t('errors.loadApiCollectionsFailed')
        });
      } finally {
        if (requestId === this.currentSearchRequestId && this.loadingCollections === 'all') {
          this.loadingCollections = null;
        }
      }
    },
    async paginateItems(link) {
      try {
        await this.$store.dispatch('loadApiItems', {link, show: true, filters: this.filters});
      } catch (error) {
        this.$store.commit('showGlobalError', {
          error,
          message: this.$t('errors.loadItems')
        });
      }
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
    onSceneFootprintClick(ids) {
      this.sceneClick = { ids, seq: (this.sceneClick?.seq ?? 0) + 1 };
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
    },
    async filterItems(filters, reset) {
      this.filters = filters;
      if (reset) {
        this.$store.commit('resetApiItems', this.data.getApiItemsLink());
      }
      try {
        await this.$store.dispatch('loadApiItems', {link: this.data.getApiItemsLink(), show: true, filters});
      } catch (error) {
        let msg = reset ? this.$t('errors.loadItems') : this.$t('errors.loadFilteredItems');
        this.$store.commit('showGlobalError', {
          error,
          message: msg
        });
      }
    }
  }
});
</script>

<style lang="scss">
@import 'bootstrap/scss/mixins';
@import "../theme/variables.scss";
@import "../theme/mixins.scss";

#stac-browser .cc {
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
    .map-textcontrol {
      top: 160px;
    }
  }

  .meta {
    min-width: 100%;
    margin-bottom: var(--sb-block-gap);
  }
  &.collection .meta {
    min-width: 33%;
    margin-bottom: 0;
  }

  @include media-breakpoint-up(lg) {
    &.collection.empty .meta {
      column-count: 2;

      > section {
        break-inside: avoid;
      }

      // A data preview stays in the second column. Multi-column layout balances
      // its columns by height, so expanding an asset used to push the preview
      // from under the assets into the other column. A grid pins it. Only a
      // collection with a preview takes this layout. The others keep the two
      // balanced columns, because a grid would leave their second column empty.
      &:has(> .data-previews > section) {
        column-count: auto;
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        column-gap: 1rem;
        row-gap: 0;
        align-items: start;

        > * {
          grid-column: 1;
        }

        // Spans more rows than the column holds, so the preview sits beside
        // all of them. Empty rows are zero tall, and row-gap is 0 to keep them so.
        > .data-previews {
          grid-column: 2;
          grid-row: 1 / span 20;
        }
      }
    }
  }

  @include media-breakpoint-up(xl) {
    &.catalog .meta {
      display: flex;
      flex-direction: row;
      flex-wrap: wrap;
      gap: 30px;

      > section {
        flex-basis: 0;
        flex-grow: 1;
        max-width: 100%;
        min-width: 40%;
      }
    }
  }

  @include media-breakpoint-down(lg) {
    > .row {
      > .meta,
      > .items-container,
      > .catalogs-container {
        min-width: 100%;
      }

      > .meta {
        order: 1;
        margin-bottom: var(--sb-block-gap);
      }
      > .items-container {
        order: 2;
      }
      > .catalogs-container {
        order: 3;
      }
    }
  }

  .thumbnail-section {
    .thumbnail-header {
      @include section-header;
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
