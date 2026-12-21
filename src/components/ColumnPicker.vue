<template>
  <div class="column-picker">
    <button
      ref="trigger"
      type="button"
      class="btn btn-sm btn-outline-secondary column-picker-toggle"
      :aria-expanded="open ? 'true' : 'false'"
      :aria-controls="panelId"
      @click="toggle"
    >
      {{ $t('parquet.columnsButton', { shown: shownCount, total: columns.length }) }}
    </button>
    <div
      v-if="open"
      :id="panelId"
      class="column-picker-panel"
      role="group"
      :aria-label="$t('parquet.columnsPanel')"
      @keydown.esc.stop="close"
    >
      <input
        ref="search"
        v-model="search"
        type="search"
        class="form-control form-control-sm column-picker-search"
        :placeholder="$t('parquet.columnsSearch')"
        :aria-label="$t('parquet.columnsSearch')"
      >
      <div class="column-picker-actions">
        <button type="button" class="btn btn-sm btn-link" @click="showAll">
          {{ $t('parquet.columnsShowAll') }}
        </button>
        <button type="button" class="btn btn-sm btn-link" @click="hideAll">
          {{ $t('parquet.columnsHideAll') }}
        </button>
        <button
          type="button" class="btn btn-sm btn-link column-picker-reset"
          :disabled="!customized" @click="$emit('reset')"
        >
          {{ $t('parquet.columnsReset') }}
        </button>
      </div>
      <!-- Schema order, not alphabetical: the order the columns are written in
           is the order the publisher chose, and it is the order of the table. -->
      <ul class="column-picker-list">
        <li v-for="column in matches" :key="column.name" class="column-picker-item">
          <input
            :id="`${panelId}-${column.key}`"
            type="checkbox"
            class="form-check-input"
            :checked="!hiddenSet.has(column.name)"
            @change="toggleColumn(column.name)"
          >
          <label :for="`${panelId}-${column.key}`" class="column-picker-label">
            <span class="column-picker-name">{{ column.name }}</span>
            <span v-if="column.type" class="column-picker-type">{{ column.type }}</span>
          </label>
        </li>
      </ul>
      <p v-if="matches.length === 0" class="column-picker-empty">
        {{ $t('query.chips.noFields', { text: search }) }}
      </p>
    </div>
  </div>
</template>

<script>
// Each picker needs ids of its own, because two previews can be on one page.
let pickerCount = 0;

// Which columns the table shows. The seed is the table's own guess — the
// geometry and bbox columns are hidden, because the table shows a zoom button
// for the geometry and the boxes are the map's business — and this is where a
// reader overrides it.
export default {
  name: 'ColumnPicker',
  props: {
    // `{ name, type }` per column, in schema order.
    columns: {
      type: Array,
      required: true
    },
    hidden: {
      type: Array,
      default: () => []
    },
    // The reader has made a choice of their own, so there is something to reset
    // to the table's guess.
    customized: {
      type: Boolean,
      default: false
    }
  },
  emits: ['update:hidden', 'reset'],
  data() {
    pickerCount += 1;
    return {
      panelId: `column-picker-${pickerCount}`,
      open: false,
      search: '',
    };
  },
  computed: {
    hiddenSet() {
      return new Set(this.hidden);
    },
    shownCount() {
      return this.columns.filter(column => !this.hiddenSet.has(column.name)).length;
    },
    matches() {
      const text = this.search.trim().toLowerCase();
      // A column name can hold anything a file can, so the checkbox id is
      // derived from the position rather than from the name.
      const keyed = this.columns.map((column, index) => ({ ...column, key: index }));
      if (!text) {return keyed;}
      return keyed.filter(column => column.name.toLowerCase().includes(text));
    }
  },
  beforeUnmount() {
    this.unbind();
  },
  methods: {
    toggle() {
      this.open ? this.close() : this.openPanel();
    },
    openPanel() {
      this.open = true;
      this.search = '';
      document.addEventListener('pointerdown', this.onOutside, true);
      this.$nextTick(() => this.$refs.search?.focus());
    },
    close() {
      if (!this.open) {return;}
      this.open = false;
      this.unbind();
      // Focus goes back where it came from, or it lands on the page body and
      // the next Tab starts over at the top.
      this.$refs.trigger?.focus();
    },
    unbind() {
      document.removeEventListener('pointerdown', this.onOutside, true);
    },
    onOutside(event) {
      if (this.$el && !this.$el.contains(event.target)) {
        this.open = false;
        this.unbind();
      }
    },
    toggleColumn(name) {
      const next = new Set(this.hidden);
      next.has(name) ? next.delete(name) : next.add(name);
      this.emitHidden(next);
    },
    showAll() {
      this.emitHidden(new Set());
    },
    hideAll() {
      this.emitHidden(new Set(this.columns.map(column => column.name)));
    },
    // In schema order, so a stored list reads the way the table does.
    emitHidden(set) {
      this.$emit('update:hidden', this.columns.map(c => c.name).filter(name => set.has(name)));
    }
  }
};
</script>

<style lang="scss">
.column-picker {
  position: relative;
}

.column-picker-toggle {
  white-space: nowrap;
  font-size: 0.75rem;
  padding: 0.125rem 0.5rem;
}

.column-picker-panel {
  position: absolute;
  right: 0;
  // Above the trigger: the picker sits in the footer bar, at the bottom of the
  // drawer, so a panel below it would open off the end of the page.
  bottom: calc(100% + 4px);
  z-index: 20;
  width: 17rem;
  max-width: 80vw;
  padding: 0.5rem;
  background: var(--pb-surface, #fff);
  border: 1px solid var(--pb-line-2, rgba(0, 0, 0, 0.15));
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
}

.column-picker-actions {
  display: flex;
  gap: 0.25rem;
  padding: 0.25rem 0;

  .btn-link {
    padding: 0 0.25rem;
    font-size: 0.75rem;
  }
}

.column-picker-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 14rem;
  overflow-y: auto;
}

.column-picker-item {
  display: flex;
  align-items: baseline;
  gap: 0.375rem;
  padding: 0.0625rem 0;
}

.column-picker-label {
  display: flex;
  align-items: baseline;
  gap: 0.375rem;
  min-width: 0;
  margin: 0;
  font-size: 0.8125rem;
  cursor: pointer;
}

.column-picker-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.column-picker-type {
  font-size: 0.6875rem;
  color: var(--pb-ink-3, #777);
  font-family: var(--pb-mono, monospace);
}

.column-picker-empty {
  margin: 0.25rem 0 0;
  font-size: 0.75rem;
  color: var(--pb-ink-3, #777);
}
</style>
