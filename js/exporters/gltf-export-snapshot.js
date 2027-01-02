import { FBX_POINT } from '../core/fbx-points.js';
import { applyPlaybackRest } from '../animation/animation-rest.js';
// Three's parser reads its input asynchronously and cannot be interrupted.
// Capture by value while the existing synchronous export preparation is active;
// no export-only object, material or geometry is installed in the scene during parse.
import * as THREE from 'three';
import { assertExportActive } from './export-lifecycle.js';
import { originalLabel, portableExtras } from '../core/gltf-extras.js';
import { imageRole } from '../core/gltf-images.js';
import { copyCameraFrame } from '../core/camera-frame.js';
import { copyVariants, variantBinding } from '../core/material-variants.js';
import { isEditorNode, rigExportScope } from './export-scope.js';
import { StaticGeometryGenerator } from 'three-mesh-bvh';

export function exchangeNames(writer) {
  return { writeNode(object, def) {
    // Per-instance weights override shared mesh defaults in glTF.
    const weights = object.morphTargetInfluences;
    if (weights?.length && def.mesh != null) {
      const defaults = writer.json.meshes[def.mesh].weights;
      if (weights.some((w,i) => w !== (defaults?.[i] ?? 0))) def.weights = weights.slice();
    }
    if (typeof object._gltfLabel === 'string') def.name = object._gltfLabel;
    if (def.camera !== undefined && typeof object._gltfCameraName === 'string') {
      writer.json.cameras[def.camera].name = object._gltfCameraName;
    }
    // An omitted aspect lets the receiver frame the shot to its viewport.
    if (def.camera !== undefined && object._gltfAutoAspect && object.aspect === 1) {
      delete writer.json.cameras[def.camera].perspective.aspectRatio;
    }
    const index = def.extensions?.KHR_lights_punctual?.light;
    if (index !== undefined && typeof object._gltfLightName === 'string') {
      writer.json.extensions.KHR_lights_punctual.lights[index].name = object._gltfLightName;
    }
  }};
}

function copyExtras(data, isLight) {
  if (!data) return {};
  try { return JSON.parse(JSON.stringify(portableExtras(data, isLight))); }
  catch (_) { return {}; } // As in Three: omit non-JSON extras, not the model.
}

// Feed the existing type-specific copy methods without recursing into live
// children or asking Three to serialize circular runtime metadata.
function shallowSource(source, fields) {
  return Object.create(source, Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, { value }]),
  ));
}

// Some editor helpers subclass Three objects but require a live scene or bone
// in their constructors, so only instantiate the types consumed by GLTFExporter.
const NODE_TYPES = [
  ['Scene', THREE.Scene], ['SkinnedMesh', THREE.SkinnedMesh], ['InstancedMesh', THREE.InstancedMesh],
  ['Mesh', THREE.Mesh], ['LineSegments', THREE.LineSegments], ['LineLoop', THREE.LineLoop],
  ['Line', THREE.Line], ['Points', THREE.Points], ['Bone', THREE.Bone], ['Group', THREE.Group],
  ['PerspectiveCamera', THREE.PerspectiveCamera], ['OrthographicCamera', THREE.OrthographicCamera],
  ['DirectionalLight', THREE.DirectionalLight], ['SpotLight', THREE.SpotLight], ['PointLight', THREE.PointLight],
  ['Light', THREE.Light],
];
function copyExportNode(source, fields) {
  const type = NODE_TYPES.find(([name]) => source[`is${name}`])?.[1] || THREE.Object3D;
  return new type().copy(shallowSource(source, fields), false);
}

export function captureGltfExport(root, options, defaults) {
  const { content, transforms } = rigExportScope(root, options);
  if (!content.has(root)) throw new Error('No visible model to export.');
  const nodes = new Map();
  const geometryCopies = new Map();
  const variantSets = new Map();
  const materialCopies = new Map();
  const textureCopies = new Map();
  const imageCopies = new Map();
  const owned = new Set();
  const own = resource => { owned.add(resource); return resource; };
  const dispose = () => {
    for (const resource of owned) {
      try { resource.dispose(); } catch (_) {}
    }
    owned.clear();
  };

  function imageCopy(image) {
    if (!image || typeof image !== 'object') return image;
    if (imageCopies.has(image)) return imageCopies.get(image);
    let copy = image;
    if (typeof image.data?.slice === 'function' && ArrayBuffer.isView(image.data)) {
      copy = { ...image, width: image.width, height: image.height, data: image.data.slice() };
    } else if (Array.isArray(image)) {
      copy = image.map(imageCopy);
    } else {
      const isCanvas = (typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement) ||
        (typeof OffscreenCanvas !== 'undefined' && image instanceof OffscreenCanvas);
      if (isCanvas) {
        copy = typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(image.width, image.height) : document.createElement('canvas');
        copy.width = image.width;
        copy.height = image.height;
        copy.getContext('2d').drawImage(image, 0, 0);
      }
      // Decoded image elements and immutable bitmaps are only read. Neither the
      // detached texture's dispose() nor scene texture disposal closes them.
    }
    imageCopies.set(image, copy);
    return copy;
  }

  function textureCopy(texture, role) {
    let views = textureCopies.get(texture);
    if (!views) textureCopies.set(texture, views = new Map());
    if (views.has(role)) return views.get(role);
    assertExportActive(options);
    const copy = own(shallowSource(texture, {
      source: new THREE.TextureSource(imageCopy(texture.image)),
      userData: copyExtras(texture.userData),
    }).clone());
    if (options.displayOnly) copy.name = '';
    views.set(role, copy);
    copy.mipmaps = texture.mipmaps.map(imageCopy);
    return copy;
  }

  // Three bakes tangent-space channel signs with drawImage(), which cannot
  // read the raw RGBA8 object produced by ProceduralTextureClient. Adapt the
  // detached source only and let Three handle tangent conventions and flipY.
  function prepareNormalMap(map) {
    if (!map?.isDataTexture || map.type !== THREE.UnsignedByteType ||
        map.format !== THREE.RGBAFormat || typeof ImageData === 'undefined') return;
    const { data, width, height } = map.image;
    if (!ArrayBuffer.isView(data) || data.byteLength !== width * height * 4) return;
    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height) : document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const pixels = new Uint8ClampedArray(data);
    // Alpha is unused on a glTF normal. Canvas would erase RGB at alpha 0.
    for (let i=3; i<pixels.length; i+=4) pixels[i] = 255;
    canvas.getContext('2d').putImageData(new ImageData(pixels, width, height), 0, 0);
    map.image = canvas;
  }

  function materialCopy(material) {
    if (!material?.isMaterial) return material;
    if (materialCopies.has(material)) return materialCopies.get(material);
    assertExportActive(options);
    const copy = own(shallowSource(material, { userData: copyExtras(material.userData) }).clone());
    materialCopies.set(material, copy);
    // The standard glTF materials use direct texture slots; the existing VRM
    // preparation has already resolved its MToon uniform samplers.
    for (const key of Object.keys(copy)) {
      if (copy[key]?.isTexture) copy[key] = textureCopy(copy[key], imageRole(copy,key));
    }
    prepareNormalMap(copy.normalMap);
    return copy;
  }

  function nodeCopy(node) {
    assertExportActive(options);
    if (transforms.has(node)) {
      const copy = node.isBone ? new THREE.Bone() : new THREE.Group();
      copy.copy(shallowSource(node,{ userData:{}, children:[], animations:[] }),false);
      copy.visible = true;
      return attach(node,copy);
    }
    const fields = { userData: copyExtras(node.userData, node.isLight), children: [], animations: [] };
    if (node.isScene) {
      Object.assign(fields, { background: null, environment: null, overrideMaterial: null });
    }
    if (node.target?.isObject3D) {
      fields.target = new THREE.Object3D().copy(shallowSource(node.target, { userData: {}, children: [] }), false);
    }
    // InstancedMesh.copy() clones morphTexture with a shared TextureSource.
    // Redirect that clone through the export-owned texture copier instead.
    if (node.isInstancedMesh) fields.morphTexture = null;
    const copy = copyExportNode(node, fields);
    copy._gltfLabel = originalLabel(node);
    if (node.isCamera) {
      copyCameraFrame(node,copy);
      copy._gltfAutoAspect = node.isPerspectiveCamera && node.userData._gltfAutoAspect === true;
      if (!options.displayOnly) copy._gltfCameraName = node.userData._gltfCameraName;
    }
    if (node.isLight && !options.displayOnly) copy._gltfLightName = node.userData._gltfLightName;
    if (node.geometry?.isBufferGeometry) {
      // Three caches meshes by geometry and default material. Two primitives
      // can share both while having different variant mappings.
      const binding = !options.displayOnly && variantBinding(node);
      let key = node.geometry;
      if (binding) {
        // Instances of the same primitive still share their vertex data.
        if (!variantSets.has(binding.set)) variantSets.set(binding.set,variantSets.size);
        key = JSON.stringify([node.geometry.id, variantSets.get(binding.set),
          binding.mappings.map(({material, ...m}) => [material.id, m])]);
      }
      if (node.morphTargetDictionary) key = JSON.stringify([typeof key === 'string' ? key : key.id, node.morphTargetDictionary]);
      if (!geometryCopies.has(key)) {
        const geometry = own(new THREE.BufferGeometry().copy(node.geometry));
        geometry.deleteAttribute(FBX_POINT);
        geometry.userData = copyExtras(node.geometry.userData);
        geometryCopies.set(key, geometry);
      }
      copy.geometry = geometryCopies.get(key);
    }
    if (node.material) {
      copy.material = Array.isArray(node.material) ? node.material.map(materialCopy) : materialCopy(node.material);
      if (!options.displayOnly) copyVariants(node, copy, materialCopy);
    }
    if (node.isInstancedMesh && node.morphTexture) copy.morphTexture = textureCopy(node.morphTexture);
    return attach(node,copy);
  }

  function attach(node,copy) {
    // UUID-keyed animation channels resolve against the detached graph too.
    copy.uuid = node.uuid;
    applyPlaybackRest(copy,defaults?.get(node.uuid));
    nodes.set(node, copy);
    const generatedAim = node.target?.parent === node && node.target.userData._gltfLightAim;
    if (generatedAim) copy.target = null;
    for (const child of node.children) {
      // KHR_lights_punctual encodes direction via local -Z. Three creates
      // an aim helper on every import. Never discard an authored sibling
      // (even one at exactly the same coordinates) or a parent of real data.
      if (generatedAim && child === node.target && !child.name && !child.children.length &&
          !child.animations.length && !Object.keys(portableExtras(child.userData)).length) {
        continue;
      }
      if (content.has(child) || transforms.has(child)) copy.add(nodeCopy(child));
    }
    if (generatedAim) {
      const aim = node.target.position.clone().multiply(node.scale);
      if (!aim.lengthSq()) throw new Error('A light target must differ from the light position.');
      if (aim.x !== 0 || aim.y !== 0 || aim.z > 0) {
        // A user moved the target. Keep the original transform, animation
        // and authored children on the parent and aim just the emitter.
        const pivot = new THREE.Group();
        pivot.copy(shallowSource(node, { children:[], animations:[], userData:copy.userData }), false);
        pivot.uuid = node.uuid;
        nodes.set(node,pivot);
        if (copy.children.length) pivot.add(...copy.children.slice());
        copy.uuid = THREE.MathUtils.generateUUID();
        copy.name = '';
        copy.position.set(0,0,0);
        copy.scale.set(1,1,1);
        copy.quaternion.setFromUnitVectors(new THREE.Vector3(0,0,-1),node.target.position.clone().normalize());
        copy.updateMatrix();
        copy.userData = {};
        pivot.add(copy);
        return pivot;
      }
    }
    return copy;
  }

  try {
    const target = nodeCopy(root);
    for (const [source, copy] of nodes) {
      if (source.target && nodes.has(source.target)) copy.target = nodes.get(source.target);
      if (source.isSkinnedMesh && source.skeleton) {
        const { bones, boneInverses } = source.skeleton;
        const detachedBones = bones.map(bone => nodes.get(bone));
        copy.skeleton = own(new THREE.Skeleton(detachedBones, boneInverses.map(matrix => matrix.clone())));
      }
    }
    assertExportActive(options);
    return { target, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}

// GLTFExporter wraps non-Scene inputs in an extra node. Reusing the
// document scene prevents a growing chain of wrappers on each round trip.
// Never promote actual model groups or discard transforms or animation.
export function asGltfDocument(source, snapshot, clips) {
  const identity = new THREE.Matrix4();
  const canPromote = node => {
    if (!node?.isGroup || !node.visible) return false;
    if (node.matrixAutoUpdate) node.updateMatrix();
    if (!node.matrix.equals(identity)) return false;
    return !clips.some(c => c.tracks.some(t => {
      const name = THREE.PropertyBinding.parseTrackName(t.name).nodeName;
      return !name || name === node.uuid || name === node.name;
    }));
  };
  if (!canPromote(snapshot)) return snapshot;
  let root = snapshot;
  if (source.userData.isSystemObject && source.children.length === 1 && source.children[0].userData._gltfDocument &&
      canPromote(snapshot.children[0])) root = snapshot.children[0];
  const scene = new THREE.Scene();
  scene.name = root.name;
  scene.userData = root.userData;
  for (const child of [...root.children]) scene.add(child);
  return scene;
}

// Preserve each ancestor's local TRS separately. Decomposing a single
// matrixWorld loses shear under rotated, non-uniformly scaled parents.
export function placeSelection(source, copy, space = 'world', stopBefore = null) {
  if (space === 'local') {
    copy.position.setScalar(0);
    copy.quaternion.identity();
    copy.scale.setScalar(1);
    copy.updateMatrix();
  } else if (space === 'world') {
    source.updateWorldMatrix(true,false);
    const identity = new THREE.Matrix4();
    for (let p = source.parent; p && p !== stopBefore; p = p.parent) {
      if (p.matrix.equals(identity)) continue;
      const wrapper = new THREE.Group();
      wrapper.name = p.name;
      wrapper._gltfLabel = originalLabel(p);
      wrapper.position.copy(p.position);
      wrapper.quaternion.copy(p.quaternion);
      wrapper.scale.copy(p.scale);
      wrapper.matrixAutoUpdate = p.matrixAutoUpdate;
      wrapper.matrix.copy(p.matrix);
      wrapper.add(copy);
      copy = wrapper;
    }
  } else throw new Error('Unknown selection coordinate space.');
  copy.updateWorldMatrix(false,true);
  return copy;
}

// Sample the same morphs and joint transforms as the editor. Work on one
// mesh at a time so UV layers, material groups and child transforms survive.
function currentPose(mesh) {
  const g = mesh.geometry;
  const fields = { children:[], visible:true, matrixWorld:new THREE.Matrix4() };
  if (mesh.isSkinnedMesh) {
    if (!mesh.skeleton?.bones.length || !g.attributes.skinWeight || !g.attributes.skinIndex) {
      throw new Error('Missing skin or skeleton for ' + mesh.name);
    }
    // A selection can reference joints outside its own subtree.
    for (const bone of mesh.skeleton.bones) bone.updateWorldMatrix(true,false);
    fields.skeleton = new THREE.Skeleton(mesh.skeleton.bones,mesh.skeleton.boneInverses);
    fields.bindMatrixInverse = (mesh.bindMode === THREE.AttachedBindMode
      ? mesh.matrixWorld : mesh.bindMatrix).clone().invert();
  }
  // Parent transforms (including reflections) are applied later by each
  // writer. The generator otherwise reverses the winding for a negative scale.
  const generator = new StaticGeometryGenerator(shallowSource(mesh,fields));
  generator.attributes = ['position','normal','tangent'].filter(k => g.hasAttribute(k));
  generator.applyWorldTransforms = false;
  generator.useGroups = false;
  const posed = generator.generate();
  for (const [name,attribute] of Object.entries(g.attributes)) {
    if (!posed.hasAttribute(name) && name !== 'skinWeight' && name !== 'skinIndex') {
      posed.setAttribute(name,attribute);
    }
  }
  if (!posed.attributes.position.array.every(Number.isFinite)) throw new Error('Invalid pose: ' + mesh.name);
  posed.groups = g.groups.map(group => ({...group}));
  posed.drawRange = {...g.drawRange};
  return posed;
}

// Static formats have no EXT_mesh_gpu_instancing. Keep each occurrence
// without duplicating geometry buffers or mutating editor transforms.
export function exportHierarchy(root, selection, options, format, defaults) {
  root.updateWorldMatrix(true,true);
  const expand = format !== '3mf';
  const posed = new Set();
  let needsCopy = !!selection || format === 'usdz';
  root[options.onlyVisible === false ? 'traverse' : 'traverseVisible'](o => {
    if ((expand && o.isInstancedMesh) || defaults?.has(o.uuid)) needsCopy = true;
    if (format !== 'fbx' && o.isMesh && (o.isSkinnedMesh || o.morphTargetInfluences?.some(Boolean))) posed.add(o);
  });
  // USD conversion rewrites UV sets and prunes helpers. Always detach it.
  if (!needsCopy && !posed.size) return root;
  const nodes = new Map();
  function visit(o) {
    const instance = o.isInstancedMesh && expand;
    const fields = { userData:{}, children:[], target:new THREE.Object3D() };
    let copy;
    if (instance) copy = new THREE.Group().copy(shallowSource(o,fields),false);
    else if (posed.has(o)) {
      copy = new THREE.Mesh().copy(shallowSource(o, {
        ...fields, geometry:currentPose(o), morphTargetInfluences:undefined, morphTargetDictionary:undefined,
      }),false);
    } else copy = copyExportNode(o,fields);
    nodes.set(o,copy);
    copy.uuid = o.uuid;
    applyPlaybackRest(copy, defaults?.get(o.uuid));
    copy.userData = { ...o.userData };
    if (instance) {
      for (let i=0; i<o.count; ++i) {
        const object = new THREE.Mesh(o.geometry,o.material);
        object.name = (o.name || 'Instance') + '_' + (i+1);
        o.getMatrixAt(i,object.matrix);
        object.matrix.decompose(object.position,object.quaternion,object.scale);
        if (o.instanceColor) {
          const tint = new THREE.Color();
          o.getColorAt(i,tint);
          const colorize = mat => {
            const m = mat.clone();
            m.color?.multiply(tint);
            return m;
          };
          object.material = Array.isArray(o.material) ? o.material.map(colorize) : colorize(o.material);
        }
        copy.add(object);
      }
    }
    for (const child of o.children) {
      if (isEditorNode(child) || (format !== 'fbx' && options.onlyVisible !== false && !child.visible)) continue;
      copy.add(visit(child));
    }
    return copy;
  }
  const copy = visit(root);
  for (const [o,node] of nodes) {
    if (node.isSkinnedMesh && o.skeleton) {
      const bones = o.skeleton.bones.map(b => nodes.get(b));
      if (bones.some(b => !b)) throw new Error('Select the full rig including its skeleton.');
      node.skeleton = new THREE.Skeleton(bones, o.skeleton.boneInverses.map(m => m.clone()));
    }
  }
  const placed = placeSelection(root, copy, selection ? options.selectionSpace : 'world', options.previewParent);
  if (format === 'usdz' && !selection && root.userData.isSystemObject && placed === copy) {
    return asGltfDocument(root,copy,options.animations || []);
  }
  // FBX writes a non-system group as a model, including the selected root.
  // Only non-identity ancestors needed for world placement belong above it.
  return placed;
}
