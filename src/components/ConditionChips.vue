<template>
  <div class="condition-chips" :class="{ 'is-disabled': disabled }">
    <ul class="chip-bar">
      <li v-for="condition in modelValue" :key="condition.id" class="chip-item">
        <span class="chip" :class="{ 'chip-off': !isEnabled(condition), 'chip-extent': isExtent(condition) }">
          <input
            :id="`chip-toggle-${condition.id}`"
            class="chip-toggle form-check-input"
            type="checkbox"
            :checked="isEnabled(condition)"
            :disabled="disabled"
            :title="toggleTitle(condition)"
            :aria-label="toggleTitle(condition)"
            @change="toggle(condition)"
          >
          <button
            type="button"
            class="chip-label"
            :disabled="disabled || isExtent(condition)"
            :title="chipTitle(condition)"
            :aria-expanded="editing === condition.id ? 'true' : 'false'"
            @click="onChipClick(condition)"
          >
            {{ chipLabel(condition) }}
          </button>
          <button
            v-if="!isExtent(condition)"
            type="button"
            class="chip-remove"
            :disabled="disabled"
            :title="$t('query.chips.remove', { label: chipLabel(condition) })"
            :aria-label="$t('query.chips.remove', { label: chipLabel(condition) })"
            @click="remove(condition.id)"
          >
            &times;
          </button>
        </span>
        <!-- The editor of this chip. It sits beside the chip it edits, so the
             reader's eye does not leave the condition they are changing. -->
        <div v-if="editing === condition.id" class="chip-popover chip-editor">
          <select
            class="form-select form-select-sm chip-operator"
            :value="condition.op"
            :aria-label="$t('query.operator')"
            @change="setOperator(condition, $event.target.value)"
          >
            <option v-for="op in operatorsFor(condition)" :key="op" :value="op">
              {{ $t(`query.operators.${op}`) }}
            </option>
          </select>
          <select
            v-if="needsValue(condition.op) && valueKind(condition) === 'boolean'"
            class="form-select form-select-sm chip-value"
            :value="condition.value"
            :aria-label="$t('query.value')"
            @change="setValue(condition, $event.target.value, true)"
          >
            <option value="true">{{ $t('query.true') }}</option>
            <option value="false">{{ $t('query.false') }}</option>
          </select>
          <input
            v-else-if="needsValue(condition.op)"
            ref="valueInput"
            class="form-control form-control-sm chip-value"
            type="text"
            :value="draftFor(condition)"
            :inputmode="valueKind(condition) === 'number' ? 'decimal' : 'text'"
            :placeholder="placeholderFor(condition)"
            :aria-label="$t('query.value')"
            spellcheck="false"
            @input="setValue(condition, $event.target.value)"
            @keydown.enter.prevent="closeEditor"
          >
          <button type="button" class="btn btn-sm btn-primary chip-done" @click="closeEditor">
            {{ $t('query.chips.done') }}
          </button>
        </div>
      </li>
      <li class="chip-item">
        <button
          type="button"
          class="chip chip-add"
          :disabled="disabled || columns.length === 0"
          :aria-expanded="adding ? 'true' : 'false'"
          :title="columns.length === 0 ? $t('query.noColumns') : $t('query.chips.addFilter')"
          @click="toggleAdd"
        >
          + {{ $t('query.chips.addFilter') }}
        </button>
        <!-- The field list. A wide table has hundreds of columns, so it is
             searchable rather than a drop-down the reader scrolls. -->
        <div v-if="adding" class="chip-popover chip-fields">
          <input
            ref="search"
            v-model="search"
            class="form-control form-control-sm chip-search"
            type="text"
            :placeholder="$t('query.chips.searchFields')"
            :aria-label="$t('query.chips.searchFields')"
            spellcheck="false"
          >
          <ul class="chip-field-list">
            <li v-for="column in matchingColumns" :key="column.name">
              <button type="button" class="chip-field" @click="addFilter(column)">
                <span class="chip-field-name">{{ column.name }}</span>
                <span class="chip-field-type">{{ column.type }}</span>
              </button>
            </li>
            <li v-if="matchingColumns.length === 0" class="chip-field-none">
              {{ $t('query.chips.noFields', { text: search }) }}
            </li>
          </ul>
          <button
            v-if="canDrawArea"
            type="button"
            class="chip-field chip-draw-area"
            @click="drawArea"
          >
            {{ drawing ? $t('query.chips.cancelDraw') : $t('query.chips.drawArea') }}
          </button>
        </div>
      </li>
      <li v-if="userConditions(modelValue).length > 0" class="chip-item">
        <button type="button" class="chip chip-clear" :disabled="disabled" @click="clearAll">
          {{ $t('query.chips.clearAll') }}
        </button>
      </li>
    </ul>
    <div v-if="error" class="chip-error alert alert-warning mt-2 mb-0" role="alert">{{ error }}</div>
  </div>
</template>

<script>
import {
  conditionValueKind, conditionType, createAttributeCondition, isEnabledCondition, needsValue,
  CONDITION_AREA, CONDITION_EXTENT, OPERATORS_BY_KIND, userConditions,
} from '../utils/queryBuilder';

// Long enough that a burst of typing settles before the table re-queries,
// short enough that the result feels like an answer to what was typed. The
// conditions apply themselves, so this is the whole of what stands between a
// keystroke and a read of the file.
const VALUE_DEBOUNCE_MS = 300;

/**
 * The filter bar of a data preview: one chip per condition, a field picker,
 * and a Clear all.
 *
 * The parent owns the conditions (`v-model`) and re-queries whenever they
 * change, so there is no Run button. A chip the reader is still filling in has
 * no value yet, which `isCompleteCondition` already leaves out of the SQL — so
 * an unfinished chip costs no read.
 *
 * `columns` is the fields a filter can be built on, as `filterableColumns`
 * returns them. `geometryColumn` is the column the extent chip and a drawn
 * area filter; without one the parent passes no extent chip and sets
 * `canDrawArea` to false.
 */
export default {
  name: 'ConditionChips',
  props: {
    modelValue: {
      type: Array,
      default: () => []
    },
    columns: {
      type: Array,
      default: () => []
    },
    disabled: {
      type: Boolean,
      default: false
    },
    // A map is on the page and the table has a geometry column, so the reader
    // can draw an area to filter by.
    canDrawArea: {
      type: Boolean,
      default: false
    },
    // The map is in its drawing mode now, waiting for the reader to drag out a
    // rectangle. The field list then offers to leave the mode instead.
    drawing: {
      type: Boolean,
      default: false
    },
    error: {
      type: String,
      default: null
    }
  },
  emits: ['update:modelValue', 'draw-area'],
  data() {
    return {
      // The chip whose editor is open, by id.
      editing: null,
      adding: false,
      search: '',
      // What the open value input shows. The input follows every keystroke
      // while the condition itself trails by VALUE_DEBOUNCE_MS, so typing
      // never waits for a read of the file.
      draft: null,
      draftTimer: null,
      // The chip whose value input to focus once it renders. See addFilter.
      focusChip: null,
    };
  },
  computed: {
    matchingColumns() {
      const text = this.search.trim().toLowerCase();
      if (!text) {return this.columns;}
      return this.columns.filter(column => column.name.toLowerCase().includes(text));
    },
    // A drawn area stands in for the map view. The two filter the same column
    // by the same kind of shape, so one at a time: the viewer switches the
    // extent chip off while an area is drawn, and back on when the area goes.
    hasArea() {
      return this.modelValue.some(condition => conditionType(condition) === CONDITION_AREA);
    }
  },
  mounted() {
    document.addEventListener('click', this.onDocumentClick, true);
  },
  updated() {
    if (this.focusChip === null || this.focusChip !== this.editing) {
      this.focusChip = null;
      return;
    }
    const input = this.$refs.valueInput?.[0];
    if (input) {
      this.focusChip = null;
      input.focus();
    }
  },
  beforeUnmount() {
    document.removeEventListener('click', this.onDocumentClick, true);
    clearTimeout(this.draftTimer);
  },
  methods: {
    needsValue,
    userConditions,
    isEnabled: isEnabledCondition,
    valueKind: conditionValueKind,
    isExtent(condition) {
      return conditionType(condition) === CONDITION_EXTENT;
    },
    isArea(condition) {
      return conditionType(condition) === CONDITION_AREA;
    },
    operatorsFor(condition) {
      return OPERATORS_BY_KIND[conditionValueKind(condition)] ?? [];
    },
    placeholderFor(condition) {
      const kind = conditionValueKind(condition);
      if (kind === 'date') {return this.$t('query.datePlaceholder');}
      if (kind === 'geometry') {return this.$t('query.bboxPlaceholder');}
      if (kind === 'number') {return this.$t('query.numberPlaceholder');}
      return this.$t('query.textPlaceholder');
    },
    // What a chip reads: "field op value" for an attribute filter, and a name
    // for the two spatial chips, whose value is a box or a ring that no label
    // could hold.
    chipLabel(condition) {
      switch (conditionType(condition)) {
        case CONDITION_EXTENT: return this.$t('query.chips.mapView');
        case CONDITION_AREA: return this.$t('query.chips.drawnArea');
        default: break;
      }
      const op = this.$t(`query.operators.${condition.op}`);
      if (!needsValue(condition.op)) {return `${condition.column} ${op}`;}
      return `${condition.column} ${op} ${this.draftFor(condition)}`.trim();
    },
    chipTitle(condition) {
      if (this.isExtent(condition)) {
        return this.hasArea ? this.$t('query.chips.mapViewReplaced') : this.$t('query.chips.mapViewHelp');
      }
      if (this.isArea(condition)) {return this.$t('query.chips.drawnAreaHelp');}
      return this.$t('query.chips.edit', { label: this.chipLabel(condition) });
    },
    toggleTitle(condition) {
      return this.isEnabled(condition)
        ? this.$t('query.chips.disable', { label: this.chipLabel(condition) })
        : this.$t('query.chips.enable', { label: this.chipLabel(condition) });
    },
    draftFor(condition) {
      return this.draft?.id === condition.id ? this.draft.value : (condition.value ?? '');
    },
    emit(list) {
      this.$emit('update:modelValue', list);
    },
    patch(id, changes) {
      this.emit(this.modelValue.map(condition => (condition.id === id ? { ...condition, ...changes } : condition)));
    },
    toggle(condition) {
      this.patch(condition.id, { enabled: !this.isEnabled(condition) });
    },
    remove(id) {
      // Drop any pending draft without flushing it: the condition it belongs
      // to is about to leave the list, so a second emit would only repeat
      // this one with a stale value folded back in.
      clearTimeout(this.draftTimer);
      this.draft = null;
      if (this.editing === id) {
        this.editing = null;
        this.focusChip = null;
      }
      this.emit(this.modelValue.filter(condition => condition.id !== id));
    },
    clearAll() {
      clearTimeout(this.draftTimer);
      this.draft = null;
      this.editing = null;
      this.focusChip = null;
      this.emit(userConditions(this.modelValue).length === this.modelValue.length
        ? []
        : this.modelValue.filter(condition => this.isExtent(condition)));
    },
    openEditor(id) {
      this.flushDraft();
      this.adding = false;
      this.editing = this.editing === id ? null : id;
    },
    closeEditor() {
      this.flushDraft();
      this.editing = null;
      this.focusChip = null;
    },
    toggleAdd() {
      this.closeEditor();
      this.adding = !this.adding;
      this.search = '';
      if (this.adding) {
        this.$nextTick(() => this.$refs.search?.focus());
      }
    },
    // A chip the reader has just added carries no value, so it filters nothing
    // until they type one. Its editor opens at once, which is where they do.
    //
    // The editor cannot be focused here: it renders only once the parent has
    // applied the conditions this emits, which is a later tick than any
    // `$nextTick` of this one. `focusChip` names the chip to focus and the
    // `updated` hook does it when the input appears.
    addFilter(column) {
      const condition = createAttributeCondition(column.name, column.type);
      this.adding = false;
      this.emit([...this.modelValue, condition]);
      this.editing = condition.id;
      this.focusChip = condition.id;
    },
    // A click on a chip. An attribute filter opens its editor. A drawn area has
    // no editor of its own — its value is a ring — so it goes back to the map,
    // which is where it was made. The map view is not editable at all.
    onChipClick(condition) {
      if (this.isExtent(condition)) {return;}
      if (this.isArea(condition)) {
        this.adding = false;
        this.closeEditor();
        this.$emit('draw-area', condition.id);
        return;
      }
      this.openEditor(condition.id);
    },
    // The reader asked to draw an area, or to stop drawing one. The map owns
    // the drawing; this says that they asked, and for which chip. A null id
    // means a new area.
    drawArea() {
      this.adding = false;
      this.$emit('draw-area', null);
    },
    setOperator(condition, op) {
      const operators = this.operatorsFor(condition);
      if (!operators.includes(op)) {return;}
      // Fold in whatever the reader just typed, cancelling the debounce, then
      // apply the operator on top of that same list and emit once. Two emits
      // here would race: the second would read `modelValue`, which is still
      // the prop from before the first, so it would drop the typed value.
      const list = this.draftedList();
      // An operator that takes no value drops the one that was typed, so the
      // chip does not read as filtering by a value it no longer uses.
      const changes = needsValue(op) ? { op } : { op, value: '' };
      this.emit(list.map(item => (item.id === condition.id ? { ...item, ...changes } : item)));
    },
    setValue(condition, value, now = false) {
      clearTimeout(this.draftTimer);
      this.draft = { id: condition.id, value };
      if (now) {
        this.flushDraft();
        return;
      }
      this.draftTimer = setTimeout(this.flushDraft, VALUE_DEBOUNCE_MS);
    },
    // The model with any pending draft folded in, as one list. It does not
    // emit, so a caller can add a further change to the same list and emit
    // once, rather than flushing the draft and emitting a second time from
    // the stale `modelValue` prop.
    draftedList() {
      clearTimeout(this.draftTimer);
      const draft = this.draft;
      if (!draft) {return this.modelValue;}
      this.draft = null;
      const condition = this.modelValue.find(item => item.id === draft.id);
      if (!condition || condition.value === draft.value) {return this.modelValue;}
      return this.modelValue.map(item => (item.id === draft.id ? { ...item, value: draft.value } : item));
    },
    flushDraft() {
      const list = this.draftedList();
      if (list !== this.modelValue) {this.emit(list);}
    },
    // A click anywhere else closes whichever popover is open, and applies the
    // value the reader had typed into it.
    onDocumentClick(event) {
      if (this.editing === null && !this.adding) {return;}
      if (this.$el?.contains?.(event.target)) {return;}
      this.adding = false;
      this.closeEditor();
    }
  }
};
</script>

<style lang="scss">
@import "../theme/variables.scss";

.condition-chips {
  .chip-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.375rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .chip-item {
    position: relative;
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    max-width: 24rem;
    padding: 0.125rem 0.375rem;
    font-size: 0.8125rem;
    background: $light;
    border: 1px solid rgba(0, 0, 0, 0.15);
    border-radius: 999px;
  }

  // A chip the reader switched off: still readable, plainly not in effect.
  .chip-off {
    opacity: 0.5;
  }

  .chip-toggle {
    flex: none;
    margin: 0;
    cursor: pointer;
  }

  .chip-label {
    overflow: hidden;
    padding: 0;
    color: inherit;
    text-overflow: ellipsis;
    white-space: nowrap;
    background: none;
    border: 0;
  }

  .chip-remove,
  .chip-add,
  .chip-clear {
    padding: 0.125rem 0.375rem;
    color: $secondary;
    background: none;
    border: 0;
  }

  .chip-add,
  .chip-clear {
    background: $light;
    border: 1px solid rgba(0, 0, 0, 0.15);
  }

  .chip-popover {
    position: absolute;
    z-index: 5;
    top: calc(100% + 0.25rem);
    left: 0;
    min-width: 16rem;
    padding: 0.5rem;
    background: #fff;
    border: 1px solid rgba(0, 0, 0, 0.15);
    border-radius: $border-radius;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
  }

  .chip-editor {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
  }

  .chip-field-list {
    max-height: 14rem;
    margin: 0.375rem 0 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }

  .chip-field {
    display: flex;
    gap: 0.5rem;
    justify-content: space-between;
    width: 100%;
    padding: 0.1875rem 0.25rem;
    font-size: 0.8125rem;
    text-align: left;
    background: none;
    border: 0;

    &:hover {
      background: $light;
    }
  }

  .chip-field-name {
    overflow: hidden;
    font-family: $font-family-monospace;
    text-overflow: ellipsis;
  }

  .chip-field-type,
  .chip-field-none {
    color: $secondary;
    font-size: 0.75rem;
    white-space: nowrap;
  }

  .chip-error {
    font-size: 0.8125rem;
  }
}
</style>
