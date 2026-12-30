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
import { test, expect } from './fixtures.js';
import { configureBrowser, waitForBrowserReady, waitForMapReady } from './helpers.js';
import StaticCatalog from '../fixtures/instances/static.js';

const INDEX_URL = 'https://gazetteer.example/names/index.json';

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
    await page.keyboard.press('Enter');

    // The tool's own ring is on the map: a GeoJSON source whose polygon holds
    // the three corners plus the closing point.
    await expect.poll(() => page.evaluate(() => {
      const el = document.querySelector('.map-container .map');
      let node = el;
      let map = null;
      while (node) {
        const candidate = node.__vueParentComponent?.proxy?.map;
        if (candidate?.getStyle) {
          map = candidate;
          break;
        }
        node = node.parentElement;
      }
      if (!map) {return null;}
      const sources = Object.keys(map.getStyle()?.sources ?? {});
      for (const id of sources) {
        const data = map.getSource(id)?._data?.geojson ?? map.getSource(id)?._data;
        let features = [];
        if (data?.type === 'FeatureCollection') {
          features = data.features ?? [];
        } else if (data) {
          features = [data];
        }
        for (const feature of features) {
          const geometry = feature?.geometry ?? feature;
          if (geometry?.type === 'Polygon' && geometry.coordinates?.[0]?.length >= 4) {
            return geometry.coordinates[0].length;
          }
        }
      }
      return null;
    }), { timeout: 10000 }).toBeGreaterThanOrEqual(4);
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

    await expect(page.locator('.place-search [role="alert"], .place-search-error, .cng-geocoder [role="alert"]').first())
      .toBeVisible({ timeout: 15000 });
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
