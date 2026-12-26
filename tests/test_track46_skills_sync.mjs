import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {ROOT, validateDomainEvals, withDomStubs, makeSceneFixture} from './track4/test_helpers.mjs';
import {SCENE_BUDGET_TIERS} from '../js/core/scene-budget.js';
import {MCP_CATALOG} from '../js/agent/mcp-catalog.js';
import {API_TOOL_DEFS} from '../js/agent/agent-manifest.js';
import {createAgent} from '../js/agent/agent-api.js';
import {CommandRegistry} from '../js/core/command-registry.js';
import {syncAgentToolsToRegistry} from '../js/agent/agent-registry-sync.js';
import {AICopilot} from '../js/ai/ai-copilot.js';
import * as cards from '../js/ai/copilot-skills.js';
import matrix from '../.agents/skills/hunger-orchestrator/evals/domain-evals.json' with {type:'json'};

const base = path.join(ROOT,'.agents/skills');
const read = name => fs.readFileSync(name,'utf8');
const domains = new Set(cards.COPILOT_SKILLS.map(s=>s.id).filter(id=>!['reference-3d','studio-guide'].includes(id)));
assert.equal(domains.size,12);
const publicTools = new Map(MCP_CATALOG.map(t=>[t.name,t]));
assert.equal(publicTools.size,43);
const seen = new Set();
const dirs = new Set(cards.COPILOT_SKILLS.map(s=>s.antigravitySkill));
assert.equal(dirs.size,14);
assert.deepEqual(dirs,new Set(fs.readdirSync(base).filter(n=>n.startsWith('hunger-') && n!=='hunger-harness-governor')));
const guidePath = path.join(ROOT,'docs/track4/3D_WORKFLOW.md');
const guide = read(guidePath);
assert.ok(read(path.join(ROOT,'README.md')).includes('](docs/track4/3D_WORKFLOW.md)'));
const table = [...guide.matchAll(/^\| `([\w-]+)` \| \[([\w-]+)\]\(([^)]+)\)/gm)]
  .map(([,id,dir,link]) => [id,dir,path.resolve(path.dirname(guidePath),link)]);
assert.deepEqual(table.sort(), cards.COPILOT_SKILLS.map(({id,antigravitySkill:dir})=>
  [id,dir,path.join(base,dir,'SKILL.md')]).sort(), 'Each card must link to its own guide exactly once');
for (const [tier,limits] of Object.entries(SCENE_BUDGET_TIERS)) {
  const row=guide.split('\n').find(line=>line.startsWith('| `'+tier+'` · '));
  assert.ok(row,'Missing guide budget '+tier);
  const fields=row.split('|').slice(2,-1).map(n=>Number(n.trim().replaceAll('.','').replace(/ MB$/,'')));
  assert.deepEqual(fields,[limits.maxRenderedTris,limits.maxDrawCalls,limits.maxTextureVramMB,limits.maxGlbMB],tier);
}
for (const [,link] of guide.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
  if (!/^https?:|^#/.test(link)) assert.ok(fs.existsSync(path.resolve(path.dirname(guidePath),link.split('#')[0])),link);
}
import {checkPriority, checkCompact, checkPinned, checkRoutes, checkScene, checkSculpt, checkDocTools} from './track4/skill-contracts.mjs';
checkPriority(cards);
checkCompact(cards);
checkPinned(cards);
const routeCount=checkRoutes(cards);
await checkScene(AICopilot);
checkSculpt(AICopilot);
for (const dir of [...dirs,'hunger-harness-governor']) {
  const folder = path.join(base,dir);
  for (const rel of fs.readdirSync(folder,{recursive:true})) {
    if (!rel.endsWith('.md')) continue;
    const file = path.join(folder,rel);
    const source = read(file);
    for (const [,link] of source.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      if (/^https?:|^#/.test(link)) continue;
      assert.ok(fs.existsSync(path.resolve(path.dirname(file),link.split('#')[0])),rel+' broken link '+link);
    }
    for (const name of checkDocTools(source,file,publicTools)) seen.add(name);
    assert.doesNotMatch(source,/MocapFilters|False Color \| Absent|does not expose scene-linear AgX False Color/i);
  }
}
assert.deepEqual(seen,new Set(publicTools.keys()));
const parity = read(path.join(base,'hunger-orchestrator/references/api-parity.md'));
assert.ok(parity.includes('`indexGeometry` | No | No | Yes'));
assert.ok(parity.includes('`savePose(name, characterOrSkeleton)` | Yes | Queued LIVE | No'));
assert.match(read(path.join(base,'hunger-camera-look/SKILL.md')),/false_color/);
assert.match(read(path.join(base,'hunger-surface-pbr/SKILL.md')),/userData\.thinWalled/);
assert.match(publicTools.get('studio_render_pathtrace').inputSchema.properties.tonemap.description,/false_color/);

const copilot = new AICopilot({studio:{}});
copilot.setPinnedSkills(['timeline-nla','character-mocap']);
const localText = copilot._buildOpenAIMessages('Chỉnh anim',[],{historyScope:'local'})[0].content;
assert.match(localText,/read-only/i);
assert.doesNotMatch(localText,/\[SKILL:/,'Local read-only prompts must not inherit pinned cards');
copilot.setPinnedSkills([]);
const covered = new Set();
validateDomainEvals(matrix,SCENE_BUDGET_TIERS);
for (const c of matrix.cases) {
  const {label,...limits}=SCENE_BUDGET_TIERS[c.tier];
  for (const [name,limit] of Object.entries(limits)) assert.equal(c.assertions[name],limit,c.id+' '+name);
  for (const dir of c.skills) assert.ok(dirs.has(dir),dir);
  const system = copilot._buildOpenAIMessages(c.samplePrompt)[0].content;
  const report = copilot.lastSkillReport;
  assert.ok(report.usedChars<=3400 && report.text.length===report.usedChars && system.includes(report.text));
  assert.deepEqual(report.truncatedIds,[]);
  assert.ok(report.includedIds.length<=3);
  for (const id of c.expected) {
    const card=cards.COPILOT_SKILLS.find(s=>s.id===id);
    assert.ok(report.includedIds.includes(id) && system.includes(card.summary),c.id+' missing '+id);
    assert.ok(c.skills.includes(card.antigravitySkill),c.id+' inconsistent host workflow');
    covered.add(id);
  }
  assert.ok(c.expected.some(id=>cards.COPILOT_SKILLS.find(s=>s.id===id).methods.includes(c.probe)),c.id+' unrelated probe');
}
assert.deepEqual(covered,domains);
for(const [alias,id] of Object.entries({'tutor-coach':'studio-guide','edit-modifiers-physics':'edit-modifiers',physics:'physics-rapier',budget:'runtime-budget',export:'budget-export'})){
  assert.equal(cards.resolveCopilotSkillId(alias),id);
}
for(const s of cards.COPILOT_SKILLS){
  for(const name of [s.id,s.antigravitySkill,s.label]) assert.equal(cards.resolveCopilotSkillId(name),s.id);
  assert.ok(s.compact.length<=320 && s.prompt.length<=900);
  assert.doesNotMatch(s.prompt,/\bSTEM\b|MocapFilters/);
}
const route=(text,opts)=>cards.selectCopilotSkills(text,opts).map(s=>s.id);
assert.deepEqual(route('shader graph',{images:[{}],pinnedSkillIds:['rig']}),['character-mocap','reference-3d','shader-graph']);
assert.equal(route('phoi sang anh sang',{liveScene:'Active modifiers: [bevel]'})[0],'camera-lighting');
assert.equal(route('hello',{liveScene:'Viewport mode: sculpt'})[0],'sculpt-polypaint');
assert.equal(route('hello',{liveScene:'Physics sim: 2 bodies'})[0],'physics-rapier');
for (const [mode,id] of Object.entries({'vertex-paint':'sculpt-polypaint','texture-paint':'paint-bake','edit-bone':'character-mocap','weight-paint':'character-mocap',edit:'edit-modifiers'})) {
  assert.ok(read('index.html').includes('value="'+mode+'"'));
  assert.equal(route('hello',{liveScene:'Viewport mode: '+mode})[0],id,mode);
}
assert.equal(route('Đổi màu gạch thành đỏ')[0],'surface-pbr');
assert.equal(route('Golden hour shadows')[0],'camera-lighting');
const four=cards.selectCopilotSkills('CAD PBR Rig video',{maxSkills:4});
assert.equal(four.length,4);
for(const n of [0,1,35,900,3400]){
  const report=cards.formatCopilotSkillsWithReport(four,{maxChars:n});
  assert.ok(report.usedChars<=n);
  assert.equal(report.text,cards.formatCopilotSkillsForPrompt(four,{maxChars:n}));
  if(n>=900) {
    assert.deepEqual(report.includedIds,four.map(s=>s.id));
    for(const s of four) assert.ok(report.text.includes(s.summary));
  }else assert.deepEqual(report.truncatedIds,four.map(s=>s.id));
}

await withDomStubs(async()=>{
  const {app,sm}=makeSceneFixture();
  const registry=app.commandRegistry=new CommandRegistry({sceneManager:sm});
  const agent=await createAgent(app);
  registry.setRuntime({txManager:agent._tx,agent});
  assert.equal(await syncAgentToolsToRegistry({commandRegistry:registry,sceneManager:sm,agent}),API_TOOL_DEFS.length);
  const check = method => assert.equal(registry.getTool(method)?.public,true,'Missing public method '+method);
  for(const tool of MCP_CATALOG) for(const method of tool.target.methods||[]) check(method);
  for(const s of cards.COPILOT_SKILLS){
    const text=read(path.join(base,s.antigravitySkill,'SKILL.md'));
    const tools=[...text.matchAll(/\bstudio_[a-z0-9_]+\b/g)].map(([name])=>publicTools.get(name));
    for(const method of s.methods){
      check(method);
      assert.ok(s.prompt.includes(method),s.id+' omits '+method);
      if(domains.has(s.id)) assert.ok(tools.some(t=>t.target.methods?.includes(method)),s.id+' missing MCP binding for '+method);
    }
  }
  for(const c of matrix.cases) assert.equal(registry.getTool(c.probe)?.readOnly,true,c.probe);
});
console.log('PASS 12 domains, 14 Copilot cards, '+matrix.cases.length+' prompt builds, '+routeCount+' routing cases, 43 catalog entries, guide links and budget limits');
