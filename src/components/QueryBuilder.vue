<template>
  <div class="query-builder">
    <p v-if="columns.length === 0" class="query-builder-empty text-muted">{{ $t('query.noColumns') }}</p>
    <template v-else>
      <p class="query-builder-help">{{ help || $t('query.help') }}</p>
      <ul class="query-builder-rows">
        <li v-for="(condition, index) in modelValue" :key="condition.id" class="query-builder-row">
          <select
            :value="condition.column"
            class="form-select form-select-sm query-column"
            :aria-label="$t('query.column')"
            @change="setColumn(index, $event.target.value)"
          >
            <option value="" disabled>{{ $t('query.column') }}</option>
            <option v-for="column in columnsFor(condition)" :key="column.name" :value="column.name">
              {{ column.name }} ({{ column.type }})
            </option>
          </select>
          <select
            :value="condition.op"
            class="form-select form-select-sm query-operator"
            :aria-label="$t('query.operator')"
            :disabled="!condition.column"
            @change="update(index, { op: $event.target.value })"
          >
            <option v-for="op in operatorsFor(condition)" :key="op" :value="op">{{ $t(`query.operators.${op}`) }}</option>
          </select>
          <select
            v-if="needsValue(condition.op) && condition.kind === 'boolean'"
            :value="condition.value"
            class="form-select form-select-sm query-value"
            :aria-label="$t('query.value')"
            @change="update(index, { value: $event.target.value })"
          >
            <option value="true">{{ $t('query.true') }}</option>
            <option value="false">{{ $t('query.false') }}</option>
          </select>
          <input
            v-else-if="needsValue(condition.op)"
            :value="condition.value"
            class="form-control form-control-sm query-value"
            type="text"
            :inputmode="condition.kind === 'number' ? 'decimal' : 'text'"
            :placeholder="placeholderFor(condition)"
            :aria-label="$t('query.value')"
            spellcheck="false"
            @input="update(index, { value: $event.target.value })"
            @keydown.enter.prevent="$emit('run')"
          >
          <span v-else class="query-value" />
          <button
            type="button" class="btn btn-sm btn-outline-secondary query-remove"
            :aria-label="$t('query.remove')" :title="$t('query.remove')"
            @click="remove(index)"
          >
            &times;
          </button>
        </li>
      </ul>
      <div class="query-builder-actions">
        <button type="button" class="btn btn-sm btn-outline-primary query-add" @click="add">
          {{ $t('query.add') }}
        </button>
        <button type="button" class="btn btn-sm btn-primary query-run" :disabled="disabled" @click="$emit('run')">
          {{ $t('query.run') }}
        </button>
        <button
          v-if="canClear"
          type="button" class="btn btn-sm btn-outline-secondary query-clear"
          @click="$emit('clear')"
        >
          {{ $t('query.clear') }}
        </button>
      </div>
      <div v-if="error" class="query-builder-error alert alert-warning mt-2 mb-0" role="alert">{{ error }}</div>
    </template>
  </div>
</template>

<script>
import { columnKind, needsValue, OPERATORS_BY_KIND } from '../utils/queryBuilder';

let nextId = 0;

// A simple query builder: rows of a column, an operator and a value, which all
// must hold. The parent owns the conditions (`v-model`) and applies them on `run`.
// `columns` is the table's fields, `{ name, type }`. A column the builder cannot
// filter, such as a geometry, is not offered.
export default {
  name: 'QueryBuilder',
  props: {
    columns: {
      type: Array,
      default: () => []
    },
    modelValue: {
      type: Array,
      default: () => []
    },
    disabled: {
      type: Boolean,
      default: false
    },
    canClear: {
      type: Boolean,
      default: false
    },
    error: {
      type: String,
      default: null
    },
    // Text above the conditions in place of the default help text.
    help: {
      type: String,
      default: null
    }
  },
  emits: ['update:modelValue', 'run', 'clear'],
  methods: {
    needsValue,
    // A column of an earlier snapshot may be gone from this one. The row keeps
    // naming it, so the reader sees what the query reads.
    columnsFor(condition) {
      if (!condition.column || this.columns.some(column => column.name === condition.column)) {
        return this.columns;
      }
      return [...this.columns, { name: condition.column, type: condition.kind }];
    },
    operatorsFor(condition) {
      return OPERATORS_BY_KIND[condition.kind] ?? [];
    },
    placeholderFor(condition) {
      if (condition.kind === 'date') {return this.$t('query.datePlaceholder');}
      if (condition.kind === 'geometry') {return this.$t('query.bboxPlaceholder');}
      if (condition.kind === 'number') {return this.$t('query.numberPlaceholder');}
      return this.$t('query.textPlaceholder');
    },
    defaultValue(kind) {
      return kind === 'boolean' ? 'true' : '';
    },
    emit(list) {
      this.$emit('update:modelValue', list);
    },
    update(index, patch) {
      this.emit(this.modelValue.map((condition, at) => (at === index ? { ...condition, ...patch } : condition)));
    },
    setColumn(index, name) {
      const column = this.columns.find(c => c.name === name);
      if (!column) {return;}
      const current = this.modelValue[index];
      const kind = columnKind(column.type);
      const operators = OPERATORS_BY_KIND[kind];
      // Keep the operator and the value when the new column takes them.
      const keep = current.kind === kind && operators.includes(current.op);
      this.update(index, {
        column: name,
        kind,
        op: keep ? current.op : operators[0],
        value: keep ? current.value : this.defaultValue(kind),
      });
    },
    add() {
      const column = this.columns[0];
      const kind = columnKind(column.type);
      this.emit([...this.modelValue, {
        id: ++nextId,
        column: column.name,
        kind,
        op: OPERATORS_BY_KIND[kind][0],
        value: this.defaultValue(kind),
      }]);
    },
    remove(index) {
      this.emit(this.modelValue.filter((_, at) => at !== index));
    },
  }
};
</script>

<style lang="scss">
@import "../theme/variables.scss";

.query-builder {
  .query-builder-help {
    margin: 0 0 0.5rem;
    font-size: 0.8rem;
    color: $secondary;
  }

  .query-builder-rows {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .query-builder-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-bottom: 0.5rem;

    .query-column {
      flex: 2 1 12rem;
      font-family: $font-family-monospace;
    }

    .query-operator {
      flex: 1 1 8rem;
    }

    .query-value {
      flex: 2 1 10rem;
    }
  }

  .query-builder-actions {
    display: flex;
    gap: 0.5rem;
    margin-top: 0.5rem;
  }
}
</style>
