<template>
  <header class="app-bar" :class="{ scrolled, flat, titled: barTitle.text && barTitle.collapsed }">
    <router-link
      v-if="backLink" :to="backLink" class="btn btn-icon back" :title="backTitle"
    >
      <BIconArrowLeft aria-hidden="true" /><span class="button-label">{{ $t('goBack.label') }}</span>
    </router-link>
    <component :is="markTag" v-bind="markProps" class="brand-mark" :class="{ 'with-title': showTitle }">
      <HeaderTitle ref="headerTitle" />
    </component>
    <Breadcrumb />
    <!-- The large title of the page, in small, once it scrolls away. The page
         heading is the accessible name, so screen readers skip this copy. -->
    <span v-if="barTitle.text" class="bar-title" :class="{ shown: barTitle.collapsed }" aria-hidden="true">{{ barTitle.text }}</span>
    <span class="grow" />
    <JumpTo v-if="showJump" />
    <StacSource
      v-if="showSource" v-model:sourceOpen="sourceOpen" :title="title || ''"
    />
    <LanguageChooser
      v-if="showLanguages" bar
      :data="data" :currentLocale="locale" :uiLanguage="uiLanguage" :locales="supportedLocales"
      @set-locale="setLocale"
    />
    <MoreMenu
      :colorMode="colorMode"
      @open-source="sourceOpen = true"
      @open-root-stats="rootStatsOpen = true"
      @browse="$emit('browse')"
      @log-in-out="$emit('log-in-out')"
      @toggle-color-mode="$emit('toggle-color-mode')"
    />
    <b-modal
      v-if="root" id="popover-root" v-model="rootStatsOpen" :title="serviceType"
      no-footer size="lg" teleport-to="#stac-browser"
    >
      <RootStats v-if="rootStatsOpen" />
    </b-modal>
  </header>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import { mapGetters, mapState } from 'vuex';
import { STAC } from 'stac-js';
import BIconArrowLeft from '~icons/bi/arrow-left';
import HeaderTitle from '../HeaderTitle.vue';
import Breadcrumb from './Breadcrumb.vue';
import JumpTo from './JumpTo.vue';
import MoreMenu from './MoreMenu.vue';
import { getDataLanguages } from '../../i18n';
import { barTitle } from '../../utils/barTitle';

export default {
  name: 'AppBar',
  components: {
    BIconArrowLeft,
    BModal: defineAsyncComponent(() => import('bootstrap-vue-next').then(m => m.BModal)),
    Breadcrumb,
    HeaderTitle,
    JumpTo,
    LanguageChooser: defineAsyncComponent(() => import('../LanguageChooser.vue')),
    MoreMenu,
    RootStats: defineAsyncComponent(() => import('../RootStats.vue')),
    StacSource: defineAsyncComponent(() => import('../StacSource.vue'))
  },
  props: {
    backLink: {
      type: String,
      default: null
    },
    backTitle: {
      type: String,
      default: null
    },
    colorMode: {
      type: String,
      default: null
    },
    scrolled: {
      type: Boolean,
      default: false
    }
  },
  emits: ['browse', 'log-in-out', 'toggle-color-mode'],
  data() {
    return {
      sourceOpen: false,
      rootStatsOpen: false,
      barTitle
    };
  },
  computed: {
    ...mapState(['allowSelectCatalog', 'data', 'locale', 'supportedLocales', 'uiLanguage']),
    ...mapGetters(['root', 'title', 'toBrowserPath', 'getConformanceClasses']),
    // The language button earns its bar spot only when the data itself is
    // translated; UI-only language switching stays in the more menu.
    showLanguages() {
      return this.hasEntity && getDataLanguages(this.data).length > 1;
    },
    isRegistry() {
      return this.$route.name === 'select';
    },
    isFavoritesPage() {
      return this.$route.name === 'favorites';
    },
    // The site name shows beside the mark only where no breadcrumb and no
    // large title follow.
    showTitle() {
      return !this.isRegistry && !this.hasEntity && !this.allowSelectCatalog;
    },
    // Over the large title of a page, the bar has no fill and no line.
    flat() {
      return Boolean(barTitle.text) && !barTitle.collapsed;
    },
    hasEntity() {
      return this.data instanceof STAC;
    },
    showSource() {
      return !this.isRegistry && !this.isFavoritesPage && this.hasEntity;
    },
    showJump() {
      return !this.isRegistry;
    },
    // The mark leads to the start: the registry when there is one, or the root.
    markTag() {
      return this.markTo ? 'router-link' : 'span';
    },
    markTo() {
      if (this.allowSelectCatalog && this.$router.hasRoute('select')) {
        return '/';
      }
      if (this.root) {
        return this.toBrowserPath(this.root.getAbsoluteUrl());
      }
      return null;
    },
    markProps() {
      return this.markTo ? { to: this.markTo, 'aria-label': this.$t('bar.home') } : {};
    },
    serviceType() {
      return this.getConformanceClasses().length > 0 ? this.$t('index.api') : this.$t('index.catalog');
    }
  },
  methods: {
    setLocale(locale) {
      this.$store.dispatch('switchLocale', { locale, userSelected: true });
    },
    updateUrl() {
      this.$refs.headerTitle?.updateUrl();
    }
  }
};
</script>

<style lang="scss">
#stac-browser > .app-bar {
  position: sticky;
  top: var(--sb-header-margin);
  z-index: 1030;
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  height: var(--pb-bar-height);
  margin: 0;
  padding: 0 14px 0 18px;
  // Frosted glass: the page shows through, blurred, as it scrolls under.
  background: color-mix(in srgb, var(--pb-surface) 76%, transparent);
  backdrop-filter: saturate(180%) blur(20px);
  -webkit-backdrop-filter: saturate(180%) blur(20px);
  border-bottom: 1px solid var(--pb-line);
  transition: background 0.2s var(--pb-ease), border-color 0.2s var(--pb-ease);

  // Over the large title at the top of a page, the bar is part of the page.
  &.flat {
    background: transparent;
    border-bottom-color: transparent;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }

  .bar-title {
    position: absolute;
    left: 50%;
    top: 50%;
    max-width: 40%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.875rem;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--pb-ink);
    pointer-events: none;
    opacity: 0;
    transform: translate(-50%, calc(-50% + 6px));
    transition: opacity 0.2s var(--pb-ease), transform 0.2s var(--pb-ease);

    &.shown {
      opacity: 1;
      transform: translate(-50%, -50%);
    }
  }

  .grow {
    flex: 1;
  }

  // While the centered bar title is up, the trail yields the middle of the
  // bar: a deep trail would otherwise run under the title and overprint it.
  &.titled .crumbs {
    max-width: 28%;
  }

  .brand-mark {
    flex: none;
    display: flex;
    align-items: center;
    color: var(--pb-ink);
    text-decoration: none;

    .header-title {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .logo {
      height: 20px;
      width: auto;
    }

    // The title text stays in the page for the document title and for
    // screen readers, and shows only where no breadcrumb follows.
    span[role="banner"] {
      font-size: 0.875rem;
      font-weight: 600;
      letter-spacing: -0.01em;
      white-space: nowrap;
    }

    &:not(.with-title) span[role="banner"] {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0 0 0 0);
      white-space: nowrap;
    }
  }

  // Icon buttons. The label stays for screen readers.
  .btn-icon,
  .icon-btn {
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-grid;
    place-items: center;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--pb-ink-2);
    transition: background 0.15s var(--pb-ease), color 0.15s var(--pb-ease);
    box-shadow: none;

    // Hover-capable pointers only: on touch the wash would stick after a tap.
    @media (hover: hover) {
      &:hover {
        background: var(--pb-fill);
        color: var(--pb-ink);
      }
    }

    svg {
      width: 16px;
      height: 16px;
    }
  }

  // The language button keeps a visible label: a translated catalog earns
  // the space.
  .lang-btn {
    width: auto;
    border-radius: 16px;
    padding: 0 10px;
  }

  .lang-btn-content {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.8rem;
    font-weight: 500;
    white-space: nowrap;

    .lang-current {
      max-width: 180px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
  }

  .button-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    margin: 0;
  }

  .dropdown > .btn-link {
    text-decoration: none;
  }
}
</style>
