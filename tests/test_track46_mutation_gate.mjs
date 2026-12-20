import assert from 'node:assert/strict';
import fs from 'node:fs';
import {withMutatedEsmCase,disposeMutationLoader} from './track4/esm_mutation_loader.mjs';
import {checkPose} from './helpers/copilot-worker.mjs';
import {validateDomainEvals} from './track4/test_helpers.mjs';
import {SCENE_BUDGET_TIERS} from '../js/core/scene-budget.js';
import matrix from '../.agents/skills/hunger-orchestrator/evals/domain-evals.json' with {type:'json'};
import * as normal from '../js/ai/copilot-skills.js';

import * as copilot from '../js/ai/ai-copilot.js';
import {MCP_CATALOG} from '../js/agent/mcp-catalog.js';
import {checkPriority, checkCompact, checkPinned, checkRoutes, checkScene, checkSculpt, checkDocTools} from './track4/skill-contracts.mjs';

const skills = 'js/ai/copilot-skills.js';
const ai = 'js/ai/ai-copilot.js';
const cases = [
  ['priority', skills, /!labelsOnly && preferred\[i\].length <= space/,
    hit => '('+hit+', preferred[i].length <= Math.floor(space / (cards.length - i)))', checkPriority, /preserve highest priority instruction/],
  ['compact', skills, /part = preferred\[i\];/,
    hit => 'part = ('+hit+', skill.prompt);', checkCompact, /exact compact instructions/],
  ['pin', skills, /add\(resolveCopilotSkillId\(value\), 'pinned'\)/,
    hit => hit, checkPinned, /pins before images/],
  ['joint', skills, /prompt.match\(new RegExp/,
    hit => '('+hit+', prompt.replaceAll("joint","")).match(new RegExp',checkRoutes,/route Add a fixed joint/],
  ['solid', ai, /brep.length > 0/,
    hit => '('+hit+', false)', checkScene, /BRep from geometry/],
  ['rig', ai, /nodes.length < 512/,
    hit => '('+hit+', false)', checkScene, /nested rig cue/],
  ['sculpt', ai, /The JS Worker DSL has no sculpt brushes\./,
    hit => '${('+hit+', "Sculpt brush strokes cannot be scripted.")}',checkSculpt,/contradictory sculpt instructions/],
];
let count = 0;
async function killed(id,run,reason){
  await assert.rejects(async()=>run(),e=>e instanceof assert.AssertionError && reason.test(e.message),id+' survived or crashed');
  count++;
  console.log('KILLED',id);
}
try {
  for (const [id,targetFile,anchor,replace,probe,reason] of cases) {
    await probe(targetFile === ai ? copilot.AICopilot : normal);
    await withMutatedEsmCase({id,targetFile,anchor,replace},async({deps,getActivationCount})=>{
      await killed(id,()=>probe(targetFile === ai ? deps.AICopilot : deps),reason);
      assert.ok(getActivationCount()>0,id+' zero hits');
    },{loadDeps:load=>load(targetFile)});
  }
} finally {disposeMutationLoader();}

const source=fs.readFileSync('js/ai/copilot-exec-worker.js','utf8');
await checkPose(source);
for (const [id,anchor,replacement] of [
  ['pose-order',"queueLive('studio.savePose', [name, characterOrSkeleton], null)","queueLive('studio.savePose', [characterOrSkeleton, name], null)"],
  ['pose-legacy',"if (name === null || typeof name === 'object')", 'if (false)'],
]) {
  assert.equal(source.split(anchor).length,2);
  await killed(id,()=>checkPose(source.replace(anchor,replacement)),/savePose name and target/);
}

const file='.agents/skills/hunger-shader-graph/SKILL.md';
const doc=fs.readFileSync(file,'utf8');
const catalog=new Set(MCP_CATALOG.map(t=>t.name));
checkDocTools(doc,file,catalog);
assert.equal(doc.split('studio_shader_graph').length,2);
await killed('ghost-tool',()=>checkDocTools(doc.replace('studio_shader_graph','studio_ghost_tool'),file,catalog),/unknown MCP name studio_ghost_tool/);
validateDomainEvals(matrix,SCENE_BUDGET_TIERS);
const mutated=structuredClone(matrix);
mutated.cases[0].assertions.maxGlbMB++;
await killed('budget',()=>validateDomainEvals(mutated,SCENE_BUDGET_TIERS),/domain-evals mismatch.*maxGlbMB/);
assert.equal(count,11);
console.log('PASS 11/11 Track 4.6 mutants killed by expected assertions');
