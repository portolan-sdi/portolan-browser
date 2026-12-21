<template>
  <div :class="{cc: true, [cssStacType]: true, empty: !hasCatalogs && !hasItems}" :key="data.id">
    <SplitLayout v-if="isCollection" :panelLabel="$t('panel.label')" :stageLabel="$t('panel.mapLabel')">
      <template #panel>
        <EntityPanel
          :data="data" :assets="assets" :shown="selectedReferences"
          :additionalLinks="additionalLinks"
          :hasItems="hasItems" :hasFileExtras="hasThumbnails || (hasItemAssets && !hasItems)" :collectionLink="collectionLink"
          :childrenLabel="hasCatalogs ? childrenLabel : null" isPageEntity
          @show-asset="showAsset"
        >
          <template #start>
            <WidgetHook id="view-catalog-meta-start" />
          </template>
          <template #files-end>
            <section v-if="hasThumbnails" class="file-thumbnails">
              <h2>{{ $t('thumbnails') }}</h2>
              <Thumbnails :thumbnails="thumbnails" />
            </section>
            <Assets v-if="hasItemAssets && !hasItems" :assets="itemAssets" :definition="true" />
          </template>
          <template #children>
            <div class="catalogs-container">
              <WidgetHook id="view-catalog-catalogs-start" />
              <Catalogs
                rows :apiSearch="hasApiCollections" :catalogs="catalogs" :hasMore="hasMore"
                showControls
                @load-more="loadMoreCollections" @search="searchCollections"
                :loading="Boolean(loadingCollections) || loadingNextCollectionsPage" :loadingMore="loadingCollections === 'more' || loadingNextCollectionsPage"
              />
              <WidgetHook id="view-catalog-catalogs-end" />
            </div>
          </template>
          <template #items>
            <WidgetHook id="view-catalog-items-start" />
            <Items
              :stac="data" :items="items" :api="hasApiItems" allowFilter
              enforceView="list"
              showControls :showFilters="showFilters" :apiFilters="filters"
              :pagination="itemPages" :loading="apiItemsLoading"
              :count="apiItemsNumberMatched"
              @paginate="paginateItems" @filter-items="filterItems"
              @filters-shown="filtersShown"
            />
            <Assets v-if="hasItemAssets" :assets="itemAssets" :definition="true" />
            <WidgetHook id="view-catalog-items-end" />
          </template>
          <template #end>
            <WidgetHook id="view-catalog-meta-end" />
          </template>
        </EntityPanel>
      </template>
      <template #stage>
        <MapView
          ref="mapView" :stac="data" :showQueries="showQueryOnMap" @query-shown="mapShowsQuery = $event"
          v-bind="mapData"
          @changed="dataChanged"
          popover hideFootprint externalStyleControl hoverCard
          :areaSearchPending="areaSearchPending" :areaSearchBusy="areaSearchBusy"
          @mosaic="hasMosaic = $event"
          @scene-hover="sceneHover = $event"
          @scene-click="onSceneFootprintClick"
          @camera-idle="onCameraIdle" @search-area="searchThisArea"
          @area-drawn="onAreaDrawn" @draw-cancel="cancelDraw"
          @feature-hover="onFeatureHover"
        />
      </template>
      <template #drawer>
        <div v-if="hasAssets" class="data-previews">
          <ParquetViewer
            ref="parquetViewer"
            v-model:showOnMap="showQueryOnMap" :showingQuery="mapShowsQuery" :assets="assets"
            :stac="data" :mapApi="sceneMapApi" :hasMosaic="hasMosaic"
            :sceneClick="sceneClick" :sceneHover="sceneHover"
            :drawing="drawing && drawingSource === 'parquet'" :hoveredFeature="hoveredFeature"
            @zoom-to-bbox="zoomToBbox"
            @highlight-bbox="highlightBbox"
            @query-change="setParquetQuery" @query-start="clearMapForQuery"
            @query-failed="restoreMapAfterQuery"
            @rows-change="onRowsChange('parquet', $event)"
            @extent-state="onExtentState('parquet', $event)"
            @vue:unmounted="forgetExtentState('parquet')"
            @request-show-on-map="onRequestShowOnMap"
            @draw-area="startDraw('parquet', $event)"
            @zoom-to-results="zoomToResults"
            @highlight-feature="onHighlightFeature"
          />
          <IcebergViewer
            ref="icebergViewer"
            v-model:showOnMap="showQueryOnMap" :showingQuery="mapShowsQuery" :assets="assets"
            :mapApi="sceneMapApi"
            :drawing="drawing && drawingSource === 'iceberg'" :hoveredFeature="hoveredFeature"
            @zoom-to-bbox="zoomToBbox"
            @highlight-bbox="highlightBbox" @page-change="setIcebergView" @query-start="clearMapForQuery" @query-failed="restoreMapAfterQuery"
            @rows-change="onRowsChange('iceberg', $event)"
            @extent-state="onExtentState('iceberg', $event)"
            @vue:unmounted="forgetExtentState('iceberg')"
            @request-show-on-map="onRequestShowOnMap"
            @draw-area="startDraw('iceberg', $event)"
            @zoom-to-results="zoomToResults"
            @highlight-feature="onHighlightFeature"
          />
        </div>
      </template>
    </SplitLayout>

    <SplitLayout v-else wide :panelLabel="$t('panel.label')" :stageLabel="$t('panel.childrenLabel')">
      <template #panel>
        <div class="catalog-panel">
          <WidgetHook id="view-catalog-meta-start" />
          <div class="head">
            <span v-if="logo" class="logo-tile">
              <AuthImage :src="logo.getAbsoluteUrl()" :alt="logo.title || ''" />
            </span>
            <h1 :title="title">{{ title }}</h1>
            <div v-if="catalogByLine" class="by-line">{{ catalogByLine }}</div>
          </div>
          <DeprecationNotice v-if="showDeprecation" :data="data" />
          <AnonymizedNotice v-if="data['anon:warning']" :warning="data['anon:warning']" />
          <ReadMore v-if="data.description" :lines="6" :text="$t('read.more')" :text-less="$t('read.less')" class="intro">
            <Description :description="data.description" />
          </ReadMore>
          <Keywords v-if="Array.isArray(data.keywords) && data.keywords.length > 0" :keywords="data.keywords" />
          <CollectionLink v-if="collectionLink" :link="collectionLink" />
          <div class="panel-actions">
            <FavoriteToggle :source="data" labelled />
            <ResourceLinks :stac="data" />
          </div>

          <Disclosure :title="$t('panel.moreDetails')" class="details">
            <Assets v-if="hasAssets" :assets="assets" :shown="selectedReferences" @show-asset="showAsset" />
            <Providers v-if="providers" :providers="providers" />
            <MetadataGroups :type="data.type" :data="data" :ignoreFields="ignoredMetadataFields" />
            <LinkList v-if="additionalLinks.length > 0" :title="$t('additionalResources')" :links="additionalLinks" />
          </Disclosure>
          <WidgetHook id="view-catalog-meta-end" />
        </div>
      </template>
      <template #stage>
        <div class="child-stage">
          <SegmentedControl
            v-if="hasCatalogs && (hasItems || hasItemAssets)" v-model="childTab" small
            class="child-switch" :label="$t('panel.sections')" :options="childOptions"
          />
          <div v-if="hasCatalogs" v-show="childTab === 'catalogs'" id="catalog-children" class="catalogs-container">
            <WidgetHook id="view-catalog-catalogs-start" />
            <Catalogs
              tiles
              :apiSearch="hasApiCollections" :catalogs="catalogs" :hasMore="hasMore"
              showControls
              @load-more="loadMoreCollections" @search="searchCollections"
              :loading="Boolean(loadingCollections) || loadingNextCollectionsPage" :loadingMore="loadingCollections === 'more' || loadingNextCollectionsPage"
            />
            <WidgetHook id="view-catalog-catalogs-end" />
          </div>
          <div v-if="hasItems || hasItemAssets" v-show="!hasCatalogs || childTab === 'items'" id="catalog-items" class="items-container">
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
          </div>
        </div>
      </template>
    </SplitLayout>
  </div>
</template>

<script>
import { defineComponent, defineAsyncComponent } from 'vue';
import { mapState, mapGetters } from 'vuex';
import AuthImage from '../components/AuthImage.vue';
import Catalogs from '../components/Catalogs.vue';
import Disclosure from '../components/layout/Disclosure.vue';
import EntityPanel from '../components/panel/EntityPanel.vue';
import ResourceLinks from '../components/panel/ResourceLinks.vue';
import FavoriteToggle from '../components/layout/FavoriteToggle.vue';
import SegmentedControl from '../components/layout/SegmentedControl.vue';
import SplitLayout from '../components/layout/SplitLayout.vue';
import Description from '../components/Description.vue';
import Items from '../components/Items.vue';
import ReadMore from "../components/ReadMore.vue";
import ShowAssetLinkMixin from '../components/ShowAssetLinkMixin';
import QueryMapMixin from './QueryMapMixin';
import Utils from '../utils';
import { hasText, isObject, size } from 'stac-js/src/utils.js';
import { addSchemaToDocument, createCatalogSchema } from '../schema-org';
import { ItemCollection } from 'stac-js';
import DeprecationMixin from '../components/DeprecationMixin.js';
import { getIgnoredFields } from '../ignored-metadata.js';
import { getDisplayTitle } from '../models/stac';
import { byLineParts, byLineText, formatDay } from '../utils/providers';
import { childrenAreCollections } from '../utils/stacInfo';
import { fetchQueryablesForLink, fetchSortablesForLink } from '../store/utils';

export default defineComponent({
  name: "Catalog",
  components: {
    AnonymizedNotice: defineAsyncComponent(() => import('../components/AnonymizedNotice.vue')),
    Assets: defineAsyncComponent(() => import('../components/Assets.vue')),
    AuthImage,
    Catalogs,
    CollectionLink: defineAsyncComponent(() => import('../components/CollectionLink.vue')),
    DeprecationNotice: defineAsyncComponent(() => import('../components/DeprecationNotice.vue')),
    Description,
    Disclosure,
    EntityPanel,
    Items,
    Keywords: defineAsyncComponent(() => import('../components/Keywords.vue')),
    LinkList: defineAsyncComponent(() => import('../components/LinkList.vue')),
    MapView: defineAsyncComponent(() => import('../components/MapView.vue')),
    MetadataGroups: defineAsyncComponent(() => import('../components/MetadataGroups.vue')),
    Providers: defineAsyncComponent(() => import('../components/Providers.vue')),
    ReadMore,
    FavoriteToggle,
    ResourceLinks,
    SegmentedControl,
    SplitLayout,
    Thumbnails: defineAsyncComponent(() => import('../components/Thumbnails.vue')),
    IcebergViewer: defineAsyncComponent(() => import('../components/IcebergViewer.vue')),
    ParquetViewer: defineAsyncComponent(() => import('../components/ParquetViewer.vue'))
  },
  mixins: [
    ShowAssetLinkMixin,
    DeprecationMixin,
    QueryMapMixin
  ],
  data() {
    return {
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
    ...mapState(['data', 'apiCatalogPriority', 'apiItemsLink', 'apiItemsPagination', 'apiItemsNumberMatched', 'nextCollectionsLink', 'stateQueryParameters', 'uiLanguage']),
    ...mapGetters(['catalogs', 'collectionLink', 'getStac', 'isApiChildrenLoading', 'isCollection', 'items', 'getApiItemsLoading', 'parentLink', 'root', 'rootLink']),
    ...mapGetters('registry', ['entryForUrl']),
    title() {
      return getDisplayTitle(this.data);
    },
    logo() {
      return Utils.getIcon(this.data) || null;
    },
    catalogByLine() {
      const isRoot = this.root && this.root.getAbsoluteUrl?.() === this.data.getAbsoluteUrl?.();
      const entry = isRoot ? this.entryForUrl(this.data.getAbsoluteUrl()) : null;
      const parts = byLineParts(this.providers, entry);
      return byLineText(this.$t, parts, formatDay(this.data.getMetadata?.('updated'), this.uiLanguage));
    },
    childrenLabel() {
      const collections = childrenAreCollections(this.catalogs, this.getStac);
      return this.$t(collections ? 'panel.tabs.collections' : 'panel.tabs.catalogs');
    },
    // Collections or items, on a catalog that has both. The URL carries the
    // choice, so the Items view of such a catalog is a link.
    childTab: {
      get() {
        // A shared or copied URL can name the items tab on a catalog that has
        // no items. The switch then does not render either, so fall back,
        // rather than leave an empty stage with no control to leave it.
        if (!(this.hasItems || this.hasItemAssets)) {
          return 'catalogs';
        }
        return this.stateQueryParameters.childTab === 'items' ? 'items' : 'catalogs';
      },
      set(value) {
        this.$store.commit('updateState', { type: 'childTab', value: value === 'items' ? 'items' : null });
      }
    },
    childOptions() {
      return [
        { value: 'catalogs', label: this.childrenLabel, controls: 'catalog-children' },
        { value: 'items', label: this.$t('panel.tabs.items'), controls: 'catalog-items' }
      ];
    },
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
  created() {
    // The map is the stage of this page, so the asset list reads what the map
    // shows. See the note on `tab` in ShowAssetLinkMixin.
    this.tab = this.tabIds.map;
    // The by-line of a root catalog reads its producer from the registry.
    if (!this.isCollection && this.$router.hasRoute('select')) {
      this.$store.dispatch('registry/load');
    }
  },
  beforeUnmount() {
    clearTimeout(this.parquetQueryTimer);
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
    filtersShown(show) {
      this.$store.commit('updateState', {type: 'itemFilterOpen', value: show ? 1 : null});
    },
    async loadMoreCollections() {
      // The button and the visibility trigger both call this, and a search
      // turns off the store's own guard. Two requests would fetch one page
      // twice and append it twice.
      if (this.loadingCollections) {
        return;
      }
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
#stac-browser .cc {
  .panel-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;

    > .favorite-toggle {
      height: 32px;
    }
  }

  // The children of a catalog fill the stage, and scroll inside it.
  .child-stage {
    position: absolute;
    inset: 0;
    overflow-y: auto;
    padding: 24px 28px 32px;
    display: flex;
    flex-direction: column;
    gap: 16px;
    background: var(--bs-body-bg);

    > .child-switch {
      align-self: flex-start;
    }

    @media (max-width: 900px) {
      position: static;
      padding: 16px;
    }
  }

  // Stacked, the stage of a catalog page grows with its tiles.
  @media (max-width: 900px) {
    .split-layout > .stage:has(.child-stage) {
      height: auto;
      min-height: 0;

      > .stage-main {
        overflow: visible;
      }
    }
  }

  .file-thumbnails h2 {
    margin: 0 0 6px;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--pb-ink-3);
  }

  .data-previews:empty {
    display: none;
  }

  .catalog-panel {
    display: flex;
    flex-direction: column;
    gap: 20px;
    padding: 0 12px;

    > .head {
      display: flex;
      flex-direction: column;
      gap: 6px;

      h1 {
        margin: 0;
        text-wrap: balance;
      }
    }

    .logo-tile {
      width: 110px;
      height: 66px;
      margin-bottom: 14px;
      display: grid;
      place-items: center;
      padding: 8px;
      background: #fff;
      border-radius: 10px;
      box-shadow: inset 0 0 0 1px var(--pb-line-2);

      img {
        width: auto;
        height: auto;
        max-width: 94px;
        max-height: 50px;
        object-fit: contain;
      }
    }

    .by-line {
      font-size: 0.8125rem;
      color: var(--pb-ink-2);
    }

    .details .catalogs,
    .details .assets,
    .details .providers,
    .details .metadata {
      margin-bottom: 0 !important;
    }
  }
}
</style>
