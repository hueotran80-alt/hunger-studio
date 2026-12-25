// Chromium WebGPU. Mutate only the optional cache response, never the renderer.
import {browser} from './helpers/track50-runtime.mjs';
import {startStaticTestServer} from './helpers/chrome-cdp-harness.mjs';
import {assertViewportImageValid,analyzeRgbaPixels,decodePngRgbaNode} from './track4/visual_assertions.mjs';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

async function capture() {
  for(let i=0;i<250&&!window.mocapUI;i++)await new Promise(r=>setTimeout(r,40));
  await engine.rendererReadyPromise;
  const manager=engine.environmentStudio;
  const texture=manager._pmremTargetCache.get('studio-softbox')?.texture;
  if(!engine._rendererReady||!texture?.isPMREMTexture||!renderer.backend.isWebGPUBackend)throw Error('Missing GPU lighting');
  const cached=!manager.pmremGenerator;
  const root=sceneManager.rootContainer;
  const mesh=new THREE.Mesh(new THREE.SphereGeometry(1.55,48,24),
    new THREE.MeshStandardMaterial({roughness:.22,metalness:1,color:0xe5c8a2}));
  mesh.position.set(3,1,0);
  root.add(mesh);
  const shot=()=>engine.rasterRenderer.captureStill(engine.scene,engine.camera,{width:640,height:360});
  const before=shot();
  const raw=engine.scene.userData.rawEnvironmentSource.image.data;
  manager._hdriHalfFloatCache.delete('studio-softbox');
  manager.setHdriPreset('studio-softbox',true);
  const live=engine.scene.userData.rawEnvironmentSource.image.data;
  if(raw===live || raw.length!==live.length || !live.every((v,i)=>v===raw[i]))throw Error('Raw HDR changed');
  const after=shot();
  manager.setHdriPreset('golden-sunset');
  return {cached,before,after,other:shot()};
}

const out='bench_out/track5/lighting';
mkdirSync(out,{recursive:true});
const damaged=readFileSync('js/render/softbox.bin');
damaged[damaged.length>>1]^=1;
let hits=0;
for(const [version,dir] of [['dev','.'],['dist','dist']]){
  for(const scenario of ['normal','missing','damaged','stalled']){
    let calls=0;
    const server=await startStaticTestServer({rootDir:path.resolve(dir),onRequest(req,res){
      if(req.url.startsWith('/api/')){res.setHeader('Content-Type','application/json');res.end('{}');return true}
      if(!/\/softbox(-[\w-]+)?\.bin$/.test(req.url))return false;
      calls++;
      if(scenario==='normal')return false;
      if(scenario==='missing'){res.writeHead(404);res.end()}
      if(scenario==='damaged')res.end(damaged);
      // A stalled request is held until the application cancels it.
      return true;
    }});
    const b=await browser();
    try{
      await b.navigate(server.baseUrl+'/index.html?workspace=motion&lang=vi',1800);
      const result=await b.evalAsync('('+capture+')()',30000);
      const {cached,before,after,other}=result;
      assert.equal(calls,1);
      if(scenario!=='normal')assert.equal(cached,false);
      if(cached)hits++;
      const buf=Buffer.from(before.split(',')[1],'base64');
      const {width,height,rgba}=decodePngRgbaNode(buf);
      assertViewportImageValid(analyzeRgbaPixels(width,height,rgba),version+' '+scenario);
      assert.ok(before===after,'lighting differs from local recomputation');
      assert.ok(other!==after,'changing HDR preset had no effect');
      assert.deepEqual(b.pageErrors,[]);
      writeFileSync(out+'/'+version+'-'+scenario+'.png',buf);
      console.log(version,scenario,cached?'cached':'generated','identical');
    }finally{await b.close();await server.close()}
  }
}
assert.ok(hits>0,'Neither normal load used the cache. Fast path unverified.');
