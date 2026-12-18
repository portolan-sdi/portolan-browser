/**
* E2E test helpers for STAC Browser.
*
* All HTTP mocking is driven by **MSW (Mock Service Worker)** handlers.
* Handler-building functions return arrays of MSW `http.*` request handlers.
* Mocking helpers accept a `worker` fixture (from playwright-msw) and call
* `worker.use()` to install handlers for the current test.
*
* Navigation / assertion helpers still accept a Playwright `page` object.
*/

import { expect } from '@playwright/test';
import { http, HttpResponse } from 'msw';

// ─── Constants ───────────────────────────────────────────────────────────────

export const HOME_PATH = '/#/';

/**
* Build a prefixed route (`/management/edit`, `/search`, `/validation`, …) for a
* STAC object's browser path. Portolan runs in hash history mode, so the prefix
* belongs inside the hash rather than in front of it: naive concatenation
* produces `/management/edit/#/external/...`, which routes to the root.
*
* @param {string} prefix - Route prefix, with a leading slash and no trailing one
* @param {string} browserPath - Path from a fixture's getBrowserPath()
* @returns {string}
*/
export function prefixedPath(prefix, browserPath) {
  return browserPath.startsWith('/#')
    ? `/#${prefix}${browserPath.slice(2)}`
    : `${prefix}${browserPath}`;
}

/**
* Parse the app route out of a page URL. Portolan runs in hash history mode
* (config.js `historyMode: "hash"`), so the route and its query live in the
* URL fragment rather than in the path.
*
* @param {URL} url - The page URL, e.g. `new URL(page.url())`
* @returns {URL} The route as a URL on a placeholder origin
*/
export const route = url => new URL(url.hash.slice(1) || '/', 'http://route.invalid');

/**
* Register a mock STAC resource response via MSW.
* Mocks a successful JSON response with the provided data.
* Used for homepage.spec.js tests to mock the STAC Index.
* 
* @param {import('playwright-msw').MockServiceWorker} worker
* @param {string} url – exact URL to intercept
* @param {object} mockData – the JSON data to return in the response
* @param {object} [options] – additional options for the mock response
* @param {number} [options.status=200] – HTTP status code for the response
* @param {number} [options.delay=0] – artificial delay in milliseconds before responding
*/
export async function mockStacResource(worker, url, mockData, options = {}) {
  const status = options.status ?? 200;
  const delay = options.delay ?? 0;
  await worker.use(
    http.all(url, async () => {
      if (delay > 0) {
        await new Promise(resolve => {
          setTimeout(resolve, delay);
        });
      }
      return HttpResponse.json(mockData, { status });
    }),
  );
}

/**
* Register an error response for a URL via MSW.
*
* @param {import('playwright-msw').MockServiceWorker} worker
* @param {string} url – exact URL to intercept
* @param {number} [status=404]
* @param {string} [message='Not Found']
*/
export async function mockStacError(worker, url, status = 404, message = 'Not Found') {
  await worker.use(
    http.all(url, () => {
      return HttpResponse.json(
        { code: status, description: message },
        { status },
      );
    }),
  );
}

// ─── Management / Transaction Helpers ───────────────────────────────────────

/**
* Inject STAC Browser config overrides before the app boots.
*
* Merged-config reads `window.STAC_BROWSER_CONFIG` at module load, so this must
* run before any navigation. Use it to toggle the transaction options that
* otherwise default to `true` (requiring login and an OPTIONS preflight).
*
* @param {import('@playwright/test').Page} page
* @param {object} [overrides] – config keys to override (e.g. transactionsRequireLogin)
*/
export async function configureBrowser(page, overrides = {}) {
  await page.addInitScript((config) => {
    window.STAC_BROWSER_CONFIG = Object.assign({}, window.STAC_BROWSER_CONFIG, config);
  }, overrides);
}

/**
* Enable the management UI without login or preflight so the transaction
* controls are reachable in a test. Callers still need a server that advertises
* the relevant transaction conformance classes.
*
* @param {import('@playwright/test').Page} page
* @param {object} [overrides] – extra config overrides merged on top
*/
export async function enableTransactions(page, overrides = {}) {
  await configureBrowser(page, {
    transactions: 'auto',
    transactionsRequireLogin: false,
    transactionsRequirePreflight: false,
    ...overrides
  });
}

/**
* Mock an OPTIONS preflight response that advertises the allowed HTTP methods
* via the `Allow` header (comma-separated, as real servers send it).
*
* @param {import('playwright-msw').MockServiceWorker} worker
* @param {string} url – exact URL to intercept
* @param {string[]} [methods=[]] – allowed methods, e.g. ['GET', 'PUT', 'DELETE']
*/
export async function mockOptions(worker, url, methods = []) {
  await worker.use(
    http.options(url, () =>
      // Use 200 with a (empty) body rather than 204: MSW's service worker drops
      // response headers on a null-body 204, which would hide the Allow header.
      // `Allow` is not a CORS-safelisted response header, so a cross-origin server
      // must also expose it explicitly for the browser to let JS read it.
      HttpResponse.json({}, {
        status: 200,
        headers: {
          Allow: methods.join(', '),
          'Access-Control-Expose-Headers': 'Allow'
        }
      })
    )
  );
}

/**
* Mock a transactional write (PUT/POST/DELETE) response for a URL.
*
* @param {import('playwright-msw').MockServiceWorker} worker
* @param {'put'|'post'|'delete'} method
* @param {string} url – exact URL to intercept
* @param {object} [options]
* @param {number} [options.status] – response status (defaults per method)
* @param {string} [options.location] – Location header (for POST create)
* @param {object|null} [options.body] – JSON body to return (null → empty body)
*/
export async function mockTransaction(worker, method, url, options = {}) {
  let status = options.status;
  if (status === undefined) {
    if (method === 'post') {
      status = 201;
    } else if (method === 'delete') {
      status = 204;
    } else {
      status = 200;
    }
  }
  const headers = {};
  if (options.location) {
    headers.Location = options.location;
  }
  await worker.use(
    http[method](url, () => {
      if (options.body === null || status === 204) {
        return new HttpResponse(null, { status, headers });
      }
      return HttpResponse.json(options.body ?? {}, { status, headers });
    })
  );
}

/**
* Open the "Manage" dropdown in the source toolbar and return its locator.
*
* @param {import('@playwright/test').Page} page
* @returns {Promise<import('@playwright/test').Locator>} the open dropdown menu
*/
export async function openManageMenu(page) {
  const button = page.getByRole('button', { name: /manage/i });
  await expect(button).toBeVisible();
  await button.click();
  const menu = page.locator('.dropdown-menu.show');
  await expect(menu).toBeVisible();
  return menu;
}

// ─── Authentication Helpers ──────────────────────────────────────────────────

/**
* Guard a mocked URL with an authentication check.
*
* Registers an MSW handler that returns 401 unless `check(request)` passes.
* When the check passes, the handler yields (returns undefined) so the regular
* resource handler (e.g. registered by `instance.createServer`) builds the
* response. Register this AFTER `createServer` — for the same path, handlers
* registered later take precedence in playwright-msw.
*
* @param {import('playwright-msw').MockServiceWorker} worker
* @param {string} url – exact URL to guard
* @param {(request: Request) => boolean} check – returns true when the request is authenticated
*/
export async function requireAuth(worker, url, check) {
  await worker.use(
    http.get(url, ({ request }) => {
      if (check(request)) {
        return undefined; // fall through to the resource handler
      }
      return HttpResponse.json(
        { code: 401, description: 'Unauthorized' },
        { status: 401 },
      );
    }),
  );
}

/**
* Record the headers of every request to a URL without affecting the response.
*
* Registers a pass-through MSW handler that stores each request's headers and
* yields to the regular resource handler. Register AFTER `createServer` so it
* runs first (later handlers take precedence in playwright-msw).
*
* Prefer this over `page.waitForRequest` when the request may fire at an
* unpredictable time (e.g. the background prefetch of catalog cards): the
* handler sees every request from the start, so there is no race between the
* request and the registration of a waiter.
*
* @param {import('playwright-msw').MockServiceWorker} worker
* @param {string} url – exact URL to observe
* @returns {Promise<Array<Record<string, string>>>} live array with one header record (lowercase names) per request
*/
export async function recordRequestHeaders(worker, url) {
  const requests = [];
  await worker.use(
    http.get(url, ({ request }) => {
      requests.push(Object.fromEntries(request.headers));
      return undefined; // fall through to the resource handler
    }),
  );
  return requests;
}

/**
* Serve a 1x1 PNG for a URL, optionally guarded by an authentication check,
* and record all requests to it.
*
* Returns the list of recorded requests (`{url, headers}`), which is filled
* as requests arrive — use `expect.poll` to await it.
*
* @param {import('playwright-msw').MockServiceWorker} worker
* @param {string} url – exact URL to serve the image for
* @param {(request: Request) => boolean} [check] – when given, requests failing the check get a 401
* @returns {Promise<Array<{url: string, headers: Object}>>} the recorded requests
*/
export async function mockImage(worker, url, check = null) {
  // A 1x1 transparent PNG
  const png = Uint8Array.from(
    atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
    c => c.charCodeAt(0),
  );
  const requests = [];
  await worker.use(
    http.get(url, ({ request }) => {
      requests.push({
        url: request.url,
        headers: Object.fromEntries(request.headers.entries()),
      });
      if (check && !check(request)) {
        return new HttpResponse(null, { status: 401 });
      }
      return HttpResponse.arrayBuffer(png.buffer.slice(0), {
        headers: { 'Content-Type': 'image/png' },
      });
    }),
  );
  return requests;
}

/** Check that a request carries the given header value. */
export const hasHeader = (name, value) => (request) => request.headers.get(name) === value;

/** Check that a request carries the given query parameter value. */
export const hasQuery = (name, value) => (request) => new URL(request.url).searchParams.get(name) === value;

/** Check that a request carries HTTP Basic credentials for user:password. */
export const hasBasicAuth = (user, password) => (request) =>
  request.headers.get('authorization') === `Basic ${btoa(`${user}:${password}`)}`;

/**
* Fill and submit the API key / token login form.
*
* @param {import('@playwright/test').Page} page
* @param {string} token
*/
export async function submitApiKey(page, token) {
  const modal = page.locator('#stac-browser-auth-modal');
  await expect(modal).toBeVisible();
  await modal.locator('input[type="password"]').fill(token);
  await modal.getByRole('button', { name: /submit/i }).click();
}

/**
* Fill and submit the HTTP Basic login form.
*
* @param {import('@playwright/test').Page} page
* @param {string} user
* @param {string} password
*/
export async function submitBasicAuth(page, user, password) {
  const modal = page.locator('#stac-browser-auth-modal');
  await expect(modal).toBeVisible();
  await modal.locator('#basicUser').fill(user);
  await modal.locator('#basicPassword').fill(password);
  await modal.getByRole('button', { name: /submit/i }).click();
}

// ─── Page interaction Helpers ──────────────────────────────────────────────

/**
* Wait for STAC Browser to finish loading.
* 
* @param {import('@playwright/test').Page} page
*/
export async function waitForBrowserReady(page) {
  await page.waitForSelector('.loading', { state: 'hidden', timeout: 10000 }).catch(() => {
    // Loading indicator might not appear for fast loads
  });
  await page.waitForSelector('main, .browse, .catalog, .item', { timeout: 10000 });
}

/**
* Wait for the MapLibre GL map to be interactive and fully initialized.
* This ensures the map container is visible and the GL canvas has rendered.
* Returns the map container locator for interactions.
*
* @param {import('@playwright/test').Page} page
* @returns {import('@playwright/test').Locator} mapContainer – Locator for the map container element
*/
export async function waitForMapReady(page) {
  const mapContainer = page.locator('.map-container .map');
  await mapContainer.waitFor({ state: 'visible', timeout: 10000 });

  // Wait for the MapLibre GL canvas to be rendered
  await mapContainer.locator('.maplibregl-canvas').waitFor({ state: 'visible', timeout: 10000 });

  // Wait for the navigation controls (zoom buttons) to confirm full initialization
  await mapContainer.locator('.maplibregl-ctrl-zoom-in').waitFor({ state: 'visible', timeout: 10000 });

  return mapContainer;
}

/**
* Draw a bounding box on a MapLibre map via shift+drag.
* The app's BboxDrawInteraction starts drawing on shift+mousedown and
* commits the extent on mouseup (drags smaller than 5px are ignored).
*
* @param {import('@playwright/test').Page} page
* @param {import('@playwright/test').Locator} mapContainer – Locator returned by waitForMapReady
*/
export async function drawBboxOnMap(page, mapContainer) {
  const box = await mapContainer.boundingBox();
  const x1 = box.x + box.width * 0.35;
  const y1 = box.y + box.height * 0.35;
  const x2 = box.x + box.width * 0.65;
  const y2 = box.y + box.height * 0.65;

  await page.keyboard.down('Shift');
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move(x2, y2, { steps: 10 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
}

/**
* Read the STAC Browser map state: the MapLibre GL camera (zoom + center in
* lon/lat) and the rendered footprint geometry. The map isn't exposed to the
* DOM, so we locate it via the MapView component instance, walking up from the
* map element through Vue's `__vueParentComponent`. This works in dev builds and
* in the e2e production build (which enables `__VUE_PROD_DEVTOOLS__` via
* STAC_BROWSER_E2E); real production builds are unaffected, so no test hook is
* needed in the application code. MapLibre reports the center in degrees
* already, so no Mercator inversion is needed. `lon`/`lat` are `null` when the
* camera has no center yet.
*
* @param {import('@playwright/test').Page} page
* @returns {Promise<{zoom: number, lon: number|null, lat: number|null, footprintType: string|null, footprintPolygons: number}|null>} map state, or null if no map found
*/
export function getMapState(page) {
  return page.evaluate(() => {
    let el = document.querySelector('.map-container .map') || document.querySelector('.map');
    let map = null;
    while (el) {
      const inst = el.__vueParentComponent;
      let candidate;
      try {
        candidate = inst?.proxy?.map ?? inst?.ctx?.map;
      } catch {
        candidate = null;
      }
      if (candidate && typeof candidate.getZoom === 'function' && typeof candidate.getCenter === 'function') {
        map = candidate;
        break;
      }
      el = el.parentElement;
    }
    if (!map) {
      return null;
    }

    const zoom = map.getZoom();
    const center = map.getCenter();
    const lon = center ? center.lng : null;
    const lat = center ? center.lat : null;

    // Rendered footprint: an antimeridian-crossing footprint is split into a
    // MultiPolygon, so report the number of polygons. Read the private `_data`
    // field rather than getData(), which is async in MapLibre 5 and would hand
    // back a Promise here.
    const source = map.getSource('stac-footprint');
    let data = null;
    try {
      // MapLibre 5 wraps the supplied GeoJSON as `{ geojson: <data> }`, and
      // getData() is async, so it would hand back a Promise here.
      data = source?._data?.geojson ?? source?._data ?? null;
    } catch {
      data = null;
    }
    const geom = data?.type === 'FeatureCollection' ? data.features?.[0]?.geometry : data?.geometry ?? null;
    const footprintType = geom?.type ?? null;
    let footprintPolygons = 0;
    if (footprintType === 'MultiPolygon') {
      footprintPolygons = geom.coordinates.length;
    } else if (footprintType === 'Polygon') {
      footprintPolygons = 1;
    }

    return { zoom, lon, lat, footprintType, footprintPolygons };
  });
}

/**
* Wait until the bounding-box coordinate inputs have been auto-populated
* (i.e. all four fields are non-empty).
* 
* @param {import('@playwright/test').Page} page
*/
export async function waitForBboxInputsPopulated(page) {
  const labels = [/west longitude/i, /south latitude/i, /east longitude/i, /north latitude/i];
  await Promise.all(labels.map(label => {
    const input = page.getByLabel(label);
    return expect(input).not.toHaveValue('', { timeout: 10000 });
  }));
}

/**
* Wait for the next POST /search request and return its parsed body.
* Call this *before* the action that triggers the search.
*
* Uses `page.waitForRequest` which fires at the CDP level — it sees the
* request even when MSW's service worker intercepts it before the network.
* @see https://playwright.dev/docs/network#wait-for-network-requests
* 
* @param {import('@playwright/test').Page} page
* @returns {Promise<{ body: object, url: string }>} The parsed request body and URL
*/
export async function waitForSearchPost(page) {
  const request = await page.waitForRequest(
    req => req.method() === 'POST' && req.url().includes('/search'),
  );
  return { body: JSON.parse(request.postData() || '{}'), url: request.url() };
}

/**
* Open the More menu of the bar and return the menu locator.
*
* @param {import('@playwright/test').Page} page
* @returns {Promise<import('@playwright/test').Locator>} menu – Locator for the open menu
*/
export async function openMoreMenu(page) {
  await page.getByRole('button', { name: 'More', exact: true }).click();
  const menu = page.locator('.more-menu-list');
  await expect(menu).toBeVisible();
  return menu;
}

/**
* Open "View source and validation" from the More menu and wait for the panel.
* Returns the panel locator so callers can run further assertions on it.
*
* @param {import('@playwright/test').Page} page
* @returns {import('@playwright/test').Locator} sourcePanel – Locator for the source panel element
*/
export async function openSourcePanel(page) {
  const menu = await openMoreMenu(page);
  await menu.getByRole('menuitem', { name: /source/i }).click();

  // The source panel is a modal that keeps the id of the popover it replaced.
  const sourcePanel = page.locator('#popover-link');
  await expect(sourcePanel).toBeVisible();
  return sourcePanel;
}

/**
* Open the browse tree from the More menu and return the sidebar locator.
*
* @param {import('@playwright/test').Page} page
* @returns {Promise<import('@playwright/test').Locator>} sidebar
*/
// The Search page is an entry of the More menu. Returns the menu entry, which
// is a link to the search page.
export async function searchMenuItem(page) {
  const menu = await openMoreMenu(page);
  return menu.getByRole('menuitem', { name: 'Search', exact: true });
}

export async function openSearch(page) {
  await (await searchMenuItem(page)).click();
  await expect(page.locator('.more-menu-list')).toBeHidden();
}

// The children of a collection are in a tab labelled "Collections" or
// "Catalogs", by what the children are.
export async function openChildrenTab(page) {
  const tab = page.locator('.panel-tabs .seg-children');
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  return tab;
}

export async function openBrowseTree(page) {
  const menu = await openMoreMenu(page);
  await menu.getByRole('menuitem', { name: 'Browse' }).click();
  const sidebar = page.locator('#sidebar');
  await expect(sidebar).toBeVisible();
  return sidebar;
}

/**
* Select a tab of the side panel of a collection or an item page, such as
* Overview, Columns, Files or Items.
*
* @param {import('@playwright/test').Page} page
* @param {string} name – The label of the tab, without its count
* @returns {Promise<import('@playwright/test').Locator>} tab
*/
export async function openPanelTab(page, name) {
  const tab = page.locator('.panel-tabs').getByRole('tab', { name: new RegExp(`^${name}`) });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  return tab;
}

// ─── Example Code Modal Helpers ──────────────────────────────────────────────

/**
* Read text from system clipboard.
*
* @param {import('@playwright/test').Page} page
* @returns {Promise<string>} clipboard content
*/
export const readClipboard = (page) => page.evaluate(() => navigator.clipboard.readText());

/**
* Clear system clipboard.
*
* @param {import('@playwright/test').Page} page
* @returns {Promise<void>}
*/
export const clearClipboard = (page) => page.evaluate(() => navigator.clipboard.writeText(''));

/**
* Click the "Example Code" button and wait for the modal to appear.
* Returns the modal locator for subsequent interactions.
*
* @param {import('@playwright/test').Page} page
* @returns {Promise<import('@playwright/test').Locator>} modal – Locator for the Example Code modal
*/
export const openExampleCodeModal = async (page) => {
  await page.getByRole('button', { name: /example code/i }).click();
  const modal = page.getByRole('dialog', { name: /example code/i });
  await expect(modal, 'Example Code Modal should be visible').toBeVisible();
  return modal;
};

/**
* Copy code from an Example Code modal panel.
* Clears clipboard, clicks the copy button, and polls until clipboard is populated.
*
* @param {import('@playwright/test').Page} page
* @param {import('@playwright/test').Locator} panel – The tabpanel locator (e.g. Python, JavaScript)
* @returns {Promise<string>} clipboard content after copy
*/
export const copyCodeFromModal = async (page, panel) => {
  await clearClipboard(page);
  await panel.locator('[id="exampleCodeCopyExampleCode"]').click();
  return expect.poll(() => readClipboard(page)).not.toEqual('');
};

/**
* Copy dependencies from an Example Code modal panel.
* Clears clipboard, clicks the copy button, and polls until clipboard is populated.
*
* @param {import('@playwright/test').Page} page
* @param {import('@playwright/test').Locator} panel – The tabpanel locator (e.g. Python, JavaScript)
* @returns {Promise<string>} clipboard content after copy
*/
export const copyDependenciesFromModal = async (page, panel) => {
  await clearClipboard(page);
  await panel.locator('[id="exampleCodeCopyDependencies"]').click();
  return expect.poll(() => readClipboard(page)).not.toEqual('');
};

/**
* Copy output filename from an Example Code modal panel.
* Clears clipboard, clicks the copy button, and polls until clipboard is populated.
*
* @param {import('@playwright/test').Page} page
* @param {import('@playwright/test').Locator} panel – The tabpanel locator (e.g. Python, JavaScript)
* @returns {Promise<string>} clipboard content after copy
*/
export const copyFilenameFromModal = async (page, panel) => {
  await clearClipboard(page);
  await panel.locator('[id="exampleCodeCopyOutputFilename"]').click();
  return expect.poll(() => readClipboard(page)).not.toEqual('');
};
