
export const OPTION_ROWS = [
  ['autoplay', 'Autoplay', 'Play longest animation clip on open'],
  ['loop', 'Loop', 'Repeat infinitely instead of stopping at the end'],
  ['controls', 'Mouse Controls', 'Drag to orbit · scroll to zoom'],
  ['ui', 'Toolbar', 'Play, reset, and fullscreen buttons'],
  ['grid', 'Floor Grid', 'Show reference ground grid'],
  ['shadow', 'Shadows', 'Cast soft shadows onto the floor'],
  ['autorotate', 'Auto Rotate', 'Slowly orbit camera around the model'],
  ['transparent', 'Transparent Background', 'Transparent canvas for web embeds'],
  ['badge', 'Studio Badge', 'Show small Studio link in the corner']
];

export const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function shareImageSize(images, vi) {
  if (!images?.sourceBytes || images.publicBytes <= images.sourceBytes) return '';
  const converted = images.webpToPng ? ' ('+images.webpToPng+' WebP → PNG)' : '';
  const label = vi ? 'Ảnh nguồn → ảnh chia sẻ' : 'Source → shared images';
  return label + converted + ' · ' + formatBytes(images.sourceBytes) + ' → ' + formatBytes(images.publicBytes);
}
