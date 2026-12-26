import { loadShell } from './shell-loader.js';
import { getLang } from '../core/i18n.js';

// Only user-initiated replacements get a confirmation. Autosave, exports for
// other tools, and low-level import APIs do not mark the local document saved.
export class ProjectSession {
  constructor(app) {
    this.app = app;
    this.generation = 0;
    this.saved = this.revision;
    this.cloudSaved = -1;
    this.cloudSequence = 0;
    window.addEventListener('beforeunload', (event) => {
      if (!this.dirty) return;
      event.preventDefault();
      event.returnValue = true;
    });
  }

  get revision() {
    return this.app.sceneManager.revision + (this.app._timelineRevision || 0);
  }

  get dirty() {
    return (this.app.cloudPanel?.currentProjectId ? this.cloudSaved : this.saved) !== this.revision;
  }

  async saveCloud(write) {
    const { revision, generation } = this;
    const target = this.app.cloudPanel.currentProjectId;
    const seq = ++this.cloudSequence;
    const result = await write();
    if (seq !== this.cloudSequence || generation !== this.generation ||
        target !== this.app.cloudPanel.currentProjectId) return false;
    if (!result?.project?.id || !result.project.updatedAt) throw new Error('Invalid Cloud save response.');
    this.app.cloudPanel.currentProjectId = result.project.id;
    this.app.cloudPanel.currentProjectRevision = result.project.updatedAt;
    this.cloudSaved = revision;
    return true;
  }

  async save(write) {
    const revision = this.revision;
    const generation = this.generation;
    await write();
    if (generation !== this.generation) return false;
    this.saved = Math.max(this.saved, revision);
    return true;
  }

  async confirmReplace() {
    if (this.prompt || this.openingPrompt) return false;
    if (!this.dirty) return true;
    const revision = this.revision;
    const generation = this.generation;
    this.openingPrompt = true;
    let mounted;
    try {
      const shell = await loadShell();
      if (revision !== this.revision || generation !== this.generation) return false;
      mounted = shell.mountDiscard(getLang() === 'vi');
      const { dialog } = mounted;
      this.prompt = dialog;
      const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
      dialog.showModal();
      await closed;
      return dialog.returnValue === 'replace' && revision === this.revision && generation === this.generation;
    } catch (err) {
      this.app.notify(getLang() === 'vi' ? 'Không mở được xác nhận. Dự án được giữ nguyên.' : 'Cannot open confirmation. Project kept.', 'error');
      return false;
    } finally {
      mounted?.dispose();
      this.openingPrompt = false;
      this.prompt = null;
    }
  }

  replaced(draft = false, cloud = false) {
    this.generation++;
    this.saved = draft || cloud ? -1 : this.revision;
    this.cloudSaved = cloud ? this.revision : -1;
    if (this.app.cloudPanel) {
      this.app.cloudPanel.currentProjectId = '';
      this.app.cloudPanel.currentProjectRevision = null;
    }
  }

  // Validate and decode first. A slow read must not overwrite a newer project.
  openOptions(draft = false, cloud = false) {
    const generation = this.generation;
    return {
      beforeReplace: async () => {
        const revision = this.revision;
        const confirmed = generation === this.generation && await this.confirmReplace();
        if (generation !== this.generation || revision !== this.revision) {
          this.app.notify(getLang() === 'vi' ? 'Dự án đã thay đổi. Vui lòng thử lại.' : 'Project changed. Please retry.', 'warning');
          return false;
        }
        return confirmed;
      },
      afterReplace: () => this.replaced(draft, cloud),
    };
  }
}
