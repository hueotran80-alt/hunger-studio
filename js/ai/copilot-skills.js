import { COPILOT_SKILLS } from './copilot-skill-cards.js';
import { normalizeAttachmentRole } from './ai-image-policy.js';
export { COPILOT_SKILLS };

function normalize(text) {
  return String(text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd').toLowerCase().trim();
}

const names = new Map();
const byId = new Map();
for (const skill of COPILOT_SKILLS) {
  byId.set(skill.id, skill);
  for (const value of [skill.id, skill.label, skill.antigravitySkill.slice(7), ...skill.aliases]) {
    const key = normalize(value);
    if (names.has(key) && names.get(key) !== skill.id) throw Error('Ambiguous skill alias ' + key);
    names.set(key, skill.id);
  }
}

export function getCopilotSkillCatalog() {
  return COPILOT_SKILLS.map(({ id, label, icon, title, antigravitySkill, summary }) =>
    ({ id, label, icon, title, antigravitySkill, summary }));
}

export function resolveCopilotSkillId(value) {
  return names.get(normalize(value).replace(/^hunger-/, '')) ?? null;
}

const cues = {
  'edit-modifiers': /^(viewport mode: edit$|active modifiers:|scene capabilities:.*\bmodifiers\b)/m,
  'sculpt-polypaint': /^viewport mode: (sculpt|vertex-paint)$/m,
  'paint-bake': /^(viewport mode: texture-paint$|scene capabilities:.*\bpaint-layers\b)/m,
  'physics-rapier': /^(active physics|physics sim:|scene capabilities:.*\bphysics\b)/m,
  'cad-modeling': /^(active solid: brep$|scene capabilities:.*\bbrep\b)/m,
  'shader-graph': /^(active shader graph$|scene capabilities:.*\bshader-graph\b)/m,
  'character-mocap': /^(active rig|viewport mode: (pose|weight-paint|edit-bone)$|scene capabilities:.*\brig\b)/m,
  'runtime-budget': /^spatial alerts:/m,
  'camera-lighting': /^lighting: unlit/m,
};

export function selectCopilotSkills(userPrompt = '', options = {}) {
  const limit = Math.min(4, Math.max(1, Math.floor(Number(options.maxSkills) || 3)));
  const image = Array.isArray(options.images) && options.images.length > 0;
  const imageRoles = image
    ? options.images.map((img) => normalizeAttachmentRole(img?.role))
    : [];
  const hasMaterialSwatch = imageRoles.includes('material_swatch');
  const hasBlueprint = imageRoles.some((r) => r.startsWith('blueprint_'));
  const hasSketch = imageRoles.includes('sketch');
  const hasViewport = imageRoles.includes('viewport');
  const onlyMaterialSwatch = image && imageRoles.every((r) => r === 'material_swatch');
  const onlyViewport = image && imageRoles.every((r) => r === 'viewport');
  const prompt = normalize(userPrompt).replace(/[_\s]+/g, ' ');
  const live = normalize(options.liveScene);
  const chosen = new Map();
  function add(id, reason) {
    if (chosen.size < limit && byId.has(id) && !chosen.has(id)) {
      chosen.set(id, { ...byId.get(id), reason });
    }
  }
  if (Array.isArray(options.pinnedSkillIds)) {
    for (const value of options.pinnedSkillIds) add(resolveCopilotSkillId(value), 'pinned');
  }
  if (onlyMaterialSwatch) {
    add('surface-pbr', 'image-role:material_swatch');
  } else if (image && !onlyViewport) {
    add('reference-3d', 'image-attached');
  }
  const build = /\b(build|model|dung|tao hinh|reconstruct|construct|design|thiet ke|xay)\b/.test(prompt);
  const ranked = COPILOT_SKILLS.map(({ id, intent }) => {
    const hits = new Set(prompt.match(new RegExp(intent.source, 'g'))).size;
    const scene = cues[id]?.test(live) ? 1 : 0;
    let roleBoost = 0;
    if (hasMaterialSwatch && id === 'surface-pbr') roleBoost += 8;
    if (hasBlueprint && id === 'cad-modeling') roleBoost += 8;
    if (hasSketch && (id === 'cad-modeling' || id === 'sculpt-polypaint')) roleBoost += 3;
    if (hasViewport && id === 'camera-lighting') roleBoost += 4;
    if (onlyViewport && id === 'runtime-budget') roleBoost += 2;
    const hint = id === 'cad-modeling' && (build || (image && !onlyMaterialSwatch)) ? 2 : id === 'surface-pbr' && image ? 1 : 0;
    return { id, score: hits * 5 + roleBoost + hint + scene };
  });
  for (const { id, score } of ranked.sort((a, b) => b.score - a.score)) {
    if (score) add(id, 'auto');
  }
  if (onlyViewport && chosen.size < limit) add('reference-3d', 'image-attached');
  if (!chosen.size) add('cad-modeling', 'default');
  return [...chosen.values()];
}

// UTF-16 character budget, not a token estimate. Reserve a complete compact instruction
// for every selected domain before upgrading individual cards to detailed guidance.
export function formatCopilotSkillsWithReport(selected = [], options = {}) {
  const requested = Number(options.maxChars ?? 3400);
  const maxChars = Number.isFinite(requested) ? Math.max(0, Math.min(5500, Math.floor(requested))) : 3400;
  const cards = (Array.isArray(selected) ? selected : []).filter(s => s?.prompt?.trim());
  const blocks = [];
  const includedIds = [], compactedIds = [], truncatedIds = [];
  // Legacy free-form prompts have no complete short form. Reserve their fair share.
  const available = maxChars - Math.max(0, cards.length - 1) * 2;
  const share = Math.max(0, Math.floor(available / (cards.length || 1)));
  const preferred = cards.map(s => {
    if (s.compact) return s.compact;
    if (s.prompt.length <= share) return s.prompt;
    return share > 1 ? s.prompt.slice(0, share - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : '';
  });
  let extra = available - preferred.reduce((n, part) => n + part.length, 0);
  let remaining = maxChars;
  let labelsOnly = false;
  for (const [i, skill] of cards.entries()) {
    const space = remaining - (blocks.length ? 2 : 0);
    const cost = skill.prompt.length - preferred[i].length;
    let part;
    if (cost <= extra) {
      part = skill.prompt;
      extra -= cost;
    } else {
      // Once a higher priority card is downgraded, lower cards cannot upgrade.
      extra = -1;
      if (!labelsOnly && preferred[i].length <= space) {
        part = preferred[i];
        if (skill.compact) compactedIds.push(skill.id);
        else truncatedIds.push(skill.id);
      } else {
        labelsOnly = true;
        const label = '[SKILL: ' + skill.id + ']';
        part = label.length <= space ? label : '';
        truncatedIds.push(skill.id);
      }
    }
    if (part) {
      blocks.push(part);
      includedIds.push(skill.id);
      remaining = space - part.length;
    } else {
      remaining = 0;
    }
  }
  const text = blocks.join('\n\n');
  return { text, includedIds, compactedIds, truncatedIds, usedChars: text.length, maxChars };
}

export function formatCopilotSkillsForPrompt(selected, options) {
  return formatCopilotSkillsWithReport(selected, options).text;
}
