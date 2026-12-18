<template>
  <details class="disclosure" :open="open" @toggle="open = $event.target.open">
    <summary>
      <BIconChevronRight class="chev" aria-hidden="true" />
      <span>{{ title }}</span>
    </summary>
    <div v-if="open" class="disclosure-body">
      <slot />
    </div>
  </details>
</template>

<script>
import BIconChevronRight from '~icons/bi/chevron-right';

// One row that opens to show more. It is closed by default, and its content
// renders only once it opens.
export default {
  name: 'Disclosure',
  components: {
    BIconChevronRight
  },
  props: {
    title: {
      type: String,
      required: true
    },
    initiallyOpen: {
      type: Boolean,
      default: false
    }
  },
  data() {
    return {
      open: this.initiallyOpen
    };
  }
};
</script>

<style lang="scss" scoped>
.disclosure {
  border-top: 1px solid var(--pb-line);

  summary {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 0;
    list-style: none;
    cursor: pointer;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--pb-ink);

    &::-webkit-details-marker {
      display: none;
    }

    &:hover {
      color: var(--pb-accent);
    }
  }

  .chev {
    width: 11px;
    height: 11px;
    color: var(--pb-ink-3);
    transition: transform 0.2s var(--pb-ease);
  }

  &[open] .chev {
    transform: rotate(90deg);
  }

  .disclosure-body {
    padding-bottom: 12px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
}
</style>
