<template>
  <aside class="catalog-rail" :class="{collapsed}" :aria-label="$t('catalog.details.label')">
    <button
      type="button" class="rail-toggle" :aria-expanded="collapsed ? 'false' : 'true'"
      :title="toggleTitle" @click="toggle"
    >
      <span class="rail-toggle-label">{{ $t('catalog.details.label') }}</span>
      <BIconChevronRight class="rail-toggle-icon" aria-hidden="true" />
    </button>
    <slot />
  </aside>
</template>

<script>
import { defineComponent } from 'vue';
import BIconChevronRight from '~icons/bi/chevron-right';
import BrowserStorage from '../browser-store.js';

const STORAGE_KEY = 'catalogRailCollapsed';

// The side rail of a catalog page. It holds the links and the metadata.
// The layout rules for the page are in the style block below, because the
// rail and the columns next to it depend on each other.
export default defineComponent({
  name: 'CatalogRail',
  components: {
    BIconChevronRight
  },
  data() {
    return {
      // The user's choice applies to all catalogs, so the store key has no catalog ID.
      collapsed: new BrowserStorage().get(STORAGE_KEY) === true
    };
  },
  computed: {
    toggleTitle() {
      return this.$t(this.collapsed ? 'catalog.details.show' : 'catalog.details.hide');
    }
  },
  methods: {
    toggle() {
      this.collapsed = !this.collapsed;
      const storage = new BrowserStorage();
      if (this.collapsed) {
        storage.set(STORAGE_KEY, true);
      }
      else {
        storage.remove(STORAGE_KEY);
      }
    }
  }
});
</script>

<style lang="scss">
@import 'bootstrap/scss/mixins';
@import '../theme/variables.scss';

@mixin rail-heading {
  margin: 0 0 0.5rem;
  font-size: 0.78rem;
  font-weight: 600;
  line-height: 1.4;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  color: var(--bs-secondary-color);
}

#stac-browser .cc.catalog {
  $gutter: calc(var(--bs-gutter-x) * 0.5);
  $toggle-size: 26px;

  // The title of the page is directly above the description, so the
  // heading stays for screen readers only.
  .intro > h2 {
    @include visually-hidden;
  }

  // The main column is very wide on a large monitor. Limit the line length.
  .intro .styled-description {
    max-width: 120ch;
  }

  > .row {
    > .meta {
      display: block;
      min-width: 0;
      margin-bottom: 0;
    }

    > .catalog-rail.collapsed > :not(.rail-toggle),
    > .catalog-rail:not(:has(> section)) {
      display: none;
    }
  }

  .rail-toggle {
    color: var(--bs-secondary-color);
    background: var(--bs-body-bg);
    border: 1px solid var(--bs-border-color);
    cursor: pointer;

    &:hover,
    &:focus-visible {
      color: var(--bs-primary);
      border-color: var(--bs-primary);
    }

    .rail-toggle-icon {
      flex: none;
      width: 12px;
      height: 12px;
    }
  }

  // Two columns. The rail is on the right.
  @include media-breakpoint-up(xl) {
    > .row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
      // The rail spans all rows. The last row is flexible and has no content,
      // so a rail that is taller than the main column adds space below the
      // main column, not between its sections.
      grid-template-rows: auto auto 1fr;

      > .meta {
        grid-column: 1 / span 2;
        grid-row: 1;
      }

      > .catalogs-container,
      > .items-container {
        grid-column: 1 / span 2;
        grid-row: 2;
        min-width: 0;
      }

      // A catalog with child catalogs and items shows them side by side.
      &:has(> .items-container) > .catalogs-container {
        grid-column: 1;
      }
      &:has(> .catalogs-container) > .items-container {
        grid-column: 2;
      }

      > .catalog-rail {
        position: relative;
        grid-column: 3;
        grid-row: 1 / span 3;
        width: clamp(272px, 25vw, 392px);
        margin-left: clamp(8px, 1.5vw, 20px);
        padding: 0 $gutter 0 clamp(20px, 2vw, 28px);
        border-left: 1px solid var(--bs-border-color);

        &.collapsed {
          width: calc(#{$toggle-size} + #{$gutter});
          margin-left: 0;
          padding-left: 0;
          border-left: 0;
        }
      }
    }

    // A round handle on the line between the columns.
    .rail-toggle {
      position: absolute;
      top: 0;
      left: $toggle-size * -0.5;
      z-index: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      width: $toggle-size;
      height: $toggle-size;
      padding: 0;
      border-radius: 50%;
    }

    .catalog-rail:not(.collapsed) .rail-toggle-label {
      @include visually-hidden;
    }

    // The collapsed rail is a vertical tab, so the label says what it opens.
    // The tab is in the flow, so the rail is as tall as the tab on a short page.
    .catalog-rail.collapsed .rail-toggle {
      position: static;
      // The inline direction is vertical here. Reverse it to put the icon at the top.
      flex-direction: row-reverse;
      gap: 0.5rem;
      height: auto;
      padding: 0.6rem 0;
      border-radius: $toggle-size * 0.5;
      writing-mode: vertical-rl;

      .rail-toggle-label {
        @include rail-heading;
        margin: 0;
        font-size: 0.7rem;
        white-space: nowrap;
        color: inherit;
      }

      .rail-toggle-icon {
        transform: rotate(180deg);
      }
    }

    .catalog-rail {
      // Keep the first heading clear of the handle.
      > section:first-of-type {
        padding-top: 3px;
      }

      > section > h2 {
        @include rail-heading;
      }

      // A provider name has room for more than one line, but not for one long line.
      .providers .mimic-accordion .title,
      .providers .accordion-button .title {
        white-space: normal;
      }

      .metadata {
        font-size: 0.9rem;

        .card-columns {
          column-count: 1;
        }

        .card {
          margin-top: 0;
          margin-bottom: 1rem;
        }

        .card-title {
          font-size: 0.95rem;
        }

        // The rail is narrow. Put the label above the value.
        .metadata-rows .row > * {
          flex: 0 0 100%;
          width: 100%;
          max-width: 100%;
          padding-inline: 0;
        }

        .metadata-rows .label {
          font-size: 0.8rem;
          color: var(--bs-secondary-color);
        }
      }
    }
  }

  // One column. The links are above the child catalogs and the metadata is
  // below them. The rail has no box of its own, so each part gets an order.
  // The rail is before the child catalogs in the document, so the keyboard
  // goes to the toggle and the links before the cards.
  @include media-breakpoint-down(xl) {
    > .row {
      > .meta {
        order: 1;
      }

      > .catalog-rail {
        display: contents;

        > * {
          order: 4;
          min-width: 100%;
          padding-inline: $gutter;
        }

        > .rail-toggle,
        > .resource-links {
          order: 1;
        }
      }

      // Without links, the toggle goes directly above the sections that it hides.
      > .catalog-rail:not(:has(> .resource-links)) > .rail-toggle {
        order: 4;
      }

      > .items-container {
        order: 2;
        min-width: 100%;
      }

      > .catalogs-container {
        order: 3;
        min-width: 100%;
      }
    }

    // A full-width row that also is the heading of the links.
    .rail-toggle {
      display: flex;
      align-items: center;
      justify-content: space-between;
      min-width: calc(100% - var(--bs-gutter-x)) !important;
      margin: 0 $gutter 0.75rem;
      padding: 0.6rem 0.25rem !important;
      border-width: 1px 0;

      .rail-toggle-label {
        @include rail-heading;
        margin: 0;
        color: inherit;
      }

      .rail-toggle-icon {
        transform: rotate(-90deg);
      }
    }

    .catalog-rail.collapsed .rail-toggle {
      margin-bottom: var(--sb-block-gap);

      .rail-toggle-icon {
        transform: rotate(90deg);
      }
    }

    .catalog-rail > .resource-links > h2 {
      @include visually-hidden;
    }
  }

  // Tablet width has room for two columns of links.
  @include media-breakpoint-between(md, xl) {
    .catalog-rail > .resource-links ul {
      columns: 2;
      column-gap: 2rem;
    }
  }
}
</style>
