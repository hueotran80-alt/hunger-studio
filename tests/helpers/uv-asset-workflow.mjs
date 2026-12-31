import assert from 'node:assert/strict';
import {join} from 'node:path';
import {writeFileSync} from 'node:fs';
import {auditUV,requirePacked} from './uv-triangle-audit.mjs';
import {decodePngRgbaNode} from '../track4/visual_assertions.mjs';

function snapshot(){
  const geom=sceneManager.getActiveObject().geometry;
  const attr=geom.getAttribute('uv');
  const pos=geom.getAttribute('position');
  const indices=geom.index && Array.from(geom.index.array);
  return {uv:Array.from({length:attr.count},(_,i)=>[attr.getX(i),attr.getY(i)]).flat(),indices,
    corners:(indices??Array.from({length:pos.count},(_,i)=>i)).map(i=>[pos.getX(i),pos.getY(i),pos.getZ(i)]),
    history:sceneManager.undoStack.length,backend:geom.userData._lscmAccelBackend};
}
async function save(ctx,tmp,name){
  const encoded=await ctx.run(async()=>{
    const {bytes}=await app.exporter.exportProjectPackage({download:false});
    let str='';
    for(let i=0;i<bytes.length;i+=8192)str+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return btoa(str);
  });
  const file=join(ctx.out||tmp,name+'.wbs');
  writeFileSync(file,Buffer.from(encoded,'base64'));
  return file;
}
async function showUV(ctx){
  await ctx.run(()=>{
    const cube=sceneManager.getAllObjects().find(o=>o.name==='Cube');
    sceneManager.select(cube);
    document.querySelector('[data-pane="dock-uv-editor"]').click();
  });
  await ctx.until('window.uvEditor && document.getElementById("uv-editor-canvas").getBoundingClientRect().height>0');
  await ctx.wait(240);
}
async function operate(ctx,mode){
  const previous=await ctx.run(snapshot);
  await ctx.run(m=>{
    document.getElementById('uv-unwrap-mode').value=m==='pack'?'smart':m;
    document.getElementById(m==='pack'?'btn-uv-pack':'btn-uv-unwrap').click();
  },mode);
  if (mode === 'pack' && await ctx.ev('!!document.querySelector("#studio-decision[open]")')) {
    await ctx.click('#studio-decision .studio-primary');
  }
  const result=await ctx.run(snapshot);
  assert.equal(result.history,previous.history+1,mode+' did not create one undo step');
  requirePacked(result);
  return result;
}

function readColors(run,centers){
  return run(points=>{
    const mesh=sceneManager.getActiveObject();
    const {stack}=paintMode.ensureMaterialAndSlot(mesh,paintMode.activeSlot);
    const layer=stack.getActiveLayer(paintMode.activeSlot);
    return points.map(([u,v])=>Array.from(paintMode.sampleRgbaAtUV(layer,u,v)));
  },centers);
}

// Paint the centers of two opposite sides through the actual 2D canvas and
// independently sample their layer. A coincident chart would paint both.
async function paintOpposites(ctx){
  const {ev,run,b,until,wait}=ctx;
  await ev('document.getElementById("btn-uv-paint-mode").click()');
  await until('uvEditor.paint2DEnabled');
  const centers=await run(()=>{
    const g=sceneManager.getActiveObject().geometry;
    const {uv,position}=g.attributes;
    return [-1,1].map(sign=>{
      const points=[];
      for(let v=0;v<g.index.count;v+=3){
        const tri=[0,1,2].map(i=>g.index.getX(v+i));
        if(tri.every(i=>Math.abs(position.getX(i)-sign)<1e-5))points.push(...tri);
      }
      if(points.length!==6)throw Error('Expected two triangles per side');
      return [points.reduce((sum,i)=>sum+uv.getX(i),0)/6,points.reduce((sum,i)=>sum+uv.getY(i),0)/6];
    });
  });
  const colors=()=>readColors(run,centers);
  const before=await colors();
  for(const [i,color] of ['#ff0000','#00ff00'].entries()){
    const [x,y,hit]=await run(([u,v],c)=>{
      paintMode.setBrush('draw');
      paintMode.colorHex=c;paintMode.strength=1;paintMode.hardness=1;
      const canvas=uvEditor.canvas;
      const r=canvas.getBoundingClientRect(),[sx,sy]=uvEditor.uvToScreen(u,v);
      const x=r.x+sx,y=r.y+sy;
      return [x,y,document.elementFromPoint(x,y)===canvas];
    },centers[i],color);
    assert.ok(hit,'UV canvas not interactive');
    for(const type of ['mousePressed','mouseReleased'])await b.call('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
    await wait(100);
    const after=await colors();
    assert.deepEqual(after[0],[255,0,0,255]);
    assert.deepEqual(after[1],i===0?before[1]:[0,255,0,255]);
  }
  const after=await colors();
  await ctx.shot('uv-paint-opposite');
  await ev('document.getElementById("btn-uv-paint-mode").click()');
  return {centers,before,after};
}

// A restored paint layer alone doesn't prove the material uses it. Sample
// the projected center of each face in a screenshot, without gizmos. Dot's
// scene has a coincident Cylinder. Isolate only after saving and reopening.
async function checkDisplayedPaint(ctx) {
  const samples = [];
  for (const sign of [-1, 1]) {
    const [center, neighbor] = await ctx.run(async side => {
      const objects = sceneManager.getAllObjects();
      const cube = objects.find(o => o.name === 'Cube');
      const cylinder = objects.find(o => o.name === 'Cylinder');
      if (cylinder) cylinder.visible = false;
      sceneManager.clearSelection();
      const target = cube.localToWorld(new THREE.Vector3());
      const face = cube.localToWorld(new THREE.Vector3(side, 0, 0));
      const camera = engine.camera;
      camera.up.set(0, 1, 0);
      camera.position.copy(target).addScaledVector(face.clone().sub(target), 4.3);
      engine.controls.target.copy(target);
      camera.lookAt(target);
      engine.controls.update();
      engine.requestRender();
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
      const r = engine.renderer.domElement.getBoundingClientRect();
      return [face, cube.localToWorld(new THREE.Vector3(side, 0, 0.5))].map(point => {
        const p = point.project(camera);
        return [Math.round(r.x + r.width * (1 + p.x) / 2), Math.round(r.y + r.height * (1 - p.y) / 2)];
      });
    }, sign);
    const {width, height, rgba} = decodePngRgbaNode(await ctx.shot(sign < 0 ? 'uv-minus-x' : 'uv-plus-x'));
    function sample([x, y]) {
      assert.ok(x >= 2 && y >= 2 && x < width - 2 && y < height - 2, 'paint outside screenshot');
      const rgb = [0, 0, 0];
      for (let j = y - 2; j <= y + 2; j++) for (let i = x - 2; i <= x + 2; i++) {
        for (let k = 0; k < 3; k++) rgb[k] += rgba[4 * (j * width + i) + k] / 25;
      }
      return rgb.map(Math.round);
    }
    const rgb = sample(center), background = sample(neighbor);
    const [red, green, blue] = rgb;
    assert.ok(sign < 0 ? red > Math.max(green, blue) + 30 : green > Math.max(red, blue) + 30,
      'wrong paint on reopened 3D face ' + sign + 'X: ' + rgb);
    assert.ok(sign * (green - red - (background[1] - background[0])) > 30,
      'paint indistinguishable from base color on ' + sign + 'X');
    samples.push({sign, center, rgb, neighbor, background});
  }
  return samples;
}

export async function checkUV(ctx,tmp){
  const {ev,folder,run,load,stage,record,shot,reset,assertClean}=ctx;
  await ctx.size(1440,1000);
  const results=[];
  let coldUV;
  const cases=folder?[
    ['fresh-lscm-cube.wbs','lscm',12],
    ['smart-uv-cube-before-pack.wbs','pack',12],
    ['smart-uv-cube.wbs','smart',12],
    ['lscm-uv-cube.wbs','lscm'],
    ['warmed-lscm-cube.wbs','lscm',0],
    ['painted-cube.wbs','smart'],
  ]:[['cold','lscm'],['smart','smart'],['warm','lscm']];
  for(const [file,mode,expected] of cases){
    const warm=file==='warm'||file==='warmed-lscm-cube.wbs';
    if(warm)await ev('app._warmGeometry().then(()=>true)');
    if(folder)await load(file);
    await showUV(ctx);
    const initial=await run(snapshot);
    await ev('document.getElementById("btn-focus-object").click()');
    const baseline=auditUV(initial);
    if(expected!=null)assert.equal(baseline.pairs.length,expected,'Unexpected original UVs in '+file);
    const projected=await operate(ctx,mode);
    const packed=await operate(ctx,'pack');
    await ev('sceneManager.undo();true');
    assert.deepEqual((await run(snapshot)).uv,projected.uv);
    await ev('sceneManager.redo();true');
    assert.deepEqual((await run(snapshot)).uv,packed.uv);
    const result={file,mode,baseline,projected:auditUV(projected),packed:auditUV(packed),backend:projected.backend};
    if(mode==='lscm'){
      assert.equal(projected.backend,'js','closed unseamed Cube must use the LSCM planar fallback');
      if(!folder && !warm)coldUV=projected.uv;
      if(!folder && warm)assert.deepEqual(projected.uv,coldUV,'warming xatlas changed the LSCM command');
    }
    if(mode==='smart')assert.equal(projected.backend,undefined,'stale LSCM solver tag');
    if(file==='smart-uv-cube.wbs'||file==='smart'){
      result.paint=await paintOpposites(ctx);
      // An import notification used to obscure the buttons until its timer
      // expired. Require a real pointer hit while it is still mounted.
      const held = await run(snapshot);
      await run(()=>app.exporter.showToast('Import complete','success'));
      await ctx.click('#btn-uv-pack');
      await ctx.until('document.querySelector("#studio-decision[open] .studio-toast")');
      await ctx.click('#studio-decision form button[type=button]');
      await ctx.until('!document.querySelector("#studio-decision")');
      assert.deepEqual(await run(snapshot),held,'cancel changed the painted mesh or history');
      await operate(ctx,'pack');
      await ev('sceneManager.undo();true');
      assert.deepEqual((await run(snapshot)).uv,held.uv);
      const saved=await save(ctx,tmp,'uv-repacked');
      await reset();
      await load(saved);
      await showUV(ctx);
      const restored=await run(snapshot);
      assert.deepEqual(restored.uv,packed.uv);
      assert.deepEqual(restored.corners,packed.corners);
      result.reopened=requirePacked(restored);
      result.paint.restored=await readColors(run,result.paint.centers);
      assert.deepEqual(result.paint.restored,result.paint.after,'paint not preserved in package');
      await ev('document.getElementById("btn-focus-object").click()');
    }
    if(ctx.out)await shot('uv-'+file.replace('.wbs',''));
    if(result.paint)result.paint.viewport=await checkDisplayedPaint(ctx);
    results.push(result);
    record('uv',results);
    console.log('PASS',stage,file,mode,baseline.pairs.length,'->',result.packed.pairs.length,'overlaps');
    assertClean();
    await reset();
  }
}
