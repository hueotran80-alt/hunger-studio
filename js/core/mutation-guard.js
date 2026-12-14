/**
 * @file mutation-guard.js
 * @description Epoch/revocation barrier and txMode helpers preventing late async callbacks
 * or cancelled operations from mutating the scene after rollback or timeout.
 */

export const VALID_TX_MODES = Object.freeze(['none', 'shallow', 'deep', 'delta', 'staged', 'external']);

export function normalizeTxMode(txMode, { deep = false, readOnly = false } = {}) {
  if (readOnly) return 'none';
  if (txMode && VALID_TX_MODES.includes(txMode)) return txMode;
  return deep ? 'deep' : 'shallow';
}

export function createMutationGuard({
  txManager = null,
  signal = null,
  requestId = null,
  label = 'agent',
  txMode = 'shallow',
} = {}) {
  let revoked = false;
  let revokeReason = null;
  const ownerToken = Symbol(requestId || label);
  const startEpoch = txManager ? Number(txManager.epoch || 0) : 0;

  const isActive = () => {
    if (revoked || signal?.aborted) return false;
    if (txManager && txManager.activeOwnerToken && txManager.activeOwnerToken !== ownerToken) return false;
    if (txManager && !txManager.open && Number(txManager.epoch || 0) > startEpoch) return false;
    return true;
  };

  const assertActive = () => {
    if (isActive()) return true;
    const err = new Error(revokeReason || signal?.reason?.message || 'Mutation blocked: operation was cancelled or rolled back.');
    err.code = signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED';
    throw err;
  };

  const revoke = (reason = 'revoked') => {
    if (revoked) return;
    revoked = true;
    revokeReason = reason instanceof Error ? reason.message : String(reason || 'revoked');
    if (txManager && typeof txManager.abortBySignal === 'function' && signal) {
      try { txManager.abortBySignal(signal, revokeReason); } catch (_) {}
    }
  };

  let abortHandler = null;
  if (signal) {
    if (signal.aborted) {
      revoke(signal.reason || 'aborted');
    } else {
      abortHandler = () => revoke(signal.reason || 'aborted');
      signal.addEventListener('abort', abortHandler, { once: true });
    }
  }

  const guard = fn => {
    assertActive();
    const result = fn();
    assertActive();
    return result;
  };
  guard.isRevoked = () => revoked || Boolean(signal?.aborted);

  return {
    ownerToken,
    signal,
    txMode,
    get revoked() { return revoked; },
    isActive,
    assertActive,
    revoke,
    guard,
    dispose() {
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
        abortHandler = null;
      }
    },
  };
}
