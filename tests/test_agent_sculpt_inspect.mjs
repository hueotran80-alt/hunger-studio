import assert from 'node:assert/strict';
import * as THREE from 'three';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { MCP_TOOLS } from '../cloudflare/mcp-endpoint.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildClayGeometry,
  buildClayGeometryFromBalls,
} from '../js/core/geometry/sculpt-clay-ops.js';
import {
  removeMeshIslands,
  diagnoseGeometry,
} from '../js/core/geometry/sculpt-mesh-diagnostics.js';
import { computeSilhouetteDiffMetrics } from '../js/core/geometry/silhouette-diff.js';
import { initMeshKernel, voxelRemeshInWasm } from '../js/core/mesh-kernel-bridge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n${err?.stack || err}`);
    process.exitCode = 1;
  }
}

await test('buildClayGeometry supports sphere, ellipsoid, capsule, tube, box, subtract, and symmetryX', () => {
  const geom = buildClayGeometry([
    { type: 'capsule', a: [0, -0.3, 0], b: [0, 0.4, 0], radiusA: 0.36, radiusB: 0.28, smoothK: 0.08 },
    { type: 'tube', points: [[0.24, 0.35, 0.0, 0.14], [0.42, 0.55, -0.05, 0.10]], symmetryX: true, smoothK: 0.05 },
    { type: 'ellipsoid', center: [0.16, 0.12, 0.28], radii: [0.09, 0.08, 0.10], op: 'subtract', symmetryX: true, smoothK: 0.03 },
    { type: 'box', center: [0, -0.35, 0], size: [0.55, 0.18, 0.45], bevel: 0.04, smoothK: 0.04 }
  ], { gridRes: 48, smoothIterations: 2 });

  const diag = diagnoseGeometry(geom);
  assert.ok(diag.verts > 300, `Expected >300 verts, got ${diag.verts}`);
  assert.ok(diag.tris > 500, `Expected >500 tris, got ${diag.tris}`);
  assert.equal(diag.openBoundaryEdges, 0, 'Surface-Nets clay must be watertight (0 open boundaries)');
  assert.equal(diag.nonManifoldEdges, 0, 'Surface-Nets clay must have 0 non-manifold edges');
  assert.ok(diag.symmetryScoreX >= 92, `Expected symmetric clay >= 92%, got ${diag.symmetryScoreX}%`);
  geom.dispose();
});

await test('buildClayGeometryFromBalls remains backward compatible with carveEllipsoids', () => {
  const geom = buildClayGeometryFromBalls([
    [0, 0, 0, 0.45],
    [0, 0.25, 0.1, 0.32]
  ], {
    gridRes: 36,
    carveEllipsoids: [[0, 0.1, 0.38, 0.12, 0.10, 0.12]]
  });
  const diag = diagnoseGeometry(geom);
  assert.ok(diag.verts > 150);
  assert.equal(diag.connectedComponents.total, 1);
  geom.dispose();
});

await test('removeMeshIslands strips detached floating micro-islands and diagnoseGeometry detects them', () => {
  // Build one welded main sphere and one welded tiny floating island sphere
  const big = buildClayGeometry([[0, 0, 0, 0.6]], { gridRes: 24, smoothIterations: 1, removeIslands: false });
  const tiny = buildClayGeometry([[2.5, 0, 0, 0.14]], { gridRes: 16, smoothIterations: 1, removeIslands: false });

  const pA = big.attributes.position.array;
  const pB = tiny.attributes.position.array;
  const iA = big.index.array;
  const iB = tiny.index.array;

  const mergedPos = new Float32Array(pA.length + pB.length);
  mergedPos.set(pA, 0);
  mergedPos.set(pB, pA.length);
  const vOff = pA.length / 3;
  const mergedIdx = new Uint32Array(iA.length + iB.length);
  mergedIdx.set(iA, 0);
  for (let i = 0; i < iB.length; i++) mergedIdx[iA.length + i] = iB[i] + vOff;

  const combined = new THREE.BufferGeometry();
  combined.setAttribute('position', new THREE.BufferAttribute(mergedPos, 3));
  combined.setIndex(new THREE.BufferAttribute(mergedIdx, 1));
  combined.computeVertexNormals();

  const beforeDiag = diagnoseGeometry(combined);
  assert.equal(beforeDiag.connectedComponents.total, 2);
  assert.equal(beforeDiag.connectedComponents.floatingIslands.length, 1);
  assert.ok(beforeDiag.warnings.some((w) => w.includes('floating island')));

  const cleaned = removeMeshIslands(combined, { keepTopN: 1, minVerts: 16 });
  assert.equal(cleaned.islandsRemoved, 1);
  assert.equal(cleaned.keptComponents, 1);
  assert.ok(cleaned.afterVerts < cleaned.beforeVerts);

  const afterDiag = diagnoseGeometry(cleaned.geometry);
  assert.equal(afterDiag.connectedComponents.total, 1);
  assert.equal(afterDiag.connectedComponents.floatingIslands.length, 0);

  big.dispose(); tiny.dispose(); combined.dispose(); cleaned.geometry.dispose();
});

await test('Rust WASM mesh_kernel_voxel_remesh fuses overlapping closed shells solidly via signed winding', async () => {
  const ready = await initMeshKernel();
  assert.equal(ready, true, 'mesh_kernel WASM must load cleanly');

  const s1 = new THREE.SphereGeometry(0.6, 20, 14);
  const s2 = new THREE.SphereGeometry(0.6, 20, 14);
  s2.translate(0.45, 0, 0);

  const p1 = s1.attributes.position.array, p2 = s2.attributes.position.array;
  const i1 = s1.index.array, i2 = s2.index.array;
  const mergedPos = new Float32Array(p1.length + p2.length);
  mergedPos.set(p1, 0);
  mergedPos.set(p2, p1.length);
  const vOff = p1.length / 3;
  const mergedIdx = new Uint32Array(i1.length + i2.length);
  mergedIdx.set(i1, 0);
  for (let i = 0; i < i2.length; i++) mergedIdx[i1.length + i] = i2[i] + vOff;

  const remeshed = voxelRemeshInWasm(mergedPos, mergedIdx, 0.055);
  assert.ok(remeshed && remeshed.vertices.length > 900);

  const fused = new THREE.BufferGeometry();
  fused.setAttribute('position', new THREE.BufferAttribute(remeshed.vertices, 3));
  fused.setIndex(new THREE.BufferAttribute(remeshed.indices, 1));
  fused.computeVertexNormals();

  const diag = diagnoseGeometry(fused);
  // Signed winding ensures overlapping shells fuse into 1 outer watertight shell (no hollow void component inside!)
  assert.equal(diag.connectedComponents.total, 1, `Expected 1 unified outer shell, got ${diag.connectedComponents.total}`);
  assert.equal(diag.openBoundaryEdges, 0);

  s1.dispose(); s2.dispose(); fused.dispose();
});

await test('computeSilhouetteDiffMetrics computes exact IoU %, missing %, excess %, and quadrants', () => {
  const w = 64, h = 64;
  const makeCircleRgba = (cx, cy, r) => {
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const off = (y * w + x) * 4;
        const inside = Math.hypot(x - cx, y - cy) <= r;
        buf[off] = inside ? 240 : 10;
        buf[off + 1] = inside ? 240 : 10;
        buf[off + 2] = inside ? 240 : 10;
        buf[off + 3] = 255;
      }
    }
    return buf;
  };

  // Identical centered circle -> ~100% IoU
  const refSame = makeCircleRgba(32, 32, 20);
  const renSame = makeCircleRgba(32, 32, 20);
  const exactRes = computeSilhouetteDiffMetrics(refSame, renSame, w, h);
  assert.ok(exactRes.iouPct >= 98, `Expected ~100% IoU, got ${exactRes.iouPct}%`);
  assert.ok(exactRes.missingPct <= 2);
  assert.ok(exactRes.excessPct <= 2);

  // Shifted / deformed top-heavy shape vs bottom-heavy shape -> measurable missing & excess
  const makeRectRgba = (x0, y0, x1, y1) => {
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const off = (y * w + x) * 4;
        const inside = x >= x0 && x <= x1 && y >= y0 && y <= y1;
        buf[off] = inside ? 255 : 0;
        buf[off + 1] = inside ? 255 : 0;
        buf[off + 2] = inside ? 255 : 0;
        buf[off + 3] = 255;
      }
    }
    return buf;
  };
  const wideRect = makeRectRgba(10, 20, 54, 44);
  const tallRect = makeRectRgba(20, 10, 44, 54);
  const diffRes = computeSilhouetteDiffMetrics(wideRect, tallRect, w, h);
  assert.ok(diffRes.iouPct > 20 && diffRes.iouPct < 55, `Expected partial IoU, got ${diffRes.iouPct}%`);
  assert.ok(diffRes.missingPct > 30, `Expected missing area > 30%, got ${diffRes.missingPct}%`);
  assert.ok(diffRes.excessPct > 30, `Expected excess area > 30%, got ${diffRes.excessPct}%`);
  assert.equal(diffRes.diffRgba.length, w * h * 4);
});

await test('studio_mcp.py matches the Edge tool registry and returns ImageContent for visual inspection', () => {
  const local = path.join(ROOT, '.venv', 'bin', 'python');
  const pyBin = process.env.PYTHON || (fs.existsSync(local) ? local : 'python3');
  const script = `
import asyncio, json, os, sys, tempfile
import studio_mcp

tools = asyncio.run(studio_mcp.mcp.list_tools())
names = [t.name for t in tools]
expected = json.loads(sys.argv[1])
assert sorted(names) == sorted(expected), f"MCP tool mismatch: {names} vs {expected}"
for req in ("studio_sculpt_control", "studio_paint_control", "studio_inspect_visual"):
    assert req in names, f"Missing tool {req}"

# Mock _request to verify ImageContent + TextContent return from studio_inspect_visual
studio_mcp._request = lambda ep, data=None, method="GET", timeout_s=None: {
    "ok": True,
    "data": {
        "preset": "sculpt_qa",
        "width": 1536,
        "height": 1024,
        "agentId": "obj_1",
        "panels": [{"label": "1. FRONT"}],
        "diagnostics": {"verts": 4200, "warnings": []},
        "comparison": None,
        "dataUrl": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    }
}
with tempfile.TemporaryDirectory() as scratch:
    studio_mcp.WORKSPACE_ROOT = os.path.realpath(scratch)
    res = studio_mcp.studio_inspect_visual(preset="sculpt_qa", agent_id="obj_1", save_path="test.png")
assert isinstance(res, list) and len(res) == 2
assert res[0].type == "image" and res[0].mime_type == "image/png"
meta = json.loads(res[1].text)
assert meta["ok"] is True and meta["diagnostics"]["verts"] == 4200
print("PY_MCP_OK")
`;
  const expected = JSON.stringify(MCP_TOOLS.map(tool => tool.name));
  const out = execFileSync(pyBin, ['-c', script, expected], { cwd: ROOT, encoding: 'utf8' });
  assert.ok(out.includes('PY_MCP_OK'));
});

console.log(`Passed ${passed} sculpt/inspect unit checks.`);
