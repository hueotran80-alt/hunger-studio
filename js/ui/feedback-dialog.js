import { showPanel, hidePanel } from './panel-host.js';
/**
 * File: js/ui/feedback-dialog.js
 * Lightweight, lazy-loaded Beta Feedback & Bug Report modal for Hunger Motion / Studio.
 * Sends PII-free feedback to same-origin `POST /api/telemetry/feedback` (stored in DO SQLite).
 */

import { telemetry } from '../core/telemetry.js';
import { TELEMETRY_RELEASE } from '../core/version.js';
import { t, applyTranslations, onLangChange } from '../core/i18n.js';



export class FeedbackDialog {
  constructor(app) {
    this.app = app;
    this.rating = null;
    this.busy = false;
    this._els = null;
    this._build();
  }

  _build() {
    const backdrop = document.createElement('div');
    backdrop.className = 'fb-backdrop';
    backdrop.id = 'hunger-feedback-backdrop';
    backdrop.hidden = true;
    backdrop.innerHTML = `
      <div class="fb-card" role="dialog" aria-modal="true" aria-labelledby="fb-dialog-title">
        <div class="fb-head">
          <h3 class="fb-title" id="fb-dialog-title" data-i18n="fb.title">Beta Feedback &amp; Bug Report</h3>
          <button type="button" class="fb-close" id="fb-close" aria-label="Close">&times;</button>
        </div>
        <form id="fb-form">
          <div class="fb-body">
            <label class="fb-label">
              <span data-i18n="fb.category">Category</span>
              <select class="fb-select" id="fb-category">
                <option value="bug" data-i18n="fb.cat.bug">Bug report</option>
                <option value="mocap" data-i18n="fb.cat.mocap">Mocap / Tracking</option>
                <option value="export" data-i18n="fb.cat.export">GLB / Export</option>
                <option value="performance" data-i18n="fb.cat.performance">Performance / Load speed</option>
                <option value="feature" data-i18n="fb.cat.feature">Feature request</option>
                <option value="other" data-i18n="fb.cat.other">Other</option>
              </select>
            </label>
            <div class="fb-label">
              <span data-i18n="fb.ratingLabel">Experience rating (optional, 1 = poor, 5 = great)</span>
              <div class="fb-rating-row" id="fb-rating-row">
                <button type="button" class="fb-rate-btn" data-rating="1" aria-pressed="false">1</button>
                <button type="button" class="fb-rate-btn" data-rating="2" aria-pressed="false">2</button>
                <button type="button" class="fb-rate-btn" data-rating="3" aria-pressed="false">3</button>
                <button type="button" class="fb-rate-btn" data-rating="4" aria-pressed="false">4</button>
                <button type="button" class="fb-rate-btn" data-rating="5" aria-pressed="false">5</button>
              </div>
            </div>
            <label class="fb-label">
              <span data-i18n="fb.messageLabel">What happened or what should we improve?</span>
              <textarea class="fb-textarea" id="fb-message" maxlength="1500" required
                data-i18n-placeholder="fb.placeholder"
                placeholder="Describe the steps, video format, rig, or suggestion..."></textarea>
            </label>
            <div class="fb-meta" id="fb-meta"></div>
            <div class="fb-status" id="fb-status" aria-live="polite"></div>
          </div>
          <div class="fb-foot">
            <button type="button" class="fb-btn" id="fb-cancel" data-i18n="fb.cancel">Cancel</button>
            <button type="submit" class="fb-btn primary" id="fb-submit" data-i18n="fb.submit">Send Feedback</button>
          </div>
        </form>
      </div>
    `;
    document.body.appendChild(backdrop);
    applyTranslations(backdrop);
    this._unsubLang = onLangChange(() => applyTranslations(backdrop));

    this._els = {
      backdrop,
      form: backdrop.querySelector('#fb-form'),
      category: backdrop.querySelector('#fb-category'),
      ratingButtons: Array.from(backdrop.querySelectorAll('.fb-rate-btn')),
      message: backdrop.querySelector('#fb-message'),
      meta: backdrop.querySelector('#fb-meta'),
      status: backdrop.querySelector('#fb-status'),
      submit: backdrop.querySelector('#fb-submit'),
      cancel: backdrop.querySelector('#fb-cancel'),
      close: backdrop.querySelector('#fb-close'),
    };

    const close = () => this.close();
    this._els.close.addEventListener('click', close);
    this._els.cancel.addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });

    for (const btn of this._els.ratingButtons) {
      btn.addEventListener('click', () => {
        const val = Number.parseInt(btn.dataset.rating || '', 10);
        this.rating = this.rating === val ? null : val;
        this._syncRatingButtons();
      });
    }

    this._els.form.addEventListener('submit', (e) => {
      e.preventDefault();
      this._submit();
    });
  }

  _syncRatingButtons() {
    for (const btn of this._els.ratingButtons) {
      const val = Number.parseInt(btn.dataset.rating || '', 10);
      btn.setAttribute('aria-pressed', this.rating === val ? 'true' : 'false');
    }
  }

  _getContext() {
    const workspace = String(this.app?.currentWorkspace || telemetry.workspace || 'motion');
    const templateId = String(this.app?.mocapUI?._activeTemplateId || '');
    const release = String(telemetry.release || TELEMETRY_RELEASE);
    const sessionId = String(telemetry.sessionId || '');
    return { workspace, templateId, release, sessionId };
  }

  open(defaultCategory = '') {
    if (defaultCategory && this._els.category) {
      this._els.category.value = defaultCategory;
    }
    const ctx = this._getContext();
    applyTranslations(this._els.backdrop);
    this._els.meta.textContent =
      `workspace=${ctx.workspace}${ctx.templateId ? `, template=${ctx.templateId}` : ''}, release=${ctx.release}. ${t('fb.contextNote')}`;
    this._els.status.textContent = '';
    this._els.status.className = 'fb-status';
    showPanel(this._els.backdrop, () => this.close(), 'feedback');
    this._els.message.focus();
  }

  close() {
    hidePanel(this._els?.backdrop);
  }

  async _submit() {
    if (this.busy) return;
    const message = String(this._els.message.value || '').trim();
    if (message.length < 3) {
      this._els.status.textContent = t('fb.minChars');
      this._els.status.className = 'fb-status err';
      return;
    }
    const category = String(this._els.category.value || 'bug');
    const ctx = this._getContext();
    this.busy = true;
    this._els.submit.disabled = true;
    this._els.status.textContent = t('fb.sending');
    this._els.status.className = 'fb-status';
    try {
      const resp = await fetch('/api/telemetry/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category,
          rating: this.rating,
          message,
          workspace: ctx.workspace,
          templateId: ctx.templateId,
          release: ctx.release,
          sessionId: ctx.sessionId,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.ok) {
        const errMsg = json?.error?.message || json?.error || `HTTP ${resp.status}`;
        throw new Error(errMsg);
      }
      telemetry.track('beta_feedback_submitted', { category, rating: this.rating });
      this._els.message.value = '';
      this.rating = null;
      this._syncRatingButtons();
      this._els.status.textContent = t('fb.success');
      this._els.status.className = 'fb-status ok';
      setTimeout(() => this.close(), 1100);
    } catch (err) {
      this._els.status.textContent = `${t('fb.errorPrefix')} ${err?.message || err}`;
      this._els.status.className = 'fb-status err';
    } finally {
      this.busy = false;
      this._els.submit.disabled = false;
    }
  }
}
