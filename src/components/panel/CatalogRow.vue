<template>
  <div
    class="cat-row catalog-card" :class="{ queued: !data, 'no-thumb': !showThumbs }"
    v-visible.400="load"
  >
    <span v-if="showThumbs" class="thumb" aria-hidden="true">
      <AuthImage v-if="hasImage" v-bind="thumbnail" alt="" lazy />
    </span>
    <span class="row-text">
      <StacLink :data="[data, catalog]" hideIcon class="stretched-link row-title" />
      <small v-if="sentence">{{ sentence }}</small>
    </span>
    <span v-if="countText" class="count">{{ countText }}</span>
  </div>
</template>

<script>
import { mapGetters, mapState } from 'vuex';
import { STAC } from 'stac-js';
import AuthImage from '../AuthImage.vue';
import CardMixin from '../CardMixin';
import StacLink from '../StacLink.vue';
import Utils from '../../utils';
import { formatCount } from '../../utils/format';

// The first sentence of a description, without Markdown.
export function firstSentence(text) {
  const plain = Utils.summarizeMd(text);
  if (!plain) {
    return '';
  }
  const match = /^(.+?[.!?])(\s|$)/u.exec(plain);
  return (match ? match[1] : plain).trim();
}

// One child of a catalog: a small thumbnail, the name, the first sentence of
// its description and its feature count.
export default {
  name: 'CatalogRow',
  components: {
    AuthImage,
    StacLink
  },
  mixins: [CardMixin],
  props: {
    catalog: { type: Object, required: true },
    // A catalog of catalogs shows rows without thumbnails.
    showThumbs: { type: Boolean, default: true }
  },
  computed: {
    ...mapState(['uiLanguage']),
    ...mapGetters(['getStac']),
    data() {
      return this.getStac(this.catalog);
    },
    sentence() {
      return this.data instanceof STAC ? firstSentence(this.data.getMetadata('description')) : '';
    },
    countText() {
      if (!(this.data instanceof STAC)) {
        return '';
      }
      const count = this.data.getMetadata('table:row_count') ?? this.data.getMetadata('geoparquet:feature_count');
      return typeof count === 'number' ? formatCount(count, this.uiLanguage) : '';
    }
  },
  methods: {
    load(visible) {
      if (this.catalog instanceof STAC) {
        return;
      }
      this.$store.commit(visible ? 'queue' : 'unqueue', this.catalog.getAbsoluteUrl());
    }
  }
};
</script>

<style lang="scss" scoped>
.cat-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 9px 12px;
  border-radius: 10px;
  transition: background 0.15s;

  &:hover,
  &:focus-within {
    background: var(--pb-fill);
  }

  &.no-thumb {
    padding: 10px 12px;
  }
}

.thumb {
  flex: none;
  width: 54px;
  height: 36px;
  border-radius: 6px;
  overflow: hidden;
  background: var(--pb-fill-2);
  box-shadow: inset 0 0 0 1px var(--pb-line);

  :deep(img) {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
}

.row-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;

  :deep(.row-title),
  :deep(.row-title a) {
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--pb-ink);
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  small {
    font-size: 0.8125rem;
    color: var(--pb-ink-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.count {
  flex: none;
  font-size: 0.8125rem;
  color: var(--pb-ink-2);
  font-variant-numeric: tabular-nums;
}
</style>
