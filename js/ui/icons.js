/**
 * Hunger 3D Studio - Monochrome SVG Icon & Humanoid Pose Glyph Library
 * File: js/ui/icons.js
 */

const UI_ICON_PATHS = {
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .66.39 1.26 1 1.51.17.07.34.1.52.1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.26.39-1.51 1Z"/>',
  search:
    '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/>',
  command:
    '<path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3Z"/>',
  pin:
    '<path d="M15 4.5 19.5 9l-2 2-1.5-.5L13 13.5l1 3.5-1.5 1.5-3-3-4 4-1-1 4-4-3-3L7 10l3.5 1 3-3-.5-1.5 2-2Z"/>',
  pinOff:
    '<path d="M3 3 21 21"/><path d="M15 4.5 19.5 9l-2 2-1.5-.5-1.4 1.4"/><path d="m9.5 9.5-2.5.5 3 3-4 4-1-1 4-4-2-2"/><path d="M13 13.5 14 17l-1.5 1.5-2-2"/>',
  sidebarLeft:
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  sidebarRight:
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  keyboard:
    '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
  mouse:
    '<rect x="6" y="3" width="12" height="18" rx="6"/><path d="M12 7v4"/>',
  trackpad:
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 15h18"/><path d="M12 15v5"/>',
  sparkles:
    '<path d="M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3Z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z"/>',
  plus:
    '<path d="M12 5v14"/><path d="M5 12h14"/>',
  check:
    '<path d="M5 12.5 9.5 17 19 7"/>',
  close:
    '<path d="M6 6l12 12"/><path d="M18 6l-12 12"/>',
  download:
    '<path d="M12 4v11"/><path d="m7.5 11.5 4.5 4.5 4.5-4.5"/><path d="M4 19h16"/>',
  upload:
    '<path d="M12 16V5"/><path d="m7.5 9.5 4.5-4.5 4.5 4.5"/><path d="M4 19h16"/>',
  reset:
    '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  sliders:
    '<path d="M4 7h16"/><path d="M4 12h16"/><path d="M4 17h16"/><circle cx="8" cy="7" r="2"/><circle cx="16" cy="12" r="2"/><circle cx="10" cy="17" r="2"/>',
  eye:
    '<path d="M2 12s3.8-6 10-6 10 6 10 6-3.8 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.5"/>',
  layers:
    '<path d="m12 3 9 4.5-9 4.5-9-4.5L12 3Z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/>',
  chevronDown:
    '<path d="m6 9 6 6 6-6"/>',
  chevronRight:
    '<path d="m9 6 6 6-6 6"/>'
};

const POSE_GLYPH_PATHS = {
  t_pose:
    '<circle cx="12" cy="4.5" r="2"/><path d="M12 6.5v7"/><path d="M4.5 9h15"/><path d="M12 13.5 9 21"/><path d="M12 13.5 15 21"/>',
  idle_natural:
    '<circle cx="12" cy="4.5" r="2"/><path d="M12 6.5v7"/><path d="M12 8.5 8.5 13.5"/><path d="M12 8.5 15.5 13.5"/><path d="M12 13.5 10 21"/><path d="M12 13.5 14 21"/>',
  a_pose:
    '<circle cx="12" cy="4.5" r="2"/><path d="M12 6.5v7"/><path d="M12 8.5 6.5 13"/><path d="M12 8.5 17.5 13"/><path d="M12 13.5 9 21"/><path d="M12 13.5 15 21"/>',
  sitting_chair:
    '<circle cx="10" cy="4.5" r="2"/><path d="M10 6.5v7l5.5.5 1 6.5"/><path d="M10 9l4 2.5 2.5-.5"/><path d="M6.5 14h6v6"/>',
  meditation_cross:
    '<circle cx="12" cy="4.5" r="2"/><path d="M12 6.5v7.5"/><path d="M12 9 8.5 12.5 7 15.5"/><path d="M12 9 15.5 12.5 17 15.5"/><path d="M12 14 6.5 17.5 13 18.5"/><path d="M12 14 17.5 17.5 11 18.5"/>',
  combat_guard:
    '<circle cx="11.5" cy="4.5" r="2"/><path d="M11.5 6.5 11 13"/><path d="M11.5 8.5 15.5 9.5 16.5 6.5"/><path d="M11.5 8.5 8 10.5 12.5 8.5"/><path d="M11 13 7.5 16.5 7 21"/><path d="M11 13 15 16 16.5 21"/>',
  boxing_stance:
    '<circle cx="12.5" cy="5" r="2"/><path d="M12 7 10.5 13.5"/><path d="M12 8.5 16.5 8.5 18 7"/><path d="M11.5 8.5 9 10.5 13.5 7.5"/><path d="M10.5 13.5 7 17 6.5 21"/><path d="M10.5 13.5 14.5 16.5 16 21"/>',
  military_salute:
    '<circle cx="12" cy="4.5" r="2"/><path d="M12 6.5v7"/><path d="M12 8.5 8.5 13.5"/><path d="M12 8.5 16 8 13.5 4.5"/><path d="M12 13.5 10.2 21"/><path d="M12 13.5 13.8 21"/>',
  prayer_pose:
    '<circle cx="12" cy="4.8" r="2"/><path d="M12 6.8v7"/><path d="M12 8.8 8.5 11.5 12 10"/><path d="M12 8.8 15.5 11.5 12 10"/><path d="M12 13.8 10.2 21"/><path d="M12 13.8 13.8 21"/>',
  hero_victory:
    '<circle cx="12" cy="5" r="2"/><path d="M12 7v6.5"/><path d="M12 8.5 7 4"/><path d="M12 8.5 17 4"/><path d="M12 13.5 9 21"/><path d="M12 13.5 15 21"/>',
  flying_kick:
    '<circle cx="7" cy="6.5" r="2"/><path d="M8 8.2 12 13"/><path d="M9.5 9.5 5 11"/><path d="M9.5 9.5 13 7"/><path d="M12 13 20 10.5"/><path d="M12 13 9 17.5 12.5 19.5"/>',
  hero_landing:
    '<circle cx="12" cy="7" r="2"/><path d="M12 9 11 14.5"/><path d="M11.5 10.5 7.5 14 7 20"/><path d="M11.5 10.5 17 7.5"/><path d="M11 14.5 15 16 14.5 20.5"/><path d="M11 14.5 7.5 18 10 20.5"/>',
  sprint_run:
    '<circle cx="14.5" cy="4.5" r="2"/><path d="M13.5 6.5 10.5 13"/><path d="M12.5 8.5 17 10 18.5 7.5"/><path d="M12.5 8.5 8.5 10.5 6.5 8.5"/><path d="M10.5 13 15.5 15 14 20.5"/><path d="M10.5 13 6 16.5 4.5 20"/>',
  walking_stride:
    '<circle cx="12.5" cy="4.5" r="2"/><path d="M12.5 6.5 12 13.5"/><path d="M12.2 8.5 15.5 12.5"/><path d="M12.2 8.5 9 12.5"/><path d="M12 13.5 15.5 21"/><path d="M12 13.5 8.5 21"/>',
  sneak_crouch:
    '<circle cx="14.5" cy="6.5" r="2"/><path d="M13.5 8.3 9.5 13.5"/><path d="M12 10 15.5 12 17 10.5"/><path d="M12 10 8.5 13"/><path d="M9.5 13.5 13.5 16.5 12.5 21"/><path d="M9.5 13.5 6.5 17 7 21"/>',
  thinking_pose:
    '<circle cx="12" cy="4.5" r="2"/><path d="M12 6.5v7.5"/><path d="M12 9 8.5 12.5 13.5 12"/><path d="M12 9 15 11.5 12.5 6.2"/><path d="M12 14 10 21"/><path d="M12 14 14 21"/>',
  wave_hello:
    '<circle cx="12" cy="4.5" r="2"/><path d="M12 6.5v7.5"/><path d="M12 8.5 8.5 13.5"/><path d="M12 8.5 16.5 6.5 18.5 3.5"/><path d="M12 14 10 21"/><path d="M12 14 14 21"/>'
};

function sanitizeClassName(value) {
  return String(value || '').replace(/[^a-zA-Z0-9_-]/g, ' ').trim();
}

/**
 * Return a crisp 1.75px-stroke monochrome SVG icon string.
 * @param {string} name
 * @param {{ size?: number, className?: string, strokeWidth?: number }} [opts]
 * @returns {string}
 */
export function iconSvg(name, opts = {}) {
  const size = Number.isFinite(Number(opts.size)) ? Math.max(8, Number(opts.size)) : 16;
  const strokeWidth = Number.isFinite(Number(opts.strokeWidth)) ? Number(opts.strokeWidth) : 1.75;
  const cls = sanitizeClassName(opts.className);
  const classAttr = cls ? ` class="ui-icon ${cls}"` : ' class="ui-icon"';
  const body = UI_ICON_PATHS[name] || UI_ICON_PATHS.sparkles;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}"${classAttr} fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

/**
 * Return a minimalist 1.5px-stroke geometric humanoid pose diagram SVG.
 * @param {string} glyphId
 * @param {number} [size=24]
 * @returns {string}
 */
export function poseGlyphSvg(glyphId, size = 24) {
  const safeSize = Number.isFinite(Number(size)) ? Math.max(12, Number(size)) : 24;
  const key = typeof glyphId === 'string' ? glyphId.trim() : '';
  const body = POSE_GLYPH_PATHS[key] || POSE_GLYPH_PATHS.idle_natural;
  return `<svg viewBox="0 0 24 24" width="${safeSize}" height="${safeSize}" class="pose-glyph-svg" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export default {
  iconSvg,
  poseGlyphSvg
};
