import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BANDWIDTH_MIN_BYTES,
  createRangeLimiter,
  limitConcurrency,
  MAX_FOOTER_BYTES,
  MAX_TRANSFER_BYTES,
  observedBytesPerSecond,
  openParquetFile,
  PARQUET_BYTE_BUDGET,
  PARQUET_FOOTER_INVALID,
  PARQUET_FOOTER_TOO_LARGE,
  PARQUET_RANGE_IGNORED,
  PARQUET_RANGE_MISMATCH,
  probeFooterSize,
  rangeCheckedFetch,
  resetObservedBandwidth,
} from '../../src/utils/parquetTransport.js'
import { WORKING_COPY_MAX_BYTES } from '../../src/utils/parquetShared.js'
// The codes themselves live in parquetShared.js, which loads no reader; taking
// them from the transport here also covers its re-export of them.
import * as shared from '../../src/utils/parquetShared.js'

// The limiter and its range merging are covered by parquetConcurrency.spec.js,
// which reaches them through utils/parquet.js, the way the loader does. This
// file covers what the transport adds around them: the checks on a ranged
// response and the metadata footer budget.

const rangedInit = (value) => ({ headers: new Headers({ Range: value }) })

describe('rangeCheckedFetch', () => {
  it('passes a request without a Range header through', async () => {
    const head = new Response(null, { status: 200 })
    const checked = rangeCheckedFetch(async () => head)

    expect(await checked('https://example.test/x.parquet', { method: 'HEAD' })).toBe(head)
  })

  it('refuses an HTTP 200 answer to a ranged GET instead of reading the whole file', async () => {
    const whole = new Response(new ArrayBuffer(1000), { status: 200 })
    const checked = rangeCheckedFetch(async () => whole)

    await expect(checked('https://example.test/x.parquet', rangedInit('bytes=0-99')))
      .rejects.toMatchObject({ code: PARQUET_RANGE_IGNORED })
  })

  it('refuses a 206 with no Content-Range', async () => {
    const checked = rangeCheckedFetch(async () => new Response(new ArrayBuffer(100), { status: 206 }))

    await expect(checked('https://example.test/x.parquet', rangedInit('bytes=0-99')))
      .rejects.toMatchObject({ code: PARQUET_RANGE_MISMATCH })
  })

  it('refuses a 206 that answers a different range', async () => {
    const checked = rangeCheckedFetch(async () => new Response(new ArrayBuffer(100), {
      status: 206, headers: { 'Content-Range': 'bytes 500-599/1000' },
    }))

    await expect(checked('https://example.test/x.parquet', rangedInit('bytes=0-99')))
      .rejects.toMatchObject({ code: PARQUET_RANGE_MISMATCH })
  })

  it('accepts a 206 over the range that was asked for', async () => {
    const answer = new Response(new ArrayBuffer(100), {
      status: 206, headers: { 'Content-Range': 'bytes 0-99/1000' },
    })
    const checked = rangeCheckedFetch(async () => answer)
    const got = await checked('https://example.test/x.parquet', rangedInit('bytes=0-99'))

    expect(got.status).toBe(206)
    expect((await got.arrayBuffer()).byteLength).toBe(100)
  })

  it('accepts an open-ended range, which hyparquet sends for a read to the end', async () => {
    const answer = new Response(new ArrayBuffer(8), {
      status: 206, headers: { 'Content-Range': 'bytes 992-999/1000' },
    })
    const checked = rangeCheckedFetch(async () => answer)
    const got = await checked('https://example.test/x.parquet', rangedInit('bytes=992-'))

    expect((await got.arrayBuffer()).byteLength).toBe(8)
  })

  // The Source Cooperative gateway answers a few of the ranges of a
  // multi-partition scan with an empty body, under load and at random. One
  // retry of that range has always answered in full.
  describe('a short body', () => {
    // A 206 whose Content-Range is right and whose body is `bytes` long.
    const partial = (start, end, bytes, total = 1000) => new Response(new ArrayBuffer(bytes), {
      status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
    })

    it('is read again, and the second answer stands', async () => {
      const serve = vi.fn()
        .mockResolvedValueOnce(partial(0, 99, 0))
        .mockResolvedValueOnce(partial(0, 99, 100))
      const checked = rangeCheckedFetch(serve)

      const got = await checked('https://example.test/x.parquet', rangedInit('bytes=0-99'))

      expect((await got.arrayBuffer()).byteLength).toBe(100)
      expect(serve).toHaveBeenCalledTimes(2)
    })

    it('is asked for in halves on the second retry', async () => {
      const ranges = []
      const serve = vi.fn(async (url, init) => {
        const asked = new Headers(init.headers).get('Range')
        ranges.push(asked)
        if (asked === 'bytes=0-99') {return partial(0, 99, 0)}
        const [start, end] = /bytes=(\d+)-(\d+)/.exec(asked).slice(1).map(Number)
        return partial(start, end, end - start + 1)
      })
      const checked = rangeCheckedFetch(serve)

      const got = await checked('https://example.test/x.parquet', rangedInit('bytes=0-99'))

      expect((await got.arrayBuffer()).byteLength).toBe(100)
      expect(ranges).toEqual(['bytes=0-99', 'bytes=0-99', 'bytes=0-49', 'bytes=50-99'])
    })

    it('is a failure once the retries are spent', async () => {
      const serve = vi.fn(async (url, init) => {
        const [start, end] = /bytes=(\d+)-(\d+)/
          .exec(new Headers(init.headers).get('Range')).slice(1).map(Number)
        return partial(start, end, 0)
      })
      const checked = rangeCheckedFetch(serve)

      await expect(checked('https://example.test/x.parquet', rangedInit('bytes=0-99')))
        .rejects.toMatchObject({ code: PARQUET_RANGE_MISMATCH })
      // The first read, one retry of the whole range, and two halves.
      expect(serve).toHaveBeenCalledTimes(4)
    })

    it('stops at once when the read is aborted part way through the retries', async () => {
      const abort = new AbortController()
      const serve = vi.fn(async () => {
        abort.abort()
        return partial(0, 99, 0)
      })
      const checked = rangeCheckedFetch(serve)
      const init = { ...rangedInit('bytes=0-99'), signal: abort.signal }

      await expect(checked('https://example.test/x.parquet', init))
        .rejects.toMatchObject({ name: 'AbortError' })
      expect(serve).toHaveBeenCalledTimes(1)
    })
  })

  // A read of a large file is hundreds of ranged requests over minutes, and a
  // single reset connection used to end all of it: fetch rejects with a bare
  // TypeError that no status check can see.
  describe('a failure below HTTP', () => {
    const partial = (start, end, bytes, total = 1000) => new Response(new ArrayBuffer(bytes), {
      status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
    })

    it('sends the range once more and takes the answer', async () => {
      const serve = vi.fn()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce(partial(0, 99, 100))
      const checked = rangeCheckedFetch(serve)

      const got = await checked('https://example.test/x.parquet', rangedInit('bytes=0-99'))

      expect((await got.arrayBuffer()).byteLength).toBe(100)
      expect(serve).toHaveBeenCalledTimes(2)
    })

    it('gives up after the one retry', async () => {
      const serve = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
      const checked = rangeCheckedFetch(serve)

      await expect(checked('https://example.test/x.parquet', rangedInit('bytes=0-99')))
        .rejects.toThrow('Failed to fetch')
      expect(serve).toHaveBeenCalledTimes(2)
    })

    it('does not retry an abort', async () => {
      const abort = new AbortController()
      abort.abort()
      const serve = vi.fn().mockRejectedValue(new DOMException('Aborted', 'AbortError'))
      const checked = rangeCheckedFetch(serve)
      const init = { ...rangedInit('bytes=0-99'), signal: abort.signal }

      await expect(checked('https://example.test/x.parquet', init))
        .rejects.toMatchObject({ name: 'AbortError' })
      expect(serve).toHaveBeenCalledTimes(1)
    })

    // A budget or a range check is the transport's own answer and says what is
    // wrong. Asking again would only spend the wait twice.
    it('does not retry a transport error', async () => {
      const serve = vi.fn(async () => new Response(new ArrayBuffer(1000), { status: 200 }))
      const checked = rangeCheckedFetch(serve)

      await expect(checked('https://example.test/x.parquet', rangedInit('bytes=0-99')))
        .rejects.toMatchObject({ code: PARQUET_RANGE_IGNORED })
      expect(serve).toHaveBeenCalledTimes(1)
    })
  })
})

describe('limitConcurrency', () => {
  it('rejects a slice the server answered short rather than reading it at the wrong offset', async () => {
    const limited = limitConcurrency({
      byteLength: 1000,
      slice: async () => new ArrayBuffer(10),
    })

    await expect(limited.slice(0, 100)).rejects.toMatchObject({ code: PARQUET_RANGE_MISMATCH })
  })
})

// The ceiling that a footer cannot talk down. Every other budget in the read
// path is priced from numbers the remote host wrote into the file: a footer
// that omits its uncompressed sizes prices a multi-gigabyte scan at nothing,
// and the decoded budget that should have stopped it never fires. This one
// counts what arrived.
describe('the transfer budget', () => {
  // A file of `size` bytes whose host answers every range in full.
  const host = (size = 1_000_000) => ({
    byteLength: size,
    slice: async (start, end = size) => new ArrayBuffer(end - start),
  })

  it('stops a read that has received more than its budget', async () => {
    const limited = limitConcurrency(host(), { maxTransferBytes: 1000 })

    expect((await limited.slice(0, 600)).byteLength).toBe(600)
    await expect(limited.slice(600, 1800))
      .rejects.toMatchObject({ code: PARQUET_BYTE_BUDGET, maxBytes: 1000 })
  })

  it('asks for nothing once the budget is spent', async () => {
    const file = host()
    const slice = vi.fn(file.slice)
    const limited = limitConcurrency({ ...file, slice }, { maxTransferBytes: 1000 })

    await limited.slice(0, 1000)
    await expect(limited.slice(1000, 1100)).rejects.toMatchObject({ code: PARQUET_BYTE_BUDGET })
    expect(slice).toHaveBeenCalledTimes(1)
  })

  // One read run is one signal, however many partitions it opens. A working set
  // over 58 files has to meet one ceiling and not 58 of them, which is the whole
  // reason the budget is not per file.
  it('is shared by every file a run opens under one signal', async () => {
    const signal = new AbortController().signal
    const limiter = createRangeLimiter({ maxTransferBytes: 1000 })
    const first = limiter.wrap(host(), { signal })
    const second = limiter.wrap(host(), { signal })

    await first.slice(0, 800)
    await expect(second.slice(0, 800))
      .rejects.toMatchObject({ code: PARQUET_BYTE_BUDGET, maxBytes: 1000 })
  })

  // A limiter outlives one read: ParquetViewer keeps one per asset. A file
  // wrapped with no signal of its own is a run of its own, so honest reads of
  // one session never add up into a refusal nobody earned.
  it('is not shared between runs of one limiter', async () => {
    const limiter = createRangeLimiter({ maxTransferBytes: 1000 })
    const first = limiter.wrap(host(), { signal: new AbortController().signal })
    const second = limiter.wrap(host(), { signal: new AbortController().signal })

    await first.slice(0, 900)
    expect((await second.slice(0, 900)).byteLength).toBe(900)
  })

  // A range over MAX_MERGED_RANGE is fetched in pieces, and every piece is
  // charged: that is the shape of the unbounded read, which walks row group
  // after row group of real compressed bytes.
  it('charges each piece of a range too large for one request', async () => {
    const limited = limitConcurrency(host(32_000), { maxTransferBytes: 12_000, maxMerged: 4_000 })

    await expect(limited.slice(0, 32_000)).rejects.toMatchObject({ code: PARQUET_BYTE_BUDGET })
  })

  // A backstop and not a product budget: it clears the largest copy the app
  // itself allows, plus the scan that found it.
  it('defaults to twice the most a working copy may hold', () => {
    expect(MAX_TRANSFER_BYTES).toBe(2 * WORKING_COPY_MAX_BYTES)
  })
})

// A file whose trailer declares `footerBytes` bytes of metadata.
function fileWithFooter(footerBytes, size = 1000) {
  const bytes = new Uint8Array(size)
  const view = new DataView(bytes.buffer)
  view.setUint32(size - 8, footerBytes, true)
  bytes.set([0x50, 0x41, 0x52, 0x31], size - 4)
  return bytes
}

const asyncBuffer = (bytes) => ({
  byteLength: bytes.byteLength,
  slice: async (start, end = bytes.byteLength) => bytes.slice(start, end).buffer,
})

describe('probeFooterSize', () => {
  it('reads the footer length from the trailer', async () => {
    expect(await probeFooterSize(asyncBuffer(fileWithFooter(400)))).toBe(400)
  })

  it('says nothing about a file too short to hold a trailer', async () => {
    expect(await probeFooterSize(asyncBuffer(new Uint8Array(4)))).toBeNull()
  })

  it('says nothing when the magic is not PAR1', async () => {
    const bytes = fileWithFooter(400)
    bytes.set([0x50, 0x41, 0x52, 0x45], bytes.byteLength - 4)

    expect(await probeFooterSize(asyncBuffer(bytes))).toBeNull()
  })

  it('refuses a declared length the file cannot hold', async () => {
    await expect(probeFooterSize(asyncBuffer(fileWithFooter(5000, 1000))))
      .rejects.toMatchObject({ code: PARQUET_FOOTER_INVALID })
  })
})

describe('openParquetFile', () => {
  const URL = 'https://example.test/x.parquet'

  // Serves `bytes` over HEAD and ranged GET, as a host that honours Range does.
  function serve(bytes) {
    return vi.fn(async (url, init = {}) => {
      const total = bytes.byteLength
      if (init.method === 'HEAD') {
        return new Response(null, { status: 200, headers: { 'Content-Length': String(total) } })
      }
      const range = /bytes=(\d+)-(\d*)/.exec(new Headers(init.headers).get('Range') || '')
      const start = Number(range[1])
      const end = range[2] === '' ? total - 1 : Number(range[2])
      return new Response(bytes.slice(start, end + 1).buffer, {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
      })
    })
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('opens a file whose footer fits the budget', async () => {
    vi.stubGlobal('fetch', serve(fileWithFooter(400)))
    const file = await openParquetFile(URL)

    expect(file.byteLength).toBe(1000)
  })

  it('refuses a footer over the budget before fetching it', async () => {
    const fetchStub = serve(fileWithFooter(500))
    vi.stubGlobal('fetch', fetchStub)

    await expect(openParquetFile(URL, { maxFooterBytes: 64 }))
      .rejects.toMatchObject({ code: PARQUET_FOOTER_TOO_LARGE, bytes: 500, maxBytes: 64 })
    // The HEAD probe and the 8-byte trailer read, and nothing more.
    expect(fetchStub).toHaveBeenCalledTimes(2)
  })

  it('refuses a host that answers a range with the whole file', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      if (init.method === 'HEAD') {
        return new Response(null, { status: 200, headers: { 'Content-Length': '1000' } })
      }
      return new Response(fileWithFooter(400).buffer, { status: 200 })
    }))

    // Opening a file this size asks for no range (its footer cannot be over
    // the budget), so the refusal lands on the first read of it.
    const file = await openParquetFile(URL)

    await expect(file.slice(0, 10)).rejects.toMatchObject({ code: PARQUET_RANGE_IGNORED })
  })

  it('refuses a host that answers the trailer probe with the whole file', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      if (init.method === 'HEAD') {
        return new Response(null, { status: 200, headers: { 'Content-Length': '1000' } })
      }
      return new Response(fileWithFooter(400).buffer, { status: 200 })
    }))

    await expect(openParquetFile(URL, { maxFooterBytes: 64 }))
      .rejects.toMatchObject({ code: PARQUET_RANGE_IGNORED })
  })

  it('asks for no range at all when the file cannot hold an over-budget footer', async () => {
    const fetchStub = serve(fileWithFooter(400))
    vi.stubGlobal('fetch', fetchStub)
    await openParquetFile(URL)

    // The HEAD probe and nothing else.
    expect(fetchStub).toHaveBeenCalledTimes(1)
  })

  it('budgets the footer at 16 MiB by default', () => {
    expect(MAX_FOOTER_BYTES).toBe(16 * 1024 * 1024)
  })

  it('re-exports the codes a consumer can read without loading the reader', () => {
    expect(PARQUET_RANGE_IGNORED).toBe(shared.PARQUET_RANGE_IGNORED)
    expect(PARQUET_FOOTER_TOO_LARGE).toBe(shared.PARQUET_FOOTER_TOO_LARGE)
    expect(shared.PARQUET_BYTE_BUDGET).toBe('byteBudget')
  })
})

// ---------------------------------------------------------------------------
// What the connection turned out to be
// ---------------------------------------------------------------------------
//
// The rate is measured here because every ranged read of a session passes
// through this module. It sizes the copy a reader opens a large collection
// with, so the one thing it must never do is state a rate off a sample too
// small to mean anything: null is the honest answer, and the caller falls back
// to the pessimistic constant.

describe('observedBytesPerSecond', () => {
  let clock = 0

  const ranged = (bytes, ms) => {
    const checked = rangeCheckedFetch(async () => {
      clock += ms
      return new Response(new ArrayBuffer(bytes), {
        status: 206, headers: { 'Content-Range': `bytes 0-${bytes - 1}/${bytes}` },
      })
    })
    return checked('https://example.test/x.parquet', rangedInit(`bytes=0-${bytes - 1}`))
  }

  beforeEach(() => {
    clock = 0
    resetObservedBandwidth()
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetObservedBandwidth()
  })

  it('states nothing before anything has been read', () => {
    expect(observedBytesPerSecond()).toBeNull()
  })

  it('states nothing off a sample of a few kilobytes', async () => {
    await ranged(4 * 1024, 2000)

    expect(observedBytesPerSecond()).toBeNull()
  })

  // Enough bytes, but over too short a span for the figure to describe a
  // connection rather than one lucky request.
  it('states nothing off a sample of under a second', async () => {
    await ranged(BANDWIDTH_MIN_BYTES * 4, 500)

    expect(observedBytesPerSecond()).toBeNull()
  })

  it('states the bytes it moved over the time it spent moving them', async () => {
    await ranged(512 * 1024, 1000)
    await ranged(512 * 1024, 1000)

    expect(observedBytesPerSecond()).toBeCloseTo(512 * 1024, 0)
  })

  // Time the reader spent reading nothing is not time the connection was slow.
  it('counts no time between reads', async () => {
    await ranged(1024 * 1024, 1000)
    clock += 60_000
    await ranged(1024 * 1024, 1000)

    expect(observedBytesPerSecond()).toBeCloseTo(1024 * 1024, 0)
  })
})
