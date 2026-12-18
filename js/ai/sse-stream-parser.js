/**
 * Hunger 3D Studio - OpenAI-Compatible SSE Stream & <think>/CodeFence Filter
 * File: js/ai/sse-stream-parser.js
 *
 * Pure JS/Web-standard streaming parser (zero DOM/Three dependencies) so it
 * works identically in browser ES modules and Node.js test suites.
 */

import {
  DEFAULT_MAX_LINE_BYTES,
  DEFAULT_MAX_EVENT_BYTES,
  DEFAULT_MAX_STREAM_BYTES,
  utf8ByteLength,
  createSseFrameDecoder,
} from './sse-frame-decoder.js';

export const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

function createAbortError(message = 'Aborted') {
  if (typeof DOMException !== 'undefined') return new DOMException(message, 'AbortError');
  return Object.assign(new Error(message), { name: 'AbortError' });
}

/**
 * Stateful character/token stream processor that strips `<think>...</think>`
 * blocks across arbitrary chunk boundaries and tracks fenced code blocks
 * (```...```) outside `<think>` for live Copilot UI feedback.
 */
export function createThinkingStreamFilter() {
  let inThink = false;
  let pendingTag = '';
  let inCodeFence = false;
  let inFenceHeader = false;
  let pendingBackticks = '';
  let codeLineCount = 0;
  let completedCodeLines = 0;
  let currentCodeLineHasChars = false;

  const push = (text) => {
    const input = String(text ?? '');
    let delta = '';
    let explanationDelta = '';

    const emitOutsideThinkChar = (ch) => {
      delta += ch;
      if (ch === '`') {
        pendingBackticks += '`';
        if (pendingBackticks.length === 3) {
          pendingBackticks = '';
          if (!inCodeFence) {
            inCodeFence = true;
            inFenceHeader = true;
          } else {
            inCodeFence = false;
            inFenceHeader = false;
            currentCodeLineHasChars = false;
          }
        }
        return;
      }

      if (pendingBackticks.length > 0) {
        if (!inCodeFence) explanationDelta += pendingBackticks;
        else if (!inFenceHeader && !currentCodeLineHasChars) {
          currentCodeLineHasChars = true;
          codeLineCount = Math.max(codeLineCount, completedCodeLines + 1);
        }
        pendingBackticks = '';
      }
      if (!inCodeFence) { explanationDelta += ch; return; }
      if (inFenceHeader) { if (ch === '\n') inFenceHeader = false; return; }
      if (ch === '\n') {
        completedCodeLines += 1;
        codeLineCount = Math.max(codeLineCount, completedCodeLines);
        currentCodeLineHasChars = false;
      } else if (ch !== '\r' && !currentCodeLineHasChars) {
        currentCodeLineHasChars = true;
        codeLineCount = Math.max(codeLineCount, completedCodeLines + 1);
      }
    };

    const flushPendingTagAsOutside = (keepTrailingOpen) => {
      const len = keepTrailingOpen ? pendingTag.length - 1 : pendingTag.length;
      for (let j = 0; j < len; j += 1) emitOutsideThinkChar(pendingTag[j]);
      pendingTag = keepTrailingOpen ? '<' : '';
    };

    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i];
      if (!inThink) {
        if (!pendingTag) {
          if (ch === '<') pendingTag = '<';
          else emitOutsideThinkChar(ch);
          continue;
        }
        pendingTag += ch;
        const low = pendingTag.toLowerCase();
        if (low.length <= 6) {
          if ('<think'.startsWith(low)) continue;
          flushPendingTagAsOutside(ch === '<');
          continue;
        }
        if (low === '<think>' || /^<think\s[^>]*>$/.test(low)) {
          inThink = true;
          pendingTag = '';
        } else if (/^<think\s/.test(low) && pendingTag.length < 64 && ch !== '\n') {
          continue;
        } else {
          flushPendingTagAsOutside(ch === '<');
        }
      } else {
        if (!pendingTag) {
          if (ch === '<') pendingTag = '<';
          continue;
        }
        pendingTag += ch;
        const low = pendingTag.toLowerCase();
        if (low === '</think>' || /^<\/think\s+>$/.test(low)) {
          inThink = false;
          pendingTag = '';
        } else if ('</think>'.startsWith(low) || (/^<\/think\s*$/.test(low) && pendingTag.length < 16)) {
          continue;
        } else {
          pendingTag = ch === '<' ? '<' : '';
        }
      }
    }

    return { delta, explanationDelta, inThink, inCodeFence, codeLineCount };
  };

  const flush = () => {
    let delta = '';
    let explanationDelta = '';
    if (!inThink) {
      if (pendingTag) {
        const leftover = pendingTag;
        pendingTag = '';
        const res = push(leftover);
        delta += res.delta;
        explanationDelta += res.explanationDelta;
      }
      if (pendingBackticks) {
        if (!inCodeFence) explanationDelta += pendingBackticks;
        pendingBackticks = '';
      }
    } else { pendingTag = ''; pendingBackticks = ''; }
    return { delta, explanationDelta, inThink, inCodeFence, codeLineCount };
  };

  return { push, flush };
}

/**
 * Normalize a ReadableStream, reader, or async iterable into an abort-racing
 * async chunk iterator that never hangs on non-cooperative readers.
 */
function normalizeChunkSource(streamOrReader, signal) {
  let reader = null;
  if (streamOrReader && typeof streamOrReader.getReader === 'function') {
    reader = streamOrReader.getReader();
  } else if (streamOrReader && typeof streamOrReader.read === 'function') {
    reader = streamOrReader;
  }

  const iter = reader ? null : streamOrReader?.[Symbol.asyncIterator]?.();
  if (!reader && !iter) throw new TypeError('Expected a stream, reader, or async iterable.');
  let cancelled = false;
  const triggerCancel = () => {
    if (cancelled) return;
    cancelled = true;
    // Start cancellation while the lock is held. Upstream cleanup may never settle.
    try { Promise.resolve(reader ? reader.cancel?.() : iter.return?.()).catch(() => {}); }
    catch (_) { /* best effort */ }
  };

  const createAbortRace = () => {
    if (!signal) return { promise: null, cleanup: () => {} };
    let onAbort = null;
    const promise = new Promise((_, reject) => {
      onAbort = () => { triggerCancel(); reject(createAbortError()); };
      if (signal.aborted) onAbort();
      else signal.addEventListener?.('abort', onAbort, { once: true });
    });
    promise.catch(() => {});
    return { promise, cleanup: () => { if (onAbort) signal.removeEventListener?.('abort', onAbort); } };
  };

  return {
    cancel: triggerCancel,
    async *[Symbol.asyncIterator]() {
      let ended = false;
      try {
        while (true) {
          if (signal?.aborted) throw createAbortError();
          const abortRace = createAbortRace();
          let result;
          try {
            const readPromise = Promise.resolve(reader ? reader.read() : iter.next());
            const step = abortRace.promise
              ? await Promise.race([readPromise, abortRace.promise])
              : await readPromise;
            result = step;
          } finally {
            abortRace.cleanup();
          }
          if (signal?.aborted) throw createAbortError();
          if (result.done) { ended = true; break; }
          if (result.value != null) yield result.value;
        }
      } finally {
        if (!ended) triggerCancel();
        try { reader?.releaseLock?.(); } catch (_) {}
      }
    },
  };
}

function makeStreamError(message, code = 'E_STREAM_ERROR') {
  return Object.assign(new Error(message), {
    code,
    category: 'upstream_stream_error',
    retryableSafe: false,
  });
}

function extractEventError(rawData) {
  const text = String(rawData || '').trim();
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        const errField = parsed.error;
        if (typeof errField === 'string' && errField.trim()) {
          return makeStreamError(errField.trim(), parsed.code || 'E_STREAM_ERROR');
        }
        if (errField && typeof errField === 'object') {
          const msg = errField.message || parsed.message || 'AI stream error';
          const code = typeof errField.code === 'string' && errField.code ? errField.code : 'E_STREAM_ERROR';
          return makeStreamError(msg, code);
        }
        if (typeof parsed.message === 'string' && parsed.message.trim()) {
          return makeStreamError(parsed.message.trim(), parsed.code || 'E_STREAM_ERROR');
        }
      }
    } catch (_) {
      // Non-JSON error event payload uses the raw text directly.
    }
    return makeStreamError(text, 'E_STREAM_ERROR');
  }
  return makeStreamError('AI stream error', 'E_STREAM_ERROR');
}

/**
 * Parse an OpenAI-compatible Server-Sent Events stream (`data: {...}\n\n`).
 *
 * Enforces WHATWG framing, strict JSON rejection, error precedence before
 * `[DONE]` and even when `choices` is present, explicit completion tracking,
 * byte-accurate limits, and zero post-abort token emission.
 */
export async function parseOpenAiSseStream(streamOrReader, handlers = {}) {
  const {
    onTextDelta,
    onThinkingState,
    onCodeProgress,
    onModel,
    onEvent,
    signal,
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    maxEventBytes = DEFAULT_MAX_EVENT_BYTES,
    maxStreamBytes = DEFAULT_MAX_STREAM_BYTES,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  } = handlers || {};

  if (signal?.aborted) {
    throw createAbortError();
  }

  const source = normalizeChunkSource(streamOrReader, signal);
  const filter = createThinkingStreamFilter();

  let rawText = '';
  let cleanText = '';
  let rawOutputBytes = 0;
  let model = null;
  let sawDone = false;
  let seenFinishReason = null;
  let invalidFinishReason = null;
  let finishConflict = false;
  let lastCodeLineCount = 0;

  const isEventAborted = () => Boolean(signal?.aborted);
  const assertNotAbortedInEvent = () => {
    if (isEventAborted()) throw createAbortError();
  };

  const handleEvent = (evt) => {
    assertNotAbortedInEvent();
    if (sawDone) return;

    onEvent?.(evt);
    assertNotAbortedInEvent();

    // 1. event: error ALWAYS wins — even before [DONE] marker or empty payload.
    if (evt.event === 'error') {
      throw extractEventError(evt.data);
    }

    // 2. Standalone empty `data:` event produces 0 deltas and 0 errors.
    if (evt.data === '') return;

    // 3. Dispatched `[DONE]` marker stops further reads; prior invalid finish_reason still wins.
    if (evt.data.trim() === '[DONE]') {
      sawDone = true;
      return;
    }

    // 4. Strict JSON parsing — reject ANY malformed `data:` payload immediately.
    let parsed;
    try {
      parsed = JSON.parse(evt.data);
    } catch {
      throw makeStreamError('AI stream returned malformed JSON event.', 'E_SSE_MALFORMED_JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw makeStreamError('AI stream event payload must be a JSON object.', 'E_SSE_MALFORMED_JSON');
    }

    // 5. `payload.error` ALWAYS wins — even after tokens and even when `choices` is present.
    if (parsed.error) {
      const msg = typeof parsed.error === 'string'
        ? parsed.error
        : (parsed.error.message || 'AI stream error');
      const errCode = (typeof parsed.error === 'object' && typeof parsed.error.code === 'string' && parsed.error.code)
        ? parsed.error.code
        : 'E_STREAM_ERROR';
      throw makeStreamError(msg, errCode);
    }

    if (typeof parsed.model === 'string' && parsed.model.trim()) {
      const nextModel = parsed.model.trim();
      if (nextModel !== model) {
        model = nextModel;
        onModel?.(model);
        assertNotAbortedInEvent();
      }
    }

    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
    const rawFinish = choice?.finish_reason;
    if (seenFinishReason !== null && choice?.delta?.content) {
      throw makeStreamError('Unexpected content after finish_reason.', 'E_SSE_AFTER_FINISH');
    }
    if (rawFinish != null) {
      const fr = typeof rawFinish === 'string' && rawFinish.trim() ? rawFinish : 'invalid';
      if (seenFinishReason === null) {
        seenFinishReason = fr;
        if (fr !== 'stop') invalidFinishReason = fr;
      } else if (fr !== seenFinishReason) {
        finishConflict = true;
        invalidFinishReason = fr;
      }
    }

    const delta = choice?.delta;
    if (!delta || typeof delta !== 'object') return;

    const reasoning = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.thinking === 'string' ? delta.thinking : '');
    if (reasoning.length > 0) {
      onThinkingState?.(true);
      assertNotAbortedInEvent();
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      rawOutputBytes += utf8ByteLength(delta.content);
      if (rawOutputBytes > maxOutputBytes) {
        throw Object.assign(
          makeStreamError(`SSE output exceeded maximum ${maxOutputBytes} byte limit.`, 'E_SSE_OUTPUT_TOO_LARGE'),
          { name: 'MaxBufferError' },
        );
      }
      rawText += delta.content;
      const filtered = filter.push(delta.content);
      if (filtered.delta) cleanText += filtered.delta;
      onThinkingState?.(filtered.inThink);
      assertNotAbortedInEvent();
      const codeAdvanced = filtered.codeLineCount > lastCodeLineCount;
      lastCodeLineCount = Math.max(lastCodeLineCount, filtered.codeLineCount);
      if (filtered.inCodeFence) {
        if (filtered.explanationDelta) onTextDelta?.(filtered.explanationDelta);
        assertNotAbortedInEvent();
        onCodeProgress?.(filtered.codeLineCount);
      } else {
        if (codeAdvanced) onCodeProgress?.(filtered.codeLineCount);
        assertNotAbortedInEvent();
        if (filtered.explanationDelta) onTextDelta?.(filtered.explanationDelta);
      }
      assertNotAbortedInEvent();
    }
  };

  const frameDecoder = createSseFrameDecoder({
    maxLineBytes,
    maxEventBytes,
    maxStreamBytes,
    onEvent: handleEvent,
    shouldStop: () => sawDone || isEventAborted(),
  });

  try {
    for await (const chunk of source) {
      if (signal?.aborted) {
        source.cancel();
        throw createAbortError();
      }
      frameDecoder.pushChunk(chunk);
      if (signal?.aborted) {
        source.cancel();
        throw createAbortError();
      }
      if (sawDone) break;
    }

    if (signal?.aborted) {
      throw createAbortError();
    }

    const { hadPendingData } = sawDone ? { hadPendingData: false } : frameDecoder.finish();

    const flushed = filter.flush();
    if (flushed.delta) cleanText += flushed.delta;
    if (flushed.explanationDelta && !signal?.aborted) {
      onTextDelta?.(flushed.explanationDelta);
    }
    if (signal?.aborted) throw createAbortError();

    const hasBadFinish = Boolean(invalidFinishReason || finishConflict);
    const hasCleanDone = sawDone && !hasBadFinish;
    const hasCleanStopAtEof = !sawDone && seenFinishReason === 'stop' && !hasBadFinish && !hadPendingData;
    const completed = Boolean(hasCleanDone || hasCleanStopAtEof);
    const truncated = Boolean(hasBadFinish || !completed);
    const completionReason = hasBadFinish
      ? (finishConflict ? 'finish_reason_conflict' : `finish_reason_${invalidFinishReason}`)
      : (hasCleanDone
          ? 'done'
          : (hasCleanStopAtEof
              ? 'finish_reason_stop'
              : (hadPendingData ? 'eof_unterminated_event' : 'eof_missing_completion')));

    return {
      rawText,
      cleanText,
      model,
      completed,
      finishReason: invalidFinishReason || seenFinishReason,
      completionReason,
      truncated,
    };
  } catch (err) {
    source.cancel();
    if (signal?.aborted || err?.name === 'AbortError') {
      throw createAbortError();
    }
    throw err;
  }
}

export default {
  createThinkingStreamFilter,
  parseOpenAiSseStream,
};
