/**
 * Track 4.3.0.1 Characterization Probes (Part A): WHATWG SSE Framing.
 * Supports dependency injection via createTrack430FramingProbes(deps) for mutation testing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseOpenAiSseStream } from '../../js/ai/sse-stream-parser.js';
import { ROOT } from './test_helpers.mjs';
import { makeChunkedStream, makeByteStream } from './fixtures_track430_sse.mjs';
import {
  defineTrack430Probe,
  createCharacterizedFailure,
  strictExpectedMatch,
} from './track430_harness.mjs';

export function createTrack430FramingProbes(deps = {}) {
  const parseStream = deps.parseOpenAiSseStream || parseOpenAiSseStream;
  const readFile = deps.readFileSync || ((p, enc) => fs.readFileSync(p, enc));

  return [
    defineTrack430Probe({
      id: 'SSE-FRM-01',
      phase: '4.3.0',
      suite: 'sse',
      category: 'sse_framing',
      classification: 'runtime',
      expectRed: false,
      async run() {
        const text = 'Xin chào thế giới Tiếng Việt 🚀✨🧩';
        const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;
        const deltas = [];
        const res = await parseStream(makeByteStream(payload), {
          onTextDelta: (d) => deltas.push(d),
        });
        assert.equal(res.rawText, text);
        assert.equal(deltas.join(''), text);
      },
    }),

    defineTrack430Probe({
      id: 'SSE-FRM-02',
      phase: '4.3.0',
      suite: 'sse',
      category: 'sse_framing',
      classification: 'characterization-only',
      expectRed: false,
      async run() {
        const chunks = [
          ': keepalive comment\r\n',
          'data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"A"}}]}\r',
          '\n\r\ndata: {"choices":[{"delta":{"content":"B"}}]}\n',
          '\ndata: {"choices":[{"delta":{"content":"C"}}]}\n\ndata: {"choices":[{"delta":{"content":"D"}}]}\n\ndata: [DONE]\r\n\r\n',
        ];
        const deltas = [];
        let seenModel = null;
        const res = await parseStream(makeChunkedStream(chunks), {
          onTextDelta: (d) => deltas.push(d),
          onModel: (m) => { seenModel = m; },
        });
        assert.equal(res.rawText, 'ABCD');
        assert.deepEqual(deltas, ['A', 'B', 'C', 'D']);
        assert.equal(seenModel, 'gpt-4o-mini');
      },
    }),

    defineTrack430Probe({
      id: 'SSE-FRM-03',
      phase: '4.3.0',
      suite: 'sse',
      category: 'sse_framing',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch('SSE-FRM-03', 'cr_only_delimiter_dropped', d => d.actual === ''),
      async run() {
        const crOnly = 'data: {"choices":[{"delta":{"content":"CR_A"}}]}\r\rdata: {"choices":[{"delta":{"content":"CR_B"}}]}\r\rdata: [DONE]\r\r';
        const res = await parseStream(makeChunkedStream([crOnly]));
        if (res.rawText !== 'CR_ACR_B') {
          throw createCharacterizedFailure({
            probeId: 'SSE-FRM-03',
            kind: 'cr_only_delimiter_dropped',
            message: `CR-only delimiter dropped SSE payload (got "${res.rawText}")`,
            actual: res.rawText,
            expected: 'CR_ACR_B',
          });
        }
      },
    }),

    defineTrack430Probe({
      id: 'SSE-FRM-04',
      phase: '4.3.0',
      suite: 'sse',
      category: 'sse_framing',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch('SSE-FRM-04', 'multiline_data_dropped', d => d.actual === ''),
      async run() {
        const multiline = 'data: {"choices":[{"delta":\ndata: {"content":"MultiLineOK"}}]}\n\ndata: [DONE]\n\n';
        assert.equal(JSON.parse('{"choices":[{"delta":\n{"content":"MultiLineOK"}}]}').choices[0].delta.content, 'MultiLineOK');
        const res = await parseStream(makeChunkedStream([multiline]));
        if (res.rawText !== 'MultiLineOK') {
          throw createCharacterizedFailure({
            probeId: 'SSE-FRM-04',
            kind: 'multiline_data_dropped',
            message: `multiline data event dropped (got "${res.rawText}")`,
            actual: res.rawText,
            expected: 'MultiLineOK',
          });
        }
      },
    }),

    defineTrack430Probe({
      id: 'SSE-FRM-05a',
      phase: '4.3.0',
      suite: 'sse',
      category: 'sse_framing',
      classification: 'characterization-only',
      expectRed: false,
      async run() {
        const enc = new TextEncoder();
        const body = enc.encode('data: {"choices":[{"delta":{"content":"BYTE_BOM"}}]}\n\ndata: [DONE]\n\n');
        const withBom = new Uint8Array([0xEF, 0xBB, 0xBF, ...body]);
        const res = await parseStream(makeChunkedStream([withBom]));
        assert.equal(res.rawText, 'BYTE_BOM');
      },
    }),

    defineTrack430Probe({
      id: 'SSE-FRM-05b',
      phase: '4.3.0',
      suite: 'sse',
      category: 'sse_framing',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch('SSE-FRM-05b', 'string_bom_broke_first_line', d => d.actual === ''),
      async run() {
        async function* strGen() {
          yield '\uFEFFdata: {"choices":[{"delta":{"content":"STR_BOM"}}]}\n\ndata: [DONE]\n\n';
        }
        const res = await parseStream(strGen());
        if (res.rawText !== 'STR_BOM') {
          throw createCharacterizedFailure({
            probeId: 'SSE-FRM-05b',
            kind: 'string_bom_broke_first_line',
            message: `string BOM broke first SSE line (got "${res.rawText}")`,
            actual: res.rawText,
            expected: 'STR_BOM',
          });
        }
      },
    }),

    defineTrack430Probe({
      id: 'SSE-FRM-06',
      phase: '4.3.0',
      suite: 'sse',
      category: 'sse_framing',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch('SSE-FRM-06', 'empty_data_multiline_dropped', d => d.actual === ''),
      async run() {
        // Standalone empty `data:` lines must emit 0 deltas and must not throw.
        const standaloneDeltas = [];
        const emptyRes = await parseStream(makeChunkedStream(['data:\n\ndata:\n\ndata: [DONE]\n\n']), {
          onTextDelta: (d) => standaloneDeltas.push(d),
        });
        assert.equal(standaloneDeltas.length, 0);
        assert.equal(emptyRes.rawText, '');

        // Assert exact WHATWG newline preservation BEFORE JSON.parse via onEvent hook.
        const payload = 'data: {"choices":[{"delta":\ndata:\ndata: {"content":"AfterEmpty"}}]}\n\ndata: [DONE]\n\n';
        const expectedRawEventData = '{"choices":[{"delta":\n\n{"content":"AfterEmpty"}}]}';
        assert.equal(JSON.parse(expectedRawEventData).choices[0].delta.content, 'AfterEmpty');
        const seenEvents = [];
        const res = await parseStream(makeChunkedStream([payload]), {
          onEvent: (ev) => seenEvents.push(ev),
        });
        if (res.rawText !== 'AfterEmpty') {
          throw createCharacterizedFailure({
            probeId: 'SSE-FRM-06',
            kind: 'empty_data_multiline_dropped',
            message: `empty data: multiline block dropped (got "${res.rawText}")`,
            actual: res.rawText,
            expected: 'AfterEmpty',
          });
        }
        assert.equal(seenEvents[0]?.data, expectedRawEventData, 'WHATWG empty data: must preserve exact \\n\\n before JSON.parse');
      },
    }),

    defineTrack430Probe({
      id: 'SSE-FRM-07',
      phase: '4.3.0',
      suite: 'sse',
      category: 'sse_framing',
      classification: 'characterization-only',
      expectRed: false,
      async run() {
        // WHATWG §9.2.6: unterminated EOF without blank line MUST discard pending event and never mark completed.
        const noDelim = 'data: {"choices":[{"delta":{"content":"UNTERMINATED"}}]}';
        const res = await parseStream(makeChunkedStream([noDelim]));
        assert.equal(res.rawText, '', 'Unterminated EOF event without blank line must be discarded');
        assert.equal(res.completed, false, 'Unterminated EOF event must not mark completed=true');

        // Legacy consecutive single-\\n JSON objects without blank line must now reject as malformed JSON.
        const legacyConsecutive = 'data: {"choices":[{"delta":{"content":"<think>sup"}}]}\ndata: {"choices":[{"delta":{"content":"pressed</think>"}}]}\n\ndata: [DONE]\n\n';
        await assert.rejects(
          () => parseStream(makeChunkedStream([legacyConsecutive])),
          (err) => err?.code === 'E_SSE_MALFORMED_JSON',
          'Consecutive single-\\n JSON without blank line must reject as E_SSE_MALFORMED_JSON',
        );
      },
    }),

    defineTrack430Probe({
      id: 'SSE-FRM-08',
      phase: '4.3.0',
      suite: 'sse',
      category: 'sse_framing',
      classification: 'characterization-only',
      expectRed: false,
      expectedFailureMatch: strictExpectedMatch(
        'SSE-FRM-08',
        'unbounded_sse_line',
        (d) => d.controlBytes === 262144 && d.bytesFed === 1048576 && d.threwCap === false,
      ),
      async run() {
        // Control precondition: valid 256 KiB payload MUST succeed cleanly before testing 1 MiB unterminated line.
        const valid256KiB = 'a'.repeat(256 * 1024);
        const validPayload = `data: ${JSON.stringify({ choices: [{ delta: { content: valid256KiB } }] })}\n\ndata: [DONE]\n\n`;
        const res256 = await parseStream(makeChunkedStream([validPayload]));
        assert.equal(res256.rawText, valid256KiB, '256 KiB valid payload precondition failed');

        // Run 1 MiB unterminated line WITHOUT catching unexpected TypeError/runtime crashes.
        const hugeNoNewline = `data: ${'x'.repeat(1024 * 1024 - 'data: '.length)}`;
        const bytesFed = Buffer.byteLength(hugeNoNewline);
        const source = makeChunkedStream([hugeNoNewline]);
        try {
          const result = await parseStream(source);
          assert.equal(result?.rawText, '', 'Unexpected unterminated line result');
          assert.equal(source.locked, false);
          const reader = source.getReader();
          try {
            assert.equal((await reader.read()).done, true, 'Large line left unread');
          } finally {
            reader.releaseLock();
          }
        } catch (err) {
          if (err && (err.code === 'E_SSE_LINE_TOO_LARGE' || err.name === 'MaxBufferError')) {
            assert.equal(err.code, 'E_SSE_LINE_TOO_LARGE', 'Expected explicit E_SSE_LINE_TOO_LARGE error code');
            assert.equal(source.locked, false, 'Stream reader must be unlocked after cap rejection');
            return;
          }
          throw err;
        }
        throw createCharacterizedFailure({
          probeId: 'SSE-FRM-08',
          kind: 'unbounded_sse_line',
          message: 'unbounded SSE lineBuffer accepted 1 MiB unterminated line without explicit cap',
          actual: { threwCap: false, bytesFed },
          expected: { threwCap: true },
          details: {
            controlBytes: valid256KiB.length,
            bytesFed,
            threwCap: false,
          },
        });
      },
    }),
  ];
}

export const TRACK430_FRAMING_PROBES = createTrack430FramingProbes();
