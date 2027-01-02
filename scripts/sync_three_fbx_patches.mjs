// Three r187 expands every polygon corner. Keep the source control point
// IDs alongside the loader's own triangulation until fbxInMetres consumes them.
export function patchFbxLoader(src) {
  function replace(anchor, text) {
    if (src.split(anchor).length !== 2) throw new Error('FBXLoader drift: ' + anchor);
    src = src.replace(anchor, text);
  }
  const init = 'const buffers = this.genBuffers( geoInfo );';
  replace(init, 'geo.FBX_ControlPoints = geoInfo.controlPoints = [];\n\t\t' + init);
  const triangle = 'for ( const [ i0, i1, i2 ] of triangles ) {';
  replace(triangle, triangle + `

			if ( geoInfo.controlPoints ) {

				geoInfo.controlPoints.push( facePositionIndexes[ i0 * 3 ] / 3, facePositionIndexes[ i1 * 3 ] / 3, facePositionIndexes[ i2 * 3 ] / 3 );

			}`);
  replace(`const subBone = bone;
						bone = new Bone();

						bone.matrixWorld.copy( rawBone.transformLink );

						// set name and id here - otherwise in cases where "subBone" is created it will not have a name / id

						bone.name = name ? PropertyBinding.sanitizeNodeName( name ) : '';
						bone.userData.originalName = name;
						bone.ID = id;

						skeleton.bones[ i ] = bone;

						// In cases where a bone is shared between multiple meshes
						// duplicate the bone here and add it as a child of the first bone
						if ( subBone !== null ) {

							bone.add( subBone );

						}`, `// A model ID represents one joint. Each skin keeps its own
						// inverse bind from the corresponding cluster's TransformLink.
						if ( bone === null ) {

							bone = new Bone();
							bone.matrixWorld.copy( rawBone.transformLink );
							bone.name = name ? PropertyBinding.sanitizeNodeName( name ) : '';
							bone.userData.originalName = name;
							bone.ID = id;

						}

						skeleton.bones[ i ] = bone;`);
  const addShape = 'scope.genMorphGeometry( parentGeo, parentGeoNode, morphGeoNode, morphPreTransform, rawTarget.name );';
  replace(addShape, addShape + `
					const pct = Number( rawTarget.initialWeight?.value ?? rawTarget.initialWeight ?? 0 );
					if ( ! Number.isFinite( pct ) ) throw new Error( 'Invalid FBX morph default.' );
					( parentGeo.FBX_MorphDefaults ??= [] ).push( pct / 100 );`);
  const meshEnd = `model = new Mesh( geometry, material );

		}`;
  replace(meshEnd, meshEnd + `

		if ( geometry.FBX_MorphDefaults ) model.morphTargetInfluences = geometry.FBX_MorphDefaults.slice();`);
  // PropertyBinding looks up a name before trying the numeric slot. A
  // literal name like "0" can be attached to a different shape on the mesh.
  replace('const morphNum = sceneGraph.getObjectByName( rawTracks.modelName ).morphTargetDictionary[ rawTracks.morphName ];',
    `const owner = sceneGraph.getObjectByName( rawTracks.modelName );
		const dict = owner.morphTargetDictionary;
		const index = dict[ rawTracks.morphName ];
		if ( ! Number.isInteger( index ) || owner.geometry.morphAttributes.position.filter( a => a.name === rawTracks.morphName ).length > 1 ) {

			throw new Error( 'Missing or ambiguous FBX morph target: ' + rawTracks.morphName );

		}
		const morphNum = dict[ index ] !== undefined && dict[ index ] !== index ? rawTracks.morphName : index;`);
  // Constant-previous curves use FBX bit 0x02. Bit 0x100 is the opposite
  // hold (constant-next). Only combine axes when one Three track can
  // represent their common mode without changing any linear channel.
  replace('\tVectorKeyframeTrack\n','\tInterpolateDiscrete,\n\tVectorKeyframeTrack\n');
  const curve = 'const animationCurve = {';
  replace(curve,`const flags = rawCurves[ nodeID ].KeyAttrFlags?.a;
			` + curve + `
				hold: !! flags?.length && flags.every( f => ( f & 0x10e ) === 2 ),`);
  const vector = 'generateVectorTrack( modelName, curves, initialValue, type ) {';
  replace(vector,`holdsPrevious( curves ) {

		const axes = [ curves.x, curves.y, curves.z ].filter( Boolean );
		return axes.length > 0 && axes.every( c => c.hold );

	}

	` + vector);
  const sync = 'const result = this.interpolateRotations( syncX, syncY, syncZ, eulerOrder );';
  replace(sync,`const result = this.holdsPrevious( curves )
					? [ mergedTimes, this.getKeyframeTrackValues( mergedTimes, curves, initialRot.slice() ).map( MathUtils.degToRad ) ]
					: this.interpolateRotations( syncX, syncY, syncZ, eulerOrder );`);
  for (const [expr,hold] of [
    ["VectorKeyframeTrack( modelName + '.' + type, times, values", 'this.holdsPrevious( curves )'],
    ["QuaternionKeyframeTrack( modelName + '.quaternion', times, quaternionValues", 'this.holdsPrevious( curves )'],
    ["NumberKeyframeTrack( rawTracks.modelName + '.morphTargetInfluences[' + morphNum + ']', curves.times, values", 'curves.hold'],
  ]) replace(expr+' );',expr+', '+hold+' ? InterpolateDiscrete : undefined );');
  return src;
}
