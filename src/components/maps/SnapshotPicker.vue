<template>
  <div v-if="snapshots.length > 1" class="map-snapshotpicker">
    <button
      type="button" class="snapshot-toggle" :class="{ open }"
      :title="$t('mapping.snapshots.title')" :aria-label="$t('mapping.snapshots.title')"
      :aria-expanded="open"
      @click="open = !open"
    >
      <BIconClockHistory />
    </button>
    <ul v-if="open" class="snapshot-list" role="listbox" :aria-label="$t('mapping.snapshots.title')">
      <li
        v-for="snapshot in snapshots" :key="snapshot.id"
        class="snapshot-option" :class="{ selected: snapshot.id === selected }"
        role="option" :aria-selected="snapshot.id === selected" tabindex="0"
        @click="choose(snapshot.id)"
        @keydown.enter.prevent="choose(snapshot.id)"
        @keydown.space.prevent="choose(snapshot.id)"
      >
        {{ snapshot.label }}
      </li>
    </ul>
  </div>
</template>

<script>
import BIconClockHistory from '~icons/bi/clock-history';

// A map control for the snapshot of the Iceberg table the map draws. The icon
// opens a list of the table's snapshots. `snapshots` is `[{ id, label }]`,
// newest first, and `selected` is the id on the map now. The control hides when
// the table has one snapshot, because there is nothing to choose.
export default {
  name: 'SnapshotPicker',
  components: { BIconClockHistory },
  props: {
    snapshots: { type: Array, default: () => [] },
    selected: { type: String, default: '' },
  },
  emits: ['select'],
  data() {
    return { open: false };
  },
  methods: {
    choose(id) {
      this.open = false;
      if (id !== this.selected) {this.$emit('select', id);}
    },
  },
};
</script>

<style lang="scss" scoped>
.map-snapshotpicker {
  position: absolute;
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

.snapshot-list {
  list-style: none;
  margin: 4px 0 0;
  padding: 2px 0;
  background: white;
  border: 1px solid #ccc;
  border-radius: 2px;
  max-height: 240px;
  // A label holds a time, a 19-digit id and tags, so the list takes its width.
  width: max-content;
  max-width: calc(100vw - 60px);
  overflow: auto;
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
</style>
