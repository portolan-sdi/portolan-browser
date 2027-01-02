import { describe, it, expect, vi } from 'vitest'
import {
  chunkHoldsSamples, decimateSliceSpec, derivedDisplayRange, makeZarrRenderTileLoader,
  zarrSamples,
} from '../../src/utils/renders.js'

// A zarrita stand-in whose `get` answers with a prepared chunk.
function fakeZarr(chunk) {
  return {
    get: vi.fn().mockResolvedValue(chunk),
    slice: (start, stop, step) => ({ start, stop, step }),
  }
}

// Read the RGBA of pixel `i` out of a loader result.
function pixel(result, i) {
  const d = result.colorImage.data
  return [d[i * 4], d[i * 4 + 1], d[i * 4 + 2], d[i * 4 + 3]]
}

describe('zarrSamples', () => {
  it('takes the pixel count from the trailing two axes', () => {
    const chunk = { data: new Float32Array(6), shape: [2, 3] }
    expect(zarrSamples(chunk)).toMatchObject({ w: 3, h: 2, npix: 6, planeStride: 0 })
  })

  it('reports a plane stride for a multi-band result', () => {
    const chunk = { data: new Uint8Array(3 * 4), shape: [3, 2, 2] }
    expect(zarrSamples(chunk)).toMatchObject({ w: 2, h: 2, npix: 4, planeStride: 4 })
  })

  it('reports no plane stride for a band axis of length one', () => {
    const chunk = { data: new Uint8Array(4), shape: [1, 2, 2] }
    expect(zarrSamples(chunk).planeStride).toBe(0)
  })

  it('rejects a chunk past the colormap budget', () => {
    const chunk = { data: new Float32Array(0), shape: [4096, 4096] }
    expect(zarrSamples(chunk)).toBeNull()
  })

  it('rejects a degenerate chunk', () => {
    expect(zarrSamples({ data: new Float32Array(0), shape: [0, 5] }, {})).toBeNull()
    expect(zarrSamples({ data: new Float32Array(1), shape: [5] }, {})).toBeNull()
    expect(zarrSamples(null, {})).toBeNull()
  })

  it('accepts an edge chunk, which is narrower or shorter than a full one', () => {
    const chunk = { data: new Float32Array(20), shape: [5, 4] }
    expect(zarrSamples(chunk)).toMatchObject({ w: 4, h: 5 })
  })

  // `zarr.get` honours a v2 `order: "F"` array and a v3 transpose codec, so the
  // result is not always row-major. The compositing code walks the trailing
  // axes as rows of pixels, so a column-major chunk would draw transposed.
  it('rejects a chunk whose spatial axes are not row-major', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(zarrSamples({ data: new Float32Array(6), shape: [2, 3], stride: [1, 2] })).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('accepts a row-major chunk that reports its stride', () => {
    const chunk = { data: new Uint8Array(12), shape: [3, 2, 2], stride: [4, 2, 1] }
    expect(zarrSamples(chunk)).toMatchObject({ planeStride: 4, planes: 3 })
  })
})

describe('makeZarrRenderTileLoader, one band', () => {
  const render = { colormap_name: 'viridis', rescale: [[0, 100]], nodata: -9 }

  it('colours a two-dimensional chunk through the ramp', async () => {
    const chunk = { data: Float32Array.from([0, 50, 100, 0]), shape: [2, 2] }
    const zarr = fakeZarr(chunk)
    const { getTileData, renderTile } = makeZarrRenderTileLoader(render, { zarr })
    const result = await getTileData({}, { sliceSpec: [0, null, null], width: 2, height: 2 })

    expect(zarr.get).toHaveBeenCalledOnce()
    expect(result.width).toBe(2)
    // The low end of viridis is dark purple, the high end yellow.
    expect(pixel(result, 0)[3]).toBe(255)
    expect(pixel(result, 2)[0]).toBeGreaterThan(pixel(result, 0)[0])
    expect(renderTile(result)).toEqual({ image: result.colorImage })
  })

  it('leaves a no-data pixel transparent', async () => {
    const chunk = { data: Float32Array.from([-9, 50, 50, 50]), shape: [2, 2] }
    const { getTileData } = makeZarrRenderTileLoader(render, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, { sliceSpec: [0, null, null], width: 2, height: 2 })
    expect(pixel(result, 0)).toEqual([0, 0, 0, 0])
    expect(pixel(result, 1)[3]).toBe(255)
  })

  it('leaves a NaN pixel transparent, which is how a float store writes a gap', async () => {
    const chunk = { data: Float32Array.from([NaN, 50]), shape: [1, 2] }
    const { getTileData } = makeZarrRenderTileLoader(render, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, { sliceSpec: [0, null, null], width: 2, height: 1 })
    expect(pixel(result, 0)).toEqual([0, 0, 0, 0])
    expect(pixel(result, 1)[3]).toBe(255)
  })

  it('colours a class mask by value, through a discrete colormap', async () => {
    const classes = { colormap: { 1: [255, 0, 0, 255], 2: [0, 0, 255, 255] }, nodata: [0] }
    const chunk = { data: Int16Array.from([1, 2, 0, 1]), shape: [2, 2] }
    const { getTileData } = makeZarrRenderTileLoader(classes, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, { sliceSpec: [0, null, null], width: 2, height: 2 })
    expect(pixel(result, 0)).toEqual([255, 0, 0, 255])
    expect(pixel(result, 1)).toEqual([0, 0, 255, 255])
    expect(pixel(result, 2)).toEqual([0, 0, 0, 0])
  })

  it('reads the plane a band axis selects rather than the first', async () => {
    // Two bands of 2x2. Band 2 (bidx 2) is the plane of fifties.
    const chunk = { data: Float32Array.from([0, 0, 0, 0, 50, 50, 50, 50]), shape: [2, 2, 2] }
    const banded = { ...render, bidx: [2] }
    const { getTileData } = makeZarrRenderTileLoader(banded, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, { sliceSpec: [null, null, null], width: 2, height: 2 })
    // All four pixels read 50, so they share one colour that is not the ramp's
    // low end.
    const first = pixel(result, 0)
    expect(pixel(result, 3)).toEqual(first)
    expect(first[3]).toBe(255)
    expect(first).not.toEqual([68, 1, 84, 255])
  })

  it('returns null when the tile was aborted while the chunk was in flight', async () => {
    const chunk = { data: Float32Array.from([1]), shape: [1, 1] }
    const { getTileData } = makeZarrRenderTileLoader(render, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, {
      sliceSpec: [0, null, null], width: 1, height: 1, signal: { aborted: true },
    })
    expect(result).toBeNull()
  })

  // A plane the chunk does not carry indexes past the buffer, and `undefined`
  // written through the ramp draws an opaque garbage image.
  it('draws nothing for a bidx the chunk has no plane for', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const chunk = { data: Float32Array.from([1, 2, 3, 4]), shape: [2, 1, 2] }
    const banded = { ...render, bidx: [5] }
    const { getTileData } = makeZarrRenderTileLoader(banded, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, { sliceSpec: [null, null, null], width: 2, height: 1 })
    expect(result).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('builds the colour table once per layer, not once per chunk', async () => {
    let reads = 0
    const counted = { rescale: [[0, 100]] }
    Object.defineProperty(counted, 'colormap', { get() { reads++; return undefined } })
    const chunk = { data: Float32Array.from([1]), shape: [1, 1] }
    const { getTileData } = makeZarrRenderTileLoader(counted, { zarr: fakeZarr(chunk) })
    expect(reads).toBeGreaterThan(0)
    const atConstruction = reads
    const opts = { sliceSpec: [0, null, null], width: 1, height: 1 }
    await getTileData({}, opts)
    await getTileData({}, opts)
    expect(reads).toBe(atConstruction)
  })

  // --- A decimated tile still covers the whole tile ---------------------------
  //
  // `decimateSliceSpec` reads every nth sample of a chunk far larger than the
  // colormap budget, so the image is smaller than the tile it draws. The layer
  // meshes a tile over `width` by `height` of the tile's own pixels and samples
  // the image with normalised texture coordinates, so what it is told has to
  // stay the tile's footprint. Reported as the image's size instead, the mesh
  // covers 1/nth of the tile in each direction and the tile lands on a corner
  // of the ground it describes. WeatherNext 3 showed this: a 1801 by 3600 chunk
  // stepped by two drew the world over one quarter of it.
  it('reports the tile\'s own footprint for a decimated chunk', async () => {
    // Four samples standing in for a chunk read with a step.
    const chunk = { data: Float32Array.from([0, 50, 100, 0]), shape: [2, 2] }
    const { getTileData } = makeZarrRenderTileLoader(render, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, {
      sliceSpec: [0, { start: 0, stop: 4, step: 2 }, { start: 0, stop: 4, step: 2 }],
      width: 4,
      height: 4,
    })
    expect(result.width).toBe(4)
    expect(result.height).toBe(4)
    // The image itself stays the size of the samples that were read.
    expect(result.colorImage.width).toBe(2)
    expect(result.colorImage.height).toBe(2)
  })

  it('reports the tile\'s footprint for a decimated true-colour chunk', async () => {
    const trueColour = { bidx: [1, 2, 3], rescale: [[0, 255]] }
    const chunk = { data: Uint8Array.from([10, 20, 30]), shape: [3, 1, 1] }
    const { getTileData } = makeZarrRenderTileLoader(trueColour, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, {
      sliceSpec: [null, { start: 0, stop: 2, step: 2 }, { start: 0, stop: 2, step: 2 }],
      width: 2,
      height: 2,
    })
    expect(result).toMatchObject({ width: 2, height: 2 })
    expect(result.colorImage.width).toBe(1)
  })

  it('reports the tile\'s footprint while the display range is pending', async () => {
    // Task 3's path: a chunk that settles no range is handed back uncoloured,
    // and it carries the same footprint the coloured tile would.
    const flat = { colormap_name: 'viridis' }
    const chunk = { data: Float32Array.from([7, 7, 7, 7]), shape: [2, 2] }
    const { getTileData } = makeZarrRenderTileLoader(flat, {
      zarr: fakeZarr(chunk), autoRange: true,
    })
    const result = await getTileData({}, {
      sliceSpec: [0, { start: 0, stop: 4, step: 2 }, { start: 0, stop: 4, step: 2 }],
      width: 4,
      height: 4,
    })
    expect(result).toMatchObject({ width: 4, height: 4 })
    expect(result.colorImage).toBeUndefined()
  })

  it('returns null for a chunk it cannot shape', async () => {
    const { getTileData } = makeZarrRenderTileLoader(render, {
      zarr: fakeZarr({ data: Float32Array.from([1]), shape: [1] }),
    })
    expect(await getTileData({}, { sliceSpec: [0], width: 1, height: 1 })).toBeNull()
  })
})

describe('makeZarrRenderTileLoader, true colour', () => {
  const render = { bidx: [1, 2, 3], rescale: [[0, 255]] }

  it('composites three band planes into true colour', async () => {
    // Four bands (r, g, b, alpha) of one pixel, as an RGBA store writes them.
    const chunk = { data: Uint8Array.from([10, 20, 30, 255]), shape: [4, 1, 1] }
    const { getTileData } = makeZarrRenderTileLoader(render, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, { sliceSpec: [null, null, null], width: 1, height: 1 })
    expect(pixel(result, 0)).toEqual([10, 20, 30, 255])
  })

  it('composites a 2x2 tile in row-major order, plane by plane', async () => {
    const r = [1, 2, 3, 4]
    const g = [10, 20, 30, 40]
    const b = [100, 110, 120, 130]
    const chunk = { data: Uint8Array.from([...r, ...g, ...b]), shape: [3, 2, 2] }
    const { getTileData } = makeZarrRenderTileLoader(render, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, { sliceSpec: [null, null, null], width: 2, height: 2 })
    expect(pixel(result, 0)).toEqual([1, 10, 100, 255])
    expect(pixel(result, 3)).toEqual([4, 40, 130, 255])
  })

  it('stretches each band by its own rescale pair', async () => {
    const stretched = { bidx: [1, 2, 3], rescale: [[0, 10], [0, 100], [0, 1000]] }
    const chunk = { data: Uint16Array.from([10, 100, 1000]), shape: [3, 1, 1] }
    const { getTileData } = makeZarrRenderTileLoader(stretched, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, { sliceSpec: [null, null, null], width: 1, height: 1 })
    // Each band sits at the top of its own range, so each reads as full white.
    expect(pixel(result, 0)).toEqual([255, 255, 255, 255])
  })

  it('refuses a true-colour render of a chunk with no band axis', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const chunk = { data: Uint8Array.from([1, 2, 3, 4]), shape: [2, 2] }
    const { getTileData } = makeZarrRenderTileLoader(render, { zarr: fakeZarr(chunk) })
    expect(await getTileData({}, { sliceSpec: [0, null, null], width: 2, height: 2 })).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  // A plane the chunk does not carry indexes past the buffer, and `undefined`
  // is written opaque, so the tile draws a garbage image.
  it('draws nothing when the chunk carries fewer planes than bidx names', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const chunk = { data: Uint8Array.from([10, 20]), shape: [2, 1, 1] }
    const { getTileData } = makeZarrRenderTileLoader(render, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, { sliceSpec: [null, null, null], width: 1, height: 1 })
    expect(result).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('drops a pixel only where every channel is empty', async () => {
    const withNodata = { bidx: [1, 2, 3], rescale: [[0, 255]], nodata: 0 }
    // Pixel 0 is empty in all three channels; pixel 1 only in red.
    const chunk = { data: Uint8Array.from([0, 5, 0, 10, 0, 20]), shape: [3, 1, 2] }
    const { getTileData } = makeZarrRenderTileLoader(withNodata, { zarr: fakeZarr(chunk) })
    const result = await getTileData({}, { sliceSpec: [null, null, null], width: 2, height: 1 })
    expect(pixel(result, 0)).toEqual([0, 0, 0, 0])
    expect(pixel(result, 1)).toEqual([5, 10, 20, 255])
  })
})

describe('decimateSliceSpec', () => {
  const zarr = { slice: (start, stop, step) => ({ start, stop, step }) }
  const sl = (start, stop, step = 1) => ({ start, stop, step })

  it('leaves a tile inside the budget alone', () => {
    const spec = [0, sl(0, 512), sl(0, 512)]
    expect(decimateSliceSpec(spec, zarr)).toBe(spec)
  })

  it('steps over a chunk far larger than the budget', () => {
    // The FTW global store: 4096 by 4096 is 16.7M samples against a 4.19M
    // budget, so every second sample is read and the tile returns 2048 square.
    const spec = [0, sl(0, 4096), sl(0, 4096)]
    const out = decimateSliceSpec(spec, zarr)
    expect(out[1]).toMatchObject({ start: 0, stop: 4096, step: 2 })
    expect(out[2]).toMatchObject({ start: 0, stop: 4096, step: 2 })
    const pixels = Math.ceil(4096 / 2) ** 2
    expect(pixels).toBeLessThanOrEqual(2048 * 2048)
  })

  it('keeps the non-spatial entries untouched', () => {
    const spec = [3, null, sl(0, 8192), sl(0, 8192)]
    const out = decimateSliceSpec(spec, zarr)
    expect(out[0]).toBe(3)
    expect(out[1]).toBeNull()
    expect(out[2].step).toBeGreaterThan(1)
  })

  it('multiplies a step the layer already asked for', () => {
    const spec = [sl(0, 8192, 2), sl(0, 8192, 2)]
    // 4096 by 4096 effective samples, so it needs one more halving.
    const out = decimateSliceSpec(spec, zarr)
    expect(out[0].step).toBe(4)
  })

  it('leaves a spec it cannot measure alone', () => {
    const spec = [0, null, null]
    expect(decimateSliceSpec(spec, zarr)).toBe(spec)
    expect(decimateSliceSpec([sl(0, 10)], zarr)).toEqual([sl(0, 10)])
  })
})

describe('derivedDisplayRange', () => {
  it('clips to the 2nd and 98th percentile, so outliers do not own the ramp', () => {
    // 0 to 99 with the ends pulled far out. The percentiles land on 1 and 98,
    // which is where the bulk of the data starts and stops.
    const values = Float32Array.from({ length: 100 }, (_, i) => i)
    values[0] = -10000
    values[99] = 10000
    expect(derivedDisplayRange(values)).toEqual([1, 98])
  })

  it('ignores the variable no-data value', () => {
    const values = Float32Array.from([-9999, -9999, 10, 20, 30, 40, -9999])
    const [lo, hi] = derivedDisplayRange(values, { nodata: [-9999], minSamples: 2 })
    expect(lo).toBeGreaterThanOrEqual(10)
    expect(hi).toBeLessThanOrEqual(40)
  })

  it('ignores NaN and infinity, which is how a float store writes a gap', () => {
    const values = Float32Array.from([NaN, Infinity, -Infinity, 10, 20, 30, 40])
    expect(derivedDisplayRange(values, { minSamples: 2 })).toEqual([10, 40])
  })

  it('gives no range for constant data, rather than a degenerate one', () => {
    expect(derivedDisplayRange(Float32Array.from([5, 5, 5, 5]), { minSamples: 2 })).toBeNull()
  })

  it('gives no range when nothing survives the filter', () => {
    const floor = { minSamples: 2 }
    expect(derivedDisplayRange(Float32Array.from([NaN, NaN]), floor)).toBeNull()
    expect(derivedDisplayRange(Float32Array.from([7]), { ...floor, nodata: [7] })).toBeNull()
    expect(derivedDisplayRange(Float32Array.from([]), floor)).toBeNull()
  })

  it('gives a range from two values, which is the smallest usable one', () => {
    expect(derivedDisplayRange(Float32Array.from([10, 20]), { minSamples: 2 }))
      .toEqual([10, 20])
  })

  it('samples a large array deterministically, and twice over gives one answer', () => {
    // A global GFS grid is 721 by 1440, which is past the sample cap, so the
    // range comes from a subset. The subset must not move between calls, or a
    // variable would be coloured differently from one tile to the next.
    const values = Float32Array.from({ length: 721 * 1440 }, (_, i) => 250 + (i % 5000) / 100)
    const first = derivedDisplayRange(values)
    expect(derivedDisplayRange(values)).toEqual(first)
    // Within a degree of the true 2nd-98th percentile of 250 to 300.
    expect(first[0]).toBeGreaterThan(250)
    expect(first[0]).toBeLessThan(252)
    expect(first[1]).toBeGreaterThan(298)
    expect(first[1]).toBeLessThan(300)
  })

  it('refuses a handful of survivors, which would pin a degenerate window', () => {
    // A coastal chunk: 4 valid pixels in 128, spanning one degree. Accepting
    // it would clamp every later chunk to the ends of a 1 K ramp, which is
    // worse than the flat image this derivation exists to replace.
    const values = new Float32Array(128).fill(NaN)
    values.set([285, 285.4, 285.7, 286], 0)
    expect(derivedDisplayRange(values)).toBeNull()
  })

  it('refuses a survivor count below the absolute floor', () => {
    // Dense, so the fraction passes; there are simply too few of them for a
    // percentile to mean anything.
    expect(derivedDisplayRange(Float32Array.from({ length: 40 }, (_, i) => i))).toBeNull()
  })

  it('accepts a chunk that clears both floors', () => {
    const values = Float32Array.from({ length: 200 }, (_, i) => i)
    expect(derivedDisplayRange(values)).toEqual([3, 196])
  })

  it('reads no more than the sample cap', () => {
    const values = Float32Array.from({ length: 1000 }, (_, i) => i)
    // A cap of 10 reads every 100th value: 0, 100, ... 900.
    expect(derivedDisplayRange(values, { maxSamples: 10, minSamples: 2 })).toEqual([0, 900])
  })
})

describe('makeZarrRenderTileLoader, a range read from the data', () => {
  // Kelvin temperatures over a ramp left on its default 0 to 1 span: every
  // pixel saturates to the top of the colormap. This is every dynamical.org
  // variable, which declares neither a render nor statistics. 128 samples
  // clear the survivor floors that derivedDisplayRange applies.
  const W = 16, H = 8, N = W * H
  const kelvin = () => ({
    data: Float32Array.from({ length: N }, (_, i) => 250 + (i / (N - 1)) * 50),
    shape: [H, W],
  })
  // 124 of 128 samples are one value, so the 2nd and 98th percentile meet and
  // the chunk states no usable range. An all-ocean precipitation tile.
  const flat = () => {
    const data = new Float32Array(N).fill(300)
    data.set([250, 251, 349, 350], 0)
    return { data, shape: [H, W] }
  }
  const opts = { sliceSpec: [0, null, null], width: W, height: H }
  // A tile whose range was not settled when it decoded carries its samples
  // instead of an image, and is coloured at paint time. See the loader.
  const paint = (loader, tile) => loader.renderTile(tile).image

  it('stretches the ramp to the first chunk when nothing declares a range', async () => {
    const loader = makeZarrRenderTileLoader({}, { zarr: fakeZarr(kelvin()), autoRange: true })
    const result = await loader.getTileData({}, opts)
    // The chunk now spans the ramp rather than sitting at one end of it.
    expect(pixel(result, 0)).not.toEqual(pixel(result, N - 1))
    expect(pixel(result, 0)[0]).toBeLessThan(pixel(result, N - 1)[0])
    expect(pixel(result, 0)[3]).toBe(255)
  })

  it('keeps the first chunk range for every later chunk', async () => {
    const zarr = fakeZarr(kelvin())
    const loader = makeZarrRenderTileLoader({}, { zarr, autoRange: true })
    const first = await loader.getTileData({}, opts)
    zarr.get.mockResolvedValue(kelvin())
    const second = await loader.getTileData({}, opts)
    expect(second.colorImage.data).toEqual(first.colorImage.data)
    // A colder chunk reads as the low end of that same range, not as its own
    // full span.
    const cold = new Float32Array(N).fill(250)
    zarr.get.mockResolvedValue({ data: cold, shape: [H, W] })
    const result = await loader.getTileData({}, opts)
    expect(pixel(result, 0)).toEqual(pixel(first, 0))
  })

  it('leaves a declared range alone', async () => {
    const declared = { colormap_name: 'viridis', rescale: [[0, 1000]] }
    const loader = makeZarrRenderTileLoader(declared, {
      zarr: fakeZarr(kelvin()), autoRange: true,
    })
    const result = await loader.getTileData({}, opts)
    // 250 and 300 of 1000 both sit in the lower third of the ramp, so they
    // stay close together; a derived range would have pushed them apart.
    expect(pixel(result, 0)[2]).toBeGreaterThan(120)
    expect(pixel(result, N - 1)[2]).toBeGreaterThan(120)
  })

  it('derives nothing when the caller did not ask for it', async () => {
    const loader = makeZarrRenderTileLoader({}, { zarr: fakeZarr(kelvin()) })
    const result = await loader.getTileData({}, opts)
    expect(pixel(result, 0)).toEqual(pixel(result, N - 1))
  })

  describe('before the range settles', () => {
    it('holds a tile uncoloured rather than freezing it on 0 to 1', async () => {
      // The review case: a chunk whose middle 96% is one value states no
      // range. Colouring it against the default span and caching that would
      // leave it on screen under a different ramp from its neighbours.
      const loader = makeZarrRenderTileLoader({}, { zarr: fakeZarr(flat()), autoRange: true })
      const tile = await loader.getTileData({}, opts)
      expect(tile.colorImage).toBeUndefined()
      expect(tile).toMatchObject({ width: W, height: H })
    })

    it('repaints that tile once a later chunk settles the range', async () => {
      const zarr = fakeZarr(flat())
      const onRangeDerived = vi.fn()
      const loader = makeZarrRenderTileLoader({}, { zarr, autoRange: true, onRangeDerived })
      const held = await loader.getTileData({}, opts)
      expect(onRangeDerived).not.toHaveBeenCalled()
      const before = paint(loader, held).data.slice()

      zarr.get.mockResolvedValue(kelvin())
      const settled = await loader.getTileData({}, opts)
      // The later chunk both settles the range and asks for a repaint.
      expect(onRangeDerived).toHaveBeenCalledOnce()
      expect(pixel(settled, 0)[0]).toBeLessThan(pixel(settled, N - 1)[0])

      // Painting the held tile again now reads the settled range, and the
      // two tiles agree: 300 K is the same colour in both.
      const after = paint(loader, held)
      expect(after.data).not.toEqual(before)
      const heldAt300 = [...after.data.slice(4 * 64, 4 * 64 + 4)]
      const i300 = Math.round(((300 - 250) / 50) * (N - 1))
      expect(heldAt300).toEqual(pixel(settled, i300))
    })

    it('lets a full chunk win over a sparse one', async () => {
      const sparse = new Float32Array(N).fill(NaN)
      sparse.set([285, 285.4, 285.7, 286], 0)
      const zarr = fakeZarr({ data: sparse, shape: [H, W] })
      const loader = makeZarrRenderTileLoader({}, { zarr, autoRange: true })
      const held = await loader.getTileData({}, opts)
      expect(held.colorImage).toBeUndefined()

      zarr.get.mockResolvedValue(kelvin())
      const settled = await loader.getTileData({}, opts)
      // The 285 K pixels of the sparse tile now read against 250 to 300, not
      // against the 285 to 286 window they would have pinned.
      const painted = paint(loader, held)
      const i285 = Math.round(((285 - 250) / 50) * (N - 1))
      expect([...painted.data.slice(0, 4)]).toEqual(pixel(settled, i285))
    })

    it('asks for no repaint when the first chunk settles the range', async () => {
      const onRangeDerived = vi.fn()
      const loader = makeZarrRenderTileLoader({}, {
        zarr: fakeZarr(kelvin()), autoRange: true, onRangeDerived,
      })
      await loader.getTileData({}, opts)
      expect(onRangeDerived).not.toHaveBeenCalled()
    })
  })
})

// A growing archive pre-allocates the slice it is about to write. WeatherNext
// 3 publishes its newest `init_time` as all-NaN, so a map pinned to "the
// latest slice" draws nothing. The loader is where the samples already pass
// through, so it is where that is noticed — with one reference read, and no
// other fetch.
describe('makeZarrRenderTileLoader, an unwritten slice', () => {
  // The head of a four-slice time axis, which is what the default pin draws.
  const opts = { sliceSpec: [3, null, null], width: 2, height: 2 }
  const render = { colormap_name: 'viridis', rescale: [[0, 100]], nodata: -9 }
  const blank = () => ({ data: Float32Array.from([NaN, NaN, NaN, NaN]), shape: [2, 2] })
  const fill = () => ({ data: Float32Array.from([-9, -9, -9, -9]), shape: [2, 2] })
  const written = () => ({ data: Float32Array.from([1, 2, 3, 4]), shape: [2, 2] })
  // The report waits for a sibling chunk and then reads the reference, so the
  // test waits with it.
  const settle = () => new Promise(resolve => setTimeout(resolve, 5))

  // A store that answers per time index, so the head and the reference slice
  // can hold different things.
  const bySlice = (answer) => ({
    get: vi.fn(async (arr, spec) => answer(spec[0])),
    slice: (start, stop, step) => ({ start, stop, step }),
  })

  const loaderFor = (zarr, onEmptyChunk, extra = {}) => makeZarrRenderTileLoader(render, {
    zarr, onEmptyChunk, emptyAxis: 0, emptyDelay: 0, ...extra,
  })

  it('reports a head slice with nothing drawable in it', async () => {
    const onEmptyChunk = vi.fn()
    const zarr = bySlice(i => (i === 0 ? written() : blank()))
    await loaderFor(zarr, onEmptyChunk).getTileData({}, opts)
    await settle()
    expect(onEmptyChunk).toHaveBeenCalledOnce()
  })

  it('reports a head slice that is all no-data rather than all NaN', async () => {
    const onEmptyChunk = vi.fn()
    const zarr = bySlice(i => (i === 0 ? written() : fill()))
    await loaderFor(zarr, onEmptyChunk).getTileData({}, opts)
    await settle()
    expect(onEmptyChunk).toHaveBeenCalledOnce()
  })

  it('says nothing about a chunk that holds data', async () => {
    const onEmptyChunk = vi.fn()
    await loaderFor(bySlice(() => written()), onEmptyChunk).getTileData({}, opts)
    await settle()
    expect(onEmptyChunk).not.toHaveBeenCalled()
  })

  // The reader is looking somewhere this variable holds nothing: outside a
  // regional forecast's footprint, or over open ocean in a land variable.
  // Every slice is empty there, however well written, and moving the pin
  // would change their data and then blame the publisher for it.
  it('says nothing when the same ground is empty at the start of the axis', async () => {
    const onEmptyChunk = vi.fn()
    const zarr = bySlice(() => blank())
    await loaderFor(zarr, onEmptyChunk).getTileData({}, opts)
    await settle()
    expect(onEmptyChunk).not.toHaveBeenCalled()
    // The reference was read, and read once.
    expect(zarr.get.mock.calls.filter(([, spec]) => spec[0] === 0)).toHaveLength(1)
  })

  // Without this, a reference read for a tile the camera has already left
  // outlives the request that prompted it.
  it('forwards the tile\'s abort signal to the reference read', async () => {
    const onEmptyChunk = vi.fn()
    const signal = new AbortController().signal
    const zarr = bySlice(() => blank())
    await loaderFor(zarr, onEmptyChunk).getTileData({}, { ...opts, signal })
    await settle()
    const reference = zarr.get.mock.calls.find(([, spec]) => spec[0] === 0)
    expect(reference[2]).toEqual({ signal })
  })

  // A patchy variable can hand back its first empty tile from ground it never
  // covers. The reference says "nothing here", which is true of that tile and
  // says nothing about the slice — so the next empty tile gets its own.
  it('tries again when the reference says nothing either way', async () => {
    const onEmptyChunk = vi.fn()
    // Written at the reference slice only where the tile starts at row 0.
    const zarr = {
      get: vi.fn(async (arr, spec) => {
        if (spec[0] !== 0) {return blank()}
        return spec[1]?.start === 0 ? written() : blank()
      }),
      slice: (start, stop, step) => ({ start, stop, step }),
    }
    const { getTileData } = loaderFor(zarr, onEmptyChunk)
    await getTileData({}, { ...opts, sliceSpec: [3, { start: 64 }, null] })
    await settle()
    expect(onEmptyChunk).not.toHaveBeenCalled()

    await getTileData({}, { ...opts, sliceSpec: [3, { start: 0 }, null] })
    await settle()
    expect(onEmptyChunk).toHaveBeenCalledOnce()
  })

  it('gives up after three inconclusive references', async () => {
    const onEmptyChunk = vi.fn()
    const zarr = bySlice(() => blank())
    const { getTileData } = loaderFor(zarr, onEmptyChunk)
    for (let i = 0; i < 5; i++) {
      await getTileData({}, opts)
      await settle()
    }
    expect(onEmptyChunk).not.toHaveBeenCalled()
    expect(zarr.get.mock.calls.filter(([, spec]) => spec[0] === 0)).toHaveLength(3)
  })

  it('says nothing when the reference read fails', async () => {
    const onEmptyChunk = vi.fn()
    const zarr = bySlice((i) => {
      if (i === 0) {throw new Error('NetworkError')}
      return blank()
    })
    await loaderFor(zarr, onEmptyChunk).getTileData({}, opts)
    await settle()
    expect(onEmptyChunk).not.toHaveBeenCalled()
  })

  // Already at the start of the axis: there is no older slice to compare
  // against, and nowhere to step either.
  it('says nothing for a head slice that is the start of the axis', async () => {
    const onEmptyChunk = vi.fn()
    const zarr = bySlice(() => blank())
    await loaderFor(zarr, onEmptyChunk)
      .getTileData({}, { ...opts, sliceSpec: [0, null, null] })
    await settle()
    expect(onEmptyChunk).not.toHaveBeenCalled()
  })

  // The corner of a coastal grid decodes to nothing drawable on a slice that
  // is fully written. One empty chunk is not an unwritten slice.
  it('says nothing when a sibling chunk holds data', async () => {
    const onEmptyChunk = vi.fn()
    let head = blank()
    const zarr = {
      get: vi.fn(async (arr, spec) => (spec[0] === 0 ? written() : head)),
      slice: (start, stop, step) => ({ start, stop, step }),
    }
    const { getTileData } = loaderFor(zarr, onEmptyChunk, { emptyDelay: 20 })
    await getTileData({}, opts)
    head = written()
    await getTileData({}, opts)
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(onEmptyChunk).not.toHaveBeenCalled()
  })

  // The reference read is asynchronous, and the layer goes on decoding while
  // it is in flight. A sibling that holds data is the answer whenever it
  // lands, including in that window, so the verdict reads the evidence again
  // after its await instead of the evidence it had before it.
  it('says nothing when a sibling lands during the reference read', async () => {
    const onEmptyChunk = vi.fn()
    let releaseRef
    const refRead = new Promise(resolve => { releaseRef = resolve })
    let head = blank()
    const zarr = {
      get: vi.fn(async (arr, spec) => {
        if (spec[0] !== 0) {return head}
        await refRead
        // The reference is written, so on its own evidence the head slice is
        // unwritten. The sibling below says otherwise.
        return written()
      }),
      slice: (start, stop, step) => ({ start, stop, step }),
    }
    const { getTileData } = loaderFor(zarr, onEmptyChunk)
    await getTileData({}, opts)
    // Let the timer fire and the reference read start.
    await settle()
    head = written()
    await getTileData({}, opts)
    releaseRef()
    await settle()
    expect(onEmptyChunk).not.toHaveBeenCalled()
  })

  // The shipped wait, rather than the zero the tests above use: a sibling that
  // lands after it cannot call the verdict back. The cost of the trade is one
  // slice, and the reference read still has to agree.
  it('reports a sibling that lands after the shipped wait', async () => {
    const onEmptyChunk = vi.fn()
    const zarr = bySlice(i => (i === 0 ? written() : blank()))
    const { getTileData } = makeZarrRenderTileLoader(render, {
      zarr, onEmptyChunk, emptyAxis: 0,
    })
    await getTileData({}, opts)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(onEmptyChunk).not.toHaveBeenCalled()
    await new Promise(resolve => setTimeout(resolve, 450))
    expect(onEmptyChunk).toHaveBeenCalledOnce()
  })

  // Moving the pin rebuilds the layer, and the new loader asks again. One
  // report per loader is what bounds the walk from the caller's side.
  it('reports once, however many chunks are empty', async () => {
    const onEmptyChunk = vi.fn()
    const zarr = bySlice(i => (i === 0 ? written() : blank()))
    const { getTileData } = loaderFor(zarr, onEmptyChunk)
    await getTileData({}, opts)
    await getTileData({}, opts)
    await settle()
    expect(onEmptyChunk).toHaveBeenCalledOnce()
  })

  it('costs nothing when no caller is listening', async () => {
    const zarr = bySlice(() => blank())
    const { getTileData } = makeZarrRenderTileLoader(render, { zarr })
    const result = await getTileData({}, opts)
    expect(result.width).toBe(2)
    // No reference read, because nothing would act on it.
    expect(zarr.get.mock.calls.filter(([, spec]) => spec[0] === 0)).toHaveLength(0)
  })
})

describe('chunkHoldsSamples', () => {
  it('is false for an all-NaN slice', () => {
    expect(chunkHoldsSamples(Float32Array.from([NaN, NaN]))).toBe(false)
  })

  it('is false for a slice that is all fill', () => {
    expect(chunkHoldsSamples(Float32Array.from([-9, -9]), { nodata: [-9] })).toBe(false)
  })

  it('is true for a constant field, which a display range refuses', () => {
    const flat = Float32Array.from({ length: 256 }, () => 7)
    expect(derivedDisplayRange(flat)).toBeNull()
    expect(chunkHoldsSamples(flat)).toBe(true)
  })

  it('is true for an integer variable written as bigints', () => {
    expect(chunkHoldsSamples(BigInt64Array.from([3n, 4n]))).toBe(true)
  })

  it('is false for no samples at all', () => {
    expect(chunkHoldsSamples(new Float32Array(0))).toBe(false)
    expect(chunkHoldsSamples(null)).toBe(false)
  })
})
