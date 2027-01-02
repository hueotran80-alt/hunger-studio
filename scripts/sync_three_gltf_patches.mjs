import fs from 'node:fs';
import path from 'node:path';

function replaceExact(src, label, target, replacement) {
  if (!src.includes(target)) {
    throw new Error(`[sync_three_vendor] Missing patch anchor: ${label}`);
  }
  return src.replace(target, replacement);
}

function patchGLTFExporter(dstAddons) {
  const file = path.join(dstAddons, 'exporters/GLTFExporter.js');
  let txt = fs.readFileSync(file, 'utf8');

  // Ensure async material-variant writes finish before the buffer is sealed.
  const meshHook = 'ext.writeMesh && ext.writeMesh( mesh, meshDef );';
  txt = replaceExact(txt, 'GLTFExporter.awaitMeshPlugins', meshHook, 'return ' + meshHook);

  // Skip user-authored extras on display copies, retaining generated
  // renderer parameters, pivots and morph target names.
  const userData = 'serializeUserData( object, objectDef ) {';
  txt = replaceExact(txt, 'public display copy', userData,
    userData + '\n\n\t\tif ( this.options.displayOnly === true ) return;');

  txt = replaceExact(
    txt,
    'GLTFExporter.applyTextureTransform',
    `\t\tif ( texture.offset.x !== 0 || texture.offset.y !== 0 ) {

\t\t\ttransformDef.offset = texture.offset.toArray();
\t\t\tdidTransform = true;

\t\t}

\t\tif ( texture.rotation !== 0 ) {

\t\t\ttransformDef.rotation = texture.rotation;
\t\t\tdidTransform = true;

\t\t}

\t\tif ( texture.repeat.x !== 1 || texture.repeat.y !== 1 ) {

\t\t\ttransformDef.scale = texture.repeat.toArray();
\t\t\tdidTransform = true;

\t\t}`,
    `\t\tconst cx = texture.center ? texture.center.x : 0;
\t\tconst cy = texture.center ? texture.center.y : 0;
\t\tconst tx = texture.offset ? texture.offset.x : 0;
\t\tconst ty = texture.offset ? texture.offset.y : 0;
\t\tconst sx = texture.repeat ? texture.repeat.x : 1;
\t\tconst sy = texture.repeat ? texture.repeat.y : 1;
\t\tconst rot = texture.rotation || 0;
\t\tlet effTx = tx;
\t\tlet effTy = ty;
\t\tif ( cx !== 0 || cy !== 0 ) {
\t\t\tconst c = Math.cos( rot );
\t\t\tconst s = Math.sin( rot );
\t\t\teffTx = - sx * ( c * cx + s * cy ) + cx + tx;
\t\t\teffTy = - sy * ( - s * cx + c * cy ) + cy + ty;
\t\t}
\t\tif ( Math.abs( effTx ) > 1e-7 || Math.abs( effTy ) > 1e-7 ) {
\t\t\ttransformDef.offset = [ effTx, effTy ];
\t\t\tdidTransform = true;
\t\t}
\t\tif ( rot !== 0 ) {
\t\t\ttransformDef.rotation = rot;
\t\t\tdidTransform = true;
\t\t}
\t\tif ( sx !== 1 || sy !== 1 ) {
\t\t\ttransformDef.scale = [ sx, sy ];
\t\t\tdidTransform = true;
\t\t}`,
  );

  txt = replaceExact(
    txt,
    'GLTFExporter.buildMetalRoughTextureAsync DataTexture',
    `\t\tconst composite = context.getImageData( 0, 0, width, height );

\t\tif ( metalness ) {

\t\t\tcontext.drawImage( metalness, 0, 0, width, height );

\t\t\tconst convert = getEncodingConversion( metalnessMap );
\t\t\tconst data = context.getImageData( 0, 0, width, height ).data;

\t\t\tfor ( let i = 2; i < data.length; i += 4 ) {

\t\t\t\tcomposite.data[ i ] = convert( data[ i ] / 256 ) * 256;

\t\t\t}

\t\t}

\t\tif ( roughness ) {

\t\t\tcontext.drawImage( roughness, 0, 0, width, height );`,
    `\t\tconst composite = context.getImageData( 0, 0, width, height );

\t\tconst drawSourceImage = ( srcImg ) => {

\t\t\tif ( srcImg && srcImg.data && ArrayBuffer.isView( srcImg.data ) && srcImg.width > 0 && srcImg.height > 0 ) {

\t\t\t\tconst tmp = getCanvas();
\t\t\t\ttmp.width = srcImg.width;
\t\t\t\ttmp.height = srcImg.height;
\t\t\t\tconst tctx = tmp.getContext( '2d' );
\t\t\t\tconst raw = srcImg.data;
\t\t\t\tconst pixCount = srcImg.width * srcImg.height;
\t\t\t\tconst stride = Math.max( 1, Math.floor( raw.length / pixCount ) );
\t\t\t\tconst rgba = new Uint8ClampedArray( pixCount * 4 );
\t\t\t\tconst isFloat = raw instanceof Float32Array;
\t\t\t\tfor ( let p = 0; p < pixCount; p ++ ) {

\t\t\t\t\tconst si = p * stride;
\t\t\t\t\tconst di = p * 4;
\t\t\t\t\tconst r = isFloat ? Math.round( Math.max( 0, Math.min( 1, raw[ si ] ) ) * 255 ) : raw[ si ];
\t\t\t\t\tconst g = stride >= 2 ? ( isFloat ? Math.round( Math.max( 0, Math.min( 1, raw[ si + 1 ] ) ) * 255 ) : raw[ si + 1 ] ) : r;
\t\t\t\t\tconst b = stride >= 3 ? ( isFloat ? Math.round( Math.max( 0, Math.min( 1, raw[ si + 2 ] ) ) * 255 ) : raw[ si + 2 ] ) : r;
\t\t\t\t\tconst a = stride >= 4 ? ( isFloat ? Math.round( Math.max( 0, Math.min( 1, raw[ si + 3 ] ) ) * 255 ) : raw[ si + 3 ] ) : 255;
\t\t\t\t\trgba[ di ] = r;
\t\t\t\t\trgba[ di + 1 ] = g;
\t\t\t\t\trgba[ di + 2 ] = b;
\t\t\t\t\trgba[ di + 3 ] = a;

\t\t\t\t}
\t\t\t\tconst imgData = typeof ImageData !== 'undefined'
\t\t\t\t\t? new ImageData( rgba, srcImg.width, srcImg.height )
\t\t\t\t\t: Object.assign( tctx.createImageData( srcImg.width, srcImg.height ), { data: rgba } );
\t\t\t\ttctx.putImageData( imgData, 0, 0 );
\t\t\t\tcontext.drawImage( tmp, 0, 0, width, height );
\t\t\t\treturn;

\t\t\t}

\t\t\tcontext.drawImage( srcImg, 0, 0, width, height );

\t\t};

\t\tif ( metalness ) {

\t\t\tdrawSourceImage( metalness );

\t\t\tconst convert = getEncodingConversion( metalnessMap );
\t\t\tconst data = context.getImageData( 0, 0, width, height ).data;

\t\t\tfor ( let i = 2; i < data.length; i += 4 ) {

\t\t\t\tcomposite.data[ i ] = convert( data[ i ] / 256 ) * 256;

\t\t\t}

\t\t}

\t\tif ( roughness ) {

\t\t\tdrawSourceImage( roughness );`,
  );

  txt = replaceExact(
    txt,
    'GLTFExporter.processImage flipY DataTexture',
    `\t\t\t\tconst data = new Uint8ClampedArray( image.height * image.width * 4 );

\t\t\t\tfor ( let i = 0; i < data.length; i += 4 ) {

\t\t\t\t\tdata[ i + 0 ] = image.data[ i + 0 ];
\t\t\t\t\tdata[ i + 1 ] = image.data[ i + 1 ];
\t\t\t\t\tdata[ i + 2 ] = image.data[ i + 2 ];
\t\t\t\t\tdata[ i + 3 ] = image.data[ i + 3 ];

\t\t\t\t}

\t\t\t\tctx.putImageData( new ImageData( data, image.width, image.height ), 0, 0 );`,
    `\t\t\t\tconst width = image.width;
\t\t\t\tconst height = image.height;
\t\t\t\tconst data = new Uint8ClampedArray( height * width * 4 );

\t\t\t\tfor ( let y = 0; y < height; y ++ ) {

\t\t\t\t\tconst srcY = flipY === true ? ( height - 1 - y ) : y;
\t\t\t\t\tconst srcRow = srcY * width * 4;
\t\t\t\t\tconst dstRow = y * width * 4;

\t\t\t\t\tfor ( let x = 0; x < width * 4; x ++ ) {

\t\t\t\t\t\tdata[ dstRow + x ] = image.data[ srcRow + x ];

\t\t\t\t\t}

\t\t\t\t}

\t\t\t\tctx.putImageData( new ImageData( data, width, height ), 0, 0 );`,
  );

  txt = replaceExact(
    txt,
    'GLTFExporter.alphaMode MASK cutout',
    `\t\t// alphaMode
\t\tif ( material.transparent ) {

\t\t\tmaterialDef.alphaMode = 'BLEND';

\t\t} else {

\t\t\tif ( material.alphaTest > 0.0 ) {

\t\t\t\tmaterialDef.alphaMode = 'MASK';
\t\t\t\tmaterialDef.alphaCutoff = material.alphaTest;

\t\t\t}

\t\t}`,
    `\t\t// alphaMode: honor MASK cutout whenever alphaTest > 0 and surface is not semi-transparent (opacity < 1)
\t\tif ( material.alphaTest > 0.0 && ( material.opacity === undefined || material.opacity >= 0.999 ) ) {

\t\t\tmaterialDef.alphaMode = 'MASK';
\t\t\tmaterialDef.alphaCutoff = material.alphaTest;

\t\t} else if ( material.transparent ) {

\t\t\tmaterialDef.alphaMode = 'BLEND';

\t\t}`,
  );

  txt = replaceExact(
    txt,
    'GLTFExporter.hungerDisplacementAndLightMap',
    `\t\tthis.serializeUserData( material, materialDef );

\t\tawait this._invokeAllAsync( async function ( ext ) {`,
    `\t\tthis.serializeUserData( material, materialDef );

\t\tif ( material.displacementMap ) {

\t\t\tconst displacementMapDef = {
\t\t\t\tindex: await this.processTextureAsync( material.displacementMap ),
\t\t\t\ttexCoord: material.displacementMap.channel
\t\t\t};
\t\t\tthis.applyTextureTransform( displacementMapDef, material.displacementMap );
\t\t\tmaterialDef.extras = materialDef.extras || {};
\t\t\tmaterialDef.extras.hungerDisplacement = {
\t\t\t\ttexture: displacementMapDef,
\t\t\t\tscale: material.displacementScale !== undefined ? material.displacementScale : 1.0,
\t\t\t\tbias: material.displacementBias !== undefined ? material.displacementBias : 0.0
\t\t\t};

\t\t}

\t\tif ( material.lightMap ) {

\t\t\tconst lightMapDef = {
\t\t\t\tindex: await this.processTextureAsync( material.lightMap ),
\t\t\t\ttexCoord: material.lightMap.channel
\t\t\t};
\t\t\tthis.applyTextureTransform( lightMapDef, material.lightMap );
\t\t\tmaterialDef.extras = materialDef.extras || {};
\t\t\tmaterialDef.extras.hungerLightMap = {
\t\t\t\ttexture: lightMapDef,
\t\t\t\tintensity: material.lightMapIntensity !== undefined ? material.lightMapIntensity : 1.0,
\t\t\t\tsrgb: material.lightMap.colorSpace === SRGBColorSpace
\t\t\t};

\t\t}

\t\tawait this._invokeAllAsync( async function ( ext ) {`,
  );

  txt = replaceExact(
    txt,
    'GLTFExporter.cameraName',
    `\t\t// Question: Is saving "type" as name intentional?
\t\tif ( camera.name !== '' ) cameraDef.name = camera.type;`,
    `\t\tif ( camera.name !== '' ) cameraDef.name = camera.name;`,
  );

  txt = replaceExact(
    txt,
    'GLTFExporter.processAnimation O(T+N)',
    `\t\tconst tracks = clip.tracks;
\t\tconst channels = [];
\t\tconst samplers = [];

\t\tfor ( let i = 0; i < tracks.length; ++ i ) {

\t\t\tconst track = tracks[ i ];
\t\t\tconst trackBinding = PropertyBinding.parseTrackName( track.name );
\t\t\tlet trackNode = PropertyBinding.findNode( root, trackBinding.nodeName );`,
    `\t\tconst tracks = clip.tracks;
\t\tconst channels = [];
\t\tconst samplers = [];

\t\tconst animNodeLookup = new Map();
\t\tconst indexAnimNodes = ( node, prefix ) => {
\t\t\tif ( node.name ) {
\t\t\t\tif ( ! animNodeLookup.has( node.name ) ) animNodeLookup.set( node.name, node );
\t\t\t\tconst san = PropertyBinding.sanitizeNodeName( node.name );
\t\t\t\tif ( ! animNodeLookup.has( san ) ) animNodeLookup.set( san, node );
\t\t\t}
\t\t\tif ( node.uuid && ! animNodeLookup.has( node.uuid ) ) animNodeLookup.set( node.uuid, node );
\t\t\tconst curPath = node.name ? ( prefix ? \`\${prefix}/\${node.name}\` : node.name ) : prefix;
\t\t\tif ( curPath && ! animNodeLookup.has( curPath ) ) animNodeLookup.set( curPath, node );
\t\t\tconst children = node.children || [];
\t\t\tfor ( let c = 0; c < children.length; c ++ ) indexAnimNodes( children[ c ], curPath );
\t\t};
\t\tindexAnimNodes( root, '' );

\t\tfor ( let i = 0; i < tracks.length; ++ i ) {

\t\t\tconst track = tracks[ i ];
\t\t\tconst trackBinding = PropertyBinding.parseTrackName( track.name );
\t\t\tlet trackNode = animNodeLookup.get( trackBinding.nodeName ) || PropertyBinding.findNode( root, trackBinding.nodeName );`,
  );

  txt = replaceExact(
    txt,
    'GLTFExporter.lightTargetTolerance',
    `\t\tif ( light.target
\t\t\t\t&& ( light.target.parent !== light
\t\t\t\t|| light.target.position.x !== 0
\t\t\t\t|| light.target.position.y !== 0
\t\t\t\t|| light.target.position.z !== - 1 ) ) {`,
    `\t\tif ( light.target
\t\t\t\t&& ( light.target.parent !== light
\t\t\t\t|| Math.abs( light.target.position.x ) > 1e-5
\t\t\t\t|| Math.abs( light.target.position.y ) > 1e-5
\t\t\t\t|| light.target.position.z >= 0 ) ) {`,
  );

  txt = replaceExact(
    txt,
    'GLTFExporter.volumeAttenuationDistance',
    `\t\tif ( material.attenuationDistance !== Infinity ) {

\t\t\textensionDef.attenuationDistance = material.attenuationDistance;

\t\t}`,
    `\t\tif ( Number.isFinite( material.attenuationDistance ) && material.attenuationDistance > 0 ) {

\t\t\textensionDef.attenuationDistance = material.attenuationDistance;

\t\t}`,
  );

  txt = replaceExact(
    txt,
    'GLTFExporter.sheenStrength',
    `\t\textensionDef.sheenRoughnessFactor = material.sheenRoughness;
\t\textensionDef.sheenColorFactor = material.sheenColor.toArray();`,
    `\t\tconst sheenStrength = Number.isFinite( material.sheen ) ? Math.max( 0, material.sheen ) : 1;
\t\textensionDef.sheenRoughnessFactor = material.sheenRoughness;
\t\textensionDef.sheenColorFactor = material.sheenColor.toArray().map( ( c ) => Math.max( 0, Math.min( 1, c * sheenStrength ) ) );
\t\tif ( Math.abs( sheenStrength - 1 ) > 1e-6 ) {

\t\t\tmaterialDef.extras = materialDef.extras || {};
\t\t\tmaterialDef.extras.hungerSheen = sheenStrength;

\t\t}`,
  );

  txt = replaceExact(
    txt,
    'GLTFExporter.anisotropyTexCoord',
    `\t\t\tconst anisotropyMapDef = { index: await writer.processTextureAsync( material.anisotropyMap ) };`,
    `\t\t\tconst anisotropyMapDef = {
\t\t\t\tindex: await writer.processTextureAsync( material.anisotropyMap ),
\t\t\t\ttexCoord: material.anisotropyMap.channel
\t\t\t};`,
  );

  txt = replaceExact(
    txt,
    'GLTFExporter.mergeMorphTargetTracks early findNode',
    `\t\t\tlet sourceTrack = sourceTracks[ i ];
\t\t\tconst sourceTrackBinding = PropertyBinding.parseTrackName( sourceTrack.name );
\t\t\tconst sourceTrackNode = PropertyBinding.findNode( root, sourceTrackBinding.nodeName );

\t\t\tif ( sourceTrackBinding.propertyName !== 'morphTargetInfluences' || sourceTrackBinding.propertyIndex === undefined ) {

\t\t\t\t// Tracks that don't affect morph targets, or that affect all morph targets together, can be left as-is.
\t\t\t\ttracks.push( sourceTrack );
\t\t\t\tcontinue;

\t\t\t}`,
    `\t\t\tlet sourceTrack = sourceTracks[ i ];
\t\t\tconst sourceTrackBinding = PropertyBinding.parseTrackName( sourceTrack.name );

\t\t\tif ( sourceTrackBinding.propertyName !== 'morphTargetInfluences' || sourceTrackBinding.propertyIndex === undefined ) {

\t\t\t\t// Tracks that don't affect morph targets, or that affect all morph targets together, can be left as-is.
\t\t\t\ttracks.push( sourceTrack );
\t\t\t\tcontinue;

\t\t\t}

\t\t\tconst sourceTrackNode = PropertyBinding.findNode( root, sourceTrackBinding.nodeName );`,
  );

  txt = replaceExact(txt, 'morph slot lookup',
    `const targetIndex = sourceTrackNode.morphTargetDictionary[ sourceTrackBinding.propertyIndex ];

			if ( targetIndex === undefined )`,
    `const slot = sourceTrackBinding.propertyIndex;
			const targetIndex = sourceTrackNode.morphTargetDictionary?.[ slot ] ?? ( /^(0|[1-9][0-9]*)$/.test( slot ) ? Number( slot ) : NaN );

			if ( ! Number.isInteger( targetIndex ) || targetIndex < 0 || targetIndex >= targetCount )`);
  txt = replaceExact(txt, 'morph slots not driven by the clip',
    'values[ j * targetCount + targetIndex ] = mergedTrack.values[ j ];',
    `values.set( sourceTrackNode.morphTargetInfluences, j * targetCount );
					values[ j * targetCount + targetIndex ] = mergedTrack.values[ j ];`);

  fs.writeFileSync(file, txt, 'utf8');
}

function patchGLTFLoader(dstAddons) {
  const file = path.join(dstAddons, 'loaders/GLTFLoader.js');
  let txt = fs.readFileSync(file, 'utf8');

  txt = replaceExact(
    txt,
    'GLTFLoader.GLTFMaterialsSheenExtension',
    `\t\tmaterialParams.sheenColor = new Color( 0, 0, 0 );
\t\tmaterialParams.sheenRoughness = 0;
\t\tmaterialParams.sheen = 1;

\t\tif ( extension.sheenColorFactor !== undefined ) {

\t\t\tconst colorFactor = extension.sheenColorFactor;
\t\t\tmaterialParams.sheenColor.setRGB( colorFactor[ 0 ], colorFactor[ 1 ], colorFactor[ 2 ], LinearSRGBColorSpace );

\t\t}`,
    `\t\tconst materialDef = this.parser.json.materials?.[ materialIndex ];
\t\tconst savedSheen = Number.isFinite( materialDef?.extras?.hungerSheen ) ? materialDef.extras.hungerSheen : null;
\t\tmaterialParams.sheenColor = new Color( 0, 0, 0 );
\t\tmaterialParams.sheenRoughness = 0;
\t\tmaterialParams.sheen = savedSheen !== null ? savedSheen : 1;

\t\tif ( extension.sheenColorFactor !== undefined ) {

\t\t\tconst colorFactor = extension.sheenColorFactor;
\t\t\tconst inv = savedSheen !== null && savedSheen > 1e-6 ? ( 1.0 / savedSheen ) : 1.0;
\t\t\tmaterialParams.sheenColor.setRGB( colorFactor[ 0 ] * inv, colorFactor[ 1 ] * inv, colorFactor[ 2 ] * inv, LinearSRGBColorSpace );

\t\t}`,
  );

  txt = replaceExact(
    txt,
    'GLTFLoader.loadMaterial hunger extras',
    `\t\tif ( materialDef.emissiveTexture !== undefined && materialType !== MeshBasicMaterial ) {

\t\t\tpending.push( parser.assignTexture( materialParams, 'emissiveMap', materialDef.emissiveTexture, SRGBColorSpace ) );

\t\t}

\t\treturn Promise.all( pending ).then( function () {

\t\t\tconst material = new materialType( materialParams );

\t\t\tif ( materialDef.name ) material.name = materialDef.name;

\t\t\tassignExtrasToUserData( material, materialDef );`,
    `\t\tif ( materialDef.emissiveTexture !== undefined && materialType !== MeshBasicMaterial ) {

\t\t\tpending.push( parser.assignTexture( materialParams, 'emissiveMap', materialDef.emissiveTexture, SRGBColorSpace ) );

\t\t}

\t\tconst hungerDisplacement = materialDef.extras?.hungerDisplacement;
\t\tif ( hungerDisplacement?.texture !== undefined && materialType !== MeshBasicMaterial ) {

\t\t\tpending.push( parser.assignTexture( materialParams, 'displacementMap', hungerDisplacement.texture ) );
\t\t\tif ( Number.isFinite( hungerDisplacement.scale ) ) materialParams.displacementScale = hungerDisplacement.scale;
\t\t\tif ( Number.isFinite( hungerDisplacement.bias ) ) materialParams.displacementBias = hungerDisplacement.bias;

\t\t}

\t\tconst hungerLightMap = materialDef.extras?.hungerLightMap;
\t\tif ( hungerLightMap?.texture !== undefined && materialType !== MeshBasicMaterial ) {

\t\t\tconst lmColorSpace = hungerLightMap.srgb ? SRGBColorSpace : undefined;
\t\t\tpending.push( parser.assignTexture( materialParams, 'lightMap', hungerLightMap.texture, lmColorSpace ) );
\t\t\tif ( Number.isFinite( hungerLightMap.intensity ) ) materialParams.lightMapIntensity = hungerLightMap.intensity;

\t\t}

\t\treturn Promise.all( pending ).then( function () {

\t\t\tconst material = new materialType( materialParams );

\t\t\tif ( materialDef.name ) material.name = materialDef.name;

\t\t\tassignExtrasToUserData( material, materialDef );

\t\t\tif ( material.userData ) {

\t\t\t\tdelete material.userData.hungerDisplacement;
\t\t\t\tdelete material.userData.hungerLightMap;

\t\t\t}`,
  );

  fs.writeFileSync(file, txt, 'utf8');
}

export function applyStudioGltfPatches(dstAddons) {
  patchGLTFExporter(dstAddons);
  patchGLTFLoader(dstAddons);
}
