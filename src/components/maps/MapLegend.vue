<template>
  <section class="map-legend glass" :aria-label="$t('mapping.legend.card')">
    <header>
      <label v-if="styles.length > 1" class="style-select">
        <span class="visually-hidden">{{ $t('panel.mapStyle') }}</span>
        <select :value="activeIndex" @change="$emit('select-style', Number($event.target.value))">
          <option v-for="(style, i) in styles" :key="i" :value="i">{{ style.title }}</option>
        </select>
        <BIconChevronExpand aria-hidden="true" />
      </label>
      <b v-else>{{ title || $t('mapping.styles.legend') }}</b>
      <button
        v-if="$slots.layers" type="button" class="card-btn layers-btn" :class="{ on: layersOpen }"
        :aria-expanded="layersOpen ? 'true' : 'false'" :aria-controls="layersId"
        :title="$t('mapping.layers.title')" @click="layersOpen = !layersOpen"
      >
        <BIconLayers aria-hidden="true" />
        <span class="visually-hidden">{{ $t('mapping.layers.title') }}</span>
      </button>
      <button
        v-if="legend.length > 0" type="button" class="card-btn legend-fold" :aria-expanded="open ? 'true' : 'false'"
        :title="open ? $t('mapping.legend.hide') : $t('mapping.legend.show')" @click="open = !open"
      >
        <BIconChevronDown aria-hidden="true" :class="{ shut: !open }" />
        <span class="visually-hidden">{{ open ? $t('mapping.legend.hide') : $t('mapping.legend.show') }}</span>
      </button>
    </header>
    <ul v-if="open && legend.length > 0" class="legend-items" :class="{ one: oneColumn }">
      <li v-for="(item, i) in legend" :key="i">
        <span
          class="legend-swatch" :class="{ 'legend-swatch-line': item.shape === 'line' }"
          :style="{ backgroundColor: item.color }"
        />
        <span class="legend-label">{{ item.label }}</span>
      </li>
    </ul>
    <div v-if="layersOpen && $slots.layers" :id="layersId" class="layers">
      <slot name="layers" />
    </div>
  </section>
</template>

<script>
import BIconChevronDown from '~icons/bi/chevron-down';
import BIconChevronExpand from '~icons/bi/chevron-expand';
import BIconLayers from '~icons/bi/layers';

// A label longer than this takes the whole width of the card.
export const LONG_LABEL = 22;

let uid = 0;

// The one map card, at the bottom left of the map: the style picker, the
// legend of the active style, and the base map and layers behind a button.
// The card is as wide as what it holds.
export default {
  name: 'MapLegend',
  components: {
    BIconChevronDown,
    BIconChevronExpand,
    BIconLayers
  },
  props: {
    title: { type: String, default: '' },
    // [{ color, label, shape }], from extractLegend
    legend: { type: Array, default: () => [] },
    // [{ title }], the styles the map can apply. With more than one, the
    // title is a picker.
    styles: { type: Array, default: () => [] },
    activeIndex: { type: Number, default: 0 }
  },
  emits: ['select-style'],
  data() {
    return {
      open: true,
      layersOpen: false,
      layersId: `map-card-layers-${++uid}`
    };
  },
  computed: {
    // Short lists and long labels read better in one column.
    oneColumn() {
      return this.legend.length < 4 || this.legend.some(item => String(item.label ?? '').length > LONG_LABEL);
    }
  }
};
</script>

<style lang="scss" scoped>
.map-legend {
  position: absolute;
  left: 14px;
  bottom: 14px;
  z-index: 4;
  // As wide as the content, within the map.
  width: max-content;
  min-width: 170px;
  max-width: min(340px, calc(100% - 28px));
  max-height: calc(100% - 72px);
  overflow: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  color: var(--pb-ink);

  header {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  b {
    flex: 1;
    font-size: 0.75rem;
    font-weight: 600;
    margin-right: 8px;
  }
}

.style-select {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  min-width: 0;
  margin: 0 6px 0 -6px;

  select {
    appearance: none;
    // As wide as the chosen style's name, where the browser can size a
    // select to its value. Elsewhere, as wide as the longest name.
    field-sizing: content;
    max-width: 100%;
    min-width: 0;
    padding: 3px 20px 3px 6px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    font-family: inherit;
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--pb-ink);
    text-overflow: ellipsis;
    cursor: pointer;
    transition: background-color 0.15s var(--pb-ease);

    &:hover {
      background: var(--pb-fill);
    }
  }

  // Sits inside the select's right padding, right after the text.
  svg {
    flex: none;
    margin-left: -16px;
    width: 10px;
    height: 10px;
    color: var(--pb-ink-3);
    pointer-events: none;
  }
}

.card-btn {
  // Holds the hidden label, which is positioned.
  position: relative;
  flex: none;
  width: 24px;
  height: 24px;
  border: 0;
  background: none;
  padding: 0;
  color: var(--pb-ink-3);
  display: grid;
  place-items: center;
  border-radius: 6px;

  &:hover,
  &.on {
    color: var(--pb-ink);
    background: var(--pb-fill);
  }

  svg {
    width: 13px;
    height: 13px;
    transition: transform 0.22s var(--pb-ease);

    &.shut {
      transform: rotate(180deg);
    }
  }
}

.legend-items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, max-content));
  gap: 5px 16px;

  &.one {
    grid-template-columns: minmax(0, max-content);
  }

  li {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    font-size: 0.75rem;
    min-width: 0;
  }
}

.legend-label {
  overflow-wrap: anywhere;
  line-height: 1.35;
}

.legend-swatch {
  flex: none;
  width: 10px;
  height: 10px;
  margin-top: 3px;
  border-radius: 2.5px;
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.16);

  &.legend-swatch-line {
    height: 3px;
    margin-top: 6.5px;
    border-radius: 2px;
  }
}

.layers {
  padding-top: 8px;
  border-top: 1px solid var(--pb-line);
}
</style>
