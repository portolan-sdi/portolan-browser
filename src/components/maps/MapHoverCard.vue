<template>
  <div v-if="feature" class="map-hover-card glass" :style="position" role="status" aria-live="off">
    <b v-if="feature.title">{{ feature.title }}</b>
    <span v-for="row in feature.rows" :key="row.key"><span class="key">{{ row.key }}</span> {{ row.value }}</span>
  </div>
</template>

<script>
// A small card that follows the pointer and lists the first attributes of the
// data feature under it. It reads the rendered features, so it works for
// vector tiles and for GeoParquet drawn as GeoJSON alike.
import { mapState } from 'vuex';
import { summarizeFeature } from '../../utils/hoverFeature';

export default {
  name: 'MapHoverCard',
  props: {
    map: { type: Object, default: null },
    stacLayer: { type: Object, default: null }
  },
  data() {
    return {
      feature: null,
      point: { x: 0, y: 0 }
    };
  },
  computed: {
    ...mapState(['uiLanguage']),
    position() {
      return { left: `${this.point.x}px`, top: `${this.point.y}px` };
    }
  },
  watch: {
    map: {
      immediate: true,
      handler(map, old) {
        if (old) {
          old.off('mousemove', this.onMove);
          old.off('mouseout', this.clear);
          old.off('movestart', this.onMoveStart);
          old.off('moveend', this.onMoveEnd);
        }
        if (map) {
          map.on('mousemove', this.onMove);
          map.on('mouseout', this.clear);
          // A drag slides every feature under a standing pointer, which the
          // card would otherwise flick through. It comes back on moveend.
          map.on('movestart', this.onMoveStart);
          map.on('moveend', this.onMoveEnd);
        }
      }
    }
  },
  beforeUnmount() {
    if (this.map) {
      this.map.off('mousemove', this.onMove);
      this.map.off('mouseout', this.clear);
      this.map.off('movestart', this.onMoveStart);
      this.map.off('moveend', this.onMoveEnd);
    }
    cancelAnimationFrame(this.frame);
  },
  methods: {
    clear() {
      this.feature = null;
      this.hitKey = null;
    },
    onMoveStart() {
      this.moving = true;
      this.clear();
    },
    onMoveEnd() {
      this.moving = false;
    },
    onMove(event) {
      if (this.moving) {
        return;
      }
      // One query per frame at most, however fast the pointer moves.
      this.pending = event;
      if (this.frame) {
        return;
      }
      this.frame = requestAnimationFrame(() => {
        this.frame = null;
        this.update(this.pending);
      });
    },
    update(event) {
      if (!event || !this.map || !this.stacLayer?.getDataLayerIds) {
        this.clear();
        return;
      }
      const layers = this.stacLayer.getDataLayerIds();
      if (layers.length === 0) {
        this.clear();
        return;
      }
      let hit;
      // A basemap switch drops every layer before the layer set reports a
      // change, so the held ids can name layers the style no longer has.
      // MapLibre answers an unknown id with an error event and an empty result
      // for every layer in the call, which the catch below cannot see, so the
      // card dies and the console fills one error per frame. Ask for the
      // layers the style holds right now.
      const present = layers.filter(id => this.map.getLayer(id));
      try {
        hit = present.length ? this.map.queryRenderedFeatures(event.point, { layers: present })[0] : null;
      } catch {
        hit = null;
      }
      this.point = { x: event.point.x, y: event.point.y };
      // The same feature under the pointer keeps the card it already has: a
      // fresh summary object per frame patches the DOM sixty times a second
      // for no change on screen.
      // Only a feature that carries an id can be recognised again. Without one
      // the card is rebuilt, because every feature of the layer would share a
      // key and the card would stick on the first of them.
      const key = hit && hit.id !== undefined && hit.id !== null ? `${hit.layer?.id}\n${hit.id}` : null;
      if (key && this.feature && key === this.hitKey) {
        return;
      }
      this.hitKey = key;
      this.feature = hit ? summarizeFeature(hit.properties, this.uiLanguage) : null;
    }
  }
};
</script>

<style lang="scss" scoped>
.map-hover-card {
  position: absolute;
  z-index: 5;
  pointer-events: none;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-width: 280px;
  font-size: 0.75rem;
  white-space: nowrap;
  border-radius: 9px;
  transform: translate(12px, 12px);
  color: var(--pb-ink);

  b {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  > span {
    font-family: var(--pb-mono);
    font-size: 0.6875rem;
    color: var(--pb-ink-2);
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .key {
    color: var(--pb-ink-3);
  }
}
</style>
