import fs from 'node:fs';
import path from 'node:path';

// Bridge the internal image writer, keeping Three's image index, alignment,
// MIME selection and pending-write ordering shared with all other slots.
export function patchGltfImages(dstAddons) {
  const file = path.join(dstAddons, 'exporters/GLTFExporter.js');
  const source = fs.readFileSync(file, 'utf8');
  const anchor = 'const imageDef = { mimeType: mimeType };';
  const length = 'byteLength: buffer.byteLength';
  if ([anchor,length].some(s => source.split(s).length !== 2)) {
    throw new Error('Check embedded image serialization on Three.js upgrade.');
  }
  const bridge = `
			const stored = ! flipY && mimeType !== 'image/webp'
				&& options.originalImage?.( image, options.maxTextureSize );
			if ( stored ) {

				imageDef.mimeType = stored.mimeType;
				if ( stored.name ) imageDef.name = stored.name;
				const blob = new Blob( [ stored.bytes ], { type: stored.mimeType } );
				if ( options.binary ) {

					pending.push( writer.processBufferViewImage( blob ).then( i => { imageDef.bufferView = i; } ) );

				} else {

					pending.push( new Promise( ( resolve, reject ) => {

						const reader = new FileReader();
						reader.onload = () => { imageDef.uri = reader.result; resolve(); };
						reader.onerror = () => reject( reader.error );
						reader.readAsDataURL( blob );

					} ) );

				}
				return cachedImages[ key ] = json.images.push( imageDef ) - 1;

			}`;
  fs.writeFileSync(file,source.replace(anchor,anchor+'\n'+bridge).replace(length,'byteLength: blob.size'));
}
