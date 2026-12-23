/**
 * Advanced turn integrity probes (DUP-TURN-08a..08f) for Track 4.3.1A1:
 * Failover, Auto-Repair, real Vision QA Pass 2 + Pass 2 failure variants, Bridged tool loop.
 */
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { TOOL_RESULT_PREFIX } from '../../js/ai/agent-tool-bridge.js';
import { withBoundedTimeout } from './track430_harness.mjs';
import { startSseLoopbackServer, withLoopbackFetch } from './fixtures_track430_sse.mjs';
import {
  makeCoreProbe,
  withCopilotMode,
  countUserMessages,
  jsonChat,
} from './probes_track431a1_turns_core.mjs';

const VALID_VQA_JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwC1RRRXxJ+lH//Z';

function withVisionScene(fn) {
  const prev = {
    THREE: globalThis.window.THREE,
    scene: globalThis.window.scene,
    camera: globalThis.window.camera,
    sceneManager: globalThis.window.sceneManager,
    engine: globalThis.window.engine,
    createElement: globalThis.document?.createElement,
  };
  const scene = new THREE.Scene();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial());
  scene.add(mesh);
  const camera = new THREE.PerspectiveCamera(45, 1.33, 0.1, 100);
  camera.position.set(4, 3, 5);
  const domElement = { width: 640, height: 480, toDataURL: () => VALID_VQA_JPEG };
  const sm = { rootContainer: scene, _sceneEpoch: 0, objects: new Map([[mesh.uuid, mesh]]) };
  Object.assign(globalThis.window, {
    THREE,
    scene,
    camera,
    sceneManager: sm,
    engine: { scene, camera, controls: { target: new THREE.Vector3(), update() {} }, renderer: { render() {}, domElement } },
  });
  if (globalThis.document) {
    const origCreate = globalThis.document.createElement;
    globalThis.document.createElement = (tag, ...rest) => {
      if (tag === 'canvas') {
        // Model a nonblank panel, including the readback required before a Pass 2 request.
        const context = {
          drawImage() {}, clearRect() {}, fillRect() {}, strokeRect() {}, fillText() {},
          getImageData(x, y, width, height) {
            const data = new Uint8ClampedArray(width * height * 4);
            data.fill(255, Math.floor(height / 3) * width * 4, Math.floor(2 * height / 3) * width * 4);
            return { data, width, height };
          },
        };
        return { width: 0, height: 0, getContext: () => context, toDataURL: () => VALID_VQA_JPEG };
      }
      return origCreate.call(globalThis.document, tag, ...rest);
    };
  }
  return Promise.resolve().then(fn).finally(() => {
    if (globalThis.document && prev.createElement) globalThis.document.createElement = prev.createElement;
    for (const k of ['THREE', 'scene', 'camera', 'sceneManager', 'engine']) {
      if (prev[k] === undefined) delete globalThis.window[k];
      else globalThis.window[k] = prev[k];
    }
  });
}

export function createTrack431a1AdvancedProbes(deps = {}) {
  const probe = (id, fn) => makeCoreProbe(id, fn, deps);

  return [
    probe('DUP-TURN-08a', async (mode) => {
      const srv = await startSseLoopbackServer(async (_req, res, { body }) => {
        if (body.provider === 'openai') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: false,
            error: { code: 'E_PROVIDER_TRANSIENT', message: 'Primary busy', category: 'upstream_transient', retryableSafe: true, refunded: true },
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(jsonChat('GeminiOK', 'gemini-3.5-flash-lite')));
      });
      try {
        // 1. Default allowAutoFailover=false must NOT failover across providers
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          copilot.settings.provider = 'openai';
          copilot.settings.openAiModel = 'gpt-4o-mini';
          copilot.settings.allowAutoFailover = false;
          copilot.serverCapabilities = { openai: true, gemini: true };
          await withLoopbackFetch(srv.baseUrl, async () => {
            const resOff = await withBoundedTimeout(copilot.sendPrompt('Giải thích PBR'), 2000);
            assert.equal(resOff.ok, false, 'default OFF failover must not switch providers');
            assert.equal(srv.requests.length, 1, 'OFF failover must issue exactly 1 request');
            assert.equal(srv.requests[0].body.provider, 'openai');
            assert.equal(copilot.conversationContext.turns.length, 0);
          });
        });
        srv.requests.length = 0;
        // 2. Explicit opt-in allowAutoFailover=true in managed mode fails over openai -> gemini cleanly
        await withCopilotMode(mode, { deps }, async ({ copilot }) => {
          copilot.settings.provider = 'openai';
          copilot.settings.openAiModel = 'gpt-4o-mini';
          copilot.settings.geminiModel = 'gemini-3.5-flash-lite';
          copilot.settings.allowAutoFailover = true;
          copilot.serverCapabilities = { openai: true, gemini: true };
          await withLoopbackFetch(srv.baseUrl, async () => {
            const res = await withBoundedTimeout(copilot.sendPrompt('Giải thích PBR'), 2000);
            assert.equal(res.ok, true);
            assert.equal(srv.requests.length, 2, 'opt-in managed failover must dispatch 2 requests');
            assert.deepEqual(srv.requests.map(r => r.body.provider), ['openai', 'gemini']);
            assert.deepEqual(srv.requests.map(r => r.body.model), ['gpt-4o-mini', 'gemini-3.5-flash-lite']);
            assert.deepEqual(srv.requests.map(r => r.body.authMode), ['managed', 'managed']);
            assert.equal(countUserMessages(srv.requests[0].body.messages).length, 1);
            assert.equal(countUserMessages(srv.requests[1].body.messages).length, 1);
            assert.equal(copilot.conversationContext.turns.length, 2);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-08b', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        if (step === 1) res.end(JSON.stringify(jsonChat('Pass1:\n```javascript\nbrokenCode();\n```')));
        else if (step === 2) res.end(JSON.stringify(jsonChat('Fixed:\n```javascript\nfixedCode();\n```')));
        else res.end(JSON.stringify(jsonChat('Đã dùng fixedCode.')));
      });
      try {
        await withCopilotMode(mode, { deps, autoRunCode: true }, async ({ copilot }) => {
          const execCalls = [];
          copilot.executeGeneratedCode = async (code) => {
            execCalls.push(code);
            if (code.includes('brokenCode')) {
              copilot._lastExecutionError = { blocked: false, message: 'badVar' };
              return false;
            }
            copilot._lastExecutionError = null;
            return true;
          };
          await withLoopbackFetch(srv.baseUrl, async () => {
            const res = await withBoundedTimeout(copilot.sendPrompt('Giải thích và sửa khối'), 2000);
            assert.equal(res.ok, true);
            assert.equal(res.executed, true);
            assert.equal(res.executionStatus, 'repaired');
            assert.deepEqual(execCalls, ['brokenCode();', 'fixedCode();']);
            assert.match(srv.requests[1].body.messages.at(-1).content, /badVar/);
            assert.equal(srv.requests.length, 2);
            assert.equal(countUserMessages(srv.requests[1].body.messages).length, 1);
            assert.equal(copilot.conversationContext.turns.length, 2);
            assert.equal(
              copilot.conversationContext.turns.some((t) => String(t.text).includes('Lỗi: "badVar"')),
              false,
              'repairPrompt must not appear in committed turns',
            );
            assert.equal(copilot.conversationContext.turns[1].code, 'fixedCode();');

            await withBoundedTimeout(copilot.sendPrompt('Tóm tắt đoạn mã vừa rồi'), 2000);
            assert.equal(srv.requests.length, 3);
            const req2Asst = srv.requests[2].body.messages.find((m) => m.role === 'assistant');
            assert.ok(req2Asst?.content.includes('fixedCode();'));
            assert.equal(req2Asst?.content.includes('brokenCode();'), false);
          });
        });
      } finally { await srv.close(); }
    }),

    probe('DUP-TURN-08c', async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        if (step === 1) res.end(JSON.stringify(jsonChat('Pass1:\n```javascript\npass1Code();\n```')));
        else if (step === 2) res.end(JSON.stringify(jsonChat('Pass2:\n```javascript\npass2Code();\n```')));
        else res.end(JSON.stringify(jsonChat('Ok.')));
      });
      try {
        await withCopilotMode(mode, { deps, autoRunCode: true, visualCritique: true }, ({ copilot }) => withVisionScene(async () => {
          const execCalls = [];
          const pass2Command = { description: 'Committed Vision QA revision' };
          copilot.executeGeneratedCode = async (code, options) => {
            execCalls.push(code);
            if (code === 'pass2Code();') {
              assert.equal(options.selfCorrectionMode, true);
              options.onExecutionResult({ transaction: pass2Command, checkUndoDrift: () => ({ drifted: false }) });
            }
            return true;
          };
          await withLoopbackFetch(srv.baseUrl, async () => {
            const res = await withBoundedTimeout(copilot.sendPrompt('Xây một ngôi biệt thự cổ điển'), 2000);
            assert.equal(res.ok, true);
            assert.equal(res.executed, true);
            assert.deepEqual(execCalls, ['pass1Code();', 'pass2Code();']);
            assert.equal(copilot._lastDslSelfCorrection?.command, pass2Command);
            assert.equal(srv.requests.length, 2);
            const pass2Str = JSON.stringify(srv.requests[1].body.messages);
            assert.ok(pass2Str.includes('VISION SELF-CRITIQUE PASS'));
            assert.ok(pass2Str.includes(VALID_VQA_JPEG));
            assert.ok(pass2Str.includes('SCENE QUALITY SCORECARD'), 'Pass 2 must use real multi-view diagnostics');
            assert.equal(JSON.stringify(copilot.conversationContext.turns).includes('VISION SELF-CRITIQUE PASS'), false,
              'critiquePrompt must not appear in committed turns');
            assert.equal(copilot.conversationContext.turns.length, 2);
            assert.equal(copilot.conversationContext.turns[1].code, 'pass2Code();',
              'turn 2 payload must serialize pass2Code without critiquePrompt');

            await withBoundedTimeout(copilot.sendPrompt('Tóm tắt đoạn mã vừa rồi'), 2000);
            assert.equal(srv.requests.length, 3);
            const req2Asst = srv.requests[2].body.messages.find((m) => m.role === 'assistant');
            assert.ok(req2Asst?.content.includes('pass2Code();'), 'turn 2 payload must serialize pass2Code without critiquePrompt');
          });
        }));
      } finally { await srv.close(); }
    }),

    ...['08d1', '08d2', '08d3'].map((suffix) => probe(`DUP-TURN-${suffix}`, async (mode) => {
      let step = 0;
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        if (step === 2 && suffix === '08d1') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'VQA 500' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        if (step === 1) res.end(JSON.stringify(jsonChat('Pass1:\n```javascript\npass1Code();\n```')));
        else if (step === 2 && suffix === '08d2') res.end(JSON.stringify(jsonChat('Nhận xét không có mã.')));
        else if (step === 2) res.end(JSON.stringify(jsonChat('Pass2Fail:\n```javascript\npass2Broken();\n```')));
        else res.end(JSON.stringify(jsonChat('Ok.')));
      });
      try {
        await withCopilotMode(mode, { deps, autoRunCode: true, visualCritique: true }, ({ copilot }) => withVisionScene(async () => {
          const execCalls = [];
          copilot.executeGeneratedCode = async (code) => {
            execCalls.push(code);
            return !code.includes('pass2Broken');
          };
          await withLoopbackFetch(srv.baseUrl, async () => {
            const res = await withBoundedTimeout(copilot.sendPrompt('Xây một ngôi biệt thự cổ điển'), 2000);
            assert.equal(res.ok, true);
            assert.equal(res.executed, true);
            assert.equal(srv.requests.length, 2);
            assert.deepEqual(execCalls, suffix === '08d3' ? ['pass1Code();', 'pass2Broken();'] : ['pass1Code();']);
            const critique = JSON.stringify(srv.requests[1].body.messages.at(-1));
            assert.ok(critique.includes('VISION SELF-CRITIQUE PASS') && critique.includes(VALID_VQA_JPEG));
            assert.equal(copilot.conversationContext.turns.length, 2,
              `vision Pass 2 failure must preserve pass1Code in turns (got len=${copilot.conversationContext.turns.length})`);
            assert.equal(copilot.conversationContext.turns[1].code, 'pass1Code();',
              'vision Pass 2 failure must preserve pass1Code in turns');

            await withBoundedTimeout(copilot.sendPrompt('Tóm tắt đoạn mã vừa rồi'), 2000);
            assert.equal(srv.requests.length, 3);
            const req2Asst = srv.requests[2].body.messages.find((m) => m.role === 'assistant');
            assert.ok(req2Asst?.content.includes('pass1Code();'));
          });
        }));
      } finally { await srv.close(); }
    })),

    probe('DUP-TURN-08e', async (mode) => {
      let step = 0;
      const toolSpy = [];
      const srv = await startSseLoopbackServer(async (_req, res) => {
        step += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        if (step === 1) res.end(JSON.stringify(jsonChat('```json\n{"tool":"scene.tree","args":[{"compact":true}]}\n```')));
        else if (step === 2) res.end(JSON.stringify(jsonChat('Scene có 1 khối.')));
        else res.end(JSON.stringify(jsonChat('Tóm tắt xong.')));
      });
      try {
        const wrapAgent = (base) => ({
          ...base,
          scene: {
            ...base.scene,
            tree: async (...args) => {
              toolSpy.push('scene.tree');
              return base.scene.tree(...args);
            },
          },
        });
        await withCopilotMode(mode, { deps, wrapAgent }, async ({ copilot }) => {
          await withLoopbackFetch(srv.baseUrl, async () => {
            const res = await withBoundedTimeout(copilot.sendPrompt('Kiểm tra cây cảnh'), 2000);
            assert.equal(res.ok, true);
            assert.equal(res.executed, false);
            assert.equal(res.toolCommitId, undefined);
            assert.deepEqual(toolSpy, ['scene.tree']);
            assert.equal(srv.requests.length, 2);
            assert.ok(JSON.stringify(srv.requests[1].body.messages).includes(TOOL_RESULT_PREFIX));
            assert.equal(JSON.stringify(copilot.conversationContext.turns).includes(TOOL_RESULT_PREFIX), false);

            await withBoundedTimeout(copilot.sendPrompt('Nói ngắn hơn'), 2000);
            assert.equal(srv.requests.length, 3);
            assert.equal(JSON.stringify(srv.requests[2].body.messages).includes(TOOL_RESULT_PREFIX), false);
          });
        });
      } finally { await srv.close(); }
    }),
    probe('DUP-TURN-08f', async (mode) => {
      await withCopilotMode(mode, { deps, autoRunCode: true }, async ({ copilot, host }) => {
        globalThis.window = { sceneManager: host.sm, aiCopilot: copilot };
        if (deps.StudioBridge) Object.setPrototypeOf(host.bridge, deps.StudioBridge.prototype);
        const disabledOut = await withBoundedTimeout(host.bridge.handleRequest({ action: 'generate', prompt: 'disabled' }), 3000);
        assert.equal(disabledOut.success, false, `StudioBridge(generate) must stay disabled, got ${JSON.stringify(disabledOut)}`);
        assert.equal(disabledOut.code || disabledOut.error?.code, 'E_DISABLED', `StudioBridge(generate) must return E_DISABLED, got ${JSON.stringify(disabledOut)}`);

        const cases = [
          ['write', 'scene.rename', [host.cubeId, 'Changed'], true],
          ['read', 'scene.tree', [], false],
          ['failed', 'scene.rename', ['missing', 'Ghost'], false],
          ['noop', 'scene.rename', [host.cubeId, 'Changed'], false],
        ];
        let step = 0;
        const srv = await startSseLoopbackServer(async (_, res) => {
          const [label, tool, args] = cases[Math.floor(step / 2)];
          const followUp = step++ % 2;
          // Simulate an unrelated scene replacement after the tool has returned.
          if (followUp && ['read', 'failed'].includes(label)) host.sm._sceneEpoch++;
          const reply = followUp ? 'Done' : '```json\n' + JSON.stringify({ tool, args }) + '\n```';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(jsonChat(reply)));
        });
        try {
          await withLoopbackFetch(srv.baseUrl, async () => {
            for (const [label, tool, , expectedCommit] of cases) {
              const start = srv.requests.length;
              const out = await withBoundedTimeout(copilot.sendPrompt(label), 3000);
              assert.equal(srv.requests.length, start + 2);
              const text = srv.requests.at(-1).body.messages.at(-1).content;
              assert.ok(text.startsWith(TOOL_RESULT_PREFIX));
              const obs = JSON.parse(text.slice(TOOL_RESULT_PREFIX.length));
              assert.equal(obs.tool, tool);
              assert.equal(obs.ok, label !== 'failed');
              assert.equal(host.cube.name, 'Changed');
              assert.equal(Boolean(out.toolCommitId), expectedCommit, 'tool outcome mismatch: ' + label);
            }
          });
        } finally { await srv.close(); }
      });
    }),

  ];
}
