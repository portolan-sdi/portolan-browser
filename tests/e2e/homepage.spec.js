/**
* Homepage / catalog index tests.
*
* Verifies the STAC Browser landing page: catalog list rendering, search input,
* navigation to a catalog, and registry entry clicks.
*
* Fixtures: tests/fixtures/templates/registry.json (synthetic Portolan registry export)
*/
import { test, expect } from './fixtures.js';
import { HOME_PATH, mockStacResource } from './helpers.js';
import StaticCatalog from '../fixtures/instances/static.js';
import fs from 'fs';
const registry = JSON.parse(fs.readFileSync(
  new URL('../fixtures/templates/registry.json', import.meta.url), 'utf-8'
));
// The list drops catalogs the registry has removed, so it is shorter than the export.
const listedCatalogs = registry.links.filter(
  link => link.rel === 'child' && link['portolan_registry:status'] !== 'removed'
);
import CONFIG from '../../config.js';
// The start page heading is `index.title`, translated. Read the Spanish text
// from the locale, so a copy change does not break this test.
const spanishTitle = JSON.parse(fs.readFileSync(
  new URL('../../src/locales/es/texts.json', import.meta.url), 'utf-8'
)).index.title;

test.describe('STAC Browser Data Source Selection', () => {
  // ensure every test uses the mocked registry response
  test.beforeEach(async ({ worker }) => {
    // App loads the catalog list from CONFIG.registryUrl
    await mockStacResource(worker, CONFIG.registryUrl, registry);
  });

  const rows = page => page.locator('.stac-index .registry-row');
  const field = page => page.getByRole('searchbox', { name: /search catalogs, or paste/i });

  test('should load the data source selection successfully', async ({ page }) => {
    await page.goto(HOME_PATH);

    // The bar names the site on the registry page.
    await expect(page.locator('header [role="banner"]')).toBeVisible();
    await expect(page).toHaveTitle(/Portolan Browser/);
    await expect(page.getByRole('heading', { level: 1, name: 'Search the Portolan registry' })).toBeVisible();

    await expect(rows(page)).toHaveCount(listedCatalogs.length);
    const count = await rows(page).count();
    expect(count).toBeGreaterThan(10);
    // every entry links to its catalog with a name
    await Promise.all(Array.from({ length: count }, (_, i) =>
      expect(rows(page).nth(i).locator('a.catalog-name strong')).toHaveCount(1)
    ));

    // Only API entries carry the quiet "API" marker.
    const apiCatalogs = listedCatalogs.filter(
      link => link['portolan_registry:api_type'] === 'api'
    );
    expect(apiCatalogs.length).toBeGreaterThan(0);
    const markers = page.locator('.stac-index .registry-row .kind');
    await expect(markers).toHaveCount(apiCatalogs.length);
    await expect(markers.first()).toHaveText(/API/);
  });

  test('shows the by-line, the counts, the size and the registry date', async ({ page }) => {
    await page.goto(HOME_PATH);
    await expect(page.getByText(/From the Portolan registry, updated/)).toBeVisible();

    const alpha = rows(page).filter({ hasText: 'Alpha Earth Observation Catalog' });
    await expect(alpha.locator('.by')).toHaveText('Official catalog from Alpha Space Agency');
    await expect(alpha.locator('td').nth(1)).toHaveText('3');
    await expect(alpha.locator('td').nth(2)).toHaveText('1,000');
    await expect(alpha.locator('td').nth(3)).toHaveText('84.9 MB');

    const climate = rows(page).filter({ hasText: 'Climate Data Catalog' });
    await expect(climate.locator('.by')).toHaveText('Climate Office and 2 more, hosted on Portolan Mirrors');
    await expect(climate.locator('td').nth(3)).toHaveText('5.0 TB');

    const euro = rows(page).filter({ hasText: 'EuroSat Catalog' });
    await expect(euro.locator('.by')).toHaveText('EuroSat Consortium, hosted on Source Cooperative');
  });

  test('the column headers sort the table', async ({ page }) => {
    await page.goto(HOME_PATH);
    await expect(rows(page)).toHaveCount(listedCatalogs.length);
    const firstName = () => rows(page).first().locator('a.catalog-name strong');

    // Title ascending is the default.
    await expect(firstName()).toHaveText('Alpha Earth Observation Catalog');
    const catalogHeader = page.locator('th').filter({ hasText: 'Catalog' });
    await expect(catalogHeader).toHaveAttribute('aria-sort', 'ascending');

    // A number column sorts the largest first.
    const collections = page.locator('th').filter({ hasText: 'Collections' });
    await collections.getByRole('button').click();
    await expect(collections).toHaveAttribute('aria-sort', 'descending');
    await expect(firstName()).toHaveText('NDVI Time Series Catalog');
    await collections.getByRole('button').click();
    await expect(collections).toHaveAttribute('aria-sort', 'ascending');
    // Beta holds the fewest collections and is second by title, so this tells
    // an ascending count sort apart from a fall back to the title order.
    await expect(firstName()).toHaveText('Beta Geospatial API');
  });

  test('should render the language choice in the More menu with correct defaults', async ({ page }) => {
    await page.goto(HOME_PATH);

    await page.getByRole('button', { name: 'More' }).click();
    const language = page.getByRole('menuitem', { name: /language/i });
    await expect(language).toBeVisible();
    await expect(language).toContainText(/english/i);

    await language.click();
    const options = page.locator('.more-menu-list .lang-item');
    await expect(options).toHaveCount(CONFIG.supportedLocales.length);
    await expect(options.filter({ hasText: /english/i })).toBeVisible();
  });

  test('should render one field for search and catalog addresses', async ({ page }) => {
    await page.goto(HOME_PATH);
    const input = field(page);
    await expect(input).toBeVisible();
    await expect(input).toHaveAttribute('placeholder', /catalog\.json/);
  });

  test('should allow typing in the field', async ({ page }) => {
    await page.goto(HOME_PATH);
    const input = field(page);
    await input.fill('https://planetarycomputer.microsoft.com/api/stac/v1/');
    await expect(input).toHaveValue('https://planetarycomputer.microsoft.com/api/stac/v1/');
    await expect(page.getByText('Press Enter to load this address.')).toBeVisible();
  });

  test('should show an error message for an invalid URL on Enter', async ({ page }) => {
    await page.goto(HOME_PATH);
    const input = field(page);
    await input.fill('https://');
    await input.press('Enter');
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(input).toHaveAttribute('aria-invalid', 'true');
  });

  test('should navigate to catalog when a valid URL is entered', async ({ page, worker }) => {
    const catalogUrl = 'https://planetarycomputer.microsoft.com/api/stac/v1/';
    const mockCatalog = (new StaticCatalog({ url: catalogUrl }))
      .setMetadata({
        title: 'Microsoft Planetary Computer STAC API',
        description: 'Mock catalog for testing navigation.',
      });

    await mockCatalog.createServer(worker, { reset: false });

    await page.goto(HOME_PATH);
    const input = field(page);
    await input.fill(catalogUrl);
    await input.press('Enter');

    const catalogTitle = page.getByRole('heading', { level: 1, name: /microsoft planetary computer stac api/i });
    await expect(catalogTitle).toBeVisible();
    await expect(page).toHaveTitle(/microsoft planetary computer stac api/i);
  });

  test('clicking a registry entry navigates to the catalog', async ({ page, worker }) => {
    const expectedTitle = 'Example Catalog';
    const expectedUrl = 'https://stac.example/stac/catalog.json';
    const mockCatalog = new StaticCatalog({ url: expectedUrl })
      .setMetadata({
        title: expectedTitle,
        description: 'Mock catalog for the first registry entry.',
      });

    await mockCatalog.createServer(worker, { reset: false });

    await page.goto(HOME_PATH);
    await expect(rows(page)).toHaveCount(listedCatalogs.length);

    // The first entry (title ascending) is the Alpha catalog at expectedUrl.
    await rows(page).first().locator('a.catalog-name').click();

    const catalogTitle = page.getByRole('heading', { level: 1, name: new RegExp(expectedTitle, 'i') });
    await expect(catalogTitle).toBeVisible();
    await expect(page).toHaveTitle(new RegExp(expectedTitle, 'i'));
  });

  test('Enter on a search opens the first match', async ({ page, worker }) => {
    const mockCatalog = new StaticCatalog({ url: 'https://stac.example/japan-dem/catalog.json' })
      .setMetadata({ title: 'Japan DEM', description: 'Mock catalog.' });
    await mockCatalog.createServer(worker, { reset: false });

    await page.goto(HOME_PATH);
    await field(page).fill('japan dem');
    await expect(rows(page)).toHaveCount(1);
    await field(page).press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: 'Japan DEM' })).toBeVisible();
  });

  test('the field filters the catalog list', async ({ page }) => {
    await page.goto(HOME_PATH);
    await expect(rows(page)).toHaveCount(listedCatalogs.length);

    const search = field(page);
    await expect(search).toBeVisible();

    // Every word must match. "dem" alone matches two catalogs, "japan dem" one.
    await search.fill('dem');
    await expect(rows(page)).toHaveCount(2);
    await search.fill('japan dem');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText('Japan DEM Catalog');

    // The registry id and the URL are searchable, not only the title.
    await search.fill('kelp-forest-api');
    await expect(rows(page)).toHaveCount(1);
    await search.fill('euro-sat');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText('EuroSat Catalog');

    // A producer is searchable too.
    await search.fill('alpha space');
    await expect(rows(page)).toHaveCount(1);

    // A removed catalog stays hidden even when the query names it.
    await search.fill('retired');
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByText('No registered catalog matches "retired".')).toBeVisible();

    await search.fill('');
    await expect(rows(page)).toHaveCount(listedCatalogs.length);
  });

  test('typing a catalog URL does not filter the registry list', async ({ page }) => {
    await page.goto(HOME_PATH);
    await expect(rows(page)).toHaveCount(listedCatalogs.length);
    await field(page).fill('https://data.example/catalog.json');
    await expect(rows(page)).toHaveCount(listedCatalogs.length);
  });

  test('the Favorites segment lists favorite catalogs only', async ({ page }) => {
    // The storage format of BrowserStorage: JSON prefixed with the JSON indicator.
    // The favorite is the catalog address without catalog.json, which still matches.
    await page.addInitScript(() => {
      window.localStorage.setItem('favorites', '\n\r' + JSON.stringify([
        { href: 'https://stac.example/euro-sat/', title: 'EuroSat Catalog', type: 'Catalog' }
      ]));
    });
    await page.goto(HOME_PATH);
    const all = page.getByRole('tab', { name: /^All/ });
    const favorites = page.getByRole('tab', { name: /^Favorites/ });
    await expect(all).toHaveAttribute('aria-selected', 'true');
    await favorites.click();
    await expect(favorites).toHaveAttribute('aria-selected', 'true');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText('EuroSat Catalog');
    // Arrow keys move the choice back.
    await favorites.press('ArrowLeft');
    await expect(all).toHaveAttribute('aria-selected', 'true');
    await expect(all).toBeFocused();
    await expect(rows(page)).toHaveCount(listedCatalogs.length);
  });

  test('language switch persists across navigation', async ({ page }) => {
    await page.goto(HOME_PATH);
    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: /language/i }).click();
    await page.locator('.more-menu-list .lang-item').filter({ hasText: /español/i }).click();
    await expect(page.getByRole('heading', { level: 1, name: spanishTitle })).toBeVisible();
    // navigate away and back
    await page.goto(HOME_PATH);
    await expect(page.getByRole('heading', { level: 1, name: spanishTitle })).toBeVisible();
  });
});
