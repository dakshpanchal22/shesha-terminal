/**
 * Screenshot harness. Loads the running desk and captures it at desk width and
 * at phone width, waiting for real rows rather than a fixed sleep.
 *
 *   node scripts/shoot.mjs [url] [outdir]
 */
import puppeteer from 'puppeteer-core';

const url = process.argv[2] ?? 'http://127.0.0.1:4173/';
const outdir = process.argv[3] ?? '/downloads';

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
});

async function shoot(name, width, height, scale, mobile) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: scale, isMobile: !!mobile, hasTouch: !!mobile });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.trow', { timeout: 20000 });
  // Let a few frames land so ages, lag and tape are real rather than the first paint.
  await new Promise((r) => setTimeout(r, 3000));
  const path = `${outdir}/${name}.png`;
  await page.screenshot({ path });
  const state = await page.evaluate(() => ({
    status: document.querySelector('.pill')?.textContent?.trim(),
    age: document.querySelector('.stat .v')?.textContent,
    rows: document.querySelectorAll('.trow').length,
  }));
  console.log(name, JSON.stringify(state), path);
  await page.close();
}

await shoot('desk-1680', 1680, 1000, 2, false);
await shoot('phone-390', 390, 844, 3, true);
await browser.close();
