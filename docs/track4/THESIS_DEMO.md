# Track 4.13 · Thử nghiệm trợ lý dựng hình

Ngày 24/12/2026 · bản ứng dụng `ae9c697` · bản build production chạy trên máy Mac Intel Core i5, RAM 8 GB, Chrome 159, 1440 × 900.

## Kết quả quan sát được

Trong năm yêu cầu đầu tiên với Gemini 3.5 Flash-Lite, ba yêu cầu có kết quả đúng, một yêu cầu bị ngắt, một yêu cầu chưa kết luận được do môi trường thử. Chỉ bài thử trên ảnh cần người kiểm tra hình dạng ở lần đầu. Mỗi loại tác vụ chỉ có một mẫu ban đầu. Không ngoại suy thành tỷ lệ thành công chung.

| Yêu cầu | Lượt đầu | Thử lại có điều chỉnh bộ đo |
|---|---|---|
| Đổi riêng ghế trái sang đỏ | 2,591 s · đúng màu `#DC2626`, ghế phải và sàn không đổi | Không chạy lại |
| Dựng hai vật từ ảnh tham chiếu | 8,679 s · đúng khi xem ảnh. Bộ chấm ban đầu không nhận ra kiểu lưới sau khi chuyển qua Worker | 7,308 s · xác nhận bằng đỉnh lưới, màu, thứ tự và điểm tiếp sàn |
| Bàn gỗ năm khối | 2,502 s · Studio báo phản hồi bị ngắt, không có bàn | 9,520 s · đúng 2 × 1 × 0,8 m, bốn chân chạm sàn và đỡ mặt bàn. Xác nhận vân gỗ nâu qua ảnh |
| Hạ riêng khối cam | 7,000 s · tâm Y từ 1,9 xuống 0,5 m, khối cao 1 m, trụ xanh không đổi | Không chạy lại |
| Dịch khối xanh 1 m theo X bằng tiếng Anh | 1,631 s · HTTP 501, khối chưa dịch chuyển. Đã tái hiện một nguyên nhân tương tự ở máy chủ thử nghiệm | 5,439 s · khối dịch từ −1,3 đến −0,3 m. Bộ đo chặn yêu cầu xác nhận tiếp theo. Chưa xác nhận trọn lượt |

Lần đầu gọi OpenAI với GPT-4.1 mini trả HTTP 429 do hết tín dụng. Sau khi được phép, thử Gemini riêng trên cùng loại cảnh. Tổng cộng 9 yêu cầu đi tới nhà cung cấp, trong đó 8 phản hồi Gemini ghi nhận 57.086 token vào và 2.720 token ra. Trung vị thời gian đến đoạn văn bản đầu tiên tại proxy là 1,798 giây. Mức ước tính khoảng 0,0239 USD cho Gemini dùng [giá tiêu chuẩn](https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite) 0,30 USD đầu vào và 2,50 USD đầu ra trên một triệu token, chưa trừ ưu đãi. Đây chỉ là quy đổi theo bảng giá.

## Cách đo

- Tạo hồ sơ Chromium riêng cho mỗi cảnh. Dùng dịch vụ Python của dự án trên cổng tạm với giới hạn yêu cầu, chỉ cho phép nhà cung cấp được chọn. Thêm thông tin sử dụng token vào phản hồi streaming. Không dùng dự án hoặc hình ảnh khách hàng.
- Gửi qua Copilot với chế độ chạy lệnh bật. Tắt đánh giá hình ảnh tự động để tách thao tác theo yêu cầu khỏi vòng tự sửa. Bài ảnh dùng một ảnh chụp 600 × 390 của hai khối tự dựng, xóa vật mẫu trước khi gửi. Chỉ kiểm tra loại khối, nhóm màu, thứ tự, tách rời và tiếp sàn. Không chấm giống tuyệt đối về kích thước hoặc thẩm mỹ.
- Đo từ lúc gửi đến khi Copilot trả kết quả. So sánh vật thể trước và sau, dung sai vị trí và kích thước 0,025 m. Ghi riêng kết quả máy chấm và nhận xét qua ảnh. Hình dạng có thể mất tên lớp khi được truyền qua Worker. Vật liệu có màu nền trắng vẫn có thể hiện vân nâu qua texture. Trường hợp có texture cần xem ảnh.
- Thử lại giữ nguyên câu lệnh. Đã sửa bộ đo để nhận diện hình học qua đỉnh, đóng kết nối khi từ chối POST chưa đọc thân và dùng hạn mức chung cho mọi lần thử. HTTP 501 có thể được tạo ra trong bộ đo cũ khi tái sử dụng kết nối. Giới hạn riêng từng bài trước đây gây ra 403 giả ở lượt dịch chuyển thứ hai. Không quy hai kết quả này cho nhà cung cấp.
- Lúc dựng bàn lần hai, nhịp khung hình trình duyệt khoảng 61 trước, 35 trong và 55 sau. Vùng nhớ JavaScript tăng từ 16,5 lên 78,1 MiB giữa hai mẫu. Các giá trị này không đo tổng RAM hay VRAM, chưa chứng minh rò rỉ hoặc nguyên nhân giật. Ba lượt Gemini đầu thiếu mẫu trong lúc dựng và số đo bộ nhớ.
- Tám bộ kiểm tra bổ sung qua Chromium gồm Scene Intelligence, Voice, xác nhận và Undo, nhập ảnh, ghi chú và chia sẻ ảnh, quan sát, tự sửa và Revert. Các dịch vụ mô phỏng chỉ kiểm tra đường xử lý. Chưa đo nhận dạng tiếng nói thật, khả năng tự sửa của mô hình thật hay hiệu năng trên cảnh nặng.

## Đo lại ngày 24/12/2026 sau tối ưu

**Cảnh cố định trên Chrome.** Phản hồi lập trình do bộ thử cung cấp, chạy thật qua Copilot, Worker và giao diện dựng hình. Giữ nguyên bàn 5 khối, sàn, vân gỗ 1024 và hiệu ứng lắp ráp. Dữ liệu cục bộ trong `bench_out/track413/perf/{base1,base2,base3,final1,final2,final3}/dry/table-profile.json`.

| Trung vị ba lượt | Ban đầu | Sau sửa |
|---|---:|---:|
| Từ gửi đến hoàn tất, không tính mạng | 7,20 s | 2,94 s |
| Khoảng cách dài nhất giữa hai khung hình | 4.661 ms | 72 ms |
| FPS trong lúc xử lý | 15,0 | 54,1 |
| Số lần đổi vật được chọn | 7 | 1 |
| Riêng tạo vật liệu PBR | 721 ms | 997 ms |

Lượt base2 bật thêm bộ ghi CPU. Hai lượt gốc còn lại đều đứng hình hơn 4,6 s. Ba lượt sau có khoảng dừng dài nhất 57–166 ms. Đây là số đo một cảnh nhỏ trên một máy, không bảo đảm 60 FPS hay tốc độ tạo vân tốt hơn. Các lần gốc bị cảnh báo ngân sách vì dùng số lượt vẽ toàn khung hình cho tài sản. Nay báo riêng 6 lượt ước tính cho 6 mesh và số đo của renderer. Phép thử sau sửa còn dịch bàn 1 m, Undo và Redo ngoài khoảng thời gian đo dựng. Do đó không dùng chênh lệch heap giữa hai mẫu làm kết luận về bộ nhớ.

Ghi CPU chỉ ra đường so sánh lịch sử đã gọi `Material.toJSON` lặp trên ảnh dùng chung. Đã giữ tham chiếu tài nguyên khi so sánh. Worker vốn dùng ảnh thay thế nên chỉ cần chuyển ID nguồn ảnh, giữ ảnh gốc tại trình duyệt. Khi mất kết nối trước lúc kết thúc, không chạy mã nhận dở. Nếu công cụ đã thay đổi cảnh, báo rõ giao dịch để tránh gửi lặp. Đã tái hiện và sửa HTTP 501 khi từ chối POST trước lúc đọc thân trên cả máy chủ Python. Chưa đủ bằng chứng gán nguyên nhân cho lần gián đoạn Gemini đầu tiên.

**Đợt Gemini mới, tối đa năm yêu cầu.** Mẫu gốc để so sánh là một lần thành công cho mỗi cảnh, dùng lần thử lại cho bàn. Đợt mới tính tất cả lượt gửi trong từng bài. Mọi lượt mới đều trả `stop` và `[DONE]`.

| Bài | Đầu vào gốc | Đầu vào mới | Thời gian mới | Quan sát |
|---|---:|---:|---:|---|
| Ghế | 6.913 | 2.794 + 2.942 + 3.031 = 8.767 | 7,931 s | Đúng màu và đối tượng, chậm hơn do 3 lượt |
| Bàn | 6.725 | 2.791 | 9,318 s | Đúng hình học, xác nhận vân gỗ nâu qua ảnh |
| Ảnh | 8.065 | 4.421 | 7,362 s | Đúng nhóm màu, loại khối, thứ tự và tiếp sàn. Ánh sáng, sắc độ, kích thước khác ảnh mẫu |
| Tổng | 21.703 | 15.979 | | Giảm 26,4% trên ba bài đã chọn |

Bộ đo trả mã 2 vì còn mục cần đối chiếu ảnh và đã hết 5 lượt trước hai bài di chuyển. Xem `perf/live/requests.jsonl` và `perf/live/gemini/`. Hai bài di chuyển chỉ được kiểm chứng lại bằng công cụ trên trình duyệt với phản hồi cố định. Sau đợt thật đã rút ngắn tiếp danh sách công cụ và phần nhắc lại. Bài ghế mô phỏng 3 lượt qua `scene.info`, `material.set` và kết luận có hướng dẫn hệ thống lần lượt 8.678, 7.198, 7.198 ký tự. Không suy số token thực tế từ ký tự. Chưa gọi Gemini với thay đổi cuối.

Chạy kiểm tra ngoại tuyến sau khi build bằng các lệnh sau.

```sh
node --import ./tests/three-resolve-hooks.mjs tests/test_track413.mjs
STUDIO_413_PROFILE=1024 .venv/bin/python tests/bench_track413.py --provider gemini --cases chair,table,move,ground --out bench_out/track413/offline
```

## Trình bày trên máy

Mở `bench_out/track413/perf/Kiem-chung-4.13.html` để xem kết quả đo lại và ảnh so sánh. Báo cáo đợt đầu được giữ riêng ở `bench_out/track413/Track-4.13.html`. Tệp tự chứa ảnh và số liệu, không cần gọi API. Bắt đầu từ hai ghế để cho thấy thay đổi có chọn lọc, so ảnh mẫu với cảnh dựng lại, rồi mở cả hai lần thử dựng bàn. Kết thúc bằng minh họa duyệt lệnh giọng nói và hoàn tác, nêu rõ đây là đối chứng mô phỏng. Dữ liệu từng lượt nằm trong `ket-qua.csv` và các tệp JSON cục bộ. Thư mục `bench_out/` không nằm trong Git.

## Chạy lại

```sh
npm run build
.venv/bin/python tests/bench_track413.py
```

Mặc định chỉ dựng cảnh mẫu và kiểm tra bộ chấm bằng trường hợp đúng, sai và không thay đổi. Để đo dịch vụ thật, cần cấu hình nhà cung cấp và chủ động cấp ngân sách bằng `--live N` cùng `--provider gemini` hoặc `--provider openai`. N là số yêu cầu tối đa cho cả thư mục kết quả, gồm cả những lần đã gửi, tối đa 10. Không chạy song song vào cùng thư mục. Dùng `--cases chair,reference,table,ground,move` để chọn bài, `--repeat` để giữ riêng lần thử lại và `--out bench_out/<tên-đợt>` cho đợt mới. Có thể mất nhiều yêu cầu cho một lượt Copilot. Dịch vụ thật có thể tính phí. Kết quả không đạt, hết ngân sách hoặc cần xem ảnh sẽ trả mã 2. Không đưa lệnh trả phí vào CI.
