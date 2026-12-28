import { describe, it, expect } from 'vitest'
import {
  DEFAULT_ROW_HEIGHT, MAX_WINDOW_ROWS, MIN_WINDOW_ROWS, rowWindow, windowRowCap,
} from '../../src/utils/rowWindow.js'

// The window and the spacers have to agree: the rendered rows start exactly
// where `padTop` ends, and the two spacers plus the rendered rows account for
// every row the table holds. A disagreement makes the scrollbar lie about how
// much there is, which is what sends a reader past rows they never saw.
const accountsForEveryRow = (range, rowCount, rowHeight) => {
  expect(range.padTop).toBe(range.start * rowHeight)
  expect(range.padBottom).toBe((rowCount - range.end) * rowHeight)
  expect(range.start + (range.end - range.start) + (rowCount - range.end)).toBe(rowCount)
}

describe('rowWindow', () => {
  it('renders nothing for an empty table', () => {
    expect(rowWindow({ rowCount: 0, viewportHeight: 400 }))
      .toEqual({ start: 0, end: 0, padTop: 0, padBottom: 0 })
  })

  it('starts at the top with a spacer for every row below', () => {
    const range = rowWindow({ rowCount: 1000, viewportHeight: 300, rowHeight: 30, overscan: 5 })

    expect(range.start).toBe(0)
    // Ten rows fit, five each side of the viewport.
    expect(range.end).toBe(20)
    accountsForEveryRow(range, 1000, 30)
  })

  it('follows the scroll position, overscanning above and below', () => {
    const range = rowWindow({
      scrollTop: 3000, rowCount: 1000, viewportHeight: 300, rowHeight: 30, overscan: 5,
    })

    // Row 100 is at the top of the viewport; the window opens five rows above.
    expect(range.start).toBe(95)
    expect(range.end).toBe(115)
    accountsForEveryRow(range, 1000, 30)
  })

  it('keeps the window whole at the end of the list rather than letting it shrink', () => {
    const range = rowWindow({
      scrollTop: 100000, rowCount: 1000, viewportHeight: 300, rowHeight: 30, overscan: 5,
    })

    expect(range.end).toBe(1000)
    expect(range.end - range.start).toBe(20)
    expect(range.padBottom).toBe(0)
    accountsForEveryRow(range, 1000, 30)
  })

  it('never renders more rows than the cell budget allows', () => {
    const range = rowWindow({
      rowCount: 10000, viewportHeight: 10000, rowHeight: 10, overscan: 10, maxRows: 28,
    })

    expect(range.end - range.start).toBe(28)
    accountsForEveryRow(range, 10000, 10)
  })

  it('never renders more rows than the table holds', () => {
    const range = rowWindow({ rowCount: 3, viewportHeight: 400, rowHeight: 20, maxRows: 100 })

    expect(range).toEqual({ start: 0, end: 3, padTop: 0, padBottom: 0 })
  })

  // A pane with no layout — before the first frame, or a headless render — must
  // still produce rows, or the table reads as empty.
  it('renders the cell budget from the top when the pane is unmeasured', () => {
    const range = rowWindow({ rowCount: 5000, viewportHeight: 0, maxRows: 40 })

    expect(range).toMatchObject({ start: 0, end: 40 })
    accountsForEveryRow(range, 5000, DEFAULT_ROW_HEIGHT)
  })

  // A zero row height divides into an infinite window, and a negative one into
  // a window above the top of the list.
  it('falls back to the default row height rather than divide by zero', () => {
    const range = rowWindow({ scrollTop: 280, rowCount: 100, viewportHeight: 280, rowHeight: 0, overscan: 2 })

    expect(range.start).toBe(8)
    accountsForEveryRow(range, 100, DEFAULT_ROW_HEIGHT)
  })

  it('ignores a negative scroll position, which a rubber-band scroll produces', () => {
    expect(rowWindow({ scrollTop: -400, rowCount: 100, viewportHeight: 200, rowHeight: 20 }).start)
      .toBe(0)
  })
})

describe('windowRowCap', () => {
  // The regression behind the cap: a 134k-row × 140-column collection, whose
  // every-row render was over a million cells and froze the tab.
  it('shortens the window of a wide table so it costs the DOM no more than a narrow one', () => {
    expect(windowRowCap(140)).toBeLessThan(windowRowCap(10))
    expect(windowRowCap(140) * 140).toBeLessThanOrEqual(4000)
  })

  it('keeps a pathologically wide table off a one-row window', () => {
    expect(windowRowCap(5000)).toBe(MIN_WINDOW_ROWS)
  })

  it('caps a narrow table, which a tall screen would otherwise render thousands of', () => {
    expect(windowRowCap(1)).toBe(MAX_WINDOW_ROWS)
    expect(windowRowCap(0)).toBe(MAX_WINDOW_ROWS)
  })
})
