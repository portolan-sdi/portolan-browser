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
        }
        if (map) {
          map.on('mousemove', this.onMove);
          map.on('mouseout', this.clear);
        }
      }
    }
  },
  beforeUnmount() {
    if (this.map) {
      this.map.off('mousemove', this.onMove);
      this.map.off('mouseout', this.clear);
    }
    cancelAnimationFrame(this.frame);
  },
  methods: {
    clear() {
      this.feature = null;
    },
    onMove(event) {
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
        this.feature = null;
        return;
      }
      const layers = this.stacLayer.getDataLayerIds();
      if (layers.length === 0) {
        this.feature = null;
        return;
      }
      let hit;
      try {
        hit = this.map.queryRenderedFeatures(event.point, { layers })[0];
      } catch {
        hit = null;
      }
      this.feature = hit ? summarizeFeature(hit.properties) : null;
      this.point = { x: event.point.x, y: event.point.y };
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
