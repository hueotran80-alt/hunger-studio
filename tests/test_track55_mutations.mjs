import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {launchCdpBrowser,startStaticTestServer} from './helpers/chrome-cdp-harness.mjs';
import {__cloudflareWorkerInternals as edge} from '../cloudflare/worker.js';

// One fresh Chromium realm per observation. Only serve an in-memory mutation,
// require the exact expected *bad* behavior, never count errors as kills.
const sample=JSON.parse(readFileSync('addons/examples/grid-array-auditor.wbs-addon.json'));
const map=readFileSync('index.html','utf8').match(/<script type="importmap"[\s\S]*?<\/script>/)[0];
const worker='/js/addons/addon-sandbox-worker.js';
const policy=edge.applySecurityHeaders(new Response(''),worker,{}).headers.get('content-security-policy');
let active,mutated,hits,serial=0;
const server=await startStaticTestServer({onRequest(req,res){
  const path=req.url.split('?')[0];
  if(path==='/probe'){
    res.writeHead(200,{'Content-Type':'text/html'});
    res.end('<!doctype html>'+map+'<body></body>');
    return true;
  }
  if(path!==worker && path!==active?.path)return false;
  let source=readFileSync('.'+path,'utf8');
  if(active?.path===path){
    if(mutated)source=source.replace(active.from,()=>active.to);
    hits++;
  }
  res.setHeader('Content-Type','text/javascript');
  res.setHeader('Cache-Control','no-store');
  if(path===worker)res.setHeader('Content-Security-Policy',active.id===1?policy.replace("connect-src 'none';",''):policy);
  res.end(source);
  return true;
}});
async function observe(n,pkg){
  const {CommandRegistry}=await import('/js/core/command-registry.js');
  const reg=new CommandRegistry();
  const app={commandRegistry:reg};
  if(n===3){
    const {CommandPaletteUI}=await import('/js/ui/command-palette.js');
    let marker='never called';
    reg.registerCommand({id:'addon.example.check',source:'addon:example',run:(...args)=>{marker=args.length?args[0]===app?'app':'other':'empty'}});
    const palette=new CommandPaletteUI({app,commandRegistry:reg,userPreferences:{}});
    palette._executeCommand(palette._commands.get('addon.example.check'));
    return marker;
  }
  if(n===4){
    reg.registerTool({id:'internal.probe',public:false,handler:()=> 'private'});
    return reg.invokeTool('internal.probe',[],{caller:'addon',readOnly:true}).catch(e=>e.code);
  }
  if(n===5){
    reg.registerExporter({format:'glb',export:()=> 'core'});
    try{reg.registerExporter({format:'glb',source:'addon:example',export:()=> 'replaced'},{replace:true})}
    catch(err){return err.code}
    return reg.runExporter('glb');
  }
  if(n===9){
    const {validateManifest}=await import('/js/addons/addon-manifest.js');
    try{return validateManifest({...pkg,sdkVersion:'2.0'}).sdkVersion}
    catch(err){return err.code}
  }
  if(n===8){
    const THREE=await import('three');
    const {SceneManager}=await import('/js/core/scene-manager.js');
    const {createAgent}=await import('/js/agent/agent-api.js');
    const {syncAgentToolsToRegistry}=await import('/js/agent/agent-registry-sync.js');
    const scene=new THREE.Scene();
    app.sceneManager=new SceneManager(scene);
    app.engine={scene,camera:new THREE.PerspectiveCamera(),requestRender(){}};
    const agent=await createAgent(app);
    await syncAgentToolsToRegistry({commandRegistry:reg,sceneManager:app.sceneManager,agent});
  }
  const {createAddonManager}=await import('/js/addons/addon-manager.js');
  const mgr=await createAddonManager(app);
  const id=pkg.id;
  const macro='addon.'+id+'.probe';
  const fn={
    1:'()=>true',
    2:"()=>{try{return typeof fetch}catch(e){return e.code}}",
    6:"()=>true",
    7:"()=>new Promise(()=>{})",
    8:"()=>sdk.scene.transaction('Edit',async()=>{await sdk.scene.call('object.create',[{type:'cube'}]);try{await sdk.scene.call('scene.info',['obj_999999'])}catch{}return 'swallowed'})",
    10:"()=>true"
  }[n];
  const extra=n===6?"sdk.exporters.handle('scene-manifest',()=>({filename:'x',content:'{}'}))":'';
  const addon={...pkg,permissions:['commands:register',...n===8?['scene:read','scene:write']:n===6?['exporters:register']:[]],
    contributes:{commands:[{id:'probe',labelEn:'Test'}],exporters:n===6?pkg.contributes.exporters:[]},
    code:"function activate(sdk){sdk.commands.handle('probe',"+fn+");"+extra+"}"};
  await mgr.install(new File([JSON.stringify(addon)],'probe.wbs-addon.json'));
  if(n===10){
    await mgr.persist(id,r=>({...r,enabled:true}));
    await mgr.hydrate();
    const mode=reg.getCommand(macro)?'loaded':'safe';
    await mgr.uninstall(id);
    return mode;
  }
  try{await mgr.enable(id)}
  catch(err){if(n===1)return err.code;throw err}
  if(n===1)return 'started';
  if(n===2)return reg.executeCommand(macro);
  if(n===6){
    if(!reg.getExporter('scene-manifest'))throw Error('Missing exporter before disposal');
    await mgr.disable(id);
    return reg.getExporter('scene-manifest')?'stale':'gone';
  }
  if(n===7){
    let terminated=0;
    const stop=Worker.prototype.terminate;
    Worker.prototype.terminate=function(){terminated++;return stop.call(this)};
    const timer=window.setTimeout;
    window.setTimeout=(f,ms,...args)=>timer(f,ms===20000?80:ms,...args);
    const result=await reg.executeCommand(macro).catch(e=>e.code);
    await mgr.queues.get(id);
    return [result,mgr.snapshot.find(x=>x.id===id).status,terminated];
  }
  if(n===8){
    const result=await reg.executeCommand(macro).catch(e=>e.code);
    return [result,app.sceneManager.objects.size,reg.txManager.open];
  }
}
const cases=[
  ['addons/addon-host-bridge',"'default-src','connect-src'","'default-src'",'E_SANDBOX','started'],
  ['addons/addon-sandbox-worker',"'fetch','XMLHttpRequest'","'XMLHttpRequest'",'E_SANDBOX','function'],
  ['ui/command-palette',"? cmd.run() :","? cmd.run(this.app) :",'empty','app'],
  ['core/command-registry',"|| ctx?.caller === 'addon'","",'E_PERMISSION','private'],
  ['core/command-registry',"entry.source.startsWith('addon:') &&","false &&",'E_PERMISSION','replaced'],
  ['addons/addon-contributions','add(registry.registerExporter','void(registry.registerExporter','gone','stale'],
  ['addons/addon-host-bridge','this.worker?.terminate();','',['E_TIMEOUT','faulted',1],['E_TIMEOUT','faulted',0]],
  ['addons/addon-host-bridge','if(op.error)throw op.error;\n        if(msg.error)','if(msg.error)',['E_NOT_FOUND',0,false],['swallowed',1,false]],
  ['addons/addon-manifest',String.raw`/^1\.\d+$/.test(m.sdkVersion)`,'true','E_SDK_INCOMPATIBLE','2.0'],
  ['addons/addon-manager','this.hydrated || safeMode() ||','this.hydrated ||','safe','loaded'],
];
let b;
try{
  b=await launchCdpBrowser({webgpu:false,extraArgs:['--disable-gpu','--disable-background-networking']});
  await b.call('Network.enable');
  await b.call('Network.setCacheDisabled',{cacheDisabled:true});
  await b.call('Network.setBlockedURLs',{urls:['https://*','ws://*','wss://*']});
  for(const [index,[file,from,to,good,bad]] of cases.entries()){
    const id=index+1, path='/js/'+file+'.js';
    active={id,path,from,to};
    assert.equal(readFileSync('.'+path,'utf8').split(from).length,2,'M'+id+' exact mutation anchor');
    for(mutated of [false,true]){
      hits=0;
      await b.navigate(server.baseUrl+'/probe?addons=off&case='+(++serial),45);
      const pack={...sample,id:'local.probe'+serial};
      const value=await b.evalAsync('('+observe+')('+id+','+JSON.stringify(pack)+')',15000);
      assert.ok(hits>0,'M'+id+' module was not served');
      assert.deepEqual(value,mutated?bad:good,'M'+id+' '+(mutated?'mutant':'baseline')+' '+JSON.stringify(value));
    }
    console.log('KILLED M'+id,JSON.stringify(good),'→',JSON.stringify(bad));
  }
  console.log('PASS 10/10 causal mutations');
  active=null;
  await b.evalAsync("localStorage.setItem('hunger_addons_enabled_v1','1');true");
  await b.navigate(server.baseUrl+'/motion.html',400);
  assert.equal(await b.evalAsync("location.pathname==='/motion.html' && document.querySelector('[data-cta=footer-launch]')!==null && !performance.getEntriesByType('resource').some(r=>/addon-(manager|sandbox|storage|scene|views)|grid-array-auditor/.test(r.name))"),true);
  await b.navigate(server.baseUrl+'/embed.html',400);
  assert.equal(await b.evalAsync("location.pathname==='/embed.html' && !!document.getElementById('embed-host') && !performance.getEntriesByType('resource').some(r=>/addon-(manager|sandbox|storage|scene|views)|grid-array-auditor/.test(r.name))"),true);
  console.log('PASS No add-on resources on Motion landing page or Embed');
}finally{await b?.close();await server.close()}
