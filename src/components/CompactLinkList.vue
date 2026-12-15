<template>
  <section class="resource-links mb-4">
    <h2 v-if="title">{{ title }}</h2>
    <template v-for="group in compactGroups" :key="group.rel">
      <h3 v-if="group.label">{{ group.label }}</h3>
      <ul>
        <LinkListEntry v-for="(link, key) in group.links" :key="key" :link="link" :fallbackTitle="() => fallbackTitle(link)">
          <template #icon>
            <span class="rel-icon" :title="relLabel(link)">
              <component :is="iconFor(link)" aria-hidden="true" />
              <span v-if="relLabel(link)" class="visually-hidden">{{ relLabel(link) }}:</span>
            </span>
          </template>
        </LinkListEntry>
      </ul>
    </template>
  </section>
</template>

<script>
import LinkList from './LinkList.vue';
import LinkListEntry from './LinkListEntry.vue';
import Utils from '../utils';
import BIconAward from '~icons/bi/award';
import BIconBook from '~icons/bi/book';
import BIconBoxArrowInRight from '~icons/bi/box-arrow-in-right';
import BIconBoxArrowUpRight from '~icons/bi/box-arrow-up-right';
import BIconExclamationCircle from '~icons/bi/exclamation-circle';
import BIconFileEarmarkCode from '~icons/bi/file-earmark-code';
import BIconFileEarmarkText from '~icons/bi/file-earmark-text';
import BIconGit from '~icons/bi/git';
import BIconInfoCircle from '~icons/bi/info-circle';
import BIconLink45deg from '~icons/bi/link-45deg';
import BIconQuestionCircle from '~icons/bi/question-circle';
import BIconQuote from '~icons/bi/quote';
import BIconRobot from '~icons/bi/robot';

// The relation type that gets a group of its own.
const RELATED = 'related';

// The icon for each relation type. The sequence of the keys is also the
// sequence of the links in the list. Other relation types come last.
const REL_ICONS = {
  describedby: BIconFileEarmarkText,
  agents: BIconRobot,
  about: BIconInfoCircle,
  help: BIconQuestionCircle,
  'service-doc': BIconBook,
  'service-desc': BIconFileEarmarkCode,
  license: BIconAward,
  'cite-as': BIconQuote,
  vcs: BIconGit,
  issues: BIconExclamationCircle,
  via: BIconBoxArrowInRight,
  alternate: BIconBoxArrowUpRight
};
const REL_ORDER = Object.keys(REL_ICONS);

function normalizeRel(link) {
  return typeof link.rel === 'string' ? link.rel.toLowerCase() : '';
}

function relRank(link) {
  const index = REL_ORDER.indexOf(normalizeRel(link));
  return index === -1 ? REL_ORDER.length : index;
}

// A link list for a narrow column: one line for each link, with an icon
// for the relation type in place of a heading for each relation type.
export default {
  name: 'CompactLinkList',
  components: {
    LinkListEntry
  },
  extends: LinkList,
  computed: {
    compactGroups() {
      const related = this.links.filter(link => normalizeRel(link) === RELATED);
      // Array.prototype.sort is stable, so links of one relation type keep their sequence.
      const resources = this.links
        .filter(link => normalizeRel(link) !== RELATED)
        .sort((a, b) => relRank(a) - relRank(b));
      const groups = [];
      if (resources.length > 0) {
        groups.push({ rel: '', label: null, links: resources });
      }
      if (related.length > 0) {
        groups.push({ rel: RELATED, label: this.formatRel(RELATED), links: related });
      }
      return groups;
    }
  },
  methods: {
    iconFor(link) {
      return REL_ICONS[normalizeRel(link)] || BIconLink45deg;
    },
    // The name of the relation type. A link with no relation type has no name.
    relLabel(link) {
      const rel = normalizeRel(link);
      return rel ? this.formatRel(rel) : '';
    },
    fallbackTitle(link) {
      const title = Utils.titleForHref(link.href);
      const label = this.relLabel(link);
      if (!label || normalizeRel(link) === RELATED) {
        return title;
      }
      return `${label}: ${title}`;
    }
  }
};
</script>

<style lang="scss">
#stac-browser .resource-links {
  h3 {
    margin: 1.25rem 0 0.5rem;
    font-size: 0.78rem;
    font-weight: 600;
    line-height: 1.4;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: var(--bs-secondary-color);
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .link {
    display: flex;
    align-items: flex-start;
    gap: 0.6rem;
    padding: 0.2rem 0;
    line-height: 1.4;
    break-inside: avoid;
  }

  // A long title with no spaces must wrap, or the page gets a horizontal scrollbar.
  .stac-link {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .rel-icon {
    flex: none;
    display: inline-flex;
    margin-top: 0.2em;
    color: var(--bs-secondary-color);

    svg {
      width: 1em;
      height: 1em;
    }
  }
}
</style>
