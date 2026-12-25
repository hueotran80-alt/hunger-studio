// Compare the actual visible canvas during orbit, before any still capture can
// force a refresh. Negative control verifies that the crop contains a shadow.
import {browser,serve,wait} from './helpers/track50-runtime.mjs';
import {decodePngRgbaNode,analyzeRgbaPixels,assertViewportImageValid,diffRgbaBuffers} from './track4/visual_assertions.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';

async function setup(){
  await app._ensureAdvancedSubsystems();
  await engine.rendererReadyPromise;
  const {controls,camera,scene,renderer}=engine;
  const model=await exporter.importGLTF(await (await fetch('/models/LeePerrySmith.glb')).arrayBuffer());
  const map=await new THREE.TextureLoader().loadAsync('/models/Map-COL.jpg');
  map.colorSpace=THREE.SRGBColorSpace;
  sceneManager.clearSelection();
  for(const o of sceneManager.getAllObjects())if(o.name==='Cube')o.visible=false;
  let passes=0;
  model.traverse(o=>{
    if(!o.isMesh)return;
    o.material=new THREE.MeshStandardMaterial({map,roughness:.55});
    o.castShadow=o.receiveShadow=true;
    o.onBeforeShadow=()=>passes++;
  });
  model.position.y+=6;
  model.updateMatrixWorld(true);
  const box=new THREE.Box3().setFromObject(model),center=box.getCenter(new THREE.Vector3());
  const distance=box.getSize(new THREE.Vector3()).y*.61/Math.tan(camera.fov*Math.PI/360);
  controls.target.copy(center);
  window.pose=async(label)=>{
    if(label==='start')controls.dispatchEvent({type:'start'});
    if(label==='refresh')engine.markShadowDirty();
    if(label==='detail')controls.dispatchEvent({type:'end'});
    if(label==='off')model.traverse(o=>{if(o.isMesh)o.castShadow=false});
    camera.position.copy(center).add(new THREE.Vector3(label==='start'?.21:.27,0,1).multiplyScalar(distance));
    controls.update();
    passes=0;
    await new Promise(resolve=>{
      const off=engine.onAfterRender(()=>{off();resolve()});
      engine.requestRender();
    });
    await renderer.backend.device.queue.onSubmittedWorkDone();
    return {passes,nav:engine.viewportGovernor.isNavigating,dpr:renderer.getPixelRatio()};
  };
  const r=renderer.domElement.getBoundingClientRect();
  const size=Math.floor(Math.min(r.width,r.height)*.92);
  return {x:Math.floor(r.x+(r.width-size)/2),y:Math.floor(r.y+(r.height-size)/2),width:size,height:size,scale:1};
}

const out='bench_out/track5/heavy';
mkdirSync(out,{recursive:true});
let detail;
for(const [name,dir] of Object.entries({reference:process.argv[2],dev:'.',dist:'dist'})){
  if(!dir)continue;
  const server=await serve(path.resolve(dir)),b=await browser();
  try{
    await b.call('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:2,mobile:false});
    await b.navigate(server.baseUrl+'/?workspace=layout&lang=en',2200);
    const clip=await b.evalAsync('('+setup+')()',30000);
    const shots={};
    for(const label of ['start','reuse','refresh','detail','off']){
      if(label==='off')await wait(500);
      const state=await b.evalAsync('pose("'+label+'")',15000);
      await wait(label==='detail'?600:150);
      if(label==='start')continue;
      const {data}=await b.call('Page.captureScreenshot',{format:'png',clip});
      const {width,height,rgba}=decodePngRgbaNode(data);
      assertViewportImageValid(analyzeRgbaPixels(width,height,rgba),label);
      shots[label]=rgba;
      writeFileSync(out+'/'+name+'-'+label+'.png',Buffer.from(data,'base64'));
      console.log(name,label,state);
      if(label==='reuse'&&name!=='reference')assert.ok(state.nav&&state.passes===0);
      if(label==='refresh')assert.ok(state.nav&&state.passes>0);
      if(label==='detail')assert.equal(await b.evalAsync('!engine.viewportGovernor.isNavigating && engine.renderer.getPixelRatio()===engine._getViewportPixelRatio()'),true);
    }
    detail??=shots.detail;
    const changed=(a,b)=>diffRgbaBuffers(a,b).changedPixelRatio;
    const reuse=changed(shots.reuse,shots.refresh),rest=changed(detail,shots.detail),off=changed(shots.detail,shots.off);
    console.log(name,{reuse,rest,off});
    assert.ok(off>.001);
    assert.ok(Buffer.from(shots.reuse).equals(shots.refresh));
    assert.ok(Buffer.from(detail).equals(shots.detail));
    assert.deepEqual(b.pageErrors,[]);
  }finally{await b.close();await server.close()}
}
