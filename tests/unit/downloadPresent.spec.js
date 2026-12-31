// What the download dialog says about a run, as the pure functions behind it.

import { describe, expect, it } from 'vitest'

import en from '../../src/locales/en/texts.json'
import {
  camelCode, describeError, formatCount, isDismissal, mergeProgress, ERROR_CODES,
} from '../../src/utils/download/present.js'

describe('formatCount', () => {
  it('groups in the locale it is given, as the byte formatter beside it does', () => {
    expect(formatCount(1234567, 'en')).toBe('1,234,567')
    expect(formatCount(1234567, 'de')).toBe('1.234.567')
  })

  it('rounds, and reads anything unusable as zero', () => {
    expect(formatCount(12.6, 'en')).toBe('13')
    expect(formatCount(null, 'en')).toBe('0')
    expect(formatCount('nope', 'en')).toBe('0')
  })
})

describe('mergeProgress', () => {
  // `download()` emits `{ phase: 'writing', rowsWritten }` per batch while an
  // engine emits `{ phase: 'reading', rowsMatched, bytesRead }` cumulatively,
  // and the two interleave. Replacing the event made the counters alternate.
  it('keeps the highest cumulative count rather than the newest one', () => {
    const read = mergeProgress(null, { phase: 'reading', rowsMatched: 12288, bytesRead: 4096 })
    const wrote = mergeProgress(read, { phase: 'writing', rowsWritten: 2048 })

    expect(wrote.rowsMatched).toBe(12288)
    expect(wrote.bytesRead).toBe(4096)
    expect(wrote.phase).toBe('writing')
  })

  it('never lets a cumulative count go backwards', () => {
    const first = mergeProgress(null, { phase: 'reading', rowsMatched: 12288, bytesRead: 4096 })
    const second = mergeProgress(first, { phase: 'reading', rowsMatched: 0, bytesRead: 0 })

    expect(second.rowsMatched).toBe(12288)
    expect(second.bytesRead).toBe(4096)
  })

  // `rowsWritten` is the batch just written, not a total.
  it('sums the rows each batch wrote', () => {
    const one = mergeProgress(null, { phase: 'writing', rowsWritten: 2048 })
    const two = mergeProgress(one, { phase: 'writing', rowsWritten: 2048 })

    expect(two.rowsWritten).toBe(4096)
  })

  it('takes the newest phase, and survives an empty event either side', () => {
    expect(mergeProgress(null, null)).toEqual({})
    expect(mergeProgress({ phase: 'planning' }, null).phase).toBe('planning')
    expect(mergeProgress({ phase: 'planning' }, { phase: 'finalizing' }).phase).toBe('finalizing')
  })
})

describe('describeError', () => {
  it('names the i18n key for a code in the taxonomy', () => {
    expect(describeError({ code: 'SINK_QUOTA_EXCEEDED', message: 'too big' }).key)
      .toBe('download.errors.sinkQuotaExceeded')
  })

  it('names no key for a code the taxonomy does not hold, keeping the message', () => {
    const described = describeError({ code: 'WIDGET_EXPLODED', message: 'boom' })
    expect(described.key).toBeNull()
    expect(described.message).toBe('boom')
  })

  // The taxonomy is the API and the sentence is this app's own wording, so a
  // code with no sentence would print as a bare code to a reader.
  it('has an English sentence for every code it claims to know', () => {
    const missing = ERROR_CODES.filter(code => !en.download.errors[camelCode(code)])
    expect(missing).toEqual([])
  })
})

describe('isDismissal', () => {
  // The reader pressing Cancel in the OS save dialog, by either of the two
  // names it arrives under. Neither is a failure to report back to them.
  it.each([
    { code: 'SINK_PERMISSION_DENIED' },
    { name: 'AbortError', message: 'The user aborted a request.' },
  ])('calls %o the reader saying no', (error) => {
    expect(isDismissal(error)).toBe(true)
  })

  it.each([
    { code: 'SINK_QUOTA_EXCEEDED' },
    { code: 'NETWORK' },
    new Error('boom'),
    null,
    undefined,
  ])('calls %o something else', (error) => {
    expect(isDismissal(error)).toBe(false)
  })
})
