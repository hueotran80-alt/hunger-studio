import {browser,serve} from './helpers/track50-runtime.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {decodePngRgbaNode,analyzeRgbaPixels,assertViewportImageValid} from './track4/visual_assertions.mjs';
const [, ,dir='dist',label='quality',mode='webgpu',...args]=process.argv;
assert.match(label,/^[\w-]+$/);
assert.ok(['webgpu','rust'].includes(mode));
const samples=args.length?args.map(Number):[16,32];
assert.ok(samples.every(n=>Number.isInteger(n)&&n!==0));
if(process.env.TRACK50_BEFORE || process.env.TRACK50_REFERENCE){
 assert.ok(samples.includes(16)&&samples.includes(32),'both fresh renders required');
 for(const dir of [process.env.TRACK50_BEFORE,process.env.TRACK50_REFERENCE]){
  assert.ok(dir&&dir!==label&&/^[\w-]+$/.test(dir));
 }
}
const uhd=process.env.TRACK50_UHD==='1';
if(uhd)assert.ok(mode==='webgpu'&&!process.env.TRACK50_BEFORE);
const [w,h,segments]=uhd?[3840,2160,Number(process.env.TRACK50_SEGMENTS||32)]:[192,128,32];
const out='bench_out/track5/fix/'+label;
fs.mkdirSync(out,{recursive:true});
async function setup(width,height,segments){
  for(let i=0;i<300&&!window.app?._advancedLoaded;i++)await new Promise(r=>setTimeout(r,50));
  await engine.rendererReadyPromise;
  const root=sceneManager.rootContainer;
  for(const p of [root,engine.lights.group])for(const obj of p.children)obj.visible=false;
  engine.scene.background=new THREE.Color(.025,.025,.025);
  engine.scene.environment=null;engine.scene.userData.rawEnvironmentSource=null;
  function mesh(g,mat,x,y,z){
    const o=new THREE.Mesh(g,new THREE.MeshPhysicalMaterial(mat));
    o.position.set(x,y,z);root.add(o);return o;
  }
  const plane=(w,h,m,...xyz)=>mesh(new THREE.PlaneGeometry(w,h),m,...xyz);
  plane(10,10,{color:0xbcc3d2,roughness:.53},0,0,0).rotation.x=-Math.PI/2;
  plane(10,6,{color:0x8892a8},0,3,-2);
  plane(6,6,{color:0x8a3931},-3,3,0).rotation.y=Math.PI/2;
  mesh(new THREE.SphereGeometry(.85,segments,segments/2),{color:0xffbe71,metalness:1,roughness:.19},-1,.86,0);
  mesh(new THREE.SphereGeometry(.82,segments,segments/2),{color:0xf1ffff,transmission:1,ior:1.5,roughness:.05},1,.83,.05);
  for(let i=0;i<7;i++)mesh(new THREE.BoxGeometry(.07,1.8,.08),{color:0x141a22},.5+i*.17,.9,-1.4);
  const lamp=plane(1.6,.8,{color:0,emissive:0xffefdc,emissiveIntensity:8},-.65,3.5,0);
  lamp.rotation.x=Math.PI/2;
  const key=new THREE.PointLight(0xfff1df,14);key.position.set(-1.4,3.1,1.2);root.add(key);
  const camera=new THREE.PerspectiveCamera(35,width/height,.1,100);
  camera.position.set(0,1.8,5.2);camera.lookAt(0,.9,0);camera.updateMatrixWorld(true);
  root.updateMatrixWorld(true);
  window.renderFixture=async(engine,samples,denoise,interactive)=>{
    const previews=[];
    let done=0;
    const hooks=interactive?{
      onProgress:(_,n)=>{done=n},
      onPreview:url=>previews.push([done,url.startsWith('data:image/png;base64,')])
    }:{};
    const r=await app.pathTraceRender.render({...hooks,engine,width,height,denoise,samples,threads:2,camera,tonemap:'agx'});
    return {previews,ms:r.ms,queue:app.pathTraceRender._webgpuTracer?._lastSchedulerStats,w:r.renderWidth,h:r.renderHeight,scaled:r.upscaled,triangles:r.triangleCount,engine:r.engine,denoise:r.denoised,url:r.dataUrl};
  };
  return !!app.pathTraceRender;
}
const s=await serve(path.resolve(dir)),b=await browser();
try{
 await b.navigate(s.baseUrl+'/index.html?lang=vi',2000);
 assert.ok(await b.evalAsync('('+setup+')('+[w,h,segments]+')',30000));
 for(const n of samples){
  const t=Date.now();
  const r=await b.evalAsync('renderFixture("'+mode+'",'+Math.abs(n)+','+(n>0)+','+(process.env.TRACK50_PROGRESS==='1')+')',uhd?2700000:240000);
  assert.equal(r.engine,mode);assert.equal(r.denoise,n>0);
  const buf=Buffer.from(r.url.split(',')[1],'base64');
  const {width,height,rgba}=decodePngRgbaNode(buf);
  assert.equal(width,w);assert.equal(height,h);
  if(uhd){
   assert.deepEqual([r.w,r.h,r.scaled],[w,h,false]);
   if(process.env.TRACK50_PROGRESS==='1' && Math.abs(n)>1){
     assert.ok(r.previews.length && r.previews.every(([done,valid])=>done>0 && done<Math.abs(n) && valid));
    }
    console.log({w,h,segments,previews:r.previews,triangles:r.triangles,ms:r.ms,queue:r.queue});
  }
  assertViewportImageValid(analyzeRgbaPixels(width,height,rgba),mode);
  fs.writeFileSync(out+'/'+mode+n+'.png',buf);
  console.log(mode,n,Date.now()-t);
 }
 assert.deepEqual(b.pageErrors,[]);
}finally{await b.close();await s.close()}

// Optional paired quality gate. Reference is the same scene with denoising off.
// TRACK50_BEFORE=before TRACK50_REFERENCE=reference node tests/test_track50_quality.mjs dist current webgpu 16 32
if(process.env.TRACK50_BEFORE || process.env.TRACK50_REFERENCE){
 const load=(dir,n)=>decodePngRgbaNode(fs.readFileSync(path.join('bench_out/track5/fix',dir,mode+n+'.png'))).rgba;
 const ref=load(process.env.TRACK50_REFERENCE,-512);
 function measure(pixels,inside){
  let count=0,error=0,sum=0,square=0;
  for(let y=0;y<128;y++)for(let x=0;x<192;x++)if(inside(x,y)){
   for(let c=0;c<3;c++){
    const i=4*(192*y+x)+c;
    count++;error+=Math.abs(ref[i]-pixels[i]);sum+=pixels[i];square+=pixels[i]**2;
   }
  }
  return {mae:error/count,contrast:Math.sqrt(square/count-(sum/count)**2)};
 }
 const glass=(x,y)=>(x-137)**2+(y-69)**2<27**2;
 const metal=(x,y)=>(x-55)**2+(y-68)**2<27**2;
 const lines=(x,y)=>y>29&&y<36&&x>115&&x<145;
 for(const n of [16,32]){
  const before=load(process.env.TRACK50_BEFORE,n),now=load(label,n);
  for(const [region,mask] of Object.entries({glass,metal,lines,full:()=>true})){
   const a=measure(before,mask),b=measure(now,mask),target=measure(ref,mask);
   console.log(n,region,a,b,target);
   if(region==='glass')assert.ok(b.mae<a.mae && b.contrast>=target.contrast*.95);
   if(region==='metal')assert.ok(b.mae<=a.mae+.1);
   if(region==='lines')assert.ok(b.contrast>=a.contrast*.99 && b.mae<=a.mae+.1);
   if(region==='full')assert.ok(b.mae<=a.mae+.05);
  }
 }
}
