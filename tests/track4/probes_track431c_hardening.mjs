/**
 * Track 4.3.1C Hardening Regression Probes (ANT-13, ANT-14, ANT-15, ANT-16):
 * Covers Codex independent review counterexamples:
 * - ANT-13: Cross-block, content_block_start, multiline data:, split JSON redaction (Local & Edge)
 * - ANT-14: Strict Anthropic JSON/SSE protocol completion (end_turn / stop_sequence only)
 * - ANT-15: Shared static batch & executor validation (duplicate ID, max 6 args, UTF-8 byte size, no-ID args allowed)
 * - ANT-16: Zero bare/interleaved tool JSON streamed to UI callbacks (including fragmented deltas)
 */
import assert from 'node:assert/strict';
import defaultWorker from '../../cloudflare/worker.js';
import { AICopilot as DefaultAICopilot } from '../../js/ai/ai-copilot.js';
import { parseOpenAiSseStream as defaultParseOpenAiSseStream } from '../../js/ai/sse-stream-parser.js';
import { redactJsonValue as defaultRedactJsonValue } from '../../js/ai/secret-stream-redactor.js';
import { validateNonStreamJsonResponse as defaultValidateJson } from '../../js/ai/bridge-stream-transport.js';
import {
  installToolCalling as defaultInstallToolCalling,
  uninstallToolCalling as defaultUninstallToolCalling,
  createAgentExecutor as defaultCreateAgentExecutor,
} from '../../js/ai/agent-tool-bridge.js';
import { defineProbe } from './probe_runner.mjs';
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

function antEv(type, fields = {}) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
}

function antStream(blocks, stopReason = 'end_turn') {
  let out = antEv('message_start', {
    message: { id: 'msg_h', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null },
  });
  blocks.forEach(([first, ...rest], index) => {
    out += antEv('content_block_start', { index, content_block: { type: 'text', text: first } });
    for (const text of rest) {
      out += antEv('content_block_delta', { index, delta: { type: 'text_delta', text } });
    }
    out += antEv('content_block_stop', { index });
  });
  out += antEv('message_delta', { delta: { stop_reason: stopReason } });
  out += antEv('message_stop');
  return out;
}

function antJson(texts, meta = { type: 'message', stop_reason: 'end_turn' }) {
  return { role: 'assistant', model: 'claude-sonnet-4-6', ...meta, content: texts.map((text) => ({ type: 'text', text })) };
}

function makeRenameAgent() {
  let count = 0;
  const calls = [];
  const agent = {
    scene: {
      rename: async (...args) => {
        count += 1;
        calls.push(args);
        return { ok: true, data: { renamed: args }, committedTxId: `tx_${count}` };
      },
      delete: async (id) => {
        count += 1;
        calls.push(['delete', id]);
        return { ok: true, data: { deleted: id }, committedTxId: `tx_${count}` };
      },
    },
  };
  const defs = [
    { id: 'scene.rename', description: 'Rename object', argsSchema: { prefixItems: [{ type: 'string' }, { type: 'string' }], minItems: 2 } },
    { id: 'scene.delete', description: 'Delete object', requiresConfirm: true, argsSchema: { prefixItems: [{ type: 'string' }], minItems: 1 } },
  ];
  return { agent, defs, getCount: () => count, calls };
}

export function createTrack431cHardeningProbes(deps = {}) {
  const worker = deps.worker || defaultWorker;
  const CopilotClass = deps.AICopilot || DefaultAICopilot;
  const parseStream = deps.parseOpenAiSseStream || defaultParseOpenAiSseStream;
  const redactJson = deps.redactJsonValue || defaultRedactJsonValue;
  const validateJson = deps.validateNonStreamJsonResponse || defaultValidateJson;
  const installBridge = deps.installToolCalling || defaultInstallToolCalling;
  const uninstallBridge = deps.uninstallToolCalling || defaultUninstallToolCalling;
  const createExecutor = deps.createAgentExecutor || defaultCreateAgentExecutor;
  const pyMut = deps.pythonMutation || null;
  const onPyResult = deps.onPyResult || null;
  const runPy = (scenario, probeId, variant) => runLocalPythonScenario(scenario, { mutation: pyMut, probeId, variant, onPyResult });

  return [
    defineProbe({
      id: 'ANT-13', phase: '4.3.1C', category: 'security', expectRed: false,
      async run() {
        const key = 'sk-ant-HardeningByokCrossBlock9876543210';
        const a = key.slice(0, 7);
        const b = key.slice(7);
        const tail = key.slice(10);
        const streams = {
          control: antStream([['', 'hello', ' world']]),
          blocks: antStream([['', a], ['', b]]),
          interleaved: antEv('message_start', { message: { id: 'm_it', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null } })
            + antEv('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
            + antEv('content_block_delta', { index: 0, delta: { type: 'text_delta', text: a } })
            + antEv('content_block_stop', { index: 0 })
            + antEv('content_block_start', { index: 1, content_block: { type: 'thinking', thinking: '' } })
            + antEv('content_block_delta', { index: 1, delta: { type: 'thinking_delta', thinking: 'hmm' } })
            + antEv('content_block_stop', { index: 1 })
            + antEv('content_block_start', { index: 2, content_block: { type: 'text', text: '' } })
            + antEv('content_block_delta', { index: 2, delta: { type: 'text_delta', text: b } })
            + antEv('content_block_stop', { index: 2 })
            + antEv('message_delta', { delta: { stop_reason: 'end_turn' } }) + antEv('message_stop'),
          start: antStream([[a, b]]),
          multi: antStream([['', a, b]]).replaceAll(',"delta":', ',\r\ndata: "delta":'),
        };
        const splitJsonPayload = antJson(Array.from({ length: key.length - 1 }, (_, i) =>
          [key.slice(0, i + 1), key.slice(i + 1), '|']).flat());
        const expectedText = '[REDACTED]|'.repeat(key.length - 1);
        const directSplitRedacted = redactJson(splitJsonPayload, [key]);
        const joinedDirect = (directSplitRedacted.content || []).map((x) => x.text || '').join('');
        assert.equal(joinedDirect.includes(key) || joinedDirect.includes(tail), false, 'js/redactJsonValue splitJSON leaked BYOK');
        assert.equal(joinedDirect, expectedText, 'js/redactJsonValue splitJSON left partial fragments');

        // 1. Local Python: all 5 SSE variants + split JSON
        const pyRes = await runPy({
          config: { provider: 'anthropic' },
          upstreamResponses: [
            { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: [streams.control] },
            { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: [streams.blocks] },
            { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: [streams.interleaved] },
            { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: [streams.start] },
            { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, chunks: [streams.multi] },
            { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(splitJsonPayload) },
          ],
          requests: [
            ...[0, 1, 2, 3, 4].map(() => ({
              method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': key },
              body: { provider: 'anthropic', authMode: 'byok', stream: true, messages: [{ role: 'user', content: 'hi' }] },
            })),
            {
              method: 'POST', path: '/api/ai/chat', headers: { 'X-AI-Provider-Key': key },
              body: { provider: 'anthropic', authMode: 'byok', stream: false, messages: [{ role: 'user', content: 'hi' }] },
            },
          ],
        }, 'ANT-13', 'local_py_cross_block_multi_json');
        const names = ['control', 'blocks', 'interleaved', 'start', 'multi'];
        for (let i = 0; i < names.length; i += 1) {
          const raw = pyRes.results[i].raw;
          const deltas = [];
          const parsed = await parseStream(makeStream([raw]), { protocol: 'anthropic', onTextDelta: (d) => deltas.push(d) });
          assert.equal(parsed.completed, true, `local_py/${names[i]} must complete validly`);
          if (names[i] === 'control') assert.equal(parsed.rawText, 'hello world', 'local_py/control must preserve benign text');
          else {
            assert.equal(raw.includes(key) || raw.includes(tail), false, `local_py/${names[i]} raw wire leaked BYOK`);
            assert.equal(parsed.rawText.includes(key) || parsed.rawText.includes(tail), false, `local_py/${names[i]} rawText leaked BYOK`);
            assert.equal(deltas.join('').includes(key) || deltas.join('').includes(tail), false, `local_py/${names[i]} deltas leaked BYOK`);
          }
        }
        const pySplitText = JSON.stringify(pyRes.results[5].body || {});
        assert.equal(pyRes.results[5].status, 200, 'local_py/splitJSON expected 200');
        assert.equal(pySplitText.includes(key) || pySplitText.includes(tail), false, 'local_py/splitJSON leaked BYOK');
        assert.equal(JSON.parse(pySplitText).choices[0].message.content, expectedText, 'local_py/splitJSON left partial fragments');
        assert.equal((pyRes.stderr || '').includes(key), false, 'local_py logs leaked BYOK');
        deps.recordMode?.('ANT-13', 'local_py', { evidence: pyRes.upstreamCalls.length === 6 });

        // 2. Edge CF: identical 5 SSE variants + split JSON
        const edgeEnv = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0' };
        let qIdx = 0;
        const edgeResponses = [
          ...names.map((n) => () => new Response(makeStream([streams[n]]), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })),
          () => new Response(JSON.stringify(splitJsonPayload), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        ];
        let edgeCalls = 0;
        await withEdgeMockFetch(async () => edgeResponses[qIdx++](), async (calls) => {
          for (const n of names) {
            const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
              method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': key },
              body: JSON.stringify({ provider: 'anthropic', authMode: 'byok', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
            }), edgeEnv);
            assert.equal(r.status, 200, `edge_cf/${n} expected 200`);
            const raw = await r.text();
            const deltas = [];
            const parsed = await parseStream(makeStream([raw]), { protocol: 'anthropic', onTextDelta: (d) => deltas.push(d) });
            assert.equal(parsed.completed, true, `edge_cf/${n} must complete validly`);
            if (n === 'control') assert.equal(parsed.rawText, 'hello world', 'edge_cf/control must preserve benign text');
            else {
              assert.equal(raw.includes(key) || raw.includes(tail), false, `edge_cf/${n} raw wire leaked BYOK`);
              assert.equal(parsed.rawText.includes(key) || parsed.rawText.includes(tail), false, `edge_cf/${n} rawText leaked BYOK`);
              assert.equal(deltas.join('').includes(key) || deltas.join('').includes(tail), false, `edge_cf/${n} deltas leaked BYOK`);
            }
          }
          const rJson = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AI-Provider-Key': key },
            body: JSON.stringify({ provider: 'anthropic', authMode: 'byok', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(rJson.status, 200, 'edge_cf/splitJSON expected 200');
          const txtJson = await rJson.text();
          assert.equal(txtJson.includes(key) || txtJson.includes(tail), false, 'edge_cf/splitJSON leaked BYOK');
          assert.equal(JSON.parse(txtJson).choices[0].message.content, expectedText, 'edge_cf/splitJSON left partial fragments');
          edgeCalls = calls.length;
        });
        deps.recordMode?.('ANT-13', 'edge_cf', { evidence: edgeCalls === 6 });
      },
    }),

    defineProbe({
      id: 'ANT-14', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        const antKey = 'sk-ant-api03-StrictCompletionCheck12345';
        const toolText = JSON.stringify({ id: 't1', tool: 'scene.rename', args: ['A', 'B'] });
        const badMissing = antJson([toolText], {});
        const badNoType = antJson([toolText], { stop_reason: 'end_turn' });
        const badNoStop = antJson([toolText], { type: 'message' });
        const badOpenAiStop = antJson([toolText], { type: 'message', stop_reason: 'stop' });
        const goodStopSeq = antJson(['Sequence OK'], { type: 'message', stop_reason: 'stop_sequence' });

        // 1. Unit SSE: stop_reason="stop" MUST stay completed=false; stop_sequence MUST complete
        const sseBadStop = await parseStream(makeStream([antStream([['', 'hello']], 'stop')]), { protocol: 'anthropic' });
        assert.equal(sseBadStop.completed, false, 'unit: Anthropic SSE stop_reason="stop" must stay completed=false');
        const sseStopSeq = await parseStream(makeStream([antStream([['', 'hello']], 'stop_sequence')]), { protocol: 'anthropic' });
        assert.equal(sseStopSeq.completed, true, 'unit: Anthropic SSE stop_reason="stop_sequence" must complete');
        deps.recordMode?.('ANT-14', 'unit', { evidence: true });

        // 2. Local Python JSON strict envelope & stop_reason
        const pyRes = await runPy({
          config: { anthropicKey: antKey, provider: 'anthropic' },
          upstreamResponses: [badMissing, badNoType, badNoStop, badOpenAiStop, goodStopSeq].map((obj) => ({
            status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj),
          })),
          requests: [0, 1, 2, 3, 4].map(() => ({
            method: 'POST', path: '/api/ai/chat', body: { provider: 'anthropic', stream: false, messages: [{ role: 'user', content: 'hi' }] },
          })),
        }, 'ANT-14', 'local_py_anthropic_strict_completion');
        for (let i = 0; i < 4; i += 1) {
          let accepted = false;
          if (pyRes.results[i].status === 200) {
            try { validateJson(pyRes.results[i].body); accepted = true; } catch (_) {}
          }
          assert.equal(accepted, false, `local_py invalid Anthropic JSON #${i} must be rejected`);
        }
        assert.equal(pyRes.results[4].status, 200, 'local_py stop_sequence JSON must succeed 200');
        assert.equal(validateJson(pyRes.results[4].body).text, 'Sequence OK');
        deps.recordMode?.('ANT-14', 'local_py', { evidence: pyRes.upstreamCalls.length === 5 });

        // 3. Edge CF JSON strict envelope & stop_reason
        const edgeEnv = { ...BASE_EDGE_ENV, COST_AI_CHAT: '0', ANTHROPIC_API_KEY: antKey };
        const edgeList = [badMissing, badNoType, badNoStop, badOpenAiStop,
          antJson([toolText], { type: 'message', stop_reason: ' stop ' }), goodStopSeq];
        let eIdx = 0;
        let edgeCalls = 0;
        await withEdgeMockFetch(async () => new Response(JSON.stringify(edgeList[eIdx++]), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        }), async (calls) => {
          for (let i = 0; i < edgeList.length - 1; i += 1) {
            const r = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: 'anthropic', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
            }), edgeEnv);
            let accepted = false;
            if (r.status === 200) {
              try { validateJson(await r.json()); accepted = true; } catch (_) {}
            }
            assert.equal(accepted, false, `edge_cf invalid Anthropic JSON #${i} must be rejected`);
          }
          const rOk = await worker.fetch(new Request('https://hunger.example/api/ai/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'anthropic', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
          }), edgeEnv);
          assert.equal(rOk.status, 200);
          assert.equal(validateJson(await rOk.json()).text, 'Sequence OK');
          edgeCalls = calls.length;
        });
        deps.recordMode?.('ANT-14', 'edge_cf', { evidence: edgeCalls === edgeList.length });

        // 4. Raw & Bridged Copilot: invalid SSE stop_reason="stop" & invalid JSON -> 0 tool, 0 exec, 0 commit
        const invalidSse = antStream([['', toolText]], 'stop');
        const rawBadSse = antStream([['', '```javascript\nstudio.addCube();\n```']], 'stop');
        let modeCase = 'raw';
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.end(modeCase === 'raw' ? rawBadSse : invalidSse);
        });
        try {
          await withBrowserEnv({ origin: 'https://studio.example' }, async () => {
            const cRaw = createDomlessCopilot({ autoRunCode: true, CopilotClass });
            cRaw.settings.provider = 'anthropic';
            let execs = 0;
            cRaw.executeGeneratedCode = async () => { execs += 1; return true; };
            await withLoopbackFetch(srv.baseUrl, async () => {
              const r = await cRaw.sendPrompt('Tạo hộp');
              assert.equal(r.ok, false, 'raw: Anthropic SSE stop_reason="stop" must fail closed');
            });
            assert.equal(execs, 0, 'raw: invalid stop_reason must execute 0 code');
            assert.equal(cRaw.conversationContext.turns.length, 0, 'raw: invalid stop_reason must commit 0 history');
            deps.recordMode?.('ANT-14', 'raw', { evidence: true });

            modeCase = 'bridged';
            const { agent, defs, getCount } = makeRenameAgent();
            const cBr = createDomlessCopilot({ autoRunCode: false, CopilotClass });
            cBr.settings.provider = 'anthropic';
            let ui = '';
            cBr._createStreamUiController = () => ({ hooks: { onTextDelta: (d) => { ui += d; } }, destroy() {} });
            await installBridge(cBr, { agent, definitions: defs });
            try {
              await withLoopbackFetch(srv.baseUrl, async () => {
                const r = await cBr.sendPrompt('Đổi tên');
                assert.equal(r.ok, false, 'bridged: Anthropic SSE stop_reason="stop" must fail closed');
              });
            } finally { uninstallBridge(cBr); }
            assert.equal(getCount(), 0, 'bridged: invalid SSE stop_reason must execute 0 tools');
            assert.equal(ui.includes('scene.rename'), false, 'bridged: invalid SSE must not leak raw tool JSON to UI');
            assert.equal(cBr.conversationContext.turns.length, 0, 'bridged: invalid SSE must commit 0 history');
            deps.recordMode?.('ANT-14', 'bridged', { evidence: true });
          });
        } finally { await srv.close(); }
      },
    }),

    defineProbe({
      id: 'ANT-15', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        const call1 = { id: 'abc', tool: 'scene.rename', args: ['A', 'B'] };
        const noIdCall = { tool: 'scene.rename', args: ['A', 'B'] };
        const scenarios = [
          { name: 'duplicate_id', payload: JSON.stringify({ tool_calls: [call1, call1] }), maxArgBytes: 4096, expectOk: false, expectCount: 0 },
          { name: 'bad_arity', payload: JSON.stringify({ tool_calls: [call1, { id: 'def', tool: 'scene.rename', args: Array(7).fill('x') }] }), maxArgBytes: 4096, expectOk: false, expectCount: 0 },
          { name: 'utf8_bytes', payload: JSON.stringify({ tool_calls: [call1, { id: 'def', tool: 'scene.rename', args: ['😀', '😀'] }] }), maxArgBytes: 11, expectOk: false, expectCount: 0 },
          { name: 'no_id_same_args', payload: JSON.stringify({ tool_calls: [noIdCall, noIdCall] }), maxArgBytes: 4096, expectOk: true, expectCount: 2 },
        ];
        // Direct executor UTF-8 byte enforcement (single call)
        const single = makeRenameAgent();
        const exec = createExecutor(single.agent, { defs: new Map(single.defs.map((d) => [d.id, d])), maxArgBytes: 11 });
        const utf8Single = await exec.execute({ tool: 'scene.rename', args: ['😀', '😀'] });
        assert.equal(utf8Single.ok, false, 'executor: UTF-8 byte size 15 > 11 must reject even when UTF-16 length is 11');
        assert.equal(single.getCount(), 0);

        let curPayload = '';
        let hop = 0;
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.end(antStream([['', hop++ === 0 ? curPayload : 'done']]));
        });
        try {
          await withBrowserEnv({ origin: 'https://studio.example' }, async () => {
            for (const sc of scenarios) {
              hop = 0;
              curPayload = sc.payload;
              const { agent, defs, getCount } = makeRenameAgent();
              const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
              copilot.settings.provider = 'anthropic';
              let ui = '';
              copilot._createStreamUiController = () => ({ hooks: { onTextDelta: (d) => { ui += d; } }, destroy() {} });
              await installBridge(copilot, { agent, definitions: defs, maxArgBytes: sc.maxArgBytes, approve: () => false });
              try {
                await withLoopbackFetch(srv.baseUrl, async () => {
                  const r = await copilot.sendPrompt(`Run ${sc.name}`);
                  assert.equal(r.ok, sc.expectOk, `ANT-15/${sc.name}: expected ok=${sc.expectOk}, got ${JSON.stringify(r)}`);
                });
              } finally { uninstallBridge(copilot); }
              assert.equal(getCount(), sc.expectCount, `ANT-15/${sc.name}: expected ${sc.expectCount} tool execs, got ${getCount()}`);
              assert.equal(ui.includes('scene.rename'), false, `ANT-15/${sc.name}: must not leak tool JSON to UI`);
            }
          });
        } finally { await srv.close(); }
        deps.recordMode?.('ANT-15', 'bridged', { evidence: true });
      },
    }),

    defineProbe({
      id: 'ANT-16', phase: '4.3.1C', category: 'regression', expectRed: false,
      async run() {
        const bareCall = JSON.stringify({ id: 'abc', tool: 'scene.rename', args: ['A', 'B'] });
        // Split bare JSON across tiny 5-char deltas AND interleaved prose + bare JSON + benign JSON
        const splitChunks = (txt, n = 5) => {
          const out = [];
          for (let i = 0; i < txt.length; i += n) out.push(txt.slice(i, i + n));
          return out;
        };
        let mode = 'bare';
        let hop = 0;
        const srv = await startSseLoopbackServer(async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          if (mode === 'nameOnly' || mode === 'large') {
            const payload = mode === 'nameOnly'
              ? JSON.stringify({ name: 'scene.rename' })
              : JSON.stringify({ padding: 'a'.repeat(66000), tool: 'scene.rename', args: ['A', 'B'] });
            res.end(antStream([['', ...(hop++ === 0 ? splitChunks(payload, 1000) : ['All done.'])]]));
          } else if (mode === 'bare') {
            res.end(antStream([['', ...(hop++ === 0 ? splitChunks(bareCall, 5) : ['All done.'])]]));
          } else if (mode === 'interleaved') {
            const mixed = `Đang đổi tên...\n${bareCall}`;
            res.end(antStream([['', ...(hop++ === 0 ? splitChunks(mixed, 6) : ['Đã đổi tên xong.'])]]));
          } else {
            res.end(antStream([['', ...splitChunks('Mẫu cấu hình: {"color":"red","count":2} hợp lệ.', 7)]]));
          }
        });
        try {
          await withBrowserEnv({ origin: 'https://studio.example' }, async () => {
            for (const m of ['bare', 'interleaved', 'benign_json', 'nameOnly', 'large']) {
              mode = m;
              hop = 0;
              const { agent, defs, getCount } = makeRenameAgent();
              const copilot = createDomlessCopilot({ autoRunCode: false, CopilotClass });
              copilot.settings.provider = 'anthropic';
              let ui = '';
              copilot._createStreamUiController = () => ({ hooks: { onTextDelta: (d) => { ui += d; } }, destroy() {} });
              await installBridge(copilot, { agent, definitions: defs });
              try {
                await withLoopbackFetch(srv.baseUrl, async () => {
                  const r = await copilot.sendPrompt(`Test ${m}`);
                  assert.equal(r.ok, true, `ANT-16/${m}: expected ok=true, got ${JSON.stringify(r)}`);
                });
              } finally { uninstallBridge(copilot); }
              assert.equal(ui.includes('scene.rename') || ui.includes('"padding"'), false, `ANT-16/${m}: raw tool JSON leaked into UI deltas`);
              if (['bare', 'nameOnly', 'large'].includes(m)) {
                assert.equal(getCount(), 1, 'ANT-16/bare must execute tool once');
                assert.equal(ui, 'All done.', `ANT-16/bare UI must contain final once, got: ${JSON.stringify(ui)}`);
              } else if (m === 'interleaved') {
                assert.equal(getCount(), 1, 'ANT-16/interleaved must execute tool once');
                assert.equal(ui.split('Đang đổi tên...').length - 1, 1, 'ANT-16/interleaved must preserve prose once');
                assert.equal(ui.split('Đã đổi tên xong.').length - 1, 1, 'ANT-16/interleaved must emit final once');
              } else {
                assert.equal(getCount(), 0);
                assert.ok(ui.includes('{"color":"red","count":2}'), `ANT-16/benign_json must preserve non-tool JSON, got: ${ui}`);
              }
            }
          });
        } finally { await srv.close(); }
        deps.recordMode?.('ANT-16', 'bridged', { evidence: true });
      },
    }),
  ];
}
