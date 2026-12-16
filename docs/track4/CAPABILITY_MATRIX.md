# Track 4.0 — MCP Tool Inventory, Core Capability Matrix & Legacy Route Audit

> **Phiên bản baseline:** `v0.9.0-beta.2` @ commit `cd02ae6` (nhánh `feat/track4-external-mcp`)
> **Mục tiêu:** Kiểm kê thực nghiệm 100% từ mã nguồn hiện tại trước khi sửa bất kỳ dòng production code nào ở Track 4.1–4.7.

---

## 1. Kiểm kê 30 MCP Tools Hiện có (`studio_mcp.py` & `cloudflare/mcp-endpoint.js`)

Cả `studio_mcp.py` (910L) và `cloudflare/mcp-endpoint.js` (1.433L) đang nhân bản 30 định nghĩa tool (kèm bản sao `PBR_ARCHETYPES_CATALOG`). Nhóm 7 tool legacy đi đường tắt `/api/*` + 1 tool đọc file local, 22 tool còn lại đi `/api/agent/call`.

| # | MCP Tool Name | `studio_mcp.py` | `mcp-endpoint.js` | Transport hiện tại | Đích `AgentAPI` / Action | Side Effects & Sai lệch ghi nhận |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `studio_material_catalog` | `:146` | `:305, :906` | Local JSON / Agent (`material.catalog` thiếu!) | Đọc `pbr-archetypes.json` | Lặp catalog JS ở `mcp-endpoint.js:133`; `gold.colorLinear` red `1.059 > 1.0` (`AUD-AGT-04`). |
| 2 | `studio_material_calibrate` | `:155` | `:310` | `/api/agent/call` | `material.calibrate` | `_resolve_archetype` giữ `colorLinear` cũ khi override `baseColor` (`AUD-AGT-04`). |
| 3 | `studio_material_apply` | `:166` | `:322` | `/api/agent/call` | `material.applySpec` | `deep: false`, `txMode` shallow; phụ thuộc `_resolve_archetype` (`AUD-AGT-04`). |
| 4 | `studio_material_validate` | `:197` | `:338` | `/api/agent/call` | `material.validate` | Read-only (nhưng chưa enforce `readOnly` ở `CommandRegistry`). |
| 5 | `studio_material_ingest` | `:209` | `:350` | `/api/agent/call` | `material.ingest` | Tải ảnh qua `/api/agent/proxy` (`AGENT_TIMEOUT=20s`). |
| 6 | `studio_material_set` | `:457` | `:363` | `/api/agent/call` | `material.set` | Shallow tx; cho phép `thickness` / `thinWalled`. |
| 7 | `studio_agent_call` | `:224` | `:216` | `/api/agent/call` | Bất kỳ `window.agent.<path>` | Đi qua `StudioBridge` traversal trực tiếp, bỏ qua `CommandRegistry` & schema validation. |
| 8 | `studio_list_agent_tools` | `:240` | `:228` | `/api/agent/call` | `caps` (rỗng) / `docs.search` (`query`) | Python tóm tắt `tools` từ `caps` (`:245-260`); Edge gọi `caps` hoặc `docs.search` (`:988-991`). Không gọi `docs.all`. |
| 9 | `studio_execute_dsl` | `:267` | `:238` | **`/api/execute`** (legacy) | `agent.exec` Worker | Docstring hứa Main/Modifiers/Physics nhưng thực tế chạy `agent-exec-worker.js` (`AUD-AGT-06`). |
| 10 | `studio_generate_3d` | `:289` | `:249` | **`/api/generate`** (legacy) | `window.aiCopilot.sendPrompt` | Gắn chặt với `aiCopilot` cũ sẽ bị thu gọn thành Chat (`AUD-AGT-08/11`). |
| 11 | `studio_get_scene` | `:305` | `:260` | **`/api/scene`** (legacy) | `case 'get_scene'` | Route riêng trùng với `agent.scene.tree` (`AUD-AGT-13`). |
| 12 | `studio_capture_viewport` | `:338` | `:265` | **`/api/screenshot`** (legacy) | `window.exporter` PNG | `studio_mcp.py` ghi file PNG ra đĩa local nếu truyền `save_path` (external side effect). |
| 13 | `studio_export_model` | `:361` | `:275` | **`/api/export`** (legacy) | `exporter.export*` | Quảng cáo sai `draco`/`webp`; đọc `originalBytes` thay `rawBytes` (`AUD-AGT-05`); ghi đĩa local ở `studio_mcp.py:397`. |
| 14 | `studio_select_object` | `:430` | `:289` | **`/api/select`** (legacy) | `sm.select(target)` | Bypass `agent.scene.select` / `IdRegistry` (`AUD-AGT-13`). |
| 15 | `studio_clear_scene` | `:440` | `:300` | **`/api/clear`** (legacy) | `studio.clearScene()` | **Bypass `requireConfirm` của `agent.scene.clear`** (`studio-bridge.js:735-744`, `AUD-AGT-13`). |
| 16 | `studio_camera_list` | `:470` | `:375` | `/api/agent/call` | `camera.list` | Read-only (thiếu trong regex `readOnly` ở `app.js:1190`). |
| 17 | `studio_camera_create` | `:476` | `:380` | `/api/agent/call` | `camera.create` | Shallow tx; mặc định timeout `20s` ở `server.py`. |
| 18 | `studio_camera_frame` | `:486` | `:390` | `/api/agent/call` | `camera.frame` | Truyền `target_ids = []` vào scalar `targetId` → `E_NOT_FOUND` (`AUD-AGT-01`). |
| 19 | `studio_render_pathtrace` | `:499` | `:403` | `/api/agent/call` | `render.pathtrace` | **Bị cắt tại 20s trên `server.py`**, Edge bị `bridge-do.js:286` xóa `timeoutMs` → fallback `20s`. |
| 20 | `studio_set_lookdev` | `:559` | `:420` | `/api/agent/call` | `render.setShading` / `setLookDev` | Chưa nối `LookDevRuntime.apply`/`auditExposure` đầy đủ (`AUD-AGT-14`). |
| 21 | `studio_history_inspect` | `:592` | `:433` | `/api/agent/call` | `history.snapshot` | Chẩn đoán stack undo/redo. |
| 22 | `studio_history_jump` | `:598` | `:438` | `/api/agent/call` | `undo` / `redo` / `history.jumpTo` / `history.clear` | `action="undo"|"redo"` gọi root `undo`/`redo`; `jump` gọi `history.jumpTo`; `clear` gọi `history.clear` (`:601-608`, `:1132-1143`). |
| 23 | `studio_animation_control` | `:613` | `:449` | `/api/agent/call` | `anim.{clips,play,stop,pause,seek}` | Bỏ trống `agent_id` → đẩy `"Walk"` vào arg 0 → `E_NOT_FOUND` (`AUD-AGT-02`). |
| 24 | `studio_uv_unwrap` | `:642` | `:463` | `/api/agent/call` | `uv.{unwrap,project,pack,list}` | `method="cube"` gọi nhầm `uv.project` thay `uv.unwrap` (`AUD-AGT-03`). |
| 25 | `studio_physics_control` | `:661` | `:476` | `/api/agent/call` | `physics.{status,configure,setBody,step}` | Thiếu `jointCreate`/`jointUpdate`/`jointRemove`/`play`/`pause`/`stop`/`reset`/`bake`. |
| 26 | `studio_preferences` | `:690` | `:490` | `/api/agent/call` | `preferences.{get,update}` | Lưu local `localStorage`/settings. |
| 27 | `studio_community_list` | `:705` | `:501` | `/api/agent/call` | `community.list` | Read-only danh mục mẫu. |
| 28 | `studio_sculpt_control` | `:711` | `:512` | `/api/agent/call` | `sculpt.*` (`agent-sculpt.js`) | Heavy `voxelRemesh` bị cắt ở 20s trên `server.py`/`bridge-do.js`; gọi monolith 2.549L. |
| 29 | `studio_paint_control` | `:784` | `:532` | `/api/agent/call` | `paint.*` (`agent-sculpt.js`) | Chỉ làm vertex polypaint; chưa nối `PaintLayerStack`. |
| 30 | `studio_inspect_visual` | `:814` | `:547` | `/api/agent/call` | `observe.inspectSheet` | Edge thiếu `ref_image_path`/`save_path`; `studio_mcp.py:880` ghi đĩa; bị cắt ở 20s. |

---

## 2. Ma trận Năng lực Core 12 Domain (`AUD-AGT-14`) & Phân loại Gaps

> Phân loại rạch ròi: **Adapter Missing** (core đã chạy thật, chỉ thiếu `AgentAPI`/MCP wrapper) vs **Core Missing / Partial** (core còn thiếu API/kernel) vs **Unverified at Runtime** (chưa nghiệm thu qua External MCP client thật — chỉ được đóng `[x]` ở Phase 4.7 sau E2E thật).

| # | Domain `AUD-AGT-14` | Trạng thái Core | Phân loại Gap | Bằng chứng `file:line` trong Core & Giới hạn thực tế |
| --- | --- | --- | --- | --- |
| 1 | Sculpt 2.0, Polypaint & Visual Inspect | **IMPLEMENTED** | Legacy Monolith (`agent-sculpt.js` 2.549L) + Skill thiếu | `sculpt-mode.js`, `mesh-kernel-bridge.js:266-537`, `agent-sculpt.js:115-1084`, `agent-inspect.js` |
| 2 | Multi-layer Paint & Map Baking | **IMPLEMENTED** | **Adapter Missing** + Skill thiếu | `paint-layers.js:9-555` (`PaintLayerStack`, 6 slot PBR), `texture-baker.js:16-261` (`ao/normal/worldNormal/position/curvature/combined`) |
| 3 | TSL / Shader Node Graph | **IMPLEMENTED** | **Adapter Missing** + Skill ghi sai | `shader-graph.js:35-626` (14 node + cycle check), `shader-compiler-three.js:36-448`; `hunger-surface-pbr/SKILL.md:64` báo sai |
| 4 | Half-Edge Edit, Manifold CSG & OpenSubdiv | **IMPLEMENTED** | **Adapter Missing** + Skill thiếu | `edit-mode.js:655-6079`, `modifier-stack.js:26-370`, `modifiers.js:1287-1321` (24 loại), `manifold-adapter.js:243` |
| 5 | Timeline Keyframes, F-Curve, NLA & Drivers | **IMPLEMENTED** | **Adapter Missing** + Skill thiếu | `timeline-engine.js:350-3319` (keyframe/F-Curve/Action/NLA/Driver CRUD), `nla-drivers.js:485-1195` |
| 6 | Rigging Pro, VRM / SpringBone & Weights | **PARTIAL** **(Gap #3)** | **Core Missing** (SpringBone config CRUD, `deleteCustomPose`/`updateCustomPose`) + **Adapter Missing** | `rig-system.js:233-5900`, `js/animation/vertex-groups.js:12-426`; `vrm-adapter.js:54,162-168` mới tick/reset runtime |
| 7 | Rapier Physics Joints, Motors, Limits & Bake | **PARTIAL** **(Gap #2)** | **Core Missing** (`stop()`, joint ngoài `revolute`/`fixed`) + **Adapter Missing** | `simulation-manager.js:18-20,547-1022` (`revolute`/`fixed`, motors `off/velocity/position/servo`, `play/pause/reset/stepFrames/bake`) |
| 8 | `xatlas` UV Unwrap, Layout & Decal | **PARTIAL** **(Gap #4b)** | **Core/Adapter Partial** (`agent-geometry.js:609` chưa nối `xatlas`; `decal` chỉ `blendMode:'normal'`) + **Adapter Bug (`AUD-AGT-03`)** | `xatlas-adapter.js:28-232`, `agent-geometry.js:581-790` (skinned mesh decal bắt buộc `bake: true`) |
| 9 | Video 4K (MP4/WebM) & Look-Dev Contract/Audit | **IMPLEMENTED** | **Adapter Missing** (`render.video`, `lookdev.*`) + **Unverified MCP Runtime** | `video-export.js:77-915`, `lookdev-contract.js:137-221`, `lookdev-runtime.js:9-329`, `exposure-audit.js:25-136` |
| 10 | Cloud Save, Share/Embed & Multi-Format Export | **IMPLEMENTED** | **Adapter Missing** (`cloud.*`, `share.*`, `export.model`, `material.catalog`) + **Adapter Bug (`AUD-AGT-05`)** | `cloud-client.js:133-617`, `embed-core.js:9-28`, `export-import.js:644-3614`, `assimp-client.js:80` |
| 11 | Scene Diagnostics, Self-Repair, Auto-LOD & Collections | **PARTIAL** **(Gap #4a)** | **Core Missing** (chưa có hàm `selfRepair` đơn lẻ — dùng pipeline tổ hợp) + **Adapter Missing** | `scene-budget.js:49-274`, `lod-manager.js:97-494`, `collection-manager.js:10-337`, `mesh-kernel-bridge.js:95-618`, `normals.js:68` |
| 12 | Engineering CAD (`OpenCASCADE.js` Worker) | **MISSING trong Worker/Client** **(Gap #1)** | **Core Missing trong Worker/Client** (`cadFillet`, `cadChamfer`, `extrudeBrep`/`revolveBrep` mới có ở `vendor/occt-worker/index.js`, chưa nối Worker/Client) + **Adapter Missing** | `cad-occt-worker.js:102-183`, `cad-occt-client.js:135-211`, `vendor/occt-worker/index.js:300,307,324,341,582` |

---

## 3. Kiểm toán Legacy Routes, Timeout, Reconnect, Security & External Side Effects

| Mảng kiểm toán | Vị trí chính xác (`file:line`) | Hành vi hiện tại & Rủi ro | Yêu cầu xử lý Track 4.1–4.3 |
| --- | --- | --- | --- |
| **Edge DO Timeout Delete** | `cloudflare/bridge-do.js:284-286` | Kẹp `timeoutMs` tối đa `110000`, nhưng sau đó **`delete message.timeoutMs`** trước khi `ws.send(...)`. | Giữ & truyền `requestId`, `timeoutMs` (`<= 120000`), `deadlineAtMs` xuống trình duyệt; gửi `{ action: 'cancel', requestId }` khi hết hạn. |
| **Browser Timeout & Late Mutation** | `js/core/studio-bridge.js:468, 483-489` | Fallback cứng `20000ms`; dùng `Promise.race` không `AbortSignal` nên callback chạy quá hạn vẫn tiếp tục mutate scene sau khi đã trả `E_TIMEOUT`. | Bỏ fallback `20s` khi đã có `deadline`; tạo `AbortController` + guard epoch/abort trước commit & callback async (`tx.rollback()` tự động nếu aborted). |
| **Local Server Shared Timeout** | `server.py:736, 2002-2088` | Dùng chung `AGENT_TIMEOUT = 20.0` cho cả `/api/agent/proxy`, `/api/agent/upload` và `/api/agent/call`. | Giữ cứng `20s` cho `proxy` & `upload`; chỉ cho `/api/agent/call` dùng deadline theo tool tối đa `120s`. |
| **Privileged DSL Bypass** | `server.py:2704-2705`, `js/core/studio-bridge.js:513-568` | `POST /api/execute` cho phép `privileged: true` chạy `AsyncFunction` trực tiếp trên Browser Main thread. | Loại bỏ `req.privileged` khỏi remote bridge; `execute` chỉ chạy qua `agent.exec` Worker cô lập CSP (`connect-src 'none'; worker-src 'none'`). |
| **Clear Bypass Confirm** | `server.py:2732-2734`, `cloudflare/mcp-endpoint.js:775`, `js/core/studio-bridge.js:735-744` | `POST /api/clear` gọi thẳng `window.studio.clearScene()`, bỏ qua `requireConfirm` của `agent.scene.clear`. | Định tuyến MCP & Bridge qua `CommandRegistry` tôn trọng `requireConfirm`; chặn bypass xóa trắng scene. |
| **Legacy Routes Local & Edge** | `server.py:2333, 2373, 2699-2734`; `cloudflare/mcp-endpoint.js:755-777`; `studio-bridge.js:508-744` | 7 route `/api/{execute,generate,scene,screenshot,export,select,clear}` song song với `/api/agent/call`; `/api/generate` gọi `window.aiCopilot.sendPrompt` (`L572-597`). | Chuyển 100% MCP tool sang `/api/agent/call` + `CommandRegistry`; quyết định bỏ/cách ly `/api/generate` khỏi `aiCopilot` khi thu gọn thành Chat (`4.3`). |
| **WS Reconnect & Retry** | `js/core/studio-bridge.js:360-416`, `server.py:540-624` | `onclose` hẹn `connect()` lại sau `2500ms`; không hủy các promise đang pending ở server/browser khi rớt socket; không có idempotency/dedup cho `requestId` khi caller retry. | Hủy/abort yêu cầu đang chạy trên tab ngắt kết nối, phát `requestId` duy nhất và bảo đảm không nhân đôi mutation khi retry. |
| **Transaction Owner & `deep:false`** | `js/agent/agent-core.js:373-443, 728-946`; `js/agent/agent-api.js:71-133, 974-1065` | `TxManager.begin({ deep: false })` không copy typed array nên sửa in-place buffer không rollback được; `ctx.mutate` và `agent.exec` cùng chạm `busy`/`TxManager`; explicit tx tự auto-commit sau `120s` (`L750-755`). | Chọn 1 Transaction Owner; phân loại `txMode` (`none`, `shallow`, `deep`, `staged`, `external`) theo nghiệp vụ; sửa chính sách `120s` explicit tx & guard chống late commit. |
| **External Side Effects** | `studio_mcp.py:397-426, 850-889`; `server.py:944-980, 2760`; `js/cloud/cloud-client.js` | Ghi file export/PNG ra ổ đĩa local, upload `/api/agent/upload`, ghi `ai_config.json`, ghi/xóa Supabase & R2 — đều **không thể rollback** bằng `TxManager`. | Gắn cờ `externalSideEffect: true` / `txMode: 'external'` trong catalog & yêu cầu confirm/điều kiện auth rõ ràng. |

---

## 4. Phân loại Catalog 5 Lớp & Trạng thái Xác minh Gap (`16/12/2026`)

- **Phân loại Catalog/Registry (theo `js/agent/agent-registry-sync.js:36-44`):** Mọi drift gate sau này không giả định 100% catalog entries đi qua `agent-manifest.js` (hiện chỉ đồng bộ `kind === 'api'`):
  1. `registry-api` (`kind === 'api'`, `public: true`) — MCP + AgentAPI + `CommandRegistry` + Skills parity.
  2. `ui-action` (`kind === 'action'` / shortcut / viewport UI) — action nội bộ UI.
  3. `external-job` (async cloud / generative 3D / cloud mocap — `4.11+` / `Track 6`) — job contract bất đồng bộ.
  4. `browser-only` (`browserOnly: true`) — thao tác DOM/viewport chỉ chạy trình duyệt.
  5. `disabled-deprecated` (ví dụ `studio_generate_3d` ở `4.3.2`) — giữ deprecated entry trả `E_DISABLED` nhất quán.
- **Trạng thái ước lượng effort cho 16 Core Capability Gaps (`AUD-AGT-14`):** Toàn bộ hạng mục chưa mở pha triển khai (`cadFillet`, `cadChamfer`, `cadExtrude`, `xatlas` `agent.uv.unwrap`, `uv.transform`, UV layout, `repairMesh`, `LODManager`, `CollectionManager`, Modifier Stack, Shader Graph, `PaintLayerStack`, `decal.project`, Weight painting, Bake, `material.catalog`, `SimulationManager.stop()`, Physics constraint schema/motor/limits/bake, `deleteCustomPose`, VRM SpringBone, `scene.budget`, multi-format export) giữ nhãn chính thức **`ESTIMATED / REQUIRES_RUNTIME_VERIFICATION`** cho tới khi mở đúng pha `4.4`–`4.5D`.
