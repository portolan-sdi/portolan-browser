<template>
  <div class="condition-chips">
    <ul class="chip-bar">
      <li v-for="condition in modelValue" :key="condition.id" class="chip-item">
        <span class="chip" :class="{ 'chip-off': !isEnabled(condition), 'chip-spatial': isSpatial(condition) }">
          <input
            :id="`chip-toggle-${condition.id}`"
            class="chip-toggle form-check-input"
            type="checkbox"
            :checked="isEnabled(condition)"
            :title="toggleTitle(condition)"
            :aria-label="toggleTitle(condition)"
            @change="toggle(condition)"
          >
          <button
            type="button"
            class="chip-label"
            :title="chipTitle(condition)"
            :aria-expanded="editing === condition.id ? 'true' : 'false'"
            @click="onChipClick(condition)"
          >
            {{ chipLabel(condition) }}
          </button>
          <button
            type="button"
            class="chip-remove"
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
            @change="setValue(condition, $event.target.value)"
          >
            <option value="true">{{ $t('query.true') }}</option>
            <option value="false">{{ $t('query.false') }}</option>
          </select>
          <input
            v-else-if="needsValue(condition.op)"
            ref="valueInput"
            class="form-control form-control-sm chip-value"
            type="text"
            :value="condition.value ?? ''"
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
          :disabled="columns.length === 0"
          :aria-expanded="adding === 'filter' ? 'true' : 'false'"
          :title="columns.length === 0 ? $t('query.noColumns') : $t('query.chips.addFilter')"
          @click="toggleAdd('filter')"
        >
          + {{ $t('query.chips.addFilter') }}
        </button>
        <!-- The field list. A wide table has hundreds of columns, so it is
             searchable rather than a drop-down the reader scrolls. -->
        <div v-if="adding === 'filter'" class="chip-popover chip-fields">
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
        </div>
      </li>
      <!-- Filtering by area is its own adder, not an entry at the bottom of the
           field list: an area is a different kind of question from a column
           test, and the reader asks it on the map. One geometry chip at most,
           so once the bar holds one the adder offers to edit it: the menu's
           choices then replace that chip rather than adding another. -->
      <li v-if="showGeometry" class="chip-item">
        <button
          type="button"
          class="chip chip-add chip-add-geometry"
          :disabled="!canAddGeometry"
          :aria-expanded="adding === 'geometry' ? 'true' : 'false'"
          :title="geometryNote || geometryAdderLabel"
          @click="toggleAdd('geometry')"
        >
          {{ heldGeometry ? geometryAdderLabel : `+ ${geometryAdderLabel}` }}
        </button>
        <div v-if="adding === 'geometry'" class="chip-popover chip-geometry-menu">
          <button type="button" class="chip-field chip-use-extent" @click="useExtent">
            <span>{{ $t(live ? 'query.chips.mapExtent' : 'query.chips.currentExtent') }}</span>
            <span class="chip-field-type">
              {{ $t(live ? 'query.chips.mapExtentHelp' : 'query.chips.currentExtentHelp') }}
            </span>
          </button>
          <button type="button" class="chip-field chip-draw-area" @click="drawArea('rectangle')">
            <span>{{ drawingWith('rectangle') ? $t('query.chips.cancelDraw') : $t('query.chips.drawArea') }}</span>
            <span v-if="!drawingWith('rectangle')" class="chip-field-type">
              {{ $t('query.chips.drawAreaHelp') }}
            </span>
          </button>
          <button type="button" class="chip-field chip-draw-polygon" @click="drawArea('polygon')">
            <span>{{ drawingWith('polygon') ? $t('query.chips.cancelDraw') : $t('query.chips.drawPolygon') }}</span>
            <span v-if="!drawingWith('polygon')" class="chip-field-type">
              {{ $t('query.chips.drawPolygonHelp') }}
            </span>
          </button>
          <!-- Only an area has a shape to reshape. A captured extent is the
               camera's own box, and the reader takes another rather than drag
               its corners about. -->
          <button
            v-if="canEditShape"
            type="button"
            class="chip-field chip-edit-shape"
            @click="editShape"
          >
            <span>{{ editingShape ? $t('query.chips.editShapeDone') : $t('query.chips.editShape') }}</span>
            <span v-if="!editingShape" class="chip-field-type">
              {{ $t('query.chips.editShapeHelp') }}
            </span>
          </button>
        </div>
      </li>
      <li v-if="modelValue.length > 0" class="chip-item">
        <button type="button" class="chip chip-clear" @click="clearAll">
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
  CONDITION_AREA, CONDITION_EXTENT, OPERATORS_BY_KIND,
} from '../utils/queryBuilder';

/**
 * The query bar of a data preview: one chip per condition and two adders.
 *
 * Every chip answers as it is edited. Editing one emits `modelValue` and the
 * parent filters the rows the browser already holds, so the bar carries no
 * button to press and nothing it shows is ever a draft waiting on a read.
 *
 * `columns` are the attribute columns a filter can be built on, as
 * `attributeColumns` returns them. The geometry column is not among them: it
 * is filtered by area, through "Add geometry".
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
    // The file has a geometry column at all. Without one there is no area to
    // filter by, and the adder does not appear.
    showGeometry: {
      type: Boolean,
      default: false
    },
    // That column can be filtered by area, and there is a map to take an area
    // from. Both entries of the menu read the map, so one answer governs both.
    // False with `geometryNote` saying why, such as a CRS the browser cannot
    // build a transform for.
    canAddGeometry: {
      type: Boolean,
      default: false
    },
    geometryNote: {
      type: String,
      default: null
    },
    // The map is in its drawing mode now, waiting for the reader to draw. The
    // menu then offers to leave the mode instead.
    drawing: {
      type: Boolean,
      default: false
    },
    // Which tool the map is armed with, so the menu offers to cancel the entry
    // the reader actually picked rather than every entry at once.
    drawingTool: {
      type: String,
      default: null
    },
    // The map is in its shape-editing mode now, with a handle on every corner
    // of the held area. The menu then offers to finish instead. Not `editing`,
    // which is this bar's own state: which chip's editor is open.
    editingShape: {
      type: Boolean,
      default: false
    },
    error: {
      type: String,
      default: null
    },
    /**
     * The bar sits over rows the browser already holds.
     *
     * All it governs now is how the two spatial entries word themselves: a
     * live extent follows the map, where a captured one is a box the reader
     * took once. Every mount site is live today, so the false wording is there
     * for a bar over rows that are not yet read.
     */
    live: {
      type: Boolean,
      default: false
    }
  },
  emits: ['update:modelValue', 'draw-area', 'use-extent'],
  data() {
    return {
      // The chip whose editor is open, by id.
      editing: null,
      // Which adder's popover is open: 'filter', 'geometry' or null.
      adding: null,
      search: '',
      // The chip whose value input to focus once it renders. See addFilter.
      focusChip: null,
    };
  },
  computed: {
    // The one geometry chip the bar holds, or null. At most one exists: the
    // adder's menu replaces it rather than adding a second, so the button says
    // "Edit geometry" while it stands and "Add geometry" again once it is
    // removed.
    heldGeometry() {
      return this.modelValue.find(condition => this.isSpatial(condition)) ?? null;
    },
    // There is an area with a shape to reshape. A chip the reader switched off
    // still has one: reshaping it is a perfectly good way to pick it up again.
    canEditShape() {
      const held = this.heldGeometry;
      return Boolean(held && this.isArea(held));
    },
    geometryAdderLabel() {
      return this.heldGeometry
        ? this.$t('query.chips.editGeometry')
        : this.$t('query.chips.addGeometry');
    },
    matchingColumns() {
      const text = this.search.trim().toLowerCase();
      if (!text) {return this.columns;}
      return this.columns.filter(column => column.name.toLowerCase().includes(text));
    },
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
  },
  methods: {
    needsValue,
    isEnabled: isEnabledCondition,
    valueKind: conditionValueKind,
    isExtent(condition) {
      return conditionType(condition) === CONDITION_EXTENT;
    },
    isArea(condition) {
      return conditionType(condition) === CONDITION_AREA;
    },
    isSpatial(condition) {
      return this.isExtent(condition) || this.isArea(condition);
    },
    operatorsFor(condition) {
      return OPERATORS_BY_KIND[conditionValueKind(condition)] ?? [];
    },
    placeholderFor(condition) {
      const kind = conditionValueKind(condition);
      if (kind === 'date') {return this.$t('query.datePlaceholder');}
      if (kind === 'number') {return this.$t('query.numberPlaceholder');}
      return this.$t('query.textPlaceholder');
    },
    // What a chip reads: "field op value" for an attribute filter, and a name
    // for the two spatial chips, whose value is a box or a ring that no label
    // could hold.
    chipLabel(condition) {
      switch (conditionType(condition)) {
        // Over a working copy the extent chip is not a box the reader took
        // once: it follows the map. "Current extent" would promise a snapshot.
        case CONDITION_EXTENT:
          return this.$t(this.live ? 'query.chips.mapExtent' : 'query.chips.currentExtent');
        // A boundary the place search found carries the place's own name, and
        // "Bern" says what the filter is where "Drawn area" says only that
        // there is one. Everything drawn by hand has no name but that.
        case CONDITION_AREA: return condition.name || this.$t('query.chips.drawnArea');
        default: break;
      }
      const op = this.$t(`query.operators.${condition.op}`);
      if (!needsValue(condition.op)) {return `${condition.column} ${op}`;}
      return `${condition.column} ${op} ${condition.value ?? ''}`.trim();
    },
    chipTitle(condition) {
      if (this.isExtent(condition)) {
        return this.$t(this.live ? 'query.chips.mapExtentChip' : 'query.chips.currentExtentChip');
      }
      if (this.isArea(condition)) {return this.$t('query.chips.drawnAreaHelp');}
      return this.$t('query.chips.edit', { label: this.chipLabel(condition) });
    },
    toggleTitle(condition) {
      return this.isEnabled(condition)
        ? this.$t('query.chips.disable', { label: this.chipLabel(condition) })
        : this.$t('query.chips.enable', { label: this.chipLabel(condition) });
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
      if (this.editing === id) {
        this.editing = null;
        this.focusChip = null;
      }
      this.emit(this.modelValue.filter(condition => condition.id !== id));
    },
    clearAll() {
      this.editing = null;
      this.focusChip = null;
      this.adding = null;
      this.emit([]);
    },
    openEditor(id) {
      this.adding = null;
      this.editing = this.editing === id ? null : id;
    },
    closeEditor() {
      this.editing = null;
      this.focusChip = null;
    },
    toggleAdd(which) {
      this.closeEditor();
      this.adding = this.adding === which ? null : which;
      this.search = '';
      if (this.adding === 'filter') {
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
      this.adding = null;
      this.emit([...this.modelValue, condition]);
      this.editing = condition.id;
      this.focusChip = condition.id;
    },
    // A click on a chip. An attribute filter opens its editor. A drawn area has
    // no editor of its own — its value is a ring — so it goes back to the map,
    // which is where it was made. The captured extent is not editable at all:
    // it is a box the reader took, and taking another is one click away.
    onChipClick(condition) {
      // The extent chip has no editor: its box is the map's own view. The
      // label is the largest part of the chip, so a reader aiming for the box
      // hits it, and a dead label read as a dead chip. It toggles instead.
      if (this.isExtent(condition)) {
        this.toggle(condition);
        return;
      }
      // A drawn area has no editor of its own — its value is a shape — so a
      // click on it goes back to the map, which is where it was made. It opens
      // the handles rather than the drawing tool: a polygon redrawn as a
      // rectangle is the shape thrown away, and the handles are how a reader
      // adjusts one without losing it.
      if (this.isArea(condition)) {
        this.adding = null;
        this.closeEditor();
        this.$emit('draw-area', { id: condition.id, tool: 'edit' });
        return;
      }
      this.openEditor(condition.id);
    },
    // The reader asked for the area the map is showing now. The parent reads
    // the camera: only it knows the map.
    useExtent() {
      this.adding = null;
      this.$emit('use-extent');
    },
    // Whether the map is armed with one particular tool. Before `drawingTool`
    // existed there was one tool, so a bar told only that drawing was on still
    // means its one entry.
    drawingWith(tool) {
      return this.drawing && (this.drawingTool === null || this.drawingTool === tool);
    },
    /**
     * The reader asked to draw an area, or to stop drawing one. The map owns
     * the drawing; this says that they asked, with which tool, and for which
     * chip. A held drawn area is redrawn in place, so the map can start from
     * the rectangle it is; a null id means a new area, which replaces a held
     * extent all the same.
     */
    drawArea(tool = 'rectangle') {
      this.adding = null;
      const held = this.heldGeometry;
      this.$emit('draw-area', {
        id: held && this.isArea(held) ? held.id : null,
        tool: this.drawingWith(tool) ? null : tool,
      });
    },
    // The reader asked to reshape the held area, or to stop. The map owns the
    // handles; this says that they asked, and for which chip.
    editShape() {
      this.adding = null;
      const held = this.heldGeometry;
      if (!held || !this.isArea(held)) {return;}
      this.$emit('draw-area', { id: held.id, tool: 'edit' });
    },
    setOperator(condition, op) {
      const operators = this.operatorsFor(condition);
      if (!operators.includes(op)) {return;}
      // An operator that takes no value drops the one that was typed, so the
      // chip does not read as filtering by a value it no longer uses.
      this.patch(condition.id, needsValue(op) ? { op } : { op, value: '' });
    },
    // Straight through, with no debounce: the parent filters rows it already
    // holds, so there is no read for a debounce to save.
    setValue(condition, value) {
      this.patch(condition.id, { value });
    },
    // A click anywhere else closes whichever popover is open.
    onDocumentClick(event) {
      if (this.editing === null && this.adding === null) {return;}
      if (this.$el?.contains?.(event.target)) {return;}
      this.adding = null;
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
