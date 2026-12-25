<template>
  <nav class="crumbs" :aria-label="$t('bar.breadcrumb')">
    <template v-for="(crumb, i) in crumbs" :key="crumb.key">
      <BIconChevronRight v-if="i > 0" class="sep" aria-hidden="true" />
      <b-dropdown
        v-if="crumb.hidden" variant="link" size="sm" class="collapsed-crumbs"
        no-caret
        :title="$t('bar.morePlaces')"
      >
        <template #button-content>…</template>
        <b-dropdown-item v-for="h in crumb.hidden" :key="h.key" :to="h.to">{{ h.label }}</b-dropdown-item>
      </b-dropdown>
      <router-link v-else-if="crumb.to" :to="crumb.to" :title="crumb.label">{{ crumb.label }}</router-link>
      <span v-else class="here" aria-current="page" :title="crumb.label">{{ crumb.label }}</span>
    </template>
  </nav>
</template>

<script>
import { mapGetters, mapState } from 'vuex';
import { BDropdown, BDropdownItem } from 'bootstrap-vue-next';
import BIconChevronRight from '~icons/bi/chevron-right';
import { STAC } from 'stac-js';
import { toAbsolute } from 'stac-js/src/http.js';
import { getDisplayTitle } from '../../models/stac';
import { buildCrumbs } from '../../utils/breadcrumb';

// Pages that belong to the STAC entity on screen, after which the entity is
// a link back and the page name is the last crumb.
const ENTITY_SUBPAGES = ['validation', 'management'];
// The name of a sub-page of an entity, after the entity in the trail.
const SUBPAGE_LABELS = {
  validation: 'source.validationReport.title',
  managementEdit: 'manage.edit',
  managementCreateItem: 'manage.addItem',
  managementCreateCollection: 'manage.addCollection'
};

export default {
  name: 'Breadcrumb',
  components: {
    BDropdown,
    BDropdownItem,
    BIconChevronRight
  },
  computed: {
    ...mapState(['allowSelectCatalog', 'data', 'parents']),
    ...mapGetters(['root', 'title', 'toBrowserPath']),
    hasRegistry() {
      return this.allowSelectCatalog && this.$router.hasRoute('select');
    },
    isRegistry() {
      return this.$route.name === 'select';
    },
    isEntitySubpage() {
      const name = this.$route.name || '';
      return ENTITY_SUBPAGES.some(prefix => name.startsWith(prefix));
    },
    isBrowse() {
      return this.$route.name === 'browse' || this.isEntitySubpage;
    },
    current() {
      return this.isBrowse && this.data instanceof STAC ? this.data : null;
    },
    parentUrl() {
      if (!this.current) {
        return null;
      }
      const link = this.current.getLinkWithRel('parent') || this.current.getLinkWithRel('root');
      return link ? toAbsolute(link.href, this.current.getAbsoluteUrl()) : null;
    },
    // The parent chain adds the crumbs between the root and the page. A page
    // whose parent is the root has none, so it needs no chain.
    needsParentChain() {
      if (!this.current || !this.parentUrl) {
        return false;
      }
      const rootUrl = this.root?.getAbsoluteUrl?.();
      return rootUrl !== this.parentUrl && rootUrl !== this.current.getAbsoluteUrl?.();
    },
    crumbs() {
      if (this.isRegistry) {
        return [];
      }
      const registry = this.hasRegistry ? { label: this.$t('bar.registry'), to: '/' } : null;
      let extra = null;
      if (this.isEntitySubpage) {
        const key = SUBPAGE_LABELS[this.$route.name];
        extra = key ? this.$t(key) : this.title;
      }
      const trail = buildCrumbs({
        registry,
        root: this.isBrowse ? this.root : null,
        parents: this.parents instanceof Error ? null : this.parents,
        parentUrl: this.parentUrl,
        current: this.current,
        extra,
        getTitle: stac => getDisplayTitle(stac),
        toPath: url => this.toBrowserPath(url)
      });
      // Pages that are not a STAC entity (search, favorites) end with their name.
      if (!this.current && !this.isRegistry && this.title) {
        trail.push({ key: 'page', label: this.title, to: null });
        if (trail.length > 1) {
          trail[trail.length - 2].to = trail[trail.length - 2].to || '/';
        }
      }
      return trail;
    }
  },
  watch: {
    current: {
      immediate: true,
      handler(stac, old) {
        if (!stac || stac === old || !this.needsParentChain) {
          return;
        }
        // Each parent URL comes from the document before it, so the chain is
        // serial. The first paint shows the root alone, and the chain runs
        // once the page is idle, behind the children and the thumbnails.
        const load = () => this.$store.dispatch('loadParents').catch(error => console.error(error));
        if (typeof requestIdleCallback === 'function') {
          requestIdleCallback(load, { timeout: 2000 });
        }
        else {
          setTimeout(load, 300);
        }
      }
    }
  }
};
</script>

<style lang="scss" scoped>
.crumbs {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  font-size: 0.875rem;
  white-space: nowrap;
  overflow: hidden;

  a {
    color: var(--pb-ink-2);
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 2.5rem;
    max-width: 22rem;

    &:hover {
      color: var(--pb-ink);
      text-decoration: none;
    }
  }

  .sep {
    flex: none;
    width: 10px;
    height: 10px;
    color: var(--pb-ink-3);
  }

  .here {
    font-weight: 600;
    letter-spacing: -0.01em;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--pb-ink);
  }

  .collapsed-crumbs :deep(.btn) {
    padding: 0 4px;
    color: var(--pb-ink-2);
    box-shadow: none;
  }
}
</style>
