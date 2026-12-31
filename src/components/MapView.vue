<template>
  <div class="map-container" :class="{ expanded: isExpanded }">
    <div ref="map" class="map" :id="mapId" tabindex="0" role="region" :aria-label="$t('map')">
      <LayerControl
        v-if="!externalStyleControl"
        :map="map" :basemaps="basemaps" :activeBasemapIndex="activeBasemapIndex" :stacLayer="stacLayer"
        :layerRevision="layerRevision"
        @switch-basemap="switchBasemap" @zoom-to-layer="zoomToLayer"
      />
      <StylePicker
        v-if="!externalStyleControl"
        :styles="availableStyles"
        :activeIndex="activeStyleIndex"
        :legend="activeLegend"
        @change="applyStyleAtIndex"
      />
      <!-- With the style chosen beside the map, one card holds the style
           picker, the legend, and the base map and layers. -->
      <MapLegend
        v-if="externalStyleControl && map"
        :title="activeStyleTitle" :legend="activeLegend"
        :styles="availableStyles" :activeIndex="activeStyleIndex" @select-style="applyStyleAtIndex"
      >
        <template #layers>
          <LayerControl
            embedded
            :map="map" :basemaps="basemaps" :activeBasemapIndex="activeBasemapIndex" :stacLayer="stacLayer"
            :layerRevision="layerRevision"
            @switch-basemap="switchBasemap" @zoom-to-layer="zoomToLayer"
          />
        </template>
      </MapLegend>
      <MapHoverCard v-if="hoverCard" :map="map" :stacLayer="stacLayer" />
      <!-- Search for a place by name. Only on a page that holds a data
           preview: the two things it offers are things to do to a table. -->
      <PlaceSearch
        v-if="placeSearch && map && placeSearchIndexUrl"
        ref="placeSearch"
        :map="map"
        :indexUrl="placeSearchIndexUrl"
        @filter-area="(shape, name) => $emit('filter-area', shape, name)"
        @edit-area="(shape, name) => $emit('edit-area', shape, name)"
      />
      <!-- The reader is drawing an area to filter by. The map says how, and
           the hint is also where Escape is named: nothing else on the page
           would tell them that there is a way out of the mode. -->
      <!-- The polygon tool is fetched on demand, so on a cold cache the mode
           is on before anything can be drawn on. A hint that named the corners
           then invited clicks the tool is not there to receive: the reader
           clicked, nothing appeared, and the map looked broken. -->
      <div v-if="drawing" class="map-draw-hint" role="status">
        {{ drawArming
          ? $t('query.draw.arming')
          : $t(drawingTool === 'polygon' ? 'query.draw.polygonHint' : 'query.draw.hint') }}
      </div>
      <!-- The editing mode has to say how to leave it. Live editing has
           already put every drag into the chip, so "Done" takes the handles
           off and changes nothing else; without it a reader who opened the
           handles from the place search had no way out at all. -->
      <div v-else-if="editing" class="map-draw-hint map-draw-hint-actions">
        <span role="status">{{ $t('query.draw.editHint') }}</span>
        <button
          type="button" class="map-draw-done"
          :title="$t('query.draw.editDoneHint')"
          @click="stopAreaEdit()"
        >
          {{ $t('query.draw.editDone') }}
        </button>
      </div>
      <!-- The drawing or editing tool did not load. The mode is over before it
           began, and the reader pressed a menu entry that otherwise did nothing
           at all: a warning in the console is for us, not for them. -->
      <div v-if="areaToolError" class="map-draw-hint map-draw-hint-actions" role="alert">
        <span>{{ $t('query.draw.toolUnavailable') }}</span>
        <button
          type="button" class="map-draw-done"
          :title="$t('mapping.close')"
          :aria-label="$t('mapping.close')"
          @click="areaToolError = false"
        >
          &times;
        </button>
      </div>
      <!-- The rows of a query are on their way to the map. The table has them
           already, so without this the map looks stuck rather than busy. -->
      <div v-if="queryDrawing" class="map-query-spinner" role="status">
        <span class="spinner-border spinner-border-sm text-primary" aria-hidden="true" />
        <span class="visually-hidden">{{ $t('loading') }}</span>
      </div>
      <TextControl v-if="empty" :text="$t('mapping.nodata')" />
      <TextControl v-else-if="!hasBasemap" :text="$t('mapping.nobasemap')" />
      <TextControl v-else-if="vectorNoticeText" :text="vectorNoticeText" />
    </div>
    <div ref="target" class="popover-target" />
    <b-popover
      v-if="popover && selection" show manual placement="auto"
      :target="selection.target" :teleport-to="container" class="map-popover"
      :boundary-padding="10"
    >
      <section class="popover-children">
        <Items v-if="selection.type === 'items'" :stac="stac" :items="selection.children" showControls enforceView="cards" />
        <Catalogs v-else-if="selection.type === 'collections'" collectionsOnly enforceView="cards" :stac="stac" :catalogs="selection.children" />
        <Features v-else :features="selection.children" />
      </section>
      <div class="text-center">
        <b-button variant="danger" @click="resetSelection">{{ $t('mapping.close') }}</b-button>
      </div>
    </b-popover>
  </div>
</template>

<script>
import { defineAsyncComponent, markRaw } from 'vue';
import MapMixin from './maps/MapMixin.js';
import LayerControl from './maps/LayerControl.vue';
import TextControl from './maps/TextControl.vue';
import StylePicker from './maps/StylePicker.vue';
import StacMapLayer from './maps/StacMapLayer.js';
import BboxDrawInteraction from './maps/BboxDrawInteraction.js';
import QueryAreaOverlay from './maps/QueryAreaOverlay.js';
import PlaceSearch from './maps/PlaceSearch.vue';
import CONFIG from '../merged-config.js';
import { normalizeBbox } from '../utils/queryBuilder.js';
import { areaShape, loadAreaTools } from '../utils/areaTools.js';

// How long the map waits before passing a reshaped area on. A reader dragging
// one vertex after another produces an edit per release, and each one
// re-filters the working copy and redraws the table under them; a quarter of a
// second coalesces a flurry of them and is still short enough that the table
// answers while the reader is still looking at the shape they just moved.
const EDIT_DEBOUNCE_MS = 250;
import { resolveStyles, loadStyleJson, extractLegend, extractStyleFields } from '../utils/portolanStyles.js';
import {
  VECTOR_NOTICE_CRS_NONE, VECTOR_NOTICE_CRS_SRID,
  VECTOR_NOTICE_NO_GEOMETRY, VECTOR_NOTICE_NO_GEOMETRY_IN_ROWS, VECTOR_NOTICE_NO_TILES, VECTOR_NOTICE_REPROJECTION,
  VECTOR_NOTICE_TILE_SERVER, VECTOR_NOTICE_TOO_BIG, VECTOR_NOTICE_TOO_LARGE,
} from '../utils/parquetShared.js';
import {
  ZARR_NOTICE_CHUNK_SHAPE, ZARR_NOTICE_CODEC, ZARR_NOTICE_CRS, ZARR_NOTICE_NO_GEO,
  ZARR_NOTICE_ORDER, ZARR_NOTICE_ZOOM_IN,
} from '../utils/zarrLayers.js';
import { RASTER_NOTICE_ZOOM_IN } from '../utils/tileServer.js';
import { createLonLatTransform, ensureCrsDefinition } from '../utils/crs.js';
import proj4 from 'proj4';

// Every style's fields are read for every feature, though only one style is
// ever active. Past this many, say so — a collection with a thematic style per
// attribute can quietly multiply what the GeoParquet reader downloads.
const MAX_STYLE_FIELDS = 32;

// How often the pointer over a query result may report the row under it. A
// mousemove fires per pixel, and the answer travels through a reactive prop to
// a table of a thousand rows.
const FEATURE_HOVER_MS = 80;

let mapId = 0;

export default {
  name: 'MapView',
  components: {
    BPopover: defineAsyncComponent(() => import('bootstrap-vue-next').then(m => m.BPopover)),
    Features: defineAsyncComponent(() => import('../components/Features.vue')),
    Catalogs: defineAsyncComponent(() => import('../components/Catalogs.vue')),
    Items: defineAsyncComponent(() => import('../components/Items.vue')),
    LayerControl,
    MapHoverCard: defineAsyncComponent(() => import('./maps/MapHoverCard.vue')),
    MapLegend: defineAsyncComponent(() => import('./maps/MapLegend.vue')),
    PlaceSearch,
    TextControl,
    StylePicker,
  },
  mixins: [
    MapMixin
  ],
  props: {
    stac: {
      type: Object,
      default: null
    },
    assets: {
      type: Array,
      default: null
    },
    children: {
      type: Object,
      default: null
    },
    onfocusOnly: {
      type: Boolean,
      default: false
    },
    popover: {
      type: Boolean,
      default: false
    },
    hideFootprint: {
      type: Boolean,
      default: false
    },
    // The "Show on map" box of the data previews. Set, a query draws its result
    // in place of the tiles. Clear, the map keeps the tiles. Without tiles, the
    // map draws a query either way.
    showQueries: {
      type: Boolean,
      default: true
    },
    // The style picker, the legend, and the base map and layers go in one card
    // on the map, in place of the style picker and the layer button.
    externalStyleControl: {
      type: Boolean,
      default: false
    },
    // Offer the place search on this map. True on a page that holds a data
    // preview, because what the search offers is to filter a table.
    placeSearch: {
      type: Boolean,
      default: false
    },
    // Show a small card with the attributes of the feature under the pointer.
    hoverCard: {
      type: Boolean,
      default: false
    },
  },
  emits: [
    'empty', 'changed', 'query-shown', 'mosaic', 'scene-hover', 'scene-click',
    'area-drawn', 'draw-cancel', 'area-edited', 'edit-ended', 'feature-hover',
    'filter-area', 'edit-area',
  ],
  data() {
    return {
      selection: null,
      // The reader is drawing an area to filter a data preview by.
      drawing: false,
      // Which tool they are drawing with: 'rectangle' or 'polygon'. The hint
      // over the map says how to finish, and the two are finished differently.
      drawingTool: null,
      // The drawing tool is still being fetched, so the map cannot yet take
      // the corners the hint would otherwise invite. See `_startPolygonDraw`.
      drawArming: false,
      // The drawing or editing tool failed to load, and the reader is owed
      // that on the map rather than in the console.
      areaToolError: false,
      // The reader is reshaping the area a chip holds, vertex by vertex.
      editing: false,
      // The map is reading the rows of a query the preview already shows.
      queryDrawing: false,
      stacLayer: null,
      empty: false,
      isExpanded: false,
      mapId: `map-${++mapId}`,
      availableStyles: [],
      activeStyleIndex: 0,
      activeLegend: [],
      // Whether any style has been bound yet, so the default is not applied
      // over a selection the user made while the assets were still loading.
      styleApplied: false,
      vectorNotice: null,
      // Vue holds the layer with markRaw, so a change inside it is invisible to
      // a watcher. The layer reports each change to its layer set here, and the
      // layer list reads this instead. See StacMapLayer.revision.
      layerRevision: 0,
    };
  },
  computed: {
    // The gazetteer the place search reads, as the deployment configured it.
    // Null or empty takes the search box away and changes nothing else.
    placeSearchIndexUrl() {
      const url = CONFIG.areaSearchIndexUrl;
      return typeof url === 'string' && url.trim() !== '' ? url : null;
    },
    activeStyleTitle() {
      return this.availableStyles[this.activeStyleIndex]?.title || '';
    },
    container() {
      if (this.isFullScreen) {
        return '#' + this.mapId;
      }
      return '#stac-browser';
    },
    vectorNoticeText() {
      if (!this.vectorNotice) {return null;}
      if (this.vectorNotice.format === 'zarr') {return this.zarrNoticeText;}
      if (this.vectorNotice.reason === RASTER_NOTICE_ZOOM_IN) {
        return this.$t('mapping.raster.zoomIn', { zoom: this.vectorNotice.minZoom });
      }
      if (this.vectorNotice.reason === VECTOR_NOTICE_TILE_SERVER) {
        return this.$t('mapping.vectorFallback.tileServer');
      }
      if (this.vectorNotice.reason === VECTOR_NOTICE_NO_TILES) {return this.noTilesText;}
      if (this.vectorNotice.format === 'iceberg') {return this.icebergNoticeText;}
      // The map drew fewer shapes than the table holds rows, so it says which
      // numbers those are. A reader looking at a thin map over a full table has
      // to be able to tell "no shape in the data" from "the map is broken".
      if (this.vectorNotice.reason === VECTOR_NOTICE_NO_GEOMETRY_IN_ROWS) {
        const { drawn, rows } = this.vectorNotice;
        if (typeof rows !== 'number' || rows === 0) {
          return this.$t('mapping.vectorFallback.noGeometryInRows');
        }
        const count = n => n.toLocaleString(this.$i18n.locale);
        if (drawn > 0) {
          return this.$t('mapping.vectorFallback.someGeometryInRows', {
            drawn: count(drawn), rows: count(rows),
          });
        }
        return this.$t('mapping.vectorFallback.noneOfRows', { rows: count(rows) });
      }
      if (this.vectorNotice.reason === VECTOR_NOTICE_TOO_LARGE) {
        return this.$t('mapping.vectorFallback.tooLarge', {
          count: this.vectorNotice.totalRows.toLocaleString(),
          max: this.vectorNotice.max.toLocaleString(),
        });
      }
      if (this.vectorNotice.reason === VECTOR_NOTICE_TOO_BIG) {
        const toMb = bytes => (bytes / (1024 * 1024)).toLocaleString(undefined, { maximumFractionDigits: 1 });
        return this.$t('mapping.vectorFallback.tooBig', {
          size: toMb(this.vectorNotice.byteLength),
          maxSize: toMb(this.vectorNotice.maxBytes),
        });
      }
      if (this.vectorNotice.reason === VECTOR_NOTICE_REPROJECTION) {
        return this.$t('mapping.vectorFallback.reprojectionFailed', {
          crs: this.vectorNotice.crs || '',
        });
      }
      return this.$t('mapping.vectorFallback.loadError');
    },
    // The map draws a table or a file directly, and a tile asset would show it better.
    noTilesText() {
      const notice = this.vectorNotice;
      const count = notice.count.toLocaleString(this.$i18n.locale);
      const page = {
        from: (notice.offset + 1).toLocaleString(this.$i18n.locale),
        to: (notice.offset + notice.count).toLocaleString(this.$i18n.locale),
      };
      // A table of scene footprints is not a dataset that PMTiles would show
      // better. The pictures the reader is after are in the items, and the
      // publisher is asked for a mosaic rather than for raster PMTiles. Which
      // rows reached the map still matters, so each format keeps its own
      // wording and an Iceberg page still names its range.
      if (notice.imagery) {
        if (notice.format !== 'iceberg') {return this.$t('mapping.noTiles.imagery', { count });}
        if (notice.offset > 0) {return this.$t('mapping.noTiles.imageryIcebergPage', page);}
        return this.$t('mapping.noTiles.imageryIceberg', { count });
      }
      if (notice.format !== 'iceberg') {return this.$t('mapping.noTiles.geoparquet', { count });}
      if (notice.offset > 0) {return this.$t('mapping.noTiles.icebergPage', page);}
      return this.$t('mapping.noTiles.iceberg', { count });
    },
    // Why an Iceberg table is not on the map.
    icebergNoticeText() {
      const notice = this.vectorNotice;
      if (notice.reason === VECTOR_NOTICE_NO_GEOMETRY) {
        return this.$t('mapping.iceberg.noGeometry');
      }
      if (notice.reason === VECTOR_NOTICE_NO_GEOMETRY_IN_ROWS) {
        return this.$t('mapping.iceberg.noGeometryInRows');
      }
      // The column names its CRS with the `srid:` spelling. Name the spelling
      // the browser reads, so the publisher can act on the message.
      // The column has no CRS, so no map of the Earth can hold it. Say what the
      // reader can still do rather than name this a failure.
      if (notice.reason === VECTOR_NOTICE_CRS_NONE) {
        return this.$t('mapping.iceberg.crsNone', { crs: notice.crs || '' });
      }
      if (notice.reason === VECTOR_NOTICE_CRS_SRID) {
        return this.$t('mapping.iceberg.crsSrid', {
          crs: notice.crs || '',
          recommend: notice.recommend || '',
        });
      }
      if (notice.reason === VECTOR_NOTICE_REPROJECTION) {
        return this.$t('mapping.vectorFallback.reprojectionFailed', { crs: notice.crs || '' });
      }
      return this.$t('mapping.iceberg.loadError');
    },
    // Why a Zarr store is not on the map. Each reason names something the
    // store's author controls, so the message says what is wrong with the
    // data rather than that the browser failed.
    zarrNoticeText() {
      const notice = this.vectorNotice;
      if (notice.reason === ZARR_NOTICE_ZOOM_IN) {
        const key = notice.hasOverviews ? 'zoomIn' : 'zoomInNoOverviews';
        return this.$t(`mapping.zarr.${key}`, { zoom: notice.minZoom });
      }
      if (notice.reason === ZARR_NOTICE_CHUNK_SHAPE) {
        return this.$t('mapping.zarr.chunkShape', {
          title: notice.title || '',
          factor: notice.amplification,
        });
      }
      if (notice.reason === ZARR_NOTICE_CODEC) {
        return this.$t('mapping.zarr.codec', {
          title: notice.title || '',
          codecs: notice.codecs,
        });
      }
      if (notice.reason === ZARR_NOTICE_CRS) {
        return this.$t('mapping.zarr.crs', {
          title: notice.title || '',
          projection: notice.projection,
        });
      }
      if (notice.reason === ZARR_NOTICE_ORDER) {
        // One reason, three faults, one message each: the names of the axes
        // belong in a translated sentence, an English phrase does not.
        if (notice.kind === 'transpose') {
          return this.$t('mapping.zarr.orderTranspose', {
            title: notice.title || '',
            order: notice.order,
          });
        }
        if (notice.kind === 'columnMajor') {
          return this.$t('mapping.zarr.orderColumnMajor', { title: notice.title || '' });
        }
        return this.$t('mapping.zarr.orderAxes', {
          title: notice.title || '',
          y: notice.y,
          x: notice.x,
        });
      }
      if (notice.reason === ZARR_NOTICE_NO_GEO) {
        return this.$t('mapping.zarr.noGeo', { title: notice.title || '' });
      }
      return this.$t('mapping.zarr.loadError');
    },
  },
  watch: {
    is3D() {
      this._updateTerrainButton();
    },
    async showQueries(show) {
      if (!this.stacLayer) {return;}
      await this.stacLayer.setShowQueries?.(show);
      this.refreshAfterQuery();
    },
    async stac() {
      await this.showStacLayer();
    },
    async assets() {
      if (!this.stacLayer) {return;}
      if (this.assets && this.assets.length > 0) {
        await this.stacLayer.setAssets(this.assets);
      } else {
        await this.stacLayer.autoLoadVisualAssets(this.stac);
      }
      // Other assets can draw something else in place of a query.
      this.$emit('query-shown', Boolean(this.stacLayer?.isShowingQuery?.()));
    },
    children() {
      if (!this.stacLayer) {return;}
      this.stacLayer.setChildren(this.children);
      this.stacLayer.fit();
    },
    empty(empty) {
      if (empty) {
        this.$emit('empty');
      }
    },
  },
  created() {
    this.stacLayer = null;
    this._showingStacLayer = false;
    // The shape editor, while one is on, and the edit it has not passed on
    // yet. Not reactive, for the same reason the drawing interaction is not.
    this._edit = null;
    this._editFormat = null;
    this._editShape = null;
    this._editTimer = null;
    this._pendingEdit = null;
    // The document listener that lets Escape end the editing mode, while one
    // is on. Not reactive: it is a plain function on the document.
    this._editKeyHandler = null;
    // The drawing interaction, while one is on. Not reactive: it holds a
    // MapLibre map and DOM listeners.
    this._draw = null;
    // The box the armed drawing was started from, so a style change can arm
    // the tool again over the rectangle a chip seeded it with.
    this._drawBbox = null;
    // Which arming of a borrowed tool is the current one. Both tools load on
    // demand, so a build is in flight for a tick or two; it reads this before
    // it awaits and again after, and drops its tool when the number has moved
    // on. The map object cannot stand in for the count: `setStyle` keeps the
    // same map, so a tool rebuilt for a new style would look current to a
    // build armed under the old one, and the map would end up with two.
    this._areaToolGeneration = 0;
    this._hoveredFeature = null;
    this._lastFeatureHover = 0;
    // The view as it was when the camera last came to rest. See getBoundsArray.
    this._settledBounds = null;
    // Who wants to hear that the camera has come to rest. The live extent
    // filter of a data preview is such a reader: it re-filters the working
    // copy on every move, locally, so it needs the event and not a poll. Not
    // reactive: these are plain callbacks, and they outlive the map, because a
    // new map is a new camera over the same page.
    this._settledHandlers = new Set();
    // The outlined area of each data preview, by format. Not reactive: each
    // overlay holds MapLibre sources and layers. The rings outlive them: a new
    // map is a new set of sources, and the chips have not changed.
    this._areaOverlays = null;
    this._areaRings = new Map();
    this._resetFootprintInteraction();
  },
  async mounted() {
    await this.showStacLayer();
  },
  beforeUnmount() {
    this.stopAreaDraw();
    this.stopAreaEdit({ emitEnded: false });
    this.clearQueryAreas();
    if (this.stacLayer) {
      this.stacLayer.remove();
      this.stacLayer = null;
    }
    if (this.map) {
      this.map.remove();
      this.map = null;
    }
  },
  methods: {
    async showStacLayer() {
      if (this._showingStacLayer) {return;}
      this._showingStacLayer = true;

      try {
        // The map this draws on is about to be replaced, and a drawing mode
        // holds listeners on its canvas. So do the outlined areas.
        this.stopAreaDraw();
        this.stopAreaEdit();
        this.clearQueryAreas();
        this.availableStyles = [];
        this.activeStyleIndex = 0;
        this.activeLegend = [];
        this.styleApplied = false;
        this.vectorNotice = null;
        if (this.stacLayer) {
          this.stacLayer.remove();
          this.stacLayer = null;
        }
        if (this.map) {
          this.map.remove();
        }
        this.map = null;

        if (!this.$refs.map) {return;}

        // The handlers of the footprint tier belong to the map this is about
        // to build. The old map took its own with it on remove(), so a second
        // collection in this component starts from nothing bound.
        this._resetFootprintInteraction();
        // Whether a mosaic draws is a fact about the collection this map is
        // about to show, and nothing is known about it yet.
        this.$emit('mosaic', false);
        await this.createMap(this.$refs.map, this.stac, this.onfocusOnly);
        this._addExpandControl();
        // A style switches ramps and layers by zoom, so the legend describes
        // whichever of them the map draws now. Bound per map: showStacLayer
        // removes the map before it builds another, which takes the handler
        // with it, and beforeUnmount does the same.
        this.map.on('zoomend', this.refreshLegend);
        // What `getBoundsArray` answers with while the camera is in flight.
        // `moveend` and not `idle`: idle also fires when tiles finish loading,
        // which is not the reader moving the map. Bound per map, like the
        // legend above.
        this.map.on('moveend', this.onMapSettled);
        this.map.on('mousemove', this.onQueryPointerMove);
        this.map.on('mouseout', () => this.emitFeatureHover(null));

        if (this.stac) {
          await this.addStacLayer();
        }
        this.restoreQueryAreas();
      } finally {
        this._showingStacLayer = false;
      }
    },

    async addStacLayer() {
      this.stacLayer = markRaw(new StacMapLayer(this.map, {
        ...this.stacLayerOptions,
        onVectorNotice: (notice) => { this.vectorNotice = notice; },
        // The footprint tier over a mosaic arrives after the draw, when the
        // item mirror has been read, so its handlers are bound then.
        onMosaicFootprints: () => {
          this._setupFootprintInteraction();
        },
        // A served mosaic of the collection's items is the page's proof that
        // the pixels are already wall to wall, which is what the scene search
        // needs to know: over a mosaic a per-scene layer may only redraw what
        // is there. Reported from the draw, not from the footprint tier, which
        // reads the mirror and can refuse it. See sceneLayersUseful.
        onMosaic: () => {
          this.$emit('mosaic', true);
        },
        onLayersChanged: () => {
          this.layerRevision++;
        },
      }));
      // Captured once: an asset load takes a while, and the component can be
      // unmounted, or moved to another STAC entity, before it returns.
      const layer = this.stacLayer;

      this.stacLayer.setStac(this.stac);

      if (this.children) {
        this.stacLayer.setChildren(this.children);
      }

      if (this.hideFootprint) {
        this.stacLayer.setFootprintVisible(false);
      }

      // No assets are set yet, so this draws nothing. It sets the rule the first draw follows.
      this.stacLayer.setShowQueries?.(this.showQueries);

      // Fit before awaiting the asset load: fit() only reads the STAC
      // bounding box, which setStac made available synchronously above, so
      // the map zooms to the footprint immediately instead of sitting at
      // world view for the whole download (e.g. a multi-MB GeoParquet).
      this.stacLayer.fit();

      // A GeoParquet asset rendered directly is read with its attribute
      // columns pruned, and the set to keep is whatever the styles reference;
      // learning that after the read would mean downloading the file twice.
      // Declaring the expectation synchronously — before any await — lets the
      // reader wait for the field set rather than race it. Styles then load
      // concurrently with the assets: only the parquet path waits, so a
      // tile- or COG-backed collection never pays for a style fetch it will
      // not consult, and a slow style host delays styling, never data.
      this.stacLayer.expectStyleFields();
      // The catch keeps a style failure from rejecting out of here before the
      // await below reaches this promise. loadStyles reports its own failures.
      const stylesReady = this.loadStyles().catch(err => {
        console.warn('Failed to load styles:', err);
      });

      if (this.assets && this.assets.length > 0) {
        await this.stacLayer.setAssets(this.assets);
      } else {
        await this.stacLayer.autoLoadVisualAssets(this.stac);
      }

      // The layer below is gone, or belongs to another entity: nothing that
      // follows may write to this map.
      if (layer !== this.stacLayer) {return;}

      // isEmpty() reads asset-backed state (_cogList, _overlayLayerIds), so
      // it must wait for the load above.
      this.empty = this.stacLayer.isEmpty();
      this.$emit('query-shown', Boolean(this.stacLayer.isShowingQuery?.()));

      this.$emit('changed', this.getShownData());

      if (this.popover) {
        this._setupClickInteraction();
      }

      await stylesReady;
      if (layer !== this.stacLayer) {return;}
      // The picker is live for the whole asset load, so by now the user may
      // already have chosen a style. Auto-applying the default here regardless
      // would snap their selection back and repaint the map — apply it only if
      // nothing has been applied yet. A style chosen mid-load is bound by the
      // setAssets tail, which re-binds whatever is current once sources exist.
      if (!this.styleApplied) {
        await this.applyStyleAtIndex(0);
      }
    },

    // Resolve the entity's styles and fetch every style document, so the
    // union of the attribute fields they read reaches the GeoParquet reader.
    // A style that fails to fetch or parse is dropped rather than blocking the
    // others.
    async loadStyles() {
      // Captured once: the component can be torn down, or moved to another
      // STAC entity, while the style documents are in flight.
      const layer = this.stacLayer;
      try {
        if (!this.stac || !layer) {return;}
        // A style describes how to draw the data it sits beside, so it is read
        // from whichever entity owns that data. core.md names the collection,
        // and that stays the common case. A partitioned collection is the
        // other one: each partition ships its own visual derivative, and the
        // breaks that draw it are computed from that partition's own values,
        // so the style belongs to the item and cannot live one level up.
        //
        // Nothing else is styled from here. A Catalog holds no data of its
        // own, and a search map draws results from elsewhere, which is not
        // what either entity's styles were authored for.
        const type = this.stac.type;
        if (type !== 'Collection' && type !== 'Feature') {return;}
        let styles;
        try {
          styles = resolveStyles(this.stac);
        } catch (error) {
          // Malformed style metadata must cost this entity its styles, not
          // reject out of showStacLayer, which has no catch.
          console.warn('Failed to resolve styles:', error);
          return;
        }
        if (styles.length === 0) {return;}

        // allSettled rather than all: each task already swallows its own
        // rejection, and saying so in the code keeps a later refactor from
        // turning one 404 into zero styles.
        await Promise.allSettled(styles.map(async entry => {
          try {
            // markRaw: the style document is handed straight to MapLibre, which
            // has no use for a reactive proxy over every nested expression.
            // eslint-disable-next-line require-atomic-updates -- entry is this callback's own parameter
            entry._cached = markRaw(await loadStyleJson(entry.href));
          } catch (err) {
            console.warn('Failed to load style:', entry.name, err);
          }
        }));

        if (layer !== this.stacLayer) {return;}

        const loaded = styles.filter(entry => entry._cached);
        if (loaded.length === 0) {return;}
        this.availableStyles = loaded;

        // The union across every style, though only one is ever active. Not
        // truncated past the warning: dropping a field silently would paint
        // the features it drives solid black under step/interpolate.
        const fields = new Set();
        for (const entry of loaded) {
          for (const field of extractStyleFields(entry._cached)) {fields.add(field);}
        }
        if (fields.size > MAX_STYLE_FIELDS) {
          console.warn(
            `Styles reference ${fields.size} attribute columns; all are read from the GeoParquet asset for every feature`
          );
        }
        layer.setStyleFields([...fields]);
      } finally {
        // However this returned — an unstyled entity, no styles, a resolve
        // error, every fetch failing, an unexpected throw — a parquet read is
        // waiting on the field set and must be released, or the data never
        // renders at all. Idempotent, so the success path is unaffected.
        layer?.releaseStyleFields();
      }
    },

    // `availableStyles` only ever holds entries loadStyles already fetched, so
    // the document is in hand here and this does not await the network.
    applyStyleAtIndex(index) {
      const styleEntry = this.availableStyles[index];
      if (!styleEntry?._cached || !this.stacLayer) {return;}
      try {
        this.stacLayer.applyGlStyle(styleEntry._cached, styleEntry.href);
        this.activeStyleIndex = index;
        this.activeLegend = extractLegend(styleEntry._cached, this.currentZoom());
        this.styleApplied = true;
      } catch (err) {
        console.warn('Failed to apply style:', styleEntry.name, err);
      }
    },

    // 0 rather than nothing when the map is gone: extractLegend needs a number,
    // and the lowest zoom band is what a map shows before anyone moves it.
    currentZoom() {
      const zoom = this.map?.getZoom?.();
      return typeof zoom === 'number' ? zoom : 0;
    },

    // Re-read the active style for the zoom the map is now at. Only the legend
    // changes — MapLibre evaluates the zoom expressions itself, so the paint on
    // the map is already right and must not be re-bound here.
    refreshLegend() {
      const styleEntry = this.availableStyles[this.activeStyleIndex];
      if (!styleEntry?._cached) {return;}
      this.activeLegend = extractLegend(styleEntry._cached, this.currentZoom());
    },

    async onBasemapChanged() {
      if (this.stacLayer) {
        await this.stacLayer.readdAfterStyleChange();
      }
      // The new style carries no source of the old one's, and the chip that
      // asked for the outline has not changed. Nor has the place-search card,
      // which is still open over the boundary it was drawn for.
      this.restoreQueryAreas();
      this.$refs?.placeSearch?.restorePreview?.();
      await this._rebuildAreaTools();
    },

    /**
     * Build the drawing or editing mode again after a style change.
     *
     * `map.setStyle` drops every source and layer that was not in the new
     * style, which is all of theirs, and neither borrowed tool watches for it.
     * Without this a reader who changes the base map mid-gesture is left in a
     * mode with nothing on the map to show for it.
     *
     * A shape being reshaped comes back as it stands, and so does the
     * rectangle a chip seeded the drawing with: a reader who is adjusting an
     * area they already have would otherwise watch it disappear. A half-drawn
     * ring does not come back: resuming from half a ring whose drawn edges
     * have gone is worse than starting the shape again.
     */
    async _rebuildAreaTools() {
      // Nothing still loading belongs to the new style: its sources and layers
      // would go onto the map the old style's tool was armed for.
      this._areaToolGeneration += 1;
      if (this.editing) {
        const shape = this._editShape;
        const format = this._editFormat;
        this.stopAreaEdit({ emitEnded: false });
        await this.startAreaEdit(shape, format);
        return;
      }
      if (this.drawing) {
        const tool = this.drawingTool;
        const bbox = this._drawBbox;
        this.stopAreaDraw();
        this.startAreaDraw(bbox, tool);
      }
    },

    _setupClickInteraction() {
      const childrenLayerIds = this.stacLayer.getChildrenLayerIds();
      if (childrenLayerIds.length === 0) {return;}

      for (const layerId of childrenLayerIds) {
        this.map.on('mouseenter', layerId, () => {
          this.map.getCanvas().style.cursor = 'pointer';
        });
        this.map.on('mouseleave', layerId, () => {
          this.map.getCanvas().style.cursor = '';
        });
      }

      this.map.on('click', (e) => {
        this.selection = null;

        const features = this.map.queryRenderedFeatures(e.point, {
          layers: childrenLayerIds,
        });

        if (features.length === 0) {return;}

        this.$refs.target.style.left = e.point.x + 'px';
        this.$refs.target.style.top = e.point.y + 'px';

        const items = this.children?.isItemCollection
          ? this.children.features
          : this.children?.collections;

        if (!items) {return;}

        const seen = new Set();
        const matched = [];
        for (const f of features) {
          const idx = f.properties._stacIndex;
          if (idx != null && !seen.has(idx) && items[idx]) {
            seen.add(idx);
            matched.push(items[idx]);
            if (matched.length >= 5) {break;}
          }
        }

        if (matched.length > 0) {
          this.selection = {
            target: this.$refs.target,
            type: this.children.isCollectionCollection ? 'collections' : 'items',
            children: matched,
          };
        }
      });
    },

    // The footprints over a server mosaic are a way into the items: a click
    // opens the scene the reader pointed at. The outlines mark up imagery the
    // page already shows, so this is bound whether or not the page wants the
    // children popover, and it is bound once however many mirrors are read.
    // The footprint tier binds its handlers when it appears, and appears again
    // on every redraw. These keep one set of handlers per map.
    _resetFootprintInteraction() {
      this._footprintCursorLayers = new Set();
      this._footprintClickBound = false;
      // The scene handlers belong to the same map, and go with it.
      this._sceneInteractionBound = false;
    },

    _setupFootprintInteraction() {
      const layerIds = this.stacLayer?.getMosaicFootprintLayerIds?.() ?? [];
      if (layerIds.length === 0) {return;}

      for (const layerId of layerIds) {
        if (this._footprintCursorLayers.has(layerId)) {continue;}
        this._footprintCursorLayers.add(layerId);
        this.map.on('mouseenter', layerId, () => {
          this.map.getCanvas().style.cursor = 'pointer';
        });
        this.map.on('mouseleave', layerId, () => {
          this.map.getCanvas().style.cursor = '';
        });
      }

      if (this._footprintClickBound) {return;}
      this._footprintClickBound = true;
      this.map.on('click', (e) => {
        // A scene search showing its answer owns the click: the result under
        // the pointer is added or removed, and the item page is not opened
        // from under it. See _setupSceneInteraction.
        if (this._sceneFeaturesAt(e.point).length > 0) {return;}
        // Read the layer ids at click time: a later draw owns different ones.
        const ids = this.stacLayer?.getMosaicFootprintLayerIds?.() ?? [];
        if (ids.length === 0) {return;}
        const features = this.map.queryRenderedFeatures(e.point, { layers: ids });
        // The topmost feature, as the children popover takes it. Where scenes
        // overlap, that is the one drawn over the others.
        this.openStacItem(features[0]?.properties?._itemUrl);
      });
    },

    // The scene-search answer on the map. A click on a footprint does what
    // that scene's card does, and a hover highlights it in both places;
    // cng-map-widgets#23 settles that the click acts on the TOP result under
    // the pointer, which the panel resolves from its own list order.
    //
    // Bound once per map, over layer ids read at event time: each search
    // replaces the layers, and a handler that captured them would go stale.
    _setupSceneInteraction() {
      if (this._sceneInteractionBound) {return;}
      this._sceneInteractionBound = true;
      this.map.on('mousemove', (e) => {
        // Nothing to hover and nothing to tell a panel about while no answer
        // is on the map: without this, every pixel of mouse movement for the
        // rest of the page view emits a new `scene-hover` array, rippling a
        // reactive prop down through Catalog and ParquetViewer for nothing.
        // Also where the tier's own `mouseenter`/`mouseleave` own the cursor
        // and this must not touch it — see the comment this replaces.
        if ((this.stacLayer?.getSceneFootprintLayerIds?.() ?? []).length === 0) {return;}
        const ids = this._sceneFeaturesAt(e.point);
        this.$emit('scene-hover', ids);
        this.map.getCanvas().style.cursor = ids.length > 0 ? 'pointer' : '';
      });
      this.map.on('mouseout', () => { this.$emit('scene-hover', []); });
      this.map.on('click', (e) => {
        const ids = this._sceneFeaturesAt(e.point);
        if (ids.length > 0) {this.$emit('scene-click', ids);}
      });
    },

    // The ids of the scenes whose footprint covers a point of the screen.
    _sceneFeaturesAt(point) {
      const layerIds = this.stacLayer?.getSceneFootprintLayerIds?.() ?? [];
      if (layerIds.length === 0) {return [];}
      const features = this.map.queryRenderedFeatures(point, { layers: layerIds });
      return [...new Set(features.map(feature => feature.properties?.id).filter(Boolean))];
    },

    // --- What the scene-search panel asks of the map -----------------------

    setSceneFootprints(geojson) {
      if (!this.stacLayer) {return;}
      this.stacLayer.setSceneFootprints(geojson);
      // The footprint tier over a mosaic draws the same items in the same
      // colour. One set of outlines at a time, so the answer is readable.
      this.stacLayer.setMosaicFootprintsVisible(!geojson?.features?.length);
      this._setupSceneInteraction();
    },

    // "Zoom to" in the layer panel, for a layer that declares its own extent.
    zoomToLayer(layer) {
      if (!Array.isArray(layer?.bbox)) {return;}
      this.zoomToBbox(layer.bbox, 'EPSG:4326');
    },

    addSceneLayer(scene) {
      if (!this.stacLayer) {throw new Error('The map has no layer to add a scene to');}
      return this.stacLayer.addSceneLayer(scene);
    },

    hasSceneLayer(id) {
      return Boolean(this.stacLayer?.hasSceneLayer?.(id));
    },

    // The view as `[west, south, east, north]`, which is what a scene search
    // takes as its area, and what the map-view chip of a data preview holds.
    //
    // MapLibre counts longitude as it is panned, so two pans east report 190
    // and a zoomed-out view reports a span over 360. Normalized here, at the
    // one place the view leaves the map: a box of this shape is a box every
    // reader of it can use. A box that crosses the antimeridian comes back
    // with its west edge east of its east edge. See normalizeBbox.
    // A camera in flight reports the frame it is on, not where it is going. A
    // query built from such a frame answers about a view the reader never saw,
    // and the page opens with an animated fit, so the last view that settled is
    // the honest answer until the next one does.
    getBoundsArray() {
      if (this._settledBounds && this.map?.isMoving?.()) {return this._settledBounds;}
      return this.readBounds();
    },

    readBounds() {
      const bounds = this.map?.getBounds?.();
      if (!bounds) {return null;}
      return normalizeBbox([bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()]);
    },

    removeSceneLayer(id) {
      return Boolean(this.stacLayer?.removeSceneLayer(id));
    },

    clearSceneLayers() {
      this.stacLayer?.clearSceneLayers();
    },

    // Navigate to an item's own page. The URL comes from the `self` link of a
    // mirror row, so the store resolves it the way it resolves any other link
    // of this catalog: inside the catalog where it belongs there, and through
    // the external route where it does not.
    openStacItem(url) {
      if (!url) {return;}
      const path = this.$store?.getters?.toBrowserPath?.(url);
      if (!path) {return;}
      this.$router?.push(path);
    },

    _addExpandControl() {
      if (!this.map) {return;}
      const vm = this;
      const ctrl = {
        onAdd() {
          const container = document.createElement('div');
          container.className = 'maplibregl-ctrl maplibregl-ctrl-group';
          // 3D, fit and expand sit with zoom, so the map has one group of view
          // controls and nothing at its top left.
          const terrainBtn = document.createElement('button');
          terrainBtn.type = 'button';
          terrainBtn.className = 'map-terrain-button';
          terrainBtn.addEventListener('click', () => vm.toggle3D());
          container.appendChild(terrainBtn);
          vm._terrainBtn = terrainBtn;
          vm._updateTerrainButton();
          const fitBtn = document.createElement('button');
          fitBtn.type = 'button';
          fitBtn.className = 'map-fit-button';
          fitBtn.title = vm.$t('mapping.fit');
          fitBtn.setAttribute('aria-label', vm.$t('mapping.fit'));
          fitBtn.innerHTML = '<svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 5V2h3M12 5V2H9M2 9v3h3M12 9v3H9"/></svg>';
          fitBtn.addEventListener('click', () => vm.fit());
          container.appendChild(fitBtn);
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.title = 'Expand map';
          btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
          btn.style.display = 'flex';
          btn.style.alignItems = 'center';
          btn.style.justifyContent = 'center';
          btn.addEventListener('click', () => vm.toggleExpand(btn));
          container.appendChild(btn);
          return container;
        },
        onRemove() {}
      };
      this.map.addControl(ctrl, 'top-right');
    },

    // The 3D button names what a click does: 3D in 2D, and 2D in 3D.
    _updateTerrainButton() {
      const btn = this._terrainBtn;
      if (!btn) {return;}
      const label = this.is3D ? this.$t('mapping.terrain.disable') : this.$t('mapping.terrain.enable');
      btn.textContent = this.is3D ? '2D' : '3D';
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.setAttribute('aria-pressed', this.is3D ? 'true' : 'false');
    },

    toggleExpand(btn) {
      this.isExpanded = !this.isExpanded;
      if (btn) {
        btn.title = this.isExpanded ? 'Collapse map' : 'Expand map';
        btn.innerHTML = this.isExpanded
          ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>'
          : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
      }
      this.$nextTick(() => {
        if (this.map) {
          this.map.resize();
        }
      });
    },

    fit() {
      if (this.stacLayer) {
        this.stacLayer.fit();
      }
    },

    resetSelection() {
      this.selection = null;
    },

    getShownData() {
      if (!this.stacLayer) {return null;}
      return this.stacLayer.getVisibleStacReferences();
    },

    // `sourceDefinition` is the file's own PROJJSON when it carries one. It is
    // preferred over the authority code for the same reasons the GeoParquet
    // loader prefers it (see createLonLatTransform): it is self-contained, so
    // it needs no network round-trip and it works for CRSs that have no
    // resolvable code at all — including PROJJSON with no `id`, where
    // `sourceCrs` is only a human-readable name and nothing else can place it.
    async resolveExtent(bbox, sourceCrs, sourceDefinition = null) {
      if (!this.map || !bbox || bbox.length !== 4) {return null;}

      const fromCrs = sourceCrs || 'EPSG:4326';

      if (fromCrs === 'EPSG:4326') {
        return [[bbox[0], bbox[1]], [bbox[2], bbox[3]]];
      }

      if (sourceDefinition) {
        const transform = createLonLatTransform(fromCrs, sourceDefinition);
        if (transform) {
          try {
            return [transform.forward([bbox[0], bbox[1]]), transform.forward([bbox[2], bbox[3]])];
          } catch (e) {
            console.warn('CRS transform failed', e);
            return null;
          }
        }
      }

      if (fromCrs !== 'EPSG:3857') {
        await ensureCrsDefinition(fromCrs);
      }

      try {
        const sw = proj4(fromCrs, 'EPSG:4326', [bbox[0], bbox[1]]);
        const ne = proj4(fromCrs, 'EPSG:4326', [bbox[2], bbox[3]]);
        return [sw, ne];
      } catch (e) {
        console.warn('CRS transform failed', e);
        return null;
      }
    },

    pulseExtent(bounds) {
      if (!this.map || !bounds) {return;}

      const sourceId = 'pulse-extent-' + Date.now();
      const fillLayerId = sourceId + '-fill';
      const lineLayerId = sourceId + '-line';

      const sw = bounds[0];
      const ne = bounds[1];

      const width = Math.abs(ne[0] - sw[0]);
      const height = Math.abs(ne[1] - sw[1]);
      const zoom = this.map.getZoom();
      const tooSmall = width < 0.001 && height < 0.001 && zoom > 10;

      let geojson;
      if (tooSmall) {
        const center = [(sw[0] + ne[0]) / 2, (sw[1] + ne[1]) / 2];
        geojson = {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: center },
          properties: {},
        };
      } else {
        geojson = {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [[
              [sw[0], sw[1]],
              [ne[0], sw[1]],
              [ne[0], ne[1]],
              [sw[0], ne[1]],
              [sw[0], sw[1]],
            ]],
          },
          properties: {},
        };
      }

      this.map.addSource(sourceId, { type: 'geojson', data: geojson });

      if (tooSmall) {
        this.map.addLayer({
          id: fillLayerId,
          type: 'circle',
          source: sourceId,
          paint: {
            'circle-radius': 8,
            'circle-color': 'rgba(255, 200, 0, 0.7)',
            'circle-stroke-color': 'rgba(200, 150, 0, 0.8)',
            'circle-stroke-width': 2,
          },
        });
      } else {
        this.map.addLayer({
          id: fillLayerId,
          type: 'fill',
          source: sourceId,
          paint: {
            'fill-color': 'rgba(255, 200, 0, 0.1)',
          },
        });
        this.map.addLayer({
          id: lineLayerId,
          type: 'line',
          source: sourceId,
          paint: {
            'line-color': 'rgba(255, 200, 0, 0.8)',
            'line-width': 3,
          },
        });
      }

      const duration = 8000;
      const start = Date.now();
      const map = this.map;

      const interval = setInterval(() => {
        const elapsed = Date.now() - start;
        if (elapsed >= duration || !map) {
          clearInterval(interval);
          try {
            if (map.getLayer(fillLayerId)) {map.removeLayer(fillLayerId);}
            if (map.getLayer(lineLayerId)) {map.removeLayer(lineLayerId);}
            if (map.getSource(sourceId)) {map.removeSource(sourceId);}
          } catch { /* map may be gone */ }
          return;
        }
        const phase = (elapsed / 800) * Math.PI;
        const pulse = 0.4 + 0.5 * Math.abs(Math.sin(phase));
        try {
          if (tooSmall) {
            map.setPaintProperty(fillLayerId, 'circle-color', `rgba(255, 200, 0, ${pulse})`);
            map.setPaintProperty(fillLayerId, 'circle-radius', 6 + 3 * Math.abs(Math.sin(phase)));
          } else {
            map.setPaintProperty(fillLayerId, 'fill-color', `rgba(255, 200, 0, ${pulse * 0.15})`);
            map.setPaintProperty(lineLayerId, 'line-color', `rgba(255, 200, 0, ${pulse})`);
            map.setPaintProperty(lineLayerId, 'line-width', 2 + 2 * Math.abs(Math.sin(phase)));
          }
        } catch { /* ignore */ }
      }, 50);
    },

    async zoomToBbox(bbox, sourceCrs, sourceDefinition = null) {
      if (!this.map) {return;}
      const bounds = await this.resolveExtent(bbox, sourceCrs, sourceDefinition);
      if (!bounds) {return;}

      try {
        this.map.fitBounds(bounds, { padding: 50, maxZoom: 18 });
      } catch (e) {
        console.warn('Map fitBounds failed', e);
        return;
      }

      this.pulseExtent(bounds);
    },

    // A query starts in the data preview. The map drops its old data until the answer comes.
    clearForQuery() {
      this.stacLayer?.clearForQuery?.();
    },

    // The query failed, so the map shows what it showed before.
    async restoreAfterQuery() {
      await this.stacLayer?.restoreAfterQuery?.();
      this.refreshAfterQuery();
    },

    // The rows a data preview holds changed: a new query, or a scroll that
    // appended a batch. The layer decides whether they go on the map; see
    // setQueryRows, which is where the "Show on map" opt-in lives.
    async setQueryRows(format, payload) {
      if (!this.stacLayer?.setQueryRows) {return;}
      this.queryDrawing = true;
      try {
        await this.stacLayer.setQueryRows(format, payload);
      } finally {
        this.queryDrawing = false;
      }
      this.refreshAfterQuery();
    },

    // The attribute names the collection's styles paint by, so a data preview
    // can carry exactly those properties on the features it hands over.
    queryStyleFields() {
      return this.stacLayer?.styleFields?.() ?? [];
    },

    // "Zoom to results" in a data preview. Returns whether the map moved.
    zoomToQueryResult() {
      return Boolean(this.stacLayer?.zoomToQueryResult?.());
    },

    // The map has come to rest. "Current extent" captures what it shows, and
    // a camera in flight shows the frame it is on rather than where it is
    // going, so the last view that settled is what that capture falls back to.
    onMapSettled() {
      this._settledBounds = this.readBounds();
      for (const handler of this._settledHandlers) {
        try {
          handler(this._settledBounds);
        } catch (err) {
          console.warn('MapView: a settle handler failed', err);
        }
      }
    },

    /**
     * Hear about every view the camera comes to rest in. Returns the function
     * that stops hearing about it.
     *
     * A preview whose extent filter follows the map needs this: the filter is
     * local arithmetic over the working copy, so it can answer every move, and
     * a reader who pans expects the table to follow. The subscription outlives
     * the map itself, because the page may build another.
     */
    onSettled(handler) {
      if (typeof handler !== 'function') {return () => {};}
      this._settledHandlers.add(handler);
      return () => this._settledHandlers.delete(handler);
    },

    /**
     * Outline the area a data preview filters by, for as long as its chip is
     * in effect. `ring` is closed lon/lat positions, or null for none.
     * `origin` is where the ring came from: 'extent' for a captured view,
     * which draws inset, or 'area' for a hand-drawn shape, which draws
     * exactly where it was drawn (see maps/QueryAreaOverlay). One overlay per
     * preview, so both previews can show their own.
     *
     * `geometry` is the whole shape when the area is more than one ring — the
     * boundary of a place, with its islands and its holes — and null when the
     * ring is the shape.
     */
    setQueryArea(format, ring, origin = 'extent', geometry = null) {
      if (ring) {this._areaRings.set(format, { ring, origin, geometry });}
      else {this._areaRings.delete(format);}
      if (!this.map) {return;}
      // The editor draws this very area, with handles. Drawing it again
      // underneath would put two outlines over one shape, and every edit would
      // do it again. The chip keeps its area; `stopAreaEdit` puts the outline
      // back from it.
      if (this._editFormat === format) {return;}
      this._areaOverlays ??= new Map();
      let overlay = this._areaOverlays.get(format);
      if (!overlay) {
        if (!ring) {return;}
        overlay = new QueryAreaOverlay(this.map, { sourceId: `query-area-${format}` });
        this._areaOverlays.set(format, overlay);
      }
      overlay.setRing(ring, origin, geometry);
    },

    // The map this drew on is going away with its style.
    clearQueryAreas() {
      for (const overlay of this._areaOverlays?.values() ?? []) {overlay.destroy();}
      this._areaOverlays = null;
    },

    // A new map carries none of the old one's sources, and the chips that
    // asked for these outlines are still as they were.
    restoreQueryAreas() {
      for (const [format, { ring, origin, geometry }] of this._areaRings) {
        this.setQueryArea(format, ring, origin, geometry ?? null);
      }
    },

    // The rows of a result are layers the map gained after the outlines, so
    // they draw over them. The area a query filters by must stay visible over
    // its own answer, or the reader cannot check the answer against it.
    raiseQueryAreas() {
      for (const overlay of this._areaOverlays?.values() ?? []) {overlay.raise();}
      // The boundary of a place the reader is still deciding about is the same
      // kind of thing, and the rows would cover it too.
      this.$refs?.placeSearch?.raisePreview?.();
    },

    // --- Drawing an area to filter by -------------------------------------

    /**
     * Put the map into the drawing mode of a data preview.
     *
     * `tool` is `'rectangle'` for a drag, which is a box the reader pulls out
     * with one gesture, or `'polygon'` for a shape they click corner by corner.
     * `bbox` shows the rectangle a chip already holds, so editing one starts
     * from what it is rather than from nothing; a polygon starts empty, because
     * a half-drawn ring is a worse place to resume from than a clean one.
     *
     * The shape comes back as `area-drawn` — a lon/lat box for the rectangle,
     * and a GeoJSON Polygon for the polygon — and Escape as `draw-cancel`.
     * Either way the mode ends here.
     */
    startAreaDraw(bbox = null, tool = 'rectangle') {
      if (!this.map) {return;}
      this.stopAreaDraw();
      this.drawing = true;
      this.drawingTool = tool;
      // Kept so a style change can arm the tool again over the same rectangle.
      this._drawBbox = bbox;
      if (tool === 'polygon') {
        this._startPolygonDraw();
        return;
      }
      this._draw = new BboxDrawInteraction(this.map, (extent) => {
        this.stopAreaDraw();
        // Normalized like the view, so a rectangle drawn across the
        // antimeridian is the strip the reader dragged and not its complement.
        this.$emit('area-drawn', normalizeBbox(extent));
      }, {
        requireShift: false,
        onCancel: () => {
          this.stopAreaDraw();
          this.$emit('draw-cancel');
        },
      });
      if (bbox) {this._draw.setExtent(bbox);}
    },

    /**
     * The polygon tool, from cng-map-widgets: a click per corner, a
     * double-click or Enter to close, Escape to give up.
     *
     * Loaded on demand (see utils/areaTools.js), so the arming is a tick or two
     * behind the click that asked for it — on a cold cache, longer than that. A
     * reader who changes their mind in that window has already left the mode,
     * and `drawing` says so: the tool is taken straight down again rather than
     * arming a map nobody is drawing on. `drawArming` is the other side of the
     * same window: until the tool is armed the hint says the map is getting
     * ready rather than inviting corners nothing is there to receive.
     *
     * The tool is kept out of Vue's reactivity. It holds MapLibre sources,
     * layers and canvas listeners, and a proxy around those is both pointless
     * and a way to have the renderer walk a live map on every change.
     */
    async _startPolygonDraw() {
      const generation = this._areaToolGeneration;
      const map = this.map;
      let tools;
      // Said on the map while the module is on its way: the mode is on, and
      // the corners cannot be taken yet.
      this.drawArming = true;
      this.areaToolError = false;
      try {
        tools = await loadAreaTools();
      } catch (e) {
        // A failure that lands after the arming it belongs to has been
        // replaced says nothing: the mode it would end is somebody else's.
        if (this._areaToolGeneration !== generation) {return;}
        console.warn('Failed to load the polygon drawing tool', e);
        this.areaToolError = true;
        this.stopAreaDraw();
        this.$emit('draw-cancel');
        return;
      }
      if (!this.drawing || this.map !== map
        || this._areaToolGeneration !== generation) {return;}
      this.drawArming = false;
      const draw = markRaw(tools.createDrawTool(this.map, {
        tools: ['polygon'],
        id: 'query-area-draw',
        names: { drawn: this.$t('query.chips.drawnArea') },
      }));
      this._draw = {
        destroy: () => {
          draw.disarm();
          draw.remove();
        },
      };
      draw.on('area', ({ area }) => {
        this.stopAreaDraw();
        this.$emit('area-drawn', areaShape(area));
      });
      // The tool disarms itself when the reader presses Escape, and says so
      // either way. Both end the mode, so the chip bar stops offering to cancel
      // a drawing that is over.
      //
      // The end of the mode waits a microtask, because the tool also disarms
      // itself as it finishes a shape: `finishPolygon` in @cngeo/maplibre calls
      // `disarm()` and emits the shape after it. Taking the tool down inside
      // that disarm clears the listener the shape was about to reach, and the
      // reader's polygon went nowhere — the page saw a cancel and no geometry.
      // By the time this runs, a finished shape has already ended the mode
      // itself, and there is nothing here to do.
      const cancel = () => {
        queueMicrotask(() => {
          if (!this.drawing) {return;}
          this.stopAreaDraw();
          this.$emit('draw-cancel');
        });
      };
      draw.on('cancel', cancel);
      draw.on('disarmed', cancel);
      draw.arm('polygon');
    },

    // --- Reshaping the area a chip already holds ---------------------------

    /**
     * Put the map into the editing mode: the area's outline gains a handle at
     * every corner and a smaller one at every midpoint, so the reader drags a
     * vertex, inserts one by dragging a midpoint, and deletes one by
     * double-clicking it.
     *
     * `shape` is the GeoJSON Polygon or MultiPolygon the chip holds, and
     * `format` names the preview that owns it, so its static outline comes off
     * while the editor draws its own — two outlines over one area read as two
     * areas.
     *
     * Every edit comes back as `area-edited` with the reshaped geometry, and
     * `edit-ended` says the mode is over.
     *
     * The editor reshapes the exterior ring of one part of the shape alone.
     * Holes and every other part are carried through untouched rather than
     * dropped, which is the honest half of that limitation; the menu entry says
     * so in words, because a reader dragging the coast of the mainland should
     * not have to discover that the islands did not follow.
     *
     * Which part that is comes from `@cngeo/maplibre`, which takes the exterior
     * ring of the most vertices. The chip's own `ring` — what the outline draws
     * and `areaShapeFields` writes — is the ring of the greatest enclosed
     * ground instead, so on a boundary whose biggest part is not its most
     * detailed one the reader can be offered a different part from the one the
     * outline emphasises. Both are parts of the shape they picked, so nothing
     * is lost; aligning the two means a change in that library.
     */
    async startAreaEdit(shape, format = null) {
      if (!this.map || !shape) {return;}
      this.stopAreaDraw();
      this.stopAreaEdit({ emitEnded: false });
      this.editing = true;
      this.areaToolError = false;
      this._armEditEscape();
      this._editFormat = format;
      // Kept so a style change can build the handles again on the same shape.
      this._editShape = shape;
      // The chip's own outline comes off for as long as the editor's is on.
      if (format !== null) {this._hideQueryArea(format);}
      const generation = this._areaToolGeneration;
      const map = this.map;
      let tools;
      try {
        tools = await loadAreaTools();
      } catch (e) {
        // As in the drawing mode: a failure for an arming that has already
        // been replaced must not end the mode that replaced it.
        if (this._areaToolGeneration !== generation) {return;}
        console.warn('Failed to load the shape editor', e);
        this.areaToolError = true;
        this.stopAreaEdit();
        return;
      }
      if (!this.editing || this.map !== map
        || this._areaToolGeneration !== generation) {return;}
      // A name and a geometry are all the editor reads of an area; it builds
      // the edited one itself, lineage and all.
      const tool = markRaw(tools.createEditTool(
        this.map,
        { name: this.$t('query.chips.drawnArea'), geometry: shape },
        { id: 'query-area-edit' },
      ));
      this._edit = tool;
      tool.on('change', ({ area }) => {
        const edited = areaShape(area);
        if (edited) {this._editShape = edited;}
        this._onEdited(edited);
      });
    },

    /**
     * One edit landed. Coalesced, because a reader reshaping a boundary drags
     * one vertex after another and each edit re-filters the working copy and
     * redraws the table under them. The last edit is never dropped: leaving the
     * mode flushes whatever is still waiting.
     */
    _onEdited(shape) {
      if (!shape) {return;}
      this._pendingEdit = shape;
      clearTimeout(this._editTimer);
      this._editTimer = setTimeout(() => this._flushEdit(), EDIT_DEBOUNCE_MS);
    },

    _flushEdit() {
      clearTimeout(this._editTimer);
      this._editTimer = null;
      const shape = this._pendingEdit;
      this._pendingEdit = null;
      if (shape) {this.$emit('area-edited', shape);}
    },

    /**
     * Leave the editing mode. `emitEnded` is false where the caller is already
     * tearing the map down and nothing is left to tell.
     */
    stopAreaEdit({ emitEnded = true } = {}) {
      const wasEditing = this.editing;
      this.editing = false;
      this._disarmEditEscape();
      // Any editor still loading was armed for the mode that ends here.
      this._areaToolGeneration += 1;
      this._flushEdit();
      const tool = this._edit;
      this._edit = null;
      if (tool) {
        try {
          tool.remove();
        } catch (e) {
          console.warn('Failed to end the editing mode', e);
        }
      }
      const format = this._editFormat;
      this._editFormat = null;
      this._editShape = null;
      // The chip's outline goes back on, from the ring the chip now holds.
      if (format !== null) {this.setQueryArea(format, ...this._queryAreaArgs(format));}
      if (wasEditing && emitEnded) {this.$emit('edit-ended');}
    },

    /**
     * Escape leaves the editing mode, as it leaves the drawing one.
     *
     * On the document, like BboxDrawInteraction's: the reader's focus may be on
     * the canvas, on the chip bar, or on the table, and the way out of a mode
     * must not depend on which. The handles themselves have no key handling of
     * their own, so without this and the "Done" button the mode could only be
     * ended from the chip's menu — which a reader who reached it from the place
     * search has never seen.
     *
     * The ending is immediate: a keypress is nothing like the editor's own
     * disarm-then-emit, which is why the drawing mode defers (see
     * `_startPolygonDraw`). The last edit is flushed by `stopAreaEdit` either
     * way, so the shape the reader just dragged still reaches the chip.
     */
    _armEditEscape() {
      if (this._editKeyHandler) {return;}
      this._editKeyHandler = (e) => {
        if (e.key !== 'Escape' || !this.editing) {return;}
        this.stopAreaEdit();
      };
      document.addEventListener('keydown', this._editKeyHandler);
    },

    _disarmEditEscape() {
      if (!this._editKeyHandler) {return;}
      document.removeEventListener('keydown', this._editKeyHandler);
      this._editKeyHandler = null;
    },

    // The outline of one preview, taken off the map but not forgotten: the
    // chip still holds the area, and `stopAreaEdit` puts it back.
    _hideQueryArea(format) {
      this._areaOverlays?.get(format)?.setRing(null);
    },

    // What `setQueryArea` would be called with for the area a preview holds now.
    _queryAreaArgs(format) {
      const held = this._areaRings.get(format);
      return [held?.ring ?? null, held?.origin ?? 'extent', held?.geometry ?? null];
    },

    stopAreaDraw() {
      this.drawing = false;
      this.drawingTool = null;
      this.drawArming = false;
      this._drawBbox = null;
      // Any tool still loading was armed for the mode that ends here.
      this._areaToolGeneration += 1;
      if (!this._draw) {return;}
      const draw = this._draw;
      this._draw = null;
      try {
        draw.destroy();
      } catch (e) {
        console.warn('Failed to end the drawing mode', e);
      }
    },

    // --- Linking the rows of a preview to the shapes on the map ------------

    // Mark the shape of one row, by the feature id the loaders give a row.
    setQueryFeatureHover(id) {
      this.stacLayer?.setQueryFeatureHover?.(id ?? null);
    },

    // The pointer moved over the map. While a query draws, say which of its
    // rows is under the pointer, so the table can mark it. Throttled: a
    // mousemove fires per pixel, and each one would otherwise ripple a
    // reactive prop down to the table.
    onQueryPointerMove(e) {
      const layerIds = this.stacLayer?.queryLayerIds?.() ?? [];
      if (layerIds.length === 0) {
        this.emitFeatureHover(null);
        return;
      }
      const now = Date.now();
      if (now - (this._lastFeatureHover ?? 0) < FEATURE_HOVER_MS) {return;}
      this._lastFeatureHover = now;
      const features = this.map.queryRenderedFeatures(e.point, { layers: layerIds });
      const id = features.find(feature => feature.id !== undefined)?.id ?? null;
      this.emitFeatureHover(id);
    },

    emitFeatureHover(id) {
      if (id === this._hoveredFeature) {return;}
      this._hoveredFeature = id;
      this.setQueryFeatureHover(id);
      // Which preview the shape belongs to. A page can hold two previews, and
      // a bare id would mark row 4 of the Iceberg table while the pointer is
      // over row 4 of the Parquet one.
      this.$emit('feature-hover', id, this.stacLayer?.queryFormat?.() ?? null);
    },

    // A query can swap tiles for a table, so the layer list and the empty
    // state may have changed.
    refreshAfterQuery() {
      // Before the early return: a result that drew nothing still changed the
      // layers of the map, and the outline belongs on top either way.
      this.raiseQueryAreas();
      if (!this.stacLayer) {return;}
      this.empty = this.stacLayer.isEmpty();
      // Whether the map draws a query result now, for the note next to the
      // "Show on map" box of the data previews.
      this.$emit('query-shown', Boolean(this.stacLayer.isShowingQuery?.()));
      this.$emit('changed', this.getShownData());
    },

    async highlightBbox(bbox, sourceCrs, sourceDefinition = null) {
      const bounds = await this.resolveExtent(bbox, sourceCrs, sourceDefinition);
      if (!bounds) {return;}
      this.pulseExtent(bounds);
    },
  }
};
</script>

<style lang="scss">
@import "maplibre-gl/dist/maplibre-gl.css";

#stac-browser {
  .map-container.expanded .map {
    height: calc(100vh - 30px) !important;
  }

  .map-popover {
    max-width: 400px;
  }

  .map-draw-hint {
    position: absolute;
    z-index: 3;
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    max-width: 80%;
    padding: 4px 10px;
    color: #fff;
    font-size: 0.8125rem;
    text-align: center;
    background: rgba(0, 0, 0, 0.72);
    border-radius: 999px;
  }

  .map-draw-hint-actions {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }

  // The only visible way out of the editing mode, so it is a target worth
  // hitting: a 24px minimum, which is the smallest WCAG 2.2 accepts, and a
  // focus ring, because a reader on the keyboard has to be able to see where
  // the one way out is.
  .map-draw-done {
    flex: none;
    min-width: 2.5rem;
    min-height: 1.5rem;
    padding: 2px 12px;
    color: #000;
    font-size: 0.75rem;
    background: #fff;
    border: 0;
    border-radius: 999px;

    &:hover {
      background: #e9ecef;
    }

    &:focus-visible {
      outline: 2px solid #fff;
      outline-offset: 2px;
    }
  }

  .map-query-spinner {
    position: absolute;
    z-index: 3;
    bottom: 10px;
    left: 10px;
    display: flex;
    padding: 4px;
    background: rgba(255, 255, 255, 0.85);
    border-radius: 50%;
  }

  .popover-target {
    width: 1px;
    height: 1px;
    opacity: 0;
    position: absolute;
    top: -1px;
    left: -1px;
  }

  .popover-children {
    max-height: 500px;
    overflow: auto;
    margin-top: -0.5rem;
    margin-left: -0.75rem;
    margin-right: -0.75rem;
    padding: 0.5rem 0.75rem 0  0.75rem;

    .items, .features, .catalogs {
      margin-bottom: 0 !important;
    }

    .card-columns {
      column-count: 1;
    }
  }
}
</style>
