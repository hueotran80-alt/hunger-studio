/**
 * Bounded, UTF-8-safe secret redaction for JSON payloads (both keys & values)
 * and streaming SSE responses (including JSON Unicode/escape-decoded `data:` lines
 * AND logical cross-event delta channel redaction).
 * Computes raw tail holds BEFORE regex redaction on raw streaming segments and
 * parses valid SSE `data:` JSON lines so escaped or cross-event split secrets never
 * survive client reconstruction.
 * Consumed directly by cloudflare/cloud-bff.js and js/ai/provider-config.js.
 */

export const MIN_API_KEY_LEN = 6;
export const MAX_API_KEY_LEN = 2048;
export const MAX_CARRY_CHARS = 4096;
const MAX_SSE_JSON_LINE_CHARS = 65536;
const MAX_REDACTOR_CHANNELS = 64;

const GENERIC_SECRET_RE = /\b(?:sk-[A-Za-z0-9._-]{8,}|AIza[0-9A-Za-z_-]{12,})\b/g;
const BEARER_SECRET_RE = /Bearer\s+[A-Za-z0-9._-]{8,}/gi;
const RAW_TAIL_PATTERN_RE = /(?:Bearer\s+[A-Za-z0-9._-]*|sk-[A-Za-z0-9._-]*|AIza[0-9A-Za-z_-]*|Bear(?:er)?|sk|AIz?|\\u[0-9a-fA-F]{0,3}|\\)$/i;
const CHANNEL_TAIL_PATTERN_RE = /(?:^|[^A-Za-z0-9_-])(Bearer\s+[A-Za-z0-9._-]*|sk-[A-Za-z0-9._-]*|AIza[0-9A-Za-z_-]*|Bear(?:er)?|sk|AIz?)$/i;
const SSE_DATA_LINE_RE = /^(data:[ \t]*)(.*)$/s;
const MALFORMED_REDACTED_ENVELOPE = '{"error":{"code":"E_UPSTREAM_REDACTED","message":"[REDACTED]"}}';

export function normalizeSecretList(secrets = []) {
  const out = [];
  const seen = new Set();
  for (const s of secrets || []) {
    const clean = String(s || '').trim();
    if (clean.length >= MIN_API_KEY_LEN && clean.length <= MAX_CARRY_CHARS && !seen.has(clean)) { seen.add(clean); out.push(clean); }
  }
  return out;
}

export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const clean of normalizeSecretList(secrets)) out = out.split(clean).join('[REDACTED]');
  return out.replace(BEARER_SECRET_RE, 'Bearer [REDACTED]').replace(GENERIC_SECRET_RE, '[REDACTED]');
}

function replaceExactKnownSecrets(text, secretList) {
  let out = String(text ?? '');
  if (!secretList.length) return out;
  for (const clean of [...secretList].sort((a, b) => b.length - a.length)) {
    if (out.includes(clean)) out = out.split(clean).join('[REDACTED]');
  }
  return out;
}

function redactContentTextBlocks(blocks, secretList, state) {
  let carry = '';
  let lastTextBlk = null;
  for (const blk of blocks) {
    if (!blk || typeof blk !== 'object' || blk.type !== 'text' || typeof blk.text !== 'string') continue;
    lastTextBlk = blk;
    const combined = carry + blk.text;
    const exact = replaceExactKnownSecrets(combined, secretList);
    const hold = computeChannelTailHoldLength(exact, secretList);
    const emitEnd = Math.max(0, exact.length - hold);
    const emit = emitEnd > 0 ? redactSecrets(exact.slice(0, emitEnd), secretList) : '';
    carry = exact.slice(emitEnd);
    if (emit !== blk.text) { blk.text = emit; state.changed = true; }
  }
  if (carry && lastTextBlk) {
    const safe = redactSecrets(carry, secretList);
    lastTextBlk.text += safe;
    if (safe !== carry) state.changed = true;
  }
}
function redactJsonValueTracked(value, secrets, state) {
  if (typeof value === 'string') {
    const safe = redactSecrets(value, secrets);
    if (safe !== value) state.changed = true;
    return safe;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValueTracked(item, secrets, state));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (let [k, v] of Object.entries(value)) {
      // Match known keys before generic per-string masking can erase their prefix.
      if (k === 'content' && Array.isArray(v) && v.length > 1) {
        v = v.map(b => b?.type === 'text' ? { ...b } : b);
        redactContentTextBlocks(v, normalizeSecretList(secrets), state);
      }
      const safeKey = redactSecrets(k, secrets);
      if (safeKey !== k) state.changed = true;
      out[safeKey] = redactJsonValueTracked(v, secrets, state);
    }
    return out;
  }
  return value;
}

export function redactJsonValue(value, secrets = []) {
  const state = { changed: false };
  return redactJsonValueTracked(value, secrets, state);
}

export function redactJsonText(rawText, secrets = []) {
  const text = String(rawText ?? '');
  try {
    const parsed = JSON.parse(text);
    const state = { changed: false };
    const redacted = redactJsonValueTracked(parsed, secrets, state);
    if (state.changed) return JSON.stringify(redacted);
    return redactSecrets(text, secrets);
  } catch (_) {
    const decoded = decodeJsonEscapesForScan(text);
    if (redactSecrets(decoded, secrets) !== decoded) {
      return MALFORMED_REDACTED_ENVELOPE;
    }
    return redactSecrets(text, secrets);
  }
}

/**
 * Decodes JSON `\uXXXX` and `\/` escapes strictly for detecting disguised secrets
 * in malformed/overflow SSE payloads (never mutates valid JSON or benign literals).
 */
function decodeJsonEscapesForScan(raw) {
  return String(raw ?? '').replace(/\\(?:u([0-9a-fA-F]{4})|\/)/g, (m, hex) => (
    hex ? String.fromCharCode(parseInt(hex, 16)) : '/'
  ));
}

function computeChannelTailHoldLength(rawText, secretList) {
  let hold = 0;
  for (const secret of secretList) {
    for (let len = Math.min(rawText.length, secret.length - 1); len > hold; len -= 1) {
      if (rawText.endsWith(secret.slice(0, len))) { hold = len; break; }
    }
  }
  const m = rawText.match(CHANNEL_TAIL_PATTERN_RE);
  return m && m[1].length > hold ? m[1].length : hold;
}

function createCrossEventChannelRedactor(secretList) {
  const channels = new Map();
  let maxAntIdx = -1;
  let openAntTextIdx = null;

  const processDelta = (key, meta, rawDelta) => {
    if (!channels.has(key)) {
      if (channels.size >= MAX_REDACTOR_CHANNELS) return { overflow: true, emit: '' };
      channels.set(key, { ...meta, carry: '' });
    }
    const st = channels.get(key);
    const combinedDelta = st.carry + rawDelta;
    if (combinedDelta.length > MAX_SSE_JSON_LINE_CHARS) {
      st.carry = '';
      return { overflow: true, emit: '' };
    }
    const exactReplaced = replaceExactKnownSecrets(combinedDelta, secretList);
    const holdLen = computeChannelTailHoldLength(exactReplaced, secretList);
    if (holdLen >= MAX_CARRY_CHARS) {
      st.carry = '';
      return { overflow: true, emit: '' };
    }
    const emitEnd = Math.max(0, exactReplaced.length - holdLen);
    const emit = emitEnd > 0 ? redactSecrets(exactReplaced.slice(0, emitEnd), secretList) : '';
    st.carry = exactReplaced.slice(emitEnd);
    return { overflow: false, emit, changed: emit !== rawDelta };
  };

  const formatFlushedEvent = (st, text) => {
    if (!text) return '';
    if (st.proto === 'anthropic_text') {
      if (openAntTextIdx !== null) return `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: openAntTextIdx, delta: { type: 'text_delta', text } })}\n\n`;
      const idx = ++maxAntIdx;
      return `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'text', text } })}\n\nevent: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`;
    }
    if (st.proto === 'anthropic') {
      const deltaObj = st.field === 'text' ? { type: 'text_delta', text }
        : (st.field === 'thinking' ? { type: 'thinking_delta', thinking: text } : { type: 'input_json_delta', partial_json: text });
      return `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: st.index, delta: deltaObj })}\n\n`;
    }
    if (st.proto === 'openai_tool') return `data: ${JSON.stringify({ choices: [{ index: st.index, delta: { tool_calls: [{ index: st.toolIndex, function: { arguments: text } }] } }] })}\n\n`;
    return `data: ${JSON.stringify({ choices: [{ index: st.index, delta: { [st.field]: text } }] })}\n\n`;
  };

  const flushMatching = (predicate) => {
    let out = '';
    for (const [k, st] of channels.entries()) {
      if (!st.carry) continue;
      if (predicate && !predicate(st)) continue;
      const safe = redactSecrets(st.carry, secretList);
      st.carry = '';
      out += formatFlushedEvent(st, safe);
    }
    return out;
  };

  const applyToParsedEvent = (parsed, redacted, state) => {
    let preFlush = '';
    let overflowed = false;
    if (!parsed || typeof parsed !== 'object') return { preFlush, overflowed };

    // Anthropic logical channels: stream-wide text carry across content_block_start, text_delta & consecutive blocks
    if (parsed.type === 'content_block_start' && parsed.content_block && typeof parsed.content_block === 'object') {
      const idx = Number.isInteger(parsed.index) ? parsed.index : 0;
      if (idx > maxAntIdx) maxAntIdx = idx;
      if (parsed.content_block.type === 'text') {
        openAntTextIdx = idx;
        if (typeof parsed.content_block.text === 'string' && parsed.content_block.text.length > 0 && redacted.content_block) {
          const res = processDelta('ant:text', { proto: 'anthropic_text' }, parsed.content_block.text);
          if (res.overflow) return { preFlush, overflowed: true };
          redacted.content_block.text = res.emit;
          if (res.changed) state.changed = true;
        }
      }
      return { preFlush, overflowed };
    }
    if (parsed.type === 'content_block_delta' && parsed.delta && typeof parsed.delta === 'object') {
      const idx = Number.isInteger(parsed.index) ? parsed.index : 0;
      if (idx > maxAntIdx) maxAntIdx = idx;
      const dt = parsed.delta.type;
      const field = dt === 'text_delta' ? 'text' : (dt === 'thinking_delta' ? 'thinking' : (dt === 'input_json_delta' ? 'partial_json' : null));
      if (field && typeof parsed.delta[field] === 'string') {
        const key = field === 'text' ? 'ant:text' : `ant:${field}:${idx}`;
        const meta = field === 'text' ? { proto: 'anthropic_text' } : { proto: 'anthropic', index: idx, field };
        const res = processDelta(key, meta, parsed.delta[field]);
        if (res.overflow) return { preFlush, overflowed: true };
        redacted.delta[field] = res.emit;
        if (res.changed) state.changed = true;
      }
      return { preFlush, overflowed };
    }
    if (parsed.type === 'content_block_stop') {
      const idx = Number.isInteger(parsed.index) ? parsed.index : 0;
      if (idx > maxAntIdx) maxAntIdx = idx;
      if (openAntTextIdx === idx) openAntTextIdx = null;
      preFlush += flushMatching((st) => st.proto === 'anthropic' && st.index === idx);
      return { preFlush, overflowed };
    }
    if (parsed.type === 'message_delta' || parsed.type === 'message_stop' || parsed.type === 'error' || parsed.error) {
      preFlush += flushMatching(null);
      return { preFlush, overflowed };
    }

    // OpenAI logical channels & finish_reason boundary
    if (Array.isArray(parsed.choices)) {
      for (let i = 0; i < parsed.choices.length; i += 1) {
        const ch = parsed.choices[i];
        const rch = redacted.choices?.[i];
        const idx = Number.isInteger(ch?.index) ? ch.index : i;
        if (ch?.delta && typeof ch.delta === 'object' && rch?.delta) {
          for (const field of ['content', 'reasoning_content', 'thinking']) {
            if (typeof ch.delta[field] === 'string') {
              const res = processDelta(`oai:${field}:${idx}`, { proto: 'openai', index: idx, field }, ch.delta[field]);
              if (res.overflow) return { preFlush, overflowed: true };
              rch.delta[field] = res.emit;
              if (res.changed) state.changed = true;
            }
          }
          if (Array.isArray(ch.delta.tool_calls) && Array.isArray(rch.delta.tool_calls)) {
            for (let j = 0; j < ch.delta.tool_calls.length; j += 1) {
              const tc = ch.delta.tool_calls[j];
              const rtc = rch.delta.tool_calls[j];
              const tIdx = Number.isInteger(tc?.index) ? tc.index : j;
              if (typeof tc?.function?.arguments === 'string' && rtc?.function) {
                const res = processDelta(`oai:tool:${idx}:${tIdx}`, { proto: 'openai_tool', index: idx, toolIndex: tIdx }, tc.function.arguments);
                if (res.overflow) return { preFlush, overflowed: true };
                rtc.function.arguments = res.emit;
                if (res.changed) state.changed = true;
              }
            }
          }
        }
        if (ch?.finish_reason != null) {
          preFlush += flushMatching((st) => (st.proto === 'openai' || st.proto === 'openai_tool') && st.index === idx);
        }
      }
    }
    return { preFlush, overflowed };
  };

  return { applyToParsedEvent, flushAll: () => flushMatching(null) };
}

function redactSseDataLine(line, secretList, channelRedactor = null, outMeta = null) {
  const match = SSE_DATA_LINE_RE.exec(line);
  if (!match) return redactSecrets(line, secretList);
  const prefix = match[1];
  const payload = match[2];
  const trimmed = payload.trim();
  if (!trimmed) return line;
  if (trimmed === '[DONE]') {
    if (outMeta && channelRedactor) outMeta.preFlush = channelRedactor.flushAll();
    return line;
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(payload);
      const state = { changed: false };
      const redacted = redactJsonValueTracked(parsed, secretList, state);
      if (channelRedactor) {
        const chRes = channelRedactor.applyToParsedEvent(parsed, redacted, state);
        if (chRes.overflowed) {
          if (outMeta) outMeta.overflowed = true;
          return '';
        }
        if (outMeta && chRes.preFlush) outMeta.preFlush = chRes.preFlush;
      }
      if (state.changed) {
        return prefix + JSON.stringify(redacted);
      }
      return redactSecrets(line, secretList);
    } catch (_) {
      const decoded = decodeJsonEscapesForScan(payload);
      if (redactSecrets(decoded, secretList) !== decoded) {
        return prefix + MALFORMED_REDACTED_ENVELOPE;
      }
      return redactSecrets(line, secretList);
    }
  }
  const decoded = decodeJsonEscapesForScan(payload);
  if (redactSecrets(decoded, secretList) !== decoded) {
    return prefix + MALFORMED_REDACTED_ENVELOPE;
  }
  return redactSecrets(line, secretList);
}

function computeRawTailHoldLength(rawText, secretList) {
  let hold = 0;
  for (const secret of secretList) {
    for (let len = Math.min(rawText.length, secret.length); len > hold; len -= 1) {
      if (rawText.endsWith(secret.slice(0, len))) { hold = len; break; }
    }
  }
  const m = rawText.match(RAW_TAIL_PATTERN_RE);
  if (m && m[0].length > hold) hold = m[0].length;
  return Math.min(hold, MAX_CARRY_CHARS);
}

// Never forward a partial JSON string: its decoded value can span multiple chunks.
const OVERSIZED_DATA = 'data: {"error":{"code":"E_SSE_LINE_TOO_LONG","message":"SSE data line too long"}}';

function findNextEol(str) {
  for (let i = 0; i < str.length; i += 1) {
    const cc = str.charCodeAt(i);
    if (cc === 0x0A) return { idx: i, eol: '\n', advance: 1 };
    if (cc === 0x0D) return str.charCodeAt(i + 1) === 0x0A ? { idx: i, eol: '\r\n', advance: 2 } : { idx: i, eol: '\n', advance: 1 };
  }
  return null;
}

/**
 * Wraps a ReadableStream<Uint8Array> with incremental UTF-8 decoding, bounded
 * SSE `data:` JSON-decoded + cross-event channel secret redaction, CR/LF/CRLF
 * line awareness, and raw-first sliding-window redaction without full-stream buffering.
 */
export function createSecretRedactingStream(upstreamBody, secrets = []) {
  const secretList = normalizeSecretList(secrets);
  const channelRedactor = createCrossEventChannelRedactor(secretList);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const encoder = new TextEncoder();
  let carry = '';
  let pendingEventLine = '';
  let pendingDataLines = [];
  let pendingDataChars = 0;
  let discardingData = false;
  let skipLf = false;
  let rawLineOpen = false;
  let pendingDone = false;
  // Do not accidentally dispatch an unfinished [DONE] when isolating the error.
  const overflow = () => {
    const lead = pendingDone ? 'event: error\n\n' : '\r\n';
    pendingDone = false;
    pendingEventLine = '';
    pendingDataLines = [];
    pendingDataChars = 0;
    return encoder.encode(`${lead}${OVERSIZED_DATA}\n\n`);
  };
  const emitMultilineSafe = (controller, safe, prefix, eol) => {
    if (!safe.includes('\n') || !safe.startsWith(prefix)) {
      controller.enqueue(encoder.encode(safe + eol));
      return;
    }
    const parts = safe.slice(prefix.length).split('\n');
    controller.enqueue(encoder.encode(parts.map((p) => `${prefix}${p}${eol}`).join('')));
  };
  const flushPendingData = (controller, dispatch, blankEol) => {
    if (pendingDataLines.length === 0) {
      if (dispatch && pendingEventLine) { controller.enqueue(encoder.encode(pendingEventLine)); pendingEventLine = ''; }
      if (dispatch && blankEol) { if (!rawLineOpen) pendingDone = false; controller.enqueue(encoder.encode(blankEol)); }
      return;
    }
    const first = pendingDataLines[0];
    const lastEol = pendingDataLines[pendingDataLines.length - 1].eol;
    const joined = first.prefix + pendingDataLines.map((d) => d.payload).join('\n');
    pendingDataLines = [];
    pendingDataChars = 0;
    const meta = { preFlush: '', overflowed: false };
    const safe = redactSseDataLine(joined, secretList, channelRedactor, meta);
    if (meta.overflowed) { controller.enqueue(overflow()); return; }
    if (meta.preFlush) controller.enqueue(encoder.encode(meta.preFlush));
    if (pendingEventLine) { controller.enqueue(encoder.encode(pendingEventLine)); pendingEventLine = ''; }
    if (!dispatch && safe.startsWith('data:') && (safe.includes('[DONE]') || safe.includes('"message_stop"'))) pendingDone = true;
    emitMultilineSafe(controller, safe, first.prefix, lastEol);
    if (dispatch && blankEol) { pendingDone = false; controller.enqueue(encoder.encode(blankEol)); }
  };

  const transformer = new TransformStream({
    transform(chunk, controller) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      const decoded = decoder.decode(bytes, { stream: true });
      if (!decoded) return;
      let combined = carry + (skipLf && decoded.startsWith('\n') ? decoded.slice(1) : decoded);
      skipLf = combined.endsWith('\r');
      if (!combined) return;

      let eolMatch = findNextEol(combined);
      while (eolMatch !== null) {
        const line = combined.slice(0, eolMatch.idx);
        const eol = eolMatch.eol;
        combined = combined.slice(eolMatch.idx + eolMatch.advance);
        if (!discardingData) {
          if (line.startsWith('data:') && line.length > MAX_SSE_JSON_LINE_CHARS) {
            controller.enqueue(overflow());
          } else if (line.startsWith('data:')) {
            if (pendingDataChars + line.length > MAX_SSE_JSON_LINE_CHARS) {
              controller.enqueue(overflow());
            } else {
              const m = SSE_DATA_LINE_RE.exec(line);
              if (pendingDataLines.length === 0 && m[2].trim() === '[DONE]') {
                const pre = channelRedactor.flushAll();
                if (pre) controller.enqueue(encoder.encode(pre));
                if (pendingEventLine) { controller.enqueue(encoder.encode(pendingEventLine)); pendingEventLine = ''; }
                pendingDone = true;
                controller.enqueue(encoder.encode(line + eol));
              } else {
                pendingDataLines.push({ prefix: m[1], payload: m[2], eol });
                pendingDataChars += line.length;
                if (m[2].includes('"message_stop"')) pendingDone = true;
              }
            }
          } else if (line === '') {
            flushPendingData(controller, true, eol);
          } else if (line.startsWith('event:')) {
            if (pendingDataLines.length > 0) flushPendingData(controller, false, '');
            if (pendingEventLine) controller.enqueue(encoder.encode(pendingEventLine));
            pendingEventLine = redactSecrets(line, secretList) + eol;
          } else {
            controller.enqueue(encoder.encode(redactSecrets(line, secretList) + eol));
          }
        }
        rawLineOpen = false;
        discardingData = false;
        eolMatch = findNextEol(combined);
      }

      if (!combined) { carry = ''; return; }
      if (discardingData) return;
      if (combined.startsWith('data:') || 'data:'.startsWith(combined) || combined.startsWith('event:') || 'event:'.startsWith(combined)) {
        if (combined.length > MAX_SSE_JSON_LINE_CHARS) {
          controller.enqueue(overflow());
          discardingData = true;
          carry = '';
        } else {
          carry = combined;
        }
        return;
      }
      if (pendingEventLine) { controller.enqueue(encoder.encode(pendingEventLine)); pendingEventLine = ''; }
      const holdLen = computeRawTailHoldLength(combined, secretList);
      const emitEnd = Math.max(0, combined.length - holdLen);
      if (emitEnd > 0) {
        rawLineOpen = true;
        const prefix = combined.slice(0, emitEnd);
        const safePrefix = redactSecrets(prefix, secretList);
        controller.enqueue(encoder.encode(safePrefix));
      }
      carry = combined.slice(emitEnd);
    },
    flush(controller) {
      const tail = carry + decoder.decode();
      carry = '';
      if (!discardingData && tail && tail.startsWith('data:')) {
        if (tail.length > MAX_SSE_JSON_LINE_CHARS || pendingDataChars + tail.length > MAX_SSE_JSON_LINE_CHARS) {
          controller.enqueue(overflow());
          discardingData = true;
        } else {
          const m = SSE_DATA_LINE_RE.exec(tail);
          pendingDataLines.push({ prefix: m[1], payload: m[2], eol: '' });
          pendingDataChars += tail.length;
        }
      }
      if (pendingDataLines.length > 0) flushPendingData(controller, false, '');
      const remainingChannels = channelRedactor.flushAll();
      if (remainingChannels) controller.enqueue(encoder.encode(remainingChannels));
      if (pendingEventLine) { controller.enqueue(encoder.encode(pendingEventLine)); pendingEventLine = ''; }
      if (!discardingData && tail && !tail.startsWith('data:')) {
        controller.enqueue(encoder.encode(redactSecrets(tail, secretList)));
      }
    },
  });

  return upstreamBody.pipeThrough(transformer);
}
