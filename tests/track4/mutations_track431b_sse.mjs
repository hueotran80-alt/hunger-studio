/**
 * Track 4.3.1B Adversarial Mutation Table:
 * 9 groups / 32 independent single-behavior mutations across:
 * - ESM Frame Decoder / SSE Stream Parser / Copilot / Edge Redactor (27)
 * - In-memory isolated Python server.py (4)
 * - Real Runner mode omission (1)
 */

const FD = 'js/ai/sse-frame-decoder.js';
const SP = 'js/ai/sse-stream-parser.js';
const CP = 'js/ai/ai-copilot.js';
const SR = 'js/ai/secret-stream-redactor.js';
const PY = 'server.py';

function esm(id, targetFile, targetProbe, reason, anchor, replace) {
  return Object.freeze({ id, kind: 'esm', targetFile, targetProbe, expectedStatus: 'FAIL', reason, anchor, replace });
}

function py(id, targetProbe, expectedVariant, reason, anchor, replacement) {
  return Object.freeze({ id, kind: 'py', targetFile: PY, targetProbe, expectedVariant, expectedStatus: 'FAIL', reason, anchor, replacement });
}

export const EXPECTED_TRACK431B_MUTATION_GROUPS = 9;
export const EXPECTED_TRACK431B_MUTATION_COUNT = 32;

export const B_MUTATABLE_SUFFIXES = Object.freeze([
  '/js/ai/sse-frame-decoder.js',
  '/js/ai/sse-stream-parser.js',
  '/js/ai/ai-copilot.js',
  '/js/ai/secret-stream-redactor.js',
  '/cloudflare/cloud-bff.js',
  '/cloudflare/worker.js',
]);

export function buildTrack431bMutations() {
  return [
    // 01: CR-only EOL split, leading string BOM strip, empty data: newline preservation, Python CR-only split
    esm('M-B-01a', FD, 'SSE-B-01', /CR-only split across chunks must parse cleanly/,
      /if \(cc === 0x0A \|\| cc === 0x0D\) \{/,
      (hit) => `if (cc === 0x0D) (${hit}); if (cc === 0x0A) {`),
    esm('M-B-01b', FD, 'SSE-B-01', /strip leading string BOM once/,
      /if \(input\.charCodeAt\(0\) === 0xFEFF\) \{\n\s*input = input\.slice\(1\);/,
      (hit) => `if (input.charCodeAt(0) === 0xFEFF) { (${hit});`),
    esm('M-B-01c', FD, 'SSE-B-01', /empty data: must preserve exact \\n\\n before JSON\.parse/,
      /dataLines\.push\(value\);/,
      (hit) => `if (value === '') { (${hit}); } else { dataLines.push(value); }`),
    py('M-B-01d', 'SSE-B-01', 'local_py_sse_framing', /local_py: CR-only \+ CRLF \+ multiline/,
      String.raw`if ch == "\\r":\n\s+if i \+ 1 < length and text\[i \+ 1\] == "\\n":\n\s+return i, "\\r\\n", 2\n\s+return i, "\\n", 1`,
      `if ch == "\\r":\n            if i + 1 < length and text[i + 1] == "\\n":\n                return i, "\\r\\n", 2\n            __HIT__`),
    esm('M-B-01e', SR, 'SSE-B-01', /edge_cf: CR-only .*Unicode must survive redactor/,
      /const match = SSE_DATA_LINE_RE\.exec\(line\);/,
      (hit) => `if (line.includes('\\u2028')) { (${hit}); return redactSecrets(line, secretList); } const match = SSE_DATA_LINE_RE.exec(line);`),

    // 02: Byte-accurate line/event/stream/output caps & backend oversized event isolation
    esm('M-B-02a', FD, 'SSE-B-02', /UTF-8 byte line cap must trigger on 800-byte line/,
      /if \(eolIdx === -1\) \{\n\s*const segment = input\.slice\(pos\);\n\s*lineBytes \+= utf8ByteLength\(segment\);/,
      (hit) => `if (eolIdx === -1) { const segment = input.slice(pos); lineBytes += ((${hit}), segment.length);`),
    esm('M-B-02b', FD, 'SSE-B-02', /multiline event cap must trigger/,
      /if \(eventBytes > maxEventBytes\) \{/,
      (hit) => `if (eventBytes > maxEventBytes) { (${hit}); } if (false) {`),
    esm('M-B-02c', FD, 'SSE-B-02', /stream byte cap must trigger/,
      /if \(totalStreamBytes > maxStreamBytes\) \{/,
      (hit) => `if (totalStreamBytes > maxStreamBytes) { (${hit}); } if (false) {`),
    esm('M-B-02d', SP, 'SSE-B-02', /output byte cap must measure UTF-8 bytes/,
      /rawOutputBytes \+= utf8ByteLength\(delta\.content\);/,
      (hit) => `rawOutputBytes += ((${hit}), delta.content.length);`),
    esm('M-B-02e', SR, 'SSE-B-02', /edge_cf: oversized error event must be isolated/,
      /if \(line\.startsWith\('data:'\) && line\.length > MAX_SSE_JSON_LINE_CHARS\) \{\n\s*controller\.enqueue\(overflow\(\)\);/,
      (hit) => `if (line.startsWith('data:') && line.length > MAX_SSE_JSON_LINE_CHARS) { (${hit}); controller.enqueue(encoder.encode(OVERSIZED_DATA + '\\n'));`),
    py('M-B-02f', 'SSE-B-02', 'local_py_oversized_isolation', /local_py: oversized error event must be isolated/,
      String.raw`if line\.startswith\("data:"\) and len\(line\) > _MAX_SSE_JSON_LINE_CHARS:\n                    yield overflow\(\)`,
      `if line.startswith("data:") and len(line) > _MAX_SSE_JSON_LINE_CHARS:\n                    __HIT__\n                    yield (_OVERSIZED_DATA + "\\n").encode("utf-8")`),
    esm('M-B-02g', SR, 'SSE-B-02', /edge_cf: oversize must never dispatch pending DONE/,
      /const lead = pendingDone \?/,
      (hit) => `const lead = (pendingDone && ((${hit}), false)) ?`),
    py('M-B-02h', 'SSE-B-02', 'local_py_oversized_isolation', /local_py: oversize must never dispatch pending DONE/,
      String.raw`if pending_done else "\\r\\n"`,
      `if False else "\\r\\n"\n        if pending_done:\n            __HIT__`),

    py('M-B-02i', 'SSE-B-02', 'local_py_interrupted', /local_py: disconnect after stop cannot be clean EOF/,
      String.raw`yield b'event: error[^\n]+E_SSE_INTERRUPTED[^\n]+'`, '__HIT__'),
    esm('M-B-02j', 'cloudflare/cloud-bff.js', 'SSE-B-02', /edge_cf: missing SSE body must fail closed/,
      /if \(wantStream && ctype\.includes\('text\/event-stream'\)\) \{/,
      (hit) => `if (wantStream && ctype.includes('text/event-stream') && (upstream.body || ((${hit}), false))) {`),

    // 03: Strict malformed JSON rejection
    esm('M-B-03a', SP, 'SSE-B-03', /malformed JSON between valid deltas must throw E_SSE_MALFORMED_JSON/,
      /throw makeStreamError\('AI stream returned malformed JSON event\.', 'E_SSE_MALFORMED_JSON'\);/,
      (hit) => `{ (${hit}); return; }`),

    // 04: event:error priority before [DONE] & payload.error priority even with choices/rawText
    esm('M-B-04a', SP, 'SSE-B-04', /event:error with data:\[DONE\] must reject/,
      /if \(evt\.event === 'error'\) \{\n\s*throw extractEventError\(evt\.data\);\n\s*\}/,
      (hit) => `if (evt.event === 'error') { (${hit}); }`),
    esm('M-B-04b', SP, 'SSE-B-04', /payload\.error must win even when choices is present/,
      /if \(parsed\.error\) \{/,
      (hit) => `if (parsed.error && (parsed.choices || rawText)) { (${hit}); } else if (parsed.error) {`),

    // 05: Completion rules (stop must not short-circuit, bad finish beats [DONE], EOF discards pending [DONE])
    esm('M-B-05a', SP, 'SSE-B-05', /stop must not terminate reading before subsequent error/,
      /if \(seenFinishReason === null\) \{\n\s*seenFinishReason = fr;\n\s*if \(fr !== 'stop'\) invalidFinishReason = fr;/,
      (hit) => `if (seenFinishReason === null) { seenFinishReason = fr; if (fr === 'stop') { (${hit}); sawDone = true; } else invalidFinishReason = fr;`),
    esm('M-B-05b', SP, 'SSE-B-05', /finish_reason length must beat \[DONE\]/,
      /const hasCleanDone = sawDone && !hasBadFinish;/,
      (hit) => `const hasCleanDone = sawDone ? (hasBadFinish ? ((${hit}), true) : true) : false;`),
    esm('M-B-05c', FD, 'SSE-B-05', /undispatched \[DONE\] without blank line at EOF must stay completed=false/,
      /const hadPendingData = lineBuffer\.length > 0 \|\| dataLines\.length > 0 \|\| eventType\.length > 0;/,
      (hit) => `if (dataLines.length > 0) { (${hit}); dispatchBufferedEvent(); } const hadPendingData = lineBuffer.length > 0 || dataLines.length > 0 || eventType.length > 0;`),

    // 06: Same-chunk abort & adversarial reader abort race
    esm('M-B-06a', SP, 'SSE-B-06', /must not emit token after abort in same chunk/,
      /const isEventAborted = \(\) => Boolean\(signal\?\.aborted\);/,
      (hit) => `const isEventAborted = () => (signal?.aborted ? ((${hit}), false) : false);`),
    esm('M-B-06b', SP, 'SSE-B-06', /adversarial reader must reject within 60ms of abort/,
      /const step = abortRace\.promise\n\s*\? await Promise\.race\(\[readPromise, abortRace\.promise\]\)\n\s*: await readPromise;/,
      (hit) => `if (abortRace.promise) (${hit}); const step = await readPromise;`),

    esm('M-B-06c', SP, 'SSE-B-06', /cancel before releasing reader lock/,
      /if \(!ended\) triggerCancel\(\);/,
      (hit) => `if (!ended) (${hit});`),
    esm('M-B-06d', SP, 'SSE-B-06', /cancel the active iterator exactly once/,
      /: iter\.return\?\.\(\)/,
      (hit) => `: ((${hit}), streamOrReader.return?.())`),

    // 08: Zero-byte HTTP 200 SSE must not fall back to local-3d
    esm('M-B-08a', CP, 'SSE-B-08', /raw\/zero_byte_sse: must return ok=false|must NOT trigger local-3d/,
      /'upstream_uncertain', 'upstream_stream_error', 'provider_quota'/,
      (hit) => `'upstream_uncertain', ((${hit}), '__mut_disabled__'), 'provider_quota'`),

    esm('M-B-08b', CP, 'SSE-B-08', /raw\/null_body: must return ok=false/,
      /if \(respCtype\.includes\('text\/event-stream'\)\) \{/,
      (hit) => `if (respCtype.includes('text/event-stream') && (resp.body || ((${hit}), false))) {`),

    esm('M-B-08c', CP, 'SSE-B-08', /raw\/read_error: must reject before first byte/,
      /if \(err\?\.name === 'AbortError' \|\| err\?\.category === 'upstream_stream_error'\) throw err;/,
      (hit) => `(${hit}); throw err;`),

    // 10: Copilot must reject !streamed.completed before code execution & history commit
    esm('M-B-10a', CP, 'SSE-B-10', /raw\/finish_length: must return ok=false/,
      /if \(streamed\?\.completed !== true\) \{/,
      (hit) => `if (streamed?.completed !== true) { (${hit}); } if (false) {`),

    esm('M-B-10b', SP, 'SSE-B-10', /raw\/finish_invalid_1: must return ok=false/,
      /const fr = typeof rawFinish === 'string' && rawFinish\.trim\(\) \? rawFinish : 'invalid';/,
      (hit) => `const fr = rawFinish === '   ' ? ((${hit}), '') : rawFinish || 'invalid';`),
    esm('M-B-10c', SP, 'SSE-B-10', /raw\/finish_post_stop_content: must return ok=false/,
      /if \(seenFinishReason !== null && choice\?\.delta\?\.content\) \{/,
      (hit) => `if (seenFinishReason !== null && choice?.delta?.content && ((${hit}), false)) {`),

    // 12: Runner mode omission check
    Object.freeze({
      id: 'M-B-12a', kind: 'runner', targetFile: 'tests/test_track431b_sse_integrity.mjs',
      targetProbe: 'SSE-B-01', expectedStatus: 'FAIL', reason: /executedModes mismatch/,
    }),
  ];
}
