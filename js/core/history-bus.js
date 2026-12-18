/**
 * @file history-bus.js
 * @description Unified History Architecture bus wrapping SceneManager undo/redo stacks
 * with domain classification, memory tracking, smart coalescing, and deterministic jumpTo().
 */

export const HISTORY_DOMAINS = Object.freeze([
  'object',
  'edit',
  'sculpt',
  'paint',
  'timeline',
  'physics',
  'material',
  'system',
]);

const DOMAIN_SET = new Set(HISTORY_DOMAINS);
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Infers the history domain for a command from an explicit domain,
 * command.domain, command flags, or command description/name.
 * @param {Object|null} command
 * @param {string|null} [explicitDomain=null]
 * @returns {string}
 */
export function inferCommandDomain(command, explicitDomain = null) {
  if (typeof explicitDomain === 'string' && explicitDomain.trim()) {
    const norm = explicitDomain.trim().toLowerCase();
    if (DOMAIN_SET.has(norm)) return norm;
  }
  if (typeof command?.domain === 'string' && command.domain.trim()) {
    const norm = command.domain.trim().toLowerCase();
    if (DOMAIN_SET.has(norm)) return norm;
  }

  if (command?.isPaint) return 'paint';
  if (command?.isSculpt) return 'sculpt';
  if (command?.isEdit) return 'edit';
  if (command?.isTimeline) return 'timeline';
  if (command?.isPhysics) return 'physics';
  if (command?.isMaterial) return 'material';
  if (command?.isSystem) return 'system';

  const text = `${command?.description || ''} ${command?.name || ''} ${command?.propertyPath || ''} ${command?.constructor?.name || ''}`.toLowerCase();
  if (!text.trim()) return 'object';

  if (/(sculpt|dyntopo|remesh)/.test(text)) return 'sculpt';
  if (/(paint|layer)/.test(text)) return 'paint';
  if (/brush/.test(text)) return 'sculpt';
  if (/stroke/.test(text)) return 'paint';
  if (/(edit|extrude|bevel|inset|loopcut|loop\s*cut|knife)/.test(text)) return 'edit';
  if (/(keyframe|curve|fcurve|f-curve|timeline|\bnla\b|\bclip\b)/.test(text)) return 'timeline';
  if (/(physics|joint|motor|collider|rigid)/.test(text)) return 'physics';
  if (/(material|shader|roughness|metallic|metalness|transmission)/.test(text)) return 'material';
  if (/(system|preferences)/.test(text)) return 'system';

  return 'object';
}

function geometryByteLength(geom) {
  if (!geom || typeof geom !== 'object') return 0;
  let total = 0;
  if (geom.attributes && typeof geom.attributes === 'object') {
    for (const attr of Object.values(geom.attributes)) {
      total += Number(attr?.array?.byteLength) || 0;
    }
  }
  if (geom.index?.array?.byteLength) {
    total += Number(geom.index.array.byteLength) || 0;
  }
  return total;
}

function hasResourceOwners(command) {
  return typeof command?.visitRetainedResources === 'function' ||
    (Array.isArray(command?.commands) && command.commands.some(hasResourceOwners));
}

/**
 * Computes approximate byte footprint for a history command.
 * @param {Object|null} command
 * @returns {number}
 */
export function computeCommandBytes(command, seenResources = new Set()) {
  if (!command || typeof command !== 'object') return 0;
  if (typeof command.visitRetainedResources === 'function') {
    let total = 0;
    command.visitRetainedResources((resource, bytes) => {
      if (!resource || seenResources.has(resource) || !Number.isFinite(bytes) || bytes <= 0) return;
      seenResources.add(resource);
      total += bytes;
    });
    return total;
  }
  // A composite's cached scalar is only the sum of its children. Revisit
  // resource-aware children in the same ledger, preserving opaque costs.
  if (Array.isArray(command.commands) && command.commands.some(hasResourceOwners)) {
    return command.commands.reduce((n, child) => n + computeCommandBytes(child, seenResources), 0);
  }
  if (typeof command.bytes === 'number' && Number.isFinite(command.bytes) && command.bytes >= 0) {
    return command.bytes;
  }
  if (typeof command.dataSize === 'function') {
    const size = Number(command.dataSize());
    if (Number.isFinite(size) && size >= 0) return size;
  }

  let total = 0;
  total += geometryByteLength(command.oldGeometry);
  total += geometryByteLength(command.newGeometry);
  total += geometryByteLength(command.before?.geometry);
  total += geometryByteLength(command.after?.geometry);

  const typedKeys = ['prevColors', 'nextColors', 'oldPositions', 'newPositions', 'oldMask', 'newMask'];
  for (const key of typedKeys) {
    if (command[key]?.byteLength) total += Number(command[key].byteLength) || 0;
  }

  if (command.tiles && typeof command.tiles.values === 'function') {
    for (const tile of command.tiles.values()) {
      total += Number(tile?.before?.byteLength) || 0;
      total += Number(tile?.after?.byteLength) || 0;
    }
  }

  if (Array.isArray(command.commands)) {
    for (const child of command.commands) {
      total += computeCommandBytes(child, seenResources);
    }
  }
  return total;
}

function mergeStateInPlace(dst, src) {
  if (!src || typeof src !== 'object') return src;
  if (typeof src.clone === 'function') {
    if (dst && typeof dst.copy === 'function') {
      dst.copy(src);
      return dst;
    }
    return src.clone();
  }
  const out = (dst && typeof dst === 'object' && !Array.isArray(dst)) ? dst : {};
  for (const key of Object.keys(src)) {
    const val = src[key];
    if (val && typeof val.clone === 'function') {
      if (out[key] && typeof out[key].copy === 'function') {
        out[key].copy(val);
      } else {
        out[key] = val.clone();
      }
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      out[key] = { ...val };
    } else {
      out[key] = val;
    }
  }
  return out;
}

function canWriteProp(obj, prop) {
  let cur = obj;
  while (cur) {
    const desc = Object.getOwnPropertyDescriptor(cur, prop);
    if (desc) {
      if ('value' in desc) return Boolean(desc.writable);
      return typeof desc.set === 'function';
    }
    cur = Object.getPrototypeOf(cur);
  }
  return Object.isExtensible(obj);
}

function safeSetProp(obj, prop, value) {
  if (!obj || !canWriteProp(obj, prop)) return false;
  obj[prop] = value;
  return true;
}

export class UnifiedHistoryBus {
  /**
   * @param {Object} sceneManager
   * @param {{ maxBytes?: number }} [options]
   */
  constructor(sceneManager, options = {}) {
    if (!sceneManager || typeof sceneManager !== 'object') {
      throw new Error('UnifiedHistoryBus requires a sceneManager instance');
    }
    this.sceneManager = sceneManager;
    this._nextId = 0;
    this._initTimestamp = Date.now();
    this._maxBytesDefault = Number.isFinite(Number(options.maxBytes))
      ? Math.max(0, Number(options.maxBytes))
      : (Number.isFinite(Number(sceneManager.maxHistoryBytes)) ? Number(sceneManager.maxHistoryBytes) : DEFAULT_MAX_BYTES);

    this._origExecuteCommand = null;
    this._origRecordExecutedCommand = null;
    this._hadOwnExecute = false;
    this._hadOwnRecord = false;
    this._disposed = false;

    this._wrapSceneManager();
  }

  _wrapSceneManager() {
    const sm = this.sceneManager;
    if (sm.__unifiedHistoryBus === this) return;

    if (typeof sm.executeCommand === 'function') {
      this._hadOwnExecute = Object.prototype.hasOwnProperty.call(sm, 'executeCommand');
      this._origExecuteCommand = sm.executeCommand;
      const bus = this;
      sm.executeCommand = function wrappedExecuteCommand(command) {
        if (command) bus._stampCommand(command);
        return bus._origExecuteCommand.call(this, command);
      };
    }

    if (typeof sm.recordExecutedCommand === 'function') {
      this._hadOwnRecord = Object.prototype.hasOwnProperty.call(sm, 'recordExecutedCommand');
      this._origRecordExecutedCommand = sm.recordExecutedCommand;
      const bus = this;
      sm.recordExecutedCommand = function wrappedRecordExecutedCommand(command) {
        if (command) bus._stampCommand(command);
        return bus._origRecordExecutedCommand.call(this, command);
      };
    }

    sm.__unifiedHistoryBus = this;
  }

  _stampCommand(command, meta = {}) {
    if (!command || typeof command !== 'object') return command;
    if (!command.historyId) {
      safeSetProp(command, 'historyId', ++this._nextId);
    }
    safeSetProp(command, 'domain', inferCommandDomain(command, meta.domain || null));
    if (!command.timestamp) {
      safeSetProp(command, 'timestamp', Date.now());
    }
    safeSetProp(command, 'bytes', computeCommandBytes(command));
    if (meta.coalesceKey && !command._coalesceKey) {
      safeSetProp(command, '_coalesceKey', meta.coalesceKey);
    }
    return command;
  }

  _tryCoalesce(command, meta = {}) {
    const coalesceKey = meta?.coalesceKey;
    if (!coalesceKey || !command) return null;

    const sm = this.sceneManager;
    if (Array.isArray(sm._batchStack) && sm._batchStack.length > 0) return null;

    const undoStack = Array.isArray(sm.undoStack) ? sm.undoStack : null;
    if (!undoStack || undoStack.length === 0) return null;

    const top = undoStack[undoStack.length - 1];
    if (!top || top._coalesceKey !== coalesceKey) return null;

    const windowMs = Number.isFinite(Number(meta.windowMs)) ? Number(meta.windowMs) : 350;
    const now = Date.now();
    if (now - (top.timestamp || 0) > windowMs) return null;

    let merged = false;
    if (typeof top.merge === 'function') {
      const result = top.merge(command, meta);
      merged = result !== false;
    } else if (top.object && command.object && top.object === command.object && top.newState && command.newState) {
      top.newState = mergeStateInPlace(top.newState, command.newState);
      if (command.description) top.description = command.description;
      merged = true;
    }

    if (!merged) return null;

    safeSetProp(top, 'timestamp', now);
    safeSetProp(top, 'domain', inferCommandDomain(top, meta.domain || null));
    if (typeof top.dataSize === 'function') {
      safeSetProp(top, 'bytes', Math.max(0, Number(top.dataSize()) || 0));
    } else {
      safeSetProp(top, 'bytes', computeCommandBytes(top));
    }

    if (Array.isArray(sm.redoStack) && sm.redoStack.length > 0) {
      const droppedRedo = sm.redoStack.splice(0);
      if (typeof sm._disposeEvictedCommands === 'function') {
        sm._disposeEvictedCommands(droppedRedo);
      } else {
        for (const c of droppedRedo) {
          try { c?.dispose?.(); } catch (_) {}
        }
      }
    }

    if (typeof sm.revision === 'number') {
      sm.revision += 1;
    } else {
      sm.revision = 1;
    }

    sm.emit?.('historyChanged', {
      action: 'coalesce',
      command: top,
      canUndo: undoStack.length > 0,
      canRedo: Array.isArray(sm.redoStack) && sm.redoStack.length > 0,
      lastAction: top.description || top.name || 'Action',
    });

    return top;
  }

  _pushDirectFallback(command) {
    const sm = this.sceneManager;
    if (!Array.isArray(sm.undoStack)) sm.undoStack = [];
    if (!Array.isArray(sm.redoStack)) sm.redoStack = [];
    this._stampCommand(command);
    sm.undoStack.push(command);
    const maxHistory = Number.isFinite(Number(sm.maxHistory)) ? Number(sm.maxHistory) : 50;
    const evicted = [];
    while (sm.undoStack.length > maxHistory) {
      evicted.push(sm.undoStack.shift());
    }
    const droppedRedo = sm.redoStack.splice(0);
    const cleanup = [...evicted, ...droppedRedo];
    for (const c of cleanup) {
      try { c?.dispose?.(); } catch (_) {}
    }
    if (typeof sm.revision === 'number') sm.revision += 1;
    else sm.revision = 1;

    sm.emit?.('historyChanged', {
      action: 'execute',
      command,
      canUndo: sm.undoStack.length > 0,
      canRedo: false,
      lastAction: command.description || command.name || 'Action',
    });
  }

  /**
   * Executes/pushes a command through SceneManager with optional coalescing and metadata.
   * @param {Object} command
   * @param {{ domain?: string, coalesceKey?: string, windowMs?: number }} [meta]
   * @returns {Object|null}
   */
  execute(command, meta = {}) {
    if (!command) return null;
    if (meta.domain) safeSetProp(command, 'domain', inferCommandDomain(command, meta.domain));
    const coalesced = this._tryCoalesce(command, meta);
    if (coalesced) return coalesced;

    if (meta.coalesceKey) safeSetProp(command, '_coalesceKey', meta.coalesceKey);
    this._stampCommand(command, meta);

    const sm = this.sceneManager;
    if (typeof sm.executeCommand === 'function') {
      sm.executeCommand(command);
    } else {
      this._pushDirectFallback(command);
    }
    return command;
  }

  /**
   * Records an already-applied command through SceneManager with optional coalescing and metadata.
   * @param {Object} command
   * @param {{ domain?: string, coalesceKey?: string, windowMs?: number }} [meta]
   * @returns {Object|null}
   */
  record(command, meta = {}) {
    if (!command) return null;
    if (meta.domain) safeSetProp(command, 'domain', inferCommandDomain(command, meta.domain));
    const coalesced = this._tryCoalesce(command, meta);
    if (coalesced) return coalesced;

    if (meta.coalesceKey) safeSetProp(command, '_coalesceKey', meta.coalesceKey);
    this._stampCommand(command, meta);

    const sm = this.sceneManager;
    if (typeof sm.recordExecutedCommand === 'function') {
      sm.recordExecutedCommand(command);
    } else if (typeof sm.executeCommand === 'function') {
      sm.executeCommand(command);
    } else {
      this._pushDirectFallback(command);
    }
    return command;
  }

  /**
   * Deterministic step-by-step jump to a target undoStack length (0 = Initial Scene).
   * @param {number} targetUndoCount
   * @returns {{ moved: number, undoCount: number, redoCount: number }}
   */
  jumpTo(targetUndoCount) {
    const sm = this.sceneManager;
    const undoStack = Array.isArray(sm.undoStack) ? sm.undoStack : [];
    const redoStack = Array.isArray(sm.redoStack) ? sm.redoStack : [];
    const total = undoStack.length + redoStack.length;
    const target = Math.max(0, Math.min(total, Math.floor(Number(targetUndoCount) || 0)));
    const delta = target - undoStack.length;

    if (delta === 0) {
      return { moved: 0, undoCount: undoStack.length, redoCount: redoStack.length };
    }

    const origEmit = typeof sm.emit === 'function' ? sm.emit : null;
    const hadOwnEmit = Boolean(origEmit && Object.prototype.hasOwnProperty.call(sm, 'emit'));
    if (origEmit) {
      sm.emit = function suppressedHistoryEmit(eventName, ...args) {
        if (eventName === 'historyChanged') return;
        return origEmit.apply(this, [eventName, ...args]);
      };
    }

    let moved = 0;
    let lastCommand = null;
    try {
      if (delta < 0) {
        const steps = -delta;
        for (let i = 0; i < steps; i++) {
          if (undoStack.length === 0) break;
          lastCommand = undoStack[undoStack.length - 1];
          if (typeof sm.undo === 'function') {
            sm.undo();
          } else {
            const cmd = undoStack.pop();
            cmd?.undo?.();
            redoStack.push(cmd);
            if (typeof sm.revision === 'number') sm.revision += 1;
          }
          moved++;
        }
      } else {
        const steps = delta;
        for (let i = 0; i < steps; i++) {
          if (redoStack.length === 0) break;
          lastCommand = redoStack[redoStack.length - 1];
          if (typeof sm.redo === 'function') {
            sm.redo();
          } else {
            const cmd = redoStack.pop();
            cmd?.execute?.();
            undoStack.push(cmd);
            if (typeof sm.revision === 'number') sm.revision += 1;
          }
          moved++;
        }
      }
    } finally {
      if (origEmit) {
        if (hadOwnEmit) sm.emit = origEmit;
        else delete sm.emit;
      }
    }

    const topCmd = undoStack[undoStack.length - 1] || null;
    sm.emit?.('historyChanged', {
      action: 'jump',
      command: lastCommand || topCmd,
      targetIndex: undoStack.length,
      undoCount: undoStack.length,
      redoCount: redoStack.length,
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
      lastAction: topCmd ? (topCmd.description || topCmd.name || 'Action') : 'Initial Scene',
    });

    return {
      moved,
      undoCount: undoStack.length,
      redoCount: redoStack.length,
    };
  }

  /**
   * Returns current memory utilization stats for undo + redo history.
   * @returns {{ usedBytes: number, maxBytes: number, ratio: number, count: number }}
   */
  getMemoryStats() {
    const sm = this.sceneManager;
    const undoStack = Array.isArray(sm.undoStack) ? sm.undoStack : [];
    const redoStack = Array.isArray(sm.redoStack) ? sm.redoStack : [];
    let usedBytes = 0;
    const seenResources = new Set();
    for (const cmd of undoStack) usedBytes += computeCommandBytes(cmd, seenResources);
    for (const cmd of redoStack) usedBytes += computeCommandBytes(cmd, seenResources);
    const maxBytes = Number.isFinite(Number(sm.maxHistoryBytes))
      ? Math.max(0, Number(sm.maxHistoryBytes))
      : this._maxBytesDefault;
    const ratio = maxBytes > 0 ? Math.min(1, usedBytes / maxBytes) : 0;
    return {
      usedBytes,
      maxBytes,
      ratio,
      count: undoStack.length + redoStack.length,
    };
  }

  /**
   * Returns a normalized snapshot of the entire undo/redo timeline for UI rendering.
   * Index 0 is the virtual "Initial Scene" base state.
   */
  getSnapshot() {
    const sm = this.sceneManager;
    const undoStack = Array.isArray(sm.undoStack) ? sm.undoStack : [];
    const redoStack = Array.isArray(sm.redoStack) ? sm.redoStack : [];
    const undoCount = undoStack.length;
    const redoCount = redoStack.length;
    const stats = this.getMemoryStats();

    const items = [
      {
        index: 0,
        historyId: 0,
        domain: 'system',
        description: 'Initial Scene',
        timestamp: this._initTimestamp,
        bytes: 0,
        isBase: true,
        isCurrent: undoCount === 0,
        isRedo: false,
        command: null,
      },
    ];

    for (let i = 0; i < undoCount; i++) {
      const cmd = undoStack[i];
      const idx = i + 1;
      items.push({
        index: idx,
        historyId: cmd?.historyId || idx,
        domain: inferCommandDomain(cmd),
        description: cmd?.description || cmd?.name || 'Action',
        timestamp: cmd?.timestamp || this._initTimestamp,
        bytes: computeCommandBytes(cmd),
        isBase: false,
        isCurrent: idx === undoCount,
        isRedo: false,
        command: cmd,
      });
    }

    for (let i = redoCount - 1, offset = 1; i >= 0; i--, offset++) {
      const cmd = redoStack[i];
      const idx = undoCount + offset;
      items.push({
        index: idx,
        historyId: cmd?.historyId || idx,
        domain: inferCommandDomain(cmd),
        description: cmd?.description || cmd?.name || 'Action',
        timestamp: cmd?.timestamp || this._initTimestamp,
        bytes: computeCommandBytes(cmd),
        isBase: false,
        isCurrent: false,
        isRedo: true,
        command: cmd,
      });
    }

    return {
      items,
      currentIndex: undoCount,
      undoCount,
      redoCount,
      usedBytes: stats.usedBytes,
      maxBytes: stats.maxBytes,
    };
  }

  /**
   * Disposes and empties both undoStack & redoStack, increments revision, and notifies listeners.
   */
  clearHistory() {
    const sm = this.sceneManager;
    if (!sm) return;
    const undoStack = Array.isArray(sm.undoStack) ? sm.undoStack : [];
    const redoStack = Array.isArray(sm.redoStack) ? sm.redoStack : [];
    const dropped = [...undoStack.splice(0), ...redoStack.splice(0)];
    if (dropped.length > 0) {
      if (typeof sm._disposeEvictedCommands === 'function') {
        sm._disposeEvictedCommands(dropped);
      } else {
        for (const cmd of dropped) {
          try { cmd?.dispose?.(); } catch (_) {}
        }
      }
    }

    if (typeof sm.revision === 'number') {
      sm.revision += 1;
    } else {
      sm.revision = 1;
    }

    sm.emit?.('historyChanged', {
      action: 'clear',
      command: null,
      canUndo: false,
      canRedo: false,
      lastAction: null,
    });
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const sm = this.sceneManager;
    if (!sm) return;
    if (this._origExecuteCommand) {
      if (this._hadOwnExecute) sm.executeCommand = this._origExecuteCommand;
      else delete sm.executeCommand;
    }
    if (this._origRecordExecutedCommand) {
      if (this._hadOwnRecord) sm.recordExecutedCommand = this._origRecordExecutedCommand;
      else delete sm.recordExecutedCommand;
    }
    if (sm.__unifiedHistoryBus === this) {
      delete sm.__unifiedHistoryBus;
    }
  }
}

export default UnifiedHistoryBus;
