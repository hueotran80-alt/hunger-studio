/**
 * Native Anthropic Messages API SSE event state machine.
 * Single production consumer: js/ai/sse-stream-parser.js.
 * Enforces block lifecycle, strict stop_reason vs message_stop semantics,
 * thinking isolation (never emitted to UI text), and fail-closed native tool_use.
 */

export const ANTHROPIC_SSE_TYPES = new Set([
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
  'ping',
]);

export function isAnthropicEventPayload(evt, parsed) {
  if (evt?.event && evt.event !== 'message' && ANTHROPIC_SSE_TYPES.has(evt.event)) return true;
  if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string' && ANTHROPIC_SSE_TYPES.has(parsed.type)) {
    return true;
  }
  return false;
}

export function createAnthropicEventProcessor({
  makeStreamError,
  emitText,
  onThinkingState,
  onModel,
  assertNotAbortedInEvent,
}) {
  let sawMessageStart = false;
  let sawMessageDelta = false;
  let sawMessageStop = false;
  let seenFinishReason = null;
  let invalidFinishReason = null;
  let finishConflict = false;
  const openBlocks = new Map();
  const closedBlocks = new Set();

  const processEvent = (evt, parsed) => {
    const rawType = typeof parsed?.type === 'string' ? parsed.type : '';
    if (evt?.event && evt.event !== 'message' && rawType && evt.event !== rawType) {
      throw makeStreamError(`Anthropic SSE event "${evt.event}" does not match data.type "${rawType}".`, 'E_SSE_PROTOCOL_MISMATCH');
    }
    const evType = rawType || (evt?.event && evt.event !== 'message' ? evt.event : '');

    if ('choices' in parsed) {
      throw makeStreamError('OpenAI choices payload is forbidden in Anthropic SSE stream.', 'E_SSE_PROTOCOL_MISMATCH');
    }

    if (evType === 'ping') return { sawDone: false };

    if (evType === 'message_start') {
      if (sawMessageStart || sawMessageDelta || sawMessageStop) {
        throw makeStreamError('Duplicate or out-of-order Anthropic message_start event.', 'E_SSE_INVALID_STATE');
      }
      sawMessageStart = true;
      const msg = parsed.message;
      if (msg && typeof msg === 'object') {
        if (typeof msg.model === 'string' && msg.model.trim()) {
          onModel?.(msg.model.trim());
          assertNotAbortedInEvent();
        }
        if (msg.stop_reason != null) {
          throw makeStreamError('Unexpected stop_reason in message_start.', 'E_SSE_INVALID_STATE');
        }
      }
      return { sawDone: false };
    }

    if (evType === 'content_block_start') {
      if (!sawMessageStart || sawMessageDelta || sawMessageStop) {
        throw makeStreamError('Anthropic content_block_start out of order.', 'E_SSE_INVALID_STATE');
      }
      const idx = parsed.index;
      if (!Number.isInteger(idx) || idx < 0 || openBlocks.has(idx) || closedBlocks.has(idx)) {
        throw makeStreamError('Invalid or duplicate Anthropic content_block index.', 'E_SSE_INVALID_STATE');
      }
      const block = parsed.content_block;
      const bType = block && typeof block === 'object' ? String(block.type || '') : '';
      if (!bType) throw makeStreamError('Missing Anthropic content_block.type.', 'E_SSE_INVALID_STATE');
      if (bType === 'tool_use' || bType === 'server_tool_use') {
        throw makeStreamError('Native Anthropic tool_use is not supported in this release.', 'E_UNSUPPORTED_TOOL_PROTOCOL');
      }
      openBlocks.set(idx, bType);
      if (bType === 'thinking' || bType === 'redacted_thinking') {
        onThinkingState?.(true);
        assertNotAbortedInEvent();
      } else if (bType === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        emitText(block.text);
      }
      return { sawDone: false };
    }

    if (evType === 'content_block_delta') {
      if (sawMessageDelta) {
        throw makeStreamError('Unexpected Anthropic content_block_delta after message_delta.', 'E_SSE_AFTER_FINISH');
      }
      const idx = parsed.index;
      if (!Number.isInteger(idx) || !openBlocks.has(idx)) {
        throw makeStreamError('Anthropic content_block_delta for unopened or closed block.', 'E_SSE_INVALID_STATE');
      }
      const bType = openBlocks.get(idx);
      const delta = parsed.delta;
      if (!delta || typeof delta !== 'object') {
        throw makeStreamError('Invalid Anthropic content_block_delta payload.', 'E_SSE_INVALID_STATE');
      }
      const dType = String(delta.type || '');
      if (dType === 'input_json_delta') {
        throw makeStreamError('Native Anthropic input_json_delta is not supported in this release.', 'E_UNSUPPORTED_TOOL_PROTOCOL');
      }
      if (dType === 'text_delta') {
        if (bType !== 'text') throw makeStreamError('text_delta received on non-text content block.', 'E_SSE_INVALID_STATE');
        if (typeof delta.text !== 'string') throw makeStreamError('Invalid text_delta payload.', 'E_SSE_INVALID_STATE');
        if (delta.text.length > 0) emitText(delta.text);
        return { sawDone: false };
      }
      if (dType === 'thinking_delta' || dType === 'signature_delta') {
        if (bType !== 'thinking' && bType !== 'redacted_thinking') {
          throw makeStreamError('thinking_delta received on non-thinking block.', 'E_SSE_INVALID_STATE');
        }
        onThinkingState?.(true);
        assertNotAbortedInEvent();
        return { sawDone: false };
      }
      if (bType === 'text' || bType === 'thinking' || bType === 'redacted_thinking') {
        throw makeStreamError(`Unsupported delta type "${dType}" on ${bType} block.`, 'E_SSE_INVALID_STATE');
      }
      return { sawDone: false };
    }

    if (evType === 'content_block_stop') {
      const idx = parsed.index;
      if (!Number.isInteger(idx) || !openBlocks.has(idx)) {
        throw makeStreamError('Anthropic content_block_stop for unopened or already-closed block.', 'E_SSE_INVALID_STATE');
      }
      const bType = openBlocks.get(idx);
      openBlocks.delete(idx);
      closedBlocks.add(idx);
      if (bType === 'thinking' || bType === 'redacted_thinking') {
        onThinkingState?.(false);
        assertNotAbortedInEvent();
      }
      return { sawDone: false };
    }

    if (evType === 'message_delta') {
      if (!sawMessageStart || sawMessageStop || openBlocks.size > 0) {
        throw makeStreamError('Anthropic message_delta out of order or with unclosed content block.', 'E_SSE_INVALID_STATE');
      }
      sawMessageDelta = true;
      const rawStop = parsed.delta?.stop_reason;
      if (rawStop != null) {
        if (rawStop === 'tool_use') {
          throw makeStreamError('Native Anthropic tool_use stop_reason is not supported.', 'E_UNSUPPORTED_TOOL_PROTOCOL');
        }
        const isValidStop = rawStop === 'end_turn' || rawStop === 'stop_sequence';
        const mapped = isValidStop
          ? 'stop'
          : (rawStop === 'max_tokens' ? 'length' : (rawStop === 'refusal' ? 'content_filter' : (typeof rawStop === 'string' && rawStop.trim() && rawStop.trim() !== 'stop' ? rawStop.trim() : 'invalid_stop_reason')));
        if (seenFinishReason === null) {
          seenFinishReason = mapped;
          if (mapped !== 'stop') invalidFinishReason = mapped;
        } else if (mapped !== seenFinishReason) {
          finishConflict = true;
          invalidFinishReason = mapped;
        }
      }
      return { sawDone: false };
    }

    if (evType === 'message_stop') {
      if (!sawMessageStart || openBlocks.size > 0) {
        throw makeStreamError('Anthropic message_stop out of order or with unclosed content block.', 'E_SSE_INVALID_STATE');
      }
      sawMessageStop = true;
      return { sawDone: true };
    }

    // Safe unknown extension event: ignore only if it does not carry choices/delta content.
    if (parsed.delta && typeof parsed.delta === 'object' && ('text' in parsed.delta || 'content' in parsed.delta)) {
      throw makeStreamError(`Unknown Anthropic event "${evType}" carried delta content.`, 'E_SSE_PROTOCOL_MISMATCH');
    }
    return { sawDone: false };
  };

  const getCompletion = (hadPendingData) => {
    const hasBadFinish = Boolean(invalidFinishReason || finishConflict);
    const hasCleanDone = sawMessageStop && sawMessageStart && seenFinishReason === 'stop' && !hasBadFinish && openBlocks.size === 0;
    const completed = Boolean(hasCleanDone);
    const truncated = Boolean(hasBadFinish || !completed);
    const completionReason = hasBadFinish
      ? (finishConflict ? 'finish_reason_conflict' : `finish_reason_${invalidFinishReason}`)
      : (hasCleanDone
          ? 'message_stop'
          : (sawMessageStop && !seenFinishReason
              ? 'missing_stop_reason'
              : (hadPendingData
                  ? 'eof_unterminated_event'
                  : (seenFinishReason === 'stop' ? 'eof_missing_message_stop' : 'eof_missing_completion'))));
    return {
      completed,
      finishReason: invalidFinishReason || seenFinishReason,
      completionReason,
      truncated,
    };
  };

  return { processEvent, getCompletion };
}
