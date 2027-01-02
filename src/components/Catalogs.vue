<template>
  <section class="catalogs" :class="{ 'mb-4': !compact, 'catalog-rows': compact, 'catalog-tiles': tiles }">
    <header v-if="compact" class="rows-head">
      <h2 class="title">{{ rowsTitle }}</h2>
      <SortButtons v-if="allowSorting" v-model="sort.direction" />
      <SearchBox v-if="showRowFilter" v-model="searchTerm" class="row-filter" :placeholder="$t('catalogs.filterRows')" />
    </header>
    <header v-else>
      <h2 class="title me-2">{{ displayTitle }}</h2>
      <b-badge v-if="!hideCount && catalogCount !== null" pill variant="secondary" class="me-4">{{ catalogCount }}</b-badge>
      <ViewButtons v-if="!enforceView" class="me-2" v-model="view" />
      <SortButtons v-if="allowSorting" v-model="sort.direction" />
    </header>
    <section v-if="showFilterSection" class="catalog-filter mb-2">
      <template v-if="canSearchFreeText">
        <multiselect
          multiple taggable @tag="addSearchTerm"
          id="catalogFreeText" v-model="selectedSearchTerms" :options="selectedSearchTerms"
          :placeholder="$t('search.enterSearchTerms')" :tag-placeholder="$t('search.addSearchTerm')" :no-options="$t('search.addSearchTerm')"
        >
          <template #noOptions>{{ $t('search.noOptions') }}</template>
        </multiselect>
        <b-button v-if="advancedSearchLink" variant="primary" :to="advancedSearchLink" class="additional-filter-link">
          {{ $t('search.additionalFilters') }}
        </b-button>
      </template>
      <template v-else>
        <SearchBox v-if="!compact" v-model="searchTerm" :placeholder="filterPlaceholder" />
        <multiselect
          v-if="isComplete && allKeywords.length > 0"
          v-model="selectedKeywords"
          :options="allKeywords"
          multiple
          :placeholder="$t('multiselect.keywordsPlaceholder')"
          :select-label="$t('multiselect.selectLabel')"
          :selected-label="$t('multiselect.selectedLabel')"
          :deselect-label="$t('multiselect.deselectLabel')"
          :limit-text="limitText"
        />
      </template>
    </section>
    <Pagination v-if="showPagination" ref="topPagination" class="mb-3" :pagination="pagination" placement="top" @paginate="paginate" />
    <b-alert v-if="hasSearchCritera && catalogView.length === 0" variant="warning" class="mt-2" show>{{ $t('catalogs.noMatches') }}</b-alert>
    <section class="list">
      <Loading v-if="loading && !loadingMore" fill top />
      <div v-if="rows && !tiles" class="row-list">
        <template v-for="group in childGroups" :key="group.key">
          <h3 v-if="group.label" class="child-group-head">{{ group.label }}</h3>
          <CatalogRow
            v-for="catalog in group.rows" :key="hrefOf(catalog)" :catalog="catalog"
            :showThumbs="!allCatalogsAreCatalogs" :readiness="readinessByChild.get(catalog)"
          />
        </template>
        <Pager v-if="pageRows" v-model:page="rowPage" :pageSize="rowPageSize" :total="catalogView.length" class="row-pager" />
      </div>
      <template v-else-if="tiles">
        <div class="tile-grid" :class="`density-${tileDensity}`">
          <template v-for="group in childGroups" :key="group.key">
            <h3 v-if="group.label" class="child-group-head">{{ group.label }}</h3>
            <ChildTile
              v-for="catalog in group.rows" :key="hrefOf(catalog)" :catalog="catalog"
              :fullSummary="tileDensity === 'one'" :readiness="readinessByChild.get(catalog)"
            />
          </template>
        </div>
        <Pager v-if="pageRows" v-model:page="rowPage" :pageSize="rowPageSize" :total="catalogView.length" class="row-pager" />
      </template>
      <div v-else :class="view === 'list' ? 'card-list' : 'card-grid'">
        <Catalog v-for="catalog in catalogView" :catalog="catalog" :viewMode="view" :key="catalog.href">
          <template v-if="$slots.footer" #footer="slot">
            <slot name="footer" v-bind="slot" />
          </template>
        </Catalog>
      </div>
    </section>
    <Pagination v-if="showPagination" class="mb-3" :pagination="pagination" @paginate="paginate" />
    <b-button
      v-else-if="hasMore" @click="loadMore" :disabled="loading" :variant="compact ? 'outline-primary' : 'primary'"
      :size="compact ? 'sm' : undefined" class="load-more" v-visible.300="loadMore"
    >
      <b-spinner v-if="loading && loadingMore" small />
      {{ $t('catalogs.loadMore') }}
    </b-button>
  </section>
</template>

<script>
import { mapGetters, mapState } from 'vuex';
import { defineComponent, defineAsyncComponent } from 'vue';

import Catalog from './Catalog.vue';
import CatalogRow from './panel/CatalogRow.vue';
import ChildTile from './panel/ChildTile.vue';
import Pager from './layout/Pager.vue';
import Loading from './Loading.vue';
import { STAC } from 'stac-js';
import ViewButtons from './ViewButtons.vue';
import Utils from '../utils';
import ViewMixin from './ViewMixin';
import { sortStac } from '../models/stac';
import { TYPES } from './ApiCapabilitiesMixin.js';
import { hasText, URI } from 'stac-js/src/utils.js';
import { childrenAreCollections } from '../utils/stacInfo';
import { zarrDisplayReadiness } from '../utils/displayReadiness';

// What a child link whose document has not loaded is classified as. The same
// state `zarrDisplayReadiness` gives a document that carries no cube metadata:
// nothing is known, so no chip shows and no group claims it. Threaded rather
// than left unset so that ReadinessChipMixin never falls back to classifying
// the document a second time — see readinessByChild.
const UNLOADED_READINESS = Object.freeze({ state: 'unknown' });

// The rows of a catalog page show this many children on one page.
export const ROW_PAGE_SIZE = 20;
// The tiles of a catalog page show this many children on one page.
export const TILE_PAGE_SIZE = 24;

// One child gets a wide tile, a few get big tiles, and many get small ones.
export function tileDensity(count) {
  if (count <= 1) {
    return 'one';
  }
  if (count === 2) {
    return 'two';
  }
  if (count <= 4) {
    return 'few';
  }
  if (count <= 12) {
    return 'some';
  }
  return 'many';
}

export default defineComponent({
  name: "Catalogs",
  components: {
    Catalog,
    CatalogRow,
    ChildTile,
    Loading,
    Multiselect: defineAsyncComponent(() => import('vue-multiselect')),
    Pager,
    Pagination: defineAsyncComponent(() => import('./Pagination.vue')),
    SearchBox: defineAsyncComponent(() => import('./SearchBox.vue')),
    SortButtons: defineAsyncComponent(() => import('./SortButtons.vue')),
    ViewButtons
  },
  mixins: [ViewMixin],
  props: {
    catalogs: {
      type: Array,
      required: true
    },
    collectionsOnly: {
      type: Boolean,
      required: false
    },
    showControls: {
      type: Boolean,
      default: false
    },
    hideCount: {
      type: Boolean,
      default: false
    },
    title: {
      type: String,
      default: null
    },
    loading: {
      type: Boolean,
      default: false
    },
    loadingMore: {
      type: Boolean,
      default: false
    },
    hasMore: {
      type: Boolean,
      default: false
    },
    apiFilters: {
      type: Object,
      default: () => ({})
    },
    apiSearch: {
      type: Boolean,
      default: false
    },
    pagination: {
      type: Object,
      default: () => ({})
    },
    count: {
      type: Number,
      default: null,
      validator: value => value === null || value >= 0
    },
    // Compact rows for the panel of a catalog page, in place of cards.
    rows: {
      type: Boolean,
      default: false
    },
    // A grid of tiles that fills the stage of a catalog page. The tiles grow
    // as the children get fewer.
    tiles: {
      type: Boolean,
      default: false
    }
  },
  emits: ['loadMore', 'paginate', 'search'],
  data() {
    return {
      searchTerm: '',
      sort: Utils.parseApiSortParameter(), // get empty sort object
      selectedKeywords: [],
      selectedSearchTerms: []
    };
  },
  computed: {
    ...mapState(['data', 'defaultCollectionSort', 'stateQueryParameters', 'uiLanguage']),
    rowPageSize() {
      return this.tiles ? TILE_PAGE_SIZE : ROW_PAGE_SIZE;
    },
    pageCount() {
      return Math.max(1, Math.ceil(this.catalogView.length / this.rowPageSize));
    },
    // The page of the children, which the URL carries so that a page is a
    // link. A page past the end of a shorter list reads as the last page.
    rowPage: {
      get() {
        const page = Number.parseInt(this.stateQueryParameters.page, 10);
        return Number.isInteger(page) && page > 1 ? Math.min(page, this.pageCount) : 1;
      },
      set(page) {
        this.$store.commit('updateState', { type: 'page', value: page > 1 ? page : null });
      }
    },
    ...mapGetters(['searchBrowserLink', 'supportsConformance']),
    ...mapGetters(['getStac']),
    advancedSearchLink() {
      if (!this.canSearchFreeText || !this.searchBrowserLink) {
        return null;
      }
      const query = Utils.stateQueryParametersToObject({
        'searchtype': 'collections',
        'q': this.selectedSearchTerms,
      });
      return URI(this.searchBrowserLink).query(query).toString();
    },
    canSearchFreeText() {
      return this.apiSearch && this.supportsConformance(TYPES.Collections.FreeText, this.data);
    },
    catalogCount() {
      if (this.catalogs.length !== this.catalogView.length) {
        return this.catalogView.length + '/' + this.catalogs.length;
      }
      else if (this.count !== null) {
        return this.count;
      }
      else if (this.isComplete) {
        return this.catalogs.length;
      }
      return null;
    },
    displayTitle() {
      if (this.title !== null) {
        return this.title;
      }
      let key = (this.collectionsOnly || this.childrenAreCollections) ? 'stacCollection' : 'stacCatalog';
      return this.$t(key, this.allCatalogs.length );
    },
    // The filter field beside the title of the rows. It filters by title
    // before the children load, and by more once they have.
    showRowFilter() {
      return this.compact && this.showControls && !this.canSearchFreeText && !this.hasMore && !this.showPagination && this.catalogs.length > 1;
    },
    showFilterSection() {
      if (!this.showControls) {
        return false;
      }
      if (this.canSearchFreeText) {
        return true;
      }
      if (this.compact) {
        return this.isComplete && this.allKeywords.length > 0;
      }
      return this.isComplete && this.catalogs.length > 1;
    },
    // "10 collections", or "4/10 collections" while a filter is on.
    rowsTitle() {
      const total = this.count ?? this.allCatalogs.length;
      const collections = this.collectionsOnly || this.childrenAreCollections;
      const key = collections ? 'catalogs.rowsCollections' : 'catalogs.rowsCatalogs';
      const shown = this.catalogs.length !== this.catalogView.length ? `${this.catalogView.length}/${total}` : String(total);
      return this.$t(key, { count: shown }, total);
    },
    // A static catalog sends all its children at once, so the rows page in
    // the browser. An API pages them on the server, with its own controls.
    pageRows() {
      return this.compact && !this.hasMore && !this.showPagination && this.catalogView.length > this.rowPageSize;
    },
    compact() {
      return this.rows || this.tiles;
    },
    // Whether the children are collections, which the title and the rows name.
    // One answer, so a half-loaded list reads the same everywhere.
    childrenAreCollections() {
      return childrenAreCollections(this.allCatalogs);
    },
    // The size class of the tiles, from the number of children on the page.
    tileDensity() {
      return tileDensity(this.pagedRows.length);
    },
    pagedRows() {
      if (!this.pageRows) {
        return this.catalogView;
      }
      const start = (this.rowPage - 1) * this.rowPageSize;
      return this.catalogView.slice(start, start + this.rowPageSize);
    },
    // The page's children, classified once each. CatalogRow and ChildTile mix
    // in ReadinessChipMixin for their own chip, which reads the same
    // classification — threading it down through their `readiness` prop (see
    // the row-list and tile-grid loops below) means the page's children are
    // classified here and nowhere else, not once for grouping and again per
    // row or tile.
    //
    // What is classified is the child's loaded document, `getStac(catalog)`,
    // which is exactly what the chip beside it reads. A listing holds raw
    // child links — a static catalog's children arrive that way, and a row
    // fetches its own as it scrolls into view — and classifying only the
    // entries that are already STAC instances would group a row by one thing
    // and chip it by another. An unloaded link gets the `unknown` sentinel,
    // not nothing: the prop is what the chip reads, so it has to be set for
    // every row of a grouping host, or the chip falls back to classifying the
    // document itself and the two can disagree again.
    readinessByChild() {
      const map = new Map();
      if (!this.compact) {
        return map;
      }
      for (const catalog of this.pagedRows) {
        const stac = this.getStac(catalog);
        map.set(catalog, stac instanceof STAC ? zarrDisplayReadiness(stac) : UNLOADED_READINESS);
      }
      return map;
    },
    // The page's rows, grouped by map readiness for the children panel (the
    // compact rows/tiles listing of a catalog or collection page) only. A
    // card view — search results, favorites, featured widgets — keeps
    // `compact` false and stays a single flat group, matching its catalogView
    // order exactly. Pagination and fetch order are untouched either way:
    // this only reorders what is already on the page.
    //
    // Readiness comes from readinessByChild alone, which is also what the
    // chips read, so a row's group and its chip are one answer. When no child
    // is ready, or every child is, there is nothing to separate, so this
    // renders as a single flat group with no header — identical to before
    // grouping existed.
    childGroups() {
      const flat = [{ key: 'all', label: null, rows: this.pagedRows }];
      if (!this.compact) {
        return flat;
      }
      const ready = [];
      const rest = [];
      for (const catalog of this.pagedRows) {
        const isReady = this.readinessByChild.get(catalog)?.state === 'ready';
        (isReady ? ready : rest).push(catalog);
      }
      if (ready.length === 0 || rest.length === 0) {
        return flat;
      }
      return [
        { key: 'ready', label: this.$t('readiness.mapReady'), rows: ready },
        { key: 'rest', label: this.$t('readiness.otherChildren'), rows: rest }
      ];
    },
    allCatalogsAreCatalogs() {
      return this.allCatalogs.length > 0 && this.allCatalogs.every(catalog => catalog instanceof STAC && !catalog.isCollection);
    },
    isComplete() {
      if (this.hasMore || this.showPagination) {
        return false;
      }
      return this.allCatalogs.every(obj => obj.isSTAC);
    },
    allowSorting() {
      return this.showControls && this.isComplete && this.catalogs.length > 1;
    },
    filterPlaceholder() {
      return this.isComplete ? this.$t('catalogs.filterByTitleAndMore') : this.$t('catalogs.filterByTitle');
    },
    showPagination() {
      // Check whether any pagination links are available
      return Object.values(this.pagination).some(link => Boolean(link));
    },
    allCatalogs() {
      return this.catalogs.map(catalog => {
        const stac = this.getStac(catalog);
        return stac ? stac : catalog;
      });
    },
    hasSearchCritera() {
      return this.searchTerm || this.selectedKeywords.length > 0 || this.selectedSearchTerms.length > 0;
    },
    catalogView() {
      if (this.hasMore) {
        return this.catalogs;
      }
      if (!this.isComplete && !(this.showRowFilter && this.searchTerm)) {
        return this.allCatalogs;
      }
      // Filter
      let catalogs = this.allCatalogs;
      if (this.hasSearchCritera) {
        catalogs = catalogs.filter(catalog => {
          if (this.selectedKeywords.length > 0 && catalog instanceof STAC && Array.isArray(catalog.keywords)) {
            let hasKeywords = this.selectedKeywords.every(keyword => catalog.keywords.includes(keyword));
            if (!hasKeywords) {
              return false;
            }
          }
          if (this.searchTerm) {
            let haystack = [ catalog.title ];
            if (catalog instanceof STAC && this.isComplete) {
              haystack.push(catalog.id);
              if (Array.isArray(catalog.keywords)) {
                haystack = haystack.concat(catalog.keywords);
              }
            }
            return Utils.search(this.searchTerm, haystack);
          }
          return true;
        });
      }
      if (this.allowSorting && !this.apiFilters.sortby && this.sort.direction !== 0) {
        catalogs = sortStac(catalogs, this.sort, this.uiLanguage);
      }
      return catalogs;
    },
    allKeywords() {
      if (!this.isComplete) {
        return [];
      }
      let keywords = [];
      for(let catalog of this.allCatalogs) {
        if (catalog instanceof STAC && Array.isArray(catalog.keywords)) {
          for(let keyword of catalog.keywords) {
            if (!keywords.includes(keyword)) {
              keywords.push(keyword);
            }
          }
        }
      }
      return keywords.sort();
    }
  },
  watch: {
    // A new filter or sort starts again on the first page.
    searchTerm() {
      this.rowPage = 1;
    },
    selectedKeywords() {
      this.rowPage = 1;
    },
    'sort.direction'() {
      this.rowPage = 1;
    },
    selectedSearchTerms: {
      handler(searchTerms) {
        this.$emit('search', searchTerms);
      },
      deep: 1
    }
  },
  created() {
    this.sort = Utils.parseApiSortParameter(this.defaultCollectionSort);
  },
  methods: {
    // A sorted list holds loaded STAC objects, which have no `href`, and a
    // link can be relative. Compare the absolute URLs.
    hrefOf(catalog) {
      return catalog.getAbsoluteUrl?.() || catalog.href || null;
    },
    addSearchTerm(term) {
      if (!hasText(term)) {
        return;
      }
      this.selectedSearchTerms.push(term);
    },
    loadMore(visible = true) {
      if (visible) {
        this.$emit('loadMore');
      }
    },
    paginate(link, placement) {
      if (placement === 'bottom' && this.$refs.topPagination) {
        Utils.scrollTo(this.$refs.topPagination.$el);
      }
      this.$emit('paginate', link);
    },
    limitText(count) {
      return this.$t("multiselect.andMore", {count});
    }
  }
});
</script>

<style lang="scss" scoped>
// A subtle section label above a readiness group's rows or tiles. Flex
// context (row-list) and grid context (tile-grid) each place it below.
.child-group-head {
  margin: 10px 0 2px;
  padding: 0 2px;
  font-size: 0.6875rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--pb-ink-3);
}

.catalog-rows {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0 -12px;

  .rows-head {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 12px 10px;
    border-bottom: 1px solid var(--pb-line);

    h2 {
      flex: 1;
      margin: 0;
      font-size: 0.8125rem;
      font-weight: 600;
    }

    .row-filter {
      width: 170px;
      flex: none;
    }

    // Icons only: the labels stay for screen readers.
    :deep(.button-label) {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0 0 0 0);
      white-space: nowrap;
    }
  }

  .catalog-filter {
    margin: 0;
    padding: 0 12px 8px;
    border-bottom: 1px solid var(--pb-line);
    gap: 8px;

    > * {
      min-width: 0;
      flex-basis: 100%;
    }
  }

  .row-list {
    display: flex;
    flex-direction: column;
    gap: 1px;

    .child-group-head:first-child {
      margin-top: 0;
    }
  }

  .row-pager {
    padding: 10px 12px 0;
  }
}

// The tiles fill the stage. The fewer the children, the bigger the tiles.
.catalog-tiles {
  margin: 0;
  gap: 16px;

  .rows-head {
    padding: 0 8px 12px;

    h2 {
      font-size: 0.9375rem;
    }
  }

  .tile-grid {
    display: grid;
    gap: 12px 10px;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));

    .child-group-head {
      grid-column: 1 / -1;
      margin: 4px 0 -2px;

      &:first-child {
        margin-top: 0;
      }
    }

    &.density-one {
      grid-template-columns: minmax(0, 640px);

      :deep(.tile-title) {
        font-size: 1.125rem;
      }

      :deep(.tile-summary) {
        -webkit-line-clamp: 8;
        font-size: 0.875rem;
      }
    }

    &.density-two {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      max-width: 1040px;

      :deep(.tile-title) {
        font-size: 1.0625rem;
      }

      :deep(.tile-summary) {
        -webkit-line-clamp: 3;
      }
    }

    &.density-few {
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      max-width: 1180px;

      :deep(.tile-summary) {
        -webkit-line-clamp: 3;
      }
    }

    &.density-some {
      grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
    }

    @media (max-width: 600px) {
      &.density-two,
      &.density-few,
      &.density-some,
      &.density-many {
        grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
      }
    }
  }

  .row-pager {
    padding: 4px 8px 0;
  }

  .load-more {
    align-self: flex-start;
    margin: 4px 12px 0;
  }
}

.catalog-filter {
  display: flex;
  flex-wrap: wrap;
  margin-top: 0.25rem;
  margin-bottom: 0.25rem;
  gap: 1rem;
  align-items: stretch;

  > * {
    flex-grow: 1;
    flex-basis: 300px;
    min-width: 300px;
  }

  > .additional-filter-link {
    flex-grow: 0;
    white-space: nowrap;
    display: flex;
    align-items: center;
    justify-content: center;
  }
}
</style>
