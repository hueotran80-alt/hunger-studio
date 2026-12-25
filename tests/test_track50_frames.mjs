// Deliberately separate screenshots from frame-time benchmarks.
// node tests/test_track50_frames.mjs <reference dist with same UI layout>
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,readdirSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {browser,serve,wait} from './helpers/track50-runtime.mjs';
import {decodePngRgbaNode,analyzeRgbaPixels,assertViewportImageValid,diffRgbaBuffers} from './track4/visual_assertions.mjs';

const bootOnly = process.argv.includes('--boot');
const root = 'bench_out/track5/visual/'+(bootOnly?'startup':'frames');
const reference = process.argv.slice(2).find(a=>a!=='--boot');
const versions = reference ? {reference,dev:'.',dist:'dist'} : {dev:'.',dist:'dist'};
const baseline = Object.keys(versions)[0];
function init() {
  window.shifts = [];
  new PerformanceObserver(entries => {
    for (const e of entries.getEntries()) shifts.push([e.startTime,e.value,e.hadRecentInput]);
  }).observe({type:'layout-shift',buffered:true});
}
async function setup() {
  for(let i=0;i<200 && !window.timelineEngine;i++) await new Promise(r=>setTimeout(r,50));
  if(app.currentWorkspace==='layout') await app._ensureAdvancedSubsystems();
  await engine.rendererReadyPromise;
  if(!engine._rendererReady) throw Error('no renderer');
  if(app.currentWorkspace==='motion' && !(mocapUI.videoElement.seekable.end(0)>2)) throw Error('no video range');
  window.cube=sceneManager.getAllObjects().find(x=>x.name==='Cube');
  cube.position.x=-0.6;
  timelineEngine.insertKeyframe(cube,1,['position'],'linear');
  cube.position.x=0.6;
  timelineEngine.insertKeyframe(cube,60,['position'],'linear');
  window.pose=async i=>{
    engine.camera.position.applyAxisAngle(new THREE.Vector3(0,1,0),.01);
    engine.controls.update();
    timelineEngine.seek(i);
    await new Promise(resolve=>{
      const off=engine.onAfterRender(()=>{off();requestAnimationFrame(()=>resolve());});
    });
    const {x,y,width,height}=engine.renderer.domElement.getBoundingClientRect();
    return {clip:{x,y,width,height,scale:1},position:cube.position.x,
      counter:document.querySelector('#timeline-current-frame').textContent};
  };
  return {shifts,workspace:app.currentWorkspace};
}
// Center third excludes HUD, navigation gizmo, and the visible camera helper.
// The moving cube is bright on a dark grid in this known fixture.
function verifyLive(out, count, clip) {
  const x=Math.round(clip.x),y=Math.round(clip.y),w=Math.round(clip.width),h=Math.round(clip.height);
  let prev;
  for(let i=0;i<count;i++){
    const {rgba,width}=decodePngRgbaNode(readFileSync(out+'/live-'+i+'.png'));
    let bright=0,dark=0,sum=0,n=0;
    for(let row=y+Math.floor(h/5);row<y+Math.floor(4*h/5);row++){
      for(let col=x+Math.floor(w/3);col<x+Math.floor(2*w/3);col++){
        const index=(row*width+col)*4;
        const value=(rgba[index]+rgba[index+1]+rgba[index+2])/3;
        if(value>110)bright++;
        if(value<70)dark++;
        sum+=value;n++;
      }
    }
    assert.ok(bright>100 && dark>100,'blank or missing cube '+out+' frame '+i);
    if(prev!=null)assert.ok(Math.abs(sum/n-prev)<10,'brightness jump '+out+' frame '+i);
    prev=sum/n;
  }
}
async function track(version,dir,workspace) {
  const out = root+'/'+version+'/'+workspace;
  if(process.argv.includes('--check-live')){
    const {live,poses}=JSON.parse(readFileSync(out+'/result.json','utf8'));
    assert.ok(live.length>1);
    verifyLive(out,live.length,poses[0].clip);
    console.log('PASS',version,workspace,live.length);
    return;
  }
  mkdirSync(out,{recursive:true});
  for(const name of readdirSync(out))if(/^(boot|live|pose)-\d+\.png$/.test(name))unlinkSync(out+'/'+name);
  const save=(name,data)=>writeFileSync(out+'/'+name+'.png',Buffer.from(data,'base64'));
  const s=await serve(path.resolve(dir)),b=await browser();
  try {
    const film=[],live=[];
    let phase='boot';
    await b.call('Page.enable');
    await b.call('Page.addScriptToEvaluateOnNewDocument',{source:'('+init+')()'});
    b.ws.addEventListener('message', e=>{
      const m=JSON.parse(e.data);
      if(m.method!=='Page.screencastFrame') return;
      const {sessionId,data,metadata}=m.params;
      b.call('Page.screencastFrameAck',{sessionId}).catch(()=>{});
      const track=phase==='boot'?film:live;
      save(phase+'-'+track.length,data);
      track.push(metadata.timestamp);
    });
    await b.call('Page.startScreencast',{format:'png',everyNthFrame:1});
    await b.navigate(s.baseUrl+'/index.html?lang=vi&workspace='+workspace,2800);
    await b.evalAsync(`(async()=>{
      for(let i=0;i<300;i++){
        if(window.engine?._rendererReady && window.__STUDIO_INTERACTIVE_MS__ &&
           !document.getElementById('viewport-loading') && (app.currentWorkspace!=='motion' ||
           (window.mocapUI?.videoElement?.readyState>=2 && !mocapUI.videoElement.seeking)))return true;
        await new Promise(r=>setTimeout(r,50));
      }
      throw Error('Studio never painted a ready scene');
    })()`,20000);
    await wait(550);
    await b.call('Page.stopScreencast');
    if(workspace==='motion' && version!=='reference'){
      assert.equal(await b.evalAsync('mocapUI.videoElement.currentTime'),0,'Do not seek on load');
    }
    const info=await b.evalAsync('('+setup+')()',30000);
    assert.equal(info.workspace,workspace);
    assert.ok(film.length>1);
    if(version!=='reference'){
      assert.equal(await b.evalAsync("!!document.getElementById('viewport-loading')"),false);
      assert.ok(info.shifts.reduce((sum,[,n,input])=>input?sum:sum+n,0)<0.1,JSON.stringify(info.shifts));
    }
    if(bootOnly){
      writeFileSync(out+'/result.json',JSON.stringify({info,film},null,2));
      const clip=await b.evalAsync(`(()=>{const r=engine.renderer.domElement.getBoundingClientRect();
        return {x:r.x+r.width*.3,y:r.y+r.height*.25,width:r.width*.4,height:r.height*.5,scale:1}})()`);
      const {data}=await b.call('Page.captureScreenshot',{format:'png',clip});
      const {width,height,rgba}=decodePngRgbaNode(data);
      assertViewportImageValid(analyzeRgbaPixels(width,height,rgba),'first ready frame');
      assert.deepEqual(b.pageErrors,[]);
      console.log(version,workspace,film.length,info.shifts.reduce((a,v)=>a+v[1],0));
      return;
    }
    const poses=[];
    let previous;
    for(let i=1;i<=60;i++){
      const state=await b.evalAsync('pose('+i+')');
      assert.equal(state.counter,String(i));
      assert.ok(Math.abs(state.position-(-.6+1.2*(i-1)/59))<1e-5,JSON.stringify(state));
      if(i>1)assert.deepEqual(state.clip,poses[0].clip);
      const {data}=await b.call('Page.captureScreenshot',{format:'png',clip:state.clip});
      save('pose-'+i,data);
      const {width,height,rgba}=decodePngRgbaNode(data);
      const stats=analyzeRgbaPixels(width,height,rgba);
      assertViewportImageValid(stats,version+'/'+workspace+'/'+i);
      const delta=previous && diffRgbaBuffers(previous,rgba);
      if(delta)assert.ok(delta.changedPixelRatio>0,'frozen pose '+i);
      previous=rgba;
      let diff;
      if(version!==baseline){
        const base=decodePngRgbaNode(readFileSync(root+'/'+baseline+'/'+workspace+'/pose-'+i+'.png').toString('base64'));
        assert.equal(base.width,width);
        assert.equal(base.height,height);
        diff=diffRgbaBuffers(base.rgba,rgba);
      }
      poses.push({...state,stats,delta,diff});
    }
    await wait(500);
    save('final',(await b.call('Page.captureScreenshot',{format:'png'})).data);
    const end=await b.evalAsync('({time:window.mocapUI?.videoElement?.currentTime,shifts})');
    // Continuous playback pass, separate from the one-PNG-per-pose pass.
    // CDP may coalesce frames, so retain the actual sample count.
    phase='live';
    await b.call('Page.startScreencast',{format:'png',everyNthFrame:1});
    await b.evalAsync(`(async()=>{
      for(let i=59;i>=1;i--){
        engine.camera.position.applyAxisAngle(new THREE.Vector3(0,1,0),-.01);
        engine.controls.update();
        timelineEngine.seek(i);
        await new Promise(requestAnimationFrame);
      }
      await new Promise(r=>setTimeout(r,500));
    })()`,30000);
    await b.call('Page.stopScreencast');
    assert.ok(live.length>1);
    verifyLive(out,live.length,poses[0].clip);
    const last=await b.evalAsync('({counter:document.querySelector("#timeline-current-frame").textContent, time:window.mocapUI?.videoElement?.currentTime})');
    assert.equal(last.counter,'1');
    if(workspace==='motion'&&version!=='reference')assert.ok(Math.abs(last.time-1/30)<.00001);
    writeFileSync(out+'/result.json',JSON.stringify({info,film,poses,end,live,last},null,2));
    console.log(version,workspace,'boot',film.length,'live',live.length,'video',end.time,last.time,
      'max diff',Math.max(...poses.map(p=>p.diff?.meanAbsRgbDiff||0)),'shift sum',info.shifts.reduce((a,v)=>a+v[1],0));
    if(workspace==='motion' && version!=='reference')assert.ok(Math.abs(end.time-2)<0.00001);
    for(const {diff} of poses)if(diff)assert.ok(diff.meanAbsRgbDiff<1 && diff.changedPixelRatio<0.01,JSON.stringify(diff));
    assert.deepEqual(b.pageErrors,[]);
  } finally {await b.close();await s.close();}
}
for(const [version,dir] of Object.entries(versions))for(const workspace of ['layout','motion'])await track(version,dir,workspace);
