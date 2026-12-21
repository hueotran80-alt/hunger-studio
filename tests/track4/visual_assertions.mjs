/**
 * Real RGBA PNG pixel decoding (both Node 5-filter unfilterer and Chromium Image.decode + getImageData),
 * anti-false-green visual validators (Viewport, Pathtrace AgX vs False Color, Inspect Sheet),
 * and real GLTFLoader + MeshoptDecoder artifact validation.
 */
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createGLTFLoader } from '../../js/core/gltf-loader-factory.js';

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes 8-bit PNG (colorType 2 RGB or 6 RGBA, non-interlaced) into true unfiltered RGBA pixels in Node.
 */
export function decodePngRgbaNode(input) {
  const raw = Buffer.isBuffer(input)
    ? input
    : Buffer.from(String(input || '').includes(',') ? String(input).split(',', 2)[1] : String(input || ''), 'base64');
  assert.ok(raw.length >= 33, `PNG too small (${raw.length} bytes)`);
  assert.deepEqual([...raw.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'Invalid PNG signature');
  assert.equal(raw.toString('ascii', 12, 16), 'IHDR', 'Missing PNG IHDR');
  const width = raw.readUInt32BE(16);
  const height = raw.readUInt32BE(20);
  const bitDepth = raw[24];
  const colorType = raw[25];
  assert.equal(bitDepth, 8, `Unsupported PNG bit depth ${bitDepth}`);
  assert.ok(colorType === 2 || colorType === 6, `Unsupported PNG colorType ${colorType}`);
  const bpp = colorType === 6 ? 4 : 3;

  const idats = [];
  let off = 8;
  let sawIend = false;
  while (off + 12 <= raw.length) {
    const len = raw.readUInt32BE(off);
    const type = raw.toString('ascii', off + 4, off + 8);
    if (off + 12 + len > raw.length) throw new Error(`Truncated PNG chunk ${type}`);
    if (type === 'IDAT') idats.push(raw.subarray(off + 8, off + 8 + len));
    off += 12 + len;
    if (type === 'IEND') { sawIend = true; break; }
  }
  assert.ok(idats.length > 0 && sawIend, 'PNG missing IDAT or IEND');

  const inflated = zlib.inflateSync(Buffer.concat(idats));
  const stride = width * bpp;
  assert.equal(inflated.length, height * (stride + 1), 'Inflated PNG byte length mismatch');

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const rawByte = inflated[srcOff + x];
      const a = x >= bpp ? recon[dstOff + x - bpp] : 0;
      const b = y > 0 ? recon[dstOff - stride + x] : 0;
      const c = (x >= bpp && y > 0) ? recon[dstOff - stride + x - bpp] : 0;
      let val;
      if (filter === 0) val = rawByte;
      else if (filter === 1) val = (rawByte + a) & 0xff;
      else if (filter === 2) val = (rawByte + b) & 0xff;
      else if (filter === 3) val = (rawByte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (rawByte + paeth(a, b, c)) & 0xff;
      else throw new Error(`Unknown PNG filter ${filter}`);
      recon[dstOff + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (bpp === 4) {
    rgba.set(recon);
  } else {
    for (let i = 0, j = 0; i < width * height; i += 1, j += 3) {
      rgba[i * 4] = recon[j];
      rgba[i * 4 + 1] = recon[j + 1];
      rgba[i * 4 + 2] = recon[j + 2];
      rgba[i * 4 + 3] = 255;
    }
  }
  return { width, height, rgba };
}

export function analyzeRgbaPixels(width, height, rgba) {
  const total = width * height;
  assert.ok(total > 0 && rgba.length === total * 4, `Invalid RGBA buffer (${width}x${height}, len=${rgba.length})`);
  // Background reference: top-left corner pixel
  const bgR = rgba[0];
  const bgG = rgba[1];
  const bgB = rgba[2];
  let minLuma = 255;
  let maxLuma = 0;
  let sumLuma = 0;
  let nonBlack = 0;
  let nonWhite = 0;
  let fgCount = 0;
  let chromaCount = 0;
  const buckets = new Set();

  for (let i = 0; i < total; i += 1) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (luma < minLuma) minLuma = luma;
    if (luma > maxLuma) maxLuma = luma;
    sumLuma += luma;
    if (luma > 8) nonBlack += 1;
    if (luma < 247) nonWhite += 1;
    if (Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) >= 24) fgCount += 1;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (sat >= 28) chromaCount += 1;
    buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
  }
  return {
    width,
    height,
    minLuma: Number(minLuma.toFixed(1)),
    maxLuma: Number(maxLuma.toFixed(1)),
    meanLuma: Number((sumLuma / total).toFixed(1)),
    lumaRange: Number((maxLuma - minLuma).toFixed(1)),
    nonBlackRatio: nonBlack / total,
    nonWhiteRatio: nonWhite / total,
    fgRatio: fgCount / total,
    chromaRatio: chromaCount / total,
    distinctBuckets: buckets.size,
  };
}

export function diffRgbaBuffers(rgbaA, rgbaB) {
  assert.equal(rgbaA.length, rgbaB.length, 'Cannot diff RGBA buffers of different lengths');
  const total = rgbaA.length / 4;
  let sumAbs = 0;
  let changed = 0;
  for (let i = 0; i < total; i += 1) {
    const o = i * 4;
    const d = Math.abs(rgbaA[o] - rgbaB[o]) + Math.abs(rgbaA[o + 1] - rgbaB[o + 1]) + Math.abs(rgbaA[o + 2] - rgbaB[o + 2]);
    sumAbs += d / 3;
    if (d >= 30) changed += 1;
  }
  return { meanAbsRgbDiff: Number((sumAbs / total).toFixed(2)), changedPixelRatio: changed / total };
}

/**
 * Decodes PNG directly inside Chromium using Image.decode() + Canvas 2D getImageData(),
 * returning pixel stats + optional 2x2 panel stats (no PNG filter byte shortcuts).
 */
export async function decodePngStatsInChrome(cdp, base64OrDataUrl, { gridPanels = false } = {}) {
  const dataUrl = String(base64OrDataUrl || '').startsWith('data:')
    ? String(base64OrDataUrl)
    : `data:image/png;base64,${base64OrDataUrl}`;
  return cdp.evalAsync(`(async () => {
    const img = new Image();
    img.src = ${JSON.stringify(dataUrl)};
    await img.decode();
    const w = img.naturalWidth, h = img.naturalHeight;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, w, h).data;
    const analyzeRegion = (x0, y0, rw, rh) => {
      const idx0 = (y0 * w + x0) * 4;
      const bgR = data[idx0], bgG = data[idx0 + 1], bgB = data[idx0 + 2];
      let minL = 255, maxL = 0, sumL = 0, nonBlack = 0, nonWhite = 0, fg = 0, chroma = 0;
      const buckets = new Set();
      for (let y = y0; y < y0 + rh; y += 1) {
        for (let x = x0; x < x0 + rw; x += 1) {
          const o = (y * w + x) * 4;
          const r = data[o], g = data[o + 1], b = data[o + 2];
          const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          if (l < minL) minL = l; if (l > maxL) maxL = l;
          sumL += l;
          if (l > 8) nonBlack += 1;
          if (l < 247) nonWhite += 1;
          if (Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) >= 24) fg += 1;
          if (Math.max(r, g, b) - Math.min(r, g, b) >= 28) chroma += 1;
          buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
        }
      }
      const total = rw * rh;
      return {
        width: rw, height: rh,
        minLuma: Number(minL.toFixed(1)), maxLuma: Number(maxL.toFixed(1)),
        meanLuma: Number((sumL / total).toFixed(1)), lumaRange: Number((maxL - minL).toFixed(1)),
        nonBlackRatio: nonBlack / total, nonWhiteRatio: nonWhite / total,
        fgRatio: fg / total, chromaRatio: chroma / total, distinctBuckets: buckets.size,
      };
    };
    const stats = analyzeRegion(0, 0, w, h);
    let panels = null;
    if (${JSON.stringify(Boolean(gridPanels))} && w >= 4 && h >= 4) {
      const hw = Math.floor(w / 2), hh = Math.floor(h / 2);
      panels = [
        analyzeRegion(0, 0, hw, hh),
        analyzeRegion(hw, 0, w - hw, hh),
        analyzeRegion(0, hh, hw, h - hh),
        analyzeRegion(hw, hh, w - hw, h - hh),
      ];
    }
    return { stats, panels };
  })()`, 15000);
}

export async function comparePngPairInChrome(cdp, b64A, b64B) {
  const urlA = String(b64A).startsWith('data:') ? b64A : `data:image/png;base64,${b64A}`;
  const urlB = String(b64B).startsWith('data:') ? b64B : `data:image/png;base64,${b64B}`;
  return cdp.evalAsync(`(async () => {
    const load = async (u) => {
      const img = new Image(); img.src = u; await img.decode();
      const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
      const ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(img, 0, 0);
      return { w: c.width, h: c.height, data: ctx.getImageData(0, 0, c.width, c.height).data };
    };
    const [a, b] = await Promise.all([load(${JSON.stringify(urlA)}), load(${JSON.stringify(urlB)})]);
    if (a.w !== b.w || a.h !== b.h) return { mismatch: true, aw: a.w, ah: a.h, bw: b.w, bh: b.h };
    const total = a.w * a.h;
    let sumAbs = 0, changed = 0;
    for (let i = 0; i < total; i += 1) {
      const o = i * 4;
      const d = Math.abs(a.data[o] - b.data[o]) + Math.abs(a.data[o + 1] - b.data[o + 1]) + Math.abs(a.data[o + 2] - b.data[o + 2]);
      sumAbs += d / 3;
      if (d >= 30) changed += 1;
    }
    return { mismatch: false, meanAbsRgbDiff: Number((sumAbs / total).toFixed(2)), changedPixelRatio: changed / total };
  })()`, 15000);
}

export function assertViewportImageValid(stats, label = 'viewport') {
  assert.ok(stats && stats.width > 0 && stats.height > 0, `${label}: empty dimensions`);
  assert.ok(stats.nonBlackRatio >= 0.05, `${label}: image is completely/mostly black (${JSON.stringify(stats)})`);
  assert.ok(stats.nonWhiteRatio >= 0.05, `${label}: image is completely/mostly white (${JSON.stringify(stats)})`);
  assert.ok(stats.lumaRange >= 20, `${label}: image lacks luminance contrast (solid/flat: ${JSON.stringify(stats)})`);
  assert.ok(stats.distinctBuckets >= 5, `${label}: image lacks color diversity (${JSON.stringify(stats)})`);
  assert.ok(stats.fgRatio >= 0.008, `${label}: no rendered geometry foreground distinct from background (${JSON.stringify(stats)})`);
}

export function assertPathtracePairValid(agxStats, fcStats, diff, label = 'pathtrace') {
  for (const [tag, s] of [['agx', agxStats], ['false_color', fcStats]]) {
    assert.ok(s && s.width > 0 && s.height > 0, `${label}(${tag}): empty dimensions`);
    assert.ok(s.nonBlackRatio >= 0.05 && s.maxLuma >= 35, `${label}(${tag}): black/empty render (${JSON.stringify(s)})`);
    assert.ok(s.nonWhiteRatio >= 0.05 && s.minLuma <= 225, `${label}(${tag}): washed-out white render (${JSON.stringify(s)})`);
    assert.ok(s.lumaRange >= 20 && s.distinctBuckets >= 5, `${label}(${tag}): flat/uniform render (${JSON.stringify(s)})`);
  }
  assert.equal(diff.mismatch, false, `${label}: AgX and False Color dimensions mismatch`);
  assert.ok(diff.meanAbsRgbDiff >= 8 && diff.changedPixelRatio >= 0.15,
    `${label}: AgX vs False Color lack real pixel tonemap difference (${JSON.stringify(diff)})`);
  assert.ok(fcStats.chromaRatio >= 0.05, `${label}: False Color lacks diagnostic chroma colors (${JSON.stringify(fcStats)})`);
}

export function assertInspectSheetValid(stats, panelStats, metaPanels, label = 'inspect_visual') {
  assert.ok(Array.isArray(metaPanels) && metaPanels.length >= 2, `${label}: metadata panels missing or < 2`);
  assert.ok(stats.nonBlackRatio >= 0.05 && stats.nonWhiteRatio >= 0.05, `${label}: blank black/white sheet (${JSON.stringify(stats)})`);
  assert.ok(stats.lumaRange >= 25 && stats.distinctBuckets >= 6, `${label}: uniform/flat inspect sheet (${JSON.stringify(stats)})`);
  assert.ok(Array.isArray(panelStats) && panelStats.length === 4, `${label}: missing 2x2 panel stats`);
  const populated = panelStats.filter((p) => p.lumaRange >= 15 && p.fgRatio >= 0.01 && p.nonWhiteRatio >= 0.05 && p.nonBlackRatio >= 0.05);
  assert.ok(populated.length >= 2, `${label}: fewer than 2 inspect panels have real geometry content (${JSON.stringify(panelStats)})`);
}

/**
 * Parses a real GLB buffer using production GLTFLoader + MeshoptDecoder (Node or Chrome),
 * failing immediately if BIN chunk / accessors / meshopt buffers are missing or corrupted.
 */
export async function parseAndVerifyGlbNode(glbBuffer, { minMeshes = 1, minTriangles = 12, expectedMeshName = null } = {}) {
  const buf = Buffer.isBuffer(glbBuffer) ? glbBuffer : Buffer.from(glbBuffer);
  assert.ok(buf.length >= 28, `GLB too small (${buf.length} bytes)`);
  assert.equal(buf.toString('ascii', 0, 4), 'glTF', 'Invalid GLB magic');
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const { loader, dispose } = createGLTFLoader({ draco: false, vrm: false, meshopt: true });
  try {
    const gltf = await new Promise((resolve, reject) => {
      loader.parse(ab, '', resolve, reject);
    });
    let meshCount = 0;
    let totalVertices = 0;
    let totalTriangles = 0;
    const meshNames = [];
    gltf.scene.traverse((obj) => {
      if (!obj.isMesh || !obj.geometry?.attributes?.position) return;
      meshCount += 1;
      meshNames.push(obj.name || '');
      const vCount = obj.geometry.attributes.position.count;
      totalVertices += vCount;
      totalTriangles += obj.geometry.index ? Math.floor(obj.geometry.index.count / 3) : Math.floor(vCount / 3);
    });
    assert.ok(meshCount >= minMeshes, `GLB parsed ${meshCount} meshes (expected >= ${minMeshes})`);
    assert.ok(totalVertices >= 3 && totalTriangles >= minTriangles, `GLB geometry too small (verts=${totalVertices}, tris=${totalTriangles})`);
    if (expectedMeshName) {
      assert.ok(meshNames.some((n) => n === expectedMeshName || n.includes(expectedMeshName)),
        `GLB missing expected mesh "${expectedMeshName}" (found: ${meshNames.slice(0, 10).join(', ')})`);
    }
    return { meshCount, totalVertices, totalTriangles, meshNames };
  } finally {
    dispose();
  }
}

/**
 * Parses a real GLB buffer inside Chromium using production createGLTFLoader() + MeshoptDecoder
 * (supports embedded PNG/WebP textures, Meshopt compression, and rejects stripped BIN chunks).
 */
export async function parseAndVerifyGlbInChrome(cdp, glbBuffer, { minMeshes = 1, minTriangles = 12, expectedMeshName = null } = {}) {
  const buf = Buffer.isBuffer(glbBuffer) ? glbBuffer : Buffer.from(glbBuffer);
  assert.ok(buf.length >= 28, `GLB too small (${buf.length} bytes)`);
  assert.equal(buf.toString('ascii', 0, 4), 'glTF', 'Invalid GLB magic');
  const b64 = buf.toString('base64');
  const res = await cdp.evalAsync(`(async () => {
    const { createGLTFLoader } = await import('/js/core/gltf-loader-factory.js');
    const binStr = atob(${JSON.stringify(b64)});
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i += 1) bytes[i] = binStr.charCodeAt(i);
    const { loader, dispose } = createGLTFLoader({ draco: false, vrm: false, meshopt: true });
    try {
      const gltf = await new Promise((resolve, reject) => loader.parse(bytes.buffer, '', resolve, reject));
      let meshCount = 0, totalVertices = 0, totalTriangles = 0;
      const meshNames = [];
      gltf.scene.traverse((obj) => {
        if (!obj.isMesh || !obj.geometry?.attributes?.position) return;
        meshCount += 1;
        meshNames.push(obj.name || '');
        const vc = obj.geometry.attributes.position.count;
        totalVertices += vc;
        totalTriangles += obj.geometry.index ? Math.floor(obj.geometry.index.count / 3) : Math.floor(vc / 3);
      });
      return { ok: true, meshCount, totalVertices, totalTriangles, meshNames };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    } finally {
      dispose();
    }
  })()`, 30000);
  assert.equal(res?.ok, true, `Chromium GLTFLoader failed to parse GLB: ${res?.error}`);
  assert.ok(res.meshCount >= minMeshes, `GLB parsed ${res.meshCount} meshes (expected >= ${minMeshes})`);
  assert.ok(res.totalVertices >= 3 && res.totalTriangles >= minTriangles, `GLB geometry too small (${JSON.stringify(res)})`);
  if (expectedMeshName) {
    assert.ok(res.meshNames.some((n) => n === expectedMeshName || n.includes(expectedMeshName)),
      `GLB missing expected mesh "${expectedMeshName}" (found: ${res.meshNames.slice(0, 12).join(', ')})`);
  }
  return res;
}
