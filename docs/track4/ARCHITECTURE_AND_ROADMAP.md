# Track 4 — Revised Architecture, Governance Decisions & Roadmap (4.0 → 4.7)

> **Baseline:** `v0.9.0-beta.2` @ `cd02ae6` (`feat/track4-external-mcp`)
> **Quy tắc bất biến:** 1-Track-Only (0% Track 5 UI/Billing, 0% Python compute backend, 0% GPL/AGPL, `OpenCASCADE.js` cô lập LGPL-2.1 Worker); mọi file mới/tách `<= 500` dòng kể cả file JSON catalog (chia catalog theo domain `js/agent/catalog/*.json`).

---

## 1. Kiến trúc Đích & 4 Quyết định Cần Nghiệm thu trước Phase 4.1

### Quyết định A — Một Transaction Owner & Phân loại `txMode` theo Nghiệp vụ
- **Hiện trạng (`agent-core.js:728-946`, `agent-api.js:71-133, 974-1065`):** `ctx.mutate` và `agent.exec` cùng quản lý `busy` + `TxManager`; `deep: false` mặc định không khôi phục buffer sửa tại chỗ (Vertex/Skin/Paint), nhưng bật `deep: true` toàn cục sẽ vượt `DEEP_BUDGET` ở cảnh nặng.
- **Thiết kế 4.1:**
  1. **Một Transaction Owner duy nhất** tại tầng điều phối `CommandRegistry` / `AgentAPI`: mỗi thao tác chỉ đi qua 1 transaction lifecycle (không lồng khóa `busy` hay double commit khi `CommandRegistry.invokeTool` gọi `AgentAPI`). `agent.exec` trả staging plan để owner thực hiện commit/rollback qua 1 cửa.
  2. **Phân loại `txMode` tường minh trên từng tool definition:**
     - `none`: Read-only queries (`scene.tree`, `camera.list`, `material.validate`, `shader.inspect`, `cad.status`).
     - `shallow`: Node transform, material scalar/ref, collection hierarchy, timeline metadata.
     - `deep` / `delta`: Sửa in-place geometry buffer, sculpt, vertex weights, paint layer pixels (snapshot `Float32Array`/`Uint8ClampedArray` có giới hạn hoặc tile delta).
     - `staged`: Sandbox `agent.exec` (`agent-exec-worker.js`), diff trước-sau rồi mới áp dụng atomically vào scene chính.
     - `external`: Ghi đĩa, `/api/agent/upload`, `cloud.*`, `ai_config.json` — đánh dấu **non-rollbackable**, kiểm tra confirm/auth trước khi chạy.
  3. **Chính sách explicit transaction `120s` (`agent-core.js:750-755`):** Không âm thầm auto-commit mutation dở dang khi idle; đổi sang auto-rollback an toàn hoặc chỉ commit khi có xác nhận tường minh, đồng bộ với deadline của session.

### Quyết định B — Request Lifecycle, Deadline Xuyên suốt & Chống Late Mutation
- **Hiện trạng:** `bridge-do.js:286` xóa `message.timeoutMs`, `studio-bridge.js:468` fallback `20s`, `server.py:736` dùng chung `AGENT_TIMEOUT=20s` cho cả proxy/upload và agent calls, `Promise.race` cho phép callback quá hạn tiếp tục sửa scene sau rollback.
- **Thiết kế 4.1:**
  1. **Giữ cứng `20.0s`** trên `server.py` `/api/agent/proxy` và `/api/agent/upload` (không tăng timeout toàn cục).
  2. **Deadline xuyên suốt Local/Edge/DO/Browser/Worker:** Mỗi `/api/agent/call` gắn `{ requestId, timeoutMs, deadlineAtMs }` (`<= 120000ms` theo nhóm tool trong catalog). `bridge-do.js` **không xóa `timeoutMs`** và gửi đúng `remainingMs` sang trình duyệt.
  3. **Cancellation & Epoch/Revocation Guard:** Hết hạn hoặc mất WS gửi `{ action: 'cancel', requestId }`; mọi async mutation mang `{ abortSignal, commitEpoch, revoke }` — mọi callback đến sau `abort`/rollback bị từ chối ghi trước khi đụng scene (`TxManager` chỉ commit khi `!signal.aborted && epoch === currentEpoch`), kết hợp `tx.rollback()` đầy đủ. Reconnect WS (`studio-bridge.js:380-416`) hủy yêu cầu đang pending và chống chạy trùng qua `requestId`.

### Quyết định C — `CommandRegistry` Policy Enforcement & Loại bỏ Bypass
- `CommandRegistry.invokeTool()` (dùng chung cho **cả direct MCP tool lẫn `studio_agent_call`**) bắt buộc thực thi 4 lớp:
  1. **Public Allowlist (`public: true`)** + cấm prototype traversal.
  2. **Input Schema Validation** trả `E_INVALID_ARG` thống nhất.
  3. **`readOnly` Enforcement** chặn mọi mutation/write-tx nếu `readOnly: true` (`E_PERMISSION`).
  4. **`destructive` Confirmation (`requireConfirm`)** + **cấm `req.privileged === true`** trên remote bridge (`studio_execute_dsl` luôn chạy duy nhất trong Worker CSP `connect-src 'none'; worker-src 'none'`; loại bỏ `/api/clear` bypass).

### Quyết định D — Lean Chat SSE/BYOK & Chia Domain Adapters `<= 500` dòng
- **Provider Adapters (`4.3`):** Chuẩn hóa `openai`, `gemini`, **native `anthropic` (`/v1/messages` + chuyển SSE sang OpenAI chunk)**, `custom` (server env-only); xóa sạch `motapis` & 15 model giả; giữ `voice-wake-router.js` ở chế độ **micro nhập văn bản chat**, bỏ voice code-execution; thay `/api/generate` legacy bằng `E_UNSUPPORTED` hướng dẫn External MCP (hoặc gỡ khỏi catalog public) sau khi bỏ `aiCopilot` code-exec.
- **Chia nhỏ Catalog & Domain Adapters (`<= 500` dòng/tệp, kể cả JSON):**
  - Catalog tách theo domain: `js/agent/catalog/{core,modeling-cad,shader-paint,timeline-rig-physics,video-cloud}.json` (mỗi tệp `<= 500L`) + loader `js/agent/mcp-catalog.js`.
  - Adapter tách theo từng domain đơn lẻ (`<= 500L`/tệp): `sculpt-clay-ops.js` + `agent-sculpt-tools.js`, `agent-edit.js`, `agent-cad.js`, `agent-uv-decal.js`, `agent-shader.js`, `agent-paint-bake.js`, `agent-timeline.js`, `agent-rig.js`, `agent-physics.js`, `agent-video-lookdev.js`, `agent-cloud-export.js`, `agent-diagnostics.js`.

---

## 2. Roadmap Track 4 Chi tiết (Phase 4.0 → 4.7)

Kỷ luật bắt buộc cho **mỗi phase**: `RED Test → Minimal Fix/Impl → GREEN → Regression → Di trú Test cùng Phase → Independent Review → Commit`.

| Phase | Phạm vi chính | Bằng chứng & Cổng nghiệm thu |
| --- | --- | --- |
| **4.0 / 4.0.1** *(Hiện tại)* | Branch `feat/track4-external-mcp` từ `cd02ae6`; Inventory 30 MCP tools + 12-domain matrix (`Core Missing` / `Adapter Missing` / `Unverified`) + legacy audit; Characterization tests (`Sculpt`, `RapidAPI`, `DSL`, `TxManager`); strict RED runner (`EXPECTED_RED` vs `ERROR` vs `UNEXPECTED_PASS`) + self-tests & negative controls. | `test_track4_characterization.mjs` (4/4 PASS); `test_track4_runner_selftest.mjs` (5/5 PASS); `tests/track4/red_probes.mjs --mode=baseline` (exit 0, `total=34`, `33 EXPECTED_RED`, `1 PASS` guardrail `RED-07e`, 0 `ERROR`); `--mode=verify` (`1 PASS`, `33 FAIL`, exit 1); `test:fast`, `test:browser`, `test:dist`, `check:docs` **100% GREEN**; `0` dòng production thay đổi. |
| **4.1** | `js/agent/catalog/*.json` (`<=500L`/file) + `CommandRegistry` policy (`allowlist`, validation, `readOnly`, `destructive`, single tx owner, `txMode`); `bridge-do.js` giữ `timeoutMs` (`<=120s`), `server.py` tách timeout `/api/agent/call` (giữ `20s` cho `proxy`/`upload`); `cancel` + guard chống late mutation; bỏ `req.privileged` & `/api/clear` bypass; Python/Edge dùng chung catalog. | `red_probes` (`--mode=verify`) deadline/late-mutation/permission/confirm/parity GREEN; kiểm thử **behavior parity** (schema, arg mapping, result, error, scene mutation, permission) trên **cả Python MCP và Edge MCP**; kiểm thử **integration DO thật (`StudioBridgeHub`) + WebSocket thật trong local runtime (`wrangler dev` / Miniflare DO)** (mocked DO không đủ nghiệm thu). |
| **4.2** | Sửa `AUD-AGT-01..07` & `AUD-HYG-06`: `camera.frame` (array/scalar/null), `anim.*` auto-target/timeline, `uv.unwrap(cube)`, `gold.colorLinear <= 1.0` + override `baseColor`, `export` `meshopt` + `rawBytes`, `loadHumanWithAnimation` `keepScene` + camera guard, hợp nhất `setColor`/`setEmissive` (giữ behavior chuẩn + characterization parity). | RED probes `AUD-AGT-01..07` & characterization `RapidAPI` GREEN trên cả Python MCP và Edge MCP. |
| **4.3** | Xóa 6 file Copilot agentic (`agent-tool-bridge`, `copilot-exec-worker`, `copilot-runtime`, `copilot-guard`, `copilot-skills`, `copilot-serialization`); viết Provider Adapter (`openai`/`gemini`/`anthropic`/`custom`, 0 `motapis`/model giả); viết lại `ai-copilot.js` (`<=500L`) Chat + SSE + `AbortController` + `scene-digest` chỉ đọc + micro nhập text; dọn `app.js` & CSP. | Tạo `test_lean_ai_chat.mjs`; di trú ngay `browser-suite.html`, `test_dist_production.mjs`, `test_p1_hardening.mjs`, `test_wave3_fixes.mjs`, `test_agent_shortcuts.mjs`, `test_cloudflare_worker.mjs`, `test_security.py`, `test_server_concurrency.py`; xóa 4 test thuần Copilot bị gỡ. |
| **4.4** | Tách `js/agent/agent-sculpt.js` (2.549L) → `js/core/geometry/sculpt-clay-ops.js` + `js/agent/agent-sculpt-tools.js` (`<=500L`/file, ủy quyền lõi `sculpt-mode` / `mesh-kernel-bridge`); cập nhật `agent-inspect.js`. | Characterization tests Sculpt & `test_agent_sculpt_inspect.mjs` + Python/Edge `studio_sculpt_control`/`paint_control`/`inspect_visual` parity PASS. |
| **4.5A** | Domain Adapters Modeling/CAD/UV (`agent-edit.js`, `agent-cad.js`, `agent-uv-decal.js`, `<=500L`/file); **vá Gap #1** nối thật `cadFillet`, `cadChamfer`, `cadExtrude` trong `cad-occt-worker.js` + `cad-occt-client.js` (100% lazy LGPL Worker); **vá Gap #4b** nối `xatlas` vào `uv.unwrap`. | Test thật Edit Mode, Modifier Stack, `xatlas` UV/Decal, OCCT STEP/IGES/BREP fillet/chamfer/extrude & `test_occt_worker_isolation.mjs` (`OCCT_IN_ASSETS=0`) PASS; Python/Edge parity PASS. |
| **4.5B** | Domain Adapters Shader/Paint/Bake (`agent-shader.js`, `agent-paint-bake.js`, `<=500L`/file); nối `ShaderGraph` (14 node + TSL compile) & `PaintLayerStack` + `bakeMeshTexture`. | Test thật TSL ShaderGraph CRUD/compile + PaintLayers + Rust map bake (AO/Normal/Combined); Python/Edge parity PASS. |
| **4.5C** | Domain Adapters Timeline/Rig/Physics (`agent-timeline.js`, `agent-rig.js`, `agent-physics.js`, `<=500L`/file); **vá Gap #2** thêm `stop()` trên `SimulationManager` & schema trung thực `revolute`/`fixed`; **vá Gap #3** thêm `deleteCustomPose` & VRM SpringBone settings inspect/update. | Test thật keyframe CRUD/F-Curve/NLA/Driver, Rig/IK/Weights/VRM SpringBone, Rapier joint+motor+limit+play/stop/reset/bake; Python/Edge parity PASS. |
| **4.5D** | Domain Adapters Video/Cloud/Export/Diagnostics (`agent-video-lookdev.js`, `agent-cloud-export.js`, `agent-diagnostics.js`, `<=500L`/file); **vá Gap #4a** pipeline `repairMesh` thật + `LODManager` + `CollectionManager` + `CommandRegistry.runExporter` đa định dạng. | Test thật Video WebM/MP4 + deadline cancel, LookDev audit, multi-format export (`glb/meshopt/step/obj/stl/usdz/3mf`), Cloud/Embed config, Diagnostics/Repair/LOD/Collections; Python/Edge parity PASS. |
| **4.6** | Cập nhật 6 skill hiện có (`False Color`, `Thin-Walled Glass`, `Shader Graph`, `agent-exec-worker`, `domain-evals.json === scene-budget.js`, `OCCT Worker`) + thêm 6 skill mới Progressive Disclosure phủ 12/12 mảng. | `tests/test_hunger_skills.mjs` kiểm chứng 100% link, contract `domain-evals === scene-budget`, và mọi tool trong skill khớp catalog & `CommandRegistry`. |
| **4.7** | **External MCP Client E2E thật + Real DO/WS + Full Regression + Docs/Obsidian + CI 4/4:** External MCP client (stdio Python + HTTP Edge `/mcp` qua **Durable Object thật & WebSocket thật** trong local runtime, không dùng mocked DO) gọi **100% public tools** trên scene thật (Chrome headless + `server.py` + local CF Worker/DO); chạy `REQUIRE_NO_SKIPS=1 npm run test:fast`, `test:browser` (3 lượt), `test:dist`, `build:cdn` → `build`, Docker 17/17, Python, Rust, `check:docs`, cập nhật `AUDIT.md` + Obsidian, verify **CI 4/4 GREEN**. | 100% public MCP tools PASS qua External MCP client thật & DO/WS thật trên scene thật; 0 regression Track 0–3; 0 `.map`; CI **4/4 GREEN**. |
