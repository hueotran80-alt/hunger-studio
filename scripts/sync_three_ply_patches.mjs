// Keep the r187 ASCII/binary parser, data types and property aliases.
// Replace only lossy sRGB -> linear integer staging and face expansion.
function region(src, begin, end, replacement) {
  const a = src.indexOf(begin), b = src.indexOf(end,a+1);
  if (a < 0 || b < 0 || src.lastIndexOf(begin) !== a) throw Error('Review PLY integration at '+begin);
  return src.slice(0,a) + replacement + src.slice(b);
}

export function patchPlyLoader(src) {
  src = region(src, 'function isFloatType( type )', 'function getAttributeDescriptor', '');
  src = region(src, 'const colorType = vertexDescriptor.color.type;', '\n\n\t\t\t}',
    "geometry.setAttribute( 'color', new Float32BufferAttribute( buffer.colors, 3 ) );");
  src = region(src, 'const colorType = buffer.descriptors.face.color.type;', '\n\n\t\t\t\t}',
    "geometry.setAttribute( 'color', new Float32BufferAttribute( buffer.faceVertexColors, 3 ) );");
  src = region(src, 'const isFloat = isFloatType( color.type );', '_color.setRGB(', '');
  src = region(src, 'buffer.colors.push(\n', '\n\n\t\t\t\t}', 'buffer.colors.push( _color.r, _color.g, _color.b );');
  src = region(src, 'if ( vertex_indices.length === 3 ) {','// face colors',`if ( ! vertex_indices || vertex_indices.length < 3 ) throw new Error( 'Invalid PLY polygon.' );
				const corners = vertex_indices.length === 3 ? [ 0, 1, 2 ]
					: scope.triangulateFace ? scope.triangulateFace( buffer.vertices, vertex_indices )
					: vertex_indices.length === 4 ? [ 0, 1, 2, 0, 2, 3 ] : null;
				if ( ! corners ) throw new Error( 'PLY polygon needs triangulation.' );
				if ( texcoord?.length && texcoord.length !== 2 * vertex_indices.length ) throw new Error( 'Incomplete PLY corner UVs.' );
				for ( const i of corners ) {

					buffer.indices.push( vertex_indices[ i ] );
					if ( texcoord?.length ) buffer.faceVertexUvs.push( texcoord[ 2 * i ], texcoord[ 2 * i + 1 ] );

				}

				`);
  src = region(src, 'const r = _color.r * invScale;', '\n\n\t\t\t\t}\n\n\t\t\t}\n\n\t\t}\n\n\t\tfunction binaryReadElement',
    'for ( let i = 0; i < corners.length; i ++ ) buffer.faceVertexColors.push( _color.r, _color.g, _color.b );');
  src = src.replace(/\n\s*\/\/ convert back to original type\s*const invScale = 1 \/ scale;\s*/g,'\n\n\t\t\t\t\t');
  const end = 'geometry.computeBoundingSphere();';
  if (src.split(end).length !== 2) throw Error('Review PLY geometry metadata');
  return src.replace(end,'geometry.hasPlyFaces = buffer.indices.length > 0;\n\t\t\t'+end);
}
