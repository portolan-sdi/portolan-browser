/**
 * Layout tests on a phone screen.
 *
 * Below 900px the panel stacks above the stage at the full width, the stage
 * is 78% of the viewport height and the bar hides the Jump field.
 */
import { test, expect } from './fixtures.js';
import { openMoreMenu, openPanelTab, waitForBrowserReady } from './helpers.js';
import StaticCatalog from '../fixtures/instances/static.js';

const PHONE = { width: 390, height: 844 };

test.use({ viewport: PHONE });

function createCatalog() {
  const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
  const collection = catalog.addCollection({ url: 'https://stac.example/collection.json' });
  collection.addItem({ url: 'https://stac.example/item.json' });
  catalog.addCollection({ url: 'https://stac.example/second/collection.json' })
    .setMetadata({ id: 'second', title: 'Second Collection' });
  return { catalog, collection };
}

const box = async locator => {
  const b = await locator.boundingBox();
  expect(b).not.toBeNull();
  return b;
};

test.describe('Layout - phone', () => {
  test('the collection page stacks the panel above the stage', async ({ page, worker }) => {
    const { catalog, collection } = createCatalog();
    await catalog.createServer(worker);
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);

    const panel = page.locator('.split-layout > .panel');
    const stage = page.locator('.split-layout > .stage');
    await expect(panel.getByRole('heading', { level: 1 })).toHaveText('Example Collection');
    await expect(stage.locator('.map')).toBeVisible();

    const panelBox = await box(panel);
    const stageBox = await box(stage);
    // The panel and the stage use the full width, one above the other.
    expect(panelBox.width).toBeGreaterThan(PHONE.width - 2);
    expect(stageBox.width).toBeGreaterThan(PHONE.width - 2);
    expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(stageBox.y + 1);
    // The stage is 78vh high.
    expect(Math.abs(stageBox.height - PHONE.height * 0.78)).toBeLessThan(2);

    // The page scrolls: no box is wider than the screen.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test('the catalog page stacks the panel above the tiles', async ({ page, worker }) => {
    const { catalog } = createCatalog();
    await catalog.createServer(worker);
    await page.goto(catalog.root.getBrowserPath());
    await waitForBrowserReady(page);

    const panel = page.locator('.split-layout > .panel');
    const stage = page.locator('.split-layout > .stage');
    await expect(stage.locator('.child-tile')).toHaveCount(2);
    const panelBox = await box(panel);
    const stageBox = await box(stage);
    expect(panelBox.width).toBeGreaterThan(PHONE.width - 2);
    expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(stageBox.y + 1);
    // Stacked, the tiles grow the page and do not scroll inside a box.
    const tilesBox = await box(stage.locator('.tile-grid'));
    expect(stageBox.height).toBeGreaterThanOrEqual(tilesBox.height);
  });

  test('the panel tabs switch the panel content', async ({ page, worker }) => {
    const { catalog, collection } = createCatalog();
    await catalog.createServer(worker);
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);

    const tabs = page.locator('.panel-tabs');
    await expect(tabs).toBeVisible();
    const tabsBox = await box(tabs);
    expect(tabsBox.x).toBeGreaterThanOrEqual(0);
    expect(tabsBox.x + tabsBox.width).toBeLessThanOrEqual(PHONE.width);

    await openPanelTab(page, 'Items');
    await expect(page.locator('#panel-items')).toBeVisible();
    await expect(page.locator('#panel-overview')).toBeHidden();
    await expect(page.locator('#panel-items .items .card-list > *')).toHaveCount(1);

    await openPanelTab(page, 'Overview');
    await expect(page.locator('#panel-overview')).toBeVisible();
    await expect(page.locator('#panel-items')).toBeHidden();
  });

  test('the bar fits the screen and hides the Jump field', async ({ page, worker }) => {
    const { catalog, collection } = createCatalog();
    await catalog.createServer(worker);
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);

    const bar = page.locator('header.app-bar');
    const barBox = await box(bar);
    expect(barBox.width).toBeLessThanOrEqual(PHONE.width);
    expect(await bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);

    await expect(bar.getByRole('combobox', { name: 'Jump to a collection or catalog' })).toBeHidden();

    // The breadcrumb and the buttons are visible and stay on the screen.
    const controls = [
      bar.getByRole('navigation', { name: 'Breadcrumb' }),
      bar.locator('nav.share').getByRole('button', { name: /favorite/i }),
      bar.locator('#popover-share-btn'),
      bar.getByRole('button', { name: 'More', exact: true })
    ];
    await Promise.all(controls.map(control => expect(control).toBeVisible()));
    const boxes = await Promise.all(controls.map(control => control.boundingBox()));
    for (const b of boxes) {
      expect(b).not.toBeNull();
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(PHONE.width);
      expect(b.y + b.height).toBeLessThanOrEqual(barBox.y + barBox.height + 1);
    }
  });

  test('the More menu opens inside the screen', async ({ page, worker }) => {
    const { catalog, collection } = createCatalog();
    await catalog.createServer(worker);
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);

    const menu = await openMoreMenu(page);
    await expect(menu.getByRole('menuitem', { name: 'Browse' })).toBeVisible();
    const menuBox = await box(menu);
    expect(menuBox.x).toBeGreaterThanOrEqual(0);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(PHONE.width);

    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  });
});
