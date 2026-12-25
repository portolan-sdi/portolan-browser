<template>
  <main class="select-data-source">
    <WidgetHook id="view-select-data-source-start" />
    <h1 ref="largeTitle" class="title large-title">{{ $t('index.title') }}</h1>
    <b-form class="registry-form" novalidate @submit.prevent="submit">
      <label class="big-field" :class="{ invalid: showError }">
        <BIconSearch aria-hidden="true" />
        <input
          id="registry-search" ref="field" v-model="query" type="search"
          autocomplete="off"
          :placeholder="$t('index.searchOrPaste')" :aria-label="$t('index.searchOrPaste')"
          :aria-invalid="showError ? 'true' : null" aria-describedby="registry-field-help"
        >
        <kbd class="kbd" aria-hidden="true">↵</kbd>
      </label>
      <p v-if="showError" id="registry-field-help" class="field-error" role="alert">{{ error }}</p>
      <p v-else-if="looksLikeUrl" id="registry-field-help" class="quiet">{{ $t('index.pressEnterToLoad') }}</p>
    </b-form>

    <p v-if="registryLoading" class="quiet">{{ $t('index.registryLoading') }}</p>
    <b-alert v-if="registryError" variant="warning" :model-value="true">
      {{ $t('index.registryUnavailableField') }}
    </b-alert>

    <template v-if="catalogs.length > 0">
      <div class="toolbar">
        <SegmentedControl
          v-model="filter" :label="$t('index.filterLabel')"
          :options="[
            { value: 'all', label: $t('index.all'), count: catalogs.length },
            { value: 'favorites', label: $t('favorites.title'), count: favoriteCatalogs.length }
          ]"
        />
        <span class="quiet">
          <i18n-t :keypath="generated ? 'index.registryUpdated' : 'index.registrySource'" scope="global">
            <template #registry>
              <a href="https://github.com/portolan-sdi/portolan-registry" target="_blank" rel="noopener noreferrer">{{ $t('index.portolanRegistry') }}</a>
            </template>
            <template #date>{{ generatedLabel }}</template>
          </i18n-t>
        </span>
      </div>
      <div class="scroll-x stac-index">
        <table class="reg">
          <thead>
            <tr>
              <th v-for="col in columns" :key="col.key" scope="col" :style="{ width: col.width }" :aria-sort="ariaSort(col.key)">
                <button type="button" :class="{ on: sort.key === col.key, desc: sort.key === col.key && sort.dir < 0 }" @click="sortBy(col.key)">
                  {{ col.label }} <BIconChevronDown aria-hidden="true" />
                </button>
              </th>
              <th scope="col" class="fav-col"><span class="visually-hidden">{{ $t('favorites.label') }}</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.catalog.id" class="registry-row">
              <td>
                <div class="cell">
                  <!-- The logo is decorative: the name it stands for is right beside it,
                       so alt text here would only make a screen reader say it twice. -->
                  <span v-if="row.catalog.logo && !failedLogos.has(row.catalog.id)" class="logo">
                    <img
                      :src="row.catalog.logo.href" alt="" loading="lazy" referrerpolicy="no-referrer"
                      @error="markFailed(row.catalog.id)"
                    >
                  </span>
                  <span v-else class="logo none" aria-hidden="true">{{ row.initial }}</span>
                  <span class="txt">
                    <router-link :to="toBrowserPath(row.catalog.url)" class="catalog-name">
                      <strong>{{ row.name }}</strong>
                      <span v-if="row.rest" class="sub"> {{ row.rest }}</span>
                    </router-link>
                    <span v-if="row.catalog.isApi" class="kind"> {{ $t('index.api') }}</span>
                    <span v-if="row.byLine" class="by">{{ row.byLine }}</span>
                  </span>
                </div>
              </td>
              <td>{{ row.collections }}</td>
              <td class="strong">
                {{ row.features }}<span
                  v-if="row.catalog.countsPartial && row.catalog.featureCount" class="partial"
                  :title="$t('index.countsPartialTitle')"
                >+<span class="visually-hidden"> {{ $t('index.countsPartialTitle') }}</span></span>
              </td>
              <td>{{ row.size }}</td>
              <td class="fav-col">
                <FavoriteToggle :source="{ href: row.catalog.url, title: row.catalog.title, type: 'Catalog' }" />
              </td>
            </tr>
          </tbody>
        </table>
        <Pager v-model:page="page" :pageSize="pageSize" :total="shownCatalogs.length" class="registry-pager" />
        <p v-if="shownCatalogs.length === 0" class="empty">
          <template v-if="filter === 'favorites' && !query.trim()">{{ $t('index.noFavorites') }}</template>
          <template v-else>{{ $t('index.searchRegistryNoMatch', { query: query.trim() }) }}</template>
        </p>
      </div>
    </template>
  </main>
</template>

<script>
import { mapGetters, mapState } from "vuex";
import { defineComponent } from 'vue';
import BIconSearch from '~icons/bi/search';
import BIconChevronDown from '~icons/bi/chevron-down';
import SegmentedControl from '../components/layout/SegmentedControl.vue';
import FavoriteToggle from '../components/layout/FavoriteToggle.vue';
import Pager from '../components/layout/Pager.vue';
import { barTitle, watchLargeTitle } from '../utils/barTitle';
import Utils from '../utils';
import { catalogKey, splitTitle } from '../utils/registry';
import { formatBytes, formatCount } from '../utils/format';
import { byLineParts, byLineText, formatDay } from '../utils/providers';

// Text that starts with a scheme, or a path to a JSON file, is an address to
// load. Everything else filters the list.
const URL_LIKE = /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)|\.json(?:[?#].*)?$/i;

// `www.` passes URL_LIKE but names no scheme, which the URL constructor
// requires, so the address loads over https.
function toLoadableUrl(value) {
  return /^www\./i.test(value) ? `https://${value}` : value;
}

const NUMERIC = ['collectionCount', 'featureCount', 'totalSizeBytes'];

// The registry table shows this many catalogs on one page.
export const REGISTRY_PAGE_SIZE = 25;

export default defineComponent({
  name: "SelectDataSource",
  components: {
    BIconChevronDown,
    BIconSearch,
    FavoriteToggle,
    Pager,
    SegmentedControl
  },
  data() {
    return {
      query: '',
      submitted: false,
      filter: 'all',
      sort: { key: 'title', dir: 1 },
      page: 1,
      pageSize: REGISTRY_PAGE_SIZE,
      // A logo is a URL on someone else's host; when one 404s or is blocked,
      // show the initial rather than leave a broken-image glyph in the list.
      failedLogos: new Set()
    };
  },
  computed: {
    ...mapGetters(['toBrowserPath']),
    ...mapState(['uiLanguage']),
    ...mapState('registry', { catalogs: 'entries', generated: 'generated' }),
    ...mapState('favorites', ['favorites']),
    ...mapGetters('registry', { registryLoading: 'loading', registryError: 'failed' }),
    columns() {
      return [
        { key: 'title', label: this.$t('index.columns.catalog'), width: '54%' },
        { key: 'collectionCount', label: this.$t('index.columns.collections'), width: '13%' },
        { key: 'featureCount', label: this.$t('index.columns.features'), width: '17%' },
        { key: 'totalSizeBytes', label: this.$t('index.columns.size'), width: '12%' }
      ];
    },
    pagedCatalogs() {
      // A page past the end of a shorter list reads as the last page, as it
      // does in Catalogs.vue. The list shrinks under the pager when a row
      // leaves the shown set, as unfavoriting one on the Favorites filter
      // does. Without the clamp the table renders empty, the pager unmounts
      // at one page, and no empty-state text fires because the list is not
      // empty, so the reader has no way back.
      const pageCount = Math.max(1, Math.ceil(this.shownCatalogs.length / this.pageSize));
      const start = (Math.min(this.page, pageCount) - 1) * this.pageSize;
      return this.shownCatalogs.slice(start, start + this.pageSize);
    },
    // The shown page, with everything a row says computed once per entry.
    rows() {
      return this.pagedCatalogs.map(catalog => {
        const { name, rest } = splitTitle(catalog.title);
        const initial = (name || catalog.id || '?').trim().charAt(0).toLocaleUpperCase(this.uiLanguage);
        return {
          catalog,
          name,
          rest,
          initial,
          byLine: this.byLine(catalog),
          collections: formatCount(catalog.collectionCount, this.uiLanguage),
          features: formatCount(catalog.featureCount, this.uiLanguage),
          size: formatBytes(catalog.totalSizeBytes, this.uiLanguage)
        };
      });
    },
    favoriteKeys() {
      return new Set(this.favorites.map(fav => catalogKey(fav.href)).filter(Boolean));
    },
    favoriteCatalogs() {
      return this.catalogs.filter(catalog => this.favoriteKeys.has(catalog.key));
    },
    looksLikeUrl() {
      return URL_LIKE.test(this.query.trim());
    },
    // Every word of the query must appear in the title, the registry id, the
    // URL, or a producer of a catalog.
    shownCatalogs() {
      let list = this.filter === 'favorites' ? this.favoriteCatalogs : this.catalogs;
      const query = this.query.trim();
      if (query && !this.looksLikeUrl) {
        list = list.filter(catalog => Utils.search(query, [
          catalog.title, catalog.id, catalog.url, ...catalog.producers.map(p => p.name)
        ]));
      }
      return this.sorted(list);
    },
    error() {
      const value = this.query.trim();
      if (!value) {
        return null;
      }
      try {
        let url = new URL(toLoadableUrl(value));
        if (!url.protocol) {
          return this.$t('index.urlMissingProtocol');
        }
        else if (!url.host) {
          return this.$t('index.urlMissingHost');
        }
        return null;
      } catch (error) {
        return this.$t('index.urlInvalid', { error: error.message });
      }
    },
    showError() {
      return this.submitted && this.looksLikeUrl && Boolean(this.error);
    },
    generatedLabel() {
      // The same day formatter as the panel, with its UTC pin.
      return formatDay(this.generated, this.uiLanguage) || '';
    }
  },
  watch: {
    uiLanguage() {
      barTitle.text = this.$t('index.portolanRegistry');
    },
    query() {
      this.submitted = false;
      this.page = 1;
    },
    // A new filter or sort starts again on the first page.
    filter() {
      this.page = 1;
    },
    sort: {
      deep: true,
      handler() {
        this.page = 1;
      }
    }
  },
  created() {
    // Reset loaded STAC catalog
    this.$store.commit('resetCatalog', true);
    // Load the registered catalogs from the Portolan registry
    this.$store.dispatch('registry/load');
  },
  mounted() {
    this.$refs.field?.focus();
    // Once the large title scrolls away, the bar names the page in short.
    this.stopLargeTitle = watchLargeTitle(this.$refs.largeTitle, this.$t('index.portolanRegistry'));
  },
  beforeUnmount() {
    this.stopLargeTitle?.();
  },
  methods: {
    markFailed(id) {
      // A new Set so the view re-renders.
      this.failedLogos = new Set(this.failedLogos).add(id);
    },
    // The registry stores no prose about a catalog, so say who makes it and
    // who hosts it, with the same phrasing as the panel. Mirrors say nothing,
    // because most catalogs are mirrors.
    byLine(catalog) {
      return byLineText(this.$t, byLineParts([], catalog));
    },
    sortBy(key) {
      if (this.sort.key === key) {
        this.sort = { key, dir: -this.sort.dir };
      }
      else {
        // Names sort A to Z first, numbers largest first.
        this.sort = { key, dir: NUMERIC.includes(key) ? -1 : 1 };
      }
    },
    ariaSort(key) {
      if (this.sort.key !== key) {
        return 'none';
      }
      return this.sort.dir > 0 ? 'ascending' : 'descending';
    },
    sorted(list) {
      const { key, dir } = this.sort;
      const collator = new Intl.Collator(this.uiLanguage, { sensitivity: 'base' });
      return list.slice().sort((a, b) => {
        if (key === 'title') {
          return dir * collator.compare(a.title, b.title);
        }
        // A count the registry could not measure goes last in both directions.
        const x = a[key], y = b[key];
        if (x === null && y === null) {
          return collator.compare(a.title, b.title);
        }
        if (x === null) {
          return 1;
        }
        if (y === null) {
          return -1;
        }
        return dir * (x - y);
      });
    },
    submit() {
      const value = this.query.trim();
      if (!value) {
        return;
      }
      if (this.looksLikeUrl) {
        this.submitted = true;
        if (!this.error) {
          this.$router.push(this.toBrowserPath(toLoadableUrl(value)));
        }
        return;
      }
      // Enter on a search opens the first match.
      const first = this.shownCatalogs[0];
      if (first) {
        this.$router.push(this.toBrowserPath(first.url));
      }
    }
  }
});
</script>

<style lang="scss">
#stac-browser .select-data-source {
  display: flex;
  flex-direction: column;
  gap: 24px;
  padding-top: 56px;

  // A large title, as in the apps of macOS and iOS. It sits under a clear
  // bar, and the bar takes over the title when it scrolls away.
  .large-title {
    font-size: 2.25rem;
    font-weight: 700;
    letter-spacing: -0.03em;
    line-height: 1.1;
    margin: 0;
  }

  .quiet {
    color: var(--pb-ink-3);
    font-size: 0.8125rem;
    margin: 0;
  }

  .registry-form {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .big-field {
    display: flex;
    align-items: center;
    gap: 10px;
    height: 46px;
    margin: 0;
    padding: 0 10px 0 14px;
    background: var(--pb-raised);
    border: 1px solid var(--pb-line-2);
    border-radius: 11px;
    box-shadow: var(--pb-shadow-1), 0 8px 24px -14px rgba(27, 26, 23, 0.18);
    transition: box-shadow 0.15s;

    &:focus-within {
      box-shadow: var(--pb-focus-ring), var(--pb-shadow-1);
    }

    &.invalid {
      border-color: var(--bs-form-invalid-border-color);
    }

    svg {
      flex: none;
      width: 16px;
      height: 16px;
      color: var(--pb-ink-3);
    }

    input {
      flex: 1;
      min-width: 0;
      height: 100%;
      border: 0;
      outline: 0;
      background: transparent;
      font-size: 0.9375rem;
      color: var(--pb-ink);

      &::placeholder {
        color: var(--pb-ink-3);
      }
    }
  }

  .kbd {
    font-family: var(--pb-mono);
    font-size: 11px;
    color: var(--pb-ink-3);
    background: none;
    border: 1px solid var(--pb-line-2);
    border-radius: 4px;
    padding: 0 5px;
    line-height: 16px;
  }

  .field-error {
    margin: 0;
    font-size: 0.8125rem;
    color: var(--bs-form-invalid-color);
  }

  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  // The hover fill of a row reaches 10px past the text on each side, so the
  // logo and the numbers do not touch its edges. The negative margin keeps the
  // text in line with the field above.
  .scroll-x {
    overflow-x: auto;
    margin: 0 -10px;
  }

  .reg {
    width: 100%;
    table-layout: fixed;
    min-width: 620px;
    border-collapse: separate;
    border-spacing: 0;

    th {
      padding: 0;
      border-bottom: 1px solid var(--pb-line-2);
      font-weight: 500;
      text-align: right;

      &:first-child {
        text-align: left;
        padding-left: 10px;
      }

      &:last-child {
        padding-right: 10px;
      }

      &.fav-col {
        width: 48px;
      }

      // The arrow of a number column goes before the label, so the label ends
      // where the numbers end.
      &:not(:first-child) button {
        flex-direction: row-reverse;
      }

      button {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 8px 0;
        border: 0;
        background: none;
        font-size: 0.75rem;
        font-weight: 500;
        color: var(--pb-ink-3);

        &:hover,
        &.on {
          color: var(--pb-ink);
        }

        svg {
          width: 9px;
          height: 9px;
          opacity: 0;
          transition: transform 0.2s var(--pb-ease);
        }

        &.on svg {
          opacity: 1;
        }

        &.desc svg {
          transform: rotate(180deg);
        }
      }
    }

    td {
      padding: 10px 0;
      border-bottom: 1px solid var(--pb-line);
      vertical-align: middle;
      text-align: right;
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
      color: var(--pb-ink-2);

      &:first-child {
        text-align: left;
        white-space: normal;
        padding-left: 10px;
        padding-right: 24px;
        color: var(--pb-ink);
        border-radius: 8px 0 0 8px;
      }

      &:last-child {
        padding-right: 6px;
        border-radius: 0 8px 8px 0;
      }

      &.fav-col {
        text-align: right;
      }

      &.strong {
        color: var(--pb-ink);
        font-weight: 500;
      }
    }

    tr:hover td {
      background: var(--pb-fill);
    }

    // The star of a row shows on hover and focus, and always once it is on.
    .fav-col .favorite-toggle:not(.on) {
      opacity: 0;
    }

    tr:hover .fav-col .favorite-toggle,
    .fav-col .favorite-toggle:focus-visible {
      opacity: 1;
    }

    .partial {
      color: var(--pb-ink-3);
      font-weight: 400;
    }
  }

  .registry-pager {
    margin-top: 14px;
    padding: 0 10px;
  }

  .cell {
    display: flex;
    align-items: center;
    gap: 14px;
  }

  .logo {
    flex: none;
    width: 76px;
    height: 46px;
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    place-items: center;
    overflow: hidden;
    padding: 6px 7px;
    border-radius: 8px;
    background: #ffffff;
    box-shadow: 0 0 0 1px var(--pb-line-2);

    img {
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
      object-fit: contain;
      display: block;
    }

    &.none {
      background: var(--pb-fill);
      box-shadow: none;
      color: var(--pb-ink-3);
      font-weight: 500;
      font-size: 0.9375rem;
    }
  }

  .txt {
    min-width: 0;
  }

  .catalog-name {
    color: var(--pb-ink);
    letter-spacing: -0.005em;

    strong {
      font-weight: 500;
    }

    &:hover {
      color: var(--pb-accent);
      text-decoration: none;
    }

    .sub {
      font-weight: 400;
      color: var(--pb-ink-3);
    }
  }

  .kind {
    font-size: 0.75rem;
    color: var(--pb-ink-3);
  }

  .by {
    display: block;
    font-size: 0.8125rem;
    color: var(--pb-ink-2);
  }

  .empty {
    padding: 40px 0;
    color: var(--pb-ink-2);
    text-align: center;
  }

  @media (max-width: 900px) {
    padding-top: 32px;
  }
}
</style>
