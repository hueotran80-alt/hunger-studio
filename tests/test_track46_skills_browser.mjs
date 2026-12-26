import matrix from '../.agents/skills/hunger-orchestrator/evals/domain-evals.json' with {type:'json'};
import assert from 'node:assert/strict';
import path from 'node:path';
import {launchCdpBrowser,startStaticTestServer} from './helpers/chrome-cdp-harness.mjs';

async function exercise() {
  const cp = window.aiCopilot;
  document.getElementById('btn-header-copilot').click();
  await document.fonts.ready;
  await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  const pills = [...cp.skillsBar.querySelectorAll('[data-skill]')];
  const rect = cp.skillsBar.getBoundingClientRect();
  for(const pill of pills){
    const box = pill.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width/2, box.y + box.height/2);
    if(!box.width || !box.height || !pill.contains(hit) || box.top < rect.top || box.left < rect.left ||
       box.right > rect.right || box.bottom > rect.bottom || pill.scrollWidth > pill.clientWidth)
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
  const pill = id=>pills.find(el=>el.dataset.skill===id);
  const pressed = id=>pill(id).getAttribute('aria-pressed')==='true';
  function checkMotionPins() {
    const text=cp._buildOpenAIMessages('kiểm tra')[0].content;
    const report=cp.lastSkillReport;
    if (pressed('auto') || !pressed('timeline-nla') || !pressed('character-mocap') ||
        report.includedIds.slice(0,2).join()!=='timeline-nla,character-mocap' ||
        !text.includes('[SKILL: Timeline,') || !text.includes('[SKILL: Characters,') ||
        !text.includes(report.text) || report.usedChars>3400 || report.truncatedIds.length)
      throw Error('Time + Rig mismatch between UI and prompt');
  }
  const motion = await cp.sendPrompt('/skill timeline-nla character-mocap');
  if (!motion.ok) throw Error('Cannot pin the animation workflow');
  checkMotionPins();
  pill('auto').click();
  if (!pressed('auto') || cp.pinnedSkills.size) throw Error('Auto button did not reset pins');
  pill('timeline-nla').click();
  pill('character-mocap').click();
  checkMotionPins();
  const reset=await cp.sendPrompt('/skill auto');
  if (!reset.ok || !pressed('auto') || cp.pinnedSkills.size) throw Error('/skill auto did not reset pins');
  for (const prompt of ['Chỉnh anim','Chỉnh một key','Edit F-curve handles']) {
    const autoText=cp._buildOpenAIMessages(prompt)[0].content;
    if (cp.lastSkillReport.includedIds[0] !== 'timeline-nla' || !autoText.includes('[SKILL: Timeline,') ||
        autoText.includes('[SKILL: Characters,') || !pill('timeline-nla').classList.contains('auto-active'))
      throw Error('Wrong Auto card or prompt after unpinning: '+prompt);
  }
  // Use the app loader, including on dist where bare Three imports are unavailable.
  const bot = await window.studio.loadGLTF('/models/Bot_CC0.glb');
  const sm = window.sceneManager;
  sm.setSelection([bot]);
  if (sm.getActiveObject() !== bot || !bot.isGroup ||
      !cp._describeLiveScene().includes('Active rig') || cp.selectSkills('hello')[0].id !== 'character-mocap')
    throw Error(JSON.stringify([sm.getActiveObject() === bot,bot.type,cp._describeLiveScene(),cp.selectSkills('hello').map(s=>s.id)]));
  sm.removeObject(bot, false, true);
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

const mode=process.argv[2] || 'dev';
assert.ok(['dev','dist'].includes(mode),'Expected dev or dist');
const server=await startStaticTestServer({rootDir:path.resolve(mode==='dist'?'dist':'.')});
let browser;
try {
  browser=await launchCdpBrowser({webgpu:false,extraArgs:['--enable-unsafe-swiftshader','--use-angle=swiftshader','--disable-features=WebGPU']});
  await browser.call('Network.enable');
  await browser.call('Network.setBlockedURLs',{urls:['https://*','wss://*']});
  await browser.call('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
  await browser.navigate(server.baseUrl+'/index.html?workspace=layout',300);
  const ready=await browser.evalAsync(`(async()=>{
    for(let i=0;i<300;i++) {
      if (window.agent && window.aiCopilot && window.app?._advancedLoaded) return true;
      await new Promise(r=>setTimeout(r,100));
    }
    return false;
  })()`,35000);
  assert.ok(ready,'Studio did not initialize: '+JSON.stringify([...browser.pageErrors,...browser.consoleErrors].slice(0,3)));
  console.log('Ready',mode,'Layout');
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
  console.log('PASS Chromium',mode,'14 skills + Auto, Time + Rig via commands and buttons, prompt, reset and 19 registry reads');
} finally {
  await browser?.close();
  await server.close();
}
