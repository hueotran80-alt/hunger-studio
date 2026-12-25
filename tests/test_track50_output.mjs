// Test real WebGPU canvas readback during navigation at emulated Retina density.
import {browser,serve} from './helpers/track50-runtime.mjs';
import {decodePngRgbaNode,analyzeRgbaPixels,assertViewportImageValid,diffRgbaBuffers} from './track4/visual_assertions.mjs';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';

async function test(){
  await app._ensureAdvancedSubsystems();
  await engine.rendererReadyPromise;
  const g=engine.viewportGovernor,r=engine.rasterRenderer;
  const read=()=>r.captureStill(engine.scene,engine.camera,{width:480,height:270});
  const dpr=()=>engine.renderer.getPixelRatio();
  const original=new THREE.SphereGeometry(.55,24,16);
  const proxy=new THREE.BoxGeometry(.2,.2,.2);
  const model=new THREE.Mesh(original,new THREE.MeshStandardMaterial({color:0xfc562d}));
  model.position.set(3,1.5,0);
  engine.scene.add(model);
  const idle=read(),full=dpr();
  model.geometry=proxy;
  Object.assign(model.userData,{_autoLodGeoms:[original,proxy,proxy],_autoLodTier:2,_origCastShadow:false});
  engine.lodManager.managedRoots.add(model);
  let usedOriginal=false;
  model.onBeforeRender=()=>{usedOriginal=model.geometry===original};

  const controls=engine.controls;
  controls.dispatchEvent({type:'start'});
  const moving=dpr();
  const shot=read();
  const pinned=usedOriginal&&model.geometry===proxy&&model.userData._autoLodTier===2;
  controls.dispatchEvent({type:'end'});
  const restored=dpr();
  const normal=g.getEffectiveLodBias();
  controls.dispatchEvent({type:'start'});
  controls.dispatchEvent({type:'end'});
  for(let i=0;i<8;i++){
    await new Promise(res=>setTimeout(res,45));
    controls.dispatchEvent({type:'change'});
  }
  const afterDamping=dpr();
  const old=r.renderFrame;
  let failed=false;
  try{
    g.beginInteraction();
    r.renderFrame=()=>{throw new Error('fixture')};
    read();
  }catch(err){failed=err.message==='fixture'}
  finally{r.renderFrame=old}
  const rolledBack=model.geometry===proxy&&model.userData._autoLodTier===2;
  const recovered=read();
  model.geometry=original.clone();
  const modifier=model.geometry;
  read();
  const subdiv=model.geometry===modifier&&!usedOriginal;
  engine.lodManager.managedRoots.delete(model);
  engine.scene.remove(model);
  await new Promise(resolve=>{
    const remove=engine.onAfterRender(()=>{remove();resolve()});
    engine.requestRender();
  });
  await engine.renderer.backend?.device?.queue?.onSubmittedWorkDone();
  return {pinned,rolledBack,subdiv,full,moving,restored,afterDamping,normal,failed,end:dpr(),idle,shot,recovered};
}
for(const [version,dir] of [['dev','.'],['dist','dist']]){
 const s=await serve(path.resolve(dir)),b=await browser();
 try{
  await b.call('Emulation.setDeviceMetricsOverride',{width:1280,height:720,deviceScaleFactor:2,mobile:false});
  await b.navigate(s.baseUrl+'/index.html?lang=vi',3500);
  const {idle,shot,recovered,...stats}=await b.evalAsync('('+test+')()',45000);
  console.log(version,stats);
  assert.ok(stats.pinned&&stats.rolledBack&&stats.subdiv);
  assert.equal(stats.full,1.5);
  assert.ok(stats.moving<=1 && stats.failed && stats.normal===1);
  for(const key of ['restored','afterDamping','end'])assert.equal(stats[key],stats.full,key);
  const out='bench_out/track5/output/'+version;
  mkdirSync(out,{recursive:true});
  let first;
  for(const [key,url] of Object.entries({idle,shot,recovered})){
    const buf=Buffer.from(url.split(',')[1],'base64');
    writeFileSync(out+'/'+key+'.png',buf);
    const {width,height,rgba}=decodePngRgbaNode(buf);
    assert.equal(width,480);assert.equal(height,270);
    assertViewportImageValid(analyzeRgbaPixels(width,height,rgba),key);
    if(first){
      const delta=diffRgbaBuffers(first,rgba);
      console.log(key,delta.meanAbsRgbDiff,delta.changedPixelRatio);
      assert.ok(delta.meanAbsRgbDiff<1 && delta.changedPixelRatio<.01);
    }
    first??=rgba;
  }
  writeFileSync(out+'/studio.png',Buffer.from((await b.call('Page.captureScreenshot',{format:'png'})).data,'base64'));
  assert.deepEqual(b.pageErrors,[]);
 }finally{await b.close();await s.close()}
}
