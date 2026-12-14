/**
 * Web Blender Studio - Zero-Dependency Deterministic WebM (EBML/Matroska) Muxer
 * Muxes WebCodecs EncodedVideoChunk (VP9 / VP8) and optional EncodedAudioChunk (Opus)
 * into a standards-compliant, seekable WebM container with Cues.
 * File: js/render/webm-muxer.js
 */

function encodeVintSize(value) {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`Invalid EBML size: ${value}`);
  }
  // Reserve all-1s (unknown size) for each width by requiring value < (2^(7*len) - 1)
  if (value < 0x7f) {
    return new Uint8Array([0x80 | value]);
  }
  if (value < 0x3fff) {
    return new Uint8Array([0x40 | (value >>> 8), value & 0xff]);
  }
  if (value < 0x1fffff) {
    return new Uint8Array([
      0x20 | (value >>> 16),
      (value >>> 8) & 0xff,
      value & 0xff,
    ]);
  }
  if (value < 0x0fffffff) {
    return new Uint8Array([
      0x10 | (value >>> 24),
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    ]);
  }
  // 8-byte VINT for very large segments (> 256 MiB)
  const out = new Uint8Array(8);
  out[0] = 0x01;
  let rem = Math.floor(value);
  for (let i = 7; i >= 1; i--) {
    out[i] = rem % 256;
    rem = Math.floor(rem / 256);
  }
  return out;
}

function encodeId(id) {
  if (id <= 0xff) return new Uint8Array([id]);
  if (id <= 0xffff) return new Uint8Array([(id >>> 8) & 0xff, id & 0xff]);
  if (id <= 0xffffff) return new Uint8Array([(id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff]);
  return new Uint8Array([
    (id >>> 24) & 0xff,
    (id >>> 16) & 0xff,
    (id >>> 8) & 0xff,
    id & 0xff,
  ]);
}

function encodeUintData(value) {
  const v = Math.max(0, Math.floor(value));
  if (v === 0) return new Uint8Array([0]);
  const bytes = [];
  let rem = v;
  while (rem > 0) {
    bytes.unshift(rem % 256);
    rem = Math.floor(rem / 256);
  }
  return new Uint8Array(bytes);
}

function encodeFloat64Data(value) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, value, false);
  return new Uint8Array(buf);
}

function encodeAsciiData(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0x7f;
  }
  return out;
}

function concatBytes(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], offset);
    offset += parts[i].byteLength;
  }
  return out;
}

function ebmlElement(id, payload) {
  const idBytes = encodeId(id);
  const data = payload instanceof Uint8Array ? payload : concatBytes(payload);
  const sizeBytes = encodeVintSize(data.byteLength);
  return concatBytes([idBytes, sizeBytes, data]);
}

function ebmlUint(id, value) {
  return ebmlElement(id, encodeUintData(value));
}

function ebmlFloat(id, value) {
  return ebmlElement(id, encodeFloat64Data(value));
}

function ebmlString(id, value) {
  return ebmlElement(id, encodeAsciiData(value));
}

/**
 * Builds standard RFC 7845 OpusHead CodecPrivate (19 bytes).
 */
function buildOpusHead(channels, sampleRate) {
  const buf = new ArrayBuffer(19);
  const u8 = new Uint8Array(buf);
  const view = new DataView(buf);
  const magic = 'OpusHead';
  for (let i = 0; i < magic.length; i++) u8[i] = magic.charCodeAt(i);
  u8[8] = 1; // Version 1
  u8[9] = Math.max(1, Math.min(2, channels));
  view.setUint16(10, 312, true); // Pre-skip samples at 48 kHz (~6.5 ms)
  view.setUint32(12, Math.round(sampleRate || 48000), true);
  view.setInt16(16, 0, true); // Output gain
  u8[18] = 0; // Channel mapping family 0 (mono / stereo)
  return u8;
}

function buildSimpleBlock(trackNumber, relativeTimestampMs, isKeyframe, payload) {
  const header = new Uint8Array(4);
  header[0] = 0x80 | (trackNumber & 0x7f);
  const clampedRel = Math.max(-32768, Math.min(32767, Math.round(relativeTimestampMs)));
  new DataView(header.buffer).setInt16(1, clampedRel, false);
  header[3] = isKeyframe ? 0x80 : 0x00;
  return ebmlElement(0xa3, [header, payload]);
}

export class WebMMuxer {
  /**
   * @param {Object} options
   * @param {Object} options.video
   * @param {'V_VP9'|'V_VP8'|'vp9'|'vp8'} [options.video.codec='V_VP9']
   * @param {number} options.video.width
   * @param {number} options.video.height
   * @param {number} [options.video.fps=30]
   * @param {Object|null} [options.audio]
   * @param {number} [options.audio.sampleRate=48000]
   * @param {number} [options.audio.numberOfChannels=2]
   */
  constructor(options = {}) {
    const v = options.video || {};
    const rawCodec = String(v.codec || 'V_VP9').toUpperCase();
    this.video = {
      codecId: rawCodec.includes('VP8') ? 'V_VP8' : 'V_VP9',
      width: Math.max(2, Math.round(v.width || 1280)),
      height: Math.max(2, Math.round(v.height || 720)),
      fps: Math.max(1, Number(v.fps) || 30),
      colorSpace: v.colorSpace === undefined
        ? { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false }
        : v.colorSpace,
    };

    this.audio = options.audio ? {
      codecId: 'A_OPUS',
      sampleRate: Math.round(options.audio.sampleRate || 48000),
      numberOfChannels: Math.max(1, Math.min(2, Math.round(options.audio.numberOfChannels || 2))),
    } : null;

    this._chunks = [];
    this._maxEndMs = 0;
    this._buffer = null;
  }

  /**
   * Adds a video chunk (WebCodecs EncodedVideoChunk or raw Uint8Array).
   * @param {EncodedVideoChunk|Uint8Array} chunk
   * @param {number} [timestampUs]
   * @param {number} [durationUs]
   * @param {boolean} [isKey]
   */
  addVideoChunk(chunk, timestampUs = null, durationUs = null, isKey = null) {
    let data;
    let tsUs = timestampUs;
    let durUs = durationUs;
    let key = isKey;

    if (chunk instanceof Uint8Array) {
      data = chunk;
    } else if (chunk && typeof chunk.copyTo === 'function') {
      data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      if (tsUs === null && Number.isFinite(chunk.timestamp)) tsUs = chunk.timestamp;
      if (durUs === null && Number.isFinite(chunk.duration)) durUs = chunk.duration;
      if (key === null) key = chunk.type === 'key';
    } else {
      throw new TypeError('Invalid WebM video chunk');
    }

    const tsMs = Math.max(0, Math.round((tsUs || 0) / 1000));
    const durMs = Math.max(1, Math.round((durUs || (1_000_000 / this.video.fps)) / 1000));
    if (tsMs + durMs > this._maxEndMs) this._maxEndMs = tsMs + durMs;

    this._chunks.push({
      track: 1,
      tsMs,
      isKey: Boolean(key),
      data,
    });
  }

  /**
   * Adds an Opus audio chunk (WebCodecs EncodedAudioChunk or raw Uint8Array).
   */
  addAudioChunk(chunk, timestampUs = null, durationUs = null) {
    if (!this.audio) return;
    let data;
    let tsUs = timestampUs;
    let durUs = durationUs;

    if (chunk instanceof Uint8Array) {
      data = chunk;
    } else if (chunk && typeof chunk.copyTo === 'function') {
      data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      if (tsUs === null && Number.isFinite(chunk.timestamp)) tsUs = chunk.timestamp;
      if (durUs === null && Number.isFinite(chunk.duration)) durUs = chunk.duration;
    } else {
      throw new TypeError('Invalid WebM audio chunk');
    }

    const tsMs = Math.max(0, Math.round((tsUs || 0) / 1000));
    const durMs = Math.max(1, Math.round((durUs || 20_000) / 1000));
    if (tsMs + durMs > this._maxEndMs) this._maxEndMs = tsMs + durMs;

    this._chunks.push({
      track: 2,
      tsMs,
      isKey: true,
      data,
    });
  }

  /**
   * Finalizes the WebM container and returns the complete ArrayBuffer.
   * @returns {ArrayBuffer}
   */
  finalize() {
    // 1. EBML Header
    const ebmlHeader = ebmlElement(0x1a45dfa3, [
      ebmlUint(0x4286, 1), // EBMLVersion
      ebmlUint(0x42f7, 1), // EBMLReadVersion
      ebmlUint(0x42f2, 4), // EBMLMaxIDLength
      ebmlUint(0x42f3, 8), // EBMLMaxSizeLength
      ebmlString(0x4282, 'webm'), // DocType
      ebmlUint(0x4287, 4), // DocTypeVersion
      ebmlUint(0x4285, 2), // DocTypeReadVersion
    ]);

    // 2. Segment Info
    const durationMs = Math.max(1, this._maxEndMs);
    const info = ebmlElement(0x1549a966, [
      ebmlUint(0x2ad7b1, 1_000_000), // TimestampScale = 1ms
      ebmlString(0x4d80, 'Web Blender Studio'), // MuxingApp
      ebmlString(0x5741, 'Web Blender Studio'), // WritingApp
      ebmlFloat(0x4489, durationMs), // Duration in TimestampScale units
    ]);

    // 3. Tracks
    const trackEntries = [];
    const cs = this.video.colorSpace;
    const videoMeta = [
      ebmlUint(0xb0, this.video.width), // PixelWidth
      ebmlUint(0xba, this.video.height), // PixelHeight
    ];
    if (cs && typeof cs === 'object' && (cs.matrix || cs.transfer || cs.primaries || cs.fullRange !== undefined)) {
      const matrixId = cs.matrix === 'rgb' ? 0 : (cs.matrix === 'smpte170m' ? 6 : (cs.matrix === 'bt470bg' ? 5 : 1));
      const transferId = cs.transfer === 'iec61966-2-1' ? 13 : (cs.transfer === 'smpte170m' ? 6 : 1);
      const primariesId = cs.primaries === 'smpte170m' ? 6 : (cs.primaries === 'bt470bg' ? 5 : 1);
      videoMeta.push(ebmlElement(0x55b0, [
        ebmlUint(0x55b1, matrixId), // MatrixCoefficients: 1=BT.709, 5=BT.470BG, 6=BT.601
        ebmlUint(0x55b2, 8), // BitsPerChannel
        ebmlUint(0x55b9, cs.fullRange ? 2 : 1), // Range: 1=limited, 2=full
        ebmlUint(0x55ba, transferId), // TransferCharacteristics: 1=BT.709, 6=SMPTE170M, 13=sRGB
        ebmlUint(0x55bb, primariesId), // Primaries: 1=BT.709, 5=BT.470BG, 6=SMPTE170M
      ]));
    }
    const videoTrack = ebmlElement(0xae, [
      ebmlUint(0xd7, 1), // TrackNumber
      ebmlUint(0x73c5, 1), // TrackUID
      ebmlUint(0x83, 1), // TrackType = video
      ebmlString(0x86, this.video.codecId), // CodecID
      ebmlUint(0x23e383, Math.round(1_000_000_000 / this.video.fps)), // DefaultDuration (ns)
      ebmlElement(0xe0, videoMeta),
    ]);
    trackEntries.push(videoTrack);

    if (this.audio) {
      const audioTrack = ebmlElement(0xae, [
        ebmlUint(0xd7, 2), // TrackNumber
        ebmlUint(0x73c5, 2), // TrackUID
        ebmlUint(0x83, 2), // TrackType = audio
        ebmlString(0x86, this.audio.codecId), // CodecID = A_OPUS
        ebmlElement(0x63a2, buildOpusHead(this.audio.numberOfChannels, this.audio.sampleRate)),
        ebmlUint(0x56aa, 6_500_000), // CodecDelay = 6.5ms
        ebmlUint(0x56bb, 80_000_000), // SeekPreRoll = 80ms
        ebmlElement(0xe1, [
          ebmlFloat(0xb5, this.audio.sampleRate), // SamplingFrequency
          ebmlUint(0x9f, this.audio.numberOfChannels), // Channels
          ebmlUint(0x6264, 16), // BitDepth
        ]),
      ]);
      trackEntries.push(audioTrack);
    }
    const tracks = ebmlElement(0x1654ae6b, trackEntries);

    // 4. Sort chunks chronologically (video before audio on ties) and group into Clusters
    const sorted = this._chunks.slice().sort((a, b) => (a.tsMs - b.tsMs) || (a.track - b.track));
    const clusters = [];
    const cueMeta = [];

    let currentClusterTs = 0;
    let currentBlocks = [];
    let segmentOffset = info.byteLength + tracks.byteLength;

    const flushCluster = () => {
      if (currentBlocks.length === 0) return;
      const clusterEl = ebmlElement(0x1f43b675, [
        ebmlUint(0xe7, currentClusterTs),
        ...currentBlocks,
      ]);
      cueMeta.push({ timeMs: currentClusterTs, clusterPos: segmentOffset });
      segmentOffset += clusterEl.byteLength;
      clusters.push(clusterEl);
      currentBlocks = [];
    };

    for (let i = 0; i < sorted.length; i++) {
      const c = sorted[i];
      const needNewCluster =
        currentBlocks.length === 0 ||
        (c.track === 1 && c.isKey && c.tsMs > currentClusterTs) ||
        (c.tsMs - currentClusterTs) > 30000;

      if (needNewCluster) {
        flushCluster();
        currentClusterTs = c.tsMs;
      }

      const relMs = c.tsMs - currentClusterTs;
      currentBlocks.push(buildSimpleBlock(c.track, relMs, c.isKey, c.data));
    }
    flushCluster();

    // 5. Cues for fast seeking
    const cuePoints = cueMeta.map((cue) =>
      ebmlElement(0xbb, [
        ebmlUint(0xb3, cue.timeMs),
        ebmlElement(0xb7, [
          ebmlUint(0xf7, 1), // CueTrack = video
          ebmlUint(0xf1, cue.clusterPos), // CueClusterPosition (relative to Segment payload)
        ]),
      ])
    );
    const segmentParts = [info, tracks, ...clusters];
    if (cuePoints.length > 0) {
      segmentParts.push(ebmlElement(0x1c53bb6b, cuePoints));
    }

    const segment = ebmlElement(0x18538067, segmentParts);
    const full = concatBytes([ebmlHeader, segment]);
    this._buffer = full.buffer;
    return this._buffer;
  }

  get buffer() {
    return this._buffer;
  }
}

function readEbmlVintId(bytes, offset) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && !(first & mask)) {
    len++;
    mask >>= 1;
  }
  if (len > 4 || offset + len > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = (id * 256) + bytes[offset + i];
  return { id, len };
}

function readEbmlVintSize(bytes, offset) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && !(first & mask)) {
    len++;
    mask >>= 1;
  }
  if (len > 8 || offset + len > bytes.length) return null;
  let value = first & (mask - 1);
  let allOnes = value === (mask - 1);
  for (let i = 1; i < len; i++) {
    const b = bytes[offset + i];
    if (b !== 0xff) allOnes = false;
    value = (value * 256) + b;
  }
  return { size: allOnes ? null : value, len, unknown: allOnes };
}

function readEbmlUint(bytes, start, end) {
  let v = 0;
  for (let i = start; i < end; i++) v = (v * 256) + bytes[i];
  return v;
}

/**
 * Inspects an EBML/WebM container (deterministic WebMMuxer or streaming MediaRecorder output)
 * to extract exact Track CodecID (`V_VP8`/`V_VP9`), Colour tags, and encoded video frame count.
 */
export function inspectWebMBuffer(input) {
  const bytes = input instanceof Uint8Array
    ? input
    : (input instanceof ArrayBuffer ? new Uint8Array(input) : null);
  const out = {
    valid: false,
    codecId: null,
    videoTrackNumber: 1,
    videoFrameCount: 0,
    width: 0,
    height: 0,
    color: { matrix: null, transfer: null, primaries: null, range: null },
    isBt709: false,
  };
  if (!bytes || bytes.length < 4) return out;
  out.valid = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  if (!out.valid) return out;

  const CONTAINER_IDS = new Set([0x1a45dfa3, 0x18538067, 0x1654ae6b, 0xae, 0xe0, 0x55b0, 0x1f43b675, 0xa0]);
  let trackEntry = null;

  const walk = (start, end) => {
    let pos = start;
    while (pos < end) {
      const idTok = readEbmlVintId(bytes, pos);
      if (!idTok) break;
      const szTok = readEbmlVintSize(bytes, pos + idTok.len);
      if (!szTok) break;
      const dataStart = pos + idTok.len + szTok.len;
      const dataEnd = szTok.unknown ? end : Math.min(end, dataStart + szTok.size);
      const id = idTok.id;
      if (id === 0xae) {
        trackEntry = { trackNum: 0, trackType: 0, codecId: null, width: 0, height: 0, color: {} };
        walk(dataStart, dataEnd);
        if (trackEntry.trackType === 1) {
          out.videoTrackNumber = trackEntry.trackNum || 1;
          if (trackEntry.codecId) out.codecId = trackEntry.codecId;
          if (trackEntry.width) out.width = trackEntry.width;
          if (trackEntry.height) out.height = trackEntry.height;
          if (Object.keys(trackEntry.color).length > 0) out.color = { ...out.color, ...trackEntry.color };
        }
        trackEntry = null;
      } else if (CONTAINER_IDS.has(id)) {
        walk(dataStart, dataEnd);
      } else if (id === 0xa3 || id === 0xa1) {
        const trackVint = readEbmlVintSize(bytes, dataStart);
        if (trackVint && trackVint.size === out.videoTrackNumber) out.videoFrameCount += 1;
      } else if (trackEntry) {
        if (id === 0xd7) trackEntry.trackNum = readEbmlUint(bytes, dataStart, dataEnd);
        else if (id === 0x83) trackEntry.trackType = readEbmlUint(bytes, dataStart, dataEnd);
        else if (id === 0x86) trackEntry.codecId = new TextDecoder().decode(bytes.subarray(dataStart, dataEnd)).replace(/\0+$/, '');
        else if (id === 0xb0) trackEntry.width = readEbmlUint(bytes, dataStart, dataEnd);
        else if (id === 0xba) trackEntry.height = readEbmlUint(bytes, dataStart, dataEnd);
        else if (id === 0x55b1) trackEntry.color.matrix = readEbmlUint(bytes, dataStart, dataEnd);
        else if (id === 0x55ba) trackEntry.color.transfer = readEbmlUint(bytes, dataStart, dataEnd);
        else if (id === 0x55bb) trackEntry.color.primaries = readEbmlUint(bytes, dataStart, dataEnd);
        else if (id === 0x55b9) trackEntry.color.range = readEbmlUint(bytes, dataStart, dataEnd);
      }
      if (dataEnd <= pos) break;
      pos = dataEnd;
    }
  };
  walk(0, bytes.length);
  out.isBt709 = out.color.matrix === 1 && out.color.transfer === 1 && out.color.primaries === 1;
  return out;
}
