# Nâng cấp thanh toán và xoá tài khoản

Bản sửa AUD-SEC-10 dùng cùng một đoạn SQL cho cài mới và nâng cấp. Kiểm thử cục bộ không cấp quyền triển khai, thay đổi chi phí hay bật bán credit. Các giá trị mặc định của `COST_SAVE_PROJECT`, `COST_UPLOAD_ASSET` và `COST_AI_CHAT` vẫn bằng 0. Kiểm tra riêng `freeMode` và `billingEnabled` tại `GET /api/cloud/status`.

## Chọn đúng SQL

- Cài mới trên Supabase bằng toàn bộ [supabase_schema.sql](supabase_schema.sql).
- Nâng cấp từ schema của PR #52 bằng phần nằm giữa hai dấu mốc AUD-SEC-10. Từ thư mục gốc, lệnh sau chỉ in giao dịch để kiểm tra và dán vào SQL Editor của môi trường được phép.

```sh
{
  printf 'begin;\n'
  sed -n '/^-- BEGIN AUD-SEC-10$/,/^-- END AUD-SEC-10$/p' cloudflare/supabase_schema.sql
  printf 'commit;\n'
}
```

1. Sao lưu và kiểm tra khả năng khôi phục. Trước khi chuyển phiên bản, tạm dừng checkout, webhook và xoá tài khoản. Giữ danh sách đơn chưa xử lý để đối chiếu sau. Worker cũ dùng RPC bốn tham số sẽ không tương thích với RPC sáu tham số.
2. Chạy thử trên bản sao riêng. Kiểm tra số đơn trước và sau, khoá ngoại, quyền và các hồ sơ mồ côi. Dùng `rollback;` thay `commit;` để thử hoàn tác trước khi ghi. Khi có lỗi sau commit, giữ các đường ghi tạm dừng, khôi phục bản sao đã xác minh cùng Worker tương thích hoặc sửa tiếp trên bản sao. Không phục hồi CASCADE cho đơn hàng.
3. Sau khi SQL hoàn tất, dùng Worker cùng phiên bản. Đối chiếu thông báo đến muộn và đơn cũ trước khi mở lại luồng ghi. Không suy diễn tỷ giá hoặc gán giá hiện hành cho đơn Lemon Squeezy cũ thiếu thông tin. Các đơn đó phải đối chiếu thủ công. SePay cũ dùng lại số VND đã lưu.
4. Khoá ngoại từ hồ sơ sang Auth ban đầu là `NOT VALID`, vẫn áp dụng với hồ sơ mới. Kiểm tra bằng truy vấn sau. Nếu kết quả bằng 0, có thể chạy `alter table public.cloud_users validate constraint cloud_users_auth_fkey;`. Không tự xoá hồ sơ mồ côi.

```sql
select count(*) as missing_auth
from public.cloud_users u left join auth.users a on a.id = u.id
where a.id is null;
```

## Đối chiếu đơn hàng

- Với [SePay](https://developer.sepay.vn/vi/sepay-webhooks/xac-thuc), chế độ HMAC cần `X-SePay-Timestamp` theo giây và `X-SePay-Signature` ký thời điểm, dấu chấm và các byte gốc. Worker giới hạn sai lệch 5 phút, chỉ chấp nhận chế độ API Key riêng khi không cấu hình HMAC. Các bên mô phỏng chỉ ký body phải cập nhật trước khi chuyển đổi.
- Đối chiếu số tài khoản nhận đã cấu hình trong Studio, mã đơn, mã giao dịch và số tiền VND nguyên dương. Giữ số 0 đầu tài khoản. Worker dùng `accountNumber`, chỉ dùng `subAccount` khi trường đầu trống.
- [Lemon Squeezy](https://docs.lemonsqueezy.com/api/orders/the-order-object) dùng `store_id`, `first_order_item.variant_id`, `currency`, `total` và ID đơn. Cấu hình `LEMONSQUEEZY_STORE_ID`, `LEMONSQUEEZY_CURRENCY` cùng `LEMONSQUEEZY_VARIANT_<GÓI>`. Với ngoại tệ cần thêm `LEMONSQUEEZY_MIN_<GÓI>` theo đơn vị nguyên của `total` (USD tính bằng cent). Các hậu tố là `STARTER`, `PRO`, `STUDIO`. Với VND, Studio đối chiếu trực tiếp giá VND của gói. Không đưa khoá bí mật vào file cấu hình.
- Đơn mới lưu mức tối thiểu, tiền tệ và variant tại checkout. Worker đối chiếu tiền tệ và variant với cả cấu hình và đơn. RPC kiểm lại giá đã chốt khi khoá dòng. Chỉ giá trị `applied` cùng `reason` xác nhận kết quả nghiệp vụ. HTTP 200 có thể là một webhook đã nhận nhưng bị bỏ qua.
- Trước GA, kiểm tra từng gói và chữ ký với tài khoản thử riêng, gồm cả test mode, thuế, giảm giá, hoàn tiền và gửi lại cùng sự kiện. Chưa có dữ liệu chứng minh khả năng tương thích cổng thật chỉ từ các mẫu ký cục bộ.

## Khi xoá tài khoản

[Supabase Auth](https://supabase.com/docs/guides/auth/managing-user-data) có thể chặn xoá nếu người dùng còn sở hữu tệp Storage. Kiểm tra quyền sở hữu tệp cũ trước khi chuyển đổi. Với `E_AUTH_DELETE`, xác minh trạng thái Auth trước khi thử lại. Không xoá hồ sơ thủ công để bỏ qua lỗi. Xoá Auth thành công sẽ gỡ hồ sơ, giữ giao dịch với `user_id = NULL` và thay toàn bộ `meta` bằng `{"anonymized":true}`. Mã đơn và mã giao dịch vẫn dùng được để đối soát, cần giới hạn quyền và thời gian lưu theo chính sách kế toán.

Nếu có `E_CLEANUP_PENDING` hoặc kết nối mất sau bước xoá Auth, kiểm tra `public.cloud_storage_cleanup` bằng quyền quản trị. Duyệt cả hàng tồn khi xoá từ bảng quản trị Auth. Bảng này chứa tạm UUID và đường dẫn riêng tư. Chưa có tiến trình nền tự thử lại.

1. Xác nhận hồ sơ và tài khoản Auth đã mất. Đối chiếu từng đường dẫn với UUID của bản ghi. Dừng nếu sai chủ sở hữu.
2. Xoá đúng các khoá `user_uploads/<uuid>/…` trong R2 và `<uuid>/…` trong bucket Supabase đã cấu hình. Có thể có cả hai loại trên cùng một dòng. Kiểm tra lại nếu tác vụ trước chỉ xoá được một phần.
3. Chỉ xoá đúng hàng chờ tương ứng khi đã xác nhận hết tệp. Giữ hàng chờ nếu có lỗi. Không chép danh sách đường dẫn hoặc khoá vào nhật ký công khai.

## Kiểm chứng ngoại tuyến

Chạy tuần tự `node tests/test_cloudflare_worker.mjs`, `node tests/test_pre_ga_mutations.mjs`, `node tests/test_cloud_client.mjs` và `node tests/test_pre_ga_postgres.mjs`. Bài SQL cần bộ công cụ PostgreSQL đầy đủ trong `pg_config --bindir` và tài khoản thường. Nó tạo cụm tạm trên Unix socket riêng và tự dọn. Các bài này không kết nối dự án Supabase của người dùng.
