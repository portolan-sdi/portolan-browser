<template>
  <b-dropdown
    ref="dropdown" class="more-menu" variant="link" no-caret
    placement="bottom-end"
    auto-close="outside" toggle-class="icon-btn" menu-class="more-menu-list"
    :aria-label="$t('bar.more')" :title="$t('bar.more')"
  >
    <template #button-content>
      <BIconThreeDots aria-hidden="true" />
    </template>

    <template v-if="hasStac">
      <b-dropdown-item-button role="menuitem" class="menu-source" @click="hide(); $emit('open-source')">
        <span>{{ $t('bar.menu.source') }}</span>
      </b-dropdown-item-button>
      <b-dropdown-item-button v-if="root" role="menuitem" class="menu-about-catalog" @click="hide(); $emit('open-root-stats')">
        <span>{{ $t('bar.menu.aboutService', { type: serviceType }) }}</span>
      </b-dropdown-item-button>
    </template>
    <!-- The tree is also there on pages that are not a STAC entity, such as Search. -->
    <b-dropdown-item-button v-if="!isServerSelector" role="menuitem" class="menu-browse" @click="hide(); $emit('browse')">
      <span>{{ $t('browse') }}</span>
    </b-dropdown-item-button>
    <b-dropdown-item v-if="canSearch && searchBrowserLink" :to="searchBrowserLink" @click="hide">
      <span>{{ $t('search.title') }}</span>
    </b-dropdown-item>
    <b-dropdown-item v-if="showFavorites" to="/favorites" @click="hide">
      <span>{{ $t('favorites.title') }}</span>
    </b-dropdown-item>

    <template v-if="locales.length > 1">
      <b-dropdown-divider />
      <b-dropdown-item-button
        role="menuitem" class="menu-language" :aria-expanded="languagesOpen ? 'true' : 'false'"
        @click="languagesOpen = !languagesOpen"
      >
        <span>{{ $t('bar.menu.language') }}</span>
        <span class="quiet">{{ currentLanguage }}</span>
      </b-dropdown-item-button>
      <LanguageChooser
        v-if="languagesOpen" inline
        :data="data" :currentLocale="locale" :uiLanguage="uiLanguage" :locales="locales"
        @set-locale="setLocale"
      />
    </template>

    <template v-if="canAuthenticate || showColorMode">
      <b-dropdown-divider />
      <b-dropdown-item-button v-if="canAuthenticate" role="menuitem" class="menu-auth" :title="authTitle" @click="hide(); $emit('log-in-out')">
        <span>{{ authLabel }}</span>
      </b-dropdown-item-button>
      <b-dropdown-item-button v-if="showColorMode" role="menuitem" @click="hide(); $emit('toggle-color-mode')">
        <span>{{ colorMode === 'light' ? $t('switchToDarkMode') : $t('switchToLightMode') }}</span>
      </b-dropdown-item-button>
    </template>

    <b-dropdown-divider />
    <li class="about" role="none">
      <WidgetHook id="footer-start" />
      <ul v-if="Array.isArray(footerLinks) && footerLinks.length > 0" class="footer-links">
        <li v-for="link in footerLinks" :key="link.url">
          <a :href="link.url" target="_blank" rel="noopener noreferrer">{{ $te(`footerLinks.${link.label}`) ? $t(`footerLinks.${link.label}`) : link.label }}</a>
        </li>
      </ul>
      <i18n-t tag="small" keypath="poweredBy" class="poweredby" scope="global">
        <template #link>
          <a href="https://github.com/portolan-sdi/portolan-browser" target="_blank" rel="noopener noreferrer">Portolan Browser</a> {{ browserVersion }},
          {{ $t('builtOn', 'built on') }}
          <a href="https://github.com/radiantearth/stac-browser" target="_blank" rel="noopener noreferrer">STAC Browser</a>
        </template>
      </i18n-t>
    </li>
  </b-dropdown>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import { mapGetters, mapState } from 'vuex';
import { BDropdown, BDropdownDivider, BDropdownItem, BDropdownItemButton } from 'bootstrap-vue-next';
import { STAC } from 'stac-js';
import BIconThreeDots from '~icons/bi/three-dots';

export default {
  name: 'MoreMenu',
  components: {
    BDropdown,
    BDropdownDivider,
    BDropdownItem,
    BDropdownItemButton,
    BIconThreeDots,
    LanguageChooser: defineAsyncComponent(() => import('../LanguageChooser.vue'))
  },
  props: {
    colorMode: {
      type: String,
      default: null
    }
  },
  emits: ['open-source', 'open-root-stats', 'browse', 'log-in-out', 'toggle-color-mode'],
  data() {
    return {
      languagesOpen: false
    };
  },
  computed: {
    ...mapState(['data', 'locale', 'supportedLocales', 'showFavorites', 'footerLinks', 'enforcedColorMode', 'uiLanguage']),
    ...mapGetters(['canSearch', 'root', 'searchBrowserLink', 'getConformanceClasses']),
    ...mapGetters('auth', { authMethod: 'method' }),
    ...mapGetters('auth', ['canAuthenticate', 'isLoggedIn']),
    locales() {
      return Array.isArray(this.supportedLocales) ? this.supportedLocales : [];
    },
    hasStac() {
      return this.data instanceof STAC;
    },
    isServerSelector() {
      return this.$route.name === 'select';
    },
    showColorMode() {
      return !this.enforcedColorMode || this.enforcedColorMode === 'auto';
    },
    serviceType() {
      return this.getConformanceClasses().length > 0 ? this.$t('index.api') : this.$t('index.catalog');
    },
    authTitle() {
      return this.authMethod.getButtonTitle();
    },
    authLabel() {
      return this.isLoggedIn ? this.authMethod.getLogoutLabel() : this.authMethod.getLoginLabel();
    },
    currentLanguage() {
      const key = `languages.${this.locale}.native`;
      return this.$te(key) ? this.$t(key) : this.locale;
    },
    browserVersion() {
      return typeof STAC_BROWSER_VERSION !== 'undefined' ? STAC_BROWSER_VERSION : '';
    }
  },
  methods: {
    hide() {
      this.languagesOpen = false;
      this.$refs.dropdown?.hide?.();
    },
    setLocale(locale) {
      this.hide();
      this.$store.dispatch('switchLocale', { locale, userSelected: true });
    }
  }
};
</script>

<style lang="scss">
#stac-browser .more-menu-list {
  width: 268px;

  .dropdown-item {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    color: var(--pb-ink);
  }

  .quiet {
    color: var(--pb-ink-3);
  }

  .lang-item .dropdown-item {
    padding-left: 22px;
  }

  .about {
    padding: 7px 10px;
    font-size: 0.75rem;
    color: var(--pb-ink-3);

    .footer-links {
      display: flex;
      flex-wrap: wrap;
      gap: 2px 12px;
      list-style: none;
      padding: 0;
      margin: 0 0 6px;
    }

    .poweredby {
      display: block;
      font-size: 0.75rem;
    }
  }
}
</style>
