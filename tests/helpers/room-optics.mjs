import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {decodePngRgbaNode} from '../track4/visual_assertions.mjs';
import {restForGpu} from './track50-cooldown.mjs';

function calibrationScene() {
  const scene=engine.scene;
  const source=sceneManager.getAllObjects().find(o=>o.name==='Glass screen');
  const prev=scene.children.map(o=>[o,o.visible]);
  const env=scene.environment, bg=scene.background;
  const rotation=scene.environmentRotation.clone();
  let probe;
  for(const [o] of prev)o.visible=false;
  const group=new THREE.Group();
  scene.add(group);
  scene.background=new THREE.Color(0);
  scene.environment=null;
  const camera=new THREE.OrthographicCamera(-4.08,4.08,2.02,-2.02,.1,30);
  camera.position.z=5;
  const panels=[], targets=[];
  for(const side of [-1,1]){
    const x=1.7*side;
    const m=source.material.clone();
    m.color.set(0xffffff);
    m.metalness=0;m.roughness=0;m.ior=1;m.transmission=1;m.thickness=0;
    const panel=new THREE.Mesh(new THREE.BoxGeometry(2,2,side<0?1:4),m);
    panel.scale.set(2,1.2,.15);
    panel.rotation.y=Math.PI/4;
    panel.position.x=x;
    group.add(panel);panels.push(panel);
    const target=new THREE.Mesh(new THREE.PlaneGeometry(1.5,3),new THREE.MeshBasicMaterial({color:0xffffff}));
    target.position.set(x+.75,0,-2);
    group.add(target);targets.push(target);
  }
  window.opticsShot=async(mode)=>{
    for(const p of panels)p.material.ior=mode==='air'?1:1.5;
    const transparent=mode==='alpha' || mode==='borderAlpha';
    for(const t of targets)t.visible=!transparent && mode!=='probe';
    if(mode==='probe'){
      // Asymmetric environment. After exiting the thin side, odd bounces
      // point along X and even bounces along Z, independent of target edges.
      probe=new THREE.CubeTexture(['red','red','black','black','lime','lime'].map(color=>{
        const c=document.createElement('canvas');
        c.width=c.height=32;
        const ctx=c.getContext('2d');
        ctx.fillStyle=color;ctx.fillRect(0,0,32,32);
        return c;
      }));
      probe.needsUpdate=true;
      scene.environmentRotation.set(0,0,0);
      scene.environment=probe;
      for(const p of panels)p.material.roughness=.35;
    }
    if(mode==='border' || mode==='borderAlpha'){
      targets[1].visible=true;
      // A narrow white stripe at the left border must not be extended
      // through the panel when its refracted ray leaves the camera.
      scene.environment=null;
      panels[0].visible=targets[0].visible=false;
      panels[1].material.roughness=0;
      panels[1].position.x=-3.8;
      targets[1].position.x=-4.04;
      targets[1].scale.x=.08/1.5;
    }
    const r=engine.renderer, render=r.render;
    let passes=0;
    r.render=function(obj,cam,...args) {
      if(obj===scene && cam===camera) passes++;
      return render.call(this,obj,cam,...args);
    };
    try {
      const result=await app.exporter.captureRenderPNG({scale:1,transparent,download:false,camera});
      return {passes, png:result.dataUrl.split(',')[1]};
    } finally {r.render=render}
  };
  window.restoreOptics=()=>{
    scene.remove(group);
    for(const o of group.children){o.material.dispose();o.geometry.dispose()}
    scene.background=bg;scene.environment=env;
    scene.environmentRotation.copy(rotation);
    probe?.dispose();
    for(const [o,visible] of prev)o.visible=visible;
    delete window.opticsShot;
  };
}

function edge(img,side) {
  const x0=Math.round(img.width*(.5+side*1.7/8.16));
  const intensity=x=>img.rgba[4*(Math.floor(img.height/2)*img.width+x)];
  const dark=intensity(x0-48), light=intensity(x0+55);
  assert.ok(light-dark>100,'Contrast target missing behind panel');
  for(let x=x0-47;x<x0+54;x++)if(intensity(x)>(dark+light)/2)return x;
  throw Error('Missing refraction edge');
}

// Independent ray walk for the narrow side face. The shader unfolds the
// box analytically. Here the ray physically bounces from wall to wall.
function checkFoldedRays(images,side,phi) {
  const scale=images.glass.width/8.16;
  const h=side<0?.15:.6;
  const center=(4.08+side*1.7)*scale;
  const counts=new Set();
  const sample=(image,x)=>{
    const index=4*(Math.floor(image.height/2)*image.width+x);
    return image.rgba.subarray(index,index+4);
  };
  for(let x=0;x<images.glass.width;x++){
    let z=(x+.5-center)/scale*Math.SQRT2+2;
    if(Math.abs(z)>h/2-.018)continue;
    let distance=4*Math.tan(phi),sign=-1,hits=0;
    while(distance>0) {
      const step=Math.abs(sign*h/2-z);
      if(distance<=step){z+=sign*distance;break}
      z=sign*h/2;distance-=step;sign=-sign;hits++;
    }
    // Exclude the antialiased boundary of the 1.5-unit white card.
    const margin=(1.5-(2+z)/Math.SQRT2)*scale;
    if(Math.abs(margin)>2){
      const value=sample(images.glass,x)[0];
      assert.ok(margin>0 ? value>150 : value<25,'Wrong target after '+hits+' reflections at x='+x);
    }
    const [red,green]=sample(images.probe,x);
    const lead=hits%2 ? red-green : green-red;
    assert.ok(lead>15,'Wrong environment direction after '+hits+' reflections at x='+x);
    counts.add(hits);
  }
  assert.deepEqual([...counts].sort((a,b)=>a-b),side<0?[14,15]:[3,4]);
}

// These coordinates belong only to interior.wbs at its authored camera.
// Sample across the two projected faces, never search the tested image
// for whichever line looks best. Intensities are RGB code values, 0..255.
export function checkRoomEdges(img,hard) {
  for (const image of [img,hard]) assert.deepEqual([image.width,image.height],[1632,808]);
  const sample=(image,x,y)=>{
    const i=4*(y*image.width+x);
    return (image.rgba[i]+image.rgba[i+1]+image.rgba[i+2])/3;
  };
  const avg=a=>a.reduce((s,x)=>s+x,0)/a.length;
  const summary=lines=>({
    dark:avg(lines.map(line=>Math.min(...line))),
    jump:avg(lines.map(line=>Math.max(...line.slice(1).map((x,i)=>Math.abs(x-line[i]))))),
    contrast:avg(lines.map(line=>line.at(-1)-line[0]))
  });
  const top=[],right=[];
  for(let x=984;x<1060;x++){
    const y=Math.round(330.73+.176*(x+.5-978.13)-.5);
    top.push(Array.from({length:7},(_,i)=>sample(img,x,y-3+i)));
  }
  for(let y=351;y<480;y++){
    const x=Math.round(1065.765-.09234*(y+.5-346.15)-.5);
    right.push(Array.from({length:9},(_,i)=>sample(img,x-4+i,y)));
  }
  // Crossings taken from the independent Cycles reference (24 spp).
  // Both sides of the table, starting at the first unobscured rug row.
  const leftEdge=[775,774,774,774,774,775,775,775,776,776,777,777,778,779,780,781];
  const rightEdge=[873,873,873,872,872,871,870,869,868,866,865,863,862,860,858];
  const cuts=(image,edge,sign)=>edge.map((x,j)=>
    Array.from({length:10},(_,i)=>sample(image,x+sign*(i-4),458+j)));
  const shade=image=>summary([...cuts(image,leftEdge,-1),...cuts(image,rightEdge,1)]);
  const a=summary(top),b=summary(right),s=shade(img),h=shade(hard);
  // The sides alone won't catch a filter that only smooths horizontally.
  // Span the whole front edge on the rug, away from the table silhouette.
  const front=image=>summary(Array.from({length:59},(_,i)=>
    Array.from({length:15},(_,j)=>sample(image,786+i,473+j))));
  const f=front(img),sharp=front(hard);
  console.log('Panel rims and rug',{top:a,right:b,soft:s,hard:h,front:f,sharpFront:sharp});
  assert.ok(a.dark>130 && a.dark<180 && a.jump>10 && a.jump<55,'Missing or black top glass rim');
  assert.ok(b.dark>15 && b.dark<42 && b.jump>55 && b.jump<106,'Dark, washed out or aliased side rim');
  assert.ok(h.jump>32 && s.jump>13 && s.jump<.8*h.jump,'Point shadow not filtered or overly blurred');
  assert.ok(s.contrast>45 && Math.abs(s.contrast-h.contrast)<6,'Missing shadow or reduced contrast');
  assert.ok(sharp.jump>40 && f.jump>17 && f.jump<.8*sharp.jump,'Hard or blurred front of table shadow');
  assert.ok(f.contrast>65 && Math.abs(f.contrast-sharp.contrast)<6,'Lost front shadow contrast');
  // The much smaller gap under the sofa should not acquire the same
  // penumbra as the table. Compare against the same render at radius 0.
  let halo=0;
  for(let y=430;y<455;y++)for(let x=875;x<939;x++){
    if(Math.abs(sample(img,x,y)-sample(hard,x,y))>15)halo++;
  }
  assert.ok(halo<12,'Point shadow filter spread across a close contact');
  return {right:b,top:a,soft:s,front:f};
}

export function checkRoomLighting(baseline,hard) {
  const {right}=checkRoomEdges(baseline,hard);
  // Check the Cycles trough and the step separately. A dark trough alone
  // can hide a hard edge. Use the three color channels for the same reason
  // under the overhang, where a neutral shadow passed the luminance test.
  assert.ok(Math.abs(right.dark-26.34)<11 && Math.abs(right.jump-82.33)<13,'Side rim far from Cycles');
  const contact=[0,0,0];
  for(let y=467;y<478;y++)for(let x=792;x<839;x++)
    for(let c=0;c<3;c++)contact[c]+=baseline.rgba[4*(y*baseline.width+x)+c]/(47*11);
  assert.ok(contact.every((value,i)=>Math.abs(value-[120,101,85][i])<12)
    && contact[0]-contact[2]>20,'Missing diffuse color return under the table: '+contact);
}

export async function verifyRoomOptics(options) {
  await verifyTable(options);
  await verifyRoomBloom(options);
  checkPanels(await capturePanels(options));
}

// The authored room has very few highlights above the Studio threshold.
// Exercise the signal path as well as the unmodified camera shot.
export async function verifyRoomBloom({run,ev,out,cooldown=restForGpu}) {
  const images={};
  await run(()=>{
    const rr=engine.rasterRenderer, camera=app.cameraManager.getActiveCameraData();
    const post=rr.postProcessing, settings=post.settings.bloom, saved={...settings};
    const original=post.camera;
    const m=sceneManager.getAllObjects().find(o=>o.name==='Coffee table top').material;
    const color=m.emissive.clone(), running=engine.isRunning;
    engine.stop();
    window.restoreRoomGlow=()=>{
      Object.assign(settings,saved);
      m.emissive.copy(color);
      post.updateCameraAndScene(original,engine.scene);
      delete window.roomGlow;
      if(running)engine.start();
    };
    // Keep one camera bound. Recreating the graph on every capture hides
    // missing texture resizes and stale uniforms.
    post.updateCameraAndScene(camera,engine.scene);
    const initial=post._tslPipeline.bloomNode;
    window.roomGlow=(width,height,strength,enabled,transparent,radius,threshold=1.2,reuse=false)=>{
      m.emissive.setRGB(12,2,.75);
      Object.assign(settings,{enabled,strength,threshold,radius});
      // A stopped engine otherwise draws the editor camera synchronously
      // in captureStill's final requestRender(), replacing the graph twice.
      const suppressed=engine._suppressRender;
      try {
        engine._suppressRender=true;
        const png=rr.captureStill(engine.scene,camera,{width,height,transparent,preset:'studio'});
        if(reuse && (!initial || initial!==post._tslPipeline.bloomNode || post.camera!==camera))
          throw Error('Bloom graph replaced');
        return png.split(',')[1];
      } finally {engine._suppressRender=suppressed}
    };
  });
  try {
    for (const [name,...args] of [
      ['hot',815,403,.73,true,false,.22,1.2,true],
      ['wide',815,403,.73,true,false,1,1.2,true],
      ['gate',815,403,.73,true,false,.22,32,true],
      ['small',95,55,.5,true,false,1,1.2,true],
      ['same',815,403,.73,true,false,.22,1.2,true],
      ['transparent',455,241,.4,true,true,.83],
      ['disabled',815,403,.73,false,false,.22], ['restored',815,403,.73,true,false,.22],
    ]) {
      await cooldown();
      const png=Buffer.from(await ev('roomGlow('+args.join(',')+')'),'base64');
      writeFileSync(join(out,'bloom-'+name+'.png'),png);
      const image=images[name]=decodePngRgbaNode(png);
      assert.deepEqual([image.width,image.height],args.slice(0,2));
    }
  } finally {await ev('restoreRoomGlow();delete window.restoreRoomGlow')}
  const {hot,wide,gate,same,disabled,restored,transparent,small}=images;
  assert.equal(transparent.rgba[3],0);
  assert.ok(small.rgba.some((v,i)=>i%4===0 && v>200));
  assert.ok(hot.rgba.every((v,i)=>Math.abs(v-restored.rgba[i])<=1 && Math.abs(v-same.rgba[i])<=1));
  assert.ok(gate.rgba.every((v,i)=>Math.abs(v-disabled.rgba[i])<=1),'Bloom below threshold');
  let changes=0,spread=0;
  for(let i=0;i<hot.rgba.length;i+=4){
    assert.equal(hot.rgba[i+3],disabled.rgba[i+3]);
    if(hot.rgba[i]-disabled.rgba[i]>15)changes++;
    if(Math.abs(hot.rgba[i]-wide.rgba[i])>5)spread++;
  }
  assert.ok(changes>10000,'Bloom has no visible effect on the room');
  assert.ok(spread>10000,'Bloom radius had no effect');
  console.log('PASS HDR glow, odd sizes, transparency and restoration',changes,spread);
}

// These can also run in separate Chrome sessions under a hardware thermal
// guard. The normal CLI still runs both and rests between every capture.
export async function verifyTable({run,ev,capture,cooldown=restForGpu}) {
  const baseline=await capture('btn-render-png','original-camera');
  const textures=()=>ev('engine.renderer.info.memory.textures');
  const initial=await textures();
  const patch=(img,x0,y0,x1,y1)=>{
    let s=0,n=0;
    for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
      const i=4*(y*img.width+x);
      s+=img.rgba[i]+img.rgba[i+1]+img.rgba[i+2];n+=3;
    }
    return s/n;
  };
  const mean=img=>patch(img,783,469,832,477);
  assert.deepEqual([baseline.width,baseline.height],[1632,808]);
  await run(()=>{
    const lamps=sceneManager.getAllObjects().filter(o=>o.isPointLight);
    if(lamps.length!==2 || lamps.some(o=>o.shadow.radius!==1))throw Error('Unexpected point light fixture');
    const saved=lamps.map(o=>o.shadow.radius);
    window.restoreRadius=()=>lamps.forEach((o,i)=>{o.shadow.radius=saved[i]});
    for(const o of lamps)o.shadow.radius=0;
  });
  try {
    await cooldown();
    checkRoomLighting(baseline,await capture('btn-render-png','hard'));
  } finally {await ev('restoreRadius();delete window.restoreRadius')}
  await run(()=>{
    const parts=sceneManager.getAllObjects().filter(o=>o.name.startsWith('Coffee table '));
    if(parts.length!==2)throw Error('Missing table');
    const start=parts.map(o=>o.position.x);
    window.moveTable=dx=>parts.forEach((o,i)=>{o.position.x=start[i]+dx});
    moveTable(-1.5);
  });
  let moved;
  try {
    await cooldown();
    moved=await capture('btn-render-png','moved');
  } finally {await ev('moveTable(0);delete window.moveTable')}
  await cooldown();
  const restored=await capture('btn-render-png','restored');
  const final=await textures();
  assert.ok(initial>0 && final>0 && final<=initial,
    'Texture count grew across repeated camera exports: '+initial+' -> '+final);
  console.log('Rug',mean(baseline),mean(moved),mean(restored));
  assert.ok(mean(moved)-mean(baseline)>70,'Missing shadow under table');
  assert.ok(restored.rgba.every((v,i)=>Math.abs(v-baseline.rgba[i])<=1));
}

const modes = ['air','glass','alpha','probe','border','borderAlpha'];

export async function capturePanels({run,ev,out,cooldown=restForGpu}, captures=modes) {
  // The calibration rig is rendered explicitly by the PNG exporter. Do
  // not leave a hidden interactive viewport running through the cooldowns.
  const running=await run(()=>{const active=engine.isRunning;engine.stop();return active});
  const images={};
  try {
    await run(calibrationScene);
    for (const mode of captures) {
      assert.ok(modes.includes(mode),'Unknown glass control');
      await cooldown();
      const {png,passes}=await ev('opticsShot("'+mode+'")');
      assert.equal(passes,1,'AO or Bloom rendered the scene again');
      const bytes=Buffer.from(png,'base64');
      writeFileSync(join(out,mode+'.png'),bytes);
      images[mode]=decodePngRgbaNode(bytes);
    }
  } finally {
    try {await ev('window.restoreOptics?.();delete window.restoreOptics')}
    finally {if(running)await ev('engine.start();true')}
  }
  return images;
}

export function checkPanels(images) {
  for (const key of modes) {
    assert.ok(images[key], 'Missing control '+key);
    assert.deepEqual([images[key].width,images[key].height],[images.air.width,images.air.height]);
  }
  const incident=Math.PI/4, transmitted=Math.asin(Math.sin(incident)/1.5);
  assert.equal(images.alpha.rgba[3],0,'Background alpha lost');
  for (const [image,channel] of [[images.border,0],[images.borderAlpha,3]]){
    const at=x=>image.rgba[4*(Math.floor(image.height/2)*image.width+x)+channel];
    assert.ok(at(3)<12,'The original opaque stripe remained behind the refracted image');
    assert.ok(at(10)<12 && at(15)<12,'Off-screen ray stretched a border texel or its alpha');
    assert.ok(at(23)>140 && at(34)<12,'Refracted border stripe is missing');
  }
  for (const side of [-1,1]) {
    const width=images.air.width;
    const expected=(side<0?.15:.6)*Math.sin(incident-transmitted)/Math.cos(transmitted)*width/8.16;
    const reference=edge(images.air,side),shift=edge(images.glass,side)-reference;
    const alpha=images.alpha.rgba[4*(Math.floor(images.alpha.height/2)*width+reference)+3];
    console.log('Refraction in pixels',{side,reference,shift,expected,alpha});
    assert.ok(Math.abs(reference-width*(.5+side*1.7/8.16))<2);
    assert.ok(Math.abs(shift-expected)<1.5,'Bending differs from Snell displacement');
    assert.ok(alpha<16,'Transparent export turned solid');
    checkFoldedRays(images,side,transmitted);
  }
}

export async function verifyRoomShadows({run,ev,capture,cooldown=restForGpu}, {width:w,height:h,rgba:original}){
  // Unobstructed wall patches, in pixels of the 1632 x 808 reference camera.
  const value=(img,i)=>(img[i]+img[i+1]+img[i+2])/3;
  const X=x=>Math.round(x*w/1632), Y=y=>Math.round(y*h/808);
  for(const [side,x0,y0,x1,y1] of [['back',944,230,1126,313],['left',492,262,723,337]]){
    let jumps=0;
    for(let y=Y(y0)+1;y<Y(y1);y++)for(let x=X(x0);x<X(x1);x++){
      const i=4*(y*w+x);
      if(Math.abs(value(original,i)-value(original,i-4*w))>4)jumps++;
    }
    assert.equal(jumps,0,'Unexpected shadow edges on the '+side+' wall');
  }
  // A clean wall must not be achieved by disabling shadows. The table
  // should visibly darken the rug, even with AO left enabled on both shots.
  await run(()=>{
    const lamps=sceneManager.getAllObjects().filter(o=>o.isPointLight);
    const saved=lamps.map(l=>l.shadow.intensity);
    window.restoreRoomShadows=()=>lamps.forEach((l,i)=>{l.shadow.intensity=saved[i]});
    lamps.forEach(l=>{l.shadow.intensity=0});
  });
  let control;
  try{control=(await capture('btn-render-png','no-point-shadows')).rgba}
  finally{await ev('restoreRoomShadows();delete window.restoreRoomShadows')}
  let diff=0,count=0;
  for(let y=Y(469);y<Y(477);y++)for(let x=X(783);x<X(832);x++){
    const i=4*(y*w+x);
    diff+=value(control,i)-value(original,i);
    count++;
  }
  assert.ok(diff/count>3,'Missing table shadow on the rug');
  console.log('PASS both walls, table shadow contrast',diff/count);
  // Glass is present in all three shots. Only the two controls change:
  // opaque vs no shadow. Observe the wall behind it, outside its silhouette.
  const patch=img=>{
    let total=0,n=0;
    for(let y=Y(395);y<Y(420);y++)for(let x=X(1080);x<X(1140);x++){
      total+=value(img,4*(y*w+x));n++;
    }
    return total/n;
  };
  await run(()=>{
    const panel=sceneManager.getAllObjects().find(o=>o.name==='Glass screen');
    const mat=panel.material;
    if(!panel.castShadow || mat.transmission!==1 || mat.thickness!==0)throw Error('Unexpected glass');
    window.setGlassControl=(opaque,cast)=>{
      panel.castShadow=cast;
      mat.transmission=opaque?0:1;
      mat.needsUpdate=true;
      engine.markShadowDirty();
    };
  });
  try {
    await cooldown();
    await ev('setGlassControl(true,true)');
    const opaque=patch((await capture('btn-render-png','glass-opaque')).rgba);
    await cooldown();
    await ev('setGlassControl(false,false)');
    const clear=patch((await capture('btn-render-png','glass-no-shadow')).rgba);
    const thin=patch(original);
    console.log('Wall behind glass',{opaque,thin,clear});
    assert.ok(opaque+4<thin && thin+4<clear,'Expected partial shadow from glass');
  } finally {
    await ev('setGlassControl(false,true);delete window.setGlassControl');
  }
}
export async function verifyShadowCache({run,ev,capture,cooldown=restForGpu}, original) {
  // No RAF between draws. Verify actual point draws when the same camera
  // is reused and when a changed transform is immediately undone.
  await cooldown();
  const counts=await run(()=>{
    const objects=sceneManager.getAllObjects(), lights=objects.filter(o=>o.isPointLight);
    const lamp=lights[0], table=objects.find(o=>o.name==='Coffee table top');
    const r=engine.renderer, render=r.render, camera=app.cameraManager.getActiveCameraData();
    const row=[], original=[lamp.position.x,table.position.x];
    let faces=0;
    r.render=function(obj,cam,...args){
      if(lights.some(l=>cam===l.shadow.camera))faces++;
      return render.call(this,obj,cam,...args);
    };
    const draw=()=>{faces=0;engine.rasterRenderer.renderFrame({scene:engine.scene,camera,hideHelpers:true});row.push(faces)};
    try{
      draw();draw();
      lamp.position.x+=.25;draw();lamp.position.x=original[0];draw();
      table.position.x+=.3;draw();table.position.x=original[1];draw();
      draw();
      return row.slice(1);
    } finally {
      r.render=render;lamp.position.x=original[0];table.position.x=original[1];
    }
  });
  assert.deepEqual(counts,[0,6,6,12,12,0]);
  console.log('PASS same-frame light and mesh changes',counts);
  await cooldown();
  await run(()=>{for(const o of sceneManager.getAllObjects())if(o.isPointLight)o.shadow.needsUpdate=true});
  const fresh=await capture('btn-render-png','fresh-shadows');
  assert.ok(fresh.rgba.every((v,i)=>Math.abs(v-original.rgba[i])<=1),'Cached shadows diverged');
  await cooldown();
}
