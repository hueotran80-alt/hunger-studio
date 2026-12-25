/**
 * @file agent-registry-sync.js
 * @description Shared production registration helper binding AgentAPI tools to CommandRegistry
 * with explicit policy metadata and per-request execution context forwarding.
 */
import { getPolicyByAgentMethod } from './mcp-catalog.js';

export async function syncAgentToolsToRegistry({ commandRegistry, sceneManager = null, agent }) {
  if (!agent || !commandRegistry) return 0;
  commandRegistry.setRuntime({
    sceneManager: sceneManager || null,
    txManager: agent._tx || null,
    agent,
  });

  let raw = [];
  try {
    if (typeof agent._registryDefinitions === 'function') {
      raw = agent._registryDefinitions();
    } else if (typeof agent.docs?.all === 'function') {
      const res = await agent.docs.all();
      raw = Array.isArray(res) ? res : (Array.isArray(res?.data) ? res.data : []);
    }
  } catch (_) { raw = []; }

  const resolveMethod = (methodId) => {
    const parts = String(methodId || '').split('.');
    let parent = agent;
    for (let i = 0; i < parts.length - 1; i += 1) {
      parent = parent?.[parts[i]];
      if (!parent) return null;
    }
    const fn = parent?.[parts[parts.length - 1]];
    return typeof fn === 'function' ? fn.bind(parent) : null;
  };

  let registered = 0;
  const yieldSlice = () => (
    globalThis.scheduler?.postTask
      ? globalThis.scheduler.postTask(() => {}, { priority: 'background' })
      : new Promise(resolve => setTimeout(resolve, 0))
  );
  for (const def of raw) {
    if (def?.kind && def.kind !== 'api') continue;
    const id = def?.toolId || def?.id;
    if (!id) continue;
    const fn = resolveMethod(id);
    if (!fn) continue;
    const catalogPolicy = getPolicyByAgentMethod(id);
    const isPublic = typeof agent._invokeWithContext === 'function' && Boolean(catalogPolicy)
      && def.agentCallable !== false && def.browserOnly !== true && catalogPolicy.public === true;
    const isReadOnly = catalogPolicy ? Boolean(catalogPolicy.readOnly) : false;
    const isDestructive = catalogPolicy ? Boolean(catalogPolicy.destructive) : Boolean(def.requiresConfirm);
    commandRegistry.registerTool({
      id,
      description: def.overview || def.summary || def.description || '',
      params: Array.isArray(def.params) ? def.params : [],
      public: isPublic,
      readOnly: isReadOnly && !isDestructive,
      destructive: isDestructive,
      requireConfirm: catalogPolicy ? Boolean(catalogPolicy.requireConfirm) : Boolean(def.requiresConfirm),
      txMode: catalogPolicy ? catalogPolicy.txMode : 'shallow',
      externalSideEffect: catalogPolicy ? Boolean(catalogPolicy.externalSideEffect) : false,
      timeoutMs: catalogPolicy ? catalogPolicy.defaultMs : 20000,
      maxTimeoutMs: catalogPolicy ? catalogPolicy.maxMs : 120000,
      source: 'agent',
      handler: (args = [], execCtx = null) => {
        const callArgs = Array.isArray(args) ? args : [args];
        if (typeof agent._invokeWithContext === 'function') {
          return agent._invokeWithContext(id, callArgs, execCtx);
        }
        return fn(...callArgs);
      },
    }, { replace: true, trustedReadOnly: true });
    registered += 1;
    if (registered % 35 === 0 && typeof window !== 'undefined') {
      await yieldSlice();
    }
  }
  return registered;
}
