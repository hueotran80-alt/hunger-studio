# Rust Render Kernel — Handoff & Định Hướng Kiến Trúc v1.0

Tài liệu này dành cho người/agent tiếp tục `crates/render_kernel/`, `crates/video_kernel/` và đường ống `WebGPU Cycles X`. Ngữ cảnh toàn dự án xem [AGENTS.md](../AGENTS.md#giai-đoạn-7-tái-cấu-trúc-đường-ống-render-v10-lấy-rust-làm-trung-tâm-kiến-trúc-3-engine-hợp-nhất).

## 1. Kiến trúc mục tiêu & Phạm vi hiện tại (hoàn tất v1.0 GĐ1–GĐ6 — 07/12/2026)

Hệ thống chỉ duy trì đúng **3 engine hợp nhất**:
1. **Unified WebGPU Wavefront** *(chủ lực GPU, giới hạn WebGPU 1.0 Core `<= 8` storage buffer/stage trên 24 WGSL stages qua 3 read-only `vec4<u32>` Mega-Buffers `accelMega`/`sceneAttrMega`/`lightTreeMega`, `TriAttr` 64 B, `WavefrontScheduler` `<150 ms`, Tiled Super-Tile WF-ReSTIR DI + 1D `ShadowRayQueue`, **SHaRC 32-bit** GI cache, **SVGF tách pha `svgf-decoupled.{wgsl,js}`** `0/8` SB thuần `texture_2d`/`texture_storage_2d`, xuất video Zero-Copy `new VideoFrame(offscreenCanvas)` chuẩn BT.709 + backpressure `encodeQueueSize > 2`, gỡ sạch `TRACE_WGSL`/`three-gpu-pathtracer`/alias `'megakernel'`, dựng cảnh qua Rust Scene ABI + GPU `mipmap-compute.wgsl`)*.
2. **Unified Rust CPU (`render_kernel.wasm` + `rk_cli` + `video_kernel.wasm`)** *(dự phòng khi thiếu WebGPU, nướng kết cấu `bake.rs`, và xuất video BT.709 I420 SIMD128; đã đồng bộ parity với WebGPU Cycles X gồm `OP_TEX_COORD`, 3D fBm Noise/Voronoi + `matInvWorlds`, Shadow Terminator C^1 + geometry offset, Random-Walk SSS `16–24` bước & denoiser demodulated variance)*.
3. **Raster (`raster-renderer.js`)** *(xem trước 60 FPS & chụp/xuất nháp với `FrameSource` WebGL 4K cấp phát lười)*.

**Đã có sẵn trong `crates/render_kernel/` & `crates/video_kernel/` (hoàn tất v1.0 GĐ1–GĐ6):**
- `scene_abi.rs`, `tangents.rs` (MikkTSpace), `bvh_cwbvh8.rs` (80B/nút + `wasm32 simd128` + lượng tử hóa 8-bit), `tlas.rs` (`invert_affine_4x4_to_3x4`, motion-union `build_blas_entry_with_prev`), `light_bvh.rs` (12-bin SAOH).
- BVH2/BVH4 (CPU), traversal 4-wide SIMD, `rk_refit`, `rk_set_mat_inv_worlds`, backfill `triAttr[ti*28+18]` trên Rust.
- Tách `TriGeom`/`TriAttr`, texture atlas RGBA8 + GPU `mipmap-compute.wgsl` (`-33%` CPU upload), bilinear + sRGB LUT + TBN normal map.
- Shader Graph VM (`node_vm.rs`): `OP_TEX_COORD = 13` (Object/World/UV/Normal), 3D fBm Noise & 3D Voronoi, bump per-object `p_obj`.
- Principled BSDF: GGX/VNDF anisotropic, clearcoat, sheen, Random-Walk SSS (`16–24` bước, Chiang albedo, hero wavelength + RGB MIS, wrap fallback khi `max_bounces < 2`), Shadow Terminator geometry offset + smooth C^1 attenuation, transmission + Beer–Lambert, AOV.
- NEE + MIS cho point/sphere/sun/spot/rect-area light (irradiance-weighted importance sampling + indirect firefly clamp); emissive mesh + HDRI.
- Volume fog đồng nhất, Sobol/QMC, adaptive sampling, variance-guided à-trous denoiser (`post.rs` demodulated variance + pair-max `sigma_inv2`), temporal reprojection.
- AgX/ACES/Neutral/Linear tone mapping; native CLI `rk_cli` và WASM bridge/Worker pool cho ảnh + video (`video_kernel` v3 BT.709 `+simd128`).

## 2. Bản đồ File hiện hành (Hoàn tất v1.0 GĐ1–GĐ6 — 07/12/2026)

| Thành phần | File hiện tại | Trạng thái v1.0 (GĐ1–GĐ6 ✅) |
|---|---|---|
| Kernel, scene, ABI, BVH, TLAS | `crates/render_kernel/src/{lib.rs, scene_abi.rs, tangents.rs, bvh_cwbvh8.rs, tlas.rs, light_bvh.rs, bvh.rs, env.rs, post.rs, node_vm.rs, bake.rs}` | **✅ Hoàn tất GĐ2, GĐ3 & GĐ6:** 5 module dựng cảnh + `TriAttr` 64 B (`31,64 MB` @ 518k tris); GĐ6 hoàn tất `OP_TEX_COORD`, 3D Noise/Voronoi, `rk_set_mat_inv_worlds`, Shadow Terminator, Random-Walk SSS (`16–24` bước), irradiance light IS + indirect clamp & `post.rs` demodulated variance (`353.274 B` `+simd128`). |
| Video kernel | `crates/video_kernel/src/lib.rs`, `js/render/video-kernel-bridge.js` | **✅ Hoàn tất GĐ6:** `vk_version() -> 3` (`42.143 B` `+simd128`), thêm `rgba_to_yuv420p_bt709` studio-swing SIMD128 + `compute_frame_diff` SIMD128; bridge xuất `BT709_COLOR_SPACE` & `rgbaToYuv420pBt709` dùng persistent WASM scratch (`0` alloc churn). |
| WebGPU Wavefront, ReSTIR DI, SHaRC GI, Mipmap & Limits | `js/render/webgpu-pathtracer.js`, `webgpu-wavefront.js`, `wf-scheduler.js`, `wf-shade-restir.{wgsl,js}`, `webgpu-restir-di.js`, `sharc-cache.{wgsl,js}`, `webgpu-wgsl-core.js`, `webgpu-upscaler.js`, `device-limits.js`, `mipmap-compute.{wgsl,js}` *(đã `git rm` `webgpu-restir-gi.js`)* | **✅ Hoàn tất GĐ1–GĐ4 & GĐ6:** Mega-Buffers `<= 8` SB, `<150 ms` tiling, Tiled WF-ReSTIR DI (`1D ShadowRayQueue`), gỡ alias `megakernel` & cổng `<4` đèn, **SHaRC 32-bit** (`sharc-cache.{wgsl,js}`, 4% `5×5` sparse, 11 MB VRAM), và hỗ trợ `{ offscreen: true }` (`OffscreenCanvas` cho video export Zero-Copy). |
| Bộ khử nhiễu `svgf-decoupled` (GĐ5) | `js/render/svgf-decoupled.wgsl`, `js/render/svgf-decoupled.js` | **✅ Hoàn tất GĐ5:** thuần `texture_2d` / `texture_storage_2d` (`0/8` storage buffer trên cả 5 stage; toàn pipeline Wavefront `<= 8` SB/stage trên 24 WGSL stages); tách `Diffuse`/`Specular`/`Clean` (Filament Clearcoat Kulla-Conty, `computeDecoupledBsdfAlbedos` `diffAlb + specAlb <= 1.0`), `X_virtual` (Perspective & Orthographic), bỏ cắt `rough < 0.08`, Pre-Blur 3×3 + ReLAX, tách AOV sương mù `T_vol * ... + L_vol`, đồng bộ `sharc-cache.wgsl` (`Test 28c`). Đạt `S1–S4` Cycles 256 spp + ảnh CC0 (`4/4`, `maxSubmit <= 130.16 ms < 150 ms`, `0` NaN/TDR/GPU validation errors). |
| Scene ABI Adapter *(đã xóa 4 JS builders cũ)* | `js/render/scene-abi-adapter.js` *(đã `git rm` `tlas-builder.js`, `cwbvh-builder.js`, `light-bvh.js`, `rust-scene-pack.js`)* | **✅ Hoàn tất GĐ2–GĐ3:** Bộ điều phối Three.js mỏng gọi `RenderKernel` ABI + phát `lightStableIds` ổn định + hỗ trợ fallback cho Worker. |
| Bridge, Snapshot & Video Export UI | `js/render/rust-render-bridge.js`, `rust-render-worker.js`, `pathtrace-scene.js`, `pathtrace-render.js`, `video-encoder.js`, `video-export.js`, `frame-source.js`, `js/ui/video-render-dialog.js` | **✅ Hoàn tất GĐ1 & GĐ6:** `rust-render-bridge.js`/`worker.js` nối `setMatInvWorlds`; `pathtrace-render.js` giữ hộp thoại WebGPU/Rust & `renderHeroFrame`; `video-encoder.js`/`video-export.js`/`frame-source.js` dùng `BT709_VIDEO_COLOR_SPACE` (kèm atom `colr`), backpressure `encodeQueueSize > 2`, WebGPU Zero-Copy `new VideoFrame(offscreenCanvas)` & Rust CPU I420 BT.709. |
| Native CLI & Test | `crates/render_kernel/src/bin/rk_cli.rs`, `tests/test_video_export.mjs`, `tests/test_rust_render.mjs`, `tests/test_webgpu_cycles_x.mjs`, `tests/test_svgf_decoupled.mjs`, `tests/svgf_realworld_ref.mjs` | **✅ Gates 1–9 PASS (07/12/2026):** `video_kernel` (`9/9`), `render_kernel` (`35/35`), `test_video_export.mjs` (`26/26`), `test_rust_render.mjs` (`23/23`, `8.992 ms @ 256×192×32spp`), `Round3` (`85/85`), `test_webgpu_cycles_x.mjs` (`36/36`, Stage 3 `maxSubmit=37,57 ms`, Stage 4 1.000 khung `avgSubmit=24,07 ms`, `maxSubmit=71,44 ms`, `over150ms=0`, `nans=0`), `run_all.sh --fast` (`68` nhóm chạy PASS), `run_browser_suites.mjs` (`14/14` / `215` checks, `0` blocked, `0` uncaught), `npm run build && npm run test:dist` (`9/9`, `86,0 MB / 140 file`). |

## 3. Build & test chuẩn

```bash
cargo test --release
RUSTFLAGS="-C target-feature=+simd128" cargo build --release --target wasm32-unknown-unknown --lib
cp target/wasm32-unknown-unknown/release/render_kernel.wasm vendor/wasm/render_kernel.wasm
node --import ./tests/three-resolve-hooks.mjs tests/test_rust_render.mjs
node --import ./tests/three-resolve-hooks.mjs tests/test_webgpu_cycles_x.mjs
bash tests/run_all.sh --fast
node tests/run_browser_suites.mjs
npm run build && npm run test:dist
```

Mỗi lần đổi Rust phải build lại WASM và copy artifact trước khi chạy test JS. Không chạy song song lệnh build WASM và test đọc artifact. **Lưu ý benchmark WASM:** luôn đo với Chrome DevTools đóng (DevTools mở làm WASM chậm 2–4×).

## 4. Trạng thái hoàn tất v1.0 (GĐ1–GĐ6 ✅ — 07/12/2026)

Toàn bộ lộ trình tái cấu trúc **v1.0 GĐ1–GĐ6** đã hoàn tất và qua đủ 9 cổng kiểm chứng:
1. **GĐ1 — ✅ Đã hoàn tất (03/12/2026):** Gỡ di sản `TRACE_WGSL`, `three-gpu-pathtracer`, `pathtrace-session.js`, `pathtrace-denoise.js`, nhánh `engine="gpu"`; cấp phát lười `FrameSource` WebGL 4K; tách `device-limits.js` & `Opt A1/A3`; sửa `camVisBit` (`2048u`).
2. **GĐ2 — ✅ Đã hoàn tất (03/12/2026):** Hợp nhất dựng cảnh (`scene_abi.rs`, `tangents.rs`, `bvh_cwbvh8.rs`, `tlas.rs`, `light_bvh.rs`) vào Rust WASM Zero-Copy ABI + GPU `mipmap-compute.wgsl`; xóa 4 JS builders cũ (`-3.978` dòng).
3. **GĐ3 — ✅ Đã hoàn tất (06/12/2026):** 3 read-only Mega-Buffers `vec4<u32>` (`TriAttr` 64 B, `31,64 MB` @ 518k tris), `WavefrontScheduler` (`<150 ms`), Tiled Super-Tile WF-ReSTIR DI (`1D ShadowRayQueue`), `lightStableIds`, gỡ alias `megakernel`.
4. **GĐ4 — ✅ Đã hoàn tất (06/12/2026):** Thay `webgpu-restir-gi.js` bằng **SHaRC 32-bit** (`sharc-cache.{wgsl,js}`, 4% `5×5` sparse, 11 MB VRAM).
5. **GĐ5 — ✅ Đã hoàn tất (07/12/2026):** Viết lại `js/render/svgf-decoupled.{wgsl,js}` thuần `texture_2d`/`texture_storage_2d` (`0/8` storage buffer trên cả 5 stage; toàn pipeline Wavefront `<= 8` storage buffer/stage trên 24 WGSL stages), tách `Diffuse`/`Specular`/`Clean` (Filament Clearcoat Kulla-Conty, `computeDecoupledBsdfAlbedos` `diffAlb + specAlb <= 1.0`), `X_virtual` (Perspective & Orthographic), bỏ ngưỡng cắt `rough < 0.08`, Pre-Blur 3×3 + ReLAX, tách AOV sương mù `T_vol * ... + L_vol`, đồng bộ `sharc-cache.wgsl` (`Test 28c`), đạt `S1–S4` Cycles 256 spp & ảnh CC0 (`4/4`, `maxSubmit <= 130.16 ms < 150 ms`).
6. **GĐ6 — ✅ Đã hoàn tất (07/12/2026):**
   - `crates/video_kernel` v3 (`vk_version() -> 3`, `42.143 B` `+simd128`): `rgba_to_yuv420p_bt709` studio-swing SIMD128 + `compute_frame_diff` SIMD128; `video-kernel-bridge.js` xuất `BT709_COLOR_SPACE` & `rgbaToYuv420pBt709` với persistent WASM scratch (`0` per-frame alloc/dealloc).
   - `video-encoder.js`, `video-export.js`, `frame-source.js`, `webgpu-pathtracer.js` (`{ offscreen: true }`): `BT709_VIDEO_COLOR_SPACE` + MP4 `colr`, backpressure `encodeQueueSize > 2` (`maxQueueSize = 2`), WebGPU Zero-Copy `new VideoFrame(offscreenCanvas)` (`zeroCopyFrames`) & Rust CPU I420 BT.709 (bỏ qua 2D `putImageData` khi không preview).
   - `crates/render_kernel` (`353.274 B` `+simd128`): `OP_TEX_COORD = 13` + 3D fBm Noise + 3D Voronoi (`node_vm.rs`) + `rk_set_mat_inv_worlds` (`rust-render-bridge.js`, `rust-render-worker.js`); `eval_shadow_terminator_offset`/`factor`; Random-Walk SSS (`16–24` bước, Chiang albedo, hero wavelength + RGB MIS, irradiance-weighted light IS + indirect firefly clamp, và `post.rs` demodulated variance + pair-max `sigma_inv2`).
   - **Kiểm chứng Gates 1–9 (07/12/2026):** `cargo test` `video_kernel` (`9/9`) & `render_kernel` (`35/35`), `test_video_export.mjs` (`26/26`), `test_rust_render.mjs` (`23/23`, `8.992 ms @ 256×192×32spp`), `test_shader_round3_regressions.mjs` (`85/85`), `test_webgpu_cycles_x.mjs` (`36/36`, Stage 3 `maxSubmit=37,57 ms`, Stage 4 1.000 khung `avgSubmit=24,07 ms`, `maxSubmit=71,44 ms`, `over150ms=0`, `nans=0`), `run_all.sh --fast` (`68` nhóm chạy PASS, bỏ qua 67–68 theo `--fast`), `run_browser_suites.mjs` (`14/14` suite / `215` kiểm tra, `0` blocked, `0` uncaught), `npm run build && npm run test:dist` (`86,0 MB / 140 file`, `9/9`).

*(Nợ P2 còn lại để dọn ở các vòng bảo trì sau được liệt kê nguyên trạng ở §5 bên dưới.)*

## 5. Ràng buộc & Cảnh báo chuyển giao

- Chạy CLI/headless; không mở GUI trừ khi người dùng yêu cầu.
- **Khóa bit cờ Wavefront (`wfPool[pBase+3u].z` trong `js/render/webgpu-wavefront.js`):** Bit `0..11` (`1u..2048u`) đã dùng hết (`64u` = `sssWalkReq`, `2048u` = `camVisBit` sau `alphaSkip`). Mọi cờ mới phải dùng từ bit `12` (`4096u`) trở lên.
- **Khóa bộ nhớ WASM (từ GĐ2):** `scene_abi.rs` dùng `rk_abi_pin()` dự phòng trên linear `WebAssembly.Memory` chuẩn (dễ tương thích không cần `+atomics`) và `WebGPUPathTracer.uploadScene` tự làm mới `abiViews` ngay sau `_ensureStubKernelForEnv` tránh tách `TypedArray` khi `memory.grow`. Dọn `blas_cache (>256)` chỉ được chạy ở `rk_abi_begin` (đầu khung), tuyệt đối không xóa giữa khung. Mức `<= 50 MB` đã đạt `1.30 MB` trên cảnh 518k **instanced** (`64×8.100`); lưới 518k **unique** vẫn cần `SceneAttrMegaBuf` ở GĐ3 để xuống dưới 50 MB.
- **Tài khoản P2 chuyển giao nhẹ (đã qua Staff/Principal Re-Audit Vòng 2: `0 P0, 0 P1`):** `tlas.rs` `uv1` chưa fallback `uv0`, `InstancedMesh` phát sáng lớn `>1024` chưa vào LightBVH NEE, `wfShadeMain` `alphaSkip` (`webgpu-wavefront.js:1090`) làm rơi `1024u` (`isVolPrimaryAov`) nếu tán xạ trước bề mặt alpha-cutout, `extractLocal` nhánh non-ABI không `kernel` chưa nhân `getColorDenormScale`, và `InstancedMesh` phát sáng nhỏ không băm `det` từng instance trong `worldSig`. *(Ghi chú: `bvh_cwbvh8.rs` `exp=-127`, `U.chunk.z & 4u`, `rk_abi_set_world_sig`, multi-pass `mipmap-compute.js` và `pathtrace-render.js` `triangleCount` đều đã vá & có test).*
- **4 điểm nóng `wasm32 simd128`:** (1) Gộp AABB + quét 12 thùng SAH/SAOH, (2) Lượng tử hóa 8-bit CWBVH8, (3) Giao cắt bó BVH4/tam giác trên `render_kernel`, (4) `RGBA→YUV420p` BT.709 trong `video_kernel`.
- Không ghi task đã hoàn thành thành TODO; cập nhật trạng thái thực tế cùng lúc khi đóng từng giai đoạn.
