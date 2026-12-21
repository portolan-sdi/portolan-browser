import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  EXTENT_SYNC_DEBOUNCE_MS, configuredExtentSyncMode, createExtentSync,
} from '../../src/utils/extentSync.js'

describe('configuredExtentSyncMode', () => {
  it('reads manual from the deployment configuration', () => {
    expect(configuredExtentSyncMode({ extentSyncMode: 'manual' })).toBe('manual')
  })

  it('reads anything else as automatic, including nothing at all', () => {
    expect(configuredExtentSyncMode({})).toBe('auto')
    expect(configuredExtentSyncMode()).toBe('auto')
    expect(configuredExtentSyncMode({ extentSyncMode: 'Manual' })).toBe('auto')
    expect(configuredExtentSyncMode({ extentSyncMode: true })).toBe('auto')
  })
})

describe('createExtentSync', () => {
  let apply
  let sync

  beforeEach(() => {
    vi.useFakeTimers()
    apply = vi.fn()
  })

  afterEach(() => {
    sync?.destroy()
    vi.useRealTimers()
  })

  describe('the automatic mode', () => {
    beforeEach(() => {
      sync = createExtentSync({ apply })
    })

    it('re-runs the query once the movement has settled', () => {
      sync.moved()

      expect(apply).not.toHaveBeenCalled()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)
      expect(apply).toHaveBeenCalledTimes(1)
    })

    it('reads the file once for a burst of movement, not once per event', () => {
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS - 1)
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS - 1)
      sync.moved()

      expect(apply).not.toHaveBeenCalled()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)
      expect(apply).toHaveBeenCalledTimes(1)
    })

    it('raises nothing for a button to show: there is nothing to ask for', () => {
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(sync.pending).toBe(false)
    })

    // The chip follows the map, whoever moved it. A zoom to a result is still
    // a move to somewhere, and the rows of that somewhere are the answer the
    // reader is now looking at. Nothing here asks who moved the map: the loop
    // that would make is cut by never moving the camera for a result.
    it('takes a move the page made itself, like any other', () => {
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(apply).toHaveBeenCalledTimes(1)
    })

    // The reader is dragging a rectangle, and the drag ends in a map event.
    // The chip must take the rectangle they drew, not the view behind it.
    it('ignores every move while the reader draws an area', () => {
      sync.setSuspended(true)
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(apply).not.toHaveBeenCalled()

      sync.setSuspended(false)
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(apply).toHaveBeenCalledTimes(1)
    })

    it('drops a move that is waiting when the drawing mode opens', () => {
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS - 1)
      sync.setSuspended(true)
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(apply).not.toHaveBeenCalled()
    })

    it('ignores every move while no preview has the map view in effect', () => {
      sync.setActive(false)
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(apply).not.toHaveBeenCalled()

      sync.setActive(true)
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(apply).toHaveBeenCalledTimes(1)
    })

    it('drops a move that is waiting when the chip goes out of effect', () => {
      sync.moved()
      sync.setActive(false)
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(apply).not.toHaveBeenCalled()
    })

    it('runs nothing after it is destroyed', () => {
      sync.moved()
      sync.destroy()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(apply).not.toHaveBeenCalled()
    })
  })

  describe('the manual mode', () => {
    let pending

    beforeEach(() => {
      pending = []
      sync = createExtentSync({ mode: 'manual', apply, onPendingChange: value => pending.push(value) })
    })

    it('offers the area rather than reading it', () => {
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS * 10)

      expect(apply).not.toHaveBeenCalled()
      expect(sync.pending).toBe(true)
      expect(pending).toEqual([true])
    })

    it('reads the area when the reader asks for it, and stops offering', () => {
      sync.moved()
      sync.apply()

      expect(apply).toHaveBeenCalledTimes(1)
      expect(sync.pending).toBe(false)
      expect(pending).toEqual([true, false])
    })

    it('says nothing new while the map keeps moving', () => {
      sync.moved()
      sync.moved()
      sync.moved()

      expect(pending).toEqual([true])
    })

    it('does not offer an area while the reader draws one', () => {
      sync.setSuspended(true)
      sync.moved()

      expect(sync.pending).toBe(false)
      expect(pending).toEqual([])
    })

    it('withdraws the offer when the drawing mode opens', () => {
      sync.moved()
      sync.setSuspended(true)

      expect(sync.pending).toBe(false)
      expect(pending).toEqual([true, false])
    })

    it('withdraws the offer when the chip goes out of effect', () => {
      sync.moved()
      sync.setActive(false)

      expect(sync.pending).toBe(false)
      expect(pending).toEqual([true, false])
    })
  })
})
