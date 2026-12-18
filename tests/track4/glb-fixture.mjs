// Valid JSON-only GLB with legal space padding for the 2048 -> 1024 stats fixture.
const bytes = Buffer.alloc(1024, 0x20);
bytes.write('glTF');
bytes.writeUInt32LE(2, 4);
bytes.writeUInt32LE(bytes.length, 8);
bytes.writeUInt32LE(bytes.length - 20, 12);
bytes.write('JSON', 16);
bytes.write('{"asset":{"version":"2.0"}}', 20);
export const glb1024 = bytes.toString('base64');
