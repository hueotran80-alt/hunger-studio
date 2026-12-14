/**
 * @file registry-policy.js
 * @description Unified policy helpers for CommandRegistry: path validation,
 * input schema validation, explicit confirmation, and readOnly scene rollback guard.
 */

const FORBIDDEN_PATH_SEGMENTS = new Set([
  'prototype', 'constructor', '__proto__', 'token', 'private', 'caller', 'callee', 'arguments',
]);

export function createRegistryError(code, message, hint = '', toolId = null) {
  const err = new Error(message);
  err.code = code;
  err.hint = hint;
  err.toolId = toolId;
  return err;
}

export function assertSafeToolPath(id) {
  const clean = String(id || '').trim();
  const parts = clean.split('.');
  if (!clean || parts.some((p) => !/^[A-Za-z][A-Za-z0-9_]*$/.test(p) || FORBIDDEN_PATH_SEGMENTS.has(p.toLowerCase()))) {
    throw createRegistryError('E_PERMISSION', `Public tool path "${id}" is not allowed.`, 'Use a valid public dotted tool id.', clean || null);
  }
  return clean;
}

function matchesExpectedType(val, expected) {
  if (Array.isArray(expected)) return expected.some((t) => matchesExpectedType(val, t));
  if (!expected || typeof expected !== 'string') return true;
  if (expected === 'null') return val === null;
  if (expected === 'number') return typeof val === 'number' && Number.isFinite(val);
  if (expected === 'integer') return typeof val === 'number' && Number.isInteger(val);
  if (expected === 'string') return typeof val === 'string';
  if (expected === 'boolean') return typeof val === 'boolean';
  if (expected === 'array') return Array.isArray(val);
  if (expected === 'object') return typeof val === 'object' && val !== null && !Array.isArray(val);
  return true;
}

export function validateToolArgs(tool, args) {
  if (args !== undefined && !Array.isArray(args)) {
    throw createRegistryError('E_INVALID_ARG', `Tool "${tool.id}" requires an arguments array.`, '', tool.id);
  }
  const argList = args || [];
  const params = Array.isArray(tool.params) ? tool.params : [];
  for (let i = 0; i < params.length; i += 1) {
    const param = params[i];
    if (!param || typeof param !== 'object') continue;
    const schema = param.schema && typeof param.schema === 'object' ? param.schema : param;
    const isRequired = param.required === true || (param.optional === false && param.required !== false);
    const val = argList[i];

    if (isRequired && val === undefined) {
      throw createRegistryError('E_INVALID_ARG', `Missing required argument "${param.name || i}" for "${tool.id}".`, '', tool.id);
    }
    if (val === undefined) continue;
    if (val === null) {
      const allowsNull = schema.type === 'null' || (Array.isArray(schema.type) && schema.type.includes('null'))
        || (Array.isArray(schema.anyOf) && schema.anyOf.some((s) => s?.type === 'null'));
      if (isRequired && !allowsNull && schema.type && !schema.anyOf) {
        throw createRegistryError('E_INVALID_ARG', `Argument "${param.name || i}" for "${tool.id}" cannot be null.`, '', tool.id);
      }
      continue;
    }

    if (schema.type && !matchesExpectedType(val, schema.type)) {
      throw createRegistryError('E_INVALID_ARG', `Invalid schema validation for argument "${param.name || i}" on "${tool.id}": expected ${JSON.stringify(schema.type)}.`, '', tool.id);
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(val)) {
      throw createRegistryError('E_INVALID_ARG', `Argument "${param.name || i}" for "${tool.id}" must be one of ${JSON.stringify(schema.enum)}.`, '', tool.id);
    }
    if (typeof val === 'string') {
      if (typeof schema.minLength === 'number' && val.length < schema.minLength) {
        throw createRegistryError('E_INVALID_ARG', `Argument "${param.name || i}" is shorter than minLength ${schema.minLength}.`, '', tool.id);
      }
      if (typeof schema.maxLength === 'number' && val.length > schema.maxLength) {
        throw createRegistryError('E_INVALID_ARG', `Argument "${param.name || i}" exceeds maxLength ${schema.maxLength}.`, '', tool.id);
      }
    }
    if (typeof val === 'number') {
      if (typeof schema.minimum === 'number' && val < schema.minimum) {
        throw createRegistryError('E_INVALID_ARG', `Argument "${param.name || i}" is below minimum ${schema.minimum}.`, '', tool.id);
      }
      if (typeof schema.maximum === 'number' && val > schema.maximum) {
        throw createRegistryError('E_INVALID_ARG', `Argument "${param.name || i}" exceeds maximum ${schema.maximum}.`, '', tool.id);
      }
    }
  }
}

export async function enforceDestructivePolicy(tool, args, ctx) {
  if (!tool.destructive && !tool.requireConfirm) return;
  const optConfirm = Array.isArray(args) && args.some((a) => a && typeof a === 'object' && a.confirm === true);
  if (ctx?.confirmed === true || optConfirm) return;
  if (typeof ctx?.confirmFn === 'function') {
    const ok = await ctx.confirmFn(tool);
    if (ok === true) return;
  }
  throw createRegistryError(
    'E_CONFIRM_REQUIRED',
    `Destructive tool "${tool.id}" requires explicit confirmation.`,
    'Re-run with confirm: true after obtaining explicit confirmation.',
    tool.id,
  );
}

function captureSceneReadOnlySnapshot(sm) {
  if (!sm?.scene) return null;
  const transforms = [];
  sm.scene.traverse((obj) => {
    const mat = obj.material && !Array.isArray(obj.material) ? obj.material : null;
    transforms.push({
      obj,
      parent: obj.parent,
      name: obj.name,
      visible: obj.visible,
      pos: obj.position ? [obj.position.x, obj.position.y, obj.position.z] : null,
      rot: obj.rotation ? [obj.rotation.x, obj.rotation.y, obj.rotation.z, obj.rotation.order] : null,
      scale: obj.scale ? [obj.scale.x, obj.scale.y, obj.scale.z] : null,
      matColor: mat?.color?.isColor ? mat.color.getHex() : null,
      matEmissive: mat?.emissive?.isColor ? mat.emissive.getHex() : null,
    });
  });
  return {
    transforms,
    objectsMap: sm.objects instanceof Map ? new Map(sm.objects) : null,
    selected: typeof sm.getSelectedObjects === 'function' ? [...sm.getSelectedObjects()] : null,
    activeObject: sm.activeObject ?? null,
    undoLen: Array.isArray(sm.undoStack) ? sm.undoStack.length : 0,
    redoLen: Array.isArray(sm.redoStack) ? sm.redoStack.length : 0,
  };
}

function detectAndRestoreReadOnlySnapshot(sm, snap) {
  if (!sm || !snap) return false;
  let mutated = false;

  if (snap.objectsMap && sm.objects instanceof Map) {
    if (sm.objects.size !== snap.objectsMap.size || [...snap.objectsMap.keys()].some((k) => !sm.objects.has(k))) {
      mutated = true;
      sm.objects.clear();
      for (const [k, v] of snap.objectsMap) sm.objects.set(k, v);
    }
  }
  if (Array.isArray(sm.undoStack) && sm.undoStack.length !== snap.undoLen) {
    mutated = true;
    sm.undoStack.length = snap.undoLen;
  }
  if (Array.isArray(sm.redoStack) && sm.redoStack.length !== snap.redoLen) {
    mutated = true;
    sm.redoStack.length = snap.redoLen;
  }

  for (const s of snap.transforms) {
    const { obj } = s;
    if (obj.parent !== s.parent && s.parent?.add) {
      mutated = true;
      s.parent.add(obj);
    }
    if (obj.name !== s.name) { mutated = true; obj.name = s.name; }
    if (obj.visible !== s.visible) { mutated = true; obj.visible = s.visible; }
    if (s.pos && obj.position && (obj.position.x !== s.pos[0] || obj.position.y !== s.pos[1] || obj.position.z !== s.pos[2])) {
      mutated = true;
      obj.position.set(s.pos[0], s.pos[1], s.pos[2]);
    }
    if (s.rot && obj.rotation && (obj.rotation.x !== s.rot[0] || obj.rotation.y !== s.rot[1] || obj.rotation.z !== s.rot[2])) {
      mutated = true;
      obj.rotation.set(s.rot[0], s.rot[1], s.rot[2], s.rot[3]);
    }
    if (s.scale && obj.scale && (obj.scale.x !== s.scale[0] || obj.scale.y !== s.scale[1] || obj.scale.z !== s.scale[2])) {
      mutated = true;
      obj.scale.set(s.scale[0], s.scale[1], s.scale[2]);
    }
    const mat = obj.material && !Array.isArray(obj.material) ? obj.material : null;
    if (s.matColor !== null && mat?.color?.isColor && mat.color.getHex() !== s.matColor) {
      mutated = true;
      mat.color.setHex(s.matColor);
    }
    if (s.matEmissive !== null && mat?.emissive?.isColor && mat.emissive.getHex() !== s.matEmissive) {
      mutated = true;
      mat.emissive.setHex(s.matEmissive);
    }
  }
  if (snap.selected && typeof sm.setSelection === 'function') {
    const nowSel = sm.getSelectedObjects?.() || [];
    if (nowSel.length !== snap.selected.length || snap.selected.some((o, i) => nowSel[i] !== o)) {
      mutated = true;
      sm.setSelection(snap.selected);
      sm.activeObject = snap.activeObject;
    }
  }
  return mutated;
}

export async function runWithReadOnlyGuard(tool, sceneManager, fn) {
  if (!tool.readOnly || !sceneManager) return await fn();
  const snap = captureSceneReadOnlySnapshot(sceneManager);
  const origExec = typeof sceneManager.executeCommand === 'function' ? sceneManager.executeCommand : null;
  let cmdBlocked = false;
  if (origExec) {
    sceneManager.executeCommand = () => {
      cmdBlocked = true;
      throw createRegistryError('E_PERMISSION', `readOnly tool "${tool.id}" cannot execute scene commands.`, '', tool.id);
    };
  }
  try {
    const out = await fn();
    if (detectAndRestoreReadOnlySnapshot(sceneManager, snap) || cmdBlocked) {
      throw createRegistryError('E_PERMISSION', `readOnly tool "${tool.id}" attempted to mutate scene state.`, '', tool.id);
    }
    return out;
  } catch (err) {
    detectAndRestoreReadOnlySnapshot(sceneManager, snap);
    throw err;
  } finally {
    if (origExec) sceneManager.executeCommand = origExec;
  }
}
