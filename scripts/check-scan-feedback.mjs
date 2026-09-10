// Focused popup lifecycle check. Chrome messages are controlled; no model/backend needed.
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';
const server=createServer(async(req,res)=>{try{const file=resolve('dist', '.'+new URL(req.url,'http://localhost').pathname);if(!file.startsWith(resolve('dist')+ '/'.replace('/',process.platform==='win32'?'\\':'/')))throw Error();res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css'})[extname(file)]||'application/octet-stream');res.end(await readFile(file));}catch{res.writeHead(404).end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let browser;
try {
  browser=await chromium.launch({executablePath:resolve('.cache/ms-playwright/chromium-1243/chrome-win64/chrome.exe'),headless:true});
  const page=await browser.newPage({viewport:{width:440,height:620}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    let listeners=[],closed=[],dead=false;
    window.sent=[];window.connections=0;window.failNextSend=false;
    window.deliver=m=>listeners.forEach(fn=>fn(m));window.disconnect=()=>{dead=true;closed.forEach(fn=>fn());};
    window.chrome={runtime:{id:'test-extension',getURL:path=>new URL(path,location.href).href,connect:()=>{
      listeners=[];closed=[];dead=false;window.connections++;
      return {onMessage:{addListener:fn=>listeners.push(fn)},onDisconnect:{addListener:fn=>closed.push(fn)},postMessage:m=>{
        if(dead||window.failNextSend){window.failNextSend=false;dead=true;throw Error('Attempting to use a disconnected port object');}window.sent.push(m);
      }};
    }},windows:{getCurrent:async()=>({id:1})}};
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
  await page.locator('#scan').click();
  await page.evaluate(()=>disconnect());assert(await page.locator('#page-scan-feedback').isHidden());
  assert.equal(await page.evaluate(()=>connections),1); // No automatic reconnect loop.
  await page.locator('#scan').click();assert.equal(await page.evaluate(()=>connections),2);
  await page.evaluate(()=>deliver({type:'SCAN_ERROR',code:'TEST',detail:'test'}));
  await page.evaluate(()=>{window.failNextSend=true});
  await page.locator('#scan').click(); // Port dies before its disconnect event.
  assert(await page.locator('#page-scan-feedback').isHidden());
  assert((await page.locator('#scan-msg').textContent()).includes('Connection interrupted'));
  assert.equal(await page.evaluate(()=>connections),2); // Failed message was NOT replayed.
  await page.locator('#scan').click();assert.equal(await page.evaluate(()=>connections),3);
  await page.evaluate(()=>deliver({type:'SCAN_ERROR',code:'TEST',detail:'test'}));
  await page.locator('[data-tab="autofill"]').click();
  await page.evaluate(()=>{chrome.windows.getCurrent=()=>new Promise(resolve=>window.resolveWindow=resolve)});
  await page.locator('#af-scan').click();
  const before=await page.evaluate(()=>sent.length);
  await page.evaluate(()=>{disconnect();window.resolveWindow({id:1})});
  assert.equal(await page.evaluate(()=>sent.length),before); // Late callback cannot revive a cancelled request.
  await page.screenshot({path:'test-results/scan-feedback/redesigned-popup.png'});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  // Exercise the exact injectable function on a fixture, including reduced motion.
  const source=stripTypeScriptTypes(await readFile('extension/page-scan-effect.ts','utf8'));
  const effect=await browser.newPage({viewport:{width:1280,height:800}});
  await effect.setContent('<style>body{background:#f5f6f8;font:16px system-ui;padding:80px}main{background:white;padding:40px;width:650px;margin:auto;border:1px solid #ddd}input{display:block;padding:14px;margin:20px 0;width:90%}</style><main><h1>Shipping details</h1><label>Name<input placeholder="Full name"></label><label>Address<input placeholder="Street address"></label></main>');
  await effect.evaluate(async source=>{window.prelude=(await import('data:text/javascript;base64,'+btoa(source))).paintScanPrelude;window.effectDone=false;window.prelude().then(()=>window.effectDone=true)},source);
  assert.equal(await effect.locator('[data-aegis-scan-effect]').count(),1);
  assert.equal(await effect.locator('[data-aegis-scan-effect]').evaluate(e=>getComputedStyle(e).pointerEvents),'none');
  await effect.waitForTimeout(400);await effect.screenshot({path:'test-results/scan-feedback/page-effect.png'});
  await effect.waitForFunction(()=>window.effectDone);
  assert.equal(await effect.locator('[data-aegis-scan-effect]').count(),0);
  assert.equal(await effect.locator('input').first().inputValue(),'');
  await effect.emulateMedia({reducedMotion:'reduce'});await effect.evaluate(()=>window.prelude());
  assert.equal(await effect.locator('[data-aegis-scan-effect]').count(),0);
  assert.deepEqual(errors,[]);
  console.log('PASS: scan/result/error, form discovery, disconnected-port race, fresh-action reconnect, no horizontal overflow, page effect cleanup, reduced motion; no popup runtime errors.');
} finally {await browser?.close();server.close();}
