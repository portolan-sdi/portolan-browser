<template>
  <div class="file asset" :class="{ open: expanded }" :id="uid">
    <button
      type="button" class="file-head" :aria-expanded="expanded ? 'true' : 'false'"
      :aria-controls="`${uid}-body`" @click="toggle"
    >
      <span class="file-text">
        <b :title="title">{{ title }}</b>
        <small>
          <span v-if="format">{{ format }}</span>
          <span v-if="format && size" aria-hidden="true"> · </span>
          <span v-if="size">{{ size }}</span>
          <span v-if="asset.deprecated" class="deprecated"> · {{ $t('deprecated') }}</span>
          <span v-if="shown" class="shown" :title="$t('assets.currentlyShown')"> · {{ $t('panel.files.onMap') }}</span>
        </small>
      </span>
      <BIconChevronDown class="chev" :class="{ open: expanded }" aria-hidden="true" />
    </button>
    <div v-if="expanded" :id="`${uid}-body`" class="file-body">
      <SegmentedControl
        v-if="hasAlternatives" v-model="activeAlternative" small :label="$t('assets.alternate.main')"
        :options="alternativeOptions"
      />
      <AssetAlternative compact :asset="currentAsset" :shown="shown" @show="$emit('show', ...arguments)">
        <!-- Beside the plain Download the actions offer: the same rows, written
             in another format by this browser. Absent unless the asset is
             vector parquet, which is the only thing that reader can read. -->
        <template #formats>
          <FileFormats v-if="!definition" :asset="currentAsset" />
        </template>
      </AssetAlternative>
    </div>
  </div>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import { mapState } from 'vuex';
import { formatMediaType } from '@radiantearth/stac-fields/formatters';
import { isObject, size } from 'stac-js/src/utils.js';
import BIconChevronDown from '~icons/bi/chevron-down';
import StacFieldsMixin from '../StacFieldsMixin';
import SegmentedControl from '../layout/SegmentedControl.vue';
import { formatBytes, htmlToText } from '../../utils/format';

const MAIN = '__main__';

// One file of the Files tab: the name, then format and size as secondary
// text. It opens to the actions the asset had before (show on map, copy,
// download, plugins) and its metadata.
export default {
  name: 'FileRow',
  components: {
    AssetAlternative: defineAsyncComponent(() => import('../AssetAlternative.vue')),
    BIconChevronDown,
    FileFormats: defineAsyncComponent(() => import('./FileFormats.vue')),
    SegmentedControl
  },
  mixins: [
    StacFieldsMixin({ formatMediaType })
  ],
  props: {
    asset: { type: Object, required: true },
    shown: { type: Boolean, default: false },
    definition: { type: Boolean, default: false }
  },
  emits: ['show'],
  data() {
    return {
      expanded: false,
      activeAlternative: MAIN
    };
  },
  computed: {
    ...mapState(['stateQueryParameters', 'uiLanguage']),
    type() {
      return this.definition ? 'itemdef' : 'asset';
    },
    // The same id the accordion used, so an open file in the URL still opens.
    uid() {
      return `${this.type}-${this.asset.getKey().toLowerCase().replace(/[^\w]/g, '-')}`;
    },
    title() {
      return this.asset.title || this.asset.getKey();
    },
    format() {
      if (typeof this.asset.type !== 'string' || this.asset.type.length === 0) {
        return null;
      }
      const html = this.formatMediaType(this.asset.type, null, { shorten: true });
      return htmlToText(html);
    },
    size() {
      const bytes = this.asset['file:size'] ?? this.asset.getMetadata?.('file:size');
      return formatBytes(bytes, this.uiLanguage);
    },
    alternatives() {
      if (!isObject(this.asset.alternate)) {
        return {};
      }
      const alternates = {};
      for (const key in this.asset.alternate) {
        alternates[key] = this.asset.alternate[key].fillAlternate();
      }
      return alternates;
    },
    hasAlternatives() {
      return size(this.alternatives) > 0;
    },
    alternativeOptions() {
      return [
        { value: MAIN, label: this.asset['alternate:name'] || this.$t('assets.alternate.main') },
        ...Object.entries(this.alternatives).map(([key, alt]) => ({ value: key, label: alt['alternate:name'] || key }))
      ];
    },
    currentAsset() {
      return this.alternatives[this.activeAlternative] || this.asset;
    }
  },
  created() {
    this.expanded = this.stateQueryParameters[this.type]?.includes(this.uid) || false;
  },
  methods: {
    toggle() {
      this.expanded = !this.expanded;
      this.$store.commit(this.expanded ? 'openCollapsible' : 'closeCollapsible', { type: this.type, uid: this.uid });
    }
  }
};
</script>

<style lang="scss" scoped>
.file {
  margin: 0 -10px;
  border-radius: 9px;

  &.open {
    background: var(--pb-fill);
  }
}

.file-head {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 7px 10px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--pb-ink);
  text-align: left;

  &:hover {
    background: var(--pb-fill);
  }
}

.file-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;

  b {
    font-weight: 500;
    font-size: 0.875rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  small {
    font-size: 0.78rem;
    color: var(--pb-ink-2);
    font-variant-numeric: tabular-nums;
  }

  .shown {
    color: var(--pb-accent);
  }
}

.chev {
  flex: none;
  width: 12px;
  height: 12px;
  color: var(--pb-ink-3);
  transition: transform 0.2s var(--pb-ease);

  &.open {
    transform: rotate(180deg);
  }
}

.file-body {
  padding: 4px 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;

  :deep(.asset-alternative) {
    padding: 0;

    h4 {
      display: none;
    }
  }
}
</style>
