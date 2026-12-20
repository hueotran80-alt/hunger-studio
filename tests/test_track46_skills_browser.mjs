import matrix from '../.agents/skills/hunger-orchestrator/evals/domain-evals.json' with {type:'json'};
import assert from 'node:assert/strict';
import {launchCdpBrowser,startStaticTestServer} from './helpers/chrome-cdp-harness.mjs';

async function exercise() {
  for(let i=0;i<300 && !window.agent;i++) await new Promise(r=>setTimeout(r,100));
  const cp = window.aiCopilot;
  cp.show();
  const pills = [...cp.skillsBar.querySelectorAll('[data-skill]')];
  const rect = cp.skillsBar.getBoundingClientRect();
  for(const pill of pills){
    const box = pill.getBoundingClientRect();
    if(!box.width || box.left < rect.left || box.right > rect.right || box.bottom > rect.bottom || pill.scrollWidth > pill.clientWidth)
      throw Error('Hidden or clipped skill '+pill.dataset.skill);
  }
  const list = await cp.sendPrompt('/skill list');
  const pin = await cp.sendPrompt('/skill sculpt-polypaint');
  const button = pills.find(x=>x.dataset.skill==='sculpt-polypaint');
  const pinned = button.getAttribute('aria-pressed');
  const actual = cp._buildOpenAIMessages('hello')[0].content;
  button.click();
  if (!actual.includes('JS Worker DSL has no sculpt brushes') || actual.includes('cannot be scripted'))
    throw Error('Contradictory Sculpt prompt');
  const {GLTFLoader} = await import('three/addons/loaders/GLTFLoader.js');
  const bot = await new GLTFLoader().loadAsync('/models/Bot_CC0.glb');
  const sm = window.sceneManager;
  sm.addObject(bot.scene, null, false, false);
  sm.setSelection([bot.scene]);
  if (sm.getActiveObject() !== bot.scene || !bot.scene.isGroup ||
      !cp._describeLiveScene().includes('Active rig') || cp.selectSkills('hello')[0].id !== 'character-mocap')
    throw Error(JSON.stringify([sm.getActiveObject() === bot.scene,bot.scene.type,cp._describeLiveScene(),cp.selectSkills('hello').map(s=>s.id)]));
  sm.removeObject(bot.scene, false, true);
  const cube = await window.agent.object.create({type:'cube',name:'SyncMesh'});
  if(!cube.ok) throw Error(JSON.stringify(cube.error));
  const id = cube.data.agentId;
  const results={};
  for(const method of 'sculpt.diagnose paintLayer.status bake.listModes shader.listNodeTypes edit.status modifier.types timeline.status rig.status physics.status uv.list diag.budget cad.status video.status lookdev.presets export.formats cloud.status embed.validateUrl caps scene.tree'.split(' ')){
    const args=['sculpt.diagnose','uv.list','paintLayer.status'].includes(method)?[id]:method==='embed.validateUrl'?['/models/Bot_CC0.glb']:[];
    const result = await window.commandRegistry.invokeTool(method,args,{caller:'external_mcp',readOnly:true});
    if (!result.ok || result.data == null) throw Error(method+' '+JSON.stringify(result.error));
    results[method]=result.data;
  }
  // Compare decoded pixels from the same camera. A tonemap echo in a DTO is insufficient.
  const pixels = async tonemap => {
    const out = await window.agent.render.pathtrace({engine:'rust',samples:2,width:96,height:96,denoise:false,tonemap});
    if(!out.ok) throw Error(JSON.stringify(out.error));
    const img = new Image();
    img.src = out.data.dataUrl;
    await img.decode();
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(img,0,0);
    return ctx.getImageData(0,0,96,96).data;
  };
  const beauty = await pixels('agx');
  const diagnostic = await pixels('false_color');
  let changed=0;
  const colors = new Set();
  for(let i=0;i<beauty.length;i+=4) {
    if(Math.abs(beauty[i]-diagnostic[i])+Math.abs(beauty[i+1]-diagnostic[i+1])+Math.abs(beauty[i+2]-diagnostic[i+2])>48) changed++;
    colors.add(diagnostic[i]*65536+diagnostic[i+1]*256+diagnostic[i+2]);
  }
  return {changed,colors:colors.size,results,cube:cube.data,ui:[pills.length,list.ok,pin.ok,pinned,actual.includes('[SKILL: Sculpt,'),cp.pinnedSkills.size,cp.skillsBar.clientWidth,cp.panel.clientWidth]};
}

const server=await startStaticTestServer();
let browser;
try {
  browser=await launchCdpBrowser({webgpu:false,extraArgs:['--enable-unsafe-swiftshader']});
  await browser.navigate(server.baseUrl+'/index.html',300);
  const {results,ui,cube,changed,colors}=await browser.evalAsync('('+exercise.toString()+')()',60000);
  assert.ok(changed>100 && colors>3,'False Color must change the visible frame: '+changed+' pixels and '+colors+' colors');
  console.log('Rust CPU, changed pixels',changed,'diagnostic colors',colors);
  assert.deepEqual(ui.slice(0,6),[15,true,true,'true',true,0]);
  assert.ok(ui[6]>0 && ui[6]<=ui[7]);
  for(const c of matrix.cases) assert.ok(results[c.probe],c.id+' required registry probe');
  const r=results;
  assert.equal(r['sculpt.diagnose'].agentId,cube.agentId);
  assert.equal(r['sculpt.diagnose'].tris,12);
  assert.equal(r['paintLayer.status'].agentId,cube.agentId);
  assert.ok(r['paintLayer.status'].supportedSlots.includes('baseColor'));
  assert.equal(r['bake.listModes'].modes.length,8);
  assert.equal(r['shader.listNodeTypes'].nodeTypes.length,14);
  assert.ok(r['edit.status'].selectionMode);
  assert.ok(r['modifier.types'].count>0);
  for(const name of ['timeline','physics','rig']) assert.equal(r[name+'.status'].available,true,name);
  assert.equal(r['uv.list'].meshAgentId,cube.agentId);
  assert.equal(r['uv.list'].channels[0].vertices,24);
  assert.ok(r['diag.budget'].limits.maxDrawCalls>0);
  assert.equal(r['cad.status'].lgplIsolated,true);
  assert.equal(typeof r['video.status'].locked,'boolean');
  assert.ok(r['lookdev.presets'].presets.some(p=>p.id==='studio_product'));
  assert.equal(r['export.formats'].formats.filter(f=>f.registered).length,12);
  assert.equal(r['cloud.status'].signedIn,false);
  assert.equal(r['embed.validateUrl'].valid,true);
  assert.equal(r.caps.features.execStudioMethods.length,31);
  assert.ok(r['scene.tree'].some(n=>n.agentId===cube.agentId));
  assert.deepEqual(browser.pageErrors,[]);
  console.log('PASS Chromium, 14 skills + Auto, pin, prompt, unpin and 19 registry reads on index.html');
} finally {
  await browser?.close();
  await server.close();
}
