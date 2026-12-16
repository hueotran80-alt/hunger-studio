// Three's parser reads its input asynchronously and cannot be interrupted.
// Capture by value while the existing synchronous export preparation is active;
// no export-only object, material or geometry is installed in the scene during parse.
import * as THREE from 'three';
import { assertExportActive } from './export-lifecycle.js';

function copyExtras(data) {
  if (!data) return {};
  // These are runtime references, not serializable glTF extras.
  const { vrm, _slotBuckets, _allMatrices, _autoLodGeoms, __originalMaterial,
    __boolOrigMaterial, _detachedRigHelpers, ...extras } = data;
  try { return JSON.parse(JSON.stringify(extras)); }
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

export function captureGltfExport(root, options) {
  const nodes = new Map();
  const geometryCopies = new Map();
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

  function textureCopy(texture) {
    if (textureCopies.has(texture)) return textureCopies.get(texture);
    assertExportActive(options);
    const copy = own(shallowSource(texture, {
      source: new THREE.TextureSource(imageCopy(texture.image)),
      userData: copyExtras(texture.userData),
    }).clone());
    textureCopies.set(texture, copy);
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
    const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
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
      if (copy[key]?.isTexture) copy[key] = textureCopy(copy[key]);
    }
    prepareNormalMap(copy.normalMap);
    return copy;
  }

  function nodeCopy(node) {
    assertExportActive(options);
    const fields = { userData: copyExtras(node.userData), children: [], animations: [] };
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
    // UUID-keyed animation channels resolve against the detached graph too.
    copy.uuid = node.uuid;
    nodes.set(node, copy);
    if (node.geometry?.isBufferGeometry) {
      if (!geometryCopies.has(node.geometry)) {
        const geometry = own(new THREE.BufferGeometry().copy(node.geometry));
        geometry.userData = copyExtras(node.geometry.userData);
        geometryCopies.set(node.geometry, geometry);
      }
      copy.geometry = geometryCopies.get(node.geometry);
    }
    if (node.material) {
      copy.material = Array.isArray(node.material) ? node.material.map(materialCopy) : materialCopy(node.material);
    }
    if (node.isInstancedMesh && node.morphTexture) copy.morphTexture = textureCopy(node.morphTexture);
    for (const child of node.children) copy.add(nodeCopy(child));
    return copy;
  }

  try {
    const target = nodeCopy(root);
    for (const [source, copy] of nodes) {
      if (source.target && nodes.has(source.target)) copy.target = nodes.get(source.target);
      if (source.isSkinnedMesh && source.skeleton) {
        const { bones, boneInverses } = source.skeleton;
        // Keep out-of-scope joints detached too. Out-of-scope nodes remain
        // absent from the exported hierarchy, just as for a targeted export.
        const detachedBones = bones.map(bone => nodes.get(bone) || (bone ? copyExportNode(bone, {
          userData: {}, children: [],
        }) : bone));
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
