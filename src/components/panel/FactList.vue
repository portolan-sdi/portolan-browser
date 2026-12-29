<template>
  <dl v-if="facts.length > 0" class="facts">
    <div v-for="fact in facts" :key="fact.key" :class="`fact-${fact.key}`">
      <dt>{{ fact.label }}</dt>
      <dd>
        <a v-if="safeHref(fact.href)" :href="safeHref(fact.href)" target="_blank" rel="noopener noreferrer">{{ fact.value }}</a>
        <template v-else-if="linked(fact).length > 0">
          <template v-for="(link, i) in linked(fact)" :key="link.href">
            <span v-if="i > 0">, </span>
            <a :href="link.href" target="_blank" rel="noopener noreferrer">{{ link.text }}</a>
          </template>
        </template>
        <ol v-else-if="fact.list" class="fact-list">
          <li v-for="(item, i) in fact.list" :key="i">{{ item }}</li>
        </ol>
        <span v-else>{{ fact.value }}</span>
      </dd>
    </div>
  </dl>
</template>

<script>
import { safeHref } from '../../utils/safeHref';

// A short list of facts, label on the left and value on the right. A fact
// href comes from catalog JSON, so a value whose href is not a plain http(s)
// URL renders as text. A fact carries a href, or several in `links`, and never
// markup: the list renders no HTML a catalog supplies.
export default {
  name: 'FactList',
  props: {
    // [{ key, label, value?, href?, links?: [{ href, text }], list?: [string] }]
    facts: { type: Array, default: () => [] }
  },
  methods: {
    safeHref,

    // The links of a fact whose href the allowlist accepts. A refused href
    // drops its link rather than the whole fact, so the reader still reads the
    // value as text.
    linked(fact) {
      return (Array.isArray(fact.links) ? fact.links : [])
        .filter(link => link && safeHref(link.href));
    }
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
