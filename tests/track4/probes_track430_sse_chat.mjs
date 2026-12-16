/**
 * Track 4.3.0 Characterization Probes (Part B): Provider Completion,
 * Abort Lifecycle, and HTTP Fallback/Error Contracts.
 *
 * Uses probe_runner.mjs directly. Keeps the existing 34 probes in red_probes.mjs untouched.
 */
import assert from 'node:assert/strict';
import { parseOpenAiSseStream } from '../../js/ai/sse-stream-parser.js';
import { handleCloudBff } from '../../cloudflare/cloud-bff.js';
import { defineProbe } from './probe_runner.mjs';
import { TRACK430_FRAMING_PROBES } from './probes_track430_sse_framing.mjs';
import {
  makeChunkedStream,
  createBarrier,
  startSseLoopbackServer,
  createDomlessCopilot,
  withLoopbackFetch,
} from './fixtures_track430_sse.mjs';

export const TRACK430_PROVIDER_ABORT_PROBES = [
  defineProbe({
    id: 'SSE-PRV-01',
    phase: '4.3.0',
    category: 'provider_contract',
    expectRed: false,
    async run() {
      await assert.rejects(
        () => parseOpenAiSseStream(makeChunkedStream(['data: {"error":{"message":"boom_before"}}\n\n'])),
        (err) => err instanceof Error && err.message === 'boom_before',
      );
    },
  }),

  defineProbe({
    id: 'SSE-PRV-02',
    phase: '4.3.0',
    category: 'provider_contract',
    expectRed: true,
    expectedFailureMatch: /swallowed OpenAI error after first token/,
    async run() {
      const stream = makeChunkedStream([
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
        'data: {"error":{"message":"boom_after"}}\n\n',
      ]);
      let caught = null;
      try {
        await parseOpenAiSseStream(stream);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught && /boom_after/.test(caught.message), 'swallowed OpenAI error after first token');
    },
  }),

  defineProbe({
    id: 'SSE-PRV-03',
    phase: '4.3.0',
    category: 'provider_contract',
    expectRed: true,
    expectedFailureMatch: /EOF without provider completion/,
    async run() {
      const stream = makeChunkedStream(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']);
      let err = null;
      let res = null;
      try {
        res = await parseOpenAiSseStream(stream);
      } catch (e) {
        err = e;
      }
      assert.ok(err || res?.completed === false, 'EOF without provider completion resolved silently as complete');
    },
  }),

  defineProbe({
    id: 'SSE-PRV-04',
    phase: '4.3.0',
    category: 'provider_contract',
    expectRed: false,
    async run() {
      const stream = makeChunkedStream([
        'data: {"choices":[{"delta":{"content":"Keep"}}]}\n\n',
        'data: [DONE]\n\ndata: {"choices":[{"delta":{"content":"AFTER_DONE"}}]}\n\ndata: [DONE]\n\n',
      ]);
      const deltas = [];
      const res = await parseOpenAiSseStream(stream, { onTextDelta: (d) => deltas.push(d) });
      assert.equal(res.rawText, 'Keep');
      assert.deepEqual(deltas, ['Keep']);
    },
  }),

  defineProbe({
    id: 'SSE-PRV-05a',
    phase: '4.3.0',
    category: 'provider_contract',
    expectRed: true,
    expectedFailureMatch: /Anthropic text_delta ignored/,
    async run() {
      const stream = makeChunkedStream([
        'event: ping\ndata: {"type":"ping"}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"AnthHi"}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
      const res = await parseOpenAiSseStream(stream);
      assert.equal(res.rawText, 'AnthHi', `Anthropic text_delta ignored (got "${res.rawText}")`);
    },
  }),

  defineProbe({
    id: 'SSE-PRV-05b',
    phase: '4.3.0',
    category: 'provider_contract',
    expectRed: true,
    expectedFailureMatch: /Anthropic message_stop not recognized/,
    async run() {
      // message_stop does not halt stream; trailing event after message_stop is still processed.
      const stream = makeChunkedStream([
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        'data: {"choices":[{"delta":{"content":"TRAILING"}}]}\n\n',
      ]);
      const res = await parseOpenAiSseStream(stream);
      assert.equal(res.rawText, '', `Anthropic message_stop not recognized as completion (got "${res.rawText}")`);
    },
  }),

  defineProbe({
    id: 'SSE-PRV-05c',
    phase: '4.3.0',
    category: 'provider_contract',
    expectRed: false,
    async run() {
      const stream = makeChunkedStream([
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"anth_standalone"}}\n\n',
      ]);
      await assert.rejects(
        () => parseOpenAiSseStream(stream),
        (err) => err instanceof Error && err.message === 'anth_standalone',
      );
    },
  }),

  defineProbe({
    id: 'SSE-PRV-05d',
    phase: '4.3.0',
    category: 'provider_contract',
    expectRed: true,
    expectedFailureMatch: /Anthropic error after delta swallowed/,
    async run() {
      const stream = makeChunkedStream([
        'data: {"choices":[{"delta":{"content":"x"}}]}\n\n',
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"anth_after_delta"}}\n\n',
      ]);
      let caught = null;
      try {
        await parseOpenAiSseStream(stream);
      } catch (e) {
        caught = e;
      }
      assert.ok(caught && /anth_after_delta/.test(caught.message), 'Anthropic error after delta swallowed');
    },
  }),

  defineProbe({
    id: 'SSE-PRV-05e',
    phase: '4.3.0',
    category: 'provider_contract',
    expectRed: true,
    expectedFailureMatch: /Edge handleCloudBff rejected anthropic/,
    async run() {
      const req = new Request('https://edge.test/api/ai/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ai-provider-key': 'sk-ant-dummy' },
        body: JSON.stringify({ provider: 'anthropic', messages: [{ role: 'user', content: 'hi' }], stream: false }),
      });
      const res = await handleCloudBff(req, {}, new URL(req.url));
      assert.equal(res.status, 200, `Edge handleCloudBff rejected anthropic with HTTP ${res.status}`);
    },
  }),

  defineProbe({
    id: 'SSE-PRV-06',
    phase: '4.3.0',
    category: 'abort_lifecycle',
    expectRed: true,
    expectedFailureMatch: /token leaked after AbortController\.abort/,
    async run() {
      const ac = new AbortController();
      const deltas = [];
      const stream = makeChunkedStream([
        'data: {"choices":[{"delta":{"content":"t1"}}]}\n\ndata: {"choices":[{"delta":{"content":"t2_after_abort"}}]}\n\n',
      ]);
      try {
        await parseOpenAiSseStream(stream, {
          signal: ac.signal,
          onTextDelta: (d) => {
            deltas.push(d);
            if (d === 't1') ac.abort();
          },
        });
      } catch {}
      assert.deepEqual(deltas, ['t1'], `token leaked after AbortController.abort: ${JSON.stringify(deltas)}`);
    },
  }),

  defineProbe({
    id: 'SSE-ABT-01a',
    phase: '4.3.0',
    category: 'abort_lifecycle',
    expectRed: false,
    async run() {
      const ac = new AbortController();
      const pullStarted = createBarrier();
      let cancelCount = 0;
      const rs = new ReadableStream({
        pull() {
          pullStarted.resolve();
          return new Promise(() => {});
        },
        cancel() {
          cancelCount += 1;
        },
      });
      let watchdog;
      try {
        const task = parseOpenAiSseStream(rs, { signal: ac.signal });
        await pullStarted.promise;
        ac.abort();
        const err = await Promise.race([
          task.then(() => null, (e) => e),
          new Promise((_, rej) => {
            watchdog = setTimeout(() => rej(new Error('native ReadableStream abort watchdog fired')), 1000);
          }),
        ]);
        assert.equal(err?.name, 'AbortError');
        assert.equal(cancelCount, 1);
        assert.equal(rs.locked, false);
      } finally {
        clearTimeout(watchdog);
      }
    },
  }),

  defineProbe({
    id: 'SSE-ABT-01b',
    phase: '4.3.0',
    category: 'abort_lifecycle',
    expectRed: false,
    async run() {
      const firstSent = createBarrier();
      const srv = await startSseLoopbackServer(async (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
        firstSent.resolve();
      });
      const ac = new AbortController();
      const deltas = [];
      let resp = null;
      let watchdog;
      try {
        resp = await fetch(`${srv.baseUrl}/sse`, { signal: ac.signal });
        await firstSent.promise;
        const parsedPromise = parseOpenAiSseStream(resp.body, {
          signal: ac.signal,
          onTextDelta: (d) => {
            deltas.push(d);
            if (d === 'first') ac.abort();
          },
        });
        const err = await Promise.race([
          parsedPromise.then(() => null, (e) => e),
          new Promise((_, rej) => {
            watchdog = setTimeout(() => rej(new Error('HTTP loopback abort watchdog fired')), 1000);
          }),
        ]);
        assert.equal(err?.name, 'AbortError');
        assert.deepEqual(deltas, ['first']);
        assert.equal(resp.body.locked, false);
        const closeEv = await srv.waitForResClose(1000);
        assert.equal(closeEv.writableFinished, false, 'Expected server res.close with writableFinished=false');
      } finally {
        clearTimeout(watchdog);
        await srv.close();
      }
      assert.equal(srv.activeSocketCount, 0);
    },
  }),

  defineProbe({
    id: 'SSE-ABT-01c',
    phase: '4.3.0',
    category: 'abort_lifecycle',
    expectRed: true,
    expectedFailureMatch: /adversarial custom reader hung/,
    async run() {
      const ac = new AbortController();
      const readEntered = createBarrier();
      let cancelCount = 0;
      const adversarialReader = {
        read() {
          readEntered.resolve();
          return new Promise(() => {});
        },
        cancel() {
          cancelCount += 1;
          return Promise.resolve();
        },
        releaseLock() {},
      };
      let watchdog;
      try {
        const parsePromise = parseOpenAiSseStream(adversarialReader, { signal: ac.signal });
        await readEntered.promise;
        ac.abort();
        const outcome = await Promise.race([
          parsePromise.then(() => 'resolved', (e) => e?.name || 'error'),
          new Promise((res) => {
            watchdog = setTimeout(() => res('WATCHDOG_HUNG'), 80);
          }),
        ]);
        assert.equal(cancelCount, 1);
        assert.equal(outcome, 'AbortError', `adversarial custom reader hung past abort (${outcome})`);
      } finally {
        clearTimeout(watchdog);
      }
    },
  }),

  defineProbe({
    id: 'SSE-ABT-02',
    phase: '4.3.0',
    category: 'abort_lifecycle',
    expectRed: false,
    async run() {
      const reqArrived = createBarrier();
      const srv = await startSseLoopbackServer(async () => {
        reqArrived.resolve();
        // Hold request before sending headers until client aborts and socket closes.
        await new Promise(() => {});
      });
      const copilot = createDomlessCopilot();
      try {
        await withLoopbackFetch(srv.baseUrl, async () => {
          const p = copilot.sendPrompt('hi');
          await reqArrived.promise;
          copilot.stopGeneration();
          const out = await p;
          assert.equal(out.ok, false);
          assert.equal(out.aborted, true);
        });
        assert.equal(srv.headersSentCount, 0, 'No response headers should be sent before abort');
        const closeEv = await srv.waitForResClose(1000);
        assert.equal(closeEv.writableFinished, false, 'Abort before headers must close response unfinished');
      } finally {
        await srv.close();
      }
      assert.equal(srv.activeSocketCount, 0);
    },
  }),

  defineProbe({
    id: 'SSE-HTTP-01',
    phase: '4.3.0',
    category: 'http_fallback',
    expectRed: false,
    async run() {
      let mode = 'json';
      const srv = await startSseLoopbackServer(async (_req, res) => {
        if (mode === 'json') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'JSON_OK' } }] }));
          return;
        }
        if (mode === '429') {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '3' });
          res.end(JSON.stringify({ error: { message: 'Rate limited 429' } }));
          return;
        }
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Upstream Unavailable');
      });
      const copilot = createDomlessCopilot();
      try {
        await withLoopbackFetch(srv.baseUrl, async () => {
          const jsonRes = await copilot._callProxyAPI('openai', 'hello');
          assert.equal(jsonRes.explanation, 'JSON_OK');
          assert.equal(jsonRes._streamed, undefined);

          mode = '429';
          await assert.rejects(
            () => copilot._callProxyAPI('openai', 'hello'),
            (e) => /Rate limited 429/.test(e.message),
          );

          mode = '503';
          await assert.rejects(
            () => copilot._callProxyAPI('openai', 'hello'),
            (e) => /HTTP 503/.test(e.message),
          );
        });
      } finally {
        await srv.close();
      }
      assert.equal(srv.activeSocketCount, 0);
    },
  }),
];

export const TRACK430_SSE_PROBES = [
  ...TRACK430_FRAMING_PROBES,
  ...TRACK430_PROVIDER_ABORT_PROBES,
];
