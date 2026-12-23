// Run through tests/bench_track413.py. No runtime dependency or automatic paid call.
import {profile413,check413Recovery,profile413Tools} from './profile413.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { launchCdpBrowser } from '../helpers/chrome-cdp-harness.mjs';

const { origin, cases, out, session, limit, ledger, provider, model } = JSON.parse(fs.readFileSync(0,'utf8'));
const prompts = {
  chair: 'Đổi màu toàn bộ chiếc ghế bên trái thành đỏ #DC2626. Giữ nguyên ghế bên phải, sàn và mọi vị trí.',
  reference: 'Dựng lại hai vật trong ảnh tham chiếu trên sàn có sẵn. Giữ đúng loại hình khối, màu, thứ tự trái phải và cho cả hai chạm sàn. Không chèn ảnh vào cảnh.',
  table: 'Dựng một bàn gỗ màu nâu ở giữa sàn bằng đúng 5 khối hộp rời. Mặt bàn rộng 2 m, sâu 1 m, cao 0,8 m tính từ sàn đến mép trên. Bốn chân ở bốn góc chạm sàn và đỡ mặt bàn.',
  ground: 'Khối màu cam đang lơ lửng. Hạ riêng khối đó xuống vừa chạm sàn, giữ nguyên kích thước, màu, tọa độ X, Z và các vật khác.',
  move: 'Move only the blue cube 1 metre to the right along world X. Keep its size and color. Leave the green cylinder and floor untouched.',
};
assert.ok(cases.length && cases.every(id => Object.hasOwn(prompts,id)));
const file = name => path.join(out,name);
const sleep = ms => new Promise(r => setTimeout(r,ms));
const readLedger = () => fs.existsSync(ledger) ?
  fs.readFileSync(ledger,'utf8').trim().split('\n').map(s => JSON.parse(s)) : [];

// The scene, not the model's self-report, is the source of every geometric check.
function setup(id) {
  const { THREE:T, sceneManager:sm, engine:e, aiCopilot:cp } = window;
  sm.clearScene();
  cp.clearConversationOnly();
  Object.assign(cp.settings,{ autoRunCode:true,visualCritique:false });
  const add = (geo, name, color, x, y, z=0) => {
    const m = new T.Mesh(geo,new T.MeshStandardMaterial({color,roughness:.65}));
    m.name = name; m.position.set(x,y,z);
    sm.addObject(m,null,false,false);
    return m;
  };
  function chair() {
    const p=[];
    for(const [w,h,d,x,y,z] of [[1.12,.14,1,0,.85,0],[1.12,.24,.12,0,1.7,-.43],
      ...[-.45,.45].flatMap(x=>[[.105,1.8,.105,x,.9,-.43],[.105,.8,.105,x,.4,.4]]),
      ...[-.22,0,.22].map(x=>[.08,.75,.08,x,1.25,-.43])]){
      const g = new T.BoxGeometry(w,h,d).toNonIndexed().translate(x,y,z);
      p.push(...g.attributes.position.array);g.dispose();
    }
    const g=new T.BufferGeometry();
    g.setAttribute('position',new T.Float32BufferAttribute(p,3));g.computeVertexNormals();return g;
  }
  add(new T.BoxGeometry(10,.12,8),'Floor',0x9298a1,0,-.06);
  if(id==='chair') {
    add(chair(),'Chair_A',0x2864c9,-1,0);
    add(chair(),'Chair_B',0x2864c9,1,0);
  }
  if(id==='move'||id==='ground') {
    add(new T.BoxGeometry(1,1,1),'Cube_A',id==='ground'?0xf97316:0x2563eb,-1.3,id==='ground'?1.9:.5);
    add(new T.CylinderGeometry(.48,.48,1.5,48),'Cylinder_B',0x059669,1,.75);
  }
  if(id==='source'){
    add(new T.SphereGeometry(.62,48,32),'SourceA',0xe12837,-1,.62);
    add(new T.BoxGeometry(1.18,1.18,1.18),'SourceB',0x2167df,1,.59);
  }
  e.camera.position.set(2.3,3.25,6.5);
  e.controls?.target?.set(0,.72,0);
  e.camera.lookAt(0,.72,0);e.controls?.update();
  e.camera.updateProjectionMatrix();e.camera.updateMatrixWorld(true);
  cp.hide();
  window.snapshot413 = () => {
    const objects=[];
    sm.rootContainer.updateMatrixWorld(true);
    sm.rootContainer.traverse(o=>{
      if(!o.isMesh || o.userData?.isHelper) return;
      const box=new T.Box3().setFromObject(o,true);
      const mat=Array.isArray(o.material)?o.material[0]:o.material;
      const vec = v=>v.toArray().map(n=>Number(n.toFixed(4)));
      // Worker transfers can erase geometry.type. Test the vertices in world space.
      const attr=o.geometry.attributes.position, center=box.getCenter(new T.Vector3());
      const half=box.getSize(new T.Vector3()).multiplyScalar(.5);
      const point=new T.Vector3(), corners=new Set(), directions=new Set();
      let sphere=true,rect=true;
      for(let j=0;j<attr.count;j++){
        point.fromBufferAttribute(attr,j).applyMatrix4(o.matrixWorld).sub(center).divide(half);
        const xyz=point.toArray();
        if(xyz.every(v=>Math.abs(Math.abs(v)-1)<.001)) corners.add(xyz.map(Math.sign).join());
        if(!xyz.some(v=>Math.abs(Math.abs(v)-1)<.001)) rect=false;
        if(Math.abs(point.length()-1)>.005) sphere=false;
        if(directions.size<32)directions.add(xyz.map(v=>v.toFixed(2)).join());
      }
      const radii=half.toArray();
      const shape=rect&&corners.size===8?'box':sphere&&directions.size>=32&&
        Math.max(...radii)-Math.min(...radii)<.005?'sphere':'other';
      // A white base color can be multiplied by wood grain. Keep the texture for review.
      objects.push({shape,textured:!!mat?.map,name:o.name,uuid:o.uuid,kind:o.geometry.type,color:mat?.color?.getHexString(),
        visible:o.visible,center:vec(box.getCenter(new T.Vector3())),size:vec(box.getSize(new T.Vector3())),
        min:vec(box.min),max:vec(box.max),rotation:vec(o.quaternion)});
    });
    return objects;
  };
  return window.snapshot413();
}

function grade(id,before,after) {
  const named=(arr,n)=>arr.find(o=>o.name===n);
  const same=(n,except=[])=>{
    const a=named(before,n),b=named(after,n);
    return !!a && !!b && Object.keys(a).every(k=>except.includes(k)||JSON.stringify(a[k])===JSON.stringify(b[k]));
  };
  const others=after.filter(o=>o.name!=='Floor');
  const a=named(after,'Cube_A');
  const near=(x,y,t=.025)=>Math.abs(x-y)<=t;
  const checks={floor:same('Floor'),visible:others.every(o=>o.visible)};
  if(id==='chair') Object.assign(checks,{count:others.length===2,right:same('Chair_B'),
    left:same('Chair_A',['color']),red:named(after,'Chair_A')?.color==='dc2626'});
  if(id==='ground'||id==='move'){
    const target = id==='ground'?[-1.3,.5,0]:[-.3,.5,0];
    Object.assign(checks,{count:others.length===2,cylinder:same('Cylinder_B'),
      cube:same('Cube_A',['min','max','center']),position:!!a && target.every((x,i)=>near(x,a.center[i]))});
  }
  if(id==='reference') {
    const [l,r]=others.slice().sort((a,b)=>a.center[0]-b.center[0]);
    const dominant=(hex,i)=>{const v=hex?.match(/../g)?.map(x=>parseInt(x,16));return !!v && v[i]>=122 && v.every((c,j)=>j===i||c+45<v[i]);};
    Object.assign(checks,{count:others.length===2,leftSphere:l?.shape==='sphere',rightBox:r?.shape==='box',
      red:dominant(l?.color,0),blue:dominant(r?.color,2),separate:!!r&&l.max[0]<=r.min[0],
      supported:others.length===2&&others.every(o=>near(o.min[1],0))});
  }
  if(id==='table') {
    const [top,...legs]=others.slice().sort((a,b)=>b.size[0]*b.size[2]-a.size[0]*a.size[2]);
    Object.assign(checks,{boxes:others.length===5&&others.every(o=>o.shape==='box'),
      top:!!top&&near(top.size[0],2)&&near(top.size[2],1)&&near(top.max[1],.8)&&near(top.center[0],0)&&near(top.center[2],0),
      support:legs.length===4&&legs.every(o=>near(o.min[1],0)&&near(o.max[1],top.min[1])),
      corners:legs.length===4&&new Set(legs.map(o=>[0,2].map(i=>Math.sign(o.center[i])).join())).size===4&&
        legs.every(o=>[0,2].every(i=>Math.abs(o.center[i])>=top.size[i]*.3&&Math.abs(o.center[i])+o.size[i]/2<=top.size[i]/2+.025)),
      brown:others.some(o=>o.textured)?null:others.length===5&&others.every(o=>{
        const [r,g,b]=(o.color||'000000').match(/../g).map(x=>parseInt(x,16));
        return r>g+10&&g>b+3;
      })});
  }
  return checks;
}

// Known correct and incorrect answers exercise the evaluator without contacting any provider.
async function checkScorer(id, before, ev) {
  const after = structuredClone(before);
  const sample = (shape,center,size,color) => ({shape,center,size,color,visible:true,
    min:center.map((x,i)=>x-size[i]/2),max:center.map((x,i)=>x+size[i]/2)});
  if(id==='chair') after[1].color='dc2626';
  if(id==='reference'){
    const shapes=await ev('('+setup.toString()+')("source")');
    after.push(...shapes.slice(1));
  }
  if(id==='table'){
    after.push(sample('box',[0,.76,0],[2,.08,1],'643921'));
    for(const x of [-.92,.92]) for(const z of [-.42,.42])
      after.push(sample('box',[x,.36,z],[.1,.72,.1],'643921'));
  }
  if(id==='ground'||id==='move'){
    const i=id==='move'?0:1;
    for(const k of ['center','min','max']) after[1][k][i]+=i===0?1:-1.4;
  }
  const pass=()=>Object.values(grade(id,before,after)).every(Boolean);
  assert.ok(pass(),id+' known positive');
  if(id==='table'){
    after[1].textured=true;
    assert.equal(grade(id,before,after).brown,null);
    after[1].textured=false;
    after.at(-1).min[1]=.2;
  } else if(id==='reference') after[1].shape='box';
  else after.at(-1).color='eeeeee';
  assert.ok(!pass(),id+' wrong shape, ground contact or bystander');
}

const software=process.platform==='linux'||process.env.SWIFTSHADER==='1';
for(const id of cases){
  if(limit && readLedger().filter(r=>r.event==='dispatch').length>=limit) {
    console.log('Request limit reached before',id);
    process.exitCode=2;
    break;
  }
  if(limit && fs.existsSync(file(id+'.json'))) throw Error('Existing result: '+id);
  const b=await launchCdpBrowser({webgpu:!software,extraArgs:software?['--use-gl=angle','--use-angle=swiftshader-webgl','--enable-unsafe-swiftshader']:[]});
  const ev=expr=>b.evalAsync(expr,150000);
  async function shot(name,clip){
    await sleep(350);
    const {data}=await b.call('Page.captureScreenshot',{format:'png',...(clip?{clip}:{})});
    const buf=Buffer.from(data,'base64');
    assert.ok(buf.length>5000);
    fs.writeFileSync(file(name+'.png'),buf);
    return data;
  }
  try {
    await b.call('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await b.call('Network.enable');
    await b.call('Network.setBlockedURLs',{urls:['ws://*','wss://*','https://*']});
    const version=(await b.call('Browser.getVersion')).product;
    await b.navigate(origin+'/index.html',1600);
    await ev(`(async()=>{const end=performance.now()+30000;
      while(!window.app||!window.aiCopilot||!window.sceneManager||!window.engine){
        if(performance.now()>end)throw Error('boot');await new Promise(r=>setTimeout(r,100));}
      await window.engine.rendererReadyPromise;await window.app._ensureAdvancedLoaded?.();
      while(!window.engine._rendererReady||!window.aiCopilot.__agentToolBridge){
        if(performance.now()>end)throw Error('renderer or bridge unavailable');
        await new Promise(r=>setTimeout(r,100));
      }
      if(window.cloudClient?.isSignedIn?.()) throw Error('Signed in profile');
    })()`);
    const set = key=>ev('('+setup.toString()+')('+JSON.stringify(key)+')');
    let img;
    if(id==='reference'){
      await set('source');
      const clip=await ev(`(()=>{let r=window.engine.renderer.domElement.getBoundingClientRect();
        return {x:Math.round(r.x+r.width/2-300),y:Math.round(r.y+r.height/2-195),width:600,height:390,scale:1}})()`);
      img=await shot('reference-input',clip);
    }
    const before=await set(id);
    assert.equal(before.length,['chair','ground','move'].includes(id)?3:1);
    assert.ok(!Object.values(grade(id,before,before)).every(Boolean),'No-op cannot pass');
    await shot(id+'-before');
    const fps=()=>ev(`new Promise(resolve=>{const a=performance.now();let n=0;
      requestAnimationFrame(function tick(){n++;const t=performance.now()-a;if(t<1000) requestAnimationFrame(tick);
        else resolve(Math.round(1000*n/t));});})`);
    const fpsBefore=await fps();
    if(!limit && process.env.STUDIO_413_PROFILE){
      if(['chair','ground','move'].includes(id)){
        const {sizes,after}=await ev('('+profile413Tools.toString()+')('+JSON.stringify(id)+','+JSON.stringify(prompts[id])+')');
        const checks=grade(id,before,after);
        console.log('Tool fixture',id,sizes);
        fs.writeFileSync(file(id+'-tools.json'),JSON.stringify({sizes,checks,after},null,2));
        assert.ok(Object.values(checks).every(Boolean),JSON.stringify(checks));
        assert.ok(sizes[1].system<sizes[0].system && sizes[2].system===sizes[1].system);
        if(id!=='chair')continue;
      }
      assert.ok(['chair','table'].includes(id));
      const res=Number(process.env.STUDIO_413_PROFILE);
      assert.ok([0,512,1024].includes(res));
      await ev('window.aiCopilot.clearConversationOnly();true');
      const start=await b.call('Runtime.getHeapUsage');
      if(process.env.STUDIO_413_CPU){await b.call('Profiler.enable');await b.call('Profiler.start')}
      const data=await ev('('+profile413.toString()+')('+JSON.stringify(id)+','+JSON.stringify(prompts[id])+','+res+')');
      if(process.env.STUDIO_413_CPU)fs.writeFileSync(file(id+'.cpuprofile'),JSON.stringify((await b.call('Profiler.stop')).profile));
      const end=await b.call('Runtime.getHeapUsage');
      if(id==='chair')assert.equal(await ev('('+check413Recovery.toString()+')()'),true);
      const after=await ev('window.snapshot413()');
      const checks=grade(id,before,after);
      const report={...data,checks,heapDelta:end.usedSize-start.usedSize};
      fs.writeFileSync(file(id+'-profile.json'),JSON.stringify(report,null,2));
      console.log('Fixture',id,data.ms,data.selections,data.selectMs,data.pbrMs,data.fps,report.heapDelta,data.requests[0].chars);
      assert.equal(data.requests.length,id==='table'?2:1);
      if(id==='table'){
        console.log('Undo / redo / edit',data.undo,data.redo,data.edit);
        assert.ok(data.undo && data.redo && data.edit.ok && data.edit.moved && data.edit.maps && data.edit.restored);
      }
      assert.ok(data.requests[0].chars<14000);
      assert.ok(data.selections<=1);
      assert.ok(!Object.values(checks).includes(false),JSON.stringify(checks));
      assert.equal(data.budget.status,'ok');
      assert.equal(data.budget.drawCalls,id==='table'?6:3);
      if(res&&id==='table')assert.ok(after.slice(1).every(o=>o.textured));
      continue;
    }
    if(!limit){
      await checkScorer(id, before, ev);
      console.log('Offline checks only',id,before.map(x=>x.name),fpsBefore);
      continue;
    }
    const start=readLedger().length;
    await b.call('Network.setExtraHTTPHeaders',{headers:{'X-Experiment':session,'X-Experiment-Case':id}});
    const memoryBefore=await b.call('Runtime.getHeapUsage');
    const result=await ev(`(async()=>{
      const cp=window.aiCopilot;
      cp.settings.provider='${provider}'; cp.settings.${provider==='gemini'?'geminiModel':'openAiModel'}='${model}';
      cp.show();
      ${img?`cp._intake.setItems([{id:'ref',name:'reference.png',role:'reference',source:'picker',width:600,height:390,
         dataUrl:'data:image/png;base64,${img}',dataUrlBytes:${img.length+22}}]);`:''}
      let frames=0;
      const t=performance.now();
      let raf=requestAnimationFrame(function tick(){frames++;raf=requestAnimationFrame(tick);});
      const res=await cp.sendPrompt(${JSON.stringify(prompts[id])});
      cancelAnimationFrame(raf);
      return {fpsDuring:Math.round(frames*1000/(performance.now()-t)),ok:res.ok,ms:Math.round(performance.now()-t),fallback:res.fallback||null,
        status:res.executionStatus,commits:res.committedTxIds?.length||0,
        correction:res.selfCorrection?.reason||null,error:res.ok?null:String(res.error?.code||res.error||'').slice(0,180),
        answer:String(res.explanation||'').slice(0,350)};
    })()`);
    await b.call('Network.setExtraHTTPHeaders',{headers:{}});
    const memoryAfter=await b.call('Runtime.getHeapUsage');
    const after=await ev('window.snapshot413()');
    await shot(id+'-ui');
    await ev('window.aiCopilot.hide();true');
    await shot(id+'-after');
    const fpsAfter=await fps();
    const events=readLedger().slice(start);
    const calls=events.filter(e=>e.event==='dispatch');
    const replies=events.filter(e=>e.event==='response');
    const checks=grade(id,before,after);
    const stopped=events.some(e=>e.event==='budget_stop');
    const verified=!!(!stopped && result.ok && !result.fallback && result.status!=='failed' &&
      (result.commits>0||['executed','repaired'].includes(result.status)) && calls.length && calls.length===replies.length &&
      calls.every(c=>c.case===id&&replies.some(r=>r.seq===c.seq&&r.model?.includes(model))) &&
      (id!=='reference'||calls.some(c=>c.images>0)));
    let passed=verified && Object.values(checks).every(Boolean);
    if(stopped || (verified && Object.values(checks).includes(null) &&
      !Object.values(checks).includes(false))) passed=null;
    const report={id,provider,model,prompt:prompts[id],version,revision:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
      timestamp:new Date().toISOString(),fpsBefore,fpsAfter,heapUsedBytes:[memoryBefore.usedSize,memoryAfter.usedSize],result,events,verified,passed,checks,before,after};
    fs.writeFileSync(file(id+'.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
    console.log(id,{passed,verified,checks,ms:result.ms,requests:calls.length,status:result.status});
    if(passed!==true) process.exitCode=2;
    if(stopped || !calls.length||events.some(e=>e.event==='failure')) break;
  }finally{await b.close();}
}
