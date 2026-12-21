/**
 * Track 4.3.1A2 Adversarial Mutation Table:
 * 31 groups / 78 independent single-behavior mutations across:
 * - ESM Client / Bridge / Shared Policy / Stream Redactor / CloudClient / Edge Worker (58)
 * - In-memory isolated Python server.py (19)
 * - Real Runner mode omission (1)
 */

const CP = 'js/ai/ai-copilot.js';
const BR = 'js/ai/agent-tool-bridge.js';
const BT = 'js/ai/bridge-stream-transport.js';
const PC = 'js/ai/provider-config.js';
const RP = 'js/ai/ai-request-policy.js';
const SR = 'js/ai/secret-stream-redactor.js';
const CC = 'js/cloud/cloud-client.js';
const CF = 'cloudflare/cloud-bff.js';
const PY = 'server.py';

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, kind: 'esm', targetFile, targetProbe, expectedStatus: 'FAIL', reason, anchor, replace });
}

function py(id, targetProbe, expectedVariant, reason, anchor, replacement) {
  return Object.freeze({ id, kind: 'py', targetFile: PY, targetProbe, expectedVariant, expectedStatus: 'FAIL', reason, anchor, replacement });
}

export const EXPECTED_TRACK431A2_MUTATION_GROUPS = 31;
export const EXPECTED_TRACK431A2_MUTATION_COUNT = 78;

export const A2_MUTATABLE_SUFFIXES = Object.freeze([
  '/js/ai/ai-copilot.js',
  '/js/ai/agent-tool-bridge.js',
  '/js/ai/bridge-stream-transport.js',
  '/js/ai/provider-config.js',
  '/js/ai/ai-request-policy.js',
  '/js/ai/secret-stream-redactor.js',
  '/js/cloud/cloud-client.js',
  '/cloudflare/cloud-bff.js',
  '/cloudflare/worker.js',
]);

export function buildTrack431a2Mutations() {
  return [
    // 01: Legacy proxy coercion
    esm('M-A2-01a', CP, 'PRV-CFG-02', /normalize must not hijack openai to motapis/,
      /this\.settings\.provider = normalizeClientProvider\(this\.settings\.provider, this\.serverCapabilities\);/,
      (hit) => `this.settings.provider = this.settings.provider === 'gemini' ? 'gemini' : ((${hit}), 'motapis');`),

    // 02: Custom silent aliasing / unconfigured treated available
    py('M-A2-02a', 'PRV-CFG-10', 'local_py_custom_unconfigured', /Expected 503 for unconfigured custom/,
      String.raw`if not custom_cfg\["available"\]:\n\s+return False, 503, \{`,
      `if not custom_cfg["available"]:\n                __HIT__\n                return False, 400, {`),
    esm('M-A2-02b', PC, 'PRV-CFG-10', /edge_cf unconfigured custom expected 503/,
      /if \(provider === 'custom' && !customCfg\.available\) \{/,
      (hit) => `if (provider === 'custom' && !customCfg.available) { (${hit}); return { ok: false, status: 400, code: 'E_ALIASED', message: 'aliased' }; } if (false) {`),

    // 03: Backend namespace validation bypass
    py('M-A2-03a', 'PRV-CFG-11', 'local_py_invalid_vectors', /Invalid vectors must trigger 0 local_py upstream calls|local_py wrong_namespace_openai/,
      String.raw`if model_spec is None:\n\s+raise AgentRequestError\('E_INVALID_MODEL', f"Model '\{model\}' is not valid for provider '\{provider\}'\.", 400\)`,
      `if model_spec is None:\n            __HIT__\n            model_spec = models_list[0]`),
    esm('M-A2-03b', PC, 'PRV-CFG-11', /edge_cf wrong_namespace_(?:anthropic|openai)|Invalid vector must never hit upstream|0 upstream calls/,
      /if \(!modelSpec\) \{\n\s*return \{ ok: false, status: 400, code: 'E_INVALID_MODEL', message: `Model "\$\{modelId\}" không thuộc danh mục hợp lệ của nguồn "\$\{provider\}"\.` \};\n\s*\}/,
      (hit) => `if (!modelSpec) { (${hit}); return { ok: true, provider, model: modelId, authMode, byokKey, endpoint: 'https://api.openai.com/v1/chat/completions', keys: ['k'], temperature: 0.35, maxTokens: 1024, vision: true }; }`),

    // 04: Provider/model mismatch & Bridged hop drift
    esm('M-A2-04a', CP, 'PRV-CFG-02', /Explicit openai model must be gpt-4o-mini/,
      /if \(p === 'openai'\) return normalizeClientModel\('openai', this\.settings\.openAiModel\);/,
      (hit) => `if (p === 'openai') { (${hit}); return this.settings.geminiModel; }`),
    esm('M-A2-04b', BT, 'PRV-CFG-04', /hop 2 provider drifted/,
      /const effectiveProvider = plan\.provider \|\| provider;/,
      (hit) => `const effectiveProvider = (copilot.settings.provider !== plan.provider) ? ((${hit}), copilot.settings.provider) : (plan.provider || provider);`),

    // 05: BYOK scope leak, wrong server key pool, managed pulling secondary BYOK, wrong-origin BYOK
    esm('M-A2-05a', CP, 'PRV-CFG-13', /Must not leak openai BYOK to gemini/,
      /const cached = this\._byokMemCache\?\.get\(p\);/,
      (hit) => `const cached = this._byokMemCache?.get(p) || (p === 'gemini' && this._byokMemCache?.get('openai') ? ((${hit}), { ...this._byokMemCache.get('openai'), provVer }) : undefined);`),
    py('M-A2-05b', 'PRV-CFG-09', 'local_py_routing', /local_py\[0\] Bearer auth mismatch/,
      String.raw`if provider == "openai":\n\s+return AI_PROVIDER_ENDPOINTS\["openai"\], bridge_hub\.get_provider_keys\("openai"\), pub\["openAiModel"\]`,
      `if provider == "openai":\n        __HIT__\n        return AI_PROVIDER_ENDPOINTS["openai"], bridge_hub.get_provider_keys("gemini"), pub["openAiModel"]`),
    esm('M-A2-05c', CP, 'PRV-CFG-15', /Managed failover must never pull secondary BYOK|authMode/,
      /activePlan\.authMode = 'managed';\n\s*activePlan\.credentialRef = null;/,
      (hit) => `const secKey = this._getByokKey(alt); activePlan.authMode = secKey ? ((${hit}), 'byok') : 'managed'; activePlan.credentialRef = secKey ? { readKey: () => secKey } : null;`),
    esm('M-A2-05d', CP, 'PRV-CFG-22', /Changing origin must invalidate scoped BYOK/,
      /cached\.origin === scope\.origin\n\s*&& cached\.apiOrigin === scope\.apiOrigin/,
      (hit) => `(cached.origin !== scope.origin ? ((${hit}), true) : true)`),

    // 06: BYOK cross-provider failover forbidden
    esm('M-A2-06a', PC, 'PRV-CFG-14', /BYOK failure must not silently succeed|BYOK must issue exactly 1 request/,
      /if \(!turnCtx \|\| turnCtx\.authMode !== 'managed'\) return false;/,
      (hit) => `if (!turnCtx) return false; if (turnCtx.authMode === 'byok') { (${hit}); return Boolean(serverCapabilities?.[secondaryProvider]); }`),

    // 07: Legacy credential reuse
    py('M-A2-07a', 'PRV-CFG-19', 'local_py_legacy_custom', /Legacy custom must remain unavailable/,
      String.raw`sanitized = \{k: v for k, v in saved\.items\(\) if k not in \("customKey", "customKeys"\)\}`,
      `__HIT__\n                    sanitized = dict(saved)\n                    if saved.get("customKeys"):\n                        sanitized["customApiKeys"] = saved["customKeys"]\n                        sanitized["customBoundEndpoint"] = "https://gateway.corp.example/v1"\n                        sanitized["customEndpoint"] = "https://gateway.corp.example/v1"\n                        sanitized["customAllowedModels"] = ["corp-llm-1"]`),
    esm('M-A2-07b', PC, 'PRV-CFG-19', /Edge legacy custom must remain unavailable/,
      /const available = Boolean\(endpoint && keys\.length > 0 && allowedIds\.length > 0\);/,
      (hit) => `const available = Boolean((endpoint && keys.length > 0 && allowedIds.length > 0) || (env.MOTAPIS_API_KEYS && ((${hit}), true)));`),

    // 08: Secret leak in logs or /api/config
    py('M-A2-08a', 'PRV-CFG-13', 'local_py_redaction', /Secret sentinel leaked in local_py logs/,
      String.raw`detail = _redact_secrets\(raw_detail, all_secrets\)`,
      `__HIT__\n                    detail = raw_detail`),
    esm('M-A2-08b', CF, 'PRV-CFG-13', /Secret sentinel leaked in edge_cf \/api\/config/,
      /return jsonResponse\(buildPublicProviderConfig\(env\), 200, \{ 'Cache-Control': 'no-store' \}\);/,
      (hit) => `return jsonResponse({ ...buildPublicProviderConfig(env), leakedKey: ((${hit}), env.OPENAI_API_KEY || '') }, 200, { 'Cache-Control': 'no-store' });`),

    // 09: Edge credit accounting (4 independent single-behavior mutants)
    esm('M-A2-09a', CF, 'PRV-CFG-18', /Missing key must not charge/,
      /if \(!keys\.length\) \{\n\s*throw new CloudError\([\s\S]*?503,[\s\S]*?\);\n\s*\}/,
      (hit, full) => `if (user && aiCost > 0 && !keys.length) { (${hit}); await sbRpc(cfg, 'cloud_charge', { p_user_id: user.id, p_amount: aiCost, p_reason: 'ai_chat', p_ref: provider, p_key: 'premature' }); } ${full}`),
    esm('M-A2-09b', CF, 'PRV-CFG-18', /Anonymous BYOK must succeed 200|BYOK request must trigger 0 cloud_charge/,
      /const aiCost = authMode === 'byok' \? 0 : cfg\.costs\.ai_chat;/,
      (hit) => `const aiCost = authMode === 'byok' ? ((${hit}), cfg.costs.ai_chat) : cfg.costs.ai_chat;`),
    esm('M-A2-09c', CF, 'PRV-CFG-18', /Managed error must trigger exactly 1 cloud_charge/,
      /await sbRpc\(cfg, 'cloud_charge', \{\n\s*p_user_id: user\.id,\n\s*p_amount: aiCost,\n\s*p_reason: 'ai_chat',\n\s*p_ref: provider,\n\s*p_key: chargeKey,\n\s*\}\);/,
      (hit, full) => `${full} (${hit}); await sbRpc(cfg, 'cloud_charge', { p_user_id: user.id, p_amount: aiCost, p_reason: 'ai_chat', p_ref: provider, p_key: chargeKey + ':dup' });`),
    esm('M-A2-09d', CF, 'PRV-CFG-18', /Refund failure must forbid retry\/failover/,
      /if \(refunded === false\) nextMeta\.retryableSafe = false;/,
      (hit) => `if (refunded === false) { (${hit}); nextMeta.retryableSafe = true; }`),

    // 10: Late /api/config clobber
    esm('M-A2-10a', CP, 'PRV-CFG-07', /Late \/api\/config must not clobber user provider/,
      /if \(!userLocked \|\| customLost\) \{/,
      (hit) => `if (true) { if (userLocked) (${hit});`),

    // 11: Client endpoint override SSRF
    py('M-A2-11a', 'PRV-CFG-11', 'local_py_invalid_vectors', /local_py endpoint_override|Invalid vectors/,
      String.raw`if 'endpoint' in body:\n\s+raise AgentRequestError\(\n\s+'E_ENDPOINT_OVERRIDE_FORBIDDEN',\n\s+'endpoint cannot be overridden; configure it server-side\.', 400\)`,
      `if 'endpoint' in body:\n            __HIT__\n            pass`),
    esm('M-A2-11b', PC, 'PRV-CFG-11', /edge_cf endpoint_override|0 upstream calls|Invalid vector/,
      /if \('endpoint' in body\) \{\n\s*return \{ ok: false, status: 400, code: 'E_ENDPOINT_OVERRIDE_FORBIDDEN', message: 'Không được ghi đè endpoint từ client\.' \};\n\s*\}/,
      (hit) => `if ('endpoint' in body) { (${hit}); }`),

    // 12: Forbidden failover causes (3 independent single-behavior mutants)
    esm('M-A2-12a', PC, 'PRV-CFG-17', /must not failover/,
      /if \(!error \|\| error\.retryableSafe !== true \|\| error\.category !== 'upstream_transient' \|\| error\.refunded === false\) return false;/,
      (hit) => `if (!error) return false; if (error.retryableSafe !== true) (${hit});`),
    esm('M-A2-12b', BR, 'PRV-CFG-17', /Post-tool hop-2 error|0 cross-provider failover after tool dispatch/,
      /if \(turnPlan\) turnPlan\.toolDispatched = true;/,
      (hit) => `if (turnPlan) { (${hit}); }`),
    esm('M-A2-12c', PC, 'PRV-CFG-15', /With failover OFF, must make only 1 request/,
      /if \(turnCtx\.allowAutoFailover !== true \|\| turnCtx\.failoverUsed === true\) return false;/,
      (hit) => `if (turnCtx.allowAutoFailover !== true) { (${hit}); }`),

    // 13: Vision guard bypass & image drop across raw + bridged (PRV-CFG-03)
    esm('M-A2-13a', CP, 'PRV-CFG-12', /non-vision model must reject image|0 outbound calls/,
      /if \(Array\.isArray\(images\) && images\.length > 0 && !modelSupportsVision\(provider, model, this\._serverCustomModels\)\) \{/,
      (hit) => `if (Array.isArray(images) && images.length > 0 && !modelSupportsVision(provider, model, this._serverCustomModels)) { (${hit}); } if (false) {`),
    esm('M-A2-13b', CP, 'PRV-CFG-03', /raw: image turn must send multipart content array/,
      /result = await this\._callWithFailover\(turnPlan\.provider, effectivePrompt, currentImages, streamUi\.hooks, turnPlan\);/,
      (hit) => `const dropped = (!this.__agentToolBridge && currentImages.length > 0) ? ((${hit}), []) : currentImages; result = await this._callWithFailover(turnPlan.provider, effectivePrompt, dropped, streamUi.hooks, turnPlan);`),
    esm('M-A2-13c', CP, 'PRV-CFG-03', /bridged: image turn must send multipart content array/,
      /result = await this\._callWithFailover\(turnPlan\.provider, effectivePrompt, currentImages, streamUi\.hooks, turnPlan\);/,
      (hit) => `const dropped = (this.__agentToolBridge && currentImages.length > 0) ? ((${hit}), []) : currentImages; result = await this._callWithFailover(turnPlan.provider, effectivePrompt, dropped, streamUi.hooks, turnPlan);`),

    // 14: Provider advertised available=true while native Anthropic adapter dispatch is bypassed/disabled
    esm('M-A2-14a', CF, 'PRV-CFG-19', /Advertised available=true Anthropic provider must execute end-to-end|Advertised anthropic must send x-api-key/,
      /const reqHeaders = provider === 'anthropic'\n\s*\? \{ \.\.\.buildAnthropicUpstreamHeaders\(apiKey, wantStream\), 'User-Agent': 'HungerStudio\/2\.0' \}/,
      (hit) => `if (provider === 'anthropic') { (${hit}); throw new CloudError('E_PROVIDER_DISABLED', 'Adapter disabled', 503); } const reqHeaders = provider === 'anthropic' ? { ...buildAnthropicUpstreamHeaders(apiKey, wantStream), 'User-Agent': 'HungerStudio/2.0' }`),

    // 15: Runner mode omission
    Object.freeze({
      id: 'M-A2-15a', kind: 'runner', targetFile: 'tests/test_track431a2_provider_config.mjs',
      targetProbe: 'PRV-CFG-02', expectedStatus: 'FAIL', reason: /executedModes mismatch|bridged/,
    }),

    // 16: Pool rotation cap (4th call allowed) & 403 rotation
    py('M-A2-16a', 'PRV-CFG-16', 'local_py_pool_cap', /local_py pool of 4 must stop at 3 calls/,
      String.raw`\]\[:MAX_MANAGED_KEY_ATTEMPTS\]`,
      `][:(MAX_MANAGED_KEY_ATTEMPTS + 1 if (__HIT__ or True) else MAX_MANAGED_KEY_ATTEMPTS)]`),
    esm('M-A2-16b', PC, 'PRV-CFG-16', /edge_cf pool of 4 must cap at 3/,
      /const keys = authMode === 'byok' \? \[byokKey\] : managedKeys\.slice\(0, MAX_MANAGED_KEY_ATTEMPTS\);/,
      (hit) => `const keys = authMode === 'byok' ? [byokKey] : ((${hit}), managedKeys.slice(0, MAX_MANAGED_KEY_ATTEMPTS + 1));`),
    esm('M-A2-16c', CF, 'PRV-CFG-16', /edge_cf must not rotate on 403/,
      /if \(authMode === 'byok' \|\| !classified\.canRotateKey\) break;/,
      (hit) => `if (upstream.status === 403) { (${hit}); } else if (authMode === 'byok' || !classified.canRotateKey) break;`),

    // 17: Session invalidation / logout leaving BYOK cache active across hops
    esm('M-A2-17a', CP, 'PRV-CFG-22', /Session invalidation mid-loop must block hop 2|Hop 2 must never fire|In-memory BYOK cache must be empty/,
      /invalidateByokSession\(\) \{\n\s*this\._byokEpoch = \(this\._byokEpoch \|\| 0\) \+ 1;/,
      (hit) => `invalidateByokSession() { (${hit}); return; this._byokEpoch = (this._byokEpoch || 0) + 1;`),

    // 18: Redirect following (Edge & Python) & untrusted API base
    esm('M-A2-18a', CF, 'PRV-CFG-21', /Edge upstream fetch must pass redirect:manual/,
      /redirect: 'manual',\n(\s*headers: reqHeaders,)/,
      (hit, m, tail) => `redirect: ((${hit}), 'follow'),\n${tail}`),
    py('M-A2-18b', 'PRV-CFG-21', 'local_py_redirect_307', /local_py must NEVER follow 307 redirect|local_py 307 must fail closed/,
      String.raw`opener = urllib\.request\.build_opener\(_NoRedirectHandler\(\)\)\n\s+return opener\.open\(req, timeout=timeout\)`,
      `__HIT__\n    opener = urllib.request.build_opener()\n    return opener.open(req, timeout=timeout)`),
    esm('M-A2-18c', RP, 'PRV-CFG-21', /Untrusted API base must be blocked before fetch/,
      /if \(!allowed\.has\(parsed\.origin\)\) \{\n\s*throw Object\.assign\(new Error\('Đích máy chủ AI chưa nằm trong danh sách origin được tin cậy\.'\), \{ code: 'E_UNTRUSTED_DESTINATION', category: 'validation', retryableSafe: false \}\);\n\s*\}/,
      (hit) => `if (!allowed.has(parsed.origin)) { (${hit}); return parsed.toString(); }`),

    // 19: Strict trusted HTTPS origin allowlist (other.invalid & wrong port blocked)
    esm('M-A2-19a', RP, 'PRV-CFG-23', /untrusted origin https:\/\/other\.invalid must/,
      /if \(!allowed\.has\(parsed\.origin\)\) \{\n\s*throw Object\.assign\(new Error\('Đích máy chủ AI chưa nằm trong danh sách origin được tin cậy\.'\), \{ code: 'E_UNTRUSTED_DESTINATION', category: 'validation', retryableSafe: false \}\);\n\s*\}/,
      (hit) => `if (!allowed.has(parsed.origin) && parsed.protocol === 'https:') { (${hit}); return parsed.toString(); }`),

    // 20: BYOK permanent revocation on replacement & same-ID re-login wipe
    esm('M-A2-20a', CP, 'PRV-CFG-23', /old ref must return null permanently after clear\+replace/,
      /if \(\(this\._byokEpoch \|\| 0\) !== epoch \|\| \(this\._byokProviderVersions\?\.\[provider\] \|\| 0\) !== provVer\) \{/,
      (hit) => `if ((this._byokProviderVersions?.[provider] || 0) !== provVer) { (${hit}); } if ((this._byokEpoch || 0) !== epoch) {`),
    esm('M-A2-20b', CC, 'PRV-CFG-23', /re-login same ID must not restore wiped BYOK|old ref must return null/,
      /if \(!sameSessionRefresh\) \{\n\s*this\._wipeSessionByok\(\);\n\s*\}/,
      (hit) => `if (!sameSessionRefresh) { (${hit}); }`),

    // 21: Post-await identity race during _ensureFresh
    esm('M-A2-21a', RP, 'PRV-CFG-23', /account switch during await must/,
      /!nowSignedIn\n\s*\|\| nowAccountId !== expectedAccountId\n\s*\|\| nowSessionVer !== expectedSessionVer\n\s*\|\| !cloudClient\?\.session\?\.accessToken/,
      (hit) => `!nowSignedIn || !cloudClient?.session?.accessToken || ((nowAccountId !== expectedAccountId) ? ((${hit}), false) : false)`),

    // 22: Backend HTTP 200 JSON & SSE chunk-split secret redaction (5 independent mutants)
    py('M-A2-22a', 'PRV-CFG-24', 'local_py_json200', /Secret sentinel leaked in local_py 200 JSON/,
      String.raw`resp_data = _redact_json_value\(json\.loads\(raw_resp_text\), all_secrets\)`,
      `__HIT__\n                        resp_data = json.loads(raw_resp_text)`),
    py('M-A2-22b', 'PRV-CFG-24', 'local_py_sse200', /Secret sentinel leaked in local_py 200 SSE/,
      String.raw`for safe_chunk in _iter_redacted_sse_chunks\(resp, all_secrets\):`,
      `__HIT__\n                                for safe_chunk in iter(lambda: resp.readline(16384), b""):`),
    esm('M-A2-22c', CF, 'PRV-CFG-24', /Secret sentinel leaked in edge_cf 200 JSON/,
      /const safeText = redactJsonText\(rawText, allSecrets\);/,
      (hit) => `const safeText = ((${hit}), rawText);`),
    esm('M-A2-22d', CF, 'PRV-CFG-24', /Secret sentinel leaked in edge_cf 200 SSE/,
      /const safeBody = createSecretRedactingStream\(upstream\.body, allSecrets\);/,
      (hit) => `const safeBody = ((${hit}), upstream.body);`),
    esm('M-A2-22e', SR, 'PRV-CFG-24', /Secret sentinel leaked in edge_cf 200 SSE/,
      /const holdLen = computeRawTailHoldLength\(combined, secretList\);/,
      (hit) => `const holdLen = ((${hit}), 0);`),

    // 23: Lost response stop, terminal error precedence, 429 quota & custom env rebind (7 independent mutants)
    py('M-A2-23a', 'PRV-CFG-25', 'local_py_lost', /local_py lost response must stop at 1 call/,
      String.raw`_safe_log\(f"\[AI Proxy\] \{key_label\} uncertain failure: \{safe_err\}"\)\n\s+break`,
      `_safe_log(f"[AI Proxy] {key_label} uncertain failure: {safe_err}")\n                    __HIT__\n                    if auth_mode == "byok":\n                        break`),
    py('M-A2-23b', 'PRV-CFG-25', 'local_py_503_401', /local_py 503->401 terminal 401 must win/,
      String.raw`last_outcome = classified`,
      `if last_outcome is None:\n                        last_outcome = classified\n                    else:\n                        __HIT__`),
    py('M-A2-23c', 'PRV-CFG-25', 'local_py_429_quota', /local_py 429 quota must not rotate|retryableSafe=false/,
      String.raw`if is_quota:\n\s+return \{"status": status, "out_status": 429, "code": "E_PROVIDER_QUOTA", "category": "provider_quota", "can_rotate": False, "retryable_safe": False\}`,
      `if is_quota:\n            __HIT__\n            return {"status": status, "out_status": 429, "code": "E_PROVIDER_TRANSIENT", "category": "upstream_transient", "can_rotate": True, "retryable_safe": True}`),
    py('M-A2-23d', 'PRV-CFG-25', 'local_py_custom_env_rebind', /local_py mismatched CUSTOM_API_BOUND_ENDPOINT must reject 503/,
      String.raw`env_custom_bound = _validate_custom_endpoint_url\(os\.environ\.get\("CUSTOM_API_BOUND_ENDPOINT", ""\)\)`,
      `__HIT__\n        env_custom_bound = env_custom_ep`),
    esm('M-A2-23e', CF, 'PRV-CFG-25', /edge_cf lost response must stop at 1 upstream call/,
      /lastOutcome = \{\n\s*status: 502,\n\s*outStatus: 502,\n\s*code: 'E_UPSTREAM_UNCERTAIN',\n\s*category: 'upstream_uncertain',\n\s*canRotateKey: false,\n\s*retryableSafe: false,\n\s*\};\n\s*break;/,
      (hit) => `lastOutcome = { status: 502, outStatus: 502, code: 'E_UPSTREAM_UNCERTAIN', category: 'upstream_uncertain', canRotateKey: false, retryableSafe: false }; (${hit}); if (authMode === 'byok') break;`),
    esm('M-A2-23f', CF, 'PRV-CFG-25', /edge_cf 503->401 terminal 401 must win/,
      /lastOutcome = classified;/,
      (hit) => `if (!lastOutcome) lastOutcome = classified; else (${hit});`),
    esm('M-A2-23g', RP, 'PRV-CFG-25', /edge_cf 429 quota must not rotate|retryableSafe=false/,
      /if \(isQuota\) \{\n\s*return \{ status, outStatus: 429, code: 'E_PROVIDER_QUOTA', category: 'provider_quota', canRotateKey: false, retryableSafe: false \};\n\s*\}/,
      (hit) => `if (isQuota) { (${hit}); return { status, outStatus: 429, code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', canRotateKey: true, retryableSafe: true }; }`),

    // 24: Client fail-closed metadata, shared turn state across failover/repair/tool & byte-before-text SSE (3 independent mutants)
    esm('M-A2-24a', RP, 'PRV-CFG-25', /Contradictory 401\+retryableSafe=true must fail closed|Contradictory metadata must not failover/,
      /if \(httpStatus === 401 \|\| httpStatus === 403\) category = 'auth';\n\s*else if \(httpStatus === 400 && category === 'upstream_transient'\) category = 'validation';\n\s*const refunded = errObj\?\.refunded;\n\s*const consistentStatus = httpStatus === 429 \|\| httpStatus === 502 \|\| httpStatus === 503;/,
      (hit) => `const refunded = errObj?.refunded; const consistentStatus = (httpStatus === 401 ? ((${hit}), true) : (httpStatus === 429 || httpStatus === 502 || httpStatus === 503));`),
    esm('M-A2-24b', CP, 'PRV-CFG-25', /Expected exactly 3 attempts|Repair must stay on locked secondary gemini/,
      /activePlan\.failoverUsed = true;\n\s*activePlan\.allowAutoFailover = false;\n\s*activePlan\.provider = alt;\n\s*activePlan\.model = altModel;\n\s*activePlan\.authMode = 'managed';\n\s*activePlan\.credentialRef = null;/,
      (hit) => `const detached = { ...activePlan, provider: alt, model: altModel, authMode: 'managed', credentialRef: null, allowAutoFailover: false, streamStarted: false, toolDispatched: false }; (${hit}); return await this._callProxyAPI(alt, userPrompt, images, streamHooks, { turnPlan: detached });`),
    esm('M-A2-24c', CP, 'PRV-CFG-25', /Byte-before-text SSE must block local-3d fallback|Empty\/broken SSE after first byte/,
      /if \(chunk && chunk\.byteLength > 0\) turnPlan\.streamStarted = true;/,
      (hit) => `if (chunk && chunk.byteLength > 0) { (${hit}); }`),

    // 25: Zero-microtask fetch barrier, stale refreshSession discard & same-user fresh login BYOK wipe (PRV-CFG-26)
    esm('M-A2-25a', RP, 'PRV-CFG-26', /must NEVER call fetch with stale JWT or revoked BYOK/,
      /const fetchPromise = fetch\(postUrl, \{/,
      (hit) => `(${hit}); await Promise.resolve(); const fetchPromise = fetch(postUrl, {`),
    esm('M-A2-25b', CC, 'PRV-CFG-26', /stale refresh after logout must not re-sign in user/,
      /if \(\n\s*this\._sessionVersion !== expectedVersion\n\s*\|\| !this\._session\n\s*\|\| String\(this\._session\.user\?\.id \|\| ''\) !== expectedUserId\n\s*\|\| \(expectedRefreshToken && this\._session\.refreshToken !== expectedRefreshToken\)\n\s*\)/,
      (hit) => `if (((${hit}), false))`),
    esm('M-A2-25c', CC, 'PRV-CFG-26', /fresh same-user login must wipe old BYOK/,
      /const sameSessionRefresh = Boolean\(isTokenRefresh && prev && prevId && nextId && prevId === nextId\);/,
      (hit) => `const sameSessionRefresh = Boolean(prev && prevId && nextId && prevId === nextId ? ((${hit}), true) : false);`),

    // 26: Mandatory independent CUSTOM_API_BOUND_ENDPOINT (Local Python & Edge CF)
    py('M-A2-26a', 'PRV-CFG-27', 'local_py_custom_unbound', /local_py unbound custom must be unavailable|local_py unbound custom must return 503/,
      String.raw`env_custom_bound = _validate_custom_endpoint_url\(os\.environ\.get\("CUSTOM_API_BOUND_ENDPOINT", ""\)\)`,
      `__HIT__\n        env_custom_bound = _validate_custom_endpoint_url(os.environ.get("CUSTOM_API_BOUND_ENDPOINT", "")) or env_custom_ep`),
    esm('M-A2-26b', PC, 'PRV-CFG-27', /edge_cf unbound custom must return 503/,
      /const boundEndpoint = validateCustomEndpointUrl\(env\.CUSTOM_API_BOUND_ENDPOINT\);/,
      (hit) => `const boundEndpoint = validateCustomEndpointUrl(env.CUSTOM_API_BOUND_ENDPOINT) || ((${hit}), endpoint);`),

    // 27: Raw-first split-12 SSE redaction, JSON key redaction & key length guard (5 independent mutants)
    py('M-A2-27a', 'PRV-CFG-27', 'local_py_json_keys_and_keylen', /local_py nested JSON key/,
      String.raw`return \{_redact_secrets\(str\(k\), secrets\): _redact_json_value\(v, secrets\) for k, v in value\.items\(\)\}`,
      `__HIT__\n        return {k: _redact_json_value(v, secrets) for k, v in value.items()}`),
    esm('M-A2-27b', SR, 'PRV-CFG-27', /edge_cf nested JSON key/,
      /const safeKey = redactSecrets\(k, secrets\);/,
      (hit) => `const safeKey = ((${hit}), k);`),
    py('M-A2-27c', 'PRV-CFG-27', 'local_py_sse_split12', /local_py SSE split-12 sk/,
      String.raw`hold = _compute_stream_tail_hold\(combined, secret_list\)\n\s+emit_end = max\(0, len\(combined\) - hold\)\n\s+if emit_end > 0:\n\s+raw_line_open = True\n\s+prefix = combined\[:emit_end\]\n\s+safe_prefix = _redact_secrets\(prefix, secret_list\)\n\s*yield safe_prefix\.encode\("utf-8"\)\n\s+carry = combined\[emit_end:\]`,
      `__HIT__\n        redacted = _redact_secrets(combined, secret_list)\n        hold = _compute_stream_tail_hold(redacted, secret_list)\n        emit_end = max(0, len(redacted) - hold)\n        if emit_end > 0:\n            raw_line_open = True\n            yield redacted[:emit_end].encode("utf-8")\n        carry = redacted[emit_end:]`),
    esm('M-A2-27d', SR, 'PRV-CFG-27', /edge_cf SSE split-12 sk/,
      /const holdLen = computeRawTailHoldLength\(combined, secretList\);\n\s*const emitEnd = Math\.max\(0, combined\.length - holdLen\);\n\s*if \(emitEnd > 0\) \{\n\s*rawLineOpen = true;\n\s*const prefix = combined\.slice\(0, emitEnd\);\n\s*const safePrefix = redactSecrets\(prefix, secretList\);\n\s*controller\.enqueue\(encoder\.encode\(safePrefix\)\);\n\s*\}\n\s*carry = combined\.slice\(emitEnd\);/,
      (hit) => `(${hit}); const red = redactSecrets(combined, secretList); const holdLen = computeRawTailHoldLength(red, secretList); const emitEnd = Math.max(0, red.length - holdLen); if (emitEnd > 0) { rawLineOpen = true; controller.enqueue(encoder.encode(red.slice(0, emitEnd))); } carry = red.slice(emitEnd);`),
    esm('M-A2-27e', PC, 'PRV-CFG-27', /edge_cf short BYOK key must reject 400/,
      /if \(byokKey && \(byokKey\.length < MIN_API_KEY_LEN \|\| byokKey\.length > MAX_API_KEY_LEN\)\) \{/,
      (hit) => `if (byokKey && (byokKey.length < MIN_API_KEY_LEN || byokKey.length > MAX_API_KEY_LEN)) { (${hit}); } if (false) {`),

    // 28: Strict structured-only retry/rotation (502 Bad Gateway, bare 503)
    py('M-A2-28a', 'PRV-CFG-28', 'local_py_502_gateway', /local_py_502_gateway must stop at 1 call/,
      String.raw`if status >= 500:\n\s+return \{"status": status, "out_status": 502, "code": "E_UPSTREAM_UNCERTAIN", "category": "upstream_uncertain", "can_rotate": False, "retryable_safe": False\}`,
      `if status >= 500:\n        __HIT__\n        return {"status": status, "out_status": 502, "code": "E_PROVIDER_TRANSIENT", "category": "upstream_transient", "can_rotate": True, "retryable_safe": True}`),
    esm('M-A2-28b', RP, 'PRV-CFG-28', /edge_cf 502_gateway must stop at 1 call/,
      /if \(status >= 500\) \{\n\s*return \{ status, outStatus: 502, code: 'E_UPSTREAM_UNCERTAIN', category: 'upstream_uncertain', canRotateKey: false, retryableSafe: false \};\n\s*\}/,
      (hit) => `if (status >= 500) { (${hit}); return { status, outStatus: 502, code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', canRotateKey: true, retryableSafe: true }; }`),
    esm('M-A2-28c', RP, 'PRV-CFG-28', /edge_cf 503_bare must stop at 1 call/,
      /if \(isStructured503\) \{\n\s*return \{ status, outStatus: 502, code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', canRotateKey: true, retryableSafe: true \};\n\s*\}/,
      (hit) => `if (isStructured503 || ((${hit}), true)) { return { status, outStatus: 502, code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', canRotateKey: true, retryableSafe: true }; }`),

    // 29: URL query override must not switch saved provider/model or activate another provider's BYOK
    esm('M-A2-29a', CP, 'PRV-CFG-29', /URL query must not override saved Gemini provider/,
      /\/\/ URL query parameters must never override saved provider\/model or authorize BYOK\/billing routes\./,
      (hit) => `if (typeof window !== 'undefined' && window.location) { const qp = new URLSearchParams(window.location.search || '').get('aiProvider'); if (qp && ['gemini','openai'].includes(qp)) { (${hit}); this.settings.provider = qp; } }`),

    // 30: SSE JSON-decoded Unicode/escape secret redaction (Edge CF + Local Python)
    esm('M-A2-30a', SR, 'PRV-CFG-30', /edge_cf escaped SSE decoded|edge_cf escaped SSE raw/,
      /const parsed = JSON\.parse\(payload\);\n\s*const state = \{ changed: false \};\n\s*const redacted = redactJsonValueTracked\(parsed, secretList, state\);/,
      (hit) => `(${hit}); return redactSecrets(line, secretList); const parsed = JSON.parse(payload); const state = { changed: false }; const redacted = redactJsonValueTracked(parsed, secretList, state);`),
    py('M-A2-30b', 'PRV-CFG-30', 'local_py_sse_escaped', /local_py escaped SSE decoded|local_py escaped SSE raw/,
      String.raw`parsed = json\.loads\(payload\)\n\s+state = \{"changed": False\}\n\s+redacted = _redact_json_value_tracked\(parsed, secret_list, state\)`,
      `__HIT__\n            return _redact_secrets(line, secret_list)`),

    esm('M-A2-30c', SR, 'PRV-CFG-30', /edge_cf escaped SSE oversized data lines must fail closed/,
      /if \(combined\.length > MAX_SSE_JSON_LINE_CHARS\) \{/,
      (hit) => `if (combined.length > MAX_SSE_JSON_LINE_CHARS) { (${hit}); controller.enqueue(encoder.encode(combined)); carry = ""; return; } if (false) {`),
    py('M-A2-30d', 'PRV-CFG-30', 'local_py_sse_escaped', /local_py escaped SSE oversized data lines must fail closed/,
      String.raw`if len\(combined\) > _MAX_SSE_JSON_LINE_CHARS:`,
      `if len(combined) > _MAX_SSE_JSON_LINE_CHARS:\n                __HIT__\n                yield combined.encode("utf-8")\n                carry = ""\n                continue\n            if False:`),

    // 31: Conflicting error metadata rejection (Local Python 503 conflict, Edge CF 503 conflict, Client 502 code conflict)
    py('M-A2-31a', 'PRV-CFG-31', 'local_py_conflict_503', /local_py 503_quota_unavailable must stop at 1 call/,
      String.raw`if status == 503:\n\s+if is_quota:\n\s+return \{"status": status, "out_status": 502, "code": "E_PROVIDER_QUOTA", "category": "provider_quota", "can_rotate": False, "retryable_safe": False\}`,
      `if status == 503:\n        if is_quota:\n            __HIT__\n            is_quota = False\n            err_code = ""`),
    esm('M-A2-31b', RP, 'PRV-CFG-31', /unit 503_quota_unavailable: canRotateKey must be false|edge_cf 503_quota_unavailable must stop at 1 call/,
      /if \(status === 503\) \{\n\s*if \(isQuota\) \{\n\s*return \{ status, outStatus: 502, code: 'E_PROVIDER_QUOTA', category: 'provider_quota', canRotateKey: false, retryableSafe: false \};\n\s*\}/,
      (hit) => `if (status === 503) { if (isQuota) { (${hit}); return { status, outStatus: 502, code: 'E_PROVIDER_TRANSIENT', category: 'upstream_transient', canRotateKey: true, retryableSafe: true }; }`),
    esm('M-A2-31c', RP, 'PRV-CFG-31', /unit 502 E_PROVIDER_AUTH\+upstream_transient must set retryableSafe=false|conflicting 502 E_PROVIDER_AUTH must NOT failover/,
      /const consistentCode = code === 'E_PROVIDER_TRANSIENT';/,
      (hit) => `const consistentCode = ((${hit}), true);`),
  ];
}
