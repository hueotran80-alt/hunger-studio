import {coolDown} from './helpers/track50-cooldown.mjs';
import {scheduledFrames} from './helpers/track50-frame-checks.mjs';
import {extraMutants} from './helpers/track52-mutations.mjs';
import { mutants } from './helpers/track50-mutations.mjs';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from '../vendor/three/addons/libs/fflate.module.js';
import { decodePngRgbaNode, analyzeRgbaPixels, assertViewportImageValid } from './track4/visual_assertions.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { launchCdpBrowser, softwareBrowserOptions, startStaticTestServer } from './helpers/chrome-cdp-harness.mjs';

const dist = process.argv.includes('--dist');
const rootDir = path.resolve(dist ? 'dist' : '.');
const wait = ms => new Promise(r => setTimeout(r, ms));
const software = process.argv.includes('--software');
const runMutations = process.argv.includes('--mutations');
const targets = [...mutants, ...extraMutants];
if (runMutations) {
  assert.ok(!dist && !process.env.TRACK50_SHOTS);
  assert.equal(mutants.length, 24);
  assert.equal(extraMutants.length, 6);
  assert.equal(new Set(targets.map(([id]) => id)).size, targets.length);
  // Reject missing or ambiguous edits before paying for a browser run.
  for (const [id, file, from] of targets) {
    assert.equal(fs.readFileSync(file, 'utf8').split(from).length, 2, 'unique anchor ' + id);
  }
}
const b = await launchCdpBrowser(software ? softwareBrowserOptions() : {});
const ev = s => b.evalAsync(s, 30000);
const size = (width, height) => b.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
async function shot(name) {
  if (!process.env.TRACK50_SHOTS) return;
  fs.mkdirSync(process.env.TRACK50_SHOTS, { recursive: true });
  const { data } = await b.call('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(process.env.TRACK50_SHOTS, name + '.png'), Buffer.from(data, 'base64'));
}
async function key(key, code = key, modifiers = 0) {
  for (const type of ['keyDown', 'keyUp']) await b.call('Input.dispatchKeyEvent', {
    type, key, code, modifiers, ...(key==='Enter' && type==='keyDown'?{text:'\r'}:{}),
    windowsVirtualKeyCode: key === 'Enter' ? 13 : key === 'Delete' ? 46 : key === 'F9' ? 120 : key.toUpperCase().charCodeAt(0),
  });
  await wait(80);
}
async function check(id, expr) {
  const value = await ev(expr);
  assert.equal(value, true, id);
  console.log('PASS', id);
}
async function until(expr) {
  return ev(`(async()=>{for(let i=0;i<120;i++){if(${expr})return true;await new Promise(r=>setTimeout(r,50))}return false})()`);
}
async function boot(url) {
  await size(1280, 720);
  await b.navigate(url, 800);
  assert.ok(await until('window.app?.projectSession && window.__STUDIO_INTERACTIVE_MS__'), 'boot');
  await ev(`(async()=>{
    await app._ensureAdvancedSubsystems();
    await engine.rendererReadyPromise;
    engine.requestRender();
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    if (!engine._rendererReady) throw Error('Renderer initialization failed');
    window.sm=sceneManager; window.ps=app.projectSession;
    window.q=s=>document.querySelector(s);
    window.unload=()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true}));
    window.make=()=>{const o=new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial());
      o.name='Track50';sm.addObject(o,null,false,true);sm.select(o,false);return o};
    window.pick=(text,name='test.json')=>{const dt=new DataTransfer();dt.items.add(new File([text],name));
      const input=q('#file-input-project');input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}))};
    window.closeInfo=()=>q('#wbs-info-dialog-backdrop button').click();
  })()`);
}
async function safety() {
  await check('frame intervals', '('+scheduledFrames+')(false)');
  await check('full detail',`(()=>{
    const g=engine.viewportGovernor;
    const prev=g.lowFpsProtection;
    g.beginInteraction('orbit');
    for(let i=0;i<4;i++)g.recordQueue(g.gesture,1,200,3);
    g.settleNow(true);
    if(!g.lowFpsProtection)return false;
    const idle=g.getEffectiveLodBias();
    g.lowFpsProtection=prev;
    return idle===1;
  })()`);
  await check('capture quality',`(()=>{
    const g=engine.viewportGovernor;
    g.beginInteraction('orbit');
    if(!g.isNavigating)return false;
    engine.rasterRenderer.captureStill(engine.scene,engine.camera,{width:320,height:180});
    return !g.isNavigating&&engine.renderer.getPixelRatio()===engine._getViewportPixelRatio();
  })()`);
  await check('VI', "document.documentElement.lang==='vi' && q('#menu-file > .menu-btn').textContent.trim()==='Tệp'");
  const point=await ev(`(()=>{const r=q('#menu-file > .menu-btn').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  const mouse=type=>b.call('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
  await mouse('mousePressed');
  const opened=await ev("!!q('#menu-file.open .menu-dropdown')?.getClientRects().length");
  await mouse('mouseReleased');
  await check('menu press',opened+" && !!q('#menu-file.open')");
  await mouse('mousePressed');
  await mouse('mouseReleased');
  await check('menu close',"!q('#menu-file.open')");
  await ev("q('#menu-file > .menu-btn').focus()");
  await key('Enter','Enter');
  await check('menu keyboard',"!!q('#menu-file.open')");
  await ev("q('#menu-file > .menu-btn').click();true");
  await check('menu synthetic',"!q('#menu-file.open')");
  await check('clean boot', '!ps.dirty && !unload()');
  await check('tabs VI','q("#workspace-tabs").scrollWidth<=q("#workspace-tabs").clientWidth');
  // Three resets frame statistics. Wait for the post-captureStill frame to finish
  // presenting on WebGPU/SwiftShader, then inspect the canvas center.
  await ev(`(async()=>{
    engine.requestRender?.();
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    await engine.renderer.backend?.device?.queue?.onSubmittedWorkDone?.();
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  })()`);
  const clip=await ev(`(()=>{const r=engine.renderer.domElement.getBoundingClientRect();
    return {x:r.x+r.width*.3,y:r.y+r.height*.25,width:r.width*.4,height:r.height*.5,scale:1}})()`);
  const {data}=await b.call('Page.captureScreenshot',{format:'png',clip});
  const {width,height,rgba}=decodePngRgbaNode(data);
  assertViewportImageValid(analyzeRgbaPixels(width,height,rgba),'default viewport');
  console.log('PASS viewport pixels');
  await check('GPU backlog', '('+scheduledFrames+')(true)');
  await check('loader removed',"!q('#viewport-loading')");
  await shot('studio-vi');
  await check('registry parity',`(async()=>{
    const all=(await agent.docs.all()).data;
    const docs=all.filter(d=>d.kind==='api'),tools=app.commandRegistry.listTools({source:'agent'});
    return docs.length>100 && all.some(d=>d.kind==='control') && tools.length===docs.length &&
      docs.every(d=>{const tool=app.commandRegistry.getTool(d.toolId);
        return tool && tool.description===d.overview && JSON.stringify(tool.params)===JSON.stringify(d.params)
          && (!d.browserOnly || !tool.public)});
  })()`);
  await ev('window.obj=make(); window.hist=sm.undoStack.length; window.n=sm.objects.size; true');
  await check('dirty', 'ps.dirty && unload()');
  for (const [id, open, selector, close] of [
    ['info', "app._showInfoDialog('Info','Studio')", '#wbs-info-dialog-backdrop', 'closeInfo()'],
    ['feedback', 'await app._ensureFeedbackDialog();feedbackDialog.open()', '.fb-backdrop', 'feedbackDialog.close()'],
    ['history', 'await app.openHistoryPanel()', '.hunger-history-backdrop', 'historyPanel.close()'],
  ]) {
    if (id==='feedback') await ev("q('#menu-file > .menu-btn').focus()");
    await ev(`(async()=>{const hidden=document.createElement('div');hidden.className='ss-backdrop';hidden.id='fixture';hidden.style.display='none';document.body.prepend(hidden);
      ${open}; })()`);
    await wait(150);
    if (id==='feedback') {
      await ev("q('.fb-backdrop textarea').focus()");
      await key('Delete');
      await check('typing', "!!obj.parent && document.activeElement.tagName==='TEXTAREA'");
    }
    await ev(`q('${selector} button:not([disabled])').focus()`);
    await check('focus '+id,`!!document.activeElement.closest('${selector}')`);
    await key('Delete');
    await check(id, '!!obj.parent && sm.undoStack.length===hist');
    if (id==='feedback') await shot(id);
    await ev(close+";q('#fixture').remove();true");
    if (id==='feedback') await check('return focus',"document.activeElement===q('#menu-file > .menu-btn')");
  }
  await ev(`q('[data-pane="dock-graph-editor"]').click();
    timelineEngine.insertKeyframe(obj,10,['position'],'bezier');
    graphEditor.selectKeyframe('position.x',10);q('#graph-editor').focus();
    window.points=()=>timelineEngine.getFCurvePoints(obj,'position.x')?.points?.length||0;
    window.h0=sm.undoStack.length;true`);
  assert.ok(await until("q('#tl-ruler-wrapper').getBoundingClientRect().width===0 && timelineUI._rulerWidth===0"), 'hidden timeline');
  await check('hidden timeline', `(()=>{const badge=q('#tl-playhead-badge'),old=badge.textContent;
    timelineEngine.seek(24);return badge.textContent===old && q('#timeline-current-frame').textContent==='24'})()`);
  for (const keyName of ['r','g','s','Tab']) {
    await ev(`engine.setTransformMode('${keyName==='g'?'rotate':'translate'}');q('#graph-editor').focus();true`);
    await key(keyName,keyName==='Tab'?'Tab':'Key'+keyName.toUpperCase());
    await check('graph '+keyName,`engine.currentTransformMode==='${keyName==='g'?'rotate':'translate'}' && !editMode.isActive && !app.modalTransform?.isActive`);
  }
  await ev("q('#graph-editor').focus()");
  await check('last seek',`(()=>{
    const ui=app.mocapUI,old=ui.videoElement;
    try{
      const v=ui.videoElement={paused:true,duration:20,currentTime:0,seeking:true,seekable:{length:1,start:()=>0,end:()=>20}};
      timelineEngine.seek(18);
      timelineEngine.seek(19);
      if(v.currentTime!==0)return false;
      v.seeking=false;
      old.dispatchEvent(new Event('seeked'));
      if(v.currentTime!==19/timelineEngine.fps)return false;
      timelineEngine.seek(20);
      if(v.currentTime!==20/timelineEngine.fps)return false;
      v.seeking=true;
      timelineEngine.seek(21);
      ui.seek(1);
      v.seeking=false;
      old.dispatchEvent(new Event('seeked'));
      return v.currentTime===1;
    }finally{ui.videoElement=old;timelineEngine.seek(20)}
  })()`);
  await check('video seek echo',`(()=>{
    const ui=app.mocapUI,old=ui.videoElement,counter=q('#timeline-current-frame');
    try{
      ui.videoElement={paused:true,duration:20,currentTime:0,seeking:false};
      timelineEngine.seek(19);
      if(ui.videoElement.currentTime!==0)return false;
      ui.videoElement.seekable={length:1,start:()=>0,end:()=>20};
      timelineEngine.seek(21);
      if(ui.videoElement.currentTime!==21/timelineEngine.fps)return false;
      ui.videoElement.seeking=true;
      timelineEngine.seek(24);
      ui.videoElement.currentTime=0;
      ui._onVideoTimeUpdate();
      if(counter.textContent!=='24')return false;
      ui.seek(1);
      return counter.textContent===String(timelineEngine.fps);
    } finally {ui.videoElement=old; timelineEngine.seek(24)}
  })()`);
  await check('graph fixture',"document.activeElement===q('#graph-editor') && points()===1 && graphEditor.selectedKeys.size===1");
  await check('graph modifiers', `(() => {
    for (const extra of [{ctrlKey:true},{metaKey:true},{altKey:true},{isComposing:true},{keyCode:229},{cancel:true}]) {
      const ev = new KeyboardEvent('keydown', {key:'x', bubbles:true, cancelable:true, ...extra});
      if (extra.cancel) ev.preventDefault();
      q('#graph-editor').dispatchEvent(ev);
    }
    return !!obj.parent && points()===1 && graphEditor.selectedKeys.size===1 && sm.undoStack.length===h0;
  })()`);
  await ev("window.graphLeak=false;window.addEventListener('keydown',e=>{if(e.key==='Delete'&&e.target.closest('#graph-editor'))window.graphLeak=true});true");
  await key('Delete');
  await check('graph delete','!graphLeak && points()===0 && !!obj.parent && sm.undoStack.length===h0+1');
  await key('Delete');
  await check('empty graph','!!obj.parent && sm.undoStack.length===h0+1');
  await ev("q('[data-pane=dock-timeline]').click();true");
  assert.ok(await until("q('#tl-playhead-badge').textContent==='24' && timelineUI._rulerWidth>0"), 'shown timeline');
  await ev("q('#graph-editor').blur();modelingSuite.setCursorPosition(3,1,2);sculptMode.enter(obj);sculptMode.setBrush('smooth');app._showInfoDialog('Info','Studio');true");
  await key('i','KeyI');
  await key('x','KeyX');
  await key('C','KeyC',8);
  await check('sculpt modal', "sculptMode.isActive && sculptMode.brushType==='smooth' && modelingSuite.cursorPosition.x===3");
  await ev('closeInfo();true');
  await key('C','KeyC',8);
  await check('sculpt cursor',"sculptMode.brushType==='crease' && modelingSuite.cursorPosition.x===3");
  await key('i','KeyI');
  await check('sculpt brush',"sculptMode.brushType==='inflate'");
  await ev("sculptMode.exit();modelingSuite._showAdjustPrimitiveOp(obj,'cube',{width:1,height:1,depth:1});q('#b-op-close-btn').click();true");
  await key('F9');
  await check('F9',"q('.b-op-body').getBoundingClientRect().height>0 && !modelingSuite.lastOpCollapsed");
  await key('Delete');
  await check('viewport delete','!obj.parent');
  await check('HDR reset',`(()=>{const input=q('#input-load-hdri'),env=shadingPopover.environmentStudio,load=env.loadHDRFile;
    let hits=0;env.loadHDRFile=()=>hits++;try{for(let i=0;i<2;i++){const dt=new DataTransfer();
    dt.items.add(new File(['hdr'],'test.hdr'));input.files=dt.files;input.dispatchEvent(new Event('change'));
    if(input.value)return false}return hits===2}finally{env.loadHDRFile=load}})()`);
  for(const [w,h] of [[860,820],[390,844]]) {
    await size(w,h);await ev("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");
    await ev("q('#btn-drawer-sidebar').click()");await wait(300);
    await check('drawer '+w,`(()=>{const r=q('#sidebar-right').getBoundingClientRect();return r.width>0 && r.top>=q('.blender-header').getBoundingClientRect().bottom-1})()`);
    await shot('drawer-'+w);
    await ev("q('#btn-drawer-sidebar').click()");
  }
  await size(1280,720);
}
async function projects() {
  await ev(`window.source=exporter.exportProjectJSON({download:false});window.obj=make();window.n=sm.objects.size;
    window.hist=sm.undoStack.length;window.intact=()=>!!obj.parent && sm.objects.size===n && sm.getActiveObject()===obj && sm.undoStack.length===hist && unload();true`);
  const original=JSON.parse(await ev('source'));
  const invalidGraph=structuredClone(original);
  invalidGraph.sceneGraph.object.children[0].name=42;
  for(const [name,content] of [
    ['name.json','{"objects":[{"name":"ok"},{"name":42}]}'],
    ['vector.json','{"objects":[{"position":[1]}]}'],
    ['graph-name.json',JSON.stringify(invalidGraph)],
    ['scatter.json',JSON.stringify({...original,scatterGroups:{bad:{matrices:{__f32:true,data:'AAA='}}}})],
    ...[{objects:[null]},{dataBlocks:'oops'},{dataBlocks:{materials:'oops'}},{paintStacks:{bad:'broken'}},
      {collectionsData:{collections:[{id:'loop',parentId:'loop'}]}}].map((extra,i)=>['metadata'+i+'.json',JSON.stringify({...original,...extra})]),
    ['bad.json','{}'],
    ['collections.json', JSON.stringify({ ...JSON.parse(await ev('source')), collectionsData:{collections:[null]} })],
    ['syntax.json','{'],['bad.wbs','junk'],['graph.json','{"sceneGraph":{"object":{}}}'],['legacy.json','{"objects":[null]}']]){
    await ev(`pick(${JSON.stringify(content)},'${name}')`);
    assert.ok(await until("q('#wbs-info-dialog-backdrop') || q('#project-discard') || !obj.parent"),'file event');
    await check(name,"!!q('#wbs-info-dialog-backdrop') && intact()");
    await ev('closeInfo()');
  }
  for(const manifest of ['{','{}']) {
    const zip=zipSync({'manifest.json':strToU8(manifest)});
    await check('bad archive '+manifest,`(async()=>{try{
      await exporter.importProjectJSON(new Uint8Array([${zip}]),{beforeReplace:()=>true});
      return false;
    }catch{return intact()}})()`);
  }
  for (const [owner, method] of [['sm','addObject'],['sm.collectionManager','fromJSON']]) {
    await check('isolated '+method,`(async()=>{
      const owner=${owner},old=owner.${method},rev=ps.revision,gen=ps.generation;
      const root=obj.parent,redo=sm.redoStack.slice(),undo=sm.undoStack.slice(),frame=timelineEngine.currentFrame;
      owner.${method}=()=>{throw Error('forced ${method}')};
      try{await exporter.importProjectJSON(source,{beforeReplace:()=>true});return false}
      catch(e){return e.message==='forced ${method}' && intact() && obj.parent===root && rev===ps.revision &&
        gen===ps.generation && frame===timelineEngine.currentFrame && redo.length===sm.redoStack.length &&
        redo.every((v,i)=>v===sm.redoStack[i]) && undo.every((v,i)=>v===sm.undoStack[i])}
      finally{owner.${method}=old}
    })()`);
  }
  await check('cancel disposal',`(async()=>{
    const gp=THREE.BufferGeometry.prototype,mp=THREE.Material.prototype,g=gp.dispose,m=mp.dispose;
    let geos=0,mats=0;gp.dispose=function(){geos++;g.call(this)};mp.dispose=function(){mats++;m.call(this)};
    try{for(const data of [{objects:[{},{},{}]},source]){
      geos=mats=0;
      const r=await exporter.importProjectJSON(data,{beforeReplace:()=>false});
      if(!r.cancelled || !geos || !mats || !intact())return false;
    }return true}finally{gp.dispose=g;mp.dispose=m}
  })()`);
  await check('stale new',`(async()=>{
    const confirm=ps.confirmReplace;
    try{ps.confirmReplace=async()=>{ps.generation++;return true};q('#btn-file-new').click();
      await new Promise(r=>setTimeout(r,30));return intact()}finally{ps.confirmReplace=confirm}
  })()`);
  await ev("pick(source)");
  assert.ok(await until("q('#project-discard') || !obj.parent"),'open');
  await check('confirm',"!!q('#project-discard[open]') && intact()");
  await check('centered', "(()=>{const r=ps.prompt.getBoundingClientRect();return Math.abs(r.x+r.width/2-innerWidth/2)<2 && Math.abs(r.y+r.height/2-innerHeight/2)<2})()");
  await check('cancel contrast', "getComputedStyle(q('#project-discard button')).backgroundColor!=='rgb(239, 239, 239)'");
  await shot('replace');
  await ev("q('#project-discard button[value=cancel]').click()");assert.ok(await until("!ps.prompt"));
  await check('cancel','intact() && !ps.prompt');
  await ev("q('#btn-file-new').click()");await wait(80);
  await check('new confirm','!!ps.prompt && intact()');
  await ev('ps.prompt.close()');assert.ok(await until('!ps.prompt'));
  await check('new cancel','intact()');
  await ev("var sceneData=JSON.parse(source);Object.assign(sceneData.timelineConfig,{startFrame:2,endFrame:212,fps:24,currentFrame:12});window.source=JSON.stringify(sceneData);true");
  await ev("pick(source)");
  assert.ok(await until('ps.prompt'));
  await ev("q('#project-discard button[value=replace]').click()");
  assert.ok(await until('!ps.prompt && !obj.parent'));
  await check('replace','sm.objects.size===n-1 && !unload() && !sm.undoStack.length');
  await check('range restored', "q('#tl-input-start-frame').value==='2' && q('#tl-input-end-frame').value==='212' && q('#tl-select-fps').value==='24' && q('#timeline-current-frame').textContent==='12'");
  await check('WBS revision',`(async()=>{const trigger=exporter.triggerDownload;let sent=0;exporter.triggerDownload=()=>sent++;
    try{make();const pending=app._saveProject(true);sm.markEdited();await pending;return sent===1 && unload()}finally{exporter.triggerDownload=trigger}})()`);
  await check('internal export',"!!exporter.exportProjectJSON({download:false}) && unload()");
  await check('save failed',"(async()=>{try{await ps.save(()=>{throw Error('failed')})}catch{return unload()}return false})()");
  await check('cloud cancel',`(async()=>{
    const panel=await app._ensureCloudPanel(),old=panel.client.getProject;
    panel.client.getProject=async()=>({project:{id:'other',data:JSON.parse(source)}});
    try{const prev=panel.currentProjectId, current=sm.objects.size;
      const opening=panel._openProject('other');
      for(let i=0;!ps.prompt&&i<100;i++)await new Promise(r=>setTimeout(r,20));
      if(!ps.prompt)return false;
      ps.prompt.close();await opening;
      return sm.objects.size===current && panel.currentProjectId===prev && unload()
    }finally{panel.client.getProject=old}
  })()`);
  await check('cloud failure',`(async()=>{
    const cp=app.cloudPanel,read=cp.client.getProject,open=exporter.importProjectJSON;
    if(!cp.overlay)cp._buildDom();cp.currentProjectId='old';cp.currentProjectRevision='v0';
    cp.client.getProject=async()=>({project:{id:'other',updatedAt:'v1',data:{}}});
    exporter.importProjectJSON=async()=>({success:false});
    try{await cp._openProject('other');return false}
    catch(e){return /Could not open/.test(e.message)&&cp.currentProjectId==='old'&&cp.currentProjectRevision==='v0'}
    finally{cp.client.getProject=read;exporter.importProjectJSON=open}
  })()`);
  await check('cloud sequence',`(async()=>{
    const cp=app.cloudPanel,save=cp.client.saveProject,signed=cp.client.isSignedIn,refresh=cp.refreshAll,queue=[];
    cp.client.isSignedIn=()=>true;cp.refreshAll=async()=>{};
    cp.client.saveProject=()=>new Promise(resolve=>queue.push(rev=>resolve({project:{id:'old',updatedAt:rev}})));
    try{const a=cp._saveProject(false);sm.markEdited();const b=cp._saveProject(false);
      queue[1]('v2');await b;queue[0]('v1');await a;
      return cp.currentProjectRevision==='v2'&&!unload()
    }finally{cp.client.saveProject=save;cp.client.isSignedIn=signed;cp.refreshAll=refresh}
  })()`);
  await check('local only',`(async()=>{
    const cp=app.cloudPanel,trigger=exporter.triggerDownload;let sent=0;exporter.triggerDownload=()=>sent++;
    try{sm.markEdited();await app._saveProject();return sent===1 && unload() && cp.currentProjectRevision==='v2'}
    finally{exporter.triggerDownload=trigger;cp.currentProjectId='';cp.currentProjectRevision=null}
  })()`);
  await check('draft error',`(async()=>{
    await app.saveAutosaveNow();await app._offerDraftRestore();
    const banner=q('#autosave-restore-banner'),open=exporter.importProjectJSON;
    exporter.importProjectJSON=async()=>{throw Error('forced restore')};
    try{await banner.querySelector('button').onclick();return banner.isConnected && q('#wbs-info-dialog-backdrop')?.textContent.includes('forced restore')}
    finally{exporter.importProjectJSON=open;if(q('#wbs-info-dialog-backdrop'))closeInfo();banner.remove()}
  })()`);
  await check('save snapshot',"(async()=>{await ps.save(()=>exporter.exportProjectJSON({download:false}));return !unload()})()");
  await check('stale open',`(async()=>{const opts=ps.openOptions();ps.replaced();
    const count=sm.objects.size;const r=await exporter.importProjectJSON({objects:[]},opts);
    return r.cancelled && sm.objects.size===count})()`);
  await check('WBS import',`(async()=>{const count=sm.objects.size;
    const pkg=await exporter.exportProjectPackage({download:false});
    const r=await exporter.importUniversal(new File([pkg.blob],'scene.wbs'));
    return r.success && sm.objects.size===count && !unload()})()`);
  await check('seek clean', "(()=>{timelineEngine.seek(17);return !unload()})()");
  await check('NLA dirty',`(()=>{const target=[...sm.objects.values()].find(o=>o.isMesh);
    return !!target && !!timelineEngine.addNLATrack(target,'Track50') && unload()})()`);
  await check('JSON save',`(async()=>{const trigger=exporter.triggerDownload;let sent=0;exporter.triggerDownload=()=>sent++;
    try{await app._saveProject();return sent===1 && !unload()}finally{exporter.triggerDownload=trigger}})()`);
  await check('legacy empty',"(async()=>{const result=await exporter.importUniversal(new File(['{\"objects\":[]}'],'legacy.json'));return result.success && !sm.objects.size && !unload()})()");
}
// Each mutation is served only to this isolated dev browser. A crash, timeout,
// missing anchor or failure of a different assertion never counts as a kill.
let mutant, hits;
const server=await startStaticTestServer({rootDir,onRequest(req,res){
  if (mutant && req.url.split('?')[0] === '/'+mutant[1]) {
    hits++;
    res.writeHead(200,{'Content-Type':mutant[1].endsWith('.css')?'text/css':'text/javascript','Cache-Control':'no-store'});
    res.end(mutant[4]);return true;
  }
  if (!req.url.startsWith('/api/')) return false;
  res.writeHead(200,{'Content-Type':'application/json'});res.end('{}');return true;
}});
try {
  await b.call('Network.enable');
  await b.call('Network.setBlockedURLs',{urls:['https://*','ws://*','wss://*']});
  await boot(server.baseUrl+'/index.html?lang=vi');
  await safety();
  await projects();
  await ev("make();q('#btn-file-new').click();true");
  assert.ok(await until('ps.prompt'));
  await ev("q('#project-discard button[value=replace]').click()");
  assert.ok(await until('!ps.prompt && !unload() && sm.objects.size===2'), 'new default project');
  // Real browser navigation. A trusted key activates Chromium's unload prompt.
  await key('Shift','ShiftLeft',8);
  await ev('make(); true');
  let seenUnload = false;
  const onDialog = async event => {
    const msg = JSON.parse(event.data);
    if (msg.method !== 'Page.javascriptDialogOpening') return;
    seenUnload = msg.params.type === 'beforeunload';
    await b.call('Page.handleJavaScriptDialog',{accept:false});
  };
  b.ws.addEventListener('message',onDialog);
  try {
    await b.call('Page.reload');
    for(let i=0; !seenUnload && i<60;i++) await wait(50);
    assert.ok(seenUnload,'native beforeunload');
    await check('stay dirty','ps.dirty && sm.objects.size===3');
    await ev('ps.saved=ps.revision;true');
  } finally { b.ws.removeEventListener('message',onDialog); }
  await boot(server.baseUrl+'/index.html?lang=en');
  await check('EN',"document.documentElement.lang==='en' && q('#menu-file > .menu-btn').textContent.trim()==='File'");
  await check('tabs EN','q("#workspace-tabs").scrollWidth<=q("#workspace-tabs").clientWidth');
  await shot('studio-en');
  await check('idle Layout', '!app.cloudPanel && !app.shaderEditor');
  await ev(`q('[data-pane="dock-shader-editor"]').click();
    q('[data-pane="dock-scripting"]').click();
    q('[data-pane="dock-shader-editor"]').click();true`);
  assert.ok(await until('app.shaderEditor?.rootEl?.isConnected'), 'cold shader tab');
  await check('shader single mount', `q('#dock-shader-editor').contains(app.shaderEditor.rootEl) &&
    document.querySelectorAll('#sg-add-node-select').length===1 && !ps.dirty`);
  assert.deepEqual(b.pageErrors,[]);
  if (!runMutations) {
    await b.navigate(server.baseUrl+'/index.html?lang=vi&workspace=motion',800);
    assert.ok(await until('window.mocapUI?.videoElement?.readyState>=1 && window.timelineEngine'), 'video metadata');
    await check('motion log timestamps',String.raw`(()=>{
      const times=[...document.querySelectorAll('#mocap-log-box > div > span:first-child')];
      return times.length>0 && times.every(t=>/^\[(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\]$/.test(t.textContent));
    })()`);
    await check('motion video counter',`(async()=>{
      const el=document.getElementById('timeline-current-frame');
      let writes=0;
      const mo=new MutationObserver(r=>writes+=r.length);
      mo.observe(el,{childList:true});
      for(let i=1;i<=60;i++){
        timelineEngine.seek(i);
        await new Promise(requestAnimationFrame);
        if(el.textContent!==String(i)) return false;
      }
      mo.disconnect();
      return writes===60;
    })()`);
    assert.deepEqual(b.pageErrors,[]);
  }
  if (runMutations) {
    await b.call('Network.setCacheDisabled',{cacheDisabled:true});
    // Native dialogs in a background CDP target can leave activeElement set
    // without matching :focus. Bring the test page to the front before probing.
    await b.call('Page.bringToFront');
    await b.call('Emulation.setFocusEmulationEnabled',{enabled:true});
    await boot(server.baseUrl+'/index.html?lang=vi');
    for(const [id,,,,probe] of extraMutants)await check(id,'('+probe+')()');
    assert.deepEqual(b.pageErrors,[]);
    for (const [id,file,from,to,probe] of targets) {
      if (software && process.platform==='darwin') await coolDown();
      const source=fs.readFileSync(file,'utf8');
      hits=0;
      mutant=[id,file,from,to,source.replace(from,to)];
      await boot(server.baseUrl+'/index.html?lang=vi');
      await assert.rejects(async()=>{
        if(probe)await check(id,'('+probe+')()');
        else if (['vector.json','cloud sequence','local only','cancel disposal','bad.json','confirm','WBS revision','NLA dirty'].includes(id)) await projects();
        else await safety();
      }, err=>{
        const expected = id==='graph r' ? 'graph Tab' : id; // P1-04 moved plain G/R/S out of engine.js; Tab is the engine shortcut proving hasGraphFocus()
        return err.code==='ERR_ASSERTION' && err.message.startsWith(expected+'\n') && err.actual===false;
      }, id);
      assert.ok(hits>0,id);
      assert.deepEqual(b.pageErrors,[]);
      // Leave the deliberately broken fixture before navigating the same CDP tab.
      await ev('ps.saved=ps.revision;true');
      console.log('KILLED',id);
    }
    console.log('KILLED',mutants.length+'/'+mutants.length,'+',extraMutants.length+'/'+extraMutants.length);
  }
} finally {await b.close();await server.close()}
