/**
 * Downloading a dataset in another format, in a real browser.
 *
 * Three things here cannot be tested anywhere else. The size gate decides what
 * the Files panel even offers, and that decision is made from declared
 * metadata alone — so the only way to prove the large-file path never touches
 * the data is to watch the requests. The format picker's starting state is a
 * handoff between two components (a button in the panel, a radio in the
 * dialog) that no unit test spans. And a real download is a parquet read, a
 * writer, a sink and an anchor click, which only a browser has.
 *
 * **The save picker is not exercised, on purpose.** `createSink` in
 * `src/utils/download/engine.js` checks `navigator.webdriver` and falls back
 * to a blob sink, because a WebDriver session cannot dismiss a modal the page
 * did not draw: every test that reached `showSaveFilePicker` would hang. So
 * under Playwright the bytes always come back as a blob and are saved through
 * an anchor click, which `page.waitForEvent('download')` catches. Coverage of
 * the picker path belongs in a real-bytes verify script; the long comment at
 * the top of `engine.js` says why, and what shipped the last time this was
 * skipped rather than stated.
 *
 * The parquet is served from `tests/fixtures/native-geometry.parquet` through
 * MSW, which runs its handlers in Node — so the handler reads the file off
 * disk and answers `Range` with a 206. A handler that ignored `Range` would
 * not merely be unrealistic: `rangeCheckedFetch` refuses an HTTP 200 answer to
 * a ranged GET outright, and the failure reads like a bug in the app.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { http, HttpResponse } from 'msw';
import { test, expect } from './fixtures.js';
import { configureBrowser, openPanelTab, waitForBrowserReady } from './helpers.js';
import StaticCatalog from '../fixtures/instances/static.js';

const PARQUET_URL = 'https://stac.example/places.parquet';

// Three rows, a `shape` column carrying the native Parquet GEOMETRY logical
// type, 692 bytes. Written by tests/fixtures/make-native-geometry.py; read
// here rather than regenerated, so a download test cannot drift from the
// fixture the parquet reader's own tests use.
const PARQUET_BYTES = fs.readFileSync(
  fileURLToPath(new URL('../fixtures/native-geometry.parquet', import.meta.url)),
);
const PARQUET_ROWS = 3;

// Content-Range, Content-Length and Accept-Ranges are not CORS-safelisted, so
// a cross-origin reader cannot see them unless they are exposed by name. The
// parquet transport checks all three, and without this the read fails with a
// range error that has nothing to do with ranges.
const BASE_HEADERS = {
  'Accept-Ranges': 'bytes',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
};

/**
 * Serve the fixture parquet at `url`, honouring `Range`.
 *
 * Returns a live array of the `Range` header of every request (`null` for an
 * unranged one), which is what the large-file test watches: the whole promise
 * of the explain path is that it reads the metadata and nothing else.
 */
async function serveParquet(worker, url) {
  const size = PARQUET_BYTES.length;
  const ranges = [];
  const body = (from, to) => {
    const slice = PARQUET_BYTES.subarray(from, to + 1);
    return new Uint8Array(slice).buffer;
  };
  await worker.use(
    http.head(url, () => new HttpResponse(null, {
      status: 200,
      headers: { ...BASE_HEADERS, 'Content-Length': String(size) },
    })),
    http.get(url, ({ request }) => {
      const header = request.headers.get('range');
      ranges.push(header ?? null);
      if (!header) {
        return HttpResponse.arrayBuffer(body(0, size - 1), {
          headers: { ...BASE_HEADERS, 'Content-Length': String(size) },
        });
      }
      const match = /bytes=(\d*)-(\d*)/.exec(header);
      const start = match[1] === '' ? size - Number(match[2]) : Number(match[1]);
      const end = match[2] === '' || match[1] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
      return HttpResponse.arrayBuffer(body(start, end), {
        status: 206,
        headers: {
          ...BASE_HEADERS,
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Content-Length': String(end - start + 1),
        },
      });
    }),
  );
  return ranges;
}

/**
 * A single-collection catalog whose only data asset is the fixture parquet.
 *
 * `file:size` is the fixture's real size and never a fiction: the tests move
 * the `downloadSmallBytes` threshold around it instead, because that is the
 * knob a deployment actually has.
 */
function catalogWithParquet() {
  const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
  const collection = catalog.addCollection({ url: 'https://stac.example/collection.json' });
  collection.data.assets = {
    data: {
      href: PARQUET_URL,
      type: 'application/vnd.apache.parquet',
      title: 'Places',
      roles: ['data'],
      'file:size': PARQUET_BYTES.length,
      'table:row_count': PARQUET_ROWS,
      'table:columns': [
        { name: 'id', type: 'int32' },
        { name: 'name', type: 'string' },
      ],
    },
  };
  return { catalog, collection };
}

// The Files panel's format offer for the collection's one data asset. The row
// has to be opened first: the actions live in the body, not the head.
async function openFileFormats(page) {
  await openPanelTab(page, 'Files');
  const row = page.locator('.file.asset').first();
  await row.locator('.file-head').click();
  const formats = row.locator('.file-formats');
  await expect(formats).toBeVisible();
  return formats;
}

const downloadDialog = page => page.getByRole('dialog', { name: /download data/i });

test.describe('Other formats, from the Files panel', () => {
  // A dataset the browser will not convert whole. The panel says so in words
  // and points at the table, and — the part only a browser can show — it does
  // all of that from the declared metadata, without opening the file.
  test('a large file offers an explanation, not a format picker', async ({ page, worker }) => {
    // The fixture is 692 bytes, so "large" is a threshold below it. The real
    // numbers are a measurement nobody has taken yet; what is under test is
    // the gate, not the calibration.
    await configureBrowser(page, { downloadSmallBytes: 100, downloadSmallPolygonBytes: 100 });

    const { catalog, collection } = catalogWithParquet();
    await catalog.createServer(worker);
    const ranges = await serveParquet(worker, PARQUET_URL);

    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);

    const formats = await openFileFormats(page);
    await expect(formats.getByRole('button', { name: /other formats/i })).toBeVisible();
    await expect(formats.getByRole('button', { name: 'GeoJSON' })).toHaveCount(0);
    await expect(formats.getByRole('button', { name: 'GeoPackage' })).toHaveCount(0);

    // The table below reads the same file on its own, so what this path
    // promises is that it adds nothing: the count stands still across the
    // press, the dialog and its action.
    await expect(page.locator('.parquet-row-count')).toBeVisible();
    const before = ranges.length;

    await formats.getByRole('button', { name: /other formats/i }).click();
    const dialog = downloadDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('.download-explain')).toBeVisible();
    await expect(dialog.locator('.download-explain')).toContainText(/GeoParquet/);
    // No format picker at all: the formats are not one choice among seven here.
    await expect(dialog.locator('.download-formats')).toHaveCount(0);

    // The action is the reader's next move, and it is in the table.
    await dialog.getByRole('button', { name: /choose an area or filters/i }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('.parquet-viewer')).toBeInViewport();

    expect(ranges.length, 'the explain path reads no bytes of the parquet').toBe(before);
  });

  // A quarter-megabyte converts in a blink, so the formats themselves are the
  // offer. Pressing one is a choice, and the dialog must not ask again.
  test('a small file offers GeoJSON and GeoPackage as buttons', async ({ page, worker }) => {
    await configureBrowser(page, { downloadSmallBytes: 52428800, downloadSmallPolygonBytes: 20971520 });

    const { catalog, collection } = catalogWithParquet();
    await catalog.createServer(worker);
    await serveParquet(worker, PARQUET_URL);

    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);

    const formats = await openFileFormats(page);
    await expect(formats.getByRole('button', { name: 'GeoJSON' })).toBeVisible();
    await expect(formats.getByRole('button', { name: 'GeoPackage' })).toBeVisible();
    await expect(formats.getByRole('button', { name: /more formats/i })).toBeVisible();
    await expect(formats.getByRole('button', { name: /other formats/i })).toHaveCount(0);

    await formats.getByRole('button', { name: 'GeoJSON' }).click();
    const dialog = downloadDialog(page);
    await expect(dialog).toBeVisible();

    // The engine and its format registry load lazily, so the picker arrives
    // after the dialog does.
    const geojson = dialog.locator('#download-format-geojson');
    await expect(geojson).toBeVisible();
    await expect(geojson).toBeChecked();
  });

  // A whole-file conversion reads the published parquet and writes the output
  // as it goes, and that path never reprojects and never carries the source's
  // CRS — so a GeoJSON of an EPSG:28992 file would hold RD New metres under a
  // label that says degrees. Every format is refused, from declared metadata
  // alone, and the dialog says what to do instead. Only a browser can show
  // that the gate survives the real lazy format registry: the refusal has to
  // hold for a writer whose plugin has not loaded yet.
  test('a projected file refuses every converted format', async ({ page, worker }) => {
    await configureBrowser(page, { downloadSmallBytes: 52428800, downloadSmallPolygonBytes: 20971520 });

    const { catalog, collection } = catalogWithParquet();
    collection.data.assets.data['proj:code'] = 'EPSG:28992';
    await catalog.createServer(worker);
    await serveParquet(worker, PARQUET_URL);

    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);

    const formats = await openFileFormats(page);
    await formats.getByRole('button', { name: 'GeoJSON' }).click();

    const dialog = downloadDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('This file is in EPSG:28992, not lon/lat.');

    // Every writer disabled, and nothing selected to start.
    const geojson = dialog.locator('#download-format-geojson');
    await expect(geojson).toBeVisible();
    await expect(geojson).toBeDisabled();
    await expect(dialog.locator('#download-format-geoparquet')).toBeDisabled();
    await expect(dialog.locator('input[name="download-format"]:checked')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Download', exact: true })).toBeDisabled();
  });
});

test.describe('Downloading the rows the table holds', () => {
  // The whole promise of a subset download: the file holds the rows on screen,
  // and the count on the button, in the dialog's first sentence, in the
  // table's footer and in the success line are one number.
  test('writes a GeoJSON file of exactly the table\'s rows', async ({ page, worker }) => {
    const { catalog, collection } = catalogWithParquet();
    await catalog.createServer(worker);
    await serveParquet(worker, PARQUET_URL);

    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);

    // The working copy lands on its own: the viewer reads the footer, then the
    // rows. The footer count is the number everything else has to match.
    const footer = page.locator('.parquet-row-count');
    await expect(footer).toContainText(new RegExp(`\\b${PARQUET_ROWS}\\b`), { timeout: 30000 });

    const button = page.locator('.working-copy-download');
    await expect(button).toContainText(new RegExp(`\\b${PARQUET_ROWS}\\b`));
    await button.click();

    const dialog = downloadDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('.download-scope')).toContainText(new RegExp(`\\b${PARQUET_ROWS}\\b`));

    const geojson = dialog.locator('#download-format-geojson');
    await expect(geojson).toBeVisible();
    await geojson.check();

    // Under automation the sink is always a blob, saved through an anchor
    // click — see this file's header comment. The picker is never reached.
    const started = page.waitForEvent('download');
    await dialog.getByRole('button', { name: /^Download$/ }).click();
    const download = await started;
    expect(download.suggestedFilename()).toMatch(/\.geojson$/);

    // The success line is the receipt: a filename, a row count and a size.
    const success = dialog.locator('.alert-success');
    await expect(success).toBeVisible({ timeout: 30000 });
    await expect(success).toContainText(download.suggestedFilename());
    await expect(success).toContainText(new RegExp(`\\b${PARQUET_ROWS}\\b`));
    await expect(success).toContainText(/\d+(\.\d+)?\s*[kKMG]?i?B/);

    // And the file itself holds them. A receipt that says three rows over a
    // file that holds none is the exact failure the picker path once shipped,
    // so the bytes are opened rather than trusted.
    const written = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    expect(written.type).toBe('FeatureCollection');
    expect(written.features).toHaveLength(PARQUET_ROWS);
    expect(written.features.every(feature => feature.geometry?.type)).toBe(true);
  });
});

/*
 * The honesty gate — a working copy that cannot answer for the live filter, so
 * the dialog refuses and offers "Update working copy" instead — is not
 * exercised here.
 *
 * Reaching it needs a copy whose definition does NOT cover what the chips ask
 * about: either a copy that stopped short of its own definition (a byte or row
 * ceiling, which needs a file far larger than any fixture this suite serves) or
 * a drawn area reaching outside the copy's boundary (which needs a copy that
 * was itself bounded, so a fetch by area first). The fixture is three rows read
 * whole, so `copyDownloadScope` is clear by construction and no interaction in
 * the page can make it otherwise. Contorting the fixture to force it would test
 * the fixture. The rule itself is covered by the unit tests over
 * `copyDownloadScope`; what is missing is only its rendering, and that wants a
 * larger served file than belongs in an e2e fixture.
 */
test.skip('a copy that does not cover the live filter blocks the download', () => {});
