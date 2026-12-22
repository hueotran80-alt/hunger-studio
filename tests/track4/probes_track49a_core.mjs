/**
 * Track 4.9A — Core Multimodal Security, Budget & Intake Probes (MM-01 .. MM-03).
 * Uses genuine Chromium-decodable 2x2 PNG/JPEG/WebP/GIF fixtures (0 synthetic stubs).
 */
import assert from 'node:assert/strict';
import defaultWorker from '../../cloudflare/worker.js';
import * as defaultPolicyMod from '../../js/ai/ai-image-policy.js';
import * as defaultIntakeMod from '../../js/ai/multimodal-intake.js';
import * as defaultBridgeMod from '../../js/ai/bridge-stream-transport.js';
import * as defaultCopilotMod from '../../js/ai/ai-copilot.js';
import { BASE_EDGE_ENV, withEdgeMockFetch, makeSupabaseEdgeHandler } from './probes_track431a2_backend_routing.mjs';
import { withBrowserEnv, setupCopilot } from './fixtures_track431a2_dom.mjs';

export const VALID_PNG_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP8nyLHwMDAxAAGABMXAYXk0UpBAAAAAElFTkSuQmCC';
export const VALID_JPEG_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwC1RRRXxJ+lH//Z';
export const VALID_WEBP_URL = 'data:image/webp;base64,UklGRjwAAABXRUJQVlA4IDAAAAAwAgCdASoCAAIAAUAmJaACdLoB+AH4AAYeAAD+yL//16IPEG/Qu/+8Z50FzfzgAAA=';
export const VALID_GIF_URL = 'data:image/gif;base64,R0lGODdhAgACAIEAAP9kHgAAAAAAAAAAACwAAAAAAgACAAAIBgABCAQQEAA7';

export const VALID_PNG_BYTES = Uint8Array.from(Buffer.from(VALID_PNG_URL.split(',')[1], 'base64'));
const toDataUrl = (mime, bytes) => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
const FAKE_PNG_AS_JPEG = toDataUrl('image/jpeg', VALID_PNG_BYTES);
const FAKE_HTML_AS_PNG = toDataUrl('image/png', Buffer.from('<html><script>alert(1)</script></html>'));
const SVG_DATA_URL = toDataUrl('image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));

function makeMockFile(name, type, bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : Buffer.from(bytes);
  return {
    name,
    type,
    size: buf.byteLength,
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
}

export function createTrack49aCoreProbes(deps = {}) {
  const worker = deps.worker || defaultWorker;
  const policy = deps.policyMod || defaultPolicyMod;
  const intake = deps.intakeMod || defaultIntakeMod;
  const bridgeMod = deps.bridgeMod || defaultBridgeMod;
  const AICopilot = deps.copilotMod?.AICopilot || defaultCopilotMod.AICopilot;

  return [
    {
      id: 'MM-01',
      name: 'Binary magic-byte validator + Cloudflare Worker Edge parity (incl. F07 Anthropic part type, 0 charge/fetch)',
      async run() {
        assert.equal(policy.validateImageDataUrl(VALID_PNG_URL).ok, true);
        assert.equal(policy.validateImageDataUrl(VALID_JPEG_URL).ok, true);
        assert.equal(policy.validateImageDataUrl(VALID_WEBP_URL).ok, true);
        assert.equal(policy.validateImageDataUrl(VALID_GIF_URL).ok, true);
        assert.equal(policy.validateImageDataUrl('data:image/png;base64,AA==').ok, false, 'short stub AA== must fail strict signature check');
        assert.equal(policy.validateImageDataUrl('data:image/jpeg;base64,VQA').ok, false, 'malformed stub VQA must fail strict base64 check');
        assert.equal(policy.validateImageDataUrl(FAKE_PNG_AS_JPEG).code, 'E_INVALID_IMAGE_SIGNATURE', 'fake MIME must fail signature check');
        assert.equal(policy.validateImageDataUrl(FAKE_HTML_AS_PNG).code, 'E_INVALID_IMAGE_SIGNATURE', 'HTML bytes as PNG must fail signature check');
        assert.equal(policy.validateImageDataUrl(SVG_DATA_URL).ok, false, 'SVG must be rejected');
        assert.equal(policy.validateImageDataUrl('https://evil.example/a.png').ok, false, 'remote URL must be rejected');
        assert.equal(policy.validateImageDataUrl('blob:http://localhost/1').ok, false, 'blob URL must be rejected');
        assert.equal(policy.validateImageDataUrl('file:///etc/passwd').ok, false, 'file URL must be rejected');

        const env = {
          ...BASE_EDGE_ENV,
          GEMINI_API_KEY: 'sk-gem-49a',
          OPENAI_API_KEY: 'sk-oai-49a',
          ANTHROPIC_API_KEY: 'sk-ant-49a',
          CUSTOM_API_ENDPOINT: 'https://custom.example/v1/chat/completions',
          CUSTOM_API_BOUND_ENDPOINT: 'https://custom.example/v1/chat/completions',
          CUSTOM_API_KEY: 'sk-cus-49a',
          CUSTOM_ALLOWED_MODELS: 'custom-v1',
          CUSTOM_VISION_MODELS: 'custom-v1',
        };
        const badCases = [
          ['https', 'https://evil.example/x.png'],
          ['svg', SVG_DATA_URL],
          ['blob', 'blob:https://app.example/abc'],
          ['file', 'file:///etc/hosts'],
          ['fake_mime', FAKE_PNG_AS_JPEG],
          ['fake_html', FAKE_HTML_AS_PNG],
          ['bad_b64', 'data:image/png;base64,not!!valid'],
        ];
        const providers = [
          ['gemini', 'gemini-3.5-flash-lite'],
          ['openai', 'gpt-4o-mini'],
          ['anthropic', 'claude-sonnet-4-6'],
          ['custom', 'custom-v1'],
        ];

        for (const [provider, model] of providers) {
          for (const [label, badUrl] of badCases) {
            let upstreamCount = 0;
            let chargeCount = 0;
            const supa = makeSupabaseEdgeHandler('user-49a', {
              upstreamHandler: async () => { upstreamCount += 1; return new Response('{}', { status: 200 }); },
            });
            await withEdgeMockFetch(async (u, init, rec, calls) => {
              if (u.endsWith('/rpc/cloud_charge')) chargeCount += 1;
              return await supa(u, init, rec, calls);
            }, async () => {
              const resp = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-49a' },
                body: JSON.stringify({
                  provider,
                  model,
                  messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: badUrl } }, { type: 'text', text: 'check' }] }],
                }),
              }), env);
              assert.equal(resp.status, 400, `Edge ${provider}/${label} expected 400, got ${resp.status}`);
              assert.equal(chargeCount, 0, `Edge ${provider}/${label} MUST NOT charge credits on invalid image`);
              assert.equal(upstreamCount, 0, `Edge ${provider}/${label} MUST NOT dispatch upstream fetch`);
            });
          }

          // F07: malformed image_url part with missing or wrong type MUST be 400 + 0 charge on ALL 4 providers (incl. Anthropic)
          for (const badPart of [{ type: 'wrong', image_url: { url: VALID_PNG_URL } }, { image_url: { url: VALID_PNG_URL } }]) {
            let badTypeCharge = 0;
            let badTypeUp = 0;
            const supaBad = makeSupabaseEdgeHandler('user-49a', {
              upstreamHandler: async () => { badTypeUp += 1; return new Response('{}', { status: 200 }); },
            });
            await withEdgeMockFetch(async (u, init, rec, calls) => {
              if (u.endsWith('/rpc/cloud_charge')) badTypeCharge += 1;
              return await supaBad(u, init, rec, calls);
            }, async () => {
              const resp = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-49a' },
                body: JSON.stringify({ provider, model, messages: [{ role: 'user', content: [badPart, { type: 'text', text: 'check' }] }] }),
              }), env);
              assert.equal(resp.status, 400, `Edge ${provider} malformed image_url part type must return 400`);
              assert.equal(badTypeCharge, 0, `Edge ${provider} malformed image_url part must not charge`);
              assert.equal(badTypeUp, 0, `Edge ${provider} malformed image_url part must not hit upstream`);
            });
          }
        }

        // Valid PNG passes Worker validation and reaches upstream
        let validUp = 0;
        const supaOk = makeSupabaseEdgeHandler('user-49a', {
          upstreamHandler: async () => {
            validUp += 1;
            return new Response(JSON.stringify({
              choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          },
        });
        await withEdgeMockFetch(supaOk, async () => {
          const resp = await worker.fetch(new Request('https://hunger.example/api/cloud/ai/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-49a' },
            body: JSON.stringify({
              provider: 'gemini',
              model: 'gemini-3.5-flash-lite',
              messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: VALID_PNG_URL } }, { type: 'text', text: 'ok' }] }],
            }),
          }), env);
          assert.equal(resp.status, 200, 'Edge valid PNG must pass');
          assert.equal(validUp, 1, 'Edge valid PNG must dispatch upstream once');
        });
      },
    },

    {
      id: 'MM-02',
      name: 'Raw + Bridged strict image validation, UTF-8 JSON > 2 MiB & F04 bridged boundary draft restoration (0 fetch)',
      async run() {
        const viet = 'Dựng kiến trúc cầu vòm bê tông có chi tiết kỹ thuật cao. ';
        assert.ok(policy.measureUtf8Bytes(viet) > viet.length, 'UTF-8 byte measurement must exceed UTF-16 length for Vietnamese');
        const hugeText = viet.repeat(32_000);

        let fetchCount = 0;
        const origFetch = globalThis.fetch;
        globalThis.fetch = async () => { fetchCount += 1; return new Response('{}', { status: 200 }); };
        try {
          await withBrowserEnv({}, async () => {
            const { copilot, cleanup } = await setupCopilot('raw', { AICopilot });
            try {
              copilot.serverCapabilities = { gemini: true, openai: true, anthropic: false, custom: false };

              // Raw: strict fake-MIME & short stub rejection (F06 + challenge #2)
              await assert.rejects(
                () => copilot._callProxyAPI('gemini', 'check', [{ id: 'f1', dataUrl: FAKE_PNG_AS_JPEG }]),
                (err) => err?.code === 'E_INVALID_IMAGE_SIGNATURE',
                'Raw _callProxyAPI must reject fake-MIME image before fetch',
              );
              await assert.rejects(
                () => copilot._callProxyAPI('gemini', 'check', [{ id: 'f2', dataUrl: 'data:image/jpeg;base64,VQA' }]),
                (err) => err?.code === 'E_INVALID_IMAGE_URL',
                'Raw _callProxyAPI must reject malformed VQA base64 stub before fetch',
              );
              await assert.rejects(
                () => copilot._callProxyAPI('gemini', hugeText, [{ id: 'i1', dataUrl: VALID_PNG_URL, role: 'reference' }]),
                (err) => err?.code === 'E_PAYLOAD_TOO_LARGE' && err?.status === 413,
                'Raw _callProxyAPI must fail closed with E_PAYLOAD_TOO_LARGE when total JSON > 2 MiB',
              );
              assert.equal(fetchCount, 0, 'Raw rejected requests must make 0 fetch calls');

              // Bridged: strict fake-MIME rejection (challenge #1) & > 2 MiB rejection
              const transport = bridgeMod.createBridgeStreamTransport(copilot);
              await assert.rejects(
                () => transport([{ role: 'user', content: [{ type: 'image_url', image_url: { url: FAKE_PNG_AS_JPEG } }, { type: 'text', text: 'x' }] }], 'gemini'),
                (err) => err?.code === 'E_INVALID_IMAGE_SIGNATURE',
                'Bridged transport must reject fake-MIME image before fetch',
              );
              const msgs = [
                { role: 'system', content: 'sys' },
                { role: 'user', content: [{ type: 'image_url', image_url: { url: VALID_PNG_URL } }, { type: 'text', text: hugeText }] },
              ];
              await assert.rejects(
                () => transport(msgs, 'gemini'),
                (err) => err?.code === 'E_PAYLOAD_TOO_LARGE' && err?.status === 413,
                'Bridged transport must fail closed with E_PAYLOAD_TOO_LARGE when total JSON > 2 MiB',
              );
              assert.equal(fetchCount, 0, 'Bridged rejected requests must make 0 fetch calls');

              // F04: Boundary case where preflight passes (< 2 MiB) but bridged tool protocol pushes final body > 2 MiB -> draft + attachments MUST be restored!
              copilot.textarea.value = 'Draft near 2MiB boundary';
              copilot._intake.setItems([{ id: 'bp_bound', name: 'bp.png', role: 'blueprint_front', dataUrl: VALID_PNG_URL, dataUrlBytes: VALID_PNG_URL.length }]);
              const origFailover = copilot._callWithFailover.bind(copilot);
              copilot._callWithFailover = async () => {
                throw Object.assign(new Error('Yêu cầu AI vượt giới hạn dung lượng'), { code: 'E_PAYLOAD_TOO_LARGE', status: 413, category: 'validation', retryableSafe: false });
              };
              const boundOut = await copilot.handleUserSubmit();
              copilot._callWithFailover = origFailover;
              assert.equal(boundOut.ok, false);
              assert.equal(boundOut.errorCode || boundOut.code, 'E_PAYLOAD_TOO_LARGE');
              assert.equal(boundOut.draftPreserved, true, 'F04: bridged >2MiB pre-network failure must restore draft');
              assert.equal(copilot.textarea.value, 'Draft near 2MiB boundary', 'F04: textarea value must be restored');
              assert.equal(copilot.attachedImages.length, 1, 'F04: attachedImages must be restored');
              assert.equal(copilot.attachedImages[0].id, 'bp_bound');
            } finally {
              cleanup();
            }
          });
        } finally {
          globalThis.fetch = origFetch;
        }
      },
    },

    {
      id: 'MM-03',
      name: 'Sequential intake order, stale clear cancellation, F05 async scene-ref race & draft preservation',
      async run() {
        let activeDecodes = 0;
        let maxConcurrentDecodes = 0;
        const ctrl = intake.createMultimodalIntakeController({
          maxAttachments: 4,
          normalizeFn: async (file, opts) => {
            activeDecodes += 1;
            if (activeDecodes > maxConcurrentDecodes) maxConcurrentDecodes = activeDecodes;
            await new Promise((r) => setTimeout(r, 8));
            activeDecodes -= 1;
            return {
              id: opts?.existingId || `id_${file.name}`,
              name: file.name,
              type: String(opts?.role || '').startsWith('blueprint_') ? 'image/png' : 'image/jpeg',
              role: opts?.role || 'reference',
              source: 'picker',
              width: 64,
              height: 64,
              dataUrlBytes: VALID_PNG_URL.length,
              dataUrl: VALID_PNG_URL,
            };
          },
        });
        const res = await ctrl.enqueueFiles([
          makeMockFile('first.png', 'image/png', VALID_PNG_BYTES),
          makeMockFile('second.png', 'image/png', VALID_PNG_BYTES),
        ]);
        assert.equal(res.errors.length, 0);
        assert.equal(maxConcurrentDecodes, 1, 'P2-7: enqueueFiles must decode sequentially (max concurrency = 1)');
        assert.deepEqual(ctrl.getItems().map((x) => x.name), ['first.png', 'second.png'], 'intake must preserve insertion order');

        // P2-2: switching role to blueprint_front re-encodes via draft sourceFile
        ctrl.setRole('id_first.png', 'blueprint_front');
        assert.equal(ctrl.getPendingCount(), 1, 'role conversion must block submit');
        ctrl.setRole('id_first.png', 'blueprint_top');
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(ctrl.getPendingCount(), 0);
        assert.equal(ctrl.getItems()[0].role, 'blueprint_top');
        assert.equal(ctrl.getItems()[0].type, 'image/png', 'P2-2: switching to blueprint_front must re-encode to crisp PNG');

        // A cancelled encode may finish after a replacement. It must neither publish nor unblock it.
        const conversions = [];
        const roleErrors = [];
        const draft = intake.createMultimodalIntakeController({
          targetBytes: 200,
          onRoleError: (e) => roleErrors.push(e.code),
          normalizeFn: () => new Promise(resolve => conversions.push(resolve)),
        });
        const photo = { id: 'photo', role: 'reference', dataUrlBytes: 70 };
        await draft.enqueue(async () => photo, { sourceFile: {} });
        draft.setRole('photo', 'blueprint_front');
        draft.setRole('photo', 'reference');
        assert.equal(draft.getPendingCount(), 0);
        draft.setRole('photo', 'sketch');
        conversions.shift()({ ...photo, dataUrlBytes: 80 });
        await Promise.resolve();
        assert.equal(draft.getPendingCount(), 1);
        assert.equal(draft.getItems()[0].dataUrlBytes, 70);
        await draft.enqueue(async () => ({ id: 'other', dataUrlBytes: 100 }));
        conversions.shift()({ ...photo, dataUrlBytes: 120 });
        await Promise.resolve();
        assert.equal(draft.getPendingCount(), 0);
        assert.deepEqual(draft.getItems()[0], photo);
        assert.deepEqual(roleErrors, ['E_IMAGE_TOO_LARGE']);
        draft.setRole('photo', 'sketch');
        conversions.shift()({ ok: false });
        await Promise.resolve();
        assert.equal(draft.getPendingCount(), 0);
        assert.deepEqual(draft.getItems()[0], photo);
        assert.deepEqual(roleErrors, ['E_IMAGE_TOO_LARGE', 'E_INVALID_IMAGE']);
        draft.setRole('photo', 'blueprint_top');
        draft.remove('photo');
        conversions.shift()(photo);
        await Promise.resolve();
        assert.deepEqual(draft.getItems().map(it => it.id), ['other']);
        assert.equal(draft.getPendingCount(), 0);

        // Clear during in-flight decode discards stale slot cleanly
        let resolveStale;
        const ctrl2 = intake.createMultimodalIntakeController({
          normalizeFn: async () => {
            await new Promise((r) => { resolveStale = r; });
            return { id: 'stale', name: 'stale.png', dataUrl: VALID_PNG_URL, dataUrlBytes: 100 };
          },
        });
        const p2 = ctrl2.enqueueFiles([makeMockFile('stale.png', 'image/png', VALID_PNG_BYTES)]);
        ctrl2.clear();
        resolveStale();
        await p2;
        assert.equal(ctrl2.getItems().length, 0, 'cleared intake must discard late-resolving image');

        // F05: async capture/scene-ref enqueue cancelled by clearConversationOnly() + non-vision draft preserved
        let fetchCount = 0;
        const origFetch = globalThis.fetch;
        globalThis.fetch = async () => { fetchCount += 1; return new Response('{}', { status: 200 }); };
        try {
          await withBrowserEnv({}, async () => {
            const { copilot, cleanup } = await setupCopilot('raw', { AICopilot });
            try {
              // F05: start slow async enqueue -> clearConversationOnly -> resolve -> MUST stay 0 attachments!
              let releaseRef;
              const slowP = copilot._intake.enqueue(async () => {
                await new Promise((r) => { releaseRef = r; });
                return { id: 'late_ref', name: 'ref_plane.png', role: 'blueprint_front', dataUrl: VALID_PNG_URL, dataUrlBytes: VALID_PNG_URL.length };
              });
              copilot.clearConversationOnly();
              releaseRef();
              const slowOut = await slowP;
              assert.equal(slowOut.cancelled, true, 'F05: cleared intake must cancel in-flight scene-ref/capture task');
              assert.equal(copilot.attachedImages.length, 0, 'F05: cleared conversation must not resurrect late ref_plane.png');

              // Non-vision draft & attachments preservation
              copilot.serverCapabilities = { gemini: true, openai: false, anthropic: false, custom: false };
              copilot.settings.provider = 'gemini';
              copilot.settings.geminiModel = 'gemma-4-31b-it';
              copilot.textarea.value = 'Dựng hộp kim loại theo blueprint này';
              copilot._intake.setItems([{
                id: 'bp_1',
                name: 'front.png',
                role: 'blueprint_front',
                source: 'picker',
                width: 512,
                height: 512,
                dataUrlBytes: VALID_PNG_URL.length,
                dataUrl: VALID_PNG_URL,
              }]);
              const out = await copilot.handleUserSubmit();
              assert.equal(out.ok, false, 'non-vision submit must fail');
              assert.equal(out.code, 'E_CAPABILITY_UNSUPPORTED');
              assert.equal(out.draftPreserved, true, 'failed submit must report draftPreserved=true');
              assert.equal(fetchCount, 0, 'pre-network capability failure must make 0 fetches');
              assert.equal(copilot.textarea.value, 'Dựng hộp kim loại theo blueprint này', 'user draft prompt must be preserved verbatim');
              assert.equal(copilot.attachedImages.length, 1, 'attached images must be preserved on pre-network failure');
              assert.equal(copilot.attachedImages[0].id, 'bp_1');
            } finally {
              cleanup();
            }
          });
        } finally {
          globalThis.fetch = origFetch;
        }
      },
    },
  ];
}
