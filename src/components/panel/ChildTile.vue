<template>
  <article class="child-tile catalog-card" :class="{ queued: !data }" v-visible.400="load">
    <span class="tile-thumb" aria-hidden="true">
      <AuthImage v-if="image" v-bind="image" alt="" lazy />
      <span v-else class="tile-initial">{{ initial }}</span>
    </span>
    <span class="tile-text">
      <StacLink :data="[data, catalog]" hideIcon class="stretched-link tile-title" />
      <small v-if="summary" class="tile-summary">{{ summary }}</small>
      <small v-if="countText" class="tile-count">{{ countText }}</small>
    </span>
  </article>
</template>

<script>
import { mapGetters, mapState } from 'vuex';
import { STAC } from 'stac-js';
import AuthImage from '../AuthImage.vue';
import CardMixin from '../CardMixin';
import StacLink from '../StacLink.vue';
import Utils from '../../utils';
import { getDisplayTitle } from '../../models/stac';
import { firstSentence, formatCount } from '../../utils/format';
import { featureCount } from '../../utils/stacInfo';

// A child without a thumbnail of its own shows the first thumbnail found this
// many levels down. The search follows the first child of each level only, so
// one tile loads no more than INHERIT_DEPTH documents.
export const INHERIT_DEPTH = 3;
export const INHERIT_WIDTH = 1;

// The thumbnail of a STAC object, in the shape AuthImage takes.
function thumbnailOf(stac, crossorigin) {
  if (!(stac instanceof STAC) || typeof stac.getThumbnails !== 'function') {
    return null;
  }
  const thumbnails = stac.getThumbnails(true, 'thumbnail', true);
  return thumbnails.length > 0 ? { src: thumbnails[0].getAbsoluteUrl(), crossorigin } : null;
}

// Looks for a thumbnail under `stac`, breadth first. Returns the thumbnail, or
// null, and the URLs of the children that must load before the search can go on.
export function findInheritedThumbnail(stac, getStac, crossorigin = null) {
  let level = [stac];
  const pending = [];
  for (let depth = 0; depth < INHERIT_DEPTH && level.length > 0; depth++) {
    const next = [];
    for (const node of level) {
      if (!(node instanceof STAC) || typeof node.getChildLinks !== 'function') {
        continue;
      }
      for (const link of node.getChildLinks().slice(0, INHERIT_WIDTH)) {
        // getStac resolves a relative link against the page, so give it the
        // link made absolute against the catalog that holds it.
        const url = link.getAbsoluteUrl?.();
        const child = url ? getStac(url, true) : null;
        if (child instanceof STAC) {
          const found = thumbnailOf(child, crossorigin);
          if (found) {
            return { thumbnail: found, pending: [] };
          }
          next.push(child);
        }
        else if (url && !(child instanceof Error)) {
          pending.push(url);
        }
      }
    }
    // Load one level at a time, so a match on this level stops the search.
    if (pending.length > 0) {
      return { thumbnail: null, pending };
    }
    level = next;
  }
  return { thumbnail: null, pending: [] };
}

// One child of a catalog as a tile: a 3:2 thumbnail, the name, a summary and
// the feature count. The grid that holds the tiles sets their size.
export default {
  name: 'ChildTile',
  components: {
    AuthImage,
    StacLink
  },
  mixins: [CardMixin],
  props: {
    catalog: { type: Object, required: true },
    // Show the whole description, not only its first sentence.
    fullSummary: { type: Boolean, default: false }
  },
  data() {
    return {
      visible: false
    };
  },
  computed: {
    ...mapState(['uiLanguage', 'crossOriginMedia']),
    ...mapGetters(['getStac']),
    data() {
      return this.getStac(this.catalog);
    },
    inherited() {
      if (!this.visible || !(this.data instanceof STAC) || this.thumbnail) {
        return { thumbnail: null, pending: [] };
      }
      return findInheritedThumbnail(this.data, this.getStac, this.crossOriginMedia);
    },
    image() {
      if (this.thumbnail) {
        return { src: this.thumbnail.src, crossorigin: this.thumbnail.crossorigin };
      }
      return this.inherited.thumbnail;
    },
    initial() {
      const title = this.data instanceof STAC ? getDisplayTitle(this.data) : (this.catalog.title || '');
      return String(title).trim().charAt(0).toLocaleUpperCase(this.uiLanguage) || '·';
    },
    summary() {
      if (!(this.data instanceof STAC)) {
        return '';
      }
      const description = this.data.getMetadata('description');
      return this.fullSummary ? Utils.summarizeMd(description) : firstSentence(description);
    },
    countText() {
      if (!(this.data instanceof STAC)) {
        return '';
      }
      const count = featureCount(this.data);
      return count === null
        ? ''
        : this.$t('panel.tile.features', { count: formatCount(count, this.uiLanguage) }, count);
    }
  },
  watch: {
    'inherited.pending': {
      handler(urls) {
        for (const url of urls) {
          if (this.attempted.has(url)) {
            continue;
          }
          this.attempted.add(url);
          this.$store.commit('queue', url);
        }
      }
    }
  },
  created() {
    // The documents this tile has asked for. The queue drops a URL as soon as
    // it loads it, so the watcher needs its own record to keep from asking
    // again on every recompute. It drives no rendering, so it stays off `data`.
    this.attempted = new Set();
  },
  methods: {
    load(visible) {
      this.visible = visible;
      const url = this.catalog instanceof STAC ? null : this.catalog.getAbsoluteUrl();
      if (visible) {
        if (url) {
          this.$store.commit('queue', url);
        }
        return;
      }
      // Off screen the tile shows nothing, so it stops the search and drops
      // what it has asked for and not received.
      if (url) {
        this.$store.commit('unqueue', url);
      }
      for (const pending of this.attempted) {
        this.$store.commit('unqueue', pending);
      }
      this.attempted.clear();
    }
  }
};
</script>

<style lang="scss" scoped>
.child-tile {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 8px 8px 12px;
  // Concentric with the 10px thumbnail at the 8px inset, so the nested
  // corners share a center instead of pinching.
  border-radius: 18px;
  transition: background 0.15s var(--pb-ease);

  &:focus-within {
    background: var(--pb-fill);
  }

  // Hover-capable pointers only: on touch the wash would stick after a tap.
  @media (hover: hover) {
    &:hover {
      background: var(--pb-fill);
    }
  }
}

.tile-thumb {
  position: relative;
  display: block;
  aspect-ratio: 3 / 2;
  border-radius: 10px;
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

.tile-initial {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  font-size: 1.75rem;
  font-weight: 600;
  color: var(--pb-ink-3);
}

.tile-text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding: 0 4px;
}

.tile-title {
  font-size: 0.9375rem;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--pb-ink);

  &:hover {
    text-decoration: none;
  }
}

.tile-summary {
  font-size: 0.8125rem;
  line-height: 1.4;
  color: var(--pb-ink-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.tile-count {
  font-size: 0.75rem;
  color: var(--pb-ink-3);
  font-variant-numeric: tabular-nums;
}
</style>
