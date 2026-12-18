/**
 * Track 4.3.1C Native Anthropic Adapter, Vision, Protocol Completion & Error Classification Probes
 * (ANT-01, ANT-02, ANT-03, ANT-04, ANT-06).
 */
import assert from 'node:assert/strict';
import defaultWorker from '../../cloudflare/worker.js';
import { AICopilot as DefaultAICopilot } from '../../js/ai/ai-copilot.js';
import { parseOpenAiSseStream as defaultParseOpenAiSseStream } from '../../js/ai/sse-stream-parser.js';
import { classifyUpstreamHttpError } from '../../js/ai/ai-request-policy.js';
import { defineProbe } from './probe_runner.mjs';
import { makeChunkedStream, createDomlessCopilot, startSseLoopbackServer, withLoopbackFetch } from './fixtures_track430_sse.mjs';
import { withDomStubs } from './test_helpers.mjs';
import { TINY_PNG_DATA_URL, runLocalPythonScenario } from './track431a2_contract_vectors.mjs';
import { BASE_EDGE_ENV, withEdgeMockFetch } from './probes_track431a2_backend_routing.mjs';

function makeStream(chunks) {
  return new ReadableStream({
    start(ctrl) {
      for (const ch of chunks) ctrl.enqueue(typeof ch === 'string' ? new TextEncoder().encode(ch) : ch);
      ctrl.close();
    },
  });
}

async function assertRejectsCode(fn, expectedCode, label) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  if (err && (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError)) throw err;
  assert.ok(err instanceof Error, `${label}: expected Error(${expectedCode}), resolved without throwing`);
  if (expectedCode instanceof RegExp) {
    assert.match(String(err.code || err.message), expectedCode, `${label}: unexpected err=${err.code}/${err.message}`);
  } else if (expectedCode) {
    assert.equal(err.code, expectedCode, `${label}: expected code=${expectedCode}, got ${err.code} (${err.message})`);
  }
  return err;
}

export function createTrack431cAnthropicProbes(deps = {}) {
  const worker = deps.worker || defaultWorker;
  const CopilotClass = deps.AICopilot || DefaultAICopilot;
  const parseStream = deps.parseOpenAiSseStream || defaultParseOpenAiSseStream;
  const classifyErr = deps.classifyUpstreamHttpError || classifyUpstreamHttpError;
  const pyMut = deps.pythonMutation || null;
  const onPyResult = deps.onPyResult || null;
  const runPy = (scenario, probeId, variant) => runLocalPythonScenario(scenario, { mutation: pyMut, probeId, variant, onPyResult });

  return [
    defineProbe({
      id: 'ANT-01', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        const antKey = 'sk-ant-api03-ManagedAnt01HappyPath999';
        const jsonResp = {
          id: 'msg_01', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
          content: [
            { type: 'thinking', thinking: 'internal secret thought' },
            { type: 'text', text: 'Anthropic JSON OK' },
          ],
          stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 },
        };
        const sseChunks = [
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_01s","model":"claude-sonnet-4-6"}}\n\n',
          'event: ping\ndata: {"type":"ping"}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hidden_thought"}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Anthropic "}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"SSE OK"}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ];
        const reqMsgs = [
          { role: 'system', content: 'Sys 1' }, { role: 'system', content: 'Sys 2' },
          { role: 'user', content: 'Hello' }, { role: 'user', content: 'World' },
          { role: 'assistant', content: 'Prev' }, { role: 'user', content: 'Next' },
        ];
        const assertAnthropicUpstreamCall = (call, label) => {
          assert.equal(call.url, 'https://api.anthropic.com/v1/messages', `${label} must target official /v1/messages`);
          const hdrs = Object.fromEntries(Object.entries(call.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
          assert.equal(hdrs['x-api-key'], antKey, `${label} must send x-api-key`);
          assert.equal(hdrs['anthropic-version'], '2023-06-01', `${label} must send anthropic-version: 2023-06-01`);
          assert.equal(hdrs.authorization, undefined, `${label} must NEVER send Authorization Bearer to Anthropic`);
          const b = typeof call.body === 'string' ? JSON.parse(call.body) : call.body;
          assert.equal(b.system, 'Sys 1\n\nSys 2', `${label} must lift system prompts to top-level system`);
          assert.equal(b.messages.some((m) => m.role === 'system'), false, `${label} must remove system role from messages[]`);
          assert.equal(b.messages.length, 3, `${label} must merge adjacent same-role user messages`);
          assert.equal(b.messages[0].role, 'user');
          assert.ok(b.temperature <= 1 && b.temperature >= 0, `${label} must clamp Anthropic temperature <= 1`);
          assert.ok(b.max_tokens >= 256 && b.max_tokens <= 16384, `${label} must enforce application cap 16384`);
        };

        // 1. Local Python: non-stream JSON + stream SSE
        const pyRes = await runPy({
          config: { anthropicKey: antKey, provider: 'anthropic' },
          upstreamResponses: [
            { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(jsonResp) },
            { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: sseChunks },
          ],
          requests: [
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'anthropic', model: 'claude-sonnet-4-6', temperature: 1.7, max_tokens: 99999, stream: false, messages: reqMsgs } },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'anthropic', model: 'claude-sonnet-4-6', stream: true, messages: reqMsgs } },
          ],
        }, 'ANT-01', 'local_py_anthropic_happy');
        assert.equal(pyRes.results[0].status, 200, `local_py JSON expected 200, got ${pyRes.results[0].status}: ${pyRes.results[0].raw}`);
        assert.equal(pyRes.results[0].body?.choices?.[0]?.message?.content, 'Anthropic JSON OK', 'local_py JSON must normalize text without exposing thinking');
        assert.equal(pyRes.results[0].body?.choices?.[0]?.finish_reason, 'stop');
        assert.equal(pyRes.upstreamCalls.length, 2);
        for (const call of pyRes.upstreamCalls) assertAnthropicUpstreamCall(call, 'local_py');
        assert.equal(pyRes.results[1].status, 200);
        const pyParsed = await parseStream(makeStream([pyRes.results[1].raw]), { protocol: 'anthropic' });
        assert.equal(pyParsed.rawText.includes('hidden_thought'), false, 'thinking_delta must never leak to UI text');
        assert.equal(pyParsed.rawText, 'Anthropic SSE OK');
        assert.equal(pyParsed.completed, true);
        deps.recordMode?.('ANT-01', 'local_py', { evidence: pyRes.upstreamCalls.length === 2 });
        if (!deps.skipEdgeMode) {
          const edgeEnv = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', ANTHROPIC_API_KEY: antKey };
          let idx = 0;
          let edgeCalls = 0;
          await withEdgeMockFetch(async () => (
            idx++ === 0
              ? new Response(JSON.stringify(jsonResp), { status: 200, headers: { 'Content-Type': 'application/json' } })
              : new Response(makeStream(sseChunks), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
          ), async (calls) => {
            const cfgNoKey = await (await worker.fetch(new Request('https://hunger.example/api/config'), { ...BASE_EDGE_ENV, COST_AI_CHAT: '0' })).json();
            assert.equal(cfgNoKey.providers?.anthropic?.serverKeysAvailable, false, 'edge_cf: anthropic.serverKeysAvailable must be false without ANTHROPIC_API_KEY');
            const r0 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: 'anthropic', model: 'claude-sonnet-4-6', temperature: 1.9, max_tokens: 99999, stream: false, messages: reqMsgs }),
            }), edgeEnv);
            assert.equal(r0.status, 200, `edge_cf JSON expected 200, got ${r0.status}`);
            const j0 = await r0.json();
            assert.equal(j0.choices?.[0]?.message?.content, 'Anthropic JSON OK');
            assert.equal(j0.choices?.[0]?.finish_reason, 'stop');
            const r1 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: 'anthropic', model: 'claude-sonnet-4-6', stream: true, messages: reqMsgs }),
            }), edgeEnv);
            assert.equal(r1.status, 200);
            const raw1 = await r1.text();
            const parsed1 = await parseStream(makeStream([raw1]), { protocol: 'anthropic' });
            assert.equal(parsed1.rawText, 'Anthropic SSE OK');
            assert.equal(parsed1.completed, true);
            assert.equal(calls.length, 2);
            for (const c of calls) assertAnthropicUpstreamCall(c, 'edge_cf');
            edgeCalls = calls.length;
          });
          deps.recordMode?.('ANT-01', 'edge_cf', { evidence: edgeCalls === 2 });
        } else {
          deps.onModeSkipped?.('ANT-01', 'edge_cf');
        }

        // 3. Raw Copilot E2E with Anthropic SSE & autoRunCode=true
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_r","model":"claude-sonnet-4-6"}}\n\n');
          res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
          res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Đã tạo hộp\\n```javascript\\nstudio.addCube();\\n```"}}\n\n');
          res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
          res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n');
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          res.end();
        });
        try {
          const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
          copilot.settings.provider = 'anthropic';
          copilot.settings.anthropicModel = 'claude-sonnet-4-6';
          let execCalls = 0;
          copilot.executeGeneratedCode = async () => { execCalls += 1; return true; };
          const deltas = [];
          copilot._createStreamUiController = () => ({ hooks: { onTextDelta: (d) => deltas.push(d) }, destroy() {} });
          await withDomStubs(async () => {
            await withLoopbackFetch(srv.baseUrl, async () => {
              const out = await copilot.sendPrompt('Tạo hình hộp');
              assert.equal(out.ok, true, `raw Anthropic E2E expected ok=true, got ${JSON.stringify(out)}`);
              assert.equal(out.executed, true);
              assert.equal(execCalls, 1);
              assert.ok(deltas.join('').includes('Đã tạo hộp'));
              assert.equal(copilot.conversationContext.turns.length, 2);
            });
          });
        } finally {
          await srv.close();
        }
        deps.recordMode?.('ANT-01', 'raw', { evidence: srv.requests.length === 1 });
      },
    }),

    defineProbe({
      id: 'ANT-02', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        const antKey = 'sk-ant-api03-ManagedAnt02Vision999';
        const validImgMsgs = [{
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect mesh' },
            { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
          ],
        }];
        const remoteImgMsgs = [{
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'https://external.example/pic.png' } }],
        }];
        const badMimeMsgs = [{
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' } }],
        }];
        const okJson = JSON.stringify({
          id: 'msg_v', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Vision OK' }], stop_reason: 'end_turn',
        });

        // 1. Local Python
        const pyRes = await runPy({
          config: { anthropicKey: antKey, provider: 'anthropic' },
          upstreamResponses: [{ status: 200, headers: { 'Content-Type': 'application/json' }, body: okJson }],
          requests: [
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'anthropic', stream: false, messages: validImgMsgs } },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'anthropic', stream: false, messages: remoteImgMsgs } },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'anthropic', stream: false, messages: badMimeMsgs } },
          ],
        }, 'ANT-02', 'local_py_anthropic_vision');
        assert.equal(pyRes.results[0].status, 200, 'local_py base64 PNG vision expected 200');
        assert.equal(pyRes.results[1].status, 400, 'local_py remote image URL must reject 400 before fetch');
        assert.equal(pyRes.results[2].status, 400, 'local_py SVG image MIME must reject 400 before fetch');
        assert.equal(pyRes.upstreamCalls.length, 1, 'local_py rejected vision vectors must trigger 0 upstream fetch');
        const sentBody = typeof pyRes.upstreamCalls[0].body === 'string' ? JSON.parse(pyRes.upstreamCalls[0].body) : pyRes.upstreamCalls[0].body;
        const imgBlock = sentBody.messages[0].content.find((b) => b.type === 'image');
        assert.equal(imgBlock?.source?.type, 'base64', 'local_py must convert data URL to Anthropic base64 image block');
        assert.equal(imgBlock?.source?.media_type, 'image/png');
        assert.ok(imgBlock?.source?.data?.length > 10);
        deps.recordMode?.('ANT-02', 'local_py', { evidence: pyRes.upstreamCalls.length === 1 });

        // 2. Edge CF
        const edgeEnv = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', ANTHROPIC_API_KEY: antKey };
        let edgeCalls = 0;
        const postEdge = (messages) => worker.fetch(new Request('https://hunger.example/api/ai/chat', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: 'anthropic', stream: false, messages }),
        }), edgeEnv);
        await withEdgeMockFetch(async () => new Response(okJson, { status: 200, headers: { 'Content-Type': 'application/json' } }), async (calls) => {
          assert.equal((await postEdge(validImgMsgs)).status, 200, 'edge_cf base64 PNG vision expected 200');
          assert.equal((await postEdge(remoteImgMsgs)).status, 400, 'edge_cf remote image URL must reject 400 before fetch');
          assert.equal((await postEdge(badMimeMsgs)).status, 400, 'edge_cf SVG image MIME must reject 400 before fetch');
          assert.equal(calls.length, 1);
          const bodyObj = typeof calls[0].body === 'string' ? JSON.parse(calls[0].body) : calls[0].body;
          const block = bodyObj.messages[0].content.find((b) => b.type === 'image');
          assert.equal(block?.source?.type, 'base64');
          assert.equal(block?.source?.media_type, 'image/png');
          edgeCalls = calls.length;
        });
        deps.recordMode?.('ANT-02', 'edge_cf', { evidence: edgeCalls === 1 });
      },
    }),

    defineProbe({
      id: 'ANT-03', phase: '4.3.1C', category: 'security', expectRed: false,
      async run() {
        // Native tool_use / tool_calls MUST fail closed (0 exec, 0 commit, 0 partial text fallback)
        const antKey = 'sk-ant-api03-ManagedAnt03ToolFailClosed';
        const nativeToolJson = JSON.stringify({
          id: 'msg_tu', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'partial' }, { type: 'tool_use', id: 'tu_1', name: 'scene.clear', input: {} }],
          stop_reason: 'tool_use',
        });
        // 1. Local Python non-stream native tool_use -> fail closed 502
        const pyRes = await runPy({
          config: { anthropicKey: antKey, provider: 'anthropic' },
          upstreamResponses: [{ status: 200, headers: { 'Content-Type': 'application/json' }, body: nativeToolJson }],
          requests: [{ method: 'POST', path: '/api/ai/chat', body: { provider: 'anthropic', stream: false, messages: [{ role: 'user', content: 'hi' }] } }],
        }, 'ANT-03', 'local_py_native_tool_fail_closed');
        assert.equal(pyRes.results[0].status, 502, 'local_py native Anthropic tool_use JSON must fail closed 502');
        assert.equal(pyRes.results[0].body?.error?.code, 'E_UNSUPPORTED_TOOL_PROTOCOL');
        deps.recordMode?.('ANT-03', 'local_py', { evidence: pyRes.upstreamCalls.length === 1 });

        // 2. Edge CF non-stream native tool_use -> fail closed 502
        const edgeEnv = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', ANTHROPIC_API_KEY: antKey };
        let edgeCalls = 0;
        await withEdgeMockFetch(async () => new Response(nativeToolJson, { status: 200, headers: { 'Content-Type': 'application/json' } }), async (calls) => {
          const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'anthropic', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(r.status, 502, 'edge_cf native Anthropic tool_use JSON must fail closed 502');
          const b = await r.json();
          assert.equal(b?.error?.code, 'E_UNSUPPORTED_TOOL_PROTOCOL');
          edgeCalls = calls.length;
        });
        deps.recordMode?.('ANT-03', 'edge_cf', { evidence: edgeCalls === 1 });

        // 3. Unit SSE parser: Anthropic tool_use / input_json_delta & OpenAI delta.tool_calls fail closed
        await assertRejectsCode(() => parseStream(makeChunkedStream([
          'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"foo"}}\n\n',
        ]), { protocol: 'anthropic' }), 'E_UNSUPPORTED_TOOL_PROTOCOL', 'unit: Anthropic tool_use block must fail closed');
        await assertRejectsCode(() => parseStream(makeChunkedStream([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"foo","arguments":"{}"}}]}}]}\n\n',
          'data: [DONE]\n\n',
        ]), { protocol: 'openai' }), 'E_UNSUPPORTED_TOOL_PROTOCOL', 'unit: OpenAI delta.tool_calls must fail closed');
        deps.recordMode?.('ANT-03', 'unit', { evidence: true });

        // 4. Raw Copilot: non-stream JSON truncation (finish_reason=length) & native tool_calls must fail closed (0 exec, 0 commit)
        let reqIdx = 0;
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (reqIdx++ === 0) {
            res.end(JSON.stringify({ model: 'claude-sonnet-4-6', choices: [{ message: { content: '```javascript\nstudio.addCube();\n```' }, finish_reason: 'length' }] }));
          } else {
            res.end(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'partial', tool_calls: [{ id: '1', function: { name: 'a', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }));
          }
        });
        try {
          const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
          let execCalls = 0;
          copilot.executeGeneratedCode = async () => { execCalls += 1; return true; };
          await withDomStubs(async () => {
            await withLoopbackFetch(srv.baseUrl, async () => {
              copilot.settings.provider = 'anthropic';
              const r1 = await copilot.sendPrompt('Tạo hộp');
              assert.equal(r1.ok, false, 'raw: non-stream JSON finish_reason=length must fail closed');
              copilot.settings.provider = 'openai';
              const r2 = await copilot.sendPrompt('Tạo hộp');
              assert.equal(r2.ok, false, 'raw: non-stream JSON native tool_calls must fail closed');
            });
          });
          assert.equal(execCalls, 0, 'raw: truncated/unsupported JSON must execute 0 code');
          assert.equal(copilot.conversationContext.turns.length, 0, 'raw: must commit 0 history');
        } finally { await srv.close(); }
        deps.recordMode?.('ANT-03', 'raw', { evidence: srv.requests.length === 2 });
      },
    }),

    defineProbe({
      id: 'ANT-04', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        // Full Anthropic protocol state machine & strict protocol lock
        // 1. OpenAI [DONE] cannot complete Anthropic; Anthropic message_stop cannot complete OpenAI
        await assertRejectsCode(() => parseStream(makeChunkedStream([
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
        ]), { protocol: 'anthropic' }), 'E_SSE_PROTOCOL_MISMATCH', 'unit: OpenAI payload rejected under protocol=anthropic');
        await assertRejectsCode(() => parseStream(makeChunkedStream([
          'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n',
        ]), { protocol: 'openai' }), 'E_SSE_PROTOCOL_MISMATCH', 'unit: Anthropic payload rejected under protocol=openai');
        await assertRejectsCode(() => parseStream(makeChunkedStream([
          'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n',
          'data: [DONE]\n\n',
        ]), { protocol: 'anthropic' }), 'E_SSE_PROTOCOL_MISMATCH', 'unit: OpenAI [DONE] rejected under protocol=anthropic');

        const antFrame = (e, d) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`;
        const okStart = antFrame('message_start', { type: 'message_start', message: { id: 'm_u' } });
        const txtStart = antFrame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        const txtDelta = (t) => antFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } });
        const txtStop = antFrame('content_block_stop', { type: 'content_block_stop', index: 0 });
        const msgDelta = (r) => antFrame('message_delta', { type: 'message_delta', delta: { stop_reason: r } });
        const msgStop = antFrame('message_stop', { type: 'message_stop' });

        // 2. Error after message_delta(end_turn) BEFORE message_stop MUST throw
        await assertRejectsCode(() => parseStream(makeChunkedStream([
          okStart, txtStart, txtDelta('hi'), txtStop, msgDelta('end_turn'),
          antFrame('error', { type: 'error', error: { type: 'overloaded_error', message: 'late_before_stop' } }), msgStop,
        ]), { protocol: 'anthropic' }), 'E_STREAM_ERROR', 'unit: error after end_turn before message_stop must throw');

        // 3. EOF after message_delta(end_turn) missing message_stop -> completed=false
        const missingStop = await parseStream(makeChunkedStream([okStart, txtStart, txtDelta('hi'), txtStop, msgDelta('end_turn')]), { protocol: 'anthropic' });
        assert.equal(missingStop.completed, false, 'unit: Anthropic EOF missing message_stop must stay completed=false');

        // 4. Bare message_stop without message_delta stop_reason -> completed=false
        const bareStop = await parseStream(makeChunkedStream([okStart, txtStart, txtDelta('hi'), txtStop, msgStop]), { protocol: 'anthropic' });
        assert.equal(bareStop.completed, false, 'unit: message_stop alone without stop_reason must not complete');

        // 5. Undispatched message_stop (no blank line) -> completed=false
        const unterminated = await parseStream(makeChunkedStream([okStart, msgDelta('end_turn'), 'event: message_stop\ndata: {"type":"message_stop"}']), { protocol: 'anthropic' });
        assert.equal(unterminated.completed, false, 'unit: undispatched message_stop at EOF must stay completed=false');

        // 6. max_tokens / refusal / pause_turn beat message_stop -> completed=false
        for (const reason of ['max_tokens', 'refusal', 'pause_turn', 'unknown_reason']) {
          const r = await parseStream(makeChunkedStream([okStart, txtStart, txtDelta('part'), txtStop, msgDelta(reason), msgStop]), { protocol: 'anthropic' });
          assert.equal(r.completed, false, `unit: stop_reason=${reason} must beat message_stop and stay completed=false`);
        }

        // 7. Invalid block state (delta without start, duplicate start, unclosed block at message_delta)
        await assertRejectsCode(() => parseStream(makeChunkedStream([okStart, txtDelta('orphan')]), { protocol: 'anthropic' }),
          'E_SSE_INVALID_STATE', 'unit: delta without content_block_start must reject');
        await assertRejectsCode(() => parseStream(makeChunkedStream([okStart, txtStart, msgDelta('end_turn')]), { protocol: 'anthropic' }),
          'E_SSE_INVALID_STATE', 'unit: unclosed content block at message_delta must reject');
        deps.recordMode?.('ANT-04', 'unit', { evidence: true });

        // 8. Raw Copilot rejects Anthropic max_tokens SSE with 0 exec & 0 history
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"mr"}}\n\n');
          res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
          res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"```javascript\\nstudio.addCube();\\n```"}}\n\n');
          res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
          res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\n');
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          res.end();
        });
        try {
          const copilot = createDomlessCopilot({ autoRunCode: true, CopilotClass });
          copilot.settings.provider = 'anthropic';
          let execCalls = 0;
          copilot.executeGeneratedCode = async () => { execCalls += 1; return true; };
          await withDomStubs(async () => {
            await withLoopbackFetch(srv.baseUrl, async () => {
              const out = await copilot.sendPrompt('Tạo hộp');
              assert.equal(out.ok, false, 'raw: Anthropic max_tokens must reject ok=false');
            });
          });
          assert.equal(execCalls, 0);
          assert.equal(copilot.conversationContext.turns.length, 0);
        } finally { await srv.close(); }
        deps.recordMode?.('ANT-04', 'raw', { evidence: srv.requests.length === 1 });
      },
    }),

    defineProbe({
      id: 'ANT-06', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        const k1 = 'sk-ant-api03-PoolKeyOne1111111111';
        const k2 = 'sk-ant-api03-PoolKeyTwo2222222222';
        const k3 = 'sk-ant-api03-PoolKeyThree33333333';
        const k4 = 'sk-ant-api03-PoolKeyFour444444444';
        const structured529 = JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
        const structured429 = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Rate limit exceeded' } });
        const quota429 = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Your credit balance is too low' } });

        // Unit sanity
        assert.equal(classifyErr(529, structured529, 'anthropic').canRotateKey, true, 'unit: Anthropic structured 529 must allow rotation');
        assert.equal(classifyErr(529, 'Overloaded', 'anthropic').canRotateKey, false, 'unit: bare 529 must NOT rotate');
        assert.equal(classifyErr(529, structured529, 'openai').canRotateKey, false, 'unit: OpenAI 529 must NOT rotate');
        assert.equal(classifyErr(429, structured429, 'anthropic').canRotateKey, true, 'unit: Anthropic structured 429 rate_limit_error must rotate');
        assert.equal(classifyErr(429, quota429, 'anthropic').canRotateKey, false, 'unit: Anthropic credit/quota 429 must NOT rotate');

        // 1. Local Python: 529 structured rotates max 3 keys; bare 529 stops at 1; 429 quota stops at 1
        const pyRes = await runPy({
          config: { anthropicKeys: [k1, k2, k3, k4], provider: 'anthropic' },
          upstreamResponses: [
            { status: 529, body: structured529 },
            { status: 529, body: structured529 },
            { status: 529, body: structured529 },
            { status: 529, body: 'Overloaded plain text' },
            { status: 429, body: quota429 },
          ],
          requests: [
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'anthropic', stream: false, messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'anthropic', stream: false, messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'anthropic', stream: false, messages: [{ role: 'user', content: 'hi' }] } },
          ],
        }, 'ANT-06', 'local_py_anthropic_errors');
        assert.equal(pyRes.results[0].status, 502, 'local_py structured 529 expected 502');
        assert.equal(pyRes.results[0].body?.error?.retryableSafe, true, 'local_py structured 529 must mark retryableSafe=true');
        assert.equal(pyRes.results[1].status, 502, 'local_py bare 529 must stop at 502 without rotating');
        assert.equal(pyRes.results[1].body?.error?.retryableSafe, false, 'local_py bare 529 must mark retryableSafe=false');
        assert.equal(pyRes.results[2].status, 429, 'local_py quota 429 expected 429');
        assert.equal(pyRes.results[2].body?.error?.retryableSafe, false, 'local_py quota 429 must mark retryableSafe=false');
        assert.equal(pyRes.upstreamCalls.length, 5, `local_py expected 3+1+1=5 upstream calls, got ${pyRes.upstreamCalls.length}`);
        deps.recordMode?.('ANT-06', 'local_py', { evidence: pyRes.upstreamCalls.length === 5 });

        // 2. Edge CF: identical 3+1+1 matrix
        const edgeEnv = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', ANTHROPIC_API_KEYS: `${k1},${k2},${k3},${k4}` };
        const queue = [
          () => new Response(structured529, { status: 529 }),
          () => new Response(structured529, { status: 529 }),
          () => new Response(structured529, { status: 529 }),
          () => new Response('Overloaded plain text', { status: 529 }),
          () => new Response(quota429, { status: 429 }),
        ];
        let qIdx = 0;
        let edgeCalls = 0;
        await withEdgeMockFetch(async () => queue[qIdx++](), async (calls) => {
          const r0 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'anthropic', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(r0.status, 502);
          assert.equal((await r0.json())?.error?.retryableSafe, true);
          const r1 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'anthropic', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(r1.status, 502);
          assert.equal((await r1.json())?.error?.retryableSafe, false);
          const r2 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'anthropic', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(r2.status, 429);
          assert.equal((await r2.json())?.error?.retryableSafe, false);
          edgeCalls = calls.length;
        });
        assert.equal(edgeCalls, 5, `edge_cf expected 3+1+1=5 upstream calls, got ${edgeCalls}`);
        deps.recordMode?.('ANT-06', 'edge_cf', { evidence: edgeCalls === 5 });
      },
    }),
  ];
}
