/**
 * Side rail tests for the catalog page.
 *
 * A catalog page shows the description and the child catalogs in the main
 * column. The links and the metadata are in a rail that the user can collapse.
 */
import { test, expect } from './fixtures.js';
import { waitForBrowserReady } from './helpers.js';
import StaticCatalog from '../fixtures/instances/static.js';

const DESKTOP = { width: 1334, height: 768 };
const PHONE = { width: 390, height: 844 };
const WIDE = { width: 3440, height: 1400 };

function createCatalog() {
  const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
  catalog.setMetadata({ updated: '2026-01-01T00:00:00Z' });
  catalog.root.addLink({ rel: 'vcs', type: 'text/html', href: 'https://example.com/repo', title: 'Source repository' });
  catalog.root.addLink({ rel: 'related', type: 'text/html', href: 'https://example.com/other', title: 'A related catalog' });
  catalog.addCatalog({ url: 'https://stac.example/child-a/catalog.json' });
  catalog.addCatalog({ url: 'https://stac.example/child-b/catalog.json' });
  return catalog;
}

async function open(page, worker, catalog, viewport) {
  await page.setViewportSize(viewport);
  await catalog.createServer(worker);
  await page.goto(catalog.root.getBrowserPath());
  await waitForBrowserReady(page);
  await expect(page.locator('.catalogs-container .catalog-card').first()).toBeVisible();
}

// The rail loads its content after the page. Wait for it before a measurement.
async function railReady(page) {
  await expect(page.locator('.catalog-rail').getByRole('link', { name: 'Source repository' })).toBeVisible();
  await expect(page.locator('.catalog-rail .metadata')).toBeVisible();
}

const box = async locator => {
  const b = await locator.boundingBox();
  expect(b).not.toBeNull();
  return b;
};

test.describe('Catalog - side rail', () => {
  test('desktop shows the links and the metadata next to the child catalogs', async ({ page, worker }) => {
    await open(page, worker, createCatalog(), DESKTOP);
    await railReady(page);

    const rail = page.locator('.catalog-rail');
    await expect(rail.getByRole('link', { name: 'STAC Specification' })).toBeVisible();
    await expect(rail.getByRole('link', { name: 'Source repository' })).toBeVisible();
    await expect(rail.getByRole('heading', { name: 'Related resource' })).toBeVisible();
    // The relation type is in the text of the list item, not only in the icon.
    await expect(rail.getByRole('listitem').filter({ hasText: 'STAC Specification' })).toContainText(/About[^:]*:/);
    await expect(rail.getByText('Updated')).toBeVisible();

    const railBox = await box(rail);
    const cardsBox = await box(page.locator('.catalogs-container'));
    const introBox = await box(page.locator('.cc > .row > .meta > .intro'));
    // The rail is to the right of the main column and starts at its top.
    expect(railBox.x).toBeGreaterThanOrEqual(cardsBox.x + cardsBox.width - 1);
    expect(Math.abs(railBox.y - introBox.y)).toBeLessThan(4);
    // The child catalogs are on the first screen.
    expect(cardsBox.y).toBeLessThan(DESKTOP.height / 2);
  });

  test('a rail that is taller than the main column adds no space above the child catalogs', async ({ page, worker }) => {
    const catalog = createCatalog();
    for (let i = 0; i < 25; i++) {
      catalog.root.addLink({ rel: 'related', type: 'text/html', href: `https://example.com/related-${i}`, title: `Related catalog ${i}` });
    }
    await open(page, worker, catalog, DESKTOP);
    await railReady(page);

    const metaBox = await box(page.locator('.cc > .row > .meta'));
    const cardsBox = await box(page.locator('.catalogs-container'));
    const railBox = await box(page.locator('.catalog-rail'));
    expect(railBox.height).toBeGreaterThan(metaBox.height + cardsBox.height);
    expect(cardsBox.y - (metaBox.y + metaBox.height)).toBeLessThan(4);
  });

  test('the toggle collapses the rail and the browser keeps the choice', async ({ page, worker }) => {
    await open(page, worker, createCatalog(), DESKTOP);

    const rail = page.locator('.catalog-rail');
    const toggle = rail.getByRole('button', { name: 'Links and details' });
    const link = rail.getByRole('link', { name: 'Source repository' });
    const cards = page.locator('.catalogs-container');

    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const widthBefore = (await box(cards)).width;

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(link).toBeHidden();
    await expect(rail.getByText('Updated')).toBeHidden();
    expect((await box(cards)).width).toBeGreaterThan(widthBefore + 200);

    await page.reload();
    await waitForBrowserReady(page);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(link).toBeHidden();

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(link).toBeVisible();
  });

  test('phone shows the links above the child catalogs and the metadata below them', async ({ page, worker }) => {
    await open(page, worker, createCatalog(), PHONE);
    await railReady(page);

    const rail = page.locator('.catalog-rail');
    const toggle = rail.getByRole('button', { name: 'Links and details' });
    const introBox = await box(page.locator('.cc > .row > .meta > .intro'));
    const toggleBox = await box(toggle);
    const linkBox = await box(rail.getByRole('link', { name: 'Source repository' }));
    const cardsBox = await box(page.locator('.catalogs-container'));
    const metadataBox = await box(rail.locator('.metadata'));

    expect(toggleBox.y).toBeGreaterThanOrEqual(introBox.y + introBox.height - 1);
    expect(linkBox.y).toBeGreaterThan(toggleBox.y);
    expect(cardsBox.y).toBeGreaterThan(linkBox.y);
    expect(metadataBox.y).toBeGreaterThanOrEqual(cardsBox.y + cardsBox.height - 1);

    // No part of the page is wider than the screen.
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth).toBeLessThanOrEqual(PHONE.width);

    await toggle.click();
    await expect(rail.getByRole('link', { name: 'Source repository' })).toBeHidden();
    await expect(rail.locator('.metadata')).toBeHidden();
    const collapsedCardsBox = await box(page.locator('.catalogs-container'));
    expect(collapsedCardsBox.y).toBeLessThan(cardsBox.y);
  });

  test('a very wide screen keeps the rail narrow and the description readable', async ({ page, worker }) => {
    const catalog = createCatalog();
    catalog.setMetadata({ description: 'A long description of the catalog. '.repeat(40) });
    await open(page, worker, catalog, WIDE);
    await railReady(page);

    const railBox = await box(page.locator('.catalog-rail'));
    const cardsBox = await box(page.locator('.catalogs-container'));
    const descriptionBox = await box(page.locator('.cc > .row > .meta > .intro .styled-description'));
    expect(railBox.width).toBeLessThan(450);
    expect(cardsBox.width).toBeGreaterThan(railBox.width * 3);
    expect(descriptionBox.width).toBeLessThan(1300);
  });

  test('the keyboard reaches the toggle and the links before the child catalogs', async ({ page, worker }) => {
    await open(page, worker, createCatalog(), PHONE);
    await railReady(page);

    // DOCUMENT_POSITION_FOLLOWING: the second node is after the first node in the document.
    const cardIsAfter = selector => page.evaluate(sel => {
      const first = document.querySelector(sel);
      const card = document.querySelector('.catalogs-container .catalog-card a');
      return Boolean(first.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING);
    }, selector);
    expect(await cardIsAfter('.catalog-rail .rail-toggle')).toBe(true);
    expect(await cardIsAfter('.catalog-rail .resource-links a')).toBe(true);
  });

  test('a width between the tablet and the desktop layout is one column', async ({ page, worker }) => {
    const catalog = createCatalog();
    catalog.addItem({ url: 'https://stac.example/item.json' });
    await open(page, worker, catalog, { width: 1050, height: 800 });
    await railReady(page);

    const cardsBox = await box(page.locator('.catalogs-container'));
    const itemsBox = await box(page.locator('.items-container'));
    expect(cardsBox.width).toBeGreaterThan(1000);
    expect(itemsBox.width).toBeGreaterThan(1000);
    expect(Math.abs(cardsBox.x - itemsBox.x)).toBeLessThan(2);
  });

  test('a long link title with no spaces wraps in the rail', async ({ page, worker }) => {
    const catalog = createCatalog();
    const longTitle = 'https://example.com/' + 'a-very-long-path-segment/'.repeat(12) + 'file.json';
    catalog.root.addLink({ rel: 'describedby', type: 'application/json', href: 'https://example.com/long', title: longTitle });
    await open(page, worker, catalog, DESKTOP);
    await railReady(page);

    await expect(page.locator('.catalog-rail').getByRole('link', { name: longTitle })).toBeVisible();
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth).toBeLessThanOrEqual(DESKTOP.width);
  });

  test('phone puts the toggle above the metadata when the catalog has no links', async ({ page, worker }) => {
    const catalog = createCatalog();
    catalog.root.removeLink('about').removeLink('vcs').removeLink('related');
    await open(page, worker, catalog, PHONE);

    const rail = page.locator('.catalog-rail');
    await expect(rail.locator('.metadata')).toBeVisible();
    const toggleBox = await box(rail.getByRole('button', { name: 'Links and details' }));
    const cardsBox = await box(page.locator('.catalogs-container'));
    const metadataBox = await box(rail.locator('.metadata'));
    expect(toggleBox.y).toBeGreaterThanOrEqual(cardsBox.y + cardsBox.height - 1);
    expect(metadataBox.y).toBeGreaterThan(toggleBox.y);
    // Only spacing is between the toggle and the metadata, not a section.
    expect(metadataBox.y - (toggleBox.y + toggleBox.height)).toBeLessThan(80);
  });

  test('the collapsed tab stays inside the rail on a catalog with no child catalogs', async ({ page, worker }) => {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    catalog.setMetadata({ updated: '2026-01-01T00:00:00Z' });
    await page.setViewportSize(DESKTOP);
    await catalog.createServer(worker);
    await page.goto(catalog.root.getBrowserPath());
    await waitForBrowserReady(page);

    const rail = page.locator('.catalog-rail');
    const toggle = rail.getByRole('button', { name: 'Links and details' });
    await expect(rail.locator('.metadata')).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    const railBox = await box(rail);
    const toggleBox = await box(toggle);
    expect(toggleBox.y + toggleBox.height).toBeLessThanOrEqual(railBox.y + railBox.height + 1);
  });

  test('a catalog with no links and no metadata has no rail', async ({ page, worker }) => {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    catalog.root.removeLink('about');
    catalog.addCatalog({ url: 'https://stac.example/child-a/catalog.json' });
    await open(page, worker, catalog, DESKTOP);
    // The rail sections load after the page. Wait for the load to end, or the check passes too early.
    await page.waitForLoadState('networkidle');

    await expect(page.locator('.catalog-rail')).toHaveCount(1);
    await expect(page.locator('.catalog-rail > section')).toHaveCount(0);
    await expect(page.locator('.catalog-rail .rail-toggle')).toBeHidden();
    const cardsBox = await box(page.locator('.catalogs-container'));
    expect(cardsBox.width).toBeGreaterThan(DESKTOP.width - 40);
  });

  test('a collection page has no rail', async ({ page, worker }) => {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    const collection = catalog.addCollection({ url: 'https://stac.example/collection/collection.json' });
    collection.setMetadata({ updated: '2026-01-01T00:00:00Z' });
    collection.addLink({ rel: 'vcs', type: 'text/html', href: 'https://example.com/repo', title: 'Source repository' });
    await catalog.createServer(worker);
    await page.setViewportSize(DESKTOP);
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);

    await expect(page.locator('.cc.collection')).toBeVisible();
    const meta = page.locator('.cc > .row > .meta');
    await expect(meta.locator('.links').getByRole('link', { name: 'Source repository' })).toBeVisible();
    await expect(meta.locator('.metadata').getByText('Updated')).toBeVisible();
    await expect(meta.getByRole('heading', { name: 'Description' })).toBeVisible();
    await expect(page.locator('.catalog-rail')).toHaveCount(0);
  });
});
