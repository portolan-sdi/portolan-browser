import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  EXTENT_SYNC_DEBOUNCE_MS, PROGRAMMATIC_MOVE_MS, configuredExtentSyncMode, createExtentSync,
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

    // The loop this cuts: zooming to a result moves the map, the chip follows
    // the map, the query runs again, and its result zooms the map again.
    it('ignores a move the page made itself', () => {
      sync.suppress()
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(apply).not.toHaveBeenCalled()
    })

    it('takes the reader\'s own move once the suppression has run out', () => {
      sync.suppress()
      vi.advanceTimersByTime(PROGRAMMATIC_MOVE_MS + 1)
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS)

      expect(apply).toHaveBeenCalledTimes(1)
    })

    // A zoom to the result can land in the middle of the debounce the reader's
    // own pan started. The move that was waiting was the page's after all.
    it('drops a move that is waiting when the page moves the map', () => {
      sync.moved()
      vi.advanceTimersByTime(EXTENT_SYNC_DEBOUNCE_MS - 1)
      sync.suppress()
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

    it('does not offer an area the page moved to itself', () => {
      sync.suppress()
      sync.moved()

      expect(sync.pending).toBe(false)
      expect(pending).toEqual([])
    })

    it('withdraws the offer when the chip goes out of effect', () => {
      sync.moved()
      sync.setActive(false)

      expect(sync.pending).toBe(false)
      expect(pending).toEqual([true, false])
    })
  })
})
