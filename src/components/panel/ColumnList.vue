<template>
  <div class="column-list">
    <label v-if="showFilter" class="field filter-cols">
      <input
        v-model="query" type="search" autocomplete="off"
        :placeholder="$t('panel.columns.filter')" :aria-label="$t('panel.columns.filter')"
      >
    </label>
    <div class="cols">
      <div v-for="column in shown" :key="column.name" class="col">
        <div class="col-head">
          <b>{{ column.name }}</b>
          <span v-if="column.type">{{ column.type }}</span>
        </div>
        <p v-if="column.description">{{ column.description }}</p>
      </div>
      <p v-if="shown.length === 0" class="none">{{ $t('panel.columns.noMatch', { query: query.trim() }) }}</p>
    </div>
  </div>
</template>

<script>
import Utils from '../../utils';

// A filter field appears only past this many columns.
export const FILTER_THRESHOLD = 12;

// The columns of `table:columns`: name and type in monospace, description below.
export default {
  name: 'ColumnList',
  props: {
    // [{ name, type?, description? }]
    columns: { type: Array, default: () => [] }
  },
  data() {
    return {
      query: ''
    };
  },
  computed: {
    valid() {
      return this.columns.filter(c => c && typeof c.name === 'string');
    },
    showFilter() {
      return this.valid.length > FILTER_THRESHOLD;
    },
    shown() {
      const query = this.query.trim();
      if (!query) {
        return this.valid;
      }
      return this.valid.filter(c => Utils.search(query, [c.name, c.type, c.description]));
    }
  }
};
</script>

<style lang="scss" scoped>
.column-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.field {
  display: flex;
  align-items: center;
  height: 28px;
  margin: 0;
  padding: 0 10px;
  background: var(--pb-fill);
  border-radius: 8px;

  &:focus-within {
    background: var(--pb-raised);
    box-shadow: 0 0 0 1px var(--pb-line-2), 0 0 0 4px var(--pb-accent-soft);
  }

  input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: 0;
    background: transparent;
    font-size: 0.8125rem;
  }
}

.cols {
  display: flex;
  flex-direction: column;
}

.col {
  padding: 10px 0;
  border-top: 1px solid var(--pb-line);
  display: flex;
  flex-direction: column;
  gap: 3px;

  &:first-child {
    border-top: 0;
    padding-top: 2px;
  }

  .col-head {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    font-family: var(--pb-mono);
  }

  b {
    font-size: 0.78rem;
    font-weight: 500;
    overflow-wrap: anywhere;
  }

  span {
    font-size: 0.72rem;
    color: var(--pb-ink-3);
    text-align: right;
    overflow-wrap: anywhere;
  }

  p {
    margin: 0;
    font-size: 0.8125rem;
    color: var(--pb-ink-2);
    text-wrap: pretty;
  }
}

.none {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--pb-ink-2);
}
</style>
