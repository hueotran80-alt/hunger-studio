# Add-ons SDK 1.0

## Cài và sử dụng

1. Mở **Preferences → Add-ons**, chọn **Install Grid Array example** hoặc tệp `.wbs-addon.json` cục bộ. Cài đặt chỉ ghi gói vào IndexedDB của trình duyệt hiện tại.
2. Kiểm tra tác giả, mã gói và quyền. Bấm **Enable** và xác nhận để chạy ngay và cho phép tự nạp ở các lần mở Studio sau. Chỉ bật mã đã xem và tin cậy. Tên tác giả do gói tự khai.
3. Mở **Ctrl+K → Grid Array & Auditor**. Chọn 1–6 hàng, 1–6 cột, khoảng cách và loại khối. **Generate grid** tạo cả mảng trong một bước Undo. **Refresh audit** đếm các đối tượng đã đăng ký trong Studio.
4. Mở **File → Export → Scene Manifest** hoặc tìm **Scene Manifest** trong Command Palette. Tệp JSON gồm thời điểm, số lượng, tên, loại và transform của các đối tượng.
5. **Disable** ngừng chạy và giữ cài đặt. **Reload** khởi động lại gói hiện tại. **Uninstall** yêu cầu xác nhận và xoá cả dữ liệu của gói. Muốn thay mã gói, gỡ bản cũ và duyệt lại quyền của bản mới.

Khi cần phục hồi, thêm `?addons=off` hoặc `?safemode=1` vào URL của Studio, rồi tắt hoặc gỡ tiện ích. Nếu URL đã có tham số, dùng `&addons=off`. Chế độ này bỏ tự nạp, vẫn mở được màn hình quản lý. Gói bị lỗi lúc chạy sẽ dừng và được ghi là đã tắt. Không nhập tiện ích từ tệp dự án, URL hay bản sao cài đặt.

## Tạo gói

Xem [Grid Array & Scene Auditor](../../addons/examples/grid-array-auditor.wbs-addon.json) để tham khảo một gói có cả lệnh, panel và exporter. Ví dụ tối thiểu sau có thể lưu trực tiếp thành `count.wbs-addon.json`.

```json
{
  "manifestVersion": 1,
  "sdkVersion": "1.0",
  "minStudioVersion": "0.9.0-beta.2",
  "id": "local.count",
  "name": "Count selection",
  "author": "Studio example",
  "version": "1.0.0",
  "permissions": ["scene:read", "commands:register"],
  "contributes": {
    "commands": [
      {"id":"count","labelEn":"Count selection","labelVi":"Đếm đối tượng đã chọn"}
    ]
  },
  "code": "function activate(sdk){sdk.commands.handle('count',async()=>{const items=await sdk.scene.getSelection();await sdk.ui.toast(String(items.length))})}"
}
```

- Tệp UTF-8 tối đa 320 KiB, trong đó `code` tối đa 256 KiB. Dùng `JSON.stringify({...manifest,code})` để đóng gói từ mã nguồn. Không dùng import hay URL. SDK chấp nhận `1.x`. `version`, `minStudioVersion` và `maxStudioVersion` dùng SemVer, có phân biệt prerelease. Chỉ `maxStudioVersion` được lược bỏ trong ba trường phiên bản gói và Studio.
- ID gồm 2–4 phần, mỗi phần dài 2–32 ký tự, bắt đầu bằng chữ thường, sau đó cho phép chữ thường, số, `_` và `-`. ID lệnh và bảng dùng một phần tối đa 48 ký tự. Tránh tên dành riêng như `core`, `agent` và `constructor`.
- Định nghĩa `function activate(sdk)` hoặc `async function activate(sdk)`. Đăng ký đủ và đúng các handler khai báo trong `contributes` trước khi hàm trả về. Mỗi `handle` trả về hàm huỷ đăng ký nội bộ. `deactivate()` là tuỳ chọn, chỉ để dọn tài nguyên Worker khi tắt bình thường. Studio tự dọn tài nguyên phía host kể cả khi Worker treo.
- SDK cung cấp `addonId`, `studioVersion`, `sdkVersion`, `language` (en/vi), `permissions`, `ui.toast(message,level)` và `log.info/warn/error(...args)`. Dùng `await` cho RPC. Chỉ gửi dữ liệu JSON hữu hạn, không có vòng tham chiếu. Chỉ kết quả xuất nhị phân được trả `Uint8Array`.

## Quyền và API

| Quyền | Phạm vi |
| --- | --- |
| `commands:register` | Tối đa 16 lệnh. `sdk.commands.handle(id,fn)`. Lệnh mang tên `addon.<id gói>.<id lệnh>` và không nhận tham số ứng dụng. |
| `scene:read` | `sdk.scene.listObjects()`, `getSelection()` trả bản sao đối tượng trong danh sách Studio. `scene.tree`, `scene.find`, `scene.info` cho phép xem chi tiết nút con. |
| `scene:write` | Trong lệnh hoặc nút của panel, gọi `object.create`, `object.transform`, `scene.rename`. Chỉ host được mở và kết thúc giao dịch. |
| `scene:destructive` | Cần thêm `scene:write`. `scene.delete` nhận đúng một agentId. `scene.clear` không có đối số. Mỗi lần gọi đều cần người dùng xác nhận trong hộp thoại của Studio. |
| `ui:panel` | Tối đa 4 bảng. `sdk.panels.handle(id,{render,onAction})`. Mở từ lệnh bằng `await sdk.panels.open(id)`. |
| `exporters:register` | Tối đa 4 định dạng riêng. `sdk.exporters.handle(format,fn)` nhận `{selectionOnly}`. Không ghi đè định dạng hoặc đuôi tệp đã đăng ký. |
| `storage:addon` | `sdk.storage.get(key)`, `set(key,value)`, `remove(key)` và `clear()`. Dữ liệu JSON riêng tối đa 1 MiB mỗi gói. Dữ liệu này nằm ngoài lịch sử Undo của cảnh. |

`sdk.scene.call(toolId,args=[],{timeoutMs}={})` trả dữ liệu kết quả hoặc từ chối Promise. Các công cụ Cloud, mã động của Studio, MCP, lịch sử Undo và renderer không nằm trong danh sách này.

```js
sdk.commands.handle('pair', () =>
  sdk.scene.transaction('Pair', async () => {
    for (const x of [-1, 1]) {
      await sdk.scene.call('object.create', [{type:'cube',position:[x,0,0]}])
    }
  })
)
```

Mỗi thao tác ghi thành công có một Undo. Đặt tên trước lần ghi đầu bằng `transaction(label,fn)` hoặc `batch(label,[{tool,args}])`. Nếu một RPC bị từ chối hoặc callback giao dịch lỗi, host huỷ toàn bộ thay đổi của thao tác, kể cả khi add-on bắt lỗi. Studio từ chối xen vào giao dịch của người khác. Người dùng từ chối xoá có thể tiếp tục dùng tiện ích.

### Bảng khai báo

`render(state)` trả `{controls:[...]}`. `onAction(actionId,values)` có thể trả cấu hình mới. Tối đa 64 control và 64 KiB cho một bảng. Dùng `label` văn bản cho mọi control trừ `divider`. Dùng `id` riêng cho trường nhập và `actionId` riêng cho nút.

| Loại | Dữ liệu |
| --- | --- |
| `section`, `divider`, `stat` | Tiêu đề, vạch phân cách hoặc số liệu `value` dạng số hay chữ |
| `number`, `slider` | `min`, `max`, `step` dương và `value` trong khoảng |
| `select` | `options:[{label,value}]` với giá trị chuỗi duy nhất và `value` hợp lệ |
| `toggle`, `color`, `text` | Boolean, màu `#rrggbb` hoặc chuỗi với `maxLength` từ 1 đến 200 |
| `button` | `actionId` và `variant` tuỳ chọn `primary`, `secondary` hoặc `danger` |

### Xuất tệp

Khai báo `format`, `label`, `extensions`, `mimeType`, `binary`. Trả `{filename,content}`. Host làm sạch tên và gắn đuôi đầu tiên. JSON, CSV và văn bản dùng `application/json`, `text/csv`, `text/plain` với đuôi tương ứng và tối đa 16 MiB. Dữ liệu riêng dùng `application/octet-stream`, `binary:true`, đuôi `.bin` hoặc dạng `.mesh.bin`, tối đa 32 MiB. Đặt tên riêng như `scene-manifest.json` để tránh chiếm đuôi chung. Chỉ host thực hiện tải xuống.

## Giới hạn và kiểm chứng

- Tối đa 4 tiện ích hoạt động. Mỗi gói có một Worker và một thao tác đang chạy. Khởi động tối đa 5 giây, tác vụ 20 giây, dọn dẹp 1,5 giây. Giới hạn 60 RPC/giây, 120 lần gọi công cụ cảnh mỗi thao tác và 8 MiB cho thông điệp thường.
- Studio kiểm tra chính sách của tệp Worker trước khi khởi chạy. Chỉ tệp Worker riêng được dùng để thực thi mã gói. Lớp trung gian cấp quyền theo từng yêu cầu. Worker bị chặn truy cập mạng, DOM và kho dữ liệu trực tiếp. Tách Worker không đặt được trần RAM cứng, vì vậy chỉ cài mã tin cậy. Không đưa thông tin bí mật vào gói hoặc log.
- Lúc khởi động thông thường, khi chưa bật gói nào Studio không tải manager hay Worker. Khi có gói đã bật, Layout đợi khung hình đầu và công cụ cảnh rồi nạp lúc rảnh. Trang Motion không tự khởi chạy SDK.
- Chạy `npm run ui:static`, `npm run check:ui`, `node --import ./tests/three-resolve-hooks.mjs tests/test_track55_addons_sdk.mjs`, `node tests/test_track55_mutations.mjs`, `node tests/test_track55_addons_browser.mjs dev`, `npm run build`, `node tests/test_track55_addons_browser.mjs dist`. Kiểm tra dev/dist chạy với hồ sơ Chromium tạm. Tuỳ chọn `--light` dùng cảnh thật trong fixture không khởi động viewport. `--cool` dừng vẽ sau khung hình đầu, chỉ dùng để kiểm tra chức năng. Không suy ra hiệu năng GPU từ hai chế độ này.
- Giữ `dist/` đã build trên 5.4 làm đối chứng. Từ mã cần thử, đo A/B khi máy đủ mát bằng `npm run bench:compare -- startup 16 --real-gpu --layout-only --with-addon` theo [quy trình tự dọn bản dựng](VIEWPORT_AND_UI.md#kiểm-tra-trên-máy-phát-triển). Cả hai phía dùng hồ sơ mới. Chỉ bản đang thử có ví dụ được bật trong IndexedDB. Kiểm tra gói thực sự hoạt động và thời điểm bắt đầu tải sau khung hình đầu, sau đó đối chiếu pointerdown, P95 của 60 khoảng khung hình và thời gian hoàn tất GPU với ngưỡng 100 / 33,3 / 1.500 ms.
