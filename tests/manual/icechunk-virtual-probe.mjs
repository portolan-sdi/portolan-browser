// Read one chunk of a virtual Icechunk store through the browser's own store
// opener, in plain Node, and report every HTTP request it took.
//
// The question this answers is narrow. A virtual Icechunk repository holds no
// chunk bytes of its own: its manifests name a byte range inside somebody
// else's file, and the reader has to resolve that location and fetch it. When
// the map drew nothing for dynamical.org's WeatherNext stores, the repository,
// snapshot and manifest requests all returned 200 and no chunk request
// followed — so the failure was either in resolving the location, in fetching
// it, or in decoding what came back, and a tab-level network log cannot tell
// those apart. `globalThis.fetch` is wrapped here instead, which counts every
// request wherever it was issued from, and the decoded values are checked
// against the range the variable is physically in.
//
// It reads a live public store, so it needs the network. Run it from the
// repository root:
//
//   node tests/manual/icechunk-virtual-probe.mjs
//
// Point it at another store with the same shape:
//
//   STORE=https://host/repo.icechunk/ VARIABLE=temperature_2m \
//     node tests/manual/icechunk-virtual-probe.mjs
//
// `CONTAINERS` takes the asset's `icechunk:virtual_chunk_containers` as JSON,
// to check a store whose containers the catalog declares and the repository
// config does not.
//
// A GRIB-backed store, whose chunks are GRIB messages inside NOAA's public
// files and need the `gribberish` codec that unsupportedCodecs fetches:
//
//   STORE=https://dynamical-noaa-gfs.s3.us-west-2.amazonaws.com/noaa-gfs-analysis-virtual/v0.1.0.icechunk \
//   CONTAINERS='[{"url_prefix":"s3://noaa-gfs-bdp-pds/","s3":{"region":"us-east-1"}}]' \
//     node tests/manual/icechunk-virtual-probe.mjs
//
// The region is in that declaration and not in the collection's: icechunk
// resolves the bucket to its regional host, and the gate compares the whole
// host, so the collection's region-less prefix is refused. That is a fault in
// the gate, not in this store; see the report for task 2.
//
// In Node the codec decodes through gribberish's native addon. `WASM=1`, with
// Node resolving the browser build, decodes through the same WebAssembly
// module a page would load:
//
//   WASM=1 STORE=... CONTAINERS=... \
//     node --conditions=browser tests/manual/icechunk-virtual-probe.mjs
//
// (Node's fetch cannot read the `file:` URL wasm-bindgen derives for the
// module, so the bytes are read from disk and handed to it here. A page
// fetches them over http, which needs nothing.)

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import * as zarr from 'zarrita';

import { openZarrRoot, unsupportedCodecs, virtualChunkContainers } from '../../src/utils/zarrSource.js';

// dynamical.org's Google WeatherNext 2 forecast, whose chunks live in
// `https://wn.dynamical.org/chunks/` and whose repository is on R2.
const STORE = process.env.STORE
  || 'https://google-weathernext2.r2.dynamical.org/google-weathernext2-forecast-operational-virtual/v0.1.0.icechunk/';
const VARIABLE = process.env.VARIABLE || 'temperature_2m';

// The asset the browser would have read the containers from. The catalog
// states them; see
// https://stac.dynamical.org/google-weathernext2-forecast-operational-virtual/collection.json
const ASSET = {
  type: 'application/x-icechunk',
  href: STORE,
  'icechunk:virtual_chunk_containers': process.env.CONTAINERS
    ? JSON.parse(process.env.CONTAINERS)
    : [{ url_prefix: 'https://wn.dynamical.org/chunks/', credentials: { type: 'http' } }],
};

// Plausible 2 m air temperature, in Kelvin and in Celsius. A decode that went
// wrong — the wrong byte range, an undecoded chunk read as floats — lands far
// outside both.
const PLAUSIBLE = [
  { unit: 'K', min: 180, max: 340 },
  { unit: 'C', min: -95, max: 65 },
];

function countRequestsByHost() {
  const byHost = new Map();
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    let host = 'unparseable';
    try {
      host = new URL(url).host;
    } catch { /* keep the placeholder */ }
    const entry = byHost.get(host) || { requests: 0, bytes: 0, failures: 0, sample: url };
    entry.requests += 1;
    byHost.set(host, entry);
    try {
      const response = await original(input, init);
      const length = Number(response.headers.get('content-length'));
      if (Number.isFinite(length)) {entry.bytes += length;}
      if (!response.ok) {entry.failures += 1;}
      return response;
    } catch (error) {
      entry.failures += 1;
      throw error;
    }
  };
  return { byHost, restore: () => { globalThis.fetch = original; } };
}

// The index that reads the newest full field: the last position of every
// leading axis, and the whole of the two spatial ones.
function newestSliceSelection(shape) {
  const leading = shape.slice(0, -2).map(length => length - 1);
  return [...leading, null, null];
}

function summarise(values) {
  let min = Infinity;
  let max = -Infinity;
  let finite = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) {continue;}
    finite += 1;
    if (value < min) {min = value;}
    if (value > max) {max = value;}
  }
  return { min, max, finite, total: values.length };
}

// Load the browser build's WebAssembly decoder from disk, so that the decode
// below runs through it rather than through the native addon. See the header.
async function preloadWasmCodec() {
  const { loadGribberishCodec } = await import('@mattnucc/gribberish/zarr');
  const path = createRequire(import.meta.url).resolve('@mattnucc/gribberish/wasm/gribberish_bg.wasm');
  const bytes = await readFile(path);
  await loadGribberishCodec({
    wasmUrl: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
  console.log(`wasm     ${bytes.byteLength} bytes from ${path}`);
}

async function main() {
  console.log(`store    ${STORE}`);
  console.log(`variable ${VARIABLE}`);
  if (process.env.WASM) {await preloadWasmCodec();}
  const containers = virtualChunkContainers(ASSET);
  console.log(`containers ${JSON.stringify(containers)}`);

  const { byHost, restore } = countRequestsByHost();
  let failure = null;
  let report = null;
  try {
    const root = await openZarrRoot(STORE, { icechunk: true, virtualChunkContainers: containers });
    const array = await zarr.open(root.resolve(`/${VARIABLE}`), { kind: 'array' });
    console.log(`shape    [${array.shape}]  chunks [${array.chunks}]  dtype ${array.dtype}`);
    console.log(`dims     [${array.dimensionNames ?? []}]`);
    // The guard the layer builder runs, and the only thing that registers a
    // codec the browser fetches on demand. Without this call a GRIB-backed
    // store decodes nothing, however well its chunks were fetched.
    const missing = await unsupportedCodecs(array);
    console.log(`codecs   ${missing.length === 0 ? 'all decodable' : `missing ${missing.join(', ')}`}`);
    if (missing.length > 0) {throw new Error(`the store needs codecs the browser cannot decode: ${missing.join(', ')}`);}
    const selection = newestSliceSelection(array.shape);
    console.log(`reading  [${selection.map(s => (s === null ? ':' : s))}]`);
    const started = Date.now();
    const chunk = await zarr.get(array, selection);
    report = { ...summarise(chunk.data), shape: chunk.shape, ms: Date.now() - started };
  } catch (error) {
    failure = error;
  } finally {
    restore();
  }

  console.log('\nrequests by host');
  for (const [host, entry] of [...byHost].sort((a, b) => b[1].requests - a[1].requests)) {
    const mb = (entry.bytes / (1024 * 1024)).toFixed(2);
    console.log(`  ${host.padEnd(44)} ${String(entry.requests).padStart(4)} req  ${mb.padStart(8)} MB  ${entry.failures} failed`);
  }

  // A virtual chunk lives outside the repository by definition, so a request
  // to any host but the repository's own is one. Matching the declared
  // prefixes instead would have to translate them the way icechunk does — an
  // `s3://bucket/` prefix is fetched from a regional AWS host, not from a host
  // named `bucket` — and that translation is the thing under test.
  let storeHost = '';
  try {
    storeHost = new URL(STORE).host;
  } catch { /* leave it empty, so every host counts */ }
  const chunkHosts = [...byHost.keys()].filter(host => host !== storeHost);
  const chunkRequests = chunkHosts.reduce((sum, host) => sum + (byHost.get(host)?.requests ?? 0), 0);

  if (failure) {
    console.log(`\nFAIL     the read threw: ${failure.message}`);
    process.exitCode = 1;
    return;
  }

  console.log(`\ndecoded  [${report.shape}] in ${report.ms} ms`);
  console.log(`         ${report.finite} finite of ${report.total}, min ${report.min}, max ${report.max}`);

  const plausible = PLAUSIBLE.find(({ min, max }) => report.min >= min && report.max <= max);
  const verdicts = [
    [chunkRequests > 0, chunkRequests > 0
      ? `${chunkRequests} virtual chunk request(s) to ${chunkHosts.join(', ')}`
      : `no request left ${storeHost}, so no virtual chunk was read`],
    [report.finite > 0, `${report.finite} finite values decoded`],
    [Boolean(plausible), plausible
      ? `values are plausible in ${plausible.unit}`
      : `values are outside every plausible range (${report.min} to ${report.max})`],
  ];
  console.log('');
  for (const [ok, text] of verdicts) {console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${text}`);}
  process.exitCode = verdicts.every(([ok]) => ok) ? 0 : 1;
}

await main();
