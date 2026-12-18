/**
 * Bounded, UTF-8-safe secret redaction for JSON payloads (both keys & values)
 * and streaming SSE responses (including JSON Unicode/escape-decoded `data:` lines).
 * Computes raw tail holds BEFORE regex redaction on raw streaming segments and
 * parses valid SSE `data:` JSON lines so escaped secrets never survive client JSON.parse.
 * Consumed directly by cloudflare/cloud-bff.js and js/ai/provider-config.js.
 */

export const MIN_API_KEY_LEN = 6;
export const MAX_API_KEY_LEN = 2048;
export const MAX_CARRY_CHARS = 4096;
const MAX_SSE_JSON_LINE_CHARS = 65536;

const GENERIC_SECRET_RE = /\b(?:sk-[A-Za-z0-9._-]{8,}|AIza[0-9A-Za-z_-]{12,})\b/g;
const BEARER_SECRET_RE = /Bearer\s+[A-Za-z0-9._-]{8,}/gi;
const RAW_TAIL_PATTERN_RE = /(?:Bearer\s+[A-Za-z0-9._-]*|sk-[A-Za-z0-9._-]*|AIza[0-9A-Za-z_-]*|Bear(?:er)?|sk|AIz?|\\u[0-9a-fA-F]{0,3}|\\)$/i;
const SSE_DATA_LINE_RE = /^(data:[ \t]*)(.*)$/s;
const MALFORMED_REDACTED_ENVELOPE = '{"error":{"code":"E_UPSTREAM_REDACTED","message":"[REDACTED]"}}';

export function normalizeSecretList(secrets = []) {
  const out = [];
  const seen = new Set();
  for (const s of secrets || []) {
    const clean = String(s || '').trim();
    if (clean.length >= MIN_API_KEY_LEN && clean.length <= MAX_CARRY_CHARS && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  const list = normalizeSecretList(secrets);
  for (const clean of list) {
    out = out.split(clean).join('[REDACTED]');
  }
  out = out.replace(BEARER_SECRET_RE, 'Bearer [REDACTED]');
  out = out.replace(GENERIC_SECRET_RE, '[REDACTED]');
  return out;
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
    for (const [k, v] of Object.entries(value)) {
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

function redactSseDataLine(line, secretList) {
  const match = SSE_DATA_LINE_RE.exec(line);
  if (!match) return redactSecrets(line, secretList);
  const prefix = match[1];
  const payload = match[2];
  const trimmed = payload.trim();
  if (!trimmed || trimmed === '[DONE]') return line;
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(payload);
      const state = { changed: false };
      const redacted = redactJsonValueTracked(parsed, secretList, state);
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

/**
 * Computes the minimum suffix length of RAW `text` (BEFORE regex replacement)
 * that could still be part of a secret or an unterminated credential token.
 * Normal complete SSE frames ending in `}\n\n` return 0 so they flush before EOF.
 */
function computeRawTailHoldLength(rawText, secretList) {
  let hold = 0;
  for (const secret of secretList) {
    const maxCheck = Math.min(rawText.length, secret.length);
    for (let len = maxCheck; len > hold; len -= 1) {
      if (rawText.endsWith(secret.slice(0, len))) {
        hold = len;
        break;
      }
    }
  }
  const m = rawText.match(RAW_TAIL_PATTERN_RE);
  if (m && m[0].length > hold) {
    hold = m[0].length;
  }
  return Math.min(hold, MAX_CARRY_CHARS);
}

// Never forward a partial JSON string: its decoded value can span multiple chunks.
const OVERSIZED_DATA = 'data: {"error":{"code":"E_SSE_LINE_TOO_LONG","message":"SSE data line too long"}}';

function findNextEol(str) {
  const len = str.length;
  for (let i = 0; i < len; i += 1) {
    const cc = str.charCodeAt(i);
    if (cc === 0x0A) return { idx: i, eol: '\n', advance: 1 };
    if (cc === 0x0D) {
      if (str.charCodeAt(i + 1) === 0x0A) return { idx: i, eol: '\r\n', advance: 2 };
      return { idx: i, eol: '\n', advance: 1 };
    }
  }
  return null;
}

/**
 * Wraps a ReadableStream<Uint8Array> with incremental UTF-8 decoding, bounded
 * SSE `data:` JSON-decoded secret redaction, CR/LF/CRLF line awareness, and
 * raw-first sliding-window redaction for non-`data:` lines without buffering the whole stream.
 */
export function createSecretRedactingStream(upstreamBody, secrets = []) {
  const secretList = normalizeSecretList(secrets);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const encoder = new TextEncoder();
  let carry = '';
  let discardingData = false;
  let skipLf = false;
  let rawLineOpen = false;
  let pendingDone = false;
  // Do not accidentally dispatch an unfinished [DONE] when isolating the error.
  const overflow = () => {
    const lead = pendingDone ? 'event: error\n\n' : '\r\n';
    pendingDone = false;
    return encoder.encode(`${lead}${OVERSIZED_DATA}\n\n`);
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
          } else {
            const safe = redactSseDataLine(line, secretList);
            if (!line && !rawLineOpen) pendingDone = false;
            if (safe.startsWith('data:') && safe.includes('[DONE]')) pendingDone = true;
            controller.enqueue(encoder.encode(safe + eol));
          }
        }
        rawLineOpen = false;
        discardingData = false;
        eolMatch = findNextEol(combined);
      }

      if (!combined) {
        carry = '';
        return;
      }
      if (discardingData) return;
      if (combined.startsWith('data:') || 'data:'.startsWith(combined)) {
        if (combined.length > MAX_SSE_JSON_LINE_CHARS) {
          controller.enqueue(overflow());
          discardingData = true;
          carry = '';
        } else {
          carry = combined;
        }
        return;
      }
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
      if (!discardingData && tail) {
        controller.enqueue(tail.startsWith('data:') && tail.length > MAX_SSE_JSON_LINE_CHARS
          ? overflow() : encoder.encode(redactSseDataLine(tail, secretList)));
      }
    },
  });

  return upstreamBody.pipeThrough(transformer);
}
