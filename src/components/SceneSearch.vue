<template>
  <div class="scene-search">
    <p class="scene-search-help">{{ $t('sceneSearch.help') }}</p>
    <form class="scene-search-form" @submit.prevent="runSearch">
      <div class="scene-search-fields">
        <label class="scene-field">
          <span>{{ $t('sceneSearch.from') }}</span>
          <input v-model="start" type="date" class="form-control form-control-sm" :disabled="busy">
        </label>
        <label class="scene-field">
          <span>{{ $t('sceneSearch.to') }}</span>
          <input v-model="end" type="date" class="form-control form-control-sm" :disabled="busy">
        </label>
        <label v-for="filter in filters" :key="filter.column" class="scene-field">
          <span>{{ filterLabel(filter) }}</span>
          <select
            v-if="filter.kind === 'enum'" v-model="filterValues[filter.column]"
            class="form-select form-select-sm" :disabled="busy"
          >
            <option value="">{{ $t('sceneSearch.any') }}</option>
            <option v-for="value in filter.values || []" :key="value" :value="value">{{ value }}</option>
          </select>
          <input
            v-else v-model="filterValues[filter.column]" type="number"
            class="form-control form-control-sm" :disabled="busy"
            :placeholder="$t('sceneSearch.anyValue')"
          >
        </label>
        <label class="scene-field">
          <span>{{ $t('sceneSearch.order') }}</span>
          <select v-model="order" class="form-select form-select-sm" :disabled="busy">
            <option value="desc">{{ $t('sceneSearch.newestFirst') }}</option>
            <option value="asc">{{ $t('sceneSearch.oldestFirst') }}</option>
          </select>
        </label>
      </div>
      <div class="scene-search-actions">
        <b-form-checkbox v-model="viewOnly" :disabled="busy">{{ $t('sceneSearch.thisView') }}</b-form-checkbox>
        <button v-if="busy" type="button" class="btn btn-sm btn-outline-secondary" @click="stopSearch">
          {{ $t('sceneSearch.stop') }}
        </button>
        <button v-else type="submit" class="btn btn-sm btn-primary scene-search-run" :disabled="!ready">
          {{ $t('sceneSearch.search') }}
        </button>
        <button
          v-if="canAddLayers && scenes.length > 0"
          type="button" class="btn btn-sm btn-outline-primary scene-add-all"
          :disabled="busy || addingAll !== null" @click="addAll"
        >
          <template v-if="addingAll">{{ $t('sceneSearch.addingAll', addingAll) }}</template>
          <template v-else-if="scenes.length > addAllMax">{{ $t('sceneSearch.addTop', { count: addAllMax }) }}</template>
          <template v-else>{{ $t('sceneSearch.addAll', { count: scenes.length }) }}</template>
        </button>
        <button
          v-if="addingAll !== null" type="button" class="btn btn-sm btn-outline-secondary"
          @click="cancelAddAll"
        >
          {{ $t('sceneSearch.stop') }}
        </button>
      </div>
    </form>

    <p class="scene-search-status" role="status" aria-live="polite">{{ statusLine }}</p>
    <p v-if="progressLine" class="scene-search-progress">{{ progressLine }}</p>
    <div v-if="failure" class="alert alert-warning scene-search-error" role="alert">
      <p class="mb-1">{{ failure }}</p>
      <button type="button" class="btn btn-sm btn-outline-primary" @click="retry">{{ $t('parquet.retry') }}</button>
    </div>
    <p v-else-if="!canAddLayers && scenes.length > 0" class="scene-search-note">{{ $t('sceneSearch.mosaicNote') }}</p>

    <ul v-if="scenes.length > 0" class="scene-search-results" :aria-label="$t('sceneSearch.results')">
      <li
        v-for="scene in scenes" :key="scene.id"
        class="scene-card" :class="{ 'is-added': isAdded(scene.id), 'is-hovered': hovered === scene.id }"
        @click="onCardClick(scene, $event)"
        @dblclick="focusScene(scene)"
        @mouseenter="hover(scene.id)"
        @mouseleave="hover(null)"
      >
        <img v-if="thumbnailOf(scene)" class="scene-thumb" :src="thumbnailOf(scene)" :alt="''" loading="lazy">
        <span v-else class="scene-thumb scene-thumb-empty" aria-hidden="true" />
        <span class="scene-text">
          <span class="scene-title">{{ scene.id }}</span>
          <span class="scene-meta">{{ sceneMeta(scene) }}</span>
          <span v-if="errorFor(scene.id)" class="scene-error">{{ errorFor(scene.id) }}</span>
        </span>
        <span class="scene-icons">
          <button
            v-if="canAddLayers"
            type="button" class="scene-icon" :aria-pressed="isAdded(scene.id) ? 'true' : 'false'"
            :aria-label="isAdded(scene.id) ? $t('sceneSearch.remove', { scene: scene.id }) : $t('sceneSearch.add', { scene: scene.id })"
            :title="isAdded(scene.id) ? $t('sceneSearch.remove', { scene: scene.id }) : $t('sceneSearch.add', { scene: scene.id })"
            :disabled="adding.has(scene.id)"
            @click.stop="toggleScene(scene)"
          >
            <BIconCheckLg v-if="isAdded(scene.id)" />
            <BIconPlusLg v-else />
          </button>
          <button
            type="button" class="scene-icon"
            :aria-label="$t('sceneSearch.zoomTo', { scene: scene.id })"
            :title="$t('sceneSearch.zoomTo', { scene: scene.id })"
            @click.stop="focusScene(scene)"
          >
            <BIconZoomIn />
          </button>
        </span>
      </li>
    </ul>
  </div>
</template>

<script>
import { markRaw } from 'vue';
import { BFormCheckbox } from 'bootstrap-vue-next';
import BIconCheckLg from '~icons/bi/check-lg';
import BIconPlusLg from '~icons/bi/plus-lg';
import BIconZoomIn from '~icons/bi/zoom-in';
import {
  canSceneSearch,
  collectionDocument,
  loadSceneSearchDeps,
  MAX_SCENE_LAYERS,
  MAX_SCENE_RESULTS,
  MAX_SCENE_SCAN_ROWS,
  safeThumbnail,
  sceneBbox,
  sceneLayersUseful,
  sceneSearchMirror,
  SCENE_SEARCH_TIMEOUT_MS,
  topSceneId,
  withMirrorRole,
} from '../utils/sceneSearch.js';

// How long a single click waits to see whether a second one follows. A click
// on a card adds or removes the scene; two zoom to it. cng-map-widgets#23
// uses the same delay, and an icon click never waits.
const CLICK_DELAY_MS = 250;

/**
 * Scene mode of the Query panel: search a collection's STAC-GeoParquet mirror
 * for the scenes that cover a place and a time, and work with what comes back
 * on the map.
 *
 * The reading of the mirror and the state of a search are `@cngeo/stac`'s
 * `ImagerySearch` and `@cngeo/maplibre`'s `createImagerySearchModel`. What
 * this component adds is the browser's own: the panel, in this project's
 * components and in both locales, and the four primitives the published
 * model does not have yet — toggle, focus, the top result under a click, and
 * a capped "Add all" (cng-map-widgets#23, which npm 0.5.0 predates).
 *
 * The map is reached through `mapApi`, which the page supplies: this
 * component never touches a MapLibre map itself.
 */
export default {
  name: 'SceneSearch',
  components: {
    BFormCheckbox,
    BIconCheckLg,
    BIconPlusLg,
    BIconZoomIn,
  },
  props: {
    // The collection being searched.
    stac: {
      type: Object,
      required: true,
    },
    // What the panel may ask of the map. See Catalog.vue's sceneMapApi.
    mapApi: {
      type: Object,
      required: true,
    },
    // The tile service renders a mosaic of this collection, so its pixels are
    // on the map already. See sceneLayersUseful.
    hasMosaic: {
      type: Boolean,
      default: false,
    },
    // A click on a scene footprint: `{ ids, seq }`, where `seq` changes with
    // every click so two clicks on one scene are two events.
    mapClick: {
      type: Object,
      default: null,
    },
    // The scenes under the pointer on the map, as ids.
    mapHover: {
      type: Array,
      default: () => [],
    },
  },
  data() {
    return {
      start: '',
      end: '',
      order: 'desc',
      viewOnly: true,
      filterValues: {},
      filters: [],
      ready: false,
      // A copy of the model's state, so the template never reads the live
      // object and a Set stays a Set.
      status: 'idle',
      scenes: [],
      matched: 0,
      truncated: false,
      partial: false,
      progress: null,
      added: new Set(),
      adding: new Set(),
      addError: null,
      hovered: null,
      addingAll: null,
      loadError: null,
      // Whether a per-scene layer shows anything the map is not already
      // showing, for the answer on screen now.
      canAddLayers: true,
      addAllMax: MAX_SCENE_LAYERS,
    };
  },
  computed: {
    busy() {
      return this.status === 'searching';
    },
    failure() {
      if (this.loadError) {return this.loadError;}
      if (this.status !== 'error') {return null;}
      return this.$t('sceneSearch.failed');
    },
    statusLine() {
      if (!this.ready) {return this.loadError ? '' : this.$t('sceneSearch.preparing');}
      if (this.status === 'searching') {return this.$t('sceneSearch.searching');}
      if (this.status === 'idle') {return this.$t('sceneSearch.idle');}
      if (this.status === 'error') {return '';}
      if (this.scenes.length === 0) {return this.$t('sceneSearch.none');}
      const count = this.scenes.length.toLocaleString(this.$i18n.locale);
      if (this.truncated || this.partial) {
        return this.$t('sceneSearch.foundCapped', {
          count,
          matched: Math.max(this.matched, this.scenes.length).toLocaleString(this.$i18n.locale),
        });
      }
      return this.$t('sceneSearch.found', { count }, this.scenes.length);
    },
    progressLine() {
      if (!this.progress?.rowGroupsTotal) {return null;}
      return this.$t('sceneSearch.readingRowGroups', {
        done: this.progress.rowGroupsDone.toLocaleString(this.$i18n.locale),
        total: this.progress.rowGroupsTotal.toLocaleString(this.$i18n.locale),
      });
    },
  },
  watch: {
    mapClick(hit) {
      // A click on the map does what the card of the top result under it
      // does, which on a mosaic collection is to go there.
      const id = topSceneId(this.scenes, hit?.ids);
      const scene = id ? this.scenes.find(s => s.id === id) : null;
      if (!scene) {return;}
      if (this.canAddLayers) {this.toggleScene(scene);}
      else {this.focusScene(scene);}
    },
    mapHover(ids) {
      this.hover(topSceneId(this.scenes, ids));
    },
    // A collection page whose id changes is rebuilt around a `:key`, which
    // takes this panel with it. A page that keeps its id and changes its
    // document is not, and the search would then answer for the collection
    // that has gone. Build the search again for the collection on screen.
    stac(next, previous) {
      if (next === previous) {return;}
      this.reset();
      this.prepare();
    },
  },
  created() {
    this.model = null;
    this.search = null;
    this.manager = null;
    this.deps = null;
    this.clickTimer = null;
    this.addAllCancelled = false;
    // False once the panel has gone: every await below re-checks it, because
    // a search reads the network for seconds and the reader may close the
    // panel or leave the page meanwhile.
    this.alive = true;
    // Scene id -> the id its layer is on the map under. The model names a
    // layer after the collection and the scene; this is how the panel finds
    // that name again when a reader takes the scene off.
    this.layerIds = new Map();
    // Adds run one at a time: each one opens a COG, and the manager records
    // which scene the layer it is given belongs to, which only works while
    // one add is in flight.
    this.addQueue = Promise.resolve();
    this.addingSceneId = null;
    // Which prepare() owns the panel. See prepare().
    this.prepareSeq = 0;
  },
  async mounted() {
    await this.prepare();
  },
  beforeUnmount() {
    this.alive = false;
    clearTimeout(this.clickTimer);
    this.addAllCancelled = true;
    this.model?.destroy?.();
    this.search?.close?.();
    // The panel owns every scene it put on the map, so closing it takes them
    // off together with the footprints of its answer. A reader who wants a
    // scene to stay leaves the panel open.
    this.mapApi?.setFootprints?.(null);
    this.mapApi?.clearScenes?.();
  },
  methods: {
    // Build the search for this collection: read the mirror's own schema,
    // settle the filters it can offer, and seed the dates.
    async prepare() {
      this.loadError = null;
      if (!canSceneSearch(this.stac)) {
        this.loadError = this.$t('sceneSearch.unsupported');
        return;
      }
      // One prepare at a time wins. A reader who navigates to another
      // collection, or who retries twice, starts a second one while the first
      // is still reading the mirror, and the first must not land on top of it.
      const seq = ++this.prepareSeq;
      const current = () => this.alive && seq === this.prepareSeq;
      try {
        const deps = this.deps ?? await loadSceneSearchDeps();
        if (!current()) {return;}
        this.deps = markRaw(deps);
        const mirror = sceneSearchMirror(this.stac);
        const document = withMirrorRole(collectionDocument(this.stac), mirror?.getKey?.() ?? mirror?.key);
        const baseUrl = this.stac.getAbsoluteUrl?.() || this.stac.href || '';
        const profile = deps.imageryProfile(document, { baseUrl });
        this.search = markRaw(new deps.ImagerySearch(profile, {
          scanLimit: MAX_SCENE_SCAN_ROWS,
          timeoutMs: SCENE_SEARCH_TIMEOUT_MS,
        }));
        this.model = markRaw(deps.createImagerySearchModel({
          search: this.search,
          manager: this.makeManager(),
          limit: MAX_SCENE_RESULTS,
        }));
        this.model.on('change', state => this.readState(state));
        // Whether the collection declares its scenes as a wall-to-wall mosaic.
        // Nothing in today's catalogs does, so the answer is usually read off
        // the footprints of a search instead — see applyMosaicMode.
        this.declaredOverlap = deps.mosaicProfile(document).declared
          ? Boolean(deps.mosaicProfile(document).overlap)
          : null;
        const window = this.seedTime(profile);
        await this.model.warm(window);
        if (!current()) {return;}
        this.filters = this.model.state.profile?.filters ?? [];
        this.ready = true;
      } catch (err) {
        if (!current()) {return;}
        console.error('SceneSearch: failed to prepare the search', err);
        this.loadError = err?.code === 'LAYER_UNSUPPORTED'
          ? this.$t('sceneSearch.unsupported')
          : this.$t('sceneSearch.prepareFailed', { message: err?.message ?? String(err) });
      }
    },

    retry() {
      this.ready = false;
      this.prepare();
    },

    // Give up everything the last collection left here: the search, the state
    // model, the scenes on the map, the answer and the form. The loaded
    // packages stay, because they are the same packages for every collection.
    reset() {
      clearTimeout(this.clickTimer);
      this.addAllCancelled = true;
      // Invalidates any seq a queued add or an "Add all" loop captured before
      // this call: destroy() below stops the old model from emitting, but not
      // from finishing an add() already past its own call into the manager,
      // and that call must not go on to draw on the map this reset just
      // cleared for the collection prepare() is about to build. See
      // makeManager, toggleScene and addAll.
      this.prepareSeq++;
      this.model?.destroy?.();
      this.search?.close?.();
      this.model = null;
      this.search = null;
      this.manager = null;
      this.layerIds = new Map();
      this.addQueue = Promise.resolve();
      this.addingSceneId = null;
      this.mapApi?.setFootprints?.(null);
      this.mapApi?.clearScenes?.();
      Object.assign(this, {
        ready: false,
        status: 'idle',
        scenes: [],
        matched: 0,
        truncated: false,
        partial: false,
        progress: null,
        added: new Set(),
        adding: new Set(),
        addError: null,
        hovered: null,
        addingAll: null,
        loadError: null,
        canAddLayers: true,
        filters: [],
        filterValues: {},
        start: '',
        end: '',
      });
      this.declaredOverlap = null;
      // The next prepare() runs its own adds, so it must not read this one's
      // cancellation.
      this.addAllCancelled = false;
    },

    // The dates the form opens with. A deep archive gets a window rather than
    // its whole life, because a search with no dates has to plan every part of
    // it; one file gets no window at all.
    seedTime(profile) {
      const window = this.deps.defaultTimeWindow?.(profile) ?? null;
      if (window) {
        this.start = window.start ?? '';
        this.end = window.end ?? '';
      }
      const area = this.currentArea();
      return { ...(window ? { time: window } : {}), ...(area ? { area } : {}) };
    },

    // The map view as a search area, or null for "everywhere".
    currentArea() {
      if (!this.viewOnly) {return null;}
      const bounds = this.mapApi?.getBounds?.();
      return bounds ? this.deps.areaFromBounds(bounds) : null;
    },

    // A manager in the shape the model adds layers through, backed by this
    // browser's own raster stack rather than the widget's. `remove` reports
    // itself back, which is how the model keeps `added` true when a scene
    // leaves the map by any route.
    //
    // Fixed to the prepare() that built it: destroy() stops the model it
    // belongs to from emitting, but not from finishing an add() already in
    // flight, and that add() still calls here. A call that lands after
    // reset() has moved the panel on to another collection must not draw on,
    // or read state about, the map that reset() already cleared.
    makeManager() {
      const seq = this.prepareSeq;
      const stale = () => seq !== this.prepareSeq;
      const listeners = new Set();
      this.manager = {
        add: async (spec) => {
          if (stale()) {return;}
          const sceneId = this.addingSceneId;
          const scene = sceneId ? this.scenes.find(s => s.id === sceneId) : null;
          await this.mapApi.addScene({
            id: spec.id,
            title: spec.title,
            href: spec.source?.url,
            bbox: spec.bbox ?? sceneBbox(scene),
          });
          if (stale()) {return;}
          if (sceneId) {this.layerIds.set(sceneId, spec.id);}
        },
        remove: (layerId) => {
          if (stale()) {return false;}
          if (!this.mapApi.removeScene(layerId)) {return false;}
          for (const fn of listeners) {fn({ type: 'remove', id: layerId });}
          return true;
        },
        get: layerId => (this.mapApi.hasScene(layerId) ? { id: layerId, status: 'ready' } : null),
        on: (type, fn) => {
          if (type !== 'change') {return () => {};}
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      };
      return this.manager;
    },

    // Copy what the template reads out of the model's live state.
    readState(state) {
      this.status = state.status;
      this.scenes = [...state.scenes];
      this.matched = state.matched ?? 0;
      this.truncated = Boolean(state.truncated);
      this.partial = Boolean(state.partial);
      this.progress = state.progress ? { ...state.progress } : null;
      this.added = new Set(state.added);
      this.adding = new Set(state.adding);
      this.addError = state.addError ? { ...state.addError } : null;
      this.hovered = state.hovered;
    },

    async runSearch() {
      if (!this.model || !this.ready) {return;}
      this.cancelAddAll();
      this.model.setTime({ start: this.start, end: this.end });
      this.model.setSort({ by: 'datetime', order: this.order });
      this.model.setArea(this.currentArea());
      for (const filter of this.filters) {
        this.model.setFilter(filter.column, this.filterValues[filter.column]);
      }
      await this.model.run();
      if (!this.alive) {return;}
      this.applyMosaicMode();
      this.publishFootprints();
    },

    stopSearch() {
      this.model?.cancel();
      this.publishFootprints();
    },

    // Whether a per-scene layer is worth adding for this answer, and so
    // whether the cards offer one. Decided per search, because it is the
    // answer's own footprints that say whether the collection's scenes are
    // repeat looks at one place or a tiling of it.
    applyMosaicMode() {
      this.canAddLayers = sceneLayersUseful({
        hasMosaic: this.hasMosaic,
        overlap: this.declaredOverlap,
        scenes: this.scenes,
      });
    },

    publishFootprints() {
      const geojson = this.deps?.footprintsGeoJson(this.scenes, this.hovered) ?? null;
      this.mapApi?.setFootprints?.(geojson);
    },

    hover(id) {
      if (this.hovered === id) {return;}
      this.model?.hover(id ?? null);
      this.publishFootprints();
    },

    isAdded(id) {
      return this.added.has(id);
    },

    errorFor(id) {
      return this.addError?.id === id ? this.$t('sceneSearch.addFailed') : null;
    },

    thumbnailOf(scene) {
      return safeThumbnail(scene?.thumbnail);
    },

    sceneMeta(scene) {
      const when = scene?.datetime ?? scene?.start ?? null;
      const parts = [];
      if (when) {
        const date = new Date(when);
        if (!Number.isNaN(date.getTime())) {parts.push(date.toLocaleString(this.$i18n.locale));}
      }
      for (const filter of this.filters) {
        const value = scene?.properties?.[filter.column];
        if (value === null || value === undefined || value === '') {continue;}
        parts.push(`${this.filterLabel(filter)}: ${value}`);
      }
      return parts.join(' · ');
    },

    // The panel's own word for a column where it has one, and the reading the
    // profile made of the collection otherwise.
    filterLabel(filter) {
      const key = `sceneSearch.columns.${filter.column}`;
      const known = typeof this.$te === 'function' && this.$te(key);
      return known ? this.$t(key) : filter.label || filter.column;
    },

    // A click on a card toggles the scene; two zoom to it. The timer is what
    // tells them apart, and `detail` marks the second click of a pair.
    onCardClick(scene, event) {
      if (event.detail > 1) {
        clearTimeout(this.clickTimer);
        return;
      }
      clearTimeout(this.clickTimer);
      this.clickTimer = setTimeout(() => {
        if (this.canAddLayers) {this.toggleScene(scene);}
        else {this.focusScene(scene);}
      }, CLICK_DELAY_MS);
    },

    // Add the scene, or take it off again. The one primitive every way of
    // choosing a scene goes through, as cng-map-widgets#23 settles.
    //
    // Clears the card's own click timer, the way focusScene does: a reader
    // who clicks a card and then its icon within the click delay must not
    // have the deferred single-click action fire afterward and undo what the
    // icon just did.
    async toggleScene(scene) {
      clearTimeout(this.clickTimer);
      if (!this.model || !this.canAddLayers) {return;}
      const seq = this.prepareSeq;
      if (this.added.has(scene.id)) {
        // Through the manager, so the model hears that the layer has gone and
        // the card's own icon agrees with the map. Nothing writes to the
        // model's state from here.
        const layerId = this.layerIds.get(scene.id) ?? scene.id;
        this.manager.remove(layerId);
        this.layerIds.delete(scene.id);
        return;
      }
      if (this.adding.has(scene.id)) {return;}
      this.addQueue = this.addQueue.then(async () => {
        if (!this.alive || seq !== this.prepareSeq || this.added.has(scene.id)) {return;}
        this.addingSceneId = scene.id;
        try {
          await this.model.add(scene.id);
        } finally {
          this.addingSceneId = null;
        }
      });
      await this.addQueue;
    },

    // Go to the scene without adding anything.
    focusScene(scene) {
      clearTimeout(this.clickTimer);
      const bbox = sceneBbox(scene);
      if (!bbox) {return;}
      this.mapApi.zoomToBbox(bbox);
    },

    // Add the top of the list, one at a time and no more than the cap. Each
    // scene is a file this browser opens and keeps reading tiles from, so the
    // whole of a 200-scene answer is not something to hand it.
    async addAll() {
      if (!this.canAddLayers || this.addingAll) {return;}
      // The collection this run is for. reset() bumps this on a stac change,
      // which is how a run started for a collection that has since gone
      // notices: without this, its loop reads this.addingAll (and this.model,
      // through toggleScene) after reset() has cleared them for whichever
      // collection prepare() is now building.
      const seq = this.prepareSeq;
      const wanted = this.scenes.slice(0, this.addAllMax).filter(scene => !this.added.has(scene.id));
      this.addAllCancelled = false;
      this.addingAll = { done: 0, total: wanted.length };
      for (const scene of wanted) {
        if (this.addAllCancelled || !this.alive || seq !== this.prepareSeq) {break;}
        // eslint-disable-next-line no-await-in-loop -- each scene is a COG this browser opens; in parallel they flood the decoder
        await this.toggleScene(scene);
        if (!this.alive || seq !== this.prepareSeq) {return;}
        this.addingAll = { done: this.addingAll.done + 1, total: wanted.length };
      }
      if (seq === this.prepareSeq) {this.addingAll = null;}
    },

    cancelAddAll() {
      this.addAllCancelled = true;
      this.addingAll = null;
    },
  },
};
</script>

<style lang="scss">
@import "../theme/variables.scss";

.scene-search {
  .scene-search-help,
  .scene-search-status,
  .scene-search-progress,
  .scene-search-note {
    margin: 0 0 0.5rem;
    font-size: 0.8rem;
    color: $secondary;
  }

  .scene-search-fields {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .scene-field {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    flex: 1 1 9rem;
    font-size: 0.75rem;
    color: $secondary;
  }

  .scene-search-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.5rem;
  }

  .scene-search-results {
    list-style: none;
    margin: 0;
    padding: 0;
    max-height: 22rem;
    overflow-y: auto;
  }

  .scene-card {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.35rem 0.25rem;
    border-top: 1px solid rgba(0, 0, 0, 0.08);
    cursor: pointer;

    &.is-hovered {
      background: rgba(0, 0, 0, 0.04);
    }

    &.is-added {
      background: rgba(65, 99, 204, 0.08);
    }
  }

  .scene-thumb {
    width: 48px;
    height: 48px;
    object-fit: cover;
    border-radius: 2px;
    flex-shrink: 0;
  }

  .scene-thumb-empty {
    background: rgba(0, 0, 0, 0.06);
  }

  .scene-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1 1 auto;
  }

  .scene-title {
    font-size: 0.8rem;
    font-family: $font-family-monospace;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .scene-meta {
    font-size: 0.75rem;
    color: $secondary;
  }

  .scene-error {
    font-size: 0.75rem;
    color: $danger;
  }

  .scene-icons {
    display: flex;
    gap: 0.15rem;
    flex-shrink: 0;
  }

  .scene-icon {
    border: 1px solid transparent;
    background: none;
    border-radius: $border-radius;
    padding: 0.2rem 0.3rem;
    line-height: 1;
    color: $secondary;
    cursor: pointer;

    &[aria-pressed="true"] {
      color: $primary;
      border-color: rgba(65, 99, 204, 0.4);
    }

    &:hover,
    &:focus-visible {
      color: $primary;
      border-color: rgba(0, 0, 0, 0.15);
    }
  }
}
</style>
