<template>
  <details class="disclosure" :open="open" @toggle="open = $event.target.open">
    <summary>
      <BIconChevronRight class="chev" aria-hidden="true" />
      <span>{{ title }}</span>
    </summary>
    <div v-show="open" class="disclosure-body">
      <slot />
    </div>
  </details>
</template>

<script>
import BIconChevronRight from '~icons/bi/chevron-right';

// One row that opens to show more. It starts closed. The content stays in the
// DOM, so async parts load before the row opens and the opening does not jump.
export default {
  name: 'Disclosure',
  components: {
    BIconChevronRight
  },
  props: {
    title: {
      type: String,
      required: true
    }
  },
  data() {
    return {
      open: false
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

    // Hover-capable pointers only: on touch the wash would stick after a tap.
    @media (hover: hover) {
      &:hover {
        color: var(--pb-accent);
      }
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
