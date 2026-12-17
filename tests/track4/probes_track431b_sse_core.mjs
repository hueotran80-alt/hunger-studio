/**
 * Track 4.3.1B Core SSE Framing, Byte Limits, Malformed Reject, Error Precedence,
 * Completion Rules & Abort Lifecycle Probes (SSE-B-01..06).
 */
import assert from 'node:assert/strict';
import defaultWorker from '../../cloudflare/worker.js';
import { parseOpenAiSseStream as defaultParseOpenAiSseStream } from '../../js/ai/sse-stream-parser.js';
import { defineProbe } from './probe_runner.mjs';
import { makeChunkedStream, makeByteStream, createBarrier, waitSettledWithin } from './fixtures_track430_sse.mjs';
import { runLocalPythonScenario } from './track431a2_contract_vectors.mjs';
import { BASE_EDGE_ENV, withEdgeMockFetch } from './probes_track431a2_backend_routing.mjs';

function makeStream(chunks) {
  return new ReadableStream({
    start(ctrl) {
      for (const ch of chunks) ctrl.enqueue(typeof ch === 'string' ? new TextEncoder().encode(ch) : ch);
      ctrl.close();
    },
  });
}

async function assertRejectsWithCode(fn, expectedCode, label) {
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  if (err && (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError)) {
    throw err;
  }
  assert.ok(err instanceof Error, `${label}: expected Error(${expectedCode}), resolved without throwing`);
  if (expectedCode instanceof RegExp) {
    assert.match(String(err.code || err.message), expectedCode, `${label}: unexpected error code=${err.code} msg=${err.message}`);
  } else if (expectedCode) {
    assert.equal(err.code, expectedCode, `${label}: expected code=${expectedCode}, got code=${err.code} msg=${err.message}`);
  }
  return err;
}

export function createTrack431bCoreProbes(deps = {}) {
  const parseStream = deps.parseOpenAiSseStream || defaultParseOpenAiSseStream;
  const worker = deps.worker || defaultWorker;
  const pyMut = deps.pythonMutation || null;
  const onPyResult = deps.onPyResult || null;
  const runPy = (scenario, probeId, variant) => runLocalPythonScenario(scenario, { mutation: pyMut, probeId, variant, onPyResult });

  return [
    defineProbe({
      id: 'SSE-B-01', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // 1. Unit: CR-only (\r\r), split CRLF (\r | \n), multi-byte UTF-8, multiline data + empty data exact newline before JSON.parse, string BOM once
        const crRes = await parseStream(makeChunkedStream([
          'data: {"choices":[{"delta":{"content":"CR1"}}]}\r',
          '\rdata: {"choices":[{"delta":{"content":"CR2"}}]}\r\rdata: [DONE]\r\r',
        ]));
        assert.equal(crRes.rawText, 'CR1CR2', 'unit: CR-only split across chunks must parse cleanly');
        assert.equal(crRes.completed, true, 'unit: CR-only [DONE] must mark completed=true');

        const crlfRes = await parseStream(makeChunkedStream([
          ': keepalive\r', '\n',
          'data: {"choices":[{"delta":{"content":"L1"}}]}\r', '\n\r', '\n',
          'data: {"choices":[{"delta":{"content":"L2"}}]}\r\n\r\n',
          'data: [DONE]\r\n\r\n',
        ]));
        assert.equal(crlfRes.rawText, 'L1L2', 'unit: split CRLF must parse cleanly');
        assert.equal(crlfRes.completed, true);

        const utf8Text = 'Xin chào 3D 🚀✨ — khối lập phương';
        const utf8Res = await parseStream(makeByteStream(`data: ${JSON.stringify({ choices: [{ delta: { content: utf8Text } }] })}\n\ndata: [DONE]\n\n`));
        assert.equal(utf8Res.rawText, utf8Text, 'unit: 1-byte split UTF-8 must decode cleanly');
        assert.equal(utf8Res.completed, true);

        const rawEvents = [];
        const multiPayload = 'data: {"choices":[{"delta":\ndata:\ndata: {"content":"AfterEmpty"}}]}\n\ndata: [DONE]\n\n';
        const multiRes = await parseStream(makeChunkedStream([multiPayload]), { onEvent: (ev) => rawEvents.push(ev) });
        assert.equal(rawEvents[0]?.data, '{"choices":[{"delta":\n\n{"content":"AfterEmpty"}}]}', 'unit: empty data: must preserve exact \\n\\n before JSON.parse');
        assert.equal(multiRes.rawText, 'AfterEmpty');
        assert.equal(multiRes.completed, true);

        async function* strBomGen() {
          yield '\uFEFFdata: {"choices":[{"delta":{"content":"A\uFEFFB"}}]}\n\ndata: [DONE]\n\n';
        }
        const bomRes = await parseStream(strBomGen());
        assert.equal(bomRes.rawText, 'A\uFEFFB', 'unit: strip leading string BOM once without removing interior BOM');
        assert.equal(bomRes.completed, true);
        deps.recordMode?.('SSE-B-01', 'unit', { evidence: true });

        // 2. Local Python & Edge CF end-to-end passthrough (CR-only with escaped secret + CRLF + multiline + Unicode -> parseOpenAiSseStream)
        const secKey = 'sk-test-sse-b01-managed';
        const escKey = `\\u0073${secKey.slice(1)}`;
        const e2eChunks = [
          'data: {"choices":[{"delta":{"content":"PyCR 🚀"}}]}\r',
          `\rdata: {"choices":[{"delta":{"content":" \u2028${escKey}\u2029"}}]}\r\rdata: {"choices":[{"delta":\r\ndata:\r\ndata: {"content":" Multi"}}]}\r\n\r\n`,
          'data: [DONE]\r\r',
        ];
        const pyRes = await runPy({
          config: { openAiKey: secKey, provider: 'openai' },
          upstreamResponses: [{ status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: e2eChunks }],
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', stream: true, messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'SSE-B-01', 'local_py_sse_framing');
        assert.equal(pyRes.results[0].status, 200);
        assert.equal(pyRes.results[0].raw.includes('PyCR 🚀'), true, 'local_py: CR-only + CRLF + multiline must preserve valid CR-only line');
        assert.equal(pyRes.results[0].raw.includes(secKey), false, 'local_py: CR-only escaped secret must be redacted');
        const pyParsed = await parseStream(makeStream([pyRes.results[0].raw]));
        assert.equal(pyParsed.rawText, 'PyCR 🚀 \u2028[REDACTED]\u2029 Multi', 'local_py: CR-only + CRLF + multiline + Unicode must survive redactor into parser');
        assert.equal(pyParsed.completed, true, 'local_py: CR-only [DONE] must complete');
        deps.recordMode?.('SSE-B-01', 'local_py', { evidence: pyRes.upstreamCalls.length === 1 });

        if (deps.skipEdgeMode) {
          deps.onModeSkipped?.('SSE-B-01', 'edge_cf');
          return;
        }
        let edgeCalls = 0;
        await withEdgeMockFetch(async () => new Response(makeStream(e2eChunks), {
          status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        }), async (calls) => {
          const resp = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEY: secKey });
          assert.equal(resp.status, 200);
          const edgeRaw = await resp.text();
          assert.equal(edgeRaw.includes('PyCR 🚀'), true, 'edge_cf: CR-only + CRLF + multiline must preserve valid CR-only line');
          const edgeParsed = await parseStream(makeStream([edgeRaw]));
          assert.equal(edgeParsed.rawText, 'PyCR 🚀 \u2028[REDACTED]\u2029 Multi', 'edge_cf: CR-only + CRLF + multiline + Unicode must survive redactor into parser');
          assert.equal(edgeParsed.completed, true, 'edge_cf: CR-only [DONE] must complete');
          edgeCalls = calls.length;
        });
        deps.recordMode?.('SSE-B-01', 'edge_cf', { evidence: edgeCalls === 1 });
      },
    }),

    defineProbe({
      id: 'SSE-B-02', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // 1. Unit: Byte-accurate caps (line, event, stream, output) using 4-byte UTF-8 emojis (char length < cap, byte length > cap!)
        const emoji200 = '🚀'.repeat(200); // 400 UTF-16 code units, 800 UTF-8 bytes
        const lineSource = makeStream([`data: ${emoji200}`]);
        await assertRejectsWithCode(
          () => parseStream(lineSource, { maxLineBytes: 512 }),
          'E_SSE_LINE_TOO_LARGE',
          'unit: UTF-8 byte line cap must trigger on 800-byte line when cap=512',
        );
        assert.equal(lineSource.locked, false, 'unit: lineSource must be unlocked after E_SSE_LINE_TOO_LARGE');

        const evSource = makeStream([`data: ${'a'.repeat(300)}\n`, `data: ${'b'.repeat(300)}\n\n`]);
        await assertRejectsWithCode(
          () => parseStream(evSource, { maxLineBytes: 1024, maxEventBytes: 512 }),
          'E_SSE_EVENT_TOO_LARGE',
          'unit: multiline event cap must trigger on 601-byte event when maxEventBytes=512',
        );
        assert.equal(evSource.locked, false, 'unit: evSource must be unlocked after E_SSE_EVENT_TOO_LARGE');

        const stSource = makeStream([
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'a'.repeat(300) } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'b'.repeat(300) } }] })}\n\n`,
          'data: [DONE]\n\n',
        ]);
        await assertRejectsWithCode(
          () => parseStream(stSource, { maxStreamBytes: 512 }),
          'E_SSE_STREAM_TOO_LARGE',
          'unit: stream byte cap must trigger when cumulative stream exceeds maxStreamBytes',
        );
        assert.equal(stSource.locked, false);

        const outSource = makeStream([
          `data: ${JSON.stringify({ choices: [{ delta: { content: '🚀'.repeat(100) } }] })}\n\n`, // 400 bytes
          `data: ${JSON.stringify({ choices: [{ delta: { content: '🚀'.repeat(100) } }] })}\n\n`, // +400 = 800 bytes
          'data: [DONE]\n\n',
        ]);
        await assertRejectsWithCode(
          () => parseStream(outSource, { maxOutputBytes: 600 }),
          'E_SSE_OUTPUT_TOO_LARGE',
          'unit: output byte cap must measure UTF-8 bytes and reject at 800 > 600',
        );
        assert.equal(outSource.locked, false);
        deps.recordMode?.('SSE-B-02', 'unit', { evidence: true });

        // 2. Backend oversized 64K data line isolation (preceded AND followed by data: lines without blank lines -> MUST emit isolated E_SSE_LINE_TOO_LONG error event -> parser rejects with E_SSE_LINE_TOO_LONG)
        const hugeData = `data: {"choices":[{"delta":{"content":"${'x'.repeat(70000)}"}}]}\n`;
        const oversizedChunks = [
          'data: {"choices":[{"delta":{"content":"before"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"prior_unclosed"}}]}\n',
          ': keep-alive\n',
          hugeData,
          ': second-case\ndata: [DONE]\r: pending', '\r',
          hugeData.slice(0, 68000), hugeData.slice(68000),
          'data: {"choices":[{"delta":{"content":"after"}}]}\n\ndata: [DONE]\n\n',
        ];
        const assertPendingMarkerRejected = async (wire, label) => {
          const parts = wire.split(': second-case\n');
          assert.equal(parts.length, 2);
          assert.ok(parts[1].includes('E_SSE_LINE_TOO_LONG'));
          await assertRejectsWithCode(() => parseStream(makeStream([parts[1]])),
            'E_STREAM_ERROR', `${label}: oversize must never dispatch pending DONE`);
        };
        const pyOv = await runPy({
          config: { openAiKey: 'sk-test-sse-b02-managed', provider: 'openai' },
          upstreamResponses: [{ status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: oversizedChunks }],
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', stream: true, messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'SSE-B-02', 'local_py_oversized_isolation');
        assert.ok(
          pyOv.results[0].raw.split(': second-case')[0].includes('\n\r\ndata: {"error":{"code":"E_SSE_LINE_TOO_LONG","message":"SSE data line too long"}}\n\n'),
          'local_py: oversized error event must be isolated with leading & trailing blank-line boundaries',
        );
        await assertRejectsWithCode(
          () => parseStream(makeStream([pyOv.results[0].raw])),
          'E_SSE_LINE_TOO_LONG',
          'local_py: isolated E_SSE_LINE_TOO_LONG must fail client parser cleanly',
        );
        await assertPendingMarkerRejected(pyOv.results[0].raw, 'local_py');
        const interrupted = await runPy({
          config: { openAiKey: 'sk-test-sse-b02-managed', provider: 'openai' },
          upstreamResponses: [{
            status: 200, headers: { 'Content-Type': 'text/event-stream' }, readError: 'private-diagnostic',
            chunks: ['data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"stop"}]}\n\n'],
          }],
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', stream: true, messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'SSE-B-02', 'local_py_interrupted');
        assert.equal(interrupted.upstreamCalls.length, 1);
        const interruptedWire = interrupted.results[0].raw;
        assert.ok(interruptedWire.includes('partial') && !interruptedWire.includes('private-diagnostic'));
        await assertRejectsWithCode(() => parseStream(makeStream([interruptedWire])),
          'E_SSE_INTERRUPTED', 'local_py: disconnect after stop cannot be clean EOF');
        deps.recordMode?.('SSE-B-02', 'local_py', { evidence: pyOv.upstreamCalls.length === 1 });

        let edgeCalls = 0;
        await withEdgeMockFetch(async () => new Response(makeStream(oversizedChunks), {
          status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        }), async (calls) => {
          const resp = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEY: 'sk-test-sse-b02-managed' });
          const raw = await resp.text();
          assert.ok(
            raw.split(': second-case')[0].includes('\n\r\ndata: {"error":{"code":"E_SSE_LINE_TOO_LONG","message":"SSE data line too long"}}\n\n'),
            'edge_cf: oversized error event must be isolated with leading & trailing blank-line boundaries',
          );
          await assertRejectsWithCode(
            () => parseStream(makeStream([raw])),
            'E_SSE_LINE_TOO_LONG',
            'edge_cf: isolated E_SSE_LINE_TOO_LONG must fail client parser cleanly',
          );
          await assertPendingMarkerRejected(raw, 'edge_cf');
          edgeCalls = calls.length;
        });
        await withEdgeMockFetch(async () => new Response(null, {
          status: 200, headers: { 'Content-Type': 'text/event-stream' },
        }), async (calls) => {
          const response = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          }), { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', OPENAI_API_KEY: 'sk-test-sse-b02-managed' });
          assert.equal(calls.length, 1);
          assert.equal(response.status, 502, 'edge_cf: missing SSE body must fail closed');
          assert.match(await response.text(), /E_UPSTREAM_UNCERTAIN/);
        });
        deps.recordMode?.('SSE-B-02', 'edge_cf', { evidence: edgeCalls === 1 });
      },
    }),

    defineProbe({
      id: 'SSE-B-03', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // Strict reject on ALL malformed data JSON (even between valid deltas + [DONE], or consecutive single-\n objects!)
        await assertRejectsWithCode(
          () => parseStream(makeChunkedStream([
            'data: {"choices":[{"delta":{"content":"A"}}]}\n\n',
            'data: {bad_json}\n\n',
            'data: {"choices":[{"delta":{"content":"B"}}]}\n\ndata: [DONE]\n\n',
          ])),
          'E_SSE_MALFORMED_JSON',
          'unit: malformed JSON between valid deltas must throw E_SSE_MALFORMED_JSON',
        );
        // Never line-split to rescue consecutive JSON objects missing a blank line
        await assertRejectsWithCode(
          () => parseStream(makeChunkedStream([
            'data: {"choices":[{"delta":{"content":"A"}}]}\ndata: {"choices":[{"delta":{"content":"B"}}]}\n\ndata: [DONE]\n\n',
          ])),
          'E_SSE_MALFORMED_JSON',
          'unit: two JSON objects without blank line must NOT be rescued by splitting lines',
        );
        // Non-object JSON (array / primitive) rejected
        await assertRejectsWithCode(
          () => parseStream(makeChunkedStream(['data: [1,2,3]\n\ndata: [DONE]\n\n'])),
          'E_SSE_MALFORMED_JSON',
          'unit: non-object JSON payload must throw E_SSE_MALFORMED_JSON',
        );
        deps.recordMode?.('SSE-B-03', 'unit', { evidence: true });
      },
    }),

    defineProbe({
      id: 'SSE-B-04', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // 1. event: error takes priority BEFORE [DONE] marker
        await assertRejectsWithCode(
          () => parseStream(makeChunkedStream(['event: error\ndata: [DONE]\n\n'])),
          'E_STREAM_ERROR',
          'unit: event:error with data:[DONE] must reject instead of completing',
        );
        // 2. Bare event: error without data line still rejects
        await assertRejectsWithCode(
          () => parseStream(makeChunkedStream(['event: error\n\n'])),
          'E_STREAM_ERROR',
          'unit: bare event:error must reject',
        );
        // 3. payload.error takes priority EVEN when payload.choices is also present & after first token
        const errWithChoices = await assertRejectsWithCode(
          () => parseStream(makeChunkedStream([
            'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"sneaky"}}],"error":{"message":"choices_and_error"}}\n\n',
          ])),
          'E_STREAM_ERROR',
          'unit: payload.error must win even when choices is present',
        );
        assert.equal(errWithChoices.message, 'choices_and_error');
        // 4. Data after valid dispatched [DONE] is still ignored
        const afterDone = await parseStream(makeChunkedStream([
          'data: {"choices":[{"delta":{"content":"Clean"}}]}\n\n',
          'data: [DONE]\n\n',
          'event: error\ndata: {"error":{"message":"after_done"}}\n\n',
        ]));
        assert.equal(afterDone.rawText, 'Clean');
        assert.equal(afterDone.completed, true);
        deps.recordMode?.('SSE-B-04', 'unit', { evidence: true });
      },
    }),

    defineProbe({
      id: 'SSE-B-05', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // 1. Dispatched [DONE] -> completed=true
        const doneRes = await parseStream(makeChunkedStream(['data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n']));
        assert.equal(doneRes.completed, true);
        // 2. Dispatched finish_reason:'stop' + clean EOF (no [DONE]) -> completed=true
        const stopRes = await parseStream(makeChunkedStream([
          'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        ]));
        assert.equal(stopRes.completed, true, 'unit: dispatched stop + clean EOF must set completed=true');
        assert.equal(stopRes.finishReason, 'stop');
        // 3. finish_reason:'stop' MUST NOT stop reading early: subsequent error wins!
        await assertRejectsWithCode(
          () => parseStream(makeChunkedStream([
            'data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\n',
            'data: {"error":{"message":"post_stop_boom"}}\n\n',
          ])),
          'E_STREAM_ERROR',
          'unit: stop must not terminate reading before subsequent error',
        );
        // 4. length, content_filter, unknown, and conflicting finish_reason WIN over [DONE] -> completed=false
        for (const [label, chunks] of [
          ['length', ['data: {"choices":[{"delta":{"content":"cut"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n']],
          ['content_filter', ['data: {"choices":[{"delta":{"content":"flt"},"finish_reason":"content_filter"}]}\n\ndata: [DONE]\n\n']],
          ['unknown', ['data: {"choices":[{"delta":{"content":"unk"},"finish_reason":"mystery_reason"}]}\n\ndata: [DONE]\n\n']],
          ['conflict', [
            'data: {"choices":[{"delta":{"content":"a"},"finish_reason":"stop"}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
          ]],
        ]) {
          const r = await parseStream(makeChunkedStream(chunks));
          assert.equal(r.completed, false, `unit: finish_reason ${label} must beat [DONE] and set completed=false`);
        }
        // 5. EOF missing blank line discards pending [DONE] and pending stop -> completed=false
        const pendingDone = await parseStream(makeChunkedStream([
          'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n',
        ]));
        assert.equal(pendingDone.completed, false, 'unit: undispatched [DONE] without blank line at EOF must stay completed=false');
        const pendingStop = await parseStream(makeChunkedStream([
          'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
        ]));
        assert.equal(pendingStop.completed, false, 'unit: undispatched stop without blank line at EOF must stay completed=false');
        deps.recordMode?.('SSE-B-05', 'unit', { evidence: true });
      },
    }),

    defineProbe({
      id: 'SSE-B-06', phase: '4.3.1B', category: 'regression', expectRed: false,
      async run() {
        // 1. Same-chunk abort delivers 0 tokens after abort
        const ac1 = new AbortController();
        const deltas = [];
        let err1 = null;
        try {
          await parseStream(makeChunkedStream([
            'data: {"choices":[{"delta":{"content":"t1"}}]}\n\ndata: {"choices":[{"delta":{"content":"t2"}}]}\n\ndata: [DONE]\n\n',
          ]), {
            signal: ac1.signal,
            onTextDelta: (d) => { deltas.push(d); if (d === 't1') ac1.abort(); },
          });
        } catch (e) { err1 = e; }
        assert.equal(err1?.name, 'AbortError', 'unit: same-chunk abort must reject with AbortError');
        assert.deepEqual(deltas, ['t1'], 'unit: must not emit token after abort in same chunk');

        // 2. Adversarial reader whose read() never settles after cancel() still rejects within 60ms
        const ac2 = new AbortController();
        const readEntered = createBarrier();
        let cancelCount = 0;
        let released = false;
        const advReader = {
          read() { readEntered.resolve(); return new Promise(() => {}); },
          cancel() { cancelCount += 1; return Promise.resolve(); },
          releaseLock() { released = true; },
        };
        const p = parseStream(advReader, { signal: ac2.signal });
        await readEntered.promise;
        ac2.abort();
        const settled = await waitSettledWithin(p, 60);
        assert.equal(settled.status, 'rejected', 'unit: adversarial reader must reject within 60ms of abort');
        assert.equal(settled.error?.name, 'AbortError');
        assert.equal(cancelCount, 1);
        assert.equal(released, true, 'unit: adversarial reader lock must be released');
        for (const [data, expected] of [['[DONE]', 'resolved'], ['{oops}', 'rejected']]) {
          let cancels = 0;
          const live = new ReadableStream({
            start(ctrl) { ctrl.enqueue(`data: ${data}\n\n`); },
            cancel() { cancels++; return new Promise(() => {}); },
          });
          const outcome = await waitSettledWithin(parseStream(live), 150);
          assert.equal(outcome.status, expected, 'unit: cleanup must not wait for upstream cancel');
          if (expected === 'resolved') assert.equal(outcome.value.completed, true);
          else assert.equal(outcome.error.code, 'E_SSE_MALFORMED_JSON');
          assert.equal(cancels, 1, 'unit: cancel before releasing reader lock');
          assert.equal(live.locked, false);
        }
        const ac3 = new AbortController();
        let returns = 0;
        const iterable = { [Symbol.asyncIterator]() { return {
          next: () => new Promise(() => {}),
          return() { returns++; return new Promise(() => {}); },
        }; } };
        const pending = parseStream(iterable, { signal: ac3.signal });
        ac3.abort();
        const stopped = await waitSettledWithin(pending, 150);
        assert.equal(stopped.error?.name, 'AbortError');
        assert.equal(returns, 1, 'unit: cancel the active iterator exactly once');
        deps.recordMode?.('SSE-B-06', 'unit', { evidence: true });
      },
    }),
  ];
}
