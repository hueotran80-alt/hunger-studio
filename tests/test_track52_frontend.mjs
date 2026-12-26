// Exercise real workspace hydration and splitter handlers without hardware GPU access.
import {checkGloss} from './helpers/track50-gloss.mjs';
import assert from 'node:assert/strict';
import { launchCdpBrowser, softwareBrowserOptions } from './helpers/chrome-cdp-harness.mjs';
import {servePython} from './helpers/track50-runtime.mjs';

const server = await servePython(process.argv[2] === 'dist' ? 'dist' : '.');
let b;
try {
  b = await launchCdpBrowser(softwareBrowserOptions());
  await b.call('Network.enable');
  await b.call('Network.setBlockedURLs',{urls:['https://*','wss://*']});
  await b.call('Emulation.setDeviceMetricsOverride',{width:1265,height:713,deviceScaleFactor:1,mobile:false});
  await b.call('Page.addScriptToEvaluateOnNewDocument',{source:'performance.setResourceTimingBufferSize(2000)'});
  await b.navigate(server.baseUrl+'/index.html?workspace=motion',400);
  const run = fn => b.evalAsync('('+fn.toString()+')()',45000);
  await run(async () => {
    for (let i=0;i<300 && !(window.app?.bridge && window.engine?._rendererReady);i++)
      await new Promise(r=>setTimeout(r,50));
    if(!window.app?.bridge || !engine._rendererReady || app._advancedLoaded) throw Error('Missing cold Motion baseline');
    const q=s=>document.querySelector(s);
    const motion=app.mocapUI;
    const requested=pattern=>performance.getEntriesByType('resource').some(r=>pattern.test(new URL(r.name).pathname));
    if(app.codeEditor || motion.ctx || requested(/\/((?:code-editor|browser-mocap|scene-abi-adapter)[.-].*js|mocap_kernel.*wasm)$/))
      throw Error('Motion started unused scripting, overlay or retargeting');
    const video=motion.videoElement;
    for(let i=0;i<120 && !video.seekable.length;i++)await new Promise(r=>setTimeout(r,50));
    if(!video.seekable.length)throw Error('Motion video not seekable');
    let seeks=0;
    video.addEventListener('seeked',e=>{if(e.isTrusted)seeks++});
    app.timelineEngine.seek(10);
    app.timelineEngine.seek(19);
    for(let i=0;i<120 && (video.seeking || !seeks);i++)await new Promise(r=>setTimeout(r,30));
    if(!seeks || video.seeking || Math.abs(video.currentTime-19/app.timelineEngine.fps)>0.001 ||
       app.timelineEngine.currentFrame!==19)throw Error('Real video lost last seek or echoed a stale frame');
    const {width,height}=motion.canvasElement;
    if(width<10||height<10||motion.videoElement.readyState<1)throw Error('Motion video unavailable');
    const oldShow=motion.showOverlay;
    motion.showOverlay=true;
    motion.mocapData={landmarks2D:[[[0.5,0.5,1]]],duration:1};
    motion._drawOverlay(0);
    const pixel=()=>motion.ctx.getImageData(width>>1,height>>1,1,1).data[3];
    if(!pixel())throw Error('First skeleton joint missing');
    // A superseded first request should load WASM but never apply a stale pose.
    const resolve=motion._resolveTargetCharacter;
    let staleTarget=false;
    motion._resolveTargetCharacter=()=>{staleTarget=true;throw Error('Stale character lookup')};
    const pendingApply=motion.applyRetargeting();
    q('#btn-mocap-load-preset').click();
    if(await pendingApply || staleTarget || motion.mocapData || !requested(/\/mocap_kernel.*wasm$/))
      throw Error('Cold retarget did not load its kernel or applied a cancelled pose');
    motion._resolveTargetCharacter=resolve;
    // Hold only the expensive inference boundary. Deliver a late success after both actions.
    // Cancel during the cold import, before permission, model or inference.
    const cold=motion.runTracking();
    q('#btn-mocap-cancel').click();
    if(await cold || motion.browserEngine || motion.isTracking || !requested(/\/browser-mocap[.-].*js$/))
      throw Error('Cold analysis did not load on demand or continued after cancel');
    const infer=motion._trackInBrowser;
    for(const button of ['#btn-mocap-cancel','#btn-mocap-load-preset']){
      let deliver;
      motion._trackInBrowser=()=>new Promise(r=>deliver=r);
      const tracking=motion.runTracking();
      q(button).click();
      deliver({frameCount:1,duration:1,fps:30});
      if(await tracking || motion.mocapData || motion.isTracking || !q('#btn-mocap-apply').disabled)
        throw Error('Late analysis accepted after '+button);
    }
    motion._trackInBrowser=infer;
    motion.showOverlay=false;
    motion._drawOverlay();
    motion.mocapData=null;
    if(pixel())throw Error('Stale skeleton after clear');
    motion.showOverlay=oldShow;
  });
  // Fail the actual dynamic import on the first tab click, then let it retry.
  await b.call('Network.setBlockedURLs',{urls:['https://*','wss://*','*sculpt-mode*']});
  await run(async()=>{
    const wait=()=>new Promise(r=>setTimeout(r,50));
    for(let i=0;i<300 && !(window.app?.bridge && window.engine?._rendererReady);i++)await wait();
    document.querySelector('.workspace-tab[data-workspace=scripting]').click();
    const error=()=>document.querySelector('.studio-toast[data-tone=error]');
    for(let i=0;i<120 && !error();i++)await wait();
    if(!error() || app._advancedPromise || app._advancedLoaded || app.currentWorkspace!=='motion')
      throw Error('Workspace failure did not remain retryable');
    error().querySelector('button').click();
  });
  await b.call('Network.setBlockedURLs',{urls:['https://*','wss://*']});
  const result = await run(async()=>{
    const q=s=>document.querySelector(s);
    const frame=()=>new Promise(r=>requestAnimationFrame(r));
    const tab=name=>q('.dock-tab[data-pane="dock-'+name+'"]').click();
    const workspace=()=>[app.currentWorkspace,document.body.classList.contains('workspace-motion'),q('.workspace-tab.active')?.dataset.workspace];
    const requested=pattern=>performance.getEntriesByType('resource').some(r=>pattern.test(new URL(r.name).pathname));
    const priorSide=document.body.dataset.sidebarSide;
    const custom=app._applyCustomWorkspace({id:'old',baseWorkspace:'scripting',sidebarSide:priorSide==='right'?'left':'right',activeDockPane:'dock-timeline'});
    const pending=app.setWorkspace('scripting');
    const during=workspace();
    await app.setWorkspace('motion');
    await Promise.all([custom,pending]);
    if(document.body.dataset.sidebarSide!==priorSide || !q('#dock-mocap').classList.contains('active'))
      throw Error('Cancelled custom workspace changed the dock or preferences');
    const after=workspace();
    await app.setWorkspace('layout');
    tab('scripting');
    await frame(); await frame();
    const original=app.timelineUI._drawRuler;
    let stale=0;
    app.timelineUI._drawRuler=function(...args){
      if (!q('#dock-timeline').classList.contains('active')) stale++;
      return original.apply(this,args);
    };
    tab('timeline');tab('scripting');
    await new Promise(r=>setTimeout(r,110));
    app.timelineUI._drawRuler=original;
    const timeline=app.timelineUI;
    if(timeline._rulerWidth!==0) throw Error('Expected a hidden timeline');
    let writes=0;
    const observer=new MutationObserver(records=>{writes+=records.length});
    observer.observe(timeline.elements.lanesContainer,{childList:true,subtree:true});
    const selected=app.sceneManager.getActiveObject();
    if(!selected)throw Error("No initial selection");
    app.sceneManager.clearSelection();
    app.sceneManager.select(selected);
    app.timelineEngine.seek(17);
    await frame();await frame();
    observer.disconnect();
    if(writes) throw Error('Hidden timeline rebuilt rows: '+writes);
    tab('timeline');
    await frame();await frame();
    if(!timeline.elements.lanesContainer.childElementCount || timeline._tracksPending ||
       timeline.elements.playheadBadge.textContent!=='17') throw Error('Timeline did not catch up');
    tab('graph-editor');
    await frame();await frame();
    if(!app.graphEditor.width || !app.graphEditor.height)throw Error('Graph not sized');
    tab('scripting');
    await frame();await frame();
    const editor=app.codeEditor;
    if(!editor?.codeArea?.value || !requested(/\/code-editor[.-].*js$/))
      throw Error('Missing scripting module or initial preset after leaving Motion');
    const saved=editor.codeArea.value;
    editor.setCode('a\nb');
    const first=editor.gutter.firstChild;
    editor.setCode('aa\nbb');
    if(editor.gutter.firstChild!==first)throw Error('Same-line typing rebuilt gutter');
    editor.setCode('a\nb\nc');
    if(editor.gutter.textContent!=='1\n2\n3\n')throw Error('Missing line numbers');
    editor.setCode(saved);
    await frame();
    const resize=engine.onResize;
    let calls=0;
    engine.onResize=function(...args){calls++;return resize.apply(this,args)};
    const times=[];
    let sidebarCalls=0, stuck=false, beforeBlur=null, usingDockview=Boolean(window.dockviewWorkspace?.isActive);
    if (usingDockview) {
      const findSash = (vertical) => {
        const sashes = [...document.querySelectorAll('#studio-dockview-host .dv-sash')];
        return sashes.find(s => {
          const r = s.getBoundingClientRect();
          return vertical ? (r.height > 200 && r.left > 500) : (r.width > 400 && r.top > 200);
        });
      };
      const vSash = findSash(true);
      const hSash = findSash(false);
      if (!vSash || !hSash) throw Error('Missing Dockview sashes for outer layout resize');
      const pFire = (target, type, x, y) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX: x, clientY: y }));
      const dragSash = (sash, dx, dy) => {
        const r = sash.getBoundingClientRect();
        const sx = r.left + r.width / 2, sy = r.top + r.height / 2;
        pFire(sash, 'pointerdown', sx, sy);
        for (let i = 1; i <= 12; i++) pFire(document, 'pointermove', sx + (dx * i) / 12, sy + (dy * i) / 12);
        pFire(document, 'pointerup', sx + dx, sy + dy);
      };
      for (let i = 0; i < 24; i++) {
        const t = performance.now();
        dragSash(vSash, i % 2 ? -18 : 18, 0);
        times.push(performance.now() - t);
        await frame();
      }
      await frame(); await frame();
      sidebarCalls = calls;
      dragSash(hSash, 0, -36);
      await frame(); await frame();
      beforeBlur = app.userPreferences.get('panelRatios');
      const vr = vSash.getBoundingClientRect();
      pFire(vSash, 'pointerdown', vr.left + 2, vr.top + 80);
      pFire(document, 'pointermove', vr.left - 16, vr.top + 80);
      await frame();
      window.dispatchEvent(new Event('blur'));
      const atBlur = document.getElementById('inspector-panel').getBoundingClientRect().width;
      pFire(document, 'pointermove', vr.left - 80, vr.top + 80);
      await frame();
      stuck = Math.abs(atBlur - document.getElementById('inspector-panel').getBoundingClientRect().width) > 1;
      pFire(document, 'pointerup', vr.left - 80, vr.top + 80);
      await frame(); await frame();
    } else {
      const fire=(target,type,x,y)=>target.dispatchEvent(new MouseEvent(type,{bubbles:true,clientX:x,clientY:y,buttons:type==='mouseup'?0:1}));
      const drag=(id,x,y)=>{
        fire(q('#resizer-'+id),'mousedown',x,y);
        for(let i=0;i<12;i++)fire(window,'mousemove',x+i,y+i);
        fire(window,'mouseup',x+11,y+11);
      };
      for(let i=0;i<24;i++){
        const t=performance.now();
        drag('sidebar',i%2?920:950,300);
        times.push(performance.now()-t);
        await frame();
      }
      await frame(); await frame();
      sidebarCalls=calls;
      drag('bottom-dock',500,480);
      await frame();await frame();
      beforeBlur=app.userPreferences.get('panelRatios');
      fire(q('#resizer-sidebar'),'mousedown',920,250);
      fire(window,'mousemove',930,250);
      window.dispatchEvent(new Event('blur'));
      const atBlur=document.documentElement.style.getPropertyValue('--user-sidebar-vw');
      fire(window,'mousemove',990,250);
      stuck=atBlur!==document.documentElement.style.getPropertyValue('--user-sidebar-vw')||q('#resizer-sidebar').classList.contains('resizing');
      fire(window,'mouseup',990,250);
      await frame(); await frame();
    }
    engine.onResize=resize;
    const actual=engine.renderer.getSize({set(x,y){return [x,y]}});
    return {during,after,stale,sidebarCalls,stuck,beforeBlur,usingDockview,actual,expected:[engine.container.clientWidth,engine.container.clientHeight],
      p95:times.sort((a,b)=>a-b)[Math.ceil(times.length*.95)-1],median:times[11]};
  });
  await run(async()=>{
    const resources=()=>performance.getEntriesByType('resource').map(r=>new URL(r.name).pathname.split('/').pop());
    const loaded=name=>resources().some(f=>f===name+'.js' || f.startsWith(name+'-') && f.endsWith('.js'));
    const optional=['shader-node-editor','cloud-panel','video-export','video-encoder','video-kernel-bridge'];
    if (app.shaderEditor || app.cloudPanel || optional.some(loaded))
      throw Error('Unused editor or exporter started early: '+optional.filter(loaded));
    const until=async predicate=>{
      for(let i=0;i<100;i++){
        if(predicate())return;
        await new Promise(r=>setTimeout(r,30));
      }
      throw Error('Activation timed out: '+predicate);
    };
    const drop=document.getElementById('viewport-drop-overlay');
    if(!drop || drop.getClientRects().length)throw Error('Inactive drop overlay has a layout box');
    const fileDt=new DataTransfer();
    fileDt.items.add(new File([''], 'probe.glb', {type:'model/gltf-binary'}));
    drop.parentElement.dispatchEvent(new DragEvent('dragenter',{bubbles:true,cancelable:true,dataTransfer:fileDt}));
    if(!drop.getClientRects().length || getComputedStyle(drop).pointerEvents!=='none')
      throw Error('Drop overlay must appear without stealing the drop');
    drop.parentElement.dispatchEvent(new DragEvent('dragleave',{bubbles:true,cancelable:true,dataTransfer:fileDt}));
    if(drop.getClientRects().length)throw Error('Drop overlay remained visible');
    if(loaded('scene-abi-adapter'))throw Error('Scene packer started before bake');
    const {data:meshes}=await agent.scene.find({type:'Mesh'});
    const agentId=meshes.find(m=>m.uuid===sceneManager.getActiveObject()?.uuid)?.agentId;
    if(!agentId)throw Error('No active mesh for bake');
    const result=await agent.bake.map({agentId,mode:'position',width:16,height:16,samples:1,applyToMaterial:false});
    if(!result.ok || result.data.width!==16 || result.data.appliedSlot!==null || !loaded('scene-abi-adapter'))
      throw Error('Cold bake failed '+JSON.stringify(result));
    const area=app.areaManager;
    const root=area.getActiveLeafId();
    const leaf=area.splitLeaf(root,'vertical',0.5,false,{editorType:'shader-editor'});
    await until(()=>app.shaderEditor);
    const editor=app.shaderEditor;
    if (!editor.rootEl.closest('[data-mounted-editor="shader-editor"]') || !editor.targetMaterial)
      throw Error('Cold shader area missing its contents or selection');
    if(!area.joinLeaves(root,leaf.id)) throw Error('Could not restore shader editor');
    if(!editor.container?.isConnected || !editor.container.contains(editor.rootEl))throw Error('Detached shader wrapper');
    document.querySelector('[data-pane="dock-shader-editor"]').click();
    if(!document.querySelector('#dock-shader-editor').contains(editor.rootEl) || app.shaderEditor!==editor)
      throw Error('Shader editor was lost or duplicated');
    document.querySelector('[data-pane="dock-scripting"]').click();
    for(const key of ['_ensureShareDialog','_ensureVideoRenderManager']){
      const [a,b]=await Promise.all([app[key](),app[key]()]);
      if(!a || a!==b)throw Error('Duplicate '+key);
    }
    const status=await agent.video.status();
    if(!status.ok || status.data.locked!==false || !status.data.budget) throw Error('Video status unavailable');
    history.replaceState(null,'','?error_description=sample');
    await app._handleCloudDeepLink();
    const cloud=app.cloudPanel;
    if(!cloud || location.search.includes('error_description')) throw Error('Missed Cloud callback');
    cloud.close();
    document.getElementById('btn-file-cloud').click();
    await until(()=>cloud.overlay && !cloud.overlay.hidden);
    if(app.cloudPanel!==cloud)throw Error('Duplicate Cloud panel');
    cloud.close();
    if(!optional.every(loaded))throw Error('Missing activation evidence: '+optional.filter(m=>!loaded(m)));
  });
  console.log(result);
  const point=await run(()=>{
    const r=engine.domElement.getBoundingClientRect();
    window.cancelIds=[];
    engine.domElement.addEventListener('pointercancel',e=>cancelIds.push(e.pointerId));
    engine.domElement.addEventListener('pointerdown',e=>window.downId=e.pointerId,{once:true,capture:true});
    return {x:r.x+r.width*.3,y:r.y+r.height*.6};
  });
  const mouse=type=>b.call('Input.dispatchMouseEvent',{type,...point,button:'middle',buttons:type==='mouseReleased'?0:4,clickCount:1});
  await mouse('mousePressed');
  await mouse('mouseMoved');
  await run(()=>{
    if(!window.downId || !engine.domElement.hasPointerCapture(downId)) throw Error('No live viewport capture');
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('blur'));
    if(cancelIds.length!==1 || cancelIds[0]!==downId || engine.domElement.hasPointerCapture(downId)
      || engine.controls.state!==-1)throw Error('Viewport gesture survived blur');
  });
  await mouse('mouseReleased');
  const split=await run(async()=>{
    const area=app.areaManager;
    const frame=()=>new Promise(r=>requestAnimationFrame(r));
    const root=area.getActiveLeafId();
    const leaf=area.splitLeaf(root,'vertical',0.5,false,{editorType:'graph-editor'});
    await frame();await frame();
    const graph=app.graphEditor;
    const fit=()=>Math.abs(graph.width-graph.canvas.parentElement.getBoundingClientRect().width)<1 && graph.width>0;
    const mounted=fit();
    const bar=document.querySelector('.area-splitter');
    const rect=bar.getBoundingClientRect();
    const fire=(node,type,x)=>node.dispatchEvent(new PointerEvent(type,{bubbles:true,
      pointerId:9,button:0,clientX:rect.left+x,clientY:rect.top+25}));
    const initial=area.root.ratio;
    const resize=engine.onResize;
    let calls=0;
    engine.onResize=function(...args){calls++;return resize.apply(this,args)};
    fire(bar,'pointerdown',0);
    for(let i=1;i<=12;i++)fire(window,'pointermove',i*4);
    await frame();await frame();
    const moved=area.root.ratio!==initial;
    const during=calls;
    window.dispatchEvent(new Event('blur'));
    await frame();await frame();
    const released=!area._splitterDrag&&!document.body.classList.contains('is-resizing-split');
    const resized=fit();
    fire(window,'pointerup',48);
    engine.onResize=resize;
    if(!area.joinLeaves(root,leaf.id))throw Error('Failed to restore viewport');
    return {mounted,moved,during,released,resized};
  });
  console.log(split);
  assert.deepEqual(split,{mounted:true,moved:true,during:1,released:true,resized:true});
  await checkGloss(b,process.argv[2]==='dist');
  // Real serializer, CloudClient, session and importer. Hold the HTTP boundary only.
  await run(async()=>{
    const panel=app.cloudPanel,client=panel.client,session=app.projectSession;
    const original=client._fetch,auth=client._session;
    const saves=[];
    const wait=async f=>{
      for(let i=0;i<120;i++){
        if(f())return;
        await new Promise(r=>setTimeout(r,25));
      }
      throw Error('Cloud boundary timeout '+f);
    };
    const project={name:'fixture',id:'orig',updatedAt:'v0'};
    panel.currentProjectId=project.id;
    panel.currentProjectRevision=project.updatedAt;
    client._session={provider:'local',accessToken:'fixture',user:{id:'fixture'}};
    client._fetch=async(path,init)=>{
      if(path==='/api/cloud/projects' && init.method==='POST'){
        const payload=JSON.parse(init.body);
        if(payload.id!=='orig'||payload.expectedUpdatedAt!=='v0'||!payload.overwrite||!payload.data)
          throw Error('Missing cloud overwrite metadata');
        project.data=payload.data;
        return new Promise(resolve=>saves.push(updatedAt=>resolve(Response.json({project:{...project,updatedAt}}))));
      }
      if(path==='/api/cloud/projects/other')return Response.json({project:{...project,id:'other'}});
      if(path==='/api/cloud/projects/broken')return Response.json({success:false,error:'forced failure'},{status:503});
      return Response.json({success:true});
    };
    try{
      app.sceneManager.markEdited();
      const first=panel._saveProject(false);
      await wait(()=>saves.length===1);
      app.sceneManager.markEdited();
      const second=panel._saveProject(false);
      await wait(()=>saves.length===2);
      saves[1]('v2');await second;saves[0]('v1');await first;
      if(session.dirty || panel.currentProjectRevision!=='v2')throw Error('Late Cloud response replaced the newer save');
      app.sceneManager.markEdited();
      const prior=app.sceneManager.getActiveObject(),revision=session.revision;
      const opening=panel._openProject('other');
      await wait(()=>session.prompt);
      session.prompt.querySelector('[value=cancel]').click();
      await opening;
      let failed=false;
      try{await panel._openProject('broken')}catch(err){failed=err.message==='forced failure'}
      if(!failed || !session.dirty || session.revision!==revision || app.sceneManager.getActiveObject()!==prior ||
        panel.currentProjectId!=='orig' || panel.currentProjectRevision!=='v2')throw Error('Cloud cancel/failure changed state');
      return true;
    }finally{client._fetch=original;client._session=auth}
  });
  console.log('PASS Cloud HTTP boundary');
  assert.deepEqual(b.pageErrors,[]);
  assert.deepEqual(result.during,['motion',true,'motion']);
  assert.deepEqual(result.after,['motion',true,'motion']);
  assert.equal(result.stale,0);
  assert.ok(result.sidebarCalls>0 && result.sidebarCalls<=26);
  assert.equal(result.stuck,false);
  if (result.usingDockview) {
    assert.ok(result.beforeBlur.sidebarVw >= 14 && result.beforeBlur.sidebarVw <= 42);
    assert.ok(result.beforeBlur.dockDvh >= 14 && result.beforeBlur.dockDvh <= 65);
  } else {
    assert.equal(result.beforeBlur.sidebarVw,26.4);
    assert.equal(result.beforeBlur.dockDvh,31.1);
  }
  assert.deepEqual(result.actual,result.expected);
} finally {
  await b?.close();
  await server.close();
}
