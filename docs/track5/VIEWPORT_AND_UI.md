# Track 5.0–5.2 · Viewport và giao diện

## Giới hạn an toàn sau sự cố Metal ngày 25/12/2026

Trên Intel Iris Plus 645, macOS ghi nhận GPU Reset lúc 00:13:06, 00:28:16 và 00:35:25. Lượt cuối báo Metal timeout rồi WindowServer mất phản hồi. Chưa xác định được lệnh GPU gây treo. Không lặp lại tải 4K trên máy này. PNG hoàn chỉnh không đủ chứng minh máy ổn định.

- Đã bỏ thử nghiệm gửi hai tile trước khi chờ GPU. Đường path tracing WebGPU trên macOS với GPU tích hợp Intel hoặc chưa nhận diện được từ chối khung nội bộ trên 2²¹ pixel trước khi tạo đích xuất. Đây là giới hạn phòng ngừa, chưa chứng minh các khung nhỏ an toàn. Auto của ảnh tĩnh chuyển sang Rust theo cơ chế hiện có và giữ kích thước yêu cầu. Video kiểm tra cùng giới hạn ở kích thước dựng nội bộ trước khi mã hóa. Khi WebGPU mất hoặc không khởi tạo được, video chỉ có thể chuyển sang Rust nếu mỗi chiều ≤ 1920 và tổng số điểm ảnh ≤ 1920 × 1080. Chọn tỉ lệ hoặc chế độ phóng ảnh là thao tác chủ động. Không dùng giới hạn này cho viewport.
- Kiểm tra không cấp phát bằng `node --import ./tests/three-resolve-hooks.mjs --test tests/test_track50_adapter.mjs tests/test_svgf_decoupled.mjs`. Kiểm tra giao diện với `node tests/test_track50_ui_safety_browser.mjs --software --mutations`. Không dùng SwiftShader đo tốc độ GPU.
- Đọc PNG có sẵn bằng `node tests/report_track50_uhd.mjs bench_out/track5/fix/{uhd128,new51}/webgpu32.png`. Tần số cao gồm tín hiệu chi tiết lẫn nhiễu. Chỉ so cùng camera, lưới, ánh sáng, số mẫu và kích thước. Ảnh new51 thuộc bản thử trước giới hạn và trước lọc điểm sáng cô lập.
- Trên máy kiểm thử tương thích, kiểm tra cả nhật ký reset GPU và thời gian của nhiều lượt đảo thứ tự, dùng TRACK50_PROGRESS=1 để kiểm tra cả preview. Dừng khi gặp reset hoặc mất thiết bị.

## Bóng đèn điểm trong cảnh phòng khách của Dot

Trên Chrome 159 và Intel Iris Plus 645, WebGPU và WebGL2 qua Metal đều có thể đọc sai mặt của bản đồ độ sâu sau khi xóa. Khi gặp đèn điểm đổ bóng đầu tiên, Studio kiểm tra sáu hướng bằng một khối 32 × 32 mỗi mặt và đọc lại một pixel. Trong lúc chờ hoặc khi phép đọc sai, Studio vẽ thêm độ sâu ở mặt phẳng xa cho từng mặt mỗi lần cập nhật bóng. Bước này giữ nguyên màu, kích thước bản đồ, PCF và hình học. Thiết bị qua kiểm tra bỏ qua các lượt vẽ bổ sung về sau.

Dùng tệp `interior.wbs` gốc có SHA-256 `8e6deb957202f47543615fae263836ec70888c3f908619892a34bd05ecb38ead`. Đặt `ROOM` trỏ tới tệp đã giải nén và chạy từng lệnh riêng sau `npm run build`. Có thể thay `dist` bằng `dev`.

```sh
STUDIO_SHOTS=bench_out/check-wgpu node tests/test_studio_workflows.mjs dist --real-gpu --wbs="$ROOM"
STUDIO_SHOTS=bench_out/check-gl node tests/test_studio_workflows.mjs dist --real-gpu --webgl2 --wbs="$ROOM"
```

So sánh `original-camera.png` trước khi căn camera theo viewport. `no-point-shadows.png` là đối chứng chỉ tắt cường độ bóng của đèn điểm. Kiểm cả hai tường và độ tối dưới bàn. WebGPU còn đối chiếu 12 mặt với 19.200 tia CPU. Ghi riêng mẫu sát cạnh nếu gặp đúng bề mặt trong phạm vi 1/256 texel. Không dùng hai ảnh sau khi căn camera để kết luận về bóng trong phòng. Bỏ `--real-gpu` sẽ chạy WebGL2 với SwiftShader.

### Ánh sáng, vật liệu và chi phí bóng

Khi có đèn trong cây đối tượng của dự án, Studio tạm ẩn cụm đèn mẫu và trả lại suất bóng cho đèn của dự án. Đưa cường độ về 0 hoặc ẩn đèn vẫn giữ ý định này. Bầu trời và mặt trời được thiết lập tường minh vẫn dùng cụm đèn. Áp dụng cho viewport, viewport chia ô, xuất ảnh và việc chọn đèn khi tạo cảnh truy vết tia. Thiết lập Bloom của Studio dùng ngưỡng tuyến tính 1,2. Không thay đổi thông số vật liệu lưu trong dự án.

Bóng kính mỏng trong raster là xấp xỉ hai mặt phân cách ở góc tới vuông góc. Chỉ áp dụng cho vật liệu vật lý có truyền sáng, độ dày quang học bằng 0 và không có bản đồ màu, kim loại, truyền sáng hoặc shader đổ bóng riêng. Không mô phỏng tụ quang hay nhiều lớp kính. Hai đối chứng `glass-opaque.png` và `glass-no-shadow.png` phải cho vùng tường sau kính tối hơn và sáng hơn ảnh gốc. Đối chiếu thêm `fresh-shadows.png` sau khi buộc cập nhật bóng.

```sh
node --import ./tests/three-resolve-hooks.mjs tests/test_room_lighting.mjs
STUDIO_SHOTS=bench_out/points-2 node tests/test_studio_workflows.mjs dist --real-gpu --wbs="$ROOM" --profile-points=2
STUDIO_SHOTS=bench_out/points-4 node tests/test_studio_workflows.mjs dist --real-gpu --wbs="$ROOM" --profile-points=4
```

Chạy tuần tự với WebGPU hỗ trợ timestamp-query. Giữ camera và hậu kỳ xuyên suốt. Sau bốn lượt làm nóng, đo xen kẽ 24 lần dịch camera và 24 lần dịch cả camera lẫn một đèn. Hai đèn là cảnh gốc. Bốn đèn là tải giả lập bằng cách thêm hai bản sao đối xứng, mỗi đèn có nửa cường độ. Kiểm riêng ngân sách đèn qua SceneManager. Có thể thêm `--force-point-redraw` và dùng thư mục đầu ra khác để đo lại cùng bản dựng khi buộc vẽ mọi mặt bóng. `gpuMs` cộng thời gian bên trong các lượt xử lý GPU. `fenceMs` tính từ lúc gửi khung đến khi hàng đợi hoàn tất, bao gồm chi phí đo. Cả hai không đo thời gian trình bày ảnh lên màn hình.

Đo ngày 27/12/2026 trên Intel Iris Plus 645, Chrome 159, khung 816 × 404, bản đồ bóng 512 × 512. Mỗi ô là trung vị / P95 theo thứ hạng gần nhất, đơn vị ms. Bản trước đã sửa lỗi lấy mẫu khối độ sâu. Hai bản được chạy riêng, không đảo thứ tự. Đối chứng cuối cùng chỉ thay đổi việc buộc vẽ lại bóng trên bản mới.

| Đèn điểm | Thao tác | GPU trước | GPU sau | GPU sau khi buộc vẽ lại |
| --- | --- | --- | --- | --- |
| 2 | Camera | 5,47 / 6,36 | 4,36 / 4,85 | 5,11 / 5,70 |
| 2 | Camera và một đèn | 5,47 / 6,68 | 4,72 / 5,11 | 5,18 / 5,83 |
| 4 | Camera | 9,21 / 10,09 | 5,77 / 6,68 | Chưa đo |
| 4 | Camera và một đèn | 9,11 / 9,70 | 6,09 / 8,72 | Chưa đo |

PNG xuất ở 1632 × 808. Cùng vật liệu, camera và hai đèn gốc, ảnh WebGPU dev, dist và cưỡng bức cập nhật bóng giống hệt nhau. MAE RGB WebGPU so với WebGL2 của Studio là 0,177 trên thang 255. Bản tham chiếu Cycles CPU dùng 24 mẫu, khử nhiễu, AgX, hai đèn điểm quy đổi công suất theo 4πI, cùng dữ liệu HDR và Principled BSDF. Trong vùng phòng 268.092 pixel, loại biên 3 pixel theo ảnh Cycles, MAE RGB WebGPU so với Cycles giảm từ 32,66 xuống 5,25. Đây là đối chiếu riêng cảnh này với hai mô hình ánh sáng khác nhau. Bóng dưới bàn còn sáng hơn Cycles và viền kính khác do raster không mô phỏng đủ đường truyền ánh sáng.

### Bóng tiếp xúc và khúc xạ kính · 27/12/2026

So sánh tiếp từ bản có MAE 5,25 ở trên. Tăng bán kính GTAO không giải quyết được vùng dưới mặt bàn bị khuất khỏi bộ đệm độ sâu. Studio dùng hình chiếu của khối hộp ngang hoặc mặt trụ lên bán cầu nhận sáng để giảm riêng ánh sáng gián tiếp. Khi nhiều lớp lồng nhau, chỉ dùng mức che lớn nhất. Tối đa bốn vật cản trên một vật liệu nhận bóng và 64 ứng viên trong cảnh. Vật liệu có AO riêng giữ nguyên.

Với tấm kính hộp kín không khai báo độ dày quang học, tính giao điểm trong hệ tọa độ vật, giữ đơn vị khoảng cách thế giới khi co giãn không đều. Dùng chiết suất ở mặt vào, kiểm tra phản xạ toàn phần ở mặt ra và cho phép một lần phản xạ nội. Ước lượng phản chiếu mặt sàn từ màu vật đục trong khung hình. Phần nằm ngoài khung dùng lại ánh sáng môi trường. Không ghi đè độ dày do người dùng đặt, kính mỏng tường minh hay sửa dữ liệu WBS. Các vật liệu dùng chung, vật thể biến dạng và chế độ Fast không dùng hai phép xấp xỉ mới.

Trước đây, AO và Bloom có thể gọi lại lượt dựng cảnh với màu xóa tạm, làm mất alpha của PNG. Mỗi lần kết xuất chỉ cập nhật mỗi nút hậu kỳ một lần. Hai lần kết xuất liên tiếp trong cùng một khung hình vẫn phải cập nhật riêng.

```sh
STUDIO_SHOTS=bench_out/optics-dev node tests/test_studio_workflows.mjs dev --real-gpu --wbs="$ROOM" --optics
STUDIO_SHOTS=bench_out/optics-gl node tests/test_studio_workflows.mjs dist --real-gpu --webgl2 --wbs="$ROOM" --optics
```

Ảnh gốc 1632 × 808, cùng cảnh Dot và bản tham chiếu Cycles ở trên. Sai lệch tuyệt đối trung bình tính trên ba kênh RGB sau xuất PNG, thang 0–255. Tọa độ tính từ góc trái trên, bỏ biên phải và dưới.

| Vùng | Từ (x, y) đến (x, y) | Trước | Sau |
| --- | --- | ---: | ---: |
| Thảm ngay dưới bàn | (783, 469) đến (832, 477) | 54,61 | 10,30 |
| Cả vùng chân bàn | (765, 459) đến (877, 482) | 41,12 | 10,11 |
| Tấm kính | (969, 330) đến (1068, 488) | 16,92 | 9,93 |
| Mép phải kính | (1053, 344) đến (1068, 478) | 23,34 | 15,12 |
| Toàn phòng | 268.092 pixel theo mặt nạ Cycles | 5,25 | 4,41 |

Sau khi dịch bàn, giá trị RGB trung bình trên thảm đổi từ 100 sang 199. Đặt về chỗ cũ, buộc cập nhật bóng hoặc chuyển giữa WebGPU dev và dist đều khớp ảnh đã sửa từng pixel RGB. Ở góc tới 45°, hai tấm kính dày 0,15 và 0,60 đơn vị làm lệch vạch chuẩn lần lượt 4 và 20 pixel trên WebGPU khi đổi IOR từ 1 sang 1,5. Định luật Snell cho 4,94 và 19,75 pixel. Nền trong suốt vẫn có alpha 0. Kết quả này không bao gồm các đường truyền nhiều lớp, vật phản chiếu khuất khỏi camera hay tụ quang.

**Kiểm tra riêng lần vẽ đầu trên WebGL2.** Trên ANGLE Metal, lần đầu cấp phát khối độ sâu có thể để lại độ sâu 0 ở mặt +X. Vẽ bù tại mặt phẳng xa sau khi thử độ sâu không thể khôi phục các mảnh đã bị loại. Khởi tạo độ sâu cho đủ sáu mặt trước lượt vẽ đầu, lặp lại khi cấp phát lại. Cùng một bản đồ dùng tiếp không chịu chi phí khởi tạo.

Trong thử nghiệm cô lập, giữ nguyên cảnh rồi buộc vẽ lại riêng đèn phụ. Trước sửa, 3.704 trong 4.096 mẫu mặt +X của đèn này thay đổi. Sau khởi tạo, không còn mẫu nào lệch trên cả 12 mặt. Kiểm thử `--optics` giữ ảnh xuất đầu tiên làm chuẩn để bắt lỗi lặp lại sau khi dịch bàn và khôi phục. Chạy thêm `node --import ./tests/three-resolve-hooks.mjs tests/test_point_shadow.mjs` để kiểm tra khởi tạo, tái sử dụng, đổi kích thước và giải phóng.

**Hiệu năng trên cảnh gốc hai đèn.** WebGPU Intel Iris Plus 645, Chrome 159, 816 × 404, bóng 512 × 512. Đo theo thứ tự bản cũ, mới, mới, cũ bằng `--profile-points=2`, mỗi lần khởi động có bốn mẫu làm nóng và ba đợt 16 mẫu. Tổng 192 mẫu chính thức, 48 cho mỗi ô. Khởi động lại trình duyệt giữa các lần đo. Mỗi ô là trung vị / P95 theo thứ hạng gần nhất, ms.

| Thao tác | Thời gian GPU trước | GPU sau | Từ lúc gửi đến khi xong hàng đợi, trước | Sau | Số lượt GPU trước → sau |
| --- | ---: | ---: | ---: | ---: | ---: |
| Camera | 4,52 / 5,77 | 2,10 / 3,01 | 15,94 / 25,60 | 11,31 / 15,64 | 60 → 26 |
| Camera và một đèn | 4,78 / 9,96 | 2,52 / 3,60 | 24,00 / 30,65 | 17,01 / 20,13 | 78 → 44 |

Các lần đổi camera giữ lại cả hai bản đồ bóng. Khi di chuyển một đèn, cả sáu mặt của đèn đó đều được vẽ lại. Lượt cuối của bản cũ có mẫu GPU cao nhất 25,43 ms khi đổi cả đèn, nên P95 nhạy với đợt đo. Ngay trong lượt đầu của bản cũ, P95 tương ứng là 6,36 ms so với 3,15 và 3,60 ms ở hai lượt mới. Không loại mẫu chậm. Đây là thời gian các lượt GPU và thời gian có tính chi phí công cụ đo, chưa đo độ trễ đến lúc hiển thị trên màn hình hoặc tốc độ xuất 4K.

### Mép tấm kính và biên bóng bàn · 27/12/2026

Mốc trước sửa ở đây là bản local đã có bóng tiếp xúc và khúc xạ nêu trên. Xuất lại ảnh gốc từ bản đóng gói đó cho cùng SHA-256. Giữ nguyên tệp WBS, hai đèn, camera và hậu kỳ. Dùng lại PNG Cycles CPU 24 mẫu đã khử nhiễu. Các mô hình vật liệu và phản xạ của hai trình dựng vẫn khác nhau.

Đường cũ chỉ thử thêm một đoạn sau phản xạ toàn phần. Khi chạm mặt hẹp nhiều lần, tia có thể bị coi là không truyền sáng. Với hộp kín có trục vuông góc, giải trực tiếp giao điểm với mặt có thể truyền sáng trước tiên. Gấp đường đi về hộp thật và lấy hướng ra theo số lần phản xạ. Ước lượng độ tin cậy theo độ nhám, dùng ánh sáng môi trường khi tia phân tán mạnh. Phản chiếu trên sàn và một mặt đứng tận dụng ảnh vật đục. Đây là xấp xỉ trong không gian màn hình, có giới hạn khi hình học bị khuất. Trục suy biến hoặc bị xiên, vật liệu dùng chung và độ dày quang học do người dùng đặt đi theo luồng mặc định.

Với bóng đèn điểm dùng PCF, lấy mẫu theo kích thước một pixel trên mặt nhận bóng, tính lại độ sâu cho từng hướng của khối lập phương. Thêm một phép so sánh tiến về phía đèn để nhận biết vật cản rất gần. Cách này giữ tiếp xúc dưới sofa trong khi làm dịu biên bóng mặt bàn. Chỉ tăng bán kính bóng lên 8 ở phiên bản cũ làm sai lệch RGB trên các đường cắt tăng từ 7,06 lên 9,49.

Chạy lại lệnh `--optics` ở trên với `dev` và `dist` trên từng backend. Trên ảnh 1632 × 808, lấy trung bình ba kênh RGB theo mã hiển thị 0–255 cho mỗi pixel. Độ tối của viền đo bằng giá trị nhỏ nhất trên mỗi đường cắt, rồi lấy trung bình các đường. Bước nhảy là thay đổi tuyệt đối lớn nhất giữa hai pixel kề nhau trên mỗi đường, sau đó tính trung bình. Chọn các đường cắt thảm bằng ảnh Cycles, độc lập với hai bản Studio.

| Phép đo | Trước | Sau | Cycles |
| --- | ---: | ---: | ---: |
| Mức sáng thấp nhất ở mép trên, 76 đường | 28,93 | 157,88 | 157,68 |
| Mức sáng thấp nhất ở mép phải, 129 đường | 6,89 | 28,13 | 26,34 |
| Bước nhảy trên cạnh phải | 128,90 | 98,98 | 82,33 |
| Bước nhảy hai bên bóng bàn, 31 đường | 35,13 | 23,20 | 21,73 |
| Độ tương phản hai bên bóng bàn | 56,48 | 56,48 | 59,87 |
| Bước nhảy ở mép trước bóng bàn, 59 đường | 49,56 | 29,33 | 27,93 |
| Độ tương phản ở mép trước bóng bàn | 77,51 | 77,37 | 63,78 |

Đo mép trước trên các cột x từ 786 đến 844. Trên Cycles, tìm bước tăng lớn nhất ở y từ 467 đến 492 rồi lấy từ 4 pixel trước đến 5 pixel sau điểm đó. Giữ nguyên tọa độ cho tất cả bản Studio. Sai lệch RGB trung bình trên vùng này giảm từ 7,795 xuống 6,001. Bản mới vẫn tối và xám hơn Cycles dưới chân bàn. Khi đặt bán kính bóng về 0, bước nhảy là 39,74 ở hai bên và 50,92 ở phía trước.

Bài kiểm tra hồi quy dùng thêm dải cố định y từ 473 đến 487 trên 59 cột đó để không phải mang theo ảnh Cycles khi chạy. Sau khi bổ sung điều kiện này, đã đọc lại bốn cặp PNG thật từ dev và dist của hai backend. Chỉ thay đầu vào phép đo ở dải trước bằng mẫu của bóng cứng hoặc thảm sau khi dời bàn đều làm bài kiểm tra thất bại.

Khi dịch bàn 1,5 đơn vị rồi trả lại, ảnh gốc phải khớp từng kênh trong sai số một mức. Kiểm tra tấm kính nghiêng bằng một phép lần tia độc lập, lần lượt 3, 4, 14 và 15 phản xạ. Môi trường hai màu phân biệt tia chẵn và lẻ. Đặt vạch sát biên khung để bắt cả lỗi kéo dài màu và lỗi còn bóng vạch cũ trên nền trong suốt.

Đối chiếu mã băm của 10 cặp PNG dev/dist trên mỗi backend đều khớp. Sai lệch tuyệt đối trung bình giữa WebGPU và WebGL2 là 0,045 trên thang 255. Với WebGPU, sai lệch trên tấm kính giảm từ 9,93 còn 8,70. Riêng tâm tấm đổi từ 7,385 thành 7,393. Vùng hình chữ nhật ở cạnh phải giảm từ 15,12 còn 11,24. Vùng quanh chân bàn giảm từ 10,11 còn 9,59. Toàn phòng giảm từ 4,4121 còn 4,3580. Bản mới vẫn gắt hơn Cycles ở cạnh phải và có khác biệt cục bộ về màu dưới bàn. Ngoài hai vùng kính và bàn có 4 pixel tăng sai lệch trung bình trên 10 mức và 2 pixel giảm trên 10 mức. Hai góc nhìn cận cảnh bổ sung chỉ dùng để kiểm tra thay đổi phản xạ theo hướng và khôi phục camera. Không có ảnh Cycles riêng cho hai góc này.

Khi tia ra ngoài khung, dùng nền thay cho việc lặp pixel cuối. Ở nền trong suốt, tấm truyền sáng hoàn toàn có thể chứa sẵn cả màu và độ phủ khúc xạ. Tránh trộn lại ảnh vật đục tại vị trí gốc. Giữ thiết lập trộn riêng của người dùng và khôi phục trạng thái dù xuất ảnh thất bại.

**Hiệu năng bản đóng gói trên Intel Iris Plus 645 và Chrome 159.** Dùng lại lệnh `--profile-points=2` với hai đèn, khung 816 × 404, bóng 512 × 512. Mốc A là `index-CKNJN0zA.js` trước thay đổi lần này, B là `index-DkbE9kKI.js`. Cả hai vẽ 26 lượt khi chỉ di chuyển camera và 44 khi di chuyển thêm một đèn. GPU đo tổng thời gian trong các lượt vẽ hoặc tính toán. Thời gian đến khi hàng đợi hoàn thành tính cả chi phí thu thập dữ liệu. Mỗi ô dưới đây là trung vị / P95 theo thứ hạng gần nhất, đơn vị ms.

Mở trình duyệt mới theo thứ tự ABBA rồi BAAB, mỗi lần làm nóng 4 khung rồi đo 3 đợt 16 khung. Đã giữ cả 384 mẫu, 96 mẫu mỗi ô cho từng bản và thao tác. Lượt A đầu tiên chạy trước khi sửa mã nên có khoảng nghỉ dài đến B. Trong BAAB, đợi ít nhất 80 giây với giới hạn tốc độ CPU ở 100% và áp lực bộ nhớ bình thường trước mỗi lần mở. Điều này không cố định xung GPU.

| Thao tác | GPU trước | GPU sau | Đến khi xong hàng đợi trước | Sau |
| --- | ---: | ---: | ---: | ---: |
| Camera | 2,29 / 3,41 | 3,11 / 3,67 | 11,47 / 16,02 | 13,21 / 21,89 |
| Camera và một đèn | 2,62 / 4,39 | 3,47 / 4,52 | 17,34 / 22,60 | 19,01 / 31,52 |

Trong lượt B có thời gian chờ hàng đợi 83,82 ms, tổng timestamp GPU của các pass là 11,08 ms. Chưa xác định nguyên nhân chính xác của toàn bộ thời gian này. Các số đo ở đây không phải độ trễ đến khi màn hình hiển thị hoặc thời gian render ảnh 4K.

**Đo ghép cặp để giảm ảnh hưởng giữa các lượt mở Chrome.** Mỗi phiên mở hai thẻ chứa hai bản đóng gói. Chỉ thẻ được đo hoạt động. Hai thẻ dùng cùng chuỗi chuyển động, mỗi thẻ 12 khung một lượt, chia đều cho hai thao tác. Đảo thứ tự để có 4 cặp AB và 4 cặp BA trong 3 phiên. Giữa các đợt có ít nhất 8 giây nghỉ và kiểm tra sức tải máy. Tổng cộng 192 khung trong 8 cặp hoàn chỉnh, 48 mẫu mỗi ô.

| Thao tác | GPU trước | GPU sau | Đến khi xong hàng đợi trước | Sau |
| --- | ---: | ---: | ---: | ---: |
| Camera | 2,16 / 2,62 | 2,16 / 2,82 | 12,27 / 23,46 | 11,83 / 22,56 |
| Camera và một đèn | 2,56 / 3,01 | 2,62 / 3,41 | 17,98 / 32,87 | 17,71 / 34,45 |

Ở phiên đầu, một cặp kết thúc mỗi lượt với giới hạn tốc độ CPU còn 92%. Giữ nguyên cặp này trong bảng. Sau đó cơ chế bảo vệ đã dừng trước khi đo đủ một cặp khác. Có 12 khung B thiếu lượt A tương ứng, ghi riêng ngoài kết quả ghép cặp. Hai phiên sau hoàn thành khi máy ổn định. Tính riêng 7 cặp đều bắt đầu và kết thúc ở 100%, P95 GPU vẫn tăng từ 2,62 lên 2,82 ms cho camera và từ 2,95 lên 3,21 ms khi thêm đèn. Các khung trong cùng đợt có tương quan. Chưa có cơ sở để kết luận ngang hiệu năng hoặc quy mọi chênh lệch cho shader.

Bằng chứng cục bộ ở `bench_out/qa-dot-edges`. Mở `compare.html` để xem hai ảnh gốc cùng tỉ lệ. Chạy `node bench_out/qa-dot-edges/recheck.mjs` từ thư mục dự án để kiểm tra mã băm, đường cắt trên ảnh, đối chứng âm và thống kê từ dữ liệu GPU đã lưu. Lệnh này không chạy lại GPU. Bộ ảnh và dữ liệu đo nằm ngoài Git.

## Bóng dưới bàn, mép kính và thời gian đợi GPU của cảnh Dot

Lần đo ngày 27/12/2026 trên cùng máy Intel dùng ba bản đóng gói. A (`index-CKNJN0zA.js`) là mốc trước khi sửa mép kính và biên bóng. B (`index-DkbE9kKI.js`) là bản từng có lượt chờ 83,82 ms. F (`index-DoyoxhQU.js`) là bản sau sửa. C trong `first-pass` còn dùng Bloom của Three.js. D trong `bloom-first` đã chạy Bloom bằng compute nhưng còn cấp thêm một ảnh trung gian. E dùng lại mức ngang đầu tiên, còn giữ bản sao khúc xạ sau khi thay camera. Các bản đều xuất phát từ thay đổi local trên `fe62bda`. Dùng SHA-256 của gói để xác định đúng phiên bản.

**Điều đã thay đổi**

- Ở một tấm kính hộp kín, hai mặt cùng tham gia truyền sáng. Tính Fresnel theo góc tới, trộn độ phủ cạnh theo đường đi của tia và giữ phần sáng truyền qua vật liệu. Màu kính không bị nhân thêm một lần trên đường nhìn. Bóng xuyên kính dùng xấp xỉ hai mặt ở góc tới thẳng. Kính mỏng, vật liệu do người dùng tùy biến và hình học không thỏa điều kiện giữ đường xử lý riêng.
- Chỉ che sáng theo diện tích sẽ làm bóng bàn quá xám khi bầu trời không đồng màu. Với vật liệu chuẩn, bề mặt nằm ngang và nguồn HDR phù hợp, tính độ che sáng theo hướng từ 768 mẫu bầu trời. Giữ phần môi trường và phần đèn nền riêng, thêm xấp xỉ ánh sáng phản xạ khuếch tán qua hai bề mặt. Trường 48 × 48 gắn theo vật che có ảnh hưởng lớn nhất. Dịch camera hoặc đèn không tạo lại trường. Thay HDR, hướng, tỉ lệ hoặc khoảng cách tương đối phải cập nhật. Đây là xấp xỉ cục bộ, chưa mô phỏng toàn bộ ánh sáng gián tiếp của một phòng.
- WebGPU xóa từng mặt bóng bằng thao tác khi mở lượt vẽ. Nếu kiểm tra lúc khởi tạo cho thấy thiết bị cần ghi độ sâu tường minh, vẽ mặt phẳng xa ngay trong lượt đó. Bỏ ghi độ sâu để tiết kiệm thêm sẽ làm sai các mặt rỗng trên máy thử. Giữ dạng dự phòng WebGL2.
- Khi xuất thẳng ra canvas và không còn lớp giao diện phía sau, ghép chuyển đổi hiển thị với kết quả hậu kỳ. Giữ đường cũ khi có lớp phủ, scissor, XR hoặc đích vẽ khác. Bloom của WebGPU giữ năm mức, bộ lọc Gaussian, ngưỡng và định dạng nửa chính xác. Hai chiều lọc trên mỗi mức cùng phép tổng hợp chạy trong một lượt tính toán. Mỗi mức đã có đệm riêng nên không cần sinh thêm chuỗi mip cho mỗi đệm. WebGL2 vẫn dùng Bloom của Three.js.

- Khi thay camera, Three.js giữ bản sao màu dùng cho khúc xạ theo từng đích vẽ. Nó nằm ngoài các texture do PassNode sở hữu. Giải phóng bản sao theo chính đích bị hủy khi thay đồ thị, không đụng đến đích của các cửa sổ khác. Bài phản chứng 12 lần xuất trên WebGPU tăng từ 33 lên 57 texture trước sửa. Bản đã sửa giữ 33 ở cả dev và dist. Đối chiếu `GPUDevice.createTexture` và `GPUTexture.destroy` trên ba lần xuất 960 × 540 cho thấy mức tăng 9.044.064 byte/lần của B và E về 0 ở F. Kích thước này tính theo các texture được theo dõi.

**Ảnh gốc**

Đối chiếu PNG 1632 × 808, cùng camera và HDR với ảnh CPU Cycles 24 mẫu đã khử nhiễu, AgX, vật liệu Principled tương ứng. Sai số tuyệt đối trung bình RGB trên thang 0–255, các vùng đo và đường lấy mẫu lưu trong `bench_out/qa-dot-final/images.json`.

| Vùng đo | B | F |
| --- | ---: | ---: |
| Phòng, bỏ nền và dải biên | 4,36 | 4,14 |
| Tấm kính | 8,70 | 7,29 |
| Cạnh kính | 11,24 | 7,73 |
| Thảm dưới bàn | 11,21 | 4,97 |
| Phần giữa bóng | 14,45 | 4,67 |
| Vùng sofa | 6,76 | 6,97 |

P95 độ nhảy sáng qua cạnh phải giảm từ 140,47 về 124,73, tham chiếu 124,53. Trung bình còn 89,43 so với 82,33 và đáy sáng hơn tham chiếu 4,24 mức. Giữ cạnh tối ở góc lướt vì trong ảnh Cycles cũng có cạnh này. Độ tương phản biên bóng phía trước từ 77,37 về 64,68, tham chiếu 63,78. Không coi sai số của ảnh raster và ảnh dò đường là lỗi có thể triệt tiêu bằng cùng một số hiệu chỉnh.

Ba mươi sáu cặp PNG dev/dist trên hai backend trùng từng byte ở E. Sau sửa vòng đời tại F, đã đối chiếu lại cảnh chính, dịch bàn, phục hồi, tắt lọc trên WebGPU dist, kiểm 12 lần đổi camera trên dev và dist và kiểm ảnh 4K. Ảnh camera chính, ba ảnh điều khiển và PNG 4K đều trùng từng byte với E. Chưa chạy lại toàn bộ 36 cặp và WebGL2 trên F. Trong 19.200 điểm kiểm tra độ sâu tại F, không có điểm sai ngoài dung sai biên. Bỏ ghi độ sâu tường minh gây 11.265 sai lệch trong đối chứng. Trên E, so Bloom với C qua tám ảnh chỉ chênh 24 giá trị kênh màu, tối đa 1/255, alpha trùng.

Ảnh 3840 × 2160 raster của F có đích vẽ đúng khổ, MSAA 4× và 40.558 màu. Hai lần đo đỉnh trước vẽ cùng ở 43,9°C, sau xuất là 51°C. Trả PNG trong 415,42 ms, tới lúc hàng đợi hoàn tất là 422,33 ms, gồm khôi phục viewport. Đây là một mẫu trên F. Lượt E trước đó trả ảnh nhưng bị cảnh báo bộ nhớ ngay sau xuất. Không suy ra mức tăng tốc 4K từ hai lượt khác điều kiện. Ảnh Cycles chỉ có ở 1632 × 808.

**Cách đọc thời gian**

`gpuMs` là tổng số đo timestamp trong các lượt vẽ và tính toán. `spanMs` từ đầu lượt sớm nhất tới cuối lượt muộn nhất, gồm cả khoảng trống giữa chúng. `fenceMs` tính từ trước khi CPU gọi vẽ đến lúc JavaScript tiếp tục sau `queue.onSubmittedWorkDone()`. Không cộng ba số này với nhau. Phép đọc kết quả timestamp diễn ra sau khi chốt `fenceMs`. Các số này không đo từ lúc người dùng nhấn chuột tới lúc màn hình hiển thị.

Ở lượt 83,82 ms cũ, CPU mất khoảng 4,01 ms để gửi lệnh, GPU đo được 11,08 ms bên trong các lượt. Không có trace hệ thống hay mốc đầu và cuối toàn chuỗi cho chính khung đó. Các số hiện có không thể quy phần còn lại cho một shader hay trình điều khiển cụ thể. Trong các lượt mới của B, có cả khoảng chờ giữa các lệnh và các lượt xuất hình kéo dài. Số lượt vẽ và tính toán đã giảm từ 26 xuống 15 khi chỉ dịch camera và từ 44 xuống 21 khi dịch thêm một đèn. Cả hai bản dùng hai nguồn sáng, cùng camera, cùng khung 816 × 404 và hai bản đồ bóng 512 × 512.

Kết quả trên Intel Iris Plus 645, Chrome 159 headless, WebGPU phần cứng, ngày 27/12/2026. Trong tám nhóm có đủ cả ba bản, mỗi bản có 128 khung mỗi loại. Đơn vị là ms, P95 theo thứ hạng làm tròn lên.

| Kịch bản | A | B | F |
| --- | ---: | ---: | ---: |
| GPU khi dịch camera | 3,604 | 4,063 | 2,884 |
| GPU khi dịch camera và đèn | 4,194 | 4,391 | 3,342 |
| Chờ hoàn tất khi dịch camera | 16,26 | 24,81 | 12,77 |
| Chờ hoàn tất khi dịch camera và đèn | 24,94 | 23,83 | 22,89 |

Khoảng 95% của chênh lệch P95 F trừ B qua 3.000 lần lấy lại mẫu theo nhóm là [−43,48, −1,41] ms khi dịch camera và [−32,26, +4,52] ms khi dịch thêm đèn. Chưa thể khẳng định độ trễ chờ khi dịch đèn đã giảm ổn định. Riêng hai nhóm đầy đủ mà màn hình luôn bật, P95 chờ dịch đèn là 22,33 ms ở B và 22,89 ms ở F. Ba nhóm màn hình luôn tắt là 20,70 và 14,36 ms. Cỡ mẫu từng nhóm nhỏ, không suy ra nguyên nhân chỉ từ trạng thái màn hình.

Giữ toàn bộ 1.040 khung của 34 phiên. Ba phiên dừng sau 16 khung, nhóm cuối chỉ có A vì máy nóng kéo dài. Tính trên mọi mẫu kể cả phiên dở, P95 chờ của B → F là 26,63 → 13,75 ms cho camera và 32,69 → 21,08 ms khi dịch thêm đèn. Mức lớn nhất lần lượt là 855,52 ms ở A trong đợt màn hình bật lại, 100,67 ms ở B và 38,76 ms ở F. Năm lần đầu sau nghỉ trên 8 giây của F nằm trong 12,78–15,36 ms. Chưa chạy bài riêng về độ trễ viewport với lớp công cụ. Không có số đo thao tác đến hiển thị.

**Tái kiểm tra**

- Chạy `STUDIO_SHOTS="$(mktemp -d)" node tests/test_studio_workflows.mjs dist --real-gpu --wbs="$ROOM" --optics` trên bản đóng gói, đổi `dist` thành `dev` để dùng mã nguồn và thêm `--webgl2` để dùng backend còn lại. Lệnh này chạy liên tiếp các nhóm. Khi máy nóng, tách thành từng lần mở Chrome như hướng dẫn kèm bằng chứng. Mỗi lần nạp lại cùng tệp WBS. Bài Bloom dùng vật phát sáng riêng, đổi kích thước lẻ, xuất nền trong suốt, tắt rồi bật lại hiệu ứng.
- Thay `--optics` bằng `--profile-points=2` để đo một phiên trên WebGPU. Bộ so sánh lưu kèm điều chỉnh thời gian nghỉ để tách lượt ngay sau khoảng nghỉ dài.
- Từ thư mục dự án, chạy `node bench_out/qa-dot-final/recheck.mjs` và `node bench_out/qa-dot-final/statistics.mjs` để kiểm ảnh và tính lại thống kê trên dữ liệu lưu. Mở `bench_out/qa-dot-final/compare.html` để kéo đường chia ảnh. Các tệp đối chứng nằm ngoài Git.

## Kiểm tra trên máy phát triển

Chạy từng bài riêng. Với các bài so sánh, chạy `npm run build` **trên bản đối chứng**, sau đó sửa mã hoặc chuyển sang bản cần đo và giữ nguyên `dist/`. Dùng `npm run bench:compare` trước khi build đè bản đối chứng. Gỡ biến môi trường `CANDIDATE_DIST` nếu đã đặt. Với các bài kiểm tra một phiên bản, build phiên bản đó trước khi chạy.

Lệnh so sánh chép `dist/` và build mã hiện tại vào hai thư mục tạm bên ngoài dự án để cả hai phía cùng chính sách gzip. Lệnh tự dọn thư mục riêng khi hoàn tất, gặp lỗi hoặc nhận SIGINT/SIGTERM trên macOS và Linux. Không thể dọn ngay khi mất điện hoặc bị SIGKILL. Kết quả, ảnh và dữ liệu đo dở nằm trong `bench_out/track5/`. Dùng đường dẫn `Results` in ra khi thành công. Không dùng tệp `.partial` để kết luận. Các lệnh Node trực tiếp vẫn nhận bản dựng có sẵn và giữ nguyên các thư mục do người dùng cung cấp.

- `node tests/test_track51_preview.mjs` mở Layout trên dev và dist, áp dụng từng theme qua UserPreferences, kiểm tra kích thước, độ tương phản nhãn camera, các nút và các lựa chọn xuất. Mở `preview/index.html` để xem ảnh thật ở 1280×720, 860×720 và 390×844. Lệnh này kiểm tra tham số gửi từ hộp thoại PNG và video. Dùng hai lệnh dưới để kiểm tra GPU và tệp đầu ra.
- Chỉ trên máy kiểm thử phù hợp, dùng nhãn mới để giữ ảnh gốc. `TRACK50_UHD=1 TRACK50_SEGMENTS=128 node tests/test_track50_quality.mjs dist candidate webgpu 32` chạy thật trên GPU, đòi hỏi cả kích thước nội bộ và PNG đều 3840×2160 và tắt phóng ảnh. Ảnh trong `fix/uhd128/webgpu32.png`. Xem ở 100%, chú ý phần kính, viền kim loại và các đường thẳng. Độ phân giải, mật độ lưới và số mẫu ảnh hưởng tới ba loại sai số khác nhau. Bài hồi quy 192×128 chỉ dùng để đối chiếu nhanh cùng cấu hình.
- `REQUIRE_NO_SKIPS=1 node tests/test_track3_video_4k.mjs` kiểm tra video gốc, chế độ phóng, chuyển động và màu. Ghi cả độ phân giải dựng và độ phân giải mã hóa.
- `TRACK50_BACKEND=python TRACK50_VARY_INPUT=1 TRACK50_PAIRS=12 npm run bench:compare -- phases` đo khởi động trên máy chủ thật. Các mốc thời gian có thể gồm chờ lịch chạy. Đọc chênh lệch theo cặp bằng `tests/report_track50.mjs`.
- `TRACK50_DENSITY=2 npm run bench:compare -- heavy 12` đo 192 mesh dùng chung hình học. Đo cả ảnh phục hồi và thời gian hàng đợi. Ảnh và JSON nằm trong `bench_out/track5/heavy/`. Bài riêng `node tests/test_track50_shadow.mjs /absolute/path/to/reference-dist` dùng hai bản dựng có sẵn để bắt lỗi trong lúc xoay.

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

Đối chiếu bundle ghi trong từng mẫu. Nếu hai bên cùng bản dựng thì chỉ dùng kết quả để kiểm tra quy trình.

```sh
npm run bench:compare -- startup 16
# Thay tên tệp bằng đường dẫn Results của chính lượt vừa chạy.
node tests/report_track50.mjs "bench_out/track5/startup-....jsonl"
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

Dùng Chrome có cửa sổ, cấu hình bảo vệ mặc định và hồ sơ tạm. Dùng chung server.py. SwiftShader là mặc định nếu không chọn GPU thật. Chạy tuần tự và để máy nguội giữa các lượt.

```sh
STARTUP_DELAYS=350,80,200,600,900 npm run bench:compare -- startup 10 --layout-only --real-gpu
# Thay tên tệp bằng đường dẫn Results của chính lượt vừa chạy.
node tests/report_track50.mjs "bench_out/track5/startup-....jsonl"
# Đo xong mới thay bản đối chứng bằng bản hiện tại để kiểm tra đường khởi động.
npm run build
node tests/test_track52_startup_paths.mjs dist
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
