---
name: hunger-pbr-connector
description: Kết nối Qoder agent tới Hunger 3D Studio đang chạy và thực hiện vật liệu PBR có kiểm soát qua MCP. Dùng khi người dùng yêu cầu gọi Hunger, áp kim loại/kính/sơn/da/vải, chuẩn hóa metalness/albedo/IOR, nạp texture set, chống lặp họa tiết, hoặc kiểm định LookDev; không dùng cho Blender desktop.
---

# Hunger PBR Connector

## Mục tiêu

Biến yêu cầu vật liệu thành các lệnh MCP có cấu trúc, giữ nguyên transaction/undo của Hunger và trả về bằng chứng PBR/LookDev. Không dùng `bpy`, node graph Blender, hay thực thi code tùy ý cho thao tác vật liệu chuẩn.

## Điều kiện tiên quyết

1. Hunger server đang chạy và trình duyệt Studio đã mở, cùng session với MCP.
2. Biến môi trường chỉ khi cần: `STUDIO_SERVER_URL`, `STUDIO_SESSION`, `STUDIO_TOKEN`, `HUNGER_PROJECT_ROOT`, `HUNGER_PYTHON`.
3. Không đưa token vào prompt, tài liệu, log hoặc artifact. MCP đọc `STUDIO_TOKEN` hoặc `.studio_token` tại project root.

## Luồng bắt buộc

1. **Capability guard:** gọi `studio_agent_call("scene.tree", [{"compact": true}])`. Nếu backend không khả dụng, dừng với hướng dẫn mở server/browser; không giả lập kết quả.
2. **Chọn target:** dùng `agentId` ổn định từ `scene.tree`/`scene.find`, không dùng tên object làm danh tính.
3. **Catalog:** gọi `studio_material_catalog`; chọn archetype/finish hoặc đọc `pbr-archetypes.json` trong project.
4. **Calibrate:** gọi `studio_material_calibrate`. Dừng nếu `ok:false`; ghi lại mọi cảnh báo metalness/albedo/unsupported.
5. **Apply:** gọi `studio_material_apply` một lần. Mặc định bảo toàn maps và material slot; dùng `slot_index` khi cần.
6. **Ingest (nếu có ảnh):** dùng `studio_agent_call("assets.loadTexture", [...])` cho từng ảnh, rồi `studio_material_ingest` một lần cho cả set.
7. **Validate:** gọi `studio_material_validate`; yêu cầu `ok:true`.
8. **LookDev:** chụp overview/3-4/close-up bằng `studio_capture_viewport`, kiểm tra Fresnel, relief, albedo phẳng và AgX. Không báo đạt nếu chưa xem ảnh.
9. **Regression:** kiểm tra `studio_agent_call("undo", [])` rồi `redo`, xác nhận material cũ được khôi phục đúng và không có console error.

## Quy tắc PBR cứng

- Vật liệu nguyên chất: `metalness` chỉ 0 hoặc 1. Giá trị trung gian chỉ được dùng cho mặt nạ chuyển tiếp có thật.
- Albedo dielectric: 30–240 sRGB. Không đẩy bão hòa để bù AgX.
- IOR: 1–2.5; ưu tiên IOR thay vì hạ đồng thời `specularIntensity`.
- Color map dùng sRGB; normal/roughness/metalness/AO/height dùng Non-Color.
- DirectX normal: `normalConvention:"directx"`. Glossiness: `roughnessMode:"glossiness"`.
- Không xoay UV tangent-space normal map. Với bề mặt vô hướng cần xoay tự do, dùng height → Bump.
- Giữ cảnh báo của bộ hiệu chỉnh raster cho Thin Wall, SSS và Dispersion. Kiểm tra riêng kính mỏng trên path tracer. Dùng hunger-shader-graph cho đồ thị và hunger-paint-bake cho lớp texture nếu host có các skill này.

## Skill nội bộ tương ứng

Đọc [workflow.md](references/workflow.md) để ánh xạ sáu mô-đun của bản tổng hợp sang Hunger. Với các thao tác procedural hoặc UV, ưu tiên `studio.applyProceduralPBR` và `studio.boxProjectUV` đã có thay vì tạo hệ thống mới.

## Kết quả trả về

- Target `agentId`, archetype/finish, tên material và slot đã sửa.
- Calibration issues/warnings và capability warnings.
- Validation `ok`, số checks, texture budget.
- Đường dẫn ảnh đã chụp và kết quả undo/redo.
- Những gì chưa kiểm chứng; không claim PASS chỉ từ unit test.
