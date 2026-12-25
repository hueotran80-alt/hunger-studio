/**
 * Inspector Lazy-Tab Loader & P1-03 Readiness Contract.
 * Ensures Agent/UI callers resolve ONLY when the exact requested tab for the
 * exact object & render generation is genuinely loaded, mounted, and visible.
 */
import { escapeHtml } from '../../core/escape-html.js';
import { t } from '../../core/i18n.js';

export const VALID_TABS = new Set(['tool', 'world', 'object', 'modifier', 'material', 'armature', 'data']);

export const DEFAULT_TAB_LOADERS = {
  material: () => import('./material-tab.js'),
  modifier: () => import('./modifier-tab.js'),
  armature: () => import('./armature-tab.js'),
  data: () => import('./data-tab.js'),
};

export function makeReadinessError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function isInspectorVisible(insp) {
  if (insp._disposed || !insp.container || !insp.contentBody) return false;
  if (insp.container.isConnected === false || insp.contentBody.isConnected === false) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let el = insp.container;
    while (el && el.nodeType === 1) {
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      el = el.parentElement;
    }
  }
  return true;
}

export function stampInspectorReadiness(insp, status, generation, error = null) {
  const objectUuid = insp.targetObject?.uuid || null;
  insp._readyState = { tab: insp.activeTab, objectUuid, generation, status, error };
  if (insp.contentBody?.dataset) {
    insp.contentBody.dataset.inspectorTab = insp.activeTab;
    insp.contentBody.dataset.inspectorGen = String(generation);
    insp.contentBody.dataset.inspectorObjectUuid = objectUuid || '';
    insp.contentBody.dataset.inspectorTabReady = status === 'ready' ? 'true' : 'false';
    if (status === 'error') insp.contentBody.dataset.inspectorTabError = 'true';
    else delete insp.contentBody.dataset.inspectorTabError;
  }
  notifyInspectorReadyWaiters(insp);
}

export function notifyInspectorReadyWaiters(insp) {
  if (!insp._readyWaiters || insp._readyWaiters.size === 0) return;
  for (const check of [...insp._readyWaiters]) {
    try { check(); } catch (_) {}
  }
}

export function loadInspectorTabModule(insp, tabName) {
  if (insp._loadedTabs.has(tabName)) {
    return Promise.resolve(insp._loadedTabs.get(tabName));
  }
  if (insp._tabLoadPromises.has(tabName)) {
    return insp._tabLoadPromises.get(tabName);
  }
  const loader = insp._tabLoaders[tabName];
  if (typeof loader !== 'function') {
    return Promise.reject(makeReadinessError('E_NOT_FOUND', `No lazy loader registered for tab '${tabName}'`));
  }
  const promise = Promise.resolve()
    .then(() => loader())
    .then((mod) => {
      if (!mod || typeof mod.renderTab !== 'function') {
        throw makeReadinessError('E_LOAD_FAILED', `Inspector tab '${tabName}' module missing renderTab()`);
      }
      insp._loadedTabs.set(tabName, mod);
      insp._tabLoadPromises.delete(tabName);
      return mod;
    })
    .catch((err) => {
      // Never cache rejected promises so retries recover cleanly.
      insp._tabLoadPromises.delete(tabName);
      throw err;
    });
  insp._tabLoadPromises.set(tabName, promise);
  return promise;
}

export function renderInspectorLazyTab(insp, tabName, generation) {
  const cached = insp._loadedTabs.get(tabName);
  if (cached) {
    const pending = cached.renderTab(insp);
    if (pending?.then) {
      stampInspectorReadiness(insp, 'loading', generation);
      pending.then(() => {
        if (insp._disposed || insp._renderGeneration !== generation || insp.activeTab !== tabName) return;
        insp._applySimpleModeVisibility();
        stampInspectorReadiness(insp, 'ready', generation);
      });
      return;
    }
    insp._applySimpleModeVisibility();
    stampInspectorReadiness(insp, 'ready', generation, null);
    return;
  }

  const expectedUuid = insp.targetObject?.uuid || null;
  const loadingEl = document.createElement('div');
  loadingEl.className = 'inspector-tab-loading';
  loadingEl.setAttribute('role', 'status');
  loadingEl.setAttribute('aria-busy', 'true');
  loadingEl.textContent = t('insp.loadingTab', 'Loading panel…');
  insp.contentBody.appendChild(loadingEl);
  stampInspectorReadiness(insp, 'loading', generation, null);

  loadInspectorTabModule(insp, tabName).then(() => {
    if (insp._disposed) return;
    if (insp._renderGeneration !== generation) return;
    if (insp.activeTab !== tabName) return;
    if ((insp.targetObject?.uuid || null) !== expectedUuid) return;
    if (!insp.contentBody || insp.contentBody.isConnected === false) {
      notifyInspectorReadyWaiters(insp);
      return;
    }
    insp.render();
  }).catch((err) => {
    if (insp._disposed || insp._renderGeneration !== generation || insp.activeTab !== tabName) {
      notifyInspectorReadyWaiters(insp);
      return;
    }
    if ((insp.targetObject?.uuid || null) !== expectedUuid) {
      notifyInspectorReadyWaiters(insp);
      return;
    }
    if (insp.contentBody && insp.contentBody.isConnected !== false) {
      loadingEl.remove();
      const errBox = document.createElement('div');
      errBox.className = 'inspector-tab-error';
      errBox.setAttribute('role', 'alert');
      errBox.innerHTML = `
        <div>${escapeHtml(t('insp.tabLoadFailed', 'Failed to load panel'))}: ${escapeHtml(err?.message || String(err))}</div>
        <button type="button" class="blender-btn" id="btn-insp-retry-tab">${escapeHtml(t('common.retry', 'Retry'))}</button>
      `;
      errBox.querySelector('#btn-insp-retry-tab')?.addEventListener('click', () => {
        insp.render();
      });
      insp.contentBody.appendChild(errBox);
    }
    stampInspectorReadiness(insp, 'error', generation, err);
  });
}

export function waitForInspectorReady(insp, { tab = insp.activeTab, objectUuid = insp.targetObject?.uuid || null, timeoutMs = 8000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;

    const finish = (fn, val) => {
      if (done) return;
      done = true;
      insp._readyWaiters.delete(evaluate);
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      fn(val);
    };

    const onAbort = () => finish(reject, makeReadinessError('E_ABORTED', `Waiting for Inspector tab '${tab}' was aborted`));

    const evaluate = () => {
      if (done) return;
      if (signal?.aborted) return onAbort();
      if (!isInspectorVisible(insp)) {
        return finish(reject, makeReadinessError('E_PANEL_CLOSED', `Inspector panel closed before tab '${tab}' became ready`));
      }
      if (insp.activeTab !== tab) {
        return finish(reject, makeReadinessError('E_TAB_SUPERSEDED', `Inspector tab '${tab}' was superseded by '${insp.activeTab}'`));
      }
      const liveUuid = insp.targetObject?.uuid || null;
      if (objectUuid !== null && liveUuid !== objectUuid) {
        return finish(reject, makeReadinessError('E_SELECTION_CHANGED', `Selection changed while loading Inspector tab '${tab}'`));
      }
      const st = insp._readyState;
      if (st.tab === tab && st.status === 'error') {
        return finish(reject, makeReadinessError('E_LOAD_FAILED', st.error?.message || `Failed to load Inspector tab '${tab}'`));
      }
      if (
        st.tab === tab &&
        st.status === 'ready' &&
        st.generation === insp._renderGeneration &&
        insp.contentBody?.dataset?.inspectorTab === tab &&
        insp.contentBody?.dataset?.inspectorTabReady === 'true' &&
        insp.contentBody?.dataset?.inspectorGen === String(insp._renderGeneration)
      ) {
        return finish(resolve, {
          ok: true,
          tab,
          objectUuid: liveUuid,
          generation: insp._renderGeneration,
        });
      }
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    insp._readyWaiters.add(evaluate);
    timer = setTimeout(() => {
      if (!isInspectorVisible(insp)) {
        finish(reject, makeReadinessError('E_PANEL_CLOSED', `Inspector panel closed before tab '${tab}' became ready`));
        return;
      }
      finish(reject, makeReadinessError('E_TIMEOUT', `Inspector tab '${tab}' did not become ready within ${timeoutMs}ms`));
    }, timeoutMs);

    evaluate();
  });
}

export async function openInspectorTabAndWait(insp, tabName, { objectUuid = null, timeoutMs = 8000, signal = null } = {}) {
  if (!VALID_TABS.has(tabName)) {
    throw makeReadinessError('E_NOT_FOUND', `Unknown Inspector tab '${tabName}'`);
  }
  if (signal?.aborted) {
    throw makeReadinessError('E_ABORTED', `Opening Inspector tab '${tabName}' was aborted`);
  }
  if (!isInspectorVisible(insp)) {
    throw makeReadinessError('E_PANEL_CLOSED', `Inspector panel is closed or hidden while opening '${tabName}'`);
  }
  const currentUuid = insp.targetObject?.uuid || null;
  if (objectUuid && currentUuid !== objectUuid) {
    throw makeReadinessError('E_SELECTION_CHANGED', `Expected object '${objectUuid}', got '${currentUuid || 'none'}'`);
  }
  const expectedUuid = objectUuid ?? currentUuid;
  insp.openTab(tabName);
  return waitForInspectorReady(insp, { tab: tabName, objectUuid: expectedUuid, timeoutMs, signal });
}
