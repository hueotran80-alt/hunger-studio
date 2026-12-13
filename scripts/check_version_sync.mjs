#!/usr/bin/env node
/**
 * Verify single-source version synchronization across JS, Cloudflare Edge,
 * Python dev/MCP server, package.json, and core documentation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STUDIO_VERSION,
  STUDIO_RELEASE_TAG,
  TELEMETRY_RELEASE,
} from '../js/core/version.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

function stripLoadStudioVersionBody(pySource) {
  const start = pySource.indexOf('def _load_studio_version');
  if (start === -1) return pySource;
  const rest = pySource.slice(start);
  const nextTopLevel = rest.slice(1).search(/\n(?:def |class |[A-Z_]+\s*=)/);
  if (nextTopLevel === -1) return pySource.slice(0, start);
  return pySource.slice(0, start) + rest.slice(nextTopLevel + 1);
}

if (!STUDIO_VERSION || typeof STUDIO_VERSION !== 'string') {
  errors.push('js/core/version.js: STUDIO_VERSION must be a non-empty string.');
}
if (STUDIO_RELEASE_TAG !== `v${STUDIO_VERSION}`) {
  errors.push(
    `js/core/version.js: STUDIO_RELEASE_TAG (${STUDIO_RELEASE_TAG}) !== v${STUDIO_VERSION}.`
  );
}
if (TELEMETRY_RELEASE !== `hunger-motion@${STUDIO_VERSION}`) {
  errors.push(
    `js/core/version.js: TELEMETRY_RELEASE (${TELEMETRY_RELEASE}) !== hunger-motion@${STUDIO_VERSION}.`
  );
}

// 1. package.json
const pkg = JSON.parse(readRepoFile('package.json'));
if (pkg.version !== STUDIO_VERSION) {
  errors.push(
    `package.json: version (${pkg.version}) !== STUDIO_VERSION (${STUDIO_VERSION}).`
  );
}

// 2. js/core/telemetry.js
const telemetryJs = readRepoFile('js/core/telemetry.js');
if (!/import\s*\{[^}]*\bTELEMETRY_RELEASE\b[^}]*\}\s*from\s*['"]\.\/version\.js['"]/.test(telemetryJs)) {
  errors.push('js/core/telemetry.js: must import TELEMETRY_RELEASE from ./version.js.');
}
if (/hunger-motion@0\./.test(telemetryJs)) {
  errors.push('js/core/telemetry.js: contains hardcoded "hunger-motion@0." string.');
}

// 3. cloudflare/cloud-bff.js
const cloudBffJs = readRepoFile('cloudflare/cloud-bff.js');
if (!/import\s*\{[^}]*\bTELEMETRY_RELEASE\b[^}]*\}\s*from\s*['"]\.\.\/js\/core\/version\.js['"]/.test(cloudBffJs)) {
  errors.push('cloudflare/cloud-bff.js: must import TELEMETRY_RELEASE from ../js/core/version.js.');
}
if (/hunger-motion@0\./.test(cloudBffJs)) {
  errors.push('cloudflare/cloud-bff.js: contains hardcoded "hunger-motion@0." string.');
}

// 4. server.py
const serverPy = readRepoFile('server.py');
if (!/def\s+_load_studio_version\s*\(/.test(serverPy) || !serverPy.includes('package.json')) {
  errors.push('server.py: must define _load_studio_version() reading package.json.');
}
if (!/_TELEMETRY_RELEASE\s*=\s*f['"]hunger-motion@\{_STUDIO_VERSION\}['"]/.test(serverPy)) {
  errors.push('server.py: must derive _TELEMETRY_RELEASE from _STUDIO_VERSION.');
}
const serverPyOutsideLoader = stripLoadStudioVersionBody(serverPy);
if (/hunger-motion@0\./.test(serverPyOutsideLoader)) {
  errors.push(
    'server.py: contains hardcoded "hunger-motion@0." string outside _load_studio_version().'
  );
}

// 5. README.md & AGENTS.md
for (const docPath of ['README.md', 'AGENTS.md']) {
  const docText = readRepoFile(docPath);
  if (!docText.includes(STUDIO_RELEASE_TAG)) {
    errors.push(`${docPath}: missing STUDIO_RELEASE_TAG (${STUDIO_RELEASE_TAG}).`);
  }
}

if (errors.length > 0) {
  console.error(`[check_version_sync] FAILED (${errors.length} issue(s)):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `[check_version_sync] OK: ${STUDIO_RELEASE_TAG} (${TELEMETRY_RELEASE}) synchronized across package.json, version.js, telemetry.js, cloud-bff.js, server.py, README.md, and AGENTS.md.`
);
