import fs from 'node:fs';
import path from 'node:path';

function replaceOnce(text, from, to) {
  if (text.split(from).length !== 2) throw new Error('Three.js texture anchor changed: '+from);
  return text.replace(from,to);
}

// Texture cache entries are shared by source and sampler. A color space,
// in contrast, belongs to a material binding. Keep one texture per role,
// then let Three apply the per-binding UV channel and transform.
function patchImageRoles(dstAddons) {
  const file = path.join(dstAddons, 'loaders/GLTFLoader.js');
  let source = fs.readFileSync(file, 'utf8');
  source = replaceOnce(source,'\n\tSRGBColorSpace,','\n\tNoColorSpace,\n\tSRGBColorSpace,');
  const channel = 'if ( mapDef.texCoord !== undefined && mapDef.texCoord > 0 ) {';
  source = replaceOnce(source,channel,`const role = colorSpace ?? NoColorSpace;
			const bindings = parser.textureBindings ??= new WeakMap();
			let roles = bindings.get( texture );
			if ( ! roles ) {

				roles = new Map();
				bindings.set( texture, roles );

			}
			if ( ! roles.has( role ) ) {

				const view = roles.size ? texture.clone() : texture;
				view.colorSpace = role;
				parser.associations.set( view, parser.associations.get( texture ) );
				roles.set( role, view );

			}
			texture = roles.get( role );

			${channel}`);
  source = replaceOnce(source,'texture = texture.clone();\n\t\t\t\ttexture.channel = mapDef.texCoord;',
    'const original = texture;\n\t\t\t\ttexture = texture.clone();\n\t\t\t\tparser.associations.set( texture, parser.associations.get( original ) );\n\t\t\t\ttexture.channel = mapDef.texCoord;');
  source = replaceOnce(source,`
			if ( colorSpace !== undefined ) {

				texture.colorSpace = colorSpace;

			}
`, '');
  fs.writeFileSync(file,source);
}

// Bridge the internal image writer, keeping Three's image index, alignment,
// MIME selection and pending-write ordering shared with all other slots.
export function patchGltfImages(dstAddons) {
  patchImageRoles(dstAddons);
  const file = path.join(dstAddons, 'exporters/GLTFExporter.js');
  let source = fs.readFileSync(file, 'utf8');
  // Resolve the actual encoding before deciding whether EXT_texture_webp
  // is required. Some receivers attach the colour space to the image itself.
  source = replaceOnce(source, 'const mimeType = map.userData.mimeType;',
    `const stored = ! map.flipY && options.originalImage?.( map.image, options.maxTextureSize, map );
		const mimeType = stored?.mimeType || map.userData.mimeType;`);
  source = replaceOnce(source, 'this.processImage( map.image, map.format, map.flipY, mimeType );',
    'this.processImage( map.image, map.format, map.flipY, mimeType, stored, map.colorSpace );');
  source = replaceOnce(source, "processImage( image, format, flipY, mimeType = 'image/png' )",
    "processImage( image, format, flipY, mimeType = 'image/png', stored, colorSpace )");
  source = replaceOnce(source, "const key = mimeType + ':flipY/' + flipY.toString();",
    "const key = mimeType + ':flipY/' + flipY.toString() + ':' + ( stored?.role ?? colorSpace );");
  const anchor = 'const imageDef = { mimeType: mimeType };';
  const length = 'byteLength: buffer.byteLength';
  if ([anchor,length].some(s => source.split(s).length !== 2)) {
    throw new Error('Check embedded image serialization on Three.js upgrade.');
  }
  const bridge = `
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
