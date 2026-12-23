/**
 * Track 4.10B — Shared real production test host & scene fixtures.
 * Uses real SceneManager, real CommandRegistry, real createAgent, and real MCP catalog policies.
 */
import * as THREE from 'three';
import { SceneManager } from '../../js/core/scene-manager.js';
import { CommandRegistry } from '../../js/core/command-registry.js';
import { createAgent } from '../../js/agent/agent-api.js';
import { loadToolDefinitions, buildToolCatalog } from '../../js/ai/agent-tool-bridge.js';
import { getPolicyByAgentMethod } from '../../js/agent/mcp-catalog.js';

function ensureHeadlessDomStub() {
  if (typeof globalThis.document === 'undefined') {
    const noopEl = () => ({
      id: '',
      className: '',
      textContent: '',
      innerHTML: '',
      style: {},
      dataset: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      appendChild() {},
      remove() {},
      setAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
    });
    globalThis.document = {
      head: { appendChild() {} },
      body: { appendChild() {}, querySelector() { return null; } },
      createElement: noopEl,
      getElementById() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      removeEventListener() {},
    };
  }
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
    };
  } else {
    globalThis.window.addEventListener ||= () => {};
    globalThis.window.removeEventListener ||= () => {};
    globalThis.window.dispatchEvent ||= () => {};
  }
  if (typeof globalThis.CustomEvent === 'undefined') {
    globalThis.CustomEvent = class CustomEvent {
      constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
    };
  }
  if (typeof globalThis.MutationObserver === 'undefined') {
    globalThis.MutationObserver = class MutationObserver {
      observe() {}
      disconnect() {}
    };
  }
  if (typeof globalThis.localStorage === 'undefined') {
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    };
  }
}

export async function createReal410bHost({ createAgentOverride = null } = {}) {
  ensureHeadlessDomStub();
  const scene = new THREE.Scene();
  const rootContainer = new THREE.Group();
  rootContainer.name = 'Scene_Collection';
  rootContainer.userData.isSystemObject = true;
  scene.add(rootContainer);

  const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
  camera.position.set(0, 3, 10);
  camera.lookAt(0, 0.5, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();

  const engine = {
    scene,
    camera,
    controls: { target: new THREE.Vector3(0, 0.5, 0), update() {} },
    renderer: null,
    markShadowDirty() {},
    requestRender() {},
  };

  const sm = new SceneManager(scene, engine);
  sm.rootContainer = rootContainer;
  const commandRegistry = new CommandRegistry({ sceneManager: sm });
  const app = { engine, sceneManager: sm, commandRegistry };
  const agent = await (createAgentOverride || createAgent)(app);
  commandRegistry.txManager = agent._tx;

  const defs = await loadToolDefinitions({ agent });
  for (const def of defs) {
    const pol = getPolicyByAgentMethod(def.id) || {};
    const parts = def.id.split('.');
    commandRegistry.registerTool({
      id: def.id,
      public: pol.public !== false,
      readOnly: Boolean(pol.readOnly ?? def.readOnly),
      destructive: Boolean(pol.destructive ?? def.requiresConfirm),
      requireConfirm: Boolean(pol.requireConfirm ?? def.requiresConfirm),
      txMode: pol.txMode || (pol.readOnly ? 'none' : 'shallow'),
      externalSideEffect: Boolean(pol.externalSideEffect),
      timeoutMs: pol.defaultMs || 20000,
      handler: (args, execCtx) => agent._invokeWithContext(parts.join('.'), args, execCtx),
    });
  }
  const catalog = buildToolCatalog(defs, { allowExec: false, exclude: ['exec'] });
  return { scene, rootContainer, camera, engine, sm, commandRegistry, agent, catalog, defs };
}

export function populateFloatingScene(sm, agent = null) {
  const floor = new THREE.Mesh(
    new THREE.BoxGeometry(16, 0.2, 16),
    new THREE.MeshStandardMaterial({ color: 0x444444 }),
  );
  floor.name = 'Floor_410B';
  floor.position.set(0, -0.1, 0);
  sm.addObject(floor, null, false);

  const floater = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0xff6600 }),
  );
  floater.name = 'FloatingCube';
  floater.position.set(0, 2.5, 0);
  sm.addObject(floater, null, false);

  const bystander = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0x4488ff }),
  );
  bystander.name = 'BystanderCube';
  bystander.position.set(4, 2.5, 0);
  sm.addObject(bystander, null, false);

  const light = new THREE.DirectionalLight(0xffffff, 1.5);
  light.position.set(4, 8, 4);
  sm.scene.add(light);

  // Assign real production agentIds if agent is supplied, else deterministic ids
  if (agent?.scene?.tree) {
    agent.scene.tree();
  } else {
    floor.userData.agentId ||= 'obj_floor_1';
    floater.userData.agentId ||= 'obj_floater_2';
    bystander.userData.agentId ||= 'obj_bystander_3';
  }
  return { floor, floater, bystander };
}

export function createDomlessCopilot410b(AICopilotClass) {
  const origDoc = globalThis.document;
  try {
    delete globalThis.document;
    const cp = new AICopilotClass({});
    cp._addBotMessage = () => {};
    cp._updateContextBadge = () => {};
    cp._renderAttachmentsTray = () => {};
    return cp;
  } finally {
    globalThis.document = origDoc;
  }
}

export async function withMockCspAndWorker(workerFactory, fn) {
  const origFetch = globalThis.fetch;
  const origWorker = globalThis.Worker;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-security-policy': "default-src 'none'; connect-src 'none'; worker-src 'none'" }),
  });
  globalThis.Worker = function MockWorker() { return workerFactory(); };
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
    globalThis.Worker = origWorker;
  }
}

export function makeSelfCorrectionMockWorkerFactory(floater, behavior) {
  return () => {
    let lastScene = null;
    const w = {
      terminated: false,
      terminate() { this.terminated = true; },
      postMessage(msg) {
        if (msg.kind === 'assetResult') {
          queueMicrotask(() => {
            if (w.terminated) return;
            w.onmessage?.({ data: { kind: 'result', payload: lastScene, commands: [], selection: [], assets: [], hasAnimations: false } });
          });
          return;
        }
        if (msg.kind !== 'execute') return;
        lastScene = msg.scene;
        queueMicrotask(() => {
          if (w.terminated) return;
          if (behavior === 'assetRequest') {
            w.onmessage?.({ data: { kind: 'assetRequest', id: 1, method: 'studio.placePrefab', args: ['chair'] } });
            return;
          }
          const payload = msg.scene;
          if (behavior === 'exportModel') {
            w.onmessage?.({ data: { kind: 'result', payload, commands: [{ method: 'studio.exportModel', args: [{}] }], selection: [], assets: [], hasAnimations: false } });
          } else if (behavior === 'setupSunLight') {
            w.onmessage?.({ data: { kind: 'result', payload, commands: [{ method: 'studio.setupSunLight', args: [{ withSky: true }] }], selection: [], assets: [], hasAnimations: false } });
          } else if (behavior === 'applyProceduralPBR') {
            w.onmessage?.({ data: { kind: 'result', payload, commands: [{ method: 'studio.applyProceduralPBR', args: [floater.name, { pattern: 'wood_grain' }] }], selection: [], assets: [], hasAnimations: false } });
          } else if (behavior === 'rejectCandidate') {
            const cloned = JSON.parse(JSON.stringify(payload));
            const fNode = cloned.scene.children.find((c) => c.uuid === floater.uuid);
            if (fNode) fNode.position = [0, 9.0, 0];
            w.onmessage?.({ data: { kind: 'result', payload: cloned, commands: [], selection: [], assets: [], hasAnimations: false } });
          }
        });
      },
    };
    return w;
  };
}
