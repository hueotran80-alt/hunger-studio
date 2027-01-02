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
  return src;
}
