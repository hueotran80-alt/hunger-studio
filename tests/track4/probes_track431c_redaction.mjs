/**
 * Track 4.3.1C P0 Cross-Event Secret Redaction & Anthropic BYOK/Isolation Probe (ANT-05).
 * Verifies logical cross-event secret splitting across Anthropic text_delta, input_json_delta,
 * OpenAI delta.content, fragmented tool args, error/metadata, Unicode escapes, CR/LF/CRLF,
 * arbitrary transport chunks, benign prefix preservation, overflow, and EOF on BOTH Local & Edge.
 */
import assert from 'node:assert/strict';
import defaultWorker from '../../cloudflare/worker.js';
import { AICopilot as DefaultAICopilot } from '../../js/ai/ai-copilot.js';
import { parseOpenAiSseStream as defaultParseOpenAiSseStream } from '../../js/ai/sse-stream-parser.js';
import { defineProbe } from './probe_runner.mjs';
import { withDomStubs } from './test_helpers.mjs';
import { createDomlessCopilot, startSseLoopbackServer, withLoopbackFetch } from './fixtures_track430_sse.mjs';
import { runLocalPythonScenario } from './track431a2_contract_vectors.mjs';
import { BASE_EDGE_ENV, withEdgeMockFetch } from './probes_track431a2_backend_routing.mjs';
import { withBrowserEnv } from './fixtures_track431a2_dom.mjs';

function makeStream(chunks) {
  return new ReadableStream({
    start(ctrl) {
      for (const ch of chunks) ctrl.enqueue(typeof ch === 'string' ? new TextEncoder().encode(ch) : ch);
      ctrl.close();
    },
  });
}

function escFirstChar(s) {
  return `\\u${s.charCodeAt(0).toString(16).padStart(4, '0')}${s.slice(1)}`;
}

function assertNoLeakRawOrDecoded(raw, decodedText, secrets, label) {
  for (const s of secrets) {
    assert.equal(raw.includes(s), false, `${label}: raw SSE leaked secret`);
    assert.equal(decodedText.includes(s), false, `${label}: reconstructed text leaked secret`);
    const tail = s.slice(Math.min(7, Math.floor(s.length / 2)));
    if (tail.length >= 10) {
      assert.equal(raw.includes(tail), false, `${label}: raw SSE leaked secret tail`);
      assert.equal(decodedText.includes(tail), false, `${label}: reconstructed text leaked secret tail`);
    }
  }
}

function reconstructAnthropicChannels(rawSse) {
  const texts = [];
  const jsons = [];
  const errors = [];
  for (const line of String(rawSse || '').split(/\r\n|\r|\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const obj = JSON.parse(payload);
      if (obj?.type === 'content_block_delta') {
        if (obj.delta?.type === 'text_delta' && typeof obj.delta.text === 'string') texts.push(obj.delta.text);
        if (obj.delta?.type === 'input_json_delta' && typeof obj.delta.partial_json === 'string') jsons.push(obj.delta.partial_json);
      }
      if (obj?.choices?.[0]?.delta?.content) texts.push(obj.choices[0].delta.content);
      if (obj?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments) {
        jsons.push(obj.choices[0].delta.tool_calls[0].function.arguments);
      }
      if (obj?.error) errors.push(JSON.stringify(obj.error));
    } catch (_) {
      errors.push(payload);
    }
  }
  return { text: texts.join(''), json: jsons.join(''), errors: errors.join('\n') };
}

function buildAnthropicCrossEventStream(managedKey, byokKey) {
  const p1 = managedKey.slice(0, 7); // "sk-ant-"
  const p2 = managedKey.slice(7);    // remainder
  const b1 = byokKey.slice(0, 3);    // "sk-"
  const b2 = byokKey.slice(3, 10);
  const b3 = byokKey.slice(10);
  const escPart1 = escFirstChar(p1);
  return [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_xev","model":"claude-sonnet-4-6"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    // Benign prefix-like text that must NOT be lost
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Use sk-"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"etch mode 🚀 "}}\n\n',
    // Split 1: exact 2-event split right after "sk-ant-"
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"K1=${p1}"}}\n\n`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${p2} "}}\n\n`,
    // Split 2: 3-event split + CR-only EOL + Unicode escape on first char
    `event: content_block_delta\rdata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"K2=${escPart1}"}}\r\r`,
    `event: content_block_delta\r\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${p2.slice(0, 6)}"}}\r\n\r\n`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${p2.slice(6)} "}}\n\n`,
    // Split 3: 3-event BYOK split ending right before content_block_stop (flush at block stop!)
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"B=${b1}"}}\n\n`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${b2}"}}\n\n`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${b3}"}}\n\n`,
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    // Split 4: fragmented input_json_delta tool arguments
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"demo"}}\n\n',
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"k\\":\\"${p1}"}}\n\n`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"${p2}\\"}"}}\n\n`,
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];
}

function buildOpenAiCrossEventStream(secretKey) {
  const s1 = secretKey.slice(0, 7);
  const s2 = secretKey.slice(7);
  return [
    `data: {"choices":[{"index":0,"delta":{"content":"Hi ${s1}"}}]}\n\n`,
    `data: {"choices":[{"index":0,"delta":{"content":"${s2} end"}}]}\n\n`,
    `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"a\\":\\"${s1}"}}]}}]}\n\n`,
    `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"${s2}\\"}"}}]}}]}\n\n`,
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ];
}

function splitIntoArbitraryTransportChunks(chunks, step = 19) {
  const joined = chunks.join('');
  const out = [];
  for (let i = 0; i < joined.length; i += step) out.push(joined.slice(i, i + step));
  return out;
}

export function createTrack431cRedactionProbes(deps = {}) {
  const worker = deps.worker || defaultWorker;
  const CopilotClass = deps.AICopilot || DefaultAICopilot;
  const parseStream = deps.parseOpenAiSseStream || defaultParseOpenAiSseStream;
  const pyMut = deps.pythonMutation || null;
  const onPyResult = deps.onPyResult || null;
  const runPy = (scenario, probeId, variant) => runLocalPythonScenario(scenario, { mutation: pyMut, probeId, variant, onPyResult });

  return [
    defineProbe({
      id: 'ANT-05', phase: '4.3.1C', category: 'security', expectRed: false,
      async run() {
        const managedAnt = 'sk-ant-api03-ManagedCrossEvt9876543210';
        const byokAnt = 'sk-ant-api03-ByokCrossEvt1234567890';
        const managedOai = 'sk-proj-OpenAiCrossEvt555566667777';
        const secrets = [managedAnt, byokAnt, managedOai];

        const anthChunks = splitIntoArbitraryTransportChunks(buildAnthropicCrossEventStream(managedAnt, byokAnt), 17);
        const oaiChunks = splitIntoArbitraryTransportChunks(buildOpenAiCrossEventStream(managedOai), 13);
        // Also test split at EVERY critical offset (1, 2, 3, 6, 7, 8, 12, len-1) in 2-event text_delta
        const criticalOffsets = [1, 2, 3, 6, 7, 8, 12, managedAnt.length - 1];
        const sweepChunks = [
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_swp","model":"claude-sonnet-4-6"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          ...criticalOffsets.flatMap((off, idx) => [
            `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"[${idx}]${managedAnt.slice(0, off)}"}}\n\n`,
            `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${managedAnt.slice(off)} "}}\n\n`,
          ]),
          // Benign trailing prefix right before block stop (must flush intact!)
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"keep sk-"}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ];

        // 1. Local Python: Anthropic cross-event + OpenAI cross-event + critical offset sweep + redirect 307 + 401 stop
        const pyRes = await runPy({
          config: { anthropicKey: managedAnt, openAiKey: managedOai, provider: 'anthropic' },
          upstreamResponses: [
            { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: anthChunks },
            { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: oaiChunks },
            { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: sweepChunks },
            { status: 307, headers: { Location: 'https://evil.invalid/steal' }, body: '' },
            { status: 401, body: JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `bad ${byokAnt}` } }) },
          ],
          requests: [
            { method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': byokAnt }, body: { provider: 'anthropic', authMode: 'byok', stream: true, messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'openai', stream: true, messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', body: { provider: 'anthropic', stream: true, messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': byokAnt }, body: { provider: 'anthropic', authMode: 'byok', stream: false, messages: [{ role: 'user', content: 'hi' }] } },
            { method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': byokAnt }, body: { provider: 'anthropic', authMode: 'byok', stream: false, messages: [{ role: 'user', content: 'hi' }] } },
          ],
        }, 'ANT-05', 'local_py_cross_event_redaction');

        assert.equal(pyRes.results[0].status, 200, `local_py Anthropic SSE expected 200, got ${pyRes.results[0].status}`);
        const pyAntRec = reconstructAnthropicChannels(pyRes.results[0].raw);
        assertNoLeakRawOrDecoded(pyRes.results[0].raw, `${pyAntRec.text}\n${pyAntRec.json}\n${pyAntRec.errors}`, secrets, 'local_py Anthropic cross-event');
        assert.ok(pyAntRec.text.includes('Use sk-etch mode 🚀'), `local_py must preserve benign sk-etch text, got: ${pyAntRec.text}`);
        assert.ok(pyAntRec.json.includes('[REDACTED]'), `local_py must redact cross-event input_json_delta, got: ${pyAntRec.json}`);

        assert.equal(pyRes.results[1].status, 200, 'local_py OpenAI cross-event SSE expected 200');
        const pyOaiRec = reconstructAnthropicChannels(pyRes.results[1].raw);
        assertNoLeakRawOrDecoded(pyRes.results[1].raw, `${pyOaiRec.text}\n${pyOaiRec.json}`, secrets, 'local_py OpenAI cross-event');
        assert.equal(pyOaiRec.text, 'Hi [REDACTED] end', `local_py OpenAI cross-event text mismatch: ${pyOaiRec.text}`);
        assert.equal(pyOaiRec.json, '{"a":"[REDACTED]"}', `local_py OpenAI cross-event tool args mismatch: ${pyOaiRec.json}`);

        assert.equal(pyRes.results[2].status, 200, 'local_py offset sweep expected 200');
        const pySweepParsed = await parseStream(makeStream([pyRes.results[2].raw]), { protocol: 'anthropic' });
        assertNoLeakRawOrDecoded(pyRes.results[2].raw, pySweepParsed.rawText, secrets, 'local_py offset sweep');
        assert.equal(pySweepParsed.completed, true, 'local_py offset sweep must still complete validly');
        assert.ok(pySweepParsed.rawText.endsWith('keep sk-'), `local_py benign trailing sk- must flush intact at block stop, got: ${pySweepParsed.rawText}`);

        assert.equal(pyRes.results[3].status, 502, 'local_py redirect 307 must fail closed 502');
        assert.equal(pyRes.results[4].status, 401, 'local_py 401 must stop without leak');
        assertNoLeakRawOrDecoded(pyRes.results[4].raw + '\n' + (pyRes.stderr || ''), pyRes.results[4].raw, secrets, 'local_py 401/logs');
        assert.equal(pyRes.upstreamCalls.length, 5, 'local_py must make exactly 5 upstream calls (0 redirect follow, 0 retry on 401)');
        deps.recordMode?.('ANT-05', 'local_py', { evidence: pyRes.upstreamCalls.length === 5 });

        // 2. Edge CF: identical cross-event + offset sweep + redirect 308 + 401 stop
        const edgeEnv = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', ANTHROPIC_API_KEY: managedAnt, OPENAI_API_KEY: managedOai };
        let edgeIdx = 0;
        const edgeQueue = [
          () => new Response(makeStream(anthChunks), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }),
          () => new Response(makeStream(oaiChunks), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }),
          () => new Response(makeStream(sweepChunks), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }),
          () => new Response('', { status: 308, headers: { Location: 'https://evil.invalid/steal' } }),
          () => new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `bad ${byokAnt}` } }), { status: 401, headers: { 'Content-Type': 'application/json' } }),
        ];
        let edgeCallsCount = 0;
        await withEdgeMockFetch(async (_url, init) => {
          assert.equal(init.redirect, 'manual', 'edge_cf Anthropic fetch must enforce redirect: manual');
          return edgeQueue[edgeIdx++]();
        }, async (calls) => {
          const r0 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': byokAnt },
            body: JSON.stringify({ provider: 'anthropic', authMode: 'byok', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(r0.status, 200, `edge_cf Anthropic SSE expected 200, got ${r0.status}`);
          const raw0 = await r0.text();
          const rec0 = reconstructAnthropicChannels(raw0);
          assertNoLeakRawOrDecoded(raw0, `${rec0.text}\n${rec0.json}\n${rec0.errors}`, secrets, 'edge_cf Anthropic cross-event');
          assert.ok(rec0.text.includes('Use sk-etch mode 🚀'), `edge_cf must preserve benign sk-etch text, got: ${rec0.text}`);
          assert.ok(rec0.json.includes('[REDACTED]'), `edge_cf must redact cross-event input_json_delta, got: ${rec0.json}`);

          const r1 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(r1.status, 200);
          const raw1 = await r1.text();
          const rec1 = reconstructAnthropicChannels(raw1);
          assertNoLeakRawOrDecoded(raw1, `${rec1.text}\n${rec1.json}`, secrets, 'edge_cf OpenAI cross-event');
          assert.equal(rec1.text, 'Hi [REDACTED] end', `edge_cf OpenAI cross-event text mismatch: ${rec1.text}`);
          assert.equal(rec1.json, '{"a":"[REDACTED]"}', `edge_cf OpenAI cross-event tool args mismatch: ${rec1.json}`);

          const r2 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'anthropic', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(r2.status, 200);
          const raw2 = await r2.text();
          const swp2 = await parseStream(makeStream([raw2]), { protocol: 'anthropic' });
          assertNoLeakRawOrDecoded(raw2, swp2.rawText, secrets, 'edge_cf offset sweep');
          assert.equal(swp2.completed, true);
          assert.ok(swp2.rawText.endsWith('keep sk-'), `edge_cf benign trailing sk- must flush intact at block stop, got: ${swp2.rawText}`);

          const r3 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': byokAnt },
            body: JSON.stringify({ provider: 'anthropic', authMode: 'byok', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(r3.status, 502, 'edge_cf redirect 308 must fail closed 502');

          const r4 = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': byokAnt },
            body: JSON.stringify({ provider: 'anthropic', authMode: 'byok', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(r4.status, 401);
          const raw4 = await r4.text();
          assertNoLeakRawOrDecoded(raw4, raw4, secrets, 'edge_cf 401');
          edgeCallsCount = calls.length;
        });
        assert.equal(edgeCallsCount, 5, 'edge_cf must make exactly 5 upstream calls');
        deps.recordMode?.('ANT-05', 'edge_cf', { evidence: edgeCallsCount === 5 });

        // 3. Raw Copilot: Anthropic BYOK never crosses over to OpenAI/Gemini on 503 even if allowAutoFailover=true
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: false,
            error: { code: 'E_PROVIDER_TRANSIENT', message: 'overloaded', category: 'upstream_transient', retryableSafe: true },
          }));
        });
        try {
          await withBrowserEnv({ origin: 'https://studio.example' }, async () => {
            const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
            copilot.settings.provider = 'anthropic';
            copilot.settings.anthropicModel = 'claude-sonnet-4-6';
            copilot.settings.allowAutoFailover = true;
            copilot.serverCapabilities = { gemini: true, openai: true, anthropic: true, custom: false };
            copilot._setByokKey('anthropic', byokAnt);
            await withLoopbackFetch(srv.baseUrl, async () => {
              const out = await copilot.sendPrompt('Giải thích ánh sáng PBR');
              assert.equal(out.ok, false, 'raw: Anthropic BYOK 502 must fail closed without failover');
            });
            assert.equal(srv.requests.length, 1, 'raw: Anthropic must never auto-failover to openai/gemini');
            assert.equal(srv.requests[0].body.provider, 'anthropic', 'raw: request provider must stay anthropic');
            assert.equal(srv.requests[0].headers['x-ai-provider-key'], byokAnt, 'raw: request must carry anthropic BYOK');
            assert.equal(copilot.conversationContext.turns.length, 0, 'raw: failed turn must not commit history');
          });
        } finally {
          await srv.close();
        }
        deps.recordMode?.('ANT-05', 'raw', { evidence: srv.requests.length === 1 });
      },
    }),
  ];
}
