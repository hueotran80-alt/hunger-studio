/**
 * Track 4.3.1B Raw Copilot E2E SSE Integrity Probes (SSE-B-07..12):
 * Real AICopilot (autoRunCode=true) + HTTP loopback + spied executeGeneratedCode.
 * Covers all 11 completion/error/malformed/0-byte/abort invariants:
 * - Positive controls ([DONE] & stop+EOF): execute=1, turns=2, bubble cleaned
 * - Failure modes (0-byte empty body, mixed malformed JSON, length/content_filter/unknown/conflict,
 *   event:error, late_error, stop_error, partial EOF, undispatched [DONE], user abort):
 *   ok=false, execute=0, turns=0, repair=0, failover=0, fallback=undefined, bubble cleaned.
 */
import assert from 'node:assert/strict';
import { defineProbe } from './probe_runner.mjs';
import { createBarrier, waitSettledWithin } from './fixtures_track430_sse.mjs';
import { withBrowserEnv, withMockLoopback, setupCopilot } from './fixtures_track431a2_dom.mjs';

const CODE_REPLY = '```javascript\nstudio.addCube({ name: "SseBox" });\n```';

function sseEvent(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

async function runRawSseTurn(deps, { chunks = [], onRequest = null, allowAutoFailover = true, abortAfterFirstChunk = false }) {
  let execCalls = 0;
  let bubbleDestroyed = 0;
  let bubbleCreated = 0;
  let result = null;
  let historyLen = -1;
  let requestCount = 0;
  let isGeneratingAfter = true;

  await withBrowserEnv({ origin: 'https://studio.example' }, async () => {
    const firstWritten = createBarrier();
    await withMockLoopback(async (req, res, state) => {
      const body = JSON.parse(req.rawBody);
      state.requests.push(body);
      if (onRequest) {
        await onRequest(req, res, state, firstWritten);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      for (const ch of chunks) {
        res.write(ch);
      }
      firstWritten.resolve();
      if (!abortAfterFirstChunk) res.end();
    }, async (srv) => {
      const { copilot, cleanup } = await setupCopilot('raw', deps, { provider: 'openai', autoRunCode: true });
      try {
        copilot.settings.autoRunCode = true;
        copilot.settings.allowAutoFailover = allowAutoFailover;
        copilot.serverCapabilities = { openai: true, gemini: true, custom: false };
        copilot.executeGeneratedCode = async () => {
          execCalls += 1;
          return true;
        };
        const origCreate = copilot._createStreamUiController.bind(copilot);
        copilot._createStreamUiController = () => {
          bubbleCreated += 1;
          const ctrl = origCreate();
          const origDestroy = ctrl.destroy;
          ctrl.destroy = () => {
            bubbleDestroyed += 1;
            return origDestroy();
          };
          return ctrl;
        };
        if (abortAfterFirstChunk) {
          const p = copilot.sendPrompt('Tạo một khối hộp');
          await waitSettledWithin(firstWritten.promise, 1000);
          copilot.stopGeneration();
          result = await p;
        } else {
          result = await copilot.sendPrompt('Tạo một khối hộp');
        }
        historyLen = copilot.conversationContext.turns.length;
        requestCount = srv.requests.length;
        isGeneratingAfter = Boolean(copilot.isGenerating);
      } finally {
        cleanup();
      }
    });
  });

  return { result, execCalls, historyLen, requestCount, bubbleCreated, bubbleDestroyed, isGeneratingAfter };
}

function assertCleanFailureOutcome(obs, label) {
  assert.equal(obs.result.ok, false, `${label}: must return ok=false`);
  assert.equal(obs.execCalls, 0, `${label}: executeGeneratedCode must be called 0 times (got ${obs.execCalls})`);
  assert.equal(obs.historyLen, 0, `${label}: conversationContext.turns must remain 0 (got ${obs.historyLen})`);
  assert.equal(obs.requestCount, 1, `${label}: must make 1 request (0 failover, 0 repair; got ${obs.requestCount})`);
  assert.equal(obs.result.fallback, undefined, `${label}: must NOT trigger local-3d/stem fallback`);
  assert.equal(obs.isGeneratingAfter, false, `${label}: isGenerating must reset to false`);
  assert.equal(obs.bubbleCreated, 1, `${label}: expected one live bubble`);
  assert.equal(obs.bubbleDestroyed, obs.bubbleCreated, `${label}: live stream bubble must be destroyed`);
}

export function createTrack431bE2eProbes(deps = {}) {
  return [
    defineProbe({
      id: 'SSE-B-07', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // Control 1: valid [DONE]
        const good = await runRawSseTurn(deps, {
          chunks: [
            sseEvent({ model: 'gpt-4o-mini', choices: [{ delta: { content: CODE_REPLY } }] }),
            'data: [DONE]\n\n',
          ],
        });
        assert.equal(good.result.ok, true, 'raw/good: [DONE] control must succeed');
        assert.equal(good.execCalls, 1, 'raw/good: executeGeneratedCode must run exactly once');
        assert.equal(good.historyLen, 2, 'raw/good: must commit exactly 1 user+assistant pair');
        assert.equal(good.requestCount, 1);
        assert.ok(good.bubbleDestroyed >= good.bubbleCreated, 'raw/good: live bubble must be cleaned');

        // Control 2: finish_reason:'stop' + clean EOF (no [DONE])
        const stop = await runRawSseTurn(deps, {
          chunks: [
            sseEvent({ model: 'gpt-4o-mini', choices: [{ delta: { content: CODE_REPLY }, finish_reason: 'stop' }] }),
          ],
        });
        assert.equal(stop.result.ok, true, 'raw/stop: finish_reason=stop + clean EOF control must succeed');
        assert.equal(stop.execCalls, 1, 'raw/stop: executeGeneratedCode must run exactly once');
        assert.equal(stop.historyLen, 2, 'raw/stop: must commit exactly 1 user+assistant pair');
        assert.equal(stop.requestCount, 1);
        deps.recordMode?.('SSE-B-07', 'raw', { evidence: true });
      },
    }),

    defineProbe({
      id: 'SSE-B-08', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // HTTP 200 text/event-stream with 0-byte empty body -> 0 exec, 0 commit, 0 failover, 0 local-3d fallback
        const zero = await runRawSseTurn(deps, { chunks: [] });
        assertCleanFailureOutcome(zero, 'raw/zero_byte_sse');
        const noBody = await runRawSseTurn(deps, { onRequest: async (_, res) => {
          res.writeHead(204, { 'Content-Type': 'text/event-stream' });
          res.end();
        } });
        assertCleanFailureOutcome(noBody, 'raw/null_body');
        await withBrowserEnv({}, async () => {
          const { copilot, cleanup } = await setupCopilot('raw', deps, { provider: 'openai', autoRunCode: true });
          const original = globalThis.fetch;
          let calls = 0;
          let executions = 0;
          try {
            copilot.executeGeneratedCode = async () => { executions++; return true; };
            globalThis.fetch = async () => {
              calls++;
              return new Response(new ReadableStream({ start(c) { c.error(new Error('stream broken')); } }),
                { headers: { 'Content-Type': 'text/event-stream' } });
            };
            const res = await copilot.sendPrompt('Tạo cái bàn');
            assert.equal(res.ok, false, 'raw/read_error: must reject before first byte');
            assert.equal(res.fallback, undefined);
            assert.equal(calls, 1);
            assert.equal(executions, 0);
            assert.equal(copilot.conversationContext.turns.length, 0);
            assert.equal(copilot.isGenerating, false);
          } finally {
            globalThis.fetch = original;
            cleanup();
          }
        });
        deps.recordMode?.('SSE-B-08', 'raw', { evidence: true });
      },
    }),

    defineProbe({
      id: 'SSE-B-09', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // Malformed JSON mixed between valid code deltas + [DONE] -> must reject, 0 exec, 0 commit
        const half = Math.floor(CODE_REPLY.length / 2);
        const mixed = await runRawSseTurn(deps, {
          chunks: [
            sseEvent({ choices: [{ delta: { content: CODE_REPLY.slice(0, half) } }] }),
            'data: {corrupted_json}\n\n',
            sseEvent({ choices: [{ delta: { content: CODE_REPLY.slice(half) } }] }),
            'data: [DONE]\n\n',
          ],
        });
        assertCleanFailureOutcome(mixed, 'raw/mixed_malformed_sse');
        deps.recordMode?.('SSE-B-09', 'raw', { evidence: true });
      },
    }),

    defineProbe({
      id: 'SSE-B-10', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // Truncated / filtered / unknown / conflicting finish_reason beat [DONE] -> 0 exec, 0 commit, 0 fallback
        for (const [name, chunks] of [
          ['length', [sseEvent({ choices: [{ delta: { content: CODE_REPLY }, finish_reason: 'length' }] }), 'data: [DONE]\n\n']],
          ['content_filter', [sseEvent({ choices: [{ delta: { content: CODE_REPLY }, finish_reason: 'content_filter' }] }), 'data: [DONE]\n\n']],
          ['unknown_reason', [sseEvent({ choices: [{ delta: { content: CODE_REPLY }, finish_reason: 'recitation' }] }), 'data: [DONE]\n\n']],
          ...['', '   ', ['stop']].map((reason, i) => [`invalid_${i}`, [
            sseEvent({ choices: [{ delta: { content: CODE_REPLY }, finish_reason: reason }] }), 'data: [DONE]\n\n',
          ]]),
          ['post_stop_content', [
            sseEvent({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
            sseEvent({ choices: [{ delta: { content: CODE_REPLY } }] }), 'data: [DONE]\n\n',
          ]],
          ['conflict_reason', [
            sseEvent({ choices: [{ delta: { content: CODE_REPLY }, finish_reason: 'stop' }] }),
            sseEvent({ choices: [{ delta: {}, finish_reason: 'length' }] }),
            'data: [DONE]\n\n',
          ]],
        ]) {
          const obs = await runRawSseTurn(deps, { chunks });
          assertCleanFailureOutcome(obs, `raw/finish_${name}`);
        }
        deps.recordMode?.('SSE-B-10', 'raw', { evidence: true });
      },
    }),

    defineProbe({
      id: 'SSE-B-11', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // 1. event: error (including event:error + data:[DONE])
        const evErr = await runRawSseTurn(deps, {
          chunks: [
            sseEvent({ choices: [{ delta: { content: CODE_REPLY } }] }),
            'event: error\ndata: [DONE]\n\n',
          ],
        });
        assertCleanFailureOutcome(evErr, 'raw/event_error');

        // 2. late_error (after first token, with choices + error)
        const lateErr = await runRawSseTurn(deps, {
          chunks: [
            sseEvent({ choices: [{ delta: { content: CODE_REPLY } }] }),
            sseEvent({ choices: [{ delta: { content: '' } }], error: { message: 'stream failed late' } }),
            'data: [DONE]\n\n',
          ],
        });
        assertCleanFailureOutcome(lateErr, 'raw/late_error');

        // 3. stop_error (finish_reason:'stop' followed by error -> stop must NOT short-circuit!)
        const stopErr = await runRawSseTurn(deps, {
          chunks: [
            sseEvent({ choices: [{ delta: { content: CODE_REPLY }, finish_reason: 'stop' }] }),
            sseEvent({ error: { message: 'post stop error' } }),
          ],
        });
        assertCleanFailureOutcome(stopErr, 'raw/stop_error');
        deps.recordMode?.('SSE-B-11', 'raw', { evidence: true });
      },
    }),

    defineProbe({
      id: 'SSE-B-12', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // 1. Partial EOF missing completion
        const partial = await runRawSseTurn(deps, {
          chunks: [sseEvent({ choices: [{ delta: { content: CODE_REPLY } }] })],
        });
        assertCleanFailureOutcome(partial, 'raw/partial_eof');

        // 2. Undispatched [DONE] without trailing blank line at EOF
        const notDispatched = await runRawSseTurn(deps, {
          chunks: [
            sseEvent({ choices: [{ delta: { content: CODE_REPLY } }] }),
            'data: [DONE]\n',
          ],
        });
        assertCleanFailureOutcome(notDispatched, 'raw/undispatched_done');

        // 3. Mid-stream user abort via stopGeneration() -> aborted, 0 exec, 0 commit, bubble cleaned
        const aborted = await runRawSseTurn(deps, {
          chunks: [sseEvent({ choices: [{ delta: { content: CODE_REPLY } }] })],
          abortAfterFirstChunk: true,
        });
        assert.equal(aborted.result.aborted, true, 'raw/abort: must report aborted=true');
        assertCleanFailureOutcome(aborted, 'raw/abort');
        deps.recordMode?.('SSE-B-12', 'raw', { evidence: true });
      },
    }),
  ];
}
