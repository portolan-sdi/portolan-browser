<template>
  <div class="header-title">
    <AuthImage v-if="logo" :src="logo.getAbsoluteUrl()" :alt="logo.title" :title="logo.title" class="logo" />
    <span role="banner" :title="shortTitle">{{ shortTitle }}</span>
  </div>
</template>

<script>
import { mapState, mapGetters } from "vuex";
import Utils from "../utils";
import { getDisplayTitle } from "../models/stac";
import { STAC } from "stac-js";
import { DESCRIPTION_LENGTH, socialMeta, summarize } from "../social";
import { applyMeta } from "../social/dom";
import AuthImage from "./AuthImage.vue";

export default {
  name: "HeaderTitle",
  components: {
    AuthImage
  },
  computed: {
    ...mapState(['catalogImage', 'catalogTitle', 'catalogTitleAfterImage', 'data', 'description', 'loading', 'page', 'socialImage', 'url', 'uiLanguage']),
    ...mapGetters(['description', 'isRoot', 'root', 'rootLink', 'title']),
    logo() {
      if (this.catalogImage) {
        const link = Utils.createLink(this.catalogImage, 'icon', this.catalogTitle || this.rootLink?.title);
        // A root-relative catalogImage (Portolan ships "/portolan-logo.svg")
        // resolves to nothing until the deployment's base path is prepended,
        // which matters on GitHub Pages where the site is not served from "/".
        // The URL must be origin-absolute: AuthImage resolves a path-only src
        // against the loaded catalog's URL, which 404s the logo on every
        // cross-origin catalog.
        if (!link.getAbsoluteUrl()) {
          const path = import.meta.env.BASE_URL + this.catalogImage.replace(/^\//, '');
          const url = new URL(path, window.location.origin).href;
          return { getAbsoluteUrl: () => url, title: this.catalogTitle || this.rootLink?.title };
        }
        return link;
      }
      else {
        return Utils.getIcon(this.root);
      }
    },
    fallbackTitle() {
      return this.$t('STAC Browser');
    },
    shortTitle() {
      if (this.catalogImage && this.catalogTitleAfterImage !== null) {
        return this.catalogTitleAfterImage;
      }
      return this.longTitle;
    },
    longTitle() {
      if(this.catalogTitle) {
        return this.catalogTitle;
      }
      else if (this.root) {
        return getDisplayTitle(this.root);
      }
      else if (this.url && this.loading) {
        // If the page is still loading, we don't show a title to not have a quick flash
        // of the default title before the actual title is loaded.
        return '';
      }
      else {
        // To change this default title, add "STAC Browser": "Your Title" to the custom.json locale file
        return this.fallbackTitle;
      }
    },
    // The link-preview tags (Open Graph, X). Crawlers that do not run JavaScript
    // see the ones that `build:social` bakes in, see docs/social-cards.md.
    socialMeta() {
      const stac = this.data instanceof STAC && !this.page ? this.data : null;
      // Not used, but the page URL changes with the route and the tags must follow.
      this.$route?.fullPath;
      const meta = socialMeta(stac ? stac.toJSON() : {}, {
        url: window.location.href,
        baseUrl: stac ? this.url : null,
        siteName: this.catalogTitle || this.longTitle,
        isRoot: this.isRoot,
        locale: this.uiLanguage,
        fallbackImage: this.fallbackImage
      });
      // Pages that are not a STAC object (search, favorites, ...) name themselves.
      meta.title = this.title || meta.title || this.longTitle || this.fallbackTitle;
      meta.description = this.pageDescription || meta.description;
      return meta;
    },
    pageDescription() {
      return this.description ? summarize(this.description, DESCRIPTION_LENGTH) : '';
    },
    fallbackImage() {
      const image = this.socialImage;
      if (typeof image !== 'string' || !image) {
        return null;
      }
      // Like the logo: a root-relative path needs the deployment's base path.
      return image.startsWith('/') ? import.meta.env.BASE_URL + image.replace(/^\//, '') : image;
    },
    documentTitle() {
      const titles = new Set();
      if (this.title) {
        titles.add(this.title);
      }
      if (this.longTitle) {
        titles.add(this.longTitle);
      }
      return Array.from(titles).join(' - ');
    }
  },
  watch: {
    documentTitle: {
      immediate: true,
      handler(documentTitle) {
        document.title = documentTitle || this.fallbackTitle;
      }
    },
    socialMeta: {
      immediate: true,
      handler(meta) {
        applyMeta(document, meta);
      }
    },
    uiLanguage: {
      immediate: true,
      handler(locale) {
        if (!locale) {
          return;
        }

        // Update the HTML lang tag
        document.documentElement.setAttribute("lang", locale);
      }
    },
  },
  methods: {
    updateUrl() {
      document.getElementById('og-url').setAttribute("content", window.location.href);
    }
  }
};
</script>
