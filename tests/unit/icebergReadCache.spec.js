import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cachedResolver, clearReadCache, READ_CACHE_MAX_TABLES, READ_CACHE_TTL_MS, sharedForTable,
} from '../../src/utils/icebergReadCache.js'

// A resolver whose files hold the bytes of their path, and which counts its reads.
function counting() {
  const calls = { open: [], slice: [] }
  const base = {
    marker: 'kept',
    async reader(path) {
      calls.open.push(path)
      return {
        byteLength: 100,
        async slice(start, end) {
          calls.slice.push(`${path}:${start}:${end ?? ''}`)
          return new Uint8Array([start]).buffer
        },
      }
    },
  }
  return { base, calls }
}

describe('cachedResolver', () => {
  it('opens a path once and reads a range once, however many readers ask', async () => {
    const { base, calls } = counting()
    const resolver = cachedResolver(base)

    const [a, b] = await Promise.all([resolver.reader('m.json'), resolver.reader('m.json')])
    const [x, y] = await Promise.all([a.slice(0, 10), b.slice(0, 10)])

    expect(calls.open).toEqual(['m.json'])
    expect(calls.slice).toEqual(['m.json:0:10'])
    expect(x).toBe(y)
  })

  it('reads another range or another path separately', async () => {
    const { base, calls } = counting()
    const resolver = cachedResolver(base)

    await (await resolver.reader('a')).slice(0, 10)
    await (await resolver.reader('a')).slice(10, 20)
    await (await resolver.reader('b')).slice(0, 10)

    expect(calls.open).toEqual(['a', 'b'])
    expect(calls.slice).toEqual(['a:0:10', 'a:10:20', 'b:0:10'])
  })

  it('keeps the other parts of the resolver', () => {
    expect(cachedResolver(counting().base).marker).toBe('kept')
  })

  it('does not keep a failed open, so a retry reads again', async () => {
    const reader = vi.fn()
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce({ byteLength: 1, slice: async () => new ArrayBuffer(1) })
    const resolver = cachedResolver({ reader })

    await expect(resolver.reader('p')).rejects.toThrow('503')
    await expect(resolver.reader('p')).resolves.toBeTruthy()
    expect(reader).toHaveBeenCalledTimes(2)
  })

  it('does not keep a failed range, so a retry reads again', async () => {
    const slice = vi.fn()
      .mockRejectedValueOnce(new Error('cut short'))
      .mockResolvedValueOnce(new ArrayBuffer(4))
    const resolver = cachedResolver({ reader: async () => ({ byteLength: 10, slice }) })
    const source = await resolver.reader('p')

    await expect(source.slice(0, 4)).rejects.toThrow('cut short')
    await expect(source.slice(0, 4)).resolves.toBeInstanceOf(ArrayBuffer)
    expect(slice).toHaveBeenCalledTimes(2)
  })
})

describe('sharedForTable', () => {
  beforeEach(() => clearReadCache())

  it('gives every reader of a table the same entry', () => {
    const create = vi.fn(() => ({}))

    expect(sharedForTable('https://x/t', create)).toBe(sharedForTable('https://x/t', create))
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('keeps tables apart', () => {
    expect(sharedForTable('https://x/a', () => ({}))).not.toBe(sharedForTable('https://x/b', () => ({})))
  })

  it('makes a new entry once the old one is past the TTL', () => {
    const first = sharedForTable('https://x/t', () => ({}), 1000)

    expect(sharedForTable('https://x/t', () => ({}), 1000 + READ_CACHE_TTL_MS - 1)).toBe(first)
    expect(sharedForTable('https://x/t', () => ({}), 1000 + READ_CACHE_TTL_MS)).not.toBe(first)
  })

  it('drops the oldest table when too many are held', () => {
    const first = sharedForTable('https://x/0', () => ({}))
    for (let i = 1; i <= READ_CACHE_MAX_TABLES; i++) {sharedForTable(`https://x/${i}`, () => ({}))}

    expect(sharedForTable('https://x/0', () => ({}))).not.toBe(first)
  })
})
