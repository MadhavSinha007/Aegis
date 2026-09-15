import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
const out=resolve('demo');
const browser=await chromium.launch({executablePath:resolve('.cache/ms-playwright/chromium-1243/chrome-win64/chrome.exe'),headless:true,args:['--no-sandbox']});
const page=await browser.newPage({viewport:{width:1280,height:720},deviceScaleFactor:1});
await page.goto(pathToFileURL(resolve(out,'privacy-walkthrough.html')).href);
await page.evaluate(()=>{window.manual=true;document.querySelector('button').style.display='none'});
await mkdir(resolve(out,'stills'),{recursive:true});
for(const t of [1,3.5,7,10,12.5,16.8,20]){await page.evaluate(t=>draw(t),t);await page.screenshot({path:resolve(out,`stills/scene-${t}.png`)})}
const ff=spawn(resolve('.cache/ms-playwright/ffmpeg-1011/ffmpeg-win64.exe'),['-y','-f','image2pipe','-framerate','30','-vcodec','mjpeg','-i','pipe:0','-an','-c:v','libvpx','-b:v','2400k','-crf','8','-deadline','good','-cpu-used','4',resolve(out,'aegis-privacy-walkthrough.webm')],{stdio:['pipe','ignore','pipe']});
let logs='';ff.stderr.on('data',d=>logs+=d);const done=once(ff,'close');
for(let i=0;i<660;i++){await page.evaluate(t=>draw(t),i/30);const b=await page.screenshot({type:'jpeg',quality:94});if(!ff.stdin.write(b))await once(ff.stdin,'drain');if(i%120===0)console.log(`Rendered ${i}/660 frames`)}
ff.stdin.end();const [code]=await done;await browser.close();if(code)throw Error(logs);console.log('Complete: 22 seconds, 1280×720, 30 fps');
await writeFile(resolve(out,'render-log.txt'),logs);
