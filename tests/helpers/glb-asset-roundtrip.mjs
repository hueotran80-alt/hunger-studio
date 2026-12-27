import assert from 'node:assert/strict';
import {join} from 'node:path';
import {writeFileSync} from 'node:fs';
import {decodePngRgbaNode} from '../track4/visual_assertions.mjs';

// Evaluate after the asynchronous import has published its tiers. Count the
// actual drawn geometry, not the accessor metadata, cached UI or a stale frame.
function inspectModel(first) {
  const root=window.qaModel;
  const list=[];
  root.updateWorldMatrix(true,true);
  if(first) window.qaCorners=new Map();
  root.traverse(o=>{
    if(!o.isMesh)return;
    const name=o.name;
    const g=o.geometry;
    if(!g?.getAttribute)throw Error(name+': missing live geometry');
    const {position:p,uv,normal}=g.attributes;
    if(uv?.count!==p.count || normal?.count!==p.count)throw Error(name+': incomplete attributes');
    const n=g.index?.count??p.count;
    const box=new THREE.Box3(),pt=new THREE.Vector3();
    const corners=new Float32Array(n*5);
    for(let i=0;i<n;i++){
      const v=g.index?g.index.getX(i):i;
      pt.fromBufferAttribute(p,v).applyMatrix4(o.matrixWorld);
      box.expandByPoint(pt);
      pt.toArray(corners,i*5);
      corners[i*5+3]=uv.getX(v);
      corners[i*5+4]=uv.getY(v);
      if(!Number.isFinite(normal.getX(v)+normal.getY(v)+normal.getZ(v)))throw Error(name+': broken normal');
    }
    if(first)qaCorners.set(name,corners);
    const ref=qaCorners.get(name);
    if(!ref || ref.length!==corners.length)throw Error(name+': corner count changed');
    let displacement=0,uvError=0;
    for(let i=0;i<corners.length;i++){
      if(!Number.isFinite(corners[i]))throw Error(name+': invalid position or UV');
      const d=Math.abs(ref[i]-corners[i]);
      if(i%5<3)displacement=Math.max(displacement,d);
      else uvError=Math.max(uvError,d);
    }
    let map;
    if(o.material.map){
      const img=o.material.map.image,canvas=document.createElement('canvas');
      canvas.width=canvas.height=64;
      const ctx=canvas.getContext('2d');
      ctx.drawImage(img,0,0,64,64);
      const rgba=ctx.getImageData(0,0,64,64).data;
      let orange=0;
      for(let i=0;i<rgba.length;i+=4)if(rgba[i]>rgba[i+2]+40 && rgba[i+3]>100)orange++;
      map={width:img.width,height:img.height,orange};
    }
    list.push({name,tris:n/3,displacement,uvError,map,box:[...box.min,...box.max],tier:o.userData._autoLodTier});
  });
  const camera=new THREE.PerspectiveCamera();
  const levels=[];
  for(const z of [21,100,0]){
    camera.position.z=z;
    engine.lodManager.update(camera);
    const parts=[];
    root.traverse(o=>{
      if(!o.isMesh)return;
      const g=o.geometry, a=g.getAttribute('position');
      const box=new THREE.Box3().setFromObject(o,true);
      parts.push({tier:o.userData._autoLodTier,tris:(g.index?.count??a.count)/3,
        live:g===o.userData._autoLodGeoms[o.userData._autoLodTier],
        uv:g.attributes.uv?.count===a.count,box:[...box.min,...box.max]});
    });
    levels.push(parts);
  }
  return {list,levels};
}

function validate({list,levels},external) {
  assert.equal(list.length,external?7:2,'mesh count');
  assert.equal(list.reduce((n,m)=>n+m.tris,0),external?10096:5004,'triangles');
  const head=list.find(o=>o.name==='Wisp_head'||o.name==='Head');
  assert.equal(head?.tris,external?4336:4992);
  assert.ok(head.map?.orange>0,'lost paint: '+JSON.stringify(head.map));
  if(external)assert.deepEqual([head.map.width,head.map.height],[1024,1024]);
  for(const o of list){
    assert.equal(o.tier,0);
    assert.ok(o.displacement!=null && o.displacement<.001,o.name+' moved by '+o.displacement);
    assert.ok(o.uvError!=null && o.uvError<.0001,o.name+' UV changed by '+o.uvError);
  }
  for(const [l,t] of [1,2,0].entries()){
    for(const [i,part] of levels[l].entries()){
      assert.equal(part.tier,t,'wrong distance tier');
      assert.ok(part.uv && part.live && part.tris>0 && part.tris<=list[i].tris,'broken LOD part '+i);
      for(const [axis,x] of part.box.entries()){
        assert.ok(Number.isFinite(x) && Math.abs(x-list[i].box[axis])<.15,'invalid LOD bounds: '+list[i].name+' '+JSON.stringify(part.box));
      }
    }
    const total=levels[l].reduce((n,m)=>n+m.tris,0);
    const full=list.reduce((n,m)=>n+m.tris,0);
    assert.ok(t?total<full:total===full,'distance switch did not change geometry');
  }
}

async function encode(compression,synthetic) {
  let model=window.qaModel ?? null;
  if(synthetic){
    const canvas=document.createElement('canvas');
    canvas.width=canvas.height=128;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='#ef7600';ctx.fillRect(0,0,64,128);
    const mesh=new THREE.Mesh(new THREE.SphereGeometry(1,64,40),
      new THREE.MeshStandardMaterial({map:new THREE.CanvasTexture(canvas)}));
    mesh.name='Head';
    const box=new THREE.Mesh(new THREE.BoxGeometry(.3,.4,.4),new THREE.MeshStandardMaterial());
    box.name='Detail';box.position.x=1;
    model=new THREE.Group().add(mesh,box);
  }
  const {buffer}=await app.exporter.exportGLTF(model,{quiet:true,download:false,compression});
  let data='';
  const bytes=new Uint8Array(buffer);
  for(let i=0;i<bytes.length;i+=8192)data+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(data);
}

function checkOutput(buffer,mode) {
  const doc=JSON.parse(buffer.toString('utf8',20,20+buffer.readUInt32LE(12)));
  assert.equal(buffer.readUInt32LE(8),buffer.length);
  for(const n of [...doc.nodes,...doc.meshes,...doc.scenes])for(const k of [
    'baseGeometry','modifierStack','stackRevision','_autoLodGeoms','_autoLodTier','autoLOD','__importedMaterial',
  ])assert.ok(!(k in (n.extras||{})),'export leaked '+k);
  if(mode==='quantize_webp'){
    assert.ok(doc.extensionsUsed?.includes('KHR_mesh_quantization'));
    assert.ok(doc.images?.some(i=>i.mimeType==='image/webp'));
  }
}

async function verifyRedraw(ctx,label){
  const {ev,shot}=ctx;
  const toggle=async visible=>ev(`(async()=>{
    qaModel.visible=${visible};
    engine.requestRender();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  })()`);
  const region=await ctx.run(()=>{
    const r=engine.renderer.domElement.getBoundingClientRect();
    return [r.x+r.width*.25,r.x+r.width*.75,r.y+r.height*.25,r.y+r.height*.75].map(Math.round);
  });
  await toggle(false);
  const hidden=decodePngRgbaNode(await shot(label+'-hidden'));
  await toggle(true);
  const shown=decodePngRgbaNode(await shot(label));
  const [x0,x1,y0,y1]=region;
  let changed=0;
  for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
    const i=4*(y*shown.width+x);
    if(Math.abs(shown.rgba[i]-hidden.rgba[i])>30)changed++;
  }
  assert.ok(changed>.02*(x1-x0)*(y1-y0),'model did not redraw after import');
  return changed;
}

export async function checkGlb(ctx,tmp){
  const {stage,folder,out,run,ev,until,reset,upload,wait,shot,record,assertClean}=ctx;
  const names=folder?['wisp-uv-paint.wbs','pr51-wisp-paint-reexport.glb','wisp-glb-no-live-modifier-metadata.glb','second-import.glb','wisp-uv-paint.glb']:['synthetic.glb'];
  const modes=folder?['none','quantize_webp']:['quantize_webp'];
  for(const name of names)for(const mode of modes){
    const prefix=name.replace(/\.glb$/,'')+'-'+mode;
    let file=join(folder||tmp,name);
    if(name.endsWith('.wbs')){
      await ctx.load(name);
      const stack=await run(()=>{
        const head=sceneManager.getAllObjects().find(o=>o.name==='Wisp head');
        return [head?.geometry.index?.count/3,!!head?.userData.baseGeometry?.clone,!!head?.userData.modifierStack?.length];
      });
      assert.deepEqual(stack,[4336,true,true]);
      const buf=Buffer.from(await run(encode,mode,false),'base64');
      checkOutput(buf,mode);
      file=join(out||tmp,prefix+'-0.glb');
      writeFileSync(file,buf);
      await reset();
    }
    if(!folder)writeFileSync(file,Buffer.from(await run(encode,'none',true),'base64'));
    for(let round=0;round<=2;round++){
      const label=prefix+'-'+round;
      // A default Cube would otherwise hide half of the imported character.
      await ev('sceneManager.removeObject(sceneManager.getAllObjects().find(o=>o.name==="Cube"),false,true);true');
      await upload('gltf',file);
      await until('sceneManager.getActiveObject()?.userData.autoLOD?.enabled');
      await ev('window.qaModel=sceneManager.getActiveObject();true');
      await wait(180);
      const data=await run(inspectModel,round===0);
      validate(data,!!folder);
      await ev('document.getElementById("btn-focus-object").click()');
      await wait(180);
      assert.ok(await ev('engine.selectionBox.visible && !engine.selectionBox.box.isEmpty()'));
      if(folder){
        data.hud=await ev('Number(document.getElementById("vp-stat-tris").textContent.replace(/[^0-9]/g,""))');
        assert.equal(data.hud,10096,'scene HUD misread compressed coordinates');
      }
      if(round===2 && (!folder || name.endsWith('.wbs')))data.changedPixels=await verifyRedraw(ctx,label);
      else if(out && (round===0 || round===2))await shot(label);
      record(label,data);
      if(round===2){
        await ev('sceneManager.undo();true');
        await until('!qaModel.parent');
        await ev('engine.lodManager.update(engine.camera);sceneManager.redo();true');
        await until('qaModel.parent');
        await wait(100);
        validate(await run(inspectModel,false),!!folder);
      }else{
        const buf=Buffer.from(await run(encode,mode,false),'base64');
        checkOutput(buf,mode);
        file=join(out||tmp,prefix+'-'+(round+1)+'.glb');
        writeFileSync(file,buf);
      }
      assertClean();
      console.log('PASS',stage,label,data.list.reduce((a,b)=>a+b.tris,0),data.list.find(x=>x.map)?.map);
      await reset();
      await ev('delete window.qaModel');
    }
  }
}
