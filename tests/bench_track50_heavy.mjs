// Serial paired comparison. Camera poses are stepped only after a real draw.
import {browser,serve} from './helpers/track50-runtime.mjs';
import {decodePngRgbaNode,analyzeRgbaPixels,assertViewportImageValid} from './track4/visual_assertions.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

async function sceneTest(shots, density) {
  await app._ensureAdvancedSubsystems();
  await engine.rendererReadyPromise;
  const {renderer:r,controls,camera,scene,viewportGovernor:g}=engine;
  const queue=r.backend.device.queue;
  const model=await exporter.importGLTF(await (await fetch('/models/LeePerrySmith.glb')).arrayBuffer());
  const map=await new THREE.TextureLoader().loadAsync('/models/Map-COL.jpg');
  map.colorSpace=THREE.SRGBColorSpace;
  sceneManager.clearSelection();
  let geo;
  model.traverse(o=>{if(o.isMesh)geo=o.geometry});
  for(const o of sceneManager.getAllObjects())o.visible=false;
  const group=new THREE.Group();
  scene.add(group);
  const shape=geo.clone();
  shape.center();shape.computeBoundingBox();
  const scale=1.75/shape.boundingBox.getSize(new THREE.Vector3()).y;
  const mats=[{map},{metalness:1,color:0xe2ad70},{roughness:.14,color:0x2366a0},
    {roughness:.65,color:0xe0e0e0},{metalness:.7,roughness:.12,color:0xc0dff0},{map,roughness:.37}]
    .map(options=>new THREE.MeshStandardMaterial(options));
  const columns=8*density,rows=6*density;
  for(let i=0;i<columns*rows;i++){
    const o=new THREE.Mesh(shape,mats[i%6]);
    o.scale.setScalar(scale/density);
    o.position.set((i%columns-(columns-1)/2)*1.94,1,(Math.floor(i/columns)-(rows-1)/2)*1.7).divideScalar(density);
    o.rotation.y=(i%5-2)*.22;
    o.castShadow=o.receiveShadow=true;
    group.add(o);
  }
  const floor=new THREE.Mesh(new THREE.BoxGeometry(19,.2,13),mats[3]);
  floor.position.y=-.1;floor.receiveShadow=true;group.add(floor);
  const key=scene.getObjectByName('KeyLight');
  let shadows=0, rendered=0;
  floor.onBeforeRender=(_r,_s,c)=>{if(c===camera)rendered++};
  group.children[15].onBeforeShadow=()=>shadows++;
  controls.target.set(0,.4,0);
  function pose(a){
    camera.position.set(14*Math.sin(a),7,14*Math.cos(a));
    controls.update();
    engine.requestRender();
  }
  const now=()=>performance.now();
  const frame=()=>new Promise(resolve=>{const off=engine.onAfterRender(()=>{off();resolve(now())})});
  const at=async a=>{const f=frame();pose(a);return f};
  engine.markShadowDirty();
  await at(.22);await queue.onSubmittedWorkDone();
  const shot=()=>engine.rasterRenderer.captureStill(scene,camera,{width:960,height:540});
  const before=shots?shot():null;
  const series=[];
  for(let gesture=0;gesture<2;gesture++){
    controls.dispatchEvent({type:'start'});
    if(!g.isNavigating)throw Error('Navigation disabled');
    const moving=r.getPixelRatio();
    let prev=await at(.21);
    const start=prev,intervals=[],completion=[],draws=[],submit=[],pending=[];
    const saved=engine._render;
    engine._render=function(...args){
      const t=now();
      try{return saved.apply(this,args)}finally{submit.push(now()-t)}
    };
    shadows=0;
    for(let i=0;i<60;i++){
      rendered=0;
      const t=await at(.21+.57*Math.sin((i+1)*.08));
      intervals.push(t-prev);prev=t;draws.push(rendered);
      pending.push(queue.onSubmittedWorkDone().then(()=>completion.push(now()-t)));
    }
    engine._render=saved;
    const endShadows=shadows;
    const release=now();
    controls.dispatchEvent({type:'end'});
    await Promise.all(pending);
    const drain=now()-start;
    while(g.isNavigating&&now()-release<4000)await new Promise(requestAnimationFrame);
    await at(.22);await queue.onSubmittedWorkDone();
    series.push({gesture,moving,full:r.getPixelRatio(),intervals,completion,draws,submit,drain,
      recovery:now()-release,shadows:endShadows,stats:g.stats?.()});
    if(g.isNavigating||r.getPixelRatio()!==engine._getViewportPixelRatio())throw Error('Stuck at lower resolution');
  }
  const after=shots?shot():null;
  controls.dispatchEvent({type:'start'});
  await at(.23);await at(.24);
  shadows=0;
  group.children[15].position.y+=.4;
  await at(.25);
  if(!shadows)throw Error('Stale caster shadow');
  shadows=0;
  key.position.x+=1;
  await at(.26);
  if(!shadows||!key.shadow.autoUpdate)throw Error('Stale light shadow');
  controls.dispatchEvent({type:'end'});
  return {triangles:shape.index.count/3*columns*rows,series,before,after};
}
const density=Number(process.env.TRACK50_DENSITY||1);
assert.ok([1,2].includes(density));
const [label,reference,current,pairs='1',offset='0']=process.argv.slice(2);
assert.match(label,/^[\w-]+$/);
assert.ok(Number.isInteger(+pairs)&&+pairs>0 && Number.isInteger(+offset)&&+offset>=0);
const out='bench_out/track5/heavy';
mkdirSync(out,{recursive:true});
const rows=[];
let referencePixels;
const p95=a=>+a.slice().sort((x,y)=>x-y)[Math.ceil(a.length*.95)-1].toFixed(2);
for(let i=0;i<Number(pairs);i++){
  const builds=Object.entries({reference,current});
  if((i+Number(offset))%2)builds.reverse();
  for(const [version,dir] of builds){
    if(!dir)continue;
    const server=await serve(path.resolve(dir));
    const b=await browser();
    try{
      await b.call('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:2,mobile:false});
      await b.navigate(server.baseUrl+'/?workspace=layout&lang=en',2200);
      const row=await b.evalAsync('('+sceneTest+')('+(i===0)+','+density+')',120000);
      assert.deepEqual(b.pageErrors,[]);
      assert.ok(row.triangles>800000*density*density);
      for(const k of ['before','after']){
        if(row[k]){
          const buf=Buffer.from(row[k].split(',')[1],'base64');
          const {width,height,rgba}=decodePngRgbaNode(buf);
          assertViewportImageValid(analyzeRgbaPixels(width,height,rgba),k);
          referencePixels??=rgba;
          assert.ok(Buffer.from(referencePixels).equals(Buffer.from(rgba)), 'Detail pixels changed');
          writeFileSync(out+'/'+label+'-'+version+'-'+k+'.png',buf);
        }
        delete row[k];
      }
      for(const s of row.series){
        assert.equal(s.intervals.length,60);
        assert.equal(s.completion.length,60);
        assert.ok(s.draws.every(n=>n>0));
        if(version==='current')assert.equal(s.shadows,0);
        console.log(i,version,s.gesture,s.moving,s.full,s.shadows,p95(s.intervals),p95(s.submit),p95(s.completion),Math.round(s.drain),Math.round(s.recovery));
      }
      rows.push({...row,i:i+Number(offset),version});
      writeFileSync(out+'/'+label+'.json',JSON.stringify(rows));
    }finally{await b.close();await server.close()}
  }
}
