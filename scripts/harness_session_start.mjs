#!/usr/bin/env node
/**
 * Antigravity SessionStart hook: injects a compact, token-efficient Harness² + Obsidian
 * memory pointer and active Track checkpoint once per session (zero per-turn overhead).
 * Strictly conforms to SessionStart protojson output: { injectSteps: [{ systemMessage: { systemMessage } }] }.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VAULT = path.join(os.homedir(), 'Documents', 'ObsidianVault');

function safeRead(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

// Drain stdin non-blockingly if piped (SessionStart sends common JSON metadata)
try {
  if (!process.stdin.isTTY) {
    fs.readFileSync(0, 'utf8');
  }
} catch {
  // Fail open on empty/closed stdin
}

const auditMd = safeRead(path.join(ROOT, 'AUDIT.md'));
const pick = (re) => {
  const m = auditMd.match(re);
  return m ? m[1].trim() : '';
};

const phase = pick(/\*\*Giai đoạn hiện hành:\*\*\s*`?([^`\n]+)`?/);
const nextStep = pick(/\*\*Bước kế tiếp[^*]*\*\*\s*([^\n]+)/);
const openP0 = pick(/`AUDIT_OPEN_P0`\s*:\s*(\d+)/);
const openP1 = pick(/`AUDIT_OPEN_P1`\s*:\s*(\d+)/);
const closed = pick(/`AUDIT_CLOSED`\s*:\s*(\d+)/);

const sessionLogs = safeRead(path.join(VAULT, '02_Projects', 'Web_Blender_Studio', '02_Session_Logs.md'));
const sessionHeaders = [...sessionLogs.matchAll(/^###\s+(.+)$/gm)].map((m) => m[1].trim());
const lastSession = sessionHeaders.length ? sessionHeaders[sessionHeaders.length - 1] : 'none';
const hasVault = fs.existsSync(path.join(VAULT, '00_MEMORY_ROUTER.md'));

const lines = [
  '[Harness² + Obsidian Bootstrap — Zero-Memory-Loss Pointer]',
  `- Active Track: ${phase || 'See roadmap_web_saas.md'}`,
  `- Audit Snapshot (SSOT=AUDIT.md): P0=${openP0 || '?'}, P1=${openP1 || '?'}, Closed=${closed || '?'}`,
  `- Next Focus: ${nextStep || 'See AUDIT.md ## 0'}`,
  `- Obsidian Vault (${hasVault ? 'ready' : 'missing'}): ~/Documents/ObsidianVault/00_MEMORY_ROUTER.md -> 02_Projects/Web_Blender_Studio/{00_Overview,01_Subsystems_Map,03_Harness2_Lessons,02_Session_Logs}.md (last: ${lastSession})`,
  '- Discipline: 1-Track-Only | Propose->Probe->Compose | <=500L new files | grep+range on monoliths | run `npm run check:docs` + Obsidian UPDATE before ending session.',
];

process.stdout.write(
  JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: lines.join('\n'),
        },
      },
    ],
  }) + '\n'
);
