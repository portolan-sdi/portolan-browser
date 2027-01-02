// Verify Zarr rendering in a real browser, against the live stores.
//
// It drives the running dev server with Playwright, opens each collection of
// the local Zarr test catalog, and reports what the map did: which layers the
// picker lists, whether the deck.gl canvas drew any non-blank pixels, and what
// notice the map showed. The stores are public, so this reads real data over
// the network and is slow by nature.
//
// Start the dev server and the catalog server first, then run it from the
// repository root:
//
//   pnpm start &
//   node tests/fixtures/serve-catalogs.mjs &
//   node tests/manual/zarr-render-check.mjs
//
// BROWSER_URL and CATALOG_URL override the two ports.
//
// Pass a collection directory name to check one case only:
//
//   node tests/manual/zarr-render-check.mjs goes

import { chromium } from '@playwright/test';

const BASE = process.env.BROWSER_URL || 'http://localhost:8080';
// The catalogs are served on their own port, as they are in any deployment.
// See tests/fixtures/serve-catalogs.mjs.
const CATALOGS = process.env.CATALOG_URL || 'http://localhost:8082';
const CATALOG = `${CATALOGS}/zarr/catalog.json`;

const CASES = [
  {
    name: 'italy',
    title: 'Italy AGEA orthophoto (12-level pyramid, RGBA)',
    path: '/italy/agea-orthophoto/collection.json',
    expect: 'draws true colour over Italy at every zoom',
    // This catalog is not in the repository. Mount it to run the case:
    //   node tests/fixtures/serve-catalogs.mjs italy=/path/to/italy-aerial-catalog/catalog
    optional: true,
  },
  {
    name: 'goes',
    title: 'GOES-18 fire characterisation (virtual Zarr over netCDF)',
    url: 'https://data.source.coop/mmidzik/goes-fdc/goes-18-fdcc/collection.json',
    // The default variable is Fire Area, which holds a value only at a fire
    // pixel, so the canvas is correctly empty for most scans. Switch to Fire
    // Mask in the layer control to see the grid draw.
    expect: 'lists 5 variables and draws the geostationary grid; the default variable is sparse',
  },
  {
    name: 'ftw',
    title: 'FTW global composites (no overviews)',
    url: 'https://data.source.coop/ftw/global-data/features/zarr/collection.json',
    expect: 'lists the variable and reports a zoom-in notice at the world view',
  },
  {
    name: 'ftw-predictions',
    title: 'FTW global prediction probabilities (14-level pyramid)',
    url: 'https://data.source.coop/ftw/global-data/predictions/zarr/collection.json',
    expect: 'draws at a world view; the coarsest level is one chunk',
  },
  {
    name: 'ftw-rendered',
    title: 'FTW global composites, with a render declared',
    path: '/zarr/ftw-global-rendered/collection.json',
    expect: 'same store as ftw; draws in true colour once past zoom 11',
  },
  {
    name: 'dynamical-native',
    title: 'NOAA GFS analysis (chunked for time series)',
    path: '/zarr/dynamical-gfs-analysis/collection.json',
    expect: 'refuses with the chunk-shape notice',
  },
  {
    name: 'dynamical-virtual',
    title: 'NOAA GFS analysis, virtual (GRIB codec)',
    path: '/zarr/dynamical-gfs-analysis-virtual/collection.json',
    // The decoder for its `gribberish` codec is fetched when the store is
    // opened. A decoder that will not load refuses the store with the codec
    // notice, so this case is also the one that shows that failure.
    expect: 'draws a global 2 m temperature field in the declared magma ramp',
  },
  {
    name: 'weathernext2',
    title: 'Google WeatherNext 2 forecast (0 to 360 longitude)',
    url: 'https://stac.dynamical.org/google-weathernext2-forecast-historical-virtual/collection.json',
    // Its x axis runs 0 to 359.75, and its 721 by 1440 chunk is read whole.
    // Both hemispheres have to land on the visible world: the renderer cuts
    // the tile's mesh at the world's edge. See docs/zarr.md.
    expect: 'draws over both hemispheres, the Americas included',
  },
  {
    name: 'weathernext3',
    title: 'Google WeatherNext 3 forecast (0 to 360 longitude, decimated tile)',
    url: 'https://stac.dynamical.org/google-weathernext3-forecast-15-day-0-1-degree-virtual/collection.json',
    // Two things at once: its grid is geographic only by the units of its
    // coordinate arrays and the `grid_mapping_name` of its grid-mapping
    // array, and its 1801 by 3600 chunk is past the colormap budget, so the
    // tile is read every second sample and has to keep its full footprint.
    expect: 'draws over the whole world, not over one quarter of it',
  },
];

const only = process.argv[2];
const cases = only ? CASES.filter(c => c.name === only) : CASES;

// Skip an optional case whose catalog is not linked in, rather than reporting
// it as a failure of the browser.
async function isServed(target) {
  try {
    const resp = await fetch(target);
    const body = await resp.text();
    return resp.ok && body.trimStart().startsWith('{');
  } catch {
    return false;
  }
}

// Whether the deck.gl canvas holds anything but one flat colour. A map that
// loaded no raster is a single colour; one that drew a raster is not.
//
// This has to sample the deck.gl canvas specifically, not just any canvas on
// the page. StacMapLayer.js creates its MapboxOverlay with `interleaved:
// false`, so deck.gl draws into a canvas of its own, stacked over MapLibre's
// basemap canvas rather than sharing it. MapLibre's `.maplibregl-canvas`
// always shows non-blank, colourful basemap tiles, so sampling "any canvas"
// reports `drew: true` even when the Zarr layer drew nothing.
//
// The deck.gl canvas is identified by id, not by elimination. MapboxOverlay
// passes neither `canvas` nor `id` to the Deck instance it creates
// (@deck.gl/mapbox's `_onAddOverlaid`), so Deck's `_createCanvas`
// (@deck.gl/core `lib/deck.ts`) falls back to `canvas.id = props.id ||
// 'deckgl-overlay'` and appends that canvas to the overlay's own container,
// a sibling of MapLibre's canvas.
async function canvasDrew(page) {
  return page.evaluate(() => {
    const canvas = document.getElementById('deckgl-overlay');
    if (!canvas) {
      return { drew: false, canvas: null, reason: 'no #deckgl-overlay canvas on the page' };
    }
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) {
      return { drew: false, canvas: '#deckgl-overlay', reason: 'no WebGL context on it' };
    }
    const { drawingBufferWidth: w, drawingBufferHeight: h } = gl;
    if (!w || !h) {
      return { drew: false, canvas: '#deckgl-overlay', reason: 'zero-sized drawing buffer' };
    }
    const pixels = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const first = pixels.slice(0, 4).join(',');
    let distinct = 0;
    for (let i = 0; i < pixels.length; i += 4 * 97) {
      if (pixels.slice(i, i + 4).join(',') !== first) {distinct++;}
    }
    return { drew: distinct > 0, distinct, size: `${w}x${h}`, canvas: '#deckgl-overlay' };
  });
}

const browser = await chromium.launch();
const results = [];

for (const testCase of cases) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', msg => {
    if (msg.type() === 'error' || msg.type() === 'warning') {
      const text = msg.text();
      if (/zarr|icechunk|codec|deck/i.test(text)) {consoleErrors.push(text);}
    }
  });

  if (testCase.optional && !await isServed(`${CATALOGS}${testCase.path}`)) {
    console.log(`\n=== ${testCase.name}: skipped, ${testCase.path} is not served`);
    await context.close();
    continue;
  }

  const target = testCase.url
    ? `${BASE}/#/external/${testCase.url.replace(/^https?:\/\//, '')}`
    : `${BASE}/#/external/${CATALOGS}${testCase.path}`;

  console.log(`\n=== ${testCase.name}: ${testCase.title}`);
  console.log(`    expect: ${testCase.expect}`);
  console.log(`    url: ${target}`);

  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // The map mounts, resolves the assets, then opens the store. Give the
    // network time: these are real reads from public object stores.
    await page.waitForSelector('.map', { timeout: 60000 });
    await page.waitForTimeout(25000);

    // Open the layer picker and read what it lists. Its popover teleports out
    // of the control, so the list is queried from the document.
    const button = page.locator('.map-layercontrol .layer-btn').first();
    if (await button.count() > 0) {
      await button.click();
      await page.waitForTimeout(1200);
    }
    const layers = await page.evaluate(() => [
      ...document.querySelectorAll('.layercontrol li'),
    ].map(el => el.textContent.trim().replace(/\s+/g, ' ')).filter(Boolean));
    const notice = await page.evaluate(() => {
      const el = document.querySelector('.map-textcontrol');
      return el ? el.textContent.trim() : null;
    });
    const drew = await canvasDrew(page);

    results.push({ name: testCase.name, layers, notice, drew, consoleErrors });
    console.log(`    layers: ${layers.length ? layers.join(' | ') : '(none listed)'}`);
    console.log(`    notice: ${notice || '(none)'}`);
    console.log(`    canvas: sampled ${drew.canvas || '(none found)'}${drew.reason ? ` (${drew.reason})` : ''}`);
    console.log(`           ${drew.drew ? `drew content (${drew.distinct} differing samples, ${drew.size})` : 'blank'}`);
    if (consoleErrors.length) {
      console.log(`    console: ${consoleErrors.slice(0, 4).join(' // ')}`);
    }
    await page.screenshot({ path: `/tmp/zarr-${testCase.name}.png`, fullPage: false });
    console.log(`    screenshot: /tmp/zarr-${testCase.name}.png`);
  } catch (err) {
    console.log(`    FAILED: ${String(err.message).slice(0, 200)}`);
    results.push({ name: testCase.name, error: err.message });
  } finally {
    await context.close();
  }
}

await browser.close();
console.log(`\n${JSON.stringify(results, null, 1)}`);
