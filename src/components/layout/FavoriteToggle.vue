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
    enabled() {
      return this.showFavorites && Boolean(this.favorite);
    },
    favorite() {
      return toFavorite(this.source);
    },
    // The store matches spellings of one address, so a star rendered for a
    // folder link finds the favorite stored under its catalog.json link.
    stored() {
      return this.$store.getters['favorites/findFavorite'](this.source);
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
      this.$store.dispatch('favorites/toggle', this.source);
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

  // Hover-capable pointers only: on touch the wash would stick after a tap.
  @media (hover: hover) {
    &:hover {
      background: var(--pb-fill);
      color: var(--pb-ink);
    }
  }

  &.on {
    color: var(--pb-star);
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
      color: var(--pb-star);
    }
  }

  svg {
    width: 15px;
    height: 15px;
  }
}
</style>
