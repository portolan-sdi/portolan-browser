<template>
  <div v-if="snippets.length > 0" class="use">
    <div class="use-top">
      <SegmentedControl
        v-if="snippets.length > 1" v-model="selected" small :label="$t('panel.use.formats')"
        :options="snippets.map(s => ({ value: s.id, label: $t(`panel.use.${s.id}`) }))"
      />
      <span v-else class="use-only">{{ $t(`panel.use.${current.id}`) }}</span>
      <CopyButton :copyText="current.code" size="sm" variant="primary" class="use-copy">
        <span class="ms-1">{{ $t('copy') }}</span>
      </CopyButton>
    </div>
    <pre class="use-code"><code>{{ current.code }}</code></pre>
  </div>
</template>

<script>
import CopyButton from '../CopyButton.vue';
import SegmentedControl from '../layout/SegmentedControl.vue';
import { useDataSnippets } from '../../utils/useData';

// The address of the data and short snippets that read it. The Copy button is
// the one filled accent button on a collection page.
export default {
  name: 'UseThisData',
  components: {
    CopyButton,
    SegmentedControl
  },
  props: {
    asset: { type: Object, default: null },
    stac: { type: Object, default: null }
  },
  data() {
    return {
      selected: 'url'
    };
  },
  computed: {
    snippets() {
      return this.asset ? useDataSnippets(this.asset, this.stac) : [];
    },
    current() {
      return this.snippets.find(s => s.id === this.selected) || this.snippets[0];
    }
  },
  watch: {
    // Another asset offers other snippets. Fall back to the first one, so the
    // control always marks the snippet below it.
    snippets(snippets) {
      if (snippets.length > 0 && !snippets.some(s => s.id === this.selected)) {
        this.selected = snippets[0].id;
      }
    }
  }
};
</script>

<style lang="scss" scoped>
.use {
  background: var(--pb-raised);
  border: 1px solid var(--pb-line-2);
  border-radius: 11px;
  box-shadow: var(--pb-shadow-1);
  overflow: hidden;
}

.use-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 6px 6px 8px;
  border-bottom: 1px solid var(--pb-line);
}

.use-only {
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--pb-ink-2);
  padding-left: 4px;
}

.use-copy {
  display: inline-flex;
  align-items: center;
  height: 30px;
}

#stac-browser .use .use-code {
  width: auto;
  max-width: none;
  max-height: 14rem;
  margin: 0;
  padding: 11px 12px;
  border: 0;
  border-radius: 0;
  background: transparent;
  font: 0.75rem/1.6 var(--pb-mono);
  white-space: pre-wrap;
  word-break: break-all;
  color: color-mix(in srgb, var(--pb-ink) 88%, var(--pb-raised));
}
</style>
