// Cloud project and account lifecycle. View, community and payments share the same session.
import './panel-strings.js';
import { showPanel, hidePanel } from './panel-host.js';
import { applyTranslations, getLang, t } from '../core/i18n.js';
import { CloudApiError } from '../cloud/cloud-client.js';
import { mergeCommunityItems } from '../cloud/community-seed.js';
import { telemetry } from '../core/telemetry.js';
import { LOCAL_HOSTS, formatBytes, formatDate } from './cloud-format.js';
import { cloudViewMethods } from './cloud-view.js';
import { cloudCommunityMethods } from './cloud-community.js';
import { cloudPaymentsMethods } from './cloud-payments.js';

export class CloudPanel {
  constructor(app) {
    this.app = app;
    this.overlay = null;
    this.tab = 'account';
    this.status = null;
    this.me = null;
    this.projects = [];
    this.communityItems = [];
    this._commSourceFilter = 'all';
    this.ledger = [];
    this.payments = [];
    this.currentProjectId = '';
    this.pendingPaymentCode = '';
    this._pubThumbDataUrl = '';
    this._confirmDeleteKey = '';
    this.pollTimer = null;
    this.busy = false;
  }

  get client() {
    return this.app.cloud;
  }

  open(tab = 'account', options = {}) {
    if (!this.overlay) this._buildDom();
    this._resetDeleteState();
    applyTranslations(this.overlay);
    showPanel(this.overlay, () => this.close(), 'cloud');
    this.pendingPaymentCode = options.paymentCode || '';
    this._recoveryMode = Boolean(options.recoveryMode);
    if (this._els?.recoveryCard) {
      this._els.recoveryCard.hidden = !this._recoveryMode;
    }
    this._setTab(tab || 'account');
    this._setStatus('');
    this.refreshAll();
  }

  notice(text, tone = '') {
    if (!this.overlay) this._buildDom();
    this._setStatus(text, tone);
  }

  close() {
    if (!this.overlay) return;
    this._resetDeleteState();
    hidePanel(this.overlay);
    this._stopPolling();
  }

  destroy() {
    this.close();
    this._unsubLang?.();
    this.overlay?.remove();
    this.overlay = null;
  }

  _setTab(tab) {
    this.tab = tab;
    this.overlay.querySelectorAll('.cp-tab').forEach((button) => {
      button.classList.toggle('active', button.dataset.tab === tab);
    });
    this.overlay.querySelectorAll('[data-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.panel !== tab;
    });
  }

  _setStatus(text, tone = '') {
    if (!this._els) return;
    this._els.status.textContent = text || '';
    this._els.status.className = `cp-status${tone ? ` ${tone}` : ''}`;
  }

  _setBusy(busy) {
    this.busy = !!busy;
    if (!this.overlay) return;
    this.overlay.classList.toggle('cp-busy', this.busy);
  }

  async _run(action) {
    if (this.busy) return;
    this._setBusy(true);
    try {
      await action();
    } catch (error) {
      const message = error?.message || String(error);
      const hint = error instanceof CloudApiError && error.hint ? ` ${error.hint}` : '';
      this._setStatus(`${message}${hint}`, 'err');
    } finally {
      this._setBusy(false);
    }
  }

  _toast(text, type = 'success') {
    this._setStatus(text, type === 'error' ? 'err' : 'ok');
    try { this.app.exporter?.showToast?.(text, type); } catch (_) {}
  }

  async refreshAll() {
    if (!this.client) {
      this._setStatus('Missing CloudClient.', 'err');
      return;
    }
    this._setBusy(true);
    try {
      const status = await this.client.status();
      this.status = status;
      this._renderStatus();
      this._syncAuthProviderControls();
      if (!status.enabled) {
        this._showSetup(status);
        this.communityItems = mergeCommunityItems([], {
          category: this._els?.commFilterCat?.value || 'all',
          q: (this._els?.commSearch?.value || '').trim(),
          sourceFilter: this._commSourceFilter,
        });
        this._renderCommunity();
        return;
      }
      await this._loadCommunity();
      if (!this.client.isSignedIn()) {
        if (this.me) this._endAccountSession();
        else this._showSignedOut();
        return;
      }
      const [me, projects, credits] = await Promise.all([
        this.client.me(),
        this.client.listProjects(),
        this.client.credits()
      ]);
      this.me = me;
      this.projects = projects.projects || [];
      this.ledger = credits.ledger || [];
      await this._loadPaymentHistory();
      this._showSignedIn();
      this._renderAccount();
      this._renderProjects();
      this._renderCredits();
      this._renderPaymentHistory();
      this._syncCommunityPublishCard();
      if (this.pendingPaymentCode) {
        await this._resumePayment(this.pendingPaymentCode);
      }
    } catch (error) {
      if (error instanceof CloudApiError && (error.status === 401 || error.code === 'E_AUTH_REQUIRED')) {
        this.client.logout();
        this._endAccountSession();
        this._setStatus('Session expired.', 'err');
      } else {
        this._setStatus(error?.message || 'Failed to load Cloud.', 'err');
      }
    } finally {
      this._setBusy(false);
    }
  }

  _renderStatus() {
    const status = this.status || {};
    const provider = status.provider || 'disabled';
    this._els.provider.textContent = provider === 'local' ? 'Local · dev'
      : provider === 'supabase' ? 'Supabase' : 'Not configured';
    this._els.provider.classList.toggle('on', !!status.enabled);
  }

  _showSetup(status) {
    const vi = getLang() === 'vi';
    this._els.setup.hidden = false;
    this._els.auth.hidden = true;
    this._els.account.hidden = true;
    const rawErr = String(status?.error || '');
    const isHtmlOrHttpDump = /<!DOCTYPE|<html|<head|Error code:\s*404|File not found/i.test(rawErr);
    this._els.setupError.textContent = (!rawErr || isHtmlOrHttpDump)
      ? (vi
        ? 'Cloud Studio hiện đang ở chế độ ngoại tuyến trên phiên bản này.'
        : 'Cloud Studio is currently offline on this environment.')
      : rawErr;
    this._els.setupSteps.textContent = vi
      ? 'Bạn vẫn có thể dựng hình, chỉnh sửa vật liệu, gắn xương, chạy AI Mocap và lưu/mở tệp dự án (.blend.json / .wbs / .glb) hoàn toàn trên máy.\n\nKhi quản trị viên bật dịch vụ Cloud Sync, tài khoản và thư viện dự án trực tuyến sẽ khả dụng tại đây.'
      : 'You can continue modeling, shading, rigging, running AI Mocap, and saving/opening local project files (.blend.json / .wbs / .glb) with zero interruptions.\n\nOnce Cloud Sync is enabled for this deployment, sign-in and online projects will appear here.';
  }

  _syncAuthProviderControls() {
    const status = this.status || {};
    const supabase = !!status.supabase;
    const authProviders = status.authProviders || {};
    const showGoogle = supabase && authProviders.google !== false;
    const showGithub = supabase && authProviders.github !== false;
    if (this._els.sbOAuthGoogle) this._els.sbOAuthGoogle.hidden = !showGoogle;
    if (this._els.sbOAuthGithub) this._els.sbOAuthGithub.hidden = !showGithub;
    if (this._els.oauthRow) this._els.oauthRow.hidden = !(showGoogle || showGithub);
    if (this._els.sbReset) this._els.sbReset.hidden = !(supabase && authProviders.passwordReset !== false);
  }

  _showSignedOut() {
    this._resetDeleteState();
    this._els.setup.hidden = true;
    this._els.auth.hidden = false;
    this._els.account.hidden = true;
    const status = this.status || {};
    const local = !!status.devLogin;
    const supabase = !!status.supabase;
    this._els.authLocal.hidden = !local;
    this._els.authSupabase.hidden = !supabase;
    this._els.authNone.hidden = local || supabase;
    this._syncAuthProviderControls();
    this._renderStatus();
    this._syncCommunityPublishCard();
  }

  _showSignedIn() {
    this._els.setup.hidden = true;
    this._els.auth.hidden = true;
    this._els.account.hidden = false;
    const isSupabase = this.client?.session?.provider === 'supabase';
    if (this._els.togglePassword) this._els.togglePassword.hidden = !isSupabase;
    if (this._els.recoveryCard) {
      this._els.recoveryCard.hidden = !(isSupabase && this._recoveryMode);
    }
    this._els.projectName.value = this._els.projectName.value
      || `Scene ${new Date().toLocaleString('en-US')}`;
  }

  _renderAccount() {
    const me = this.me || {};
    const user = me.user || {};
    this._els.accountEmail.textContent = user.email || '';
    this._els.accountProvider.textContent =
      `${me.provider || this.status?.provider || ''} · ${me.storage || 'local'} · ${user.id ? `ID ${String(user.id).slice(0, 8)}…` : ''}`;
    this._els.accountCredits.textContent = Number(user.credits || 0).toLocaleString('en-US');
    const stats = me.stats || {};
    this._els.accountUsage.textContent =
      `${stats.projects || 0} projects · ${stats.assets || 0} GLBs · ${formatBytes(stats.usedBytes)} / ${formatBytes(stats.maxTotalBytes)}`;
    this._els.warnings.innerHTML = '';
    const warnings = [...(this.status?.warnings || [])];
    if (LOCAL_HOSTS.has(location.hostname)) {
      warnings.push('Running on localhost: share links only work on this machine.');
    }
    if (warnings.length) {
      const card = document.createElement('div');
      card.className = 'cp-card cp-warn';
      card.textContent = warnings.join(' · ');
      this._els.warnings.appendChild(card);
    }
  }

  _renderProjects() {
    const list = this._els.projects;
    list.innerHTML = '';
    const saveCost = Number(this.status?.costs?.save_project ?? 1);
    const vi = getLang() === 'vi';
    const cost = saveCost === 0 ? t('panel.saveFree')
      : vi ? `Mỗi lần lưu tốn ${saveCost} tín dụng.` : `Each save costs ${saveCost} credits.`;
    this._els.saveHint.textContent = this.currentProjectId
      ? `${vi ? 'Dự án' : 'Project'} ${this.currentProjectId.slice(0, 8)}… · ${cost}` : cost;
    if (!this.projects.length) {
      const empty = document.createElement('div');
      empty.className = 'cp-empty';
      empty.textContent = t('panel.noCloud');
      list.appendChild(empty);
      return;
    }
    for (const project of this.projects) {
      const item = document.createElement('div');
      item.className = 'cp-item';
      const row = document.createElement('div');
      row.className = 'cp-row between';
      const name = document.createElement('div');
      name.className = 'cp-name';
      name.textContent = project.name;
      const actions = document.createElement('div');
      actions.className = 'cp-row';
      const open = document.createElement('button');
      open.className = 'cp-btn';
      open.type = 'button';
      open.dataset.projectOpen = project.id;
      open.textContent = 'Open';
      const remove = document.createElement('button');
      remove.className = 'cp-btn danger';
      remove.type = 'button';
      remove.dataset.projectDelete = project.id;
      remove.textContent = this._confirmDeleteKey === `proj:${project.id}` ? t('panel.confirm') : t('panel.remove');
      actions.append(open, remove);
      row.append(name, actions);
      const meta = document.createElement('div');
      meta.className = 'cp-meta';
      meta.textContent = `${formatBytes(project.sizeBytes)} · updated ${formatDate(project.updatedAt)}`;
      item.append(row, meta);
      list.appendChild(item);
    }

  }

  async _devLogin() {
    const email = this._els.devEmail.value.trim();
    if (!email) {
      this._setStatus('Enter email.', 'err');
      return;
    }
    this._setStatus('Signing in…');
    await this.client.devLogin(email);
    await this.client.syncCookieSession?.();
    this._setStatus('Signed in.', 'ok');
    await this.refreshAll();
  }

  async _supabaseAuth(mode) {
    const email = this._els.sbEmail.value.trim();
    const password = this._els.sbPassword.value;
    if (!email) {
      this._setStatus('Enter email.', 'err');
      return;
    }
    if (mode !== 'magic' && password.length < 6) {
      this._setStatus('Password must be at least 6 characters.', 'err');
      return;
    }
    this._setStatus('Processing…');
    if (mode === 'magic') {
      await this.client.supabaseMagicLink(email);
      telemetry.track('auth_magic_link_requested', { provider: 'supabase' });
      this._setStatus('Magic link sent — check your email.', 'ok');
      return;
    }
    if (mode === 'signup') {
      const result = await this.client.supabaseSignUp(email, password);
      telemetry.track('auth_signed_up', { provider: 'supabase', needsConfirmation: Boolean(result.needsConfirmation) });
      if (result.needsConfirmation) {
        this._setStatus('Account created — verify your email before signing in.', 'ok');
        return;
      }
    } else {
      await this.client.supabaseSignIn(email, password);
      telemetry.track('auth_signed_in', { method: 'password' });
    }
    await this.client.syncCookieSession?.();
    this._setStatus('Signed in.', 'ok');
    await this.refreshAll();
  }

  async _supabaseOAuth(provider) {
    this._setStatus(`Redirecting to ${provider === 'github' ? 'GitHub' : 'Google'} sign-in...`);
    telemetry.track('auth_oauth_started', { provider });
    await telemetry.flush?.();
    await this.client.supabaseOAuthStart(provider);
  }

  async _supabaseResetPassword() {
    const email = this._els.sbEmail.value.trim();
    if (!email || !email.includes('@')) {
      this._setStatus('Enter your account email first, then click Forgot Password.', 'err');
      this._els.sbEmail?.focus();
      return;
    }
    this._setStatus('Sending password recovery email...');
    await this.client.supabaseResetPassword(email);
    telemetry.track('auth_password_reset_requested', { provider: 'supabase' });
    this._setStatus('Password recovery email sent — open the link in your inbox to set a new password.', 'ok');
  }

  async _updatePassword() {
    const pwd = this._els.newPassword?.value || '';
    const confirm = this._els.newPasswordConfirm?.value || '';
    if (pwd.length < 6) {
      this._setStatus('New password must be at least 6 characters.', 'err');
      return;
    }
    if (pwd !== confirm) {
      this._setStatus('Password confirmation does not match.', 'err');
      return;
    }
    this._setStatus('Updating password...');
    await this.client.supabaseUpdatePassword(pwd);
    this._recoveryMode = false;
    if (this._els.newPassword) this._els.newPassword.value = '';
    if (this._els.newPasswordConfirm) this._els.newPasswordConfirm.value = '';
    if (this._els.recoveryCard) this._els.recoveryCard.hidden = true;
    telemetry.track('auth_password_updated', { provider: 'supabase' });
    this._toast('Password updated successfully.');
  }

  async _exportAccountData() {
    if (!this.client.isSignedIn()) {
      this._showSignedOut();
      this._setStatus('Please sign in to Cloud first.', 'err');
      return;
    }
    this._setStatus('Exporting account data…');
    const payload = await this.client.exportMyData();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'web-blender-studio-data.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this._toast('Account archive downloaded.');
  }

  async _deleteAccount() {
    if (!this.client.isSignedIn()) {
      this._showSignedOut();
      return;
    }
    if (!this._confirmDeleteAccount) {
      this._confirmDeleteAccount = true;
      this._els.deleteAccount.dataset.i18n = 'panel.confirmAccount';
      this._els.deleteAccount.textContent = t('panel.confirmAccount');
      this._setStatus(t('panel.eraseWarning'), 'err');
      return;
    }
    this._resetDeleteState();
    this._setStatus(t('panel.deleting'));
    try {
      await this.client.deleteMyAccount('DELETE');
    } catch (error) {
      if (error.code === 'E_CLEANUP_PENDING') this._endAccountSession();
      throw error;
    }
    this._endAccountSession();
    this._setStatus(t('panel.deleted'), 'ok');
  }

  async _saveProject(forceNew) {
    if (!this.client.isSignedIn()) {
      this._showSignedOut();
      this._setStatus('Please sign in to Cloud first.', 'err');
      return;
    }
    const name = (this._els.projectName.value || '').trim() || 'Untitled Scene';
    this._setStatus('Saving project…');
    const json = this.app.exporter.exportProjectJSON({ download: false });
    const data = JSON.parse(json);
    const id = forceNew ? '' : this.currentProjectId;
    let result;
    const current = await this.app.projectSession.saveCloud(async () => {
      result = await this.client.saveProject(name, data, id, id ? {
        overwrite: true, expectedUpdatedAt: this.currentProjectRevision,
      } : {});
      return result;
    });
    if (!current) return;
    const msg = this.status?.freeMode
      ? `Saved private project "${result.project.name}" to Supabase.`
      : `Saved "${result.project.name}" · ${result.project.credits} credits remaining.`;
    this._toast(msg);
    await this.refreshAll();
  }

  async _openProject(projectId) {
    this._setStatus('Opening project…');
    const options = this.app.projectSession.openOptions(false, true);
    const result = await this.client.getProject(projectId);
    const opened = await this.app.exporter.importProjectJSON(result.project.data, options);
    if (opened?.cancelled) {
      this._setStatus('Open cancelled.');
      return;
    }
    if (!opened?.success) throw new Error('Could not open Cloud project.');
    this.currentProjectId = result.project.id;
    this.currentProjectRevision = result.project.updatedAt;
    this._els.projectName.value = result.project.name;
    this._toast(`Opened "${result.project.name}".`);
    this.close();
  }

  async _deleteProject(projectId) {
    const key = `proj:${projectId}`;
    if (this._confirmDeleteKey !== key) {
      this._confirmDeleteKey = key;
      this._renderProjects();
      this._setStatus(t('panel.deleteProject'), 'err');
      return;
    }
    this._confirmDeleteKey = '';
    this._setStatus('Deleting…');
    await this.client.deleteProject(projectId);
    if (this.currentProjectId === projectId) this.currentProjectId = '';
    this._setStatus('Project deleted.', 'ok');
    await this.refreshAll();
  }
}

Object.assign(CloudPanel.prototype, cloudViewMethods, cloudCommunityMethods, cloudPaymentsMethods);
