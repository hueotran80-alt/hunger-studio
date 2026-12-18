/**
 * Monotonic Turn-Epoch ownership controller for AI Copilot.
 * Separates active turn admission, cancellation/detachment (reentrancy-safe),
 * and owner-scoped cleanup across Model, Tool, Stream UI, and Runtime lifecycles.
 */
export function createTurnEpochController() {
  let nextEpoch = 0;
  let activeTurn = null;

  const beginTurn = () => {
    if (activeTurn !== null) return null;
    const epoch = ++nextEpoch;
    const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let aborted = false;
    let cancelledFinalized = false;
    let turnPlan = null;
    let runtime = null;
    let streamUi = null;

    const turn = {
      epoch,
      abortController,
      signal: abortController ? abortController.signal : null,
      isCurrent: () => activeTurn === turn,
      isActive: () => activeTurn === turn && !aborted && !abortController?.signal?.aborted,
      setTurnPlan: (plan) => {
        turnPlan = plan || null;
      },
      getTurnPlan: () => turnPlan,
      attachRuntime: (rt) => {
        runtime = rt || null;
      },
      attachStreamUi: (ui) => {
        streamUi = ui || null;
      },
      destroyStreamUi: () => {
        const ui = streamUi;
        streamUi = null;
        if (ui) {
          try { ui.destroy?.(); } catch (_) {}
        }
      },
      revokeCredentials: () => {
        try { turnPlan?.credentialRef?.revoke?.(); } catch (_) {}
      },
      stopRuntime: () => {
        const rt = runtime;
        runtime = null;
        if (rt) {
          try { rt.stop?.(); } catch (_) {}
        }
      },
      finalizeCancel: () => {
        if (cancelledFinalized) return;
        cancelledFinalized = true;
        aborted = true;
        turn.revokeCredentials();
        turn.destroyStreamUi();
        turn.stopRuntime();
        if (abortController && !abortController.signal.aborted) {
          try { abortController.abort(); } catch (_) {}
        }
      },
      _markDetachedAbort: () => {
        aborted = true;
      },
    };

    activeTurn = turn;
    return turn;
  };

  /**
   * Atomically detaches the active turn BEFORE firing abort listeners,
   * so synchronous abort listeners that re-enter beginTurn() never collide
   * with the detached turn's cleanup.
   */
  const detachActive = () => {
    const prev = activeTurn;
    if (!prev) return null;
    activeTurn = null;
    prev._markDetachedAbort();
    return prev;
  };

  const finishTurn = (turn) => {
    if (!turn || activeTurn !== turn) return false;
    activeTurn = null;
    return true;
  };

  return {
    beginTurn,
    detachActive,
    finishTurn,
    getActiveTurn: () => activeTurn,
    hasActiveTurn: () => activeTurn !== null,
  };
}
