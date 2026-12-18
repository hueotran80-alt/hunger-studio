/**
 * Compatibility re-export barrel preserving legacy imports of `agent-geometry.js`.
 * Canonical implementation lives in `./agent-uv-decal.js`.
 */
export {
  createUvDecalTools,
  createGeometryTools,
  diagnoseUvGeometry,
  resolveFacesWithBackend,
} from './agent-uv-decal.js';
