// Small compatibility changes applied to the pinned Three r187 files by
// sync_three_vendor. Fail on an upstream change, never silently skip a fix.
function replace(source, anchor, replacement, count = 1) {
  const parts = source.split(anchor);
  if (parts.length !== count+1) throw new Error('Check USD integration: '+anchor);
  return parts.join(replacement);
}

export function patchUsdWriter(source) {
  // A USD Mesh is already Xformable. Reference the actual mesh prim so a
  // round-trip doesn't insert an extra "Geometry" child per object.
  source = replace(source,'const node = buildXform( object, usedNames, options );',
    "const node = buildXform( object, usedNames, options );\n\tnode.type = 'Mesh';");
  source = replace(source,'}.usda@</Geometry>', '}.usda@</Geometry/Geometry>');
  source = replace(source,'node.addChild( buildMeshNode( geometry, materials ) );',
    `const mesh = buildMeshNode( geometry, materials );
		node.properties.push( ...mesh.properties );
		node.metadata.push( ...mesh.metadata );
		node.children.push( ...mesh.children );`);
  const scene = "scenesNode.addChild( sceneNode );";
  source = replace(source,scene,scene+"\n\tsceneNode.addProperty( 'custom bool studio:document = true' );");
  const transform = "const node = new USDNode( name, 'Xform' );";
  source = replace(source,transform,transform+
    "\n\tif ( object.name ) node.addMetadata( 'displayName', JSON.stringify( object.name ) );");
  const material = "const materialNode = new USDNode( `Material_${material.id}`, 'Material' );";
  source = replace(source,material,material+
    "\n\tif ( material.name ) materialNode.addMetadata( 'displayName', JSON.stringify( material.name ) );");
  // Nine significant decimal digits round-trip a Float32 attribute.
  source = replace(source, 'const PRECISION = 7;', 'const PRECISION = 9;');
  const start = "textureNode.addProperty( 'uniform token info:id = \"UsdUVTexture\"' );";
  return replace(source,start,start+`
		if ( Number.isFinite( texture.anisotropy ) && texture.anisotropy > 1 ) {

			textureNode.addProperty( 'custom int studio:filterAnisotropy = ' + Math.min( 16, Math.round( texture.anisotropy ) ) );

		}`);
}
