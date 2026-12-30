# Kiến trúc Đích, Ranh giới Pháp lý & Bản đồ Chuyển đổi — Web Blender Studio

> **Ngày cập nhật:** `13/12/2026` (`v0.9.0-beta.2` — Cập nhật sau Track 3 Production Engineering)
> - Sổ theo dõi lỗi, chiến lược `FIX/REPLACE/REMOVE` & bằng chứng kiểm chứng xem [`AUDIT.md`](../AUDIT.md).
> - Lộ trình triển khai Strangler-Fig xem [`roadmap_web_saas.md`](../roadmap_web_saas.md).
> - Hợp đồng kỹ thuật WebGPU/Rust Render xem [`docs/RUST_RENDER_HANDOFF.md`](RUST_RENDER_HANDOFF.md).

---

## 1. Kiến trúc Đích Toàn cảnh (Target Architecture — Phương án B)

Mục tiêu: **Web 3D DCC thương mại (`All Rights Reserved`)** — kết hợp sức mạnh Mesh DCC kiểu Blender + Engineering CAD công nghiệp, **tính toán 3D mặc định trên trình duyệt** (WASM + WebGPU + WebCodecs, GPU server = \$0), giao diện React/TS tách khỏi render loop, và **1 Backend SaaS duy nhất** trên Cloudflare Edge.

```mermaid
flowchart TD
    subgraph UI["TANG GIAO DIEN: React + TypeScript + Zustand + Radix UI + Dockview"]
        Shell["Studio Shell, Viewport, Outliner, Inspector, Timeline, Graph, UV, Material, Mocap UI"]
        LiteAI["In-App AI Assistant gon nhe (Chat + SSE Streaming)"]
    end

    subgraph CMD["1 COMMAND / TOOL REGISTRY DUY NHAT"]
        Reg["Typed Command Bus + UnifiedHistoryBus + AgentAPI"]
    end

    subgraph CORE["LOI 3D TRINH DUYET (100% WASM + WebGPU, 0$ GPU Server)"]
        Three["Three.js moi (WebGPURenderer + TSL Shader Graph)"]
        PT["WebGPU Wavefront PT (SVGF/SHaRC da va) + Rust render_kernel.wasm (Bake/CPU)"]
        MeshOSS["OSS Mesh WASM (MIT/Apache/BSD): Manifold-3D, OpenSubdiv, xatlas, meshoptimizer, gltf-transform, AssimpJS"]
        MeshCustom["Rust mesh_kernel.wasm gon (Half-Edge Edit Mode + Sculpt)"]
        CadWorker["Worker Doc lap (LGPL-2.1): OpenCASCADE.js (BREP/NURBS/STEP/IGES, lazy-load)"]
        AnimPhys["@pixiv/three-vrm + MediaPipe + 1 mocap_kernel.wasm + Rapier WASM"]
        Vid["WebCodecs + video_kernel.wasm (MP4/WebM BT.709)"]
    end

    subgraph AGENT["HE SINH THAI AGENT NGOAI (CHU LUC TU DONG HOA)"]
        MCP["1 MCP Server chuan (studio_mcp / Edge MCP)"]
        Skills[".agents/skills/ phu du 100% mang DCC (Mesh, CAD, Sculpt, UV, TSL/PBR, Rig/Mocap, Physics, Render, QA/Export)"]
    end

    subgraph SAAS["1 BACKEND SAAS DUY NHAT: Cloudflare Edge"]
        Edge["Cloudflare Worker + Durable Objects (Auth, Cloud Save, Share/Embed, Billing, R2, Telemetry fail-closed, Sentry Prod)"]
        Infra["Supabase (tach rieng Staging & Prod) + R2 CDN (100% CC0/CC-BY)"]
    end

    Shell --> Reg
    LiteAI --> Edge
    MCP --> Reg
    Skills -.-> MCP
    Reg --> Three & PT & MeshOSS & MeshCustom & AnimPhys & Vid
    Reg -->|"postMessage JSON/ArrayBuffer"| CadWorker
    Shell -->|"js/cloud"| Edge --> Infra
```

---

## 2. Ranh giới Pháp lý & Cô lập LGPL-2.1 (0% GPL / AGPL)

Để **giữ kín 100% mã nguồn thương mại** trong khi vẫn khai thác được sức mạnh CAD công nghiệp của `OpenCASCADE.js`, kiến trúc bắt buộc tuân thủ ranh giới sau:

```mermaid
flowchart LR
    Prop["Ma nguon dong doc quyen + Thu vien MIT / Apache-2.0 / BSD (React, Three.js, Manifold, OpenSubdiv, xatlas, meshoptimizer, AssimpJS, VRM, Rapier, Rust crates)"]
    Bridge["Giao tiep Worker thuan tuy (postMessage: STEP/IGES bytes, JSON params -> Triangulated Mesh ArrayBuffers)"]
    LGPL["Web Worker Doc Lap (lazy-load): OpenCASCADE.js (.wasm nguyen ban, LGPL-2.1 + OCCT Exception, KHONG link tinh voi ma dong)"]
    Notice["THIRD_PARTY_LICENSES.md + nguon/link dung phien ban OCCT da dung"]

    Prop <-->|"Khong static linking, khong GPL/AGPL"| Bridge <--> LGPL
    LGPL -.-> Notice
```

- **Tuyệt đối cấm:** Nhúng bất kỳ thư viện `GPL` / `AGPL` nào (như Blender runtime, CGAL) vào repo/bundle, hoặc biên dịch trộn mã nguồn đóng vào chung file `opencascade.wasm`.

---

## 3. Bản đồ Chuyển đổi Strangler-Fig (`KEEP` / `REPLACE` / `REMOVE`)

**Cập nhật 30/12/2026.** [Hợp đồng trao đổi mô hình](MODEL_FIDELITY.md) ghi đường xử lý đang dùng theo định dạng, phạm vi thay thế và giới hạn đã đo. Với mã còn phục vụ định dạng khác, quyết định thay thế áp dụng theo chức năng. Không loại bỏ một bộ đọc đang dùng trước khi có bằng chứng thay thế tương đương. Vẫn giữ chốt kiểm tra phát hành và điều kiện giấy phép của cả hai Worker OCCT.

Phân loại lịch sử dựa trên **238.754 dòng non-test** (`379/984` JS exports chưa được gọi, `34` file `>1.500` dòng):

| Chiến lược | Thành phần hiện tại (`file` / `module`) | Đích thay thế / hành động |
| --- | --- | --- |
| **KEEP & HARDEN (`FIX`)** | WebGPU Wavefront + SHaRC + SVGF + `render_kernel.wasm` + `video_kernel.wasm` | Giữ làm lõi Render/Bake/Video; hợp nhất 1 tonemapper & 1 scene packer; vá data race `wfShadowMain`, SVGF `t-1`/`t-2`, `gbuf <= 128 MiB`, BSDF, Bake 200%, BT.601 |
| **KEEP & HARDEN (`FIX`)** | `crates/mesh_kernel` (phần Half-Edge Edit + Sculpt), `crates/mocap_kernel`, Rapier `simulation-manager.js`, `UnifiedHistoryBus` | Tinh gọn `mesh_kernel` chỉ giữ Edit/Sculpt; vá 21-bit weld, `hand-solver` twist 155%, `mocap-retargeter` FPS, Rapier `convexHull` 2× & bake |
| **KEEP & HARDEN (`FIX`)** | `cloudflare/` + `js/agent/agent-api.js` + `studio_mcp.py` | Làm 1 SaaS Backend + 1 MCP Server + 1 Command Registry duy nhất; vá P0 auth `/api/ai/chat`, CSRF, telemetry fail-closed, Sentry Prod, tách Staging/Prod DB, vá MCP tools |
| **REPLACE** | `three-bvh-csg`, `decimateMesh`, `catmull-clark.js`, `uv-unwrap.js`, `importers.rs`, custom CAD | Thay bằng **`Manifold-3D`**, **`meshoptimizer` + `@gltf-transform`**, **`OpenSubdiv`**, **`xatlas`**, **`AssimpJS`**, và **`OpenCASCADE.js` Worker** |
| **REPLACE** | Custom Shader Compiler/VM (`shader-graph.js`, `shader-compiler-three.js`, `webgpu-shader-vm.js`) | Nâng cấp **Three.js `WebGPURenderer` + `TSL`** làm lớp vật liệu/shader node chuẩn |
| **REPLACE** | Custom VRM/Bone maps & JS Mocap fallbacks | Tích hợp **`@pixiv/three-vrm`** và dùng duy nhất đường **`mocap_kernel.wasm`** |
| **REPLACE** | 27 file `js/ui/*.js` (38.292L) + `css/blender-theme.css` (6.939L) + 3.783L `<style>` nội tuyến | Chuyển dần sang **React + TypeScript + Zustand + Radix UI + Dockview** |
| **REMOVE** | STEM Education (`js/education/`, `stem-tutor-ui.js`, `teacher-dashboard.js` ~8.000L) | **Xóa hoàn toàn** khỏi codebase (không phù hợp đào tạo thực tế) |
| **REMOVE** | Backend Python trùng lặp (`cloud/` 3.311L, `hunyuan3d_engine.py`, `mocap_engine.py`, route Cloud/AI trùng trong `server.py`) | **Xóa sạch**; giữ `server.py` thu gọn (~500L) làm static dev server + MCP WebSocket bridge |
| **REMOVE** | `copilot-exec-worker.js`, `copilot-runtime.js`, `copilot-guard.js` sandbox chết, prompt-JSON `agent-tool-bridge.js`, `copilot-skills.js`, `agent-sculpt.js` trùng lặp | **Xóa sạch**; giữ 1 trợ lý chat AI nhẹ trong app + đẩy toàn bộ tự động hóa về External MCP Server |
| **REMOVE** | ~500 MB asset cá nhân/non-CC0 (`assets/characters/`, `assets/environments/`, `Michelle.glb`, `Soldier*.glb`) + `.agents/skills/hung-nghia-gothic-archviz/` | Chuyển fixture test sang `Mannequin_CC0.glb`/`Bot_CC0.glb` rồi **xóa sạch khỏi Git** |

---

## 4. Năm luồng dữ liệu và các điểm cần theo dõi

1. **Modeling / Sculpt / UV / CAD** — Decimate dùng meshoptimizer, Catmull-Clark dùng OpenSubdiv, xatlas giữ nhóm vật liệu theo thứ tự tam giác. Worker truyền cả skin và morph. STEP và BREP dùng `cad-occt-worker.js`. Khi nhập IGES, `iges-worker.js` chuyển sang BREP rồi được giải phóng. Xem `AUD-ALG-19..23` và các vấn đề phím tắt `AUD-UI-02,03`.
2. **Mocap, rig và vật lý** — Video → MediaPipe → mocap_kernel / mocap-filters → mocap-retargeter → hand-solver → Rapier. Mirror Weights và nhóm đỉnh đọc đúng trọng số chuẩn hóa. Xem `AUD-ALG-07..09,16..18,21`.
3. **Luồng Render 3-Engine & Video 4K (Đã hoàn tất Track 3 — `AUD-RND-01..14`):** `Scene` → `Three.js r187 WebGPURenderer + native TSL` & `scene-abi-adapter` *(giữ `InstancedMesh` đa vật liệu, covector skinning, `normalScale.xy`, linear decode)* → `WebGPU Wavefront PT` *(1D shadow reduce, SVGF $P_t$/`curMotionTex`, `gbufStats` <=128 MiB, SHaRC atomic CAS, ReSTIR opacity, CWBVH8 128 / TexAtlas 1024, `wgsl-tonemap.js` thống nhất)* / `Rust render_kernel.wasm` *(volume + BAKE_COMBINED MIS)* → `video_kernel.wasm` + WebCodecs *(4K BT.709 MP4/WebM)*.
4. **Luồng Embed & SaaS:** `embed.html` / `embed-viewer.js` cô lập (`three-core` + `allowedOrigin` + retry) và Cloudflare Worker (`cloudflare.config.ts` / `cloud-bff.js` fail-closed tách Staging/Production `AUD-SEC-09`, `test_cloudflare_worker.mjs` 19/19 PASS, chờ provisioning bucket/Supabase Staging thật).
5. **Luồng AI & MCP (Phạm vi Track 4 kế tiếp):** `Copilot UI` + `studio_mcp.py` (`AUD-AGT-01..14` còn mở cho Track 4; đã vá nạp Worker addons đường dẫn tương đối ở Track 3 để giữ 10/10 Copilot Worker tests xanh).

---

## 5. Bản đồ Kiểm thử & Khoảng trống CI

| Mảng | Test hiện có | Yêu cầu khép kín CI |
| --- | --- | --- |
| **Governance & Docs** | `scripts/check_version_sync.mjs`, `scripts/check_audit_sync.mjs` (`npm run check:docs`) | Bắt buộc pass trên mọi PR để chặn tài liệu lỗi thời / xung đột |
| **Security, Edge & Build** | `tests/test_security.py`, `tests/test_cloudflare_worker.mjs`, `tests/test_dist_production.mjs` | Xác nhận job `docker-smoke` và rà soát giấy phép |
| **Geometry, Mocap & Physics** | `tests/test_track2_data_integrity.mjs`, `tests/test_cad_roundtrip.mjs`, `tests/test_occt_worker_isolation.mjs`, `tests/test_mocap_filters.mjs`, `tests/test_simulation_manager.mjs` | CI dùng chung `npm run test:fast`. Kiểm tra phần bị bỏ qua theo môi trường và chạy `npm run test:dist` với Worker thật |
| **Render & Video** | `tests/test_webgpu_cycles_x.mjs`, `tests/test_svgf_decoupled.mjs`, `tests/test_rust_render.mjs`, `tests/test_video_export.mjs` | Đưa vào CI; bổ sung test multi-shadow `wfShadowMain`, moving-object SVGF, 1440p/4K `gbuf` <=128 MiB |
| **MCP & Agent Skills** | `tests/test_hunger_skills.mjs`, `tests/test_agent_sculpt_inspect.mjs` | Bổ sung contract test gọi thật 100% MCP tools sau khi gỡ `hung-nghia-gothic-archviz` & hợp nhất Registry |
