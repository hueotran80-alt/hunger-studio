import assert from 'node:assert/strict';
import {cpuSpeed} from './helpers/track50-cooldown.mjs';
import {exerciseLifecycle} from './helpers/track55-lifecycle.mjs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdirSync,mkdtempSync,readdirSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {servePython,wait} from './helpers/track50-runtime.mjs';
import {launchCdpBrowser,softwareBrowserOptions} from './helpers/chrome-cdp-harness.mjs';

const light=process.argv.includes('--light');
const cool=process.argv.includes('--cool');
const dist=process.argv.includes('dist');
const mode=dist?'dist':'dev';
const server=await servePython(dist?'dist':'.');
const id='com.hunger.grid_array_auditor';
const prefix='addon.'+id+'.';
const downloads=mkdtempSync(join(tmpdir(),'studio-addon-test-'));
let b;
try{
  b=await launchCdpBrowser(light?{webgpu:false,extraArgs:['--disable-gpu','--disable-background-networking']}:{...softwareBrowserOptions(),webgpu:false});
  if(cool){
    // Functional check on thermally constrained laptops. Render the initial
    // viewport, then pause only drawing. Never use this run for frame timing.
    console.log('Functional mode · pause 3D after initial frame');
    await b.call('Page.addScriptToEvaluateOnNewDocument',{source:`
      const pauseStudio=setInterval(()=>{
        const engine=window.app?.engine;
        if(!engine?._rendererReady || !(engine.lastRenderMs>0))return;
        clearInterval(pauseStudio);
        engine.stop();
        engine._suppressRender=true;
      },50);
    `});
  }
  const ev=s=>b.evalAsync(s,35000);
  async function until(s,what=s){
    const ok=await ev(`(async()=>{
      for(let i=0;i<250;i++){
        if(${s})return true;
        if(window.mgr?.snapshot?.some(item=>item.status==='faulted'))return false;
        await new Promise(r=>setTimeout(r,100));
      }
      return false;
    })()`);
    if(!ok){
      const trace=await ev("({error:document.querySelector('[role=alert]')?.textContent,state:window.mgr?.snapshot,toast:document.querySelector('.studio-toast')?.textContent})");
      assert.fail(what+' · '+JSON.stringify(trace));
    }
  }
  const size=(width,height)=>b.call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
  await b.call('Network.enable');
  await b.call('Page.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
  await b.call('Network.setBlockedURLs',{urls:['https://*','wss://*',...(light?['*/js/app.js*']:[])]});
  const shot=async name=>{
    if(!process.env.ADDON_SHOTS)return;
    const {data}=await b.call('Page.captureScreenshot',{format:'png'});
    mkdirSync(process.env.ADDON_SHOTS,{recursive:true});
    writeFileSync(process.env.ADDON_SHOTS+'/'+name+'-'+mode+'.png',Buffer.from(data,'base64'));
  };
  async function click(selector){
    await until('document.querySelector('+JSON.stringify(selector)+')?.getClientRects().length',selector);
    const {x,y}=await ev(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({block:'nearest'});
      const r=el.getBoundingClientRect();
      const x=r.x+r.width/2,y=r.y+r.height/2;
      const hit=document.elementFromPoint(x,y);
      if(!el.contains(hit))throw Error('Covered button '+el.textContent+' by '+hit?.outerHTML.slice(0,90));
      return {x,y};
    })()`);
    for(const type of ['mousePressed','mouseReleased'])await b.call('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
    await wait(65);
  }
  await size(980,700);
  async function layout(extra=''){
    if(cool&&extra){
      await b.navigate('about:blank',2000);
      for(let i=0;i<40 && (cpuSpeed()??100)<50;i++)await wait(3000);
      assert.ok((cpuSpeed()??100)>=50,'Wait for cooling before next navigation');
    }
    if(cool)await size(640,420);
    await b.navigate(server.baseUrl+'/index.html?workspace=layout&lang='+(extra?'vi':'en')+extra,light?150:700);
    if(light){
      await ev(`(async()=>{
        const THREE=await import('three');
        const {SceneManager}=await import('./js/core/scene-manager.js');
        const {CommandRegistry}=await import('./js/core/command-registry.js');
        const {createAgent}=await import('./js/agent/agent-api.js');
        const {syncAgentToolsToRegistry}=await import('./js/agent/agent-registry-sync.js');
        const {preparePanel}=await import('./js/ui/panel-host.js');
        const {PreferencesDialog}=await import('./js/ui/preferences-dialog.js');
        const scene=new THREE.Scene();
        const sm=new SceneManager(scene);
        const reg=new CommandRegistry({sceneManager:sm});
        const app=window.app={sceneManager:sm,engine:{scene,transformControls:{object:null},camera:new THREE.PerspectiveCamera(),requestRender(){}},
          commandRegistry:reg,exporter:{},notify:()=>{},
          getAddonManager(){return this._addonManager??=Promise.all([import('./js/addons/addon-manager.js'),preparePanel('addons')]).then(([m])=>m.createAddonManager(this))}};
        const agent=await createAgent(app);
        await syncAgentToolsToRegistry({commandRegistry:reg,sceneManager:sm,agent});
        const prefs=new PreferencesDialog({app});
        app.openPreferences=tab=>prefs.open(tab);
        document.querySelector('#splash-screen')?.remove();
        return true;
      })()`);
    }else await until('window.app?._advancedLoaded && app.commandRegistry?.getTool("scene.tree")?.public','Layout agent boot');
    if(cool){
      await until('app.engine._suppressRender===true','pause after initial frame');
      await size(980,700);
      await wait(3500);
    }
    await ev("window.q=s=>document.querySelector(s);window.reg=app.commandRegistry;window.sm=app.sceneManager;true");
  }
  await layout();
  assert.ok(await ev("!app._addonManager && !performance.getEntriesByType('resource').some(e=>/addon-(manager|sandbox-worker|storage)/.test(e.name))"));
  const cold=await ev("performance.getEntriesByType('resource').filter(e=>e.name.includes('.js')).reduce((s,e)=>s+e.decodedBodySize,0)");
  if(dist)assert.ok(cold>1000000 && cold<=6376225,'cold JS '+cold);
  console.log('PASS No add-on request on cold Layout',cold);
  await ev("app.openPreferences('addons').then(()=>true)");
  await until("q('[data-addon-example]')");
  await ev("app.getAddonManager().then(m=>{window.mgr=m;return true})");
  await click('[data-addon-example]');
  await until("q('[data-addon-action=enable]')");
  await shot('preferences');
  await click('[data-addon-action=enable]');
  await click('#studio-decision .studio-primary');
  await until("mgr.snapshot[0]?.status==='active'||mgr.snapshot[0]?.error",'activation');
  const row=await ev('mgr.snapshot[0]');
  assert.equal(row.status,'active',JSON.stringify(row));
  console.log('PASS Local installation, explicit enable and isolated worker');
  await click('#hunger-preferences-modal footer .studio-primary');
  async function palette(command){
    await ev("app.openCommandPalette().then(()=>true)");
    await click('#hunger-command-palette input');
    await b.call('Input.insertText',{text:prefix+command});
    await click('[data-cmd-id="'+prefix+command+'"]');
  }
  if(light)await ev("reg.executeCommand('"+prefix+"open_panel').then(()=>true)");
  else await palette('open_panel');
  await until("q('[data-addon-command=generate]')");
  await until("Number(q('.addon-sheet div.addon-field output').value)===sm.objects.size",'panel matches object inventory');
  await shot('grid');
  if(cool)await wait(3500);
  await size(375,660);
  await wait(130);
  const colors=await ev(`(()=>{
    const panel=q('.addon-sheet');
    const root=document.documentElement,prev=root.dataset.theme;
    const values=['studio-graphite','blender-classic','obsidian-high-contrast','daylight-studio'].map(theme=>{
      root.dataset.theme=theme;
      const r=panel.getBoundingClientRect();
      if(r.left<0||r.right>innerWidth+1||panel.scrollWidth>panel.clientWidth+1)throw Error('Mobile layout overflow');
      return getComputedStyle(panel).backgroundColor;
    });
    root.dataset.theme=prev;
    return values;
  })()`);
  assert.ok(new Set(colors).size>=3,JSON.stringify(colors));
  await shot('mobile');
  await size(980,700);
  await wait(130);
  const before=await ev('[sm.objects.size,sm.undoStack.length]');
  await click('[data-addon-command=generate]');
  await until("sm.objects.size==="+(before[0]+9)+" && !reg.txManager.open && !q('[data-addon-command=generate]')?.disabled",'grid');
  assert.equal(await ev('sm.undoStack.length'),before[1]+1);
  const file=await ev(`(async()=>{
    const {filename,blob}=await reg.runExporter('scene-manifest');
    const body=JSON.parse(await blob.text());
    return {filename,count:body.count,actual:body.objects.filter(o=>o.name.startsWith('Grid ')).length};
  })()`);
  assert.deepEqual(file,{count:before[0]+9,filename:'scene.scene-manifest.json',actual:9});
  await ev('sm.undo();true');
  assert.equal(await ev('sm.objects.size'),before[0]);
  await ev('sm.redo();true');
  assert.equal(await ev('sm.objects.size'),before[0]+9);
  console.log('PASS Grid objects, single undo/redo and JSON export');
  if(!dist){
    // Persist a non-default value via Chromium's actual slider and audit.
    await ev("q('input[name=spacing]').focus();true");
    for(const type of ['keyDown','keyUp'])await b.call('Input.dispatchKeyEvent',{type,key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
    await until("q('input[name=spacing]').value==='2.5'",'spacing change');
    await click('[data-addon-command=audit]');
    await until("!q('[data-addon-command=audit]').disabled && !mgr.sessions.get('"+id+"').bridge.current");
    assert.equal(await ev("mgr.storage.kv(mgr.rows.get('"+id+"'),'get','grid').then(x=>x.spacing)"),2.5);
  }
  await click('.addon-sheet header button');
  if(!light){
    for(const source of ['menu','palette']){
      if(source==='menu'){
        await click('#menu-file > button');
        const point=await ev("(()=>{const r=q('#menu-file-export > .dropdown-item').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
        await b.call('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
        await click('#menu-file-export [data-addon-export]');
      }else await palette('export.scene-manifest');
      const path=join(downloads,file.filename);
      let body;
      for(let i=0;i<80 && !body;i++){
        try{body=JSON.parse(readFileSync(path))}catch{await wait(100)}
      }
      assert.equal(body?.objects?.filter(o=>o.name.startsWith('Grid ')).length,9,source);
      assert.ok(body.objects.find(o=>o.name==='Grid 1-1').transform,source+' missing transform');
      rmSync(path);
    }
    console.log('PASS File and Palette downloads');
  }
  const fixture=JSON.parse(readFileSync('addons/examples/grid-array-auditor.wbs-addon.json'));
  if(!dist)console.log(await ev('('+exerciseLifecycle+')('+JSON.stringify(fixture)+')'));
  const destructive={...fixture,id:'demo.destructive',permissions:['scene:write','scene:destructive','commands:register'],
    contributes:{commands:[{id:'remove',labelEn:'Clear test scene'}]},
    code:"function activate(sdk){sdk.commands.handle('remove',()=>sdk.scene.call('scene.clear'))}"};
  await ev("(async()=>{const id=await mgr.install(new File(["+JSON.stringify(JSON.stringify(destructive))+"],'trusted.wbs-addon.json'));await mgr.enable(id);return true})()");
  for(const accept of [false,true]){
    await ev("window.out='pending';reg.executeCommand('addon.demo.destructive.remove').then(()=>out='done',e=>{window.errText=e.message;out=e.code||e.message});true");
    await until("q('#studio-decision')||out!=='pending'");
    assert.ok(await ev("q('#studio-decision')?.textContent.includes('demo.destructive')"),'confirmation missing '+await ev('out'));
    await ev("q('#studio-decision .studio-primary').click();true");
    assert.equal(await ev('out'),'pending','programmatic approval');
    await click('#studio-decision '+(accept?'.studio-primary':'button[type=button]'));
    await until("out!=='pending'");
    assert.equal(await ev('out'),accept?'done':'E_CONFIRM_REQUIRED',await ev('window.errText'));
    assert.equal(await ev('sm.objects.size'),accept?0:before[0]+9);
    assert.equal(await ev('reg.txManager.open'),false);
  }
  await ev("sm.undo();mgr.uninstall('demo.destructive').then(()=>true)");
  assert.equal(await ev('sm.objects.size'),before[0]+9);
  console.log('PASS Synthetic confirm refused, cancel, explicit clear and undo');
  if(!light){
    await ev('if(app.projectSession)app.projectSession.saved=app.projectSession.revision;true');
    await layout('&addons=off');
    await ev("new Promise(r=>requestIdleCallback(()=>r(true),{timeout:3100}))");
    assert.ok(await ev("!app._addonManager && !reg.getExporter('scene-manifest') && localStorage.hunger_addons_enabled_v1==='1'"));
    console.log('PASS Auto-start suppressed by safe mode');
    await layout('&autotest=1');
    await until("reg.getExporter('scene-manifest')",'automatic activation');
    await ev("app.getAddonManager().then(m=>{window.mgr=m;return true})");
    assert.ok(await ev("mgr.sessions.size===1 && mgr.snapshot[0].status==='active'"));
    await palette('open_panel');
    await until("q('[data-addon-command=generate]')");
    assert.ok(await ev("q('.addon-sheet').textContent.includes('Mảng lưới')"));
    if(!dist)assert.equal(await ev("q('input[name=spacing]').value"),'2.5');
    await shot('restored');
    console.log('PASS Safe boot, automatic restoration and Vietnamese');
  }
  await ev("window.lastBridge=mgr.sessions.get('"+id+"').bridge;mgr.disable('"+id+"').then(()=>true)");
  assert.ok(await ev("!lastBridge.worker && !lastBridge.port && !lastBridge.current && !reg.getPanel('"+prefix+"main_panel') && !reg.txManager.open"));
  await ev("mgr.uninstall('"+id+"').then(()=>true)");
  assert.ok(await ev("mgr.snapshot.length===0 && !localStorage.hunger_addons_enabled_v1"));
  assert.ok(await ev("!q('.addon-sheet') && !q('[data-addon-export]') && !reg.getExporter('scene-manifest') && !reg.getCommand('"+prefix+"open_panel') && !mgr.sessions.size"));
  console.log('PASS Cleanup',mode,light?'isolated UI':'Studio');
}finally{
  await b?.close();
  await server.close();
  rmSync(downloads,{recursive:true,force:true});
}

// Preview has no Cloudflare _headers middleware. Test the exact bytes and
// policy on both Vite paths; a renamed hashed worker must not go unnoticed.
if(dist){
  const {preview,createServer}=await import('vite');
  const {checkPolicy}=await import('../js/addons/addon-host-bridge.js');
  const files=readdirSync('dist/assets').filter(file=>/^addon-sandbox-worker-[A-Za-z0-9_-]+\.js$/.test(file));
  assert.equal(files.length,1);
  for(const dev of [true,false]){
    const opts={host:'127.0.0.1',port:0};
    const v=dev?await createServer({logLevel:'silent',server:{...opts,watch:null},optimizeDeps:{noDiscovery:true,include:[]}}):
      await preview({logLevel:'silent',preview:opts});
    try{
      if(dev)await v.listen();
      const path=dev?'/js/addons/addon-sandbox-worker.js?no-inline':'/assets/'+files[0];
      const response=await fetch('http://127.0.0.1:'+v.httpServer.address().port+path);
      assert.equal(response.status,200);
      assert.equal(await response.text(),readFileSync('js/addons/addon-sandbox-worker.js','utf8'));
      checkPolicy(response.headers.get('content-security-policy'));
    }finally{await v.close()}
  }
  console.log('PASS Worker bytes and isolation on Vite dev and preview');
}
