<template>
  <dl v-if="facts.length > 0" class="facts">
    <div v-for="fact in facts" :key="fact.key" :class="`fact-${fact.key}`">
      <dt>{{ fact.label }}</dt>
      <dd>
        <a v-if="safeHref(fact.href)" :href="safeHref(fact.href)" target="_blank" rel="noopener noreferrer">{{ fact.value }}</a>
        <span v-else-if="fact.html" v-html="fact.html" />
        <template v-else>{{ fact.value }}</template>
      </dd>
    </div>
  </dl>
</template>

<script>
import { safeHref } from '../../utils/safeHref';

// A short list of facts, label on the left and value on the right. A fact
// href comes from catalog JSON, so a value whose href is not a plain http(s)
// URL renders as text.
export default {
  name: 'FactList',
  props: {
    // [{ key, label, value?, html?, href? }]
    facts: { type: Array, default: () => [] }
  },
  methods: {
    safeHref
  }
};
</script>

<style lang="scss" scoped>
.facts {
  display: flex;
  flex-direction: column;
  font-size: 0.8125rem;
  margin: 0;

  > div {
    display: flex;
    justify-content: space-between;
    gap: 16px;
    padding: 8px 0;
    border-top: 1px solid var(--pb-line);

    &:last-child {
      border-bottom: 1px solid var(--pb-line);
    }
  }

  dt {
    font-weight: 400;
    color: var(--pb-ink-2);
  }

  dd {
    margin: 0;
    font-weight: 500;
    text-align: right;
    font-variant-numeric: tabular-nums;
    min-width: 0;
    overflow-wrap: anywhere;
  }
}
</style>
