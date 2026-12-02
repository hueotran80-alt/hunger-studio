# Hunger PBR Plugin

Plugin nguồn kết nối Qoder agent tới **Hunger 3D Studio web-native** qua MCP stdio. Plugin không phải add-on Blender desktop và không chứa token.

## Thành phần

- MCP server `hunger-studio`: chạy `studio_mcp.py` của project.
- Skill `hunger-pbr-connector`: quy trình PBR có cấu trúc, capability guard và LookDev QA.
- Tool bổ sung: `studio_material_catalog`, `studio_material_calibrate`, `studio_material_apply`, `studio_material_validate`, `studio_material_ingest`.

## Chuẩn bị

1. Mở project `web-blender-studio`.
2. Chạy `.venv/bin/python server.py`.
3. Mở `http://127.0.0.1:8080/` trong trình duyệt và đợi badge CLI/MCP sẵn sàng.
4. Kiểm tra nhanh: `.venv/bin/python studio-cli.py status` phải báo `Connected Browsers: 1`.

Nếu server dùng token, đặt `STUDIO_TOKEN` trong môi trường của Qoder. Nếu không đặt, MCP tự đọc `.studio_token` tại project root. `STUDIO_SERVER_URL` mặc định là `http://127.0.0.1:8080`; `STUDIO_SESSION` mặc định là `default`.

Launcher tìm project từ `HUNGER_PROJECT_ROOT`, thư mục làm việc hiện tại, rồi vị trí plugin. Đặt `HUNGER_PYTHON` nếu muốn chọn interpreter khác; mặc định launcher ưu tiên `.venv` của project.

## Trạng thái

- Đây là **plugin source**, chưa cài đặt/enable trong Qoder.
- Chưa tạo ZIP phân phối.
- Khi cài, Qoder sẽ khởi chạy MCP; cần mở Studio browser để bridge có đích đến.

## Kiểm chứng

```bash
.venv/bin/python -m py_compile studio_mcp.py plugins/hunger-pbr/bin/hunger_mcp.py
.venv/bin/python studio-cli.py status
.venv/bin/python studio-cli.py agent scene.tree --args '[{"compact":true}]'
```

Không commit token, `.studio_token`, cloud config, log hoặc cache vào plugin.
