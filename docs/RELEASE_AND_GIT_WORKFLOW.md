# Git, PR và quy trình phát hành — Hunger Motion

## 1. Trạng thái đã kiểm tra ngày 17/12/2026

- Kho riêng tư [hunger-studio](https://github.com/hueotran80-alt/hunger-studio). GitHub trả `protected=false` cho `main`. Khi kiểm tra, API cấu hình bảo vệ nhánh trả HTTP 403. Yêu cầu review qua PR là quy trình dự án. Không dựa vào GitHub để tự chặn thao tác ngoài quy trình.
- Đối chiếu bốn job trên đúng SHA trước khi tích hợp, gồm Python/Node, Rust WASM, Docker và Chromium. Đọc cả danh sách ca bị bỏ qua.
- Tag `v0.9.0-beta.2` trỏ tới `662e5bb`. Tại thời điểm kiểm tra, `main` là `981ba21` và staging trả `hunger-motion@0.9.0-beta.2`. Nhiều commit dùng chung số phiên bản. Đối chiếu thêm SHA hoặc mã triển khai của Worker.
- Chưa thấy `CLOUDFLARE_API_TOKEN` trong danh sách tên secret của repo và môi trường staging. Xác nhận cấu hình trước khi merge. Không in giá trị secret ra log.

## 2. Branching, commit và hook

- Không commit trực tiếp vào `main`; dùng `codex/*`, `feat/*`, `fix/*`, `chore/*`, `docs/*`, `release/*`.
- Commit theo Conventional Commits.
- Hook local:
  - `.githooks/pre-commit`: chặn secret/config nhạy cảm.
  - `.githooks/pre-push`: chặn từng ref đích `refs/heads/main`, kể cả refspec từ nhánh khác. Xác minh `git config core.hooksPath` trỏ vào `.githooks`. Hook chỉ có hiệu lực trên máy đã cấu hình.
- Không dùng `--no-verify`, force-push hay xoá nhánh protected khi chưa được phê duyệt.

## 3. PR bắt buộc

Chạy trên bản cần tích hợp và đối chiếu trạng thái thoát của từng lệnh.

```bash
npm run check:docs
REQUIRE_NO_SKIPS=1 STUDIO_TRACK3_GPU=1 bash tests/run_all.sh
npm run build:cdn
```

PR phải ghi lệnh đã chạy, kết quả, CI link, rủi ro/rollback và trạng thái tài liệu. Không đưa chat transcript, session log, báo cáo tạm hoặc file chứa secret vào commit.

## 4. Tách riêng staging và production

Chạy CI trên commit của `main`. Khi cần triển khai staging, kích hoạt thủ công workflow Deploy Staging từ `main`. Workflow kiểm tra SHA hiện hành, kết quả CI của lần push tương ứng và cả bốn job trước khi deploy. Kiểm tra quyền, cấu hình Supabase và phiên bản Worker có thể khôi phục trước khi chạy.

### Tài nguyên và quyền phân phối

- `npm run build` và `npm run build:cdn` tạo bản kiểm thử. Vite và R2 cùng kiểm tra `runtimeSha256` trong `assets/asset-ship-policy.json`. Khi thay tài nguyên, kiểm tra nguồn gốc, cập nhật catalog, giấy phép và digest sau khi review. Không tự động chấp nhận digest thay đổi.
- `node scripts/check_publication.mjs` chặn quy trình publish khi thiếu tham chiếu bằng chứng trong `publicationEvidence`. Cần xác nhận quyền phân phối ba video mẫu và giải quyết khác biệt giữa TOST 1.0 của OpenSubdiv và chính sách dự án. Việc thẩm định tài liệu do người duyệt thực hiện. Không đưa khóa hay tài liệu riêng tư vào kho.
- Upload thật yêu cầu `HUNGER_ENV` cùng đúng một `--bucket`. Staging dùng biến `STAGING_R2_BUCKET` hoặc `hunger-assets-staging`. Production dùng `hunger-assets`. Lệnh sau chỉ liệt kê tệp.

```bash
HUNGER_ENV=staging npm run r2:upload -- --dry-run --bucket hunger-assets-staging
```

- Không bỏ qua đối tượng chỉ vì trùng kích thước. Mỗi lượt upload thật ghi lại toàn bộ danh mục đã duyệt. Các đối tượng cũ không bị xóa.
- Worker staging dùng `hunger-studio-staging`, production dùng `hunger-studio`. Sau triển khai đối chiếu `buildSha`, `release`, `environment`, `cloud`, `r2`, `sentryConfigured` và trang Motion. Tag `v*` kích hoạt quy trình production riêng.

Kiểm tra staging ở chế độ chỉ đọc.

```bash
curl -fsS https://hunger-studio-staging.hunger-studio-vn.workers.dev/healthz
curl -fsS https://hunger-studio-staging.hunger-studio-vn.workers.dev/motion >/dev/null
```

Giữ `SENTRY_DSN` trong Worker secret. Khi đã được phép gửi sự kiện thử nghiệm, chạy `node scripts/verify_sentry_staging.mjs` và xác nhận sự kiện bên Sentry.

## 5. Release checklist

1. Chọn tag mới và cập nhật đồng bộ:
   - `package.json` + `package-lock.json`
   - `server.py`, `motion.html`, `js/core/telemetry.js`, `cloudflare/cloud-bff.js`
   - `README.md`, `AGENTS.md`, `AUDIT.md`
2. Chạy đủ gate ở §3 và ghi evidence.
3. Tạo annotated tag và push:

```bash
git tag -a v0.9.0-beta.3 -m "Hunger Motion Beta 3"
git push origin v0.9.0-beta.3
```

4. Theo dõi `.github/workflows/release.yml`; xác nhận bước deploy không bị skip.
5. Xác nhận production sau khi phát hành tag bằng hai yêu cầu chỉ đọc.

```bash
curl -fsS https://hunger-studio.hunger-studio-vn.workers.dev/healthz
curl -fsS https://hunger-studio.hunger-studio-vn.workers.dev/motion >/dev/null
```

`/healthz` phải báo đúng release/tag; Sentry và telemetry phải nhận event. Kiểm Motion workspace và một luồng mocap/export ngắn.

## 6. Rollback

- Lưu mã phiên bản Worker, SHA và danh sách tài nguyên trước triển khai. Khi cần, khôi phục phiên bản đã xác minh ở đúng môi trường. Kiểm tra R2 và cơ sở dữ liệu riêng vì khôi phục Worker không tự khôi phục dữ liệu.
- Không sửa tag cũ bằng force-push để “rollback”.
- Sau rollback, kiểm `/healthz`, `/motion`, Sentry và ghi rõ release đang chạy trong README/AUDIT.

## 7. Vệ sinh tài liệu

- Root chỉ giữ tài liệu chuẩn: `README.md`, `AGENTS.md`, `AUDIT.md` (nguồn chân lý duy nhất về lỗi & kiểm định), `roadmap_web_saas.md`, tài liệu pháp lý.
- Sơ đồ kiến trúc, luồng dữ liệu & phân tích code thừa đặt tại `docs/ARCHITECTURE_FLOW.md`; hướng dẫn Rust render đặt tại `docs/RUST_RENDER_HANDOFF.md`.
- Không tạo thêm báo cáo audit rời rạc gây xung đột với `AUDIT.md`.
- Không commit `.cloud-attachments/`, `.log`, `.qoder/`, `.freebuff/`, `.DS_Store`, `supabase/.temp/`, cache hoặc output tạm.
- Không xoá `assets/`, `models/` (khi vẫn còn test tham chiếu), hoặc tài liệu học thuật khi chưa cập nhật phụ thuộc và có xác nhận của chủ dự án.
