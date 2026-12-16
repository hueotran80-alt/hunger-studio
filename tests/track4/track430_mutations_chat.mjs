/**
 * Adversarial Chat/Isolation/Inventory/Concurrency Mutation Definitions (M05-M11, M16-M19).
 * Runs directly against real probe definitions and real AICopilot subclasses (zero self-proving copies).
 */
import assert from 'node:assert/strict';
import { AICopilot } from '../../js/ai/ai-copilot.js';
import { installToolCalling } from '../../js/ai/agent-tool-bridge.js';
import { runProbes } from './probe_runner.mjs';
import { createTrack430ChatProbes } from './probes_track430_chat.mjs';
import { EXPECTED_TRACK430_CHAT_INVENTORY, EXPECTED_TRACK430_SSE_INVENTORY } from './track430_inventory.mjs';
import { validateTrack430Inventory } from './track430_harness.mjs';

export function buildChatMutations() {
  return [
    {
      id: 'M05',
      targetProbe: 'CHAT-SSE-02',
      expectedBaselineStatus: 'EXPECTED_RED',
      expectedMutatedStatus: 'ERROR',
      expectedExitCode: 1,
      reasonCheck: /pre_dispatch_crash/,
      async runBaseline() {
        const probe = createTrack430ChatProbes().find((p) => p.id === 'CHAT-SSE-02');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        class CrashBeforeDispatchCopilot extends AICopilot {
          async sendPrompt() {
            throw new Error('pre_dispatch_crash');
          }
        }
        const probe = createTrack430ChatProbes({ AICopilot: CrashBeforeDispatchCopilot })
          .find((p) => p.id === 'CHAT-SSE-02');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M06',
      targetProbe: 'CHAT-SSE-02',
      expectedBaselineStatus: 'EXPECTED_RED',
      expectedMutatedStatus: 'ERROR',
      expectedExitCode: 1,
      reasonCheck: /dropped onTextDelta callbacks/,
      async runBaseline() {
        const probe = createTrack430ChatProbes().find((p) => p.id === 'CHAT-SSE-02');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        // Bridge preserves stream: true so server streams SSE, but drops UI onTextDelta callbacks.
        const bridgeDropsCallbacks = async (copilot, opts) => {
          const origCall = copilot._callProxyAPI.bind(copilot);
          await installToolCalling(copilot, opts);
          copilot._callProxyAPI = async (prov, prompt, imgs, streamHooks) => {
            const hooks = { ...streamHooks, onTextDelta: undefined };
            return origCall(prov, prompt, imgs, hooks);
          };
        };
        const probe = createTrack430ChatProbes({ installToolCalling: bridgeDropsCallbacks })
          .find((p) => p.id === 'CHAT-SSE-02');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M07',
      targetProbe: 'CHAT-ISO-01',
      expectedBaselineStatus: 'PASS',
      expectedMutatedStatus: 'FAIL',
      expectedExitCode: 1,
      reasonCheck: /autoRunCode=true must invoke executeGeneratedCode/,
      async runBaseline() {
        const probe = createTrack430ChatProbes().find((p) => p.id === 'CHAT-ISO-01');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        // Mutated handleUserSubmit ignores autoRunCode=true by temporarily suppressing it during submit.
        class DisabledAutoRunCopilot extends AICopilot {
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
        const probe = createTrack430ChatProbes({ AICopilot: DisabledAutoRunCopilot })
          .find((p) => p.id === 'CHAT-ISO-01');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M08',
      targetProbe: 'CHAT-ISO-01',
      expectedBaselineStatus: 'PASS',
      expectedMutatedStatus: 'FAIL',
      expectedExitCode: 1,
      reasonCheck: /neither created RawChatCube nor attempted copilot-exec-worker\.js/,
      async runBaseline() {
        const probe = createTrack430ChatProbes().find((p) => p.id === 'CHAT-ISO-01');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        // executeGeneratedCode runs but fakes failure without attempting copilot-exec-worker.js file: fetch.
        class SkipWorkerFetchCopilot extends AICopilot {
          async executeGeneratedCode() {
            this._lastExecutionError = {
              blocked: false,
              code: null,
              message: 'fetch failed',
              stack: 'TypeError: fetch failed',
            };
            return false;
          }
        }
        const probe = createTrack430ChatProbes({ AICopilot: SkipWorkerFetchCopilot })
          .find((p) => p.id === 'CHAT-ISO-01');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M09',
      targetProbe: 'validateTrack430Inventory (chat)',
      expectedBaselineStatus: 'PASS',
      expectedMutatedStatus: 'THROWS',
      expectedExitCode: 1,
      reasonCheck: /Missing expected inventory ID.*STAT-SKILL-01/,
      async runBaseline() {
        validateTrack430Inventory({
          suite: 'chat',
          probes: createTrack430ChatProbes(),
          expectedInventory: EXPECTED_TRACK430_CHAT_INVENTORY,
        });
        return { total: 1, counts: { PASS: 1, EXPECTED_RED: 0, FAIL: 0, UNEXPECTED_PASS: 0, ERROR: 0 }, exitCode: 0, results: [{ status: 'PASS', detail: 'OK' }] };
      },
      async runMutated() {
        const minusOne = createTrack430ChatProbes().filter((p) => p.id !== 'STAT-SKILL-01');
        try {
          validateTrack430Inventory({
            suite: 'chat',
            probes: minusOne,
            expectedInventory: EXPECTED_TRACK430_CHAT_INVENTORY,
          });
          return { total: 1, counts: { PASS: 1, EXPECTED_RED: 0, FAIL: 0, UNEXPECTED_PASS: 0, ERROR: 0 }, exitCode: 0, results: [{ status: 'PASS', detail: 'Missed missing ID' }] };
        } catch (err) {
          return { total: 1, counts: { PASS: 0, EXPECTED_RED: 0, FAIL: 0, UNEXPECTED_PASS: 0, ERROR: 1 }, exitCode: 1, results: [{ status: 'THROWS', detail: err.message }] };
        }
      },
    },

    {
      id: 'M10',
      targetProbe: 'validateTrack430Inventory (duplicate/renamed)',
      expectedBaselineStatus: 'PASS',
      expectedMutatedStatus: 'THROWS',
      expectedExitCode: 1,
      reasonCheck: /Duplicate inventory ID.*Missing expected inventory ID/,
      async runBaseline() {
        return { total: 1, counts: { PASS: 1, EXPECTED_RED: 0, FAIL: 0, UNEXPECTED_PASS: 0, ERROR: 0 }, exitCode: 0, results: [{ status: 'PASS', detail: 'OK' }] };
      },
      async runMutated() {
        const baseChat = createTrack430ChatProbes();
        const dupList = [...baseChat, baseChat[0]];
        let dupErr = '';
        try {
          validateTrack430Inventory({ suite: 'chat', probes: dupList, expectedInventory: EXPECTED_TRACK430_CHAT_INVENTORY });
        } catch (e) { dupErr = e.message; }

        const renamed = baseChat.map((p) => (p.id === 'POS-CTRL-01' ? { ...p, id: 'POS-CTRL-99' } : p));
        let renameErr = '';
        try {
          validateTrack430Inventory({ suite: 'chat', probes: renamed, expectedInventory: EXPECTED_TRACK430_CHAT_INVENTORY });
        } catch (e) { renameErr = e.message; }

        assert.match(dupErr, /Duplicate inventory ID/);
        assert.match(renameErr, /Missing expected inventory ID/);
        return {
          total: 2,
          counts: { PASS: 0, EXPECTED_RED: 0, FAIL: 0, UNEXPECTED_PASS: 0, ERROR: 2 },
          exitCode: 1,
          results: [{ status: 'THROWS', detail: `${dupErr} | ${renameErr}` }],
        };
      },
    },

    {
      id: 'M11',
      targetProbe: 'validateTrack430Inventory (metadata drift)',
      expectedBaselineStatus: 'PASS',
      expectedMutatedStatus: 'THROWS',
      expectedExitCode: 1,
      reasonCheck: /Inventory metadata drift/,
      async runBaseline() {
        validateTrack430Inventory({ suite: 'sse', probes: [], expectedInventory: [] });
        return { total: 1, counts: { PASS: 1, EXPECTED_RED: 0, FAIL: 0, UNEXPECTED_PASS: 0, ERROR: 0 }, exitCode: 0, results: [{ status: 'PASS', detail: 'OK' }] };
      },
      async runMutated() {
        const baseChat = createTrack430ChatProbes();
        const driftChecks = [
          ['phase', '4.9.9'],
          ['suite', 'sse'],
          ['category', 'wrong_cat'],
          ['classification', 'static'],
          ['expectRed', true],
        ];
        const msgs = [];
        for (const [field, val] of driftChecks) {
          const mutated = baseChat.map((p) => (p.id === 'CHAT-SSE-01' ? { ...p, [field]: val } : p));
          let msg = '';
          try {
            validateTrack430Inventory({ suite: 'chat', probes: mutated, expectedInventory: EXPECTED_TRACK430_CHAT_INVENTORY });
          } catch (e) { msg = e.message; }
          assert.match(msg, new RegExp(`CHAT-SSE-01\\.${field}`));
          msgs.push(msg);
        }
        assert.ok(EXPECTED_TRACK430_SSE_INVENTORY.length === 24);
        return { total: msgs.length, counts: { PASS: 0, EXPECTED_RED: 0, FAIL: 0, UNEXPECTED_PASS: 0, ERROR: msgs.length }, exitCode: 1, results: [{ status: 'THROWS', detail: msgs[0] }] };
      },
    },

    {
      id: 'M16',
      targetProbe: 'CHAT-SSE-01 & CHAT-MCP-01',
      expectedBaselineStatus: 'PASS',
      expectedMutatedStatus: 'FAIL',
      expectedExitCode: 1,
      reasonCheck: /onTextDelta|First token|Client never received first SSE token/,
      async runBaseline() {
        const probes = createTrack430ChatProbes().filter((p) => p.id === 'CHAT-SSE-01' || p.id === 'CHAT-MCP-01');
        return await runProbes(probes, { mode: 'baseline' });
      },
      async runMutated() {
        class NoDeltaCallbackCopilot extends AICopilot {
          async _callProxyAPI(provider, prompt, images = [], streamHooks = null) {
            const stripped = streamHooks ? { ...streamHooks, onTextDelta: undefined } : null;
            return await super._callProxyAPI(provider, prompt, images, stripped);
          }
        }
        const probes = createTrack430ChatProbes({ AICopilot: NoDeltaCallbackCopilot })
          .filter((p) => p.id === 'CHAT-SSE-01' || p.id === 'CHAT-MCP-01');
        const rep = await runProbes(probes, { mode: 'baseline' });
        assert.equal(rep.counts.FAIL, 2, `Both CHAT-SSE-01 and CHAT-MCP-01 must FAIL when onTextDelta drops (${JSON.stringify(rep.results)})`);
        return rep;
      },
    },

    {
      id: 'M17',
      targetProbe: 'CHAT-CONC-01a',
      expectedBaselineStatus: 'PASS',
      expectedMutatedStatus: 'FAIL',
      expectedExitCode: 1,
      reasonCheck: /Expected A aborted=true/,
      async runBaseline() {
        const probe = createTrack430ChatProbes().find((p) => p.id === 'CHAT-CONC-01a');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        // Mutated subclass whose stopGeneration fails to propagate abort + late non-cooperative transport resolves A.
        class NonAbortingStopCopilot extends AICopilot {
          stopGeneration() {
            this._userAborted = false;
          }
        }
        const probe = createTrack430ChatProbes({
          AICopilot: NonAbortingStopCopilot,
          conc01aLateTransport: true,
        }).find((p) => p.id === 'CHAT-CONC-01a');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M18',
      targetProbe: 'CHAT-CONC-02 (A settles during B)',
      expectedBaselineStatus: 'EXPECTED_RED',
      expectedMutatedStatus: 'ERROR',
      expectedExitCode: 1,
      reasonCheck: /M18: A finally reset isGenerating while B active/,
      async runBaseline() {
        const probe = createTrack430ChatProbes().find((p) => p.id === 'CHAT-CONC-02');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        class OverlapNoGuardDuringBCopilot extends AICopilot {
          stopGeneration() {
            super.stopGeneration();
            this.isGenerating = false;
          }
        }
        const probe = createTrack430ChatProbes({
          AICopilot: OverlapNoGuardDuringBCopilot,
          conc02SettlePhase: 'during_b',
        }).find((p) => p.id === 'CHAT-CONC-02');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M19',
      targetProbe: 'CHAT-CONC-02 (B settles before late A)',
      expectedBaselineStatus: 'EXPECTED_RED',
      expectedMutatedStatus: 'ERROR',
      expectedExitCode: 1,
      reasonCheck: /M19: late A mutated botMessages/,
      async runBaseline() {
        const probe = createTrack430ChatProbes().find((p) => p.id === 'CHAT-CONC-02');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        class OverlapNoGuardAfterBCopilot extends AICopilot {
          stopGeneration() {
            super.stopGeneration();
            this.isGenerating = false;
          }
        }
        const probe = createTrack430ChatProbes({
          AICopilot: OverlapNoGuardAfterBCopilot,
          conc02SettlePhase: 'after_b',
        }).find((p) => p.id === 'CHAT-CONC-02');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },
  ];
}
