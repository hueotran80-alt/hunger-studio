# Third-Party Software & Asset Licenses

Web Blender Studio incorporates the following open-source libraries and permissively licensed 3D assets in its public distribution (`dist/`). All non-commercial (`CC-BY-NC*`), Mixamo, Ready Player Me, and unverified assets on local developer disks are excluded from `dist/` via `assets/asset-ship-policy.json` (`requireCommercialSafe: true`).

---

## 1. Vendored Software & WASM Dependencies

The lazy UI bundle uses React, React DOM, Zustand and Radix UI (MIT). See the generated dependency notices in `dist/DEPENDENCY_LICENSES.md` in the production distribution for package versions and license texts.

| Package / Component | Path | License | Notes / Attribution |
| --- | --- | --- | --- |
| Dockview Core (`dockview-core` 8.11.1) | `vendor/dockview-core/` | MIT | Outer workspace docking, tabs, floating panels & split layout manager (Copyright (c) 2021 mathuo, `vendor/dockview-core/LICENSE`) |
| Three.js (0.187.0 / r187) | `vendor/three/` | MIT | Copyright 2010–2026 Three.js Authors (`vendor/three/LICENSE`) |
| [usd-gltf](https://github.com/richardmonette/usd-gltf) 0.3.4 | `vendor/usd-gltf/` | MIT | Copyright (c) 2026 Richard Monette. Read-side bundle with local import and texture fixes (`scripts/sync_usd_reader.mjs`, `vendor/usd-gltf/LICENSE`) |
| Draco 3D Data Compression (Google LLC) | `vendor/three/addons/libs/draco/` | Apache-2.0 | Mesh/attribute decoding WASM bundled with Three.js addons |
| fflate | `vendor/three/addons/libs/fflate.module.js` | MIT | High-performance ZIP/DEFLATE compression/decompression (Arjun Barrett) |
| VRM for Three.js (`@pixiv/three-vrm` 3.6.1) | `vendor/three-vrm/` | MIT | Copyright (c) 2019–2026 pixiv Inc. (`vendor/three-vrm/LICENSE`) |
| three-mesh-bvh | `vendor/three-mesh-bvh/` | MIT | BVH raycast/mesh acceleration (Garrett Johnson, `vendor/three-mesh-bvh/LICENSE`) |
| three-bvh-csg | `vendor/three-bvh-csg/` | MIT | CSG boolean operations (`vendor/three-bvh-csg/LICENSE`) |
| Rapier Physics (`@dimforge/rapier3d-compat` 0.21.0) | `vendor/rapier/` | Apache-2.0 | See `vendor/rapier/LICENSE` |
| MediaPipe Tasks Vision (`@mediapipe/tasks-vision` 0.10.14) | `vendor/mediapipe/` | Apache-2.0 | Google MediaPipe pose/hand/face WASM & `.task` models (`vendor/mediapipe/LICENSE`) |
| MP4Box.js | `vendor/mp4box/` | BSD-3-Clause | Copyright 2012 Telecom ParisTech / Cyril Concolato (`vendor/mp4box/LICENSE`) |
| mp4-muxer | `vendor/mp4-muxer/` | MIT | Client-side MP4 container muxer |
| Manifold-3D (`manifold-3d` 4.0.0) | `vendor/manifold-3d/` | Apache-2.0 | Guaranteed-manifold 3D boolean/CSG WASM kernel (Emmett Lalish, `vendor/manifold-3d/LICENSE`) |
| Pixar OpenSubdiv WASM (`@nasedkinpv/opensubdiv-wasm` 0.3.0 / OpenSubdiv 3.8.0) | `vendor/opensubdiv/` | Tomorrow Open Source Technology License 1.0 (Modified Apache-2.0) | Catmull-Clark subdivision & face-varying UV WASM (Pixar Animation Studios / `nasedkinpv`; see `vendor/opensubdiv/LICENSE.txt` and Section 4(c) trademark attributions in `vendor/opensubdiv/NOTICE.txt`; not affiliated with or endorsed by Pixar Animation Studios or DreamWorks Animation) |
| xatlas WASM (`xatlas-wasm` 0.2.0) | `vendor/xatlas/` | MIT | UV unwrapping, charting & atlas packing WASM (`jpcy/xatlas`; `vendor/xatlas/LICENSE` & `vendor/xatlas/NOTICE`) |
| meshoptimizer (`meshoptimizer` 1.3.0) | `vendor/meshoptimizer/` | MIT | Mesh simplification, decoding & `EXT_meshopt_compression` encoder (Arseny Kapoulkine, `vendor/meshoptimizer/LICENSE.md`) |
| glTF-Transform (`@gltf-transform/{core,extensions,functions}` 4.5.1) | `vendor/gltf-transform/` | MIT | Client-side glTF 2.0 optimization & binary `WebIO` SDK (Don McCurdy, `vendor/gltf-transform/LICENSE.md`) |
| AssimpJS (`assimpjs` 0.0.10) + Open Asset Import Library (`Assimp`) | `vendor/assimpjs/` | MIT (wrapper) + BSD-3-Clause (Assimp C++ core) | Lazy-loaded multi-format 3D asset converter WASM (Viktor Kovacs / Assimp Contributors; `vendor/assimpjs/LICENSE.md`) |
| OpenCascade.js 2.0.0-beta.b5ff984 | `vendor/iges-worker/` | LGPL-2.1-only (wrapper), OCCT LGPL-2.1 + OCCT Exception 1.0 | IGES import only. Separate, replaceable single-use Worker (`js/workers/iges-worker.js`). [Wrapper source](https://github.com/donalffons/opencascade.js/tree/15445938357138fd30f07a126a9bd874054af7d8), [OCCT source](https://github.com/Open-Cascade-SAS/OCCT/tree/bb368e271e24f63078129283148ce83db6b9670a), [license](vendor/iges-worker/LICENSE), [exception](vendor/iges-worker/OCCT_LGPL_EXCEPTION.txt). Original npm dist JS and gzip-compressed WASM (uncompressed SHA-256 `4b6a74398987eb3ca6bedc7d1b29d6a5af74d0613a9f3bf013a52d7d5d1b5937`). |
| OCCT WASM (`occt-wasm` 5.27.0) + RapidJSON 1.1.0 | `vendor/occt-worker/` | (MIT OR Apache-2.0) + MIT (`RapidJSON`) AND LGPL-2.1-only WITH OCCT-exception-1.0 | **Strictly isolated** in lazy-loaded standalone Web Worker (`js/workers/cad-occt-worker.js`, `postMessage` only, zero static linking; `vendor/occt-worker/{LICENSE_LGPL_21.txt,OCCT_LGPL_EXCEPTION.txt,LICENSE-MIT,LICENSE-APACHE,LICENSE_RAPIDJSON.txt,SOURCE.txt}`) |
| Custom Rust WASM Kernels | `crates/*`, `vendor/wasm/*.wasm` | Proprietary (All Rights Reserved) | First-party Hunger 3D Studio kernels (`mesh_kernel`, `video_kernel`, `render_kernel`, `mocap_kernel`) |

> **License Boundary (Option B):** `0% GPL / AGPL` across the entire repository and build. Core third-party libraries are strictly permissive (`MIT` / `Apache-2.0` / `BSD-3-Clause` / Pixar Modified Apache-2.0). The `OCCT WASM` (`occt-wasm`, STEP/BREP) and `OpenCascade.js` (`opencascade.full`, IGES->BREP) binaries (`LGPL-2.1-only WITH OCCT-exception-1.0`) execute solely as unmodified WASM inside lazy-loaded standalone Web Workers (`js/workers/cad-occt-worker.js` and `js/workers/iges-worker.js`) communicating exclusively via `postMessage` with transferable buffers (zero static linking into the closed-source Studio bundle).

---

## 2. Public-Build 3D Assets (`dist/`)

### CC0 1.0 Universal (Public Domain Dedication)

| Asset | Author / Source | License |
| --- | --- | --- |
| `/models/Mannequin_CC0.glb` | Web Blender Studio (`scripts/build_cc0_characters_blender.py`) | CC0-1.0 |
| `/models/Bot_CC0.glb` | Web Blender Studio (`scripts/build_cc0_characters_blender.py`) | CC0-1.0 |
| `/models/Horse_CC0.glb` | Web Blender Studio (`scripts/build_cc0_horse_blender.py`) | CC0-1.0 |
| Online Poly Haven Materials & HDRIs | [Poly Haven](https://polyhaven.com/license) | CC0-1.0 |

### Creative Commons Attribution (CC-BY-3.0 / CC-BY-4.0)

Attribution is preserved inside the Asset Library metadata (`assets/library/studio-catalog.json`) and listed below:

| Asset | Author | License | Source URL |
| --- | --- | --- | --- |
| `/models/LeePerrySmith.glb` (+ `Map-COL.jpg`, `Map-SPEC.jpg`, `Infinite-Level_02_Tangent_SmoothUV.jpg`) | Lee Perry-Smith (Infinite-Realities) | CC-BY-3.0 | https://github.com/mrdoob/three.js/tree/dev/examples/models/gltf/LeePerrySmith |
| `/assets/characters/CesiumMan.glb` | Analytical Graphics, Inc. (Khronos glTF Sample Assets) | CC-BY-4.0 | https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/CesiumMan |
| `/assets/characters/nemetona.glb` | JOJObrush | CC-BY-4.0 | https://sketchfab.com/3d-models/nemetona-naturebeauty-c338180707ce4b7c9bb4d1c6d24843c0 |
| `/assets/environments/Southwark_Stained_Glass.glb` | Thomas Flynn | CC-BY-4.0 | https://sketchfab.com/3d-models/stained-glass-window-southwark-cathedral-9f24973fc9c344539a6105a1e7357fb4 |

---

## 3. Commercial-Safe Asset Policy

All non-commercial (`CC-BY-NC*`), Adobe Mixamo, Ready Player Me, and unverified personal assets have been removed from the repository (`11/12/2026`). Public builds (`npm run build`) enforce `assets/asset-ship-policy.json` (`requireCommercialSafe: true`) so only CC0-1.0 and attributed CC-BY-3.0/4.0 assets ship to `dist/`.
