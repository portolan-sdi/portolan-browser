// Loading the borrowed area tools.
//
// The drawing tool, the shape editor and the place search are all imported on
// demand, and the place search needs this browser's own parquet reader handed
// to it before it reads anything. What is tested here is that loader: that the
// injection happens before any caller can hold a Geocoder, that one failed load
// does not poison the rest of the session, and that the cache can be cleared.

import { describe, it, expect, beforeEach, vi } from 'vitest'

const setHyparquetModules = vi.fn()

class FakeGeocoder {}
const createDrawTool = () => {}
const createEditTool = () => {}
const fitAreaBounds = () => {}
class GeocoderControl {}

const hyparquet = { parquetRead: () => {} }
const compressors = { snappy: () => {} }

vi.mock('@cngeo/maplibre', () => ({
  createDrawTool,
  createEditTool,
  fitAreaBounds,
  GeocoderControl,
}))

vi.mock('@cngeo/geocoder-core', () => ({
  Geocoder: FakeGeocoder,
  setHyparquetModules,
}))

vi.mock('hyparquet', () => hyparquet)
vi.mock('hyparquet-compressors', () => ({ compressors }))

import { loadAreaTools, clearAreaTools } from '../../src/utils/areaTools.js'

describe('loading the area tools', () => {
  beforeEach(() => {
    clearAreaTools()
    setHyparquetModules.mockReset()
  })

  // The geocoder fetches hyparquet from a CDN unless a host hands over its own,
  // and the browser already bundles one. The injection has to be done by the
  // time anybody can construct a Geocoder, which is the moment this resolves:
  // a caller that got the class before the injection could already have read
  // the index through the second copy.
  it('injects the browser’s parquet reader before it hands back a Geocoder', async () => {
    const tools = await loadAreaTools()

    expect(setHyparquetModules).toHaveBeenCalledTimes(1)
    expect(setHyparquetModules).toHaveBeenCalledWith({ hyparquet, compressors })
    expect(tools.Geocoder).toBe(FakeGeocoder)
  })

  it('hands back the drawing, editing and search tools under the names it documents', async () => {
    const tools = await loadAreaTools()

    expect(tools).toEqual({
      createDrawTool,
      createEditTool,
      fitAreaBounds,
      GeocoderControl,
      Geocoder: FakeGeocoder,
    })
  })

  // A reader who draws twice, or searches after drawing, pays for the modules
  // once, and the injection happens once with them.
  it('loads once and keeps it', async () => {
    const first = await loadAreaTools()
    const second = await loadAreaTools()

    expect(second).toBe(first)
    expect(setHyparquetModules).toHaveBeenCalledTimes(1)
  })

  // A load that failed is a network that was down, not a browser that cannot
  // draw. Remembering the rejected promise would leave the drawing tool broken
  // for the rest of the session, with no way back but a reload.
  it('forgets a failed load, so the next attempt tries the network again', async () => {
    setHyparquetModules.mockImplementationOnce(() => {
      throw new Error('offline')
    })

    await expect(loadAreaTools()).rejects.toThrow('offline')

    const tools = await loadAreaTools()
    expect(tools.Geocoder).toBe(FakeGeocoder)
    expect(setHyparquetModules).toHaveBeenCalledTimes(2)
  })

  // The modules live in a module-level cache, which a test suite has to be able
  // to empty between cases.
  it('forgets the loaded modules when told to', async () => {
    await loadAreaTools()
    clearAreaTools()
    await loadAreaTools()

    expect(setHyparquetModules).toHaveBeenCalledTimes(2)
  })
})
