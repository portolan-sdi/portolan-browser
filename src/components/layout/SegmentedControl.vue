<template>
  <div
    ref="root" class="seg" :class="{ wide, small, ready: measured }" role="tablist"
    :aria-label="label"
    @keydown="onKeydown"
  >
    <i class="thumb" :style="thumbStyle" aria-hidden="true" />
    <button
      v-for="option in options" :key="option.value" :ref="el => setButton(option.value, el)"
      type="button" role="tab" :class="`seg-${option.value}`"
      :aria-selected="option.value === modelValue ? 'true' : 'false'"
      :aria-controls="option.controls || null"
      :tabindex="option.value === modelValue ? 0 : -1"
      @click="select(option.value)"
    >
      {{ option.label }}<span v-if="option.count !== undefined && option.count !== null" class="count">{{ formatCount(option.count) }}</span>
    </button>
  </div>
</template>

<script>
import { formatCount } from '../../utils/format';

// A row of mutually exclusive choices with a thumb that slides to the chosen
// one. It follows the tabs pattern: arrow keys, Home and End move the choice,
// and only the chosen button is in the tab order.
export default {
  name: 'SegmentedControl',
  props: {
    modelValue: {
      type: [String, Number],
      default: null
    },
    // [{ value, label, count?, controls? }]
    options: {
      type: Array,
      required: true
    },
    label: {
      type: String,
      default: null
    },
    wide: {
      type: Boolean,
      default: false
    },
    small: {
      type: Boolean,
      default: false
    }
  },
  emits: ['update:modelValue'],
  data() {
    return {
      thumb: { left: 0, width: 0 },
      // The thumb slides only after its first measure, so a fresh control
      // does not play a grow-from-nothing animation.
      measured: false,
      buttons: {}
    };
  },
  computed: {
    thumbStyle() {
      return {
        width: `${this.thumb.width}px`,
        transform: `translateX(${this.thumb.left}px)`
      };
    }
  },
  watch: {
    modelValue() {
      this.$nextTick(this.measure);
    },
    options: {
      deep: true,
      handler() {
        this.$nextTick(this.measure);
      }
    }
  },
  mounted() {
    this.measure();
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this.measure());
      this.observer.observe(this.$refs.root);
    }
    // Web fonts change the width of the labels once they arrive. The promise
    // can settle after unmount, so it checks that the control still lives.
    this.alive = true;
    document.fonts?.ready?.then(() => {
      if (this.alive) {
        this.measure();
      }
    });
  },
  beforeUnmount() {
    this.alive = false;
    this.observer?.disconnect();
  },
  methods: {
    setButton(value, el) {
      if (el) {
        this.buttons[value] = el;
      }
      else {
        delete this.buttons[value];
      }
    },
    measure() {
      const el = this.buttons[this.modelValue];
      if (!el) {
        this.thumb = { left: 0, width: 0 };
        this.measured = false;
        return;
      }
      this.thumb = { left: el.offsetLeft, width: el.offsetWidth };
      // Enable the slide one frame later: the first position must paint
      // without a transition from the zero-width start.
      if (!this.measured) {
        requestAnimationFrame(() => {
          this.measured = true;
        });
      }
    },
    select(value) {
      if (value !== this.modelValue) {
        this.$emit('update:modelValue', value);
      }
    },
    formatCount(count) {
      return typeof count === 'number' ? formatCount(count, this.$store?.state.uiLanguage) : count;
    },
    onKeydown(event) {
      const values = this.options.map(o => o.value);
      const index = values.indexOf(this.modelValue);
      let next = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        next = (index + 1) % values.length;
      }
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        next = (index - 1 + values.length) % values.length;
      }
      else if (event.key === 'Home') {
        next = 0;
      }
      else if (event.key === 'End') {
        next = values.length - 1;
      }
      if (next === null) {
        return;
      }
      event.preventDefault();
      this.select(values[next]);
      this.$nextTick(() => this.buttons[values[next]]?.focus());
    }
  }
};
</script>

<style lang="scss" scoped>
.seg {
  position: relative;
  display: inline-flex;
  padding: 2px;
  background: var(--pb-fill-2);
  border-radius: 9px;

  &.wide {
    display: flex;

    button {
      flex: 1;
    }
  }

  button {
    position: relative;
    z-index: 1;
    height: 28px;
    padding: 0 13px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--pb-ink-2);
    font-size: 0.8125rem;
    font-weight: 500;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    white-space: nowrap;
    transition: color 0.15s;

    &[aria-selected="true"] {
      color: var(--pb-ink);
    }

    &:hover {
      color: var(--pb-ink);
    }
  }

  .count {
    font-weight: 400;
    color: var(--pb-ink-3);
    font-variant-numeric: tabular-nums;
  }

  .thumb {
    position: absolute;
    top: 2px;
    bottom: 2px;
    left: 0;
    border-radius: 7px;
    background: var(--pb-raised);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.16), 0 0 0 0.5px var(--pb-line);
  }

  // The slide starts after the first measure placed the thumb.
  &.ready .thumb {
    transition: transform 0.22s var(--pb-ease), width 0.22s var(--pb-ease);
  }

  &.small button {
    height: 24px;
    padding: 0 10px;
    font-size: 0.75rem;
  }
}
</style>
