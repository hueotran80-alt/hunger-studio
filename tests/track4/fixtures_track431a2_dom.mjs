/**
 * Track 4.3.1A2 shared DOM, browser storage, and Copilot setup fixtures.
 */
import http from 'node:http';
import { AICopilot as DefaultAICopilot } from '../../js/ai/ai-copilot.js';
import { installToolCalling as defaultInstallToolCalling } from '../../js/ai/agent-tool-bridge.js';
import { createDomlessCopilot } from './fixtures_track430_sse.mjs';

export async function withMockLoopback(handler, fn) {
  const state = { requests: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      req.rawBody = Buffer.concat(chunks).toString('utf8');
      Promise.resolve(handler(req, res, state)).catch((err) => {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const raw = String(url);
    if (raw.startsWith('/')) return origFetch(`${baseUrl}${raw}`, init);
    if (raw.startsWith(baseUrl)) return origFetch(raw, init);
    if (raw.startsWith('https://studio.example/')) {
      return origFetch(`${baseUrl}${raw.slice('https://studio.example'.length)}`, init);
    }
    throw new Error(`Blocked unexpected external fetch in test: ${raw}`);
  };
  try {
    return await fn({ baseUrl, requests: state.requests });
  } finally {
    globalThis.fetch = origFetch;
    await new Promise((resolve) => server.close(resolve));
  }
}

export function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => { map.clear(); },
    key: (i) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
    _dump: () => Object.fromEntries(map.entries()),
  };
}

export function makeSimpleEl(tag, id = '') {
  return {
    tagName: tag.toUpperCase(),
    id,
    value: '',
    checked: false,
    hidden: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    placeholder: '',
    style: { display: '' },
    dataset: {},
    options: [],
    children: [],
    classList: {
      _s: new Set(),
      add(...c) { c.forEach((x) => this._s.add(x)); },
      remove(...c) { c.forEach((x) => this._s.delete(x)); },
      contains(c) { return this._s.has(c); },
    },
    appendChild(child) {
      this.children.push(child);
      if (child.tagName === 'OPTION') this.options.push(child);
      if (child.tagName === 'OPTGROUP' && Array.isArray(child.options)) {
        this.options.push(...child.options);
      }
      return child;
    },
    querySelector(sel) {
      if (sel.startsWith('#')) {
        const want = sel.slice(1);
        for (const c of this.children) {
          if (c.id === want) return c;
          const found = c.querySelector?.(sel);
          if (found) return found;
        }
      }
      return null;
    },
    addEventListener(ev, fn) { this[`on${ev}`] = fn; },
  };
}

export function createSettingsPanelFixture() {
  const panel = makeSimpleEl('div', 'copilot-panel');
  const selProvider = makeSimpleEl('select', 'settings-provider');
  const selOpenAiModel = makeSimpleEl('select', 'settings-openai-model');
  const selGeminiModel = makeSimpleEl('select', 'settings-gemini-model');
  const selCustomModel = makeSimpleEl('select', 'settings-custom-model');
  const grpOpenAi = makeSimpleEl('div', 'group-openai-model');
  const grpGemini = makeSimpleEl('div', 'group-gemini-model');
  const grpCustom = makeSimpleEl('div', 'group-custom-model');
  const grpByok = makeSimpleEl('div', 'group-byok-key');
  const inpByok = makeSimpleEl('input', 'settings-byok-key');
  const byokStatus = makeSimpleEl('div', 'settings-byok-status');
  const btnClearByok = makeSimpleEl('button', 'btn-clear-byok');
  const chkFailover = makeSimpleEl('input', 'settings-allow-failover');
  const chkAutoRun = makeSimpleEl('input', 'settings-autorun');
  const chkVision = makeSimpleEl('input', 'settings-visual-critique');
  const chkHuman = makeSimpleEl('input', 'settings-human-mode');
  const selVoice = makeSimpleEl('select', 'settings-voice-lang');
  const selSpeed = makeSimpleEl('select', 'settings-construction-speed');
  for (const el of [
    selProvider, selOpenAiModel, selGeminiModel, selCustomModel,
    grpOpenAi, grpGemini, grpCustom, grpByok, inpByok, byokStatus, btnClearByok,
    chkFailover, chkAutoRun, chkVision, chkHuman, selVoice, selSpeed,
  ]) panel.appendChild(el);
  return {
    panel, selProvider, selOpenAiModel, selGeminiModel, selCustomModel,
    grpOpenAi, grpGemini, grpCustom, grpByok, inpByok, byokStatus, btnClearByok,
    chkFailover, chkAutoRun, chkVision, chkHuman,
  };
}

export async function withBrowserEnv({ local = {}, session = {}, search = '', origin = 'https://studio.example', cloudClient = null, apiBase = '', trustedOrigins = null }, fn) {
  const origLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const origSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const origWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origApiBase = Object.getOwnPropertyDescriptor(globalThis, '__WBS_API_BASE__');
  const origTrusted = Object.getOwnPropertyDescriptor(globalThis, '__WBS_TRUSTED_AI_ORIGINS__');
  const ls = makeMemoryStorage(local);
  const ss = makeMemoryStorage(session);
  const fakeDoc = {
    createElement: (tag) => makeSimpleEl(tag),
    addEventListener: () => {},
    removeEventListener: () => {},
    getElementById: () => null,
    querySelector: () => null,
  };
  const fakeWin = {
    location: { origin, search, href: `${origin}/${search}` },
    app: cloudClient ? { cloud: cloudClient } : {},
    cloudClient: cloudClient || null,
    dispatchEvent: () => {},
  };
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: ss, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: fakeWin, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true, writable: true });
  if (apiBase) {
    Object.defineProperty(globalThis, '__WBS_API_BASE__', { value: apiBase, configurable: true, writable: true });
  } else {
    delete globalThis.__WBS_API_BASE__;
  }
  if (trustedOrigins !== null) {
    Object.defineProperty(globalThis, '__WBS_TRUSTED_AI_ORIGINS__', { value: trustedOrigins, configurable: true, writable: true });
  } else {
    delete globalThis.__WBS_TRUSTED_AI_ORIGINS__;
  }
  try {
    return await fn({ localStorage: ls, sessionStorage: ss, window: fakeWin });
  } finally {
    const restore = (name, desc) => {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    };
    restore('localStorage', origLocal);
    restore('sessionStorage', origSession);
    restore('window', origWin);
    restore('document', origDoc);
    restore('__WBS_API_BASE__', origApiBase);
    restore('__WBS_TRUSTED_AI_ORIGINS__', origTrusted);
  }
}

export function makeFakeAgent() {
  return {
    scene: {
      tree: async () => ({ ok: true, data: { objects: [{ name: 'Cube', id: 'obj_1' }] } }),
      rename: async (id, name) => ({ ok: true, committedTxId: 'tx_1', data: { id, name } }),
    },
  };
}

export async function setupCopilot(mode, deps, opts = {}) {
  const CopilotClass = deps.AICopilot || DefaultAICopilot;
  const installFn = deps.installToolCalling || defaultInstallToolCalling;
  const copilot = createDomlessCopilot({ CopilotClass, ...opts });
  if (!copilot.badge) copilot.badge = makeSimpleEl('span', 'copilot-badge');
  if (!copilot._updateVisionQaToggleBtn) copilot._updateVisionQaToggleBtn = () => {};
  if (!copilot._updateHumanModeToggleBtn) copilot._updateHumanModeToggleBtn = () => {};
  let handle = null;
  if (mode === 'bridged') {
    handle = await installFn(copilot, {
      agent: opts.agent || makeFakeAgent(),
      definitions: opts.definitions || [
        { id: 'scene.tree', readOnly: true, description: 'List scene' },
        { id: 'scene.rename', readOnly: false, description: 'Rename object' },
      ],
      maxSteps: 4,
    });
  }
  return { copilot, cleanup: () => { try { handle?.uninstall(); } catch (_) {} } };
}

export async function runModes(probeId, modes, deps, fn) {
  const executed = [];
  for (const mode of modes) {
    if (mode === 'bridged' && deps.skipBridgedMode) {
      deps.onModeSkipped?.(probeId, mode);
      continue;
    }
    await fn(mode);
    executed.push(mode);
  }
  deps.recordModes?.(probeId, executed);
}
