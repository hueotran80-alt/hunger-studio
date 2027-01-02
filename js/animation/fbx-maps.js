import { Matrix3, Vector2, RGBAFormat, UnsignedByteType, MirroredRepeatWrapping } from 'three';
import { zlibSync } from 'three/addons/libs/fflate.module.js';
import { pngRaster } from '../core/png-raster.js';
import { glbImage } from '../core/gltf-images.js';

const channels = { map:'DiffuseColor', normalMap:'NormalMap', emissiveMap:'EmissiveColor' };

function encoded(texture) {
  const image = texture.image;
  const original = glbImage(image,Infinity);
  if (original) return original;
  const {width, height} = image || {};
  if (!width || !height) throw new Error('Wait for the FBX texture to finish loading.');
  if (texture.isDataTexture && texture.format === RGBAFormat && texture.type === UnsignedByteType) {
    const stride = width*4+1;
    const rows = new Uint8Array(height*stride);
    for (let y=0; y<height; y++) rows.set(image.data.subarray(y*width*4,(y+1)*width*4),y*stride+1);
    return { mimeType:'image/png', bytes:pngRaster(zlibSync(rows),width,height,4) };
  }
  // Painted canvases, FBXLoader's embedded blobs and standalone images.
  // Never put a local path, blob URL or external URL into the FBX.
  if (image.data || typeof document === 'undefined') throw new Error('Cannot encode the FBX texture. Bake it to an image first.');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(image,0,0,width,height);
  const url = canvas.toDataURL('image/png');
  if (!url.startsWith('data:image/png;base64,')) throw new Error('FBX image encoding failed.');
  return { mimeType:'image/png', bytes:Uint8Array.from(atob(url.split(',')[1]),c=>c.charCodeAt(0)) };
}

function transform(texture) {
  if (!texture.matrixAutoUpdate) return texture.matrix.clone();
  const { offset,repeat,rotation,center } = texture;
  return new Matrix3().setUvTransform(offset.x,offset.y,repeat.x,repeat.y,rotation,center.x,center.y);
}

// The portable FBX material path uses one UV set. Bake its affine mapping
// per face, so materials can disagree on the channel, V origin or transform.
export function fbxMaps({inspect = false, vi = false} = {}) {
  const byMaterial = new Map(), sources = new Map(), warnings = new Set();
  function bindings(mat) {
    if (byMaterial.has(mat)) return byMaterial.get(mat);
    const maps = [];
    for (const [slot,property] of Object.entries(channels)) {
      const tex = mat?.[slot];
      if (!tex) continue;
      const matrix = transform(tex), first = maps[0];
      if (first && (first.tex.channel !== tex.channel || first.tex.flipY !== tex.flipY || !first.matrix.equals(matrix))) {
        const mapping = slot+' (UV'+(tex.channel || 0)+')';
        warnings.add(vi ? 'Bỏ '+mapping+' vì dùng ánh xạ UV khác.' :
          'Omitted '+mapping+' because it uses a different UV mapping.');
        continue;
      }
      if ([tex.wrapS,tex.wrapT].includes(MirroredRepeatWrapping)) {
        warnings.add(vi ? slot+' sẽ lặp ảnh thay vì lặp đối xứng.' : 'Mirrored wrapping exported as repeat on '+slot+'.');
      }
      if (!inspect && !sources.has(tex.image)) sources.set(tex.image,encoded(tex));
      maps.push({ tex, property, matrix, source:sources.get(tex.image) });
    }
    const omitted = Object.keys(mat || {}).filter(k=>mat[k]?.isTexture && !Object.hasOwn(channels,k));
    if (omitted.length) {
      warnings.add((vi ? 'Bỏ các kênh vật liệu ' : 'Omitted material maps ') + omitted.sort().join(', ')+'.');
    }
    byMaterial.set(mat,maps);
    return maps;
  }

  function layersFor(mesh) {
    const geometry = mesh.geometry;
    const sets = Object.keys(geometry.attributes).filter(k=>/^uv\d*$/.test(k));
    if (sets.length > 1) warnings.add(vi
      ? 'Chỉ xuất một bộ UV cho mỗi mặt. Các bộ UV bổ sung sẽ bị bỏ.'
      : 'Only one UV mapping per face. Additional UV sets will be omitted.');
    return [mesh.material].flat().map(mat=>{
      const info = bindings(mat)[0], channel = info?.tex.channel;
      const attr = geometry.getAttribute(channel ? 'uv'+channel : 'uv');
      if (info && !attr) throw new Error('Missing UV channel for FBX texture on '+mesh.name);
      return { attr, info };
    });
  }
  function uvLayer(mesh, indices, materialIndices) {
    const geometry = mesh.geometry;
    const layers = layersFor(mesh);
    if (!layers.some(l=>l.attr)) return {};
    const direct = layers.length === 1;
    const count = direct ? geometry.attributes.position.count : indices.length;
    const uvIndex = new Int32Array(indices.length), uvs = new Float64Array(count*2);
    const uv = new Vector2();
    for (let i=0; i<indices.length; i++) {
      const index = indices[i] < 0 ? ~indices[i] : indices[i];
      const dst = direct ? index : i;
      uvIndex[i] = dst;
      const {attr,info} = layers[materialIndices[Math.floor(i/3)]] || layers[0];
      if (!attr) continue;
      uv.fromBufferAttribute(attr,index);
      if (info) {
        uv.applyMatrix3(info.matrix);
        if (!info.tex.flipY) uv.y = 1-uv.y;
      }
      uv.toArray(uvs,dst*2);
    }
    return { uvIndex,uvs };
  }
  return { bindings, layersFor, uvLayer, warnings };
}
