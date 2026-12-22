/**
 * Native Anthropic Messages API (/v1/messages) Request & Response Adapter.
 * Single production consumer: cloudflare/cloud-bff.js (and mirrored in server.py).
 * Enforces x-api-key + anthropic-version headers, base64-only vision (no remote fetch),
 * top-level system prompt lifting, temperature clamp [0, 1], application max_tokens cap 16384,
 * thinking isolation, and fail-closed native tool_use rejection.
 */

import {
  MAX_CHAT_IMAGES_PER_REQUEST,
  MAX_CHAT_IMAGE_RAW_BYTES,
  validateImageDataUrl,
} from './ai-image-policy.js';

export const ANTHROPIC_API_VERSION = '2023-06-01';
export const ANTHROPIC_MAX_APP_TOKENS = 16384;
const ALLOWED_ANTHROPIC_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const BASE64_DATA_URI_RE = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

export function buildAnthropicUpstreamHeaders(apiKey, wantStream = false) {
  const headers = {
    'Content-Type': 'application/json',
    'x-api-key': String(apiKey || ''),
    'anthropic-version': ANTHROPIC_API_VERSION,
  };
  if (wantStream) {
    headers.Accept = 'text/event-stream, application/json';
  }
  return headers;
}

function parseAnthropicBase64Image(rawUrl) {
  const text = String(rawUrl || '').trim();
  const match = BASE64_DATA_URI_RE.exec(text);
  if (!match) return null;
  const mediaType = match[1].toLowerCase();
  if (!ALLOWED_ANTHROPIC_IMAGE_MIMES.has(mediaType)) return null;
  const cleanB64 = match[2].replace(/\s+/g, '');
  if (!cleanB64 || cleanB64.length % 4 === 1) return null;
  return {
    type: 'image',
    source: { type: 'base64', media_type: mediaType, data: cleanB64 },
  };
}

function normalizeMessageBlocks(content, imgCounter = { count: 0 }) {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  if (!Array.isArray(content) || content.length === 0) {
    return { error: 'Nội dung message Anthropic không hợp lệ.' };
  }
  const blocks = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') {
      return { error: 'Phần tử content của message không hợp lệ.' };
    }
    if (part.type === 'text') {
      if (typeof part.text !== 'string') return { error: 'Phần tử text phải là chuỗi.' };
      blocks.push({ type: 'text', text: part.text });
      continue;
    }
    if ('image_url' in part && part.type !== 'image_url') {
      return { error: 'Phần tử image_url phải có type="image_url".', code: 'E_INVALID_IMAGE_URL', status: 400 };
    }
    if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const imgBlock = parseAnthropicBase64Image(url);
      if (!imgBlock) {
        return { error: 'Anthropic chỉ chấp nhận ảnh base64 data URI (png/jpeg/gif/webp); từ chối URL từ xa.' };
      }
      imgCounter.count += 1;
      if (imgCounter.count > MAX_CHAT_IMAGES_PER_REQUEST) {
        return { error: `Vượt quá số lượng ảnh tối đa mỗi yêu cầu (${MAX_CHAT_IMAGES_PER_REQUEST} ảnh).`, code: 'E_TOO_MANY_IMAGES', status: 400 };
      }
      const sigCheck = validateImageDataUrl(url, { maxImageBytes: MAX_CHAT_IMAGE_RAW_BYTES, requireSignature: true });
      if (!sigCheck.ok) {
        return { error: sigCheck.message, code: sigCheck.code, status: sigCheck.status };
      }
      blocks.push(imgBlock);
      continue;
    }
    return { error: `Loại phần tử content "${String(part.type || '')}" không được hỗ trợ cho Anthropic.` };
  }
  return blocks;
}

export function buildAnthropicMessagesPayload({ model, messages, temperature = 0.35, maxTokens = 12288, stream = false }) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, status: 400, code: 'E_INVALID_ARG', message: 'messages phải là mảng không rỗng.' };
  }
  const systemParts = [];
  const outMessages = [];
  const imgCounter = { count: 0 };

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') {
      return { ok: false, status: 400, code: 'E_INVALID_ARG', message: 'Mỗi message phải là object.' };
    }
    const role = msg.role;
    if (role === 'system') {
      if (typeof msg.content === 'string') {
        if (msg.content.trim()) systemParts.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const p of msg.content) {
          if (p && p.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
            systemParts.push(p.text);
          } else {
            return { ok: false, status: 400, code: 'E_INVALID_ARG', message: 'System prompt Anthropic chỉ hỗ trợ nội dung văn bản.' };
          }
        }
      } else {
        return { ok: false, status: 400, code: 'E_INVALID_ARG', message: 'System prompt không hợp lệ.' };
      }
      continue;
    }
    if (role !== 'user' && role !== 'assistant') {
      return { ok: false, status: 400, code: 'E_INVALID_ARG', message: `Role "${String(role)}" không được hỗ trợ cho Anthropic.` };
    }
    const blocks = normalizeMessageBlocks(msg.content, imgCounter);
    if (!Array.isArray(blocks)) {
      return { ok: false, status: blocks.status || 400, code: blocks.code || 'E_INVALID_ARG', message: blocks.error };
    }
    const prev = outMessages[outMessages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      outMessages.push({ role, content: blocks });
    }
  }

  if (outMessages.length === 0 || outMessages[0].role !== 'user') {
    return { ok: false, status: 400, code: 'E_INVALID_ARG', message: 'Hội thoại Anthropic phải bắt đầu bằng tin nhắn user.' };
  }

  const clampedTemp = typeof temperature === 'number' && Number.isFinite(temperature)
    ? Math.max(0, Math.min(1, temperature))
    : 0.35;
  const clampedMax = typeof maxTokens === 'number' && Number.isFinite(maxTokens)
    ? Math.max(256, Math.min(ANTHROPIC_MAX_APP_TOKENS, Math.round(maxTokens)))
    : Math.min(12288, ANTHROPIC_MAX_APP_TOKENS);

  const payload = {
    model,
    messages: outMessages,
    temperature: clampedTemp,
    max_tokens: clampedMax,
  };
  if (systemParts.length > 0) {
    payload.system = systemParts.join('\n\n');
  }
  if (stream === true) {
    payload.stream = true;
  }
  return { ok: true, payload };
}

export function normalizeAnthropicJsonResponse(rawObj, fallbackModel = '') {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    return { ok: false, status: 502, code: 'E_UPSTREAM_INVALID', message: 'Phản hồi JSON từ Anthropic không hợp lệ.' };
  }
  if (rawObj.type === 'error' || rawObj.error) {
    const errMsg = typeof rawObj.error === 'string'
      ? rawObj.error
      : (rawObj.error?.message || 'Anthropic returned an error payload.');
    return { ok: false, status: 502, code: 'E_STREAM_ERROR', message: errMsg };
  }
  if (rawObj.type !== 'message') {
    return { ok: false, status: 502, code: 'E_UPSTREAM_INVALID', message: 'Phản hồi Anthropic thiếu envelope type="message" hợp lệ.' };
  }
  if (!Array.isArray(rawObj.content)) {
    return { ok: false, status: 502, code: 'E_UPSTREAM_INVALID', message: 'Phản hồi Anthropic thiếu mảng content.' };
  }
  const hasToolUse = rawObj.stop_reason === 'tool_use'
    || rawObj.content.some((b) => b && typeof b === 'object' && (b.type === 'tool_use' || b.type === 'server_tool_use'));
  if (hasToolUse) {
    return {
      ok: false,
      status: 502,
      code: 'E_UNSUPPORTED_TOOL_PROTOCOL',
      message: 'Native Anthropic tool_use chưa được hỗ trợ trong phiên bản này.',
    };
  }
  const rawStop = rawObj.stop_reason;
  if (typeof rawStop !== 'string' || !rawStop.trim()) {
    return { ok: false, status: 502, code: 'E_STREAM_INCOMPLETE', message: 'Phản hồi Anthropic thiếu stop_reason hợp lệ.' };
  }
  const textParts = [];
  for (const block of rawObj.content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
    }
  }
  const finishReason = rawStop === 'end_turn' || rawStop === 'stop_sequence'
    ? 'stop'
    : (rawStop === 'max_tokens'
        ? 'length'
        : (rawStop === 'refusal' ? 'content_filter' : (rawStop.trim() === 'stop' ? 'invalid_stop_reason' : rawStop.trim())));
  return {
    ok: true,
    body: {
      id: rawObj.id || null,
      object: 'chat.completion',
      model: rawObj.model || fallbackModel,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: textParts.join('') },
        finish_reason: finishReason,
      }],
      usage: rawObj.usage || undefined,
    },
  };
}
