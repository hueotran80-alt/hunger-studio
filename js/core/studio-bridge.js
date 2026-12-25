/**
 * Web Blender Studio - CLI & MCP Bridge Controller
 * File: js/core/studio-bridge.js
 * 
 * Connects the browser 3D studio directly to Python server.py via WebSocket (port 8082).
 * Enables the CLI (studio-cli.py) and MCP Server (studio_mcp.py) to:
 * - Execute Three.js / studio.* DSL code in real time
 * - Trigger AI Copilot 3D generation
 * - Query scene hierarchy, vertex/polygon counts, and active selection
 * - Capture high-res viewport screenshots
 * - Export models (OBJ, STL, JSON)
 */

import {
  createExecutionContext,
  clampTimeoutMs,
  MAX_TOOL_TIMEOUT_MS,
  RequestIdempotencyStore,
  computePayloadFingerprint,
} from './execution-lifecycle.js';
import { assertExportActive, exportFailure, validateExportOptions } from '../exporters/export-lifecycle.js';
import { runExportPipeline } from '../exporters/export-pipeline.js';
import { createMutationGuard } from './mutation-guard.js';
import { crc32 } from './crc32.js';
import { buildStudioGenerateDisabledPayload } from '../ai/execution-policy.js';

const MAX_SCENE_SNAPSHOT_OBJECTS = 5000;
const MAX_SCENE_WIRE_BYTES = 16 * 1024 * 1024;
const SCENE_SNAPSHOT_MAX_DEPTH = 10000;

function decodePngDimensions(dataUrl) {
  const raw = String(dataUrl || '');
  if (!raw) return null;
  if (raw.startsWith('data:') && !/^data:image\/png;base64,/i.test(raw)) return null;
  const b64 = raw.includes(',') ? raw.split(',', 2)[1] : raw;
  if (!b64) return null;
  let bytes;
  try {
    if (typeof Buffer !== 'undefined') {
      bytes = Buffer.from(b64, 'base64');
    } else if (typeof atob === 'function') {
      const bin = atob(b64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    } else {
      return null;
    }
  } catch {
    return null;
  }
  if (!bytes || bytes.length < 33) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i += 1) if (bytes[i] !== sig[i]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ihdrLen = view.getUint32(8, false);
  if (ihdrLen !== 13 || bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    return null;
  }
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) return null;
  let offset = 8;
  let idatBytes = 0;
  let sawIend = false;
  while (offset + 12 <= bytes.length) {
    const chunkLen = view.getUint32(offset, false);
    if (offset + 12 + chunkLen > bytes.length) return null;
    const end = offset + 8 + chunkLen;
    if (crc32(bytes.subarray(offset + 4, end)) !== view.getUint32(end, false)) return null;
    const t0 = bytes[offset + 4], t1 = bytes[offset + 5], t2 = bytes[offset + 6], t3 = bytes[offset + 7];
    if (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) idatBytes += chunkLen;
    offset += 12 + chunkLen;
    if (t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44) { sawIend = chunkLen === 0 && offset === bytes.length; break; }
  }
  if (!sawIend || idatBytes <= 0) return null;
  return { width, height };
}

function buildBridgeInvokeCtx(req, execCtx, mutationGuard, timeoutMs) {
  return {
    enforcePolicy: true,
    caller: 'bridge',
    confirmed: Boolean(req.confirm),
    timeoutMs,
    deadlineAtMs: execCtx.deadlineAtMs,
    signal: execCtx.signal,
    requestId: execCtx.requestId,
    guard: mutationGuard.guard,
    sessionToken: execCtx.sessionToken,
    ownerToken: mutationGuard.ownerToken,
    markDispatched: execCtx.markDispatched,
  };
}

function roundVec3(arr) {
  if (!Array.isArray(arr) || arr.length < 3) return [0, 0, 0];
  return [
    Number(Number(arr[0] || 0).toFixed(3)),
    Number(Number(arr[1] || 0).toFixed(3)),
    Number(Number(arr[2] || 0).toFixed(3)),
  ];
}

function flattenDetailedTree(roots) {
  const objects = [];
  const stack = [];
  const list = Array.isArray(roots) ? roots : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    stack.push({ node: list[i], parentLegacyId: null });
  }
  while (stack.length > 0) {
    const { node, parentLegacyId } = stack.pop();
    if (!node || typeof node !== 'object') continue;
    const legacyId = node.legacyId || node.uuid || node.agentId;
    objects.push({
      id: legacyId,
      agentId: node.agentId || null,
      uuid: node.uuid || null,
      parentId: parentLegacyId,
      name: node.name || 'Unnamed',
      type: node.type || 'Object3D',
      visible: node.visible !== false,
      position: roundVec3(node.transform?.pos),
      rotation: roundVec3(node.transform?.rot),
      scale: roundVec3(node.transform?.scale),
      geometry: node.geometry || { vertices: 0, faces: 0, type: node.type || 'Object3D', instances: 1 },
      material: node.legacyMaterial ?? null,
      selected: Boolean(node.selected),
    });
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node.children[i], parentLegacyId: legacyId });
      }
    }
  }
  return objects;
}

function findNodeInTree(roots, query) {
  const flat = [];
  const stack = [];
  const list = Array.isArray(roots) ? roots : [];
  for (let i = list.length - 1; i >= 0; i -= 1) stack.push(list[i]);
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    flat.push(node);
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]);
    }
  }
  return flat.find((n) => n.legacyId === query)
    || flat.find((n) => n.agentId === query)
    || flat.find((n) => n.uuid === query)
    || flat.find((n) => n.name === query)
    || null;
}

function exceedsWireBudget(payload) {
  // JSON length counts UTF-16 code units. Only encode near the byte limit.
  return payload.length > MAX_SCENE_WIRE_BYTES ||
    (payload.length * 3 > MAX_SCENE_WIRE_BYTES && new TextEncoder().encode(payload).length > MAX_SCENE_WIRE_BYTES);
}

export function serializeBridgeWireResponse(reqId, response, action = '', method = '') {
  // Typed diagnostic DTOs must cross intact, including repeated references.
  if (action === 'agent' && response?.ok && ['diag.intel', 'diag.spatial', 'diag.framing'].includes(method)) {
    const payload = JSON.stringify({ id: reqId, ...response });
    if (!exceedsWireBudget(payload)) return payload;
    return JSON.stringify({ id: reqId, ok: false, error: {
      code: 'E_TOO_LARGE', message: 'Diagnostic response exceeds wire limit. Reduce the analysis scope.'
    } });
  }
  if (action === 'agent' && method === 'caps' && response?.ok && Array.isArray(response.data?.tools)) {
    const tools = response.data.tools;
    // Only lift the array cap for the capability inventory, never for tool payloads.
    if (tools.length <= 65536) {
      const payload = safeJsonSerialize({ id: reqId, ...response }, 6, tools);
      if (!exceedsWireBudget(payload)) return payload;
    }
    return safeJsonSerialize({ id: reqId, ok: false,
      error: { code: 'E_TOO_LARGE', message: 'Capability inventory exceeds the bridge response limit.' } });
  }
  if (action === 'get_scene' && response?.success === true && response?.scene && Array.isArray(response.scene.objects)) {
    const objs = response.scene.objects;
    if (objs.length > MAX_SCENE_SNAPSHOT_OBJECTS) {
      return safeJsonSerialize({
        id: reqId,
        success: false,
        ok: false,
        code: 'E_TOO_LARGE',
        error: `Scene snapshot exceeds maximum ${MAX_SCENE_SNAPSHOT_OBJECTS} objects (${objs.length}).`,
      });
    }
    const cleanObjects = objs.map((o) => ({
      id: typeof o?.id === 'string' ? o.id : String(o?.id ?? ''),
      agentId: typeof o?.agentId === 'string' ? o.agentId : null,
      uuid: typeof o?.uuid === 'string' ? o.uuid : null,
      parentId: typeof o?.parentId === 'string' ? o.parentId : null,
      name: typeof o?.name === 'string' ? o.name : 'Unnamed',
      type: typeof o?.type === 'string' ? o.type : 'Object3D',
      visible: o?.visible !== false,
      position: roundVec3(o?.position),
      rotation: roundVec3(o?.rotation),
      scale: roundVec3(o?.scale),
      geometry: o?.geometry && typeof o.geometry === 'object' ? {
        vertices: Number.isFinite(Number(o.geometry.vertices)) ? Number(o.geometry.vertices) : 0,
        faces: Number.isFinite(Number(o.geometry.faces)) ? Number(o.geometry.faces) : 0,
        type: typeof o.geometry.type === 'string' ? o.geometry.type : 'Object3D',
        instances: Number.isFinite(Number(o.geometry.instances)) ? Number(o.geometry.instances) : 1,
      } : { vertices: 0, faces: 0, type: 'Object3D', instances: 1 },
      material: o?.material && typeof o.material === 'object' ? {
        color: typeof o.material.color === 'string' ? o.material.color : null,
        roughness: Number.isFinite(Number(o.material.roughness)) ? Number(o.material.roughness) : undefined,
        metalness: Number.isFinite(Number(o.material.metalness)) ? Number(o.material.metalness) : undefined,
        wireframe: Boolean(o.material.wireframe),
      } : null,
      selected: Boolean(o?.selected),
    }));
    const payload = JSON.stringify({
      id: reqId,
      success: true,
      scene: {
        totalObjects: cleanObjects.length,
        activeObject: typeof response.scene.activeObject === 'string' ? response.scene.activeObject : null,
        objects: cleanObjects,
      },
    });
    if (exceedsWireBudget(payload)) {
      return safeJsonSerialize({
        id: reqId,
        success: false,
        ok: false,
        code: 'E_TOO_LARGE',
        error: `Scene snapshot wire payload exceeds ${MAX_SCENE_WIRE_BYTES} bytes.`,
      });
    }
    return payload;
  }
  return safeJsonSerialize({ id: reqId, ...response });
}

export function safeJsonSerialize(value, maxDepth = 6, capabilityList = null) {
  const seen = new WeakSet();
  const sanitize = (val, depth) => {
    if (val === null || val === undefined) return val;
    const t = typeof val;
    if (t === 'number') return Number.isFinite(val) ? val : null;
    if (t === 'boolean' || t === 'string') return val;
    if (t === 'bigint') return val.toString();
    if (t === 'function') return `[Function ${val.name || 'anonymous'}]`;
    if (t !== 'object') return String(val);

    if (seen.has(val)) return '[Circular]';
    if (depth >= maxDepth) {
      if (val.isObject3D) return { type: val.type || 'Object3D', name: val.name || '', uuid: val.uuid };
      return Array.isArray(val) ? `[Array(${val.length})]` : `[Object ${val.constructor?.name || ''}]`;
    }

    seen.add(val);
    if (val.isObject3D) {
      const out = {
        type: val.type || 'Object3D',
        name: val.name || '',
        uuid: val.uuid,
        position: val.position ? [val.position.x, val.position.y, val.position.z] : undefined,
        rotation: val.rotation ? [val.rotation.x, val.rotation.y, val.rotation.z] : undefined,
        scale: val.scale ? [val.scale.x, val.scale.y, val.scale.z] : undefined,
      };
      if (val.isMesh && val.geometry?.attributes?.position) {
        out.vertices = val.geometry.attributes.position.count;
      }
      if (Array.isArray(val.children) && val.children.length) {
        out.childrenCount = val.children.length;
      }
      return out;
    }
    if (ArrayBuffer.isView(val)) {
      return `[${val.constructor?.name || 'TypedArray'}(${val.length})]`;
    }
    if (Array.isArray(val)) {
      const cap = val === capabilityList ? val.length : Math.min(val.length, 200);
      const arr = [];
      for (let i = 0; i < cap; i += 1) arr.push(sanitize(val[i], depth + 1));
      if (val.length > cap) arr.push(`…(+${val.length - cap} more)`);
      return arr;
    }
    if (val instanceof Map) {
      return sanitize(Object.fromEntries(val.entries()), depth + 1);
    }
    if (val instanceof Set) {
      return sanitize(Array.from(val.values()), depth + 1);
    }
    const obj = {};
    const keys = Object.keys(val);
    const cap = Math.min(keys.length, 150);
    for (let i = 0; i < cap; i += 1) {
      const k = keys[i];
      obj[k] = sanitize(val[k], depth + 1);
    }
    return obj;
  };
  return JSON.stringify(sanitize(value, 0));
}

export class StudioBridge {
  constructor(options = {}) {
    this._explicitPort = Boolean(options.port);
    this.port = options.port || 8082;
    this._portResolved = this._explicitPort;
    this.wsPath = null;
    this.sessionId = 'default';
    this.bridgeToken = '';
    this.ws = null;
    this.isConnected = false;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.statusEl = null;
    this._popoverEl = null;

    this._initUI();
    if (options.autoConnect !== false) {
      this.connect();
    }
  }

  _initUI() {
    // Add bridge indicator to header
    const tryMountBadge = () => {
      const header = document.querySelector('.header-left') || document.querySelector('.blender-header');
      if (header && !document.getElementById('mcp-bridge-badge')) {
        this.statusEl = document.createElement('div');
        this.statusEl.id = 'mcp-bridge-badge';
        this.statusEl.className = 'bridge-badge disconnected';
        this.statusEl.innerHTML = `<span class="badge-dot"></span><span class="badge-text">CLI/MCP: Offline</span>`;
        this.statusEl.title = 'Click to view Hunger CLI & MCP connection details';
        this.statusEl.addEventListener('click', (e) => {
          e.stopPropagation();
          this._toggleConnectionPopover();
        });
        header.appendChild(this.statusEl);

        const style = document.createElement('style');
        style.textContent = `
          .bridge-badge {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 2px 8px;
            border-radius: 12px;
            font-size: 11px;
            font-weight: 500;
            margin-left: 6px;
            background: var(--surface-2, #2a2a2a);
            border: 1px solid var(--border-base, #3d3d3d);
            color: var(--text-secondary, #888);
            cursor: pointer;
            user-select: none;
            white-space: nowrap;
            transition: all 0.25s ease;
          }
          .bridge-badge .badge-dot {
            width: 7px;
            height: 7px;
            border-radius: 50%;
            background: var(--semantic-danger, #e74c3c);
          }
          .bridge-badge.connected {
            background: var(--semantic-ok-bg, rgba(46, 204, 113, 0.12));
            border-color: var(--semantic-ok-border, rgba(46, 204, 113, 0.4));
            color: var(--semantic-ok, #2ecc71);
          }
          .bridge-badge.connected .badge-dot {
            background: var(--semantic-ok, #2ecc71);
          }
          .bridge-popover {
            position: fixed;
            top: 40px;
            left: 16px;
            z-index: var(--z-popover, 1000);
            width: min(440px, calc(100vw - 24px));
            background: var(--surface-1, #1e2024);
            border: 1px solid var(--border-strong, #3c4048);
            border-radius: 8px;
            box-shadow: var(--shadow-popover, 0 12px 32px rgba(0, 0, 0, 0.55));
            padding: 12px 14px;
            color: var(--text-primary, #e4e7ec);
            font-family: var(--b-font-main, system-ui, -apple-system, sans-serif);
            font-size: 12px;
          }
          .bridge-popover h4 { margin: 0 0 8px; font-size: 13px; color: var(--text-primary, #fff); display: flex; justify-content: space-between; align-items: center; }
          .bridge-popover pre {
            margin: 4px 0 8px;
            padding: 8px;
            background: var(--surface-input, #121417);
            border: 1px solid var(--border-base, #2f333a);
            border-radius: 6px;
            overflow-x: auto;
            font-size: 11px;
            color: var(--text-primary, #9cdcfe);
            user-select: all;
          }
          .bridge-popover .bp-row { display: flex; gap: 6px; margin-bottom: 8px; flex-wrap: wrap; }
          .bridge-popover button {
            background: var(--surface-2, #2d323b);
            color: var(--text-primary, #f2f4f8);
            border: 1px solid var(--border-strong, #454c59);
            border-radius: 5px;
            padding: 4px 9px;
            font-size: 11px;
            cursor: pointer;
          }
          .bridge-popover button:hover { background: var(--surface-3, #3b4250); }
        `;
        document.head.appendChild(style);
      }
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', tryMountBadge);
    } else {
      tryMountBadge();
    }
  }

  _toggleConnectionPopover() {
    if (this._popoverEl) {
      this._popoverEl.remove();
      this._popoverEl = null;
      return;
    }
    const origin = window.location.origin;
    const sid = this.sessionId || 'default';
    const tok = this.bridgeToken || this._studioToken();
    const cliCmd = tok
      ? `python studio-cli.py --server ${origin} --session ${sid} --token ${tok} scene`
      : `python studio-cli.py --server ${origin} scene`;
    const mcpCfg = JSON.stringify({
      mcpServers: {
        hunger: {
          url: `${origin}/mcp?session=${encodeURIComponent(sid)}`,
          headers: tok ? { Authorization: `Bearer ${tok}` } : {},
        },
      },
    }, null, 2);

    const el = document.createElement('div');
    el.className = 'bridge-popover';
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    el.innerHTML = `
      <h4>
        <span>Hunger CLI &amp; MCP Bridge (${this.isConnected ? 'Online' : 'Offline'})</span>
        <button type="button" data-bp-close>✕</button>
      </h4>
      <div style="color:#a0a8b8;margin-bottom:8px;">
        Session: <code style="color:#fff">${esc(sid)}</code> · Endpoint: <code style="color:#fff">${esc(origin)}/mcp</code>
      </div>
      <div style="font-weight:600;margin-bottom:2px;">CLI Command</div>
      <pre>${esc(cliCmd)}</pre>
      <div class="bp-row">
        <button type="button" data-bp-copy="cli">Copy CLI</button>
        <button type="button" data-bp-copy="mcp">Copy Remote MCP JSON</button>
      </div>
      <div style="font-weight:600;margin-bottom:2px;">Remote MCP Config (Claude / Cursor / Antigravity)</div>
      <pre>${esc(mcpCfg)}</pre>
    `;
    el.querySelector('[data-bp-close]')?.addEventListener('click', () => this._toggleConnectionPopover());
    el.querySelector('[data-bp-copy="cli"]')?.addEventListener('click', async (ev) => {
      try { await navigator.clipboard.writeText(cliCmd); ev.target.textContent = 'Copied CLI ✓'; } catch {}
    });
    el.querySelector('[data-bp-copy="mcp"]')?.addEventListener('click', async (ev) => {
      try { await navigator.clipboard.writeText(mcpCfg); ev.target.textContent = 'Copied MCP ✓'; } catch {}
    });
    document.body.appendChild(el);
    this._popoverEl = el;
    const onDocClick = (ev) => {
      if (this._popoverEl && !this._popoverEl.contains(ev.target) && ev.target !== this.statusEl && !this.statusEl?.contains(ev.target)) {
        this._popoverEl.remove();
        this._popoverEl = null;
        document.removeEventListener('click', onDocClick);
      }
    };
    setTimeout(() => document.addEventListener('click', onDocClick), 0);
  }

  _updateBadge(connected) {
    this.isConnected = connected;
    if (this.statusEl) {
      this.statusEl.className = `bridge-badge ${connected ? 'connected' : 'disconnected'}`;
      const textEl = this.statusEl.querySelector('.badge-text');
      if (textEl) {
        textEl.textContent = connected ? 'CLI/MCP: Online' : 'CLI/MCP: Offline';
      }
    }
  }

  _ensureEdgeCredentials() {
    try {
      const qs = new URLSearchParams(window.location.search);
      const qSession = (qs.get('session') || qs.get('bridge') || '').trim();
      const qToken = this._studioToken();
      if (qToken) {
        this.bridgeToken = qToken;
        this.sessionId = /^[A-Za-z0-9_-]{4,64}$/.test(qSession) ? qSession : (sessionStorage.getItem('hunger_bridge_session') || 'default');
        sessionStorage.setItem('hunger_bridge_session', this.sessionId);
        return;
      }
      let sid = sessionStorage.getItem('hunger_bridge_session') || '';
      let tok = sessionStorage.getItem('hunger_bridge_token') || '';
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(sid)) {
        const b = new Uint8Array(6);
        crypto.getRandomValues(b);
        sid = 'hg_' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
        sessionStorage.setItem('hunger_bridge_session', sid);
      }
      if (!tok || tok.length < 16) {
        const b = new Uint8Array(24);
        crypto.getRandomValues(b);
        tok = 'hgt_' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
        sessionStorage.setItem('hunger_bridge_token', tok);
      }
      this.sessionId = sid;
      this.bridgeToken = tok;
    } catch {
      this.sessionId = 'default';
      this.bridgeToken = this._studioToken();
    }
  }

  async connect() {
    if (!this._portResolved && typeof fetch === 'function') {
      try {
        const token = this._studioToken();
        const res = await fetch('/api/status', {
          headers: token ? { 'X-Studio-Token': token } : {},
        });
        if (res.ok) {
          const st = await res.json();
          if (typeof st?.wsPath === 'string' && st.wsPath.startsWith('/')) {
            this.wsPath = st.wsPath;
          } else if (Number.isInteger(st?.wsPort) && st.wsPort > 0) {
            this.port = st.wsPort;
          }
        }
      } catch (_) {
        // Static hosting without backend falls back cleanly
      } finally {
        this._portResolved = true;
      }
    }

    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
    }

    let wsUrl;
    if (this.wsPath) {
      this._ensureEdgeCredentials();
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const qs = new URLSearchParams({ session: this.sessionId });
      if (this.bridgeToken) qs.set('token', this.bridgeToken);
      wsUrl = `${proto}//${window.location.host}${this.wsPath}?${qs.toString()}`;
    } else {
      const host = (window.location.hostname === 'localhost' || !window.location.hostname) ? '127.0.0.1' : window.location.hostname;
      const token = this._studioToken();
      wsUrl = `ws://${host}:${this.port}${token ? `?token=${encodeURIComponent(token)}` : ''}`;
    }

    try {
      this.ws = new WebSocket(wsUrl);

      this.ws.onopen = () => {
        console.log(`[StudioBridge] Connected to CLI/MCP WebSocket (${this.wsPath ? `session=${this.sessionId}` : wsUrl})`);
        this._updateBadge(true);
        // Identify browser client
        this.ws.send(JSON.stringify({ type: 'client_register', role: 'browser', client: 'hunger-studio', session: this.sessionId }));
        if (this.wsPath) {
          this.pingTimer = setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
              try { this.ws.send(JSON.stringify({ type: 'ping' })); } catch (_) {}
            }
          }, 25000);
        }
      };

      this.ws.onmessage = (event) => this.handleSocketMessage(this.ws, event.data);

      this.ws.onclose = () => {
        if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
        this.cancelAllRequests('disconnected');
        this._updateBadge(false);
        this._scheduleReconnect();
      };

      if (!this._unloadHooked && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        this._unloadHooked = true;
        const abortAll = () => this.cancelAllRequests('unload');
        window.addEventListener('pagehide', abortAll);
        window.addEventListener('beforeunload', abortAll);
      }

      this.ws.onerror = () => {
        this._updateBadge(false);
      };
    } catch (e) {
      this._updateBadge(false);
      this._scheduleReconnect();
    }
  }

  _studioToken() {
    try {
      const fromQuery = new URLSearchParams(window.location.search).get('token');
      if (fromQuery) {
        try { sessionStorage.setItem('studio_token', fromQuery); } catch (_) {}
        return fromQuery;
      }
      const stored = sessionStorage.getItem('studio_token');
      if (stored) return stored;
      const match = document.cookie.match(/(?:^|;\s*)studio_token=([^;]+)/);
      return match ? decodeURIComponent(match[1]) : '';
    } catch (_) {
      return '';
    }
  }

  _scheduleReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.connect();
    }, 2500);
  }

  _ensureLifecycleState() {
    if (!(this._activeRequests instanceof Map)) this._activeRequests = new Map();
    const sm = window.commandRegistry?.sceneManager || window.sceneManager;
    if (!this._sessionToken || this._sessionId !== this.sessionId) {
      this._releaseSession();
      this._sessionToken = Symbol('bridge session');
      this._sessionId = this.sessionId;
      this._idempotency = null;
    }
    if (!this._idempotency || this._scene !== sm || this._sceneEpoch !== sm?._sceneEpoch) {
      this._scene = sm;
      this._sceneEpoch = sm?._sceneEpoch;
      this._idempotency = new RequestIdempotencyStore();
    }
    return { active: this._activeRequests, idempotency: this._idempotency };
  }

  cancelRequest(requestId, reason = 'cancelled') {
    const { active } = this._ensureLifecycleState();
    const key = String(requestId || '').trim();
    if (!key) return false;
    const entry = active.get(key);
    if (!entry) return false;
    entry.ctx.cancel(reason);
    return true;
  }

  cancelAllRequests(reason = 'disconnected') {
    this._releaseSession(reason);
    this._sessionToken = null;
  }

  _releaseSession(reason = 'disconnected') {
    if (!this._sessionToken) return;
    for (const entry of this._activeRequests.values()) entry.ctx.cancel(reason);
    const tx = window.commandRegistry?.txManager;
    tx?._discardStale?.();
    const root = tx?.stack?.[0];
    if (root?.sessionToken === this._sessionToken) {
      while (tx.open) tx.rollback(tx.current.txId);
    }
  }

  async _runWithLifecycle(req, { defaultTimeoutMs = 20000, label = 'bridge', onTimeout = null, run }) {
    const { active, idempotency } = this._ensureLifecycleState();
    const reqId = req?.requestId ? String(req.requestId).trim() : '';
    const activeKey = reqId || `${label}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const timeoutMs = clampTimeoutMs(req?.remainingMs ?? req?.timeoutMs ?? req?.timeout, {
      defaultMs: defaultTimeoutMs,
      minMs: 1,
      maxMs: MAX_TOOL_TIMEOUT_MS,
    });
    const txMgr = window.commandRegistry?.txManager || window.txManager || window.app?._agentTx || window.agent?._tx || null;
    const execCtx = createExecutionContext({
      requestId: reqId || activeKey,
      timeoutMs,
      caller: 'bridge',
      confirmed: Boolean(req?.confirm),
    });
    const mutationGuard = createMutationGuard({
      txManager: txMgr,
      signal: execCtx.signal,
      requestId: execCtx.requestId,
      label,
    });
    execCtx.sessionToken = this._sessionToken;
    const invalidate = () => execCtx.cancel('scene replaced');
    const sm = this._scene;
    if (sm?.off) sm.on?.('sceneInvalidated', invalidate);
    execCtx.guard = mutationGuard.guard;
    execCtx.ownerToken = mutationGuard.ownerToken;
    active.set(activeKey, { ctx: execCtx, method: label });
    let fp;
    try {
      // Reserve the request ID before asynchronous hashing, including cancellation.
      const invokePromise = Promise.resolve().then(async () => {
        if (execCtx.signal.aborted) return;
        if (reqId) {
          try { fp = await computePayloadFingerprint(req); }
          catch { return { ok: false, success: false, error: { code: 'E_INVALID_ARG', message: 'Cannot fingerprint request payload.' } }; }
          if (execCtx.signal.aborted) return;
          const cached = idempotency.lookup(reqId, fp);
          if (cached.status !== 'miss') {
            fp = null;
            return cached.response ?? { ok: false, success: false, error: cached.error };
          }
        }
        if (!execCtx.signal.aborted) return run(execCtx, mutationGuard, timeoutMs);
      });
      const abortPromise = new Promise((resolve) => {
        const onAbort = () => {
          mutationGuard?.revoke(execCtx.signal.reason || 'aborted');
          const isTimeout = execCtx.signal.reason?.code === 'E_TIMEOUT';
          const outcomeUnknown = Boolean(execCtx.hasDispatched?.());
          const fallback = typeof onTimeout === 'function'
            ? onTimeout(isTimeout ? 'E_TIMEOUT' : 'E_CANCELLED', execCtx.signal.reason, outcomeUnknown)
            : {
                ok: false,
                success: false,
                error: {
                  code: isTimeout ? 'E_TIMEOUT' : 'E_CANCELLED',
                  message: execCtx.signal.reason?.message || (isTimeout ? 'Bridge browser call timed out.' : 'Bridge browser call cancelled.'),
                  hint: '',
                  ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
                },
              };
          if (outcomeUnknown && fallback?.error && typeof fallback.error === 'object') {
            fallback.error.outcomeUnknown = true;
          }
          resolve(fallback);
        };
        if (execCtx.signal.aborted) onAbort();
        else execCtx.signal.addEventListener('abort', onAbort, { once: true });
      });
      const res = await Promise.race([invokePromise, abortPromise]);
      if (reqId && fp && res && typeof res === 'object') {
        idempotency.record(reqId, fp, res);
      }
      return res;
    } finally {
      sm?.off?.('sceneInvalidated', invalidate);
      mutationGuard?.dispose();
      active.delete(activeKey);
      execCtx?.dispose();
    }
  }

  /**
   * Production WebSocket message handler: parses incoming bridge request, executes via handleRequest(),
   * and sends wire-serialized response using serializeBridgeWireResponse().
   */
  async handleSocketMessage(ws, rawData) {
    let reqId = null;
    let action = '';
    try {
      const req = JSON.parse(rawData);
      if (req?.type === 'pong' || req?.type === 'registered') return;
      reqId = req?.id ?? null;
      action = typeof req?.action === 'string' ? req.action : '';
      const response = await this.handleRequest(req);
      if (ws && ws.readyState === 1) {
        ws.send(serializeBridgeWireResponse(reqId, response, action, req.method));
      }
    } catch (err) {
      console.error('[StudioBridge] Error processing message:', err);
      if (reqId !== null && ws && ws.readyState === 1) {
        try {
          ws.send(safeJsonSerialize({ id: reqId, success: false, ok: false, error: err?.message || 'Bridge serialization error' }));
        } catch (_) {}
      }
    }
  }

  /**
   * Handles commands from Python server/CLI/MCP
   */
  async handleRequest(req) {
    const { action } = req;
    const { active } = this._ensureLifecycleState();

    if (action === 'cancel') {
      const okCancel = this.cancelRequest(req.requestId || req.id, req.reason || 'cancelled');
      return { ok: true, success: true, cancelled: okCancel };
    }

    const reqId = req?.requestId ? String(req.requestId).trim() : '';
    if (reqId.length > 128) {
      return { ok: false, success: false, error: { code: 'E_INVALID_ARG', message: 'requestId exceeds 128 characters.' } };
    }
    if (reqId && active.has(reqId)) {
      return {
        ok: false,
        success: false,
        error: { code: 'E_DUPLICATE_REQUEST', message: `Duplicate active requestId "${reqId}".`, hint: '' },
      };
    }
    switch (action) {
      case 'agent': {
        let toolId = null;
        const fail = (code, message, hint = '') =>
          ({ ok: false, error: { code, message, hint, toolId } });
        if (typeof req.method !== 'string' || req.method.length > 256 ||
            (req.args !== undefined && !Array.isArray(req.args))) {
          return fail('E_INVALID_ARG', 'Provide a public method path and an args array.');
        }
        const method = req.method.replace(/^agent\./, '');
        const parts = method.split('.');
        const forbidden = new Set(['prototype', 'constructor', 'token', 'private', 'caller', 'callee', 'arguments']);
        if (parts.some(part => !/^[A-Za-z][A-Za-z0-9_]*$/.test(part) || forbidden.has(part.toLowerCase()))) {
          return fail('E_PERMISSION', 'Only public agent method paths are callable.');
        }
        toolId = method;
        const registry = window.commandRegistry;
        const registryReady = Boolean(
          registry && typeof registry.invokeTool === 'function'
          && (registry.getTool(method) || registry.listTools({ source: 'agent' }).length > 0),
        );
        if (!registryReady) {
          return fail('E_DISABLED', 'Agent CommandRegistry is not initialized.', 'Open a studio with CommandRegistry initialized.');
        }
        return this._runWithLifecycle(req, {
          defaultTimeoutMs: 20000,
          label: method,
          onTimeout: (code, reason) => fail(code, reason?.message || 'Agent browser call timed out.'),
          run: async (execCtx, mutationGuard, timeoutMs) => {
            try {
              const callArgs = Array.isArray(req.args) ? [...req.args] : [];
              if (method === 'exec' && callArgs.length >= 1) {
                const execOpts = (callArgs[1] && typeof callArgs[1] === 'object') ? { ...callArgs[1] } : {};
                const reqExecTimeout = Number.isFinite(Number(execOpts.timeout)) ? Number(execOpts.timeout) : timeoutMs;
                execOpts.timeout = Math.max(1, Math.min(timeoutMs, reqExecTimeout));
                callArgs[1] = execOpts;
              }
              const result = await registry.invokeTool(method, callArgs, {
                enforcePolicy: true,
                caller: 'bridge',
                confirmed: Boolean(req.confirm),
                timeoutMs,
                deadlineAtMs: execCtx.deadlineAtMs,
                signal: execCtx.signal,
                requestId: execCtx.requestId,
                guard: mutationGuard.guard,
                sessionToken: execCtx.sessionToken,
                ownerToken: mutationGuard.ownerToken,
                markDispatched: execCtx.markDispatched,
              });
              const response = result && typeof result === 'object' && typeof result.ok === 'boolean'
                ? result : { ok: true, data: result === undefined ? null : result };
              JSON.stringify(response);
              return response;
            } catch (err) {
              if ((method === 'export.glb' || method === 'export.model') && ['E_TIMEOUT', 'E_CANCELLED', 'E_BUSY', 'E_TOO_LARGE', 'E_UNSUPPORTED', 'E_NOT_FOUND', 'E_EXPORT'].includes(err?.code)) {
                const failure = exportFailure(err);
                return fail(failure.code, failure.message);
              }
              const codes = new Set(['E_PERMISSION', 'E_NOT_FOUND', 'E_INVALID_ARG', 'E_DISABLED', 'E_TIMEOUT',
                'E_CORS', 'E_TOO_LARGE', 'E_UNSUPPORTED', 'E_NEEDS_CONFIRM', 'E_CONFIRM_REQUIRED', 'E_TX_CONFLICT',
                'E_CONFLICT', 'E_CLOUD', 'E_BUSY', 'E_EXPORT', 'E_CANCELLED', 'E_IDEMPOTENCY_CONFLICT']);
              if (typeof err?.toolId === 'string') toolId = err.toolId;
              const out = fail(codes.has(err?.code) ? err.code : 'E_INVALID_ARG',
                err?.message || 'Agent method failed.', typeof err?.hint === 'string' ? err.hint : '');
              if (err?.outcomeUnknown === true && out?.error) out.error.outcomeUnknown = true;
              return out;
            }
          },
        });
      }

      // 1. EXECUTE DSL SCRIPT (routed through CommandRegistry + isolated agent-exec-worker)
      case 'execute': {
        if (req.privileged === true) {
          return {
            success: false,
            ok: false,
            isolated: true,
            code: 'E_PERMISSION',
            error: { code: 'E_PERMISSION', message: 'Remote privileged execution is disabled.' },
          };
        }
        const code = req.code;
        if (!code) return { success: false, ok: false, error: 'No code provided' };
        const registry = window.commandRegistry;
        if (!registry || typeof registry.invokeTool !== 'function' || !registry.getTool('exec')) {
          return {
            success: false,
            ok: false,
            isolated: true,
            code: 'E_UNAVAILABLE',
            error: 'Isolated agent.exec CommandRegistry tool is not ready yet; refusing unguarded fallback.',
          };
        }
        return this._runWithLifecycle(req, {
          defaultTimeoutMs: 30000,
          label: 'execute',
          onTimeout: (errCode, reason) => ({
            success: false,
            ok: false,
            isolated: true,
            code: errCode,
            error: reason?.message || 'Isolated script execution timed out.',
          }),
          run: async (execCtx, mutationGuard, timeoutMs) => {
            try {
              const res = await registry.invokeTool('exec', [code, {
                timeout: Math.max(1, Math.min(120000, timeoutMs)),
                confirm: Boolean(req.confirm),
              }], {
                enforcePolicy: true,
                caller: 'bridge',
                confirmed: Boolean(req.confirm),
                timeoutMs,
                deadlineAtMs: execCtx.deadlineAtMs,
                signal: execCtx.signal,
                requestId: execCtx.requestId,
                guard: mutationGuard.guard,
                sessionToken: execCtx.sessionToken,
                ownerToken: mutationGuard.ownerToken,
                markDispatched: execCtx.markDispatched,
              });
              if (res && res.ok === false) {
                return {
                  success: false,
                  ok: false,
                  isolated: true,
                  code: res.error?.code || 'E_EXEC_FAILED',
                  error: res.error?.message || String(res.error || 'Isolated script execution failed'),
                  result: res,
                };
              }
              window.engine?.markShadowDirty?.();
              window.engine?.requestRender?.();
              return {
                success: true,
                ok: true,
                isolated: true,
                message: 'Script executed in isolated agent.exec Worker',
                result: res?.data !== undefined ? res.data : (res !== undefined ? res : null),
              };
            } catch (err) {
              return {
                success: false,
                ok: false,
                isolated: true,
                code: err?.code || 'E_EXEC_FAILED',
                error: err?.message || String(err),
              };
            }
          },
        });
      }

      // 2. TRIGGER AI 3D GENERATION (temporarily disabled until Track 4.11)
      case 'generate': {
        return buildStudioGenerateDisabledPayload();
      }

      // 3. GET SCENE OBJECTS & HIERARCHY (strictly through CommandRegistry, O(1) invokes)
      case 'get_scene': {
        const registry = window.commandRegistry;
        if (!registry || typeof registry.invokeTool !== 'function'
            || !registry.getTool('scene.tree') || !registry.getTool('observe.state')) {
          return {
            success: false,
            ok: false,
            code: 'E_DISABLED',
            error: {
              code: 'E_DISABLED',
              message: 'CommandRegistry scene.tree/observe.state is unavailable; refusing unguarded scene bypass.',
              hint: '',
            },
          };
        }
        return this._runWithLifecycle(req, {
          defaultTimeoutMs: 20000,
          label: 'get_scene',
          onTimeout: (code, reason) => ({
            success: false,
            ok: false,
            code,
            error: { code, message: reason?.message || 'Scene snapshot timed out.' },
          }),
          run: async (execCtx, mutationGuard, timeoutMs) => {
            try {
              const callCtx = buildBridgeInvokeCtx(req, execCtx, mutationGuard, timeoutMs);
              const treeRes = await registry.invokeTool('scene.tree', [{ depth: SCENE_SNAPSHOT_MAX_DEPTH, includeDetails: true }], callCtx);
              if (treeRes && treeRes.ok === false) {
                const code = treeRes.error?.code || 'E_INVALID_ARG';
                return { success: false, ok: false, code, error: treeRes.error?.message || 'Failed to read scene tree.' };
              }
              const stateRes = await registry.invokeTool('observe.state', [], callCtx);
              if (stateRes && stateRes.ok === false) {
                const code = stateRes.error?.code || 'E_INVALID_ARG';
                return { success: false, ok: false, code, error: stateRes.error?.message || 'Failed to read scene state.' };
              }
              const roots = Array.isArray(treeRes?.data) ? treeRes.data : (Array.isArray(treeRes) ? treeRes : []);
              const state = stateRes?.data ?? stateRes ?? {};
              const objects = flattenDetailedTree(roots);
              return {
                success: true,
                scene: {
                  totalObjects: objects.length,
                  activeObject: state.activeObjectName ?? null,
                  objects,
                },
              };
            } catch (err) {
              const code = err?.code || 'E_INVALID_ARG';
              return { success: false, ok: false, code, error: err?.message || String(err) };
            }
          },
        });
      }

      // 4. CAPTURE VIEWPORT SCREENSHOT (strictly through CommandRegistry observe.screenshot)
      case 'screenshot': {
        const registry = window.commandRegistry;
        if (!registry || typeof registry.invokeTool !== 'function' || !registry.getTool('observe.screenshot')) {
          return {
            success: false,
            ok: false,
            code: 'E_DISABLED',
            error: {
              code: 'E_DISABLED',
              message: 'CommandRegistry observe.screenshot is unavailable; refusing unguarded exporter bypass.',
              hint: '',
            },
          };
        }
        const rawScale = req.scale === undefined || req.scale === null ? 1 : Number(req.scale);
        if (!Number.isFinite(rawScale) || rawScale <= 0) {
          return {
            success: false,
            ok: false,
            code: 'E_INVALID_ARG',
            error: { code: 'E_INVALID_ARG', message: 'Screenshot scale must be a positive finite number.' },
          };
        }
        return this._runWithLifecycle(req, {
          defaultTimeoutMs: 20000,
          label: 'screenshot',
          onTimeout: (code, reason) => ({
            success: false,
            ok: false,
            code,
            error: { code, message: reason?.message || 'Viewport screenshot timed out.' },
          }),
          run: async (execCtx, mutationGuard, timeoutMs) => {
            try {
              const renderer = window.app?.engine?.renderer || window.engine?.renderer;
              const domCanvas = renderer?.domElement;
              const dpr = (typeof renderer?.getPixelRatio === 'function'
                ? renderer.getPixelRatio()
                : (typeof window.devicePixelRatio === 'number' ? window.devicePixelRatio : 1)) || 1;
              const baseW = domCanvas?.clientWidth || (domCanvas?.width ? Math.round(domCanvas.width / dpr) : 0) || window.innerWidth || 0;
              const baseH = domCanvas?.clientHeight || (domCanvas?.height ? Math.round(domCanvas.height / dpr) : 0) || window.innerHeight || 0;
              const shotOpts = { format: 'png', viewportOnly: true };
              if (baseW > 0 && baseH > 0) {
                shotOpts.width = Math.max(1, Math.min(4096, Math.round(baseW * rawScale)));
                shotOpts.height = Math.max(1, Math.min(4096, Math.round(baseH * rawScale)));
              }
              const callCtx = buildBridgeInvokeCtx(req, execCtx, mutationGuard, timeoutMs);
              const shotRes = await registry.invokeTool('observe.screenshot', [shotOpts], callCtx);
              if (shotRes && shotRes.ok === false) {
                const code = shotRes.error?.code || 'E_INVALID_ARG';
                return { success: false, ok: false, code, error: shotRes.error?.message || 'Viewport screenshot failed.' };
              }
              const dataUrl = typeof shotRes === 'string' ? shotRes : (shotRes?.data || '');
              const decoded = decodePngDimensions(dataUrl);
              if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
                return {
                  success: false,
                  ok: false,
                  code: 'E_INVALID_ARG',
                  error: 'Viewport screenshot produced empty or invalid PNG data.',
                };
              }
              return { success: true, dataUrl, width: decoded.width, height: decoded.height };
            } catch (err) {
              const code = err?.code || 'E_INVALID_ARG';
              return { success: false, ok: false, code, error: err?.message || String(err) };
            }
          },
        });
      }

      // 5. EXPORT 3D MODEL (strictly through CommandRegistry.runExporter pipeline)
      case 'export': {
        const failure = err => {
          const error = exportFailure(err);
          return { success: false, ok: false, code: error.code, error };
        };
        return this._runWithLifecycle(req, {
          defaultTimeoutMs: 90000,
          label: 'export',
          onTimeout: (code, _reason, outcomeUnknown) => failure({ code, outcomeUnknown }),
          run: async (execCtx) => {
            try {
              assertExportActive(execCtx);
              const { format = 'glb', compression = 'none', webpQuality, maxTextureSize, meshoptLevel,
                lossyDataMaps, binary, quiet = true } = req;
              const options = {
                format, compression, webpQuality, maxTextureSize, meshoptLevel, lossyDataMaps, binary,
                download: false, quiet, signal: execCtx.signal, deadlineAtMs: execCtx.deadlineAtMs,
              };
              validateExportOptions(options);
              const registry = window.commandRegistry;
              if (!registry || typeof registry.runExporter !== 'function') {
                return failure({ code: 'E_UNSUPPORTED' });
              }
              const out = await runExportPipeline({
                registry,
                format,
                target: null,
                options,
                serialize: true,
              });
              assertExportActive(execCtx);
              return {
                success: true,
                format: out.format,
                filename: out.filename,
                mimeType: out.mimeType,
                sizeBytes: out.sizeBytes,
                content: out.content,
                isBase64: out.isBase64,
                compressionStats: out.compressionStats,
              };
            } catch (err) { return failure(err); }
          },
        });
      }

      // 6. SELECT OBJECT (strictly through CommandRegistry scene.tree + scene.select)
      case 'select': {
        const registry = window.commandRegistry;
        if (!registry || typeof registry.invokeTool !== 'function'
            || !registry.getTool('scene.tree') || !registry.getTool('scene.select')) {
          return {
            success: false,
            ok: false,
            code: 'E_DISABLED',
            error: {
              code: 'E_DISABLED',
              message: 'CommandRegistry scene.tree/scene.select is unavailable; refusing unguarded selection bypass.',
              hint: '',
            },
          };
        }
        const query = typeof req.name === 'string' ? req.name.trim() : '';
        if (!query) {
          return {
            success: false,
            ok: false,
            code: 'E_INVALID_ARG',
            error: 'Object name or ID is required.',
          };
        }
        return this._runWithLifecycle(req, {
          defaultTimeoutMs: 20000,
          label: 'select',
          onTimeout: (code, reason) => ({
            success: false,
            ok: false,
            code,
            error: { code, message: reason?.message || 'Object selection timed out.' },
          }),
          run: async (execCtx, mutationGuard, timeoutMs) => {
            try {
              const callCtx = buildBridgeInvokeCtx(req, execCtx, mutationGuard, timeoutMs);
              const treeRes = await registry.invokeTool('scene.tree', [{ depth: SCENE_SNAPSHOT_MAX_DEPTH, includeDetails: true }], callCtx);
              if (treeRes && treeRes.ok === false) {
                const code = treeRes.error?.code || 'E_INVALID_ARG';
                return { success: false, ok: false, code, error: treeRes.error?.message || 'Failed to read scene tree.' };
              }
              const roots = Array.isArray(treeRes?.data) ? treeRes.data : (Array.isArray(treeRes) ? treeRes : []);
              const match = findNodeInTree(roots, query);
              if (!match?.agentId) {
                return { success: false, ok: false, code: 'E_NOT_FOUND', error: `Object '${req.name}' not found` };
              }
              const selRes = await registry.invokeTool('scene.select', [[match.agentId]], callCtx);
              if (selRes && selRes.ok === false) {
                const code = selRes.error?.code || 'E_PERMISSION';
                return { success: false, ok: false, code, error: selRes.error?.message || `Failed to select '${req.name}'.` };
              }
              return { success: true, selected: match.name };
            } catch (err) {
              const code = err?.code || 'E_INVALID_ARG';
              return { success: false, ok: false, code, error: err?.message || String(err) };
            }
          },
        });
      }

      // 7. CLEAR SCENE (routes strictly through CommandRegistry -> AgentAPI -> UI confirm + TxManager)
      case 'clear': {
        if (req.confirm !== true) {
          return {
            success: false,
            ok: false,
            error: {
              code: 'E_CONFIRM_REQUIRED',
              message: 'Scene clear requires explicit confirmation (confirm: true).',
              hint: 'Re-run with confirm: true after obtaining confirmation.',
            },
          };
        }
        const registry = window.commandRegistry;
        if (!registry || typeof registry.invokeTool !== 'function' || !registry.getTool('scene.clear')) {
          return {
            success: false,
            ok: false,
            error: {
              code: 'E_DISABLED',
              message: 'CommandRegistry scene.clear is unavailable; refusing unguarded clear bypass.',
              hint: '',
            },
          };
        }
        return this._runWithLifecycle(req, {
          defaultTimeoutMs: 20000,
          label: 'clear',
          onTimeout: (code, reason) => ({
            success: false,
            ok: false,
            error: { code, message: reason?.message || 'Clear timed out.', hint: '' },
          }),
          run: async (execCtx, mutationGuard, timeoutMs) => {
            try {
              const res = await registry.invokeTool('scene.clear', [{ confirm: true }], {
                enforcePolicy: true,
                caller: 'bridge',
                confirmed: true,
                timeoutMs,
                signal: execCtx.signal,
                requestId: execCtx.requestId,
                guard: mutationGuard.guard,
                sessionToken: execCtx.sessionToken,
                ownerToken: mutationGuard.ownerToken,
                markDispatched: execCtx.markDispatched,
              });
              if (res && res.ok === false) {
                return {
                  success: false,
                  ok: false,
                  error: res.error || { code: 'E_PERMISSION', message: 'Scene clear rejected.' },
                };
              }
              window.engine?.markShadowDirty?.();
              window.engine?.requestRender?.();
              return { success: true, ok: true, cleared: true, message: 'Scene cleared' };
            } catch (err) {
              return {
                success: false,
                ok: false,
                error: {
                  code: err?.code || 'E_PERMISSION',
                  message: err?.message || String(err),
                  hint: err?.hint || '',
                },
              };
            }
          },
        });
      }

      default:
        return { success: false, error: `Unknown bridge action: ${action}` };
    }
  }
}

// Expose the class for tooling, but never auto-connect: app.js owns the single
// StudioBridge instance. Auto-connecting here created a second WebSocket per
// tab, which made bridge targeting ambiguous and doubled server clients.
if (typeof window !== 'undefined') {
  window.StudioBridge = StudioBridge;
}
