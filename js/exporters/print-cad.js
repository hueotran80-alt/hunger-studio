import * as THREE from 'three';
import { cadSourceOf } from '../core/cad-source.js';
import { assertExportActive } from './export-lifecycle.js';

// Only an unedited, fully drawn, single-material CAD cage can be replaced.
// Keep the source private to this export even if the editor mutates it later.
export function capturePrintSource(g) {
  const { occtBrep, cadSource } = g.userData;
  const count = g.index?.count ?? g.attributes.position.count;
  if (!cadSource?.stamp || typeof occtBrep !== 'string' || !occtBrep ||
      g.drawRange.start || g.drawRange.count < count || count > 3 * MAX_TRIANGLES ||
      g.groups.length > 1 || !cadSourceOf(g)) return null;
  const group = g.groups[0];
  if (group && (group.start || group.count !== count)) return null;
  const copy = new THREE.BufferGeometry().setAttribute('position', g.attributes.position.clone());
  if (g.index) copy.setIndex(g.index.clone());
  copy.userData = { occtBrep, cadSource:{ stamp:cadSource.stamp, matrix:cadSource.matrix?.slice() } };
  copy.computeBoundingBox();
  return { geometry:copy, slot:group?.materialIndex ?? 0 };
}

// Guard automatic refinement on the browser's main thread. Retrying is
// optional. The original closed-solid requirement is never relaxed.
const MAX_TRIANGLES = 300_000;
const MAX_ATTEMPTS = 6;

export async function refinePrintSolid(source, cad, closedPrintMesh, options) {
  assertExportActive(options);
  const { geometry, slot } = source;
  const { signal } = options;
  const brep = await cad.localBrep(geometry, { signal });
  assertExportActive(options);
  const exact = await cad.inspectCadBrep(brep, { signal, includeEdges:false, includeFaces:false });
  assertExportActive(options);
  const { volume, surfaceArea } = exact;
  if (!exact.valid || exact.counts?.solids !== 1 || !(volume > 0 && surfaceArea > 0)
      || !Number.isFinite(volume + surfaceArea)) throw new Error('Expected one valid CAD solid.');

  // All dimensions are in metres. 6V/A is the side of an equivalent cube.
  // Halve chord error and reduce the angular step with its square root.
  const start = Math.min(cad.DEFAULT_DEFLECTION / 4, (6 * volume / surfaceArea) / 500);
  const matrix = geometry.userData.cadSource.matrix;
  const scale = matrix ? new THREE.Matrix4().fromArray(matrix).getMaxScaleOnAxis() : 1;
  const tolerance = 2 * cad.DEFAULT_DEFLECTION * Math.max(1, scale);
  const original = geometry.boundingBox;
  for (let i = 0; i < MAX_ATTEMPTS; ++i) {
    const linearDeflection = start / 2 ** i;
    if (linearDeflection < 5e-7) break;
    const angularDeflection = Math.max(0.05, 0.2 / Math.sqrt(2 ** i));
    assertExportActive(options);
    const candidate = await cad.importBrepToGeometry(brep, { signal, linearDeflection, angularDeflection });
    try {
      assertExportActive(options);
      if ((candidate.index?.count ?? candidate.attributes.position.count) > 3 * MAX_TRIANGLES) break;
      if (candidate.userData.valid === false) break;
      let solid;
      try { solid = closedPrintMesh(candidate); }
      catch { continue; } // A finer tessellation is not guaranteed to be manifold.
      const box = new THREE.Box3().setFromArray(solid.positions);
      const error = Math.abs(Math.abs(solid.volume) / volume - 1);
      if (!(error <= 0.005 && box.min.distanceTo(original.min) <= tolerance &&
            box.max.distanceTo(original.max) <= tolerance)) continue;
      solid.slots.fill(slot);
      return { solid, attempts:i + 1, linearDeflection, angularDeflection, volumeError:error };
    } finally {
      candidate.dispose();
    }
  }
  throw new Error('Could not confirm a closed CAD mesh with matching bounds and volume.');
}
