import { getLang, t } from '../core/i18n.js';

export const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);
export const COST_LABELS = {
  save_project: 'save project',
  upload_asset: 'upload GLB to Cloud'
};
export const CATEGORY_LABELS = {
  all: 'all', materials: 'materials', environments: 'environments', vegetation: 'vegetation',
  nature: 'nature', architecture: 'architecture', characters: 'rigs', props: 'props', scenes: 'scenes'
};

export function getCommunityCatLabel(category) {
  return Object.hasOwn(CATEGORY_LABELS, category) ? t('panel.' + CATEGORY_LABELS[category]) : category || 'GLB';
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatVnd(value) {
  try {
    return new Intl.NumberFormat('vi-VN').format(Number(value) || 0) + ' ₫';
  } catch (_) {
    return `${Number(value) || 0} VND`;
  }
}

export function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  const locale = getLang() === 'vi' ? 'vi-VN' : 'en-US';
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(locale);
}
