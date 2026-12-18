/**
 * Item properties, geometry & assets tests.
 *
 * Exercises viewing an item in a STAC catalog.
 * Verifies metadata rendering, geometry display, asset listing, and breadcrumb navigation.
 */
import { test, expect } from './fixtures.js';
import { mockImage, waitForBrowserReady, openPanelTab } from './helpers.js';
import StaticCatalog from '../fixtures/instances/static.js';
import API from '../fixtures/instances/api.js';

test.describe('Item view - Metadata', () => {
  function createCatalog() {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    const collection = catalog.addCollection({ url: 'https://stac.example/collection.json' });
    
    const item = collection.addItem({ url: 'https://stac.example/item.json' })
      .setMetadata({ title: 'Test Item 2025-001', datetime: '2025-01-01T00:00:00Z' });
    return { catalog, collection, item };
  }

  function createAPI() {
    const api = API.minimalApi();
    const collection = api.addCollection('collection')
      .setMetadata({ title: "Example EO Collection", description: "An example STAC Collection with EO extension." });
    const items = api.addManyItems(collection, 3);
    return { api, collection, items };
  }

  test('Catalog - should display item metadata', async ({ page, worker }) => {
    const { catalog, collection, item } = createCatalog(); 
    await catalog.createServer(worker);
    
    await page.goto(catalog.root.getBrowserPath());
    await waitForBrowserReady(page);
    
    await page.getByRole('link', { name: new RegExp(collection.getMetadata().title, 'i') }).click();
    await waitForBrowserReady(page);
    
    const collectionTitle = await page.getByRole('heading', { name: new RegExp(collection.getMetadata().title, 'i') });
    await expect(collectionTitle).toBeVisible();
    
    // The items of a collection are in the Items tab of its panel.
    await openPanelTab(page, 'Items');
    await page.getByRole('link', { name: new RegExp(item.getMetadata().title, 'i') }).click();
    await waitForBrowserReady(page);
    
    const itemTitle = await page.getByRole('heading', { name: new RegExp(item.getMetadata().title, 'i') });
    await expect(itemTitle).toBeVisible();
  });

  test('should display rich item properties from EO collection', async ({ page, worker }) => {
    const { api, items } = createAPI();
    await api.createServer(worker);
    
    const item = items[0];
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    
    // check heading shows item id
    await expect(page.getByRole('heading', { name: new RegExp(item.data.id, 'i') })).toBeVisible();
    
    // The item properties are under "More details" in the Overview tab.
    await page.getByText('More details').click();
    await expect(page.getByText(/cloud cover/i)).toBeVisible();
    await expect(page.getByText(/constellation/i)).toBeVisible();
    await expect(page.getByText(/time of data begins/i)).toBeVisible();
    
    // The files are in the Files tab. Expand the metadata file.
    await openPanelTab(page, 'Files');
    await page.getByRole('button', { name: /metadata/i }).click();
    await expect(page.getByRole('button', { name: /download/i })).toBeVisible();
    
    //expand and view measurements
    await page.getByRole('button', { name: /measurements/i }).click();
    // bands are listed
    await expect(page.locator('.row:has-text("Bands")').getByText(/B1/i)).toBeVisible();
    await expect(page.locator('.row:has-text("Bands")').getByText(/B2/i)).toBeVisible();
    await expect(page.locator('.row:has-text("Bands")').getByText(/B3/i)).toBeVisible();
  });

  test('API - should display item metadata', async ({ page, worker }) => {
    const { api, items } = createAPI();
    await api.createServer(worker);
    
    const item = items[0];
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    
    // check heading shows item id
    await expect(page.getByRole('heading', { name: new RegExp(item.data.id, 'i') })).toBeVisible();
    
    // The item properties are under "More details" in the Overview tab.
    await page.getByText('More details').click();
    await expect(page.getByText(/cloud cover/i)).toBeVisible();
    await expect(page.getByText(/constellation/i)).toBeVisible();
    await expect(page.getByText(/time of data begins/i)).toBeVisible();
    
    // The files are in the Files tab. Expand the metadata file.
    await openPanelTab(page, 'Files');
    await page.getByRole('button', { name: /metadata/i }).click();
    await expect(page.getByRole('button', { name: /download/i })).toBeVisible();
    
    //expand and view measurements
    await page.getByRole('button', { name: /measurements/i }).click();
    // bands are listed
    await expect(page.locator('.row:has-text("Bands")').getByText(/B1/i)).toBeVisible();
    await expect(page.locator('.row:has-text("Bands")').getByText(/B2/i)).toBeVisible();
    await expect(page.locator('.row:has-text("Bands")').getByText(/B3/i)).toBeVisible();
  });

  test('map & thumbnails behave correctly', async ({ page, worker }) => {
    const { api, items } = createAPI();
    await api.createServer(worker);
    const item = items[0];
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    
    // The stage always holds the map. The thumbnails are in the Files tab.
    const stage = page.locator('.split-layout > .stage');
    await expect(stage.locator('.map')).toBeVisible();
    await expect(stage.getByRole('tab')).toHaveCount(0);
    await openPanelTab(page, 'Files');
    const thumbnails = page.locator('#panel-files section.file-thumbnails');
    await expect(thumbnails.getByRole('heading', { name: 'Thumbnails' })).toBeVisible();
    await expect(thumbnails.locator('img.thumbnail').first()).toBeVisible();
    await expect(stage.locator('.map')).toBeVisible();
    // MapLibre navigation controls and the custom expand button (icon-only)
    const zoomIn = stage.locator('.maplibregl-ctrl-zoom-in');
    const zoomOut = stage.locator('.maplibregl-ctrl-zoom-out');
    const expand = stage.locator('button[title="Expand map"]');
    await expect(zoomIn).toBeEnabled();
    await expect(zoomOut).toHaveCount(1);
    await expect(expand).toBeEnabled();
  });

  test('additional resources links are shown', async ({ page, worker }) => {
    const { api, items } = createAPI();
    await api.createServer(worker);
    const item = items[0];
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    
    // The item has "via" and "describedby" links which appear under
    // "Additional Resources" in "More details" on the item view.
    await page.getByText('More details').click();
    await expect(page.getByRole('heading', { name: /additional resources/i })).toBeVisible();
  });
});

test.describe('Item view - Assets', () => {
  function createCatalog() {
    const catalog = new StaticCatalog({url: 'https://stac.example/catalog.json'});
    const collection = catalog.addCollection({ url: 'https://stac.example/collection.json' });
    const item = collection.addItem({ url: 'https://stac.example/item.json' });
    return { catalog, collection, item };
  }

  function createAPI() {
    const api = API.minimalApi();
    const collection = api.addCollection('collection', {})
      .setMetadata({ title: "Example EO Collection", description: "An example STAC Collection with EO extension." });
    const items = api.addManyItems(collection, 3);
    const item = items[0];
    return { api, collection, item };
  }

  // Catalog tests
  test('Catalog - should list item assets', async ({ page, worker }) => {
    const { catalog, item } = createCatalog();
    await catalog.createServer(worker);
    
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    
    await openPanelTab(page, 'Files');
    await expect(page.locator('#panel-files .assets')).toBeVisible();
  });
  
  test('Catalog - renders asset with title and href', async ({ page, worker }) => {    
    const { catalog, item } = createCatalog();
    await catalog.createServer(worker);
    
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    // target the data-asset for this test
    const asset = item.data.assets.data;
    
    await openPanelTab(page, 'Files');
    const assetBtn = page.getByRole('button', { name: new RegExp(asset.title, 'i') }).first();
    
    await expect(assetBtn).toBeVisible();
    await assetBtn.click();
    await waitForBrowserReady(page);
    
    // the expanded asset panel shows Download / Copy URL / Show on map buttons
    await expect(page.getByRole('button', { name: /download/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /show on map/i })).toBeVisible();
  });

  // API tests
  test('API - should list item assets', async ({ page, worker }) => {
    const { api, item } = createAPI();
    await api.createServer(worker);
    
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    
    await openPanelTab(page, 'Files');
    await expect(page.locator('#panel-files .assets')).toBeVisible();
  });
  
  test('API - renders asset with title and href', async ({ page, worker }) => {    
    const { api, item } = createAPI();
    await api.createServer(worker);
    
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    // ignore the first asset which is a thumbnail.
    const assetKey = Object.keys(item.data.assets)[1];
    const asset = item.data.assets[assetKey];
    
    await openPanelTab(page, 'Files');
    const assetBtn = page.getByRole('button', { name: new RegExp(asset.title, 'i') }).first();
    
    await expect(assetBtn).toBeVisible();
    await assetBtn.click();
    await waitForBrowserReady(page);
    
    // the expanded asset panel shows Download / Copy URL / Show on map buttons
    await expect(page.getByRole('button', { name: /download/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /show on map/i })).toBeVisible();
  });
});

test.describe('Item view - Alternate thumbnails', () => {
  const THUMB_URL = 'https://stac.example/thumbnail-https.png';

  function createCatalog() {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    catalog.addCollection({ url: 'https://stac.example/collection.json' });
    const item = catalog.addItem({ url: 'https://stac.example/item.json' });
    // The thumbnail's main access mechanism is S3 (which a browser can't display),
    // but it provides an HTTPS alternate that a browser *can* display. STAC Browser
    // should fall back to the alternate. See
    // https://github.com/radiantearth/stac-browser/issues/910
    item.data.assets = {
      thumbnail: {
        href: 's3://example-bucket/thumbnail.png',
        type: 'image/png',
        roles: ['thumbnail'],
        title: 'Thumbnail Image',
        'alternate:name': 'S3',
        alternate: {
          https: {
            href: THUMB_URL,
            type: 'image/png',
            'alternate:name': 'HTTPS'
          }
        }
      }
    };
    item.addToExtensions('https://stac-extensions.github.io/alternate-assets/v1.2.0/schema.json');
    return { catalog, item };
  }

  test('falls back to the HTTPS alternate and actually renders the image', async ({ page, worker }) => {
    const { catalog, item } = createCatalog();
    await catalog.createServer(worker);
    // Serve an actual image for the HTTPS alternate (added after createServer,
    // which resets handlers).
    await mockImage(worker, THUMB_URL);

    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);

    // The thumbnails are in the Files tab.
    await openPanelTab(page, 'Files');
    const thumbnails = page.locator('#panel-files section.file-thumbnails');
    await expect(thumbnails).toBeVisible();

    // The rendered thumbnail must use the HTTPS alternate URL, not the S3 href.
    const img = thumbnails.locator('img.thumbnail');
    await expect(img).toBeVisible();
    await expect(img).toHaveAttribute('src', THUMB_URL);

    // And the image must have actually loaded (decoded to a non-zero size).
    await expect
      .poll(() => img.evaluate(el => el.complete && el.naturalWidth > 0))
      .toBe(true);
  });
});

test.describe('Item view - Asset actions', () => {
  test('SVG assets are offered for download instead of being opened', async ({ page, worker }) => {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    const item = catalog.addItem({ url: 'https://stac.example/item.json' });
    item.data.assets = {
      legend: { href: 'https://stac.example/legend.svg', type: 'image/svg+xml', roles: ['metadata'], title: 'Legend' },
      chart: { href: 'https://stac.example/chart.png', type: 'image/png', roles: ['metadata'], title: 'Chart' }
    };
    await catalog.createServer(worker);

    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    await openPanelTab(page, 'Files');

    const expandAsset = async (title) => {
      const asset = page.locator('.asset', { hasText: title });
      await asset.getByRole('button', { name: title }).click();
      return asset;
    };

    // SVG files opened in the browser can run scripts
    const legend = await expandAsset('Legend');
    const download = legend.getByRole('button', { name: /download/i });
    await expect(download).toBeVisible();
    await expect(download).toHaveAttribute('download');
    await expect(legend.getByRole('button', { name: /^open$/i })).toHaveCount(0);

    // Other images that browsers can show are still opened
    const chart = await expandAsset('Chart');
    await expect(chart.getByRole('button', { name: /^open$/i })).toBeVisible();
  });
});

test.describe('Item view - Geometry', () => {
  function createCatalog() {
    const catalog = new StaticCatalog({url: 'https://stac.example/catalog.json'});
    const collection = catalog.addCollection({ url: 'https://stac.example/collection.json' });
    const item = collection.addItem({ url: 'https://stac.example/item.json' });
    return { catalog, collection, item };
  }

  function createAPI() {
    const api = API.minimalApi();
    const collection = api.addCollection('collection', {});
    const items = api.addManyItems(collection, 3);
    const item = items[0];
    return { api, collection, item };
  }

  // Catalog tests
  test('Catalog - renders a map with item geometry', async ({ page, worker }) => {
    const { catalog, item } = createCatalog();
    await catalog.createServer(worker);
    
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    
    await expect(page.locator('.map')).toBeVisible();
  });
  
  test('Catalog - map & thumbnails behave correctly', async ({ page, worker }) => {
    const { catalog, item } = createCatalog();
    await catalog.createServer(worker);
    
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    
    // The stage always holds the map. The thumbnails are in the Files tab.
    const stage = page.locator('.split-layout > .stage');
    await expect(stage.locator('.map')).toBeVisible();
    await expect(stage.getByRole('tab')).toHaveCount(0);
    await openPanelTab(page, 'Files');
    const thumbnails = page.locator('#panel-files section.file-thumbnails');
    await expect(thumbnails.getByRole('heading', { name: 'Thumbnails' })).toBeVisible();
    await expect(thumbnails.locator('img.thumbnail').first()).toBeVisible();
    await expect(stage.locator('.map')).toBeVisible();

    // MapLibre navigation controls and the custom expand button (icon-only)
    const zoomIn = stage.locator('.maplibregl-ctrl-zoom-in');
    const zoomOut = stage.locator('.maplibregl-ctrl-zoom-out');
    const expand = stage.locator('button[title="Expand map"]');
    await expect(zoomIn).toBeEnabled();
    await expect(zoomOut).toHaveCount(1);
    await expect(expand).toBeEnabled();
  });

  // API tests
  test('API - renders a map with item geometry', async ({ page, worker }) => {
    const { api, item } = createAPI();
    await api.createServer(worker);
    
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    
    await expect(page.locator('.map')).toBeVisible();
  });
  
  test('API - map & thumbnails behave correctly', async ({ page, worker }) => {
    const { api, item } = createAPI();
    await api.createServer(worker);
    
    await page.goto(item.getBrowserPath());
    await waitForBrowserReady(page);
    
    // The stage always holds the map. The thumbnails are in the Files tab.
    const stage = page.locator('.split-layout > .stage');
    await expect(stage.locator('.map')).toBeVisible();
    await expect(stage.getByRole('tab')).toHaveCount(0);
    await openPanelTab(page, 'Files');
    const thumbnails = page.locator('#panel-files section.file-thumbnails');
    await expect(thumbnails.getByRole('heading', { name: 'Thumbnails' })).toBeVisible();
    await expect(thumbnails.locator('img.thumbnail').first()).toBeVisible();
    await expect(stage.locator('.map')).toBeVisible();

    // MapLibre navigation controls and the custom expand button (icon-only)
    const zoomIn = stage.locator('.maplibregl-ctrl-zoom-in');
    const zoomOut = stage.locator('.maplibregl-ctrl-zoom-out');
    const expand = stage.locator('button[title="Expand map"]');
    await expect(zoomIn).toBeEnabled();
    await expect(zoomOut).toHaveCount(1);
    await expect(expand).toBeEnabled();
  });
});
