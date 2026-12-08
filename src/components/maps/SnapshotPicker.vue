<template>
  <div v-if="visible" class="map-snapshotpicker">
    <button
      type="button" class="snapshot-toggle" :class="{ open }"
      :title="$t('mapping.snapshots.title')" :aria-label="$t('mapping.snapshots.title')"
      :aria-expanded="open"
      @click="open = !open"
    >
      <BIconClockHistory />
    </button>
    <div v-if="open" class="snapshot-panel">
      <div v-if="tilesShown" class="snapshot-header">
        <strong>{{ $t('mapping.snapshots.tilesShown') }}</strong>
      </div>
      <ul class="snapshot-list" role="listbox" :aria-label="$t('mapping.snapshots.title')">
        <li
          v-if="showTilesOption"
          class="snapshot-option snapshot-tiles"
          role="option" aria-selected="false" tabindex="0"
          @click="chooseTiles"
          @keydown.enter.prevent="chooseTiles"
          @keydown.space.prevent="chooseTiles"
        >
          {{ $t('mapping.snapshots.showTiles') }}
        </li>
        <li
          v-for="snapshot in snapshots" :key="snapshot.id"
          class="snapshot-option" :class="{ selected: isOnMap(snapshot.id) }"
          role="option" :aria-selected="isOnMap(snapshot.id)" tabindex="0"
          @click="choose(snapshot.id)"
          @keydown.enter.prevent="choose(snapshot.id)"
          @keydown.space.prevent="choose(snapshot.id)"
        >
          {{ snapshot.label }}<span v-if="isOnMap(snapshot.id)" class="snapshot-onmap"> ({{ $t('mapping.snapshots.onMap') }})</span>
        </li>
      </ul>
    </div>
  </div>
</template>

<script>
import BIconClockHistory from '~icons/bi/clock-history';

// A map control for the snapshot of the Iceberg table the map draws. The icon
// opens a list of the table's snapshots. `snapshots` is `[{ id, label }]`,
// newest first, and `onMapId` is the id of the snapshot that the map draws, or
// '' when it draws none. `tilesShown` is true when the map draws tiles in place
// of the table. A choice of any snapshot then draws the table.
// `tilesAvailable` is true when the collection has tiles. While the map draws a
// snapshot in their place, the list starts with an entry that shows the tiles
// again. The control hides when the table has one snapshot and the map draws
// it, and nothing else can be chosen.
export default {
  name: 'SnapshotPicker',
  components: { BIconClockHistory },
  props: {
    snapshots: { type: Array, default: () => [] },
    onMapId: { type: String, default: '' },
    tilesShown: { type: Boolean, default: false },
    tilesAvailable: { type: Boolean, default: false },
  },
  emits: ['select', 'show-tiles'],
  data() {
    return { open: false };
  },
  computed: {
    // The entry at the top of the list that brings the tiles back.
    showTilesOption() {
      return this.tilesAvailable && !this.tilesShown;
    },
    visible() {
      if (this.snapshots.length === 0) {return false;}
      return this.snapshots.length > 1 || this.tilesShown || this.showTilesOption;
    },
  },
  methods: {
    isOnMap(id) {
      return Boolean(this.onMapId) && id === this.onMapId;
    },
    choose(id) {
      this.open = false;
      if (!this.isOnMap(id)) {this.$emit('select', id);}
    },
    chooseTiles() {
      this.open = false;
      this.$emit('show-tiles');
    },
  },
};
</script>

<style lang="scss" scoped>
.map-snapshotpicker {
  position: absolute;
  // src/theme/page.scss sets the z-index on the map, above the style picker.
  z-index: 2;
  left: 10px;
  top: 10px;
}

.snapshot-toggle {
  width: 29px;
  height: 29px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  background: white;
  border: 0;
  border-radius: 4px;
  box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.1);
  cursor: pointer;

  &:hover,
  &.open {
    background: #f2f2f2;
  }
}

.snapshot-panel {
  margin: 4px 0 0;
  background: white;
  border: 1px solid #ccc;
  border-radius: 2px;
  // A label holds a time, a 19-digit id and tags, so the list sets the width.
  width: max-content;
  max-width: calc(100vw - 60px);
}

.snapshot-header {
  padding: 4px 8px;
  border-bottom: 1px solid #ddd;
  font-size: 0.8rem;
  // The heading wraps at the width of the list. It does not widen the panel.
  width: 0;
  min-width: 100%;
}

.snapshot-list {
  list-style: none;
  margin: 0;
  padding: 2px 0;
  max-height: 240px;
  overflow: auto;
}

.snapshot-onmap {
  font-family: system-ui, sans-serif;
  font-weight: normal;
  color: #555;
}

.snapshot-option {
  padding: 3px 8px;
  font-size: 0.8rem;
  font-family: monospace;
  white-space: nowrap;
  cursor: pointer;

  &:hover {
    background: #f2f2f2;
  }

  &.selected {
    font-weight: bold;
    background: #e8eefc;
  }
}

// The tiles entry is not a snapshot, so it uses the body font and a rule
// below it.
.snapshot-tiles {
  font-family: inherit;
  font-weight: bold;
  border-bottom: 1px solid #ddd;
}
</style>
