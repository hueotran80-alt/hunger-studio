import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { serializeScene } from '../../js/ai/copilot-serialization.js';

const workerSource = readFileSync(resolve('js/ai/copilot-exec-worker.js'), 'utf8');
const build = workerSource => [
  "import { parentPort } from 'node:worker_threads';",
  workerSource
    .replace("from '../../vendor/three/three.module.js'", `from '${pathToFileURL(resolve('vendor/three/three.module.js')).href}'`)
    .replace("from '../../vendor/three/addons/utils/SkeletonUtils.js'", `from '${pathToFileURL(resolve('vendor/three/addons/utils/SkeletonUtils.js')).href}'`)
    .replace("from './copilot-serialization.js'", `from '${pathToFileURL(resolve('js/ai/copilot-serialization.js')).href}'`)
    .replace("from './copilot-guard.js'", `from '${pathToFileURL(resolve('js/ai/copilot-guard.js')).href}'`)
    .replace("from '../core/pbr-preset-defs.js'", `from '${pathToFileURL(resolve('js/core/pbr-preset-defs.js')).href}'`)
    .replace("from '../core/geometry/parametric-cad.js'", `from '${pathToFileURL(resolve('js/core/geometry/parametric-cad.js')).href}'`)
    .replace("from '../core/scene-budget.js'", `from '${pathToFileURL(resolve('js/core/scene-budget.js')).href}'`)
    .replace("from '../core/pbr-calibrator.js'", `from '${pathToFileURL(resolve('js/core/pbr-calibrator.js')).href}'`)
    .replace(/\bself\b/g, 'globalThis')
    .replace('const send = globalThis.postMessage.bind(globalThis);', 'const send = message => parentPort.postMessage(message);'),
  "parentPort.on('message', data => globalThis.onmessage({ data }));",
].join('\n');

export function emptyRoot() {
  const root = new THREE.Group();
  root.name = 'Scene_Collection';
  root.userData.isSystemObject = true;
  return root;
}

export function runWorker(code, { source = workerSource, scene = serializeScene(emptyRoot()), selection = [], camera = null, assetResponder = null, waitForAnimation = false } = {}) {
  return new Promise((resolveRun, reject) => {
    const worker = new Worker(build(source), { eval: true });
    const logs = [];
    const animations = [];
    let result = null;
    let settled = false;
    let timer;
    let animationResolve;
    const animationPromise = waitForAnimation
      ? new Promise((resolveAnimation) => { animationResolve = resolveAnimation; })
      : Promise.resolve();
    const finish = async (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (waitForAnimation && result?.kind === 'result') await animationPromise;
        await worker.terminate();
        fn(value);
      } catch (error) {
        reject(error);
      }
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate();
      reject(new Error('Copilot test worker timed out'));
    }, 8000);
    worker.on('error', (error) => finish(reject, error));
    worker.on('message', async (message) => {
      if (message.kind === 'log') {
        logs.push(message.entry);
        return;
      }
      if (message.kind === 'animation') {
        animations.push(message);
        animationResolve?.();
        if (result) finish(resolveRun, { ...result, logs, animations });
        return;
      }
      if (message.kind === 'assetRequest') {
        try {
          if (!assetResponder) throw Object.assign(new Error('Unexpected asset request.'), { code: 'E_ASSET' });
          const response = await assetResponder(message);
          worker.postMessage({ kind: 'assetResult', id: message.id, ...response });
        } catch (error) {
          worker.postMessage({ kind: 'assetResult', id: message.id, error: { code: error.code || 'E_ASSET', message: error.message } });
        }
        return;
      }
      if (message.kind === 'error') {
        finish(reject, Object.assign(new Error(message.error?.message || 'Worker execution failed.'), { code: message.error?.code || 'E_EXECUTION' }));
        return;
      }
      if (message.kind === 'result') {
        result = message;
        if (!waitForAnimation || animations.length) finish(resolveRun, { ...result, logs, animations });
      }
    });
    worker.postMessage({ kind: 'execute', code, scene, selection, camera });
  });
}

export async function checkPose(source = workerSource) {
  const root = emptyRoot();
  const target = new THREE.Mesh();
  target.name = 'ExistingBox';
  root.add(target);
  const payload = serializeScene(root);
  const result = await runWorker(`
    const target = studio.getObject('ExistingBox');
    studio.savePose('Ready', target);
    studio.savePose(target, 'Legacy');
    studio.savePose('Default');
  `, { scene: payload, source });
  const uuid = target.uuid;
  assert.deepEqual(result.commands.map(c => [c.method, c.args[0], c.args[1]?.__copilotObject ?? c.args[1]]),
    [['studio.savePose','Ready',uuid], ['studio.savePose','Legacy',uuid], ['studio.savePose','Default',null]],
    'savePose name and target must reach the host in order');
}
