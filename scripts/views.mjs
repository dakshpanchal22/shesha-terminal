/**
 * Capture the screen's views against a running desk.
 *
 *   node scripts/views.mjs [base] [outdir]
 *
 * desk, phone, contract page and a two-panel workspace. The workspace capture
 * includes the layout link chip in the header, because the layout lives in the URL.
 */
import puppeteer from 'puppeteer-core';

const base = process.argv[2] ?? 'http://127.0.0.1:4173';
const outdir = process.argv[3] ?? '/downloads';

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
});

async function shot(name, path, width, height, scale, mobile, waitFor) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: scale, isMobile: !!mobile, hasTouch: !!mobile });
  await page.goto(`${base}/${path}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(waitFor, { timeout: 20000 });
  await new Promise((r) => setTimeout(r, 2500));
  await page.screenshot({ path: `${outdir}/${name}.png` });
  const state = await page.evaluate(() => ({
    hash: location.hash,
    chip: document.querySelector('.link-chip')?.textContent ?? null,
    rows: document.querySelectorAll('.trow').length,
  }));
  console.log(name, JSON.stringify(state));
  await page.close();
}

await shot('desk-1680', '', 1680, 1000, 2, false, '.trow');
await shot('phone-390', '', 390, 844, 3, true, '.trow');
await shot('contract-1680', '#/contract/BTC-USD', 1680, 1000, 2, false, '.contract-body .trow');
await shot('workspace-1680', '#/ws?left=series&right=provenance', 1680, 1000, 2, false, '.trow');
await browser.close();
