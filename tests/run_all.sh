#!/usr/bin/env bash
# Unified Production Quality Gate for Web Blender Studio:
#   - Groups 1..66: Python security/cloud/concurrency + Node geometry/WASM/rig/DSL + Godot + WebGPU Cycles X
#   - Group 67: All 14 Headless Browser, WebGL, Mocap & Chaos UI Suites (`tests/run_browser_suites.mjs`)
#   - Group 68: Production Vite Bundle `dist/` End-to-End Gate (`tests/test_dist_production.mjs --build`)
# Pass `--fast` (or `STUDIO_FAST=1`) to skip Groups 67..68 during rapid local iteration.
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

FAST_MODE="${STUDIO_FAST:-0}"
REQUIRE_NO_SKIPS="${REQUIRE_NO_SKIPS:-0}"
for arg in "$@"; do
  if [ "$arg" = "--fast" ]; then
    FAST_MODE=1
  fi
done

PY="${PYTHON:-.venv/bin/python}"
if [ ! -x "$PY" ]; then
  PY="$(command -v python3 || command -v python)"
fi
command -v node >/dev/null 2>&1 || { echo "FAIL: node not found"; exit 1; }

# Keep local and CI runners in sync across JS, Python, Rust crates, and Browser HTML suites.
"$PY" - <<'PY_TESTS' || exit 1
from pathlib import Path
import re

run_all_text = Path('tests/run_all.sh').read_text()
commands = run_all_text.splitlines()

actual_mjs = set(Path('tests').glob('test_*.mjs')) | set(Path('.').glob('test_*.mjs'))
listed_mjs = {Path(match[1]) for line in commands
              if not line.lstrip().startswith('#') and
              (match := re.search(r'\bnode .*?((?:tests/)?test_[\w-]+\.mjs)\b', line))}
if actual_mjs != listed_mjs:
    for path in sorted(actual_mjs ^ listed_mjs):
        print('Unregistered:' if path in actual_mjs else 'Missing:', path)
    raise SystemExit(1)

py_tests = set(Path('tests').glob('test_*.py'))
if len(py_tests) < 4 or "-m unittest discover -s tests -p 'test_*.py'" not in run_all_text or 'test_agent_server.py' not in run_all_text:
    print('Python test coverage incomplete in tests/run_all.sh')
    raise SystemExit(1)

actual_crates = {p.parent.name for p in Path('crates').glob('*/Cargo.toml')}
if not all(c in run_all_text for c in actual_crates):
    print('Rust crate missing in tests/run_all.sh:', sorted(actual_crates))
    raise SystemExit(1)

browser_runner = Path('tests/run_browser_suites.mjs').read_text()
m_suites = re.search(r'ALL_SUITES\s*=\s*\[(.*?)\]', browser_runner, re.S)
listed_html = set(re.findall(r"'([^']+)'", m_suites.group(1))) if m_suites else set()
actual_html = {p.name.replace('-suite.html', '') for p in Path('tests').glob('*-suite.html')}
if actual_html != listed_html:
    for name in sorted(actual_html ^ listed_html):
        print('Browser HTML suite mismatch:', name)
    raise SystemExit(1)
PY_TESTS

status=0
SKIPPED_GROUPS=()
run_trackable() {
  local label="$1"
  shift
  local tmp_log
  tmp_log="$(mktemp "${TMPDIR:-/tmp}/wbs-grp.XXXXXX")"
  "$@" 2>&1 | tee "$tmp_log"
  local rc=${PIPESTATUS[0]}
  if grep -qE '^SKIP:|skipping headless WebGPU' "$tmp_log"; then
    SKIPPED_GROUPS+=("$label")
  fi
  rm -f "$tmp_log"
  if [ "$rc" -ne 0 ]; then
    status=1
  fi
}

echo "== 1/68  Security + robustness (P0) + mocap parity =="
echo "Checking billing migration and account deletion on isolated PostgreSQL"
node tests/test_pre_ga_postgres.mjs || exit 1
"$PY" -m unittest discover -s tests -p 'test_*.py' -v || status=1

echo
echo "== 2/68  Agent server / bridge =="
"$PY" test_agent_server.py || status=1

echo
echo "== 3/68  Agent core (JS) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs test_agent_core.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 4/68  Client-side mocap (filters, foot-lock, WASM engine) =="
if command -v node >/dev/null 2>&1; then
  node tests/test_mocap_filters.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 5/68  Shared mocap math (median / clamp / frame binary search) =="
if command -v node >/dev/null 2>&1; then
  node tests/test_mocap_math.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi
echo
echo "== 6/68  Rig mapping: Mixamo / VRM-VRoid / Character Creator =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_rig_mapping.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 7/68  GLB export with AnimationClip (parse back + re-import) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_glb_animation.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_asset_roundtrip.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_project_fidelity.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_animation_handoff.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_camera_exchange.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_delivery_exchange.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_gltf_variants.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 8/68  BVH picking + CSG Boolean (three-mesh-bvh / three-bvh-csg) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_bvh_csg.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi
echo
echo "== 9/68  Godot headless import of the exported .glb =="
run_trackable "9/68 Godot" bash tests/godot_import_check.sh

echo
echo "== 9a/68  Blender headless CLI import of the exported .glb & Bot_CC0.glb =="
run_trackable "9a/68 Blender" bash tests/blender_import_check.sh

echo
echo "== 10/68  Prefab library (AI Copilot assembly of .glb assets) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_prefab_library.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi
echo
echo "== 11/68  Copilot camera-guard + animate engine bridge =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_copilot_camera_guard.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi
echo
echo "== 12/68  Camera framing matches the source video =="
if command -v node >/dev/null 2>&1; then
  node tests/test_camera_framing.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi
echo
echo "== 13/68  Timeline plays the attached AnimationClip (mocap / imported .glb) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_timeline_clip_playback.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 14/68  Embed/share protocol (URL flags, gzip payload, link builders) =="
if command -v node >/dev/null 2>&1; then
  node tests/test_embed_core.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 15/68  CloudClient (sessions, Supabase refresh, errors, uploads) =="
if command -v node >/dev/null 2>&1; then
  node tests/test_cloud_client.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 16/68  Undo/redo command semantics (undo/redo, group, duplicate, history) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_scene_history.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 17/68  Light gizmos (single object, selection visibility, clone) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_light_helper.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_point_shadow.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_room_lighting.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_inspector_dimensions.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 18/68  Rapier rigid-body simulation (deterministic + bake) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_simulation_manager.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 20/68  Path tracing scene isolation, BVH materials/colors and render budgets =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_pathtrace_scene.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 21/68  Rust WASM Mesh Kernel (high-poly welding, edges, subdivision) =="
if command -v node >/dev/null 2>&1; then
  node tests/test_mesh_kernel.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 22/68  Geometry Pipeline (codec, budget, mesh topology weld/UV) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_geometry_pipeline.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 23/68  Modifier History (stack command undo/redo, byte budget, duplicate) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_modifier_history.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 24/68  Deform Modifiers (Solidify, Displace, Smooth, Randomize, EvenEdges) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_deform_modifiers.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 25/68  Shading & Normals (Auto-Smooth dihedral angles, Recalculate, Flip) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_shading_normals.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 26/68  True Bevel (Edge Chamfer, Round Profile, Overlap Clamp, Angle Limit) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_bevel_true.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 27/68  True Catmull-Clark (Curvature Smoothing, Simple Mode, Crease, Boundary) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_catmull_clark.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 28/68  Look-Dev Raster & Material Realism (Principled BSDF, Procedural Textures, Post-Processing) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_material_realism.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 29/68  Video Export (Rust WASM Kernel, Deterministic Timeline Seek, WebCodecs MP4) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_video_export.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 30/68  Path-Tracing Parity (Procedural HalfFloat HDRI, Environment Parity, Session & Hero Frame) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_pathtrace_environment.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 31/68  Rust 4-Crate Unit Suite (mesh_kernel, mocap_kernel, video_kernel, render_kernel) =="
if command -v cargo >/dev/null 2>&1; then
  for crate in mesh_kernel mocap_kernel video_kernel render_kernel; do
    echo "  -- cargo test --release --lib ($crate) --"
    (cd "crates/$crate" && cargo test --release --lib 2>&1 | tail -4) || status=1
  done
else
  echo "FAIL: cargo not found"
  status=1
fi
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_rust_render.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 32/68  Blender Pro Modeling (Vertex/Edge Extrude, F, Dissolve, Bridge, Knife, Bevel, Slide, Loops) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_blender_pro_tools.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 33/68  Workspace Corner-Drag Split & Join Areas =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_workspace_areas.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 34/68  Blender-Standard UV Pipeline (Seams, LSCM, Smart Project, Projections, Pack, Stretch) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_uv_unwrap.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_uv_chart_integrity.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_delivery_surface.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 35/68  Hard-Surface & Non-Destructive Modifier Stack (Boolean, BoolTool, Decimate, Screw, Weighted Normal) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_hard_surface_modifiers.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 36/68  Sculpt Mode 2.0 (Rust WASM 10 Brushes, BVH Sphere Query, Seam Welding, Mask, Voxel Remesh) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_sculpt_2.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 37/68  Mouse & Navigation Interaction Regression (LMB/MMB/RMB, ViewHelper, Gizmo, Sculpt Sync) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_mouse_interaction.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 38/68  Image Objects (Add Reference/Background/Mesh Plane, Inspector Props, RapidAPI) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_image_add.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 39/68  Pure-Rust WASM Mocap Kernel (Despike, 1-Euro, Foot-Lock IK, Retarget & Re-Apply) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_mocap_kernel.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 39a/68  VRM 0.x/1.0 Adapter (Normalized Rig, Expressions, SpringBone, GLB/BVH Bake) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_vrm_adapter.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 39b/68  Unified GLTFLoader Factory (Single Instance, Draco, VRM, Meshopt) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_gltf_loader_factory.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 39b/68  Track 1 Math & Algorithm Regressions (AUD-ALG-07, 08, 09, 16, 17, 18) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_track1_math_regressions.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 39c/68  Mocap FPS Timestamps Regression (processJointsWasm fps without options.times) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_mocap_fps_times_regression.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 39d/68  Track 1 Challenger-2 Regressions (Timeline NLA Quaternion & Simulation Bake Branch-Cut) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_track1_challenger2_regressions.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 40/68  Rig System (Edit Bones, Weight Paint Brush & Tools, Capsule Auto-Skin, IK, Pose) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_rig_system.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 41/68  Mocap Audio Muxing, Multi-Person Subject Lock & ASCII FBX 7.4 =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_mocap_audio_fbx.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 42/68  Join multi-material + merge groups + atomic undo/redo =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_join_merge.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 43/68  Character pipeline (auto-skin, pose keys, bake, glTF skin/anim; D1/D2/D4 verified) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_character_pipeline.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 44/68  Wave 0 Storage (OPFS/IDB BlobStore, Schema v5 Migration, DataBlocks, Rolling Autosave, .wbs ZIP) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave0_storage.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 45/68  Wave 1B/1C Interchange (Full FBX 7.4 Mesh+Skin+BlendShape, USDZ 64B-aligned, 3MF, Game Pack LOD/UCX/UV2) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave1_interchange.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 46/68  Wave 2 Surface (Vertex/Texture Paint, Rust BVH Bake, Shader Nodes GLSL/WASM, Asset Browser) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave2_surface.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 47/68  Wave 3 Modeling (Curves/Text3D, 10 Pro Modifiers, Subdiv Levels, Collections/Orientations, Dyntopo/Multires) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave3_modeling.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 48/68  Wave 4A Graph Editor (Bezier F-Curve solver, handles, extrapolation, UI, Undo, JSON) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave4a_graph_editor.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 49/68  Wave 4B Actions, NLA Mixer & Sandboxed Drivers =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave4b_nla_drivers.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 50/68  Wave 4C Automatic Weights (Bone Heat), Vertex Groups, Armature Pro & Render Subdiv =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave4c_rig_vertex.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 51/68  Asset Library (CC0/CC-BY catalog integrity, Fab link-only, local scan, credits) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_asset_library.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 53/68  AI live scene digest (hierarchy, poly, materials, clips, selection) =="
if command -v node >/dev/null 2>&1; then
  node tests/test_scene_digest.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 54/68  Agent tool bridge (68-tool catalog, JSON tool protocol, confirm/timeout, runtime install) =="
if command -v node >/dev/null 2>&1; then
  node tests/test_agent_tool_bridge.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 55/68  Copilot guard (chặn fetch/storage/API/DOM/eval + sandbox scope, share-dialog lazy) =="
if command -v node >/dev/null 2>&1; then
  node tests/test_copilot_guard.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 56/68  Mode Resolver (Mesh/Group/Character/Bone/Armature mode switching) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_mode_resolver.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 58/68  WebGPU Cycles X GPU Suite (includes 3840x2160 ReSTIR and upscaling) =="
if [ "${STUDIO_NO_4K:-0}" = "1" ] && [ "$FAST_MODE" = "1" ] && [ -z "${CI:-}" ]; then
  echo "SKIP: local STUDIO_NO_4K=1, excluding Cycles X hardware suite"
  SKIPPED_GROUPS+=("58/68 WebGPU Cycles X (local no-4K)")
elif command -v node >/dev/null 2>&1; then
  run_trackable "58/68 WebGPU Cycles X" node tests/test_webgpu_cycles_x.mjs
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 59/68  Concurrency, Cancellation & Face/Hand Solvers (latest-wins, AbortSignal, ARKit/21-pt) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_concurrency_cancellation.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 60/68  Rust WASM QEM Auto-LOD, Fast Orbit Governor & 50k Surface Scatter =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_rust_lod_scatter.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 61/68  Rust WASM Multi-Format DCC/CAD/Studio Importers & Smart ZIP PBR Bundle =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_rust_dcc_importers.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 62/68  Wave 1 Regression Suite (Security/XSS, Rig/Exporter Integrity, Memory/History, BVH) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave1_bleeding_fixes.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 63/68  Wave 2 Regression Suite (Look-Dev/HDRI, UV LSCM/Pins, Sculpt/WASM, Physics, Multi-Select, Outliner/UI) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave2_fixes.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 64/68  Wave 3 Regression Suite (Mocap/IK/Face/BVH, Render/Video, Embed/Assets, STEM/Copilot/MCP) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave3_fixes.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 65/68  Copilot Worker (scene mirror, serialization, asset adoption, capability isolation) =="
if command -v node >/dev/null 2>&1; then
  node --import ./tests/three-resolve-hooks.mjs tests/test_copilot_worker.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 66/68  Agent exec isolation (DOM, storage, worker, navigation denial) =="
if command -v node >/dev/null 2>&1; then
  node tests/test_agent_exec_isolation.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

echo
echo "== 66a/68  Cloudflare Worker, Parametric CAD, GLB Optimizer, Budget, Skills & Hardening =="
if command -v node >/dev/null 2>&1; then
  node tests/test_cloudflare_worker.mjs || status=1
  node tests/test_pre_ga_mutations.mjs || status=1
  node tests/test_parametric_cad.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_glb_optimizer.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_phase2_cad_budget.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_hunger_skills.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track46_skills_sync.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track46_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/track4/red_probes.mjs --mode=verify --probe=RED-09a || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/track4/red_probes.mjs --mode=verify --probe=RED-09b || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/track4/red_probes.mjs --mode=verify --probe=RED-09c || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/track4/red_probes.mjs --mode=verify --phase=4.6 || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_procedural_contract.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_agent_shortcuts.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_p1_hardening.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_beta_motion_telemetry.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_skeleton_templates_and_rig_pro.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_shader_round3_regressions.mjs || status=1
  npm run check:ui || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track55_addons_sdk.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track52_edit_entry.mjs || status=1
  node --test tests/test_bench_compare.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs --test tests/test_track50_adapter.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track50_orbit.mjs || status=1
  node --test tests/test_svgf_decoupled.mjs || status=1
  node tests/test_wave_a_ux_seo.mjs || status=1
  node tests/test_command_registry.mjs || status=1
  node scripts/check_version_sync.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave_b_history_sync.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave_c_growth.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_wave_d_mcp_community.mjs || status=1
  PYTHON="$PY" node --import ./tests/three-resolve-hooks.mjs tests/test_agent_sculpt_inspect.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_manifold_boolean.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_opensubdiv_wasm.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_xatlas_uv.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_meshopt_gltf_transform.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_occt_worker_isolation.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_assimp_worker.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track2_topology_regressions.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track2_data_integrity.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_cad_roundtrip.mjs || status=1
  node tests/test_track3_p0_gpu.mjs --offline || status=1
  node tests/test_track3_pbr.mjs --offline || status=1
  node tests/test_track3_abi_color.mjs --offline || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_scene_pack_parity.mjs || status=1
  node tests/test_track3_webgpu_tsl.mjs --offline || status=1
  node tests/test_track3_video_4k.mjs --offline || status=1
  node tests/test_track3_lifetime_scale.mjs --offline || status=1
  node tests/test_track3_embed_e2e.mjs --offline || status=1
  node tests/test_track3_visual_qa.mjs --offline || status=1
  node tests/test_track39_regressions.mjs --offline || status=1
  node tests/test_track392_closeout.mjs --offline || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track4_characterization.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track4_runner_selftest.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track41_catalog.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track41_tx_safety.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track41_do_integration.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track419_safety.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track419_policy_legacy.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track419_mcp_parity.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/track4/red_probes.mjs --mode=verify --phase=4.1 || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track42_camera_anim.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track42_uv_pbr.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track42_export.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track42_dsl_rapid.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track429_abc.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track429_c1.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track429_c2.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track429_dg.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track429_dg_material.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track429_h.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/track4/red_probes.mjs --mode=verify --phase=4.2 || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track430_sse_characterization.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track430_chat_isolation.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track430_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track431a1_turn_integrity.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track431a1_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track431a2_provider_config.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track431a2_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track431b_sse_integrity.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track431b_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track431c_anthropic_bridged_sse.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track431c_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track431d_turn_epoch.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track431d_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track432_execution_policy.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track432_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track433_agent_vertical_slice.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track433_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_agent_execution_integrity.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_agent_execution_integrity_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track434_consolidation_voice.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track434_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track44_sculpt_inspect_parity.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track44_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45a_modeling_cad_uv.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45a_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45b_shader_paint_bake.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45b_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45c1_timeline_physics.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45c1_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45c2_rig_vrm.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45c2_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45d1_diag_lod_col.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45d1_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45d2_video_lookdev.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45d2_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45d3_cloud_export.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45d3_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track461_bridge_contracts.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track461_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track47_integrity.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track47_scene_intelligence.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track47_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track48a_audio_and_edge.mjs || status=1
  node scripts/eval_live_voice_48a.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track48a_races.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track48a_session_and_tools.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track48a_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track48b_voice_actions.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track48b_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track49a_multimodal_intake.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track49a_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track49b_annotation_and_voice_share.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track49b_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410a_observation_scorecard.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410a_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410b_self_correction.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410b_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410c_ux_revert_voice.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410c_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track412a_hybrid_router.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track412a_mutation_gate.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track413.mjs || status=1
  node tests/test_track0_release_integrity.mjs || status=1
  node tests/test_release_boundaries.mjs || status=1
else
  echo "FAIL: node not found"
  status=1
fi

if [ "$FAST_MODE" != "1" ]; then
  echo
  echo "== 67/68  All 14 Headless Browser, WebGL & Chaos UI Suites (0 failed, 0 COEP blocked, 0 uncaught) =="
  node tests/run_browser_suites.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_agent_execution_integrity_browser.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45d2_video_browser.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track45d3_cloud_export_browser.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track46_skills_browser.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track47_scene_intel_browser.mjs || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track48a_voice_browser.mjs --dev || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track48b_voice_actions_browser.mjs --dev || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track49a_multimodal_browser.mjs --dev || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track49b_multimodal_browser.mjs --dev || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410a_browser.mjs --dev || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410b_browser.mjs --dev || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410c_browser.mjs --dev || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track412a_browser.mjs --dev || status=1
  node tests/test_track54_panels.mjs || status=1
  node tests/test_track54_redesign_stats_mobile.mjs dev || status=1
  node tests/test_track55_mutations.mjs || status=1
  node tests/test_track55_addons_browser.mjs dev || status=1

  echo
  echo "== 68/68  Production Vite Bundle dist/ End-to-End Gate (build + Workers + WASM + Rapier + Embed) =="
  node tests/test_dist_production.mjs --build || status=1
  node tests/test_track50_ui_safety_browser.mjs --software --mutations || status=1
  node tests/test_track52_shell.mjs dist || status=1
  node tests/test_track52_frontend.mjs dist || status=1
  node tests/test_track53_workspace_dockview.mjs dist || status=1
  node tests/test_track53_inspector_agent.mjs dist || status=1
  node tests/test_studio_workflows.mjs dist || status=1
  node tests/test_asset_integrity_browser.mjs dist || status=1
  node tests/test_track53_shortcuts_outliner.mjs dist || status=1
  node tests/test_track53_editors_lifecycle.mjs dist || status=1
  node tests/test_track53_mutations.mjs || status=1
  node tests/test_track54_redesign_stats_mobile.mjs dist || status=1
  node tests/test_track55_addons_browser.mjs dist || status=1

  # Local profiling and visual comparisons require an explicit host and baseline.
  if [ "${STUDIO_TRACK5_VISUAL:-0}" = "1" ]; then
    node tests/test_track50_frames.mjs "${TRACK5_REFERENCE:?set TRACK5_REFERENCE to the reference dist}" || status=1
    node tests/test_track50_lighting.mjs || status=1
    node tests/test_track50_output.mjs || status=1
    node tests/test_track50_quality.mjs dist || status=1
    node tests/test_track50_shadow.mjs "$TRACK5_REFERENCE" || status=1
    node tests/test_track51_preview.mjs --screens-only || status=1
    node tests/test_track52_startup_paths.mjs dist || status=1
  else
    SKIPPED_GROUPS+=("Tier 3 Track 5 local visual comparisons (STUDIO_TRACK5_VISUAL=0)")
  fi
  node --import ./tests/three-resolve-hooks.mjs tests/test_track48a_voice_browser.mjs --dist || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track48b_voice_actions_browser.mjs --dist || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track49a_multimodal_browser.mjs --dist || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track49b_multimodal_browser.mjs --dist || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410a_browser.mjs --dist || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410b_browser.mjs --dist || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track410c_browser.mjs --dist || status=1
  node --import ./tests/three-resolve-hooks.mjs tests/test_track412a_browser.mjs --dist || status=1

  echo
  echo "== 68c/68  Track 4.3.1A2 Post-Build dist/, Bundled Worker & Live Chromium UI/BYOK Smoke =="
  node tests/test_track431a2_dist_worker_smoke.mjs || status=1

  echo
  echo "== 68b/68  Track 4.1 Real Parity E2E (Python MCP stdio + Miniflare DO + Chrome) =="
  node --import ./tests/three-resolve-hooks.mjs tests/test_track41_parity_e2e.mjs || status=1

  echo
  echo "== 68d/68  Track 4.6.1 External MCP Exit Gate (43/43 x 2 transports on real Chromium + Miniflare DO) =="
  node --import ./tests/three-resolve-hooks.mjs tests/test_track461_mcp_exit_gate.mjs || status=1
else
  echo
  echo "SKIP 67..68: --fast / STUDIO_FAST=1 enabled (Tier 2 browser & dist deferred)"
  SKIPPED_GROUPS+=("67/68 Browser suites (--fast)" "68/68 Production dist (--fast)")
fi

if [ "${STUDIO_TRACK3_GPU:-0}" = "1" ]; then
  echo
  echo "== Tier 3  Hardware WebGPU, Video 4K FFmpeg & Deep Visual QA Runtime Suites =="
  npm run test:track3:gpu || status=1
else
  echo
  echo "SKIP Tier 3 Hardware GPU runtime suites (run 'npm run test:track3:gpu' on a WebGPU GPU host; offline contracts ran above)"
  SKIPPED_GROUPS+=("Tier 3 Track 3 Hardware GPU runtime (STUDIO_TRACK3_GPU=0)")
fi

echo
echo "=== RUNNER SUMMARY (MODE: FAST_MODE=$FAST_MODE | REQUIRE_NO_SKIPS=$REQUIRE_NO_SKIPS | STUDIO_TRACK3_GPU=${STUDIO_TRACK3_GPU:-0}) ==="
if [ "${#SKIPPED_GROUPS[@]}" -gt 0 ]; then
  echo "SKIPPED GROUPS (${#SKIPPED_GROUPS[@]}): ${SKIPPED_GROUPS[*]}"
  if [ "$REQUIRE_NO_SKIPS" = "1" ]; then
    for grp in "${SKIPPED_GROUPS[@]}"; do
      case "$grp" in
        67/*|68/*)
          if [ "$FAST_MODE" != "1" ]; then
            echo "FAIL: browser/dist skip disallowed when FAST_MODE=0 ($grp)"; status=1
          fi
          ;;
        "Tier 3 Track 5"*)
          if [ "${STUDIO_TRACK5_VISUAL:-0}" = "1" ]; then
            echo "FAIL: Track 5 visual checks skipped despite explicit opt-in"; status=1
          fi
          ;;
        "Tier 3"*)
          if [ "${STUDIO_TRACK3_GPU:-0}" = "1" ]; then
            echo "FAIL: Tier 3 GPU skip disallowed when STUDIO_TRACK3_GPU=1 ($grp)"; status=1
          fi
          ;;
        *) echo "FAIL: environment skip disallowed under REQUIRE_NO_SKIPS=1 ($grp)"; status=1 ;;
      esac
    done
  fi
else
  echo "SKIPPED GROUPS: none"
fi

if [ "$status" -eq 0 ]; then
  echo "ALL AUTOMATED SUITES PASSED"
else
  echo "SOME SUITES FAILED (exit $status)"
fi
exit "$status"
