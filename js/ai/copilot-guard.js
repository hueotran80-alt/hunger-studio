/**
 * Copilot Guard — quét tĩnh bảo vệ trước khi nạp mã AI vào Worker cách ly:
 * chặn truy cập backend/storage/DOM khung app/điều hướng/eval/Function/import động.
 */

/** Luật cấm: `raw: true` = quét trên code còn chuỗi (để bắt URL /api/). */
export const COPILOT_DENY_RULES = [
  { id: 'network.fetch', label: 'gọi mạng (fetch)', re: /\bfetch\s*\(/ },
  { id: 'network.xhr', label: 'XMLHttpRequest', re: /\bXMLHttpRequest\b/ },
  { id: 'network.websocket', label: 'WebSocket', re: /\bWebSocket\b/ },
  { id: 'network.webtransport', label: 'WebTransport', re: /\bWebTransport\b/ },
  { id: 'network.eventsource', label: 'EventSource', re: /\bEventSource\b/ },
  { id: 'network.beacon', label: 'sendBeacon', re: /\bsendBeacon\b/ },
  { id: 'storage.local', label: 'localStorage', re: /\blocalStorage\b/ },
  { id: 'storage.session', label: 'sessionStorage', re: /\bsessionStorage\b/ },
  { id: 'storage.idb', label: 'indexedDB', re: /\bindexedDB\b/ },
  { id: 'storage.caches', label: 'CacheStorage', re: /\bcaches\s*\./ },
  { id: 'storage.cookiestore', label: 'cookieStore', re: /\bcookieStore\b/ },
  { id: 'storage.opfs', label: 'OPFS / FileSystem / Worker', re: /\b(?:showDirectoryPicker|showOpenFilePicker|showSaveFilePicker|BroadcastChannel|MessageChannel|Worker|SharedWorker|ServiceWorker)\b|\.\s*storage\s*\.\s*getDirectory\b/ },
  { id: 'storage.cookie', label: 'document.cookie', re: /\bdocument\s*\.\s*cookie\b/ },
  { id: 'dom.write', label: 'document.write', re: /\bdocument\s*\.\s*(?:write|writeln)\b/ },
  { id: 'dom.body', label: 'sửa DOM khung app', re: /\bdocument\s*\.\s*(?:body|documentElement)\b/ },
  { id: 'dom.script', label: 'chèn script/iframe', re: /\bcreateElement\s*\(\s*['"](?:script|iframe|link)['"]/ },
  {
    id: 'window.danger',
    label: 'truy cập window nguy hiểm',
    re: /\bwindow\s*\.\s*(?:location|open|close|print|stop|history|postMessage|parent|top|opener|frames|localStorage|sessionStorage|indexedDB|fetch|document)\b/
  },
  { id: 'nav.location', label: 'điều hướng location', re: /\blocation\s*\.\s*(?:href|assign|replace|reload)\b/ },
  { id: 'nav.history', label: 'sửa history', re: /\bhistory\s*\.\s*(?:pushState|replaceState|go|back)\b/ },
  { id: 'nav.navigator', label: 'navigator.*', re: /\bnavigator\s*\./ },
  { id: 'code.eval', label: 'eval', re: /\beval\s*\(/ },
  { id: 'code.function', label: 'new Function', re: /\bnew\s+Function\b|\bFunction\s*\(\s*['"`]/ },
  { id: 'code.import', label: 'import động', re: /\bimport\s*\(|\bimportScripts\s*\(/ },
  { id: 'code.require', label: 'require()', re: /\brequire\s*\(/ },
  { id: 'code.ctor', label: 'truy cập .constructor', re: /\.\s*constructor\b/ },
  { id: 'code.proto', label: 'prototype / Proxy escape', re: /__proto__|\bnew\s+Proxy\b|\bObject\s*\.\s*(?:getPrototypeOf|setPrototypeOf|defineProperty)\b/ },
  { id: 'code.reflect', label: 'Reflect.*', re: /\bReflect\s*\./ },
  { id: 'api.endpoint', label: 'gọi API backend', re: /\/api\//, raw: true },
  { id: 'bridge.escape', label: 'thoát qua bridge nội bộ', re: /\b(?:studioBridge|bridgeHub|bridge_hub)\b/ }
];

/** Tên global bị chặn trong Worker thực thi mã AI. */
export const SANDBOX_DENIED_GLOBALS = Object.freeze([
  'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'localStorage', 'sessionStorage',
  'indexedDB', 'caches', 'cookieStore', 'navigator', 'location', 'history', 'globalThis', 'self', 'top',
  'parent', 'opener', 'frames', 'Function', 'eval', 'require', 'module', 'process',
  'Worker', 'SharedWorker', 'ServiceWorker', 'BroadcastChannel', 'MessageChannel', 'MessagePort',
  'importScripts', 'postMessage', 'open', 'close', 'Reflect', 'Proxy', 'Blob', 'File', 'FileReader',
  'SharedArrayBuffer', 'Atomics', 'showDirectoryPicker', 'showOpenFilePicker', 'showSaveFilePicker'
]);

/** Bỏ comment, giữ nguyên chuỗi (dùng cho luật `raw`). */
export function stripComments(code) {
  return String(code || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1 ');
}

/** Bỏ comment + thay nội dung chuỗi/template bằng rỗng (dùng cho luật định danh). */
export function stripStrings(code) {
  return stripComments(code)
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
    .replace(/`(?:[^`\\]|\\.)*`/g, '``');
}

/**
 * Quét code AI trước khi thực thi.
 * @returns {{ok: boolean, violations: Array<{id: string, label: string, match: string}>}}
 */
export function scanGeneratedCode(code) {
  const noComments = stripComments(code);
  const noStrings = stripStrings(code);
  const violations = [];
  for (const rule of COPILOT_DENY_RULES) {
    const target = rule.raw ? noComments : noStrings;
    const match = target.match(rule.re);
    if (match) {
      violations.push({ id: rule.id, label: rule.label, match: String(match[0]).trim().slice(0, 80) });
    }
  }
  return { ok: violations.length === 0, violations };
}

/** Câu thông báo thân thiện khi code bị chặn. */
export function describeViolations(violations = []) {
  const labels = [...new Set(violations.map((v) => v.label))];
  return labels.length ? labels.join(', ') : 'hành vi bị chặn';
}
