/**
 * Track 4.3.0 Characterization Probes (Part A): WHATWG SSE Framing.
 * Split from probes_track430_sse_chat.mjs to keep every file <= 500 lines.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseOpenAiSseStream } from '../../js/ai/sse-stream-parser.js';
import { defineProbe } from './probe_runner.mjs';
import { ROOT } from './test_helpers.mjs';
import { makeChunkedStream, makeByteStream } from './fixtures_track430_sse.mjs';

export const TRACK430_FRAMING_PROBES = [
  defineProbe({
    id: 'SSE-FRM-01',
    phase: '4.3.0',
    category: 'sse_framing',
    expectRed: false,
    async run() {
      const text = 'Xin chào thế giới Tiếng Việt 🚀✨🧩';
      const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;
      const deltas = [];
      const res = await parseOpenAiSseStream(makeByteStream(payload), {
        onTextDelta: (d) => deltas.push(d),
      });
      assert.equal(res.rawText, text);
      assert.equal(deltas.join(''), text);
    },
  }),

  defineProbe({
    id: 'SSE-FRM-02',
    phase: '4.3.0',
    category: 'sse_framing',
    expectRed: false,
    async run() {
      const chunks = [
        ': keepalive comment\r\n',
        'data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"A"}}]}\r',
        '\ndata: {"choices":[{"delta":{"content":"B"}}]}\n',
        '\ndata: {"choices":[{"delta":{"content":"C"}}]}\n\ndata: {"choices":[{"delta":{"content":"D"}}]}\n\ndata: [DONE]\r\n\r\n',
      ];
      const deltas = [];
      let seenModel = null;
      const res = await parseOpenAiSseStream(makeChunkedStream(chunks), {
        onTextDelta: (d) => deltas.push(d),
        onModel: (m) => { seenModel = m; },
      });
      assert.equal(res.rawText, 'ABCD');
      assert.deepEqual(deltas, ['A', 'B', 'C', 'D']);
      assert.equal(seenModel, 'gpt-4o-mini');
    },
  }),

  defineProbe({
    id: 'SSE-FRM-03',
    phase: '4.3.0',
    category: 'sse_framing',
    expectRed: true,
    expectedFailureMatch: /CR-only delimiter dropped/,
    async run() {
      const crOnly = 'data: {"choices":[{"delta":{"content":"CR_A"}}]}\rdata: {"choices":[{"delta":{"content":"CR_B"}}]}\rdata: [DONE]\r';
      const res = await parseOpenAiSseStream(makeChunkedStream([crOnly]));
      assert.equal(res.rawText, 'CR_ACR_B', `CR-only delimiter dropped SSE payload (got "${res.rawText}")`);
    },
  }),

  defineProbe({
    id: 'SSE-FRM-04',
    phase: '4.3.0',
    category: 'sse_framing',
    expectRed: true,
    expectedFailureMatch: /multiline data event dropped/,
    async run() {
      // Valid JSON once the two `data:` lines are joined with `\n` per WHATWG SSE spec.
      const multiline = 'data: {"choices":[{"delta":\ndata: {"content":"MultiLineOK"}}]}\n\ndata: [DONE]\n\n';
      assert.equal(JSON.parse('{"choices":[{"delta":\n{"content":"MultiLineOK"}}]}').choices[0].delta.content, 'MultiLineOK');
      const res = await parseOpenAiSseStream(makeChunkedStream([multiline]));
      assert.equal(res.rawText, 'MultiLineOK', `multiline data event dropped (got "${res.rawText}")`);
    },
  }),

  defineProbe({
    id: 'SSE-FRM-05a',
    phase: '4.3.0',
    category: 'sse_framing',
    expectRed: false,
    async run() {
      const enc = new TextEncoder();
      const body = enc.encode('data: {"choices":[{"delta":{"content":"BYTE_BOM"}}]}\n\ndata: [DONE]\n\n');
      const withBom = new Uint8Array([0xEF, 0xBB, 0xBF, ...body]);
      const res = await parseOpenAiSseStream(makeChunkedStream([withBom]));
      assert.equal(res.rawText, 'BYTE_BOM');
    },
  }),

  defineProbe({
    id: 'SSE-FRM-05b',
    phase: '4.3.0',
    category: 'sse_framing',
    expectRed: true,
    expectedFailureMatch: /string BOM broke first SSE line/,
    async run() {
      async function* strGen() {
        yield '\uFEFFdata: {"choices":[{"delta":{"content":"STR_BOM"}}]}\n\ndata: [DONE]\n\n';
      }
      const res = await parseOpenAiSseStream(strGen());
      assert.equal(res.rawText, 'STR_BOM', `string BOM broke first SSE line (got "${res.rawText}")`);
    },
  }),

  defineProbe({
    id: 'SSE-FRM-06',
    phase: '4.3.0',
    category: 'sse_framing',
    expectRed: true,
    expectedFailureMatch: /empty data: line ignored/,
    async run() {
      const payload = 'data: {"choices":[{"delta":\ndata:\ndata: {"content":"AfterEmpty"}}]}\n\ndata: [DONE]\n\n';
      const res = await parseOpenAiSseStream(makeChunkedStream([payload]));
      assert.equal(res.rawText, 'AfterEmpty', `empty data: line ignored (got "${res.rawText}")`);
    },
  }),

  defineProbe({
    id: 'SSE-FRM-07',
    phase: '4.3.0',
    category: 'sse_framing',
    expectRed: false,
    async run() {
      // Characterize current EOF-without-delimiter behavior + verify legacy fixture gap (read-only).
      const noDelim = 'data: {"choices":[{"delta":{"content":"UNTERMINATED"}}]}';
      const res = await parseOpenAiSseStream(makeChunkedStream([noDelim]));
      assert.equal(res.rawText, 'UNTERMINATED', 'Current parser processes unterminated EOF buffer');

      const legacySrc = fs.readFileSync(path.join(ROOT, 'tests/test_wave_c_growth.mjs'), 'utf8');
      assert.ok(
        legacySrc.includes(String.raw`content":"<think>sup"}}]}\ndata: {"choices":[{"delta":{"con`),
        'Expected legacy test_wave_c_growth.mjs fixture to still contain consecutive data: lines without \\n\\n',
      );
    },
  }),

  defineProbe({
    id: 'SSE-FRM-08',
    phase: '4.3.0',
    category: 'sse_framing',
    expectRed: true,
    expectedFailureMatch: /unbounded SSE lineBuffer/,
    async run() {
      // Characterize absence of a line/buffer cap (do NOT claim memory bounded just because 1 MiB did not OOM).
      const hugeNoNewline = `data: ${'x'.repeat(1024 * 1024)}`;
      let threwLimit = false;
      try {
        await parseOpenAiSseStream(makeChunkedStream([hugeNoNewline]));
      } catch (err) {
        if (/limit|too large|max|overflow|buffer/i.test(err?.message || '')) threwLimit = true;
      }
      assert.equal(threwLimit, true, 'unbounded SSE lineBuffer accepted 1 MiB unterminated line without cap');
    },
  }),
];
