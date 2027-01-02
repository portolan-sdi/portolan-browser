<template>
  <div v-if="showControl" :class="embedded ? 'layer-embedded' : 'map-layercontrol'">
    <button v-if="!embedded" :id="buttonId" class="maplibregl-ctrl maplibregl-ctrl-group layer-btn">
      <b-icon-layers-fill />
    </button>
    <!-- Embedded, the same list renders in place, inside the map card. -->
    <component :is="embedded ? 'div' : 'BPopover'" v-if="embedded || buttonId" v-bind="containerProps" @show="update">
      <div class="layercontrol">
        <section v-if="basemaps && basemaps.length > 1">
          <h5>{{ $t('mapping.layers.base') }}</h5>
          <b-form-radio-group v-model="selectedIndex" :stacked="embedded">
            <b-form-radio v-for="(bm, i) in basemaps" :key="i" :value="i">
              {{ bm.title }}
            </b-form-radio>
          </b-form-radio-group>
        </section>
        <section v-if="overlayLayers.length > 0">
          <h5>{{ $t('mapping.layers.title') }}</h5>
          <ul>
            <li v-for="layer in overlayLayers" :key="layer.id">
              <!-- A layer the metadata already proves the map would refuse is
                   greyed and says why, rather than being switched on to find
                   out. The click is swallowed on the row so the native
                   activation never reaches the checkbox: `aria-disabled`
                   alone would say disabled and still toggle. -->
              <span
                class="layer-row" :class="{ 'layer-refused': Boolean(layer.refusal) }"
                :title="refusalReason(layer) || undefined"
                @click.capture="blockRefused(layer, $event)"
              >
                <b-form-checkbox
                  :model-value="layer.visible"
                  :aria-disabled="layer.refusal ? 'true' : undefined"
                  :aria-describedby="layer.refusal ? refusalId(layer) : undefined"
                  @update:model-value="toggleOverlay(layer, $event)"
                >
                  {{ layer.title }}
                </b-form-checkbox>
                <!-- The `title` above is a mouse tooltip and nothing more: the
                     accessible-description computation reads `title` off the
                     element itself and never from an ancestor. So the reason is
                     rendered here too and pointed at from the checkbox, the way
                     ShowOnMapToggle.vue describes its own state. -->
                <span v-if="layer.refusal" :id="refusalId(layer)" class="visually-hidden">
                  {{ refusalReason(layer) }}
                </span>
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
    </component>
  </div>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import BIconZoomIn from '~icons/bi/zoom-in';
import { formatCount } from '../../utils/format.js';

// One counter for the page: two layer controls (the map card's embedded list
// and a popover) can be mounted at once, and their hidden reason notes must
// not collide on an id.
let nextInstanceId = 0;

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
    // Render the list in place, without the button and the popover.
    embedded: {
      type: Boolean,
      default: false,
    },
    // Counts the changes the layer has made to its layer set. The layer itself
    // is markRaw, so a watcher cannot see inside it: embedded, where no popover
    // reopens to refresh the list, this is what says the list is stale.
    layerRevision: {
      type: Number,
      default: 0,
    },
  },
  emits: ['switch-basemap', 'zoom-to-layer'],
  data() {
    return {
      instanceId: nextInstanceId++,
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
    containerProps() {
      if (this.embedded) {
        return {};
      }
      return { click: true, placement: 'top', target: this.buttonId, teleportTo: '#stac-browser', boundaryPadding: 10 };
    },
  },
  watch: {
    stacLayer() {
      if (this.embedded) {
        this.update();
      }
    },
    layerRevision() {
      if (this.embedded) {
        this.update();
      }
    },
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
  mounted() {
    if (this.embedded) {
      this.update();
    }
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
    // A document-unique id for the row's hidden reason, so the checkbox can
    // name it in `aria-describedby`. A layer id holds colons and slashes from
    // the asset key, which an IDREF tolerates but a selector does not, so it
    // is reduced to id-safe characters and scoped to this control's instance.
    refusalId(layer) {
      return `layer-refusal-${this.instanceId}-${String(layer.id).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    },
    // Why the map will not draw this layer, in the reader's language, or ''
    // when nothing refused it. The wording deliberately differs from the
    // panel's readiness notice: that one describes a collection's chunking,
    // this one states that one row cannot be drawn and why.
    refusalReason(layer) {
      const refusal = layer.refusal;
      if (!refusal) {
        return '';
      }
      if (refusal.reason === 'heavy') {
        return this.$t('readiness.refusal.heavy', {
          factor: formatCount(Math.round(refusal.factor), this.$i18n?.locale),
        });
      }
      if (refusal.reason === 'codec') {
        return this.$t('readiness.refusal.codec', { codec: refusal.codec });
      }
      return this.$t('readiness.refusal.grid');
    },
    // Keeps the checkbox focusable — a keyboard reader needs to reach the row
    // to hear the reason — while refusing the activation a click or a space
    // would otherwise make. `change` never fires once the click is prevented.
    blockRefused(layer, event) {
      if (layer.refusal) {
        event.preventDefault();
      }
    },
    toggleOverlay(layer, visible) {
      if (layer.refusal) {return;}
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

// Inside the map card the list takes the card's width and padding.
.layer-embedded .layercontrol {
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  font-size: 0.8125rem;

  section + section {
    margin-top: 10px;
  }

  h5 {
    margin: 0 0 4px;
    font-size: 0.6875rem;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
    color: var(--pb-ink-3);
  }

  ul li {
    padding-left: 0;
  }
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

  // A row the map will not draw. Greyed, and the cursor says so before the
  // click is swallowed.
  .layer-refused {
    opacity: 0.55;
    cursor: not-allowed;

    :deep(.form-check-input),
    :deep(.form-check-label) {
      cursor: not-allowed;
    }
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
