<template>
  <div v-if="showControl" class="map-layercontrol">
    <button :id="buttonId" class="maplibregl-ctrl maplibregl-ctrl-group layer-btn">
      <b-icon-layers-fill />
    </button>
    <b-popover
      v-if="buttonId" click placement="top" @show="update"
      :target="buttonId" teleport-to="#stac-browser" :boundary-padding="10"
    >
      <div class="layercontrol">
        <section v-if="basemaps && basemaps.length > 1">
          <h5>{{ $t('mapping.layers.base') }}</h5>
          <b-form-radio-group v-model="selectedIndex">
            <b-form-radio v-for="(bm, i) in basemaps" :key="i" :value="i">
              {{ bm.title }}
            </b-form-radio>
          </b-form-radio-group>
        </section>
        <section v-if="overlayLayers.length > 0">
          <h5>{{ $t('mapping.layers.title') }}</h5>
          <ul>
            <li v-for="layer in overlayLayers" :key="layer.id">
              <span class="layer-row">
                <b-form-checkbox
                  :model-value="layer.visible"
                  @update:model-value="toggleOverlay(layer, $event)"
                >
                  {{ layer.title }}
                </b-form-checkbox>
                <!-- A layer that knows its own extent can be gone to. A scene
                     the reader added from the scene search is the case this
                     exists for, and it is the layer panel's half of the
                     interaction cng-map-widgets#23 settles. -->
                <button
                  v-if="layer.bbox" type="button" class="layer-zoom"
                  :aria-label="$t('mapping.layers.zoomTo', { layer: layer.title })"
                  :title="$t('mapping.layers.zoomTo', { layer: layer.title })"
                  @click="$emit('zoom-to-layer', layer)"
                >
                  <b-icon-zoom-in />
                </button>
              </span>
              <!-- A categorical raster is unreadable without the class names,
                   so the swatches sit under the layer they belong to. -->
              <ul v-if="layer.legend && layer.legend.length > 0" class="layer-legend">
                <li v-for="(entry, i) in layer.legend" :key="i">
                  <span class="legend-swatch" :style="{ backgroundColor: entry.color }" />
                  {{ entry.label }}
                </li>
              </ul>
            </li>
            <li v-if="overflowCount > 0" class="layer-overflow">
              {{ $t('mapping.layers.overflow', { count: overflowCount }) }}
            </li>
          </ul>
        </section>
      </div>
    </b-popover>
  </div>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import BIconZoomIn from '~icons/bi/zoom-in';

export default {
  name: 'LayerControl',
  components: {
    BIconZoomIn,
    BPopover: defineAsyncComponent(() => import('bootstrap-vue-next').then(m => m.BPopover)),
  },
  props: {
    map: {
      type: Object,
      default: null,
    },
    basemaps: {
      type: Array,
      default: () => [],
    },
    activeBasemapIndex: {
      type: Number,
      default: 0,
    },
    stacLayer: {
      type: Object,
      default: null,
    },
  },
  emits: ['switch-basemap', 'zoom-to-layer'],
  data() {
    return {
      buttonId: null,
      selectedIndex: this.activeBasemapIndex,
      overlayLayers: [],
      overflowCount: 0,
    };
  },
  computed: {
    showControl() {
      return (this.basemaps && this.basemaps.length > 1) || this.stacLayer;
    },
  },
  watch: {
    map(map) {
      if (map) {
        this.buttonId = 'layer-ctrl-' + Date.now();
      }
    },
    activeBasemapIndex(val) {
      this.selectedIndex = val;
    },
    selectedIndex(newVal, oldVal) {
      if (oldVal !== null && newVal !== oldVal) {
        this.$emit('switch-basemap', newVal);
      }
    },
  },
  methods: {
    update() {
      if (!this.stacLayer) {
        this.overlayLayers = [];
        this.overflowCount = 0;
        return;
      }
      this.overflowCount = this.stacLayer.getCogOverflowCount();
      const footprintIds = this.stacLayer.getFootprintLayerIds();
      const childrenIds = this.stacLayer.getChildrenLayerIds();
      const layers = [];
      if (footprintIds.length > 0) {
        const vis = this.map?.getLayoutProperty(footprintIds[0], 'visibility');
        layers.push({
          id: 'footprint',
          title: this.$t('mapping.layers.footprint'),
          type: 'maplibre',
          visible: vis !== 'none',
          layerIds: footprintIds,
        });
      }
      if (childrenIds.length > 0) {
        const vis = this.map?.getLayoutProperty(childrenIds[0], 'visibility');
        layers.push({
          id: 'children',
          title: this.$t('mapping.layers.title'),
          type: 'maplibre',
          visible: vis !== 'none',
          layerIds: childrenIds,
        });
      }
      // The item footprints over a server mosaic. Their own row, above the
      // asset rows, because they mark up what those rows draw rather than
      // being a dataset of their own. The reader can switch them off: thin as
      // they are, they still sit over the imagery.
      const sceneFootprintIds = this.stacLayer.getMosaicFootprintLayerIds?.() || [];
      if (sceneFootprintIds.length > 0) {
        const vis = this.map?.getLayoutProperty(sceneFootprintIds[0], 'visibility');
        layers.push({
          id: 'mosaic-footprints',
          title: this.$t('mapping.layers.sceneFootprints'),
          type: 'maplibre',
          visible: vis !== 'none',
          layerIds: sceneFootprintIds,
        });
      }
      const assetOverlays = this.stacLayer.getAssetOverlays();
      layers.push(...assetOverlays);
      this.overlayLayers = layers;
    },
    toggleOverlay(layer, visible) {
      if (layer.type === 'deckgl') {
        this.stacLayer.setCogVisible(layer.id, visible);
      } else if (layer.asset) {
        this.stacLayer.setOverlayVisible(layer.id, visible);
      } else {
        const val = visible ? 'visible' : 'none';
        for (const id of layer.layerIds) {
          if (this.map?.getLayer(id)) {
            this.map.setLayoutProperty(id, 'visibility', val);
          }
        }
      }
      layer.visible = visible;
    },
  },
};
</script>

<style lang="scss" scoped>
.map-layercontrol {
  position: absolute;
  z-index: 2;
  left: 10px;
  bottom: 30px;
}

.layer-btn {
  cursor: pointer;
  width: 29px;
  height: 29px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: white;
  border: none;
  padding: 0;
}

.layercontrol {
  max-width: 300px;
  max-height: 500px;
  overflow: auto;
  margin-top: -0.5rem;
  margin-left: -0.75rem;
  margin-right: -0.75rem;
  padding: 0.5rem 0.75rem 0 0.75rem;

  ul {
    list-style: none;
    padding: 0;
    margin: 0;

    li {
      padding-left: 0.5em;
    }

    li.layer-overflow {
      padding-left: 1.75em;
      font-size: 0.8rem;
      font-style: italic;
      opacity: 0.75;
    }
  }

  .layer-row {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }

  .layer-zoom {
    border: none;
    background: none;
    padding: 0 0.15rem;
    line-height: 1;
    color: inherit;
    cursor: pointer;
    opacity: 0.6;

    &:hover,
    &:focus-visible {
      opacity: 1;
    }
  }

  .layer-legend {
    padding-left: 1.75em;

    li {
      display: flex;
      align-items: center;
      gap: 6px;
      padding-left: 0;
      font-size: 0.75rem;
      line-height: 1.6;
      // A class name is catalog text of any length. Clip it so one row cannot
      // stretch the picker past the map.
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
  }

  .legend-swatch {
    display: inline-block;
    width: 12px;
    height: 12px;
    border-radius: 2px;
    border: 1px solid rgba(0, 0, 0, 0.2);
    flex-shrink: 0;
  }
}

h5 {
  font-weight: bold;
  font-size: 1em;
}
</style>
