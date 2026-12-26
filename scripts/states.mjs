/**
 * Capture a state that a healthy stack does not produce on demand.
 *
 *   node scripts/states.mjs <url> <outfile> lag|revoked
 *
 * It waits for the state to actually appear in the DOM before it shoots, so a
 * capture cannot silently show the normal screen.
 */
import puppeteer from 'puppeteer-core';

const url = process.argv[2];
const out = process.argv[3];
const expect = process.argv[4];

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1680, height: 1000, deviceScaleFactor: 2 });
await page.goto(url, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.trow', { timeout: 20000 });

if (expect === 'lag') {
  await page.waitForSelector('.lagbanner:not(.hidden)', { timeout: 20000 });
} else if (expect === 'revoked') {
  await page.waitForFunction(
    () => (document.querySelector('.pill')?.textContent ?? '').includes('SEAT REFUSED'),
    { timeout: 20000 },
  );
}
await new Promise((r) => setTimeout(r, 600));

const state = await page.evaluate(() => ({
  pill: document.querySelector('.pill')?.textContent?.trim(),
  banner: document.querySelector('.lagbanner')?.className,
  bannerText: document.querySelector('.lagbanner')?.textContent?.trim().slice(0, 120),
  fixture: !!document.querySelector('.fixture-tag'),
}));
await page.screenshot({ path: out });
console.log(expect, JSON.stringify(state), out);
await browser.close();
