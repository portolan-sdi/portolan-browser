import { describe, expect, it, vi } from 'vitest'
import proj4 from 'proj4'
import {
  clampToAreaOfUse,
  createDomainGuard,
  ensureCrsDefinition,
  reprojectGeometry,
  WEB_MERCATOR_MAX_LATITUDE,
} from '../../src/utils/crs.js'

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

// NAD83(HARN) / Oregon North in international feet, which is what the TriMet
// rail files declare. proj4 ships no state plane zone, so the definition is
// registered here exactly as `ensureCrsDefinition` registers one it fetched.
proj4.defs('EPSG:2913', '+proj=lcc +lat_0=43.6666666666667 +lon_0=-120.5 '
  + '+lat_1=46 +lat_2=44.3333333333333 +x_0=2500000.0001424 +y_0=0 '
  + '+datum=NAD83 +units=ft +no_defs')

// The area of use EPSG publishes for Oregon North, as a file's PROJJSON
// carries it.
const OREGON_NORTH = {
  bbox: {
    west_longitude: -124.17, east_longitude: -116.47,
    south_latitude: 43.95, north_latitude: 46.26,
  },
}

const oregonGuard = () => createDomainGuard('EPSG:2913', OREGON_NORTH)
const oregonTransform = () => proj4('EPSG:2913', 'EPSG:4326')
// A lon/lat position as the feet the file holds, so a fixture states where it
// means rather than a number nobody can read.
const inOregonNorth = (lon, lat) => oregonTransform().inverse([lon, lat])

describe('clampToAreaOfUse', () => {
  it('clips a map view into the area of use, margin included', () => {
    const [lon, lat] = clampToAreaOfUse(oregonGuard(), -180, 90)
    // Five degrees of slack either side of the declared box.
    expect(lon).toBeCloseTo(-129.17, 6)
    expect(lat).toBeCloseTo(51.26, 6)
  })

  it('leaves a position already inside alone', () => {
    expect(clampToAreaOfUse(oregonGuard(), -122.67, 45.52)).toEqual([-122.67, 45.52])
  })

  it('holds a Web Mercator latitude to the edge of its square world', () => {
    const guard = createDomainGuard('EPSG:3857', null)
    expect(clampToAreaOfUse(guard, 10, 90)).toEqual([10, WEB_MERCATOR_MAX_LATITUDE])
    expect(clampToAreaOfUse(guard, 10, -90)).toEqual([10, -WEB_MERCATOR_MAX_LATITUDE])
    // Which is what keeps the inverse finite: ±90 is what proj4 has no answer
    // for, and a map view capture is clamped to exactly that.
    const [, northing] = proj4('EPSG:3857', 'EPSG:4326').inverse(clampToAreaOfUse(guard, 10, 90))
    expect(Number.isFinite(northing)).toBe(true)
  })

  it('clips only the latitude of an area of use that wraps the antimeridian', () => {
    const guard = createDomainGuard('EPSG:32601', {
      bbox: {
        west_longitude: 180, east_longitude: -174,
        south_latitude: 0, north_latitude: 84,
      },
    })
    expect(guard.areaOfUse.wraps).toBe(true)
    const [lon, lat] = clampToAreaOfUse(guard, 177, 90)
    expect(lon).toBe(177)
    expect(lat).toBeCloseTo(89, 6)
  })

  it('clips nothing without a guard', () => {
    expect(clampToAreaOfUse(null, -180, 90)).toEqual([-180, 90])
  })
})

describe('reprojectGeometry part-by-part guard', () => {
  it('keeps a line that lost one vertex to the area of use', () => {
    // A TriMet rail line with one bad vertex is a bad vertex, not a reason to
    // lose the line: before this the whole LineString was nulled and the rail
    // layer came up empty.
    const geometry = {
      type: 'LineString',
      coordinates: [
        inOregonNorth(-122.67, 45.52),
        [1e9, 1e9],
        inOregonNorth(-122.6, 45.5),
        inOregonNorth(-122.55, 45.48),
      ],
    }
    const mapped = reprojectGeometry(geometry, oregonTransform(), oregonGuard())

    expect(mapped).not.toBeNull()
    expect(mapped.type).toBe('LineString')
    expect(mapped.coordinates).toHaveLength(3)
    expect(mapped.coordinates[0][0]).toBeCloseTo(-122.67, 6)
    expect(mapped.coordinates[0][1]).toBeCloseTo(45.52, 6)
  })

  it('drops a ring whose positions are all outside, and with it the polygon', () => {
    // The misprojection the guard exists for: nothing of the shape is in
    // Oregon, so there is no valid part to keep.
    const far = [[1e9, 1e9], [1e9, 1.1e9], [1.1e9, 1.1e9], [1.1e9, 1e9], [1e9, 1e9]]
    expect(reprojectGeometry({ type: 'Polygon', coordinates: [far] },
      oregonTransform(), oregonGuard())).toBeNull()
  })

  it('keeps the valid part of a multi-line and drops the rest', () => {
    const geometry = {
      type: 'MultiLineString',
      coordinates: [
        [[1e9, 1e9], [1.1e9, 1.1e9]],
        [inOregonNorth(-122.67, 45.52), inOregonNorth(-122.6, 45.5)],
      ],
    }
    const mapped = reprojectGeometry(geometry, oregonTransform(), oregonGuard())

    expect(mapped.coordinates).toHaveLength(1)
    expect(mapped.coordinates[0][0][0]).toBeCloseTo(-122.67, 6)
  })

  it('nulls a point whose only position is outside', () => {
    expect(reprojectGeometry({ type: 'Point', coordinates: [1e9, 1e9] },
      oregonTransform(), oregonGuard())).toBeNull()
  })

  it('keeps a line that ran off the Web Mercator world edge, minus that vertex', () => {
    // maxInputAbs is still a hard reject, but of the position: what is left of
    // the line stops at the edge rather than streaking round the globe.
    const geometry = {
      type: 'LineString',
      coordinates: [[19000000, 0], [20037508, 0], [20500000, 0]],
    }
    const mapped = reprojectGeometry({ ...geometry }, proj4('EPSG:3857', 'EPSG:4326'),
      createDomainGuard('EPSG:3857', null))

    expect(mapped.coordinates).toHaveLength(2)
    expect(mapped.coordinates.at(-1)[0]).toBeCloseTo(180, 4)
  })

  it('reprojects a degenerate part a file already held, rather than inventing it away', () => {
    // A one-position LineString loses nothing to the guard, so the minimum
    // does not apply to it.
    const geometry = {
      type: 'MultiLineString',
      coordinates: [[inOregonNorth(-122.67, 45.52)]],
    }
    const mapped = reprojectGeometry(geometry, oregonTransform(), oregonGuard())
    expect(mapped.coordinates.map(part => part.length)).toEqual([1])
  })
})
