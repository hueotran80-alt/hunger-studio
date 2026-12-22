/**
 * Core regression probes (DUP-TURN-01..07) for Track 4.3.1A1 Conversation Turn Integrity.
 * All HTTP cases hit real HTTP loopback on both Raw and Bridged paths as required by inventory.
 */
import assert from 'node:assert/strict';
import { AICopilot } from '../../js/ai/ai-copilot.js';
import { installToolCalling, uninstallToolCalling } from '../../js/ai/agent-tool-bridge.js';
import { withDomStubs } from './test_helpers.mjs';
import { defineTrack430Probe, withBoundedTimeout } from './track430_harness.mjs';
import {
  startSseLoopbackServer,
  createRealSceneHost,
  createDomlessCopilot,
  withLoopbackFetch,
} from './fixtures_track430_sse.mjs';
import { EXPECTED_TRACK431A1_INVENTORY, assertRequiredModesExecuted } from './track431a1_inventory.mjs';
const INV_BY_ID = new Map(EXPECTED_TRACK431A1_INVENTORY.map((e) => [e.id, e]));
const NOTE_PROPOSED = '[Note: Proposed code only — not executed in the 3D scene.]';
export function countUserMessages(messages) {
  return (Array.isArray(messages) ? messages : []).filter((m) => m?.role === 'user');
}
export function nonSystemMessages(messages) {
  return (Array.isArray(messages) ? messages : []).filter((m) => m?.role !== 'system');
}
export function jsonChat(content, model = 'gpt-4o-mini') {
  return { model, choices: [{ message: { content } }] };
}
export async function withCopilotMode(mode, { deps = {}, autoRunCode = false, visualCritique = false, wrapAgent = null } = {}, fn) {
  const CopilotClass = deps.AICopilot || AICopilot;
  const copilot = createDomlessCopilot({ autoRunCode, CopilotClass });
  copilot.settings.visualCritique = visualCritique;
  const host = mode === 'bridged' ? await createRealSceneHost({ withCube: true }) : null;
  const agent = host && typeof wrapAgent === 'function' ? wrapAgent(host.agent) : host?.agent;
  let bridged = false;
  try {
    return await withDomStubs(async () => {
      if (mode === 'bridged') {
        await installToolCalling(copilot, { agent });
        bridged = true;
        assert.ok(copilot.__agentToolBridge && Object.hasOwn(copilot, '_callProxyAPI'));
      }
      return await fn({ copilot, host, agent, mode });
    });
  } finally {
    if (bridged) uninstallToolCalling(copilot);
    host?.cleanup();
  }
}
async function runModeList(id, deps, runSingleMode) {
  const entry = INV_BY_ID.get(id);
  const executedModes = [];
  for (const mode of entry.requiredModes) {
    if (mode === 'bridged' && deps?.skipBridgedMode) {
      deps.onModeSkipped?.(id, mode);
      continue;
    }
    await runSingleMode(mode);
    executedModes.push(mode);
    deps.onModeCompleted?.(id, mode);
  }
  assertRequiredModesExecuted(entry, executedModes);
}
export function makeCoreProbe(id, runSingleMode, deps) {
  const entry = INV_BY_ID.get(id);
  return defineTrack430Probe({
    id: entry.id,
    phase: entry.phase,
    suite: entry.suite,
    category: entry.category,
    classification: entry.classification,
    expectRed: entry.expectRed,
    requiredModes: entry.requiredModes,
    run: () => runModeList(id, deps, runSingleMode),
  });
}
export function resolveConversationTurns(deps) {
  return deps?.conversationTurns ?? import('../../js/ai/conversation-turns.js');
}
export function createTrack431a1CoreProbes(deps = {}) {
  const probe = (id, fn) => makeCoreProbe(id, fn, deps);

  return [
    probe('DUP-TURN-01a', async (mode) => {
      const srv = await startSseLoopbackServer(async (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat('PBR là Physically Based Rendering')));
      });
      try {
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          const execCalls = [];
          copilot.executeGeneratedCode = async (c) => { execCalls.push(c); return true; };
          await withLoopbackFetch(srv.baseUrl, async () => {
            const res = await withBoundedTimeout(copilot.sendPrompt('Giải thích PBR là gì'), 2000);
            assert.equal(res.ok, true);
            assert.equal(srv.requests.length, 1, `${mode}: expected 1 HTTP request`);
            const users = countUserMessages(srv.requests[0].body.messages);
            assert.equal(users.length, 1, `${mode}: expected 1 user message in req[0], got ${users.length}`);
            const messages = srv.requests[0].body.messages;
            assert.ok(messages[0].role === 'system' && messages[0].content.includes('Hunger AI Copilot'), 'missing system prompt');
            assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
            assert.equal(users[0].content, 'Giải thích PBR là gì');
            assert.equal(copilot.conversationContext.turns.length, 2);
            assert.equal(execCalls.length, 0);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-01b', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        if (step === 1) {
          res.end(JSON.stringify(jsonChat('Đây là mã khối hộp:\n```javascript\nstudio.addCube({name:"BoxA"});\n```')));
        } else {
          res.end(JSON.stringify(jsonChat('Mã đó tạo BoxA.')));
        }
      });
      try {
        await withCopilotMode(mode, { deps, autoRunCode: false }, async ({ copilot }) => {
          const execCalls = [];
          copilot.executeGeneratedCode = async (c) => { execCalls.push(c); return true; };
          await withLoopbackFetch(srv.baseUrl, async () => {
            const res1 = await withBoundedTimeout(copilot.sendPrompt('Viết mã tạo hộp'), 2000);
            assert.equal(res1.ok, true);
            assert.equal(res1.executed, false, `${mode}: autoRunCode=false must report executed=false`);
            assert.equal(res1.executionStatus, 'not_executed');
            assert.equal(execCalls.length, 0);
            assert.equal(copilot.conversationContext.turns.length, 2);
            assert.match(copilot.conversationContext.turns[1].code || '', /BoxA/);

            const res2 = await withBoundedTimeout(copilot.sendPrompt('Tóm tắt đoạn mã vừa rồi'), 2000);
            assert.equal(res2.ok, true);
            assert.equal(srv.requests.length, 2, `${mode}: neutral follow-up must send 1 HTTP request`);
            const msgs = srv.requests[1].body.messages;
            const assistantMsg = msgs.find((m) => m.role === 'assistant');
            assert.ok(assistantMsg, `${mode}: missing serialized assistant history in req[1]`);
            assert.ok(assistantMsg.content.includes('```javascript\nstudio.addCube({name:"BoxA"});\n```'),
              `${mode}: missing serialized assistant code block in req[1]`);
            assert.equal(assistantMsg.content.split(NOTE_PROPOSED).length, 2,
              `${mode}: missing proposed-only annotation in req[1]`);
            assert.equal(countUserMessages(msgs).length, 2);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-02', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(`Trả lời ${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          await withLoopbackFetch(srv.baseUrl, async () => {
            const r1 = await withBoundedTimeout(copilot.sendPrompt('Giải thích PBR là gì'), 2000);
            const r2 = await withBoundedTimeout(copilot.sendPrompt('Giải thích PBR là gì'), 2000);
            assert.equal(r1.ok, true);
            assert.equal(r2.ok, true);
            assert.equal(srv.requests.length, 2);
            assert.equal(copilot.conversationContext.turns.length, 4);
            const nonSys = nonSystemMessages(srv.requests[1].body.messages);
            assert.ok(nonSys.some((m) => m.content === 'Trả lời 1'), `${mode}: missing prior committed history in req[1]`);
            const req1UserCount = countUserMessages(srv.requests[1].body.messages).length;
            assert.equal(req1UserCount, 2, `${mode}: repeated user turn expected 2 user messages in req[1], got ${req1UserCount}`);
            assert.deepEqual(nonSys.map((m) => [m.role, m.content]), [
              ['user', 'Giải thích PBR là gì'],
              ['assistant', 'Trả lời 1'],
              ['user', 'Giải thích PBR là gì'],
            ], `${mode}: repeated user turn expected exact sequence`);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-03', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        if (step === 1) res.end(JSON.stringify(jsonChat('Mình sẽ xoay giúp bạn.')));
        else if (step === 2) res.end(JSON.stringify(jsonChat('Đã xoay:\n```javascript\nstudio.rotateObj();\n```')));
        else res.end(JSON.stringify(jsonChat('Đã dùng rotateObj.')));
      });
      try {
        await withCopilotMode(mode, { deps, autoRunCode: false }, async ({ copilot }) => {
          await withLoopbackFetch(srv.baseUrl, async () => {
            const r1 = await withBoundedTimeout(copilot.sendPrompt('Xoay 45 độ'), 2000);
            assert.equal(r1.ok, true);
            assert.equal(srv.requests.length, 2, `${mode}: asksSceneMutation prose retry must send 2 HTTP requests`);
            assert.equal(countUserMessages(srv.requests[0].body.messages).length, 1,
              `${mode}: expected 1 user message in req[0]`);
            const req1Users = countUserMessages(srv.requests[1].body.messages);
            assert.equal(req1Users.length, 1,
              `${mode}: retry req[1] expected 1 user message, got ${req1Users.length}`);
            assert.match(req1Users[0].content, /CHƯA có mã JavaScript/);
            assert.equal(copilot.conversationContext.turns.length, 2,
              `${mode}: expected 2 committed turns after retry, got ${copilot.conversationContext.turns.length}`);
            assert.equal(
              copilot.conversationContext.turns.some((t) => String(t.text).includes('CHƯA có mã JavaScript')),
              false,
              `${mode}: fixPrompt must not appear in committed turns`,
            );
            assert.equal(copilot.conversationContext.turns[0].text, 'Xoay 45 độ',
              `${mode}: committed user text must keep Xoay 45 độ`);

            const r2 = await withBoundedTimeout(copilot.sendPrompt('Giải thích bước vừa rồi'), 2000);
            assert.equal(r2.ok, true);
            assert.equal(srv.requests.length, 3, `${mode}: neutral follow-up must send 1 request`);
            const req2Asst = srv.requests[2].body.messages.find((m) => m.role === 'assistant');
            assert.ok(req2Asst?.content.includes('studio.rotateObj();'),
              `${mode}: req[2] must serialize final retry code`);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-04a', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(`Xong ${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          const PNG_A = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP8nyLHwMDAxAAGABMXAYXk0UpBAAAAAElFTkSuQmCC';
          copilot.attachedImages = [{ dataUrl: PNG_A }];
          await withLoopbackFetch(srv.baseUrl, async () => {
            await withBoundedTimeout(copilot.sendPrompt('Dựng theo ảnh'), 2000);
            const u0 = countUserMessages(srv.requests[0].body.messages);
            assert.equal(u0.length, 1, `${mode}: expected 1 user message for image prompt, got ${u0.length}`);
            assert.deepEqual(u0[0].content, [
              { type: 'image_url', image_url: { url: PNG_A, detail: 'high' } },
              { type: 'text', text: 'Dựng theo ảnh' },
            ], 'invalid image caption or payload');

            await withBoundedTimeout(copilot.sendPrompt('Nói ngắn hơn'), 2000);
            assert.equal(srv.requests.length, 2);
            const str2 = JSON.stringify(srv.requests[1].body.messages);
            assert.equal(str2.includes('image_url'), false, `${mode}: turn 2 text-only must not carry prior image_url`);
            assert.equal(JSON.stringify(copilot.conversationContext.turns).includes('data:image'), false);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-04b', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(`Ok ${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          const PNG_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP8nyLHwMDAxAAGABMXAYXk0UpBAAAAAElFTkSuQmCC';
          copilot.attachedImages = [{ dataUrl: PNG_B }];
          copilot.textarea.value = '';
          await withLoopbackFetch(srv.baseUrl, async () => {
            await withBoundedTimeout(copilot.handleUserSubmit(), 2000);
            assert.ok(srv.requests[0], 'invalid image-only payload: outbound request missing');
            const nonSys0 = nonSystemMessages(srv.requests[0].body.messages);
            assert.equal(nonSys0.length, 1);
            const text = 'Build a 3D model matching this attached reference image.';
            assert.deepEqual(nonSys0[0].content, [{ type: 'image_url', image_url: { url: PNG_B, detail: 'high' } },
              { type: 'text', text }], 'invalid image-only payload');
            assert.ok(copilot.conversationContext.turns[0].text === text,
              `${mode}: image-only turn must not commit empty user text`);

            await withBoundedTimeout(copilot.sendPrompt('Giải thích cấu trúc vừa rồi'), 2000);
            assert.equal(srv.requests.length, 2);
            assert.equal(JSON.stringify(srv.requests[1].body.messages).includes('image_url'), false);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-05a', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        if (step === 2) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Injected 500' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(`Ok_${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          await withLoopbackFetch(srv.baseUrl, async () => {
            const r1 = await withBoundedTimeout(copilot.sendPrompt('SeedTurn'), 2000);
            assert.equal(r1.ok, true);
            const snap1 = structuredClone(copilot.conversationContext.turns);

            copilot._lastExecutionError = { blocked: true, message: 'Previous turn' };
            const r2 = await withBoundedTimeout(copilot.sendPrompt('FailTurn500'), 2000);
            assert.equal(r2.ok, false);
            assert.equal(r2.executionStatus, 'failed', 'stale execution failure leaked');
            assert.match(r2.error, /Injected 500/);
            assert.deepEqual(copilot.conversationContext.turns, snap1,
              `${mode}: history mutated after HTTP 500 failure`);

            const r3 = await withBoundedTimeout(copilot.sendPrompt('Câu hỏi tiếp theo'), 2000);
            assert.equal(r3.ok, true);
            assert.equal(copilot.conversationContext.turns[2]?.text, 'Câu hỏi tiếp theo',
              `${mode}: stale pending user text leaked into turn 3`);
            assert.equal(srv.requests.length, 3);
            const serialized = JSON.stringify(srv.requests[2].body.messages);
            assert.equal(serialized.includes('FailTurn500'), false,
              `${mode}: stale pending user text leaked into turn 3`);
            assert.deepEqual(nonSystemMessages(srv.requests[2].body.messages).map((m) => m.content), [
              'SeedTurn', 'Ok_1', 'Câu hỏi tiếp theo',
            ]);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-05b', async (mode) => {
      let step = 0;
      let releaseAborted = null;
      const seenSecond = { resolve: null };
      const pSeen = new Promise((r) => { seenSecond.resolve = r; });
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        if (step === 2) {
          seenSecond.resolve();
          await new Promise((r) => { releaseAborted = r; });
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(jsonChat('LateAborted')));
          }
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(`Ok_${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          await withLoopbackFetch(srv.baseUrl, async () => {
            await withBoundedTimeout(copilot.sendPrompt('SeedTurn'), 2000);
            const snap1 = structuredClone(copilot.conversationContext.turns);

            const p2 = copilot.sendPrompt('AbortedTurn');
            await withBoundedTimeout(pSeen, 1500, 'Turn 2 did not reach loopback');
            copilot.stopGeneration();
            releaseAborted?.();
            const r2 = await withBoundedTimeout(p2, 2000);
            assert.equal(r2.aborted, true);
            assert.equal(r2.executionStatus, 'aborted');
            assert.deepEqual(copilot.conversationContext.turns, snap1,
              `${mode}: history mutated after user abort`);

            const r3 = await withBoundedTimeout(copilot.sendPrompt('Câu hỏi tiếp theo'), 2000);
            assert.equal(r3.ok, true);
            assert.equal(JSON.stringify(srv.requests[2].body.messages).includes('AbortedTurn'), false);
          });
        });
      } finally {
        releaseAborted?.();
        await srv.close();
      }
    }),

    probe('DUP-TURN-05c', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(step === 2 ? '' : `Ok_${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          await withLoopbackFetch(srv.baseUrl, async () => {
            await withBoundedTimeout(copilot.sendPrompt('SeedTurn'), 2000);
            const snap1 = structuredClone(copilot.conversationContext.turns);

            const r2 = await withBoundedTimeout(copilot.sendPrompt('TransportEmptyTurn'), 2000);
            assert.equal(r2.ok, false);
            assert.match(r2.error || '', /nội dung rỗng/i, `${mode}: wrong transport-empty branch error`);
            assert.deepEqual(copilot.conversationContext.turns, snap1,
              `${mode}: history mutated after transport-empty failure`);

            await withBoundedTimeout(copilot.sendPrompt('Câu hỏi tiếp theo'), 2000);
            assert.equal(srv.requests.length, 3);
            assert.equal(JSON.stringify(srv.requests[2].body.messages).includes('TransportEmptyTurn'), false);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-05d', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(step === 2 ? '```javascript\n\n```' : `Ok_${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          await withLoopbackFetch(srv.baseUrl, async () => {
            await withBoundedTimeout(copilot.sendPrompt('SeedTurn'), 2000);
            const snap1 = structuredClone(copilot.conversationContext.turns);

            const r2 = await withBoundedTimeout(copilot.sendPrompt('ParsedEmptyTurn'), 2000);
            assert.equal(r2.ok, false);
            assert.match(r2.error || '', /chưa tạo được mã/i, `${mode}: wrong parsed-empty branch`);
            assert.deepEqual(copilot.conversationContext.turns, snap1,
              `${mode}: history mutated after parsed-empty response`);

            await withBoundedTimeout(copilot.sendPrompt('Câu hỏi tiếp theo'), 2000);
            assert.equal(srv.requests.length, 3);
            assert.equal(JSON.stringify(srv.requests[2].body.messages).includes('ParsedEmptyTurn'), false);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-06a', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(`A${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          await withLoopbackFetch(srv.baseUrl, async () => {
            for (const q of ['U1', 'U2', 'U3', 'U4', 'U5']) {
              const r = await withBoundedTimeout(copilot.sendPrompt(q), 2000);
              assert.equal(r.ok, true);
            }
            const r6 = await withBoundedTimeout(copilot.sendPrompt('Lượt sáu'), 2000);
            assert.equal(r6.ok, true);
            assert.equal(copilot.conversationContext.turns.length, 12);
            const nonSys = nonSystemMessages(srv.requests[5].body.messages);
            assert.deepEqual(nonSys.map((m) => m.content), ['U3', 'A3', 'U4', 'A4', 'U5', 'A5', 'Lượt sáu'],
              `${mode}: expected sliding window U3..A5 + Lượt sáu`);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-06b', async () => {
      const turnsMod = await resolveConversationTurns(deps);
      const turns = [
        { role: 'user', text: 'U1' }, { role: 'assistant', text: 'A1' },
        { role: 'user', text: 'U2' }, { role: 'assistant', text: 'A2' },
        { role: 'user', text: 'U3' }, { role: 'assistant', text: 'A3' },
        { role: 'user', text: 'U4' }, { role: 'assistant', text: 'A4' },
      ];
      const msgs = turnsMod.buildOpenAIMessageList({
        systemPrompt: 'SYS',
        committedTurns: turns,
        userPrompt: 'U5',
        images: [],
        maxHistoryEntries: 5,
      });
      const nonSys = nonSystemMessages(msgs);
      assert.equal(nonSys[0]?.role, 'user', 'first history message in window must be role="user"');
      assert.deepEqual(nonSys.map((m) => m.content), ['U3', 'A3', 'U4', 'A4', 'U5']);
    }),

    probe('DUP-TURN-07', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat(`V${step}`)));
      });
      try {
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          await withLoopbackFetch(srv.baseUrl, async () => {
            await withBoundedTimeout(copilot.sendPrompt('Copilot ơi giải thích PBR là gì'), 2000);
            const u0 = countUserMessages(srv.requests[0].body.messages);
            assert.equal(u0.length, 1);
            assert.equal(u0[0].content, 'giải thích PBR là gì');
            assert.equal(copilot.conversationContext.turns[0].text, 'giải thích PBR là gì');

            await withBoundedTimeout(copilot.sendPrompt('Nói ngắn hơn'), 2000);
            assert.equal(srv.requests.length, 2);
            const nonSys2 = nonSystemMessages(srv.requests[1].body.messages);
            assert.deepEqual(nonSys2.map((m) => m.content), ['giải thích PBR là gì', 'V1', 'Nói ngắn hơn']);
          });
        });
      } finally { await srv.close(); }
    }),
  ];
}
