# Sáu mô-đun PBR trong Hunger

| Mô-đun trong bản tổng hợp | Hunger thay thế | Điểm nối |
| --- | --- | --- |
| Version guard | Capability guard: kiểm tra API/material ở runtime | `studio.calibratePBR`, `studio.validatePBRMaterial` |
| PBR calibrator | Nhị phân metalness, albedo sRGB, IOR/specular, unsupported-feature issues | `studio_material_calibrate` |
| Archetype builder | Catalog JSON có provenance/confidence + apply một transaction | `studio_material_catalog`, `studio_material_apply` |
| Weathering/anti-tiling | Physical UV + Worker patterns + height/bump + mask metalness | `studio.boxProjectUV`, `studio.applyProceduralPBR`, `studio_material_ingest` |
| Texture ingest/baker | Correct color spaces, DirectX G invert, Glossiness invert, AO map | `assets.loadTexture`, `studio_material_ingest` |
| LookDev validator | Scalar/map/UV/budget checks + ảnh multi-zoom + AgX/Fresnel | `studio_material_validate`, `studio_capture_viewport` |

Hunger không dùng socket Principled BSDF theo chỉ số hay tên `bpy`. Mọi ánh xạ phải đi tới thuộc tính Three.js và capability thực tế. Xem `openpbr-web-map.md` trong skill `hunger-surface-pbr` của project để biết bảng ánh xạ đầy đủ.

Với đồ thị hoặc bake nhiều lớp, tra schema của `studio_shader_graph`, `studio_paint_layers` và `studio_texture_bake` trước khi chuyển sang hunger-shader-graph hoặc hunger-paint-bake.
