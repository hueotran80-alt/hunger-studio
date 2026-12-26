// UI only. Never run the path tracer, upload data or use a personal browser profile.
import {preferences,feedback} from './helpers/track52-checks.mjs';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {launchCdpBrowser, softwareBrowserOptions} from './helpers/chrome-cdp-harness.mjs';
import {servePython,wait} from './helpers/track50-runtime.mjs';
import {createServer} from 'vite';

const mode=process.argv[2]||'dist';
assert.ok(['dev','dist','vite'].includes(mode));
const out='bench_out/track5/shell/'+mode;
mkdirSync(out,{recursive:true});
const server=await servePython(mode==='dist'?'dist':'.');
let vite,b;
try{
  let url=server.baseUrl;
  if(mode==='vite'){
    vite=await createServer({logLevel:'error',server:{host:'127.0.0.1',port:0,proxy:{'/api':{target:url,ws:true}}}});
    await vite.listen();
    url=vite.resolvedUrls.local[0].replace(/\/$/,'');
  }
  b = await launchCdpBrowser(softwareBrowserOptions());
  await b.call('Network.enable');
  await b.call('Network.setBlockedURLs',{urls:['https://*','wss://*']});
  const size=width=>b.call('Emulation.setDeviceMetricsOverride',{width,height:width===390?844:720,deviceScaleFactor:1,mobile:false});
  const ev=s=>b.evalAsync(s,20000);
  const check=async(name,s)=>{
    const ok=await ev(s);
    assert.equal(ok,true,name);
    console.log('PASS',name);
  };
  const until=s=>ev(`(async()=>{for(let i=0;i<100;i++){if(${s})return true;await new Promise(r=>setTimeout(r,80))}return false})()`);
  async function key(key,modifiers=0){
    for(const type of ['keyDown','keyUp'])await b.call('Input.dispatchKeyEvent',{type,key,code:key.length===1?'Key'+key.toUpperCase():key,modifiers,
      windowsVirtualKeyCode:({Tab:9,Escape:27,Enter:13,ArrowDown:40,Delete:46})[key]||key.toUpperCase().charCodeAt(0)});
  }
  async function click(selector){
    assert.ok(await until(`document.querySelector(${JSON.stringify(selector)})`),selector);
    const pos=await ev(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({block:'nearest'});const r=el.getBoundingClientRect();
      return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    for(const type of ['mousePressed','mouseReleased'])await b.call('Input.dispatchMouseEvent',{type,...pos,button:'left',clickCount:1});
    await ev('new Promise(r=>requestAnimationFrame(()=>r(true)))');
  }
  async function shot(name){
    if(process.env.NO_SHOTS)return;
    await ev('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
    await wait(100);
    const {data}=await b.call('Page.captureScreenshot',{format:'png'});
    writeFileSync(out+'/'+name+'.png',Buffer.from(data,'base64'));
  }
  await size(1280);
  await b.navigate(url+'/index.html?lang=vi&workspace=layout',1200);
  assert.ok(await until('window.app?.projectSession && window.engine?._rendererReady'),'boot');
  await ev(`(async()=>{await app._ensureAdvancedSubsystems();window.q=s=>document.querySelector(s);
    window.originalCanvas=engine.renderer.domElement;window.originalObject=sceneManager.getActiveObject();return true})()`);
  await ev("app.exporter.showToast('Cold');true");
  await click('.studio-toast button');
  await check('lazy shell', "!performance.getEntriesByType('resource').some(r=>/\\/shell[-.]/.test(r.name)&&!r.name.includes('loader')&&!r.name.includes('focus'))");
  if(mode==='vite')await check('API proxy',"(async()=>{const res=await fetch('/api/status');return res.ok&&!!(await res.json()).wsPort})()");
  await ev("q('#menu-file .menu-btn').focus();true");
  await key('ArrowDown');
  await check('file menu', "document.activeElement.id==='btn-file-new'");
  await key('Escape');
  await check('menu escape', "!q('.menu-item.open')");
  await ev("window.trigger=q('#btn-open-preferences');trigger.focus();trigger.click();true");
  assert.ok(await until("q('#hunger-preferences-modal')"),'preferences');
  await wait(450);
  const checkTopLayer = async selector => check('top layer '+selector,`(() => {
    const d=q('${selector}');
    const r=d.getBoundingClientRect();
    return d.matches(':modal') && d.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
  })()`);
  await checkTopLayer('#hunger-preferences-modal');
  await preferences({ev,click,check});
  for(const theme of ['studio-graphite','daylight-studio','blender-classic','obsidian-high-contrast']){
    await click('[data-theme-id="'+theme+'"]');
    await check(theme,`document.documentElement.dataset.theme==='${theme}'`);
    await shot(theme);
  }
  await click('[data-theme-id="studio-graphite"]');
  for(const w of [860,390]){
    await size(w);
    await shot('appearance-'+w);
    await check('fit '+w,`[q('.studio-sheet'),q('[role=tabpanel][data-state=active]')].every(el=>el.clientWidth>0&&el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().right<=innerWidth)`);
  }
  await size(1280);
  await click('[data-prefs-tab="navigation"]');
  await shot('navigation');
  const preset=await ev("q('[data-nav-preset][aria-pressed=false]').dataset.navPreset");
  await click('[data-nav-preset="'+preset+'"]');
  await check('navigation preset',"app.userPreferences.get('navigationPreset')==='"+preset+"'");
  await click('[data-prefs-tab="shortcuts"]');
  await click('[data-record-action="move"]');
  await key('z',4);
  await check('record', "app.userPreferences.getEffectiveKeybinding('move').toLowerCase().includes('z')");
  await click('[data-reset-action="move"]');
  await check('reset', "app.userPreferences.getEffectiveKeybinding('move')==='G'");
  await shot('shortcuts');
  await ev("q('.studio-primary').focus();true");
  await key('Tab');
  await check('trap', "!!document.activeElement.closest('.studio-sheet')");
  await key('Escape');
  await check('focus returned','document.activeElement===trigger');
  await check('dismiss', "!q('.studio-sheet') && !document.body.style.pointerEvents");
  await click('#btn-cmd-palette');
  assert.ok(await until("q('#hunger-command-palette')"));
  await checkTopLayer('#hunger-command-palette');
  await check('search focus',"document.activeElement.type==='search'");
  await b.call('Input.insertText',{text:'theme'});
  assert.ok(await until("q('[data-cmd-id^=\"cmd.theme\"]')"));
  await check('filter results',"q('#cmd-0').dataset.cmdId.startsWith('cmd.theme')");
  await shot('commands');
  await ev("window.pin=q('[data-fav-toggle]');window.pinned=pin.dataset.favToggle;window.was=app.userPreferences.isQuickFavorite(pinned);pin.click();true");
  await check('pin', 'app.userPreferences.isQuickFavorite(pinned)!==was');
  await key('Enter');
  await check('run command once',"!q('#hunger-command-palette') && app.userPreferences.get('commandFrequency')[pinned]===1");
  await ev("app.userPreferences.update({theme:'studio-graphite'});true");
  await ev('(async()=>{await app.openQuickFavorites();return true})()');
  await check('favorites', "!!q('#hunger-quick-favorites')");
  await key('Escape');
  await ev('app._promptSaveCustomWorkspace();true');
  await check('native decision',"q('#studio-decision').open");
  await key('Escape');
  await check('cancel workspace',"!q('#studio-decision')&&!app.userPreferences.get('savedWorkspaces').length");
  await ev("app._promptSaveCustomWorkspace();true");
  await click('#studio-decision .studio-primary');
  await check('workspace saved',"app.userPreferences.get('savedWorkspaces').length===1");
  await ev("q('.custom-workspace-tab').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true}));true");
  await ev("q('#studio-decision .studio-primary').click();true");
  await check('no synthetic approval',"q('#studio-decision').open && app.userPreferences.get('savedWorkspaces').length===1");
  await click('#studio-decision .studio-primary');
  await check('confirmed deletion',"!q('#studio-decision') && !app.userPreferences.get('savedWorkspaces').length");
  await click('#btn-shading-popover');
  await check('shading portal',`(()=>{const p=q('#viewport-shading-popover'),r=p.getBoundingClientRect();
    return p.parentElement===document.body&&r.height>0&&r.bottom<=innerHeight&&p.contains(document.elementFromPoint(r.left+12,r.top+12))})()`);
  await shot('lighting');
  await key('Escape');
  await check('shading escape',"!shadingPopover.isOpen && document.activeElement===q('#btn-shading-popover')");
  await ev("app.notify('Studio · UI 5.2','success');true");
  assert.ok(await until("q('.studio-toast')"));
  await shot('toast');
  await click('.studio-toast button');
  await feedback({b,ev,click,check,mode});
  await check('preserved scene', "engine.renderer.domElement===originalCanvas && originalCanvas.isConnected && sceneManager.getActiveObject()===originalObject");
  assert.deepEqual(b.pageErrors,[]);
  if(mode==='dist'){
    await b.navigate(url+'/index.html?workspace=motion&lang=en',1500);
    assert.ok(await until('window.app?.currentWorkspace==="motion" && window.engine?._rendererReady'));
    await check('Motion lazy', "!performance.getEntriesByType('resource').some(r=>/shell-/.test(r.name)&&!r.name.includes('loader')&&!r.name.includes('focus'))");
    assert.deepEqual(b.pageErrors,[]);
  }
  console.log('PASS',mode);
  if(!process.env.NO_SHOTS)writeGallery();
}catch(error){
  console.error(b?.pageErrors?.slice(0,2));
  throw error;
}finally{
  await b?.close();await vite?.close();await server.close();
}

function writeGallery(){
  const views={
    'studio-graphite':'Graphite','daylight-studio':'Daylight','blender-classic':'Classic','obsidian-high-contrast':'Obsidian',
    'appearance-860':'860 px','appearance-390':'390 px',navigation:'Điều hướng',shortcuts:'Phím tắt',commands:'Bảng lệnh',lighting:'Ánh sáng',toast:'Thông báo'
  };
  writeFileSync('bench_out/track5/shell/index.html',`<!doctype html><html lang="vi">
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hunger Studio · 5.2</title>
<style>
*{box-sizing:border-box}body{margin:auto;max-width:1340px;background:#111317;color:#e3e6ee;padding:18px;font:14px system-ui}
nav,header,footer{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:space-between}
h1{font-size:20px;letter-spacing:-.5px;margin:0}nav{margin:18px 0;justify-content:flex-start}
a{color:inherit}button,select{font:inherit;color:inherit;padding:7px 10px;background:#242931;border:1px solid #343944;border-radius:5px;cursor:pointer}
button[aria-pressed=true]{background:#e5e8f0;color:#141619}
main{border:1px solid #343944;background:#080a0c;border-radius:8px;overflow:hidden}
img{display:block;max-width:100%;max-height:calc(100dvh - 190px);margin:auto;cursor:zoom-in}
footer{margin-top:12px;color:#b0bac9;font-size:13px}@media(max-width:700px){img{max-height:none}}
</style>
<header><h1>Hunger Studio · 5.2</h1><a href="../preview/index.html">Xem bố cục 5.1</a>
<select aria-label="Bản dựng"><option>dist</option><option>dev</option></select></header>
<nav>${Object.entries(views).map(([id,name])=>'<button value="'+id+'">'+name+'</button>').join('')}</nav>
<main><a target="_blank"><img></a></main>
<footer><span aria-live="polite"></span><a target="_blank">Mở ảnh gốc ↗</a></footer>
<script>
const btns=[...document.querySelectorAll('button')],version=document.querySelector('select'),img=document.querySelector('img');
let current=btns[0];
function show(){
  btns.forEach(b=>b.setAttribute('aria-pressed',current===b));
  img.src=version.value+'/'+current.value+'.png';
  img.alt=current.textContent;
  img.onload=()=>document.querySelector('footer span').textContent=['Chromium',current.textContent,img.naturalWidth+' × '+img.naturalHeight].join(' · ');
  document.querySelectorAll('a[target]').forEach(a=>a.href=img.src);
}
btns.forEach(b=>b.onclick=()=>{current=b;show()});version.onchange=show;show();
</script></html>`);
}
