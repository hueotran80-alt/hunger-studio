import { crc32 } from './crc32.js';

// Both the streaming GLB encoder and synchronous FBX writer supply a
// deflated 8-bit RGB or RGBA raster with a filter byte per scanline.
export function pngRaster(data,width,height,channels) {
  const out = new Uint8Array(data.length+57), view = new DataView(out.buffer);
  out.set([137,80,78,71,13,10,26,10]);
  view.setUint32(8,13);
  view.setUint32(12,0x49484452);
  view.setUint32(16,width);
  view.setUint32(20,height);
  out[24] = 8;
  out[25] = channels === 4 ? 6 : 2;
  view.setUint32(29,crc32(out.subarray(12,29)));
  view.setUint32(33,data.length);
  view.setUint32(37,0x49444154);
  out.set(data,41);
  view.setUint32(41+data.length,crc32(out.subarray(37,41+data.length)));
  view.setUint32(49+data.length,0x49454e44);
  view.setUint32(53+data.length,0xae426082);
  return out;
}
