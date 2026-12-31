/**
 * Drawing a polygon, and searching for a place, in a real browser.
 *
 * Two things here cannot be tested anywhere else. The drawing tool is a real
 * MapLibre interaction — pointer events on a GL canvas, a rubber band, Enter to
 * close — and a unit test can only check that the tool was armed. And the place
 * search is a parquet gazetteer read over ranged requests, so what matters is
 * *when* those requests are made: not on page load, which is the whole reason
 * the index is a published file rather than a bundle.
 *
 * MapLibre needs a visible tab to animate, which Playwright gives it; the unit
 * suite does not, which is the other reason these live here.
 */
import fs from 'node:fs';
import { test, expect } from './fixtures.js';
import { configureBrowser, waitForBrowserReady, waitForMapReady } from './helpers.js';
import StaticCatalog from '../fixtures/instances/static.js';

const INDEX_URL = 'https://gazetteer.example/names/index.json';

// The message the browser shows for a search that failed, read from the locale
// so a copy change does not break this test. `{message}` is the reason the
// control gave, which is the vendor's wording; everything before it is this
// browser's own and is what the reader is told.
const SEARCH_FAILED_PREFIX = JSON.parse(fs.readFileSync(
  new URL('../../src/locales/en/texts.json', import.meta.url), 'utf-8'
)).query.search.failed.split('{message}')[0];

// The drawing tool's own preview source. `createDrawTool` is given
// `id: 'query-area-draw'` (see MapView._startPolygonDraw) and suffixes it.
const DRAW_SOURCE_ID = 'query-area-draw-preview';

function catalogWithMap() {
  const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
  const collection = catalog.addCollection({ url: 'https://stac.example/collection.json' });
  return { catalog, collection };
}

/**
 * Arm the map's polygon tool and read back what the map holds.
 *
 * The map is not on `window`, so this walks up from the map element through
 * Vue's `__vueParentComponent` to the MapView instance, exactly as
 * `getMapState` does. No test hook in the application code.
 */
function mapView(page) {
  return page.evaluate(() => {
    let el = document.querySelector('.map-container .map');
    while (el) {
      const proxy = el.__vueParentComponent?.proxy;
      if (proxy && typeof proxy.startAreaDraw === 'function') {return proxy;}
      el = el.parentElement;
    }
    return null;
  });
}

// One click, where a reader would make it. The polygon tool reads a click as
// the next vertex, so a corner is a press and a release in one place.
async function clickAt(page, x, y) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.up();
}

/**
 * Wait until the tool itself is on the map, not merely asked for.
 *
 * The tool is fetched on demand, so the mode (and its hint) is on before the
 * tool is. A key pressed in between reaches nothing.
 */
function polygonToolReady(page) {
  return page.evaluate(() => {
    let el = document.querySelector('.map-container .map');
    while (el) {
      const proxy = el.__vueParentComponent?.proxy;
      if (proxy && typeof proxy.startAreaDraw === 'function') {return Boolean(proxy._draw);}
      el = el.parentElement;
    }
    return false;
  });
}

function armPolygon(page) {
  return page.evaluate(() => {
    let el = document.querySelector('.map-container .map');
    while (el) {
      const proxy = el.__vueParentComponent?.proxy;
      if (proxy && typeof proxy.startAreaDraw === 'function') {
        proxy.startAreaDraw(null, 'polygon');
        return true;
      }
      el = el.parentElement;
    }
    return false;
  });
}

/**
 * Record the shapes the map hands up to the page.
 *
 * `area-drawn` is a Vue emit and not a DOM event, so there is nothing for
 * Playwright to listen for. The emit goes through a function on the component's
 * internal instance, which `$emit` looks up at the moment of the emit, so
 * wrapping it records the shape and still lets the page do its own work with it.
 * Wrapped there rather than on the vnode's handler so that a re-render of the
 * page around the map cannot drop it. Test-side only: the application code
 * carries no hook for this.
 */
function recordDrawnShapes(page) {
  return page.evaluate(() => {
    let el = document.querySelector('.map-container .map');
    while (el) {
      const instance = el.__vueParentComponent;
      if (typeof instance?.proxy?.startAreaDraw === 'function') {
        window.__drawnShapes = [];
        const emit = instance.emit;
        instance.emit = (event, ...args) => {
          if (event === 'area-drawn') {window.__drawnShapes.push(args[0]);}
          return emit(event, ...args);
        };
        return true;
      }
      el = el.parentElement;
    }
    return false;
  });
}

function drawnShapes(page) {
  return page.evaluate(() => window.__drawnShapes ?? null);
}

/** What the drawing tool is showing, from its own source and no other. */
function previewShape(page, sourceId) {
  return page.evaluate((id) => {
    let el = document.querySelector('.map-container .map');
    let map = null;
    while (el) {
      const candidate = el.__vueParentComponent?.proxy?.map;
      if (candidate?.getSource) {
        map = candidate;
        break;
      }
      el = el.parentElement;
    }
    // MapLibre keeps a GeoJSON source's data wrapped, and an older version did
    // not, so both shapes are read here.
    const source = map?.getSource(id);
    const data = source?._data?.geojson ?? source?._data;
    if (!data) {return null;}
    const features = data.type === 'FeatureCollection' ? (data.features ?? []) : [data];
    return {
      // The corners committed so far, one Point each.
      vertices: features.filter(f => f?.geometry?.type === 'Point').length,
      rings: features
        .filter(f => f?.geometry?.type === 'Polygon')
        .map(f => f.geometry.coordinates[0].length),
    };
  }, sourceId);
}

test.describe('Drawing a polygon on the map', () => {
  test('clicking corner by corner leaves a closed ring on the map', async ({ page, worker }) => {
    const { catalog, collection } = catalogWithMap();
    await catalog.createServer(worker);

    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    const mapContainer = await waitForMapReady(page);

    expect(await mapView(page)).not.toBeNull();
    expect(await armPolygon(page)).toBe(true);
    await expect.poll(() => polygonToolReady(page), { timeout: 15000 }).toBe(true);

    // The mode announces itself, and names the way out of it. Nothing else on
    // the page would tell a reader that Escape ends it.
    const hint = page.locator('.map-draw-hint');
    await expect(hint).toBeVisible();
    await expect(hint).toContainText(/Enter/i);

    const box = await mapContainer.boundingBox();
    const corners = [
      [box.x + box.width * 0.3, box.y + box.height * 0.3],
      [box.x + box.width * 0.6, box.y + box.height * 0.32],
      [box.x + box.width * 0.55, box.y + box.height * 0.6],
    ];
    // One click per corner, in order: the tool reads each as the next vertex,
    // so they cannot be sent at once.
    // eslint-disable-next-line no-await-in-loop
    for (const [x, y] of corners) {await clickAt(page, x, y);}

    // Three corners, on the drawing tool's own source and no other. The map
    // also holds the collection's extent, which is a four-corner polygon too,
    // so a test that read every source in the style would pass on the extent
    // alone with the tool never having drawn anything.
    await expect.poll(() => previewShape(page, DRAW_SOURCE_ID), { timeout: 10000 })
      .toMatchObject({ vertices: 3 });

    await page.keyboard.press('Enter');

    // The mode is over, and the tool's preview went with it.
    await expect.poll(() => previewShape(page, DRAW_SOURCE_ID), { timeout: 10000 }).toBeNull();
  });

  /**
   * Closing the ring hands the shape up to the page.
   *
   * This is the case the old assertion missed. `createDrawTool.finishPolygon`
   * disarms the tool and only then emits `area`, and MapView used to read that
   * disarm as an ending: it removed the tool, `remove()` cleared the tool's
   * listeners, and the shape that followed reached nobody — a closed polygon
   * left the page with a cancel and no geometry at all. MapView now lets the
   * ending wait a microtask, which the shape arrives inside.
   */
  test('closing the ring hands the shape up to the page', async ({ page, worker }) => {
    const { catalog, collection } = catalogWithMap();
    await catalog.createServer(worker);

    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    const mapContainer = await waitForMapReady(page);

    expect(await armPolygon(page)).toBe(true);
    await expect.poll(() => polygonToolReady(page), { timeout: 15000 }).toBe(true);
    expect(await recordDrawnShapes(page)).toBe(true);

    const box = await mapContainer.boundingBox();
    const corners = [
      [box.x + box.width * 0.3, box.y + box.height * 0.3],
      [box.x + box.width * 0.6, box.y + box.height * 0.32],
      [box.x + box.width * 0.55, box.y + box.height * 0.6],
    ];
    // eslint-disable-next-line no-await-in-loop
    for (const [x, y] of corners) {await clickAt(page, x, y);}
    await expect.poll(() => previewShape(page, DRAW_SOURCE_ID), { timeout: 10000 })
      .toMatchObject({ vertices: 3 });

    await page.keyboard.press('Enter');

    // The three corners, closed: four positions and no more, so a stray click
    // read as a fourth corner would fail here too.
    await expect.poll(() => drawnShapes(page), { timeout: 10000 }).toHaveLength(1);
    const [shape] = await drawnShapes(page);
    expect(shape.type).toBe('Polygon');
    expect(shape.coordinates).toHaveLength(1);
    expect(shape.coordinates[0]).toHaveLength(4);
    expect(shape.coordinates[0][3]).toEqual(shape.coordinates[0][0]);
  });

  test('Escape leaves the mode and takes the hint away', async ({ page, worker }) => {
    const { catalog, collection } = catalogWithMap();
    await catalog.createServer(worker);

    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    const mapContainer = await waitForMapReady(page);
    await armPolygon(page);
    await expect.poll(() => polygonToolReady(page), { timeout: 15000 }).toBe(true);
    await expect(page.locator('.map-draw-hint')).toBeVisible();

    // Escape reaches the tool through the canvas, so the canvas is where the
    // reader's last click was: the map is clicked here for the same reason.
    const box = await mapContainer.boundingBox();
    await clickAt(page, box.x + box.width * 0.5, box.y + box.height * 0.5);
    await page.keyboard.press('Escape');

    await expect(page.locator('.map-draw-hint')).toBeHidden();
  });
});

test.describe('Searching for a place', () => {
  // The index is a published parquet table of several hundred megabytes. The
  // point of reading it over ranged requests is that a reader who never
  // searches never pays for any of it, and that contract is only visible here.
  test('reads nothing from the gazetteer until the reader searches', async ({ page, worker }) => {
    const requests = [];
    await page.route('https://gazetteer.example/**', (route) => {
      requests.push(route.request().url());
      return route.fulfill({ status: 500, body: 'no index here' });
    });
    await configureBrowser(page, { areaSearchIndexUrl: INDEX_URL });

    const { catalog, collection } = catalogWithMap();
    await catalog.createServer(worker);

    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    await waitForMapReady(page);

    const input = page.locator('.place-search input');
    await expect(input).toBeVisible();
    expect(requests).toEqual([]);

    await input.fill('Luxembourg');

    // The manifest is read first, and it is the only thing read before a
    // search can be answered.
    await expect.poll(() => requests.length, { timeout: 10000 }).toBeGreaterThan(0);
    expect(requests[0]).toBe(INDEX_URL);
  });

  // An index that cannot be read is a thing the reader can see and act on —
  // retype, or stop expecting the box to work — not a silent dead box.
  test('says so when the gazetteer cannot be read', async ({ page, worker }) => {
    await page.route('https://gazetteer.example/**', route => route.fulfill({ status: 503, body: 'down' }));
    await configureBrowser(page, { areaSearchIndexUrl: INDEX_URL });

    const { catalog, collection } = catalogWithMap();
    await catalog.createServer(worker);

    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    await waitForMapReady(page);

    await page.locator('.place-search input').fill('Luxembourg');

    // This browser's own message, and not the control's: the vendor puts an
    // alert in its combobox for an empty result as well as for an unreadable
    // index, and a module that failed to load leaves a message of its own. Only
    // `query.search.failed` says that the search itself failed and why.
    const error = page.locator('.place-search-error');
    await expect(error).toBeVisible({ timeout: 15000 });
    await expect(error).toHaveText(new RegExp(`^${SEARCH_FAILED_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  });

  test('is absent where the deployment configured no gazetteer', async ({ page, worker }) => {
    await configureBrowser(page, { areaSearchIndexUrl: null });

    const { catalog, collection } = catalogWithMap();
    await catalog.createServer(worker);

    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    const mapContainer = await waitForMapReady(page);

    await expect(page.locator('.place-search')).toHaveCount(0);
    // The map itself is untouched.
    await expect(mapContainer.locator('.maplibregl-ctrl-zoom-in')).toBeVisible();
  });
});
