/**
 * Track 4.3.0.1 Characterization Probes (Part B): Provider Completion Contracts & Same-Chunk Abort.
 * Split cleanly under <= 500 lines and parameterized for mutation testing via createTrack430ProviderProbes(deps).
 */
import assert from 'node:assert/strict';
import { parseOpenAiSseStream } from '../../js/ai/sse-stream-parser.js';
import { handleCloudBff } from '../../cloudflare/cloud-bff.js';
import {
  makeChunkedStream,
  buildAnthropicSseChunks,
  assertNativeAnthropicEvents,
} from './fixtures_track430_sse.mjs';
import {
  defineTrack430Probe,
  createCharacterizedFailure,
  strictExpectedMatch,
  withNoExternalNetworkFetch,
} from './track430_harness.mjs';

export function defaultAnthropicFixtures() {
  return {
    fullStream: [
      { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_05a', model: 'claude-sonnet-4-6' } } },
      { event: 'ping', data: { type: 'ping' } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'AnthHi' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ],
    messageStopWithTrailing: [
      { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_05b' } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'BeforeStop' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'TrailingAfterStop' } } },
      { event: 'error', data: { type: 'error', error: { type: 'overloaded_error', message: 'trailing_after_stop' } } },
    ],
    errorBeforeDelta: [
      { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_05c' } } },
      { event: 'ping', data: { type: 'ping' } },
      { event: 'error', data: { type: 'error', error: { type: 'overloaded_error', message: 'anth_before_delta' } } },
    ],
    errorAfterDelta: [
      { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_05d' } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'AnthPartial' } } },
      { event: 'error', data: { type: 'error', error: { type: 'overloaded_error', message: 'anth_after_delta' } } },
    ],
  };
}

export function createTrack430ProviderProbes(deps = {}) {
  const parseStream = deps.parseOpenAiSseStream || parseOpenAiSseStream;
  const edgeHandler = deps.handleCloudBff || handleCloudBff;
  const anthFixtures = { ...defaultAnthropicFixtures(), ...(deps.anthropicFixtures || {}) };

  return [
    defineTrack430Probe({
      id: 'SSE-PRV-01',
      phase: '4.3.0',
      suite: 'sse',
      category: 'provider_contract',
      classification: 'runtime',
      expectRed: false,
      async run() {
        await assert.rejects(
          () => parseStream(makeChunkedStream(['data: {"error":{"message":"boom_before"}}\n\n'])),
          (err) => err?.constructor === Error && err.message === 'boom_before',
        );
      },
    }),

    defineTrack430Probe({
      id: 'SSE-PRV-02',
      phase: '4.3.0',
      suite: 'sse',
      category: 'provider_contract',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch(
        'SSE-PRV-02',
        'openai_error_after_delta_swallowed',
        (d) => d.rawText === 'hi' && d.threwBoomAfter === false,
      ),
      async run() {
        const stream = makeChunkedStream([
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
          'data: {"error":{"message":"boom_after"}}\n\n',
        ]);
        let res = null;
        try {
          const deltas = [];
          res = await parseStream(stream, { onTextDelta: d => deltas.push(d) });
          assert.deepEqual(deltas, ['hi'], 'Provider changed partial token delivery');
        } catch (err) {
          // Only exact `Error('boom_after')` represents the fixed behavior; TypeError/AssertionError must surface as ERROR.
          if (err?.constructor === Error && err.message === 'boom_after') {
            return;
          }
          throw err;
        }
        throw createCharacterizedFailure({
          probeId: 'SSE-PRV-02',
          kind: 'openai_error_after_delta_swallowed',
          message: 'swallowed OpenAI error after first token',
          actual: { rawText: res?.rawText, threwBoomAfter: false },
          expected: { threwErrorMessage: 'boom_after' },
          details: { rawText: res?.rawText || '', threwBoomAfter: false },
        });
      },
    }),

    defineTrack430Probe({
      id: 'SSE-PRV-03',
      phase: '4.3.0',
      suite: 'sse',
      category: 'provider_contract',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch(
        'SSE-PRV-03',
        'eof_missing_completion',
        (d) => d.rawText === 'partial' && d.completed === null,
      ),
      async run() {
        const stream = makeChunkedStream(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']);
        let res = null;
        try {
          const deltas = [];
          res = await parseStream(stream, { onTextDelta: d => deltas.push(d) });
          assert.deepEqual(deltas, ['partial'], 'Provider changed partial token delivery');
        } catch (err) {
          if (err?.constructor === Error && (err.code === 'E_STREAM_INCOMPLETE' || err.name === 'IncompleteStreamError')) {
            return;
          }
          throw err;
        }
        if (res?.completed === false) return;
        throw createCharacterizedFailure({
          probeId: 'SSE-PRV-03',
          kind: 'eof_missing_completion',
          message: 'EOF without provider completion resolved silently as complete',
          actual: { rawText: res?.rawText, completed: res?.completed ?? null },
          expected: { completedOrError: 'completed=false or E_STREAM_INCOMPLETE' },
          details: { rawText: res?.rawText || '', completed: res?.completed ?? null },
        });
      },
    }),

    defineTrack430Probe({
      id: 'SSE-PRV-04',
      phase: '4.3.0',
      suite: 'sse',
      category: 'provider_contract',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const stream = makeChunkedStream([
          'data: {"choices":[{"delta":{"content":"Keep"}}]}\n\n',
          'data: [DONE]\n\ndata: {"choices":[{"delta":{"content":"AFTER_DONE"}}]}\n\ndata: [DONE]\n\n',
        ]);
        const deltas = [];
        const res = await parseStream(stream, { onTextDelta: (d) => deltas.push(d) });
        assert.equal(res.rawText, 'Keep');
        assert.deepEqual(deltas, ['Keep']);
      },
    }),

    defineTrack430Probe({
      id: 'SSE-PRV-05a',
      phase: '4.3.0',
      suite: 'sse',
      category: 'provider_contract',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch(
        'SSE-PRV-05a',
        'anthropic_text_delta_ignored',
        (d) => d.rawText === '' && d.deltasCount === 0,
      ),
      async run() {
        assertNativeAnthropicEvents(anthFixtures.fullStream, {
          requireTextDelta: true,
          requireMessageStop: true,
          allowedOrder: [
            'message_start',
            'ping',
            'content_block_start',
            'content_block_delta',
            'content_block_stop',
            'message_delta',
            'message_stop',
          ],
        });
        const deltas = [];
        const res = await parseStream(makeChunkedStream(buildAnthropicSseChunks(anthFixtures.fullStream)), {
          onTextDelta: (d) => deltas.push(d),
        });
        if (res.rawText !== 'AnthHi' || deltas.length !== 1) {
          throw createCharacterizedFailure({
            probeId: 'SSE-PRV-05a',
            kind: 'anthropic_text_delta_ignored',
            message: `Anthropic text_delta ignored (got "${res.rawText}")`,
            actual: { rawText: res.rawText, deltasCount: deltas.length },
            expected: { rawText: 'AnthHi', deltasCount: 1 },
            details: { rawText: res.rawText, deltasCount: deltas.length },
          });
        }
      },
    }),

    defineTrack430Probe({
      id: 'SSE-PRV-05b',
      phase: '4.3.0',
      suite: 'sse',
      category: 'provider_contract',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch(
        'SSE-PRV-05b',
        'anthropic_message_stop_ignored',
        (d) => d.sawTrailingError === true && d.messageStopEndedStream === false,
      ),
      async run() {
        assertNativeAnthropicEvents(anthFixtures.messageStopWithTrailing, {
          requireTextDelta: true,
          requireMessageStop: true,
          allowedOrder: [
            'message_start',
            'content_block_start',
            'content_block_delta',
            'content_block_stop',
            'message_delta',
            'message_stop',
            'content_block_delta',
            'error',
          ],
        });
        const deltas = [];
        let res = null;
        try {
          res = await parseStream(makeChunkedStream(buildAnthropicSseChunks(anthFixtures.messageStopWithTrailing)), {
            onTextDelta: (d) => deltas.push(d),
          });
        } catch (err) {
          if (err?.constructor === Error && err.message === 'trailing_after_stop') {
            assert.deepEqual(deltas, [], 'Unexpected native delta before trailing error');
            throw createCharacterizedFailure({
              probeId: 'SSE-PRV-05b',
              kind: 'anthropic_message_stop_ignored',
              message: 'Anthropic message_stop did not terminate stream before trailing error event',
              actual: { sawTrailingError: true, messageStopEndedStream: false, deltas },
              expected: { completed: true, messageStopEndedStream: true },
              details: { sawTrailingError: true, messageStopEndedStream: false },
            });
          }
          throw err;
        }
        // Future 4.3.2 invariant when stream stops at message_stop without throwing trailing error:
        assert.deepEqual(deltas, ['BeforeStop']);
        assert.equal(res?.rawText, 'BeforeStop');
        assert.equal(res?.completed, true, 'message_stop must mark stream completion');
        assert.equal(deltas.includes('TrailingAfterStop'), false, 'Trailing text after message_stop must be ignored');
      },
    }),

    defineTrack430Probe({
      id: 'SSE-PRV-05c',
      phase: '4.3.0',
      suite: 'sse',
      category: 'provider_contract',
      classification: 'characterization-only',
      expectRed: false,
      async run() {
        assertNativeAnthropicEvents(anthFixtures.errorBeforeDelta, {
          allowedOrder: ['message_start', 'ping', 'error'],
        });
        let caught = null;
        try {
          await parseStream(makeChunkedStream(buildAnthropicSseChunks(anthFixtures.errorBeforeDelta)));
        } catch (err) {
          caught = err;
        }
        assert.ok(caught && caught.constructor === Error && caught.message === 'anth_before_delta',
          `Expected Error("anth_before_delta"), got ${caught?.constructor?.name}: ${caught?.message}`);
      },
    }),

    defineTrack430Probe({
      id: 'SSE-PRV-05d',
      phase: '4.3.0',
      suite: 'sse',
      category: 'provider_contract',
      classification: 'characterization-only',
      expectRed: false,
      async run() {
        // Native Anthropic content_block_delta/text_delta -> event:error DOES throw anth_after_delta on 696ee1c
        // as a side effect of ignoring text_delta (deltas === 0). Still protects 4.3.2 against error swallowing.
        assertNativeAnthropicEvents(anthFixtures.errorAfterDelta, {
          requireTextDelta: true,
          allowedOrder: ['message_start', 'content_block_start', 'content_block_delta', 'error'],
        });
        const deltas = [];
        let caught = null;
        try {
          await parseStream(makeChunkedStream(buildAnthropicSseChunks(anthFixtures.errorAfterDelta)), {
            onTextDelta: (d) => deltas.push(d),
          });
        } catch (err) {
          caught = err;
        }
        assert.ok(
          caught && caught.constructor === Error && caught.message === 'anth_after_delta',
          `Expected Error("anth_after_delta") on native Anthropic error after delta, got ${caught?.constructor?.name}: ${caught?.message}`,
        );
        assert.deepEqual(
          deltas,
          ['AnthPartial'],
          `Expected native Anthropic partial delta before error, got: ${JSON.stringify(deltas)}`,
        );
      },
    }),

    defineTrack430Probe({
      id: 'SSE-PRV-05e',
      phase: '4.3.0',
      suite: 'sse',
      category: 'provider_contract',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch(
        'SSE-PRV-05e',
        'edge_provider_unsupported',
        (d) => d.status === 400 && d.errorCode === 'E_INVALID_ARG' && d.upstreamFetchCount === 0,
      ),
      async run() {
        const origFetch = globalThis.fetch;
        const anthCalls = [];
        globalThis.fetch = async (url, init) => {
          anthCalls.push({ url: String(url), init });
          const hdrs = Object.fromEntries(Object.entries(init?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
          assert.equal(hdrs['x-api-key'], 'sk-ant-dummy', 'Edge Anthropic adapter must send x-api-key');
          assert.equal(hdrs['anthropic-version'], '2023-06-01', 'Edge Anthropic adapter must send anthropic-version');
          assert.equal(hdrs.authorization, undefined, 'Edge Anthropic adapter must not send Authorization Bearer');
          return new Response(JSON.stringify({
            id: 'msg_05e',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'AnthropicEdgeOK' }],
            stop_reason: 'end_turn',
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        };
        try {
          await withNoExternalNetworkFetch('https://api.anthropic.com/v1/messages', async ({ getBlockedAttemptCount }) => {
            const req = new Request('https://edge.test/api/ai/chat', {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-ai-provider-key': 'sk-ant-dummy' },
              body: JSON.stringify({ provider: 'anthropic', messages: [{ role: 'user', content: 'hi' }], stream: false }),
            });
            const res = await edgeHandler(req, {}, new URL(req.url));
            assert.equal(getBlockedAttemptCount(), 0);
            if (res.status === 200) {
              const data = await res.json();
              assert.equal(data.choices?.[0]?.message?.content, 'AnthropicEdgeOK');
              assert.equal(anthCalls.length, 1, 'Edge must dispatch to api.anthropic.com/v1/messages');
              return;
            }

            // Precondition (regular AssertionError -> HTTP 500 or schema drift becomes ERROR/FAIL).
            const body = await res.json();
            assert.equal(res.status, 400, `Unexpected Edge HTTP status ${res.status} (expected 400 E_INVALID_ARG)`);
            assert.equal(body?.error?.message, 'Nguồn AI không hợp lệ.', 'Edge rejected a different argument');
            assert.equal(body?.success, false, 'Expected { success: false } Edge error response');
            assert.equal(body?.error?.code, 'E_INVALID_ARG', `Unexpected Edge error code ${body?.error?.code}`);

            throw createCharacterizedFailure({
              probeId: 'SSE-PRV-05e',
              kind: 'edge_provider_unsupported',
              message: `Edge handleCloudBff rejected anthropic with HTTP ${res.status} (${body.error.code})`,
              actual: { status: res.status, errorCode: body.error.code },
              expected: { status: 200 },
              details: { status: res.status, errorCode: body.error.code, upstreamFetchCount: getBlockedAttemptCount() },
            });
          });
        } finally {
          globalThis.fetch = origFetch;
        }
      },
    }),

    defineTrack430Probe({
      id: 'SSE-PRV-06',
      phase: '4.3.0',
      suite: 'sse',
      category: 'abort_lifecycle',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch(
        'SSE-PRV-06',
        'token_leaked_after_abort',
        (d) => d.aborted === true && d.deltas?.length === 2 && d.deltas[0] === 't1' && d.deltas[1] === 't2_after_abort',
      ),
      async run() {
        const ac = new AbortController();
        const deltas = [];
        const stream = makeChunkedStream([
          'data: {"choices":[{"delta":{"content":"t1"}}]}\n\ndata: {"choices":[{"delta":{"content":"t2_after_abort"}}]}\n\n',
        ]);
        let aborted = false;
        try {
          await parseStream(stream, {
            signal: ac.signal,
            onTextDelta: (d) => {
              deltas.push(d);
              if (d === 't1') ac.abort();
            },
          });
        } catch (err) {
          // Only legitimate AbortError is tolerated; TypeError or generic crashes propagate as ERROR.
          if (err?.name === 'AbortError') {
            aborted = true;
          } else {
            throw err;
          }
        }
        assert.equal(deltas.includes('t1'), true, 'Precondition failed: first delta t1 never delivered');
        assert.equal(aborted, true, 'Parser did not reject with AbortError');
        assert.equal(ac.signal.aborted, true);
        if (deltas.length !== 1) {
          throw createCharacterizedFailure({
            probeId: 'SSE-PRV-06',
            kind: 'token_leaked_after_abort',
            message: `token leaked or abort missed after AbortController.abort: ${JSON.stringify({ aborted, deltas })}`,
            actual: { aborted, deltas },
            expected: { aborted: true, deltas: ['t1'] },
            details: { aborted, deltas },
          });
        }
      },
    }),
  ];
}

export const TRACK430_PROVIDER_PROBES = createTrack430ProviderProbes();
