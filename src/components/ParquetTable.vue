<template>
  <div class="parquet-table-wrapper">
    <div ref="scrollContainer" class="parquet-scroll-container">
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
          <tr
            v-for="row in visibleRows" :key="row._origIndex"
            :class="{ 'parquet-row-selected': selectedIndex === row._origIndex }"
            @click="selectRow(row)"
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
            <td v-for="col in displayColumns" :key="col" class="parquet-data-cell">
              <a v-if="isUrl(row[col])" :href="row[col]" target="_blank" rel="noopener noreferrer">{{ formatCellValue(row[col]) }}</a>
              <template v-else>{{ formatCellValue(row[col]) }}</template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="pageCount > 1" class="parquet-pagination">
      <button
        type="button" class="btn btn-sm btn-outline-primary"
        :disabled="currentPage === 0"
        @click="goToPage(0)"
      >
        {{ $t('pagination.first') }}
      </button>
      <button
        type="button" class="btn btn-sm btn-outline-primary"
        :disabled="currentPage === 0"
        @click="goToPage(currentPage - 1)"
      >
        {{ $t('pagination.previous') }}
      </button>
      <span class="parquet-page-info" role="status" aria-live="polite">
        {{ $t('parquet.pageRows', { from: pageFrom.toLocaleString($i18n.locale), to: pageTo.toLocaleString($i18n.locale), total: indexedRows.length.toLocaleString($i18n.locale) }, indexedRows.length) }}
      </span>
      <button
        type="button" class="btn btn-sm btn-outline-primary"
        :disabled="currentPage >= pageCount - 1"
        @click="goToPage(currentPage + 1)"
      >
        {{ $t('pagination.next') }}
      </button>
      <button
        type="button" class="btn btn-sm btn-outline-primary"
        :disabled="currentPage >= pageCount - 1"
        @click="goToPage(pageCount - 1)"
      >
        {{ $t('pagination.last') }}
      </button>
    </div>
    <div class="parquet-table-footer" role="status" aria-live="polite">
      <span v-if="counting" class="spinner-border spinner-border-sm text-primary parquet-counting" aria-hidden="true" />
      <span class="parquet-row-count">{{ countText }}</span>
      <!-- An order over a part of a table is not the order of the table. Say
           so where the count is, rather than let a sorted first page read as
           the first rows of the whole table. -->
      <span v-if="sortedWithinLoaded" class="parquet-sort-note" :title="$t('query.footer.sortedWithinLoadedHelp')">
        {{ $t('query.footer.sortedWithinLoaded') }}
      </span>
    </div>
  </div>
</template>

<script>
// The most rows to put in the DOM at once. The loader caps what it decodes
// (MAX_ROWS), but rendering every loaded row at once is fatal on a wide
// table: 10k rows × ~140 columns is over a million table cells, which freezes
// the tab and grows the heap into the gigabytes long after the data itself (a
// few hundred MB) decoded fine. The pager walks every row the query loaded —
// only the rendering is windowed.
export const PAGE_SIZE = 100;

// What actually costs is cells, not rows, so a page of a 140-column table has
// to be shorter than a page of a two-column one to stay within the same budget.
// 4000 keeps a page's DOM about the size of a 40-column page of PAGE_SIZE rows,
// which renders comfortably; MIN_PAGE_SIZE stops a pathologically wide table
// from paginating one row at a time.
const MAX_CELLS_PER_PAGE = 4000;
const MIN_PAGE_SIZE = 10;

export default {
  name: 'ParquetTable',
  props: {
    columns: {
      type: Array,
      required: true
    },
    rows: {
      type: Array,
      required: true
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
    }
  },
  emits: ['zoom-to-feature', 'select-row', 'sort'],
  data() {
    return {
      selectedIndex: null,
      page: 0,
    };
  },
  computed: {
    hiddenColumns() {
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
    displayColumns() {
      return this.columns.filter(c => !this.hiddenColumns.has(c));
    },
    indexedRows() {
      return this.rows.map((row, i) => {
        const obj = { _origIndex: i };
        this.columns.forEach((col, ci) => {
          obj[col] = row[ci];
        });
        return obj;
      });
    },
    // "Showing N of M rows", where N is what the table holds and M what the
    // query matches. A count the byte budget cut short is a lower bound, and
    // reads as "M+".
    countText() {
      const format = n => n.toLocaleString(this.$i18n.locale);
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
    pageSize() {
      const columns = Math.max(1, this.displayColumns.length);
      return Math.max(MIN_PAGE_SIZE, Math.min(PAGE_SIZE, Math.floor(MAX_CELLS_PER_PAGE / columns)));
    },
    pageCount() {
      return Math.max(1, Math.ceil(this.indexedRows.length / this.pageSize));
    },
    // Clamped rather than trusting `page`: a re-query can land a shorter row
    // set under the current page between the watcher reset and this read.
    currentPage() {
      return Math.min(this.page, this.pageCount - 1);
    },
    pageFrom() {
      return this.indexedRows.length === 0 ? 0 : this.currentPage * this.pageSize + 1;
    },
    pageTo() {
      return Math.min((this.currentPage + 1) * this.pageSize, this.indexedRows.length);
    },
    visibleRows() {
      return this.indexedRows.slice(this.currentPage * this.pageSize, (this.currentPage + 1) * this.pageSize);
    }
  },
  watch: {
    // A new row set is a new result, and a page position in the old one means
    // nothing. Reset to the first page rather than letting `currentPage` clamp
    // to the last: page 1 is what someone who just changed a chip is looking
    // for.
    indexedRows() {
      this.page = 0;
    },
  },
  methods: {
    // The pagination bar sits below a fixed-height scroll box, so reaching it
    // means being scrolled to the bottom. Without this the next page opens
    // mid-way down and its first rows are never seen.
    goToPage(page) {
      this.page = Math.max(0, Math.min(this.pageCount - 1, page));
      this.$nextTick(() => {
        if (this.$refs.scrollContainer) {this.$refs.scrollContainer.scrollTop = 0;}
      });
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
    selectRow(row) {
      this.selectedIndex = this.selectedIndex === row._origIndex ? null : row._origIndex;
      // Deselecting has to say so, or the map keeps highlighting a row that may
      // now be pages away with nothing left to click to clear it.
      if (this.selectedIndex === null) {
        this.$emit('select-row', { origIndex: null, bbox: null });
      }
      else {
        let bbox = null;
        if (this.bboxMapping) {
          bbox = [
            this.getNestedValue(row, this.bboxMapping.xmin),
            this.getNestedValue(row, this.bboxMapping.ymin),
            this.getNestedValue(row, this.bboxMapping.xmax),
            this.getNestedValue(row, this.bboxMapping.ymax),
          ];
          if (bbox.some(v => v == null)) {
            bbox = null;
          }
        }
        this.$emit('select-row', { origIndex: row._origIndex, bbox });
      }
    },
    zoomToRow(row) {
      let bbox = null;
      if (this.bboxMapping) {
        bbox = [
          this.getNestedValue(row, this.bboxMapping.xmin),
          this.getNestedValue(row, this.bboxMapping.ymin),
          this.getNestedValue(row, this.bboxMapping.xmax),
          this.getNestedValue(row, this.bboxMapping.ymax),
        ];
        if (bbox.some(v => v == null)) {
          bbox = null;
        }
      }
      this.$emit('zoom-to-feature', { origIndex: row._origIndex, bbox });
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
}

.parquet-table-footer {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  padding: 0.375rem 0.5rem;
  background: $light;
  border-top: 1px solid rgba(0, 0, 0, 0.1);
  flex-wrap: wrap;
}

.parquet-row-count,
.parquet-sort-note {
  font-size: 0.8rem;
  color: $secondary;
  white-space: nowrap;
}

.parquet-sort-note {
  font-style: italic;
}

.parquet-counting {
  width: 0.75rem;
  height: 0.75rem;
  border-width: 0.125rem;
}

.parquet-scroll-container {
  overflow: auto;
  max-height: 400px;
}

.parquet-pagination {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  padding: 0.5rem;
  background: $light;
  border-top: 1px solid rgba(0, 0, 0, 0.1);
}

.parquet-page-info {
  font-size: 0.8rem;
  color: $secondary;
  white-space: nowrap;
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

  tbody tr {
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
