<template>
  <div class="jump" @keydown="onKeydown">
    <label class="field">
      <BIconSearch aria-hidden="true" />
      <input
        ref="input" v-model="query" type="search" autocomplete="off"
        :placeholder="$t('bar.jump.placeholder')" :aria-label="$t('bar.jump.label')"
        role="combobox" :aria-expanded="open ? 'true' : 'false'" aria-controls="jump-list"
        :aria-activedescendant="open && results[active] ? `jump-item-${active}` : null"
        @focus="onFocus" @blur="onBlur"
      >
      <kbd class="kbd" aria-hidden="true">/</kbd>
    </label>
    <div v-if="open" id="jump-list" class="jump-list" role="listbox" :aria-label="$t('bar.jump.label')">
      <router-link
        v-for="(r, i) in results" :id="`jump-item-${i}`" :key="r.key"
        :to="r.to" class="jump-item" :class="{ on: i === active }" role="option"
        :aria-selected="i === active ? 'true' : 'false'" tabindex="-1"
        @mousedown.prevent @click="close" @mouseenter="active = i"
      >
        <span>{{ r.label }}</span>
        <small>{{ r.hint }}</small>
      </router-link>
      <p v-if="results.length === 0" class="jump-empty">{{ $t('bar.jump.noMatch', { query: query.trim() }) }}</p>
    </div>
  </div>
</template>

<script>
import { mapGetters, mapState } from 'vuex';
import BIconSearch from '~icons/bi/search';
import { getDisplayTitle } from '../../models/stac';
import Utils from '../../utils';

const MAX_RESULTS = 8;

export default {
  name: 'JumpTo',
  components: {
    BIconSearch
  },
  data() {
    return {
      query: '',
      focused: false,
      active: 0
    };
  },
  computed: {
    ...mapState(['data', 'allowSelectCatalog']),
    ...mapState('registry', { registryEntries: 'entries' }),
    ...mapGetters(['catalogs', 'canSearch', 'searchBrowserLink', 'toBrowserPath']),
    open() {
      return this.focused && this.query.trim().length > 0;
    },
    childResults() {
      const query = this.query.trim();
      if (!query || !Array.isArray(this.catalogs)) {
        return [];
      }
      const catalogTitle = this.data ? getDisplayTitle(this.data) : '';
      return this.catalogs
        .map(child => ({ child, label: getDisplayTitle(child) }))
        .filter(({ child, label }) => Utils.search(query, [label, child.id]))
        .map(({ child, label }) => ({
          key: `child:${child.getAbsoluteUrl()}`,
          label,
          hint: this.$t('bar.jump.inCatalog', { catalog: catalogTitle }),
          to: this.toBrowserPath(child.getAbsoluteUrl())
        }));
    },
    registryResults() {
      const query = this.query.trim();
      if (!query || !this.allowSelectCatalog) {
        return [];
      }
      return this.registryEntries
        .filter(entry => Utils.search(query, [entry.title, entry.id]))
        .map(entry => ({
          key: `registry:${entry.url}`,
          label: entry.title,
          hint: this.$t('bar.jump.catalog'),
          to: this.toBrowserPath(entry.url)
        }));
    },
    searchResult() {
      if (!this.canSearch || !this.searchBrowserLink) {
        return [];
      }
      return [{
        key: 'search',
        label: this.$t('bar.jump.searchApi', { query: this.query.trim() }),
        hint: this.$t('search.title'),
        to: { path: this.searchBrowserLink, query: { '.q': this.query.trim() } }
      }];
    },
    results() {
      const list = this.childResults.slice(0, MAX_RESULTS);
      list.push(...this.registryResults.slice(0, MAX_RESULTS - list.length));
      return list.concat(this.searchResult);
    }
  },
  watch: {
    query() {
      this.active = 0;
    }
  },
  mounted() {
    document.addEventListener('keydown', this.onGlobalKey);
  },
  beforeUnmount() {
    document.removeEventListener('keydown', this.onGlobalKey);
  },
  methods: {
    onFocus() {
      this.focused = true;
      if (this.allowSelectCatalog) {
        this.$store.dispatch('registry/load');
      }
    },
    onBlur() {
      this.focused = false;
    },
    close() {
      this.query = '';
      this.$refs.input?.blur();
    },
    // "/" focuses the field unless the visitor is typing somewhere else.
    onGlobalKey(event) {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      const target = event.target;
      const tag = target?.tagName;
      if (target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) {
        return;
      }
      event.preventDefault();
      this.$refs.input?.focus();
    },
    onKeydown(event) {
      if (!this.open) {
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        this.active = Math.min(this.active + 1, this.results.length - 1);
      }
      else if (event.key === 'ArrowUp') {
        event.preventDefault();
        this.active = Math.max(this.active - 1, 0);
      }
      else if (event.key === 'Enter') {
        const result = this.results[this.active];
        if (result) {
          event.preventDefault();
          this.$router.push(result.to);
          this.close();
        }
      }
      else if (event.key === 'Escape') {
        this.close();
      }
    }
  }
};
</script>

<style lang="scss" scoped>
.jump {
  position: relative;
  width: 240px;

  @media (max-width: 900px) {
    display: none;
  }
}

.field {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  margin: 0;
  padding: 0 10px 0 12px;
  background: var(--pb-fill);
  border-radius: 999px;
  transition: background 0.15s, box-shadow 0.15s;

  &:focus-within {
    background: var(--pb-raised);
    box-shadow: 0 0 0 1px var(--pb-line-2), 0 0 0 4px var(--pb-accent-soft);
  }

  input {
    flex: 1;
    min-width: 0;
    height: 100%;
    border: 0;
    outline: 0;
    background: transparent;
    font-size: 0.8125rem;
    color: var(--pb-ink);

    &::placeholder {
      color: var(--pb-ink-3);
    }
  }

  svg {
    flex: none;
    width: 14px;
    height: 14px;
    color: var(--pb-ink-3);
  }
}

.kbd {
  font-family: var(--pb-mono);
  font-size: 11px;
  color: var(--pb-ink-3);
  background: none;
  border: 1px solid var(--pb-line-2);
  border-radius: 4px;
  padding: 0 5px;
  line-height: 16px;
}

.jump-list {
  position: absolute;
  top: 36px;
  left: 0;
  right: 0;
  z-index: 1050;
  padding: 5px;
  background: var(--pb-raised);
  border: 1px solid var(--pb-line);
  border-radius: 11px;
  box-shadow: var(--pb-shadow-2);
}

.jump-item {
  display: flex;
  flex-direction: column;
  padding: 6px 9px;
  border-radius: 7px;
  color: var(--pb-ink);
  font-size: 0.8125rem;

  small {
    color: var(--pb-ink-3);
    font-size: 0.75rem;
  }

  &.on,
  &:hover {
    background: var(--pb-accent-soft);
    text-decoration: none;
  }
}

.jump-empty {
  margin: 0;
  padding: 6px 9px;
  font-size: 0.8125rem;
  color: var(--pb-ink-2);
}
</style>
