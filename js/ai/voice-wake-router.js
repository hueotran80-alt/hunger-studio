/**
 * @file voice-wake-router.js
 * @description Basic Push-To-Talk (PTT) Voice Coordinator for In-App AI Copilot Agent.
 * Zero STEM/Tutor routing, zero hidden background auto-mic activation.
 * Mic activates ONLY on explicit user gesture (PTT button or Alt+Shift+V).
 */

export const COPILOT_WAKE_WORDS = Object.freeze([
  'ai copilot ơi',
  'copilot ơi',
  'co pilot ơi',
  'cô pilot ơi',
  'hey copilot',
  'trợ lý ơi',
  'ai ơi',
]);

const LEADING_CREATION_RE = /^(?:hãy\s+)?(?:tạo|vẽ|dựng|xây|thêm|làm\s+một|create|build|make|add|generate|design)\b/i;

const QUICK_COMMAND_RULES = Object.freeze([
  { command: 'stop_generation', re: /^(?:dừng(?:\s+lại)?|ngừng(?:\s+lại)?|ngưng(?:\s+lại)?|tạm\s+dừng|thôi|stop(?:\s+generating)?|cancel|abort)(?:\s+(?:nhé|đi|giúp|giùm|ngay|luôn|please|now))?$/i },
  { command: 'undo_last', re: /^(?:hoàn\s+tác(?:\s+lại)?|quay\s+lại\s+trước|hủy\s+bước\s+vừa\s+rồi|undo(?:\s+last)?)(?:\s+(?:nhé|đi|giúp|giùm|ngay|luôn|please|now))?$/i },
  { command: 'open_copilot', re: /^(?:mở|bật|hiện|gọi)\s+(?:ai\s+)?copilot(?:\s+(?:lên|ra|nhé|đi|giúp|please))?$/i },
  { command: 'close_copilot', re: /^(?:đóng|ẩn|tắt)\s+(?:ai\s+)?copilot(?:\s+(?:đi|nhé|giúp|please))?$/i },
]);

function matchWakePhrase(rawText, phrases = []) {
  const raw = String(rawText || '').trim();
  if (!raw || !Array.isArray(phrases) || !phrases.length) return null;
  const lower = raw.toLowerCase();
  for (const phrase of phrases) {
    const p = String(phrase || '').trim().toLowerCase();
    if (!p) continue;
    const idx = lower.indexOf(p);
    if (idx !== -1) {
      const after = raw.slice(idx + p.length).replace(/^[\s,.:;!?-]+/, '').trim();
      return { matched: true, wakeWord: phrase, wakeOnly: after.length === 0, query: after };
    }
  }
  return null;
}

function matchLeadingBarePrefix(text, prefixes) {
  const raw = String(text || '').trim();
  const lower = raw.toLowerCase();
  for (const p of prefixes) {
    if (lower === p) return { matched: true, wakeWord: p, query: '', wakeOnly: true };
    const re = new RegExp(`^${p}(?:[\\s,.:;!?-]+|$)`, 'i');
    const m = raw.match(re);
    if (m) {
      const rest = raw.slice(m[0].length).trim();
      return { matched: true, wakeWord: p, query: rest, wakeOnly: rest.length === 0 };
    }
  }
  return null;
}

/**
 * Parses short unambiguous Copilot PTT control commands (open/close/stop/undo).
 * Returns null for modeling/editing prompts or removed legacy STEM commands.
 */
export function parseQuickVoiceCommand(text) {
  const clean = String(text || '')
    .trim()
    .replace(/^[.,!?;:\s-]+|[.,!?;:\s-]+$/g, '');
  if (!clean || clean.length > 52) return null;
  if (LEADING_CREATION_RE.test(clean)) return null;

  for (const rule of QUICK_COMMAND_RULES) {
    if (rule.re.test(clean)) return rule.command;
  }
  return null;
}

/**
 * Routes a voice or text utterance strictly to Copilot (`copilot` or `command` or `ignore`).
 * Never routes to removed STEM/Tutor targets.
 */
export function routeVoiceUtterance(rawText, options = {}) {
  const raw = String(rawText || '').trim();
  if (!raw) {
    return { target: 'ignore', wakeOnly: false, query: '', wakeWord: '', command: null, raw };
  }

  const requireWakeWord = options.requireWakeWord !== false;

  const copilotMatch = matchWakePhrase(raw, COPILOT_WAKE_WORDS)
    || matchLeadingBarePrefix(raw, ['copilot', 'ai copilot']);
  if (copilotMatch && copilotMatch.matched) {
    const cmd = copilotMatch.query ? parseQuickVoiceCommand(copilotMatch.query) : null;
    if (cmd) {
      return {
        target: 'command',
        command: cmd,
        preferredAssistant: 'copilot',
        wakeWord: copilotMatch.wakeWord,
        wakeOnly: false,
        query: copilotMatch.query,
        raw,
      };
    }
    return {
      target: 'copilot',
      command: null,
      wakeWord: copilotMatch.wakeWord,
      wakeOnly: copilotMatch.wakeOnly,
      query: copilotMatch.query,
      raw,
    };
  }

  const directCmd = parseQuickVoiceCommand(raw);
  if (directCmd && !requireWakeWord) {
    return {
      target: 'command',
      command: directCmd,
      preferredAssistant: 'copilot',
      wakeWord: '',
      wakeOnly: false,
      query: raw,
      raw,
    };
  }

  if (!requireWakeWord) {
    return {
      target: 'copilot',
      command: null,
      wakeWord: '',
      wakeOnly: false,
      query: raw,
      raw,
    };
  }

  return { target: 'ignore', wakeOnly: false, query: '', wakeWord: '', command: null, raw };
}

class PttVoiceSession {
  constructor(opts = {}) {
    this.lang = opts.lang || 'vi-VN';
    this.recognitionFactory = typeof opts.recognitionFactory === 'function' ? opts.recognitionFactory : null;
    this.onTranscript = opts.onTranscript || null;
    this.onSubmit = opts.onSubmit || null;
    this.onStateChange = opts.onStateChange || null;
    this.onError = opts.onError || null;
    this.recognition = null;
    this.isActive = false;
    this.state = 'idle';
  }

  static isSupported(scope = typeof window !== 'undefined' ? window : null) {
    return Boolean(scope && (scope.SpeechRecognition || scope.webkitSpeechRecognition));
  }

  _detachRecognition(rec) {
    if (!rec) return;
    try { rec.onresult = null; } catch (_) {}
    try { rec.onerror = null; } catch (_) {}
    try { rec.onend = null; } catch (_) {}
  }

  start() {
    if (this.isActive) return true;
    const SR = this.recognitionFactory
      ? null
      : (typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null);
    if (!this.recognitionFactory && !SR) {
      this.state = 'error';
      this.onStateChange?.();
      return false;
    }
    try {
      const rec = this.recognitionFactory ? this.recognitionFactory() : new SR();
      rec.lang = this.lang;
      rec.continuous = false;
      rec.interimResults = true;
      rec.onresult = (ev) => {
        if (this.recognition !== rec || !this.isActive || !ev?.results) return;
        let finalTxt = '';
        let interimTxt = '';
        for (let i = ev.resultIndex || 0; i < ev.results.length; i += 1) {
          const r = ev.results[i];
          const t = String(r?.[0]?.transcript || '').trim();
          if (!t) continue;
          if (r.isFinal) finalTxt += (finalTxt ? ' ' : '') + t;
          else interimTxt += (interimTxt ? ' ' : '') + t;
        }
        if (interimTxt) this.onTranscript?.({ text: interimTxt, isFinal: false });
        if (finalTxt) {
          this.stop();
          this.onSubmit?.({ text: finalTxt, isFinal: true });
        }
      };
      rec.onerror = (err) => {
        if (this.recognition !== rec) return;
        this._detachRecognition(rec);
        this.recognition = null;
        this.state = 'error';
        this.isActive = false;
        try { rec.stop?.(); } catch (_) {}
        this.onError?.(err);
        this.onStateChange?.();
      };
      rec.onend = () => {
        if (this.recognition !== rec) return;
        this._detachRecognition(rec);
        this.recognition = null;
        this.isActive = false;
        if (this.state !== 'error') this.state = 'idle';
        this.onStateChange?.();
      };
      this.recognition = rec;
      this.isActive = true;
      this.state = 'listening';
      rec.start();
      this.onStateChange?.();
      return true;
    } catch (err) {
      this._detachRecognition(this.recognition);
      this.state = 'error';
      this.isActive = false;
      this.recognition = null;
      this.onError?.(err);
      this.onStateChange?.();
      return false;
    }
  }

  stop() {
    const rec = this.recognition;
    this.recognition = null;
    this.isActive = false;
    this.state = 'idle';
    if (rec) {
      this._detachRecognition(rec);
      try { rec.stop?.(); } catch (_) {}
    }
    this.onStateChange?.();
  }
}

export class VoiceWakeCoordinator {
  constructor(options = {}) {
    this.lang = options.lang || 'vi-VN';
    this.mode = 'idle';
    this.wakeEnabled = false;
    this.autoWakePendingGesture = false;
    this.lastTranscript = '';
    this._listeners = new Set();
    this._handlers = {};
    this._beforeStart = null;
    this._disposed = false;

    this.session = new PttVoiceSession({
      lang: this.lang,
      recognitionFactory: options.recognitionFactory || null,
      onTranscript: ({ text }) => {
        this.lastTranscript = String(text || '');
        this._notify();
      },
      onSubmit: ({ text }) => {
        this.lastTranscript = String(text || '');
        this.mode = 'idle';
        this._notify();
        this._dispatchUtterance(this.lastTranscript);
      },
      onStateChange: () => {
        if (!this.session.isActive && this.mode === 'copilot') {
          this.mode = 'idle';
        }
        this._notify();
      },
      onError: () => {
        this.mode = 'idle';
        this._notify();
      },
    });
  }

  setLang(lang) {
    if (typeof lang === 'string' && lang.trim()) {
      this.lang = lang.trim();
      this.session.lang = this.lang;
    }
  }

  setHandlers(handlers = {}) {
    if (handlers && typeof handlers === 'object') {
      this._handlers = { ...this._handlers, ...handlers };
    }
  }

  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  getSnapshot() {
    return {
      mode: this.mode,
      isActive: Boolean(this.session.isActive),
      wakeEnabled: false,
      autoWakePendingGesture: false,
      lastTranscript: this.lastTranscript,
      lang: this.lang,
      supported: Boolean(this.session.recognitionFactory || PttVoiceSession.isSupported()),
      state: this.session.state,
    };
  }

  _notify() {
    const snap = this.getSnapshot();
    for (const fn of [...this._listeners]) {
      try { fn(snap); } catch (_) {}
    }
  }

  _dispatchUtterance(rawText) {
    const decision = routeVoiceUtterance(rawText, { requireWakeWord: false });
    if (decision.target === 'command') {
      try {
        this._handlers.onCopilotCommand?.(decision);
      } catch (_) {}
      return decision;
    }
    if (decision.target === 'copilot') {
      if (decision.wakeOnly) {
        try { this._handlers.onCopilotWakeOnly?.(decision); } catch (_) {}
      } else if (decision.query) {
        try { this._handlers.onCopilotQuery?.(decision); } catch (_) {}
      }
      return decision;
    }
    return decision;
  }

  setBeforeStartHook(fn) {
    this._beforeStart = typeof fn === 'function' ? fn : null;
  }

  /** Explicit Push-To-Talk start (never auto-invoked on background gestures). */
  startPtt() {
    if (this._disposed) return false;
    try {
      if (this._beforeStart?.() === false) {
        this.mode = 'idle';
        this._notify();
        return false;
      }
    } catch (_) {
      this.mode = 'idle';
      this._notify();
      return false;
    }
    this.mode = 'copilot';
    this.lastTranscript = '';
    const started = this.session.start();
    if (!started) this.mode = 'idle';
    this._notify();
    return started;
  }

  stopPtt() {
    this.mode = 'idle';
    this.session.stop();
    this._notify();
  }

  togglePtt() {
    if (this.session.isActive) {
      this.stopPtt();
      return false;
    }
    return this.startPtt();
  }

  /** Backward-compatible aliases routed strictly to explicit PTT. */
  toggleDirectMode() { return this.togglePtt(); }
  toggleWakeMode() { return this.togglePtt(); }
  stopAll() { this.stopPtt(); }

  /** Disabled in Track 4.3.4 Basic PTT: never silently arm background microphone listeners. */
  armAutoStartOnGesture() { return false; }
  maybeAutoStartOnAssistantOpen() { return false; }

  dispose() {
    this._disposed = true;
    this.stopPtt();
    this._listeners.clear();
    this._handlers = {};
  }
}

let sharedCoordinator = null;

export function getSharedVoiceCoordinator(options = {}) {
  if (!sharedCoordinator) {
    sharedCoordinator = new VoiceWakeCoordinator(options);
  } else if (options.lang) {
    sharedCoordinator.setLang(options.lang);
  }
  return sharedCoordinator;
}
