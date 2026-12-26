/**
 * Route walk. Walks every route in the asset id form its URL uses and asserts
 * the page got real rows, not an empty array.
 *
 * Why this exists: the desk chart and the contract page build their series
 * queries differently, and the contract page once rendered an array it had
 * never asked for, so a page could look authoritative and be empty. A check
 * that only loads the desk would have passed. This walks the routes.
 *
 *   node scripts/routes.mjs https://shesha-terminal.onrender.com
 */
import puppeteer from 'puppeteer-core';

const base = (process.argv[2] ?? 'http://127.0.0.1:4173').replace(/\/$/, '');
const chrome = process.env.CHROME ?? '/usr/bin/google-chrome';

const toHuman = (machine) => machine.replace(/\//g, '-');
const toMachine = (human) => human.replace(/-/g, '/');

const failures = [];
const ok = (what) => console.log(`ok    ${what}`);
const bad = (what, why) => { failures.push(`${what}: ${why}`); console.log(`FAIL  ${what} — ${why}`); };

const market = await (await fetch(`${base}/v1/market`)).json();
const assets = (market.rows ?? []).filter((r) => r.kind === 'market').map((r) => r.asset);
if (assets.length === 0) bad('market', 'no assets served');

// The API answers only in machine form. Every route that carries an asset must
// therefore convert, and this is the assertion that the conversion is right.
for (const machine of assets) {
  const human = toHuman(machine);
  const res = await fetch(`${base}/v1/series?asset=${encodeURIComponent(toMachine(human))}`);
  const body = await res.json();
  const rows = (body.rows ?? []).filter((r) => r.kind === 'series');
  if (!res.ok || rows.length === 0) bad(`series ${human}`, `API returned ${res.status} with ${rows.length} rows`);
  else ok(`series ${human} → ${rows.length} bars`);
}

const browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const routes = [
    ['desk', `${base}/#/desk`, '.trow', 'tape rows'],
    ['workspace', `${base}/#/ws?left=series&right=provenance`, '.panel', 'panels'],
    ...assets.map((m) => [`contract ${toHuman(m)}`, `${base}/#/contract/${toHuman(m)}`, '.history', 'history']),
  ];
  for (const [name, url, selector, what] of routes) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1680, height: 1000 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 5000));
    const state = await page.evaluate((sel) => ({
      pill: document.querySelector('.pill')?.textContent?.trim() ?? null,
      count: document.querySelectorAll(sel).length,
      text: document.querySelector(sel)?.innerText?.replace(/\s+/g, ' ') ?? '',
    }), selector);
    if (state.pill !== 'LIVE') bad(name, `status pill is ${state.pill}`);
    else if (state.count === 0) bad(name, `no ${what} rendered`);
    else if (/fetch failed|zero bars/i.test(state.text)) bad(name, `empty or failed state: ${state.text.slice(0, 120)}`);
    else ok(`${name} → ${state.count} ${what}`);
    if (errors.length) bad(name, `page error: ${errors[0]}`);
    await page.close();
  }
} finally {
  await browser.close();
}

if (failures.length) {
  console.log(`\n${failures.length} failed`);
  for (const f of failures) console.log(`  ${f}`);
  process.exit(1);
}
console.log('\nall routes answered');
