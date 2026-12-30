import * as THREE from 'three';

// A local file or ZIP is a closed set. Missing paths must never trigger
// requests against the app's origin or borrow another same-named texture.
export async function withLocalAssets(vfs, primary, read) {
  const manager = new THREE.LoadingManager();
  const urls = new Map();
  const missing = new Set();
  for (const e of vfs?.entries || []) {
    if (e !== primary) urls.set(e, await vfs.getBlobUrl(e));
  }
  manager.setURLModifier(url => {
    if (/^(blob:|data:)/i.test(url)) return url;
    const path = String(url).replace(/\\/g,'/').split(/[?#]/)[0];
    const strict = ['glb','gltf','vrm'].includes(primary?.ext);
    const entry = vfs?.resolve(path,{ referring:primary, allowTextureStemFallback:false, strict });
    const blob = urls.get(entry);
    if (blob) return blob;
    missing.add(url);
    throw new Error('Missing local asset: ' + url);
  });
  manager.onError = url => {
    const entry = [...urls].find(([,blob]) => blob === url)?.[0];
    missing.add(entry?.path || (/^(blob:|data:)/i.test(url) ? 'embedded texture' : url));
    if (/^blob:/i.test(url)) URL.revokeObjectURL(url);
  };
  // ThreeMFLoader returns a group before its textures have loaded.
  const ready = new Promise(resolve => { manager.onLoad = resolve; });
  manager.itemStart('document');
  let result;
  try {
    result = await read(manager);
  } finally {
    manager.itemEnd('document');
  }
  await ready;
  if (missing.size) throw new Error('Missing or unreadable asset: ' + [...missing].join(', '));
  return result;
}
