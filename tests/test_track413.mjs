import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createDomlessCopilot } from './track4/fixtures_track430_sse.mjs';
import { withDomStubs } from './track4/test_helpers.mjs';
import { serializeScene, scenePayloadSize } from '../js/ai/copilot-serialization.js';
import { inspectSceneBudget } from '../js/core/scene-budget.js';
import { __copilotRuntimeInternals } from '../js/ai/copilot-runtime.js';
import { runToolLoop } from '../js/ai/agent-tool-bridge.js';
import { buildToolCatalog } from '../js/ai/tool-call-parser.js';
import { API_TOOL_DEFS } from '../js/agent/agent-manifest.js';

const root = new THREE.Group();
const map = new THREE.DataTexture(new Uint8Array(256 * 256 * 4), 256, 256);
const original = map.image;
const material = new THREE.MeshStandardMaterial({map});
for(let i=0;i<5;i++) root.add(new THREE.Mesh(new THREE.BoxGeometry(),material));
const renderer = {info:{render:{calls:217}}};
const failures = [];
async function check(name,fn){
  try { await fn(); console.log('PASS',name); }
  catch(e){failures.push(name);console.error('FAIL',name,e.message.slice(0,150));}
}
await check('asset vs whole frame',()=>{
  const report = inspectSceneBudget(root,{renderer,tier:'product'});
  assert.equal(report.drawCalls,5);
  assert.equal(report.frameDrawCalls,217);
  assert.equal(report.status,'ok');
  assert.equal(inspectSceneBudget(root.children[0],{renderer}).drawCalls,1);
});
await check('Worker scene transfer does not encode shared pixel data',()=>{
  const snap=serializeScene(root);
  assert.ok(scenePayloadSize(snap)<50000);
  assert.equal(snap.scene.images.length,1);
  assert.equal(snap.scene.images[0].uuid,map.source.uuid);
  assert.equal(snap.scene.textures[0].image,map.source.uuid);
  assert.equal(map.image,original);
  const geometry=root.children[0].geometry;
  const toJSON=root.toJSON;
  try {
    root.toJSON=()=>{throw Error('stop')};
    assert.throws(()=>serializeScene(root),/stop/);
    assert.equal(map.image,original);
    assert.equal(root.children[0].geometry,geometry);
  } finally { root.toJSON=toJSON; }
});
await check('live undo skips material encoding and tracks replacement and rollback',async()=>{
  const mesh=root.children[0], commands=[];
  const next=new THREE.MeshStandardMaterial({map});
  const context={
    THREE,
    sceneManager:{rootContainer:root,recordExecutedCommand:c=>commands.push(c)},
    studio:{applyProceduralPBR:m=>{m.material=next;}}
  };
  const dispatch=()=>__copilotRuntimeInternals.dispatchLiveCommands(
    [{method:'studio.applyProceduralPBR',args:[{__copilotObject:mesh.uuid},{}]}],
    context,new Map([[mesh.uuid,mesh]]));
  const forbidden=()=>{throw Error('encoded live material')};
  material.toJSON=next.toJSON=forbidden;
  try{
    await dispatch();
    await dispatch();
    assert.equal(commands.length,1);
    commands[0].undo();assert.equal(mesh.material,material);
    commands[0].execute();assert.equal(mesh.material,next);
    context.studio.applyProceduralPBR=m=>{m.material=material;throw Error('cancelled')};
    await assert.rejects(dispatch(),/cancelled/);
    assert.equal(mesh.material,next);
    assert.equal(commands.length,1);
  }finally{
    delete material.toJSON;delete next.toJSON;mesh.material=material;
  }
});
const catalog=buildToolCatalog(API_TOOL_DEFS,{compactCatalog:true,maxCatalogChars:2600,activeSkillIds:['surface-pbr']});
await check('focused catalog keeps priority tools and all permitted definitions',()=>{
  for(const id of ['scene.tree','object.transform','material.set','docs.get','docs.search'])assert.ok(catalog.shownIds.includes(id),id);
  assert.ok(catalog.text.length<=2600 && catalog.text.includes('omitted_domains'));
  assert.deepEqual(catalog.ids,buildToolCatalog(API_TOOL_DEFS).ids);
  for(const skills of [['camera-lighting','budget-export'],['budget-export','camera-lighting']]){
    const c=buildToolCatalog(API_TOOL_DEFS,{compactCatalog:true,maxCatalogChars:2600,activeSkillIds:skills});
    for(const tool of ['cloud.status','video.render'])assert.ok(c.shownIds.includes(tool),tool);
  }
});
await check('connection lost after commit cannot be retried as a fresh request',async()=>{
  let calls=0;
  await assert.rejects(runToolLoop({
    chat:async()=>{
      if(++calls===1)return JSON.stringify({tool:'object.transform',args:['obj_1',{position:[1,0,0]}]});
      throw Object.assign(new Error('stream interrupted'),{code:'E_STREAM_INCOMPLETE'});
    },
    executor:{execute:async()=>({ok:true,tool:'object.transform',committedTxId:'move-1'})},catalog
  }),err=>{
    assert.equal(err.code,'E_STREAM_INCOMPLETE');
    assert.equal(err.partialSideEffects,true);
    assert.deepEqual(err.committedTxIds,['move-1']);
    assert.equal(err.retryableSafe,false);
    return true;
  });
  assert.equal(calls,2);
});
await check('shorter follow-up retains read-only policy and stays inside its own turn',async()=>{
  const system={role:'system',content:'Original instructions'};
  const prompts=[];
  const call=()=>runToolLoop({
    chat:async messages=>{
      prompts.push(messages[0].content);
      return prompts.length%2 ? JSON.stringify({tool:'scene.tree',args:[]}) : 'Finished.';
    },
    catalog:{...catalog,readOnly:true},messages:[system],
    executor:{execute:async()=>({ok:true,tool:'scene.tree',data:[]})}
  });
  await call();await call();
  assert.equal(system.content,'Original instructions');
  assert.equal(prompts[0],prompts[2]);
  assert.ok(prompts[1].length<prompts[0].length);
  for(const p of prompts) {
    assert.match(p,/Original instructions/);
    assert.match(p,/READ-ONLY MODE/);
    assert.match(p,/docs.search/);
  }
});
await check('resource limits and ownership conflicts must not trigger paid repair or false success',async()=>{
  const cp=createDomlessCopilot({autoRunCode:true});
  await withDomStubs(async()=>{
    let calls=0;
    let shown;
    cp._addBotMessage=message=>{shown=message};
    cp._callWithFailover=async()=>{calls++;return {code:'studio.addCube({});',explanation:'Done.'}};
    for(const code of ['E_LIMIT','E_TX_CONFLICT','E_BUSY','E_CANCELLED']){
      cp.executeGeneratedCode=async()=>{cp._lastExecutionError={code,message:code};return false};
      const before=calls;
      const result=await cp.sendPrompt('Add a cube');
      assert.equal(result.ok,false);
      assert.equal(result.error,code);
      assert.match(shown,/Không áp dụng/);
      assert.equal(shown,result.explanation);
      assert.equal(result.executionStatus,'failed');
      assert.equal(calls,before+1);
      assert.equal(cp.conversationContext.turns.length,0);
    }
  });
});
if(failures.length)process.exitCode=1;
