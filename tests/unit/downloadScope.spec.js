import { describe, expect, it } from 'vitest'

import {
  REFUSAL_BUFFERING,
  SCOPE_COPY,
  SCOPE_STREAM,
  SCOPE_WHOLE,
  chooseScope,
  formatRefusal,
  formatsForScope,
} from '../../src/utils/download/scope.js'

const STREAMING = ['geojson', 'csv', 'flatgeobuf']
const BUFFERING = ['geoparquet', 'gpkg', 'shapefile']

describe('chooseScope', () => {
  it('streams when there is no copy at all', () => {
    expect(chooseScope({ hasCopy: false, copyScopeOk: false, selectionFitsCopy: false })).toBe(SCOPE_STREAM)
    // Even a selection that would fit a copy there is none of.
    expect(chooseScope({ hasCopy: false, copyScopeOk: true, selectionFitsCopy: true })).toBe(SCOPE_STREAM)
    expect(chooseScope()).toBe(SCOPE_STREAM)
  })

  it('streams when the copy cannot answer honestly', () => {
    // The copy is the cheaper source and the wrong one, so it loses to the
    // network rather than narrowing what is offered.
    expect(chooseScope({ hasCopy: true, copyScopeOk: false, selectionFitsCopy: true })).toBe(SCOPE_STREAM)
  })

  it('writes the reader\'s view when the chips narrow an honest copy', () => {
    expect(chooseScope({ hasCopy: true, copyScopeOk: true, selectionFitsCopy: true })).toBe(SCOPE_COPY)
  })

  it('writes the whole copy when nothing narrows it', () => {
    expect(chooseScope({ hasCopy: true, copyScopeOk: true, selectionFitsCopy: false })).toBe(SCOPE_WHOLE)
  })

  it('is a pure function of its booleans', () => {
    const inputs = { hasCopy: true, copyScopeOk: true, selectionFitsCopy: true }
    expect(chooseScope(inputs)).toBe(chooseScope({ ...inputs }))
  })
})

describe('formatsForScope', () => {
  it('offers only the streaming formats on the stream scope', () => {
    expect(formatsForScope(SCOPE_STREAM, { streamingIds: STREAMING, bufferingIds: BUFFERING }))
      .toEqual(STREAMING)
  })

  it.each([SCOPE_COPY, SCOPE_WHOLE])('offers everything on the %s scope', (scope) => {
    expect(formatsForScope(scope, { streamingIds: STREAMING, bufferingIds: BUFFERING }))
      .toEqual([...STREAMING, ...BUFFERING])
  })

  it('lists a format once when it is in both lists', () => {
    expect(formatsForScope(SCOPE_COPY, { streamingIds: ['geojson'], bufferingIds: ['geojson', 'gpkg'] }))
      .toEqual(['geojson', 'gpkg'])
  })

  it('copies its lists rather than handing them back', () => {
    const streamingIds = ['geojson']
    const offered = formatsForScope(SCOPE_STREAM, { streamingIds })
    expect(offered).not.toBe(streamingIds)
    expect(formatsForScope(SCOPE_STREAM, {})).toEqual([])
  })
})

describe('formatRefusal', () => {
  it('names the size bound on the stream scope', () => {
    expect(formatRefusal(SCOPE_STREAM, 'gpkg')).toBe(REFUSAL_BUFFERING)
    expect(REFUSAL_BUFFERING).toBe('bufferingNeedsCopy')
  })

  it.each([SCOPE_COPY, SCOPE_WHOLE])('refuses nothing on the %s scope', (scope) => {
    expect(formatRefusal(scope, 'gpkg')).toBeNull()
  })
})
