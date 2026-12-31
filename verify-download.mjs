// Drive the Files panel's format download end to end against a real Portolan
// collection and a real GeoParquet file: open the Files tab, press the format
// button the small-dataset path shows, run the dialog, and read the bytes the
// browser wrote back in Node. No mocks anywhere — the parquet comes from
// Source Cooperative over HTTP range requests.
//
//   node verify-download.mjs
//
//   APP_BASE   the app (default http://localhost:8080; started here if absent)
//
// Two things this script holds the branch to, which no e2e test can:
//
//   * The bytes are real. The e2e suite converts a 692-byte fixture; this is
//     the live us-ntad transit-routes collection (76,687 rows; lon/lat, so
//     the CRS gate offers every format — trimet stops, the old target, is
//     Oregon ft and the dialog now rightly refuses it), read over the network and
//     written whole. The historical bug class is a receipt over an empty file,
//     so every output is re-opened: the GeoJSON parsed and counted, the
//     GeoPackage opened with sql.js and its feature table counted.
//   * The download is a real browser download event. Under automation the
//     engine's `createSink` sees `navigator.webdriver` and takes the blob
//     path on purpose — the dialog finishes by clicking a Blob anchor, which
//     Playwright sees as a `download`.

/* global process */
/* eslint-disable no-await-in-loop, no-promise-executor-return -- a readiness
   poll is a loop that awaits, and a sleep is a timeout a promise returns. */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const APP = process.env.APP_BASE || 'http://localhost:8080';
const COLLECTION = 'https://data.source.coop/portolan-mirrors/us-ntad/transit-routes/collection.json';
const EXPECTED_ROWS = 76687;
// Files and screenshot evidence land here, outside the repo on purpose.
const OUT_DIR = process.env.OUT_DIR || join(tmpdir(), 'verify-download');
mkdirSync(OUT_DIR, { recursive: true });

// The app's hash router wants a single-slashed scheme in the external path.
const externalPath = url => `${APP}/#/external/${url.replace('://', ':/')}`;

const log = (label, value) => console.log(label, typeof value === 'string' ? value : JSON.stringify(value, null, 2));

// --- 0. A dev server, started here unless one is already answering ---------
let vite = null;
async function appIsUp() {
  try {
    const res = await fetch(APP, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}
if (!(await appIsUp())) {
  console.log(`starting vite on ${APP} ...`);
  vite = spawn('node_modules/.bin/vite', ['--port', '8080', '--strictPort'], {
    cwd: new URL('.', import.meta.url).pathname,
    stdio: 'ignore',
    detached: false,
  });
  const deadline = Date.now() + 120000;
  while (!(await appIsUp())) {
    if (Date.now() > deadline) {
      vite.kill();
      throw new Error('vite did not come up within two minutes');
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  console.log('vite is up');
}

const failures = [];
const assert = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) { failures.push(what); }
};

const browser = await chromium.launch();
const errors = [];
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
page.on('console', message => {
  if (message.type() === 'error') {
    errors.push(message.text());
  }
});
page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));

try {
  // --- 1. The collection page, and the Files panel's format offer ----------
  await page.goto(externalPath(COLLECTION), { waitUntil: 'domcontentloaded' });
  await page.locator('main, .browse, .catalog, .item').first().waitFor({ timeout: 60000 });
  log('COLLECTION', (await page.locator('h1').first().textContent()).trim());

  const tab = page.locator('.panel-tabs').getByRole('tab', { name: /^Files/ });
  await tab.waitFor({ timeout: 60000 });
  await tab.click();

  // The format buttons live in the row's body, so the row opens first.
  const row = page.locator('.file.asset').first();
  await row.locator('.file-head').click();
  const formats = row.locator('.file-formats');
  await formats.waitFor({ timeout: 60000 });
  const offered = await formats.locator('button').allTextContents();
  log('FORMAT OFFER', offered.map(text => text.trim()));
  assert(offered.some(text => text.trim() === 'GeoJSON'), 'the small-dataset path offers GeoJSON as a button');
  assert(offered.some(text => text.trim() === 'GeoPackage'), 'the small-dataset path offers GeoPackage as a button');
  await page.screenshot({ path: `${OUT_DIR}/1-format-offer.png`, fullPage: false });

  const dialog = page.getByRole('dialog', { name: /download data/i });

  // --- 2. One format, through the dialog, to a file on disk ----------------
  async function downloadAs(buttonName, radioId, suffix) {
    const started = Date.now();
    await formats.getByRole('button', { name: buttonName, exact: true }).click();
    await dialog.waitFor({ timeout: 30000 });

    // The panel button is the choice: the dialog must arrive with that
    // format already picked, not ask again.
    const radio = dialog.locator(`#download-format-${radioId}`);
    await radio.waitFor({ timeout: 30000 });
    assert(await radio.isChecked(), `${buttonName}: the dialog preselects the format the button named`);
    log(`${buttonName} SCOPE`, (await dialog.locator('.download-scope').textContent()).trim());

    const downloadEvent = page.waitForEvent('download', { timeout: 300000 });
    await dialog.getByRole('button', { name: /^Download$/ }).click();
    // Best effort: a quarter-megabyte converts in a blink, so this frame may
    // already show the success state rather than the spinner.
    await page.screenshot({ path: `${OUT_DIR}/2-dialog-running-${radioId}.png`, fullPage: false });

    const download = await downloadEvent;
    const path = `${OUT_DIR}/transit-routes${suffix}`;
    await download.saveAs(path);
    const success = dialog.locator('.alert-success');
    await success.waitFor({ timeout: 120000 });
    const elapsedMs = Date.now() - started;
    await page.screenshot({ path: `${OUT_DIR}/3-dialog-done-${radioId}.png`, fullPage: false });

    const bytes = readFileSync(path);
    log(`${buttonName} SAVED`, {
      path,
      suggestedFilename: download.suggestedFilename(),
      bytes: bytes.byteLength,
      elapsedMs,
      success: (await success.textContent()).replace(/\s+/g, ' ').trim(),
    });
    assert(bytes.byteLength > 0, `${buttonName}: the file holds bytes (the 0-byte bug class)`);

    // The header's X is also named Close, so aim at the footer's button.
    await dialog.locator('.modal-footer').getByRole('button', { name: /^Close$/ }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15000 });
    return { path, bytes, elapsedMs };
  }

  const geojsonRun = await downloadAs('GeoJSON', 'geojson', '.geojson');
  const geojson = JSON.parse(geojsonRun.bytes.toString('utf8'));
  log('GEOJSON READ BACK', {
    type: geojson.type,
    features: geojson.features?.length,
    firstGeometryType: geojson.features?.[0]?.geometry?.type,
    firstPropertyKeys: Object.keys(geojson.features?.[0]?.properties ?? {}).slice(0, 6),
  });
  assert(geojson.type === 'FeatureCollection', 'GeoJSON: parses as a FeatureCollection');
  assert(geojson.features?.length === EXPECTED_ROWS, `GeoJSON: holds ${EXPECTED_ROWS} features (got ${geojson.features?.length})`);

  const gpkgRun = await downloadAs('GeoPackage', 'gpkg', '.gpkg');
  const magic = gpkgRun.bytes.subarray(0, 16).toString('latin1');
  assert(magic === 'SQLite format 3\0', `GeoPackage: starts with the SQLite magic (got ${JSON.stringify(magic)})`);

  // Open it for real: find the feature table through gpkg_contents and count.
  const initSqlJs = (await import('sql.js')).default;
  const SQL = await initSqlJs({
    locateFile: f => new URL('./node_modules/sql.js/dist/' + f, import.meta.url).pathname,
  });
  const db = new SQL.Database(new Uint8Array(gpkgRun.bytes));
  const contents = db.exec("SELECT table_name, data_type FROM gpkg_contents WHERE data_type = 'features'");
  const table = contents[0]?.values?.[0]?.[0];
  log('GPKG CONTENTS', { featureTable: table });
  assert(Boolean(table), 'GeoPackage: gpkg_contents names a feature table');
  const count = table ? db.exec(`SELECT COUNT(*) FROM "${table}"`)[0].values[0][0] : 0;
  db.close();
  assert(count === EXPECTED_ROWS, `GeoPackage: the feature table holds ${EXPECTED_ROWS} rows (got ${count})`);

  // --- 3. The verdict -------------------------------------------------------
  console.log('\nCONSOLE ERRORS', JSON.stringify(errors, null, 2));
  console.log('\nSUMMARY', JSON.stringify({
    geojson: { bytes: geojsonRun.bytes.byteLength, rows: geojson.features?.length, elapsedMs: geojsonRun.elapsedMs },
    geopackage: { bytes: gpkgRun.bytes.byteLength, rows: count, elapsedMs: gpkgRun.elapsedMs },
    screenshots: OUT_DIR,
    failures,
  }, null, 2));
  console.log(failures.length === 0 ? '\nVERDICT: PASS' : `\nVERDICT: FAIL (${failures.length})`);
} finally {
  await browser.close();
  vite?.kill();
}

process.exit(failures.length === 0 ? 0 : 1);
