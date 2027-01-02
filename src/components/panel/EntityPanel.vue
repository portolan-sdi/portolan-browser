<template>
  <div class="entity-panel">
    <slot name="start" />
    <div class="head">
      <div class="title-row">
        <h1 :title="title">{{ title }}</h1>
        <span v-if="portolanMark" class="pb-mark portolan-mark">{{ $t('readiness.portolan') }}</span>
      </div>
      <div v-if="byLine" class="by-line">{{ byLine }}</div>
    </div>

    <SegmentedControl
      v-if="tabs.length > 1" v-model="tab" wide :label="$t('panel.sections')"
      :options="tabs" class="panel-tabs"
    />

    <div v-show="tab === 'overview'" id="panel-overview" class="tab-body overview" role="tabpanel">
      <slot name="overview-start" />
      <DeprecationNotice v-if="showDeprecation" :data="data" />
      <AnonymizedNotice v-if="meta('anon:warning')" :warning="meta('anon:warning')" />
      <p v-if="heavyNotice" class="readiness-notice">{{ heavyNotice }}</p>
      <div v-if="description" class="group intro">
        <Description :description="expandedDescription ? description : firstParagraph" />
        <button
          v-if="hasMoreDescription" type="button" class="more"
          :aria-expanded="expandedDescription ? 'true' : 'false'"
          @click="expandedDescription = !expandedDescription"
        >
          {{ expandedDescription ? $t('read.less') : $t('read.more') }}
        </button>
      </div>
      <Keywords v-if="keywords.length > 0" :keywords="keywords" />
      <CollectionLink v-if="collectionLink" :link="collectionLink" />
      <FactList :facts="facts" />
      <div v-if="dataAsset || hasResourceLinks" class="group">
        <h2 class="label">{{ $t('panel.useThisData') }}</h2>
        <UseThisData :asset="dataAsset" :stac="data" />
        <ResourceLinks :stac="data" :download="dataAsset" :kinds="['readme', 'agents']" />
      </div>
      <p v-if="providerSentence" class="foot">{{ providerSentence }}</p>
      <Disclosure :title="$t('panel.moreDetails')" class="details">
        <Providers v-if="providers" :providers="providers" />
        <MetadataGroups :type="isItem ? 'Item' : data.type" :data="data" :ignoreFields="ignoredMetadataFields" />
        <LinkList v-if="additionalLinks.length > 0" :title="$t('additionalResources')" :links="additionalLinks" />
      </Disclosure>
      <slot name="overview-end" />
    </div>

    <div v-if="columns.length > 0" v-show="tab === 'columns'" id="panel-columns" class="tab-body" role="tabpanel">
      <ColumnList :columns="columns" />
    </div>

    <div v-if="hasFiles" v-show="tab === 'files'" id="panel-files" class="tab-body" role="tabpanel">
      <slot name="files-start" />
      <FileList v-if="assets.length > 0" :assets="assets" :shown="shown" @show-asset="$emit('show-asset', $event)" />
      <slot name="files-end" />
    </div>

    <div v-if="childrenLabel" v-show="tab === 'children'" id="panel-children" class="tab-body" role="tabpanel">
      <slot name="children" />
    </div>

    <div v-if="hasItems" v-show="tab === 'items'" id="panel-items" class="tab-body" role="tabpanel">
      <slot name="items" />
    </div>
    <slot name="end" />
  </div>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import { mapGetters, mapState } from 'vuex';
import { formatLicense, formatTemporalExtents, formatTimestamp } from '@radiantearth/stac-fields/formatters';
import { isObject } from 'stac-js/src/utils.js';
import Description from '../Description.vue';
import DeprecationMixin from '../DeprecationMixin.js';
import StacFieldsMixin from '../StacFieldsMixin';
import SegmentedControl from '../layout/SegmentedControl.vue';
import Disclosure from '../layout/Disclosure.vue';
import ColumnList from './ColumnList.vue';
import FactList from './FactList.vue';
import FileList from './FileList.vue';
import ResourceLinks from './ResourceLinks.vue';
import UseThisData from './UseThisData.vue';
import { primaryDataAsset } from '../../utils/assetGroups';
import { pickResourceLinks, sourceLink } from '../../utils/resourceLinks';
import { byLineParts, byLineText, formatDay, formatVersion, providerRoles } from '../../utils/providers';
import { getIgnoredFields } from '../../ignored-metadata.js';
import { getDisplayTitle } from '../../models/stac';
import { formatCount } from '../../utils/format';
import { featureCount } from '../../utils/stacInfo';
import { portolanClaim, zarrDisplayReadiness } from '../../utils/displayReadiness';

// The text panel of a collection or an item: the title, a by-line and the
// Overview, Columns, Files and Items tabs.
export default {
  name: 'EntityPanel',
  components: {
    AnonymizedNotice: defineAsyncComponent(() => import('../AnonymizedNotice.vue')),
    CollectionLink: defineAsyncComponent(() => import('../CollectionLink.vue')),
    ColumnList,
    DeprecationNotice: defineAsyncComponent(() => import('../DeprecationNotice.vue')),
    Description,
    Disclosure,
    FactList,
    FileList,
    Keywords: defineAsyncComponent(() => import('../Keywords.vue')),
    LinkList: defineAsyncComponent(() => import('../LinkList.vue')),
    MetadataGroups: defineAsyncComponent(() => import('../MetadataGroups.vue')),
    Providers: defineAsyncComponent(() => import('../Providers.vue')),
    ResourceLinks,
    SegmentedControl,
    UseThisData
  },
  mixins: [
    DeprecationMixin,
    StacFieldsMixin({ formatLicense, formatTemporalExtents, formatTimestamp })
  ],
  props: {
    data: { type: Object, required: true },
    assets: { type: Array, default: () => [] },
    shown: { type: Array, default: () => [] },
    additionalLinks: { type: Array, default: () => [] },
    hasItems: { type: Boolean, default: false },
    // The label of the tab of child catalogs or collections, or null for none.
    childrenLabel: { type: String, default: null },
    // The Files tab has more than the assets, such as item asset definitions.
    hasFileExtras: { type: Boolean, default: false },
    collectionLink: { type: Object, default: null },
    // The entity on screen is the page's own, so the store knows its title.
    isPageEntity: { type: Boolean, default: false }
  },
  emits: ['show-asset'],
  data() {
    return {
      tab: 'overview',
      expandedDescription: false
    };
  },
  computed: {
    ...mapState(['stateQueryParameters', 'uiLanguage']),
    ...mapGetters('registry', ['entryForUrl']),
    ...mapGetters(['root']),
    ...mapGetters({ pageTitle: 'title' }),
    // The page title of the store, which the breadcrumb and the document
    // title show too. An item keeps its title in `properties`, so an entity
    // that is not the page's own reads it with getDisplayTitle.
    title() {
      if (this.isPageEntity && this.pageTitle) {
        return this.pageTitle;
      }
      return getDisplayTitle(this.data, this.data.id);
    },
    // Whether this collection declares the Portolan extension, which the mark
    // beside the title reports. An item inherits nothing here: the claim is the
    // collection's own, so only a collection carries the mark.
    portolanMark() {
      return !this.isItem && portolanClaim(this.data);
    },
    // The one readiness state worth a sentence of its own: a store chunked for
    // time-series reads still draws, it just pays for it. The other states are
    // either unremarkable or already reported where the map refuses.
    heavyNotice() {
      if (this.isItem) {
        return '';
      }
      const { state, factor } = zarrDisplayReadiness(this.data);
      if (state !== 'heavy') {
        return '';
      }
      return this.$t('readiness.heavyNotice', { factor: formatCount(Math.round(factor), this.uiLanguage) });
    },
    hasFiles() {
      return this.assets.length > 0 || this.hasFileExtras;
    },
    isItem() {
      return this.data.isItem;
    },
    tabs() {
      const tabs = [{ value: 'overview', label: this.$t('panel.tabs.overview'), controls: 'panel-overview' }];
      if (this.columns.length > 0) {
        tabs.push({ value: 'columns', label: this.$t('panel.tabs.columns'), count: this.columns.length, controls: 'panel-columns' });
      }
      if (this.hasFiles) {
        tabs.push({ value: 'files', label: this.$t('panel.tabs.files'), count: this.assets.length || null, controls: 'panel-files' });
      }
      if (this.childrenLabel) {
        tabs.push({ value: 'children', label: this.childrenLabel, controls: 'panel-children' });
      }
      if (this.hasItems) {
        tabs.push({ value: 'items', label: this.$t('panel.tabs.items'), controls: 'panel-items' });
      }
      return tabs;
    },
    // The tab that the page opens on when the URL names none: the Files tab
    // for a link that expands a file row, and the Items tab for a carried
    // search, which arrives after the panel is built.
    defaultTab() {
      const state = this.stateQueryParameters;
      if (this.hasFiles && (state.asset?.length > 0 || state.itemdef?.length > 0)) {
        return 'files';
      }
      if (this.hasItems && state.itemFilterOpen) {
        return 'items';
      }
      return 'overview';
    },
    // The tab the URL asks for, which a link and a reload both carry.
    wantedTab() {
      const chosen = this.stateQueryParameters.tab;
      if (typeof chosen === 'string' && this.tabs.some(t => t.value === chosen)) {
        return chosen;
      }
      return this.defaultTab;
    },
    meta() {
      return key => this.data.getMetadata?.(key) ?? this.data[key];
    },
    columns() {
      const columns = this.meta('table:columns');
      return Array.isArray(columns) ? columns.filter(c => isObject(c)) : [];
    },
    providers() {
      let providers = [];
      if (Array.isArray(this.data.providers) && this.data.providers.length > 0) {
        providers = this.data.providers;
      }
      else if (isObject(this.data.summaries) && Array.isArray(this.data.summaries.providers)) {
        providers = this.data.summaries.providers;
      }
      else if (this.isItem && Array.isArray(this.data.properties?.providers)) {
        providers = this.data.properties.providers;
      }
      return providers.length > 0 ? providers : null;
    },
    registryEntry() {
      const url = this.root?.getAbsoluteUrl?.();
      return url ? this.entryForUrl(url) : null;
    },
    byLine() {
      const parts = byLineParts(this.providers, this.registryEntry);
      // A collection's by-line names the producer only. The host is in the
      // provider sentence.
      return byLineText(this.$t, { ...parts, official: false }, this.formatDate(this.meta('updated')), false);
    },
    description() {
      const description = this.meta('description');
      return typeof description === 'string' ? description : '';
    },
    keywords() {
      const keywords = this.meta('keywords');
      return Array.isArray(keywords) ? keywords : [];
    },
    paragraphs() {
      return this.description ? this.description.trim().split(/\n\s*\n/) : [];
    },
    firstParagraph() {
      return this.paragraphs[0] || '';
    },
    hasMoreDescription() {
      return this.paragraphs.length > 1;
    },
    dataAsset() {
      return primaryDataAsset(this.assets);
    },
    hasResourceLinks() {
      return pickResourceLinks(this.data.links).some(({ kind }) => ['readme', 'agents'].includes(kind));
    },
    facts() {
      const facts = [];
      const count = featureCount(this.data) ?? this.dataAsset?.['table:row_count'];
      if (typeof count === 'number') {
        facts.push({ key: 'features', label: this.$t('panel.facts.features'), value: formatCount(count, this.uiLanguage) });
      }
      const geometry = this.meta('geoparquet:geometry_type') ?? this.dataAsset?.['geoparquet:geometry_type'];
      const crs = this.meta('proj:code') ?? this.dataAsset?.['proj:code']
        ?? (this.meta('proj:epsg') ? `EPSG:${this.meta('proj:epsg')}` : null);
      if (geometry) {
        const value = [Array.isArray(geometry) ? geometry.join(', ') : geometry, crs].filter(Boolean).join(', ');
        facts.push({ key: 'geometry', label: this.$t('panel.facts.geometry'), value });
      }
      else if (crs) {
        facts.push({ key: 'crs', label: this.$t('panel.facts.crs'), value: crs });
      }
      if (this.isItem) {
        const datetime = this.meta('datetime');
        if (datetime) {
          facts.push({ key: 'datetime', label: this.$t('panel.facts.datetime'), value: this.formatDate(datetime, true) });
        }
      }
      else if (Array.isArray(this.data.extent?.temporal?.interval) && this.data.extent.temporal.interval.length > 0) {
        let extents = this.data.extent.temporal.interval;
        if (extents.length > 1) {
          extents = extents.slice(1);
        }
        const html = this.formatTemporalExtents(extents);
        if (html) {
          facts.push({ key: 'temporal', label: this.$t('catalog.temporalExtent'), html });
        }
      }
      const version = this.meta('version');
      if (version) {
        facts.push({
          key: 'version',
          label: this.$t('panel.facts.version'),
          value: formatVersion(version, this.uiLanguage),
        });
      }
      const license = this.meta('license');
      if (license) {
        facts.push({ key: 'license', label: this.$t('catalog.license'), html: this.formatLicense(license, null, null, this.data) });
      }
      const via = sourceLink(this.data.links);
      if (via) {
        let host = via.title || via.href;
        try {
          host = new URL(via.href).hostname.replace(/^www\./, '');
        } catch {
          // A relative or broken href keeps its title.
        }
        facts.push({ key: 'source', label: this.$t('panel.facts.source'), value: host, href: via.href });
      }
      return facts;
    },
    providerSentence() {
      const { producers, processors, hosts } = providerRoles(this.providers);
      const names = list => list.map(p => p.name).join(', ');
      const parts = [];
      if (producers.length > 0) {
        parts.push(this.$t('panel.providers.produced', { names: names(producers) }));
      }
      if (processors.length > 0) {
        parts.push(this.$t('panel.providers.processed', { names: names(processors) }));
      }
      if (hosts.length > 0) {
        parts.push(this.$t('panel.providers.hosted', { names: names(hosts) }));
      }
      if (parts.length === 0) {
        return '';
      }
      const text = parts.join(', ');
      return `${text.charAt(0).toLocaleUpperCase(this.uiLanguage)}${text.slice(1)}.`;
    },
    ignoredMetadataFields() {
      return [...getIgnoredFields(this.data, this.isItem ? undefined : 'CatalogLike'), 'table:columns'];
    },
  },
  watch: {
    wantedTab: {
      immediate: true,
      handler(tab) {
        this.tab = tab;
      }
    },
    tab(tab) {
      // The URL carries the tab, so a link and a reload both land on it. A tab
      // the page would open on anyway stays out of the URL.
      this.$store.commit('updateState', { type: 'tab', value: tab === this.defaultTab ? null : tab });
    },
    tabs(tabs) {
      if (!tabs.some(t => t.value === this.tab)) {
        this.tab = 'overview';
      }
    }
  },
  created() {
    // The by-line of a catalog reads its producer from the registry, which any
    // page may be the first to need. The action loads it once.
    if (this.$router.hasRoute('select')) {
      this.$store.dispatch('registry/load');
    }
  },
  methods: {
    formatDate(value, withTime = false) {
      return formatDay(value, this.uiLanguage, withTime);
    }
  }
};
</script>

<style lang="scss" scoped>
.entity-panel {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.head {
  display: flex;
  flex-direction: column;
  gap: 6px;

  h1 {
    margin: 0;
  }
}

.title-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;

  h1 {
    min-width: 0;
  }
}

.readiness-notice {
  margin: 0;
  font-size: 0.8125rem;
  line-height: 1.5;
  color: var(--pb-ink-2);
  text-wrap: pretty;
}

.by-line {
  font-size: 0.8125rem;
  color: var(--pb-ink-2);
}

.tab-body {
  display: flex;
  flex-direction: column;
  gap: 22px;

  &:not(.overview) {
    gap: 12px;
  }
}

.group {
  display: flex;
  flex-direction: column;
  gap: 8px;

  :deep(h2.label),
  h2.label {
    margin: 0;
  }
}

.intro :deep(.styled-description) {
  display: flex;
  flex-direction: column;
  gap: 10px;

  p {
    margin: 0;
  }
}

.more {
  align-self: flex-start;
  padding: 0;
  border: 0;
  background: none;
  color: var(--pb-accent);
  font-size: 0.8125rem;
  font-weight: 500;
}

.foot {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--pb-ink-2);
  text-wrap: pretty;
}

.details :deep(.providers),
.details :deep(.metadata) {
  margin-bottom: 0 !important;
}
</style>
