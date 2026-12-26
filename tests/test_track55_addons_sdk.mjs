import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Scene,PerspectiveCamera,MeshBasicMaterial} from 'three';
import {SceneManager} from '../js/core/scene-manager.js';
import {CommandRegistry} from '../js/core/command-registry.js';
import {consumeAddonApproval,enforceDestructivePolicy} from '../js/core/registry-policy.js';
import {createAgent} from '../js/agent/agent-api.js';
import {syncAgentToolsToRegistry} from '../js/agent/agent-registry-sync.js';
import {checkPolicy} from '../js/addons/addon-host-bridge.js';
import {compareVersion,jsonBytes,readPackage,validateManifest} from '../js/addons/addon-manifest.js';
import {expectedHandlers,exportFile,panelControls} from '../js/addons/addon-contributions.js';
import {sceneAction} from '../js/addons/addon-scene.js';
import {__cloudflareWorkerInternals as edge} from '../cloudflare/worker.js';
import {withDomStubs} from './track4/test_helpers.mjs';

const pkg=JSON.parse(readFileSync('addons/examples/grid-array-auditor.wbs-addon.json'));
const spec=pkg.contributes.exporters[0];
const guide=readFileSync('docs/track5/ADDONS_SDK.md','utf8');
assert.equal(validateManifest(JSON.parse(guide.split('```json')[1].split('```')[0])).id,'local.count');
assert.deepEqual(validateManifest(pkg),pkg);
assert.equal(expectedHandlers(pkg.contributes).length,4);
assert.ok(compareVersion('1.2.3-beta.12','1.2.3-beta.3')>0);
assert.ok(compareVersion('1.2.3-beta.12','1.2.3')<0);
assert.equal(compareVersion('1.2.3+local','1.2.3+else'),0);
for(const change of [{minStudioVersion:'9.9.0'},{maxStudioVersion:'0.0.1'},{sdkVersion:'2.0'}]){
  assert.throws(()=>validateManifest({...pkg,...change}),{code:'E_SDK_INCOMPATIBLE'});
}
for(const change of [
  {id:'agent.public'}, {id:'unsafe.prototype'}, {version:'1.2.3-01'}, {id:'name'},
  {permissions:['network']}, {permissions:['scene:destructive']}, {code:'đ'.repeat(131073)},
  {contributes:{commands:Array(17).fill(pkg.contributes.commands[0])}},
  {contributes:{panels:[{id:'main',titleEn:{}}]}}, {manifestVersion:2}
])assert.throws(()=>validateManifest({...pkg,...change}));
const unknown=await readPackage(new Blob([JSON.stringify({...pkg,description2:'future field'})]));
assert.deepEqual(unknown.warnings,['description2']);
await assert.rejects(readPackage(new Blob([' '.repeat(320*1024+1)])),{code:'E_LIMIT'});
for(const bad of [
  {format:'glb'},{extensions:['stp']},{extensions:['file.html']},{extensions:['file.js']},
  {mimeType:'text/html'},{extensions:['test.exe'],binary:true,mimeType:'application/octet-stream'}
])assert.throws(()=>validateManifest({...pkg,contributes:{exporters:[{...spec,...bad}]}}));
assert.throws(()=>jsonBytes(JSON.parse('{"__proto__":2}')));
const cyclic={};cyclic.loop=cyclic;
assert.throws(()=>jsonBytes(cyclic));
assert.throws(()=>jsonBytes('đ'.repeat(501),1000),{code:'E_LIMIT'});
console.log('PASS Package, versions, permissions, limits and export aliases');

for(const path of ['/js/addons/addon-sandbox-worker.js','/assets/addon-sandbox-worker-0A-b_c.js']){
  const csp=edge.applySecurityHeaders(new Response(''),path,{}).headers.get('content-security-policy');
  checkPolicy(csp);
  for(const invalid of ['',csp.replace("worker-src 'none'","worker-src *"),csp.replace("connect-src 'none'",""),
    csp.replace("script-src ","script-src 'self' "),csp+"; connect-src https:"]){
    assert.throws(()=>checkPolicy(invalid),{code:'E_SANDBOX'});
  }
}
checkPolicy(readFileSync('cloudflare/_headers','utf8').split('/assets/addon-sandbox-worker-*.js')[1].match(/^  Content-Security-Policy: (.*)$/m)[1]);
const page=edge.applySecurityHeaders(new Response(''),'/index.html',{}).headers.get('content-security-policy');
assert.equal(page,edge.buildHtmlCsp('/index.html',{}),'Do not substitute the SDK CSP for the existing Studio policy');
assert.throws(()=>checkPolicy(page),{code:'E_SANDBOX'});
const controls=pkg=>panelControls({controls:pkg});
for(const invalid of [
  {type:'html',label:'raw'}, {type:'number',label:'X',id:'one',min:2,max:1,value:1,step:0},
  {type:'color',label:'color',id:'color',value:['#aaaabb']}, {type:'button',label:'go',actionId:'constructor'},
  {type:'text',id:'text',label:'text',value:'',maxLength:500}
])assert.throws(()=>controls([invalid]));
assert.throws(()=>exportFile(spec,{content:'not JSON'}));
const file=exportFile(spec,{filename:'../test.exe',content:'{"count":1}'});
assert.match(file.filename,/^[\w-]+\.scene-manifest\.json$/);
assert.equal(await file.blob.text(),'{"count":1}');
const bin=exportFile({extensions:['mesh.bin'],binary:true,mimeType:'application/octet-stream'},{content:Uint8Array.of(1,2,3)});
assert.equal(bin.blob.size,3);
console.log('PASS Worker-only CSP on edge and static assets, controls, text and binary output');

const dangerous={id:'scene.clear',destructive:true};
const ctx={caller:'addon',confirmed:true,allowDestructive:true,confirmFn:async()=>false};
await assert.rejects(enforceDestructivePolicy(dangerous,[{confirm:true}],ctx),{code:'E_CONFIRM_REQUIRED'});
const receipt=await enforceDestructivePolicy(dangerous,[],{...ctx,confirmFn:async()=>true});
assert.equal(consumeAddonApproval(structuredClone(receipt),dangerous.id),false);
assert.equal(consumeAddonApproval(receipt,'scene.delete'),false);
assert.equal(consumeAddonApproval(receipt,dangerous.id),true);
assert.equal(consumeAddonApproval(receipt,dangerous.id),false);

await withDomStubs(async()=>{
  const scene=new Scene(), sm=new SceneManager(scene);
  const reg=new CommandRegistry({sceneManager:sm});
  const app={sceneManager:sm,engine:{scene,camera:new PerspectiveCamera(),transformControls:{object:null},requestRender(){}},commandRegistry:reg};
  const agent=await createAgent(app);
  await syncAgentToolsToRegistry({commandRegistry:reg,sceneManager:sm,agent});
  const source='addon:demo.tools';
  reg.registerExporter({format:'step',extensions:['step','stp'],export:()=>true});
  assert.throws(()=>reg.registerExporter({format:'archive',extensions:['.stp'],source,export:()=>true},{replace:true}),{code:'E_PERMISSION'});
  assert.throws(()=>reg.registerTool({id:'test.addon',public:true,source,handler:()=>true}),{code:'E_PERMISSION'});
  const action=(perms,kind='command',ctrl=new AbortController())=>sceneAction(reg,{...pkg,permissions:perms},kind,ctrl.signal);
  const ro=action(['scene:read']);
  const rw=['scene:read','scene:write','scene:destructive'];
  const args=[{type:'cube'}];
  for(const phase of ['activate','render','export']){
    await assert.rejects(action(rw,phase).call('object.create',args),{code:'E_PERMISSION'});
  }
  for(const id of ['object.create','scene.clear','cloud.list','tx.commit','exec','ui.openPanel','export.glb']){
    await assert.rejects(ro.call(id,args),{code:'E_PERMISSION'});
  }
  const write=action(rw);
  await assert.rejects(write.call('object.create',args,{confirmed:true}),/Invalid scene request/);
  assert.equal(reg.txManager.open,false);
  const external=reg.txManager.begin('external',{explicit:true,ownerToken:Symbol()});
  await assert.rejects(write.call('object.create',args),{code:'E_TX_CONFLICT'});
  write.rollback();
  assert.equal(reg.txManager.current,external);
  reg.txManager.rollback(external.txId);
  const ctrl=new AbortController();
  const edit=action(rw,'command',ctrl);
  edit.transaction('Add cube');
  await edit.call('object.create',args);
  assert.equal(sm.objects.size,1);
  const [cube]=await edit.objects(false);
  assert.ok(cube.agentId);
  const mesh=[...sm.objects.values()][0];
  mesh.material=new MeshBasicMaterial();
  const [basic]=await edit.objects(false);
  assert.equal(basic.material[0].type,'MeshBasicMaterial');
  assert.equal(Object.hasOwn(basic.legacyMaterial,'roughness'),false);
  sm.setSelection([mesh]);
  assert.equal((await edit.objects(true))[0].agentId,cube.agentId);
  ctrl.abort();
  edit.rollback();
  assert.equal(reg.txManager.open,false);
  assert.equal(sm.undoStack.length,0);
  assert.equal(sm.objects.size,0);
  assert.throws(()=>edit.commit(),{name:'AbortError'});
  console.log('PASS One-use receipt, read-only contexts, capability checks, transaction ownership, selection and abort');
});
