<template>
  <b-modal
    :title="$t('query.copy.dialogTitle')"
    :model-value="modelValue"
    class="working-copy-dialog"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <p class="working-copy-intro">{{ $t('query.copy.dialogIntro') }}</p>

    <!-- Hidden when there is no area to choose between. A table with no
         geometry column offers "No area" and nothing else, and a fieldset of
         one radio invites the reader to make a choice they do not have. -->
    <fieldset v-if="geometryOptions.length > 1" class="working-copy-geometry">
      <legend class="working-copy-legend">{{ $t('query.copy.geometryLegend') }}</legend>
      <div v-for="option in geometryOptions" :key="option.value" class="form-check">
        <input
          :id="`copy-geometry-${option.value}`"
          class="form-check-input"
          type="radio"
          :value="option.value"
          :checked="choice === option.value"
          name="copy-geometry"
          @change="setChoice(option.value)"
        >
        <label class="form-check-label" :for="`copy-geometry-${option.value}`">
          {{ option.label }}
          <span v-if="option.help" class="working-copy-help">{{ option.help }}</span>
        </label>
      </div>
    </fieldset>

    <!-- The same chips as the bar below the table, over the same columns. A
         filter is a filter whether it bounds the copy or narrows the view of
         one, so the reader writes it the same way in both places. -->
    <fieldset class="working-copy-filters">
      <legend class="working-copy-legend">{{ $t('query.copy.filtersLegend') }}</legend>
      <ConditionChips
        v-model="filters"
        live
        :columns="columns"
        :showGeometry="false"
      />
    </fieldset>

    <!-- What this costs, recomputed on every change. The reader decides on
         these numbers, so they are never stale by a click. -->
    <p class="working-copy-estimate" role="status" aria-live="polite">{{ estimateText }}</p>
    <p v-if="tier === 'over'" class="working-copy-nudge">{{ $t('query.copy.overNudge') }}</p>
    <p v-else-if="tier === 'ceiling'" class="working-copy-nudge">{{ ceilingText }}</p>

    <template #footer>
      <b-button v-if="tier === 'under'" variant="primary" :disabled="busy" @click="fetch('default')">
        {{ $t('query.copy.get') }}
      </b-button>
      <template v-else>
        <b-button variant="primary" :disabled="busy" @click="fetch('first')">
          {{ $t('query.copy.getFirst') }}
        </b-button>
        <b-button
          v-if="offerEverything"
          variant="outline-warning"
          :disabled="busy"
          @click="fetch('everything')"
        >
          {{ $t('query.copy.getEverything', { seconds: seconds }) }}
        </b-button>
      </template>
      <b-button variant="secondary" @click="$emit('update:modelValue', false)">
        {{ $t('cancel') }}
      </b-button>
    </template>
  </b-modal>
</template>

<script>
import { BButton, BModal } from 'bootstrap-vue-next';
import ConditionChips from './ConditionChips.vue';
import { formatBytes } from '../utils/format';
import { WORKING_COPY_MAX_BYTES, WORKING_COPY_MAX_ROWS } from '../utils/workingCopy';

/**
 * Define the next working copy, and see what it costs before asking for it.
 *
 * This is the one place in the preview where a reader waits for the network, so
 * it is the one place that talks about seconds and megabytes. The estimate is
 * recomputed by the parent on every change here, which is why every control
 * reports through `change` rather than only on submit: a number the reader
 * decides on must describe the definition in front of them.
 *
 * Three outcomes, by what the estimate says:
 *
 *   - Under the default budget: one button, and nothing to think about.
 *   - Over it: the honest offer of both — the first rows now, or all of them
 *     and the wait that costs. The nudge suggests a smaller area first,
 *     because that is usually the better answer.
 *   - Past the ceiling: only the first rows, with the ceiling named. Offering
 *     "everything" where everything cannot be held would be a button that
 *     cannot work.
 *
 * Drawing is not done here. The map is behind the dialog, so the parent closes
 * it, takes the rectangle, and opens it again with the ring in hand.
 */
export default {
  name: 'WorkingCopyDialog',
  // The modal is imported outright and not on demand. This whole component is
  // already loaded on demand by the preview, so the modal rides in its chunk
  // and not in the page's.
  components: { BButton, BModal, ConditionChips },
  props: {
    modelValue: {
      type: Boolean,
      default: false
    },
    // The attribute columns a filter can be built on, as `attributeColumns`
    // returns them.
    columns: {
      type: Array,
      default: () => []
    },
    // The filters the standing copy was fetched with, which the dialog opens
    // on: the reader edits what they have rather than starting again.
    initialFilters: {
      type: Array,
      default: () => []
    },
    // The standing copy is bounded by a geometry, so "Keep the current area"
    // is one of the choices.
    hasGeometry: {
      type: Boolean,
      default: false
    },
    // There is a map to take an extent from, and a geometry column to compare
    // it against.
    canUseGeometry: {
      type: Boolean,
      default: false
    },
    // A ring the reader has just drawn for this dialog, which reopens with it
    // selected. Null when they have not drawn one.
    drawnRing: {
      type: Array,
      default: null
    },
    /**
     * The geometry the dialog opens on, when the reader's way in says which.
     *
     * "Update working copy to this area" is that way in: the reader has asked
     * for the area they are looking at, so opening on "keep the current area"
     * would answer a question they did not ask.
     */
    preferGeometry: {
      type: String,
      default: null
    },
    // `{ rows, bytes, totalBytes, seconds }` for the definition on screen, from
    // `estimateCopy`. `totalBytes` is what the browser would hold and what the
    // tier is judged on, so it is the size this dialog states.
    estimate: {
      type: Object,
      default: null
    },
    /**
     * How well the estimate describes the definition on screen: 'exact' for a
     * figure the source's own statistics answer for, 'upper' for a ceiling.
     *
     * GeoParquet footers state row groups and their covering boxes, so an
     * estimate there follows the definition. An Iceberg snapshot summary
     * counts the whole table and says nothing about where its rows are, so a
     * copy of one area of it costs no more than the figure and usually far
     * less. Calling such a number "about" would be a number the reader could
     * not trust; calling it "at most" is one they can.
     */
    estimateBound: {
      type: String,
      default: 'exact'
    },
    // 'under', 'over' or 'ceiling'. See the three outcomes above.
    tier: {
      type: String,
      default: 'under'
    },
    busy: {
      type: Boolean,
      default: false
    }
  },
  emits: ['update:modelValue', 'change', 'draw', 'fetch'],
  data() {
    return {
      // 'keep', 'extent', 'drawn' or 'none'.
      choice: 'keep',
      filters: [],
    };
  },
  computed: {
    geometryOptions() {
      const options = [];
      if (this.hasGeometry) {
        options.push({ value: 'keep', label: this.$t('query.copy.geometryKeep') });
      }
      if (this.canUseGeometry) {
        options.push({
          value: 'extent',
          label: this.$t('query.copy.geometryExtent'),
          help: this.$t('query.copy.geometryExtentHelp'),
        });
        options.push({
          value: 'drawn',
          label: this.drawnRing
            ? this.$t('query.copy.geometryDrawnReady')
            : this.$t('query.copy.geometryDraw'),
          help: this.drawnRing ? null : this.$t('query.copy.geometryDrawHelp'),
        });
      }
      options.push({ value: 'none', label: this.$t('query.copy.geometryNone') });
      return options;
    },
    /**
     * Whether "Get everything anyway" is on offer.
     *
     * Over the default budget it always is. Past the ceiling it is too, when
     * the estimate is only an upper bound: a bound the source cannot tighten
     * is not knowledge that the copy will not fit. An Iceberg snapshot summary
     * counts the whole table, so a copy of one area of it can sit far under a
     * ceiling the estimate puts it over, and the reader must be able to ask.
     */
    offerEverything() {
      if (this.tier === 'over') {return true;}
      return this.tier === 'ceiling' && this.estimateBound === 'upper';
    },
    seconds() {
      return Math.max(1, Math.ceil(Number(this.estimate?.seconds) || 0))
        .toLocaleString(this.$i18n.locale);
    },
    estimateText() {
      if (!this.estimate) {return this.$t('query.copy.estimateUnknown');}
      const key = this.estimateBound === 'upper'
        ? 'query.copy.estimateUpper'
        : 'query.copy.estimate';
      return this.$t(key, {
        rows: Math.max(0, Math.round(Number(this.estimate.rows) || 0)).toLocaleString(this.$i18n.locale),
        size: formatBytes(Number(this.estimate.totalBytes ?? this.estimate.bytes) || 0, this.$i18n.locale),
        seconds: this.seconds,
      });
    },
    ceilingText() {
      return this.$t('query.copy.ceilingNote', {
        size: formatBytes(WORKING_COPY_MAX_BYTES, this.$i18n.locale),
        rows: WORKING_COPY_MAX_ROWS.toLocaleString(this.$i18n.locale),
      });
    }
  },
  watch: {
    // Opening is what seeds the dialog. A dialog that reseeded on every prop
    // change would throw away the definition the reader is in the middle of
    // writing, and the estimate they are reading it against.
    modelValue: {
      immediate: true,
      handler(open) {
        if (!open) {return;}
        this.filters = this.initialFilters.map(filter => ({ ...filter }));
        const offered = new Set(this.geometryOptions.map(option => option.value));
        if (this.preferGeometry && offered.has(this.preferGeometry)) {this.choice = this.preferGeometry;}
        else if (this.drawnRing) {this.choice = 'drawn';}
        else if (this.hasGeometry) {this.choice = 'keep';}
        else if (this.canUseGeometry) {this.choice = 'extent';}
        else {this.choice = 'none';}
        this.report();
      }
    },
    filters: {
      deep: true,
      handler() {
        this.report();
      }
    }
  },
  methods: {
    setChoice(value) {
      // "Draw an area" with nothing drawn yet is a trip to the map. The parent
      // shuts the dialog, takes the rectangle and opens this again with the
      // ring, which is when 'drawn' becomes a choice that means something.
      if (value === 'drawn' && !this.drawnRing) {
        this.$emit('draw', { filters: this.filters });
        return;
      }
      this.choice = value;
      this.report();
    },
    // What the dialog now asks for. The parent turns it into a definition: only
    // it knows where the map is looking.
    report() {
      this.$emit('change', { geometry: this.choice, filters: this.filters });
    },
    fetch(mode) {
      this.$emit('fetch', { mode, geometry: this.choice, filters: this.filters });
    }
  }
};
</script>

<style lang="scss">
.working-copy-dialog {
  .working-copy-intro,
  .working-copy-estimate,
  .working-copy-nudge {
    font-size: 0.875rem;
  }

  .working-copy-legend {
    font-size: 0.8125rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--pb-ink-2);
  }

  .working-copy-filters {
    margin-top: 0.75rem;
  }

  .working-copy-help {
    display: block;
    font-size: 0.75rem;
    color: var(--pb-ink-2);
  }

  .working-copy-estimate {
    margin-top: 0.75rem;
    margin-bottom: 0.25rem;
    font-weight: 600;
  }

  .working-copy-nudge {
    margin-bottom: 0;
    color: var(--pb-ink-2);
  }
}
</style>
