# Track 5.0–5.2 · Viewport và giao diện

## Giới hạn an toàn sau sự cố Metal ngày 25/12/2026

Trên Intel Iris Plus 645, macOS ghi nhận GPU Reset lúc 00:13:06, 00:28:16 và 00:35:25. Lượt cuối báo Metal timeout rồi WindowServer mất phản hồi. Chưa xác định được lệnh GPU gây treo. Không lặp lại tải 4K trên máy này. PNG hoàn chỉnh không đủ chứng minh máy ổn định.

- Đã bỏ thử nghiệm gửi hai tile trước khi chờ GPU. Đường path tracing WebGPU trên macOS với GPU tích hợp Intel hoặc chưa nhận diện được từ chối khung nội bộ trên 2²¹ pixel trước khi tạo đích xuất. Đây là giới hạn phòng ngừa, chưa chứng minh các khung nhỏ an toàn. Auto của ảnh tĩnh chuyển sang Rust theo cơ chế hiện có và giữ kích thước yêu cầu. Video kiểm tra cùng giới hạn ở kích thước dựng nội bộ trước khi mã hóa. Khi WebGPU mất hoặc không khởi tạo được, video chỉ có thể chuyển sang Rust nếu mỗi chiều ≤ 1920 và tổng số điểm ảnh ≤ 1920 × 1080. Chọn tỉ lệ hoặc chế độ phóng ảnh là thao tác chủ động. Không dùng giới hạn này cho viewport.
- Kiểm tra không cấp phát bằng `node --import ./tests/three-resolve-hooks.mjs --test tests/test_track50_adapter.mjs tests/test_svgf_decoupled.mjs`. Kiểm tra giao diện với `node tests/test_track50_ui_safety_browser.mjs --software --mutations`. Không dùng SwiftShader đo tốc độ GPU.
- Đọc PNG có sẵn bằng `node tests/report_track50_uhd.mjs bench_out/track5/fix/{uhd128,new51}/webgpu32.png`. Tần số cao gồm tín hiệu chi tiết lẫn nhiễu. Chỉ so cùng camera, lưới, ánh sáng, số mẫu và kích thước. Ảnh new51 thuộc bản thử trước giới hạn và trước lọc điểm sáng cô lập.
- Trên máy kiểm thử tương thích, kiểm tra cả nhật ký reset GPU và thời gian của nhiều lượt đảo thứ tự, dùng TRACK50_PROGRESS=1 để kiểm tra cả preview. Dừng khi gặp reset hoặc mất thiết bị.

## Kiểm tra trên máy phát triển

Chạy từng bài riêng, sau khi hoàn tất `npm run build`. Các ảnh và kết quả cục bộ nằm trong `bench_out/track5`, ngoài bản phát hành.

- `node tests/test_track51_preview.mjs` mở Layout trên dev và dist, áp dụng từng theme qua UserPreferences, kiểm tra kích thước, độ tương phản nhãn camera, các nút và các lựa chọn xuất. Mở `preview/index.html` để xem ảnh thật ở 1280×720, 860×720 và 390×844. Lệnh này kiểm tra tham số gửi từ hộp thoại PNG và video. Dùng hai lệnh dưới để kiểm tra GPU và tệp đầu ra.
- Chỉ trên máy kiểm thử phù hợp, dùng nhãn mới để giữ ảnh gốc. `TRACK50_UHD=1 TRACK50_SEGMENTS=128 node tests/test_track50_quality.mjs dist candidate webgpu 32` chạy thật trên GPU, đòi hỏi cả kích thước nội bộ và PNG đều 3840×2160 và tắt phóng ảnh. Ảnh trong `fix/uhd128/webgpu32.png`. Xem ở 100%, chú ý phần kính, viền kim loại và các đường thẳng. Độ phân giải, mật độ lưới và số mẫu ảnh hưởng tới ba loại sai số khác nhau. Bài hồi quy 192×128 chỉ dùng để đối chiếu nhanh cùng cấu hình.
- `REQUIRE_NO_SKIPS=1 node tests/test_track3_video_4k.mjs` kiểm tra video gốc, chế độ phóng, chuyển động và màu. Ghi cả độ phân giải dựng và độ phân giải mã hóa.
- `TRACK50_BACKEND=python TRACK50_VARY_INPUT=1 TRACK50_PAIRS=12 node tests/bench_track50.mjs phases` thu mốc khởi động trên máy chủ thật. Các mốc là thời gian trôi qua, có thể gồm chờ lịch chạy. Muốn kết luận nhanh hơn phải truyền thêm thư mục dist đối chứng và đọc chênh lệch theo cặp bằng `tests/report_track50.mjs`.
- `TRACK50_DENSITY=2 node tests/bench_track50_heavy.mjs dense /absolute/path/to/reference-dist dist 12` đo 192 mesh dùng chung hình học. Đo cả ảnh phục hồi và thời gian hàng đợi. Dùng `node tests/test_track50_shadow.mjs /absolute/path/to/reference-dist` để bắt lỗi xảy ra trong lúc xoay trước khi chụp tĩnh.

## Phạm vi giao diện

Giữ bốn theme, ba mật độ, font hệ thống và preference hiện tại. Dùng các biến lớp hiển thị trong `css/design-tokens.css` cho dock, popover, modal và toast. Chỉ các thành phần đã chuyển mới dùng các biến này. Z-index cục bộ của từng nhóm vẫn phụ thuộc stacking context. Kiểm tra bằng ảnh và thao tác trước khi thay toàn bộ.

### Track 5.2 · Phát triển và kiểm tra nhẹ

- Chạy Python ở 127.0.0.1:8080 rồi `npm run dev`. Vite xử lý TSX trực tiếp, chuyển /api và WebSocket /api/bridge/ws về backend. StudioBridge cục bộ vẫn mở WebSocket bằng cổng wsPort nhận từ /api/status. Không bật truy cập mạng LAN.
- Bản Python tĩnh và các suite cũ dùng `js/ui/shell.generated.js` do `npm ci` tạo qua prepare. Sau khi chỉnh TSX, chạy `npm run ui:static` trước khi thử bằng Python thuần. Không commit tệp sinh. Bản production dùng `npm run build`, tải một chunk giao diện khi mở tùy chỉnh, tìm lệnh hoặc có thông báo. Vite tạo DEPENDENCY_LICENSES.md trong dist.
- `npm run check:ui` kiểm tra kiểu. Chạy tuần tự `node tests/test_track52_shell.mjs dev`, `node tests/test_track52_shell.mjs dist` và `NO_SHOTS=1 node tests/test_track52_shell.mjs vite`. Các lệnh dùng Chromium SwiftShader, profile tạm và Python không nhận khóa nhà cung cấp. Kiểm tra mở menu, phím tắt, theme, hủy và xác nhận thao tác, giữ nguyên canvas cùng vật thể đang chọn. Gallery ở `bench_out/track5/shell/index.html`. Dùng `node tests/test_track51_preview.mjs --screens-only` để cập nhật gallery bố cục mà không mở điều khiển render.
- React chỉ sở hữu các bề mặt mới. Zustand theo dõi UserPreferences trong lúc mở bảng. CommandRegistry, lịch sử và dữ liệu dự án vẫn có một nguồn duy nhất. Dialog dùng lớp trên cùng của trình duyệt với Radix FocusScope và Tabs. Thông báo dùng DOM riêng trong hộp thoại đang hoạt động hoặc trong body. Thông báo vẫn hoạt động khi tải React thất bại. Cửa sổ xác nhận không phụ thuộc tải React. Menu cũ và bảng ánh sáng giữ các nút đã có listener. Dockview thuộc 5.3.
- Khi xem số đo tải trang, phân biệt tải module với tốc độ vẽ. SwiftShader không đo được hiệu năng của Intel Metal. Không dùng log cũ để nghiệm thu bản mới.

### Kiểm tra tương tác frontend (5.2)

Sau khi build, chạy lần lượt `node tests/test_track52_frontend.mjs dev` và `node tests/test_track52_frontend.mjs dist`. Cả hai mở Chromium với SwiftShader và server Python tại máy, vùng nội dung 1265 × 713.

- Motion mở video mà chưa tải bộ xử lý chuyển động WASM và trình soạn thảo. Kiểm tra điểm ảnh khi vẽ khớp xương đầu tiên và khi tắt lớp xương. Yêu cầu gán chuyển động bị hủy trong lúc tải WASM phải dừng trước khi sửa cảnh.
- Khi chuyển từ Motion sang một workspace chưa tải xong rồi quay lại, chỉ lựa chọn cuối được cập nhật tab, dock và tuỳ chỉnh đã lưu.
- Timeline ẩn phải tránh dựng lại hàng khi đổi đối tượng. Khi mở lại phải có dữ liệu và đúng khung hình. Cột số dòng của editor giữ nguyên khi sửa chữ trên cùng dòng.
- Với 24 lượt kéo mô phỏng, mỗi lượt gồm 12 sự kiện di chuyển, kiểm tra số lần tính lại kích thước và đối chiếu kích thước renderer với vùng vẽ sau khi thả. P95 ở đây chỉ đo phần đồng bộ trong lượt phát sự kiện. Phần hiển thị sau đó, độ trễ nhập liệu thực tế và P95 của 60 khung đầu được đo riêng.
- Kiểm tra mất tiêu điểm khi đang kéo sidebar, kéo vách ngăn trong vùng chia đôi và khi đang giữ chuột giữa trên canvas. Xác nhận Graph Editor vừa khít khung mới và không còn lỗi giải phóng con trỏ. Luôn kiểm tra cả lỗi trang vì lỗi từ listener có thể không truyền tới bên gọi `dispatchEvent`.

- Kiểm tra tải theo nhu cầu của Shader Editor, Cloud và Video bằng cả tài nguyên mạng lẫn thao tác mở thật. Khôi phục Shader từ vùng chia về dock phải giữ đúng một editor. Liên kết trả về từ Cloud phải mở đúng bảng.

- Để thử lỗi tải workspace, chặn đúng chunk Sculpt rồi mở lại sau khi bỏ chặn. Kiểm tra Motion trước thao tác này để tránh tính nhầm yêu cầu tải do người dùng. Chờ sự kiện seeked thật. Chỉ thay thế suy luận MediaPipe bằng lời hứa trả muộn sau nút Hủy hoặc đổi nguồn.
- `npm run test:ui50:mutations` dùng SwiftShader, chỉ thay phản hồi HTTP trong trang thử. 24 ca gốc và 6 ca bổ sung cần đúng lỗi dự kiến. Kiểm tra dev và dist chạy theo hai lệnh test:browser và test:dist. CI chạy mutation trên PR.
- Trong Layout mặc định, Scripting là tab đang mở. Motion hoãn editor đến lần chuyển workspace. Các modifier đồng bộ cần kernel đã khởi tạo nên tải lần lượt trong thời gian rảnh có hạn chờ. Cache ánh sáng không tải khi bật tiết kiệm dữ liệu hoặc kết nối 2G/3G đã được nhận diện. Kiểm tra phiên bản, hash và số byte khi chạy test adapter.

- Khi mở Layout, kiểm tra kết nối mocap chỉ cần phép thử khả năng trình duyệt. Tải bộ phân tích video khi Analyze và kiểm tra lại phiên sau khi tải. Bộ đóng gói cảnh Rust được nạp khi bake. Kiểm tra hủy ngay lần đầu và bake thật không áp vật liệu trong `tests/test_track52_frontend.mjs`.

### Đo khởi động nhẹ trên Chromium

Giữ bản dist đối chứng trước khi build. Để đo riêng frontend, đặt cả hai bản ngoài dist của repo và truyền đường dẫn bản thử qua CANDIDATE_DIST, tránh dùng .dist-gzip chỉ cho một bên. Chạy tuần tự, tránh chạy build hoặc test khác cùng lúc.

```sh
node tests/bench_track52_startup.mjs /absolute/path/to/reference-dist 16 > bench_out/track5/startup.jsonl
node tests/report_track50.mjs bench_out/track5/startup.jsonl
```

Thêm `--layout-only` để chỉ đo Layout. Dùng `STARTUP_DELAYS=350,80,200,350,600,900` với 24 cặp để lấy 8 cặp ở 350 ms và 4 cặp mỗi mốc còn lại. Mốc này là thời gian hẹn gửi sự kiện sau tín hiệu menu sẵn sàng, không phải độ trễ đo được. Đọc thêm `actualDelay` từ timestamp sự kiện.

Mỗi cặp dùng hai hồ sơ Chromium mới, cùng workspace, cùng thời điểm hẹn bấm. Đảo thứ tự theo từng mốc. Máy chủ Python giữ bộ nhớ đệm trong cùng đợt. Chế độ SwiftShader chỉ phục vụ phép so sánh phần mềm. Dùng cặp phiên làm đơn vị thống kê. Kiểm đủ 4 phiên mỗi vòng hoặc 2 phiên nếu chỉ đo Layout.

Loại kết quả dùng `--cpu-composite` trước đây, kể cả `vs-main.jsonl` của cả Layout và Motion. Với cấu hình này Chromium có thể báo hàng đợi GPU đã xong nhưng ảnh chỉ còn các nút và nền. Sau cửa sổ đo, kiểm tra vùng giữa canvas tách khỏi menu ở từng lượt. Điều này xác nhận cảnh xuất hiện ở cuối lượt, không chứng minh từng khung đầu đều hiển thị.

Giữ menu mở đến hết lần đo để tránh trộn thao tác đóng mô phỏng vào 60 khung đầu. Trên macOS, nghỉ tối thiểu 4 giây giữa các phiên và kiểm tra giới hạn CPU. Cờ `--warm` chạy thêm một lần mở trước khi đo, tắt cache HTTP cho cả hai lần và chỉ dùng để chẩn đoán. Không gộp mẫu có cấu hình khác nhau.

- `input` đo đến lúc nhận pointerdown, `open` đến lúc DOM mở menu, `press` đến hai callback rAF có menu. `pointer` do Event Timing của Chromium báo, có thể thiếu dưới ngưỡng 16 ms. Khi có first-input, chỉ nhận pointerdown trùng thời điểm. Không thay mẫu thiếu bằng 0. Hai callback rAF không chứng minh pixel đã xuất hiện trên màn hình.
- `p95` là khoảng thứ 57 sau khi sắp 60 khoảng rAF đầu. Đọc cùng `draw` (gửi khung 3D đầu), `gpu` (hoàn tất lệnh đã gửi) và tổng thời gian. Không coi 60 khoảng rAF là 60 khung 3D khác nhau.
- `callback95` dùng thời điểm thực thi callback thay vì timestamp do rAF cung cấp. `afterInput` tính từ lúc nhận sự kiện đến lúc DOM mở menu. `frameWait` là ước lượng phần còn lại từ Event Timing, có sai số lượng tử hóa và có thể gồm cả công việc của ứng dụng.
- `adapter` chỉ là thời gian chờ requestAdapter. Xem cả `engineToLighting`, bao gồm chờ thiết bị và đăng ký vật liệu, vì cùng một khoảng chờ có thể rơi vào các giai đoạn khác nhau.
- Mốc nav chỉ cho biết menu bắt đầu nhận sự kiện. Mốc draw dùng onAfterRender của cả hai bản, gpu dùng hàng đợi WebGPU. Đọc trung vị chênh lệch theo cặp cùng khoảng bootstrap 95% phân tầng theo thời điểm bấm, P90, cực đại và số lượt thắng/thua. Khoảng chứa 0 chưa đủ kết luận cải thiện hoặc tương đương.

### Layout SwiftShader ngày 25/12/2026

Chromium SwiftShader, 1265×713, DPR 1, máy chủ Python hiện tại, hai bản dist ngoài kho cùng chính sách gzip. Hồ sơ mới mỗi lượt, không chồng phiên. So với main@b23c891, bản cuối index-BRYIHIcP có 8 cặp hẹn ở 350 ms (4 AB, 4 BA). Mỗi lượt xác thực vùng giữa viewport sau đo. Cả 16 lượt bắt đầu với giới hạn CPU 100%, 8 lượt main kết thúc ở 87–94%, bản mới 100%. Giữ nguyên từng lượt. Không suy rộng sang Metal.

| Trung vị, ms | main | Bản cuối | Trung vị chênh theo cặp, bootstrap 95% |
|---|---:|---:|---:|
| Thời điểm bấm sau tín hiệu menu | 351,76 | 352,39 | −0,01 [−1,61, +0,75] |
| Mở menu trong DOM | 27,46 | 1,92 | −17,91 [−66,43, −3,72] |
| Event Timing pointerdown | 1876 | 708 | −1216 [−1304, −1128] |
| Hai callback rAF sau mở menu | 550,85 | 376,88 | −173,97 [−1412,25, +163,62] |
| P95 của 60 khoảng rAF | 166,66 | 124,99 | −58,33 [−133,33, −16,66] |
| Chờ adapter WebGPU | 2705,96 | 1241,35 | −1447,36 [−1571,24, −1372,36] |
| Hàng đợi hoàn tất khung 3D đầu | 5885,5 | 2807 | −3043,5 [−3277, −2951] |

Event Timing giảm 8/8, tối đa 2000 → 784 ms. P95 giảm 7/8. Hai callback rAF giảm 6/8, khoảng vẫn chứa 0. Cả hai phiên bản đều có Event Timing kết thúc trước lần gửi khung cảnh đầu tiên. JS đã giải nén 6.658.263 → 6.391.274 byte. Không dùng kích thước này làm lưu lượng mạng. Chưa đạt phản hồi tức thì. Kiểm chứng lại trên GPU thật khi được phép.

Đối chứng cục bộ trong bench_out/track5/frontend, mỗi bộ có .jsonl và .log.

- final-main350 là bản cuối. Dùng STARTUP_DELAYS=350, 8 cặp và --layout-only. Tính cả thời gian đọc tọa độ nút vào lúc hẹn bấm.
- visible-main có 24 cặp, 5 mốc trên bản trung gian trước khi tách mocap-support.js. Event Timing 1776 → 708 ms, giảm ở cả 24 cặp, nhưng thời điểm bấm lệch theo cặp +22 ms. Không gộp với số đã căn giờ.
- aligned-main350 và aligned-before350 đo cùng bản trung gian sau khi căn giờ. So main 1888 → 712 ms. So với chính Track 5 đầu phiên 1688 → 728 ms, mở DOM 1,75 → 1,73 ms và chờ adapter 2286 → 1299 ms. Mỗi so sánh có 8 cặp.
- Thử tách hiệu ứng CSS trên cùng cảnh cho thấy chi phí vẽ nền, đổ bóng và lớp kéo thả ẩn ảnh hưởng lớn khi khởi động SwiftShader. Chỉ tạo hộp bố cục cho lớp này lúc kéo. Không giảm độ phân giải hay chất lượng bóng 3D. Bỏ thử nghiệm vẽ trước ngoài màn hình vì không chứng minh cải thiện Event Timing và kéo dài thời gian hoàn tất khung đầu ở 6/8 cặp.

Chỉ xem xét merge sau khi hoàn tất Track 5. Chưa bật billing hoặc thay đổi môi trường triển khai.

### Kiểm chứng Layout trên GPU thật

Dùng Chrome có cửa sổ, cấu hình bảo vệ mặc định và hồ sơ tạm. Cả hai bản dist đặt ngoài thư mục dist đang phục vụ, dùng chung server.py. Cấu hình SwiftShader vẫn là mặc định nếu không chọn GPU thật. Không chạy các lệnh này đồng thời.

```sh
mkdir -p bench_out/track5/perf/check
export CANDIDATE_DIST=/absolute/path/to/candidate-dist
STARTUP_DELAYS=350,80,200,600,900 node tests/bench_track52_startup.mjs /absolute/path/to/reference-dist 10 --layout-only --real-gpu > bench_out/track5/perf/check/comparison.jsonl
node tests/report_track50.mjs bench_out/track5/perf/check/comparison.jsonl
node tests/test_track52_startup_paths.mjs "$CANDIDATE_DIST"
node --import ./tests/three-resolve-hooks.mjs tests/test_track52_edit_entry.mjs
```

- Mỗi lượt ghi tên bundle, GPU, browser, thời điểm bấm thật và kiểm tra vùng giữa viewport. Không ghép các bản build, loại GPU hay tập dữ liệu thiếu cặp. Nghỉ ít nhất tám giây giữa các phiên GPU thật và chờ macOS hết giới hạn CPU. Dừng khi có áp lực bộ nhớ.
- Kiểm tra ảnh sớm ở một phiên riêng vì chụp ảnh có thể làm sai benchmark. Mốc chụp xong là cận trên của thời gian có ảnh. Hàng đợi GPU hoàn tất riêng lẻ không chứng minh ảnh đã hiện.
- Thử mở ở nền và chuyển sang nền trước khung đầu. Xác nhận Agent, đúng một kết nối WebSocket và có khung hình sau khi quay lại. Nếu chờ khung đầu khi document.hidden, trình duyệt có thể hoãn rAF vô thời hạn.
- Mesh trên 12.000 tam giác chờ kernel khi chuyển chế độ qua UI, workspace hoặc Agent. Đổi lựa chọn hoặc hủy phải vô hiệu hóa yêu cầu cũ. Phép thử dùng lưới 12.168 tam giác và đếm lời gọi thành công tới mesh_kernel_weld. API script enter() vẫn đồng bộ và có thể dùng JS khi WASM chưa sẵn sàng.

#### Hiệu đính số liệu cũ

Bộ 63 lượt headless có 6.374.743 byte JavaScript cho bản thử. Bản index-mMwWrMlw.js có 6.374.806 byte, chỉ được đo 3 cặp kiểm tra nhanh trong bộ verify-final-sanity-350. Không gộp hai bộ. Một lượt P95 33,33 ms vượt ngưỡng 33,3 ms. Không làm tròn để tính đạt.

## Track 5.3 · Hybrid Dockview (1C), Progressive React (2C) & Keymap (3C)

Triển khai local trên `feat/track5-ui-safety` @ `b23c891` (chưa merge/push, 25/12/2026):

- **1C Hybrid Workspace:** `dockview-core@8.11.1` (MIT, 0 deps, không Enterprise) giữ quyền bố cục ngoài (panel, tab group, float/dock, outer sash); `WorkspaceAreaManager` + `js/ui/area-bsp.js` (499L) giữ quyền BSP split/join, Quad View và WebGPU scissor trên duy nhất 1 `<canvas>`. Schema v2 (`js/core/workspace-schema.js`, 349L) bảo toàn và kiểm tra cả `dockviewLayout` lẫn `areaTree` (**P1-01**); `syncIdCounterFromTree` + `collectNodeIds` chống trùng ID sau restore + split (**P1-02**). Sửa race layout nested gridview khi float trong `dockview-core@8.11.1` (`js/ui/dockview-workspace.js`, 498L). Tự suspend trong Motion và `<=1024px`.
- **2C Progressive React:** Tách `js/ui/inspector.js` (7.037L → 22 file đều `<=500L`, chunk boot 261 → 86,6 KB), lazy load 4 tab (`material`, `modifier`, `armature`, `data`). Mount `src/ui/inspector-island.tsx` (160L, React 19 + Radix Tabs) riêng trong `.inspector-react-root` của tab `'data'`. `js/agent/agent-ui.js` thay chờ 80 ms bằng `openTabAndWait` (**P1-03**) ánh xạ sang mã lỗi chính thức (`E_CONFLICT`, `E_CANCELLED`, `E_DISCONNECTED`, `E_TIMEOUT`, `E_NOT_FOUND`).
- **3C Keymap & Outliner:** Chặn phím hệ thống trình duyệt (`Ctrl+N`, `Ctrl+Shift+N`, `Ctrl+W`, `Ctrl+T`, `Ctrl+R`, `Ctrl+Q`, `Ctrl+L`), gỡ badge `Ctrl+N` sai, bind `Ctrl+O` tái dùng luồng xác nhận, sửa 5 lỗi **P1-04** (`engine.js` nhường `G`/`R`/`S` đơn cho `modalTransformManager`, chặn ghost-fire sau rebind, Sculpt `Ctrl+Alt+Z` không undo kép, guard `isComposing` IME, guard modifier `Shift+N`) và sửa tooltip `Z to cycle`.
- **Wave 4–5 (Editors & Hygiene):** Chuyển 255L `<style id="blender-scripting-styles">` sang `css/blender-theme.css`, token hóa Graph/Timeline placeholder/Shader/Material Shelf/Physics/Asset Browser (`daylight-studio` bg lum `0.94`), thêm `onShow()`/`dispose()`/`ResizeObserver` cho editor trong Dockview/BSP. Giữ `#menu-add` và `#viewport-container` (**P1-05**), gỡ ref chết `#mode-indicator-text`/`#toolbar-group-object`, cập nhật i18n VI/EN (`cloud-panel.js`, `asset-browser.js`, `video-render-dialog.js`, `dockviewWorkspace.refreshTitles()`).

### Track 5.3 sau kiểm chéo ngày 25/12/2026

Giữ lưới Dockview ngoài, cây BSP trong và một canvas. Khởi tạo lưới ngoài DOM rồi gắn một lần trước khi dựng các editor phụ. Khi vào Motion, tạm trả các editor về dock và giữ riêng cây trước khi chuyển. Khi tải lại, kiểm tra bố cục đang dùng trước khi áp dụng bất kỳ preset nào. Trong Quad, kiểm tra đổi camera làm thay đổi đúng ô. Three.js common renderer lấy gốc trên trái kể cả khi dùng WebGL fallback.

Chạy từng suite bằng `node tests/test_track53_workspace_dockview.mjs dist --real-gpu` (đổi sang `dev` để kiểm nguồn). Mutation dùng `node tests/test_track53_mutations.mjs --real-gpu`. Cờ này dành cho máy thử, đóng trang 3D giữa các mutant và kiểm tra áp lực bộ nhớ, giới hạn CPU. CI dùng SwiftShader cho các suite 5.3. Khi phải tránh 4K trên máy cá nhân, dùng `STUDIO_NO_4K=1 npm run test:fast` và ghi rõ bỏ qua nhóm 58. CI và lượt mặc định vẫn chạy nhóm này. Kiểm tra trực quan nặng trong runner đầy đủ yêu cầu `STUDIO_TRACK5_VISUAL=1` và `TRACK5_REFERENCE` trỏ tới dist đối chứng.

Bản cũ `index-CTgaoaHm.js` từng đạt 96 ms nhưng tái kiểm tra mốc 350 ms thấy 176, 136, 120 và 104 ms. Bảng dưới dùng riêng bản mới `index-B_x7KfNP.js` đối chiếu 5.2 `index-BqpUYrgj.js`, Chrome 159, Intel Gen-9 WebGPU thật. 10 cặp AB/BA, năm mốc 350, 80, 200, 600, 900 ms. Log cục bộ ở `bench_out/track5/fix53/final.jsonl` và `final350.jsonl`.

| Chỉ số | Ngưỡng | 5.2 trung vị / P90 / max | 5.3 trung vị / P90 / max |
| --- | ---: | ---: | ---: |
| JS giải nén | ≤ 6.376.225 B | 6.376.225 B | 6.359.655 B |
| Event Timing pointerdown | ≤ 100 ms | 52 / 56 / 56 ms | 48 / 80 / 80 ms |
| P95 của 60 khung đầu | ≤ 33,3 ms | 18,05 / 18,38 / 33,245 ms | 18,43 / 32,53 / 32,885 ms |
| GPU hoàn tất khung đầu | ≤ 1.500 ms | 788 / 896 / 976 ms | 820,5 / 890 / 891 ms |

Đo thêm bốn cặp 350 ms, không gộp vào bảng. Tổng sáu cặp ở 350 ms, 5.2 đạt 48/40/64/48/48/48 ms, 5.3 đạt 80/80/72/72/88/72 ms. Tất cả trong ngưỡng. 5.3 vẫn chậm hơn cả sáu cặp, trung vị chênh +28 ms. Thời gian hoàn tất GPU không đại diện cho lúc người dùng nhìn thấy ảnh.

Trong baseline-realgpu, cặp 7 hẹn 80 ms kết thúc xử lý ánh sáng ở 440,8 ms. Cú bấm bắt đầu ở 587,77 ms. Không thể quy trực tiếp 112 ms cho softbox. Cả ba lượt before có cửa sổ trong verify-realgpu-headed-350 đều xử lý ánh sáng trong khoảng 8 ms. Tăng thời gian chờ chỉ làm giảm khả năng bỏ lỡ dữ liệu có sẵn.

#### Đối chứng sau sửa ngày 25/12/2026

Chrome có cửa sổ, Intel Gen-9, 1265×713 @1x. Dữ liệu local ở `bench_out/track5/perf/check/`. Cả 28 lượt đều ghi CPU_Speed_Limit 100 ở đầu và cuối. Bản sửa `index-BqpUYrgj.js` có 6.376.225 byte JS sau giải nén.

| Bộ đo | Trung vị pointerdown | Trung vị P95 của 60 khoảng rAF | Trung vị hoàn tất GPU |
|---|---:|---:|---:|
| main.jsonl, 10 cặp so main@b23c891, 2 cặp mỗi mốc | 156 → 56 ms | 33,32 → 17,64 ms | 973,5 → 761 ms |
| neon350.jsonl, 4 cặp riêng so index-mMwWrMlw.js, 350 ms | 52 → 56 ms | 18,47 → 18,64 ms | 803 → 728 ms |

Lượt xấu nhất trên bản sửa ở cả hai bộ là 80 ms pointerdown, P95 18,69 ms, hoàn tất GPU 921 ms. So với bản trước ở 350 ms, chênh theo cặp +4 ms [−8, +8] và P95 +0,01 ms [−0,38, +0,36]. Mẫu nhỏ, chưa chứng minh tương đương. Thiếu một mẫu click Event Timing, không thay bằng 0. Đủ mọi mẫu pointerdown. Kiểm tra ảnh riêng có pixel cảnh hợp lệ ở 1.185,46 ms. Không suy rộng sang cảnh khác.

`test_track52_startup_paths.mjs` bắt lỗi background và edit trên index-mMwWrMlw.js. Bản sửa qua cả hai cùng tình huống chuyển sang nền ở dev và dist. Dùng `node tests/test_track52_startup_paths.mjs . background transition edit` cho dev. Phép thử visible đo riêng trên dist. Không mở rộng sang render 4K.

## Track 5.4 · UI/UX Redesign, Blender Statistics & Fluid Mobile/Tablet

Track 5.0–5.3 đã hợp nhất vào `main` qua PR #47 (`ba78bd9`, CI 4/4 xanh). Nhánh `feat/track54-ui-redesign` bổ sung lớp giao diện Screen 1 & Screen 3 (`css/studio-redesign.css` nạp sau `css/blender-theme.css`, không sửa `css/blender-theme.css`, giữ 4 WCAG themes và 3 densities):

- **Blender-style Statistics (`js/ui/viewport-stats.js`, 347L):** Tính đỉnh/cạnh/mặt/tam giác hàn điểm có `WeakMap` cache (Cube `8/12/6/12`, Plane `4/4/1/2`, fast-path `> 15.000` tam giác), đếm object từ `sceneManager.objects.values()` (loại node con `Camera.Data`), cập nhật trực tiếp `selected/total` trong Edit Mode. Hiển thị song song ở 5 dòng HTML tĩnh `#viewport-stats-overlay` (bật/tắt qua `#check-viewport-stats` trong Shading popover, lưu `localStorage`) và `#status-bar-stats` (compact `V:8 · E:12 · F:6 · T:12` trên `<= 600px`).
- **Fluid Mobile & Tablet (zero fixed frames):** Dùng `clamp()`/`min()`/`dvh`/`env(safe-area-inset-*)`, header điện thoại 2 hàng `57px` (ẩn `#mcp-bridge-badge` & `#stat-budget-chip` ở `<= 600px`), `.viewport-header` 1 hàng cuộn ngang `34px`, vùng nhìn 3D không bị che đạt `86,6%` (`731/844 px`) trên `390×844` và `85,9%` trên `360×800`, nút `Tools` mở rail trái thu gọn (đẩy Camera/Stats né rail), AI Copilot docked bên phải trên desktop và slide-up sheet trên `<= 860px`, `.script-toolbar` tự xuống dòng trong sheet điện thoại.
- **Tối ưu Frame 0:** Loại `opacity: 0.94`, `box-shadow` toolbar, `display: contents` và `transition` dư; thêm `contain: layout style paint` cho `#viewport-stats-overlay` và `#studio-status-bar`.

### Kiểm chứng & Benchmark A/B GPU thật v3 (`phase2_realgpu_vs_main_v3.jsonl`)

Chrome 159, Intel Gen-9 WebGPU thật, 1265×713 @1x, 4 cặp AB/BA ở mốc `350 ms` (`CPU_Speed_Limit = 100->100` mọi lượt sau khi làm mát từ `56`), so sánh `dist/` (`index-D-NGwN2A.js`) với `main@ba78bd9` (`index-C98nvIEN.js`):

| Chỉ số | `main@ba78bd9` (med / max) | Track 5.4 (med / max) | Ghi chú |
|---|---:|---:|---|
| JS giải nén (Layout) | `6.367.374 B` | `6.375.757 B` | `-468 B` so với mốc Track 5.2 (`6.376.225 B`); Motion `3.912.911 B` |
| Event Timing `pointerdown` | `112 / 136 ms` | `116 / 136 ms` | Tiệm cận `main` (`+4 ms`), cả 2 lượt sau đợt chạy 72 ảnh |
| DOM mở menu | `15,98 / 35,67 ms` | `17,06 / 22,87 ms` | Cực đại thấp hơn `main` |
| P95 của 60 khoảng rAF | `32,99 / 33,56 ms` | `32,59 / 33,13 ms` | 4/4 lượt `<= 33,3 ms`, tốt hơn `main` |
| GPU hoàn tất khung đầu | `874,5 / 980 ms` | `881,5 / 956 ms` | 4/4 lượt `<= 1.500 ms` |

Suite hồi quy trên `index-D-NGwN2A.js`: `check:ui`, `ui:static`, `build`, `test_track54_redesign_stats_mobile.mjs dist`, `test_track51_preview.mjs --screens-only` (72/72), `test_track50_ui_safety_browser.mjs --software --dist`, `test_track52_shell.mjs dist`, `test_track52_frontend.mjs dist` (`p95 = 3,59 ms`), 4 suite `test_track53_* dist`, `test_track53_mutations.mjs` (9/9 KILLED), `test_dist_production.mjs` (11/11 PASS) và live interactive Browser QA (0 console/page/network errors). Ghi chú tiếp theo: phím `A` trong Edit Mode chỉ tự chọn vertex theo cơ chế hiện hữu của `edit-mode.js`.

### Track 5.4 · Bản vá 4 lỗi UX từ sử dụng trực tiếp & tách `css/copilot.css`

- **Chặn thả panel vào `3D Viewport` & luôn có đường thoát ([dockview-workspace.js](../../js/ui/dockview-workspace.js), [dockview-chrome.js](../../js/ui/dockview-chrome.js)):** Hook `api.onWillShowOverlay` và `api.onWillDrop` chặn ghép tab `center`/`tab`/`header_space` vào group chứa `viewport` (giữ khả năng dock cạnh hoặc float); với layout cũ đã kẹt panel bên trong `viewport`, giữ header hiển thị và hiện nút `↩` gọi `dockPanelBack()`. Thêm cuộn ngang cho `#edit-mode-selector-group` tránh cắt nút `Delete`.
- **Nút 1-click `No Shader` / `Tắt Shader` (Blender Solid Clay):** Thêm `#btn-toggle-no-shader` trên `.viewport-header-right` + `toggleNoShaderMode()` trong `js/app.js` + lệnh `cmd.noShader` trong Command Palette; kích hoạt `blender-solid` MatCap nhẹ (tắt PBR/ShaderGraph, lưu & tắt `shadowMap` và `postProcessing`) không phá vật liệu gốc, tự khôi phục khi tắt hoặc chuyển sang `material`/`rendered`.
- **AI Copilot toàn màn hình, composer 2 hàng & font rõ nét ([copilot.css](../../css/copilot.css), [studio-redesign.css](../../css/studio-redesign.css), [ai-copilot.js](../../js/ai/ai-copilot.js)):** Tách **28.026 B** CSS tĩnh khỏi `AICopilot._injectStyles()` sang `css/copilot.css` (`148L`), kéo tổng JS Layout xuống **`6.352.621 B`** (**`-23.604 B`** so với Track 5.2 `6.376.225 B`). Thêm nút phóng to toàn màn hình `⤢`/`⤡` + `Esc` (`copilot-expanded`, cột chat/composer căn giữa `880px`), đo `--copilot-top-offset` theo `.blender-header`, ô nhập 2 hàng full-width, dải chip/skills 1 hàng cuộn ngang, font hệ thống chuẩn tiếng Việt và lời chào theo đúng ngôn ngữ `EN`/`VI`.
- **Ngân sách VRAM `Studio (Desktop)` ([scene-budget.js](../../js/core/scene-budget.js), [viewport-budget-hud.js](../../js/ui/viewport-budget-hud.js)):** Giữ nguyên `mobile`/`product`/`architecture`, bổ sung tier `studio` (`2M tris / 600 calls / 512 MB VRAM / 64 MB GLB`) làm mặc định cho HUD desktop, tách rõ `Mesh Tex · Env HDRI` VRAM và điều chỉnh hệ số ước lượng nén data map (`1.15 → 0.45`).

Kiểm chứng trên `dist/` (`index-CuwcvD59.js` / `ai-copilot-W8Hl5MZp.js`): `check:ui`, `ui:static`, `build`, `test_phase2_cad_budget`, `test_track46_skills_sync`, `test_track46_mutation_gate` (11/11), `test_shader_round3_regressions` (**85/85**), `test_track434_consolidation_voice` (**6/6**), `test_track434_mutation_gate` (**10/10**), `test_track54_redesign_stats_mobile.mjs dist` (PASS cả 4 fix), `test_track51_preview.mjs --screens-only` (**72/72**), `test_track53_workspace_dockview.mjs dist`, `test_track53_inspector_agent.mjs dist`, `test_track53_mutations.mjs` (**9/9 KILLED**), `test_track50_ui_safety_browser.mjs --software --dist`, `test_dist_production.mjs` (**11/11**), và kiểm chứng trực quan live tại `http://127.0.0.1:8765/` (`0` lỗi console/page/network).

### Track 5.4 · Tái cấu trúc thuần 1 chuẩn Blender 4.5 / 5.0 (xóa `css/studio-redesign.css`)

Theo chỉ đạo người dùng (bỏ ghép nối đa lớp, giữ đúng **1 chuẩn Blender 4.5 / 5.0 Dark**, không merge PR #48):

- **Tài liệu chuẩn duy nhất ([DESIGN.md](../../DESIGN.md)):** Chốt dials `2 / 2 / 8`, palette `blender-classic` mặc định (`#181818` / `#202020` / `#282828` / `#303030`, Blender Blue `#4772b3`, `--accent-hover: #4069a6` đạt `>= 4.5:1` với `#ffffff`, Selection Orange `#e28522`), radius `3px / 4px / 6px`, `SF Pro Text` + `tabular-nums`, icon SVG đơn sắc `1.6px` (0 emoji trên chrome), và quy tắc responsive không khung cố định.
- **Xóa lớp đè `css/studio-redesign.css` (266L, 53 `!important`):** Gộp trực tiếp style sạch vào từng stylesheet chủ quản — tổng `!important` toàn bộ `css/` giảm **`227 → 171` (`-56`)**, riêng `css/copilot.css` và `css/design-tokens.css` đạt **`0` `!important`**.
- **Default `blender-classic` & giữ nguyên 4 WCAG themes:** Đặt `:root, html[data-theme="blender-classic"]` làm gốc trong [design-tokens.css](../../css/design-tokens.css), `DEFAULT_PREFERENCES.theme = 'blender-classic'` trong [user-preferences.js](../../js/core/user-preferences.js) (giữ nguyên thứ tự `THEME_IDS` cho `test_wave_a_ux_seo.mjs`), và `data-theme="blender-classic"` trong [index.html](../../index.html).
- **Native Blender 4.5 chrome ([blender-theme.css](../../css/blender-theme.css), [dockview-studio.css](../../css/dockview-studio.css)):** Đẩy `#stat-budget-chip` khỏi inline `cssText` ([viewport-budget-hud.js](../../js/ui/viewport-budget-hud.js)) và inline `bottom: 12px` của `#btn-drawer-*` về CSS gốc (ẩn sạch trên điện thoại `<= 600px` không cần `!important`), giữ rail Properties dọc bên trái trên desktop (`>= 861px`), giữ `.blender-toolbar` phẳng gắn liền, dọn gutter Dockview `1px` `--border-dark`, giữ wrap header ở `861px–1699px` (không cắt `Scripting (DSL)` / `AI 3D Studio` / `+` ở `1440×900`), và thêm `flex-shrink: 0; white-space: nowrap` cho `.viewport-mode-select` (`Object Mode`). Giữ nguyên mốc mutation `drawer 860` tại `css/blender-theme.css:6825`.
- **AI Copilot chuẩn Blender ([copilot.css](../../css/copilot.css), [ai-copilot.js](../../js/ai/ai-copilot.js)):** Viết lại `css/copilot.css` (`292L`, `0` `!important`, 100% token `design-tokens.css`), thay toàn bộ emoji trên chrome (header, `Vision QA`/`Live Build`, 14 skill pills, 14 quick prompts, composer, placeholder, settings labels, badges) bằng SVG đơn sắc `14px` gọn nhẹ (không đụng `js/ai/copilot-skill-cards.js` thuộc Track 4).
- **Kiểm chứng (`dist/` `index-cndAil6p.js`, `jsBytes = 6.353.465 B`, `-22.760 B` vs Track 5.2):** PASS `check:ui`, `ui:static`, `build`, `test_wave_a_ux_seo` (8/8), `test_phase2_cad_budget` (4/4), `test_track434` (6/6 + 10/10 mutants), `test_track46` (sync + 11/11 mutants + `skills_browser`), `test_shader_round3_regressions` (85/85), `test_track54_redesign_stats_mobile.mjs dist`, `test_track51_preview.mjs --screens-only` (**72/72**, contrast `13,05–18,61:1`, đã soi ảnh `blender-classic-{1280,860,390}` & `daylight-studio-1280`), `test_track50_ui_safety_browser.mjs --software --dist` (**90/90** + anchor `drawer 860`), `test_track52_shell.mjs dist` (bắt & sửa hover `#fb-submit` `3,998 → >=4,5`), `test_track52_frontend.mjs dist`, 4 suite `test_track53_* dist`, `test_track53_mutations.mjs` (**9/9 KILLED**), `test_dist_production.mjs` (**11/11**), `NO_ORPHAN_CHROME`.
- **Giới hạn nhiệt trên Mac Intel 8 GB:** Lượt local `test_track50_ui_safety_browser --mutations` (đã diệt 7/30 đầu tiên) và A/B GPU thật `bench_track52_startup --real-gpu` bị bộ bảo vệ nhiệt `track50-cooldown.mjs` tạm dừng do `CPU_Speed_Limit = 51–64 < 80`; **không ép chạy GPU** và báo cáo trung thực (giữ nguyên toàn bộ `contain: layout style paint`, không thêm JS khởi động/render). PR #48 tiếp tục mở để CI Linux kiểm tra đầy đủ và chờ chủ dự án duyệt merge.

### Track 5.4 · Bản vá nhanh 3 lỗi trực tiếp (Panel drag / `Panels` bar, ViewHelper `XYZ`, Copilot nổi bên trái)

- **Option 1 — Khóa kéo-thả tab panel, ẩn thanh `Panels` thừa & chỉ nhận `Files` cho `Drop 3D Asset`:** Bật `disableDnd: true` trong [dockview-workspace.js](../../js/ui/dockview-workspace.js) (giữ splitter, `Split`/`Quad` và API `floatPanel`/`dockPanelBack`), đặt `hideHeader: id === 'viewport' || id === 'bottom-dock'` trong [dockview-chrome.js](../../js/ui/dockview-chrome.js) kèm đồng bộ ẩn/hiện ở `_syncViewportGroupHeader()`, và thêm guard `isFileDrag` (`dataTransfer.types.includes('Files')`) trên cả 4 sự kiện `dragenter`/`dragover`/`dragleave`/`drop` tại [export-import.js](../../js/exporters/export-import.js) để kéo UI không bao giờ bật màn che thả file hay nuốt `drop` làm dính khung cam.
- **Khôi phục chữ `X` / `Y` / `Z` trên ViewHelper:** Gọi `vh.setLabels('X', 'Y', 'Z')` + `vh.setLabelStyle('bold 26px ...', '#111111', 15)` ngay trong [engine.js](../../js/core/engine.js) (`createViewHelper`) và fallback tại [workspace-areas.js](../../js/ui/workspace-areas.js).
- **AI Copilot gọn hơn & đặt góc dưới-trái ([copilot.css](../../css/copilot.css)):** Trên desktop (`>= 861px`), neo nổi gọn bên trái cạnh T-panel (`left: 48px`, `bottom: calc(var(--studio-status-h) + 12px)`, `clamp(360px, 28vw, 410px)`, không che Outliner/Properties), giữ nguyên fullscreen `860px` & sheet mobile `62dvh`. Gom ô nhập thành 1 thẻ bo tròn gọn, làm dịu 15 skill về lưới `5×3` không viền nặng và pill `Vision QA`/`Live Build`/quick prompts mềm mại hơn.
- **Kiểm chứng (`jsBytes = 6.354.062 B`, `-22.163 B` vs Track 5.2):** PASS `check:ui`, `build`, `test_track46_skills_browser` (15/15 pill không cắt trên lưới 5×3), `test_track54_redesign_stats_mobile.mjs dist` (thêm assert ẩn `Panels`, `Files`-only drop, sprite `XYZ` và Copilot không đè Outliner), `test_track53_workspace_dockview` dist, `test_track53_editors_lifecycle` dist, `test_track53_mutations` (**9/9 KILLED**), `test_track51_preview --screens-only` (**72/72**), `NO_ORPHAN_CHROME`.

### Track 5.4 · Hộp thoại và kiểm thử tích hợp (26/12/2026)

- Điểm vào của ứng dụng gọi `preparePanel` để nạp song song shell và CSS của từng hộp thoại. React quản lý vòng đời và focus qua portal. Controller hiện có tiếp tục giữ input và state. Các lệnh đồng bộ trước khi shell sẵn sàng dùng dialog gốc. Không nạp React cho bước khởi động Motion.
- Khi đổi ngôn ngữ, mỗi nhãn động có một nguồn dịch. Xác nhận xóa Cloud được đặt lại khi đóng hoặc đăng xuất. Dữ liệu nhập và tiến độ Video được giữ nguyên. Xác nhận thay dự án hết hiệu lực nếu phiên hoặc bản sửa đã thay đổi.
- Chạy `node tests/test_track54_panels.mjs` để kiểm tra trên Chromium không dựng cảnh. Bài kiểm này tách bố cục Embed khỏi kiểm thử GLB thật trong `npm run test:dist`.
- Chạy `node tests/test_track54_redesign_stats_mobile.mjs dev` và lặp lại với `dist` sau build. Kiểm tra thống kê sau thay đổi mesh, nhãn trục, kéo tệp, Export, Shading, Copilot và giới hạn vùng hiển thị từ 360 đến 1440 px. Mutation kiểm tra chặn phím phải đi qua đúng host mới.
- `AUD-HYG-07` theo dõi các file lõi cũ tách riêng khỏi phạm vi UI. Số liệu hiệu năng từng đợt ở trên chỉ áp dụng cho lần đo tương ứng.

### Track 5.5 · Tiện ích cục bộ và Command Registry

Mở [Add-ons SDK](ADDONS_SDK.md) để xem gói mẫu, cách cấp quyền, cơ chế Undo và chế độ khôi phục. Thẻ Add-ons dùng Preferences hiện có. Panel chỉ hiển thị cấu hình đã kiểm tra. Cả menu và Palette dùng cùng một lệnh tải tệp. Mã gói chạy trong Worker riêng và không được truyền đối tượng ứng dụng.
