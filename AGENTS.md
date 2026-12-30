# Workspace Rules — Web Blender Studio (`v0.9.0-beta.2`)

## 1. Lệnh Kiểm chứng Chuẩn
- **Sync tài liệu (bắt buộc cuối phiên):** `npm run check:docs`
- **Test JS cần Three.js addons:** `node --import ./tests/three-resolve-hooks.mjs tests/<file>.mjs`
- **Test Python:** `.venv/bin/python -m unittest tests/test_security.py` | **Nhanh:** `npm run test:fast`

## 2. Định vị & Bản quyền Nghiêm ngặt (Phương án B)
- **Sản phẩm.** Web 3D DCC thương mại, `All Rights Reserved`, không xuất source map prod. Repo công khai theo quyết định chủ dự án. Quyền xem mã trên GitHub không thay đổi giấy phép. Chế độ miễn phí giữ nguyên đến khi có quyết định mới.
- **Dữ liệu.** Mặc định tính toán 3D trên trình duyệt (WASM + WebGPU + WebCodecs, GPU server = \$0), 1 Backend SaaS trên Cloudflare Edge. Chuyển đổi tệp `.blend` qua máy chủ là tùy chọn có xác nhận riêng từng tệp. Đọc [phạm vi bảo toàn dữ liệu](docs/MODEL_FIDELITY.md) trước khi thay đổi đường nhập, xuất hay nhúng.
- **Giấy phép:** **0% GPL / AGPL** (cấm nhúng Blender/CGAL). Lõi chỉ dùng **MIT / Apache-2.0 / BSD-3-Clause**. Hai bộ nạp **`OpenCASCADE.js` (IGES) và `occt-wasm` (STEP/B-Rep)** có OCCT (`LGPL-2.1` + OCCT Exception), chỉ chạy dưới dạng `.wasm` nguyên bản **cô lập trong standalone Web Worker** (lazy-load, `postMessage` thuần, không link tĩnh) + attribution ở [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md).

## 3. Lộ trình 6 Track Dọc (1-Track-Only — Không dàn trải)
Chi tiết kiến trúc & `KEEP/REPLACE/REMOVE` xem [`docs/ARCHITECTURE_FLOW.md`](docs/ARCHITECTURE_FLOW.md) và [`roadmap_web_saas.md`](roadmap_web_saas.md):
- **Track 0:** Dọn nền & kiểm soát (Harness² + Obsidian, xóa STEM & Python `cloud/`/`hunyuan`/`mocap_engine` trùng, gỡ ~500 MB non-CC0, vá P0 bảo mật/Docker/LICENSE, cầu nối Command Registry ~200L).
- **Track 1:** Video-to-Mocap → `@pixiv/three-vrm` + 1 đường `mocap_kernel.wasm` → Timeline/NLA → Export GLB/BVH/MP4.
- **Track 2:** Modeling/CAD/Sculpt/UV (`Manifold-3D`, `OpenSubdiv`, `xatlas`, `meshoptimizer`, `AssimpJS`, lazy `OpenCASCADE.js` Worker, `mesh_kernel` gọn).
- **Track 3:** PBR/Render (`Three.js WebGPURenderer + TSL`, vá WebGPU Wavefront/SVGF/Bake, Video 4K, Embed, 100% CI).
- **Track 4:** Thu gọn AI chat trong app + 1 External MCP Server chuẩn + bộ `.agents/skills/`.
- **Track 5:** Pro UI chuẩn Blender/Maya (`React + TS + Zustand + Radix + Dockview`) + Add-ons SDK. Bật Billing GA cần phê duyệt riêng.

## 4. Kỷ luật Harness², Obsidian Memory & Tiết kiệm Token
1. **Triết lý code:** *"Tốn token cho nghĩ & test; code càng đơn giản, ngắn gọn càng tốt."* File mã tự viết mới/tách `<= 500` dòng. Mã bên thứ ba phải giữ nguồn, giấy phép và cách tái tạo. Xóa code chết/trùng trước khi thêm; **không vá mục `REPLACE`/`REMOVE`** trong [`AUDIT.md`](AUDIT.md) trừ khi được yêu cầu.
2. **Obsidian Zero-Memory-Loss:** Đầu phiên đọc `/Users/trantuan/Documents/ObsidianVault/00_MEMORY_ROUTER.md` -> `02_Projects/Web_Blender_Studio/{00_Overview,01_Subsystems_Map,03_Harness2_Lessons,02_Session_Logs}.md` (kết hợp hook `SessionStart` tại `.agents/hooks.json`). Không copy bảng đếm `AUDIT.md` và không lưu secret vào Vault.
3. **Harness² Loop:** `Propose` thay đổi nhỏ nhất -> `Probe` bằng test/lệnh headless thật -> `Compose` kết quả đã xác minh; ghi bài học bền vững vào `03_Harness2_Lessons.md`.
4. **Monolith & Subagent Guard:** Cấm đọc tràn file `> 500` dòng (luôn `grep` + đọc đúng khoảng dòng). Làm trực tiếp trong 1 Track; chỉ gọi `research` subagent khi khảo sát chéo `> 5` file; ưu tiên `Model: "flash"` cho `browser`/tác vụ đọc nhẹ. Dùng `.agents/skills/hunger-harness-governor/SKILL.md` khi cần quy trình đầy đủ.
5. **Chốt phiên bắt buộc:** Cập nhật `## 0. Session Checkpoint` & `## 1. Bộ đếm` trong [`AUDIT.md`](AUDIT.md) (đóng `[x]` chỉ khi có ngày + lệnh + `PASS`), cập nhật Obsidian `02_Session_Logs.md` (`ADD/UPDATE/NOOP`), và chạy **`npm run check:docs`** thoát mã `0`. Cấm tạo file rời trong `audit/reports/`.
