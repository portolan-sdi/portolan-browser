<template>
  <div class="place-search">
    <!-- The control's own element is appended here rather than handed to
         `map.addControl`. MapLibre stacks a control into one of four corners,
         which would put a text box on top of the zoom buttons and the layer
         card; the map's furniture is this browser's own, and the search box
         belongs in it. -->
    <div ref="host" class="place-search-host" />
    <div v-if="area" class="place-search-card">
      <p class="place-search-name">{{ area.name }}</p>
      <!-- Prague, Oklahoma is not Prague, Czechia, and the gazetteer knows
           which one the reader picked. -->
      <p v-if="area.context" class="place-search-context">{{ area.context }}</p>
      <div class="place-search-actions">
        <button type="button" class="btn btn-sm btn-primary" @click="filter">
          {{ $t('query.search.filterToArea') }}
        </button>
        <button type="button" class="btn btn-sm btn-outline-secondary" @click="edit">
          {{ $t('query.chips.editShape') }}
        </button>
        <button
          type="button"
          class="place-search-dismiss"
          :title="$t('mapping.close')"
          :aria-label="$t('mapping.close')"
          @click="clear"
        >
          &times;
        </button>
      </div>
    </div>
    <p v-if="error" class="place-search-error" role="alert">{{ error }}</p>
  </div>
</template>

<script>
import { markRaw } from 'vue';
import { areaShape, loadAreaTools } from '../../utils/areaTools.js';
import QueryAreaOverlay, { PREVIEW_PAINT } from './QueryAreaOverlay.js';

/**
 * Where the place the reader picked is, in the gazetteer's own words: its
 * parent division and its country, as the index carries them.
 *
 * Nothing is derived and nothing is translated — `parentName` and
 * `countryName` are columns of the index, present on Overture and
 * geoBoundaries respectively and absent on an index without them, and
 * `country` is the ISO code every index has. A part that repeats the name is
 * dropped: a country result is "Czechia", not "Czechia, Czechia".
 *
 * Empty where the index carries no context, and the card then shows the name
 * alone, which is what it showed before.
 */
export function placeContext(result) {
  if (!result) {return '';}
  const name = typeof result.name === 'string' ? result.name : '';
  const parts = [result.parentName, result.countryName ?? result.country]
    .filter(part => typeof part === 'string' && part && part !== name);
  return [...new Set(parts)].join(', ');
}

/**
 * Search for a place by name, and offer what the browser can do with it.
 *
 * The index is a published parquet gazetteer read over ranged requests — no
 * API, no key, and only the rows a search matches are ever fetched. Nothing is
 * read from the index itself until the reader types: the control fetches the
 * manifest on the first search and nothing before it, which is what
 * tests/e2e/query-geometry.spec.js pins. See utils/areaTools.js for the index
 * URLs and the licence each one carries.
 *
 * The modules behind the control are a separate cost, and that one is not
 * deferred. `mounted` calls `loadAreaTools`, so a page that configures
 * `areaSearchIndexUrl` fetches `@cngeo/maplibre`, `@cngeo/geocoder-core` and the
 * parquet compressors whether or not anybody ever searches.
 *
 * TODO: build the control on the first focus instead, so those modules follow
 * the reader's intent as the index already does. That needs a placeholder input
 * to receive the focus, the text typed into it and the caret handed over to the
 * real combobox once it exists (including the `input` event the geocoder
 * searches on), the combobox's `aria-*` wiring unbroken across the swap, and the
 * two place-search specs in tests/e2e/query-geometry.spec.js — which type
 * straight into `.place-search input` — still passing.
 *
 * Choosing a place moves the camera to it, draws its boundary, and offers two
 * things: filter the table to that boundary, or take hold of its corners and
 * adjust it first. Neither happens on its own. A reader looking up "Lisbon" to
 * see where it is has not asked for the table to change under them, and a
 * boundary is a boundary — a reader who wants the rows two streets outside it
 * should be able to say so before anything is filtered.
 *
 * The boundary is drawn because the choice is theirs to make: a card offering
 * to filter to "Prague" over a map showing Oklahoma is a choice made blind, and
 * the gazetteer holds a dozen places of most names. The outline is grey and
 * thin where a committed area is blue (see PREVIEW_PAINT), because nothing has
 * been filtered yet, and it lives exactly as long as the card does — the two
 * are one answer to one question. The moment the reader acts on it the chip
 * owns the shape and draws its own outline, so this one comes off.
 *
 * The search box, the area layer and the editing handles all draw on the same
 * map, so the control is built in `mounted` and taken down in `beforeUnmount`,
 * and it is kept out of Vue's reactivity: it holds a MapLibre map, DOM nodes
 * and document listeners, and a proxy around those is both pointless and a way
 * to have the renderer walk a live map on every keystroke.
 */
export default {
  name: 'PlaceSearch',
  props: {
    // The MapLibre map, or null before the page has built one.
    map: {
      type: Object,
      default: null
    },
    // The gazetteer index, as `areaSearchIndexUrl` configures it. Null takes
    // the search box away without touching anything else on the map.
    indexUrl: {
      type: String,
      default: null
    },
  },
  emits: ['filter-area', 'edit-area'],
  data() {
    return {
      // The place the reader chose, as `{ name, context, shape }`, or null.
      area: null,
      error: null,
    };
  },
  watch: {
    // A style change rebuilds the map. The control holds the old one.
    map() {
      this.teardown();
      this.area = null;
      this.mount();
    },
  },
  mounted() {
    // Escape is the way out of a card, wherever the reader's focus happens to
    // be: they have just typed in the combobox, and the control hands Escape
    // back once its own list is closed.
    this._onKeyDown = (e) => {
      if (e.key !== 'Escape' || !this.area) {return;}
      this.clear();
    };
    document.addEventListener('keydown', this._onKeyDown);
    this.mount();
  },
  beforeUnmount() {
    document.removeEventListener('keydown', this._onKeyDown);
    this._onKeyDown = null;
    this.teardown();
  },
  methods: {
    async mount() {
      if (!this.map || !this.indexUrl || this._control) {return;}
      const generation = this.map;
      let tools;
      try {
        tools = await loadAreaTools();
      } catch (e) {
        console.warn('Failed to load the place search', e);
        this.error = this.$t('query.search.unavailable');
        return;
      }
      if (this.map !== generation || !this.$refs.host) {return;}
      try {
        this._build(tools, generation);
      } catch (e) {
        console.warn('Failed to build the place search', e);
        this.error = this.$t('query.search.unavailable');
      }
    },

    _build(tools, map) {
      const geocoder = markRaw(new tools.Geocoder({
        indexUrl: this.indexUrl,
        // Both resolutions: the simplified outline comes back at once, and the
        // full boundary follows in the background. Without `upgradeDisplay`
        // the full one never reaches the control, and the reader would filter
        // on an outline drawn deliberately wide of the boundary they picked.
        geometry: { resolution: 'both', upgradeDisplay: true },
      }));
      const control = markRaw(new tools.GeocoderControl({
        geocoder,
        placeholder: this.$t('query.search.placeholder'),
        // The browser owns the one outline and the one camera move for every
        // area a reader can pick, drawn or searched. The control must not add
        // a second layer of its own, nor fit the camera twice.
        outline: false,
        fitBounds: false,
      }));
      this._geocoder = geocoder;
      this._control = control;
      this._map = map;
      this.$refs.host.appendChild(control.onAdd(map));
      // The result beside the area is the gazetteer row the reader picked, and
      // it carries the admin context the Area does not. The upgrade event has
      // no result of its own, which costs nothing: it is the same place.
      control.on('select', ({ area, result }) => this.onSelect(area, { result }));
      // The full boundary arrived after the outline. It is the same place, so
      // the card stays as it is and only the shape behind it changes.
      control.on('upgrade', ({ area }) => this.onSelect(area, { upgrade: true }));
      control.on('error', (err) => {
        this.error = err?.message
          ? this.$t('query.search.failed', { message: err.message })
          : this.$t('query.search.unavailable');
      });
      this._fitAreaBounds = tools.fitAreaBounds;
    },

    /**
     * The reader chose a place. The camera goes to it; nothing else does
     * anything until they say so.
     *
     * `upgrade` marks the second call for the same place, when the full boundary
     * has followed the outline. It replaces the shape behind the card and leaves
     * the camera where the reader put it — and it does nothing at all once the
     * card has been dismissed or acted on. The full boundary can arrive a second
     * or two after the outline, well after a reader has pressed "Filter table to
     * this area" or "Edit shape", and a card put back then would offer a choice
     * they have already made.
     */
    onSelect(area, { upgrade = false, result = null } = {}) {
      if (upgrade && this._committed) {return;}
      const shape = areaShape(area);
      if (!shape) {return;}
      // A fresh choice is open again, whatever became of the last one.
      if (!upgrade) {this._committed = false;}
      this.error = null;
      this.area = {
        name: area?.name ?? '',
        // An upgrade is the same place: the context it was given stands.
        context: upgrade ? this.area?.context ?? '' : placeContext(result),
        shape,
      };
      // The outline the two buttons would act on, drawn where the reader can
      // check it against the map before they press either.
      this._showPreview(shape);
      if (upgrade || !this._map) {return;}
      // The Area carries its boxes antimeridian-safe, which `fitAreaBounds`
      // reads: a country either side of the line fits to the half the reader is
      // nearer, rather than to a box that spans the planet.
      try {
        this._fitAreaBounds?.(this._map, area?.bboxes ?? (area?.bbox ? [area.bbox] : []));
      } catch (e) {
        console.warn('Failed to move the map to the place', e);
      }
    },

    filter() {
      const { shape } = this.area ?? {};
      if (shape) {this.$emit('filter-area', shape);}
      this.clear();
    },

    edit() {
      const { shape } = this.area ?? {};
      if (shape) {this.$emit('edit-area', shape);}
      this.clear();
    },

    // The card goes; the search box and whatever the reader typed stay. The
    // choice it held is finished with, by filtering, by editing or by the
    // dismiss cross, so a boundary still on its way for that place changes
    // nothing and does not put the card back.
    clear() {
      this.area = null;
      this._committed = true;
      this._hidePreview();
    },

    /**
     * Draw the boundary of the place the card stands for.
     *
     * One overlay, reused: a second choice replaces the shape in it rather than
     * putting a second outline on the map. The shape is passed as a geometry
     * and not as a ring, because a boundary has islands and holes — see
     * `setRing` in QueryAreaOverlay.
     */
    _showPreview(shape) {
      if (!this._map) {return;}
      try {
        this._preview ??= markRaw(new QueryAreaOverlay(this._map, {
          sourceId: 'place-search-preview',
          paint: PREVIEW_PAINT,
        }));
        this._preview.setRing(null, 'area', shape);
      } catch (e) {
        console.warn('Failed to draw the boundary of the place', e);
      }
    },

    // The card is finished with, by either button or by the reader dismissing
    // it. Whatever happens next owns the shape: the chip draws its own outline,
    // and the editor its own handles. Two outlines over one area read as two.
    _hidePreview() {
      try {
        this._preview?.setRing(null);
      } catch (e) {
        console.warn('Failed to take the boundary off the map', e);
      }
    },

    /**
     * Draw the outline again after a style change took its source with it.
     *
     * `map.setStyle` keeps the map and drops every source and layer the new
     * style does not carry. The card is still open over a map with nothing on
     * it to show for it, so MapView calls this where it restores the outlines
     * of the chips (see `onBasemapChanged`).
     */
    // The rows of a query are layers the map gains after the outline, so they
    // draw over it. A reader checking a boundary against the marks inside it
    // needs to be able to see the boundary.
    raisePreview() {
      this._preview?.raise();
    },

    restorePreview() {
      if (!this.area) {return;}
      try {
        this._preview?.restore();
      } catch (e) {
        console.warn('Failed to draw the boundary of the place again', e);
      }
    },

    teardown() {
      // The map this drew on is going away, and so is its source.
      try {
        this._preview?.destroy();
      } catch (e) {
        console.warn('Failed to take the boundary off the map', e);
      }
      this._preview = null;
      const control = this._control;
      this._control = null;
      this._geocoder = null;
      this._map = null;
      this._fitAreaBounds = null;
      // Nothing is on its way any more, and the next control starts over.
      this._committed = false;
      if (!control) {return;}
      try {
        control.onRemove();
      } catch (e) {
        console.warn('Failed to take the place search off the map', e);
      }
      // The control's element was appended here, so it goes from here.
      const host = this.$refs.host;
      while (host?.firstChild) {host.removeChild(host.firstChild);}
    },
  }
};
</script>

<style lang="scss">
@import "../../theme/variables.scss";

.place-search {
  position: absolute;
  z-index: 3;
  top: 0.5rem;
  left: 0.5rem;
  max-width: min(20rem, calc(100% - 1rem));
}

.place-search-host .cng-geocoder {
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.2);
}

.place-search-card {
  margin-top: 0.375rem;
  padding: 0.5rem;
  font-size: 0.8125rem;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.15);
  border-radius: $border-radius;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
}

.place-search-name {
  margin: 0 0 0.375rem;
  overflow: hidden;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.place-search-context {
  margin: -0.25rem 0 0.375rem;
  overflow: hidden;
  color: $secondary;
  font-size: 0.75rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.place-search-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
  align-items: center;
}

.place-search-dismiss {
  margin-left: auto;
  padding: 0 0.25rem;
  color: $secondary;
  background: none;
  border: 0;
}

.place-search-error {
  margin: 0.375rem 0 0;
  padding: 0.375rem 0.5rem;
  color: $danger;
  font-size: 0.75rem;
  background: #fff;
  border-radius: $border-radius;
}
</style>
