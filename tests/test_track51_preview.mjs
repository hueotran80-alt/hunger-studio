// Real workspace screenshots, outside the shipping bundle.
import {serve,wait} from './helpers/track50-runtime.mjs';
import {launchCdpBrowser} from './helpers/chrome-cdp-harness.mjs';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {decodePngRgbaNode,analyzeRgbaPixels,assertViewportImageValid} from './track4/visual_assertions.mjs';

const themes=['studio-graphite','blender-classic','obsidian-high-contrast','daylight-studio'];

const densities=['comfortable','compact','spacious'];

function checkInspector(){
  const sidebar=document.querySelector('#inspector-panel') || document.querySelector('#sidebar-right');
  const drawer=document.querySelector('#btn-drawer-sidebar');
  const open=sidebar.getBoundingClientRect().width===0;
  if(open)drawer.click();
  try{
    const rows=[...sidebar.querySelectorAll('.prop-row')].filter(row=>row.querySelector('.scrub-input-wrap'));
    const bounds=sidebar.getBoundingClientRect();
    const mode=sidebar.querySelector('.inspector-mode-bar');
    const failures=[];
    if(!mode.clientWidth||mode.scrollWidth>mode.clientWidth+1) failures.push('mode overflow');
    for(const row of rows){
      const cells=[...row.querySelectorAll('input.scrub-input,.prop-pin-btn')];
      const r=row.getBoundingClientRect();
      const expected=row.querySelector('[data-prop=dim]')?3:4;      if(row.querySelectorAll('input.scrub-input').length!==3 || cells.length!==expected || row.scrollWidth>row.clientWidth+1) failures.push('incomplete row');
      for(const el of cells){
        const b=el.getBoundingClientRect();
        if(!el.ariaLabel || b.width<18 || b.left<Math.max(bounds.left,r.left)-1 ||
          b.right>Math.min(bounds.right,r.right)+1 || el.scrollWidth>el.clientWidth+1)
          failures.push([el.ariaLabel,b.width,el.scrollWidth,el.clientWidth]);
      }
    }
    return {rows:rows.length,failures};
  }finally{if(open)drawer.click()}
}

async function checkRenderControls(){
  const el=id=>document.getElementById(id);
  const set=(id,value)=>{
    el(id).value=value;
    el(id).dispatchEvent(new Event('change',{bubbles:true}));
  };
  const pt=app.pathTraceRender;
  pt.openDialog();
  set('pt-scale','uhd');
  const modal=Number(getComputedStyle(document.querySelector('.pt-backdrop')).zIndex);
  // Inspect the UI's actual request without allocating a second full UHD frame.
  // Native WebGPU output is verified separately by test_track50_quality.mjs.
  let still;
  const render=pt.render;
  try{
    pt.render=async o=>{still=[o.width,o.height,o.upscale];return null};
    el('pt-start').click();
    await Promise.resolve();
  }finally{pt.render=render}
  el('pt-close').click();
  await app.openRenderAnimationDialog();
  const video=app.videoRenderManager;
  function options(){
    const o=video._readOptionsFromUI();
    return [o.width,o.height,o.engine,o.upscale];
  }
  set('vr-4k-profile','opt_a3');
  const quick=options();
  set('vr-scale-pct','50');
  set('vr-res-preset','4k');
  const native=options();
  const profile=el('vr-4k-profile').value;
  set('vr-engine','rust');
  const blocked=video._readOptionsFromUI().exceedsBudget;
  set('vr-scale-pct','50');
  const reduced=video._readOptionsFromUI();
  return {still,modal,quick,native,profile,blocked,scaled:[reduced.width,reduced.height,reduced.exceedsBudget]};
}

for(const [name,dir] of Object.entries({dev:'.',dist:'dist'})){
  const server=await serve(path.resolve(dir));
  const b=await launchCdpBrowser({extraArgs:['--use-angle=swiftshader','--use-webgpu-adapter=swiftshader','--enable-unsafe-swiftshader']});
  const out='bench_out/track5/preview/'+name;
  mkdirSync(out,{recursive:true});
  try{
    await b.call('Network.enable');
    await b.call('Network.setBlockedURLs',{urls:['https://*','wss://*','ws://*']});
    await b.navigate(server.baseUrl+'/index.html?lang=vi&workspace=layout',2000);
    await b.evalAsync('(async()=>{await app._ensureAdvancedSubsystems();await engine.rendererReadyPromise;return true})()');
    // Let transient startup notices expire before capturing the workspace.
    await wait(3700);
    // The initial editing view used to look through the default scene camera's lens.
    const helper=await b.evalAsync(`(()=>{
      const ray=new THREE.Raycaster();
      ray.setFromCamera({x:0,y:-.88},engine.camera);
      return ray.intersectObject(engine.scene,true).some(h=>h.object.visible&&h.object.userData.isCameraPart);
    })()`);
    assert.equal(helper,false);
    for(const width of [1280,860,390]){
      const height=width===390?844:720;
      await b.call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
      for(const density of densities)for(const theme of themes){
        const state=await b.evalAsync(`(async()=>{
          app.userPreferences.update({theme:'${theme}',density:'${density}'});
          await document.fonts.ready;
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          const root=document.documentElement,style=getComputedStyle(root);
          const layers=['dock','popover','modal','toast'].map(k=>Number(style.getPropertyValue('--z-'+k)));
          const canvas=engine.renderer.domElement.getBoundingClientRect();
          const box=selector=>document.querySelector(selector).getBoundingClientRect();
          const fab=box('.copilot-fab-btn'),dock=box('#btn-drawer-dock');
          const agentStatus=box('.agent-status');
          const intersects=(a,b)=>a.left<b.right&&a.right>b.left&&a.bottom>b.top&&a.top<b.bottom;
          const overlap=dock.width>0&&(intersects(fab,dock)||intersects(agentStatus,fab)||intersects(agentStatus,dock));
          const styleTag=getComputedStyle(document.querySelector('.viewport-info-tag'));
          function lum(rgb){
            const s=rgb.match(/[0-9.]+/g).map(Number);
            if(s.length!==3)throw Error('Viewport label requires an opaque surface');
            const [r,g,b]=s.map(n=>n/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4);
            return .2126*r+.7152*g+.0722*b;
          }
          const fg=lum(styleTag.color),bg=lum(styleTag.backgroundColor);
          const contrast=(Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05);
          return {density:root.dataset.density,theme:root.dataset.theme,layers,overlap,contrast,overflow:root.scrollWidth-innerWidth,w:canvas.width,h:canvas.height};
        })()`);
        assert.equal(state.theme,theme);
        assert.equal(state.density,density);
        const inspect=await b.evalAsync('('+checkInspector+')()');
        assert.deepEqual(inspect,{rows:4,failures:[]},JSON.stringify({name,width,theme,density,inspect}));
        assert.ok(!state.overlap&&state.contrast>=4.5,JSON.stringify(state));
        assert.ok(state.layers.every((v,i,a)=>v>0&&(!i||v>a[i-1])));
        assert.ok(state.overflow<=1&&state.w>100&&state.h>60,JSON.stringify(state));
        await wait(180);
        const {data}=await b.call('Page.captureScreenshot',{format:'png'});
        const shot=decodePngRgbaNode(data);
        assert.equal(shot.width,width);
        assert.equal(shot.height,height);
        assertViewportImageValid(analyzeRgbaPixels(width,height,shot.rgba),theme);
        writeFileSync(out+'/'+theme+'-'+width+(density==='comfortable'?'':'-'+density)+'.png',Buffer.from(data,'base64'));
        console.log(name,theme,density,width,state.w,state.h,state.contrast.toFixed(2));
      }
    }
    assert.deepEqual(b.pageErrors,[]);
    if(process.argv.includes('--screens-only'))continue;
    await b.call('Emulation.setDeviceMetricsOverride',{width:1280,height:720,deviceScaleFactor:1,mobile:false});
    const result=await b.evalAsync('('+checkRenderControls+')()');
    assert.deepEqual(result.still,[3840,2160,'off']);
    assert.deepEqual(result.quick,[3840,2160,'webgpu','tsr_3x']);
    assert.deepEqual(result.native,[3840,2160,'webgpu','off']);
    assert.equal(result.profile,'custom');
    assert.equal(result.blocked,true);
    assert.deepEqual(result.scaled,[1920,1080,false]);
    assert.equal(result.modal,await b.evalAsync("Number(getComputedStyle(document.documentElement).getPropertyValue('--z-modal'))"));
    assert.deepEqual(b.pageErrors,[]);
    console.log(name,'PASS UHD controls');
  }finally{await b.close();await server.close()}
}

// Only link real captures. Images open independently for 1:1 inspection.
writeFileSync('bench_out/track5/preview/index.html',`<!doctype html><html lang="vi">
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Studio · 5.1</title>
<style>
*{box-sizing:border-box}
body{margin:auto;max-width:1344px;padding:20px clamp(12px,2vw,32px);background:#101215;color:#f1f4f8;font:14px system-ui}
header,nav,footer,div{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
header,footer{justify-content:space-between}h1{font-size:20px;letter-spacing:-.5px;margin:0}
span,footer{color:#abb4c0}nav{margin:18px 0 12px;gap:6px}
button,select,a{color:inherit;font:inherit}button,select{cursor:pointer;background:#1c2026;padding:8px 10px;border-radius:6px;border:1px solid #323944}
button[aria-pressed=true]{background:#eceff4;color:#14171b}
button:before{display:inline-block;content:'';width:10px;height:10px;border-radius:50%;background:var(--accent);margin-right:7px}
main{background:#090a0c;border:1px solid #343942;overflow:hidden;border-radius:7px}
img{display:block;margin:auto;max-width:100%;max-height:calc(100dvh - 190px);cursor:zoom-in}
footer{margin-top:12px;font-size:13px}select{color-scheme:dark}nav div{margin-left:auto}
@media(max-width:760px){nav div{margin:5px 0}img{max-height:none}}
</style>
<header><h1>Hunger Studio <span> / 5.1</span></h1><span>Ảnh chụp Chromium · Bố cục</span></header>
<nav><button style="--accent:#d97706">Graphite</button><button style="--accent:#4772b3">Classic</button>
<button style="--accent:#38bdf8">Obsidian</button><button style="--accent:#2563eb">Daylight</button>
<div><select aria-label="Kích thước"><option>1280 × 720</option><option>860 × 720</option><option>390 × 844</option></select>
<select aria-label="Mật độ"><option>Cân đối</option><option>Gọn</option><option>Rộng</option></select>
<select aria-label="Bản dựng"><option>dist</option><option>dev</option></select></div></nav>
<main><a target="_blank"><img></a></main>
<footer><span aria-live="polite"></span><a target="_blank">Mở ảnh gốc ↗</a></footer>
<script>
const themes=${JSON.stringify(themes)},densities=${JSON.stringify(densities)};
const buttons=[...document.querySelectorAll('button')], [size,pad,build]=document.querySelectorAll('select');
const img=document.querySelector('img');let index=0;
function show(){
 buttons.forEach((btn,i)=>btn.setAttribute('aria-pressed',i===index));
 const url=build.value+'/'+themes[index]+'-'+parseInt(size.value)+(pad.selectedIndex?'-'+densities[pad.selectedIndex]:'')+'.png';
 document.querySelectorAll('a').forEach(a=>a.href=url);
 img.src=url;
 img.alt=document.querySelector('footer span').textContent=[buttons[index].textContent,pad.value,size.value,build.value].join(' · ');
}
buttons.forEach((btn,i)=>btn.onclick=()=>{index=i;show()});
size.onchange=pad.onchange=build.onchange=show;
show();
</script></html>`);
