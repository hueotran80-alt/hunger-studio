import { rememberGlbImage } from './gltf-images.js';

// Do these checks in beforeRoot, after Three has installed the actual set of
// plugins and before starting any request for a nested asset.
export function checkGltfResources(parser, { selfContained = false, maxDecodedBytes = Infinity, keepSourceImages = false } = {}) {
  const { json, extensions, options } = parser;
  for (const key of json.extensionsRequired || []) {
    if (!json.extensionsUsed?.includes(key) || !Object.hasOwn(extensions,key) ||
        (key === 'KHR_texture_basisu' && !options.ktx2Loader) ||
        (/^(EXT|KHR)_meshopt_compression$/.test(key) && !options.meshoptDecoder?.supported)) {
      throw new Error('Unsupported required glTF extension: ' + key);
    }
  }
  if (selfContained) {
    for (const part of [...(json.images || []), ...(json.buffers || [])]) {
      if (part.uri != null && !/^data:/i.test(part.uri)) {
        throw new Error('This GLB needs external assets. Export a self-contained file or open its folder in Studio.');
      }
    }
  }
  const binary = extensions.KHR_binary_glTF?.body;
  const buffers = json.buffers || [];
  if (binary && !buffers[0]?.uri && buffers[0]?.byteLength > binary.byteLength) {
    throw new Error('Truncated GLB binary buffer.');
  }
  let decodedBytes = 0;
  function checkRange(view) {
    const offset = view.byteOffset ?? 0;
    const length = view.byteLength;
    const size = buffers[view.buffer]?.byteLength;
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(length) || length <= 0 || length > size - offset) {
      throw new Error('Invalid glTF buffer view range.');
    }
  }
  for (const view of json.bufferViews || []) {
    checkRange(view);
    const codec = view.extensions?.EXT_meshopt_compression ?? view.extensions?.KHR_meshopt_compression;
    if (codec) {
      checkRange(codec);
      if (!Number.isSafeInteger(codec.count) || codec.count < 1 ||
          !Number.isSafeInteger(codec.byteStride) || codec.byteStride < 1 || codec.byteStride > 256 ||
          codec.count * codec.byteStride !== view.byteLength) {
        throw new Error('Invalid Meshopt buffer dimensions.');
      }
    }
    decodedBytes += view.byteLength;
    if (decodedBytes > maxDecodedBytes) throw new Error('Inline model exceeds the decoded buffer budget.');
  }

  // Three r187 can resolve a failed image as null and finish with a plain
  // white material. Fail the import before replacing a valid scene instead.
  const loadImage = parser.loadTextureImage.bind(parser);
  parser.loadTextureImage = async (index, source, loader) => {
    const texture = await loadImage(index,source,loader);
    if (!texture?.isTexture) {
      const image = json.images?.[source];
      const label = image?.name || (image?.uri && !/^data:/i.test(image.uri) ? image.uri.split(/[?#]/)[0] : '#' + source);
      throw new Error('Missing or unreadable glTF image ' + label + ' for texture ' + index);
    }
    if (keepSourceImages) await rememberGlbImage(parser,source,texture.image);
    const hint = json.samplers?.[json.textures?.[index]?.sampler]?.extras?.studioAnisotropy;
    if (Number.isInteger(hint) && hint > 1 && hint <= 16) texture.anisotropy = hint;
    return texture;
  };
}
