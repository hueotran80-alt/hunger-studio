// Runs inside the isolated Chromium profile after installing the sample.
// Exercise the same package parser, IndexedDB, Worker, registry and real
// SceneManager as the end user. Never reaches a cloud API or a real project.
export async function exerciseLifecycle(pkg){
  const {mgr,sm,reg}=window;
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  function expect(value,why){if(!value)throw Error(why)}
  const status=id=>mgr.snapshot.find(row=>row.id===id)?.status;
  const prefix=id=>'addon.'+id+'.probe';
  const pack=(id,permissions,code)=>new File([JSON.stringify({...pkg,id,permissions:['commands:register',...permissions],
    contributes:{commands:[{id:'probe',labelEn:'Lifecycle probe'}]},code})],id+'.wbs-addon.json');
  async function create(id,permissions,body){
    const code="function activate(sdk){sdk.commands.handle('probe',async()=>{"+body+"})}";
    await mgr.install(pack(id,permissions,code));
    await mgr.enable(id);
    return ()=>reg.executeCommand(prefix(id));
  }
  const total=sm.objects.size,undo=sm.undoStack.length;
  const unchanged=()=>sm.objects.size===total && sm.undoStack.length===undo && !reg.txManager.open;
  const clean=async id=>{
    await mgr.queues.get(id);
    expect(!reg.getCommand(prefix(id))&&!mgr.sessions.has(id),'leaked session '+id);
    const record=(await mgr.storage.list()).find(row=>row.id===id);
    expect(record && !record.enabled,'fault persisted as enabled '+id);
    await mgr.uninstall(id);
  };
  const denied=await create('test.globals',[],String.raw`
    const checks=['fetch','XMLHttpRequest','WebSocket','EventSource','indexedDB','caches','Worker','SharedWorker',
      'importScripts','postMessage','navigator','BroadcastChannel','location','document','localStorage','window','app','THREE'];
    return checks.filter(key=>{try{return typeof self[key]!=='undefined'}catch(err){return err.code!=='E_SANDBOX'}});
  `);
  const ambient=await denied();
  expect(ambient.length===0,'global access '+ambient);
  await mgr.disable('test.globals');
  await clean('test.globals');

  const a=await create('test.storage',['storage:addon'],"const x=await sdk.storage.get('k');await sdk.storage.set('k','private');return x||'empty'");
  const b=await create('test.other',['storage:addon'],"return (await sdk.storage.get('k'))||'empty'");
  expect(await a()==='empty' && await b()==='empty','shared storage');
  await mgr.reload('test.storage');
  expect(await a()==='private','did not restore settings');
  const first=mgr.rows.get('test.storage');
  try{
    await mgr.storage.kv(first,'set','large','đ'.repeat(524288));
    throw Error('quota not enforced');
  }catch(e){expect(e.code==='E_LIMIT','quota '+e.message)}
  expect(await mgr.storage.kv(first,'get','k')==='private','quota failure not atomic');
  await mgr.uninstall('test.storage');
  const fresh=await create('test.storage',['storage:addon'],"return (await sdk.storage.get('k'))||'empty'");
  expect(await fresh()==='empty','old data after reinstall');
  await mgr.storage.kv(first,'get','k').then(()=>{throw Error('stale session')},e=>expect(e.code==='E_STALE',e.message));
  await mgr.uninstall('test.storage');
  await mgr.uninstall('test.other');

  const createCube="await sdk.scene.call('object.create',[{type:'cube'}]);";
  for(const [id,permissions,body,want] of [
    ['test.readonly',['scene:read'],createCube,'E_PERMISSION'],
    ['test.deny',['scene:write'],"await sdk.scene.call('scene.clear',[{confirm:true}])",'E_PERMISSION'],
    ['test.failed',['scene:write'],"await sdk.scene.transaction('Test',async()=>{"+createCube+"throw Error('abort')})",'E_ADDON'],
    ['test.caught',['scene:write'],"try{await sdk.scene.transaction('Test',async()=>{"+createCube+"throw Error('abort')})}catch{}",'E_ADDON'],
  ]){
    const action=await create(id,permissions,body);
    const code=await action().then(()=>null,e=>e.code);
    expect(code===want,id+' '+code);
    await mgr.queues.get(id);
    expect(unchanged() && status(id)==='faulted','left a partial edit '+id);
    await clean(id);
  }
  const pending=await create('test.pending',['scene:write'],createCube+'await new Promise(()=>{})');
  const result=pending().catch(e=>e.code);
  for(let i=0;i<70 && sm.objects.size===total;i++)await wait(20);
  expect(sm.objects.size===total+1 && reg.txManager.open,'pending edit never started');
  await mgr.disable('test.pending');
  expect(await result==='E_CANCELLED' && unchanged(),'disable did not roll back');
  await clean('test.pending');

  const crash='test.startup';
  await mgr.install(pack(crash,[],"function activate(){throw Error('startup failure')}"));
  const failure=await mgr.enable(crash).catch(e=>e.code);
  expect(failure==='E_ADDON' && status(crash)==='faulted' && unchanged(),crash+' '+failure);
  await clean(crash);
  const hung='test.runaway';
  const spin=await create(hung,['storage:addon'],"await sdk.storage.set('started',true);while(true){}");
  // The watchdog starts after successful activation. The marker must persist
  // before timeout, so an unrelated startup delay cannot count as a pass.
  const timer=window.setTimeout;
  window.setTimeout=(fn,ms,...args)=>timer(fn,ms===20000?240:ms,...args);
  let timeout;
  try{timeout=await spin().catch(e=>e.code)}finally{window.setTimeout=timer}
  await mgr.queues.get(hung);
  expect(await mgr.storage.kv(mgr.rows.get(hung),'get','started')===true,'worker never entered command');
  expect(timeout==='E_TIMEOUT' && status(hung)==='faulted' && unchanged(),hung+' '+timeout);
  await clean(hung);
  expect(mgr.sessions.size===1 && reg.getExporter('scene-manifest'),'unrelated sample stopped');
  return 'PASS Worker globals, isolated KV/quota, reinstall, denial, throw/catch, disable, crash and runaway termination';
}
