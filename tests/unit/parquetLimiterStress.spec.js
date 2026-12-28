// A stress reproduction of the 58-partition scan that died on
// data.source.coop/vida/dre-atlas: many files on one shared limiter, runs that
// supersede each other mid-flight, un-awaited lookahead reads, and a gateway
// that answers an over-large byte range with nothing.
import { describe, expect, it, vi } from 'vitest';
import {
  createRangeLimiter,
  PARQUET_RANGE_MISMATCH,
} from '../../src/utils/parquetTransport';

// A deterministic jitter, so a failure here is reproducible.
function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const tick = () => new Promise(resolve => {
  setTimeout(resolve, 0);
});

/**
 * A fake ranged host over one file.
 *
 * Byte `i` of file `id` is `(i * 31 + id * 7) % 256`, so a range served from
 * the wrong file or the wrong offset is caught by its contents and not only by
 * its length.
 *
 * @param options.truncateOver Answer a range longer than this with 0 bytes, as
 *   the Source Cooperative gateway did for a 13 MB range under load.
 */
function fakeHost(id, byteLength, {
  random = makeRandom(id + 1), signal = null, truncateOver = Infinity,
} = {}) {
  const fetches = [];
  const byteAt = i => (i * 31 + id * 7) % 256;
  return {
    fetches,
    byteAt,
    file: {
      byteLength,
      slice(start, end) {
        fetches.push([start, end]);
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            if (signal?.aborted) {
              reject(signal.reason ?? new Error('aborted'));
              return;
            }
            if (end - start > truncateOver) {
              resolve(new ArrayBuffer(0));
              return;
            }
            resolve(Uint8Array.from({ length: end - start }, (_, i) => byteAt(start + i)).buffer);
          }, Math.floor(random() * 4));
        });
      },
    },
  };
}

// Every byte of `buffer` is the byte the host holds at `start + i`.
function expectBytes(buffer, host, start, length) {
  expect(buffer.byteLength).toBe(length);
  const got = new Uint8Array(buffer);
  const want = Uint8Array.from({ length }, (_, i) => host.byteAt(start + i));
  expect(got).toEqual(want);
}

describe('createRangeLimiter under a many-partition scan', () => {
  // 300 reads over real timers: a loaded CI runner can pass 5 s without a hang.
  it('serves every live range while other runs abort mid-flight', { timeout: 20000 }, async () => {
    const unhandled = vi.fn();
    globalThis.process?.on('unhandledRejection', unhandled);
    try {
      const limiter = createRangeLimiter({ max: 16 });
      const dying = new AbortController();
      const live = new AbortController();
      const size = 1 << 20;
      const reads = [];
      const checks = [];

      // 60 partitions, half on a run that is about to be superseded.
      for (let id = 0; id < 60; id++) {
        const doomed = id % 2 === 0;
        const controller = doomed ? dying : live;
        const host = fakeHost(id, size, { signal: controller.signal });
        const wrapped = limiter.wrap(host.file, { signal: controller.signal });
        // The footer trailer, then scattered column chunks, as hyparquet asks.
        const ranges = [[size - 8, size], [0, 4], [1000, 9000], [9000, 17000], [500000, 530000]];
        for (const [start, end] of ranges) {
          const read = wrapped.slice(start, end);
          reads.push(read);
          if (doomed) {
            // The lookahead's reads: started, never awaited.
            read.catch(() => {});
          } else {
            checks.push({ read, host, start, length: end - start });
          }
        }
      }

      // Supersede the first run while its fetches are in flight.
      await tick();
      dying.abort();

      const settled = await Promise.allSettled(reads);
      for (const check of checks) {
        // eslint-disable-next-line no-await-in-loop
        expectBytes(await check.read, check.host, check.start, check.length);
      }
      // No live read may fail, and no aborted read may come back short.
      const mismatched = settled.filter(
        r => r.status === 'rejected' && r.reason?.code === PARQUET_RANGE_MISMATCH);
      expect(mismatched).toEqual([]);
      await tick();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      globalThis.process?.off('unhandledRejection', unhandled);
    }
  });

  it('issues no fetch for a file whose signal has already aborted', async () => {
    const limiter = createRangeLimiter({ max: 4 });
    const controller = new AbortController();
    const host = fakeHost(1, 1 << 20, { signal: controller.signal });
    const wrapped = limiter.wrap(host.file, { signal: controller.signal });

    const queued = [wrapped.slice(0, 100), wrapped.slice(2000, 2100)];
    controller.abort();
    const settled = await Promise.allSettled(queued);
    expect(settled.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(settled.map(r => r.reason?.name)).toEqual(['AbortError', 'AbortError']);
    // The run is gone; its ranges must not spend the shared budget.
    expect(host.fetches).toEqual([]);
    await expect(wrapped.slice(0, 10)).rejects.toThrow(/abort/i);
  });

  it('splits a range over maxMerged into sub-ranges the host will serve', async () => {
    // The dre-atlas failure: one 13 MB head range, answered with 0 bytes. The
    // cap applied only to merges, so the single range went out whole.
    const maxMerged = 4096;
    const host = fakeHost(3, 1 << 20, { truncateOver: maxMerged });
    const limiter = createRangeLimiter({ max: 4, maxMerged });
    const wrapped = limiter.wrap(host.file);

    const buffer = await wrapped.slice(1024, 1024 + 13000);
    expectBytes(buffer, host, 1024, 13000);
    expect(host.fetches.every(([start, end]) => end - start <= maxMerged)).toBe(true);
    expect(host.fetches.map(([start, end]) => end - start).reduce((a, b) => a + b, 0)).toBe(13000);
  });

  it('reports a short read as an error rather than a short buffer', async () => {
    const file = {
      byteLength: 1000,
      slice: (start, end) => Promise.resolve(new ArrayBuffer(Math.floor((end - start) / 2))),
    };
    const limiter = createRangeLimiter({ max: 2 });
    await expect(limiter.wrap(file).slice(0, 100)).rejects.toMatchObject({
      code: PARQUET_RANGE_MISMATCH,
    });
  });

  it('releases a wrapped file, so a long scan does not grow without bound', async () => {
    const limiter = createRangeLimiter({ max: 2 });
    expect(limiter.size()).toBe(0);
    const handles = [];
    for (let id = 0; id < 60; id++) {
      const host = fakeHost(id, 4096);
      handles.push(limiter.wrap(host.file));
    }
    expect(limiter.size()).toBe(60);
    await Promise.all(handles.map(h => h.slice(0, 64)));
    for (const handle of handles) {limiter.release(handle);}
    expect(limiter.size()).toBe(0);
  });

  it('releases every file at once when no handle is named', async () => {
    const limiter = createRangeLimiter({ max: 2 });
    const host = fakeHost(11, 4096);
    const handle = limiter.wrap(host.file);
    const queued = handle.slice(0, 64);
    limiter.release();
    expect(limiter.size()).toBe(0);
    await expect(queued).rejects.toThrow(/abort/i);
    expect(host.fetches).toEqual([]);
  });

  it('releases a wrapped file when its signal aborts', async () => {
    const limiter = createRangeLimiter({ max: 2 });
    const controller = new AbortController();
    const host = fakeHost(9, 4096);
    limiter.wrap(host.file, { signal: controller.signal });
    expect(limiter.size()).toBe(1);
    controller.abort();
    await tick();
    expect(limiter.size()).toBe(0);
  });
});
