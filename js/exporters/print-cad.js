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
  copy.userData = { occtBrep, cadSource:{ ...cadSource, matrix:cadSource.matrix?.slice() } };
  copy.computeBoundingBox();
  return { geometry:copy, slot:group?.materialIndex ?? 0 };
}

// Guard automatic refinement on the browser's main thread. Retrying is
// optional. The original closed-solid requirement is never relaxed.
const MAX_TRIANGLES = 300_000;
const MAX_ATTEMPTS = 6;
export const PRINT_TOLERANCE_MM = 0.02;

// The world matrix already includes the file unit conversion. An upper
// bound on the largest singular value also covers shear from nested scales.
// For shared geometry use the tightest request of all printed instances.
export function includePlacement(source, world) {
  const m = new THREE.Matrix3().setFromMatrix4(world);
  const a = m.clone().transpose().multiply(m).elements.map(Math.abs);
  const stretch = Math.sqrt(Math.max(a[0]+a[1]+a[2],a[3]+a[4]+a[5],a[6]+a[7]+a[8]));
  if (!Number.isFinite(stretch) || !stretch) throw new Error('Invalid CAD print scale.');
  source.mmPerUnit = Math.max(source.mmPerUnit || 0, stretch);
}

export async function refinePrintEntries(pending, options, check) {
  const refinements = [];
  if (!pending.length) return refinements;
  const cad = await import('../core/cad-occt-client.js');
  if (!check) {
    const manifold = await import('../core/geometry/manifold-adapter.js');
    await manifold.initManifold();
    check = manifold.closedPrintMesh;
  }
  for (const entry of pending) {
    try {
      const { solid, ...receipt } = await refinePrintSolid(entry.source,cad,check,options);
      entry.solid = solid;
      refinements.push({ name:entry.name, ...receipt });
    } catch (error) {
      assertExportActive(options);
      if (error.name === 'AbortError') throw error;
      throw new Error(entry.name + ': expected a closed, oriented CAD solid. ' + error.message, { cause:error });
    }
  }
  assertExportActive(options);
  return refinements;
}

async function refinePrintSolid(source, cad, closedPrintMesh, options) {
  assertExportActive(options);
  const { geometry, slot, mmPerUnit } = source;
  const { signal, cadToleranceMm = PRINT_TOLERANCE_MM } = options;
  if (!Number.isFinite(cadToleranceMm) || cadToleranceMm < 0.001 || cadToleranceMm > 0.1) {
    throw new Error('CAD chord tolerance must be between 0.001 and 0.1 mm.');
  }
  const brep = await cad.localBrep(geometry, { signal });
  assertExportActive(options);
  const exact = await cad.inspectCadBrep(brep, { signal, includeEdges:false, includeFaces:false });
  assertExportActive(options);
  const { volume, surfaceArea } = exact;
  if (!exact.valid || exact.counts?.solids !== 1 || !(volume > 0 && surfaceArea > 0)
      || !Number.isFinite(volume + surfaceArea)) throw new Error('Expected one valid CAD solid.');

  // All dimensions are in metres. 6V/A is the side of an equivalent cube.
  // Halve chord error and reduce the angular step with its square root.
  const start = Math.min(cadToleranceMm / mmPerUnit, (6 * volume / surfaceArea) / 500);
  // The original cage can be intentionally coarse. Its import tolerance
  // only bounds this cross-check, never the requested print resolution.
  const { matrix, linearDeflection:display, brepStamp } = geometry.userData.cadSource;
  const scale = matrix ? new THREE.Matrix4().fromArray(matrix).getMaxScaleOnAxis() : 1;
  const originalDeflection = brepStamp !== undefined && Number.isFinite(display) ? display : 0;
  const tolerance = 2 * Math.max(cad.DEFAULT_DEFLECTION,originalDeflection) * Math.max(1, scale);
  const original = geometry.boundingBox;
  for (let i = 0; i < MAX_ATTEMPTS; ++i) {
    const linearDeflection = start / 2 ** i;
    if (linearDeflection < 5e-7) break;
    const angularDeflection = THREE.MathUtils.clamp(0.2 * Math.sqrt(linearDeflection / 0.00002),0.05,0.4);
    assertExportActive(options);
    const candidate = await cad.importBrepToGeometry(brep, {
      signal, linearDeflection, angularDeflection, checkSurface:true, maxTriangles:MAX_TRIANGLES,
    });
    try {
      assertExportActive(options);
      if ((candidate.index?.count ?? candidate.attributes.position.count) > 3 * MAX_TRIANGLES) break;
      if (candidate.userData.valid === false) break;
      const samples = candidate.userData.surfaceSamples;
      const sampleMaxMm = samples?.max * mmPerUnit;
      if (!Number.isFinite(sampleMaxMm) || samples.count !== candidate.index.count/3*4) {
        throw new Error('Missing CAD surface samples.');
      }
      if (sampleMaxMm > cadToleranceMm) continue;
      let solid;
      try { solid = closedPrintMesh(candidate); }
      catch { continue; } // A finer tessellation is not guaranteed to be manifold.
      const box = new THREE.Box3().setFromArray(solid.positions);
      const error = Math.abs(Math.abs(solid.volume) / volume - 1);
      if (!(error <= 0.005 && box.min.distanceTo(original.min) <= tolerance &&
            box.max.distanceTo(original.max) <= tolerance)) continue;
      solid.slots.fill(slot);
      return { solid, attempts:i + 1, linearDeflection, angularDeflection, volumeError:error,
        sampleMaxMm, sampleCount:samples.count,
        targetMm:cadToleranceMm, chordMm:linearDeflection * mmPerUnit };
    } finally {
      candidate.dispose();
    }
  }
  throw new Error('Could not confirm a closed CAD mesh with matching bounds and volume within the sampled surface target.');
}
