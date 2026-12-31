<template>
  <nav v-if="pageCount > 1" class="pager" :aria-label="$t('pager.label')">
    <span class="pager-range quiet">{{ $t('pager.range', { from: from, to: to, total: totalLabel }) }}</span>
    <button
      type="button" class="pager-btn pager-prev" :disabled="page <= 1"
      :aria-label="$t('pager.previous')" :title="$t('pager.previous')" @click="go(page - 1)"
    >
      <BIconChevronLeft aria-hidden="true" />
    </button>
    <template v-for="entry in entries" :key="entry.key">
      <span v-if="entry.gap" class="pager-gap" aria-hidden="true">…</span>
      <button
        v-else type="button" class="pager-btn pager-page" :class="{ current: entry.page === page }"
        :aria-current="entry.page === page ? 'page' : null"
        :aria-label="$t('pager.page', { page: entry.page })" @click="go(entry.page)"
      >
        {{ entry.page }}
      </button>
    </template>
    <button
      type="button" class="pager-btn pager-next" :disabled="page >= pageCount"
      :aria-label="$t('pager.next')" :title="$t('pager.next')" @click="go(page + 1)"
    >
      <BIconChevronRight aria-hidden="true" />
    </button>
  </nav>
</template>

<script>
import { mapState } from 'vuex';
import BIconChevronLeft from '~icons/bi/chevron-left';
import BIconChevronRight from '~icons/bi/chevron-right';
import { formatCount } from '../../utils/format';

// The page numbers to show: the first, the last, and the pages next to the
// current one. A gap stands for the pages between them.
export function pageEntries(page, pageCount) {
  const pages = new Set([1, pageCount, page - 1, page, page + 1]);
  const sorted = [...pages].filter(p => p >= 1 && p <= pageCount).sort((a, b) => a - b);
  const entries = [];
  let last = 0;
  for (const p of sorted) {
    if (p - last === 2) {
      entries.push({ key: `p${p - 1}`, page: p - 1 });
    }
    else if (p - last > 2) {
      entries.push({ key: `gap${p}`, gap: true });
    }
    entries.push({ key: `p${p}`, page: p });
    last = p;
  }
  return entries;
}

// Pages through a list that the browser holds in full. The parent slices the
// list and binds the page with v-model:page.
export default {
  name: 'Pager',
  components: {
    BIconChevronLeft,
    BIconChevronRight
  },
  props: {
    page: { type: Number, default: 1 },
    pageSize: { type: Number, required: true },
    total: { type: Number, required: true }
  },
  emits: ['update:page'],
  computed: {
    ...mapState(['uiLanguage']),
    pageCount() {
      return Math.max(1, Math.ceil(this.total / this.pageSize));
    },
    from() {
      return formatCount((this.page - 1) * this.pageSize + 1, this.uiLanguage);
    },
    to() {
      return formatCount(Math.min(this.page * this.pageSize, this.total), this.uiLanguage);
    },
    totalLabel() {
      return formatCount(this.total, this.uiLanguage);
    },
    entries() {
      return pageEntries(this.page, this.pageCount);
    }
  },
  methods: {
    go(page) {
      const next = Math.min(Math.max(1, page), this.pageCount);
      if (next !== this.page) {
        this.$emit('update:page', next);
      }
    }
  }
};
</script>

<style lang="scss" scoped>
.pager {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  font-size: 0.8125rem;
}

.pager-range {
  margin-right: auto;
  font-variant-numeric: tabular-nums;
}

.pager-btn {
  min-width: 30px;
  height: 30px;
  padding: 0 8px;
  display: inline-grid;
  place-items: center;
  border: 1px solid transparent;
  border-radius: 8px;
  background: none;
  color: var(--pb-ink-2);
  font-variant-numeric: tabular-nums;
  transition: background 0.15s var(--pb-ease);

  // Hover-capable pointers only: on touch the wash would stick after a tap.
  @media (hover: hover) {
    &:hover:not(:disabled) {
      background: var(--pb-fill);
      color: var(--pb-ink);
    }
  }

  &.current {
    background: var(--pb-raised);
    border-color: var(--pb-line-2);
    color: var(--pb-ink);
    font-weight: 600;
  }

  &:disabled {
    opacity: 0.35;
  }

  svg {
    width: 12px;
    height: 12px;
  }
}

.pager-gap {
  padding: 0 2px;
  color: var(--pb-ink-3);
}
</style>
