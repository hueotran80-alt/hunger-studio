/**
 * Track 4.1.0 RED probes: AI Copilot lean chat cleanup (4.3) & Skills/Evals contract (4.6).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { handleCloudBff } from '../../cloudflare/cloud-bff.js';
import { createAgent } from '../../js/agent/agent-api.js';
import { SCENE_BUDGET_TIERS } from '../../js/core/scene-budget.js';
import { defineProbe } from './probe_runner.mjs';
import { ROOT, withDomStubs, makeSceneFixture, validateDomainEvals } from './test_helpers.mjs';

export const AI_SKILLS_PROBES = [
  defineProbe({
    id: 'RED-09a',
    phase: '4.3',
    expectRed: false,
    expectedFailureMatch: /E_NOT_IMPLEMENTED/,
    run: () => withDomStubs(async () => {
      const { createAgentExecutor } = await import('../../js/ai/agent-tool-bridge.js');
      const { app, sm, rootContainer } = makeSceneFixture();
      const agent = await createAgent(app);
      const before = rootContainer.position.x;
      sm.executeCommand({
        description: 'Move fixture',
        execute() { rootContainer.position.x = before + 1; },
        undo() { rootContainer.position.x = before; },
      });
      assert.equal(rootContainer.position.x, before + 1);
      const res = await createAgentExecutor(agent).execute({ tool: 'undo', args: [] });
      assert.equal(res.ok, true, JSON.stringify(res.error));
      assert.equal(rootContainer.position.x, before, 'Undo must restore the transform');
      assert.equal(sm.canRedo(), true);
    }),
  }),

  defineProbe({
    id: 'RED-09b',
    phase: '4.3',
    expectRed: false,
    expectedFailureMatch: /SSE streaming|stream: true|streamHooks/,
    run: () => withDomStubs(async () => {
      const { installToolCalling } = await import('../../js/ai/agent-tool-bridge.js');
      const seenBodies = [];
      const deltas = [];
      const copilot = { _callProxyAPI: async () => ({ explanation: 'ok', code: null }), _modelForProvider: () => 'gpt-4o-mini' };
      const fakeFetch = globalThis.fetch;
      globalThis.fetch = async (_u, init) => {
        seenBodies.push(JSON.parse(init.body));
        const event = (content, finish_reason = null) =>
          'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason }] }) + '\n\n';
        return new Response(event('Đã ') + event('xong', 'stop') + 'data: [DONE]\n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      };
      try {
        await installToolCalling(copilot, { agent: { docs: { all: () => ({ ok: true, data: [] }) } } });
        const result = await copilot._callProxyAPI('openai', 'hi', [], { onTextDelta: v => deltas.push(v) });
        assert.equal(seenBodies[0]?.stream, true, 'installToolCalling stripped SSE streamHooks / stream: true');
        assert.equal(seenBodies.length, 1);
        assert.equal(deltas.join(''), 'Đã xong', 'SSE streaming must reach the UI');
        assert.equal(result.explanation, 'Đã xong');
      } finally {
        globalThis.fetch = fakeFetch;
      }
    }),
  }),

  defineProbe({
    id: 'RED-09c',
    expectRed: false,
    phase: '4.3',
    expectedFailureMatch: /silently truncated matched skills/,
    async run() {
      const { formatCopilotSkillsForPrompt } = await import('../../js/ai/copilot-skills.js');
      const s1 = { id: 'a', prompt: 'A'.repeat(2000) };
      const s2 = { id: 'camera-lighting', prompt: 'B'.repeat(2000) };
      const out = formatCopilotSkillsForPrompt([s1, s2], { maxChars: 3400 });
      assert.ok(out.includes('BBB'), 'formatCopilotSkillsForPrompt silently truncated matched skills after 3400 chars');
    },
  }),

  defineProbe({
    id: 'RED-09d',
    phase: '4.3',
    expectRed: false,
    expectedFailureMatch: /motapis|fake model|catalog/i,
    run() {
      const badFiles = [];
      const forbiddenRe = /motapis|MOTAPIS_|_callMotapisAPI|get_motapis_keys|settings-motapis-model|gpt-6-astra|claude-sonnet-5|deepseek-v4-flash/i;
      const allowedNonCallable = {
        'server.py': /if h == "motapis\.com" or h\.endswith\("\.motapis\.com"\)/,
        'js/ai/provider-config.js': /(?:'motapis_api_key', 'motapis_key'|FORBIDDEN_HOST_RE = .*motapis\\\.com)/,
      };
      for (const rel of [
        'cloudflare.config.ts',
        'cloudflare/cloud-bff.js',
        'server.py',
        'js/ai/ai-copilot.js',
        'js/ai/provider-config.js',
        'js/ai/ai-provider-catalog.json',
      ]) {
        const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/);
        const allowRe = allowedNonCallable[rel] || null;
        if (lines.some((line) => forbiddenRe.test(line) && !(allowRe && allowRe.test(line)))) {
          badFiles.push(rel);
        }
      }
      assert.equal(badFiles.length, 0, `Files contain motapis or fake model strings: ${badFiles.join(', ')}`);
      const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'js/ai/ai-provider-catalog.json'), 'utf8'));
      assert.equal(catalog.providers?.motapis, undefined, 'Catalog must not contain motapis');
      assert.ok(
        catalog.providers?.gemini?.models?.some((m) => m.id === 'gemini-4-hydrogen'),
        'Official gemini-4-hydrogen belongs strictly in gemini catalog',
      );
      assert.equal(catalog.providers?.anthropic?.available, true, 'Anthropic native adapter is active in 4.3.1C');
      assert.equal(catalog.providers?.anthropic?.endpoint, 'https://api.anthropic.com/v1/messages');
      assert.ok(
        catalog.providers?.anthropic?.models?.some((m) => m.id === 'claude-sonnet-4-6'),
        'Anthropic catalog must expose verified claude-sonnet-4-6',
      );
    },
  }),

  defineProbe({
    id: 'RED-09e',
    phase: '4.3',
    expectRed: false,
    expectedFailureMatch: /HTTP 400|Nguồn AI không hợp lệ|api\.anthropic\.com/,
    async run() {
      const prevFetch = globalThis.fetch;
      const calls = [];
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({
          id: 'msg_9e',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'hello' }],
          stop_reason: 'end_turn',
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
      try {
        const req = new Request('https://edge.test/api/ai/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-ai-provider-key': 'sk-ant-test' },
          body: JSON.stringify({ provider: 'anthropic', messages: [{ role: 'user', content: 'hi' }], stream: false }),
        });
        const res = await handleCloudBff(req, {}, new URL(req.url));
        assert.equal(res.status, 200, `handleCloudBff anthropic returned HTTP ${res.status}: ${await res.text()}`);
        assert.ok(calls.some((c) => c.url.includes('api.anthropic.com/v1/messages')), 'Anthropic provider must call api.anthropic.com/v1/messages');
        const antHdrs = Object.fromEntries(Object.entries(calls[0]?.init?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
        assert.equal(antHdrs['x-api-key'], 'sk-ant-test');
        assert.equal(antHdrs['anthropic-version'], '2023-06-01');
        assert.equal(antHdrs.authorization, undefined);
      } finally {
        globalThis.fetch = prevFetch;
      }
    },
  }),

  defineProbe({
    id: 'RED-10a',
    expectRed: false,
    phase: '4.6',
    expectedFailureMatch: /False Color|Thin Wall|node graph/i,
    run() {
      const issues = [];
      const camSkill = fs.readFileSync(path.join(ROOT, '.agents/skills/hunger-camera-look/SKILL.md'), 'utf8');
      if (/(?:E_UNSUPPORTED|not exist)[\s\S]{0,160}False Color|False Color[\s\S]{0,80}(?:not exist|E_UNSUPPORTED)/i.test(camSkill)) {
        issues.push('hunger-camera-look marks False Color unsupported');
      }
      const pbrSkill = fs.readFileSync(path.join(ROOT, '.agents/skills/hunger-surface-pbr/SKILL.md'), 'utf8');
      if (/(?:Thin Wall|node graph)[\s\S]{0,60}unsupported/i.test(pbrSkill)) {
        issues.push('hunger-surface-pbr marks Thin Wall / node graph unsupported');
      }
      assert.equal(issues.length, 0, issues.join('; '));
    },
  }),

  defineProbe({
    id: 'RED-10b',
    expectRed: false,
    phase: '4.6',
    expectedFailureMatch: /domain-evals.*mismatch/,
    run() {
      const evals = JSON.parse(fs.readFileSync(path.join(ROOT, '.agents/skills/hunger-orchestrator/evals/domain-evals.json'), 'utf8'));
      validateDomainEvals(evals, SCENE_BUDGET_TIERS);
    },
  }),
];
