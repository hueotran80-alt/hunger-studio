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

export class ThreeMFExporter {
  /**
   * @param {THREE.Object3D} target
   * @param {{ unitScaleToMm?: number, swapYZ?: boolean, onlyVisible?: boolean }} [options]
   * @returns {Promise<{ bytes: Uint8Array, xml: string, meshCount: number, triangleCount: number }>}
   */
  async parse(target, options = {}) {
    if (!target) throw new Error('ThreeMFExporter.parse requires a target Object3D/Scene.');
    const scale = Number(options.unitScaleToMm ?? 1000); // Three.js meters -> 3MF millimeters
    const swapYZ = options.swapYZ !== false; // Convert Three.js Y-up to 3MF Z-up bed
    const onlyVisible = options.onlyVisible !== false;

    if (!(scale > 0 && Number.isFinite(scale))) throw new Error('Invalid 3MF unit scale.');
    const { initManifold, closedPrintMesh } = await import('../core/geometry/manifold-adapter.js');
    await initManifold();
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

    const objectXmlParts = [];
    const buildItems = [];
    const vTmp = new THREE.Vector3();
    let totalTriangles = 0;
    let nextId = 2; // ID 1 reserved for <basematerials id="1">

    const solids = new Map();
    for (const mesh of meshes) {
      const geom = mesh.geometry;
      if (mesh.isSkinnedMesh || mesh.morphTargetInfluences?.some(Boolean)) {
        throw new Error('Apply the current pose to a static mesh before exporting 3MF.');
      }
      if (!solids.has(geom)) {
        try {
          solids.set(geom, closedPrintMesh(geom));
        } catch (err) {
          throw new Error((mesh.name || 'Mesh') + ': 3MF requires a closed, oriented solid. ' + err.message);
        }
      }
      const { positions, indices, slots, volume } = solids.get(geom);
      const slotIndices = new Map();
      const material = slot => {
        if (!slotIndices.has(slot)) {
          const mat = Array.isArray(mesh.material) ? mesh.material[slot] : mesh.material;
          if (!mat) throw new Error((mesh.name || 'Mesh') + ': missing material for slot ' + slot);
          slotIndices.set(slot,registerMat(mat));
        }
        return slotIndices.get(slot);
      };
      const matIdx = material(slots[0]);
      const count = mesh.isInstancedMesh ? mesh.count : 1;
      for (let instance = 0; instance < count; instance++) {
        const world = new THREE.Matrix4();
        if (mesh.isInstancedMesh) mesh.getMatrixAt(instance,world);
        world.premultiply(mesh.matrixWorld);
        const det = world.determinant();
        if (!Number.isFinite(det) || !det) throw new Error('Invalid or zero scale on 3MF part.');
        const reverse = (det < 0) !== (volume < 0);
        const vertsXml = [];
        for (let i = 0; i < positions.length; i += 3) {
          vTmp.fromArray(positions,i).applyMatrix4(world);
          const x = vTmp.x * scale;
          const y = (swapYZ ? -vTmp.z : vTmp.y) * scale;
          const z = (swapYZ ? vTmp.y : vTmp.z) * scale;
          vertsXml.push(`          <vertex x="${fmt(x)}" y="${fmt(y)}" z="${fmt(z)}" />`);
        }
        totalTriangles += slots.length;
        const trisXml = [];
        for (let i = 0; i < indices.length; i += 3) {
          const a = indices[i], b = indices[i+(reverse?2:1)], c = indices[i+(reverse?1:2)];
          trisXml.push(`          <triangle v1="${a}" v2="${b}" v3="${c}" pid="1" p1="${material(slots[i/3])}" />`);
        }
        const objId = nextId++;
        const objName = escapeXml(mesh.name || `Object_${objId}`);
        objectXmlParts.push([
          `    <object id="${objId}" name="${objName}" type="model" pid="1" pindex="${matIdx}">`,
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
      }
    }
    if (!buildItems.length) throw new Error('No printable instances.');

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
      triangleCount: totalTriangles,
    };
  }
}

export default ThreeMFExporter;
