/**
 * @file mutation-guard.js
 * @description Epoch/revocation barrier and txMode helpers preventing late async callbacks
 * or cancelled operations from mutating the scene after rollback or timeout.
 */

export const VALID_TX_MODES = Object.freeze(['none', 'shallow', 'deep', 'delta', 'staged', 'external']);

const sceneWriteLeases = new WeakMap();

export function getActiveSceneWriteLease(sceneManager) {
  if (!sceneManager || typeof sceneManager !== 'object') return null;
  return sceneWriteLeases.get(sceneManager) || null;
}

function makeSceneLeaseError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function installSceneLease(sceneManager, { kind = 'agent', label = 'scene', ownerToken = null, isUnwinding = null } = {}) {
  const token = ownerToken || Symbol(label);
  let settledResolve = null;
  const settled = new Promise((resolve) => { settledResolve = resolve; });
  let released = false;
  let manualUnwinding = false;
  const lease = {
    ownerToken: token,
    kind,
    label,
    settled,
    markUnwinding() {
      manualUnwinding = true;
    },
    isUnwinding() {
      if (released) return true;
      if (manualUnwinding) return true;
      return typeof isUnwinding === 'function' ? Boolean(isUnwinding()) : false;
    },
    release() {
      if (released) return;
      released = true;
      if (sceneWriteLeases.get(sceneManager) === lease) {
        sceneWriteLeases.delete(sceneManager);
      }
      settledResolve?.();
    },
  };
  sceneWriteLeases.set(sceneManager, lease);
  return lease;
}

export function tryAcquireSceneWriteLeaseSync(sceneManager, opts = {}) {
  if (!sceneManager || typeof sceneManager !== 'object') {
    return { acquired: false, ownerToken: opts.ownerToken || Symbol(opts.label || 'scene'), lease: null, release() {} };
  }
  const existing = sceneWriteLeases.get(sceneManager);
  if (existing) {
    if (opts.ownerToken && existing.ownerToken === opts.ownerToken) {
      return { acquired: false, ownerToken: existing.ownerToken, lease: existing, release() {} };
    }
    throw makeSceneLeaseError('E_TX_CONFLICT', `Another ${existing.kind} scene transaction currently holds the SceneManager.`);
  }
  const lease = installSceneLease(sceneManager, opts);
  return { acquired: true, ownerToken: lease.ownerToken, lease, release: () => lease.release() };
}

export async function acquireSceneWriteLease(sceneManager, {
  kind = 'agent',
  label = 'scene',
  ownerToken = null,
  signal = null,
  waitUnwindingMs = 5000,
  isUnwinding = null,
} = {}) {
  if (signal?.aborted) {
    throw makeSceneLeaseError(signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED', 'Operation cancelled before acquiring scene lock.');
  }
  if (!sceneManager || typeof sceneManager !== 'object') {
    return { acquired: false, ownerToken: ownerToken || Symbol(label), lease: null, release() {} };
  }
  const deadlineAt = Date.now() + Math.max(0, Number(waitUnwindingMs) || 0);
  while (true) {
    if (signal?.aborted) {
      throw makeSceneLeaseError(signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED', 'Operation cancelled while waiting for scene lock.');
    }
    const existing = sceneWriteLeases.get(sceneManager);
    if (!existing) {
      const lease = installSceneLease(sceneManager, { kind, label, ownerToken, isUnwinding });
      return { acquired: true, ownerToken: lease.ownerToken, lease, release: () => lease.release() };
    }
    if (ownerToken && existing.ownerToken === ownerToken) {
      return { acquired: false, ownerToken: existing.ownerToken, lease: existing, release() {} };
    }
    if (!existing.isUnwinding()) {
      throw makeSceneLeaseError('E_TX_CONFLICT', `Another ${existing.kind} scene transaction currently holds the SceneManager.`);
    }
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      throw makeSceneLeaseError('E_TX_CONFLICT', 'Previous scene transaction did not finish unwinding in time.');
    }
    let timer = null;
    let onAbort = null;
    try {
      await Promise.race([
        existing.settled,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(makeSceneLeaseError('E_TX_CONFLICT', 'Previous scene transaction did not finish unwinding in time.')), remaining);
        }),
        ...(signal ? [new Promise((_, reject) => {
          onAbort = () => reject(makeSceneLeaseError(signal?.reason?.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_CANCELLED', 'Operation cancelled while waiting for scene lock.'));
          signal.addEventListener('abort', onAbort, { once: true });
        })] : []),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
}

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
  ownerToken: providedOwnerToken = null,
} = {}) {
  let revoked = false;
  let revokeReason = null;
  const ownerToken = typeof providedOwnerToken === 'symbol' ? providedOwnerToken : Symbol(requestId || label);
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
