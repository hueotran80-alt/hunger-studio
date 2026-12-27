import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {unzipSync} from '../../vendor/three/addons/libs/fflate.module.js';

function toolbar(){
  const header=document.querySelector('.viewport-header'),box=header.getBoundingClientRect();
  const left=document.querySelector('.viewport-header-left');
  const controls=[];
  for(const el of document.querySelectorAll('#paint-mode-selector-group :is(button,input,select), #btn-focus-object, #btn-toggle-bottom-dock')){
    const r=el.getBoundingClientRect();
    if(!r.width)continue;
    const x=r.x+r.width/2,y=r.y+r.height/2;
    const hit=document.elementFromPoint(x,y);
    const ok=el.contains(hit) && r.x>=box.left && r.right<=box.right && r.y>=box.top && r.bottom<=box.bottom;
    controls.push({id:el.id,ok,hit:hit?.id||hit?.className,clipped:el.tagName==='BUTTON' && el.scrollWidth>el.clientWidth+1});
  }
  return {width:innerWidth,workspace:document.querySelector('.workspace-tab.active')?.dataset.workspace,
    dock:!document.body.classList.contains('app-no-bottom-dock'),height:box.height,group:left.clientWidth,content:left.scrollWidth,controls};
}
async function key(ctx,key,code) {
  for(const type of ['keyDown','keyUp'])await ctx.b.call('Input.dispatchKeyEvent',{
    type,key,code:key,windowsVirtualKeyCode:code,...(type==='keyDown' && key==='Enter'?{text:'\r'}:{}),
  });
}
async function mode(ctx,value){
  await ctx.run(value=>{
    const select=document.getElementById('viewport-mode');
    select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));
  },value);
  await ctx.until(value==='object'?'!paintMode.mode':'paintMode.mode==='+JSON.stringify(value));
  await ctx.wait(170);
}
function verifyToolbar(row,vertex=false){
  for(const id of ['btn-paint-draw','btn-paint-soften','btn-paint-smear','btn-paint-erase',
    vertex?'btn-paint-dirty-vc':'select-paint-slot','slider-paint-radius','slider-paint-strength',
    'input-paint-color','btn-paint-symx','btn-paint-fill','btn-focus-object','btn-toggle-bottom-dock']){
    assert.ok(row.controls.some(e=>e.id===id),'missing paint control '+id);
  }
  const missed=row.controls.filter(x=>!x.ok||x.clipped);
  assert.deepEqual(missed,[],'paint toolbar at '+row.width+' '+JSON.stringify(missed));
  assert.ok(row.content<=row.group+1,'paint toolbar still requires scrolling');
}
export async function checkPaint(ctx){
  const {size,ev,run,until,shot,record,stage,click}=ctx;
  const rows=[];
  await size(1440,1000);
  for(const workspace of ['layout','modeling']){
    if(workspace==='modeling'){
      await ev('app.setWorkspace("modeling").then(()=>true)');
      await until('window.editMode?.isActive');
    }
    await mode(ctx,'texture-paint');
    for(const dock of [true,false]){
      if(!dock)await click('#btn-toggle-bottom-dock');
      for(const width of [1440,1600,1920,1366]) {
        await size(width,1000);
        const row=await run(toolbar);
        rows.push(row);record('paint',rows);
        assert.equal(row.dock,dock);
        assert.equal(row.workspace,workspace);
        if(ctx.out && width===1440 && dock)await shot('paint-'+workspace);
        verifyToolbar(row);
      }
      await click('#btn-paint-smear');
      assert.equal(await ev('paintMode.brush'),'smear');
      await ev('document.getElementById("btn-paint-soften").focus()');
      await key(ctx,'Tab',9);
      assert.equal(await ev('document.activeElement.id'),'btn-paint-smear');
      await key(ctx,'Tab',9);
      assert.equal(await ev('document.activeElement.id'),'btn-paint-erase');
      await key(ctx,'Enter',13);
      assert.equal(await ev('paintMode.brush'),'erase');
      assert.equal(await ev('document.activeElement.id'),'btn-paint-erase');
      await click('#btn-paint-draw');
      assert.equal(await ev('paintMode.brush'),'draw');
      const frame=await ev('timelineEngine.currentFrame');
      for(const prop of ['radius','strength']){
        const selector='#slider-paint-'+prop;
        const before=await ctx.run(s=>{const el=document.querySelector(s);el.focus();return el.valueAsNumber;},selector);
        await key(ctx,before>.9?'ArrowLeft':'ArrowRight',before>.9?37:39);
        assert.notEqual(await ev('paintMode.'+prop),before);
        assert.equal(await ev('timelineEngine.currentFrame'),frame,'slider stepped the timeline');
      }
      await ev('document.activeElement.blur()');
      await key(ctx,'ArrowRight',39);
      assert.equal(await ev('timelineEngine.currentFrame'),frame+1,'viewport lost the timeline shortcut');
      await key(ctx,'ArrowLeft',37);
      assert.equal(await ev('timelineEngine.currentFrame'),frame);
      assert.equal(await ev('paintMode.mode'),'texture-paint');
    }
    await click('#btn-toggle-bottom-dock');
    await mode(ctx,'vertex-paint');
    verifyToolbar(await run(toolbar),true);
    await mode(ctx,'object');
    if(workspace==='modeling')await ev('app.setWorkspace("layout").then(()=>true)');
  }
  console.log('PASS',stage,rows.length,'texture paint layouts, vertex paint, brushes, tab order and sliders');
}

function framing(){
  const camera=engine.camera,active=sceneManager.getActiveObject();
  active.updateWorldMatrix(true,true);camera.updateMatrixWorld(true);
  const box=new THREE.Box3().setFromObject(active,true);
  const corners=[];
  for(const x of [box.min.x,box.max.x])for(const y of [box.min.y,box.max.y])for(const z of [box.min.z,box.max.z]){
    corners.push(new THREE.Vector3(x,y,z).project(camera).toArray());
  }
  return {active:active.name,size:box.getSize(new THREE.Vector3()).toArray(),corners,
    visible:corners.filter(p=>p.every(v=>Number.isFinite(v)&&Math.abs(v)<=1)).length,
    position:camera.position.toArray(),zoom:camera.zoom,projection:camera.type,target:engine.controls.target.toArray()};
}
async function saveView(ctx,tmp) {
  if(ctx.folder)return join(ctx.folder,'smart-uv-cube.wbs');
  const bytes=await ctx.run(async()=>{
    engine.camera.position.set(3,4,5);engine.controls.target.set(.1,.2,.3);engine.controls.update();
    const {bytes}=await app.exporter.exportProjectPackage({download:false});
    return btoa(String.fromCharCode(...bytes));
  });
  const file=join(tmp,'saved-view.wbs');
  writeFileSync(file,Buffer.from(bytes,'base64'));
  return file;
}
export async function checkNew(ctx,tmp){
  const {run,ev,reset,shot,record,upload,until,stage,folder}=ctx;
  await ctx.size(1200,780);
  await reset();
  const log=[];
  for(const file of [resolve('tests/fixtures/box-10mm.igs'),...(folder?[join(folder,'box-10mm-roundtrip.step')]:[])]){
    await upload('cad',file);
    await until('sceneManager.getAllObjects().length>2 && sceneManager.getActiveObject()?.name!=="Cube"');
    await ev('document.getElementById("btn-focus-object").click()');
    const focused=await run(framing);
    assert.ok(focused.size.every(x=>Math.abs(x-.01)<1e-6),JSON.stringify(focused));
    assert.ok(focused.target.every(x=>Math.abs(x-.005)<1e-6),'CAD focus did not run');
    await ev('document.getElementById("btn-file-new").click()');
    await until('app.projectSession.prompt');
    await ev('app.projectSession.prompt.close("cancel")');
    await until('!app.projectSession.prompt');
    assert.deepEqual(await run(framing),focused,'cancel moved the camera');
    await reset();
    const fresh=await run(framing);
    log.push({file:file.split('/').at(-1),focused,fresh});
    record('framing',log);
    if(ctx.out)await shot('new-project-'+file.split('.').at(-1));
    assert.equal(fresh.active,'Cube');
    assert.deepEqual(fresh.size,[2,2,2]);
    assert.equal(fresh.visible,8,'CAD Focus left default Cube clipped on New Project');
    assert.deepEqual(fresh.target,[0,1,0]);
    assert.ok(await ev('!engine.lodManager.managedRoots.size'));
  }
  for(const ortho of [false,true]){
    await run(orthographic=>{
      if(orthographic!==!!engine.camera.isOrthographicCamera)engine.toggleProjection({force:true});
      const c=engine.camera;
      c.position.set(400,200,-500);c.zoom=orthographic?90:.05;
      engine.controls.target.set(-100,50,70);engine.controls.update();c.updateProjectionMatrix();
    },ortho);
    await reset();
    const fresh=await run(framing);
    log.push({previous:ortho?'orthographic':'perspective',fresh});record('framing',log);
    assert.equal(fresh.visible,8);
    const extent=Math.max(...fresh.corners.flatMap(([x,y])=>[Math.abs(x),Math.abs(y)]));
    assert.ok(extent>.3 && extent<.98,'default cube outside a useful frame');
    assert.deepEqual(fresh.target,[0,1,0]);
  }
  const saved=await saveView(ctx,tmp);
  const {camera}=JSON.parse(new TextDecoder().decode(unzipSync(readFileSync(saved))['manifest.json']));
  await reset();
  await ctx.load(saved);
  const loaded=await run(()=>({position:engine.camera.position.toArray(),target:engine.controls.target.toArray(),zoom:engine.camera.zoom}));
  for(const key of ['position','target'])assert.ok(loaded[key].every((v,i)=>Math.abs(v-camera[key][i])<1e-6),'Open changed saved '+key);
  assert.equal(loaded.zoom,camera.zoom);
  record('framing',[...log,{saved:camera,loaded}]);
  console.log('PASS',stage,'CAD 10mm to 2m Cube, cancel, far, orthographic and saved WBS view');
}
