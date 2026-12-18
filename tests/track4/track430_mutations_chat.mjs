import { AICopilot } from '../../js/ai/ai-copilot.js';

class CrashBeforeDispatch extends AICopilot {
  async sendPrompt() { throw new Error('pre_dispatch_crash'); }
}

class DisabledAutoRun extends AICopilot {
  async handleUserSubmit() {
    const prev = this.settings.autoRunCode;
    this.settings.autoRunCode = false;
    try {
      return await super.handleUserSubmit();
    } finally {
      this.settings.autoRunCode = prev;
    }
  }
}

class SkipWorkerFetch extends AICopilot {
  async executeGeneratedCode() {
    this._lastExecutionError = { blocked: false, message: 'fetch failed', stack: 'TypeError: fetch failed' };
    return false;
  }
}

class NoDeltaCallback extends AICopilot {
  async _callProxyAPI(provider, prompt, images, hooks) {
    return super._callProxyAPI(provider, prompt, images, { ...hooks, onTextDelta: undefined });
  }
}

class WrongRejection extends AICopilot {
  async sendPrompt(prompt) {
    if (prompt.startsWith('B_')) return { ok: false, error: 'unrelated_failure' };
    return super.sendPrompt(prompt);
  }
}

class FailedTurn extends AICopilot {
  async sendPrompt(prompt) {
    const result = await super.sendPrompt(prompt);
    return result.aborted ? { ok: false, error: 'unexpected_cleanup_failure' } : result;
  }
}

class NonAbortingStop extends AICopilot {
  stopGeneration() {}
}

class LateFinallyClobbersActiveTurn extends AICopilot {
  constructor(opts) {
    super(opts);
    // Single-cause fault: finishTurn ignores activeTurn ownership so late A resets B's isGenerating.
    this._turnController.finishTurn = () => true;
  }
}

class LateStaleTurnWritesAfterB extends AICopilot {
  constructor(opts) {
    super(opts);
    // Single-cause fault: cancelled epoch-1 turn stays active and writes late A output after B settles.
    const origBegin = this._turnController.beginTurn;
    this._turnController.beginTurn = () => {
      const turn = origBegin();
      if (turn && turn.epoch === 1) {
        turn.isActive = () => true;
      }
      return turn;
    };
  }
  async _callProxyAPI(provider, prompt, images, hooks, callOpts) {
    try {
      return await super._callProxyAPI(provider, prompt, images, hooks, callOpts);
    } catch (err) {
      if (err?.code === 'E_ABORTED' && String(prompt).includes('Prompt_A')) {
        return { explanation: 'A_LATE_AFTER_B', code: null };
      }
      throw err;
    }
  }
}

export function buildChatMutations() {
  const cases = [];
  function copilot(id, target, AICopilot, status, reason, deps = {}) {
    cases.push({ id, target, deps: { AICopilot, ...deps }, status, reason });
  }
  copilot('M05', 'CHAT-SSE-02', CrashBeforeDispatch, 'ERROR', /^Error: pre_dispatch_crash$/);
  // Keep the real raw streaming path, removing only the callback in place of the bridge.
  copilot('M06', 'CHAT-SSE-02', NoDeltaCallback, 'FAIL', /Bridged SSE preserved stream=true but dropped onTextDelta callbacks/,
    { installToolCalling: async () => {} });
  copilot('M06', 'CHAT-SSE-02', AICopilot, 'FAIL', /Malformed request body.stream type: "invalid"/, {
    installToolCalling: async copilot => {
      copilot._callProxyAPI = async () => {
        await fetch('/api/ai/chat', { method: 'POST', body: JSON.stringify({
          stream: 'invalid', messages: [{ role: 'user', content: 'hello' }],
        }) }).then(r => r.json());
        return { explanation: 'NonStreamJSON_OK' };
      };
    },
  });
  copilot('M07', 'CHAT-ISO-01', DisabledAutoRun, 'FAIL', /^autoRunCode=true must invoke executeGeneratedCode/);
  copilot('M08', 'CHAT-ISO-01', SkipWorkerFetch, 'FAIL', /^autoRunCode=true neither created RawChatCube nor attempted copilot-exec-worker\.js/);

  function inventory(id, mutate, reason) {
    cases.push({ id, target: 'chat inventory', mutate, status: 'ERROR', reason });
  }
  inventory('M09', probes => probes.filter(p => p.id !== 'STAT-SKILL-01'), /Missing expected inventory ID.*STAT-SKILL-01/);
  inventory('M10', probes => [...probes, probes[0]], /Duplicate inventory ID.*CHAT-SSE-01/);
  inventory('M10', probes => probes.map(p => p.id === 'POS-CTRL-01' ? { ...p, id: 'POS-CTRL-99' } : p),
    /Missing expected inventory ID.*POS-CTRL-01/);
  inventory('M10', probes => [...probes, { ...probes[0], id: 'EXTRA' }], /Unexpected inventory ID.*EXTRA/);
  for (const [field, value] of Object.entries({
    phase: '4.9.9', suite: 'sse', category: 'wrong', classification: 'static', expectRed: true,
  })) {
    inventory('M11', probes => probes.map(p => p.id === 'CHAT-SSE-01' ? { ...p, [field]: value } : p),
      new RegExp('Inventory metadata drift for CHAT-SSE-01[.]' + field + ':'));
  }
  copilot('M16', 'CHAT-SSE-01', NoDeltaCallback, 'FAIL', /^First token must arrive at UI callback/);
  copilot('M16', 'CHAT-MCP-01', NoDeltaCallback, 'FAIL', /^Client never received first SSE token via onTextDelta/);
  copilot('M17', 'CHAT-CONC-01a', NonAbortingStop, 'FAIL', /^Expected A aborted=true, got .*Late_NonCoop_A/,
    { conc01aLateTransport: true });
  copilot('M17', 'CHAT-CONC-01b', WrongRejection, 'FAIL', /Wrong rejection for overlapping prompt/);
  for (const target of ['CHAT-CONC-01b', 'CHAT-CONC-02']) {
    copilot('M17', target, FailedTurn, 'FAIL', /Expected aborted turn.*unexpected_cleanup_failure/);
  }
  copilot('M18', 'CHAT-CONC-02', LateFinallyClobbersActiveTurn, 'FAIL',
    /M18: A finally reset isGenerating while B active.*"isGeneratingAfterASettle":false/, { conc02SettlePhase: 'during_b' });
  copilot('M19', 'CHAT-CONC-02', LateStaleTurnWritesAfterB, 'FAIL',
    /M19: late A mutated UI[/]history.*botMsgsAfterLateA.*Response_B.*A_LATE_AFTER_B.*turnsAfterLateA.*Response_B.*A_LATE_AFTER_B/, { conc02SettlePhase: 'after_b' });
  return cases;
}
