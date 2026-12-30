import * as THREE from 'three';
import { strFromU8, strToU8, unzipSync, zipSync } from 'three/addons/libs/fflate.module.js';
import { withLocalAssets } from './local-assets.js';

const units = new Map([
  ['micron',1e-6], ['millimeter',1e-3], ['centimeter',.01], ['inch',.0254],
  ['foot',.3048], ['meter',1],
]);

function xml(bytes, label) {
  const dom = new DOMParser().parseFromString(strFromU8(bytes),'application/xml');
  if (!dom.documentElement || dom.querySelector('parsererror')) throw new Error('Invalid 3MF XML: ' + label);
  return dom;
}

function normalizePart(name) {
  return decodeURIComponent(name).replace(/^\/+/, '');
}

// Resolve the actual OPC start part, including a relative relationship.
// Three r187 expects the root at 3D/*.model with a leading slash in .rels.
function openPrintPackage(bytes) {
  const raw = !(bytes[0] === 80 && bytes[1] === 75);
  const archive = raw ? {'3D/3dmodel.model':bytes} : unzipSync(bytes);
  const rels = archive['_rels/.rels'];
  let root;
  if (rels) {
    const links = xml(rels,'_rels/.rels').querySelectorAll('Relationship');
    const link = [...links].find(n => n.getAttribute('Type')?.endsWith('/3dmodel'));
    if (!link || link.getAttribute('TargetMode') === 'External') throw new Error('Missing local 3MF start part.');
    root = normalizePart(link.getAttribute('Target'));
  } else {
    const names = Object.keys(archive).filter(k => /\.model$/i.test(k));
    if (names.length === 1) root = names[0];
  }
  if (!root || !archive[root]) throw new Error('3MF start part not found.');
  const model = xml(archive[root],root).documentElement;
  const unit = model.getAttribute('unit') || 'millimeter';
  if (!units.has(unit)) throw new Error('Unsupported 3MF unit: ' + unit);
  if (!model.querySelector('build item')) throw new Error('Missing 3MF build items.');
  const names = Object.keys(archive);
  if (names.some(k => k !== root && /\.model$/i.test(k))) {
    throw new Error('Multi-part 3MF requires linked external models. Export a single model with components.');
  }
  // Do not mutate a dropped file. Only rebuild noncanonical container paths.
  if (rels && /^3D\/[^/]+\.model$/.test(root) && strFromU8(rels).includes('Target="/'+root+'"')) {
    return { bytes, unit };
  }
  const main = '3D/3dmodel.model';
  const dir = root.slice(0,root.lastIndexOf('/')+1);
  const modelRels = dir+'_rels/'+root.slice(dir.length)+'.rels';
  const data = archive[root];
  delete archive[root];
  archive[main] = data;
  if (archive[modelRels]) archive['3D/_rels/3dmodel.model.rels'] = archive[modelRels];
  archive['_rels/.rels'] = strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
    '<Relationship Target="/'+main+'" Id="start" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>');
  return { bytes:zipSync(archive,{level:0}), unit };
}

async function readPrint(bytes, manager) {
  const { ThreeMFLoader } = await import('three/addons/loaders/3MFLoader.js');
  const pack = openPrintPackage(bytes);
  const group = new ThreeMFLoader(manager).parse(pack.bytes);
  group.scale.setScalar(units.get(pack.unit));
  group.rotation.x = -Math.PI/2;
  group.userData.sourceUnit = pack.unit;
  // 3MFLoader splits a solid into open meshes by material. Recombine just
  // the sibling surface sets of that part, not independent build instances.
  const candidates = [];
  group.traverse(o => {
    if (o.children.length > 1 && o.children.every(c => c.isMesh && c.matrix.equals(new THREE.Matrix4()))) {
      candidates.push(o);
    }
    if (o.isMesh && o.material.opacity < 1) o.material.transparent = true;
  });
  if (candidates.length) {
    const { mergeGeometries } = await import('three/addons/utils/BufferGeometryUtils.js');
    for (const parent of candidates) {
      const parts = parent.children;
      const geometry = mergeGeometries(parts.map(o => o.geometry),true);
      if (!geometry) throw new Error('Cannot combine incompatible 3MF surface sets.');
      const mesh = new THREE.Mesh(geometry,parts.map(o => o.material));
      mesh.name = parent.name;
      parent.clear().add(mesh);
    }
  }
  return group;
}

async function convert(files,signal) {
  signal?.throwIfAborted();
  if (typeof window === 'undefined') {
    const module = '../workers/usd-import-worker.js';
    return (await import(/* @vite-ignore */ module)).convertUsd(files);
  }
  const worker = new Worker(new URL('../workers/usd-import-worker.js',import.meta.url), { type:'module' });
  let abort;
  try {
    return await new Promise((resolve,reject) => {
      abort = () => reject(signal.reason);
      signal?.addEventListener('abort',abort,{once:true});
      worker.onmessage = ({data}) => data.error ? reject(new Error(data.error)) : resolve(data.models);
      worker.onerror = e => reject(new Error(e.message || 'USD worker failed to start.'));
      worker.onmessageerror = () => reject(new Error('Invalid USD worker response.'));
      worker.postMessage(files);
    });
  } finally {
    worker.terminate();
    signal?.removeEventListener('abort',abort);
  }
}

function sameAttribute(a,b) {
  return a === b || (!!a && !!b && a.itemSize === b.itemSize && a.normalized === b.normalized &&
    a.array.constructor === b.array.constructor && a.array.length === b.array.length &&
    a.array.every((v,i) => v === b.array[i]));
}

// Each USD face subset arrives as a glTF primitive. Recover a single
// editable object only when the indices address the same vertex buffers.
function joinSubsets(group, associations) {
  const { meshes } = associations.get(group);
  if (meshes == null || group.children.length < 2) return;
  const parts = group.children;
  const first = parts[0].geometry;
  if (!first?.index || !parts.every(p => p.isMesh && !p.isSkinnedMesh && !p.morphTargetInfluences &&
    p.geometry.index && associations.get(p)?.meshes === meshes &&
    Object.keys(p.geometry.attributes).length === Object.keys(first.attributes).length &&
    Object.keys(first.attributes).every(k => first.attributes[k] === p.geometry.attributes[k]))) return;
  const geometry = new THREE.BufferGeometry();
  for (const [k,v] of Object.entries(first.attributes)) geometry.setAttribute(k,v);
  const indices = new first.index.array.constructor(parts.reduce((n,p) => n+p.geometry.index.count,0));
  let offset = 0;
  for (const [i,p] of parts.entries()) {
    const { index } = p.geometry;
    indices.set(index.array,offset);
    geometry.addGroup(offset,index.count,i);
    offset += index.count;
  }
  geometry.setIndex(new THREE.BufferAttribute(indices,1));
  const mesh = new THREE.Mesh(geometry,parts.map(p => p.material));
  THREE.Object3D.prototype.copy.call(mesh,group,false);
  const parent = group.parent;
  parent.children[parent.children.indexOf(group)] = mesh;
  mesh.parent = parent;
  group.parent = null;
  return mesh;
}

function restoreUsdMeshes(root,associations,repeats) {
  const nodes = new Map();
  root.traverse(o => {
    const id = associations.get(o)?.nodes;
    if (id !== undefined) nodes.set(id,o);
  });
  for (const [id,o] of nodes) {
    if (o.isGroup) nodes.set(id,joinSubsets(o,associations) || o);
  }
  for (const [id,ref] of repeats) {
    const mesh = nodes.get(id), first = nodes.get(ref);
    if (!mesh?.isMesh || !first?.isMesh || mesh.isSkinnedMesh || first.isSkinnedMesh ||
        mesh.morphTargetInfluences || first.morphTargetInfluences) continue;
    const a = first.geometry, b = mesh.geometry;
    if (a !== b && sameAttribute(a.index,b.index) && JSON.stringify(a.groups) === JSON.stringify(b.groups) &&
        Object.keys(a.attributes).length === Object.keys(b.attributes).length &&
        Object.keys(a.attributes).every(k => sameAttribute(a.attributes[k],b.attributes[k]))) mesh.geometry = a;
  }
}

async function readUsd(vfs,signal) {
  const files = vfs.entries.map(({path,file,bytes}) => file ? {path,file} : {path,bytes});
  const models = await convert(files,signal);
  const { withGLTFLoader,finalizeLoadedGLTF } = await import('../core/gltf-lazy-loader.js');
  const group = new THREE.Group();
  for (const {path,bytes,repeats} of models) {
    signal?.throwIfAborted();
    const data = bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
    const gltf = await withGLTFLoader(loader => loader.parseAsync(data,''),{
      vrm:false,draco:false,meshopt:false,selfContained:true,keepSourceImages:true,
    });
    const { root } = finalizeLoadedGLTF(gltf,{vrm:false});
    restoreUsdMeshes(root,gltf.parser.associations,repeats);
    root.name = path.slice(path.lastIndexOf('/')+1).replace(/\.[^.]+$/,'');
    root.animations = gltf.animations;
    requireGeometry(root,path);
    if (models.length === 1) return root;
    group.add(root);
    group.animations.push(...root.animations);
  }
  return group;
}

function requireGeometry(root,path) {
  let faces = 0;
  root?.traverse(o => {
    if (o.isMesh) faces += (o.geometry.index || o.geometry.attributes.position)?.count || 0;
  });
  if (!faces || new THREE.Box3().setFromObject(root,true).isEmpty()) {
    throw new Error('No supported mesh geometry found in ' + path);
  }
}

export async function readExchange(entry, vfs, bytes, signal) {
  const root = entry.ext === '3mf'
    ? await withLocalAssets(vfs,entry,manager => readPrint(bytes,manager))
    : await readUsd(vfs,signal);
  signal?.throwIfAborted();
  requireGeometry(root,entry.path);
  return root;
}
