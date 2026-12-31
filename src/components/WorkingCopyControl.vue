<template>
  <div class="working-copy-control" :class="{ 'working-copy-whole': whole }">
    <!-- The slot stays while the read is paused, so Pause does not shift the
         line sideways; visibility keeps the geometry and drops the pixels. -->
    <span
      v-if="fetching"
      class="spinner-border spinner-border-sm text-primary"
      :style="paused ? 'visibility: hidden' : null"
      aria-hidden="true"
    />
    <span class="working-copy-label" role="status" aria-live="polite">{{ label }}</span>
    <!-- A read the reader can hold still. The rows already read stay on screen
         and the scan takes up where it left off, so a pause costs nothing. -->
    <button
      v-if="fetching && canPause && !paused"
      type="button"
      class="btn btn-sm btn-link working-copy-pause p-0"
      :title="$t('query.copy.pauseHelp')"
      @click="$emit('pause')"
    >
      {{ $t('query.copy.pause') }}
    </button>
    <button
      v-else-if="fetching && canPause"
      type="button"
      class="btn btn-sm btn-link working-copy-pause p-0"
      :title="$t('query.copy.resumeHelp')"
      @click="$emit('resume')"
    >
      {{ $t('query.copy.resume') }}
    </button>
    <!-- A read the reader can end. Whatever it had read is kept and labelled
         for what it is, so stopping loses them nothing either. -->
    <button
      v-if="fetching"
      type="button"
      class="btn btn-sm btn-link working-copy-cancel p-0"
      :title="$t('query.copy.stopHelp')"
      @click="$emit('cancel')"
    >
      {{ $t('query.copy.stop') }}
    </button>
    <!-- The copy stops short of its own definition and the read knows where it
         stopped, so there are more rows to be had without defining anything
         new. -->
    <button
      v-if="!fetching && canGetMore"
      type="button"
      class="btn btn-sm btn-link working-copy-more p-0"
      :title="$t('query.copy.getMoreHelp')"
      @click="$emit('get-more')"
    >
      {{ $t('query.copy.getMore') }}
    </button>
    <!-- Nothing to update when the copy is the whole dataset: a narrower copy
         answers the same questions more slowly. The control then states what
         the reader has and offers nothing. -->
    <button
      v-if="canUpdate && (!fetching || updateWhileFetching)"
      type="button"
      class="btn btn-sm btn-link working-copy-update p-0"
      :title="$t('query.copy.updateHelp')"
      @click="$emit('update')"
    >
      {{ $t('query.copy.update') }}
    </button>
  </div>
</template>

<script>
import { formatBytes } from '../utils/format';
import { needsValue } from '../utils/queryBuilder';
import { SCOPE_ENTIRE, SCOPE_SUBSET } from '../utils/workingCopy';

/**
 * What the reader has locally, said in one line, with the one action that
 * changes it.
 *
 * The working copy is the only thing in the preview that costs a network read,
 * so it is the only thing that needs a control. Everything below it — the
 * chips, the sort, the extent filter — answers from the rows this line
 * describes, which is why the line has to be honest about what those rows are:
 * the whole dataset, one area of it, or the first N rows a budget allowed.
 *
 * "Sample" is the word for the last of those, and it is deliberate. A copy with
 * no boundary promises nothing about any place, so calling it an area, or
 * leaving the reader to assume it is all of the data, is the one thing this
 * line must never do.
 *
 * The line is built from parts, joined by a middle dot: what the copy covers,
 * the filters it was fetched under, how many rows it holds, and what those
 * rows cost. An attribute filter bounds the copy exactly as an area does, so a
 * line that named only the area described rows the reader could not account
 * for. A copy that names no size is a source that cannot measure itself, and
 * the part is left out rather than stated as zero.
 */
export default {
  name: 'WorkingCopyControl',
  props: {
    // SCOPE_ENTIRE, SCOPE_SUBSET or SCOPE_SAMPLE, as the copy's provenance
    // states it.
    scope: {
      type: String,
      default: null
    },
    rowCount: {
      type: Number,
      default: 0
    },
    /**
     * Decoded bytes the copy holds, over every column of it.
     *
     * This is what the byte budget bounds, so it is the figure a limited copy
     * states. The entire dataset states it too, where it is known: "entire
     * dataset · 17,335 rows · 4.2 MB" tells a reader why nothing more is
     * offered. Zero leaves the size out, which is what a source that cannot
     * measure itself reports.
     */
    totalBytes: {
      type: Number,
      default: 0
    },
    // The byte budget ended the read, so the copy is the first rows of its
    // definition rather than all of them.
    byteLimited: {
      type: Boolean,
      default: false
    },
    /**
     * The copy holds every row of its own definition.
     *
     * False for a copy any rail stopped, the row ceiling included. The byte
     * budget is only one of them, and a line that qualified on bytes alone
     * called the first 500,000 rows of a country "this area".
     */
    complete: {
      type: Boolean,
      default: true
    },
    /**
     * The attribute filters the copy was fetched under, as the definition
     * holds them.
     *
     * Part of what the copy is, so part of what this line says. Worded as the
     * chip bar words a filter, because the reader wrote them there.
     */
    filters: {
      type: Array,
      default: () => []
    },
    // A read is in flight. Its progress replaces the label, because what the
    // reader has is about to change.
    fetching: {
      type: Boolean,
      default: false
    },
    // How much the read in flight has brought back so far, in bytes.
    progressBytes: {
      type: Number,
      default: 0
    },
    // How many rows the read in flight has brought back so far. What a paused
    // read states, because a reader deciding whether to go on is deciding about
    // rows and not about bytes.
    progressRows: {
      type: Number,
      default: 0
    },
    /**
     * The read in flight is held between row groups.
     *
     * A paused read is not a stopped one: its rows are on screen, its place is
     * kept, and Resume carries on from there. So the line says "Paused" rather
     * than "Updating", and the spinner goes — a spinner over a read that is not
     * reading is the one thing that would make a pause look like a hang.
     */
    paused: {
      type: Boolean,
      default: false
    },
    // The source can hold a read still. Not every one can: a source whose read
    // is one request has nothing to pause between.
    canPause: {
      type: Boolean,
      default: false
    },
    // The copy is short of its own definition and the read knows where it
    // stopped, so it can be extended without defining a new copy.
    canGetMore: {
      type: Boolean,
      default: false
    },
    // There is something a narrower or wider copy could do. False for the
    // whole dataset, and while nothing has been read at all.
    canUpdate: {
      type: Boolean,
      default: false
    },
    /**
     * A copy can be defined while a read is still running.
     *
     * The reader who decides part way through a long fetch that they wanted a
     * different copy should not have to wait for the one they no longer want.
     * It takes a host whose fetches supersede each other, which is why it is
     * asked for rather than assumed: offering an action the host then refuses
     * is worse than not offering it.
     */
    updateWhileFetching: {
      type: Boolean,
      default: false
    }
  },
  emits: ['update', 'cancel', 'pause', 'resume', 'get-more'],
  computed: {
    // The copy is the whole dataset, so the line is a statement and not a
    // control. Grayed, and nothing to press.
    whole() {
      return !this.fetching && this.scope === SCOPE_ENTIRE;
    },
    // Each filter as the chip bar words it: "localtype is Potok". An operator
    // that tests for a value alone carries no value to state.
    filterLabels() {
      return (this.filters ?? []).map((condition) => {
        if (!condition?.column) {return null;}
        const op = this.$t(`query.operators.${condition.op}`);
        if (!needsValue(condition.op)) {return `${condition.column} ${op}`;}
        return `${condition.column} ${op} ${condition.value ?? ''}`.trim();
      }).filter(Boolean);
    },
    // A rail stopped the read, so the copy holds the first rows of its
    // definition rather than all of them. The boundary on the map is still the
    // truth about where the copy looked, and the count is the truth about how
    // far it got.
    limited() {
      return this.byteLimited || !this.complete;
    },
    // What the copy covers. Never a bare count: a count with no scope beside
    // it leaves the reader to assume it is all of the data.
    scopeText() {
      if (this.scope === SCOPE_ENTIRE) {return this.$t('query.copy.scopeEntire');}
      if (this.scope === SCOPE_SUBSET) {return this.$t('query.copy.scopeArea');}
      return this.$t('query.copy.scopeSample');
    },
    // A sample is the first rows of the dataset by definition, so it says so
    // whatever stopped the read.
    firstRows() {
      return this.limited || (this.scope !== SCOPE_ENTIRE && this.scope !== SCOPE_SUBSET);
    },
    label() {
      const size = bytes => formatBytes(bytes, this.$i18n.locale);
      if (this.paused) {
        // What the reader is deciding about: the rows they have so far, and
        // what they cost. A pause with no rows yet has only the fact of itself
        // to report.
        const count = Number(this.progressRows || 0).toLocaleString(this.$i18n.locale);
        if (this.progressRows > 0 && this.progressBytes > 0) {
          return this.$t(
            'query.copy.pausedSize',
            { count, size: size(this.progressBytes) },
            this.progressRows,
          );
        }
        if (this.progressRows > 0) {
          return this.$t('query.copy.paused', { count }, this.progressRows);
        }
        return this.$t('query.copy.pausedPlain');
      }
      if (this.fetching) {
        return this.progressBytes > 0
          ? this.$t('query.copy.updating', { size: size(this.progressBytes) })
          : this.$t('query.copy.updatingPlain');
      }
      const count = Number(this.rowCount || 0).toLocaleString(this.$i18n.locale);
      const parts = [this.scopeText, ...this.filterLabels];
      parts.push(this.firstRows
        ? this.$t('query.copy.rowsFirst', { count }, this.rowCount)
        : this.$t('query.copy.rows', { count }, this.rowCount));
      if (this.totalBytes > 0) {parts.push(size(this.totalBytes));}
      return this.$t('query.copy.label', { text: parts.join(' · ') });
    }
  }
};
</script>

<style lang="scss">
@import "../theme/variables.scss";

.working-copy-control {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
  align-items: center;
  font-size: 0.8125rem;
  color: var(--pb-ink-2);
}

// Progress counts tick many times a second; even digit widths keep Pause and
// Stop from sliding under the pointer as the figure grows.
.working-copy-label {
  font-variant-numeric: tabular-nums;
}

// The whole dataset: a fact the reader can read and nothing they can act on.
.working-copy-whole .working-copy-label {
  opacity: 0.65;
}

.working-copy-cancel,
.working-copy-pause,
.working-copy-more,
.working-copy-update {
  font-size: 0.8125rem;
  vertical-align: baseline;
}
</style>
