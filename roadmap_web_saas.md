# Lộ trình 6 Track Dọc (End-to-End Vertical Slices) — Web Blender Studio (`v0.9.0-beta.2`)

> Chi tiết kiến trúc đích (Phương án B — Thương mại đóng mã, 0% GPL/AGPL, `OpenCASCADE.js` cô lập Worker `LGPL-2.1`) & bản đồ `KEEP / REPLACE / REMOVE` xem [`docs/ARCHITECTURE_FLOW.md`](docs/ARCHITECTURE_FLOW.md).
> Sổ lỗi kiểm chứng & bộ đếm tiến độ xem [`AUDIT.md`](AUDIT.md).
> Nguyên tắc điều hành: **1-Track-Only · Xóa trước thêm sau · Tốn token cho nghĩ & test, code càng ngắn gọn đơn giản càng tốt · Tạm đóng băng bật thanh toán SePay/LemonSqueezy trong 4–8 tuần đầu.**

---

## Track 0 — Dọn Nền, Kiểm soát Mã nguồn & Bảo mật P0 (`Docker PASS / 0 P0 còn lại` — chỉ còn `AUD-SEC-13` chờ push CI)
- [x] **Harness² + Obsidian Memory & Thu gọn Customizations (`11/12/2026`):** Cắt `AGENTS.md` <50 dòng, gỡ `hung-nghia-gothic-archviz` (`AUD-AGT-12`), thêm Meta-Skill `hunger-harness-governor`, hook `SessionStart` (`.agents/hooks.json`), và đồng bộ Obsidian Vault (`03_Harness2_Lessons.md`).
- [x] **Vá P0 Bảo mật, Build, Bản quyền & Docker Production Thật (`13/12/2026` — Đã đóng `AUD-SEC-01..07`, `12`, `15`):** Sửa `Dockerfile` (`blend_converter.py` + `scripts/blend_to_glb.py`, gỡ `cloud_config.example.json`), `server.py` (`CUSTOM_MIME_TYPES` + `LICENSE`/`NOTICE` MIME), khôi phục job `Rust WASM Kernels` (`wasm32`) trong `ci.yml`, khóa fail-fast `CLOUDFLARE_API_TOKEN` + `/healthz` version check trong `deploy-staging.yml`/`release.yml`, bổ sung `vendor/*/` `LICENSE`/`NOTICE` + `THIRD_PARTY_LICENSES.md`; build & chạy container thật qua OrbStack/Docker (`hunger-studio:track0-verify` `205 MB` content, `scripts/verify_docker_runtime.mjs` **17/17 PASS**, Live `/browser` QA trên `/`, `/motion.html`, `/embed.html` PASS). Chỉ còn giữ mở `[ ]` `AUD-SEC-13` chờ push/PR để GitHub Actions CI chạy xanh thật.
- [x] **Xóa code ngoài phạm vi & rác (`REMOVE` — `13/12/2026`):** Đã xóa hoàn toàn **STEM Education**, Python **`cloud/`**, **`hunyuan3d_engine.py`**, **`mocap_engine.py`**, **`hunyuan3d-ui.js`**, **`cloud_config.example.json`** & tham chiếu dư trong `PRIVACY.md` / `cloud-panel.js` / `test_agent_server.py`; đồng bộ `studio-catalog.json` (`Mannequin_CC0.glb` `2.04 MB`) và ~504 MB non-CC0 assets (`AUD-SEC-06`, `08`, `11`, `AUD-HYG-03` PASS).
- [x] **Cầu nối Command Registry & Runner Integrity (`13/12/2026`):** Đã dựng [`js/core/command-registry.js`](js/core/command-registry.js), kiểm soát toàn diện `tests/run_all.sh` (bắt missing node/cargo, `REQUIRE_NO_SKIPS=1`, HTML suites, Python, Rust 4 crates, `test_track0_release_integrity.mjs`) với `npm run test:fast`, `npm run test:browser` (14/14, 206 checks), `npm run test:dist` (11/11), `npm run build:cdn` (`59.7 MB`), và `git diff --check` PASS.
- **Cổng ra Track 0:** Đã hoàn tất 100% ở local (0 P0 Track 0 còn mở, `verify_docker_runtime.mjs` PASS); chỉ còn xác nhận GitHub Actions CI 4 job xanh trên commit thật sau khi người dùng cho phép push (đóng `AUD-SEC-13`).

## Track 1 — Mũi nhọn SaaS #1: Video-to-Mocap → Rig/VRM → Timeline → Export (Hoàn tất 100% — `11/12/2026`)
- [x] **1 đường `mocap_kernel.wasm` duy nhất (`11/12/2026`):** Đã xóa `js/animation/mocap-filters.js` và nhánh JS fallback `forceJS` trong `mocap-retargeter.js` / `browser-mocap.js`, hợp nhất 1 đường MediaPipe WASM GPU + Rust `mocap_kernel.wasm` (`cargo test` 20/20 & `wasm32` build PASS).
- [x] **Tích hợp `@pixiv/three-vrm@3.6.1` (MIT — `11/12/2026`):** Tạo [js/animation/vrm-adapter.js](js/animation/vrm-adapter.js) (331L, 0 DOM deps) hỗ trợ VRM 0.x/1.0, `rotateVRM0`, normalized humanoid bones, ARKit expressions, SpringBone runtime, `MToonMaterial` export swap, và `bakeVRMNormalizedToRawTrack` (`Registry(28c/110t/10p/9e)`).
- [x] **Đóng trọn nhóm `AUD-ALG-07, 08, 09, 16, 17, 18` (`11/12/2026`):** Vá dứt điểm `AUD-ALG-07` (swing-twist `100% ± 0.5°`), `AUD-ALG-08` (low-pass `1 - exp(-2π*fc*dt)`, `_lastFps`, median 15f `heightScale`), `AUD-ALG-09` (`convexHull` không dịch 2×), `AUD-ALG-16` (`fullbody_ik`, `math.rs` NaN, `kinematic_opt` `has_scale`), `AUD-ALG-17` (NLA SLERP, spatial hash `mirrorWeightsX`, twist-aware IK, `MeshBVH({indirect:true})`, Driver `^`, F-Curve), `AUD-ALG-18` (kinematic `bake()`, unwrap Euler, accumulator, revolute `[-π, π]`).
- [x] **Cổng ra Track 1 (`11/12/2026` — PASS 100%):** `npm run test:fast` (69/69), `npm run test:browser` (14/14, 205 checks), `npm run build` (`0` `.map`) & `test_dist_production.mjs` (9/9), và chạy thật `shuffle_dance.mp4` → `Mannequin_CC0.glb` & `vrm1_synthetic.vrm` → xuất GLB/BVH/MP4 (H.264) kiểm chứng sạch trên **Blender 4.5.16 LTS & Godot 4.7.2 headless**.

## Track 2 — Modeling, Engineering CAD, Sculpt & UV (Kiểm chứng lại ngày `13/12/2026`)
- [x] **Tích hợp bộ OSS WASM + Worker cô lập (`13/12/2026`):** **`Manifold-3D`** (CSG), Pixar **`OpenSubdiv`** (Subdiv), **`xatlas`** (UV Unwrap/Pack + UV thật cho `Mannequin_CC0.glb`, gỡ planar fallback UV), **`meshoptimizer` + `@gltf-transform`** (Simplify/LOD/GLB + nén sparse Project JSON), **`AssimpJS`** (lazy DCC import), và **`OpenCASCADE.js` (`LGPL-2.1`)** cô lập tuyệt đối trong standalone lazy Worker [`js/workers/cad-occt-worker.js`](js/workers/cad-occt-worker.js) (`OCCT_IN_ASSETS=0`, đăng ký qua `CommandRegistry`).
- [x] **Tinh gọn `mesh_kernel.wasm` & đóng 12 mục `AUD-ALG-01..06, 10..15` (`13/12/2026`):** Gỡ `SymQuadric`/`mesh_kernel_qem_simplify`, sửa 64-bit 27-neighbor weld & Taubin `-0.34`, sửa `solidifyMesh`/`displaceMesh`/`bakeModifiers`/`bevel`/`buildSurfaceShellGeometry`, vá 5 phép `edit-mode`, `dyntopo` 3D geometric link-condition, và `sculpt-mode` `x=0` symmetry.
- [x] **Kiểm chứng lại Track 2** ngày `13/12/2026` — `npm run test:browser` (206 kiểm tra) và `npm run test:dist` (11/11) PASS. Xem `AUD-ALG-19..23` trong [AUDIT.md](AUDIT.md). Với mesh có rig hoặc morph, các chế độ chưa hỗ trợ như Simple, crease và Planar bị từ chối để tránh mất dữ liệu.

## Track 3 — PBR, Look-Dev, Render WebGPU/CPU, Video 4K & Embed 1-Click
- Nâng cấp **Three.js (`WebGPURenderer` + `TSL`)** thay Shader Compiler/VM tự viết; hợp nhất 1 tonemapper + 1 scene packer.
- Vá toàn bộ `AUD-RND-01`..`14` (`wfShadowMain` data race, SVGF `t-1`/`t-2`, `gbuf <= 128 MiB`, Bake/Emissive 200%, BSDF, SHaRC, `video_kernel` BT.601/gamma).
- Tách riêng Supabase DB và R2 cho Staging và Production (`AUD-SEC-09`). Rà soát độ phủ CI, giấy phép và quy trình deploy (`AUD-SEC-13`).
- **Cổng ra Track 3:** Render WebGPU/CPU 0 NaN/race ở 1440p/4K, xuất video 4K chuẩn màu, Embed 1-click sạch lỗi, CI xanh 100%.

## Track 4 — External MCP Server, Agent Skills & Thu gọn AI trong App
- Xóa bộ Copilot agentic cồng kềnh trong app (`copilot-exec-worker`, `copilot-runtime`, `copilot-guard`, prompt-JSON `agent-tool-bridge`, `copilot-skills.js`, `agent-sculpt.js` trùng lặp), giữ trợ lý chat SSE đơn giản (`AUD-AGT-08, 11`).
- Vá sạch `studio_mcp.py` (`AUD-AGT-01`..`07`, `09, 10, 13`) nối vào 1 Command Registry duy nhất + bổ sung đủ 12 mảng `.agents/skills/` chuẩn Progressive Disclosure (`AUD-AGT-14`).
- **Cổng ra Track 4:** External Agent (Antigravity/Claude/Cursor) gọi 100% MCP tools không lỗi trên cảnh thật.

## Track 5 — Pro UI chuẩn Blender/Maya, Cá nhân hóa, Add-ons SDK & Mở Billing GA
- Di trú dần UI shell sang **React + TypeScript + Zustand + Radix UI + Dockview** (xóa sạch `AUD-UI-01`..`14`, inline CSS, Vanilla monoliths `AUD-HYG-07`).
- Mở **Add-ons SDK** cắm trực tiếp vào Command Registry đã dựng từ Track 0 để cộng đồng/bạn mở rộng tính năng không phình lõi.
- Bật OAuth Google/GitHub, Reset Password, SePay/LemonSqueezy live (`freeMode: false`, vá `AUD-SEC-10`) & smoke check production GA.
