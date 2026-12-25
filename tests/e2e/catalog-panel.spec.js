/**
 * Panel tests for the catalog page.
 *
 * A catalog page has a panel on the left and a stage on the right. The panel
 * shows the logo, the title, the by-line, the Favorite button and the resource
 * links. Providers, metadata and links are under "More details". The stage
 * shows one tile per child.
 */
import { test, expect } from './fixtures.js';
import { mockImage, openPanelTab, waitForBrowserReady } from './helpers.js';
import StaticCatalog from '../fixtures/instances/static.js';

const LOGO_URL = 'https://stac.example/logo.png';

// The children are added out of title order. The tiles sort by title, so the
// first tile is "Alpha Rivers".
const CHILDREN = [
  { slug: 'charlie', title: 'Charlie Roads', description: 'Road centre lines. Updated weekly.', count: 1200 },
  { slug: 'alpha', title: 'Alpha Rivers', description: 'River networks of the region. From the survey.', count: 98765 },
  { slug: 'bravo', title: 'Bravo Parcels', description: 'Land parcels.', count: 42 }
];

function createCatalog() {
  const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
  catalog.setMetadata({ updated: '2026-01-01T00:00:00Z' });
  catalog.root.addProviders([
    { name: 'Example Survey', roles: ['producer', 'licensor'], url: 'https://example.com/survey' },
    { name: 'Example Host', roles: ['host'] }
  ]);
  catalog.root.addLink({ rel: 'icon', type: 'image/png', href: LOGO_URL, title: 'Example Survey logo' });
  catalog.root.addLink({ rel: 'describedby', type: 'text/markdown', href: 'https://stac.example/README.md', title: 'Readme' });
  catalog.root.addLink({ rel: 'agents', type: 'text/markdown', href: 'https://stac.example/AGENTS.md', title: 'Agents' });
  catalog.root.addLink({ rel: 'vcs', type: 'text/html', href: 'https://example.com/repo', title: 'Source repository' });
  catalog.root.addLink({ rel: 'issues', type: 'text/html', href: 'https://example.com/repo/issues', title: 'Issue tracker' });
  catalog.root.addLink({ rel: 'related', type: 'text/html', href: 'https://example.com/other', title: 'A related catalog' });
  const collections = CHILDREN.map(child => catalog
    .addCollection({ url: `https://stac.example/${child.slug}/collection.json` })
    .setMetadata({ id: child.slug, title: child.title, description: child.description, 'table:row_count': child.count }));
  return { catalog, collections };
}

const panel = page => page.locator('.split-layout > .panel');
const stage = page => page.locator('.split-layout > .stage');
const tiles = page => stage(page).locator('.catalogs.catalog-tiles .tile-grid > .child-tile');
const tile = (page, title) => tiles(page).filter({ hasText: title });
const tilesTitle = page => stage(page).locator('.catalog-tiles .rows-head .title');

async function open(page, worker, catalog) {
  await catalog.createServer(worker);
  await mockImage(worker, LOGO_URL);
  await page.goto(catalog.root.getBrowserPath());
  await waitForBrowserReady(page);
  await expect(tiles(page)).toHaveCount(CHILDREN.length);
}


test.describe('Catalog - panel', () => {
  test('shows the logo, the title and the by-line', async ({ page, worker }) => {
    const { catalog } = createCatalog();
    await open(page, worker, catalog);

    const head = panel(page).locator('.head');
    const logo = head.locator('.logo-tile img');
    await expect(logo).toBeVisible();
    await expect(logo).toHaveAttribute('src', LOGO_URL);
    await expect(head.getByRole('heading', { level: 1 })).toHaveText('Example Catalog');
    await expect(head.locator('.by-line')).toHaveText('Example Survey, hosted on Example Host, updated Jan 1, 2026');
  });

  test('a catalog without providers has a by-line with the date only', async ({ page, worker }) => {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    catalog.setMetadata({ updated: '2026-01-01T00:00:00Z' });
    catalog.addCollection({ url: 'https://stac.example/a/collection.json' });
    await catalog.createServer(worker);
    await page.goto(catalog.root.getBrowserPath());
    await waitForBrowserReady(page);

    const head = panel(page).locator('.head');
    await expect(head.getByRole('heading', { level: 1 })).toHaveText('Example Catalog');
    await expect(head.locator('.by-line')).toHaveText('Updated Jan 1, 2026');
    await expect(head.locator('.logo-tile')).toHaveCount(0);
  });

  test('shows the resource links in a fixed order', async ({ page, worker }) => {
    const { catalog } = createCatalog();
    await open(page, worker, catalog);

    const links = panel(page).locator('.resource-links a');
    await expect(links).toHaveText(['README', 'Agent guide', 'Repository', 'Issues']);
    await expect(links.nth(0)).toHaveAttribute('href', 'https://stac.example/README.md');
    await expect(links.nth(1)).toHaveAttribute('href', 'https://stac.example/AGENTS.md');
    await expect(links.nth(2)).toHaveAttribute('href', 'https://example.com/repo');
    await expect(links.nth(3)).toHaveAttribute('href', 'https://example.com/repo/issues');
    expect(await links.evaluateAll(els => els.map(el => el.target))).toEqual(['_blank', '_blank', '_blank', '_blank']);
  });

  test('a catalog with no resource links shows none', async ({ page, worker }) => {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    catalog.root.removeLink('about');
    catalog.addCollection({ url: 'https://stac.example/a/collection.json' });
    await catalog.createServer(worker);
    await page.goto(catalog.root.getBrowserPath());
    await waitForBrowserReady(page);

    await expect(panel(page).getByRole('heading', { level: 1 })).toBeVisible();
    await expect(panel(page).locator('.resource-links')).toHaveCount(0);
  });

  test('shows one tile per child, sorted by title, with its count', async ({ page, worker }) => {
    const { catalog } = createCatalog();
    await open(page, worker, catalog);

    await expect(tilesTitle(page)).toHaveText('3 collections');
    await expect(tiles(page).locator('.tile-title')).toHaveText(['Alpha Rivers', 'Bravo Parcels', 'Charlie Roads']);

    // The tile shows the first sentence of the description and the row count.
    const alpha = tile(page, 'Alpha Rivers');
    await expect(alpha.locator('.tile-summary')).toHaveText('River networks of the region.');
    await expect(alpha.locator('.tile-count')).toHaveText('98,765 features');
    await expect(tile(page, 'Bravo Parcels').locator('.tile-count')).toHaveText('42 features');
    await expect(tile(page, 'Charlie Roads').locator('.tile-count')).toHaveText('1,200 features');
  });

  test('the tiles grow as the children get fewer', async ({ page, worker }) => {
    const { catalog } = createCatalog();
    await open(page, worker, catalog);
    await expect(stage(page).locator('.tile-grid')).toHaveClass(/density-few/);
  });

  test('one child gets one wide tile with the whole description', async ({ page, worker }) => {
    const single = new StaticCatalog({ url: 'https://stac.example/single/catalog.json' });
    single.addCollection({ url: 'https://stac.example/a/collection.json' })
      .setMetadata({ title: 'Only child', description: 'The one child. It has a second sentence.' });
    await single.createServer(worker);
    await page.goto(single.root.getBrowserPath());
    await waitForBrowserReady(page);
    await expect(stage(page).locator('.tile-grid')).toHaveClass(/density-one/);
    // One tile shows the whole description.
    await expect(tiles(page).locator('.tile-summary')).toHaveText('The one child. It has a second sentence.');
  });

  test('a click on a tile opens the child', async ({ page, worker }) => {
    const { catalog, collections } = createCatalog();
    await open(page, worker, catalog);

    await tile(page, 'Bravo Parcels').getByRole('link', { name: 'Bravo Parcels' }).click();
    await waitForBrowserReady(page);
    await expect(page).toHaveURL(new RegExp(`${collections[2].getBrowserPath()}$`));
    await expect(panel(page).getByRole('heading', { level: 1 })).toHaveText('Bravo Parcels');
  });

  test('the filter narrows the tiles and the count', async ({ page, worker }) => {
    const { catalog } = createCatalog();
    await open(page, worker, catalog);

    const filter = stage(page).locator('.row-filter input');
    await expect(filter).toHaveAttribute('placeholder', 'Filter');
    await filter.fill('parcel');
    await expect(tiles(page)).toHaveCount(1);
    await expect(tiles(page).locator('.tile-title')).toHaveText(['Bravo Parcels']);
    await expect(tilesTitle(page)).toHaveText('1/3 collections');

    await filter.fill('');
    await expect(tiles(page)).toHaveCount(CHILDREN.length);
    await expect(tilesTitle(page)).toHaveText('3 collections');
  });

  test('a catalog with one child has no filter', async ({ page, worker }) => {
    const catalog = new StaticCatalog({ url: 'https://stac.example/catalog.json' });
    catalog.addCollection({ url: 'https://stac.example/a/collection.json' });
    await catalog.createServer(worker);
    await page.goto(catalog.root.getBrowserPath());
    await waitForBrowserReady(page);

    await expect(tiles(page)).toHaveCount(1);
    await expect(tilesTitle(page)).toHaveText('1 collection');
    await expect(stage(page).locator('.row-filter')).toHaveCount(0);
  });

  test('the Favorite button adds the catalog to the favorites', async ({ page, worker }) => {
    const { catalog } = createCatalog();
    await open(page, worker, catalog);

    const favorite = panel(page).locator('.panel-actions .favorite-toggle');
    await expect(favorite).toHaveText('Favorite');
    await expect(favorite).toHaveAttribute('aria-pressed', 'false');
    await favorite.click();
    await expect(favorite).toHaveAttribute('aria-pressed', 'true');
    await expect(favorite).toHaveText('Favorited');
    // The star in the bar shows the same state.
    await expect(page.locator('header.app-bar nav.share').getByRole('button', { name: /favorite/i })).toBeVisible();
    await favorite.click();
    await expect(favorite).toHaveAttribute('aria-pressed', 'false');
  });

  test('"More details" holds the providers, the metadata and the links', async ({ page, worker }) => {
    const { catalog } = createCatalog();
    await open(page, worker, catalog);

    const details = panel(page).locator('details.details');
    await expect(details).not.toHaveAttribute('open');
    // The content renders only after the disclosure opens.
    await expect(details.locator('.providers')).toHaveCount(0);

    const summary = details.locator('summary');
    await expect(summary).toHaveText('More details');
    await summary.click();
    await expect(details).toHaveAttribute('open');

    const providers = details.locator('.providers');
    await expect(providers).toBeVisible();
    await expect(providers.getByText('Example Survey')).toBeVisible();
    await expect(providers.getByText('Example Host')).toBeVisible();
    await expect(details.locator('.metadata').first()).toBeVisible();
    await expect(details.getByText('Updated', { exact: true })).toBeVisible();
    await expect(details.getByRole('heading', { name: /additional resources/i })).toBeVisible();
    await expect(details.getByRole('link', { name: 'A related catalog' })).toBeVisible();

    await summary.click();
    await expect(details).not.toHaveAttribute('open');
  });

  test('the items tab in the URL falls back to the children when there are none', async ({ page, worker }) => {
    const { catalog } = createCatalog();
    await catalog.createServer(worker);
    await mockImage(worker, LOGO_URL);
    // A URL copied from a catalog that has items, opened on one that has none.
    await page.goto(`${catalog.root.getBrowserPath()}?.childTab=items`);
    await waitForBrowserReady(page);

    // The children are on screen, rather than an empty stage with no way out.
    // The pane is hidden with v-show, so this has to assert visibility: a
    // count passes on a display:none grid.
    await expect(tiles(page)).toHaveCount(CHILDREN.length);
    await expect(tiles(page).first()).toBeVisible();
    await expect(stage(page).locator('#catalog-children')).toBeVisible();
    // The catalog has no items side, so there is no switch to change tab with.
    await expect(stage(page).locator('.child-switch')).toHaveCount(0);
  });
});

test.describe('Catalog - keyboard', () => {
  test('Tab reaches the bar controls in order', async ({ page, worker }) => {
    const { catalog } = createCatalog();
    await open(page, worker, catalog);

    const bar = page.locator('header.app-bar');
    const crumb = bar.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Registry' });
    const jump = bar.getByRole('combobox', { name: 'Jump to a collection or catalog' });
    const favorite = bar.locator('nav.share').getByRole('button', { name: /favorite/i });
    const share = bar.locator('#popover-share-btn');
    const more = bar.getByRole('button', { name: 'More', exact: true });

    // Start from the top of the page and tab forward through the bar. Each
    // control gets the focus in turn: the breadcrumb, the Jump field, the
    // Favorite and Share buttons, and the More button.
    await page.locator('body').focus();
    const tabTo = async (target, presses = 0) => {
      expect(presses, 'Tab reaches the control within 10 presses').toBeLessThan(10);
      await page.keyboard.press('Tab');
      if (!(await target.evaluate(el => el === document.activeElement))) {
        await tabTo(target, presses + 1);
      }
    };
    await tabTo(crumb);
    await tabTo(jump);
    await tabTo(favorite);
    await tabTo(share);
    await tabTo(more);
    await expect(more).toBeFocused();

    // Enter on the focused More button opens the menu.
    await page.keyboard.press('Enter');
    await expect(page.locator('.more-menu-list')).toBeVisible();
  });

  test('the "/" key focuses the Jump field', async ({ page, worker }) => {
    const { catalog } = createCatalog();
    await open(page, worker, catalog);

    // Start from no focused field. A coordinate click would land on whatever
    // tile sits there and navigate away from the catalog page.
    const url = page.url();
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('/');
    await expect(page.getByRole('combobox', { name: 'Jump to a collection or catalog' })).toBeFocused();
    expect(page.url()).toBe(url);
  });

  test('arrow keys move the panel tabs', async ({ page, worker }) => {
    const { catalog, collections } = createCatalog();
    // A collection with a data file and items has Overview, Files and Items tabs.
    const collection = collections[1];
    collection.data.assets.data = { href: 'https://stac.example/alpha/data.tif', title: 'Data', type: 'image/tiff; application=geotiff', roles: ['data'] };
    collection.addItem({ url: 'https://stac.example/alpha/item.json' });
    await catalog.createServer(worker);
    await page.goto(collection.getBrowserPath());
    await waitForBrowserReady(page);

    const tabs = page.locator('.panel-tabs').getByRole('tab');
    await expect(tabs).toHaveText([/^Overview/, /^Files/, /^Items/]);
    const overview = tabs.nth(0);
    const second = tabs.nth(1);
    const third = tabs.nth(2);

    await openPanelTab(page, 'Overview');
    await overview.focus();
    await page.keyboard.press('ArrowRight');
    await expect(second).toBeFocused();
    await expect(second).toHaveAttribute('aria-selected', 'true');
    await expect(overview).toHaveAttribute('aria-selected', 'false');
    await expect(page.locator('#panel-overview')).toBeHidden();

    await page.keyboard.press('End');
    await expect(third).toBeFocused();
    await expect(third).toHaveAttribute('aria-selected', 'true');

    await page.keyboard.press('ArrowRight');
    await expect(overview).toBeFocused();
    await expect(overview).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#panel-overview')).toBeVisible();

    await page.keyboard.press('ArrowLeft');
    await expect(third).toBeFocused();

    await page.keyboard.press('Home');
    await expect(overview).toBeFocused();
    await expect(overview).toHaveAttribute('aria-selected', 'true');

    // Only the selected tab is in the tab order.
    await expect(overview).toHaveAttribute('tabindex', '0');
    await expect(second).toHaveAttribute('tabindex', '-1');
  });
});
