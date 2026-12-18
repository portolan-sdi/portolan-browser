<template>
  <button
    v-if="enabled" type="button" class="favorite-toggle" :class="{ on: isOn, labelled }"
    :aria-pressed="isOn ? 'true' : 'false'" :title="tooltip" @click.stop.prevent="toggle"
  >
    <BIconStarFill v-if="isOn" aria-hidden="true" />
    <BIconStar v-else aria-hidden="true" />
    <span :class="{ 'visually-hidden': !labelled }">{{ labelled ? label : tooltip }}</span>
  </button>
</template>

<script>
import { mapState } from 'vuex';
import BIconStar from '~icons/bi/star';
import BIconStarFill from '~icons/bi/star-fill';
import { toFavorite } from '../../store/favorites';
import { catalogKey } from '../../utils/registry';

// The key two links of one catalog share: a link to its folder and a link
// to its catalog.json are the same favorite.
function keyOf(href) {
  try {
    return catalogKey(href) || href;
  } catch {
    return href;
  }
}

// A star that adds a catalog, collection, or item to the favorites, or
// removes it. `source` is a STAC object or { href, title, type }.
export default {
  name: 'FavoriteToggle',
  components: {
    BIconStar,
    BIconStarFill
  },
  props: {
    source: { type: Object, required: true },
    // Show the text beside the star.
    labelled: { type: Boolean, default: false }
  },
  computed: {
    ...mapState(['showFavorites']),
    ...mapState('favorites', ['favorites']),
    enabled() {
      return this.showFavorites && Boolean(this.favorite);
    },
    favorite() {
      return toFavorite(this.source);
    },
    stored() {
      if (!this.favorite) {
        return null;
      }
      const key = keyOf(this.favorite.href);
      return this.favorites.find(other => other.href === this.favorite.href || keyOf(other.href) === key) || null;
    },
    isOn() {
      return Boolean(this.stored);
    },
    tooltip() {
      return this.$t(this.isOn ? 'favorites.remove' : 'favorites.add');
    },
    label() {
      return this.$t(this.isOn ? 'favorites.saved' : 'favorites.label');
    }
  },
  methods: {
    toggle() {
      if (this.stored) {
        this.$store.commit('favorites/remove', this.stored.href);
      }
      else {
        this.$store.commit('favorites/add', this.favorite);
      }
    }
  }
};
</script>

<style lang="scss" scoped>
.favorite-toggle {
  // Holds the hidden label, which is positioned.
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 8px;
  background: none;
  color: var(--pb-ink-3);
  transition: background 0.15s var(--pb-ease), color 0.15s var(--pb-ease);

  &:hover {
    background: var(--pb-fill);
    color: var(--pb-ink);
  }

  &.on {
    color: #a86f00;
  }

  &.labelled {
    width: auto;
    padding: 0 12px;
    border-color: var(--pb-line-2);
    background: var(--pb-raised);
    color: var(--pb-ink);
    font-size: 0.8125rem;
    font-weight: 500;

    &.on svg {
      color: #a86f00;
    }
  }

  svg {
    width: 15px;
    height: 15px;
  }
}
</style>
