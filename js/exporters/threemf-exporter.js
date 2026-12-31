/**
 * 3D Manufacturing Format (.3mf) Exporter (Wave 1C)
 * File: js/exporters/threemf-exporter.js
 *
 * Produces a standard OPC/ZIP 3MF archive (`[Content_Types].xml`, `_rels/.rels`,
 * `3D/3dmodel.model`) with millimeter coordinates, base material colors, and
 * build item world transforms suitable for PrusaSlicer / Bambu Studio / Cura.
 */

import * as THREE from 'three';
import { inEditorBranch } from './export-scope.js';
import { assertExportActive } from './export-lifecycle.js';
import { capturePrintSource, refinePrintSolid } from './print-cad.js';
import { zipSync, strToU8 } from 'three/addons/libs/fflate.module.js';

function fmt(n) {
  if (!Number.isFinite(n)) throw new Error('Invalid 3MF coordinate.');
  return Number(n.toPrecision(15)).toString();
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colorTo3mfHex(mat) {
  const col = mat?.color ? mat.color.clone() : new THREE.Color(0xcccccc);
  const hex = col.getHexString(THREE.SRGBColorSpace).toUpperCase();
  const alpha = mat?.transparent && Number.isFinite(mat.opacity)
    ? Math.max(0, Math.min(255, Math.round(mat.opacity * 255)))
    : 255;
  return alpha < 255 ? `#${hex}${alpha.toString(16).padStart(2, '0').toUpperCase()}` : `#${hex}`;
}

function stepPart(mesh) {
  if (mesh.userData.cadSourceFormat === 'step') return true;
  // Only the legacy STEP assembly reader stamped a named B-Rep prototype.
  const data = mesh.geometry.userData;
  return data?.sourceFormat === 'occt-brep' && !!data.occtBrep && typeof data.cadSource?.name === 'string';
}

function buildBounds({ min, max }, up) {
  if (up === 'z') return new THREE.Box3(min.clone(),max.clone());
  return new THREE.Box3(new THREE.Vector3(min.x,-max.z,min.y),new THREE.Vector3(max.x,-min.z,max.y));
}

// In separate mode the slicer treats every part as a new print. Preserve
// orientation and scale, but give each its own first layer and XY footprint.
function separateLayout(parts, up) {
  const gap = 4; // mm of clearance between adjacent bounding boxes
  const rows = parts.map(part => {
    const box = buildBounds(part.bounds, up);
    return { part, min:box.min, size:box.getSize(new THREE.Vector3()) };
  }).sort((a,b)=>b.size.y-a.size.y);
  const width = Math.sqrt(rows.reduce((a,{size:s})=>a+(s.x+gap)*(s.y+gap),0));
  const offsets = new Map(), size = new THREE.Vector3();
  let x=0, y=0;
  for (const row of rows) {
    if (x && x+row.size.x>width) {
      y=size.y+gap;
      x=0;
    }
    offsets.set(row.part, new THREE.Vector3(x,y,0).sub(row.min));
    size.max(new THREE.Vector3(x,y,0).add(row.size));
    x+=row.size.x+gap;
  }
  return { up, onBed:true, min:new THREE.Vector3(), size, offsets };
}

// An assembly moves as one object. Keep-world exchange never changes placement.
export function printPlacement(plan, options = {}) {
  const { bounds, stepOnly } = plan;
  const axis = options.upAxis ?? (options.swapYZ == null ? 'auto' : options.swapYZ ? 'y' : 'z');
  if (!['auto', 'y', 'z'].includes(axis)) throw new Error('Invalid 3MF source up axis.');
  const up = axis === 'auto' ? (stepOnly ? 'z' : 'y') : axis;
  // Preserve the low-level world-space exchange path for ordinary meshes and
  // explicit swapYZ callers. The print dialog always defaults to bed placement.
  const onBed = options.placeOnBed ?? (stepOnly && options.swapYZ == null);
  if (onBed && options.separateParts && plan.parts.length > 1) return separateLayout(plan.parts, up);
  const { min:low, max:high } = buildBounds(bounds, up);
  const size = high.sub(low);
  const offset = onBed ? low.clone().negate() : new THREE.Vector3();
  return { up, onBed, size, offset, min: low.add(offset) };
}

export function printVertex(part, i, layout, p) {
  p.fromArray(part.positions, i).applyMatrix4(part.world);
  if (layout.up === 'y') p.set(p.x, -p.z, p.y);
  return p.add(layout.offsets ? layout.offsets.get(part) : layout.offset);
}

export class ThreeMFExporter {
  async init() {
    const { initManifold, closedPrintMesh } = await import('../core/geometry/manifold-adapter.js');
    await initManifold();
    this.closedPrintMesh = closedPrintMesh;
    return this;
  }

  async parse(target, options = {}) {
    await this.init();
    return this.encode(await this.prepare(target, options), options);
  }

  async prepare(target, options = {}) {
    assertExportActive(options);
    // Capture everything before yielding. The editor restores visibility
    // and temporary export transforms as soon as this method returns.
    const { placements, pending, ...plan } = this._capture(target, options);
    const refinements = [];
    if (pending.length) {
      const cad = await import('../core/cad-occt-client.js');
      for (const entry of pending) {
        try {
          const { solid, ...receipt } = await refinePrintSolid(entry.source, cad, this.closedPrintMesh, options);
          entry.solid = solid;
          refinements.push({ name:entry.name, ...receipt });
        } catch (error) {
          assertExportActive(options);
          if (error.name === 'AbortError') throw error;
          throw new Error(entry.name + ': 3MF requires a closed, oriented solid. ' + error.message, { cause:error });
        }
      }
    }
    assertExportActive(options);
    const bounds = new THREE.Box3();
    const v = new THREE.Vector3();
    const parts = placements.map(({ name, entry, world, mirrored, palette }) => {
      const { positions, indices, slots, volume } = entry.solid;
      const reverse = mirrored !== (volume < 0);
      const partBounds = new THREE.Box3();
      for (let i = 0; i < positions.length; i += 3) {
        partBounds.expandByPoint(v.fromArray(positions, i).applyMatrix4(world));
      }
      bounds.union(partBounds);
      palette.ids ??= slots.map(slot => palette.slots.get(slot));
      return { name, positions, indices, world, reverse, materialIds:palette.ids, bounds:partBounds };
    });
    if (!parts.length || bounds.isEmpty()) throw new Error('No printable instances.');
    return { ...plan, parts, bounds, refinements };
  }

  _capture(target, options) {
    if (!target) throw new Error('ThreeMFExporter.parse requires a target Object3D/Scene.');
    const scale = Number(options.unitScaleToMm ?? 1000); // Three.js meters -> 3MF millimeters
    const onlyVisible = options.onlyVisible !== false;

    if (!(scale > 0 && Number.isFinite(scale))) throw new Error('Invalid 3MF unit scale.');
    target.updateWorldMatrix(true,true);

    const meshes = [];
    const traverse = onlyVisible ? 'traverseVisible' : 'traverse';
    target[traverse]((node) => {
      if (!node?.isMesh || !node.geometry?.attributes?.position) return;
      if (inEditorBranch(node)) return;

      meshes.push(node);
    });

    if (meshes.length === 0) {
      throw new Error('No exportable meshes found for 3MF export.');
    }

    const baseMaterials = [];
    const matToIdx = new Map();
    const registerMat = (mat) => {
      const key = mat ? `${mat.name || ''}_${colorTo3mfHex(mat)}` : 'default';
      if (matToIdx.has(key)) return matToIdx.get(key);
      const idx = baseMaterials.length;
      baseMaterials.push({
        name: escapeXml(mat?.name || `Material_${idx + 1}`),
        color: colorTo3mfHex(mat),
      });
      matToIdx.set(key, idx);
      return idx;
    };

    const placements = [], pending = [];
    const solids = new Map();
    for (const mesh of meshes) {
      const geom = mesh.geometry;
      if (mesh.isSkinnedMesh || mesh.morphTargetInfluences?.some(Boolean)) {
        throw new Error('Apply the current pose to a static mesh before exporting 3MF.');
      }
      if (!solids.has(geom)) {
        try {
          solids.set(geom, { solid: this.closedPrintMesh(geom) });
        } catch (err) {
          const source = capturePrintSource(geom);
          const name = mesh.name || 'Mesh';
          if (!source) throw new Error(name + ': 3MF requires a closed, oriented solid. ' + err.message);
          const entry = { source, name };
          solids.set(geom, entry);
          pending.push(entry);
        }
      }
      const entry = solids.get(geom);
      const palette = { slots:new Map() };
      for (const slot of entry.solid?.slots ?? [entry.source.slot]) {
        if (palette.slots.has(slot)) continue;
        const mat = Array.isArray(mesh.material) ? mesh.material[slot] : mesh.material;
        if (!mat) throw new Error((mesh.name || 'Mesh') + ': missing material for slot ' + slot);
        palette.slots.set(slot, registerMat(mat));
      }
      const count = mesh.isInstancedMesh ? mesh.count : 1;
      for (let instance = 0; instance < count; instance++) {
        const world = new THREE.Matrix4();
        if (mesh.isInstancedMesh) mesh.getMatrixAt(instance,world);
        world.premultiply(mesh.matrixWorld);
        const det = world.determinant();
        if (!Number.isFinite(det) || !det) throw new Error('Invalid or zero scale on 3MF part.');
        world.premultiply(new THREE.Matrix4().makeScale(scale, scale, scale));
        placements.push({ name:mesh.name, entry, world, mirrored:det < 0, palette });
      }
    }
    const stepOnly = meshes.every(stepPart);
    return { placements, pending, baseMaterials, stepOnly, mixed: !stepOnly && meshes.some(stepPart) };
  }

  encode(plan, options = {}) {
    const { baseMaterials, parts } = plan;
    const layout = printPlacement(plan, options);
    const objectXmlParts = [];
    const buildItems = [];
    const vTmp = new THREE.Vector3();
    let totalTriangles = 0;
    let nextId = 2; // ID 1 reserved for <basematerials id="1">
    // PrusaSlicer expands even a single <components> build item into separate
    // print jobs. A raised component would then have no first layer. Keep
    // independent closed shells and face colors inside one print object, with
    // no boolean union or vertex welding across component boundaries.
    const single = layout.onBed && options.separateParts !== true && parts.length > 1;
    let vertsXml = [], trisXml = [];
    for (const part of parts) {
      const { positions, indices, reverse, materialIds } = part;
      const start = vertsXml.length;
      for (let i = 0; i < positions.length; i += 3) {
        const { x, y, z } = printVertex(part, i, layout, vTmp);
        vertsXml.push(`          <vertex x="${fmt(x)}" y="${fmt(y)}" z="${fmt(z)}" />`);
      }
      totalTriangles += materialIds.length;
      for (let i = 0; i < indices.length; i += 3) {
        const a = start + indices[i], b = start + indices[i+(reverse?2:1)], c = start + indices[i+(reverse?1:2)];
        trisXml.push(`          <triangle v1="${a}" v2="${b}" v3="${c}" pid="1" p1="${materialIds[i/3]}" />`);
      }
      if (single && part !== parts.at(-1)) continue;
      const objId = nextId++;
      const objName = single ? 'Assembly' : escapeXml(part.name || `Object_${objId}`);
      const defaultMaterial = single ? parts[0].materialIds[0] : materialIds[0];
      objectXmlParts.push([
        `    <object id="${objId}" name="${objName}" type="model" pid="1" pindex="${defaultMaterial}">`,
        '      <mesh>',
        '        <vertices>',
        ...vertsXml,
        '        </vertices>',
        '        <triangles>',
        ...trisXml,
        '        </triangles>',
        '      </mesh>',
        '    </object>',
      ].join('\n'));
      buildItems.push(`    <item objectid="${objId}" />`);
      vertsXml = [];
      trisXml = [];
    }

    const baseMatXml = [
      '    <basematerials id="1">',
      ...baseMaterials.map((m) => `      <base name="${m.name}" displaycolor="${m.color}" />`),
      '    </basematerials>',
    ].join('\n');

    const modelXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
      '  <metadata name="Application">Web Blender Studio</metadata>',
      '  <resources>',
      baseMatXml,
      ...objectXmlParts,
      '  </resources>',
      '  <build>',
      ...buildItems,
      '  </build>',
      '</model>',
      '',
    ].join('\n');

    const contentTypesXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
      '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />',
      '  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />',
      '</Types>',
      '',
    ].join('\n');

    const relsXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" />',
      '</Relationships>',
      '',
    ].join('\n');

    const bytes = zipSync({
      '[Content_Types].xml': strToU8(contentTypesXml),
      '_rels/.rels': strToU8(relsXml),
      '3D/3dmodel.model': strToU8(modelXml),
    }, { level: 6 });

    return {
      bytes,
      xml: modelXml,
      meshCount: buildItems.length,
      partCount: parts.length,
      layout,
      triangleCount: totalTriangles,
    };
  }
}

export default ThreeMFExporter;
