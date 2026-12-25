import { mapState } from 'vuex';
import maplibregl from 'maplibre-gl';
import { Protocol } from 'pmtiles';
import { markRaw } from 'vue';
import configureBasemap from '../../../basemaps.config';

export const pmtilesProtocol = new Protocol({ metadata: true });
maplibregl.addProtocol('pmtiles', pmtilesProtocol.tile);

const MAPTERHORN_SOURCE_ID = 'mapterhorn-terrain';
const MAPTERHORN_HILLSHADE_ID = 'mapterhorn-hillshade';

export default {
  computed: {
    ...mapState(['buildTileUrlTemplate', 'crossOriginMedia', 'displayGeoTiffByDefault', 'displayPreview', 'displayOverview', 'getMapSourceOptions', 'useTileLayerAsFallback', 'uiLanguage', 'tileServerUrl', 'tileServerFallbackToPmtiles']),
    stacLayerOptions() {
      return {
        displayPreview: this.displayPreview,
        displayOverview: this.displayOverview,
        displayGeoTiffByDefault: this.displayGeoTiffByDefault,
        crossOriginMedia: this.crossOriginMedia,
        tileServerUrl: this.tileServerUrl,
        tileServerFallbackToPmtiles: this.tileServerFallbackToPmtiles,
      };
    },
    hasBasemap() {
      return this.basemaps.length > 0;
    }
  },
  data() {
    return {
      map: null,
      maxZoom: 16,
      basemaps: [],
      activeBasemapIndex: 0,
      isFullScreen: false,
      is3D: false,
    };
  },
  methods: {
    async createMap(element, stac, onfocusOnly = false) {
      this.basemaps = configureBasemap(stac);

      // The map opens on the extent of the STAC object, so it does not show
      // the world for the moment before the layer fits the view. An extent of
      // 300 degrees of longitude or more keeps the world view, as isGlobalBbox
      // in StacMapLayer.js decides, and fit() moves it in later.
      let bbox = typeof stac?.getBoundingBox === 'function' ? stac.getBoundingBox() : null;
      if (Array.isArray(bbox) && bbox.length === 6) {
        bbox = [bbox[0], bbox[1], bbox[3], bbox[4]];
      }
      const start = Array.isArray(bbox) && bbox.length === 4 && bbox.every(Number.isFinite) && Math.abs(bbox[2] - bbox[0]) < 300
        ? { bounds: [[bbox[0], bbox[1]], [bbox[2], bbox[3]]], fitBoundsOptions: { padding: { top: 50, bottom: 50, left: 50, right: 60 }, maxZoom: 16 } }
        : { center: [0, 0], zoom: 1 };

      this.map = markRaw(new maplibregl.Map({
        container: element,
        style: { version: 8, sources: {}, layers: [] },
        ...start,
        attributionControl: false,
        interactive: !onfocusOnly,
        maxTileCacheSize: 300,
      }));

      this.map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'top-right');
      this.map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');

      await new Promise(resolve => {
        if (this.map.isStyleLoaded()) {
          resolve();
        } else {
          this.map.once('style.load', resolve);
        }
      });

      if (this.basemaps.length > 0) {
        this._loadBasemapAsync(this.basemaps[0]);
      }
    },

    _loadBasemapAsync(basemap) {
      const style = basemap.raster ? this.buildRasterStyle(basemap) : basemap.url;
      if (!style) {return;}

      this.map.once('style.load', () => {
        this.addBasemapUnderlay(basemap);
        if (this.is3D) {
          this.enable3D();
        }
        if (typeof this.onBasemapChanged === 'function') {
          // Fire-and-forget by design, but readdAfterStyleChange can reject
          // (e.g. applyGlStyle's map.addLayer) — surface it instead of an
          // unhandled rejection.
          Promise.resolve(this.onBasemapChanged()).catch(console.warn);
        }
      });
      this.map.setStyle(style);
    },

    /**
     * Put a raster source under the basemap style.
     *
     * A hybrid style carries only lines and labels. The imagery goes below the
     * style's first layer, so the lines and the labels stay on top of it.
     *
     * @param {Object} basemap The active basemap options
     */
    addBasemapUnderlay(basemap) {
      const underlay = basemap?.underlay;
      if (!underlay || !this.map || this.map.getSource(underlay.id)) {
        return;
      }
      this.map.addSource(underlay.id, underlay.source);
      // Below the style's first drawn layer, but never below a background:
      // a background paints over the whole viewport, so imagery under one is
      // invisible, with no error and no failing test to say so. A hybrid
      // style carries no background today. The other Portolan styles open
      // with an opaque one, so this cannot rest on the style's goodwill.
      const layers = this.map.getStyle()?.layers ?? [];
      const first = layers.find(layer => layer.type !== 'background')?.id;
      this.map.addLayer({
        id: underlay.id,
        type: 'raster',
        source: underlay.id,
      }, first);
    },

    buildRasterStyle(basemap) {
      return {
        version: 8,
        sources: {
          'raster-basemap': {
            type: 'raster',
            tiles: basemap.tiles,
            tileSize: 256,
            attribution: basemap.attribution || '',
          }
        },
        layers: [{
          id: 'raster-basemap-layer',
          type: 'raster',
          source: 'raster-basemap',
        }],
      };
    },

    async switchBasemap(index) {
      if (index === this.activeBasemapIndex || !this.map) {return;}
      this.activeBasemapIndex = index;
      const basemap = this.basemaps[index];
      if (!basemap) {return;}

      const was3D = this.is3D;

      const style = basemap.raster ? this.buildRasterStyle(basemap) : basemap.url;
      this.map.setStyle(style);

      await new Promise(resolve => { this.map.once('style.load', resolve); });

      // A second choice made while the style was loading supersedes this run.
      // MapLibre resolves this awaiter on the later style's load, so without
      // the check the superseded run adds its underlay to the wrong style and
      // the map fetches imagery nothing draws.
      if (this.activeBasemapIndex !== index) {
        return;
      }

      this.addBasemapUnderlay(basemap);

      if (was3D) {
        this.enable3D();
      }

      if (typeof this.onBasemapChanged === 'function') {
        // See _loadBasemapAsync: catch instead of an unhandled rejection.
        Promise.resolve(this.onBasemapChanged()).catch(console.warn);
      }
    },

    toggle3D() {
      if (this.is3D) {
        this.disable3D();
      } else {
        this.enable3D();
      }
    },

    enable3D() {
      if (!this.map) {return;}

      if (!this.map.getSource(MAPTERHORN_SOURCE_ID)) {
        this.map.addSource(MAPTERHORN_SOURCE_ID, {
          type: 'raster-dem',
          url: 'https://tiles.mapterhorn.com/tilejson.json',
        });
      }

      this.map.setTerrain({ source: MAPTERHORN_SOURCE_ID, exaggeration: 1 });
      this.map.setProjection({ type: 'globe' });

      if (!this.map.getSource(MAPTERHORN_HILLSHADE_ID)) {
        this.map.addSource(MAPTERHORN_HILLSHADE_ID, {
          type: 'raster-dem',
          url: 'https://tiles.mapterhorn.com/tilejson.json',
        });
      }
      if (!this.map.getLayer('hillshade-layer')) {
        this.map.addLayer({
          id: 'hillshade-layer',
          type: 'hillshade',
          source: MAPTERHORN_HILLSHADE_ID,
          layout: { visibility: 'visible' },
          paint: { 'hillshade-shadow-color': '#473B24' },
        }, this.getFirstSymbolLayerId());
      }

      this.map.setSky({
        'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 1, 7, 0],
      });

      this.is3D = true;
    },

    disable3D() {
      if (!this.map) {return;}

      this.map.setTerrain(null);
      this.map.setProjection({ type: 'mercator' });
      this.map.setSky(null);

      if (this.map.getLayer('hillshade-layer')) {
        this.map.removeLayer('hillshade-layer');
      }
      if (this.map.getSource(MAPTERHORN_HILLSHADE_ID)) {
        this.map.removeSource(MAPTERHORN_HILLSHADE_ID);
      }
      if (this.map.getSource(MAPTERHORN_SOURCE_ID)) {
        this.map.removeSource(MAPTERHORN_SOURCE_ID);
      }

      this.is3D = false;
    },

    getFirstSymbolLayerId() {
      if (!this.map) {return undefined;}
      const layers = this.map.getStyle()?.layers;
      if (!layers) {return undefined;}
      for (const layer of layers) {
        if (layer.type === 'symbol') {return layer.id;}
      }
      return undefined;
    },
  }
};
