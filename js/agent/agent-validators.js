/**
 * @file agent-validators.js
 * @description Shared strict argument & permission validators for AgentAPI domain adapters.
 * Keeps adapters DRY, consistent across Python/Edge/Browser, and fail-closed on bool/NaN coercion.
 */
import { AgentError } from './agent-core.js';

export function invalidArg(message, toolId = 'agent', hint = '') {
  throw new AgentError('E_INVALID_ARG', message, hint, toolId);
}

export function assertWritable(reqCtx, toolId, label = 'scene') {
  if (reqCtx?.execCtx?.readOnly) {
    throw new AgentError('E_PERMISSION', `readOnly context forbids mutating ${label} ("${toolId}").`, '', toolId);
  }
  reqCtx?.assertActive?.();
}

export function requireObject(value, label, toolId) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    invalidArg(`${label} must be an object.`, toolId);
  }
  return value;
}

export function requireString(value, label, toolId, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') invalidArg(`${label} must be a string.`, toolId);
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) invalidArg(`${label} must be a non-empty string.`, toolId);
  return trimmed;
}

export function requireBool(value, label, toolId, fallback = undefined) {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    invalidArg(`${label} must be a boolean.`, toolId);
  }
  if (typeof value !== 'boolean') invalidArg(`${label} must be a boolean.`, toolId);
  return value;
}

export function requireStrictInt(value, label, lo, hi, toolId, fallback = undefined) {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    invalidArg(`${label} must be an integer.`, toolId);
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    invalidArg(`${label} must be an integer.`, toolId);
  }
  if (lo !== undefined && value < lo) invalidArg(`${label} must be >= ${lo}.`, toolId);
  if (hi !== undefined && value > hi) invalidArg(`${label} must be <= ${hi}.`, toolId);
  return value;
}

export function requireFiniteNum(value, label, lo, hi, toolId, fallback = undefined) {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    invalidArg(`${label} must be a finite number.`, toolId);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    invalidArg(`${label} must be a finite number.`, toolId);
  }
  if (lo !== undefined && value < lo) invalidArg(`${label} must be >= ${lo}.`, toolId);
  if (hi !== undefined && value > hi) invalidArg(`${label} must be <= ${hi}.`, toolId);
  return value;
}

export function requireVec3(value, label, toolId) {
  if (Array.isArray(value)) {
    if (value.length !== 3 || value.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
      invalidArg(`${label} must be a [x, y, z] array of 3 finite numbers.`, toolId);
    }
    return [value[0], value[1], value[2]];
  }
  if (value && typeof value === 'object') {
    const { x, y, z } = value;
    if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number'
      || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      invalidArg(`${label} must have finite numeric x, y, z fields.`, toolId);
    }
    return [x, y, z];
  }
  invalidArg(`${label} must be a [x, y, z] array or {x, y, z} object.`, toolId);
}

export function requireEnum(value, allowed, label, toolId, fallback = undefined) {
  const v = value === undefined || value === null || value === '' ? fallback : value;
  if (typeof v !== 'string' || !allowed.includes(v)) {
    invalidArg(`Unsupported ${label} "${v}". Valid: ${allowed.join(', ')}.`, toolId);
  }
  return v;
}

export function normalizeDomainError(err, reqCtx, fallbackCode, toolId) {
  if (err instanceof AgentError) return err;
  if (err?.name === 'AbortError' || reqCtx?.execCtx?.signal?.aborted) {
    const reason = reqCtx?.execCtx?.signal?.reason;
    if (reason instanceof AgentError) return reason;
    return new AgentError('E_CANCELLED', err?.message || 'Operation cancelled.', '', toolId);
  }
  return new AgentError(fallbackCode, err?.message || String(err), '', toolId);
}
