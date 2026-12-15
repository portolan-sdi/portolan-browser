// Renders public/social-card.png, the picture a link preview shows for a page
// that has no thumbnail of its own. 1200 x 630 pixels, the size X, Facebook
// and LinkedIn crop to.
//
// The look follows portolan-sdi.org: the white two-pennant mark and wordmark,
// a big white headline, a short rule and the address in a monospace font, on
// the browser's primary blue ($primary in src/theme/variables.scss).
//
//   pnpm run social:card
//   node helpers/render-social-card.js --headline "Our maps" --address example.com/maps --out card.png
//
// It needs a Chromium for Playwright (`pnpm exec playwright install chromium`),
// or point CHROMIUM_PATH at one you already have.

import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';

const WIDTH = 1200;
const HEIGHT = 630;
const PRIMARY = '#4163cc';

// The mark of portolan-sdi.org, 32 x 32.
const MARK_PATHS = ['M2.83 18.247l26.34-9.124L2.83 0z', 'M29.17 32V13.753L2.83 22.877z'];

const DEFAULTS = {
  headline: 'Browse cloud-native geospatial data',
  address: 'portolan-sdi.org',
  out: 'public/social-card.png'
};

function escapeHtml(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * @param {{headline: string, address: string}} text
 * @returns {string} The card as a page
 */
export function cardHtml({ headline, address }) {
  const paths = MARK_PATHS.map(d => `<path d="${d}"/>`).join('');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body {
    width: ${WIDTH}px; height: ${HEIGHT}px; padding: 72px 80px; background: ${PRIMARY}; color: #fff;
    display: flex; flex-direction: column; justify-content: space-between;
    font-family: Archivo, Inter, "Helvetica Neue", Arial, sans-serif;
  }
  .brand { display: flex; align-items: center; gap: 20px; font-size: 40px; font-weight: 600; letter-spacing: -0.01em; }
  .brand svg { width: 56px; height: 56px; fill: #fff; }
  h1 { font-size: 92px; line-height: 1.04; font-weight: 700; letter-spacing: -0.03em; max-width: 960px; }
  .rule { width: 56px; height: 3px; background: #fff; margin-bottom: 22px; }
  .address { font-family: ui-monospace, "SFMono-Regular", Menlo, "DejaVu Sans Mono", monospace; font-size: 26px; letter-spacing: 0.02em; }
</style></head><body>
  <div class="brand"><svg viewBox="0 0 32 32" aria-hidden="true">${paths}</svg><span>Portolan</span></div>
  <h1>${escapeHtml(headline)}</h1>
  <div><div class="rule"></div><div class="address">${escapeHtml(address)}</div></div>
</body></html>`;
}

function parseFlags(argv) {
  const options = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (!(key in DEFAULTS) || argv[i + 1] === undefined) {
      throw new Error(`Usage: render-social-card.js [--headline <text>] [--address <text>] [--out <file>]`);
    }
    options[key] = argv[i + 1];
  }
  return options;
}

async function main() {
  const options = parseFlags(process.argv.slice(2));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
    await page.setContent(cardHtml(options));
    await page.evaluate(() => document.fonts.ready);
    await writeFile(resolve(options.out), await page.screenshot({ type: 'png' }));
  } finally {
    await browser.close();
  }
  console.log(`Wrote ${options.out}`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  await main();
}
