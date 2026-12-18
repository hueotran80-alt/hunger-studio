/**
 * Independent hardcoded Ground-Truth Inventory for Track 4.3.0 / 4.3.0.1 (35 probes).
 * Never derived dynamically from runtime probe lists.
 */

export const EXPECTED_TRACK430_SSE_INVENTORY = Object.freeze([
  { id: 'SSE-FRM-01', phase: '4.3.0', suite: 'sse', category: 'sse_framing', classification: 'runtime', expectRed: false },
  { id: 'SSE-FRM-02', phase: '4.3.0', suite: 'sse', category: 'sse_framing', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-FRM-03', phase: '4.3.0', suite: 'sse', category: 'sse_framing', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-FRM-04', phase: '4.3.0', suite: 'sse', category: 'sse_framing', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-FRM-05a', phase: '4.3.0', suite: 'sse', category: 'sse_framing', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-FRM-05b', phase: '4.3.0', suite: 'sse', category: 'sse_framing', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-FRM-06', phase: '4.3.0', suite: 'sse', category: 'sse_framing', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-FRM-07', phase: '4.3.0', suite: 'sse', category: 'sse_framing', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-FRM-08', phase: '4.3.0', suite: 'sse', category: 'sse_framing', classification: 'characterization-only', expectRed: false },

  { id: 'SSE-PRV-01', phase: '4.3.0', suite: 'sse', category: 'provider_contract', classification: 'runtime', expectRed: false },
  { id: 'SSE-PRV-02', phase: '4.3.0', suite: 'sse', category: 'provider_contract', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-PRV-03', phase: '4.3.0', suite: 'sse', category: 'provider_contract', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-PRV-04', phase: '4.3.0', suite: 'sse', category: 'provider_contract', classification: 'runtime', expectRed: false },
  { id: 'SSE-PRV-05a', phase: '4.3.0', suite: 'sse', category: 'provider_contract', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-PRV-05b', phase: '4.3.0', suite: 'sse', category: 'provider_contract', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-PRV-05c', phase: '4.3.0', suite: 'sse', category: 'provider_contract', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-PRV-05d', phase: '4.3.0', suite: 'sse', category: 'provider_contract', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-PRV-05e', phase: '4.3.0', suite: 'sse', category: 'provider_contract', classification: 'characterization-only', expectRed: false },
  { id: 'SSE-PRV-06', phase: '4.3.0', suite: 'sse', category: 'abort_lifecycle', classification: 'characterization-only', expectRed: false },

  { id: 'SSE-ABT-01a', phase: '4.3.0', suite: 'sse', category: 'abort_lifecycle', classification: 'runtime', expectRed: false },
  { id: 'SSE-ABT-01b', phase: '4.3.0', suite: 'sse', category: 'abort_lifecycle', classification: 'runtime', expectRed: false },
  { id: 'SSE-ABT-01c', phase: '4.3.0', suite: 'sse', category: 'abort_lifecycle', classification: 'preventive', expectRed: false },
  { id: 'SSE-ABT-02', phase: '4.3.0', suite: 'sse', category: 'abort_lifecycle', classification: 'runtime', expectRed: false },
  { id: 'SSE-HTTP-01', phase: '4.3.0', suite: 'sse', category: 'http_fallback', classification: 'runtime', expectRed: false },
]);

export const EXPECTED_TRACK430_CHAT_INVENTORY = Object.freeze([
  { id: 'CHAT-SSE-01', phase: '4.3.0', suite: 'chat', category: 'sse_positive_control', classification: 'runtime', expectRed: false },
  { id: 'CHAT-SSE-02', phase: '4.3.0', suite: 'chat', category: 'integration_bug', classification: 'characterization-only', expectRed: false },
  { id: 'CHAT-ISO-01', phase: '4.3.0', suite: 'chat', category: 'chat_isolation', classification: 'runtime', expectRed: false },
  { id: 'CHAT-ISO-02', phase: '4.3.0', suite: 'chat', category: 'chat_isolation', classification: 'runtime', expectRed: false },
  { id: 'CHAT-MCP-01', phase: '4.3.0', suite: 'chat', category: 'mcp_isolation', classification: 'runtime', expectRed: false },
  { id: 'CHAT-CONC-01a', phase: '4.3.0', suite: 'chat', category: 'concurrency_lifecycle', classification: 'runtime', expectRed: false },
  { id: 'CHAT-CONC-01b', phase: '4.3.0', suite: 'chat', category: 'concurrency_lifecycle', classification: 'preventive', expectRed: false },
  { id: 'CHAT-CONC-02', phase: '4.3.0', suite: 'chat', category: 'preventive', classification: 'preventive', expectRed: false },
  { id: 'POS-CTRL-01', phase: '4.3.0', suite: 'chat', category: 'positive_control', classification: 'runtime', expectRed: false },
  { id: 'POS-CTRL-02', phase: '4.3.0', suite: 'chat', category: 'positive_control', classification: 'runtime', expectRed: false },
  { id: 'STAT-SKILL-01', phase: '4.3.0', suite: 'chat', category: 'static_only', classification: 'static', expectRed: false },
]);

export const EXPECTED_TRACK430_ALL_INVENTORY = Object.freeze([
  ...EXPECTED_TRACK430_SSE_INVENTORY,
  ...EXPECTED_TRACK430_CHAT_INVENTORY,
]);
