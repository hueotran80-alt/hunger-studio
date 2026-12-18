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

## 2. Roadmap Track 4 gốc (Phase 4.0 → 4.7)

Bảng này giữ tiêu chí nghiệm thu ban đầu. Khi triển khai, áp dụng thứ tự và điều kiện gỡ legacy tại mục 3. Cổng MCP 4.7 cũ đã chuyển sang 4.6.1.

Kỷ luật bắt buộc cho **mỗi phase**: `RED Test → Minimal Fix/Impl → GREEN → Regression → Di trú Test cùng Phase → Independent Review → Commit`.

| Phase | Phạm vi chính | Bằng chứng & Cổng nghiệm thu |
| --- | --- | --- |
| **4.0 / 4.0.1** | Branch `feat/track4-external-mcp` từ `cd02ae6`; Inventory 30 MCP tools + 12-domain matrix (`Core Missing` / `Adapter Missing` / `Unverified`) + legacy audit; Characterization tests (`Sculpt`, `RapidAPI`, `DSL`, `TxManager`); strict RED runner (`EXPECTED_RED` vs `ERROR` vs `UNEXPECTED_PASS`) + self-tests & negative controls. | `test_track4_characterization.mjs` (4/4 PASS); `test_track4_runner_selftest.mjs` (5/5 PASS); `tests/track4/red_probes.mjs --mode=baseline` (exit 0, `total=34`, `33 EXPECTED_RED`, `1 PASS` guardrail `RED-07e`, 0 `ERROR`); `--mode=verify` (`1 PASS`, `33 FAIL`, exit 1); `test:fast`, `test:browser`, `test:dist`, `check:docs` **100% GREEN**; `0` dòng production thay đổi. |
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

---

## 3. Architecture Delta & Completion-First Roadmap Revision (`D1–D8`, Phê duyệt 16/12/2026 trên `502cc09`)

Quyết định của chủ dự án + Codex Review điều chỉnh hướng `4.3` cũ thành **Option B+ (Modular In-House Multimodal AI Agent)**, ưu tiên hoàn thiện phần dở (`1-Track-Only`, không tạo dead module chờ tương lai):

- **D1–D4:** Option B+ + Browser-first Hybrid Compute + BYOK + Cloudflare Control Plane (GPU chuyên dụng khi có workload thật); giữ nguyên `4.4`, `4.5A–D`, `4.6`; tách Exit Gate External MCP thành **`4.6.1`** bảo toàn 100% tiêu chí `4.7` gốc (Python stdio, Edge HTTP, real DO/WS, 100% public MCP tools, real browser scene, 3 browser runs, dist, Docker, CI 4/4); giữ Basic PTT Voice ở `4.3.4` khi chứng minh có real consumer với Agent.
- **D5 (Turn-Epoch Concurrency, `4.3.1D`):** Active A chặn B trước Stop; sau Stop B chạy ngay; late A bị chặn ghi UI/history/controller B; tách lifecycle hủy model / tool / scene tx.
- **D6 (`studio_generate_3d`):** Giữ deprecated catalog entry trả `E_DISABLED` nhất quán ở `4.3.2` (không khóa HTTP 410), chỉ mở lại khi có execution pipeline thật ở `4.11`.
- **D7 (Two Workers):** Không hợp nhất cơ học `agent-exec-worker.js` và `copilot-exec-worker.js`; giữ `agent-exec-worker.js` pure staged và thay dần `queueLive`/`requestAsset` bằng structured tools, xóa ngay legacy symbol khi `0` caller & replace `PASS`.
- **D8 (Async `readOnly`, `4.3.2`):** Bác bỏ blacklist trên `sceneManager` Proxy đơn lẻ; thiết kế capability-scoped read interface + snapshot/DTO chống async mutation mà không rollback nhầm MCP writes đồng thời.

### Lộ trình Phân kỳ Mới (`4.3.1A1` → `4.6.1` → `4.7–4.13` → `Track 5–6`)

1. **`4.3.1A1` (CI PASS 4/4 tại `4a0be3f`):** Conversation Turn Integrity (`js/ai/conversation-turns.js`, pending vs committed `turnsRef`, fail-closed `StudioBridge.generate`, `32` IDs / `51` mode executions, `14` groups / `41` mutations).
   - `StudioBridge.generate` yêu cầu mã đã chạy thành công hoặc bằng chứng transaction của chính tool đã commit thay đổi. `_sceneEpoch` chỉ giúp phát hiện việc thay cảnh. Tool chỉ đọc, lệnh thất bại và transaction rỗng không xác nhận thay đổi.
2. **`4.3.1A2` (CI PASS 4/4 tại `48c0782`):** Provider Configuration & Legacy Proxy Removal (`js/ai/ai-provider-catalog.json`, `js/ai/provider-config.js`, `js/ai/ai-request-policy.js`, `js/ai/secret-stream-redactor.js`, gỡ hoàn toàn `motapis`/model không xác minh khỏi production, cấm URL query ghi đè provider/model hoặc kích hoạt BYOK/billing ngoài lựa chọn đã lưu, allowlist origin tin cậy chặt, barrier `executeAuthorizedAiFetch` thực thi kiểm tra phiên/origin/BYOK + `fetch()` đồng bộ không microtask gap, `CloudClient._sessionVersion` chống stale `refreshSession` ghi đè sau logout/đổi sang user B & xóa BYOK khi đăng nhập mới cùng user, bắt buộc `CUSTOM_API_BOUND_ENDPOINT` độc lập cho `custom` cả env & file + cấm BYOK cho `custom`, che secret HTTP 200 JSON (cả key lẫn value) & SSE sau giải mã JSON Unicode/escape trên Local và Edge + ràng buộc độ dài key `6..2048`, từ chối retry/rotation/failover khi metadata mâu thuẫn trên cả backend (`503 insufficient_quota+UNAVAILABLE`, …) lẫn client (`502 E_PROVIDER_AUTH+upstream_transient`), shared turn state xuyên failover/tool/repair/SSE; `31` IDs / `78` modes, `31` groups / `78` mutations + `10` CLI + `7` self-checks + `test_track431a2_dist_worker_smoke.mjs`; giữ `AUD-HYG-01` `[ ]` PARTIAL chờ Anthropic native ở `4.3.1C`).
   - Local và Edge thay dòng SSE `data:` vượt giới hạn 65.536 ký tự bằng lỗi `E_SSE_LINE_TOO_LONG`, bỏ phần còn lại của dòng đó và tiếp tục từ dòng kế tiếp. Không gửi từng đoạn JSON chưa kiểm tra về trình duyệt. CI chạy smoke trên dist, Worker đã bundle và Chromium sau `npm run test:dist`.
   - **Tách bạch trạng thái model:** (a) *Có trong catalog* (`ai-provider-catalog.json`), (b) *Được máy chủ cấu hình* (`configured` trên `/api/config`), và (c) *Tài khoản được nhà cung cấp cấp quyền gọi thực tế* (kiểm thử mock/loopback **không** chứng minh live PASS với nhà cung cấp thật).
   - **Giới hạn bảo mật BYOK trên trình duyệt:** BYOK không bao giờ lưu vào `localStorage`, URL, log hay lịch sử, và được phạm vi hóa trong `sessionStorage` theo `(origin, accountId, provider)` kèm thu hồi khi đăng xuất/đổi phiên; tuy nhiên mọi mã JS cùng origin (kể cả XSS nếu có) vẫn có thể đọc `sessionStorage`, nên phòng thủ XSS thuộc lớp CSP/sanitization chứ không tuyên bố `sessionStorage` chống được XSS.

#### Bảng Bằng chứng Model Chính thức (`4.3.1A2` — đối chiếu `2026-12-17`)

| Provider | Model ID | API / Endpoint | Vòng đời & Tham số wire | Streaming / Vision / Tools | Nguồn chính thức |
| --- | --- | --- | --- | --- | --- |
| `gemini` | `gemini-3.5-flash-lite` (mặc định), `gemini-3.1-flash-lite`, `gemini-3.8-flash` | Gemini OpenAI-compat (`/v1beta/openai/chat/completions`) | Stable; `max_tokens` (clamp `<= 65536`), `temperature` | Yes / Yes (`image_url`) / Yes | `https://ai.google.dev/gemini-api/docs/openai` (`2026-12-17`) |
| `gemini` | `gemini-3-flash-preview`, `gemini-4-hydrogen` | Gemini OpenAI-compat (`/v1beta/openai/chat/completions`) | Preview / Official catalog (`Q1`); `max_tokens` (clamp `<= 65536`), `temperature` | Yes / Yes (`image_url`) / Yes | `https://ai.google.dev/gemini-api/docs/openai` (`2026-12-17`) |
| `gemini` | `gemma-4-31b-it` | Gemini OpenAI-compat (`/v1beta/openai/chat/completions`) | Open weights; `max_tokens` (clamp `<= 8192`), `temperature` | Yes / **No** (chặn ảnh trước fetch) / Yes | `https://ai.google.dev/gemini-api/docs/openai` (`2026-12-17`) |
| `openai` | `gpt-4o-mini` (mặc định) | OpenAI Chat Completions (`/v1/chat/completions`) | Stable; `max_tokens` (clamp `<= 16384`), `temperature` | Yes / Yes (`image_url`) / Yes | `https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create` (`2026-12-17`) |
| `openai` | `gpt-4.1-mini`, `gpt-4.1` | OpenAI Chat Completions (`/v1/chat/completions`) | Stable; `max_tokens` (clamp `<= 32768`), `temperature` | Yes / Yes (`image_url`) / Yes | `https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create` (`2026-12-17`) |
| `custom` | Cấu hình bởi quản trị viên (`CUSTOM_API_ENDPOINT` HTTPS + `CUSTOM_API_BOUND_ENDPOINT` độc lập khớp tuyệt đối + `CUSTOM_API_KEYS`) | OpenAI-compatible Chat Completions | Disabled mặc định khi chưa cấu hình hoặc thiếu/lệch `CUSTOM_API_BOUND_ENDPOINT`; **cấm BYOK** (`Q2`) | Tùy cấu hình server (`CUSTOM_VISION_MODELS`) | Chính sách nội bộ `4.3.1A2` (`Q2`) |
| `anthropic` | *Chưa bật (`available: false`)* | Native `/v1/messages` (chờ adapter `4.3.1C`) | Từ chối `400 E_INVALID_ARG` trước charge/fetch (`RED-09e`) | Deferred → `4.3.1C` | `https://docs.anthropic.com/en/api/messages` (`2026-12-17`) |
3. **`4.3.1B` (Đã triển khai từ `48c0782`, đã review độc lập và được duyệt đưa lên PR #17):** SSE Framing, Error & Completion Integrity (`js/ai/sse-frame-decoder.js` + `js/ai/sse-stream-parser.js` + `js/ai/ai-copilot.js` + `js/ai/secret-stream-redactor.js` + `server.py`; chuẩn WHATWG CR/LF/CRLF chunk-boundary, UTF-8 byte caps cho line/event/stream/output, từ chối mọi `data:` JSON hỏng không cứu từng dòng, `completed === true` bắt buộc trước parse/exec/repair/Vision/commit, `event: error`/`payload.error`/`length`/`content_filter`/conflict thắng `[DONE]`, `stop` không dừng đọc sớm, pending EOF không hoàn tất, abort-race reader & zero token sau abort, chặn local fallback trên `upstream_stream_error` kể cả HTTP 200 0 byte trong khi giữ độc lập invariant byte đầu của `M-A2-24c`, cô lập `OVERSIZED_DATA` trên Local & Edge, chặn nội dung sau `stop`, báo lỗi khi mất kết nối trước EOF sạch, hủy nguồn trước khi nhả khóa; `12` IDs / `16` modes, `9` groups / `32` mutations + `10` CLI + `6` self-checks; chuyển đúng `9` SSE `EXPECTED_RED` sang `PASS` → `4.3.0.1` đạt `28 PASS / 7 EXPECTED_RED` [`21/3` SSE, `7/4` Chat], bảo toàn `167` mutation cũ với `7/48` ca `4.3.0.1` chuyển `ERROR → FAIL` theo bằng chứng).
4. **`4.3.1C` → `4.3.1D`:** Provider adapters native Anthropic `/v1/messages` & Local/Edge/Bridged SSE parity (`SSE-PRV-05a/b/e`, `CHAT-SSE-02`, đóng nốt `AUD-HYG-01`) → Turn-Epoch Abort & Concurrency (`CHAT-CONC-01b/02`).
5. **`4.3.2` → `4.3.3` → `4.3.4`:** Unified Execution Policy, cap-scoped `readOnly` (`CHAT-ISO-02`), `studio_generate_3d` `E_DISABLED` → Minimal Working Agent Vertical Slice (Text → Structured Tools → `CommandRegistry` → Scene → Observation → Streaming → Undo) → Legacy Consolidation (`AgentToolBridge` / nhánh STEM chết) & Basic PTT Voice.
6. **`4.4` → `4.5A` → `4.5B` → `4.5C` → `4.5D` → `4.6` → `4.6.1`:** Bảo toàn trọn vẹn Sculpt, Modeling/CAD/UV, Shader/Paint/Bake, Timeline/Rig/Physics, Video/Export/Diagnostics, Skills Sync & Exit Gate External MCP đầy đủ.
7. **`4.7` → `4.13` → `Track 5–6`:** Scene Intelligence → Realtime Voice VN/EN → Multimodal Inputs → Observation & Self-Correction → Generative 3D → Local AI Hybrid Routing → Academic Benchmark & Thesis Demo → Pro UI (`Track 5`) → Cloud Compute/SaaS (`Track 6`).

### Dependency DAG Tóm tắt

`502cc09 → 4.3.1A1 → 4.3.1A2 → 4.3.1B → 4.3.1C → 4.3.1D → 4.3.2 → 4.3.3 → 4.3.4 → 4.4 → 4.5A → 4.5B → 4.5C → 4.5D → 4.6 → 4.6.1 → 4.7 → {4.8, 4.9, 4.10} → 4.11/4.12 → 4.13 → Track 5 → Track 6`.

### Legacy Retirement Matrix (Theo Symbol — Kiểm kê từ `502cc09`)

| Legacy Symbol / Module | Current Production Caller | Replacement Capability | Target Phase | Status |
| --- | --- | --- | --- | --- |
| `queueLive('studio.setColor' / 'setEmissive' / 'applyMaterialPreset' / 'restoreMaterials' / 'setShadingMode' / 'setMatCap' / 'applyProceduralPBR')` | `copilot-exec-worker.js:911-1119` | `material.*`, `lookdev.set` (`CommandRegistry`) | `4.3.3` → `4.5B` | `LEGACY_IN_USE` |
| `queueLive('studio.addCamera' / 'applyLookDevContract' / 'setupSunLight' / 'setRenderQuality' / 'takeScreenshot' / ...)` | `copilot-exec-worker.js:1019-1036,1130` | `camera.*`, `lookdev.set`, `render.*` | `4.3.3` → `4.3.4` | `LEGACY_IN_USE` |
| `queueLive('studio.enterEditMode'..'deleteSelection' / 'editMode.*')`, `setViewportModeFacade`, `setEditSelectionModeFacade` | `copilot-exec-worker.js:1037-1047,1261-1305` | `edit.*`, `cad.*` (`CommandRegistry`) | `4.5A` | `LEGACY_IN_USE` |
| `queueLive('sculptMode.enter' / 'sculptMode.exit')` | `copilot-exec-worker.js:1318` | `sculpt.*` (`agent-sculpt-tools.js`) | `4.4` | `LEGACY_IN_USE` |
| `queueLive/Async('Modifiers.*' / 'studio.modifiers.*' / 'simplify' / 'enableAutoLOD' / 'scatter' / 'batchToInstances')` | `copilot-exec-worker.js:492,1075-1102,1275-1280` | `modifier.*`, `mesh.*`, `lod.*` | `4.5A` | `LEGACY_IN_USE` |
| `queueLive('studio.insertKeyframe'..'setBoneDisplayMode' / 'savePose' / 'playCharacterAnimation')` | `copilot-exec-worker.js:1010,1048-1084` | `anim.*`, `rig.*`, `pose.*`, `weight.*` | `4.5B`–`4.5C` | `LEGACY_IN_USE` |
| `queueLive/Async('simulationManager.setConfig' / 'ensureInit')` | `copilot-exec-worker.js:1286-1287` | `physics.*` (incl. `stop()`, joints, bake) | `4.5C` | `LEGACY_IN_USE` |
| `queueLiveAsync('studio.exportModel' / 'renderVideo' / 'recordDirectorWebM')` | `copilot-exec-worker.js:506,1024-1025` | `export.*`, `video.render` | `4.5D` | `LEGACY_IN_USE` |
| `requestAsset` / `adoptAsset` (`placePrefab`, `loadGLTF`, `addImage`, `createRealisticHuman`, `loadHumanWithAnimation`, `createHumanoidArmature`, `createRiggedMannequin`) & `listPrefabs`/`searchPrefabs` | `copilot-exec-worker.js:140-198,994-1017,1085-1086` | `asset.import`, `prefab.*`, `character.*` | `4.5C`–`4.5D` | `LEGACY_IN_USE` |
| `queueLive/Async('studio.tutor.*')` + nhánh `window.stemTutor` | `copilot-exec-worker.js:1042,1290-1301`, `ai-copilot.js:2518-2865` | Xóa nhánh STEM chết (giữ `voice-wake-router.js`) | `4.3.4` | `ORPHAN_CANDIDATE` |
| `AgentToolBridge` (`installToolCalling`, `toolCallingProxy`) | `js/app.js`, `js/ai/agent-tool-bridge.js` | Native structured tool calling + Agent Orchestrator | `4.3.3` → `4.3.4` | `LEGACY_IN_USE` |
| `copilot-runtime.js`, `copilot-exec-worker.js`, `copilot-guard.js:createSandboxScope` | `ai-copilot.js` | Structured tools + `agent-exec-worker.js` | `4.3.4` → `4.5D` | `LEGACY_IN_USE` |
| `copilot-skills.js` | `ai-copilot.js` | Progressive domain skills đồng bộ `CommandRegistry` | `4.6` → `4.7` | `LEGACY_IN_USE` |
| `studio_generate_3d` | `core.json`, `studio_mcp.py`, `mcp-endpoint.js`, `studio-bridge.js` | `E_DISABLED` tạm (`4.3.2`) → Unified Generative Pipeline (`4.11`) | `4.3.2` → `4.11` | `DEFERRED` |
| `_callMotapisAPI`, `get_motapis_keys`, `FREE_TIER_MODELS`, `MOTAPIS_*` | `0` caller production (đã gỡ khỏi `ai-copilot.js`, `server.py`, `cloud-bff.js`, `cloudflare.config.ts`) | `js/ai/ai-provider-catalog.json` + `js/ai/provider-config.js` | `4.3.1A2` | `RETIRED_IN_4.3.1A2` |
