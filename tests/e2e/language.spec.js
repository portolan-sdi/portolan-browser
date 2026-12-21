/**
* Data language tests, ported from upstream PR #1128.
*
* Verifies that the browser opens the alternate version of a catalog that
* best matches the preferred languages (STAC language extension), that the
* app bar shows the language button only for data in several languages, and
* that the button shows both languages if the UI and the data language
* differ.
*/
import { test, expect } from './fixtures.js';
import { mockStacResource, recordRequestHeaders } from './helpers.js';

const LANGUAGE_EXT = 'https://stac-extensions.github.io/language/v1.0.0/schema.json';
const DA_URL = 'https://lang.example/catalog.json';
const EN_URL = 'https://lang.example/en/catalog.json';
const DA_ONLY_URL = 'https://lang.example/da-only/catalog.json';

const danish = { code: 'da', name: 'Dansk', alternate: 'Danish' };
const english = { code: 'en', name: 'English' };

function createCatalog(url, title, language, alternates = [], links = []) {
  return {
    type: 'Catalog',
    stac_version: '1.1.0',
    stac_extensions: [LANGUAGE_EXT],
    id: 'language-test',
    title,
    description: `${title} description`,
    language,
    languages: alternates.map(a => a.language),
    links: [
      { rel: 'self', href: url, type: 'application/json' },
      { rel: 'root', href: url, type: 'application/json' },
      ...alternates.map(a => ({ rel: 'alternate', href: a.url, type: 'application/json', hreflang: a.language.code })),
      ...links
    ]
  };
}

// The app bar language button renders only for data in several languages.
const languageButton = page => page.locator('.app-bar .bar-language button.dropdown-toggle');
const checkedLanguages = page => page.locator('.dropdown-menu.show .lang-item .dropdown-item > svg:first-child:not(.hide)');

test.beforeEach(async ({ worker }) => {
  await mockStacResource(worker, DA_URL, createCatalog(DA_URL, 'Testkatalog', danish, [{ url: EN_URL, language: english }]));
  await mockStacResource(worker, EN_URL, createCatalog(EN_URL, 'Test catalog', english, [{ url: DA_URL, language: danish }]));
  await mockStacResource(worker, DA_ONLY_URL, createCatalog(DA_ONLY_URL, 'Kun dansk', danish));
});

test.describe('Data language with an English browser', () => {
  test('redirects to the data in the UI language when opening a catalog directly', async ({ page }) => {
    await page.goto('/#/external/lang.example/catalog.json');

    await expect(page.getByRole('heading', { name: 'Test catalog' })).toBeVisible();
    await expect(page).toHaveURL(/\/external\/lang\.example\/en\/catalog\.json/);
  });

  test('marks the selected language if the UI and the data language match', async ({ page }) => {
    await page.goto('/#/external/lang.example/en/catalog.json');
    await expect(page.getByRole('heading', { name: 'Test catalog' })).toBeVisible();

    await expect(languageButton(page)).toContainText(/english/i);
    await languageButton(page).click();
    await expect(checkedLanguages(page)).toHaveCount(1);
    await expect(checkedLanguages(page).locator('xpath=..')).toContainText('English');
  });

  test('hides the app bar language button if the data has one language', async ({ page }) => {
    await page.goto('/#/external/lang.example/da-only/catalog.json');
    await expect(page.getByRole('heading', { name: 'Kun dansk' })).toBeVisible();

    await expect(languageButton(page)).toHaveCount(0);
  });
});

test.describe('Data language with a Danish browser', () => {
  test.use({ locale: 'da-DK' });

  test('keeps the data in the browser language and shows both languages', async ({ page }) => {
    await page.goto('/#/external/lang.example/catalog.json');
    await expect(page.getByRole('heading', { name: 'Testkatalog' })).toBeVisible();
    await expect(page).toHaveURL(/\/external\/lang\.example\/catalog\.json/);

    await expect(languageButton(page)).toContainText(/english \+ dansk/i);
    await languageButton(page).click();
    await expect(page.locator('.dropdown-menu.show')).toBeVisible();
    await expect(checkedLanguages(page)).toHaveCount(0);
  });

  test('switches the data to the UI language when choosing the current language', async ({ page }) => {
    await page.goto('/#/external/lang.example/catalog.json');
    await expect(page.getByRole('heading', { name: 'Testkatalog' })).toBeVisible();

    await languageButton(page).click();
    await page.locator('.dropdown-menu.show .lang-item').filter({ hasText: /^\s*English\s*$/ }).click();

    await expect(page.getByRole('heading', { name: 'Test catalog' })).toBeVisible();
    await expect(page).toHaveURL(/\/external\/lang\.example\/en\/catalog\.json/);
    await expect(languageButton(page).locator('.lang-current')).toHaveText(/^English$/);
  });

  test('prefers the browser languages over the detected UI language in requests', async ({ page, worker }) => {
    const requests = await recordRequestHeaders(worker, DA_URL);
    await page.goto('/#/external/lang.example/catalog.json');
    await expect(page.getByRole('heading', { name: 'Testkatalog' })).toBeVisible();

    expect(requests[0]['accept-language']).toMatch(/^da-DK,en;q=0\.9,\*;q=0\.1$/);
  });
});

test.describe('Data language with a German browser', () => {
  test.use({ locale: 'de-DE' });

  test('falls back to English data if German is not available', async ({ page }) => {
    await page.goto('/#/external/lang.example/catalog.json');

    await expect(page.getByRole('heading', { name: 'Test catalog' })).toBeVisible();
    await expect(page).toHaveURL(/\/external\/lang\.example\/en\/catalog\.json/);
    await expect(languageButton(page)).toContainText(/deutsch \+ english/i);
  });

  test('switches the UI to the fallback language when choosing a language that is only available for the data', async ({ page }) => {
    await page.goto('/#/external/lang.example/catalog.json');
    await expect(page.getByRole('heading', { name: 'Test catalog' })).toBeVisible();

    await languageButton(page).click();
    await page.locator('.dropdown-menu.show .lang-item').filter({ hasText: 'Dansk' }).click();

    await expect(page.getByRole('heading', { name: 'Testkatalog' })).toBeVisible();
    await expect(languageButton(page)).toContainText(/english \+ dansk/i);
  });

  test('restores a stored language that is only available for the data', async ({ page }) => {
    await page.goto('/#/external/lang.example/catalog.json');
    await expect(page.getByRole('heading', { name: 'Test catalog' })).toBeVisible();
    await languageButton(page).click();
    await page.locator('.dropdown-menu.show .lang-item').filter({ hasText: 'Dansk' }).click();
    await expect(page.getByRole('heading', { name: 'Testkatalog' })).toBeVisible();

    // Open the catalog again without the language in the URL. With hash
    // routing the goto alone is a same-document navigation, so reload to
    // boot the app fresh, as a new visit does.
    await page.goto('/#/external/lang.example/en/catalog.json');
    await page.reload();

    await expect(page.getByRole('heading', { name: 'Testkatalog' })).toBeVisible();
    await expect(page).toHaveURL(/\/external\/lang\.example\/catalog\.json/);
    await expect(languageButton(page)).toContainText(/english \+ dansk/i);
  });
});
