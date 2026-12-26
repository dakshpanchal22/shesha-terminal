import puppeteer from 'puppeteer-core';
const b = await puppeteer.launch({executablePath:'/usr/bin/google-chrome', headless:'new', args:['--no-sandbox','--disable-dev-shm-usage']});
const p = await b.newPage();
await p.setViewport({width:1680,height:1000});
await p.goto('http://127.0.0.1:4180/?fixture=lag',{waitUntil:'domcontentloaded'});
await new Promise(r=>setTimeout(r,6000));
const out = await p.evaluate(() => {
  const rect = (sel) => { const el = document.querySelector(sel); if(!el) return null; const r = el.getBoundingClientRect(); return {y:Math.round(r.y),h:Math.round(r.height),cls:el.className}; };
  return {
    app: rect('#app'), grid: rect('.grid'), col: rect('.column'), tape: rect('.panel.tape'),
    tapeBody: rect('.tape-body, .tbody'), rows: document.querySelectorAll('.tbody .trow').length,
    chart: rect('.panel.chart'), prov: rect('.panel.prov'), strip: rect('.strip-wrap'),
    firstRowText: document.querySelector('.tbody .trow')?.textContent?.slice(0,80),
  };
});
console.log(JSON.stringify(out,null,1));
await b.close();
