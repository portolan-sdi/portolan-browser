// docs/options.md promises every download byte limit is "a positive whole
// number, or the default". Nothing enforced it, and the failures were silent:
// `downloadBlobMaxBytes: 0` reached `blobSink({ maxBytes: 0 })`, which the sink
// takes with `??` -- so zero survived and every download on Firefox and Safari
// refused with SINK_QUOTA_EXCEEDED before a byte was written.
//
// CONFIG is the merged config object the app itself reads, mutated here and put
// back, because that is exactly how a deployment sets these: one object, read
// by the same code the tests exercise.

import { afterEach, describe, expect, it } from 'vitest'

import CONFIG from '../../src/merged-config.js'
import { downloadFormatsEnabled, downloadLimits, DOWNLOAD_DEFAULTS } from '../../src/utils/download/limits.js'

const KEYS = [
  'downloadFormats', 'downloadSmallBytes', 'downloadSmallPolygonBytes',
  'downloadMaxOutputBytes', 'downloadBlobMaxBytes',
]
const held = Object.fromEntries(KEYS.map(key => [key, CONFIG[key]]))

afterEach(() => {
  for (const key of KEYS) {CONFIG[key] = held[key]}
})

describe('downloadLimits', () => {
  it('takes a positive whole number a deployment set', () => {
    CONFIG.downloadBlobMaxBytes = 1024
    CONFIG.downloadMaxOutputBytes = 2048
    CONFIG.downloadSmallBytes = 4096
    CONFIG.downloadSmallPolygonBytes = 8192

    expect(downloadLimits()).toEqual({
      blobMaxBytes: 1024, maxOutputBytes: 2048, smallBytes: 4096, smallPolygonBytes: 8192,
    })
  })

  // Zero is the one that bites: it is falsy to a `||` and present to a `??`.
  it.each([0, -1, 1.5, 'lots', null, undefined, NaN, Infinity])(
    'falls back to the default for %p',
    (value) => {
      for (const key of KEYS.slice(1)) {CONFIG[key] = value}
      expect(downloadLimits()).toEqual({
        smallBytes: DOWNLOAD_DEFAULTS.smallBytes,
        smallPolygonBytes: DOWNLOAD_DEFAULTS.smallPolygonBytes,
        maxOutputBytes: DOWNLOAD_DEFAULTS.maxOutputBytes,
        blobMaxBytes: DOWNLOAD_DEFAULTS.blobMaxBytes,
      })
    },
  )

  it('states the defaults config.js itself ships', () => {
    for (const key of KEYS.slice(1)) {delete CONFIG[key]}
    expect(downloadLimits()).toEqual({ ...DOWNLOAD_DEFAULTS })
  })
})

describe('downloadFormatsEnabled', () => {
  // Only an explicit `false` turns the feature off. An absent key is a
  // deployment that never said anything, which is the default: on.
  it.each([
    [undefined, true],
    [true, true],
    ['false', true],
    [false, false],
  ])('reads %p as %p', (value, expected) => {
    CONFIG.downloadFormats = value
    expect(downloadFormatsEnabled()).toBe(expected)
  })
})
