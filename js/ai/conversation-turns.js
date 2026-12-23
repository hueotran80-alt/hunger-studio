/**
 * Conversation turn lifecycle helpers for AICopilot (Track 4.3.1A1).
 * Note: createPendingUserTurn and buildOpenAIMessageList are pure, whereas
 * commitCompletedTurn is an explicit stateful mutator on conversationContext.turns.
 */

import { formatVisualInputManifest } from './ai-image-policy.js';

const PROPOSED_ONLY_NOTE = '[Note: Proposed code only — not executed in the 3D scene.]';

function selectHistoryWindow(committedTurns, maxHistoryEntries = 6, historyScope = null) {
  if (!Array.isArray(committedTurns) || maxHistoryEntries <= 0) return [];
  const valid = committedTurns.filter((turn) => {
    if (!turn || (turn.role !== 'user' && turn.role !== 'assistant') || typeof turn.text !== 'string') {
      return false;
    }
    if (historyScope === 'cloud' || historyScope === 'local') {
      const origin = turn.origin === 'local' ? 'local' : 'cloud';
      if (origin !== historyScope) return false;
    }
    return true;
  });
  const window = valid.slice(-maxHistoryEntries);
  if (valid.length > maxHistoryEntries && window.length > 0 && window[0].role === 'assistant') {
    return window.slice(1);
  }
  return window;
}

export function createPendingUserTurn(text) {
  return {
    role: 'user',
    text: String(text || ''),
    timestamp: Date.now(),
    committed: false,
  };
}

/**
 * Stateful mutator: atomically appends a completed [user, assistant] pair to
 * conversationContext.turns only when turns reference matches expectedTurnsRef
 * and pendingTurn has not already been committed.
 */
export function commitCompletedTurn(
  conversationContext,
  expectedTurnsRef,
  pendingTurn,
  { text = '', code = null, executed = undefined, origin = 'cloud', timestamp = Date.now() } = {},
) {
  if (!conversationContext || !Array.isArray(conversationContext.turns)) return false;
  if (conversationContext.turns !== expectedTurnsRef) return false;
  if (!pendingTurn || pendingTurn.committed === true) return false;

  const safeOrigin = origin === 'local' ? 'local' : 'cloud';
  const userEntry = {
    role: 'user',
    text: pendingTurn.text,
    origin: safeOrigin,
    timestamp: pendingTurn.timestamp,
  };
  const assistantEntry = {
    role: 'assistant',
    text: String(text || ''),
    code: safeOrigin === 'local' ? null : (code ?? null),
    origin: safeOrigin,
    timestamp,
  };
  if (safeOrigin === 'local') {
    assistantEntry.executed = false;
  } else if (code && executed === false) {
    assistantEntry.executed = false;
  }

  conversationContext.turns.push(userEntry, assistantEntry);
  pendingTurn.committed = true;
  return true;
}

export function buildOpenAIMessageList({
  systemPrompt,
  committedTurns,
  userPrompt,
  images = [],
  maxHistoryEntries = 6,
  historyScope = 'cloud',
}) {
  const safeScope = historyScope === 'local' ? 'local' : 'cloud';
  const messages = [{ role: 'system', content: systemPrompt }];
  for (const turn of selectHistoryWindow(committedTurns, maxHistoryEntries, safeScope)) {
    let content = turn.text;
    if (turn.role === 'assistant' && turn.code) {
      content = `${turn.text}\n\`\`\`javascript\n${turn.code}\n\`\`\``;
      if (turn.executed === false) {
        content += `\n${PROPOSED_ONLY_NOTE}`;
      }
    }
    messages.push({
      role: turn.role === 'assistant' ? 'assistant' : 'user',
      content,
    });
  }

  if (Array.isArray(images) && images.length > 0) {
    const parts = images.map((img) => ({
      type: 'image_url',
      image_url: { url: img.dataUrl, detail: 'high' },
    }));
    const manifest = formatVisualInputManifest(images);
    if (manifest) {
      parts.push({ type: 'text', text: `${manifest}\n\n${userPrompt}` });
    } else {
      parts.push({ type: 'text', text: userPrompt });
    }
    messages.push({ role: 'user', content: parts });
  } else {
    messages.push({ role: 'user', content: userPrompt });
  }
  return messages;
}
