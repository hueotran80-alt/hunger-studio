import assert from 'node:assert/strict';
import * as THREE from 'three';
import { withDomStubs } from './test_helpers.mjs';

const build = 'Build CAD valve with metal material and export GLB';
export function checkPriority(mod) {
  const selected = mod.selectCopilotSkills(build);
  const short = mod.formatCopilotSkillsWithReport(selected, {maxChars:30});
  assert.deepEqual(short.includedIds, ['cad-modeling'], 'preserve highest priority label');
  const mid = mod.formatCopilotSkillsWithReport(selected, {maxChars:400});
  assert.ok(mid.text.startsWith(selected[0].compact), 'preserve highest priority instruction');
  const pinned = mod.selectCopilotSkills('Material and CAD', {pinnedSkillIds:['export'], images:[{}]});
  for (const cards of [selected, pinned]) {
    for (let maxChars=0; maxChars<=3400; maxChars++) {
      const report = mod.formatCopilotSkillsWithReport(cards, {maxChars});
      assert.ok(report.text.length <= maxChars, 'character limit');
      const parts = report.text ? report.text.split('\n\n') : [];
      assert.deepEqual(report.includedIds, cards.slice(0,parts.length).map(s=>s.id), 'priority prefix');
      let last = 3;
      for (const [i, s] of cards.entries()) {
        const part = parts[i] || '';
        const rank = part === s.prompt ? 3 : part === s.compact ? 2 : part === '[SKILL: '+s.id+']' ? 1 : 0;
        assert.ok(!part || rank, 'partial instruction');
        assert.ok(last >= rank, 'priority inversion at '+maxChars);
        assert.equal(report.truncatedIds.includes(s.id), rank<2);
        assert.equal(report.compactedIds.includes(s.id), rank===2);
        last = rank;
      }
    }
  }
}

export function checkCompact(mod) {
  const cards = mod.selectCopilotSkills(build);
  const text = cards.map(s=>s.compact).join('\n\n');
  const report = mod.formatCopilotSkillsWithReport(cards, {maxChars:text.length});
  assert.equal(report.text, text, 'exact compact instructions');
  assert.deepEqual(report.compactedIds, cards.map(c=>c.id));
}

export function checkPinned(mod) {
  const chosen = mod.selectCopilotSkills('CAD', {pinnedSkillIds:['rig','export'],images:[{}]});
  assert.deepEqual(chosen.map(s=>s.id),['character-mocap','budget-export','reference-3d'],'pins before images and text');
}

export function checkRoutes(mod) {
  const prompts = [
    ['Bật chế độ xem False Color trên Path Tracer','camera-lighting'],
    ['false colour','camera-lighting'],
    ['Change the color of the wood','surface-pbr'],
    ['Add a fixed joint between two boxes','physics-rapier'],
    ['Add a hinge joint to the door','physics-rapier'],
    ['Tạo khớp cố định giữa hai khối','physics-rapier'],
    ['Chỉnh trọng số xương weight paint','character-mocap'],
    ['Sơn trọng số xương','character-mocap'],
    ['Import STEP and check UV','cad-modeling','surface-pbr'],
    ['Chụp turnaround 4 góc nhìn bằng inspectSheet','sculpt-polypaint'],
    ['Export STEP','budget-export','cad-modeling'],
    ['Xuất JSON','budget-export'],
    ['Step by step tutorial','studio-guide'],
    ['Chỉnh anim model có sẵn','timeline-nla'],
    ['Nối hai clip cho mượt','timeline-nla'],
    ['Đổi tốc độ clip','timeline-nla'],
    ['Tạo vòng lặp 3 giây','timeline-nla'],
    ['Retime this shot','timeline-nla'],
    ['Edit animation','timeline-nla'],
    ['Edit the motion','timeline-nla'],
    ['Edit F-curve handles','timeline-nla'],
    ['Edit clip speed','timeline-nla'],
    ['Edit the animation clip','timeline-nla'],
    ['Chỉnh một key','timeline-nla'],
    ['Chuyển riêng key đó sang 42','timeline-nla'],
    ['Đổi tốc độ của clip','timeline-nla'],
    ['Kéo dài clip','timeline-nla'],
    ['Chân trái trượt lúc chống đất','character-mocap','timeline-nla'],
    ['Sửa anim cho nhân vật đã rig','character-mocap','timeline-nla'],
    ['Edit mesh vertices','edit-modifiers'],
    ['Bật vòng lặp cạnh','edit-modifiers'],
    ['Dịch key trên trục X','timeline-nla'],
    ['Khóa chân ở frame 15','character-mocap','timeline-nla'],
    ['Chỉnh anim cho nhân vật đã rig','character-mocap','timeline-nla'],
    ['Giảm trượt chân khi đi bộ','character-mocap','timeline-nla'],
    ['Dolly camera theo keyframe','camera-lighting','timeline-nla'],
    ['Bake vật lý thành keyframe','physics-rapier','timeline-nla'],
    ['Dựng cảnh rừng với hàng cây','cad-modeling','runtime-budget'],
    ['Dựng hàng cây','cad-modeling','runtime-budget'],
    ['Dựng sinh vật bằng đất sét','sculpt-polypaint'],
  ];
  for (const [prompt, first, second] of prompts) {
    const ids=mod.selectCopilotSkills(prompt).map(s=>s.id);
    assert.equal(ids[0],first,'route '+prompt);
    if(second) assert.ok(ids.includes(second),prompt+' missing '+second);
    if(first==='studio-guide') assert.ok(!ids.includes('cad-modeling'));
  }
  for (const prompt of ['Loop cut', 'Camera near clip', 'Clip mask', 'Hình animal', 'Bật vòng lặp cạnh',
    'Đặt key light', 'Đổi key API', 'Cắt clip mask', 'Edit the clip plane', 'Motion blur']) {
    assert.ok(!mod.selectCopilotSkills(prompt).some(s=>s.id==='timeline-nla'),prompt);
  }
  for (const prompt of ['Edit F-curve handles', 'Edit clip speed', 'Edit the animation clip']) {
    assert.ok(!mod.selectCopilotSkills(prompt).some(s=>s.id==='edit-modifiers'),prompt);
  }
  return prompts.length;
}

export function checkScene(Copilot) {
  const cp = new Copilot({studio:{}});
  return withDomStubs(async()=>{
    const old = window.sceneManager;
    const solid = new THREE.Mesh();
    const root = new THREE.Group();
    const child = new THREE.Group();
    root.add(child);
    child.add(new THREE.SkinnedMesh());
    let active=solid;
    window.sceneManager = {getActiveObject:()=>active};
    try {
      solid.geometry.userData.occtBrep='DBRep_fixture';
      assert.match(cp._describeLiveScene(),/^Active solid: BRep$/m,'BRep from geometry');
      assert.ok(cp.selectSkills('tối ưu bề mặt này').some(s=>s.id==='cad-modeling'));
      delete solid.geometry.userData.occtBrep;
      solid.userData.cadMeta={lastOp:'shell'};
      assert.doesNotMatch(cp._describeLiveScene(),/Active solid: BRep/,'stale CAD metadata');
      active=root;
      assert.match(cp._describeLiveScene(),/^Active rig$/m,'nested rig cue');
      assert.equal(cp.selectSkills('hello')[0].id,'character-mocap');
      child.clear();
      assert.doesNotMatch(cp._describeLiveScene(),/Active rig/);
      child.add(new THREE.Bone());
      assert.match(cp._describeLiveScene(),/^Active rig$/m);
    } finally {
      if(old===undefined) delete window.sceneManager;
      else window.sceneManager=old;
    }
  });
}

export function checkSculpt(Copilot) {
  const cp = new Copilot({studio:{}});
  const sys = cp._buildOpenAIMessages('Điêu khắc đất sét và dùng cọ clay')[0].content;
  assert.match(sys,/\[SKILL: Sculpt,/);
  assert.doesNotMatch(sys,/Sculpt brush strokes.*cannot be scripted/i,'contradictory sculpt instructions');
  assert.match(sys,/Worker DSL.*structured.*sculpt\.\*.*paint\.\*/i);
}

export function checkDocTools(source, file, catalog) {
  const names = new Set();
  for(const [name] of source.matchAll(/\bstudio_[a-z0-9_]+\b/g)) {
    if(name==='studio_product' && file.endsWith('lookdev-contract.md')) continue;
    assert.ok(catalog.has(name),file+' unknown MCP name '+name);
    names.add(name);
  }
  return names;
}
