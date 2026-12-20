/**
 * Shared fixtures for Track 4.5D-1 runtime & mutation verification suites.
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { syncAgentToolsToRegistry } from '../../js/agent/agent-registry-sync.js';
import { CommandRegistry } from '../../js/core/command-registry.js';
import { SceneManager } from '../../js/core/scene-manager.js';
import { LODManager as DefaultLODManager } from '../../js/core/lod-manager.js';

export function makeDiagApp(fx, LodCtor = DefaultLODManager) {
  const realScene = new THREE.Scene();
  const realSm = new SceneManager(realScene);
  const lodManager = new LodCtor({ engine: null });
  const engine = { ...fx.engine, lodManager, sceneManager: realSm, scene: realScene };
  lodManager.engine = engine;
  const app = { sceneManager: realSm, engine, cameraManager: fx.cm, lodManager, currentShadingMode: 'solid' };
  return { realScene, realSm, lodManager, engine, app };
}

export async function setupAgentWithRegistry(app, realSm, createAgentFn) {
  const agent = await createAgentFn(app);
  const registry = new CommandRegistry({ sceneManager: realSm, txManager: agent._tx, agent });
  const count = await syncAgentToolsToRegistry({ commandRegistry: registry, sceneManager: realSm, agent });
  assert.equal(count, 256, `Expected 256 synced tools, got ${count}`);
  return { agent, registry };
}

export function buildRichTestMeshGeometry() {
  const pos = [
    0, 0, 0,  1, 0, 0,  1, 1, 0,  0, 1, 0,
    1, 0, 0,  2, 0, 0,  2, 1, 0,  1, 1, 0,
    10, 0, 0, 10.2, 0, 0, 10, 0.2, 0,
    5, 0, 0, 5.5, 0, 0, 6, 0, 0,
  ];
  const uv = [
    0, 0, 0.5, 0, 0.5, 1, 0, 1,
    0.9, 0, 1, 0, 1, 1, 0.9, 1,
    0, 0, 0.1, 0, 0, 0.1,
    0, 0, 0.5, 0, 1, 0,
  ];
  const uv1 = uv.map((v, i) => (i % 2 === 0 ? v * 0.5 + 0.1 : v * 0.5 + 0.2));
  const color = new Float32Array((pos.length / 3) * 3);
  const custom = new Float32Array((pos.length / 3) * 2);
  const morphPos = new Float32Array(pos.length);
  for (let i = 0; i < pos.length / 3; i++) {
    color[i * 3] = 0.2 + i * 0.02;
    color[i * 3 + 1] = 0.4;
    color[i * 3 + 2] = 0.8;
    custom[i * 2] = i + 1;
    custom[i * 2 + 1] = (i + 1) * 10;
    morphPos[i * 3 + 1] = 0.25;
  }
  const indices = [
    0, 1, 2,  0, 2, 3,
    4, 5, 6,  4, 6, 7,
    8, 9, 10,
    11, 12, 13,
  ];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uv), 2));
  g.setAttribute('uv1', new THREE.BufferAttribute(new Float32Array(uv1), 2));
  g.setAttribute('color', new THREE.BufferAttribute(color, 3));
  g.setAttribute('aCustom', new THREE.BufferAttribute(custom, 2));
  g.morphAttributes.position = [new THREE.BufferAttribute(morphPos, 3)];
  g.setIndex(indices);
  g.addGroup(0, 6, 0);
  g.addGroup(6, 6, 1);
  g.addGroup(12, 3, 0);
  g.addGroup(15, 3, 1);
  g.userData = { tag: 'preserve-me', customMeta: { ok: true } };
  g.computeVertexNormals();
  return g;
}

export function buildHoleTriangleMeshGeometry() {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex([0, 2, 1, 0, 1, 3, 0, 3, 2]);
  g.computeVertexNormals();
  return g;
}
