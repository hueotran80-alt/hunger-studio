import { glbImage, imageRole } from '../core/gltf-images.js';
import { variantMaterials } from '../core/material-variants.js';
import { assertExportActive } from './export-lifecycle.js';

// Canvas2D premultiplies alpha. Even a VideoFrame.copyTo() with a requested
// output format can trigger that conversion. Copy the native layout, then
// swizzle the channels as integers. Keep a readback path for older browsers.
async function readFrame(bitmap, pixels) {
  if (typeof VideoFrame === 'undefined') return false;
  let frame;
  try {
    frame = new VideoFrame(bitmap, { timestamp:0 });
    const { format } = frame;
    if (!['RGBA','BGRA','RGBX','BGRX'].includes(format)) return false;
    await frame.copyTo(pixels, { layout:[{ offset:0, stride:bitmap.width*4 }] });
    if (format[0] === 'B') {
      for (let i=0; i<pixels.length; i+=4) {
        const blue = pixels[i];
        pixels[i] = pixels[i+2];
        pixels[i+2] = blue;
      }
    }
    if (format[3] === 'X') for (let i=3; i<pixels.length; i+=4) pixels[i] = 255;
    return true;
  } catch { return false; }
  finally { frame?.close(); }
}

function readGl(bitmap, pixels) {
  const canvas = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(1,1) : document.createElement('canvas');
  const gl = canvas.getContext('webgl2', { antialias:false, depth:false });
  if (!gl) return false;
  try {
    gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,bitmap);
    gl.bindFramebuffer(gl.FRAMEBUFFER,gl.createFramebuffer());
    gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,gl.getParameter(gl.TEXTURE_BINDING_2D),0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return false;
    gl.readPixels(0,0,bitmap.width,bitmap.height,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
    return gl.getError() === gl.NO_ERROR && !gl.isContextLost();
  } finally { gl.getExtension('WEBGL_lose_context')?.loseContext(); }
}

export async function straightPixels(image, source) {
  const { width, height } = image;
  if (width * height > 4096 * 4096) throw new Error('Texture exceeds the lossless Share budget. Use DCC / Original size.');
  // GLTFLoader decodes ImageBitmaps with both conversions disabled. WBS
  // restores HTMLImageElements, for which we must decode the bytes again.
  const bitmap = typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap ? image : await createImageBitmap(
    new Blob([source.bytes], {type:source.mimeType}), {colorSpaceConversion:'none',premultiplyAlpha:'none'});
  try {
    if (bitmap.width === width && bitmap.height === height) {
      const pixels = new Uint8Array(width*height*4);
      if (await readFrame(bitmap,pixels) || readGl(bitmap,pixels)) return pixels;
    }
    throw new Error('Cannot preserve texture channels for Share. Use DCC / Original size.');
  } finally { if (bitmap !== image) bitmap.close(); }
}

// Canvas operations (resize, packing, normal sign changes, JPEG) must never
// apply a sibling opacity mask to RGB data. Work only on detached views.
export async function prepareRasterInputs(root, options) {
  const limit = options.maxTextureSize ?? Infinity;
  const targets = new Map();
  root[options.onlyVisible === false ? 'traverse' : 'traverseVisible'](mesh => {
    if (!mesh.isMesh) return;
    const tangent = mesh.geometry.hasAttribute('tangent');
    for (const mat of [mesh.material, ...variantMaterials(mesh)].flat()) {
      for (const slot of Object.keys(mat ?? {})) {
        const tex = mat[slot];
        if (!tex?.isTexture || !tex.image || tex.isDataTexture) continue;
        const image = tex.image, role = imageRole(mat, slot);
        const resize = Math.max(image.width, image.height) > limit;
        const sign = slot === 'normalMap' && (mat.normalScale?.x < 0 ||
          (tangent ? mat.normalScale?.y < 0 : mat.normalScale?.y > 0));
        const pack = slot === 'alphaMap' || (slot === 'map' && mat.alphaMap) ||
          ((slot === 'roughnessMap' || slot === 'metalnessMap') && mat.roughnessMap !== mat.metalnessMap);
        const auto = options.textureFormat === 'auto' && role === 'color';
        if (!resize && !sign && !pack && !auto && !tex.flipY) continue;
        targets.set(tex,role);
      }
    }
  });
  const cache = new Map();
  for (const [tex,role] of targets) {
    assertExportActive(options);
    const image = tex.image;
    if (!cache.has(image)) cache.set(image,{source:glbImage(image,Infinity),views:new Map()});
    const { source, views } = cache.get(image);
    if (!source) continue;
    if (!views.has(role)) {
      const { width:w, height:h } = image;
      const scale = Math.min(1,limit/Math.max(w,h));
      let input = image;
      if (source.mimeType !== 'image/jpeg' && (role === 'color' || role === 'data')) {
        const pixels = await straightPixels(image,source);
        for (let i=3; i<pixels.length; i+=4) pixels[i] = 255;
        input = document.createElement('canvas');
        input.width = w; input.height = h;
        input.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer),w,h),0,0);
      }
      if (scale < 1) {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1,Math.round(w*scale));
        canvas.height = Math.max(1,Math.round(h*scale));
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(input,0,0,canvas.width,canvas.height);
        input = canvas;
      }
      views.set(role,input);
    }
    tex.image = views.get(role);
  }
}
