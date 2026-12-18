/**
 * WHATWG-compliant incremental SSE line/event frame decoder with byte-accurate
 * memory bounds (line, event, stream), UTF-8 streaming, single leading string
 * BOM stripping, and CR / LF / CRLF splitting across arbitrary chunk boundaries.
 *
 * Single consumer: js/ai/sse-stream-parser.js (zero DOM/Three dependencies).
 */

export const DEFAULT_MAX_LINE_BYTES = 512 * 1024;
export const DEFAULT_MAX_EVENT_BYTES = 512 * 1024;
export const DEFAULT_MAX_STREAM_BYTES = 4 * 1024 * 1024;

const sharedEncoder = new TextEncoder();

export function utf8ByteLength(text) {
  if (!text) return 0;
  return sharedEncoder.encode(String(text)).byteLength;
}

function makeBufferError(code, message) {
  return Object.assign(new Error(message), {
    name: 'MaxBufferError',
    code,
    category: 'upstream_stream_error',
    retryableSafe: false,
  });
}

/**
 * Creates a stateful WHATWG SSE frame decoder.
 * Pending unterminated lines/events at EOF are NEVER dispatched per WHATWG §9.2.6.
 */
export function createSseFrameDecoder({
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  maxEventBytes = DEFAULT_MAX_EVENT_BYTES,
  maxStreamBytes = DEFAULT_MAX_STREAM_BYTES,
  onEvent,
  shouldStop = null,
} = {}) {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let seenFirstChar = false;
  let pendingCr = false;
  let lineBuffer = '';
  let lineBytes = 0;
  let totalStreamBytes = 0;
  let eventType = '';
  let dataLines = [];
  let eventBytes = 0;
  let lastEventId = '';

  const dispatchBufferedEvent = () => {
    if (shouldStop?.()) return;
    if (dataLines.length === 0) {
      if (eventType === 'error') {
        const errEvent = { event: 'error', data: '', id: lastEventId };
        eventType = '';
        onEvent?.(errEvent);
        return;
      }
      eventType = '';
      return;
    }
    const evt = {
      event: eventType || 'message',
      data: dataLines.join('\n'),
      id: lastEventId,
    };
    dataLines = [];
    eventBytes = 0;
    eventType = '';
    onEvent?.(evt);
  };

  const processLine = (line) => {
    if (shouldStop?.()) return;
    if (line === '') {
      dispatchBufferedEvent();
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colonIdx = line.indexOf(':');
    let field;
    let value;
    if (colonIdx === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colonIdx);
      const rawVal = line.slice(colonIdx + 1);
      value = rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal;
    }
    if (field === 'data') {
      const added = utf8ByteLength(value) + (dataLines.length > 0 ? 1 : 0);
      eventBytes += added;
      if (eventBytes > maxEventBytes) {
        throw makeBufferError('E_SSE_EVENT_TOO_LARGE', `SSE event exceeded maximum ${maxEventBytes} byte limit.`);
      }
      dataLines.push(value);
    } else if (field === 'event') {
      eventType = value;
    } else if (field === 'id') {
      if (!value.includes('\0')) lastEventId = value;
    }
  };

  const feedText = (text) => {
    if (!text) return;
    let input = text;
    if (!seenFirstChar) {
      seenFirstChar = true;
      if (input.charCodeAt(0) === 0xFEFF) {
        input = input.slice(1);
        if (!input) return;
      }
    }

    let pos = 0;
    const len = input.length;
    if (pendingCr) {
      pendingCr = false;
      if (input.charCodeAt(0) === 0x0A) {
        pos = 1;
      }
    }

    while (pos < len) {
      if (shouldStop?.()) return;
      let eolIdx = -1;
      for (let i = pos; i < len; i += 1) {
        const cc = input.charCodeAt(i);
        if (cc === 0x0A || cc === 0x0D) {
          eolIdx = i;
          break;
        }
      }
      if (eolIdx === -1) {
        const segment = input.slice(pos);
        lineBytes += utf8ByteLength(segment);
        if (lineBytes > maxLineBytes) {
          throw makeBufferError('E_SSE_LINE_TOO_LARGE', `SSE line exceeded maximum ${maxLineBytes} byte limit.`);
        }
        lineBuffer += segment;
        return;
      }

      const segment = input.slice(pos, eolIdx);
      if (segment.length > 0) {
        lineBytes += utf8ByteLength(segment);
        if (lineBytes > maxLineBytes) {
          throw makeBufferError('E_SSE_LINE_TOO_LARGE', `SSE line exceeded maximum ${maxLineBytes} byte limit.`);
        }
        lineBuffer += segment;
      }
      const completeLine = lineBuffer;
      lineBuffer = '';
      lineBytes = 0;

      const eolCode = input.charCodeAt(eolIdx);
      if (eolCode === 0x0D) {
        if (eolIdx + 1 < len && input.charCodeAt(eolIdx + 1) === 0x0A) {
          pos = eolIdx + 2;
        } else {
          if (eolIdx + 1 === len) pendingCr = true;
          pos = eolIdx + 1;
        }
      } else {
        pos = eolIdx + 1;
      }
      processLine(completeLine);
    }
  };

  const pushChunk = (chunk) => {
    const bytes = ArrayBuffer.isView(chunk) || chunk instanceof ArrayBuffer;
    const text = bytes ? null : String(chunk ?? '');
    totalStreamBytes += bytes ? chunk.byteLength : utf8ByteLength(text);
    if (totalStreamBytes > maxStreamBytes) {
      throw makeBufferError('E_SSE_STREAM_TOO_LARGE', `SSE stream exceeded maximum ${maxStreamBytes} byte limit.`);
    }
    feedText(bytes ? decoder.decode(chunk, { stream: true }) : text);
  };

  const finish = () => {
    const trailing = decoder.decode();
    if (trailing && !shouldStop?.()) {
      feedText(trailing);
    }
    // WHATWG §9.2.6: NEVER dispatch an incomplete line or pending event at EOF without a blank line.
    const hadPendingData = lineBuffer.length > 0 || dataLines.length > 0 || eventType.length > 0;
    lineBuffer = '';
    lineBytes = 0;
    dataLines = [];
    eventBytes = 0;
    eventType = '';
    return { hadPendingData, totalStreamBytes };
  };

  return { pushChunk, finish };
}
