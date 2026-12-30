// Pure JS reader in an ephemeral worker. Only bytes in the user's file set
// may be used, including when a layer contains absolute asset references.
import { Budget, openStage, USDToGLTF } from '../../vendor/usd-gltf/reader.js';

// Only unwrap the single, static identity chain authored by our writer.
// A user-edited transform, second scene or animated container stays intact.
function unwrapDocument(converter) {
  const { json,stage,primNodes } = converter;
  if (json.animations?.length || json.skins?.length) return;
  const scene = json.scenes[json.scene];
  const isContainer = i => Object.keys(json.nodes[i]).every(k => k === 'name' || k === 'children');
  const containers = scene.nodes.filter(i => !isContainer(i) || json.nodes[i].children?.length);
  if (containers.length !== 1) return;
  const index = new Set();
  for (const prim of stage.traverse()) {
    if (prim.get('studio:document') === true) index.add(primNodes.get(prim.path));
  }
  let current = containers;
  while (current?.length === 1 && isContainer(current[0])) {
    const [id] = current;
    current = json.nodes[id].children;
    if (index.has(id)) {
      if (current?.length) scene.nodes = current;
      break;
    }
  }
}

// Points resolved from the same USD source are potential instances.
// The host also verifies normals, indices and all UVs before sharing.
function sourceMeshes({stage,primNodes}) {
  const sources = new Map();
  const repeats = [];
  for (const prim of stage.traverse()) {
    if (prim.typeName !== 'Mesh') continue;
    const index = primNodes.get(prim.path);
    const points = prim.getProperty('points')?.value;
    if (index === undefined || !points) continue;
    if (!sources.has(points)) sources.set(points,index);
    else repeats.push([index,sources.get(points)]);
  }
  return repeats;
}

export async function convertUsd(files) {
  const entries = new Map();
  const layers = [];
  const budget = new Budget({ maxDecodedBytes:512*1024*1024, maxOutputBytes:256*1024*1024 });
  for (const { path, file, bytes } of files) {
    if (entries.has(path)) throw new Error('Duplicate local file: ' + path);
    entries.set(path,file || bytes);
    if (/\.usd[acz]?$/i.test(path)) layers.push(path);
  }

  const resolver = async path => {
    if (/^(?:[a-z]+:|\/)/i.test(path)) throw new Error('Expected a local USD asset: ' + path);
    let payload = entries.get(path);
    if (!payload && path.includes('/')) {
      // The multi-file picker can strip directories. Accept only a unique,
      // flat companion, never a namesake in a different folder.
      const name = path.slice(path.lastIndexOf('/')+1);
      if (entries.has(name) && !files.some(f => f.path.endsWith('/'+name))) payload = entries.get(name);
    }
    if (!payload) throw new Error('Missing local USD asset: ' + path);
    if (payload instanceof Uint8Array) return payload;
    return new Uint8Array(await payload.arrayBuffer());
  };

  // Resolve composition before deciding which assets are standalone models.
  // A referenced part must not appear again as a loose object at the origin.
  const stages = new Map();
  const referenced = new Set();
  for (const identifier of layers) {
    if (referenced.has(identifier)) continue;
    const stage = await openStage(await resolver(identifier), { identifier,resolver,budget });
    for (const key of stage.layers.keys()) {
      if (key === identifier || key.includes('[')) continue;
      const path = entries.has(key) ? key : key.slice(key.lastIndexOf('/')+1);
      referenced.add(path);
      stages.delete(path);
    }
    stages.set(identifier,stage);
  }

  const result = [];
  for (const [path,stage] of stages) {
    if (!(stage.metersPerUnit > 0) || !Number.isFinite(stage.metersPerUnit)) throw new Error('Invalid USD unit.');
    if (!['Y','Z'].includes(stage.upAxis)) throw new Error('Unsupported USD up axis: ' + stage.upAxis);
    const converter = new USDToGLTF(stage,{ budget,log:message => { throw new Error(message); } });
    const builder = await converter.convert();
    unwrapDocument(converter);
    const bytes = builder.toGLB();
    result.push({ path,bytes, repeats:sourceMeshes(converter) });
  }
  return result;
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = async ({ data }) => {
    try {
      const models = await convertUsd(data);
      self.postMessage({ models },models.map(m => m.bytes.buffer));
    } catch (error) {
      self.postMessage({ error:error.message || String(error) });
    }
  };
}
