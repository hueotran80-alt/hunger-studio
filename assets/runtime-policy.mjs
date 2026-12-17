import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function runtimeFiles(root, policy, catalog) {
  const files = new Map();
  const { include, exclude } = policy.library;
  for (const [key, digest] of Object.entries(policy.runtimeSha256)) {
    if (!/^(models|vendor\/mediapipe|assets\/(characters|environments))\/[\w./-]+$/.test(key)
        || key.split('/').some(part => !part || part === '.' || part === '..')) {
      throw Error('Invalid runtime asset path: ' + key);
    }
    const url = '/' + key;
    const abs = path.join(root, key);
    const name = path.basename(key);
    const models = policy.models;
    if (exclude.includes(url) || (key.startsWith('models/') && (
      models.excludeFiles.includes(name) || models.excludePrefixes.some(p => name.startsWith(p))
      || models.excludeDirs.some(d => key.startsWith('models/' + d + '/'))))) {
      throw Error('Excluded runtime asset: ' + key);
    }
    if (/\.glb$/i.test(key)) {
      const item = catalog.items.find(it => it.kind === 'studio' && it.url === url);
      if (!include.includes(url) || (item ? item.commercialSafe !== true : key !== 'models/Horse_CC0.glb')) {
        throw Error('Unapproved model: ' + key);
      }
    }
    if (fs.realpathSync(abs) !== path.join(fs.realpathSync(root), key)
        || createHash('sha256').update(fs.readFileSync(abs)).digest('hex') !== digest) {
      throw Error('Runtime asset changed: ' + key);
    }
    files.set(key, { key, abs, size: fs.statSync(abs).size });
  }
  for (const url of include) {
    if (!files.has(url.slice(1))) throw Error('Missing runtime model: ' + url);
  }
  return files;
}

export function verifyPublishable(policy) {
  const required = ['vendor/opensubdiv/LICENSE.txt',
    ...Object.keys(policy.runtimeSha256).filter(key => /\.(mp4|webm|mov|m4v)$/i.test(key))];
  const missing = required.filter(key => {
    const evidence = policy.publicationEvidence?.[key];
    return typeof evidence !== 'string' || !evidence.trim();
  });
  if (missing.length) throw Error('Publication blocked pending rights or policy review: ' + missing.join(', '));
}
