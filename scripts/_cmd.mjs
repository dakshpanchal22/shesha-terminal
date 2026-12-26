import puppeteer from 'puppeteer-core';
const b = await puppeteer.launch({executablePath:'/usr/bin/google-chrome', headless:'new', args:['--no-sandbox','--disable-dev-shm-usage']});
const p = await b.newPage();
await p.setViewport({width:1680,height:1000,deviceScaleFactor:2});
await p.goto('http://127.0.0.1:4173/', {waitUntil:'domcontentloaded'});
await p.waitForSelector('.trow', {timeout:20000});
await new Promise(r=>setTimeout(r,1500));

// a bare printable character opens the line with that character in it
await p.keyboard.type('quo');
const ghost = await p.$eval('.cmd-ghost', el => el.textContent);
await p.keyboard.press('Tab');
const afterTab = await p.$eval('.cmd-input', el => el.value);
await p.keyboard.type(' BT');
await p.keyboard.press('Tab');
const afterTab2 = await p.$eval('.cmd-input', el => el.value);
await p.keyboard.press('Enter');
await p.waitForSelector('.cmd-quote', {timeout:10000});
const quote = await p.evaluate(() => ({
  price: document.querySelector('.cmd-quote-price')?.textContent,
  meta: document.querySelector('.cmd-quote-meta')?.textContent,
  rows: document.querySelectorAll('.cmd-quote .trow').length,
  firstRow: document.querySelector('.cmd-quote .trow')?.textContent,
}));
await new Promise(r=>setTimeout(r,1200));
await p.screenshot({path:'/downloads/command-1680.png'});

// history walks
await p.keyboard.press('ArrowUp');
const recalled = await p.$eval('.cmd-input', el => el.value);

// a bare asset jumps to the contract page
await p.keyboard.press('Escape');
await p.keyboard.type('eth');
await p.keyboard.press('Enter');
await new Promise(r=>setTimeout(r,1200));
const hash = await p.evaluate(() => location.hash);

// and an unknown command is refused with the reason, not a silent nothing
await p.keyboard.type('nonsense');
await p.keyboard.press('Enter');
await new Promise(r=>setTimeout(r,400));
const refused = await p.evaluate(() => [...document.querySelectorAll('.cmd-line')].at(-1)?.textContent);

console.log(JSON.stringify({ghost, afterTab, afterTab2, quote, recalled, hash, refused}, null, 1));
await b.close();
