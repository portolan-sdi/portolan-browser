import { describe, expect, it, vi } from 'vitest'
import proj4 from 'proj4'
import { ensureCrsDefinition } from '../../src/utils/crs.js'

const ok = text => ({ ok: true, text: async () => text })
const UTM = '+proj=utm +zone=33 +datum=WGS84 +units=m +no_defs'

describe('ensureCrsDefinition', () => {
  it('needs no request for a CRS that proj4 knows', async () => {
    const fetchImpl = vi.fn()
    await expect(ensureCrsDefinition('EPSG:4326', { fetchImpl })).resolves.toBe(true)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('loads and registers an EPSG code that proj4 does not know, once for two calls', async () => {
    const fetchImpl = vi.fn(async () => ok(UTM))
    const results = await Promise.all([
      ensureCrsDefinition('EPSG:990001', { fetchImpl }),
      ensureCrsDefinition('EPSG:990001', { fetchImpl }),
    ])

    expect(results).toEqual([true, true])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledWith('https://epsg.io/990001.proj4')
    expect(proj4.defs('EPSG:990001')).toBeTruthy()
  })

  it('tries again after a failed load', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(ok(UTM))

    await expect(ensureCrsDefinition('EPSG:990002', { fetchImpl })).resolves.toBe(false)
    await expect(ensureCrsDefinition('EPSG:990002', { fetchImpl })).resolves.toBe(true)
  })

  it('does not request a CRS that is not an EPSG code', async () => {
    const fetchImpl = vi.fn()
    await expect(ensureCrsDefinition('ESRI:102003', { fetchImpl })).resolves.toBe(false)
    await expect(ensureCrsDefinition('', { fetchImpl })).resolves.toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
