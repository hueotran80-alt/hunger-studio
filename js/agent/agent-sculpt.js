/**
 * @file agent-sculpt.js
 * @description Compatibility re-export barrel for modularized core geometry & Agent sculpt/polypaint tools.
 */
export {
  buildClayGeometry,
  buildClayGeometryFromBalls,
  SpatialVertexGrid,
} from '../core/geometry/sculpt-clay-ops.js';
export {
  removeMeshIslands,
  diagnoseGeometry,
} from '../core/geometry/sculpt-mesh-diagnostics.js';
export { createSculptTools } from './agent-sculpt-tools.js';
