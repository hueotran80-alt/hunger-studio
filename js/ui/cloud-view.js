import { applyTranslations, onLangChange, t } from '../core/i18n.js';
import { iconSvg } from './icons.js';

export const cloudViewMethods = {
  _endAccountSession() {
    this._stopPolling();
    this.currentProjectId = this.pendingPaymentCode = '';
    this.me = null;
    this.projects = [];
    this.ledger = [];
    this.payments = [];
    // Closing the account card alone leaves private data on the other tabs.
    const els = this._els;
    if (els) {
      for (const key of ['accountEmail', 'accountProvider', 'accountCredits', 'accountUsage', 'warnings',
        'projects', 'balance', 'payment', 'payments', 'ledger']) els[key].replaceChildren();
      for (const key of ['projectName', 'devEmail', 'sbEmail', 'sbPassword', 'newPassword', 'newPasswordConfirm']) {
        els[key].value = '';
      }
    }
    this._showSignedOut();
  },

  _resetDeleteState() {
    this._confirmDeleteKey = '';
    this._confirmDeleteAccount = false;
    if (!this._els?.deleteAccount) return;
    this._els.deleteAccount.dataset.i18n = 'cp.deleteAccount';
    this._els.deleteAccount.textContent = t('cp.deleteAccount');
  },

  _buildDom() {
    const overlay = document.createElement('div');
    overlay.className = 'cp-backdrop';
    overlay.hidden = true;
    overlay.innerHTML = `
      <div class="cp-panel" role="dialog" aria-modal="true" aria-labelledby="cp-title">
        <div class="cp-head">
          <h2 id="cp-title">Cloud Studio</h2>
          <span class="cp-chip" id="cp-provider">…</span>
          <button class="cp-close" id="cp-close" type="button" data-i18n-aria="panel.close" aria-label="Close">×</button>
        </div>
        <div class="cp-tabs" role="tablist">
          <button class="cp-tab active" type="button" data-tab="account" role="tab" data-i18n="cp.tab.account">Account</button>
          <button class="cp-tab" type="button" data-tab="projects" role="tab" data-i18n="cp.tab.projects">Projects</button>
          <button class="cp-tab" type="button" data-tab="community" role="tab" data-i18n="cp.tab.community">Community</button>
          <button class="cp-tab" type="button" data-tab="credits" role="tab" data-i18n="cp.tab.credits">Credits</button>
        </div>
        <div class="cp-body">
          <section data-panel="account">
            <div id="cp-setup" class="cp-setup" hidden>
              <div class="cp-card">
                <div class="cp-row between"><strong data-i18n="panel.syncDisabled">Cloud Sync is not enabled</strong><span class="cp-tag" data-i18n="panel.localMode">Local mode</span></div>
                <p class="cp-muted" id="cp-setup-error"></p>
                <pre id="cp-setup-steps"></pre>
              </div>
            </div>
            <div id="cp-auth" hidden>
              <div class="cp-card" id="cp-auth-local" hidden>
                <div class="cp-section-title" data-i18n="panel.devLogin">Dev Sign In (local provider)</div>
                <label class="cp-field" for="cp-dev-email">Email
                  <input class="cp-input" id="cp-dev-email" type="email" autocomplete="email" placeholder="you@example.com">
                </label>
                <div class="cp-actions">
                  <button class="cp-btn primary" type="button" id="cp-dev-login" data-i18n="cp.signIn">Sign In</button>
                </div>
              </div>
              <div class="cp-card" id="cp-auth-supabase" hidden>
                <div class="cp-section-title" data-i18n="cp.authTitle">Account Sign In</div>
                <div class="cp-actions" id="cp-oauth-row" style="margin-top:0;margin-bottom:10px">
                  <button class="cp-btn" type="button" id="cp-sb-oauth-google" data-i18n="cp.oauthGoogle">Continue with Google</button>
                  <button class="cp-btn" type="button" id="cp-sb-oauth-github" data-i18n="cp.oauthGithub">Continue with GitHub</button>
                </div>
                <label class="cp-field" for="cp-sb-email">Email
                  <input class="cp-input" id="cp-sb-email" type="email" autocomplete="email">
                </label>
                <label class="cp-field" for="cp-sb-password"><span data-i18n="panel.password">Password (min 6 characters)</span>
                  <input class="cp-input" id="cp-sb-password" type="password" autocomplete="current-password">
                </label>
                <div class="cp-actions">
                  <button class="cp-btn primary" type="button" id="cp-sb-signin" data-i18n="cp.signIn">Sign In</button>
                  <button class="cp-btn" type="button" id="cp-sb-signup" data-i18n="cp.signUp">Sign Up</button>
                  <button class="cp-btn" type="button" id="cp-sb-magic" data-i18n="cp.magicLink">Send Magic Link</button>
                  <button class="cp-btn" type="button" id="cp-sb-reset" data-i18n="cp.forgotPassword">Forgot Password</button>
                </div>
                <p class="cp-muted" style="margin:8px 0 0" data-i18n="panel.how">Sign in with Google, GitHub, email/password, or a magic link. Use Forgot Password to send a recovery link to your email.</p>
              </div>
              <p class="cp-muted" id="cp-auth-none" hidden data-i18n="panel.authOff">Server has enabled Cloud but no authentication method is configured.</p>
            </div>
            <div id="cp-account" hidden>
              <div class="cp-card">
                <div class="cp-row between">
                  <div>
                    <div class="cp-name" id="cp-account-email"></div>
                    <div class="cp-meta cp-muted" id="cp-account-provider"></div>
                  </div>
                  <div style="text-align:right">
                    <div style="font-size:20px;color:var(--text-primary)" id="cp-account-credits">0</div>
                    <div class="cp-muted">credits</div>
                  </div>
                </div>
                <div class="cp-meta cp-muted" id="cp-account-usage"></div>
                <div class="cp-actions">
                  <button class="cp-btn" type="button" id="cp-refresh" data-i18n="cp.refresh">Refresh</button>
                  <button class="cp-btn" type="button" id="cp-toggle-password" data-i18n="cp.changePassword">Change Password</button>
                  <button class="cp-btn" type="button" id="cp-export-data" data-i18n="cp.exportData">Export Data</button>
                  <button class="cp-btn danger" type="button" id="cp-logout" data-i18n="cp.signOut">Sign Out</button>
                  <button class="cp-btn danger" type="button" id="cp-delete-account" data-i18n="cp.deleteAccount">Delete Account</button>
                </div>
              </div>
              <div class="cp-card" id="cp-recovery-card" hidden>
                <div class="cp-section-title" data-i18n="panel.newPassword">Set New Password</div>
                <label class="cp-field" for="cp-new-password"><span data-i18n="panel.newPasswordField">New Password (min 6 characters)</span>
                  <input class="cp-input" id="cp-new-password" type="password" autocomplete="new-password">
                </label>
                <label class="cp-field" for="cp-new-password-confirm"><span data-i18n="panel.repeatPassword">Confirm New Password</span>
                  <input class="cp-input" id="cp-new-password-confirm" type="password" autocomplete="new-password">
                </label>
                <div class="cp-actions">
                  <button class="cp-btn primary" type="button" id="cp-save-password" data-i18n="panel.update">Update Password</button>
                  <button class="cp-btn" type="button" id="cp-cancel-password" data-i18n="panel.cancel">Cancel</button>
                </div>
              </div>
              <div id="cp-warnings"></div>
            </div>
          </section>

          <section data-panel="projects" hidden>
            <div class="cp-card">
              <div class="cp-section-title" data-i18n="panel.private">Save Private Scene Project</div>
              <label class="cp-field" for="cp-project-name"><span data-i18n="panel.projectName">Project Name</span>
                <input class="cp-input" id="cp-project-name" type="text" maxlength="120" placeholder="Project Name">
              </label>
              <div class="cp-actions">
                <button class="cp-btn primary" type="button" id="cp-save" data-i18n="panel.save">Save</button>
                <button class="cp-btn" type="button" id="cp-save-new" data-i18n="panel.saveAs">Save as New</button>
              </div>
              <p class="cp-muted" id="cp-save-hint" style="margin:8px 0 0"></p>
            </div>
            <div class="cp-section-title" data-i18n="panel.privateCloud">Private Cloud Projects</div>
            <div class="cp-list" id="cp-projects"></div>
          </section>

          <section data-panel="community" hidden>
            <div class="cp-card" id="cp-publish-card">
              <div class="cp-row between" style="margin-bottom:6px">
                <div class="cp-section-title" style="margin:0" data-i18n="panel.publish">Publish to the Hunger community</div>
                <span class="cp-tag">Cloudflare R2 + Supabase · Public GLB + Preview</span>
              </div>
              <div class="cp-row-inputs">
                <label class="cp-field" for="cp-pub-title"><span data-i18n="panel.assetName">Asset or scene name</span>
                  <input class="cp-input" id="cp-pub-title" type="text" maxlength="100" data-i18n-placeholder="panel.assetExample" placeholder="Example: Maple tree or studio">
                </label>
                <label class="cp-field" for="cp-pub-category"><span data-i18n="panel.category">Category</span>
                  <select class="cp-input" id="cp-pub-category">
                    <option value="environments" data-i18n="panel.environments">Environments and backdrops</option>
                    <option value="vegetation" data-i18n="panel.vegetation">Plants and trees</option>
                    <option value="materials" data-i18n="panel.pbr">PBR materials</option>
                    <option value="architecture" data-i18n="panel.architecture">Architecture and buildings</option>
                    <option value="characters" data-i18n="panel.rigs">Characters and rigs</option>
                    <option value="props" selected data-i18n="panel.props">Props</option>
                    <option value="scenes" data-i18n="panel.scenes">Scenes</option>
                  </select>
                </label>
              </div>
              <div class="cp-row-inputs">
                <label class="cp-field" for="cp-pub-tags"><span data-i18n="panel.tags">Search tags (comma separated)</span>
                  <input class="cp-input" id="cp-pub-tags" type="text" maxlength="160" placeholder="phong canh, cay co, studio">
                </label>
                <label class="cp-field" for="cp-pub-scope"><span data-i18n="panel.scope">Publish scope</span>
                  <select class="cp-input" id="cp-pub-scope">
                    <option value="scene" data-i18n="panel.scene">Entire scene</option>
                    <option value="selection" data-i18n="panel.selected">Selected objects only</option>
                  </select>
                </label>
              </div>
              <label class="cp-field" for="cp-pub-desc"><span data-i18n="panel.description">Short description</span>
                <input class="cp-input" id="cp-pub-desc" type="text" maxlength="300" data-i18n-placeholder="panel.explain" placeholder="Describe materials, usage or inspiration…">
              </label>
              <div class="cp-row between" style="align-items:flex-end">
                <div class="cp-row">
                  <img id="cp-pub-thumb-preview" class="cp-thumb-preview" alt="Viewport preview" hidden>
                  <button class="cp-btn" type="button" id="cp-pub-capture" data-i18n="panel.capture">Capture viewport</button>
                </div>
                <button class="cp-btn primary" type="button" id="cp-pub-btn" data-i18n="panel.upload">Publish to Hunger Community</button>
              </div>
              <p class="cp-muted" id="cp-pub-hint" style="margin:8px 0 0"></p>
            </div>

            <div class="cp-row between" style="margin:10px 0 8px">
              <div class="cp-section-title" style="margin:0" data-i18n="panel.gallery">Hunger community library</div>
              <div class="cp-row">
                <select class="cp-input" id="cp-comm-filter-cat" style="width:auto;margin:0;padding:4px 8px">
                  <option value="all" data-i18n="panel.categories">All categories</option>
                  <option value="environments" data-i18n="panel.environments">Environments and backdrops</option>
                  <option value="vegetation" data-i18n="panel.vegetation">Plants and trees</option>
                  <option value="nature" data-i18n="panel.nature">Nature and wildlife</option>
                  <option value="materials" data-i18n="panel.materials">Materials</option>
                  <option value="architecture" data-i18n="panel.buildings">Architecture</option>
                  <option value="characters" data-i18n="panel.characters">Characters</option>
                  <option value="props" data-i18n="panel.props">Props</option>
                  <option value="scenes" data-i18n="panel.sceneList">Full scenes</option>
                </select>
                <input class="cp-input" id="cp-comm-search" type="search" data-i18n-placeholder="panel.search" placeholder="Search the community…" style="width:150px;margin:0;padding:4px 8px">
                <button class="cp-btn" type="button" id="cp-comm-refresh">↻</button>
              </div>
            </div>
            <div class="cp-comm-sources" id="cp-comm-sources" role="group" aria-label="Community source filter">
              <button class="cp-source-pill active" type="button" data-comm-source="all" aria-pressed="true">${iconSvg('layers', { size: 12 })}<span data-i18n="panel.all">All</span></button>
              <button class="cp-source-pill" type="button" data-comm-source="featured" aria-pressed="false">${iconSvg('sparkles', { size: 12 })}<span data-i18n="panel.featured">Featured Starters</span></button>
              <button class="cp-source-pill" type="button" data-comm-source="community" aria-pressed="false">${iconSvg('upload', { size: 12 })}<span data-i18n="panel.uploads">Community Uploads</span></button>
            </div>
            <div class="cp-comm-grid" id="cp-community-list"></div>
          </section>

          <section data-panel="credits" hidden>
            <div class="cp-card">
              <div class="cp-row between">
                <div><div class="cp-muted" data-i18n="panel.balance">Balance</div><div style="font-size:24px;color:var(--text-primary)" id="cp-balance">0</div></div>
                <div class="cp-muted" id="cp-costs"></div>
              </div>
            </div>
            <div class="cp-section-title" data-i18n="panel.topUp">Top Up Credits</div>
            <div class="cp-grid" id="cp-plans"></div>
            <div id="cp-payment"></div>
            <div class="cp-section-title" style="margin-top:14px" data-i18n="panel.paymentHistory">History</div>
            <div class="cp-ledger" id="cp-ledger"></div>
            <div class="cp-list" id="cp-payments" style="margin-top:8px"></div>
          </section>
        </div>
        <div class="cp-foot">
          <span id="cp-status" class="cp-status"></span>
          <span><a href="/TERMS.md" target="_blank" rel="noopener noreferrer" style="color:var(--accent-primary)" data-i18n="panel.terms">Terms</a> · <a href="/PRIVACY.md" target="_blank" rel="noopener noreferrer" style="color:var(--accent-primary)" data-i18n="panel.privacy">Privacy</a> · <a href="/THIRD_PARTY_LICENSES.md" target="_blank" rel="noopener noreferrer" style="color:var(--accent-primary)" data-i18n="panel.licenses">Licenses</a></span>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    this.overlay = overlay;
    this._els = {
      close: overlay.querySelector('#cp-close'),
      provider: overlay.querySelector('#cp-provider'),
      setup: overlay.querySelector('#cp-setup'),
      setupError: overlay.querySelector('#cp-setup-error'),
      setupSteps: overlay.querySelector('#cp-setup-steps'),
      auth: overlay.querySelector('#cp-auth'),
      authLocal: overlay.querySelector('#cp-auth-local'),
      authSupabase: overlay.querySelector('#cp-auth-supabase'),
      authNone: overlay.querySelector('#cp-auth-none'),
      account: overlay.querySelector('#cp-account'),
      accountEmail: overlay.querySelector('#cp-account-email'),
      accountProvider: overlay.querySelector('#cp-account-provider'),
      accountCredits: overlay.querySelector('#cp-account-credits'),
      accountUsage: overlay.querySelector('#cp-account-usage'),
      warnings: overlay.querySelector('#cp-warnings'),
      devEmail: overlay.querySelector('#cp-dev-email'),
      devLogin: overlay.querySelector('#cp-dev-login'),
      sbEmail: overlay.querySelector('#cp-sb-email'),
      sbPassword: overlay.querySelector('#cp-sb-password'),
      sbSignin: overlay.querySelector('#cp-sb-signin'),
      sbSignup: overlay.querySelector('#cp-sb-signup'),
      sbMagic: overlay.querySelector('#cp-sb-magic'),
      sbReset: overlay.querySelector('#cp-sb-reset'),
      oauthRow: overlay.querySelector('#cp-oauth-row'),
      sbOAuthGoogle: overlay.querySelector('#cp-sb-oauth-google'),
      sbOAuthGithub: overlay.querySelector('#cp-sb-oauth-github'),
      refresh: overlay.querySelector('#cp-refresh'),
      togglePassword: overlay.querySelector('#cp-toggle-password'),
      recoveryCard: overlay.querySelector('#cp-recovery-card'),
      newPassword: overlay.querySelector('#cp-new-password'),
      newPasswordConfirm: overlay.querySelector('#cp-new-password-confirm'),
      savePassword: overlay.querySelector('#cp-save-password'),
      cancelPassword: overlay.querySelector('#cp-cancel-password'),
      exportData: overlay.querySelector('#cp-export-data'),
      logout: overlay.querySelector('#cp-logout'),
      deleteAccount: overlay.querySelector('#cp-delete-account'),
      projectName: overlay.querySelector('#cp-project-name'),
      save: overlay.querySelector('#cp-save'),
      saveNew: overlay.querySelector('#cp-save-new'),
      saveHint: overlay.querySelector('#cp-save-hint'),
      projects: overlay.querySelector('#cp-projects'),
      balance: overlay.querySelector('#cp-balance'),
      costs: overlay.querySelector('#cp-costs'),
      plans: overlay.querySelector('#cp-plans'),
      payment: overlay.querySelector('#cp-payment'),
      ledger: overlay.querySelector('#cp-ledger'),
      payments: overlay.querySelector('#cp-payments'),
      pubTitle: overlay.querySelector('#cp-pub-title'),
      pubCategory: overlay.querySelector('#cp-pub-category'),
      pubTags: overlay.querySelector('#cp-pub-tags'),
      pubScope: overlay.querySelector('#cp-pub-scope'),
      pubDesc: overlay.querySelector('#cp-pub-desc'),
      pubThumbPreview: overlay.querySelector('#cp-pub-thumb-preview'),
      pubCapture: overlay.querySelector('#cp-pub-capture'),
      pubBtn: overlay.querySelector('#cp-pub-btn'),
      pubHint: overlay.querySelector('#cp-pub-hint'),
      commFilterCat: overlay.querySelector('#cp-comm-filter-cat'),
      commSearch: overlay.querySelector('#cp-comm-search'),
      commRefresh: overlay.querySelector('#cp-comm-refresh'),
      commSources: overlay.querySelector('#cp-comm-sources'),
      communityList: overlay.querySelector('#cp-community-list'),
      status: overlay.querySelector('#cp-status')
    };
    this._bindDom();
  },

  _bindDom() {
    const els = this._els;
    els.close.addEventListener('click', () => this.close());
    this.overlay.addEventListener('click', (event) => {
      if (event.target === this.overlay) this.close();
    });
    this.overlay.querySelectorAll('.cp-tab').forEach((tab) => {
      tab.addEventListener('click', () => this._setTab(tab.dataset.tab));
    });
    els.devLogin.addEventListener('click', () => this._run(() => this._devLogin()));
    els.sbSignin.addEventListener('click', () => this._run(() => this._supabaseAuth('signin')));
    els.sbSignup.addEventListener('click', () => this._run(() => this._supabaseAuth('signup')));
    els.sbMagic.addEventListener('click', () => this._run(() => this._supabaseAuth('magic')));
    els.sbReset.addEventListener('click', () => this._run(() => this._supabaseResetPassword()));
    els.sbOAuthGoogle.addEventListener('click', () => this._run(() => this._supabaseOAuth('google')));
    els.sbOAuthGithub.addEventListener('click', () => this._run(() => this._supabaseOAuth('github')));
    els.togglePassword.addEventListener('click', () => {
      if (els.recoveryCard) {
        els.recoveryCard.hidden = !els.recoveryCard.hidden;
        if (!els.recoveryCard.hidden) els.newPassword?.focus();
      }
    });
    els.cancelPassword.addEventListener('click', () => {
      if (els.recoveryCard) els.recoveryCard.hidden = true;
      if (els.newPassword) els.newPassword.value = '';
      if (els.newPasswordConfirm) els.newPasswordConfirm.value = '';
    });
    els.savePassword.addEventListener('click', () => this._run(() => this._updatePassword()));
    els.refresh.addEventListener('click', () => this._run(() => this.refreshAll()));
    els.exportData.addEventListener('click', () => this._run(() => this._exportAccountData()));
    els.deleteAccount.addEventListener('click', () => this._run(() => this._deleteAccount()));
    els.logout.addEventListener('click', () => {
      this.client.logout({ remote: true });
      this._endAccountSession();
      this._setStatus('Signed out.', 'ok');
    });
    els.save.addEventListener('click', () => this._run(() => this._saveProject(false)));
    els.saveNew.addEventListener('click', () => this._run(() => this._saveProject(true)));
    els.projects.addEventListener('click', (event) => {
      const open = event.target.closest('[data-project-open]');
      const remove = event.target.closest('[data-project-delete]');
      if (open) this._run(() => this._openProject(open.dataset.projectOpen));
      if (remove) this._run(() => this._deleteProject(remove.dataset.projectDelete));
    });
    els.plans.addEventListener('click', (event) => {
      const buy = event.target.closest('[data-buy-plan]');
      if (buy) this._run(() => this._buy(buy.dataset.buyPlan, buy.dataset.buyProvider));
    });
    els.pubCapture.addEventListener('click', () => this._captureViewportThumb());
    els.pubBtn.addEventListener('click', () => this._run(() => this._publishToCommunity()));
    els.commFilterCat.addEventListener('change', () => this._run(() => this._loadCommunity()));
    els.commRefresh.addEventListener('click', () => this._run(() => this._loadCommunity()));
    els.commSources?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-comm-source]');
      if (!btn) return;
      const nextSource = btn.dataset.commSource || 'all';
      if (this._commSourceFilter === nextSource) return;
      this._commSourceFilter = nextSource;
      this._syncCommunitySourceButtons();
      this._run(() => this._loadCommunity());
    });
    let commTimer = null;
    els.commSearch.addEventListener('input', () => {
      clearTimeout(commTimer);
      commTimer = setTimeout(() => { this._run(() => this._loadCommunity()); }, 220);
    });
    els.communityList.addEventListener('click', (event) => {
      const imp = event.target.closest('[data-comm-import]');
      const copy = event.target.closest('[data-comm-share]');
      const del = event.target.closest('[data-comm-delete]');
      if (imp) this._run(() => this._importCommunityAsset(imp.dataset.commImport));
      if (copy) this._copyShareUrl(copy.dataset.commShare);
      if (del) this._run(() => this._deleteCommunityAsset(del.dataset.commDelete));
    });
    els.payment.addEventListener('click', (event) => {
      const sim = event.target.closest('[data-simulate]');
      const copy = event.target.closest('[data-copy-payment]');
      if (sim) this._run(() => this._simulate(sim.dataset.simulate));
      if (copy) this._copyText(copy.dataset.copyPayment);
    });
    [els.devEmail, els.sbEmail, els.sbPassword, els.projectName].forEach((input) => {
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        if (input === els.projectName) this._run(() => this._saveProject(false));
        else if (input === els.sbPassword) this._run(() => this._supabaseAuth('signin'));
        else if (input === els.devEmail) this._run(() => this._devLogin());
        else this._run(() => this._supabaseAuth('signin'));
      });
    });
    applyTranslations(this.overlay);
    this._unsubLang = onLangChange(() => {
      if (!this.overlay || this.overlay.hidden) return;
      if (this._confirmDeleteAccount) this._setStatus(t('panel.eraseWarning'), 'err');
      if (!this._els.setup.hidden) this._showSetup(this.status);
      this._syncCommunityPublishCard();
      if (this.me) this._renderProjects();
      this._renderCommunity();
    });
  },
};
