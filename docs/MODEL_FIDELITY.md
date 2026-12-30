# Trao đổi mô hình và kiểm tra sản phẩm

Cập nhật ngày 30/12/2026. Tài liệu áp dụng cho đường nhập, chỉnh sửa, lưu WBS, xuất mô hình và nhúng. Các mốc trong roadmap ghi nhận thời điểm tích hợp. Kết quả trên một nhóm tệp chỉ có giá trị với đặc tính đã đối chiếu.

## Chọn tệp bàn giao

| Mục tiêu | Định dạng và dữ liệu giữ lại | Giới hạn cần nói với người nhận |
| --- | --- | --- |
| Tiếp tục chỉnh sửa trong Hunger | WBS giữ cấu trúc cảnh, ảnh và lớp vẽ, nguồn CAD hợp lệ, biến đổi UV và môi trường được đóng gói. Mở bản sao trên phiên mới trước khi bỏ bản gốc. | Chỉ khôi phục được dữ liệu có trong tệp. Nếu cảnh, hình học hoặc blob bị thiếu, phải giữ cảnh đang làm và báo lỗi. |
| Gia công CAD | STEP cho chi tiết hoặc cụm được chọn. OCCT/XCAF xử lý B-Rep, đơn vị, màu chi tiết, vị trí và bản sao. Mô hình hiển thị dùng mét. Đọc lại STEP bằng công cụ khác, đo theo mm. | Sau sửa lưới làm mất quan hệ với khối chính xác, phải từ chối STEP từ nguồn cũ. Không dựng B-Rep giả từ hộp bao. Thuộc tính theo từng mặt và lịch sử thiết kế phụ thuộc phần mềm nguồn. |
| In 3D | 3MF cho các khối, màu cơ bản và kích thước. Biên xuất đổi Y lên thành Z lên và mét thành mm. Kiểm từng khối kín, hướng mặt và thể tích sau tam giác hóa. | Không thay STEP cho bề mặt cong. STL chỉ có tam giác, không có đơn vị chuẩn hay PBR. Chọn đúng đơn vị trong slicer. |
| Chia sẻ mô hình và chuyển động | GLB cho PBR, UV, hệ xương, biến dạng và clip có thể trao đổi. Kiểm cả đường glTF rời cùng các tệp phụ. FBX là lựa chọn cho lưới và rig khi ứng dụng đích hỗ trợ. | GLB chia sẻ loại dữ liệu điều khiển nội bộ và nguồn CAD. Không giả định FBX truyền đủ shader, GLB giữ mọi modifier, hoặc mọi trình xem đọc được extension nén. |
| AR và trao đổi cảnh USD | USDZ dùng UsdPreviewSurface, giữ các bộ UV của mẫu đã thử. Với nhân vật, xuất hình học ở tư thế hiện tại. | Không hứa chuyển rig, đầy đủ đồ thị shader hay mọi phép kết hợp lớp USD. Kiểm bằng OpenUSD ngoài sản phẩm. |
| Lưới đơn giản | OBJ đơn giữ hình học, normal và UV. Khi nhập OBJ kèm MTL và ảnh, chọn cả gói, ưu tiên ZIP giữ cây thư mục. PLY cho lưới hoặc điểm, màu đỉnh và normal có sẵn. | OBJ đơn không kèm bộ vật liệu. PLY không gói PBR và không xuất chung mây điểm với tam giác. Các định dạng lưới tĩnh lấy tư thế hiện tại. |

Với GLB, OBJ, STL, PLY, USDZ, 3MF và FBX, mặc định xuất phần hiện. Tùy chọn `onlyVisible: false` thêm đối tượng bị ẩn. Thành phần chỉ để thao tác trong trình sửa luôn được loại khỏi tệp trao đổi. Hệ xương của lưới hiện cần giữ cả đường biến đổi dẫn tới khớp bị ẩn. Chọn thiếu xương cho GLB hoặc FBX phải báo lỗi. STEP đi theo cụm CAD được chọn. WBS lưu cả đối tượng người dùng đã ẩn.

## Đường xử lý đang dùng

- **CAD.** OCCT WASM xử lý STEP và B-Rep, OpenCascade.js xử lý IGES. Giữ hai Worker độc lập, nạp khi cần. Khi Apply tỉ lệ hoặc bo cạnh, kiểm cả dữ liệu nguồn và lưới. Không trộn dung sai theo mm với đơn vị m trong Studio.
- **Chỉnh lưới.** Three.js dùng Earcut cho đa giác lõm. Manifold xử lý khối và nhóm vật liệu. OpenSubdiv và bộ chia nhỏ hiện có cần so cùng mức chia. Nếu tách nhóm cần biến đổi xiên mà vị trí, góc xoay và tỉ lệ không biểu diễn được, dừng trước khi di chuyển chi tiết đầu tiên.
- **UV.** xatlas đảm nhiệm trải và đóng gói, LSCM phục vụ đường có seam chủ động. Kiểm hướng, tỉ lệ, số trang, mật độ texel, UV phụ, tangent và nhóm vật liệu. Khi chỉ hỗ trợ một trang, cần tăng độ phân giải hoặc giảm mật độ nếu không đủ chỗ. Không chồng các trang hoặc làm phẳng tỉ lệ hai trục cho vừa.
- **Trao đổi tệp.** DAE qua AssimpJS. USD qua `usd-gltf` đã ghim phiên bản, đọc trong Worker từ các tệp được chọn. 3MF dùng bộ đọc Three.js và bước chuẩn hóa đơn vị, cấu trúc, vật liệu. Giữ bộ đọc Rust cho OBJ và các định dạng vẫn được phân luồng đến nó. Không xóa cả module vì một định dạng đã có bộ đọc khác.
- **Texture.** So dữ liệu ảnh và cách lấy mẫu ở từng vị trí sử dụng. Màu nền và phát sáng dùng sRGB cho RGB. Normal, AO, roughness, metalness là dữ liệu. Sau xuất, số thứ tự UV có thể thay đổi khi gộp biến đổi vào tọa độ UV. Đối chiếu điểm lấy mẫu thực, chiều ảnh, wrap, bộ lọc, alpha và nội dung màu.
- **Phân phối.** Chế độ tự động thử nén từng vùng dữ liệu phù hợp bằng meshoptimizer, giải lại và so từng byte. Chọn theo kích thước GLB hoặc độ dài liên kết thực. Giữ GLB thường nếu có lợi hơn. Chế độ lượng tử hóa và WebP có thể thay đổi dữ liệu. Cần kiểm bằng ứng dụng nhận tệp.
- **Khóa và ẩn.** Khóa chỉnh sửa chỉ ngăn chọn đối tượng. Share tính số lưới và bản sao từ GLB bàn giao, không dựa vào danh sách chọn. Khi ẩn hết hình học, kiểm tra cả nút tải, liên kết và ảnh xem cũ. Với URL khác do người dùng cung cấp, không lấy số lưới ở cảnh đang dựng làm số liệu của URL đó.
- **USDZ từ Embed.** Dịch mô hình để chạm sàn chỉ áp dụng cho màn hình xem. Xuất USDZ giữ gốc mô hình. Đối chiếu đỉnh trong hệ thế giới, không tự căn tâm hai bản khi đo. Thử trình xem ở cả trang nguồn và bản đóng gói vì Vite thay thế import map. Chỉ nạp bộ xuất khi dùng AR.
- **Nhúng.** Cảnh báo liên kết ở 64 KiB, giới hạn toàn URL là 96 KiB và dữ liệu mô hình nội tuyến sau giải nén là 32 MiB. Vượt giới hạn liên kết thì chỉ cung cấp xem cục bộ, tải tệp hoặc URL lưu trữ do người dùng chọn. Không tự tải tệp lên. Kiểm cả iframe cùng nguồn và trang khác nguồn. Phạm vi chuyển động ước lượng bằng cách lấy mẫu, cần xem lại clip có chuyển động nhanh.
- **Quyền riêng tư.** Chuyển đổi `.blend` qua máy chủ là tùy chọn. Kiểm khả năng dịch vụ trước, hiển thị tệp và nơi nhận, yêu cầu đồng ý từng lần. Hủy không gửi tệp. Giữ chế độ miễn phí và tách kiểm tra phát hành khỏi kết quả cục bộ.

## Cách nghiệm thu lại

1. Nhập cụm STEP có hai bản sao cùng nguồn. Đổi tỉ lệ một bản, Apply, bo cạnh, Undo, Redo, lưu và mở lại WBS. Xuất STEP và 3MF qua menu. So số chi tiết, vị trí, màu và thể tích từng khối bằng OCCT và lib3mf độc lập.
2. Đặt nhãn có chữ và vòng tròn lên mặt 80 × 30 mm. Kiểm tra chữ đúng chiều, hình tròn, hai UV riêng cho nhãn và AO, vẽ một lớp rồi lưu. Mở GLB thường và nén ở trình xem thứ hai. Tắt tự xoay và kiểm tra thao tác với bản nhúng.
3. Với mô hình nhiều bản sao, nhập GLB, xuất lại, thêm vật đối chứng, lưu WBS rồi mở ở phiên mới. So số bản sao, ma trận từng bản, tam giác, ảnh và cách gán texture. Kiểm cả tệp lỗi khi đang có cảnh chưa lưu. Thử tách nhóm, chọn từng chi tiết và Undo.
4. Đối chiếu ảnh cùng góc máy, vùng nhìn và điều kiện hiển thị. Dùng FLIP cùng số pixel khác để tìm thay đổi. Kiểm mẫu có chủ đích sai và nhìn ảnh nguyên gốc ở 100%. Hai ảnh giống nhau vẫn có thể cùng sai. Đối chiếu số đo và bộ đọc khác trước khi kết luận.
5. Lệnh gọn cho phần thay đổi là `node --import ./tests/three-resolve-hooks.mjs tests/test_asset_roundtrip.mjs` và `node --import ./tests/three-resolve-hooks.mjs tests/test_wave1_interchange.mjs`. Kiểm riêng CAD, UV, tệp phụ bằng `test_cad_roundtrip.mjs`, `test_xatlas_uv.mjs` và `test_rust_dcc_importers.mjs`. Sau build, chạy `node tests/test_dist_production.mjs` và `node tests/test_track3_embed_e2e.mjs`. Các lệnh này không thay việc mở sản phẩm.

Nguồn đối chiếu gồm [Khronos glTF](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html), [OpenUSD](https://openusd.org/release/api/group___usd_geom_linear_units__group.html), [3MF Core](https://github.com/3MFConsortium/spec_core), [OCCT](https://dev.opencascade.org/doc/overview/html/occt_user_guides_step.html), [xatlas](https://github.com/jpcy/xatlas), [meshoptimizer](https://github.com/zeux/meshoptimizer), [usd-gltf](https://github.com/richardmonette/usd-gltf), [Babylon.js](https://github.com/BabylonJS/Babylon.js) và [FLIP](https://github.com/NVlabs/flip). Bộ đối chiếu bên ngoài không phải phụ thuộc chạy của Studio. Giấy phép và cách đóng gói xem [THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md).
