// Browser regressions for the studio audit. Use --wbs=.../interior.wbs for
// the original room, otherwise create an independent local fixture in Chromium.
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {launchCdpBrowser} from './helpers/chrome-cdp-harness.mjs';
import {servePython,wait} from './helpers/track50-runtime.mjs';
import {restForGpu} from './helpers/track50-cooldown.mjs';
import {verifyShadowCache,verifyRoomShadows,verifyRoomOptics} from './helpers/room-optics.mjs';
import {inspectPointShadows} from './helpers/point-shadow-depth.mjs';
import {decodePngRgbaNode} from './track4/visual_assertions.mjs';

const real = process.argv.includes('--real-gpu');
const webgl = !real || process.argv.includes('--webgl2');
const stage = process.argv.includes('dev') ? 'dev' : 'dist';
const room = process.argv.find(s=>s.startsWith('--wbs='))?.slice(6);
const points = process.argv.find(s=>s.startsWith('--profile-points='))?.split('=')[1];
const out = process.env.STUDIO_SHOTS;
if (out) mkdirSync(out,{recursive:true});
if (real) await restForGpu();
const server = await servePython(stage==='dev'?'.':(process.env.CANDIDATE_DIST || 'dist'));
let b;
const ev = expr => b.evalAsync(expr,30000);
const run = fn => ev('('+fn+')()');
const until = async (expr) => {
  for(let i=0;i<100;i++){ if(await ev('Boolean('+expr+')')) return; await wait(100); }
  throw Error('Timeout: '+expr);
};
async function open() {
  await b.navigate(server.baseUrl+'/?workspace=layout&lang=en',400);
  await until('window.app?._advancedLoaded && window.inspector && window.modelingSuite && engine._rendererReady && document.querySelector(".scrub-input")');
  await ev('engine.rendererReadyPromise.then(()=>true)');
  const [isGL,adapter]=await run(()=>{
    const {backend}=engine.renderer;
    if(!backend.isWebGLBackend)return [false,backend.device?.adapterInfo?.vendor];
    const gl=backend.gl, dbg=gl.getExtension('WEBGL_debug_renderer_info');
    return [true,dbg && gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)];
  });
  assert.equal(isGL,webgl,JSON.stringify(adapter));
  if(real) assert.ok(adapter && !/^(google|unknown)$|swiftshader|llvmpipe|software/i.test(adapter), 'hardware required: '+adapter);
  console.log(stage,webgl?'WebGL2':'WebGPU',adapter||'');
}
async function screenshot(name) {
  const buffer=Buffer.from((await b.call('Page.captureScreenshot',{format:'png'})).data,'base64');
  if(out) writeFileSync(join(out,name+'.png'),buffer);
  return decodePngRgbaNode(buffer);
}
async function click(selector) {
  const [x,y,hit]=await ev(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});const r=el.getBoundingClientRect();
    const x=r.x+r.width/2,y=r.y+r.height/2;return [x,y,el.contains(document.elementFromPoint(x,y))]})()`);
  assert.ok(hit,selector+' is hidden at '+x+','+y);
  for(const type of ['mousePressed','mouseReleased']) await b.call('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
}
async function edit(prop,axis,value,key='Enter') {
  const selector = '[data-prop="'+prop+'"][data-axis="'+axis+'"] .scrub-input';
  await until('document.querySelector('+JSON.stringify(selector)+')');
  await ev(`document.querySelector('${selector}').focus()`);
  await until('document.activeElement.selectionStart===0 && document.activeElement.selectionEnd===document.activeElement.value?.length');
  await b.call('Input.insertText',{text:String(value)});
  await keyPress(key);
}
async function keyPress(key){
  const code={Enter:13,Tab:9,Escape:27,F9:120}[key];
  for(const type of ['keyDown','keyUp']) await b.call('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code});
}
async function box() {
  await until(`(()=>{const o=sceneManager.getActiveObject(), s=engine.selectionBox;
    const expected=new THREE.Box3().setFromObject(o,true);
    return s.visible && s.box.min.distanceTo(expected.min)<1e-5 && s.box.max.distanceTo(expected.max)<1e-5})()`);
  return ev('engine.selectionBox.box.getSize(new THREE.Vector3).toArray().map(v=>+v.toFixed(5))');
}
async function inspector() {
  await run(()=>{window.subject=modelingSuite.spawnPrimitive('cube');});
  await until('window.inspector.targetObject===subject && document.querySelector("#mat-color-input")');
  await wait(150);
  for (const [p,a,v] of [['dim','x',3],['dim','y',1],['dim','z',2],['pos','x',5],['rot','y',90]]) await edit(p,a,v);
  assert.deepEqual(await box(),[2,1,3]);
  const count=await ev('sceneManager.undoStack.length');
  await edit('dim','x','4');
  assert.deepEqual(await box(),[2,1,4]);
  assert.equal(await ev('sceneManager.undoStack.length'),count+1);
  await ev('sceneManager.undo();true');
  assert.deepEqual(await box(),[2,1,3]);
  await ev('sceneManager.redo();true');
  assert.deepEqual(await box(),[2,1,4]);
  const revision=await ev('sceneManager.revision');
  await edit('pos','x',8,'Escape');
  assert.equal(await ev('sceneManager.revision'),revision);
  assert.equal(await ev('subject.position.x'),5);
  assert.equal(await ev('sceneManager.undoStack.length'),count+1);
  await edit('dim','y','0');
  assert.deepEqual(await box(),[2,1,4]);
  await edit('dim','y','10mm');
  assert.deepEqual(await box(),[2,.01,4]);
  await ev('sceneManager.undo();true');
  assert.deepEqual(await box(),[2,1,4]);
  await edit('dim','y','-2');
  assert.deepEqual(await box(),[2,1,4]);
  const glb=await run(async()=>{
    const {buffer}=await app.exporter.exportGLTF(subject,{download:false,quiet:true});
    const {GLTFLoader}=await app.exporter._loadAddon('loaders/GLTFLoader.js');
    const {scene}=await new GLTFLoader().parseAsync(buffer,'');
    return new THREE.Box3().setFromObject(scene,true).getSize(new THREE.Vector3()).toArray().map(v=>+v.toFixed(4));
  });
  assert.deepEqual(glb,[2,1,4]);
  await edit('pos','x','0','Tab');
  await wait(130);
  assert.equal(await ev('subject.position.x'),0);
  assert.equal(await ev('document.activeElement.closest(".scrub-input-wrap")?.dataset.axis'),'y');
  await keyPress('Escape');
  console.log('PASS local dimensions, GLB, selected world bounds, undo/redo, Esc, Tab');
  const rowsFit=await run(()=>['mat-roughness','mat-metalness'].every(id=>{
    const row=document.getElementById(id).closest('.prop-row');
    return row.scrollWidth<=row.clientWidth+1 && row.querySelector('input').getBoundingClientRect().width>0;
  }));
  assert.ok(rowsFit,'Quick PBR value or pin is outside its row');
  await run(()=>{
    subject.material.color.setRGB(.247,.109,.035);
    for (const [id,v] of [['mat-color-input','#9a7752'],['mat-roughness','.78'],['mat-metalness','0']]) {
      const f=document.getElementById(id);f.value=v;
      for(const event of ['input','change']) f.dispatchEvent(new Event(event,{bubbles:true}));
    }
    window.oldMat=subject.material;
    document.querySelector('#btn-insp-open-full-material').click();
  });
  await until('document.querySelector(".prop-tab-btn.active[data-tab=material]") && document.querySelector("#mat-roughness")');
  assert.deepEqual(await ev('[subject.material===oldMat,oldMat.color.getHexString(),oldMat.roughness,oldMat.metalness,!!oldMat.userData.isDefaultClay,!!document.querySelector("#btn-create-mat")]'),[true,'9a7752',.78,0,false,false]);
  await ev('sceneManager.undo();sceneManager.undo();true');
  assert.equal(await ev('!!subject.material.userData.isDefaultClay'),true);
  assert.deepEqual(await ev('subject.material.color.toArray()'),[.247,.109,.035],'Undo quantized linear RGB');
  await ev('sceneManager.redo();sceneManager.redo();true');
  assert.deepEqual(await ev('[subject.material.color.getHexString(),subject.material.roughness,subject.material.userData.isDefaultClay]'),['9a7752',.78,false]);
  console.log('PASS Quick PBR preserves material identity, values and undo/redo');
  await run(()=>{
    document.querySelector('[data-tab=object].prop-tab-btn').click();
    const p=modelingSuite.spawnPrimitive('cylinder');
    window.stale=document.querySelector('#blender-last-op-panel [data-pos=y]');
    window.previous=p;
    sceneManager.select(subject);
  });
  await keyPress('F9');
  assert.deepEqual(await run(()=>{
    const y=previous.position.y;
    stale.value='12';stale.dispatchEvent(new Event('input'));
    return [previous.position.y===y,!!modelingSuite.lastOp,document.getElementById('blender-last-op-panel').offsetHeight];
  }),[true,false,0]);
  await run(()=>{
    modelingSuite.spawnPrimitive('cube');
    const select=document.getElementById('viewport-mode');select.value='edit';select.dispatchEvent(new Event('change'));
  });
  await until('app.editMode.isActive && document.getElementById("btn-mode-edge").offsetHeight');
  await wait(220);
  const shading = await ev('app.currentShadingMode');
  await screenshot('edit');
  for(const mode of ['edge','face','vertex']){
    await click('#btn-mode-'+mode);
    assert.deepEqual(await ev('[app.editMode.selectionMode,app.currentShadingMode,!!modelingSuite.lastOp]'),[mode,shading,false]);
  }
  await ev('app.editMode.exit();true');
  console.log('PASS stale F9 and visible Edit mode buttons independent from shading');
}
// Sample the actual compositor image and decoded downloads independently.
// The room is viewed from outside its teal wall. The generated project has
// a large red textured mesh against a neutral background.
function verifyPixels(image,rect,label,expected) {
  const [x,y,w,h]=rect;
  let hits=0,total=0;
  const colors = new Set();
  for(let j=.10;j<.91;j+=.01) for(let i=.15;i<.86;i+=.01){
    const idx=(Math.floor(y+j*h)*image.width+Math.floor(x+i*w))*4;
    const [r,g,b,a]=image.rgba.subarray(idx,idx+4);
    if (a>190 && (room ? g>r+10 && b>r+10 && Math.abs(g-b)<18 : r>g+50 && r>b+50)) hits++;
    colors.add((r<<16)|(g<<8)|b);
    total++;
  }
  const ratio=hits/total;
  console.log(label, colors.size, 'colors,', (ratio*100).toFixed(2)+'% marker');
  assert.ok(colors.size>8, label+' is flat');
  if(expected) assert.ok(ratio>.015,label+' missing scene content');
  else if(expected===false) assert.ok(ratio<.015,label+' still contains previous scene');
  return ratio;
}
async function visible(name,expected) {
  const bounds=await ev('engine.renderer.domElement.getBoundingClientRect().toJSON()');
  const image=await screenshot(name);
  return verifyPixels(image,[bounds.x,bounds.y,bounds.width,bounds.height],name,expected);
}
async function fixture(){
  return run(async()=>{
    const canvas=document.createElement('canvas');
    canvas.width=canvas.height=32;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='#ff1212';ctx.fillRect(0,0,32,32);
    ctx.fillStyle='#aa0000';ctx.fillRect(0,0,16,16);
    const obj=sceneManager.getAllObjects().find(o=>o.name==='Cube');
    obj.name='Red tile';
    obj.material=new THREE.MeshPhysicalMaterial({map:new THREE.CanvasTexture(canvas),emissive:0x770000,transmission:.03});
    obj.scale.setScalar(1.7);
    const light=new THREE.PointLight(0xffffff,10);
    light.position.set(3,4,0);
    sceneManager.addObject(light);
    engine.rasterRenderer.setPreset('studio');
    const {blob}=await app.exporter.exportProjectPackage({download:false});
    return new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result.split(',')[1]);
      reader.onerror=reject;
      reader.readAsDataURL(blob);
    });
  });
}
async function verifyFailure(){
  const result=await run(async()=>{
    const r=engine.renderer,canvas=r.domElement,encode=canvas.toDataURL,c=engine.camera;
    const bg=engine.scene.background,target=r.getRenderTarget();
    const state=()=>[canvas.width,canvas.height,r.getPixelRatio(),r.getClearAlpha(),r.getScissorTest(),
      ...r.getScissor(new THREE.Vector4()).toArray(),...r.getViewport(new THREE.Vector4()).toArray(),
      ...c.projectionMatrix.elements,engine.scene.background===bg,r.getRenderTarget()===target,engine.selectionBox.visible];
    const before=state();
    let error;
    canvas.toDataURL=()=>{throw new Error('encoder fault')};
    try{await app.exporter.captureRenderPNG({transparent:true,scale:.5,download:false})}
    catch(e){error=e.message}
    finally{canvas.toDataURL=encode}
    return {before,after:state(),error};
  });
  assert.equal(result.error,'encoder fault');
  assert.deepEqual(result.after,result.before);
}
async function capture(id,name=id) {
  const [w,h]=await ev(`(()=>{
    const canvas=engine.renderer.domElement;
    window.png=null;
    document.getElementById('${id}').click();
    return [canvas.clientWidth*2,canvas.clientHeight*2];
  })()`);
  await until('window.png');
  const bytes=Buffer.from(await ev('window.png'),'base64');
  if(out)writeFileSync(join(out,name+'.png'),bytes);
  const image=decodePngRgbaNode(bytes);
  assert.deepEqual([image.width,image.height],[w,h]);
  verifyPixels(image,[0,0,w,h],name,name===id ? true : null);
  return image;
}
async function frames(){
  let payload;
  if(!room){
    payload=await fixture();
    await ev('app.projectSession.replaced();true');
    await b.navigate('about:blank',100);
    await open();
  }
  await wait(350);
  await visible('initial',false);
  if(room){
    const root=(await b.call('DOM.getDocument')).root;
    const input=await b.call('DOM.querySelector',{nodeId:root.nodeId,selector:'#file-input-project'});
    await b.call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[resolve(room)]});
  }else{
    await ev(`(()=>{
      const input=document.querySelector('#file-input-project');
      const transfer=new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob('${payload}'),c=>c.charCodeAt(0))],'red.wbs'));
      input.files=transfer.files;
      input.dispatchEvent(new Event('change'));
    })()`);
  }
  const marker=room?'Oak floor':'Red tile';
  await until(`sceneManager.getAllObjects().some(o=>o.name==='${marker}')`);
  await wait(800);
  const summary=await ev(`(()=>{
    const objects=sceneManager.getAllObjects();
    const mat=name=>objects.find(o=>o.name===name)?.material;
    return [objects.length,engine.rasterRenderer.preset,!!mat('${marker}')?.map?.image,
      mat('${room?'Glass screen':marker}')?.attenuationDistance===Infinity];
  })()`);
  assert.deepEqual(summary,[room?14:3,'studio',true,true]);
  const opened=await visible('opened',true);
  if(room){
    assert.deepEqual(await run(()=>sceneManager.getAllObjects()
      .filter(o=>o.isMesh && o.geometry.attributes.normal?.count!==o.geometry.attributes.position.count)
      .map(o=>o.name)),[]);
    assert.deepEqual(await run(()=>{
      const mat=sceneManager.getAllObjects().find(o=>o.name==='Sofa seat').material;
      return [mat.color.getHexString(),mat.roughness,mat.metalness,mat.userData.isDefaultClay];
    }),['476f68',.9,0,false]);
  }
  await ev('sceneManager.select(app.cameraManager.getActiveCameraObject());true');
  await until('document.getElementById("btn-cam-align-view")');
  await run(()=>{
    window.download=app.exporter.triggerDownload;
    const record=app.exporter.captureRenderPNG;
    window.routes=[];
    app.exporter.captureRenderPNG=function(options){
      const camera=options.camera || this.camera;
      routes.push(camera===engine.camera?'viewport':camera===app.cameraManager.getActiveCameraData()?'active':'other');
      return record.call(this,options);
    };
    window.restoreCapture=()=>{app.exporter.captureRenderPNG=record;app.exporter.triggerDownload=window.download};
    app.exporter.triggerDownload=blob=>{
      const reader=new FileReader();
      reader.onload=()=>{window.png=reader.result.split(',')[1]};
      reader.readAsDataURL(blob);
    };
  });
  if(process.argv.includes('--optics')){
    assert.ok(room && real && out);
    await verifyRoomOptics({run,ev,capture,out});
    return;
  }
  if (points !== undefined) {
    assert.ok(room && real && !webgl && out && ['2','4'].includes(points));
    const {profileRoom} = await import('./helpers/point-shadow-profile.mjs');
    const count = Number(points), batchSize = count === 2 ? 16 : 8;
    const info = await run(profileRoom), rows = [];
    const force = process.argv.includes('--force-point-redraw');
    try {
      await restForGpu();
      const warm = await ev('roomProfile('+count+',4,0)');
      const resolve = warm.some(row=>row.quads || row.inline);
      for (let batch=0; rows.length<48; batch++) {
        await restForGpu();
        const data = await ev('roomProfile('+count+','+batchSize+','+batch+','+force+')');
        assert.equal(data.length,batchSize);
        for (const row of data) {
          assert.equal(row.lights,count);
          assert.equal(row.faces,force ? count*6 : (row.moving ? 6 : 0));
          assert.equal(row.inline+row.quads,resolve ? row.faces : 0);
        }
        rows.push(...data);
        writeFileSync(join(out,'profile.json'),JSON.stringify({info,force,rows},null,2));
        console.log('Point lights',count,rows.length,'samples');
      }
      assert.equal(rows.filter(row=>row.moving).length,24);
    } finally {await ev('finishRoomProfile()')}
    return;
  }
  const original=room ? await capture('btn-render-png','original-camera') : null;
  if(room && !webgl){
    const faces=await run(inspectPointShadows);
    if(out) writeFileSync(join(out,'shadow-depth.json'),JSON.stringify(faces,null,2));
    assert.equal(faces.length,12);
    let edges=0;
    for(const f of faces){
      assert.equal(f.errors,0,JSON.stringify(f));
      assert.equal(f.hits,f.expectedHits,JSON.stringify(f));
      edges+=f.edgeSamples;
    }
    assert.ok(faces.some(f=>f.expectedHits>0) && faces.some(f=>f.expectedHits===0));
    console.log('PASS 12 point shadow faces vs geometry, subpixel edges:',edges);
    await verifyShadowCache({run,ev,capture},original);
  }
  if(room) await verifyRoomShadows({run,ev,capture},original);
  const aligned=await run(()=>{
    document.getElementById('btn-cam-align-view').click();
    const view=engine.camera,c=app.cameraManager.getActiveCameraData();
    return [view,c].map(x=>[...x.getWorldPosition(new THREE.Vector3()).toArray(),
      ...x.getWorldQuaternion(new THREE.Quaternion()).toArray()].map(v=>Math.round(v*1e6)));
  });
  assert.deepEqual(aligned[0],aligned[1]);
  const {rgba:fromView}=await capture('btn-render-viewport');
  const {rgba:fromCamera}=await capture('btn-render-png');
  if(original) assert.ok(original.rgba.some((v,i)=>Math.abs(fromView[i]-v)>20),'Viewport ignored original camera difference');
  let error=0;
  for(let i=0;i<fromView.length;i++) error+=Math.abs(fromCamera[i]-fromView[i]);
  console.log('Aligned mean channel difference',error/fromView.length);
  assert.ok(error/fromView.length<1,'Aligned exports disagree or contain overlays');
  assert.deepEqual(await ev('routes.slice(-2)'),['viewport','active']);
  await ev('restoreCapture();document.getElementById("btn-cam-look").click()');
  await until('app.cameraManager.lookingThrough');
  await wait(450);
  await visible('camera',true);
  await ev('document.getElementById("btn-cam-look").click()');
  await until('!app.cameraManager.lookingThrough');
  await verifyFailure();
  await wait(350);
  const restored=await visible('restored',true);
  assert.ok(Math.abs(opened-restored)<.025,'Camera lens obscures the restored view');
  await ev('document.getElementById("btn-file-new").click()');
  await until('app.projectSession.prompt || sceneManager.getAllObjects().some(o=>o.name==="Cube")');
  await ev('app.projectSession.prompt?.close("replace")');
  await until('sceneManager.getAllObjects().length===2 && sceneManager.getAllObjects().some(o=>o.name==="Cube")');
  await wait(600);
  await visible('new-project',false);
  console.log('PASS WBS, PNG content, camera view, failed capture restore, New Project');
}
async function main(){
  b=await launchCdpBrowser(real?{nativeGpu:true}:{webgpu:false,extraArgs:['--enable-unsafe-swiftshader','--use-angle=swiftshader']});
  try{
    await b.call('Emulation.setFocusEmulationEnabled',{enabled:true});
    await b.call('Network.enable');
    await b.call('Network.setBlockedURLs',{urls:['https://*','wss://*']});
    if(webgl) await b.call('Page.addScriptToEvaluateOnNewDocument',{source:'Object.defineProperty(navigator,"gpu",{value:undefined})'});
    await b.call('Emulation.setDeviceMetricsOverride',{width:1100,height:680,deviceScaleFactor:1,mobile:false});
    await open();
    await frames();
    if(!room){
      await b.call('Emulation.setDeviceMetricsOverride',{width:1440,height:764,deviceScaleFactor:1,mobile:false});
      await wait(300);
      await inspector();
    }
    assert.deepEqual(b.pageErrors,[]);
    assert.deepEqual(b.consoleErrors,[]);
  } catch(err){
    if(out) await screenshot('failed').catch(()=>{});
    console.error(b.pageErrors.slice(0,2),b.consoleErrors.slice(0,2));
    throw err;
  } finally {await b.close()}
}
try {await main()} finally {await server.close()}
