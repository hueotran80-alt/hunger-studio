/**
 * Adversarial SSE/Provider/Abort Mutation Definitions (M01-M04, M12-M15, M20).
 * Injects faults directly into real probe factories via clean dependency injection.
 */
import assert from 'node:assert/strict';
import { parseOpenAiSseStream } from '../../js/ai/sse-stream-parser.js';
import { runProbes } from './probe_runner.mjs';
import { createTrack430SseProbes } from './probes_track430_sse_chat.mjs';

const encoder = new TextEncoder();

async function drainChunkedText(streamOrReader) {
  if (streamOrReader && typeof streamOrReader.getReader === 'function') {
    const reader = streamOrReader.getReader();
    let totalBytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        totalBytes += typeof value === 'string' ? encoder.encode(value).length : (value?.byteLength || 0);
      }
    } finally {
      reader.releaseLock?.();
    }
    return totalBytes;
  }
  return 0;
}

export function buildSseMutations() {
  return [
    {
      id: 'M01',
      targetProbe: 'SSE-FRM-08',
      expectedBaselineStatus: 'EXPECTED_RED',
      expectedMutatedStatus: 'ERROR',
      expectedExitCode: 1,
      reasonCheck: /mutated_1mib_crash/,
      async runBaseline() {
        const probe = createTrack430SseProbes().find((p) => p.id === 'SSE-FRM-08');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        let calls = 0;
        const probe = createTrack430SseProbes({
          parseOpenAiSseStream: async (src, handlers) => {
            calls += 1;
            if (calls === 1) {
              // 256 KiB valid control passes on real production parser.
              return parseOpenAiSseStream(src, handlers);
            }
            // Inject unexpected TypeError strictly on the 1 MiB call.
            const bytes = await drainChunkedText(src);
            assert.ok(bytes >= 1024 * 1024);
            throw new TypeError('mutated_1mib_crash');
          },
        }).find((p) => p.id === 'SSE-FRM-08');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M02',
      targetProbe: 'SSE-PRV-02 / SSE-PRV-05b / SSE-PRV-05d',
      expectedBaselineStatus: 'EXPECTED_RED / PASS',
      expectedMutatedStatus: 'ERROR / FAIL',
      expectedExitCode: 1,
      reasonCheck: /boom_after|trailing_after_stop|anth_after_delta/,
      async runBaseline() {
        const probes = createTrack430SseProbes().filter((p) =>
          p.id === 'SSE-PRV-02' || p.id === 'SSE-PRV-05b' || p.id === 'SSE-PRV-05d');
        return await runProbes(probes, { mode: 'baseline' });
      },
      async runMutated() {
        // Inject wrong exception classes (TypeError / AssertionError) carrying identical sentinel messages.
        const prv02 = createTrack430SseProbes({
          parseOpenAiSseStream: async () => { throw new TypeError('boom_after'); },
        }).find((p) => p.id === 'SSE-PRV-02');
        const prv05b = createTrack430SseProbes({
          parseOpenAiSseStream: async () => { throw new assert.AssertionError({ message: 'trailing_after_stop' }); },
        }).find((p) => p.id === 'SSE-PRV-05b');
        const prv05d = createTrack430SseProbes({
          parseOpenAiSseStream: async () => { throw new TypeError('anth_after_delta'); },
        }).find((p) => p.id === 'SSE-PRV-05d');

        const rep = await runProbes([prv02, prv05b, prv05d], { mode: 'baseline' });
        assert.equal(rep.results[0].status, 'ERROR', 'M02 PRV-02 wrong TypeError with boom_after must be ERROR');
        assert.equal(rep.results[1].status, 'ERROR', 'M02 PRV-05b AssertionError with trailing_after_stop must be ERROR');
        assert.equal(rep.results[2].status, 'FAIL', 'M02 PRV-05d TypeError with anth_after_delta must be FAIL');
        return rep;
      },
    },

    {
      id: 'M03',
      targetProbe: 'SSE-PRV-05e',
      expectedBaselineStatus: 'EXPECTED_RED',
      expectedMutatedStatus: 'ERROR',
      expectedExitCode: 1,
      reasonCheck: /Unexpected Edge HTTP status 500/,
      async runBaseline() {
        const probe = createTrack430SseProbes().find((p) => p.id === 'SSE-PRV-05e');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        const probe = createTrack430SseProbes({
          handleCloudBff: async () => new Response(
            JSON.stringify({ success: false, error: { code: 'E_INTERNAL', message: 'Internal failure' } }),
            { status: 500, headers: { 'content-type': 'application/json' } },
          ),
        }).find((p) => p.id === 'SSE-PRV-05e');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M04',
      targetProbe: 'SSE-PRV-05e',
      expectedBaselineStatus: 'EXPECTED_RED',
      expectedMutatedStatus: 'ERROR',
      expectedExitCode: 1,
      reasonCheck: /Unexpected outbound fetch blocked/,
      async runBaseline() {
        const probe = createTrack430SseProbes().find((p) => p.id === 'SSE-PRV-05e');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        const probe = createTrack430SseProbes({
          handleCloudBff: async () => {
            await fetch('https://api.anthropic.com/v1/messages', { method: 'POST' });
            return new Response('{}', { status: 200 });
          },
        }).find((p) => p.id === 'SSE-PRV-05e');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M12',
      targetProbe: 'SSE-PRV-03',
      expectedBaselineStatus: 'EXPECTED_RED',
      expectedMutatedStatus: 'ERROR',
      expectedExitCode: 1,
      reasonCheck: /eof_crash/,
      async runBaseline() {
        const probe = createTrack430SseProbes().find((p) => p.id === 'SSE-PRV-03');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        const probe = createTrack430SseProbes({
          parseOpenAiSseStream: async () => { throw new TypeError('eof_crash'); },
        }).find((p) => p.id === 'SSE-PRV-03');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M13',
      targetProbe: 'SSE-ABT-01b',
      expectedBaselineStatus: 'PASS',
      expectedMutatedStatus: 'FAIL',
      expectedExitCode: 1,
      reasonCheck: /Expected AbortError, got Error: generic_non_abort/,
      async runBaseline() {
        const probe = createTrack430SseProbes().find((p) => p.id === 'SSE-ABT-01b');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        const probe = createTrack430SseProbes({
          parseOpenAiSseStream: async () => { throw new Error('generic_non_abort'); },
        }).find((p) => p.id === 'SSE-ABT-01b');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M14',
      targetProbe: 'SSE-PRV-06',
      expectedBaselineStatus: 'EXPECTED_RED',
      expectedMutatedStatus: 'ERROR',
      expectedExitCode: 1,
      reasonCheck: /wrong_abort_exception_in_prv06/,
      async runBaseline() {
        const probe = createTrack430SseProbes().find((p) => p.id === 'SSE-PRV-06');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        const probe = createTrack430SseProbes({
          parseOpenAiSseStream: async () => { throw new Error('wrong_abort_exception_in_prv06'); },
        }).find((p) => p.id === 'SSE-PRV-06');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M15',
      targetProbe: 'SSE-ABT-01b',
      expectedBaselineStatus: 'PASS',
      expectedMutatedStatus: 'FAIL',
      expectedExitCode: 1,
      reasonCheck: /Expected values to be strictly deep-equal|leaked_after_abort/,
      async runBaseline() {
        const probe = createTrack430SseProbes().find((p) => p.id === 'SSE-ABT-01b');
        return await runProbes([probe], { mode: 'baseline' });
      },
      async runMutated() {
        const probe = createTrack430SseProbes({
          parseOpenAiSseStream: async (_src, handlers) => {
            handlers?.onTextDelta?.('first');
            handlers?.onTextDelta?.('leaked_after_abort');
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
          },
        }).find((p) => p.id === 'SSE-ABT-01b');
        return await runProbes([probe], { mode: 'baseline' });
      },
    },

    {
      id: 'M20',
      targetProbe: 'SSE-PRV-05a / SSE-PRV-05d',
      expectedBaselineStatus: 'EXPECTED_RED / PASS',
      expectedMutatedStatus: 'ERROR',
      expectedExitCode: 1,
      reasonCheck: /FixtureContractError/,
      async runBaseline() {
        const probes = createTrack430SseProbes().filter((p) => p.id === 'SSE-PRV-05a' || p.id === 'SSE-PRV-05d');
        return await runProbes(probes, { mode: 'baseline' });
      },
      async runMutated() {
        const prv05aContaminated = createTrack430SseProbes({
          anthropicFixtures: {
            fullStream: [
              { event: 'message_start', data: { type: 'message_start' } },
              { event: 'message', data: { choices: [{ delta: { content: 'bad_openai_mix' } }] } },
              { event: 'message_stop', data: { type: 'message_stop' } },
            ],
          },
        }).find((p) => p.id === 'SSE-PRV-05a');
        const prv05dMissingDelta = createTrack430SseProbes({
          anthropicFixtures: {
            errorAfterDelta: [
              { event: 'message_start', data: { type: 'message_start' } },
              { event: 'error', data: { type: 'error', error: { message: 'anth_after_delta' } } },
            ],
          },
        }).find((p) => p.id === 'SSE-PRV-05d');
        const rep = await runProbes([prv05aContaminated, prv05dMissingDelta], { mode: 'baseline' });
        assert.equal(rep.counts.ERROR, 2, 'Both Anthropic fixture mutations must produce ERROR');
        return rep;
      },
    },
  ];
}
