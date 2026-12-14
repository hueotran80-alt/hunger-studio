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
| 8 | `studio_list_agent_tools` | `:240` | `:228` | `/api/agent/call` | `docs.all` / `docs.search` | Gọi `docs.all()` gây scan DOM `ui._live()`. |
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
| 22 | `studio_history_jump` | `:598` | `:438` | `/api/agent/call` | `history.{jumpTo,undo,redo,clear}` | Clear history xóa undo stack. |
| 23 | `studio_animation_control` | `:613` | `:449` | `/api/agent/call` | `anim.{clips,play,stop,pause,seek}` | Bỏ trống `agent_id` → đẩy `"Walk"` vào arg 0 → `E_NOT_FOUND` (`AUD-AGT-02`). |
| 24 | `studio_uv_unwrap` | `:642` | `:463` | `/api/agent/call` | `uv.{unwrap,project,pack,list}` | `method="cube"` gọi nhầm `uv.project` thay `uv.unwrap` (`AUD-AGT-03`). |
| 25 | `studio_physics_control` | `:661` | `:476` | `/api/agent/call` | `physics.{status,configure,setBody,step}` | Thiếu `jointCreate`/`jointUpdate`/`jointRemove`/`play`/`pause`/`stop`/`reset`/`bake`. |
| 26 | `studio_preferences` | `:690` | `:490` | `/api/agent/call` | `preferences.{get,update}` | Lưu local `localStorage`/settings. |
| 27 | `studio_community_list` | `:705` | `:501` | `/api/agent/call` | `community.list` | Read-only danh mục mẫu. |
| 28 | `studio_sculpt_control` | `:711` | `:512` | `/api/agent/call` | `sculpt.*` (`agent-sculpt.js`) | Heavy `voxelRemesh` bị cắt ở 20s trên `server.py`/`bridge-do.js`; gọi monolith 2.549L. |
| 29 | `studio_paint_control` | `:784` | `:532` | `/api/agent/call` | `paint.*` (`agent-sculpt.js`) | Chỉ làm vertex polypaint; chưa nối `PaintLayerStack`. |
| 30 | `studio_inspect_visual` | `:814` | `:547` | `/api/agent/call` | `observe.inspectSheet` | Edge thiếu `ref_image_path`/`save_path`; `studio_mcp.py:880` ghi đĩa; bị cắt ở 20s. |

---

## 2. Ma trận Năng lực Core 12 Domain (`AUD-AGT-14`) & 4 Core Gaps

| # | Domain `AUD-AGT-14` | Trạng thái Core | Bằng chứng `file:line` trong Core | Khoảng trống Core / Giới hạn thực tế |
| --- | --- | --- | --- | --- |
| 1 | Sculpt 2.0, Polypaint & Visual Inspect | **IMPLEMENTED** | `js/core/sculpt-mode.js`, `js/core/mesh-kernel-bridge.js:266-537`, `js/agent/agent-sculpt.js:115-1084`, `js/agent/agent-inspect.js` | `agent-sculpt.js` (2.549L) tự chứa logic hình học trùng; cần characterization test rồi tách `<= 500L`. |
| 2 | Multi-layer Paint & Map Baking | **IMPLEMENTED** | `js/core/paint-layers.js:9-555` (`PaintLayerStack`, 6 slot PBR), `js/render/texture-baker.js:16-261` (`ao`, `normal`, `worldNormal`, `position`, `curvature`, `combined`) | Core đủ; thiếu hoàn toàn `AgentAPI` & MCP wrappers. |
| 3 | TSL / Shader Node Graph | **IMPLEMENTED** | `js/core/shader-graph.js:35-626` (14 node + cycle check + bytecode), `js/core/shader-compiler-three.js:36-448` (`compileShaderGraphToTSL`, `applyShaderGraphToMaterial`) | Core đủ; `hunger-surface-pbr/SKILL.md:64` đang ghi sai là *unsupported*; thiếu `shader.*` API. |
| 4 | Half-Edge Edit, Manifold CSG & OpenSubdiv | **IMPLEMENTED** | `js/core/edit-mode.js:655-6079`, `js/core/modifier-stack.js:26-370`, `js/core/modifiers.js:1287-1321` (24 loại), `js/core/geometry/manifold-adapter.js:243` | Core đủ; thiếu `edit.*` & `modifier.*` AgentAPI + MCP tools. |
| 5 | Timeline Keyframes, F-Curve, NLA & Drivers | **IMPLEMENTED** | `js/animation/timeline-engine.js:350-3319` (`insert/delete/getKeyframe`, `insert/update/deleteFCurveKeyframe`, Actions/NLA CRUD, Drivers), `js/animation/nla-drivers.js:485-1195` | Core đủ keyframe CRUD, F-Curve, NLA, Drivers; thiếu `timeline.*` AgentAPI + MCP. |
| 6 | Rigging Pro, VRM / SpringBone & Weights | **PARTIAL** **(Gap #3)** | `js/animation/rig-system.js:233-5900`, `js/animation/vertex-groups.js:12-426` (nằm ở `js/animation/`, không phải `js/core/geometry/`), `js/animation/vrm-adapter.js:54,162-168` | **Gap #3:** `vrm-adapter.js` mới tick/reset `springBoneManager`, **thiếu config settings/CRUD**; `rig-system.js` **thiếu `deleteCustomPose` / `updateCustomPose`**. |
| 7 | Rapier Physics Joints, Motors, Limits & Bake | **PARTIAL** **(Gap #2)** | `js/simulation/simulation-manager.js:18-20,547-1022` (`PHYSICS_JOINT_TYPES=['revolute','fixed']`, `PHYSICS_MOTOR_MODES=['off','velocity','position','servo']`, `setJointConfig`, `play/pause/reset/stepFrames/bake`) | **Gap #2:** `SimulationManager` **thiếu method `stop()`** (chỉ có `pause()` + `reset()`), và **chỉ hỗ trợ `revolute` + `fixed`** (không có prismatic/spherical/6-DoF). |
| 8 | `xatlas` UV Unwrap, Layout & Decal | **PARTIAL** **(Gap #4b)** | `js/core/geometry/xatlas-adapter.js:28-232`, `js/agent/agent-geometry.js:581-790` (`uv.list/unwrap/project/pack/transform/selectRegion`, `decal.project`) | **Gap #4b:** `agent-geometry.js:609` chặn `angle`/`conformal` & chưa nối `xatlas`; `decal.project` (`L728`) chỉ hỗ trợ `blendMode: 'normal'` (skinned mesh bắt buộc `bake: true`). |
| 9 | Video 4K (MP4/WebM) & Look-Dev Contract/Audit | **IMPLEMENTED** | `js/render/video-export.js:77-915`, `js/core/lookdev-contract.js:137-221`, `js/core/lookdev-runtime.js:9-329`, `js/core/exposure-audit.js:25-136` | Core đủ; thiếu `render.video` (với `AbortSignal`) & `lookdev.{applyContract,auditExposure}` trên AgentAPI/MCP. |
| 10 | Cloud Save, Share/Embed & Multi-Format Export | **IMPLEMENTED** | `js/cloud/cloud-client.js:133-617`, `js/embed/embed-core.js:9-28`, `js/exporters/export-import.js:644-3614`, `js/core/assimp-client.js:80` | Core đủ; thiếu `cloud.*`, `share.*`, `export.model`, `material.catalog` trên AgentAPI. |
| 11 | Scene Diagnostics, Self-Repair, Auto-LOD & Collections | **PARTIAL** **(Gap #4a)** | `js/core/scene-budget.js:49-274`, `js/core/lod-manager.js:97-494`, `js/core/collection-manager.js:10-337`, `js/core/mesh-kernel-bridge.js:95-618`, `js/core/geometry/normals.js:68` | **Gap #4a:** **Không có hàm `selfRepair` đơn lẻ** — sửa mesh tự động phải là pipeline tổ hợp (`diagnoseGeometry → removeMeshIslands → weldAndExtractTopology → recalculateNormals`) có fallback/rollback rõ ràng. |
| 12 | Engineering CAD (`OpenCASCADE.js` Worker) | **MISSING trong Worker/Client** **(Gap #1)** | `js/workers/cad-occt-worker.js:102-183`, `js/core/cad-occt-client.js:135-211` (chỉ có `importStep/Brep`, `importIges`, `exportStep`, `cadBoolean`, `cadPrimitive` `filletRadius`); kernel có ở `vendor/occt-worker/index.js:300,307,324,341,582` | **Gap #1:** **Chưa nối `fillet` BREP tùy ý, `chamfer`, `extrudeBrep`, `revolveBrep` qua Worker/Client** (dù `OcctKernel` đã có API). Phải nối thật ở 4.5A trong `cad-occt-worker.js` + `cad-occt-client.js` (0% static link LGPL) và test round-trip STEP/BREP trước khi mở MCP. |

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
