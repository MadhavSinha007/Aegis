// Focused popup lifecycle check. Chrome messages are controlled; no model/backend needed.
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import assert from 'node:assert/strict';
const server=createServer(async(req,res)=>{try{const file=resolve('dist', '.'+new URL(req.url,'http://localhost').pathname);if(!file.startsWith(resolve('dist')+ '/'.replace('/',process.platform==='win32'?'\\':'/')))throw Error();res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css'})[extname(file)]||'application/octet-stream');res.end(await readFile(file));}catch{res.writeHead(404).end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let browser;
try {
  browser=await chromium.launch({executablePath:resolve('.cache/ms-playwright/chromium-1243/chrome-win64/chrome.exe'),headless:true});
  const page=await browser.newPage({viewport:{width:440,height:620}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    const listeners=[],closed=[];
    window.deliver=m=>listeners.forEach(fn=>fn(m));window.disconnect=()=>closed.forEach(fn=>fn());
    window.chrome={runtime:{getURL:path=>new URL(path,location.href).href,connect:()=>({onMessage:{addListener:fn=>listeners.push(fn)},onDisconnect:{addListener:fn=>closed.push(fn)},postMessage:()=>{}})},windows:{getCurrent:async()=>({id:1})}};
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/popup.html`);
  await page.waitForFunction(()=>document.querySelector('#page-scan-feedback').classList.contains('scan-feedback'));
  assert.deepEqual(errors,[]);
  await page.locator('#scan').click();
  assert(await page.locator('#page-scan-feedback').isVisible());
  assert(await page.locator('#scan-readout').isHidden());
  await mkdir('test-results/scan-feedback',{recursive:true});
  await page.screenshot({path:'test-results/scan-feedback/scanning.png'});
  await page.evaluate(()=>deliver({type:'SCAN_RESULT',snapshot:{url:'https://example.test',elements:[],stats:{elements:3,opaqueRegions:0,sensitiveHigh:1,sensitiveLow:0,textRuns:4,opaquePixels:0,viewportPixels:100}},capture:null,captureError:'test capture unavailable',timings:{inject:1,snapshot:2,capture:3,total:6},verdict:null,verdictError:'offline'}));
  assert(await page.locator('#page-scan-feedback').isHidden());
  assert(await page.locator('#scan-readout').isVisible());
  assert.equal(await page.locator('#scan-n-elements').textContent(),'3');
  await page.locator('#scan').click();assert(await page.locator('#scan-readout').isHidden());
  await page.evaluate(()=>deliver({type:'SCAN_ERROR',code:'TEST',detail:'Unavailable'}));
  assert(await page.locator('#page-scan-feedback').isHidden());assert(await page.locator('#scan-msg').isVisible());
  await page.locator('[data-tab="autofill"]').click();await page.locator('#af-scan').click();
  assert(await page.locator('#af-scan-feedback').isVisible());
  await page.evaluate(()=>deliver({type:'AUTOFILL_FIELDS',controls:[{fieldKind:'email',state:'empty'}]}));
  assert(await page.locator('#af-scan-feedback').isHidden());assert(await page.locator('.af-grid').isVisible());
  await page.locator('#af-scan').click();assert(await page.locator('.af-grid').isHidden());
  await page.evaluate(()=>deliver({type:'AUTOFILL_FIELDS',error:'no-fields'}));
  assert(await page.locator('#af-scan-feedback').isHidden());assert(await page.locator('#af-run').isDisabled());
  await page.emulateMedia({reducedMotion:'reduce'});await page.locator('#scan').click();
  assert.equal(await page.locator('#page-scan-feedback .scan-bolt').evaluate(e=>getComputedStyle(e).animationName),'none');
  await page.evaluate(()=>disconnect());assert(await page.locator('#page-scan-feedback').isHidden());assert(await page.locator('#scan').isDisabled());
  assert.deepEqual(errors,[]);
  console.log('PASS: scan/result, rescan/error, form scan/result/error, reduced motion, disconnect; no runtime errors.');
} finally {await browser?.close();server.close();}
