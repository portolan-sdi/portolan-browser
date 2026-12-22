<template>
  <div class="split-layout" :class="{ wide: wide }">
    <section class="panel" :aria-label="panelLabel">
      <slot name="panel" />
    </section>
    <section ref="stage" class="stage" :aria-label="stageLabel" :style="drawerStyle">
      <div class="stage-main">
        <slot name="stage" />
      </div>
      <!-- Drag the line between the map and the table, or focus it and use
           the arrow keys, to share the height between them. -->
      <div
        v-if="$slots.drawer" class="drawer-resizer" role="separator" tabindex="0"
        aria-orientation="horizontal" :aria-label="$t('panel.resizeTable')"
        :aria-valuenow="drawerHeight" :aria-valuemin="MIN_DRAWER" :aria-valuemax="maxDrawer"
        :class="{ dragging }"
        @pointerdown="startDrag" @keydown="onKey" @dblclick="resetHeight"
      >
        <span class="grip" aria-hidden="true" />
      </div>
      <slot name="drawer" />
    </section>
  </div>
</template>

<script>
import BrowserStorage from '../../browser-store';

// The height of the table in the drawer, in pixels. The fallback for a stage
// that has not been measured yet; once it has, the default is a share of it.
export const DEFAULT_DRAWER = 236;

export const MIN_DRAWER = 96;
// The map keeps at least this much of the stage.
export const MIN_MAP = 160;
const STEP = 24;
const STORAGE_KEY = 'drawerHeight';

// The drawer height to keep: within the bounds, and a whole pixel.
export function clampDrawer(height, stageHeight) {
  const max = Math.max(MIN_DRAWER, stageHeight - MIN_MAP);
  return Math.round(Math.min(Math.max(height, MIN_DRAWER), max));
}
/**
 * The share of the stage the table takes before the reader has dragged it.
 *
 * A fixed 236 px gave the map about two thirds of any window and the table the
 * rest, which on a tall screen is a dozen rows under half a map of empty
 * ocean. A share scales with the window instead, and the drag and the stored
 * height still win over it.
 */
export const DEFAULT_DRAWER_SHARE = 0.46;

/** The table's height on a stage of this height, before any reader's choice. */
export function defaultDrawer(stageHeight) {
  if (!Number.isFinite(stageHeight) || stageHeight <= 0) {return DEFAULT_DRAWER;}
  return clampDrawer(Math.round(stageHeight * DEFAULT_DRAWER_SHARE), stageHeight);
}


// A text panel beside a stage that fills the rest of the screen under the bar.
// The panel scrolls on its own. The stage holds the map or a preview, and an
// optional drawer under it, whose height the reader can drag. Below 900px the
// panel goes on top at full width.
export default {
  name: 'SplitLayout',
  props: {
    // 480px for a catalog, 440px for a collection or an item.
    wide: {
      type: Boolean,
      default: false
    },
    panelLabel: {
      type: String,
      default: null
    },
    stageLabel: {
      type: String,
      default: null
    }
  },
  data() {
    const stored = Number(new BrowserStorage().get(STORAGE_KEY));
    const chosen = Number.isFinite(stored) && stored > 0 ? stored : null;
    return {
      MIN_DRAWER,
      drawerHeight: chosen ?? DEFAULT_DRAWER,
      // Whether the height is the reader's own. Without their choice the first
      // measurement of the stage sets a share of it, which is the one thing
      // CSS cannot do: it cannot tell a default from a dragged height.
      chosenHeight: chosen !== null,
      stageHeight: 0,
      dragging: false
    };
  },
  computed: {
    maxDrawer() {
      return Math.max(MIN_DRAWER, this.stageHeight - MIN_MAP);
    },
    drawerStyle() {
      return { '--pb-drawer-height': `${this.drawerHeight}px` };
    }
  },
  mounted() {
    this.measure();
    if (typeof ResizeObserver !== 'undefined' && this.$refs.stage) {
      this.observer = new ResizeObserver(() => this.measure());
      this.observer.observe(this.$refs.stage);
    }
  },
  beforeUnmount() {
    this.observer?.disconnect();
    this.stopDrag();
  },
  methods: {
    measure() {
      this.stageHeight = this.$refs.stage?.clientHeight || 0;
      if (this.stageHeight <= 0) {return;}
      this.drawerHeight = this.chosenHeight
        ? clampDrawer(this.drawerHeight, this.stageHeight)
        : defaultDrawer(this.stageHeight);
    },
    setHeight(height, persist = true) {
      this.drawerHeight = this.stageHeight > 0 ? clampDrawer(height, this.stageHeight) : Math.max(height, MIN_DRAWER);
      if (persist) {
        this.chosenHeight = true;
        new BrowserStorage().set(STORAGE_KEY, this.drawerHeight);
      }
    },
    // Back to the share of the stage, and no longer the reader's own, so a
    // window resize keeps it proportional.
    resetHeight() {
      this.chosenHeight = false;
      this.setHeight(defaultDrawer(this.stageHeight), false);
      new BrowserStorage().set(STORAGE_KEY, '');
    },
    startDrag(event) {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      this.dragging = true;
      this.dragStartY = event.clientY;
      this.dragStartHeight = this.drawerHeight;
      this.pendingY = null;
      window.addEventListener('pointermove', this.onDrag);
      window.addEventListener('pointerup', this.stopDrag);
      window.addEventListener('pointercancel', this.stopDrag);
    },
    onDrag(event) {
      // One resize per frame at most, however fast the pointer moves. The
      // handle sits above the table, so dragging up makes the table taller.
      this.pendingY = event.clientY;
      if (this.dragFrame) {
        return;
      }
      this.dragFrame = requestAnimationFrame(() => {
        this.dragFrame = null;
        this.setHeight(this.dragStartHeight + (this.dragStartY - this.pendingY), false);
      });
    },
    stopDrag() {
      if (this.dragFrame) {
        cancelAnimationFrame(this.dragFrame);
        this.dragFrame = null;
      }
      if (this.dragging) {
        // Apply the last pointer position, which a cancelled frame may hold.
        const height = this.pendingY === null
          ? this.drawerHeight
          : this.dragStartHeight + (this.dragStartY - this.pendingY);
        this.setHeight(height);
      }
      this.dragging = false;
      window.removeEventListener('pointermove', this.onDrag);
      window.removeEventListener('pointerup', this.stopDrag);
      window.removeEventListener('pointercancel', this.stopDrag);
    },
    onKey(event) {
      const moves = { ArrowUp: STEP, ArrowDown: -STEP, PageUp: STEP * 4, PageDown: -STEP * 4 };
      if (event.key in moves) {
        event.preventDefault();
        this.setHeight(this.drawerHeight + moves[event.key]);
      }
      else if (event.key === 'Home') {
        event.preventDefault();
        this.setHeight(this.maxDrawer);
      }
      else if (event.key === 'End') {
        event.preventDefault();
        this.setHeight(MIN_DRAWER);
      }
    }
  }
};
</script>

<style lang="scss">
#stac-browser .split-layout {
  display: flex;
  height: calc(100vh - var(--pb-bar-height) - var(--sb-header-margin, 0px));
  height: calc(100dvh - var(--pb-bar-height) - var(--sb-header-margin, 0px));
  min-height: 460px;
  animation: pb-enter 0.18s var(--pb-ease);

  > .panel {
    flex: none;
    width: 440px;
    height: 100%;
    overflow-y: auto;
    background: var(--pb-surface);
    border-right: 1px solid var(--pb-line);
    padding: 28px 28px 36px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  &.wide > .panel {
    width: 480px;
    padding: 28px 16px 24px;
  }

  > .stage {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    background: var(--pb-map-bg);

    > .stage-main {
      flex: 1;
      min-height: 0;
      position: relative;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }

    // The handle shows only above an open table.
    > .drawer-resizer {
      display: none;
      position: relative;
      z-index: 5;
      flex: none;
      height: 9px;
      margin: -4px 0 -5px;
      cursor: row-resize;
      touch-action: none;
      outline: none;

      .grip {
        position: absolute;
        left: 50%;
        top: 2px;
        width: 36px;
        height: 4px;
        margin-left: -18px;
        border-radius: 2px;
        background: var(--pb-line-2);
        transition: background 0.15s var(--pb-ease), width 0.15s var(--pb-ease), margin 0.15s var(--pb-ease);
      }

      &:hover .grip,
      &:focus-visible .grip,
      &.dragging .grip {
        width: 56px;
        margin-left: -28px;
        background: var(--pb-accent);
      }

      &:focus-visible {
        box-shadow: inset 0 0 0 2px var(--pb-accent-soft);
      }
    }

    &:has(.drawer-body.show) > .drawer-resizer {
      display: block;
    }
  }

  @media (max-width: 900px) {
    flex-direction: column;
    height: auto;

    > .panel,
    &.wide > .panel {
      width: 100%;
      height: auto;
      overflow: visible;
      border-right: 0;
      border-bottom: 1px solid var(--pb-line);
    }

    > .stage {
      flex: none;
      height: 78vh;
      min-height: 460px;
    }
  }
}

@keyframes pb-enter {
  from {
    opacity: 0.4;
    transform: translateY(3px);
  }
}
</style>
