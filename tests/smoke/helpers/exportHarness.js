// The live export benchmarks' shared machinery: the download engine set up
// the way the app sets it up, plus the accounting the benchmarks exist to
// take — wall time, request count, bytes over the wire, peak heap.
//
// Node cannot `import()` the CDN URLs the format plugins load their heavy
// parts from, so the two that fetch code at runtime (GeoPackage's sql.js,
// FlatGeobuf's flatgeobuf) are injected here from devDependencies through
// the plugins' own documented seams — the same seams the packages' own test
// suites use. The wasm binary is handed to sql.js directly because happy-dom
// defines `window`, which makes Emscripten try to `fetch()` a filesystem
// path it should read with `fs`.

/* global process */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as core from '@cngeo/extract-core';
import { setSqlJsModule } from '@cngeo/format-gpkg';
import { setFlatGeobufModule } from '@cngeo/format-flatgeobuf';
import initSqlJs from 'sql.js';
import * as flatgeobufGeojson from 'flatgeobuf/geojson';
import { useAppHyparquet } from '../../../src/utils/download/hyparquet.js';
import { registerOptionalFormats } from '../../../src/utils/download/formats.js';

export { core };

let ready = null;

/** The engine as the app loads it, once per run. */
export function setupEngine() {
  if (!ready) {
    ready = (async () => {
      await useAppHyparquet({ writer: true });
      registerOptionalFormats();
      const wasmBinary = readFileSync(
        path.join(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm'),
      );
      setSqlJsModule(await initSqlJs({ wasmBinary }));
      setFlatGeobufModule(flatgeobufGeojson);
    })();
  }
  return ready;
}

// ---------------------------------------------------------------------------
// Network transport + accounting.
//
// Not happy-dom's fetch: happy-dom carries a spec-shaped HTTP cache that
// keys on the URL and honors only `Vary` — and no object store says
// `Vary: Range`. On a host that answers `cache-control: public, max-age`
// (GCS, parquetry.geomermaids.com) the first range response gets cached and
// replayed for every later range of the same file, which hands the parquet
// reader the wrong bytes. Real browsers do not serve a cached 206 for a
// different range, so the only honest transport for a range-reading
// benchmark under happy-dom is node's own HTTP stack. Streaming, so an
// aborted read costs what an aborted read costs, and `onBytes` counts what
// actually arrived rather than what `content-length` promised.

function flattenHeaders(init, input) {
  const out = { 'accept-encoding': 'identity' };
  const source = init?.headers ?? input?.headers;
  if (!source) {return out;}
  if (typeof source.entries === 'function') {
    for (const [name, value] of source.entries()) {out[name.toLowerCase()] = value;}
  } else {
    for (const [name, value] of Object.entries(source)) {out[name.toLowerCase()] = value;}
  }
  return out;
}

async function nodeFetch(input, init = {}, onBytes = () => {}, depth = 0) {
  const url = typeof input === 'string' ? input : input.url;
  const method = (init.method ?? input?.method ?? 'GET').toUpperCase();
  const headers = flattenHeaders(init, input);
  const { request } = url.startsWith('http:') ? await import('node:http') : await import('node:https');
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && depth < 4) {
        res.resume();
        resolve(nodeFetch(new URL(res.headers.location, url).href, init, onBytes, depth + 1));
        return;
      }
      const responseHeaders = {};
      for (const [name, value] of Object.entries(res.headers)) {
        responseHeaders[name] = Array.isArray(value) ? value.join(', ') : value;
      }
      const body = method === 'HEAD'
        ? null
        : new ReadableStream({
          start(controller) {
            res.on('data', (chunk) => {
              onBytes(chunk.byteLength);
              controller.enqueue(new Uint8Array(chunk));
            });
            res.on('end', () => {
              try { controller.close(); } catch { /* already errored */ }
            });
            res.on('error', (err) => {
              try { controller.error(err); } catch { /* already closed */ }
            });
          },
          cancel() {
            req.destroy();
          },
        });
      if (method === 'HEAD') {res.resume();}
      resolve(new Response(body, { status: res.statusCode, headers: responseHeaders }));
    });
    req.on('error', reject);
    init.signal?.addEventListener?.('abort', () => req.destroy(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    if (init.body) {req.write(init.body);}
    req.end();
  });
}

const happyDomFetch = globalThis.fetch.bind(globalThis);
const realFetch = (input, init) => nodeFetch(input, init ?? {});

/**
 * Count every request and every byte the engine reads, optionally caching
 * responses by `url + Range` so converting one dataset to five formats
 * fetches its bytes once. The cache holds decoded bodies in memory, so
 * `clearCache()` between datasets keeps the run's footprint bounded.
 */
export function instrumentFetch({ cache = false } = {}) {
  const stats = { requests: 0, bytes: 0 };
  const stored = new Map();
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? input?.method ?? 'GET').toUpperCase();
    const range = (typeof init?.headers?.get === 'function' ? init.headers.get('range') : undefined)
      ?? init?.headers?.Range ?? init?.headers?.range
      ?? (typeof input?.headers?.get === 'function' ? input.headers.get('range') : undefined)
      ?? '';
    const key = `${method}\u0000${url}\u0000${range}`;
    if (cache && stored.has(key)) {
      const hit = stored.get(key);
      return new Response(hit.body.slice(), { status: hit.status, headers: hit.headers });
    }
    stats.requests += 1;
    const response = await nodeFetch(input, init ?? {}, (count) => { stats.bytes += count; });
    if (!cache) {
      return response;
    }
    const body = new Uint8Array(await response.arrayBuffer());
    const headers = Object.fromEntries(response.headers.entries());
    stored.set(key, { body, status: response.status, headers });
    return new Response(body.slice(), { status: response.status, headers });
  };
  return {
    stats,
    reset() {
      stats.requests = 0;
      stats.bytes = 0;
    },
    clearCache() {
      stored.clear();
    },
    restore() {
      globalThis.fetch = happyDomFetch;
    },
  };
}

/** Fetch a collection and derive its dataset descriptor, as the app does. */
export async function fetchSupport(collectionUrl) {
  const response = await realFetch(collectionUrl);
  if (!response.ok) {
    throw new Error(`${collectionUrl}: HTTP ${response.status}`);
  }
  const json = await response.json();
  const support = core.collectionDownloadSupport(json, {
    baseUrl: collectionUrl,
    id: json.id,
    title: json.title || json.id,
  });
  return { support, json };
}

/** A FilterSpec with no narrowing at all. */
export const WHOLE_FILE = { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } };

/** A FilterSpec that defers to the Area passed beside it, bbox mode. */
export const AREA_BBOX = {
  spec: 'cng-filter/1.0',
  area: { ref: 'area' },
  spatial: { mode: 'bbox' },
};

// ---------------------------------------------------------------------------
// One instrumented download run.

function heapSampler() {
  const start = process.memoryUsage();
  let peakHeap = start.heapUsed;
  let peakRss = start.rss;
  const timer = setInterval(() => {
    const usage = process.memoryUsage();
    peakHeap = Math.max(peakHeap, usage.heapUsed);
    peakRss = Math.max(peakRss, usage.rss);
  }, 50);
  timer.unref?.();
  return {
    stop() {
      clearInterval(timer);
      const usage = process.memoryUsage();
      peakHeap = Math.max(peakHeap, usage.heapUsed);
      peakRss = Math.max(peakRss, usage.rss);
      return {
        peakHeapMiB: Math.round((peakHeap - start.heapUsed) / 1024 ** 2),
        peakRssMiB: Math.round((peakRss - start.rss) / 1024 ** 2),
      };
    },
  };
}

/**
 * Run one download to a memory sink and account for it.
 *
 * @returns `{ result, outBytes, chunks, wallMs, readMs, writeMs, memory }`
 *   — `readMs` is first `reading` progress to the run's end (decode +
 *   write interleave by design, so the two are not separable), `writeMs`
 *   first `writing` to the end.
 */
export async function runExport(descriptor, { format, area = null, filter = WHOLE_FILE, ceiling, acceptCeiling = true } = {}) {
  await setupEngine();
  const sink = core.memorySink();
  const sampler = heapSampler();
  const started = Date.now();
  const firstSeen = {};
  const handle = core.download(descriptor, area, filter, { format, filename: `bench.${format}` }, {
    sink,
    ...(acceptCeiling ? { acceptCeiling: true } : {}),
    ...(ceiling ? { ceiling } : {}),
  });
  handle.on('progress', (progress) => {
    if (progress?.phase && firstSeen[progress.phase] === undefined) {
      firstSeen[progress.phase] = Date.now() - started;
    }
  });
  const result = await handle.result;
  const wallMs = Date.now() - started;
  const memory = sampler.stop();
  const outBytes = sink.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  return {
    result,
    chunks: sink.chunks,
    outBytes,
    wallMs,
    readMs: firstSeen.reading === undefined ? null : wallMs - firstSeen.reading,
    writeMs: firstSeen.writing === undefined ? null : wallMs - firstSeen.writing,
    memory,
  };
}

/**
 * Run one download expected to be refused, and account for the refusal.
 *
 * The sink is created here and handed in exactly as `runExport` does it, so
 * the one thing a refusal must prove — that it fired before the sink saw a
 * byte — is observable: `sinkChunkCount` stays 0 when the gate worked.
 *
 * @returns `{ error, wallMs, sinkChunkCount }` — `error` is the rejection,
 *   or null if the download unexpectedly succeeded.
 */
export async function runRefusal(descriptor, { format, area = null, filter = WHOLE_FILE } = {}) {
  await setupEngine();
  const sink = core.memorySink();
  const started = Date.now();
  const handle = core.download(descriptor, area, filter, { format, filename: `refused.${format}` }, { sink });
  let error = null;
  try {
    await handle.result;
  } catch (err) {
    error = err;
  }
  return {
    error,
    wallMs: Date.now() - started,
    sinkChunkCount: sink.chunks.length,
  };
}

/** The sink's chunks as one Uint8Array. */
export function joinChunks(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------
// An independent row count over the source's own bbox covering column.
//
// Replicates the engine's bbox-mode test — open overlap against the Area's
// boxes, from the covering column's values — with none of the engine's code:
// hyparquet directly, row group by row group. Used to verify a streamed
// subset's row count against a second implementation.

function openOverlap(a, b) {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

export async function countRowsIntersecting(url, boxes) {
  const hyparquet = await import('hyparquet');
  const { compressors } = await import('hyparquet-compressors');
  const file = await hyparquet.asyncBufferFromUrl({ url });
  const metadata = await hyparquet.parquetMetadataAsync(file);
  let matched = 0;
  let rowStart = 0;
  for (const group of metadata.row_groups) {
    const rows = Number(group.num_rows);
    const stats = {};
    for (const column of group.columns) {
      const columnPath = column.meta_data?.path_in_schema?.join('.');
      if (columnPath?.startsWith('bbox.')) {
        stats[columnPath.slice(5)] = column.meta_data.statistics;
      }
    }
    // Prune by the group's own stats when they are there and readable.
    const groupBox = [stats.xmin?.min_value, stats.ymin?.min_value, stats.xmax?.max_value, stats.ymax?.max_value];
    const prunable = groupBox.every((value) => typeof value === 'number');
    if (prunable && !boxes.some((box) => openOverlap([groupBox[0], groupBox[1], groupBox[2], groupBox[3]], box))) {
      rowStart += rows;
      continue;
    }
    // Sequential on purpose: the verification pass, not the benchmark.
    // eslint-disable-next-line no-await-in-loop
    const read = await hyparquet.parquetReadObjects({
      file,
      compressors,
      metadata,
      columns: ['bbox'],
      rowStart,
      rowEnd: rowStart + rows,
    });
    for (const row of read) {
      const bbox = row.bbox;
      if (!bbox) {continue;}
      const featureBox = [bbox.xmin, bbox.ymin, bbox.xmax, bbox.ymax];
      if (boxes.some((box) => openOverlap(featureBox, box))) {
        matched += 1;
      }
    }
    rowStart += rows;
  }
  return matched;
}

// ---------------------------------------------------------------------------
// The result table the run prints at the end.

const rows = [];

export function record(entry) {
  rows.push(entry);
  const pieces = Object.entries(entry).map(([key, value]) => `${key}=${value}`);
  console.log('[bench]', pieces.join(' '));
}

export function benchRows() {
  return rows;
}

export function printTable() {
  if (rows.length === 0) {return;}
  const keys = ['name', 'format', 'rows', 'sourceMB', 'outMB', 'wallMs', 'readMs', 'requests', 'netMB', 'peakHeapMiB', 'note'];
  console.log(`\n| ${keys.join(' | ')} |`);
  console.log(`|${keys.map(() => ' --- ').join('|')}|`);
  for (const row of rows) {
    console.log(`| ${keys.map((key) => row[key] ?? '').join(' | ')} |`);
  }
}
