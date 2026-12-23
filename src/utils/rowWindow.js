// Which rows of a long list are worth putting in the DOM.
//
// The table preview holds the whole working set, which is every row the last
// run produced. One row group of a large collection is tens of thousands of
// rows, and rendering them all at once is fatal on a wide table: 30k rows by
// 140 columns is over four million table cells, which freezes the tab and grows
// the heap into the gigabytes long after the data itself decoded fine. So the
// scroll pane renders a window around the scroll position, with a spacer above
// and below standing in for the rows that are not rendered.
//
// The math is here, apart from the component, because it is the part worth
// testing on its own: a window that drifts off the scroll position shows the
// wrong rows, and a spacer that disagrees with it makes the scrollbar lie.

// A table row before anything has been measured. The component measures a real
// row once one is rendered, so this only has to be close enough that the first
// window is not absurd.
export const DEFAULT_ROW_HEIGHT = 28;

// Rows rendered above and below the viewport, so a fast scroll does not show
// blank space before the next window lands.
export const DEFAULT_OVERSCAN = 10;

/**
 * The rows to render, and the spacers that stand in for the rest.
 *
 * @param options.scrollTop Pixels the pane is scrolled by.
 * @param options.viewportHeight Visible height of the pane. 0 means unmeasured
 *   — no layout yet, or a headless render — and the window is then `maxRows`
 *   from the top rather than nothing at all.
 * @param options.rowHeight Height of one row. A non-positive value falls back
 *   to DEFAULT_ROW_HEIGHT, because a zero divides into an infinite window.
 * @param options.rowCount Rows the table holds.
 * @param options.overscan Extra rows each side of the viewport.
 * @param options.maxRows Ceiling on the rendered window, which is what keeps a
 *   wide table's window as cheap as a narrow one's.
 * @returns `{ start, end, padTop, padBottom }`: the half-open row range to
 *   render and the spacer heights, in pixels, above and below it.
 */
export function rowWindow({
  scrollTop = 0, viewportHeight = 0, rowHeight = DEFAULT_ROW_HEIGHT, rowCount = 0,
  overscan = DEFAULT_OVERSCAN, maxRows = Infinity,
} = {}) {
  const height = rowHeight > 0 ? rowHeight : DEFAULT_ROW_HEIGHT;
  if (!(rowCount > 0)) {
    return { start: 0, end: 0, padTop: 0, padBottom: 0 };
  }
  // Unmeasured: render what the cell budget allows. The component measures and
  // re-reads this on the next frame.
  const unmeasured = Number.isFinite(maxRows) ? maxRows : rowCount;
  const visible = viewportHeight > 0 ? Math.ceil(viewportHeight / height) : unmeasured;
  const size = Math.max(1, Math.min(maxRows, visible + overscan * 2, rowCount));
  const first = Math.max(0, Math.floor(Math.max(0, scrollTop) / height) - overscan);
  // Near the end of the list the window would otherwise run past it and shrink,
  // which leaves a gap under the last rows.
  const start = Math.min(first, rowCount - size);
  const end = start + size;
  return {
    start,
    end,
    padTop: start * height,
    padBottom: (rowCount - end) * height,
  };
}

/**
 * How many rows a window may hold, given how many columns each row renders.
 *
 * What actually costs is cells, not rows, so a window of a 140-column table has
 * to be shorter than a window of a two-column one to stay within the same
 * budget. The floor stops a pathologically wide table from rendering one row at
 * a time, and the ceiling stops a two-column table on a tall screen from
 * rendering thousands.
 */
export const MAX_CELLS_PER_WINDOW = 4000;
export const MIN_WINDOW_ROWS = 10;
export const MAX_WINDOW_ROWS = 120;

export function windowRowCap(columnCount) {
  const columns = Math.max(1, columnCount);
  return Math.max(
    MIN_WINDOW_ROWS,
    Math.min(MAX_WINDOW_ROWS, Math.floor(MAX_CELLS_PER_WINDOW / columns)),
  );
}
