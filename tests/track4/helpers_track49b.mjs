/**
 * Shared Track 4.9B test helpers: exact-byte valid PNG generator, stateful backpressure mock WS,
 * and recording 2D canvas context.
 */
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

export function makeExactSizeValidPngDataUrl(targetBytes, width = 2, height = 2) {
  const sig = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdr = pngChunk('IHDR', ihdrData);
  const scanlines = Buffer.alloc(height * (1 + width * 3), 0x80);
  for (let y = 0; y < height; y += 1) scanlines[y * (1 + width * 3)] = 0;
  const idat = pngChunk('IDAT', zlib.deflateSync(scanlines));
  const iend = pngChunk('IEND', Buffer.alloc(0));
  const baseLen = sig.length + ihdr.length + idat.length + iend.length;
  const padDataLen = targetBytes - baseLen - 12;
  assert.ok(padDataLen >= 2, `targetBytes ${targetBytes} too small for padded PNG`);
  const textChunk = pngChunk('tEXt', Buffer.concat([Buffer.from('k\0'), Buffer.alloc(padDataLen - 2, 0x41)]));
  const full = Buffer.concat([sig, ihdr, idat, textChunk, iend]);
  assert.equal(full.length, targetBytes, `Exact PNG generator mismatch: ${full.length} !== ${targetBytes}`);
  return `data:image/png;base64,${full.toString('base64')}`;
}

export function makeStatefulMockWs({ initialBuffered = 0 } = {}) {
  const listeners = new Map();
  const sent = [];
  const ws = {
    readyState: 1,
    binaryType: 'arraybuffer',
    bufferedAmount: initialBuffered,
    sent,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    emit(type, ev = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(ev);
    },
    send(payload) {
      ws.bufferedAmount += Buffer.byteLength(String(payload), 'utf8');
      sent.push(JSON.parse(String(payload)));
    },
    close(code = 1000, reason = '') {
      ws.readyState = 3;
      ws.emit('close', { code, reason });
    },
  };
  return ws;
}

export function makeRecording2dCtx() {
  const ops = [];
  return {
    ops,
    save() {},
    restore() {},
    beginPath() {},
    stroke() { ops.push({ op: 'stroke', color: this.strokeStyle }); },
    fill() { ops.push({ op: 'fill', color: this.fillStyle }); },
    moveTo(x, y) { ops.push({ op: 'moveTo', x, y }); },
    lineTo(x, y) { ops.push({ op: 'lineTo', x, y }); },
    ellipse(cx, cy, rx, ry) { ops.push({ op: 'ellipse', cx, cy, rx, ry }); },
    rect(x, y, w, h) { ops.push({ op: 'rect', x, y, w, h }); },
    arc(x, y, r) { ops.push({ op: 'arc', x, y, r }); },
    fillText(text, x, y) { ops.push({ op: 'fillText', text, x, y }); },
    measureText(text) { return { width: String(text || '').length * 8 }; },
  };
}

// Keep the real wire encoder and PCM cadence. Only the network clock and drain are simulated.
export function checkContinuousPcm(live, targetBytes) {
  const data = makeExactSizeValidPngDataUrl(targetBytes).split(',')[1];
  for (const kbps of [2000, 0]) {
    let now = 10_000;
    const ws = makeStatefulMockWs({ initialBuffered: 32_768 });
    const errors = [];
    const client = new live.GeminiLiveClient({ nowFn: () => now, handlers: { onError: (e) => errors.push(e) } });
    client._ws = ws;
    client._setupReady = true;
    assert.equal(client.sendVideoFrame({ mimeType: 'image/png', data }).ok, true);
    assert.equal(client.sendClientContextText('A'.repeat(500), { turnComplete: false }), true);
    let sent = 0;
    for (let i = 0; i < 110; i++) {
      now += 20;
      if (i >= 10) ws.bufferedAmount = Math.max(0, ws.bufferedAmount - kbps * 20 / 8);
      if (!client.sendAudioChunk(new ArrayBuffer(640), 16000)) break;
      sent++;
    }
    if (kbps) {
      assert.equal(sent, 110, '2 Mbps uplink with 200 ms stall must preserve PCM');
      assert.equal(errors.length, 0);
    } else {
      assert.ok(sent > 0 && sent < 110);
      assert.equal(errors[0]?.code, 'E_BACKPRESSURE');
    }
    client.close();
  }
}

export async function checkShareRevocation(coord, ws, model, url) {
  for (const reason of ['cancel', 'source', 'capability']) {
    let release, valid = true;
    const pending = coord.shareImageOnce({
      item: { dataUrl: url },
      isSourceCurrent: () => valid,
      prepareFn: () => new Promise((resolve) => { release = resolve; }),
    });
    assert.equal(typeof release, 'function');
    if (reason === 'cancel') coord.cancelImageShare();
    if (reason === 'source') valid = false;
    if (reason === 'capability') model.supportsVideoInput = false;
    release({ ok: true, mimeType: 'image/png', cleanB64: url.split(',')[1], byteLength: 88, width: 2, height: 2 });
    assert.equal((await pending).code, 'E_ABORTED', reason + ' during decode must abort');
    assert.equal(ws.sent.filter((msg) => msg.realtimeInput?.video).length, 0);
    model.supportsVideoInput = true;
  }
}
