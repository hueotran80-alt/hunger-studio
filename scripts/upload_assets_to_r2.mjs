#!/usr/bin/env node
/**
 * Upload commercial-safe runtime assets (`models/`, `vendor/mediapipe/`,
 * and commercial-safe `assets/` library models) to Cloudflare R2 (`hunger-assets`)
 * using the official `cf` CLI (`cf r2 objects put`).
 *
 * Respects `assets/asset-ship-policy.json` so non-commercial / Mixamo / RPM /
 * `uploaded_mocap_*` files are never uploaded.
 *
 * Usage:
 *   npm run r2:upload -- --dry-run --bucket hunger-assets-staging
 *   HUNGER_ENV=production npm run r2:upload -- --bucket hunger-assets
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseArgs } from 'node:util';
import { runtimeFiles, verifyPublishable } from '../assets/runtime-policy.mjs';
import policy from '../assets/asset-ship-policy.json' with { type: 'json' };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: {
  'dry-run': { type: 'boolean' }, bucket: { type: 'string', multiple: true },
} });
const dryRun = values['dry-run'];
const bucket = values.bucket?.[0];
const mode = process.env.HUNGER_ENV ?? (dryRun ? 'staging' : '');
const staging = process.env.STAGING_R2_BUCKET || 'hunger-assets-staging';
const expected = mode === 'production' ? 'hunger-assets' : staging;
if (!['staging', 'production'].includes(mode) || values.bucket?.length !== 1
    || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)
    || bucket !== expected || (mode === 'staging' && bucket === 'hunger-assets')
    || (process.env.HUNGER_R2_BUCKET && process.env.HUNGER_R2_BUCKET !== bucket)) {
  throw Error('Set HUNGER_ENV and exactly one matching --bucket. Refusing ambiguous R2 target.');
}
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets/library/studio-catalog.json'), 'utf8'));
const files = [...runtimeFiles(ROOT, policy, catalog).values()];
if (!dryRun) verifyPublishable(policy);

const totalMB = (files.reduce((s, f) => s + f.size, 0) / (1024 * 1024)).toFixed(2);
console.log(`[r2-upload] Bucket: ${bucket} | Files: ${files.length} | Total: ${totalMB} MB${dryRun ? ' (DRY RUN)' : ''}`);

const CONTENT_TYPES = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
};

function guessMime(filePath) {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

const localCf = path.join(ROOT, 'node_modules', '.bin', 'cf');
const cfBin = fs.existsSync(localCf) ? localCf : 'cf';

// Size alone cannot prove content identity. Always put the verified bytes.
let uploaded = 0;
for (const file of files) {
  const mime = guessMime(file.abs);
  const target = `${bucket}/${file.key}`;
  if (dryRun) {
    console.log(`  [dry-run] ${file.key} (${(file.size / 1024).toFixed(1)} KB, ${mime}) -> r2://${target}`);
    continue;
  }
  let ok = false;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      console.log(`  Uploading ${file.key} (${(file.size / 1024).toFixed(1)} KB)${attempt > 1 ? ` [retry ${attempt}/3]` : ''}...`);
      execFileSync(cfBin, [
        'r2', 'objects', 'put', file.key,
        '--bucket-name', bucket,
        '--file', file.abs,
        '--content-type', mime,
        '-q',
      ], { stdio: 'inherit' });
      ok = true;
      uploaded += 1;
      break;
    } catch (err) {
      if (attempt === 3) throw err;
      console.warn(`  ⚠ Upload failed for ${file.key} (attempt ${attempt}/3), retrying...`);
    }
  }
  if (!ok) throw new Error(`Failed to upload ${file.key}`);
}

console.log(`[r2-upload] Done (${uploaded} uploaded, 0 skipped, ${files.length} total).`);
