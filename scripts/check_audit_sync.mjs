#!/usr/bin/env node
/**
 * Automated Anti-Staleness & Single-Source-of-Truth Verification for Docs/Audit.
 * Run via: npm run check:docs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];

function readDoc(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) {
    errors.push(`Missing required documentation file: ${rel}`);
    return '';
  }
  return fs.readFileSync(full, 'utf8');
}

// 1. Disallow fragmented audit/reports directory
if (fs.existsSync(path.join(ROOT, 'audit', 'reports'))) {
  errors.push('audit/reports/ directory must not exist; AUDIT.md is the single source of truth.');
}

// 2. Parse AUDIT.md rows & counters
const auditMd = readDoc('AUDIT.md');
const agentsMd = readDoc('AGENTS.md');
const archMd = readDoc('docs/ARCHITECTURE_FLOW.md');
const roadmapMd = readDoc('roadmap_web_saas.md');
const releaseMd = readDoc('docs/RELEASE_AND_GIT_WORKFLOW.md');

const rowRegex = /^\|\s*`(AUD-[A-Z]+-\d+)`\s*\|\s*(P[012])\s*\|\s*(FIX|REPLACE|REMOVE)\s*\|\s*(\[[ x]\])\s*\|(.*)$/gm;
const seenIds = new Set();
const stats = {
  total: 0,
  openP0: 0,
  openP1: 0,
  openP2: 0,
  closed: 0,
  FIX: 0,
  REPLACE: 0,
  REMOVE: 0,
};

for (const match of auditMd.matchAll(rowRegex)) {
  const [, id, sev, disp, box, rest] = match;
  if (seenIds.has(id)) {
    errors.push(`AUDIT.md: duplicate ID ${id}`);
  }
  seenIds.add(id);
  stats.total += 1;
  stats[disp] += 1;
  if (box === '[x]') {
    stats.closed += 1;
    const hasDate = /\d{2}\/\d{2}\/\d{4}|\d{4}-\d{2}-\d{2}/.test(rest);
    const hasProof = /\bPASS\b|`[^`]+`/.test(rest);
    if (!hasDate || !hasProof) {
      errors.push(`AUDIT.md: closed item ${id} must record verification date and command/PASS proof.`);
    }
  } else {
    if (sev === 'P0') stats.openP0 += 1;
    else if (sev === 'P1') stats.openP1 += 1;
    else if (sev === 'P2') stats.openP2 += 1;
  }
}

if (stats.total < 50) {
  errors.push(`AUDIT.md: expected >= 50 AUD-* rows, found ${stats.total}.`);
}

// 3. Match machine-parseable summary counters in AUDIT.md
const expectedCounters = {
  AUDIT_TOTAL: stats.total,
  AUDIT_OPEN_P0: stats.openP0,
  AUDIT_OPEN_P1: stats.openP1,
  AUDIT_OPEN_P2: stats.openP2,
  AUDIT_CLOSED: stats.closed,
  AUDIT_DISPOSITION_FIX: stats.FIX,
  AUDIT_DISPOSITION_REPLACE: stats.REPLACE,
  AUDIT_DISPOSITION_REMOVE: stats.REMOVE,
};

for (const [key, actual] of Object.entries(expectedCounters)) {
  const m = auditMd.match(new RegExp(`\`${key}\`\\s*:\\s*(\\d+)`));
  if (!m) {
    errors.push(`AUDIT.md: missing summary counter \`${key}\`: ${actual}`);
  } else if (Number(m[1]) !== actual) {
    errors.push(`AUDIT.md: counter \`${key}\` is ${m[1]} but table rows sum to ${actual}.`);
  }
}

// 4. Verify Session Checkpoint section exists and has non-empty required fields
if (!auditMd.includes('## 0. Trạng thái Phiên gần nhất (Session Checkpoint)')) {
  errors.push('AUDIT.md: missing "## 0. Trạng thái Phiên gần nhất (Session Checkpoint)".');
} else {
  for (const field of ['Ngày cập nhật:', 'Giai đoạn hiện hành:', 'Bước kế tiếp']) {
    const fm = auditMd.match(new RegExp(`\\*\\*${field}[^\\n]*\\*\\*\\s*(.+)`));
    if (!fm || !fm[1].trim()) {
      errors.push(`AUDIT.md: Session Checkpoint field "${field}" is missing or empty.`);
    }
  }
}

// 5. Anti-conflict guard against false release-readiness claims
if (stats.openP0 > 0 || stats.openP1 > 0) {
  const falseClaims = [
    /\bKhông còn P0\/P1\b/i,
    /\b0 P0,\s*0 P1\b/i,
    /\bsẵn sàng phát hành thương mại\b/i,
  ];
  for (const [name, content] of [
    ['AUDIT.md', auditMd],
    ['AGENTS.md', agentsMd],
    ['roadmap_web_saas.md', roadmapMd],
  ]) {
    for (const re of falseClaims) {
      if (re.test(content)) {
        errors.push(`${name}: contains false release-readiness claim matching ${re} while ${stats.openP0} P0 / ${stats.openP1} P1 remain open.`);
      }
    }
  }
}

// 6. Verify all relative markdown links resolve to existing files
const docList = [
  ['AUDIT.md', auditMd],
  ['AGENTS.md', agentsMd],
  ['docs/ARCHITECTURE_FLOW.md', archMd],
  ['roadmap_web_saas.md', roadmapMd],
  ['docs/RELEASE_AND_GIT_WORKFLOW.md', releaseMd],
];

for (const [docRel, content] of docList) {
  const dir = path.dirname(path.join(ROOT, docRel));
  const linkRe = /\[[^\]]+\]\(([^)]+)\)/g;
  let m;
  while ((m = linkRe.exec(content)) !== null) {
    const raw = m[1].trim();
    if (/^(?:https?:|mailto:|#)/i.test(raw)) continue;
    const clean = raw.split('#')[0];
    if (!clean) continue;
    const target = path.resolve(dir, clean);
    if (!fs.existsSync(target)) {
      errors.push(`${docRel}: dead relative link "${raw}".`);
    }
  }
}

// 7. Verify Option B license boundary (0% GPL, LGPL isolated Worker for OpenCASCADE.js)
for (const [name, content] of [['AGENTS.md', agentsMd], ['docs/ARCHITECTURE_FLOW.md', archMd]]) {
  if (!/0%\s*GPL/i.test(content) || !/OpenCASCADE\.js/i.test(content) || !/LGPL/i.test(content)) {
    errors.push(`${name}: must document the 0% GPL/AGPL rule and isolated LGPL-2.1 Worker boundary for OpenCASCADE.js.`);
  }
}

// 8. Verify Mermaid blocks in docs/ARCHITECTURE_FLOW.md have zero HTML tags
const mermaidBlocks = [...archMd.matchAll(/```mermaid\n([\s\S]*?)```/g)];
if (mermaidBlocks.length < 2) {
  errors.push('docs/ARCHITECTURE_FLOW.md: expected >= 2 Mermaid diagrams.');
}
mermaidBlocks.forEach((blk, idx) => {
  if (/<br\b|<\/?[a-z]+>/i.test(blk[1])) {
    errors.push(`docs/ARCHITECTURE_FLOW.md: Mermaid diagram #${idx + 1} contains unsupported HTML tags.`);
  }
});

if (errors.length > 0) {
  console.error(`[check_audit_sync] FAILED (${errors.length} issue(s)):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `[check_audit_sync] OK: ${stats.total} items (${stats.openP0} P0, ${stats.openP1} P1, ${stats.openP2} P2 open; ${stats.closed} closed; FIX=${stats.FIX}, REPLACE=${stats.REPLACE}, REMOVE=${stats.REMOVE}), 0 dead links, 0 conflicts.`
);
