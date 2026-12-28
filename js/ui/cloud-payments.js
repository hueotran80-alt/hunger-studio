import { getLang, t } from '../core/i18n.js';
import { telemetry } from '../core/telemetry.js';
import { COST_LABELS, formatVnd, formatDate } from './cloud-format.js';

export const cloudPaymentsMethods = {
  _renderCredits() {
    const credits = Number(this.me?.user?.credits || 0);
    const freeMode = !!this.status?.freeMode || (
      Number(this.status?.costs?.save_project ?? 1) === 0 &&
      Number(this.status?.costs?.upload_asset ?? 5) === 0
    );
    this._els.balance.textContent = freeMode ? (getLang() === 'vi' ? 'Miễn phí' : 'Free') : credits.toLocaleString(getLang() === 'vi' ? 'vi-VN' : 'en-US');
    const costs = this.status?.costs || {};
    this._els.costs.textContent = freeMode
      ? t('panel.free')
      : Object.entries(costs).map(([key, value]) => `${COST_LABELS[key] || key}: ${value}`).join(' · ');
    const plans = this.status?.plans || [];
    const providers = this.status?.providers || this.status?.billing || {};
    this._els.plans.innerHTML = '';
    for (const plan of plans) {
      const card = document.createElement('div');
      card.className = 'cp-plan';
      const head = document.createElement('div');
      head.className = 'cp-row between';
      const title = document.createElement('h4');
      title.textContent = plan.label;
      head.appendChild(title);
      if (plan.badge) {
        const badge = document.createElement('span');
        badge.className = 'cp-badge';
        badge.textContent = plan.badge;
        head.appendChild(badge);
      }
      const price = document.createElement('div');
      price.className = 'cp-price';
      price.textContent = formatVnd(plan.priceVnd);
      const amount = document.createElement('div');
      amount.className = 'cp-muted';
      amount.textContent = `+${Number(plan.credits).toLocaleString(getLang() === 'vi' ? 'vi-VN' : 'en-US')} credit`;
      const actions = document.createElement('div');
      actions.className = 'cp-actions';
      if (providers.sepay) {
        const button = document.createElement('button');
        button.className = 'cp-btn primary';
        button.type = 'button';
        button.dataset.buyPlan = plan.id;
        button.dataset.buyProvider = 'sepay';
        button.textContent = 'VietQR';
        actions.appendChild(button);
      }
      if (providers.lemonsqueezy) {
        const button = document.createElement('button');
        button.className = 'cp-btn';
        button.type = 'button';
        button.dataset.buyPlan = plan.id;
        button.dataset.buyProvider = 'lemonsqueezy';
        button.textContent = 'LemonSqueezy';
        actions.appendChild(button);
      }
      if (!actions.children.length) {
        const note = document.createElement('div');
        note.className = 'cp-muted';
        note.textContent = 'No payment gateway configured.';
        actions.appendChild(note);
      }
      card.append(head, price, amount, actions);
      this._els.plans.appendChild(card);
    }
    this._renderLedger();
  },

  _renderLedger() {
    this._els.ledger.innerHTML = '';
    if (!this.ledger.length) {
      const empty = document.createElement('div');
      empty.className = 'cp-empty';
      empty.textContent = 'No credit transactions yet.';
      this._els.ledger.appendChild(empty);
      return;
    }
    for (const row of this.ledger) {
      const line = document.createElement('div');
      line.className = 'cp-ledger-row';
      const left = document.createElement('span');
      left.textContent = `${row.reason} · ${formatDate(row.createdAt)}`;
      const right = document.createElement('strong');
      right.textContent = `${row.delta > 0 ? '+' : ''}${row.delta}`;
      right.className = row.delta > 0 ? 'cp-good' : '';
      line.append(left, right);
      this._els.ledger.appendChild(line);
    }
  },

  _renderPaymentHistory() {
    this._els.payments.innerHTML = '';
    if (!this.payments?.length) return;
    for (const payment of this.payments.slice(0, 5)) {
      const item = document.createElement('div');
      item.className = 'cp-item';
      const name = document.createElement('div');
      name.className = 'cp-name';
      name.textContent = `${payment.code} · ${payment.planId} · ${payment.status}`;
      const meta = document.createElement('div');
      meta.className = 'cp-meta';
      meta.textContent = `${formatVnd(payment.amountVnd)} · +${payment.credits} credits · ${formatDate(payment.createdAt)}`;
      item.append(name, meta);
      this._els.payments.appendChild(item);
    }
  },

  async _loadPaymentHistory() {
    try {
      const result = await this.client.listPayments();
      this.payments = result.payments || [];
    } catch (_) {
      this.payments = [];
    }
  },
  async _buy(planId, provider) {
    this._setStatus('Creating payment…');
    telemetry.track('checkout_started', { planId, provider });
    const result = await this.client.checkout(planId, provider);
    this.pendingPaymentCode = result.payment.code;
    this._renderCheckout(result);
    this._setStatus('Awaiting payment…');
    this._startPolling(result.payment.code);
  },

  _renderCheckout(result) {
    const checkout = result.checkout || {};
    const payment = result.payment || {};
    const box = this._els.payment;
    box.innerHTML = '';
    const card = document.createElement('div');
    card.className = 'cp-pay';
    const title = document.createElement('div');
    title.className = 'cp-name';
    title.textContent = `Transaction ${payment.code} · ${formatVnd(payment.amountVnd)} · +${payment.credits} credits`;
    card.appendChild(title);

    if (checkout.type === 'vietqr') {
      const img = document.createElement('img');
      img.className = 'cp-qr';
      img.alt = 'VietQR Code';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = checkout.qrUrl;
      card.appendChild(img);
      const details = document.createElement('div');
      details.className = 'cp-muted';
      const expiryNote = checkout.expiresAt ? `\nExpires at: ${formatDate(checkout.expiresAt)}` : '';
      details.textContent =
        `${checkout.bank} · ${checkout.account} · ${checkout.holder}\n` +
        `Amount: ${formatVnd(checkout.amountVnd)}\nReference: ${checkout.transferContent}${expiryNote}`;
      details.style.whiteSpace = 'pre-wrap';
      card.appendChild(details);
      const actions = document.createElement('div');
      actions.className = 'cp-actions';
      const copy = document.createElement('button');
      copy.className = 'cp-btn';
      copy.type = 'button';
      copy.dataset.copyPayment = checkout.transferContent;
      copy.textContent = 'Copy Reference';
      actions.appendChild(copy);
      card.appendChild(actions);
    } else if (checkout.type === 'checkout_url') {
      const actions = document.createElement('div');
      actions.className = 'cp-actions';
      const open = document.createElement('button');
      open.className = 'cp-btn primary';
      open.type = 'button';
      open.textContent = 'Open Checkout Page';
      open.addEventListener('click', () => window.open(checkout.checkoutUrl, '_blank', 'noopener'));
      actions.appendChild(open);
      card.appendChild(actions);
    } else {
      const note = document.createElement('div');
      note.className = 'cp-muted';
      note.textContent = 'No payment details available.';
      card.appendChild(note);
    }

    if (this.status?.devLogin) {
      const actions = document.createElement('div');
      actions.className = 'cp-actions';
      const simulate = document.createElement('button');
      simulate.className = 'cp-btn';
      simulate.type = 'button';
      simulate.dataset.simulate = payment.code;
      simulate.textContent = 'Simulate Payment (dev)';
      actions.appendChild(simulate);
      card.appendChild(actions);
    }
    box.appendChild(card);
  },

  _startPolling(code) {
    this._stopPolling();
    if (!code) return;
    this.pollTimer = setInterval(() => {
      this._pollPayment(code).catch(() => {});
    }, 3000);
  },

  _stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  },

  async _pollPayment(code) {
    if (!this.client.isSignedIn()) return;
    const result = await this.client.getPayment(code);
    // Clearing the interval cannot cancel a request already in flight.
    if (this.pendingPaymentCode !== code || !this.client.isSignedIn()) return;
    const payment = result.payment;
    if (payment.status === 'paid') {
      this._stopPolling();
      this.pendingPaymentCode = '';
      telemetry.track('payment_completed', {
        planId: payment.planId || '',
        provider: payment.provider || '',
        credits: Number(payment.credits || 0),
        amountVnd: Number(payment.amountVnd || 0),
      });
      this._setStatus(`Payment received · ${result.credits} credits.`, 'ok');
      await this.refreshAll();
    } else if (payment.status === 'expired') {
      this._stopPolling();
      this.pendingPaymentCode = '';
      telemetry.track('payment_expired', { planId: payment.planId || '', provider: payment.provider || '' });
      this._setStatus(`Transaction ${code} expired — select a plan above to create a new order.`, 'err');
    } else if (payment.status === 'refunded') {
      this._stopPolling();
      this.pendingPaymentCode = '';
      this._setStatus(`Transaction ${code} was refunded.`, 'err');
      await this.refreshAll();
    } else if (payment.status === 'underpaid') {
      this._stopPolling();
      this._setStatus('Underpaid transaction — please contact support.', 'err');
    }
  },

  async _simulate(code) {
    const result = await this.client.simulatePayment(code);
    this._setStatus(`Simulated payment · ${result.credits} credits.`, 'ok');
    this._stopPolling();
    this.pendingPaymentCode = '';
    await this.refreshAll();
  },

  async _resumePayment(code) {
    try {
      const result = await this.client.getPayment(code);
      if (this.pendingPaymentCode !== code || !this.client.isSignedIn()) return;
      const payment = result.payment;
      if (payment.status === 'paid') {
        this.pendingPaymentCode = '';
        this._setStatus(`Transaction ${code} is already paid.`, 'ok');
        await this.refreshAll();
        return;
      }
      if (payment.status === 'expired') {
        this.pendingPaymentCode = '';
        this._setStatus(`Transaction ${code} expired — create a new order to top up.`, 'err');
        return;
      }
      if (payment.status === 'refunded') {
        this.pendingPaymentCode = '';
        this._setStatus(`Transaction ${code} was refunded.`, 'err');
        return;
      }
      if (payment.status === 'underpaid') {
        this._setStatus(`Transaction ${code} was underpaid.`, 'err');
        return;
      }
      const box = this._els.payment;
      box.innerHTML = '';
      const card = document.createElement('div');
      card.className = 'cp-pay';
      const title = document.createElement('div');
      title.className = 'cp-name';
      title.textContent = `Awaiting payment ${payment.code} · ${formatVnd(payment.amountVnd)}`;
      card.appendChild(title);
      if (this.status?.devLogin) {
        const actions = document.createElement('div');
        actions.className = 'cp-actions';
        const simulate = document.createElement('button');
        simulate.className = 'cp-btn';
        simulate.type = 'button';
        simulate.dataset.simulate = payment.code;
        simulate.textContent = 'Simulate Payment (dev)';
        actions.appendChild(simulate);
        card.appendChild(actions);
      }
      box.appendChild(card);
      this._startPolling(code);
    } catch (error) {
      if (this.pendingPaymentCode !== code || !this.client.isSignedIn()) return;
      this._setStatus(error.message, 'err');
    }
  },

  async _copyText(text, label = 'Transfer reference') {
    try {
      await navigator.clipboard.writeText(text);
      this._setStatus(`${label} copied.`, 'ok');
    } catch (_) {
      this._setStatus(`${label}: ${text}`, '');
    }
  },
};
