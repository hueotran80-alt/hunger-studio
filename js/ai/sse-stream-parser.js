/**
 * Hunger 3D Studio - OpenAI-Compatible SSE Stream & <think>/CodeFence Filter
 * File: js/ai/sse-stream-parser.js
 *
 * Pure JS/Web-standard streaming parser (zero DOM/Three dependencies) so it
 * works identically in browser ES modules and Node.js test suites.
 */

function createAbortError(message = 'Aborted') {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Stateful character/token stream processor that strips `<think>...</think>`
 * blocks across arbitrary chunk boundaries and tracks fenced code blocks
 * (```...```) outside `<think>` for live Copilot UI feedback.
 *
 * @returns {{
 *   push: (text: string) => { delta: string, explanationDelta: string, inThink: boolean, inCodeFence: boolean, codeLineCount: number },
 *   flush: () => { delta: string, explanationDelta: string, inThink: boolean, inCodeFence: boolean, codeLineCount: number }
 * }}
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
        if (!inCodeFence) {
          explanationDelta += pendingBackticks;
        } else if (!inFenceHeader) {
          if (!currentCodeLineHasChars) {
            currentCodeLineHasChars = true;
            codeLineCount = Math.max(codeLineCount, completedCodeLines + 1);
          }
        }
        pendingBackticks = '';
      }

      if (!inCodeFence) {
        explanationDelta += ch;
        return;
      }

      if (inFenceHeader) {
        if (ch === '\n') {
          inFenceHeader = false;
        }
        return;
      }

      if (ch === '\n') {
        completedCodeLines += 1;
        codeLineCount = Math.max(codeLineCount, completedCodeLines);
        currentCodeLineHasChars = false;
      } else if (ch !== '\r') {
        if (!currentCodeLineHasChars) {
          currentCodeLineHasChars = true;
          codeLineCount = Math.max(codeLineCount, completedCodeLines + 1);
        }
      }
    };

    const flushPendingTagAsOutside = (keepTrailingOpen) => {
      const len = keepTrailingOpen ? pendingTag.length - 1 : pendingTag.length;
      for (let j = 0; j < len; j += 1) {
        emitOutsideThinkChar(pendingTag[j]);
      }
      pendingTag = keepTrailingOpen ? '<' : '';
    };

    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i];
      if (!inThink) {
        if (!pendingTag) {
          if (ch === '<') {
            pendingTag = '<';
          } else {
            emitOutsideThinkChar(ch);
          }
          continue;
        }

        pendingTag += ch;
        const low = pendingTag.toLowerCase();
        if (low.length <= 6) {
          if ('<think'.startsWith(low)) {
            continue;
          }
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
          if (ch === '<') {
            pendingTag = '<';
          }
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

    return {
      delta,
      explanationDelta,
      inThink,
      inCodeFence,
      codeLineCount,
    };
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
        if (!inCodeFence) {
          explanationDelta += pendingBackticks;
        }
        pendingBackticks = '';
      }
    } else {
      pendingTag = '';
      pendingBackticks = '';
    }

    return {
      delta,
      explanationDelta,
      inThink,
      inCodeFence,
      codeLineCount,
    };
  };

  return { push, flush };
}

/**
 * Normalize a ReadableStream, reader, or async iterable into an async chunk iterator
 * that supports clean cancellation via AbortSignal.
 */
function normalizeChunkSource(streamOrReader, signal) {
  let reader = null;
  if (streamOrReader && typeof streamOrReader.getReader === 'function') {
    reader = streamOrReader.getReader();
  } else if (streamOrReader && typeof streamOrReader.read === 'function') {
    reader = streamOrReader;
  }

  const cancel = async () => {
    try {
      await reader?.cancel?.();
    } catch (_) {
      // ignore cancel errors on closed streams
    }
  };

  if (reader) {
    return {
      cancel,
      async *[Symbol.asyncIterator]() {
        try {
          while (true) {
            if (signal?.aborted) {
              throw createAbortError();
            }
            const { value, done } = await reader.read();
            if (done) break;
            if (value !== undefined && value !== null) {
              yield value;
            }
          }
        } finally {
          try {
            reader.releaseLock?.();
          } catch (_) {
            // ignore
          }
        }
      },
    };
  }

  if (streamOrReader && typeof streamOrReader[Symbol.asyncIterator] === 'function') {
    return {
      cancel: async () => {
        try {
          await streamOrReader.return?.();
        } catch (_) {}
      },
      [Symbol.asyncIterator]: () => streamOrReader[Symbol.asyncIterator](),
    };
  }

  throw new TypeError('parseOpenAiSseStream expects a ReadableStream, reader, or async iterable.');
}

/**
 * Parse an OpenAI-compatible Server-Sent Events stream (`data: {...}\n\n`).
 *
 * @param {ReadableStream|object} streamOrReader
 * @param {{
 *   onTextDelta?: (text: string) => void,
 *   onThinkingState?: (isThinking: boolean) => void,
 *   onCodeProgress?: (lineCount: number) => void,
 *   onModel?: (model: string) => void,
 *   signal?: AbortSignal,
 * }} [handlers]
 * @returns {Promise<{ rawText: string, cleanText: string, model: string | null }>}
 */
export async function parseOpenAiSseStream(streamOrReader, handlers = {}) {
  const {
    onTextDelta,
    onThinkingState,
    onCodeProgress,
    onModel,
    signal,
  } = handlers || {};

  if (signal?.aborted) {
    throw createAbortError();
  }

  const source = normalizeChunkSource(streamOrReader, signal);
  const decoder = new TextDecoder('utf-8');
  const filter = createThinkingStreamFilter();

  let lineBuffer = '';
  let rawText = '';
  let cleanText = '';
  let model = null;
  let sawDone = false;
  let lastCodeLineCount = 0;

  const onAbort = () => {
    source.cancel().catch(() => {});
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  const processLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line || line.startsWith(':')) return;
    if (!line.startsWith('data:')) return;

    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      sawDone = true;
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      // Tolerate malformed non-JSON lines without crashing the stream
      return;
    }

    if (parsed && typeof parsed.model === 'string' && parsed.model.trim()) {
      const nextModel = parsed.model.trim();
      if (nextModel !== model) {
        model = nextModel;
        onModel?.(model);
      }
    }

    if (parsed?.error && !parsed?.choices && !rawText) {
      const msg = typeof parsed.error === 'string'
        ? parsed.error
        : (parsed.error.message || 'AI stream error');
      throw new Error(msg);
    }

    const delta = parsed?.choices?.[0]?.delta;
    if (!delta || typeof delta !== 'object') return;

    const reasoning = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.thinking === 'string' ? delta.thinking : '');
    if (reasoning.length > 0) {
      onThinkingState?.(true);
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      rawText += delta.content;
      const filtered = filter.push(delta.content);
      if (filtered.delta) {
        cleanText += filtered.delta;
      }
      onThinkingState?.(filtered.inThink);
      const codeAdvanced = filtered.codeLineCount > lastCodeLineCount;
      lastCodeLineCount = Math.max(lastCodeLineCount, filtered.codeLineCount);
      if (filtered.inCodeFence) {
        if (filtered.explanationDelta) {
          onTextDelta?.(filtered.explanationDelta);
        }
        onCodeProgress?.(filtered.codeLineCount);
      } else {
        if (codeAdvanced) {
          onCodeProgress?.(filtered.codeLineCount);
        }
        if (filtered.explanationDelta) {
          onTextDelta?.(filtered.explanationDelta);
        }
      }
    }
  };

  try {
    for await (const chunk of source) {
      if (signal?.aborted) {
        await source.cancel();
        throw createAbortError();
      }
      const decoded = typeof chunk === 'string'
        ? chunk
        : decoder.decode(chunk, { stream: true });
      if (!decoded) continue;

      lineBuffer += decoded;
      let nlIdx = lineBuffer.indexOf('\n');
      while (nlIdx !== -1) {
        const line = lineBuffer.slice(0, nlIdx);
        lineBuffer = lineBuffer.slice(nlIdx + 1);
        processLine(line);
        if (sawDone) break;
        nlIdx = lineBuffer.indexOf('\n');
      }
      if (sawDone) {
        await source.cancel();
        break;
      }
    }

    if (signal?.aborted) {
      throw createAbortError();
    }

    const trailing = decoder.decode();
    if (trailing) {
      lineBuffer += trailing;
    }
    if (!sawDone && lineBuffer.trim()) {
      processLine(lineBuffer);
    }

    const flushed = filter.flush();
    if (flushed.delta) {
      cleanText += flushed.delta;
    }
    if (flushed.explanationDelta) {
      onTextDelta?.(flushed.explanationDelta);
    }

    return {
      rawText,
      cleanText,
      model,
    };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      throw createAbortError();
    }
    throw err;
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
  }
}

export default {
  createThinkingStreamFilter,
  parseOpenAiSseStream,
};
