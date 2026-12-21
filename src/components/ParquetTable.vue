<template>
  <div class="parquet-table-wrapper">
    <!-- The pane scrolls, not the page: the table lives in a drawer whose
         height the reader drags, and the footer under it holds the controls, so
         neither may be pushed off the end by a list that keeps growing.
         `tabindex` makes the pane keyboard-scrollable, which a plain overflow
         box is not in every browser. -->
    <div
      ref="scrollContainer"
      class="parquet-scroll-container"
      tabindex="0"
      role="region"
      :aria-label="$t('parquet.rowsRegion')"
      @scroll.passive="onScroll"
    >
      <table class="table table-sm table-striped parquet-data-table">
        <thead>
          <tr>
            <th v-if="geometryColumn" class="parquet-header-cell parquet-geom-col">
              {{ geometryColumn }}
            </th>
            <th
              v-for="col in displayColumns"
              :key="col"
              class="parquet-header-cell"
              @click="toggleSort(col)"
            >
              <span class="parquet-header-text">{{ col }}</span>
              <span v-if="sort && sort.column === col" class="parquet-sort-indicator">
                {{ sort.dir === 'desc' ? '↓' : '↑' }}
              </span>
              <span v-else class="parquet-sort-indicator parquet-sort-inactive">{{ '↕' }}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <!-- The rows outside the window are not in the DOM; the spacers hold
               their height, so the scrollbar describes the whole list. -->
          <tr v-if="windowRange.padTop > 0" class="parquet-spacer" aria-hidden="true">
            <td :colspan="cellCount" :style="{ height: `${windowRange.padTop}px` }" />
          </tr>
          <tr
            v-for="row in visibleRows" :key="row.index"
            class="parquet-data-row"
            :class="{
              'parquet-row-selected': selectedIndex === row.index,
              'parquet-row-hovered': hoveredIndex === row.index,
            }"
            @click="selectRow(row)"
            @mouseenter="$emit('hover-row', row.index)"
            @mouseleave="$emit('hover-row', null)"
          >
            <td v-if="geometryColumn" class="parquet-data-cell parquet-geom-col">
              <button
                class="btn btn-link btn-sm parquet-zoom-btn p-0"
                :title="$t('parquet.zoomToFeature')"
                @click.stop="zoomToRow(row)"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="none"
                  stroke="currentColor" stroke-width="1.5"
                  viewBox="0 0 16 16"
                >
                  <circle cx="8" cy="8" r="6" />
                  <circle cx="8" cy="8" r="2.5" />
                  <line x1="8" y1="0.5" x2="8" y2="3" />
                  <line x1="8" y1="13" x2="8" y2="15.5" />
                  <line x1="0.5" y1="8" x2="3" y2="8" />
                  <line x1="13" y1="8" x2="15.5" y2="8" />
                </svg>
              </button>
            </td>
            <td v-for="ci in displayIndexes" :key="ci" class="parquet-data-cell">
              <a v-if="isUrl(row.values[ci])" :href="row.values[ci]" target="_blank" rel="noopener noreferrer">{{ formatCellValue(row.values[ci]) }}</a>
              <template v-else>{{ formatCellValue(row.values[ci]) }}</template>
            </td>
          </tr>
          <tr v-if="windowRange.padBottom > 0" class="parquet-spacer" aria-hidden="true">
            <td :colspan="cellCount" :style="{ height: `${windowRange.padBottom}px` }" />
          </tr>
          <tr v-if="fetching" class="parquet-fetching" role="status" aria-live="polite">
            <td :colspan="cellCount">
              <span class="spinner-border spinner-border-sm text-primary" aria-hidden="true" />
              <span class="ms-2">{{ $t('parquet.fetchingMore') }}</span>
            </td>
          </tr>
        </tbody>
      </table>
      <!-- Outside the table, at the very end of what the pane scrolls over:
           seeing it means the reader has reached the loaded rows. -->
      <div v-if="hasMore" ref="sentinel" class="parquet-sentinel" aria-hidden="true" />
    </div>
    <div class="parquet-table-footer">
      <span v-if="counting" class="spinner-border spinner-border-sm text-primary parquet-counting" aria-hidden="true" />
      <span class="parquet-row-count" role="status" aria-live="polite">{{ countText }}</span>
      <!-- An order over a part of a table is not the order of the table. Say
           so where the count is, rather than let a sorted first page read as
           the first rows of the whole table. -->
      <span v-if="sortedWithinLoaded" class="parquet-sort-note" :title="$t('query.footer.sortedWithinLoadedHelp')">
        {{ $t('query.footer.sortedWithinLoaded') }}
      </span>
      <span v-if="budgetNote" class="parquet-budget-note">{{ budgetNote }}</span>
      <span class="grow" />
      <ColumnPicker
        v-if="pickerColumns.length > 0"
        :columns="pickerColumns"
        :hidden="hiddenList"
        :customized="Boolean(storedColumns)"
        @update:hidden="setHidden"
        @reset="resetColumns"
      />
    </div>
  </div>
</template>

<script>
import BrowserStorage from '../browser-store';
import ColumnPicker from './ColumnPicker.vue';
import { DEFAULT_ROW_HEIGHT, rowWindow, windowRowCap } from '../utils/rowWindow';

// The scroll position at which the table asks for the next batch, in pixels
// from the end of the loaded rows. The sentinel's margin does the same job
// where IntersectionObserver is available; this is the fallback, and it also
// covers a pane too short to scroll at all.
const FETCH_MARGIN = 200;

// Where a reader's choice of columns is kept, per collection and asset.
const COLUMNS_PREFIX = 'parquetColumns:';

export default {
  name: 'ParquetTable',
  components: { ColumnPicker },
  props: {
    columns: {
      type: Array,
      required: true
    },
    rows: {
      type: Array,
      required: true
    },
    // `{ name, type }` per column, for the type beside each name in the column
    // picker. The names come from `columns`, so a missing entry only costs the
    // type.
    fields: {
      type: Array,
      default: () => []
    },
    totalRows: {
      type: Number,
      required: true
    },
    loadedRows: {
      type: Number,
      required: true
    },
    geometryColumn: {
      type: String,
      default: null
    },
    bboxMapping: {
      type: Object,
      default: null
    },
    // The order the rows arrived in, as the query state holds it. The table
    // does not sort: a header click asks the parent to re-query in that order,
    // because an order over the rows of one page is not the order of the
    // table. Null means the file's own order.
    sort: {
      type: Object,
      default: null
    },
    // `totalRows` is a lower bound, because a byte budget stopped the count
    // before it reached the end of the file.
    // The rows shown belong to a query the reader has already changed. See
    // `countText`, which then counts them alone.
    rowsStale: {
      type: Boolean,
      default: false,
    },
    totalExact: {
      type: Boolean,
      default: true
    },
    // The count of the current query has not answered yet.
    counting: {
      type: Boolean,
      default: false
    },
    // The rows are sorted and they are a part of the table rather than all of
    // it, so the order covers what is loaded and no more.
    sortedWithinLoaded: {
      type: Boolean,
      default: false
    },
    // A batch is in flight: the table shows a row saying so and asks for no
    // other batch until it lands.
    fetching: {
      type: Boolean,
      default: false
    },
    // More rows can be fetched. False disarms the sentinel, which is what ends
    // the scroll: the list has reached the end of the result, the row cap or
    // the byte budget.
    hasMore: {
      type: Boolean,
      default: false
    },
    // Why the scroll stopped short of the result, when it did — a byte budget,
    // for instance. Shown beside the count.
    budgetNote: {
      type: String,
      default: null
    },
    // Changes when the parent starts a new result set, which means the rows
    // that follow replace rather than extend the ones on screen. The table
    // scrolls back to the top, because row one is what someone who just
    // changed a chip is looking for.
    queryKey: {
      type: String,
      default: ''
    },
    // Identifies the table whose columns a reader's choice applies to:
    // collection and asset. Without one the choice is not kept.
    storageKey: {
      type: String,
      default: null
    },
    // The row whose shape the pointer is over on the map, as a position in
    // `rows`. Null for none. A row outside the window is not in the DOM, so
    // nothing is marked, which is the right answer: the reader cannot see it.
    hoveredIndex: {
      type: Number,
      default: null
    }
  },
  emits: ['zoom-to-feature', 'select-row', 'hover-row', 'sort', 'fetch-more'],
  data() {
    return {
      selectedIndex: null,
      scrollTop: 0,
      viewportHeight: 0,
      rowHeight: DEFAULT_ROW_HEIGHT,
      measuredRow: false,
      // A batch has been asked for and the parent has not said it is in flight
      // yet. Without this the sentinel fires once per intersection callback
      // and the table asks three times for the same batch.
      pendingFetch: false,
      // The reader's own choice of columns, as storage holds it, or null for
      // the table's guess.
      storedColumns: null,
    };
  },
  computed: {
    // The columns the table hides unless the reader says otherwise: the
    // geometry, whose cell is a zoom button, and the bbox columns, which
    // describe the geometry rather than the feature.
    autoHidden() {
      const hidden = new Set();
      if (this.geometryColumn) {hidden.add(this.geometryColumn);}
      if (this.bboxMapping) {
        Object.values(this.bboxMapping).forEach(col => {
          if (col) {
            hidden.add(col);
            const parent = col.split('.')[0];
            if (parent !== col) {hidden.add(parent);}
          }
        });
      }
      for (const col of this.columns) {
        const lower = col.toLowerCase();
        if (lower.includes('bbox') || lower === 'xmin' || lower === 'ymin' || lower === 'xmax' || lower === 'ymax') {
          hidden.add(col);
        }
      }
      return hidden;
    },
    // A stored choice covers the columns it was made over. A column the file
    // has gained since falls back to the table's guess, so a new geometry or
    // bbox column does not appear because an old choice said nothing about it.
    hiddenColumns() {
      const stored = this.storedColumns;
      if (!stored) {return this.autoHidden;}
      const known = new Set(stored.known ?? []);
      const hidden = new Set(stored.hidden ?? []);
      const result = new Set(this.columns.filter(
        col => known.has(col) ? hidden.has(col) : this.autoHidden.has(col)
      ));
      // The geometry has its own cell whatever the choice says.
      if (this.geometryColumn) {result.add(this.geometryColumn);}
      return result;
    },
    hiddenList() {
      return this.pickerColumns.map(c => c.name).filter(name => this.hiddenColumns.has(name));
    },
    // What the picker offers. The geometry column is not among them: its cell
    // is the zoom button, and its value is a blob of WKB that no one reads.
    pickerColumns() {
      const types = new Map(this.fields.map(field => [field.name, field.type]));
      return this.columns
        .filter(col => col !== this.geometryColumn)
        .map(col => ({ name: col, type: types.get(col) ?? null }));
    },
    displayColumns() {
      return this.columns.filter(c => !this.hiddenColumns.has(c));
    },
    // The position of each shown column in a row's value array, so a cell is
    // read straight from the array: building a row object per rendered row
    // costs more than the render itself on a wide table.
    displayIndexes() {
      const positions = new Map(this.columns.map((col, i) => [col, i]));
      return this.displayColumns.map(col => positions.get(col));
    },
    cellCount() {
      return this.displayColumns.length + (this.geometryColumn ? 1 : 0);
    },
    // "Showing N of M rows", where N is what the table holds and M what the
    // query matches. A count the byte budget cut short is a lower bound, and
    // reads as "M+".
    countText() {
      const format = n => n.toLocaleString(this.$i18n.locale);
      // The rows on screen are not the rows of the query the footer would
      // count them against. The table keeps the last result while the next
      // read runs, so pairing the two would contradict itself, by more rows
      // than the total or by a total that belongs to another filter. The
      // footer counts the rows it holds and claims no total.
      if (this.rowsStale || this.loadedRows > this.totalRows) {
        return this.$t('parquet.rowCount', { count: format(this.loadedRows) }, this.loadedRows);
      }
      if (this.loadedRows >= this.totalRows && this.totalExact) {
        return this.$t('parquet.rowCount', { count: format(this.totalRows) }, this.totalRows);
      }
      const total = this.totalExact
        ? format(this.totalRows)
        : this.$t('query.footer.atLeast', { count: format(this.totalRows) });
      return this.$t('query.footer.showing', {
        loaded: format(this.loadedRows), total
      }, this.totalRows);
    },
    rowCap() {
      return windowRowCap(this.cellCount);
    },
    windowRange() {
      return rowWindow({
        scrollTop: this.scrollTop,
        viewportHeight: this.viewportHeight,
        rowHeight: this.rowHeight,
        rowCount: this.rows.length,
        maxRows: this.rowCap,
      });
    },
    visibleRows() {
      const { start, end } = this.windowRange;
      return this.rows.slice(start, end).map((values, i) => ({ index: start + i, values }));
    }
  },
  watch: {
    // A new result set, not more of the old one.
    queryKey() {
      this.selectedIndex = null;
      this.pendingFetch = false;
      this.scrollTop = 0;
      this.$nextTick(() => {
        if (this.$refs.scrollContainer) {this.$refs.scrollContainer.scrollTop = 0;}
      });
    },
    rows() {
      // A batch landed (or the parent dropped the request), so the table may
      // ask again once the reader reaches the end of the new rows.
      this.pendingFetch = false;
      // Under an order the parent re-sorts the whole loaded set as a batch
      // lands. The row this index named may now be elsewhere. Nothing here
      // identifies a row, so the selection goes rather than move to another
      // row. Without an order a batch only extends the list.
      if (this.sort && this.selectedIndex !== null) {
        this.selectedIndex = null;
        this.$emit('select-row', { origIndex: null, bbox: null });
      }
      this.$nextTick(() => {
        this.measure();
        this.observeSentinel();
      });
    },
    fetching(value) {
      if (!value) {this.pendingFetch = false;}
    },
    hasMore() {
      this.$nextTick(() => this.observeSentinel());
    },
    storageKey: {
      immediate: true,
      handler() {
        this.storedColumns = this.readStoredColumns();
      }
    }
  },
  mounted() {
    this.measure();
    this.observeSentinel();
    if (typeof ResizeObserver !== 'undefined' && this.$refs.scrollContainer) {
      this.paneObserver = new ResizeObserver(() => this.measure());
      this.paneObserver.observe(this.$refs.scrollContainer);
    }
  },
  beforeUnmount() {
    this.paneObserver?.disconnect();
    this.sentinelObserver?.disconnect();
  },
  methods: {
    // The pane's size and the height of one row, which is what the window math
    // converts a scroll position into. The row height is measured once: a
    // later change to it would move every spacer and jump the scroll under the
    // reader.
    measure() {
      const pane = this.$refs.scrollContainer;
      if (!pane) {return;}
      this.viewportHeight = pane.clientHeight;
      this.scrollTop = pane.scrollTop;
      if (!this.measuredRow) {
        const row = pane.querySelector('tbody tr.parquet-data-row');
        const height = row?.getBoundingClientRect?.().height ?? 0;
        if (height > 0) {
          this.rowHeight = height;
          this.measuredRow = true;
        }
      }
      this.maybeFetchOnScroll(pane);
    },
    onScroll(event) {
      const pane = event.target;
      this.scrollTop = pane.scrollTop;
      this.maybeFetchOnScroll(pane);
    },
    // The sentinel covers the usual case. This covers a browser without
    // IntersectionObserver, and a pane showing the whole list, where the
    // sentinel is on screen from the start.
    maybeFetchOnScroll(pane) {
      // Nothing is laid out yet, so "the reader has reached the end" is not
      // something this can answer: every measurement is zero. The sentinel
      // covers a list that turns out to be shorter than the pane.
      if (!this.hasMore || !(pane.scrollHeight > 0)) {return;}
      const remaining = pane.scrollHeight - pane.scrollTop - pane.clientHeight;
      if (remaining <= FETCH_MARGIN) {this.requestMore();}
    },
    observeSentinel() {
      this.sentinelObserver?.disconnect();
      this.sentinelObserver = null;
      if (typeof IntersectionObserver === 'undefined') {return;}
      const sentinel = this.$refs.sentinel;
      if (!sentinel) {return;}
      this.sentinelObserver = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) {this.requestMore();}
      }, { root: this.$refs.scrollContainer, rootMargin: `0px 0px ${FETCH_MARGIN}px 0px` });
      this.sentinelObserver.observe(sentinel);
    },
    // One batch at a time. The engine's cursor refuses a second read while one
    // is in flight, so asking twice is not merely wasteful.
    requestMore() {
      if (!this.hasMore || this.fetching || this.pendingFetch) {return;}
      this.pendingFetch = true;
      this.$emit('fetch-more');
    },
    readStoredColumns() {
      if (!this.storageKey) {return null;}
      const stored = new BrowserStorage().get(COLUMNS_PREFIX + this.storageKey);
      return stored && Array.isArray(stored.known) && Array.isArray(stored.hidden) ? stored : null;
    },
    // The whole choice is stored, not the difference from the guess: a column
    // the reader hid and a column the table hides for them read the same in the
    // table, and only the stored `known` list tells them apart later.
    setHidden(hidden) {
      const choice = { known: [...this.columns], hidden };
      this.storedColumns = choice;
      if (this.storageKey) {
        new BrowserStorage().set(COLUMNS_PREFIX + this.storageKey, choice);
      }
    },
    resetColumns() {
      this.storedColumns = null;
      if (this.storageKey) {
        new BrowserStorage().remove(COLUMNS_PREFIX + this.storageKey);
      }
    },
    // Ascending, then descending, then back to the file's own order. The
    // parent re-queries in that order; the table itself reorders nothing.
    toggleSort(col) {
      if (this.sort?.column !== col) {
        this.$emit('sort', { column: col, dir: 'asc' });
      } else if (this.sort.dir !== 'desc') {
        this.$emit('sort', { column: col, dir: 'desc' });
      } else {
        this.$emit('sort', null);
      }
    },
    isUrl(val) {
      return typeof val === 'string' && (val.startsWith('http://') || val.startsWith('https://'));
    },
    formatCellValue(val) {
      if (val == null) {return '';}
      if (val instanceof Uint8Array || val instanceof ArrayBuffer) {return '[binary]';}
      if (typeof val === 'object') {
        try {
          return JSON.stringify(val);
        } catch {
          return String(val);
        }
      }
      if (typeof val === 'bigint') {return val.toString();}
      return val;
    },
    // A bbox path can name a nested field, so the lookup needs the row as an
    // object. Built for the one row a click is about, never for a rendered row.
    rowObject(values) {
      return Object.fromEntries(this.columns.map((col, i) => [col, values[i]]));
    },
    getNestedValue(row, path) {
      if (!path) {return undefined;}
      if (row[path] !== undefined) {return row[path];}
      const parts = path.split('.');
      let val = row;
      for (const part of parts) {
        if (val == null) {return undefined;}
        val = val[part];
      }
      return val;
    },
    bboxOf(values) {
      if (!this.bboxMapping) {return null;}
      const row = this.rowObject(values);
      const bbox = [
        this.getNestedValue(row, this.bboxMapping.xmin),
        this.getNestedValue(row, this.bboxMapping.ymin),
        this.getNestedValue(row, this.bboxMapping.xmax),
        this.getNestedValue(row, this.bboxMapping.ymax),
      ];
      return bbox.some(v => v == null) ? null : bbox;
    },
    selectRow(row) {
      this.selectedIndex = this.selectedIndex === row.index ? null : row.index;
      // Deselecting has to say so, or the map keeps highlighting a row that may
      // now be far up the list with nothing left to click to clear it.
      if (this.selectedIndex === null) {
        this.$emit('select-row', { origIndex: null, bbox: null });
      }
      else {
        this.$emit('select-row', { origIndex: row.index, bbox: this.bboxOf(row.values) });
      }
    },
    zoomToRow(row) {
      this.$emit('zoom-to-feature', { origIndex: row.index, bbox: this.bboxOf(row.values) });
    }
  }
};
</script>

<style lang="scss">
@import "../theme/variables.scss";

.parquet-table-wrapper {
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: $border-radius;
  overflow: hidden;
  // The pane takes the height the drawer gives it and the footer stays put.
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.parquet-table-footer {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  padding: 0.375rem 0.5rem;
  background: $light;
  border-top: 1px solid rgba(0, 0, 0, 0.1);
  flex-wrap: wrap;
  flex: none;

  .grow {
    flex: 1;
  }
}

.parquet-row-count,
.parquet-sort-note,
.parquet-budget-note {
  font-size: 0.8rem;
  color: $secondary;
  white-space: nowrap;
}

.parquet-sort-note {
  font-style: italic;
}

.parquet-budget-note {
  white-space: normal;
}

.parquet-counting {
  width: 0.75rem;
  height: 0.75rem;
  border-width: 0.125rem;
}

.parquet-scroll-container {
  overflow: auto;
  max-height: 400px;
  flex: 1;
  min-height: 0;

  &:focus-visible {
    outline: 2px solid $primary;
    outline-offset: -2px;
  }
}

.parquet-spacer td {
  padding: 0;
  border: 0;
}

.parquet-fetching td {
  text-align: center;
  font-size: 0.8rem;
  color: $secondary;
}

.parquet-sentinel {
  height: 1px;
}

.parquet-data-table {
  margin-bottom: 0;
  font-size: 0.85rem;
  white-space: nowrap;

  thead {
    position: sticky;
    top: 0;
    z-index: 1;
    background: white;
  }

  tbody tr.parquet-data-row {
    cursor: pointer;
  }
}

.parquet-header-cell {
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
  vertical-align: middle;

  &:hover {
    background-color: darken($light, 5%);
  }
}

.parquet-sort-indicator {
  margin-left: 0.25rem;
  font-size: 0.75rem;
}

.parquet-sort-inactive {
  opacity: 0.3;
}

.parquet-data-cell {
  max-width: 300px;
  overflow: hidden;
  text-overflow: ellipsis;
}

// The pointer is over this row's shape on the map. Lighter than a selection:
// a selection is something the reader did, this is only where they are looking.
.parquet-row-hovered {
  td {
    background-color: rgba(255, 200, 0, 0.15) !important;
  }
}

.parquet-row-selected {
  td {
    background-color: rgba(255, 200, 0, 0.3) !important;
    border-color: rgba(200, 150, 0, 0.4);
  }
}

.parquet-zoom-btn {
  color: $primary;
  line-height: 1;
  &:hover {
    color: darken($primary, 15%);
  }
}

.parquet-geom-col {
  color: $secondary;
  font-style: italic;
}

</style>
