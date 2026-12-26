// node tests/bench_track52_startup.mjs <reference-dist> [pairs] > samples.jsonl
// Fresh profiles, one browser at a time. No orbit, uploads or render jobs.
import {decodePngRgbaNode,analyzeRgbaPixels,assertViewportImageValid} from './track4/visual_assertions.mjs';
import { bindFirstInput } from './helpers/track50-boot.mjs';
import { launchCdpBrowser } from './helpers/chrome-cdp-harness.mjs';
import { servePython } from './helpers/track50-runtime.mjs';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { cpuSpeed, coolDown, restForGpu } from './helpers/track50-cooldown.mjs';

const candidate = process.env.CANDIDATE_DIST || 'dist';
const reference = process.argv[2], pairs = Number(process.argv[3] || 16);
assert.ok(reference && realpathSync(reference) !== realpathSync(candidate));
assert.ok(Number.isInteger(pairs) && pairs > 0);

const seedAddon=process.argv.includes('--with-addon')
  ? JSON.parse(readFileSync('addons/examples/grid-array-auditor.wbs-addon.json','utf8')) : null;
const nativeGpu=process.argv.includes('--real-gpu');
const pause=nativeGpu?restForGpu:coolDown;
const layoutOnly=process.argv.includes('--layout-only');
const delays=(process.env.STARTUP_DELAYS || '80,200,350,600').split(',').map(Number);
assert.ok(delays.every(n=>Number.isInteger(n)&&n>=0&&n<=5000));
const warm=process.argv.includes('--warm');
assert.ok(!process.argv.includes('--cpu-composite'),'Disabling compositing can omit the canvas from presented frames');
function timeAdapter(){
  const gpu=navigator.gpu;
  if(!gpu)return;
  const original=gpu.requestAdapter;
  gpu.requestAdapter=function(...args){
    const start=performance.now();
    const request=original.apply(this,args);
    gpu.requestAdapter=original;
    request.then(()=>window.adapterMs=performance.now()-start,()=>{});
    return request;
  };
}

async function sample(server, workspace, delay, version) {
  const b = await launchCdpBrowser(nativeGpu ? {nativeGpu} : {extraArgs:[
    '--use-angle=swiftshader','--use-webgpu-adapter=swiftshader','--enable-unsafe-swiftshader',
  ]});
  try {
    await b.call('Network.enable');
    await b.call('Network.setBlockedURLs',{urls:['https://*','wss://*']});
    await b.call('Emulation.setDeviceMetricsOverride',{width:1265,height:713,deviceScaleFactor:1,mobile:false});
    await b.call('Page.addScriptToEvaluateOnNewDocument',{source:'('+timeAdapter+')()'});
    // Temporary CDP profiles only. Keep setup outside the timing window and
    // avoid warming up the editor, GPU or SDK modules to install the fixture.
    if(seedAddon){
      await b.navigate(server.baseUrl+'/robots.txt',150);
      if(version==='current')await b.evalAsync('('+seedProfile+')('+JSON.stringify(seedAddon)+')');
    }
    if(warm){
      // Same workspace, same build. Retain the browser and GPU process only.
      await b.call('Network.setCacheDisabled',{cacheDisabled:true});
      await b.navigate(server.baseUrl+'/index.html?lang=vi&workspace='+workspace,1200);
      await b.evalAsync(`(async()=>{
        for(let i=0;i<300;i++){
          if(window.engine?._rendererReady && !document.getElementById('viewport-loading') &&
            (app._advancedLoaded||app.currentWorkspace==='motion')){
            await engine.renderer.backend.device.queue.onSubmittedWorkDone();
            return;
          }
          await new Promise(r=>setTimeout(r,50));
        }
        throw Error('Warmup failed');
      })()`);
      await b.navigate('about:blank',200);
    }
    const connection=await bindFirstInput(b,delay,true);
    await b.navigate(server.baseUrl+'/index.html?lang=vi&workspace='+workspace,1200);
    const row=await b.evalAsync(`(async()=>{
      for(let i=0;i<400;i++){
        if(window.first && window.press && window.early?.length===61 && window.firstDraw &&
          (!engine.renderer.backend?.device?.queue || window.firstGpu) &&
          (app._advancedLoaded || app.currentWorkspace==='motion')) break;
        await new Promise(r=>setTimeout(r,50));
      }
      const menu=document.querySelector('#menu-file.open .menu-dropdown');
      if(!menu?.getClientRects().length)throw Error('Menu not visible');
      const frames=early.slice(1).map((t,i)=>t-early[i]);
      const resources=performance.getEntriesByType('resource').filter(r=>r.name.endsWith('.js'));
      const intervals=callbacks.slice(1).map((t,i)=>t-callbacks[i]);
      const info=engine.renderer.backend.device?.adapterInfo;
      return {browser:navigator.userAgent,build:document.querySelector('script[type="module"][src]')?.src.split('/').pop(),
        vendor:info?.vendor,fallback:info?.isFallbackAdapter,clickEvent:window.eventMs,
        pressedAt:window.pressAt,adapterType:engine.renderer.backend.device?.adapterInfo?.architecture,
        callback95:[...intervals].sort((a,b)=>a-b)[56],intervals,
        firstFrame:callbacks[0]-boot[1],tasks:window.tasks,adapter:window.adapterMs,nav:boot[1],input:window.pressDelay,open:window.openMs,press:window.press,
        click:window.first,pointer:window.pointerMs,target:window.fromTarget,
        draw:window.firstDraw,gpu:window.firstGpu,phases:window.bootPhases,
        active:app.currentWorkspace,advanced:app._advancedLoaded,backend:engine.renderer.backend.isWebGPUBackend?'WebGPU':'WebGL',
        js:resources.reduce((n,r)=>n+r.decodedBodySize,0),
        modules:resources.map(r=>r.name.split('/').pop()),frames,p95:[...frames].sort((a,b)=>a-b)[56],
        longFrames:window.longFrames};
    })()`,30000);
    assert.ok(row.frames.length===60 && row.press && row.click && row.draw && row.p95 &&
      (row.backend!=='WebGPU'||row.gpu) && row.active===workspace &&
      (workspace==='motion'||row.advanced), JSON.stringify(row));
    row.nativeGpu=nativeGpu;
    if(nativeGpu){
      assert.equal(row.backend,'WebGPU');
      assert.equal(row.fallback,false);
      assert.ok(row.vendor && row.adapterType && !/swiftshader|llvmpipe|software/i.test(row.vendor+' '+row.adapterType));
      assert.ok(Number.isFinite(row.pointer) && row.build,'Missing input or build identity');
    }
    if(seedAddon && version==='current'){
      row.addon=await b.evalAsync('('+observeActivation+')('+JSON.stringify(workspace)+')');
      if(workspace==='layout'){
        assert.ok(row.addon.active && row.addon.start>=row.draw-1,'Add-on must activate after first draw');
      }else assert.deepEqual(row.addon,{active:false,start:null});
    }
    // After the timing window, validate only scene pixels. HUD text or
    // controls must never make a missing WebGPU layer look like a pass.
    const clip=await b.evalAsync(`(()=>{
      const {x,y,width,height}=engine.domElement.getBoundingClientRect();
      const region={x:x+width*.35,y:y+height*.25,width:width*.3,height:height*.5,scale:1};
      const menu=document.querySelector('#menu-file.open .menu-dropdown').getBoundingClientRect();
      if(menu.right>region.x)throw Error('Menu overlaps the viewport probe');
      return region;
    })()`);
    const {data}=await b.call('Page.captureScreenshot',{format:'png',clip});
    const {width,height,rgba}=decodePngRgbaNode(data);
    row.viewport=analyzeRgbaPixels(width,height,rgba);
    assertViewportImageValid(row.viewport,workspace);
    assert.equal(connection.handshake,101);
    assert.deepEqual(b.pageErrors,[]);
    return row;
  } finally { await b.close(); }
}

async function seedProfile(manifest) {
  await new Promise((resolve,reject)=>{
    const req=indexedDB.open('hunger_addons_db_v1',1);
    req.onupgradeneeded=()=>req.result.createObjectStore('addons',{keyPath:'id'});
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>{
      const db=req.result, tx=db.transaction('addons','readwrite');
      tx.objectStore('addons').add({id:manifest.id,token:crypto.randomUUID(),manifest,enabled:true,error:'',values:{}});
      tx.onabort=()=>reject(tx.error);
      tx.oncomplete=()=>{db.close();resolve()};
    };
  });
  localStorage.setItem('hunger_addons_enabled_v1','1');
  return true;
}
async function observeActivation(workspace) {
  if(workspace==='layout')for(let i=0;i<180&&!app.commandRegistry?.getExporter('scene-manifest');i++){
    await new Promise(r=>setTimeout(r,50));
  }
  const entry=performance.getEntriesByType('resource').find(r=>r.name.includes('/addon-manager-'));
  return {active:Boolean(app.commandRegistry?.getExporter('scene-manifest')),start:entry?.startTime??null};
}

const servers={reference:await servePython(reference)};
try {
  servers.current=await servePython(candidate);
  await pause();
  const seen=new Map();
  for(let i=0;i<pairs;i++){
    const delay=delays[i%delays.length];
    const n=seen.get(delay)||0;
    seen.set(delay,n+1);
    for(const workspace of layoutOnly?['layout']:['layout','motion']){
      const order=Object.keys(servers);
      if((delays.indexOf(delay)+n)%2) order.reverse();
      for(const version of order){
        const cpuStart=cpuSpeed();
        const row=await sample(servers[version],workspace,delay,version);
        console.log(JSON.stringify({workspace,version,layoutOnly,pairs,pair:i,delay,warm,cpuComposite:false,cpuStart,cpuEnd:cpuSpeed(),...row}));
        await pause();
      }
    }
  }
} finally {for(const s of Object.values(servers)) await s.close();}
