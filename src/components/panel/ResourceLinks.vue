<template>
  <div v-if="entries.length > 0" class="links resource-links">
    <a
      v-for="entry in entries" :key="entry.key" :href="entry.href" :class="`link-${entry.key}`"
      :title="entry.label" :download="entry.download || null" target="_blank" rel="noopener noreferrer"
    >
      <component :is="icons[entry.key]" aria-hidden="true" />
      <span class="visually-hidden">{{ entry.label }}</span>
    </a>
  </div>
</template>

<script>
import { markRaw } from 'vue';
import { toAbsolute } from 'stac-js/src/http.js';
import { pickResourceLinks } from '../../utils/resourceLinks';
import BIconDownload from '~icons/bi/download';
import BIconExclamationCircle from '~icons/bi/exclamation-circle';
import BIconFileEarmarkText from '~icons/bi/file-earmark-text';
import BIconGit from '~icons/bi/git';
import BIconRobot from '~icons/bi/robot';

// The icon of each kind of link. The same icons mark these relation types on main.
export const LINK_ICONS = {
  download: BIconDownload,
  readme: BIconFileEarmarkText,
  agents: BIconRobot,
  vcs: BIconGit,
  issues: BIconExclamationCircle
};

// A row of icon buttons: an optional download first, then README, Agent guide,
// Repository and Issues. The name of each link is its tooltip and its
// accessible label.
export default {
  name: 'ResourceLinks',
  props: {
    stac: { type: Object, default: null },
    // An asset to offer as the download link.
    download: { type: Object, default: null },
    kinds: { type: Array, default: () => ['readme', 'agents', 'vcs', 'issues'] }
  },
  data() {
    return {
      icons: markRaw(LINK_ICONS)
    };
  },
  computed: {
    entries() {
      const entries = [];
      if (this.download) {
        const href = this.download.getAbsoluteUrl?.() || this.download.href;
        if (href) {
          entries.push({ key: 'download', label: this.$t('panel.links.download'), href, download: true });
        }
      }
      const links = this.stac?.links || [];
      for (const { kind, link } of pickResourceLinks(links)) {
        if (!this.kinds.includes(kind)) {
          continue;
        }
        const base = this.stac.getAbsoluteUrl?.();
        const href = base ? toAbsolute(link.href, base) : link.href;
        entries.push({ key: kind, label: this.$t(`panel.links.${kind}`), href });
      }
      return entries;
    }
  }
};
</script>

<style lang="scss" scoped>
.links {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;

  a {
    // Holds the hidden label, which is positioned.
    position: relative;
    display: inline-grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border: 1px solid var(--pb-line-2);
    border-radius: 8px;
    background: var(--pb-raised);
    color: var(--pb-ink-2);
    transition: background 0.15s var(--pb-ease), color 0.15s var(--pb-ease);

    &:hover {
      background: var(--pb-fill);
      color: var(--pb-accent);
    }

    svg {
      width: 15px;
      height: 15px;
    }
  }
}
</style>
