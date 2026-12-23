/**
 * Track 4.3.1C Adversarial Mutation Table:
 * 15 groups / 58 independent single-behavior mutations across:
 * - Anthropic Adapter, Cross-Event Redactor, SSE Parser, Anthropic SSE State Machine,
 *   Bridge Stream Transport, Agent Tool Bridge, Request Policy, Provider Config, Copilot (43 ESM)
 * - In-memory isolated Python server.py (14 Python)
 * - Real Runner mode omission (1 Runner)
 */

const AA = 'js/ai/anthropic-adapter.js';
const SR = 'js/ai/secret-stream-redactor.js';
const SP = 'js/ai/sse-stream-parser.js';
const AE = 'js/ai/sse-anthropic-events.js';
const BT = 'js/ai/bridge-stream-transport.js';
const BR = 'js/ai/agent-tool-bridge.js';
const RP = 'js/ai/ai-request-policy.js';
const PC = 'js/ai/provider-config.js';
const CP = 'js/ai/ai-copilot.js';
const PY = 'server.py';

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, kind: 'esm', targetFile, targetProbe, expectedStatus: 'FAIL', reason, anchor, replace });
}

function py(id, targetProbe, expectedVariant, reason, anchor, replacement) {
  return Object.freeze({ id, kind: 'py', targetFile: PY, targetProbe, expectedVariant, expectedStatus: 'FAIL', reason, anchor, replacement });
}

export const EXPECTED_TRACK431C_MUTATION_GROUPS = 15;
export const EXPECTED_TRACK431C_MUTATION_COUNT = 58;

export const C_MUTATABLE_SUFFIXES = Object.freeze([
  '/js/ai/anthropic-adapter.js',
  '/js/ai/secret-stream-redactor.js',
  '/js/ai/sse-stream-parser.js',
  '/js/ai/sse-anthropic-events.js',
  '/js/ai/bridge-stream-transport.js',
  '/js/ai/agent-tool-bridge.js',
  '/js/ai/ai-request-policy.js',
  '/js/ai/provider-config.js',
  '/js/ai/ai-copilot.js',
  '/cloudflare/cloud-bff.js',
  '/cloudflare/worker.js',
]);

export function buildTrack431cMutations() {
  return [
    // 01: Anthropic native headers & auth (no Authorization: Bearer, requires x-api-key + anthropic-version)
    esm('M-C-01a', AA, 'ANT-01', /edge_cf must send x-api-key|must NEVER send Authorization Bearer/,
      /'x-api-key': String\(apiKey \|\| ''\),/,
      (hit) => `'Authorization': ((${hit}), 'Bearer ' + String(apiKey || '')),`),
    esm('M-C-01b', AA, 'ANT-01', /edge_cf must send anthropic-version: 2023-06-01/,
      /'anthropic-version': ANTHROPIC_API_VERSION,/,
      (hit) => `'x-wrong-version': ((${hit}), ANTHROPIC_API_VERSION),`),
    py('M-C-01c', 'ANT-01', 'local_py_anthropic_happy', /local_py must send x-api-key|must NEVER send Authorization Bearer/,
      String.raw`if provider == "anthropic":\n\s+req_headers = \{\n\s+"Content-Type": "application/json",\n\s+"x-api-key": key,`,
      `if provider == "anthropic":\n                    __HIT__\n                    req_headers = {\n                        "Content-Type": "application/json",\n                        "Authorization": f"Bearer {key}",`),
    py('M-C-01d', 'ANT-01', 'local_py_anthropic_happy', /local_py must send anthropic-version: 2023-06-01/,
      String.raw`if provider == "anthropic":\n\s+req_headers = \{\n\s+"Content-Type": "application/json",\n\s+"x-api-key": key,\n\s+"anthropic-version": ANTHROPIC_API_VERSION,`,
      `if provider == "anthropic":\n                    __HIT__\n                    req_headers = {\n                        "Content-Type": "application/json",\n                        "x-api-key": key,\n                        "x-wrong-version": ANTHROPIC_API_VERSION,`),

    // 02: System lifting & base64-only vision (reject remote URLs before charge/fetch)
    esm('M-C-02a', AA, 'ANT-01', /edge_cf must lift system prompts to top-level system/,
      /if \(systemParts\.length > 0\) \{\n\s*payload\.system = systemParts\.join\('\\n\\n'\);\n\s*\}/,
      (hit) => `if (systemParts.length > 0) { (${hit}); }`),
    py('M-C-02b', 'ANT-01', 'local_py_anthropic_happy', /local_py must lift system prompts to top-level system/,
      String.raw`if system_parts:\n\s+payload\["system"\] = "\\n\\n"\.join\(system_parts\)`,
      `if system_parts:\n        __HIT__\n        pass`),
    esm('M-C-02c', AA, 'ANT-02', /edge_cf remote image URL must reject 400 before fetch/,
      /if \(!imgBlock\) \{\n\s*return \{ error: 'Anthropic chỉ chấp nhận ảnh base64 data URI \(png\/jpeg\/gif\/webp\); từ chối URL từ xa\.' \};\n\s*\}/,
      (hit) => `if (!imgBlock) { (${hit}); blocks.push({ type: 'image', source: { type: 'url', url } }); continue; }`),
    py('M-C-02d', 'ANT-02', 'local_py_anthropic_vision', /local_py remote image URL must reject 400 before fetch/,
      String.raw`if not m:\n\s+raise AgentRequestError\('E_INVALID_ARG', 'Anthropic only accepts base64 data URI images \(png/jpeg/gif/webp\); remote URLs are rejected\.', 400\)`,
      `if not m:\n                        __HIT__\n                        blocks.append({"type": "image", "source": {"type": "url", "url": str(raw_url or "")}})\n                        continue`),

    // 03: P0 Cross-event secret redaction (Edge CF + Local Python)
    esm('M-C-03a', SR, 'ANT-05', /reconstructed text leaked secret|raw SSE leaked secret|tail/,
      /const chRes = channelRedactor\.applyToParsedEvent\(parsed, redacted, state\);/,
      (hit) => `const chRes = ((${hit}), { preFlush: '', overflowed: false });`),
    py('M-C-03b', 'ANT-05', 'local_py_cross_event_redaction', /reconstructed text leaked secret|raw SSE leaked secret|tail/,
      String.raw`pre_flush, ov = channel_redactor\.apply_to_parsed\(parsed, redacted, state\)`,
      `__HIT__\n                pre_flush, ov = "", False`),
    esm('M-C-03c', SR, 'ANT-05', /reconstructed text leaked secret|raw SSE leaked secret|tail/,
      /const holdLen = computeChannelTailHoldLength\(exactReplaced, secretList\);/,
      (hit) => `const holdLen = ((${hit}), 0);`),
    py('M-C-03d', 'ANT-05', 'local_py_cross_event_redaction', /reconstructed text leaked secret|raw SSE leaked secret|tail/,
      String.raw`hold = _compute_channel_tail_hold\(exact, self\.secret_list\)`,
      `__HIT__\n        hold = 0`),

    // 04: Strict protocol lock (no cross-protocol completion)
    esm('M-C-04a', SP, 'ANT-04', /OpenAI \[DONE\] rejected under protocol=anthropic/,
      /if \(activeProtocol === 'anthropic'\) \{\n\s*throw makeStreamError\('OpenAI \[DONE\] marker is forbidden in Anthropic SSE stream\.', 'E_SSE_PROTOCOL_MISMATCH'\);\n\s*\}/,
      (hit) => `if (activeProtocol === 'anthropic') { (${hit}); }`),
    esm('M-C-04b', SP, 'ANT-04', /Anthropic payload rejected under protocol=openai/,
      /if \(looksAnthropic\) \{\n\s*throw makeStreamError\('Anthropic SSE event received in OpenAI stream\.', 'E_SSE_PROTOCOL_MISMATCH'\);\n\s*\}/,
      (hit) => `if (looksAnthropic) { (${hit}); return; }`),

    // 05: Anthropic SSE completion, block state machine, truncation & thinking isolation
    esm('M-C-05a', AE, 'ANT-04', /error after end_turn before message_stop must throw/,
      /seenFinishReason = mapped;\n\s*if \(mapped !== 'stop'\) invalidFinishReason = mapped;/,
      (hit) => `seenFinishReason = mapped; if (mapped === 'stop') { (${hit}); return { sawDone: true }; } else invalidFinishReason = mapped;`),
    esm('M-C-05b', AE, 'ANT-04', /Anthropic EOF missing message_stop must stay completed=false/,
      /const hasCleanDone = sawMessageStop && sawMessageStart && seenFinishReason === 'stop' && !hasBadFinish && openBlocks\.size === 0;/,
      (hit) => `const hasCleanDone = ((sawMessageStop || (!hadPendingData && seenFinishReason === 'stop' && ((${hit}), true))) && sawMessageStart && seenFinishReason === 'stop' && !hasBadFinish && openBlocks.size === 0);`),
    esm('M-C-05c', AE, 'ANT-04', /message_stop alone without stop_reason must not complete/,
      /const hasCleanDone = sawMessageStop && sawMessageStart && seenFinishReason === 'stop' && !hasBadFinish && openBlocks\.size === 0;/,
      (hit) => `const hasCleanDone = (sawMessageStop && sawMessageStart && (seenFinishReason === 'stop' || (seenFinishReason === null && ((${hit}), true))) && !hasBadFinish && openBlocks.size === 0);`),
    esm('M-C-05d', AE, 'ANT-04', /stop_reason=max_tokens must beat message_stop|max_tokens must reject/,
      /\(rawStop === 'max_tokens' \? 'length'/,
      (hit) => `(rawStop === 'max_tokens' ? ((${hit}), 'stop')`),
    esm('M-C-05e', AE, 'ANT-04', /unclosed content block at message_delta must reject/,
      /if \(!sawMessageStart \|\| sawMessageStop \|\| openBlocks\.size > 0\) \{/,
      (hit) => `if (openBlocks.size > 0) (${hit}); if (!sawMessageStart || sawMessageStop) {`),
    esm('M-C-05f', AE, 'ANT-01', /thinking_delta must never leak to UI text/,
      /if \(dType === 'thinking_delta' \|\| dType === 'signature_delta'\) \{/,
      (hit) => `if (dType === 'thinking_delta' || dType === 'signature_delta') { if (dType === 'thinking_delta' && delta.thinking) { (${hit}); emitText(delta.thinking); }`),

    // 06: JSON truncation & native tool_use/tool_calls fail-closed gates
    esm('M-C-06a', AA, 'ANT-03', /edge_cf native Anthropic tool_use JSON must fail closed 502/,
      /if \(hasToolUse\) \{\n\s*return \{\n\s*ok: false,\n\s*status: 502,\n\s*code: 'E_UNSUPPORTED_TOOL_PROTOCOL',/,
      (hit) => `if (hasToolUse) { (${hit}); } if (false) { return { ok: false, status: 502, code: 'E_UNSUPPORTED_TOOL_PROTOCOL',`),
    py('M-C-06b', 'ANT-03', 'local_py_native_tool_fail_closed', /local_py native Anthropic tool_use JSON must fail closed 502/,
      String.raw`if has_tool_use:\n\s+return False, 502, \{"success": False, "error": \{"code": "E_UNSUPPORTED_TOOL_PROTOCOL", "message": "Native Anthropic tool_use is not supported\.", "category": "upstream_stream_error", "retryableSafe": False\}\}`,
      `if has_tool_use:\n        __HIT__\n        pass`),
    esm('M-C-06c', BT, 'ANT-03', /non-stream JSON finish_reason=length must fail closed/,
      /if \(finishReason != null && finishReason !== 'stop'\) \{/,
      (hit) => `if (finishReason != null && finishReason !== 'stop') { (${hit}); } if (false) {`),
    esm('M-C-06d', AE, 'ANT-03', /Anthropic tool_use block must fail closed/,
      /if \(bType === 'tool_use' \|\| bType === 'server_tool_use'\) \{/,
      (hit) => `if (bType === 'tool_use' || bType === 'server_tool_use') { (${hit}); } if (false) {`),
    esm('M-C-06e', SP, 'ANT-03', /OpenAI delta\.tool_calls must fail closed/,
      /if \(Array\.isArray\(delta\.tool_calls\) && delta\.tool_calls\.length > 0\) \{/,
      (hit) => `if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) { (${hit}); } if (false) {`),

    // 07: Provider-scoped 529/429 classification & managed key availability
    esm('M-C-07a', RP, 'ANT-06', /bare 529 must NOT rotate|edge_cf expected/,
      /if \(hasErrObj && errType === 'overloaded_error' && !errCode && !errStatus\) \{/,
      (hit) => `if ((hasErrObj && errType === 'overloaded_error' && !errCode && !errStatus) || ((${hit}), true)) {`),
    py('M-C-07b', 'ANT-06', 'local_py_anthropic_errors', /local_py bare 529 must|local_py expected/,
      String.raw`if has_err_obj and err_type == "overloaded_error" and not err_code and not err_status:`,
      `if True:\n            __HIT__`),
    esm('M-C-07c', PC, 'ANT-01', /anthropic\.serverKeysAvailable must be false without ANTHROPIC_API_KEY/,
      /serverKeysAvailable: anthropicKeys\.length > 0,/,
      (hit) => `serverKeysAvailable: anthropicKeys.length > 0 || ((${hit}), true),`),

    // 08: Bridged SSE parity (stream=true, onTextDelta, body timer, byte-1 streamStarted, completion gate)
    esm('M-C-08a', BT, 'ANT-07', /Bridged must send stream=true/,
      /if \(wantStream\) reqBody\.stream = true;/,
      (hit) => `if (wantStream) (${hit});`),
    esm('M-C-08b', BT, 'ANT-07', /zero duplicate delta required|first delta must arrive BEFORE stream closes/,
      /streamHooks\?\.onTextDelta\?\.\(delta\);/,
      (hit) => `(${hit});`),
    esm('M-C-08c', BT, 'ANT-10', /stalled body timeout did not fire after headers|stalled body after headers must time out/,
      /const respCtype = String\(resp\.headers\?\.get\?\.\('content-type'\) \|\| ''\)\.toLowerCase\(\);/,
      (hit) => `if (timer) { (${hit}); clearTimeout(timer); } const respCtype = String(resp.headers?.get?.('content-type') || '').toLowerCase();`),
    esm('M-C-08d', BT, 'ANT-11', /byte-1 keepalive must set plan\.streamStarted=true/,
      /if \(chunk && chunk\.byteLength > 0\) plan\.streamStarted = true;/,
      (hit) => `if (chunk && chunk.byteLength > 0) (${hit});`),
    esm('M-C-08e', BT, 'ANT-11', /truncated Bridged SSE must fail closed|must execute 0 tools/,
      /if \(streamed\?\.completed !== true\) \{/,
      (hit) => `if (streamed?.completed !== true) { (${hit}); } if (false) {`),

    // 09: Multi-tool pre-validation, abort between tools, E_MAX_STEPS fail-closed
    esm('M-C-09a', BR, 'ANT-09', /invalid batch with forbidden tool must fail closed|pre-validation failure must execute 0 tools/,
      /if \(strictBatchValidation && calls\.length > 1\) \{/,
      (hit) => `if (strictBatchValidation && calls.length > 1) { (${hit}); } if (false) {`),
    esm('M-C-09b', BR, 'ANT-10', /abort between tools must skip remaining tools/,
      /for \(const call of calls\) \{\n\s*assertNotAborted\(\);\n(\s*const captureCurrent = [^\n]+\n)\s*const rawResult = await executor\.execute\(call, \{ signal \}\);\n\s*const safeResult = stripImageDataFromObservation\(rawResult\);\n\s*if \(signal\?\.aborted\) \{\n\s*if \(isCommittedResult\(safeResult\)\) \{\n\s*toolCalls\.push\(call\);\n\s*observations\.push\(safeResult\);\n\s*\}\n\s*assertNotAborted\(\);\n\s*\}/,
      (hit, full) => full.replace('assertNotAborted();', '(' + hit + ');')
        .replace('executor.execute(call, { signal })', 'executor.execute(call)')
        .replace('if (signal?.aborted)', 'if (false)')),
    esm('M-C-09c', BR, 'ANT-09', /^Tool loop must report E_MAX_STEPS before parsing or executing the last call/,
      /if \(loop\.error === 'E_MAX_STEPS'\) \{/,
      (hit) => `if (loop.error === 'E_MAX_STEPS') { (${hit}); } if (false) {`),

    // 10: Anthropic BYOK UI allowlist
    esm('M-C-10a', CP, 'ANT-12', /Anthropic BYOK must be stored in session scope/,
      /_setByokKey\(provider, value\) \{\n\s*const p = String\(provider \|\| ''\)\.trim\(\)\.toLowerCase\(\);\n\s*if \(p !== 'gemini' && p !== 'openai' && p !== 'anthropic'\) return;/,
      (hit) => `_setByokKey(provider, value) { const p = String(provider || '').trim().toLowerCase(); if (p === 'anthropic') { (${hit}); return; } if (p !== 'gemini' && p !== 'openai') return;`),

    // 11: Real Runner mode omission
    Object.freeze({
      id: 'M-C-11a', kind: 'runner', targetFile: 'tests/track4/probes_track431c_anthropic.mjs',
      targetProbe: 'ANT-01', expectedStatus: 'FAIL', reason: /executedModes mismatch/,
    }),

    // 12: P0 Cross-block, content_block_start, multiline data: & split-JSON redaction (Edge + Local Py)
    esm('M-C-12a', SR, 'ANT-13', /edge_cf\/blocks.*leaked BYOK/,
      /const key = field === 'text' \? 'ant:text' : `ant:\$\{field\}:\$\{idx\}`;/,
      (hit) => `const key = field === 'text' ? ((${hit}), \`ant:text:\${idx}\`) : \`ant:\${field}:\${idx}\`;`),
    py('M-C-12b', 'ANT-13', 'local_py_cross_block_multi_json', /local_py\/blocks.*leaked BYOK/,
      String.raw`key = "ant:text" if field == "text" else f"ant:\{field\}:\{idx\}"`,
      `__HIT__\n                key = f"ant:{field}:{idx}"`),
    esm('M-C-12c', SR, 'ANT-13', /edge_cf\/start.*leaked BYOK/,
      /if \(typeof parsed\.content_block\.text === 'string' && parsed\.content_block\.text\.length > 0 && redacted\.content_block\) \{/,
      (hit) => `if (typeof parsed.content_block.text === 'string' && parsed.content_block.text.length > 0 && redacted.content_block) { (${hit}); } if (false) {`),
    py('M-C-12d', 'ANT-13', 'local_py_cross_block_multi_json', /local_py\/start.*leaked BYOK/,
      String.raw`if isinstance\(blk\.get\("text"\), str\) and blk\["text"\] and isinstance\(rblk, dict\):`,
      `if isinstance(blk.get("text"), str) and blk["text"] and isinstance(rblk, dict):\n                    __HIT__\n                if False:`),
    esm('M-C-12e', SR, 'ANT-13', /edge_cf\/multi.*leaked BYOK/,
      /pendingDataLines\.push\(\{ prefix: m\[1\], payload: m\[2\], eol \}\);/,
      (hit) => `pendingDataLines.push({ prefix: m[1], payload: m[2], eol }); if (pendingDataLines.length === 1 && !m[2].includes('}')) { (${hit}); flushPendingData(controller, false, ''); }`),
    py('M-C-12f', 'ANT-13', 'local_py_cross_block_multi_json', /local_py\/multi.*leaked BYOK/,
      String.raw`pending_data_lines\.append\(\(m\.group\(1\), m\.group\(2\), eol\)\)`,
      `pending_data_lines.append((m.group(1), m.group(2), eol))\n                        if len(pending_data_lines) == 1 and "}" not in m.group(2):\n                            __HIT__\n                            for _c in flush_pending_data(False, ""):\n                                yield _c`),
    esm('M-C-12g', SR, 'ANT-13', /js\/redactJsonValue splitJSON leaked BYOK/,
      /redactContentTextBlocks\(v, normalizeSecretList\(secrets\), state\);/,
      (hit) => `(${hit});`),
    py('M-C-12h', 'ANT-13', 'local_py_cross_block_multi_json', /local_py\/splitJSON leaked BYOK/,
      String.raw`_redact_content_text_blocks\(v, _normalize_secret_list\(secrets\), state\)`,
      `__HIT__`),

    // 13: P0 Strict Anthropic JSON/SSE protocol completion (end_turn / stop_sequence only)
    esm('M-C-13a', AE, 'ANT-14', /Anthropic SSE stop_reason="stop" must stay completed=false/,
      /rawStop\.trim\(\) !== 'stop' \? rawStop\.trim\(\) : 'invalid_stop_reason'/,
      (hit) => `rawStop.trim() === 'stop' ? ((${hit}), 'stop') : rawStop.trim()`),
    esm('M-C-13b', AA, 'ANT-14', /edge_cf invalid Anthropic JSON #0|edge_cf invalid Anthropic JSON #1/,
      /if \(rawObj\.type !== 'message'\) \{\n\s*return \{ ok: false, status: 502, code: 'E_UPSTREAM_INVALID', message: 'Phản hồi Anthropic thiếu envelope type="message" hợp lệ\.' \};\n\s*\}/,
      (hit) => `if (rawObj.type !== 'message') { (${hit}); }`),
    py('M-C-13c', 'ANT-14', 'local_py_anthropic_strict_completion', /local_py invalid Anthropic JSON #0|local_py invalid Anthropic JSON #1/,
      String.raw`if raw_obj\.get\("type"\) != "message":\n\s+return False, 502, \{"success": False, "error": \{"code": "E_UPSTREAM_INVALID", "message": "Anthropic response missing valid type='message' envelope\.", "category": "upstream_stream_error", "retryableSafe": False\}\}`,
      `if raw_obj.get("type") != "message":\n        __HIT__\n        pass`),
    esm('M-C-13d', AA, 'ANT-14', /edge_cf invalid Anthropic JSON #3/,
      /\(rawStop\.trim\(\) === 'stop' \? 'invalid_stop_reason' : rawStop\.trim\(\)\)/,
      (hit) => `(rawStop === 'stop' ? ((${hit}), 'stop') : rawStop.trim())`),
    esm('M-C-13f', AA, 'ANT-14', /edge_cf invalid Anthropic JSON #4/,
      /rawStop\.trim\(\) === 'stop'/,
      (hit) => `((${hit}), rawStop === 'stop')`),
    py('M-C-13e', 'ANT-14', 'local_py_anthropic_strict_completion', /local_py invalid Anthropic JSON #3/,
      String.raw`finish_reason = "invalid_stop_reason" if stripped == "stop" else stripped`,
      `__HIT__\n        finish_reason = stripped`),

    // 14: P1 Shared static batch validation (duplicate ID, max 6 args, UTF-8 byte size)
    esm('M-C-14a', BR, 'ANT-15', /ANT-15\/duplicate_id/,
      /if \(seenIds\.has\(normId\)\) \{\n\s*return \{ code: 'E_DUPLICATE_TOOL_ID', message: `Trùng lặp tool call id "\$\{normId\}" trong batch\.` \};\n\s*\}/,
      (hit) => `if (seenIds.has(normId)) { (${hit}); }`),
    esm('M-C-14b', BR, 'ANT-15', /ANT-15\/bad_arity/,
      /if \(callArgs\.length > maxArgs\) \{\n\s*return \{ code: 'E_INVALID_ARG', message: `Quá nhiều tham số \(tối đa \$\{maxArgs\}\)\.` \};\n\s*\}/,
      (hit) => `if (callArgs.length > maxArgs) { (${hit}); }`),
    esm('M-C-14c', BR, 'ANT-15', /UTF-8 byte size|ANT-15\/utf8_bytes/,
      /if \(utf8ByteLength\(serialized\) > maxArgBytes\) \{/,
      (hit) => `if (((${hit}), serialized.length) > maxArgBytes) {`),

    // 15: P1 Bare & interleaved tool JSON UI delta suppression
    esm('M-C-15a', BR, 'ANT-16', /ANT-16\/bare: raw tool JSON leaked into UI deltas/,
      /onTextDelta: \(delta\) => \{ uiFilter\.push\(delta\); \},/,
      (hit) => `onTextDelta: (delta) => { (${hit}); emitStepText(delta); },`),
    esm('M-C-15b', BR, 'ANT-16', /ANT-16\/nameOnly: raw tool JSON leaked/,
      /typeof parsed\.name === 'string' && !parsed\.final/,
      (hit) => `typeof parsed.name === 'string' && !parsed.final && ((${hit}), 'args' in parsed || 'arguments' in parsed)`),
    esm('M-C-15c', BR, 'ANT-16', /ANT-16\/large: raw tool JSON leaked/,
      /oversized = true;/,
      (hit) => `oversized = true; (${hit}); emitText(buf);`),
  ];
}
