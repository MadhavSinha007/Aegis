import { chromium, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
const server=createServer(async(req,res)=>{
  const file={'/':'index.html','/app.js':'app.js','/app.css':'app.css'}[req.url];
  if(!file){res.writeHead(404).end();return}
  res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'");
  res.end(await readFile(resolve('web',file)));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
try {
  browser=await chromium.launch({executablePath:resolve('.cache/ms-playwright/chromium-1243/chrome-win64/chrome.exe'),headless:true});
  const page=await browser.newPage({viewport:{width:1280,height:800}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
  let release;let ready=false;
  await page.route('**/api/models',async route=>{if(!release)await new Promise(r=>release=r);await route.fulfill({json:{models:[{id:'qwen-local',name:'Qwen',location:'local',ready}]}})});
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await expect(page.locator('#model-loading')).toBeVisible();await expect(page.locator('.holo-caption')).toHaveText('Checking local Qwen…');
  await expect(page.locator('#aegis-main-app')).toBeHidden();
  await mkdir('test-results/model-loader',{recursive:true});await page.waitForTimeout(1000);await page.screenshot({path:'test-results/model-loader/loading.png'});
  release();await expect(page.locator('#loader-retry')).toBeVisible();await expect(page.locator('.holo-caption')).toContainText('unavailable');
  ready=true;await page.locator('#loader-retry').click();await expect(page.locator('#aegis-main-app')).toBeVisible();await expect(page.locator('#model-loading')).toBeHidden();
  await page.emulateMedia({reducedMotion:'reduce'});await page.locator('#sidebar-replay-tour').click();await expect(page.locator('#aegis-main-app')).toBeVisible();
  ready=false;await page.locator('#sidebar-replay-tour').click();await expect(page.locator('#loader-retry')).toBeVisible();await page.locator('#loader-enter').click();await expect(page.locator('#aegis-main-app')).toBeVisible();await expect(page.locator('#send')).toBeDisabled();
  await page.setViewportSize({width:390,height:740});await page.locator('#sidebar-replay-tour').evaluate(el=>el.click());await expect(page.locator('#model-loading')).toBeVisible();
  if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth))throw Error('Horizontal overflow');
  if(errors.length)throw Error(errors.join('\n'));
  console.log('PASS: pending readiness, unavailable, retry, ready handoff, reduced motion, workspace fallback, mobile layout; no runtime errors.');
}finally{await browser?.close();server.close()}
