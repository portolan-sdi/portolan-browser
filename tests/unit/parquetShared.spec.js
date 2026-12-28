import { describe, expect, it } from 'vitest'
import {
  remainingCopyBytes,
  WORKING_COPY_MAX_BYTES,
} from '../../src/utils/parquetShared.js'

// WORKING_COPY_MAX_BYTES is a ceiling on the copy and not on one read of it.
// "Get more" resumes a read whose counters all start at zero, so each click
// measures a fresh budget against nothing and the copy grows past the ceiling
// one budget at a time. This is what a caller asks for instead.
describe('remainingCopyBytes', () => {
  it('is the whole budget for a copy that holds nothing yet', () => {
    expect(remainingCopyBytes(0)).toBe(WORKING_COPY_MAX_BYTES)
  })

  it('is what the ceiling leaves once a copy holds something', () => {
    expect(remainingCopyBytes(WORKING_COPY_MAX_BYTES / 4))
      .toBe(WORKING_COPY_MAX_BYTES - WORKING_COPY_MAX_BYTES / 4)
  })

  it('is nothing once the copy is at its ceiling', () => {
    expect(remainingCopyBytes(WORKING_COPY_MAX_BYTES)).toBe(0)
    expect(remainingCopyBytes(WORKING_COPY_MAX_BYTES * 2)).toBe(0)
  })

  // A caller that cannot say how large the copy is gets the whole budget: the
  // alternative is a "Get more" that reads nothing because a figure was missing.
  it('counts an unstated size as nothing held', () => {
    expect(remainingCopyBytes(null)).toBe(WORKING_COPY_MAX_BYTES)
    expect(remainingCopyBytes(undefined)).toBe(WORKING_COPY_MAX_BYTES)
    expect(remainingCopyBytes(Number.NaN)).toBe(WORKING_COPY_MAX_BYTES)
  })

  it('takes a ceiling of its own', () => {
    expect(remainingCopyBytes(400, { maxBytes: 1000 })).toBe(600)
  })
})
