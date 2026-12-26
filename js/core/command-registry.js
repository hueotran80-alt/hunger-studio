/**
 * @file command-registry.js
 * @description Lightweight Unified Command, Tool, Panel & Exporter Registry
 * for Hunger 3D Studio (Track 0 bridge for Tracks 1-5, External MCP & Add-ons SDK).
 */

import {
  createRegistryError,
  assertSafeToolPath,
  validateToolArgs,
  enforceDestructivePolicy,
  runWithReadOnlyGuard,
} from './registry-policy.js';

function assertNonEmptyId(id, label) {
  const clean = typeof id === 'string' ? id.trim() : '';
  if (!clean) {
    throw new Error(`[CommandRegistry] ${label} requires a non-empty string id.`);
  }
  return clean;
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export class CommandRegistry {
  constructor({ historyBus = null, sceneManager = null, txManager = null, agent = null } = {}) {
    this.historyBus = historyBus || null;
    this.sceneManager = sceneManager || null;
    this.txManager = txManager || null;
    this.agent = agent || null;
    this._commands = new Map();
    this._tools = new Map();
    this._panels = new Map();
    this._exporters = new Map();
    this._listeners = new Map(); // event -> Set<fn>
  }

  setRuntime({ sceneManager = undefined, txManager = undefined, agent = undefined } = {}) {
    if (sceneManager !== undefined) this.sceneManager = sceneManager;
    if (txManager !== undefined) this.txManager = txManager;
    if (agent !== undefined) this.agent = agent;
  }

  on(event, listener) {
    if (!event || typeof listener !== 'function') return () => {};
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    const set = this._listeners.get(event);
    set.add(listener);
    return () => set.delete(listener);
  }

  _emit(event, payload) {
    const set = this._listeners.get(event);
    if (!set || !set.size) return;
    for (const fn of [...set]) {
      try { fn(payload); } catch (_) { /* listener errors must not break callers */ }
    }
  }

  _registerEntry(map, kind, id, entry, replace = false) {
    if (entry.source.startsWith('addon:') && (kind === 'tool' || map.has(id)
        || (kind === 'exporter' && [id, ...entry.extensions].some(name => this.getExporter(name))))) {
      throw createRegistryError('E_PERMISSION', 'Add-ons cannot publish tools or replace registered entries.');
    }
    if (map.has(id) && !replace) {
      throw new Error(`[CommandRegistry] Duplicate ${kind} "${id}". Pass { replace: true } to override.`);
    }
    const frozen = Object.freeze(entry);
    map.set(id, frozen);
    this._emit('change', { kind, action: 'register', id, entry: frozen });
    return () => {
      if (map.get(id) === frozen) {
        map.delete(id);
        this._emit('change', { kind, action: 'unregister', id });
        return true;
      }
      return false;
    };
  }

  /* ------------------------------ Commands -------------------------------- */

  registerCommand(def, { replace = false } = {}) {
    if (!def || typeof def !== 'object') throw new Error('[CommandRegistry] Command definition must be an object.');
    const id = assertNonEmptyId(def.id, 'registerCommand');
    if (typeof def.run !== 'function') {
      throw new Error(`[CommandRegistry] Command "${id}" requires a run() function.`);
    }
    const entry = {
      id,
      labelEn: String(def.labelEn || def.label || id),
      labelVi: String(def.labelVi || def.labelEn || def.label || id),
      category: String(def.category || 'General'),
      shortcut: String(def.shortcut || ''),
      domain: def.domain ? String(def.domain) : null,
      source: String(def.source || 'core'),
      run: def.run,
    };
    return this._registerEntry(this._commands, 'command', id, entry, replace);
  }

  getCommand(id) {
    return this._commands.get(String(id || '').trim()) || null;
  }

  listCommands({ category = '', source = '' } = {}) {
    const cat = String(category || '').trim().toLowerCase();
    const src = String(source || '').trim().toLowerCase();
    const out = [];
    for (const cmd of this._commands.values()) {
      if (cat && cmd.category.toLowerCase() !== cat) continue;
      if (src && cmd.source.toLowerCase() !== src) continue;
      out.push(cmd);
    }
    return out;
  }

  async executeCommand(id, ...args) {
    const cmd = this.getCommand(id);
    if (!cmd) throw new Error(`[CommandRegistry] Unknown command "${id}".`);
    const t0 = nowMs();
    try {
      const result = await cmd.run(...args);
      this._emit('execute', { kind: 'command', id: cmd.id, ok: true, durationMs: nowMs() - t0 });
      return result;
    } catch (error) {
      this._emit('execute', { kind: 'command', id: cmd.id, ok: false, durationMs: nowMs() - t0, error });
      throw error;
    }
  }

  /* -------------------------------- Tools --------------------------------- */

  registerTool(def, { replace = false, trustedReadOnly = false } = {}) {
    if (!def || typeof def !== 'object') throw new Error('[CommandRegistry] Tool definition must be an object.');
    const id = assertNonEmptyId(def.id, 'registerTool');
    if (typeof def.handler !== 'function') {
      throw new Error(`[CommandRegistry] Tool "${id}" requires a handler() function.`);
    }
    const entry = {
      id,
      description: String(def.description || ''),
      category: String(def.category || id.split('.')[0] || 'general'),
      params: Array.isArray(def.params) ? def.params : [],
      readOnly: Boolean(def.readOnly),
      // Arbitrary closures retain access to ambient globals across await.
      // Only reviewed adapters may expose queries to external callers.
      public: Boolean(def.public) && (!def.readOnly || trustedReadOnly === true),
      destructive: Boolean(def.destructive),
      requireConfirm: Boolean(def.requireConfirm || def.destructive),
      txMode: String(def.txMode || (def.readOnly ? 'none' : 'shallow')),
      externalSideEffect: Boolean(def.externalSideEffect),
      timeoutMs: Number.isFinite(Number(def.timeoutMs)) ? Number(def.timeoutMs) : 20000,
      maxTimeoutMs: Number.isFinite(Number(def.maxTimeoutMs)) ? Number(def.maxTimeoutMs) : 120000,
      source: String(def.source || 'core'),
      handler: def.handler,
    };
    return this._registerEntry(this._tools, 'tool', id, entry, replace);
  }

  getTool(id) {
    return this._tools.get(String(id || '').trim()) || null;
  }

  listTools({ category = '', readOnly = null, source = '', publicOnly = false } = {}) {
    const cat = String(category || '').trim().toLowerCase();
    const src = String(source || '').trim().toLowerCase();
    const out = [];
    for (const tool of this._tools.values()) {
      if (publicOnly && tool.public !== true) continue;
      if (cat && tool.category.toLowerCase() !== cat) continue;
      if (readOnly !== null && tool.readOnly !== Boolean(readOnly)) continue;
      if (src && tool.source.toLowerCase() !== src) continue;
      out.push(tool);
    }
    return out;
  }

  async invokeTool(id, args = [], ctx = undefined) {
    const cleanId = String(id || '').trim();
    const enforce = Boolean(
      ctx?.enforcePolicy
      || ctx?.caller === 'external_mcp'
      || ctx?.caller === 'addon'
      || ctx?.caller === 'bridge'
      || ctx?.caller === 'copilot_agent'
    );
    if (enforce) assertSafeToolPath(cleanId);

    const tool = this.getTool(cleanId);
    if (!tool) {
      if (enforce) {
        throw createRegistryError('E_PERMISSION', `Tool "${cleanId}" is not in the public allowlist.`, 'Inspect available public tools via caps.', cleanId);
      }
      throw new Error(`[CommandRegistry] Unknown tool "${id}".`);
    }

    const t0 = nowMs();
    try {
      let result;
      if (enforce) {
        if (tool.public !== true) {
          throw createRegistryError('E_PERMISSION', `Tool "${tool.id}" is not public (allowlist enforced).`, 'Use a public tool.', tool.id);
        }
        if (ctx?.readOnly === true && (!tool.readOnly || tool.destructive)) {
          throw createRegistryError('E_PERMISSION', `Tool "${tool.id}" is forbidden in readOnly context.`, 'Enable write mode before running mutating tools.', tool.id);
        }
        if (ctx?.caller === 'addon' && (tool.externalSideEffect || tool.source !== 'agent'
            || !ctx.allowedTools?.has(tool.id) || ((tool.destructive || tool.requireConfirm) && !ctx.allowDestructive))) {
          throw createRegistryError('E_PERMISSION', 'Outside the add-on scene permissions.', '', tool.id);
        }
        validateToolArgs(tool, args);
        const approval = await enforceDestructivePolicy(tool, args, ctx);
        const root = this.txManager?.stack?.[0];
        const ownsGroup = root?.explicit && root.sessionToken && root.sessionToken === ctx?.sessionToken;
        if (!tool.readOnly && root && !(ownsGroup && this.txManager.current === root)
            && root.ownerToken !== ctx?.ownerToken) {
          throw createRegistryError('E_TX_CONFLICT', `Cannot run "${tool.id}" while another transaction is active.`, 'Wait for the active write transaction to complete.', tool.id);
        }
        const execCtx = {
          ...(ctx && typeof ctx === 'object' ? ctx : {}),
          groupId: ownsGroup && !tool.readOnly && !['tx.commit', 'tx.rollback'].includes(tool.id) ? root.txId : null,
          ownerToken: ownsGroup ? root.ownerToken : ctx?.ownerToken,
          ...(ctx?.caller === 'addon' ? { addonApproval: approval } : {}),
          toolId: tool.id,
          readOnly: Boolean(ctx?.readOnly || tool.readOnly),
          txMode: tool.txMode,
          sceneEpoch: ctx?.sceneEpoch ?? this.sceneManager?._sceneEpoch,
          workerCapabilities: { transferable: true, typedArrays: true },
        };
        result = await runWithReadOnlyGuard(tool, this.sceneManager, () => tool.handler(args, execCtx));
      } else {
        result = await tool.handler(args, ctx);
      }
      this._emit('execute', { kind: 'tool', id: tool.id, ok: true, durationMs: nowMs() - t0 });
      return result;
    } catch (error) {
      this._emit('execute', { kind: 'tool', id: tool.id, ok: false, durationMs: nowMs() - t0, error });
      throw error;
    }
  }

  /* -------------------------------- Panels -------------------------------- */

  registerPanel(def, { replace = false } = {}) {
    if (!def || typeof def !== 'object') throw new Error('[CommandRegistry] Panel definition must be an object.');
    const id = assertNonEmptyId(def.id, 'registerPanel');
    if (typeof def.open !== 'function') {
      throw new Error(`[CommandRegistry] Panel "${id}" requires an open() function.`);
    }
    const entry = {
      id,
      label: String(def.label || id),
      kind: String(def.kind || 'dock'),
      pane: def.pane ? String(def.pane) : '',
      source: String(def.source || 'core'),
      open: def.open,
      close: typeof def.close === 'function' ? def.close : null,
    };
    return this._registerEntry(this._panels, 'panel', id, entry, replace);
  }

  getPanel(id) {
    return this._panels.get(String(id || '').trim()) || null;
  }

  listPanels({ kind = '', source = '' } = {}) {
    const k = String(kind || '').trim().toLowerCase();
    const src = String(source || '').trim().toLowerCase();
    const out = [];
    for (const panel of this._panels.values()) {
      if (k && panel.kind.toLowerCase() !== k) continue;
      if (src && panel.source.toLowerCase() !== src) continue;
      out.push(panel);
    }
    return out;
  }

  async openPanel(id, opts = undefined) {
    const panel = this.getPanel(id);
    if (!panel) throw new Error(`[CommandRegistry] Unknown panel "${id}".`);
    return await panel.open(opts);
  }

  /* ------------------------------ Exporters ------------------------------- */

  registerExporter(def, { replace = false } = {}) {
    if (!def || typeof def !== 'object') throw new Error('[CommandRegistry] Exporter definition must be an object.');
    const format = assertNonEmptyId(def.format, 'registerExporter').toLowerCase();
    if (typeof def.export !== 'function') {
      throw new Error(`[CommandRegistry] Exporter "${format}" requires an export() function.`);
    }
    const extensions = Array.isArray(def.extensions) && def.extensions.length
      ? def.extensions.map((e) => String(e).toLowerCase().replace(/^\./, ''))
      : [format];
    const entry = {
      format,
      label: String(def.label || format.toUpperCase()),
      extensions: Object.freeze(extensions),
      mimeType: String(def.mimeType || 'application/octet-stream'),
      source: String(def.source || 'core'),
      export: def.export,
    };
    return this._registerEntry(this._exporters, 'exporter', format, entry, replace);
  }

  getExporter(format) {
    const key = String(format || '').trim().toLowerCase().replace(/^\./, '');
    if (!key) return null;
    if (this._exporters.has(key)) return this._exporters.get(key);
    for (const exp of this._exporters.values()) {
      if (exp.extensions.includes(key)) return exp;
    }
    return null;
  }

  listExporters() {
    return Array.from(this._exporters.values());
  }

  async runExporter(format, target = null, options = {}) {
    const exp = this.getExporter(format);
    if (!exp) throw new Error(`[CommandRegistry] Unknown exporter "${format}".`);
    const t0 = nowMs();
    try {
      const result = await exp.export(target, options);
      this._emit('execute', { kind: 'exporter', id: exp.format, ok: true, durationMs: nowMs() - t0 });
      return result;
    } catch (error) {
      this._emit('execute', { kind: 'exporter', id: exp.format, ok: false, durationMs: nowMs() - t0, error });
      throw error;
    }
  }

  snapshot() {
    return {
      commands: this._commands.size,
      tools: this._tools.size,
      panels: this._panels.size,
      exporters: this._exporters.size,
      commandIds: Array.from(this._commands.keys()),
      panelIds: Array.from(this._panels.keys()),
      exporterFormats: Array.from(this._exporters.keys()),
    };
  }
}

export function createCommandRegistry(options = {}) {
  return new CommandRegistry(options);
}
