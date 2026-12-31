// Live export benchmarks over the registry matrix the download feature was
// calibrated against. Not part of `vitest run`: these read published files
// over the network, hundreds of megabytes of them. Run them with
// `corepack pnpm run test:smoke` (or
// `node_modules/.bin/vitest run --config vitest.smoke.config.js`).
//
// Every dataset here was verified live (ranges, CORS, sizes, row counts) and
// recorded in ./fixtures/registry-matrix.json; the suite reads that manifest
// so the matrix a result quotes is the matrix the test ran. One dataset
// failing over the network fails its own case with the dataset's name in the
// message, never the whole suite.
//
// What is measured, per runnable dataset: wall time per format, output size,
// requests and bytes over the wire (fetched once per dataset through a range
// cache), and peak heap growth. Full-file conversions stop at ~100 MB of
// source; the larger ones are exercised through the streamed-subset path
// with an area, which is what the UI offers for them anyway.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import CONFIG from '@stac-browser-external-config';
import { downloadSizeClass } from '../../src/utils/download/support.js';
import { createExtentCondition } from '../../src/utils/queryBuilder.js';
import { areaFromConditions, filterFromConditions } from '../../src/utils/download/filter.js';
import { describeError } from '../../src/utils/download/present.js';
import {
  AREA_BBOX,
  core,
  countRowsIntersecting,
  fetchSupport,
  instrumentFetch,
  joinChunks,
  printTable,
  record,
  runExport,
  runRefusal,
  setupEngine,
} from './helpers/exportHarness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const matrix = JSON.parse(readFileSync(path.join(here, 'fixtures/registry-matrix.json'), 'utf8'));
const byName = Object.fromEntries(matrix.map((entry) => [entry.name, entry]));

const MiB = 1024 ** 2;
const asMB = (bytes) => Math.round((bytes / MiB) * 10) / 10;

// The formats every runnable dataset is converted to, and the two heavier
// ones exercised on a subset of the matrix (they buffer their whole output,
// and three datasets answer the question they are asked here).
const CORE_FORMATS = ['geojson', 'gpkg', 'csv'];
const EXTRA_FORMATS = ['geoparquet', 'shapefile', 'flatgeobuf'];

// Area for an extent chip exactly as the app builds one.
function extentPlan(bbox) {
  const conditions = [createExtentCondition('geometry', bbox)];
  return {
    area: areaFromConditions(conditions, { name: 'bench area' }),
    filter: filterFromConditions(conditions).filter,
  };
}

// An Area whose coordinates are in the dataset's own projected CRS.
// `@cngeo/extract-core` compares raw coordinates and never reprojects, so a
// benchmark over a projected dataset (panden is RD New) has to speak that
// CRS. `buildArea` normalizes longitudes, so the Area is built by hand with
// only the fields the engines read.
function projectedBboxArea(bbox) {
  const [west, south, east, north] = bbox;
  const ring = [[west, south], [east, south], [east, north], [west, north], [west, south]];
  return {
    name: 'bench area (data CRS)',
    geometry: { type: 'Polygon', coordinates: [ring] },
    filterGeometry: { type: 'Polygon', coordinates: [ring] },
    bbox,
    bboxes: [bbox],
    vertexCount: 5,
    provenance: { source: 'draw' },
  };
}

let net;

beforeAll(async () => {
  await setupEngine();
  net = instrumentFetch({ cache: true });
}, 600000);

afterAll(() => {
  net?.restore();
  printTable();
});

async function supportFor(name) {
  const entry = byName[name];
  expect(entry, `${name} missing from registry-matrix.json`).toBeTruthy();
  const { support } = await fetchSupport(entry.collection_url).catch((err) => {
    throw new Error(`${name}: fetching ${entry.collection_url} failed: ${err.message}`);
  });
  expect(support.supported, `${name}: ${support.code || ''} ${support.message || ''}`).toBe(true);
  return { entry, descriptor: support.descriptor };
}

function convertCase(name, formats) {
  describe(name, () => {
    let entry;
    let descriptor;

    beforeAll(async () => {
      net.clearCache();
      net.reset();
      ({ entry, descriptor } = await supportFor(name));
    }, 600000);

    it.each(formats.map((format) => [format]))('converts to %s', async (format) => {
      const requestsBefore = net.stats.requests;
      const bytesBefore = net.stats.bytes;
      const run = await runExport(descriptor, { format }).catch((err) => {
        throw new Error(`${name} -> ${format}: ${err.code || ''} ${err.message}`);
      });
      record({
        name,
        format,
        rows: run.result.rows,
        sourceMB: asMB(entry.file_size),
        outMB: asMB(run.outBytes),
        wallMs: run.wallMs,
        readMs: run.readMs,
        requests: net.stats.requests - requestsBefore,
        netMB: asMB(net.stats.bytes - bytesBefore),
        peakHeapMiB: run.memory.peakHeapMiB,
      });
      expect(run.outBytes).toBeGreaterThan(0);
      if (entry.row_count) {
        expect(run.result.rows).toBe(entry.row_count);
      }
    }, 600000);
  });
}

// A whole-file conversion the engine's CRS gate now refuses: every format,
// `DATASET_CRS_UNSUPPORTED`, before the sink sees a byte. The context the
// error carries is what the dialog's taxonomy maps, so it is asserted here
// exactly: the declared CRS string, the format, and the writer's accepted
// list. The declared CRS is asserted verbatim — quotes included where the
// published type label carries them (see the note on the quoted-label cases
// below).
function crsRefusalCase(name, formats, { crs: expectedCrs, note } = {}) {
  describe(`${name} (declared ${expectedCrs})`, () => {
    let entry;
    let descriptor;

    beforeAll(async () => {
      net.clearCache();
      net.reset();
      ({ entry, descriptor } = await supportFor(name));
    }, 600000);

    it.each(formats.map((format) => [format]))('refuses %s before any byte is written', async (format) => {
      const requestsBefore = net.stats.requests;
      const bytesBefore = net.stats.bytes;
      const run = await runRefusal(descriptor, { format });
      expect(run.error, `${name} -> ${format}: expected a refusal, got a result`).toBeTruthy();
      expect(run.error.code).toBe('DATASET_CRS_UNSUPPORTED');
      expect(run.error.context?.crs).toBe(expectedCrs);
      expect(run.error.context?.format).toBe(format);
      expect(Array.isArray(run.error.context?.accepted)).toBe(true);
      // The dialog resolves this code through its taxonomy, not the message.
      expect(describeError(run.error).key).toBe('download.errors.datasetCrsUnsupported');
      // The gate's whole promise: refused before the sink saw a byte.
      expect(run.sinkChunkCount).toBe(0);
      const netMBUsed = asMB(net.stats.bytes - bytesBefore);
      record({
        name,
        format: `${format} (CRS refused)`,
        sourceMB: asMB(entry.file_size),
        outMB: 0,
        wallMs: run.wallMs,
        requests: net.stats.requests - requestsBefore,
        netMB: netMBUsed,
        note: note ?? 'CRS refusal',
      });
      // A refusal costs plan metadata, never the dataset.
      expect(net.stats.bytes - bytesBefore).toBeLessThan(8 * MiB);
    }, 600000);
  });
}

describe('full-file conversions (sources <= ~100 MB)', () => {
  // trimet and vermont still convert, and their outputs carry projected
  // coordinates (Oregon ft and NAD83/Vermont) under writers that assert
  // WGS84: neither collection declares a CRS anywhere the library reads
  // (no `geoparquet:metadata`, no CRS in the geometry column's type label),
  // and absence means CRS84 by the GeoParquet spec, so the declaration-based
  // gate cannot see them. Verified against the live output 2026-12-31
  // (first trimet coordinate 7652524,666248; first vermont coordinate
  // 436688,29034). A fix belongs in the published metadata, not here.
  convertCase('trimet/stops', [...CORE_FORMATS, ...EXTRA_FORMATS]);
  convertCase('us-ntad/transit-routes', CORE_FORMATS);
  convertCase('us-wildfire-perimeters/year_to_date', [...CORE_FORMATS, 'geoparquet']);
  convertCase('us-ntad/rail-lines', CORE_FORMATS);
  convertCase('vermont-open-geodata/parcels', [...CORE_FORMATS, 'geoparquet']);
});

describe('the CRS gate over whole-file conversions', () => {
  // Genuinely projected: LUREF, declared as `GEOMETRY('EPSG:2169')` in
  // `table:columns`. Every converted format must refuse — the GeoParquet
  // case included, whose writer would otherwise assert CRS84 by omitting
  // the `crs` key over Luxembourgish eastings.
  crsRefusalCase('luxembourg-act/limites-administratives/communes', [...CORE_FORMATS, ...EXTRA_FORMATS], {
    crs: "'EPSG:2169'",
    note: 'projected (LUREF)',
  });
  crsRefusalCase('luxembourg-act/adresses/bd-adresses', [...CORE_FORMATS, ...EXTRA_FORMATS], {
    crs: "'EPSG:2169'",
    note: 'projected (LUREF)',
  });
  // NOT projected. These collections publish lon/lat data whose type label
  // quotes the identifier — `GEOMETRY('EPSG:4326')`, `GEOMETRY('OGC:CRS84')`
  // — and `normalizeDeclaredCrs` keeps the quotes, so `isLonLatCrs` does not
  // recognize them and the gate refuses lon/lat data. These cases pin the
  // behavior as installed and flag the gap: either the upstream normalizer
  // learns to strip quotes or the catalogs stop quoting, and then these
  // cases fail loudly and go back to being conversion benchmarks.
  crsRefusalCase('finland-nls-geographic-names/places', CORE_FORMATS, {
    crs: "'EPSG:4326'",
    note: 'lon/lat refused: quoted CRS label (upstream normalization gap)',
  });
  crsRefusalCase('gridfinder/grid', ['geojson', 'csv'], {
    crs: "'OGC:CRS84'",
    note: 'lon/lat refused: quoted CRS label (upstream normalization gap)',
  });
});

describe('the geometry stressor: resolve-ecoregions, 847 rows at 206 KB/row', () => {
  // 175 MB of source yet only 847 rows: the proof case that row counts say
  // nothing. Full conversion is over the volume budget, so the streamed
  // subset path is measured with a western-Europe box.
  it('streams a subset to GeoJSON', async () => {
    net.clearCache();
    const { entry, descriptor } = await supportFor('resolve-ecoregions-2017/ecoregions');
    const { area, filter } = extentPlan([0, 43, 12, 51]);
    net.reset();
    const run = await runExport(descriptor, { format: 'geojson', area, filter });
    record({
      name: entry.name,
      format: 'geojson (subset 0,43,12,51)',
      rows: run.result.rows,
      sourceMB: asMB(entry.file_size),
      outMB: asMB(run.outBytes),
      wallMs: run.wallMs,
      readMs: run.readMs,
      requests: net.stats.requests,
      netMB: asMB(net.stats.bytes),
      peakHeapMiB: run.memory.peakHeapMiB,
      note: 'geometry stressor',
    });
    expect(run.result.rows).toBeGreaterThan(0);
    expect(run.result.rows).toBeLessThan(entry.row_count);
  }, 600000);
});

describe('streamed subsets of the pathological sources', () => {
  // A province of the Netherlands out of 978 MB of building polygons. The
  // file's coordinates are RD New (EPSG:28992) and the engine compares raw
  // coordinates, so the box speaks RD New: roughly Flevoland.
  //
  // This still runs under the engine's new spatial-filter guard, checked
  // 2026-12-31: the guard keys on the DECLARED table CRS, and panden
  // declares its CRS only as STAC `proj:epsg`, which `deriveTable` does not
  // read — so `descriptor.table.crs` stays `'OGC:CRS84'` and the guard
  // stays quiet (asserted below, so the day the library starts reading the
  // declaration this case says so instead of timing out on a refusal). The
  // benchmark itself is evidence for upstream CRS passthrough/reprojection
  // work: the raw-coordinate read is correct, the capability is what the
  // browser-side dialog refuses pending that work.
  const FLEVOLAND_RD = [140000, 480000, 195000, 535000];
  // A state out of 1.23 GB of worldwide points: Oregon.
  const OREGON = [-124.57, 41.99, -116.46, 46.29];

  function streamedCase(name, box, { projected = false } = {}) {
    describe(`${name} (${projected ? 'data-CRS' : 'lon/lat'} box)`, () => {
      let entry;
      let descriptor;
      const counts = {};

      beforeAll(async () => {
        net.clearCache();
        ({ entry, descriptor } = await supportFor(name));
        if (projected) {
          // The precondition the data-CRS benchmark rests on: the spatial
          // guard refuses an area over a table whose DECLARED CRS is not
          // lon/lat, and this table's declaration (STAC `proj:epsg`) is one
          // the library does not read. When this stops holding, the guard
          // fires and the right move is a refusal assertion here plus a
          // lon/lat large collection for the throughput numbers.
          expect(descriptor.table?.crs).toBe('OGC:CRS84');
        }
      }, 600000);

      it.each([['geoparquet'], ['geojson']])('streams the subset to %s', async (format) => {
        net.clearCache(); // real request counts, not cache hits
        net.reset();
        const plan = projected
          ? { area: projectedBboxArea(box), filter: AREA_BBOX }
          : extentPlan(box);
        const run = await runExport(descriptor, { format, area: plan.area, filter: plan.filter });
        counts[format] = run.result.rows;
        record({
          name,
          format: `${format} (subset)`,
          rows: run.result.rows,
          sourceMB: asMB(entry.file_size),
          outMB: asMB(run.outBytes),
          wallMs: run.wallMs,
          readMs: run.readMs,
          requests: net.stats.requests,
          netMB: asMB(net.stats.bytes),
          peakHeapMiB: run.memory.peakHeapMiB,
          note: 'streamed subset',
        });
        expect(run.result.rows).toBeGreaterThan(0);
        expect(run.result.rows).toBeLessThan(entry.row_count);
        if (format === 'geoparquet') {
          // Read the output back: the written file holds the rows it claims.
          const hyparquet = await import('hyparquet');
          const bytes = joinChunks(run.chunks);
          const metadata = await hyparquet.parquetMetadataAsync({
            byteLength: bytes.byteLength,
            slice: (start, end) => bytes.slice(start, end).buffer,
          });
          expect(Number(metadata.num_rows)).toBe(run.result.rows);
        }
      }, 600000);

      it('matches an independent count over the covering column', async () => {
        net.reset();
        const independent = await countRowsIntersecting(entry.asset_href, [box]);
        record({
          name,
          format: 'independent bbox count',
          rows: independent,
          requests: net.stats.requests,
          netMB: asMB(net.stats.bytes),
          note: 'verification pass',
        });
        expect(counts.geoparquet, `${name}: run the format cases first`).toBeTypeOf('number');
        expect(independent).toBe(counts.geoparquet);
        expect(independent).toBe(counts.geojson);
      }, 600000);
    });
  }

  streamedCase('portolan-nl/panden', FLEVOLAND_RD, { projected: true });
  streamedCase('all-the-places/places', OREGON);
});

describe('the refusal path: too large to convert whole, refused before any data is read', () => {
  function refusalCase(name) {
    it(`${name} blocks at the ceiling after reading only metadata`, async () => {
      const { entry, descriptor } = await supportFor(name);
      net.clearCache();
      net.reset();
      const sink = core.blobSink({ maxBytes: CONFIG.downloadBlobMaxBytes });
      const handle = core.download(descriptor, null, { spec: 'cng-filter/1.0', spatial: { mode: 'bbox' } },
        { format: 'geojson', filename: 'refused.geojson' },
        {
          sink,
          ceiling: {
            outputBytes: CONFIG.downloadMaxOutputBytes,
            blobBytes: CONFIG.downloadBlobMaxBytes,
          },
        });
      let ceiling = null;
      handle.on('ceiling', (event) => { ceiling = event; });
      await expect(handle.result).rejects.toMatchObject({ code: 'CEILING_EXCEEDED' });
      expect(handle.state).toBe('blocked');
      expect(ceiling?.estimate?.ceiling?.breaches?.length).toBeGreaterThan(0);
      await handle.cancel();
      record({
        name,
        format: 'geojson (refused)',
        rows: ceiling?.estimate?.rows?.estimate,
        sourceMB: asMB(entry.file_size),
        outMB: asMB(ceiling?.estimate?.outputBytes?.estimate ?? 0),
        requests: net.stats.requests,
        netMB: asMB(net.stats.bytes),
        note: `breaches ${ceiling?.estimate?.ceiling?.breaches?.join(',')}`,
      });
      // The whole point: a refusal costs metadata, not the dataset.
      expect(net.stats.requests).toBeLessThanOrEqual(8);
      expect(net.stats.bytes).toBeLessThan(4 * MiB);
    }, 600000);
  }

  refusalCase('anncsu/indirizzi');
  refusalCase('all-the-places/places');
});

describe('the CRS guard over a streamed subset', () => {
  // A lon/lat area over a source whose declared CRS is projected: the
  // engine's plan refuses before the format gate and before any data read,
  // instead of comparing degrees with eastings and reporting a successful
  // download of zero rows. The context carries the pair the dialog names:
  // the table's declared CRS and the area's (always EPSG:4326).
  it('refuses a lon/lat area over a declared-projected source', async () => {
    const { entry, descriptor } = await supportFor('luxembourg-act/adresses/bd-adresses');
    const { area, filter } = extentPlan([5.9, 49.4, 6.6, 50.2]); // Luxembourg, in lon/lat
    net.clearCache();
    net.reset();
    const run = await runRefusal(descriptor, { format: 'geojson', area, filter });
    expect(run.error?.code).toBe('DATASET_CRS_UNSUPPORTED');
    expect(run.error.context?.crs).toBe("'EPSG:2169'");
    expect(run.error.context?.areaCrs).toBe('EPSG:4326');
    expect(describeError(run.error).key).toBe('download.errors.datasetCrsUnsupported');
    expect(run.sinkChunkCount).toBe(0);
    record({
      name: entry.name,
      format: 'geojson (subset, CRS refused)',
      sourceMB: asMB(entry.file_size),
      outMB: 0,
      wallMs: run.wallMs,
      requests: net.stats.requests,
      netMB: asMB(net.stats.bytes),
      note: 'spatial guard: area EPSG:4326 vs table EPSG:2169',
    });
    expect(net.stats.bytes).toBeLessThan(8 * MiB);
  }, 600000);
});

describe('the UI size gate over the verified matrix', () => {
  const ceilings = {
    smallBytes: CONFIG.downloadSmallBytes,
    smallPolygonBytes: CONFIG.downloadSmallPolygonBytes,
  };
  const assetOf = (entry) => ({
    'file:size': entry.file_size,
    'geoparquet:geometry_type': entry.geometry_type ?? undefined,
  });

  it('offers the prominent formats exactly where conversion measured snappy', () => {
    const expectSmall = [
      'trimet/stops',
      'infrabel-open-data/reseau/sections-de-ligne',
      'luxembourg-act/limites-administratives/communes',
      'luxembourg-act/adresses/bd-adresses',
      'us-ntad/transit-routes',
      'us-wildfire-perimeters/year_to_date',
      'finland-nls-geographic-names/places',
      'us-ntad/rail-lines',
    ];
    const expectLarge = [
      // Same bytes as rail-lines, 12x the rows: gridfinder proves a byte
      // gate cannot tell them apart, so the line sits under both.
      'gridfinder/grid',
      'vermont-open-geodata/parcels',
      'resolve-ecoregions-2017/ecoregions',
      'finland-nls-geographic-names/mapnames',
      'us-census-tiger/bg',
      'us-wildfire-perimeters/mtbs_perimeters',
      'portolan-nl/nwb_wegen',
      'portolan-nl/panden',
      'fieldmaps-international/cc0/disaggregated/adm0-polygons',
      'anncsu/indirizzi',
      'all-the-places/places',
    ];
    for (const name of expectSmall) {
      expect(downloadSizeClass(assetOf(byName[name]), ceilings), name).toBe('small');
    }
    for (const name of expectLarge) {
      expect(downloadSizeClass(assetOf(byName[name]), ceilings), name).toBe('large');
    }
  });
});
