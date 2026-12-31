<template>
  <div class="asset-alternative">
    <h4 class="mb-4" v-html="fileFormat" />
    <!-- Getting the data is one question, so the published bytes and the
         formats this browser can write them in answer it together. -->
    <div class="get-data">
      <HrefActions isAsset :data="asset" :shown="shown" @show="show" :auth="auth" />
      <slot name="formats" />
    </div>
    <div :class="compact ? 'mt-2' : 'mt-4'" v-if="asset.description">
      <Description :description="asset.description" compact />
    </div>
    <!-- Compact mode is the Files panel, where the card is one of many and a
         checksum field opened by default would be most of its height. -->
    <Disclosure v-if="compact" :title="$t('panel.moreDetails')" class="meta-details">
      <MetadataGroups :data="resolvedAsset" :ignoreFields="ignoredMetadataFields" title="" type="Asset" />
    </Disclosure>
    <MetadataGroups v-else class="mt-4" :data="resolvedAsset" :ignoreFields="ignoredMetadataFields" title="" type="Asset" />
  </div>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import { formatMediaType } from '@radiantearth/stac-fields/formatters';
import Description from './Description.vue';
import Disclosure from './layout/Disclosure.vue';
import HrefActions from './HrefActions.vue';
import StacFieldsMixin from './StacFieldsMixin';
import AuthUtils from './auth/utils';
import { isObject, size } from 'stac-js/src/utils.js';
import { Asset, STACReference } from 'stac-js';
import { getIgnoredFields } from '../ignored-metadata.js';

export default {
  name: 'AssetAlternative',
  components: {
    Description,
    Disclosure,
    HrefActions,
    MetadataGroups: defineAsyncComponent(() => import('./MetadataGroups.vue'))
  },
  mixins: [
    StacFieldsMixin({ formatMediaType })
  ],
  props: {
    asset: {
      type: Object,
      required: true
    },
    shown: {
      type: Boolean,
      default: false
    },
    compact: {
      type: Boolean,
      default: false
    }
  },
  emits: ['show'],
  computed: {
    ignoredMetadataFields() {
      return getIgnoredFields(this.asset);
    },
    resolvedAsset() {
      if (Array.isArray(this.asset['storage:refs'])) {
        const asset = new Asset(this.asset);
        asset['storage:schemes'] = this.resolveStorage(this.asset);
        return asset;
      }
      return this.asset;
    },
    fileFormat() {
      if (typeof this.asset.type === "string" && this.asset.type.length > 0) {
        return this.formatMediaType(this.asset.type);
      }
      return null;
    },
    auth() {
      return AuthUtils.resolveAuth(this.asset);
    }
  },
  methods: {
    resolveStorage(obj) {
      if (obj instanceof STACReference) {
        const refs = obj.getMetadata('storage:refs');
        const schemes = obj.getMetadata('storage:schemes');
        if (size(refs) > 0 && size(schemes) > 0) {
          return refs
            .map(ref => schemes[ref])
            .filter(ref => isObject(ref));
        }
      }
      return [];
    },
    show() {
      this.$emit('show', ...arguments);
    }
  }
};
</script>

<style lang="scss" scoped>
.asset-alternative {
  padding: 1rem;
}

.get-data {
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: flex-start;
}

.meta-details {
  margin-top: 0.5rem;
}
</style>
