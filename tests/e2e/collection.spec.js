/**
 * Collection metadata & assets tests.
 *
 * Verifies rendering a STAC collection: metadata fields, spatial extent map,
 * item listing, and detail controls.
 */
import { test, expect } from './fixtures.js';
import { clearClipboard, openPanelTab, openSourcePanel, readClipboard, waitForBrowserReady } from './helpers.js';
import StaticCatalog from '../fixtures/instances/static.js';
import API from '../fixtures/instances/api.js';

test.describe('Collection Metadata', () => {
  function createStaticCatalog() {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    const collection = catalog.addCollection({ url: 'https://stac.example/collection.json' });
    return { catalog, collection };
  }

  function createAPI() {
    const api = API.minimalApi();
    const collection = api.addCollection('collection')
      .setMetadata({ title: "Example EO Collection", description: "An example STAC Collection with EO extension." });
    api.addManyItems(collection, 3);
    return { api, collection };
  }

  test('Catalog - should load and display collection metadata', async ({ page, worker }) => {
    const { catalog, collection } = createStaticCatalog();
    const title = "Example EO Collection";
    const description = "An example STAC Collection with EO extension.";
    
    collection.setMetadata({ title, description });
    await catalog.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    
    // Collection metadata should be displayed
    await expect(page.getByRole('heading', { name: new RegExp(title, 'i') })).toBeVisible();
    await expect(page.getByText(new RegExp(description, 'i'))).toBeVisible();
    
    // Keywords from the collection should be visible
    await Promise.all(collection.getMetadata().keywords.map((kw) => {
      const badge = page.locator('.keywords .keyword', { hasText: new RegExp(kw, 'i') });
      return expect(badge.first()).toBeVisible();
    }));
    
    // License should be visible
    await expect(page.getByRole('link', { name: new RegExp(collection.getMetadata().license, 'i') })).toBeVisible();
    
    // Temporal extent should be visible with start date
    const start = collection.getMetadata().extent.temporal.interval[0][0].split('T')[0];
    await expect(page.getByText(new RegExp(start))).toBeVisible();
  });

  // Regression test for https://github.com/radiantearth/stac-browser/issues/954
  // An open-ended temporal extent ("{0} until present") dropped its start date in
  // non-English languages because interpolation values were passed to vue-i18n as
  // options instead of values, resolving {0} to an empty string.
  test('Catalog - open-ended temporal extent keeps its start date in non-English languages', async ({ page, worker }) => {
    const { catalog, collection } = createStaticCatalog();
    await catalog.createServer(worker);

    await page.goto(`${collection.getBrowserPath()}?.language=de`);
    await waitForBrowserReady(page);

    // Default collection fixture has an open-ended interval, e.g. ["2020-01-01T00:00:00Z", null].
    const year = collection.getMetadata().extent.temporal.interval[0][0].slice(0, 4);
    const temporalValue = page.locator('.facts > div', { hasText: 'Zeitliche Ausdehnung' }).locator('dd');
    // The start date must be present alongside the German "until present" marker,
    // not just "bis jetzt" on its own.
    await expect(temporalValue).toContainText(year);
    await expect(temporalValue).toContainText('bis jetzt');
  });

  test('API - should load and display collection metadata', async ({ page, worker }) => {
    const { api, collection } = createAPI();
    
    await api.createServer(worker);
    
    await page.goto(api.root.getBrowserPath());
    await waitForBrowserReady(page);
    
    const title = collection.getMetadata().title;
    const description = collection.getMetadata().description;

    await page.getByRole('link', { name: new RegExp(title, 'i') }).click();
    await waitForBrowserReady(page);
    
    // Collection metadata should be displayed
    await expect(page.getByRole('heading', { name: new RegExp(title, 'i') })).toBeVisible();
    await expect(page.getByText(new RegExp(description, 'i'))).toBeVisible();
    
    // Keywords from the collection should be visible
    await Promise.all(collection.getMetadata().keywords.map((kw) => {
      const badge = page.locator('.keywords .keyword', { hasText: new RegExp(kw, 'i') });
      return expect(badge.first()).toBeVisible();
    }));
    
    // License should be visible
    await expect(page.getByRole('link', { name: new RegExp(collection.getMetadata().license, 'i') })).toBeVisible();
    
    // Temporal extent should be visible with start date (in span tag, not item datetime tags)
    const start = collection.getMetadata().extent.temporal.interval[0][0].split('T')[0];
    await expect(page.locator('span', { hasText: new RegExp(start) }).first()).toBeVisible();  
    
    // Collections render the map (MapLibre) on the stage beside the panel.
    const stage = page.locator('.split-layout > .stage');
    await expect(stage.locator('.map')).toBeVisible();
    const zoomIn = stage.locator('.maplibregl-ctrl-zoom-in');
    const zoomOut = stage.locator('.maplibregl-ctrl-zoom-out');
    const expand = stage.locator('button[title="Expand map"]');
    await expect(zoomIn).toBeEnabled();
    await expect(zoomOut).toHaveCount(1);
    await expect(expand).toBeEnabled();

    // The facts, the providers and the asset definitions render. Providers and
    // the other metadata are under "More details". The collection has items,
    // so the asset definitions of its items are in the Items tab.
    await expect(page.locator('.facts')).toBeVisible();
    await page.getByText('More details').click();
    await expect(page.locator('.details .providers')).toBeVisible();
    await expect(page.locator('.details .metadata').first()).toBeVisible();
    await openPanelTab(page, 'Items');
    await expect(page.locator('#panel-items .assets').first()).toBeVisible();
  });
});

test.describe('Collection - toolBar', () => {
  function createStaticCatalog() {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    const collection = catalog.addCollection({ url: 'https://stac.example/collection.json' });
    return { catalog, collection };
  }
  
  test('should have a working source view button, show STAC Version', async ({ page, worker }) => {
    const { catalog, collection } = createStaticCatalog();
    await catalog.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    
    const sourcePanel = await openSourcePanel(page);
    
    // Confirm the source panel shows the STAC version label and value
    await expect(sourcePanel.getByText(/STAC Version/i)).toBeVisible();
    await expect(sourcePanel.getByText(/1\.1\.0/)).toBeVisible();
  });
  
  test('source view closes on outside click', async ({ page, worker }) => {
    const { catalog, collection } = createStaticCatalog();
    await catalog.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    
    const sourcePanel = await openSourcePanel(page);
    
    await expect(sourcePanel.getByText(/STAC Version/i)).toBeVisible();
    // Click outside the dialog to close it
    await page.mouse.click(5, 400);
    await expect(sourcePanel).not.toBeVisible();
  });
  
  test('share button is visible', async ({ page, worker }) => {
    const { catalog, collection } = createStaticCatalog();
    await catalog.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    
    const shareButton = page.locator('#popover-share-btn');
    await expect(shareButton).toBeVisible();
  });
  
  test('share button copies collection\'s URL to clipboard', async ({ page, worker, context }) => {
    const { catalog, collection } = createStaticCatalog();
    await context.grantPermissions(['clipboard-write', 'clipboard-read']);
    await catalog.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    
    const shareButton = page.locator('#popover-share-btn');
    await expect(shareButton).toBeVisible();
    await shareButton.click();
    
    // The share popover contains a copy button; click it to copy the current page URL
    const copyButton = page.locator('#popover-share').getByRole('button', { name: /copy/i });
    await expect(copyButton).toBeVisible();
    await clearClipboard(page);
    await copyButton.click();
    
    // The URL copied to clipboard should match the collection's URL.
    // Poll because the clipboard write completes asynchronously after the click.
    await expect.poll(() => readClipboard(page)).toBe(page.url());
  });
  
  test('the breadcrumb leads back to the catalog', async ({ page, worker }) => {
    const { catalog, collection } = createStaticCatalog();
    await catalog.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
    const upLink = crumbs.getByRole('link', { name: /example catalog/i });
    await expect(upLink).toBeVisible();
    await upLink.click();
    
    // Should navigate back to the catalog page
    await expect(page.getByRole('heading', { name: /example catalog/i })).toBeVisible();
  });
});

test.describe('Collection - Items', () => {
  function createStaticCatalog() {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    const collection = catalog.addCollection({ url: 'https://stac.example/collection.json' });
    return { catalog, collection };
  }

  function createAPI() {
    const api = API.minimalApi();
    const collection = api.addCollection('collection')
      .setMetadata({ title: "Example EO Collection", description: "An example STAC Collection with EO extension." });
    api.addManyItems(collection, 3);
    return { api, collection };
  }
  
  // Catalog tests
  test('Catalog - renders a single child item as a link', async ({ page, worker }) => {
    const { catalog, collection } = createStaticCatalog();
    const item = collection.addItem({ url: 'https://stac.example/item.json' }).setMetadata({ title: 'Example Item' });
    
    await catalog.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    await openPanelTab(page, 'Items');
    
    // The child item should be rendered as a link with the item ID
    const itemLink = page.getByRole('link', { name: new RegExp(item.getMetadata().title, 'i')  });
    await expect(itemLink).toBeVisible();
  });
  
  test('Catalog - renders multiple child items', async ({ page, worker }) => {
    const { catalog, collection } = createStaticCatalog();
    const item1 = collection.addItem({ url: 'https://stac.example/item1.json' }).setMetadata({ title: 'Example Item 1' });
    const item2 = collection.addItem({ url: 'https://stac.example/item2.json' }).setMetadata({ title: 'Example Item 2' });
    
    await catalog.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    await openPanelTab(page, 'Items');
    
    // The Items tab lists the items in list view.
    await expect(page.locator('.items .card-list > *')).toHaveCount(2);
    
    await expect(page.getByRole('link', { name: new RegExp(item1.getMetadata().title, 'i') })).toBeVisible();
    await expect(page.getByRole('link', { name: new RegExp(item2.getMetadata().title, 'i') })).toBeVisible();
  });
  
  test('Catalog - a collection without item links has no Items tab', async ({ page, worker }) => {
    const { catalog, collection } = createStaticCatalog();
    await catalog.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Example Collection' })).toBeVisible();
    
    const tabs = page.locator('.panel-tabs').getByRole('tab');
    await expect(tabs).toHaveText(['Overview', 'Files']);
    await expect(page.locator('.items')).toHaveCount(0);
    
    // The asset definitions of its items are in the Files tab.
    await openPanelTab(page, 'Files');
    await expect(page.locator('#panel-files .assets').first()).toBeVisible();
  });
  
  test('Catalog - navigates into an item on click → URL matches item.getBrowserPath()', async ({ page, worker }) => {
    const { catalog, collection } = createStaticCatalog();
    const item = collection.addItem({ url: 'https://stac.example/item.json' }).setMetadata({ title: 'Example Item' });
    
    await catalog.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    await openPanelTab(page, 'Items');
    
    const itemLink = page.getByRole('link', { name: new RegExp(item.getMetadata().title, 'i') });
    await expect(itemLink).toBeVisible();
    await itemLink.click();
    
    // Should navigate to the item's getBrowserPath()
    await expect(page.getByRole('heading', { name: new RegExp(item.getMetadata().title, 'i') })).toBeVisible();
  });

  // API tests
  test('API - items are visible from collection listing page', async ({ page, worker }) => {
    const { api, collection } = createAPI();
    await api.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    await openPanelTab(page, 'Items');
    
    // items from "item" links should be visible
    const itemLinks = page.getByRole('link', { name: /example-item-/i });
    await expect(itemLinks.first()).toBeVisible();
  });

  test('API - items navigation from collection to item view', async ({ page, worker }) => {
    const { api, collection } = createAPI();
    await api.createServer(worker);
    
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);
    await openPanelTab(page, 'Items');
    
    // click the first item link to navigate to item view
    const itemLink = page.getByRole('link', { name: /example-item-0/i }).first();
    await expect(itemLink).toBeVisible();
    await itemLink.click();
    await waitForBrowserReady(page);
    
    // item heading should show the item id
    await expect(page.getByRole('heading', { name: /example-item-0/i })).toBeVisible();
  });
});

test.describe('STAC Collection item search', () => {
  function createAPIWithSearch() {
    const api = API.minimalApi(
      { url: "https://stac.example/api/" },
      {
        defaultLimit: 5,
        prevLinkEnabled: true,
        firstLinkEnabled: true,
        lastLinkEnabled: true
      }
    );
    const collection = api.addCollection('collection1')
      .setMetadata({ title: 'Test Collection' });
    api.addManyItems(collection, 10);
    api.addCollectionsExtension()
      .addItemsExtension()
      .addSearchExtension();
    return { api, collection };
  }
    
  test('Collection view should show item search options', async ({ page, worker }) => {
    const { api, collection } = createAPIWithSearch();
    await api.createServer(worker);
    await page.goto(collection.getBrowserPath());
    await expect(page.getByRole('heading', { name: collection.getMetadata().title })).toBeVisible();
    await openPanelTab(page, 'Items');
      
    // show filter button should be visible and open the search form
    const showFilterButton = page.getByRole('button', { name: /show filters/i });
    await expect(showFilterButton).toBeVisible();
    await showFilterButton.click();
      
    await expect(await page.getByLabel(/items per page/i)).toBeVisible();
    await expect(await page.getByLabel(/spatial extent/i)).toBeVisible();
    await expect(await page.getByPlaceholder(/select date range/i)).toBeVisible();
  });
    
  test('changing limit should result in the according number of items rendered', async ({ page, worker }) => {
    const { api, collection } = createAPIWithSearch();
    await api.createServer(worker);
    await page.goto(collection.getBrowserPath());
    await openPanelTab(page, 'Items');
      
    // open filters and set limit to 5
    const showFilterButton = page.getByRole('button', { name: /show filters/i });
    await showFilterButton.click();
    const limitInput = page.getByLabel(/items per page/i);
    await limitInput.fill('5');
      
    // submit search and verify 5 items are rendered
    const submitButton = page.getByRole('button', { name: /submit/i });
    await submitButton.click();
    const itemCards = page.locator('.item-card');
    await expect(itemCards).toHaveCount(5);
  });
    
  test('item search can be paginated with Next and Previous buttons', async ({ page, worker }) => {
    const { api, collection } = createAPIWithSearch();
    await api.createServer(worker);
    await page.goto(collection.getBrowserPath());
    await openPanelTab(page, 'Items');
      
    // open filters and submit search with default limit of 5
    const showFilterButton = page.getByRole('button', { name: /show filters/i });
    await showFilterButton.click();
    const submitButton = page.getByRole('button', { name: /submit/i });
    await submitButton.click();
      
    const itemCards = page.locator('.item-card');
    const nextButton = page.getByRole('button', { name: /next/i }).first();
    const prevButton = page.getByRole('button', { name: /previous/i }).first();
      
    // verify first page shows 5 items, Next enabled, Previous disabled
    await expect(itemCards).toHaveCount(5);
    await expect(nextButton).toBeEnabled();
    await expect(prevButton).toBeDisabled();
      
    // click Next and verify second page shows 5 items, Next disabled, Previous enabled
    await nextButton.click();
    await expect(itemCards).toHaveCount(5);
    await expect(nextButton).toBeDisabled();
    await expect(prevButton).toBeEnabled();
      
    // click Previous and verify first page is shown again with 5 items, Next enabled, Previous disabled
    await prevButton.click();
    await expect(itemCards).toHaveCount(5);
    await expect(nextButton).toBeEnabled();
    await expect(prevButton).toBeDisabled(); 
  });
    
  test('item search can be paginated with First and Last buttons', async ({ page, worker }) => {
    const { api, collection } = createAPIWithSearch();
    await api.createServer(worker);
    await page.goto(collection.getBrowserPath());
    await openPanelTab(page, 'Items');
      
    // open filters and submit search with default limit of 5
    const showFilterButton = page.getByRole('button', { name: /show filters/i });
    await showFilterButton.click();
    const submitButton = page.getByRole('button', { name: /submit/i });
    await submitButton.click();
      
    const itemCards = page.locator('.item-card');
    const firstButton = page.getByRole('button', { name: /first/i }).first();
    const lastButton = page.getByRole('button', { name: /last/i }).first();
    const nextButton = page.getByRole('button', { name: /next/i }).first();
    const prevButton = page.getByRole('button', { name: /previous/i }).first();
      
    // verify first page shows 5 items, First disabled, Last enabled
    await expect(itemCards).toHaveCount(5);
    await expect(firstButton).toBeDisabled();
    await expect(lastButton).toBeEnabled();
      
    // click Last to jump to the last page and verify it shows 5 items, Next disabled, First enabled
    await lastButton.click();
    await expect(itemCards).toHaveCount(5);
    await expect(nextButton).toBeDisabled();
    await expect(firstButton).toBeEnabled();
      
    // click First and verify first page is shown again
    await firstButton.click();
    await expect(itemCards).toHaveCount(5);
    await expect(prevButton).toBeDisabled();
  });
});
