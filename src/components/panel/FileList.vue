<template>
  <div class="files assets">
    <section v-for="group in groups" :key="group.key" class="file-group" :class="`group-${group.key}`">
      <h2>{{ $t(`panel.files.groups.${group.key}`) }}</h2>
      <FileRow
        v-for="asset in group.assets" :key="asset.getKey()" :asset="asset"
        :shown="isShown(asset)" :definition="definition"
        @show="(...args) => $emit('show-asset', ...args)"
      />
    </section>
    <p v-if="groups.length === 0" class="none">{{ $t('panel.files.none') }}</p>
  </div>
</template>

<script>
import FileRow from './FileRow.vue';
import { groupAssets } from '../../utils/assetGroups';

// The files of a collection or an item under plain headings: Data, Map tiles,
// Documentation, Styles, Earlier versions and Other.
export default {
  name: 'FileList',
  components: {
    FileRow
  },
  props: {
    assets: { type: Array, default: () => [] },
    // The assets the map shows now.
    shown: { type: Array, default: () => [] },
    definition: { type: Boolean, default: false }
  },
  emits: ['show-asset'],
  computed: {
    groups() {
      return groupAssets(this.assets);
    }
  },
  methods: {
    isShown(asset) {
      return this.shown.some(s => s === asset || s?.getAbsoluteUrl?.() === asset.getAbsoluteUrl?.());
    }
  }
};
</script>

<style lang="scss" scoped>
.files {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.file-group h2 {
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--pb-ink-3);
  padding: 0 0 4px;
  margin: 0;
}

.none {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--pb-ink-2);
}
</style>
