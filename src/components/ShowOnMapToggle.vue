<template>
  <div v-if="hasTiles" class="show-on-map">
    <div class="form-check">
      <input
        :id="id"
        type="checkbox"
        class="form-check-input"
        :checked="modelValue"
        :aria-describedby="stateId"
        @change="$emit('update:modelValue', $event.target.checked)"
      >
      <label class="form-check-label" :for="id">{{ $t('query.showOnMap') }}</label>
    </div>
    <!-- Every text the note can say is stacked invisibly in the same cell,
         so the note never changes width and the controls beside it hold
         still as the state moves. -->
    <em :id="stateId" class="show-on-map-state text-muted" role="status" aria-live="polite">
      <span class="show-on-map-current">{{ stateText }}</span>
      <span v-for="text in stateTexts" :key="text" class="show-on-map-sample" aria-hidden="true">{{ text }}</span>
    </em>
  </div>
</template>

<script>
import { hasTileAsset, isPmtilesAsset, isTileJsonAsset, isXyzVectorAsset } from '../utils/mapAssets';

let nextId = 0;

// The "Show on map" box next to the query button of a data preview. Set, the
// map draws the result of a query in place of the tiles. Clear, the map keeps
// the tiles. The map draws the tiles first either way, and a note says what the
// map draws now. The box shows only when the assets hold tiles, because without
// tiles the map always draws the table or the file.
export default {
  name: 'ShowOnMapToggle',
  props: {
    modelValue: { type: Boolean, default: false },
    // The map draws a query result now.
    showingQuery: { type: Boolean, default: false },
    // How many rows the preview has for the map: -1 while a run reads them,
    // and null when the preview is not sending any. Without this the note
    // would claim tiles while the layer shows a query with nothing in it.
    drawnRows: { type: Number, default: null },
    assets: { type: Array, required: true },
  },
  emits: ['update:modelValue'],
  data() {
    const n = ++nextId;
    return { id: `show-on-map-${n}`, stateId: `show-on-map-state-${n}` };
  },
  computed: {
    stateText() {
      if (this.modelValue) {
        if (this.drawnRows === -1) {return this.$t('query.loadingRows');}
        // A result on the map with no shape in it is the map's own notice to
        // give, and it gives it with the numbers behind it (see
        // MapView.vectorNoticeText). Two messages about one empty map, one of
        // them countless, is one too many.
        if (this.showingQuery) {return this.$t('query.showingQuery');}
        // Nothing of the read reached the map at all, which is what a failed
        // read leaves behind. The map has no notice for that, so the box says
        // it.
        if (this.drawnRows === 0) {return this.$t('query.nothingToShow');}
      }
      return this.$t(this.allPmtiles ? 'query.showingPmtiles' : 'query.showingTiles');
    },
    // Every string stateText can return, for the width reservation above.
    stateTexts() {
      return [
        this.$t('query.loadingRows'),
        this.$t('query.showingQuery'),
        this.$t('query.nothingToShow'),
        this.$t(this.allPmtiles ? 'query.showingPmtiles' : 'query.showingTiles'),
      ];
    },
    hasTiles() {
      return hasTileAsset(this.assets);
    },
    // The map prefers TileJSON and XYZ tiles to PMTiles, so the box names
    // PMTiles only when no other tiles are present.
    allPmtiles() {
      return this.assets.some(isPmtilesAsset)
        && !this.assets.some(asset => isTileJsonAsset(asset) || isXyzVectorAsset(asset));
    },
  },
};
</script>

<style lang="scss" scoped>
.show-on-map {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.85rem;
  white-space: nowrap;

  .form-check {
    margin: 0;
  }
}

.show-on-map-state {
  display: inline-grid;

  > span {
    grid-area: 1 / 1;
  }
}

.show-on-map-sample {
  visibility: hidden;
}
</style>
