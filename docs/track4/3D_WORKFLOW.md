# Dựng model, bố trí cảnh và chỉnh animation trong Hunger 3D Studio

**Cách chọn nhanh** — Xác định thứ cần đổi, thứ phải giữ và cách nhìn thấy kết quả. Mỗi lượt tập trung vào một việc. Với cảnh đang có, bắt đầu từ chỗ cần sửa. Với cảnh mới, thử hình khối, góc máy và chuyển động chính trước khi làm chi tiết.

## 1. Bắt đầu ngay trong Copilot

Mở Copilot. Với nhân vật đã có chuyển động, bấm **Time** rồi **Rig** trong lưới thẻ hoặc gửi lệnh dưới đây trong một tin nhắn riêng, không kèm ảnh. Kiểm tra cả hai thẻ sáng trước khi gửi yêu cầu tiếp theo.

```text
/skill timeline-nla character-mocap
```

> Chỉ kiểm tra nhân vật đang chọn. Trong đoạn 40–64, chân trái trượt lúc chống đất. Tìm nguồn điều khiển hông và cổ chân. Đo độ trượt trong hệ tọa độ thế giới. Báo những khung cần sửa và những gì chưa đo được. Giữ nguyên cảnh.

Sau khi xác định nguồn, yêu cầu sửa đúng đoạn trên bản sao. Bấm **Auto** hoặc gửi `/skill auto` để bỏ ghim khi đổi việc. `/skill list` hiển thị các thẻ và trạng thái ghim. Lệnh ghim mới thay danh sách cũ. Khi bấm thẻ thứ tư, thẻ ghim sớm nhất sẽ bị thay. Khi dùng lệnh, Copilot chỉ giữ ba tên hợp lệ đầu tiên, bỏ qua tên trùng.

**Local Only** ẩn lưới thẻ và dùng lời nhắc văn bản chỉ đọc. Các ví dụ ghim bên dưới áp dụng cho luồng Copilot có hỗ trợ thẻ. Nếu Copilot thiếu dữ liệu track hoặc quyền đọc cảnh, yêu cầu nó nêu rõ giới hạn trước khi đề xuất sửa.

- **Copilot trong web** dùng [14 thẻ](../../js/ai/copilot-skill-cards.js). Mặc định tối đa 3 thẻ mỗi lượt, phần hướng dẫn skill có 3.400 ký tự UTF-16. Ghim 1 thẻ chính, thêm 1 thẻ phụ khi cần, để chỗ cho ảnh hoặc ngữ cảnh. Auto dựa vào từ khóa và tín hiệu cảnh, có thể hiểu sai cụm phủ định. Ghim giúp ưu tiên, không khóa độc quyền hay cấp quyền gọi công cụ.
- **Codex hoặc agent ngoài** dùng [hunger-orchestrator](../../.agents/skills/hunger-orchestrator/SKILL.md) để chọn tài liệu chuyên môn theo giai đoạn. Đọc schema hiện hành trước khi gọi MCP. Các tên dạng `timeline.*` trong tài liệu là phương thức Agent API. Kiểm tra [khả năng từng môi trường](../../.agents/skills/hunger-orchestrator/references/api-parity.md) trước khi viết script. Worker không có quyền dùng DOM hay toàn bộ biến của trang.
- **Khi cần nhiều chuyên môn** chia việc theo kết quả bàn giao. Có thể tách các lượt đọc độc lập như đo tỷ lệ và đo chi phí cảnh. Mỗi lần chỉ một bên ghi vào cùng cảnh, vật liệu dùng chung hoặc Action. Lưu bản gốc trước thao tác phá hủy. Không tự đăng hoặc chia sẻ file.

## 2. Chọn theo đối tượng và mục đích

Mũi tên biểu thị chuyển lượt. Dấu cộng biểu thị hai chuyên môn phối hợp trong một lượt. Chỉ làm các phần liên quan tới đầu ra.

| Tình huống | Thứ tự thẻ đề xuất | Điều cần nhìn thấy trước khi đi tiếp |
|---|---|---|
| Sản phẩm, máy móc, xe | `cad-modeling` → `edit-modifiers` khi cần sửa lưới → `surface-pbr` | Đúng kích thước, trục quay, khe hở. Giữ B-Rep nếu cần STEP. |
| Nhà, nội thất, cảnh có thể đi vào | `reference-3d` + `cad-modeling` → `camera-lighting` | Đo chiều cao mắt, thử đường đi, cửa thông, tường đủ dày và tránh xuyên camera. |
| Địa hình, cây cối, phố đông | `cad-modeling` + `runtime-budget` → `camera-lighting` | Dựng thử một cụm. Đo chi phí khi nhân rộng. Chia tiền cảnh, trung cảnh, hậu cảnh theo góc thực. |
| Tượng, sinh vật, nhân vật cách điệu | `sculpt-polypaint` → `edit-modifiers` → `character-mocap` nếu cần biến dạng | Kiểm dáng từ trước, nghiêng và 3/4. Thử gập khớp trên lưới thô trước khi sơn. |
| Xe, robot, cánh cửa có chuyển động xác định | `cad-modeling` → `timeline-nla` | Nhóm riêng theo pivot. Kiểm hai đầu hành trình và va chạm ở giữa. Dùng driver khi có quan hệ cơ học. |
| Model nhập GLB, VRM, mocap | `character-mocap` → `timeline-nla` | Kiểm đơn vị, trục, tên xương, tư thế gốc, clip, root motion và các điểm tiếp xúc. |
| Đồ vật rơi, khớp, va chạm thực | `physics-rapier` → `timeline-nla` | Kiểm collider và neo, chạy đoạn ngắn, bake rồi tắt giải vật lý để so sánh. |
| Đã có model, chỉ đổi chất liệu | `surface-pbr` + `paint-bake` hoặc `shader-graph` | Kiểm đúng slot, UV và vùng dùng chung. Đối chiếu cùng ánh sáng, cùng camera. |
| Đã có cảnh, chỉ sửa nhịp hoặc nối động tác | `timeline-nla` → thêm `character-mocap` nếu lỗi khớp | Kiểm nguồn ghi từng kênh, vận tốc, tiếp xúc và hai phía của điểm nối. |
| Phim sản phẩm, camera bám đối tượng | `camera-lighting` + `timeline-nla` → `budget-export` | Xem thử khung đầu, giữa, cuối và từng điểm cắt trên đúng tỉ lệ màn hình. |
| Cảnh chậm hoặc file quá nặng | `runtime-budget` → thẻ của nguyên nhân → đo lại | So cùng thiết bị, độ phân giải, camera và frame. Giữ chất lượng ở cảnh cận. |

**Ví dụ phối hợp nhiều loại trong một cảnh.** Với nhân vật lái xe qua thành phố, chia thành các nhánh thân xe, bánh, người lái, đường phố và camera. Chọn một nguồn quãng đường. Khi lăn không trượt, góc quay bánh tính theo radian bằng quãng đường chia bán kính, dấu theo trục cục bộ. Ràng buộc tay vào điểm cầm sau khi kiểm trục lái. So chuyển động tương đối giữa xe, mặt đường và camera để tránh chạy gấp đôi. Chỉ nhân rộng phố khi thử xong một đoạn đường và một chu kỳ.

## 3. Phân bổ công sức

1. **Chốt phạm vi.** Với dự án mới, dùng [mẫu project contract](../../.agents/skills/hunger-project-contract/SKILL.md) cho kích thước theo mét, Y hướng lên, seed, danh sách bộ phận, nguồn và quyền sử dụng tài sản, góc máy cùng ngân sách. Ảnh đơn thiếu chiều sâu thì ghi rõ phần suy đoán. Với bản sửa, ghi lại phiên bản, đường dẫn đối tượng, ID, frame và kênh phải giữ.
2. **Dựng bản thô.** Chốt tỷ lệ, bố cục, phân cấp, tâm quay và phần rỗng. Với phim, thử camera cùng tư thế chính ngay ở bước này. Nếu sai dáng khi nhìn nhỏ, sửa khối trước.
3. **Thử đoạn khó nhất.** Chọn đúng điểm rủi ro như gập khuỷu, vật chạm sàn, bàn tay nắm, hai clip nối nhau hoặc vùng kính phản xạ. So trước và sau tại cùng frame. Khi sai, quay lại đúng nguồn gây lỗi.
4. **Hoàn thiện theo khoảng nhìn.** Dành hình học cho đường viền và chi tiết thấy rõ ở cự ly gần. Dùng vật liệu, normal map cho chi tiết nông. Chốt topology trước khi làm UV, skin và texture cuối. Sau mọi thay đổi topology, kiểm lại UV, morph, trọng số và cạnh tách.
5. **Thử đầu ra sớm.** Dùng một đoạn ngắn ở đúng engine, codec và tỷ lệ khung hình. Chỉ tăng độ phân giải, số mẫu hoặc nhân bản toàn cảnh sau khi đoạn thử đạt yêu cầu. Khi cần sửa, giữ lại các phần đã đạt.
6. **Bàn giao.** Ghi phiên bản, mục tiêu đã sửa, phạm vi đã kiểm, kết quả đo và phần chưa xác minh. Sau khi mở lại, xác nhận ID và liên kết track trước khi sửa tiếp.

| [Ngân sách của dự án](../../js/core/scene-budget.js) | Tam giác hiển thị | Draw calls | VRAM texture với mip | GLB |
|---|---:|---:|---:|---:|
| `mobile` · di động, AR | 30.000 | 40 | 32 MB | 5 MB |
| `product` · sản phẩm web | 50.000 | 60 | 64 MB | 8 MB |
| `architecture` · cảnh lớn, cảnh chính | 750.000 | 350 | 96 MB | 24 MB |
| `studio` · làm việc trên desktop | 2.000.000 | 600 | 512 MB | 64 MB |

Trong 5.4, [thanh thống kê](../../js/ui/viewport-budget-hud.js) khởi tạo ở `studio`. Trong khi đó `diag.budget()` mặc định đo **toàn cảnh** ở mức `architecture`. Khi so hai kết quả, chọn cùng mức và cùng phạm vi. Với cảnh giao cho web, chọn mức theo thiết bị đích. Trong trình duyệt, dùng `studio.inspectSceneBudget(root, {tier: 'studio'})` để đo một cụm hoặc truyền `null` thay `root` để đo toàn cảnh. Với MCP, chỉ dùng mức được schema hiện tại công bố.

Draw calls và dung lượng GLB trong bảng đo là ước tính. Kiểm FPS và kích thước file thật riêng. Nếu draw calls cao, ưu tiên [instancing của Three.js](https://threejs.org/docs/pages/InstancedMesh.html) cho phần lặp chung lưới và vật liệu. Nếu VRAM cao, kiểm bản đồ trùng và kích thước texture trước. Giữ riêng phần có pivot, rig, morph, ID hoặc track cần chỉnh.

## 4. Chỉnh animation mà vẫn giữ bản gốc

### Xác định nguồn trước khi thêm key

Đọc `timeline.status()`, lưu FPS, khung đầu/cuối, playhead, loop, auto-key và trạng thái phát. Xác nhận ID đối tượng và đúng đường dẫn thuộc tính. Tạm dừng trước khi sửa. Giữ một phiên bản có thể khôi phục. Nếu lệnh chỉ yêu cầu chẩn đoán, duy trì chế độ đọc.

| Nguồn | Cách kiểm | Cách sửa đúng phạm vi |
|---|---|---|
| Key trực tiếp | `timeline.listKeyframes(id)`, `timeline.getCurve(id, {channel})` | Với một key, dùng `timeline.updateFCurve` cho đúng kênh. So cả kênh bên cạnh nếu chung frame và kiểu nội suy. |
| Action, dải NLA | `timeline.listActions()`, `timeline.listNla(id)` | Để đổi riêng một dải, dùng `timeline.manageNla(id, {op: 'update_strip', trackId, stripId, patch})`. Nếu dải lặp nhiều lần, thay đổi có thể ảnh hưởng mọi lần lặp của dải đó. Kiểm vùng chồng, scale, repeat và influence. |
| Clip nhập, mocap | `anim.clips(id)` cho biết clip có sẵn. Trong trình duyệt, `app.timelineEngine.getAttachedClip(object)` cho biết clip gắn vào đúng root. | Thử tốc độ qua `anim.play` và tua bằng `anim.seek` theo giây trên mixer đang tồn tại. Đây là phát thử. Gắn clip mới cùng root sẽ thay clip đang gắn. Lưu và kiểm riêng bản chỉnh cần tồn tại sau mở lại. |
| Xương, IK, trượt chân | `rig.status`, `rig.listBones`, `rig.inspectWeights` và kiểm track xương gốc | Xác nhận tên xương trên rig và track. Tên sai có thể rơi về kênh vật thể. So vị trí bàn chân với điểm tựa trong toàn khoảng tiếp xúc. |
| Driver hoặc vật lý | `timeline.listDrivers({agentId: id})`, `physics.status`, `physics.listJoints` | Sửa đầu vào hoặc giới hạn. Xác nhận trục và khoảng thời gian trước khi bake. So bản bake với mô phỏng, tắt nguồn chạy đồng thời. |

**Khi đường cong đúng nhưng hình vẫn sai**, xem thứ tự trong [TimelineEngine.evaluate](../../js/animation/timeline-engine.js). NLA → key vật thể và xương → clip gắn vào vật thể → camera turntable → driver. Nguồn chạy sau có thể thay giá trị đã tính. So `timeline.evalCurve` với tư thế thật sau khi tua. Nếu vẫn lệch, kiểm tra cấp cha, mixer độc lập và mô phỏng đang chạy. So trong cùng hệ tọa độ.

**Khi clip và key cùng ghi một thuộc tính**, clip đang hoạt động ở trọng số đầy đủ quyết định giá trị ở bước áp clip. Track `.position` ghi cả ba trục. Track `.position[x]` chỉ ghi X, nên Y và Z vẫn theo key hoặc NLA. Key gốc vẫn còn. Tắt clip rồi tua lại để xem riêng tác dụng của key. Camera turntable và driver vẫn có thể thay đổi kết quả sau bước này.

**Thử tua lặp.** Ở 24 fps, bắt đầu từ frame 100, một clip `.position` đưa root từ X = 0 đến 12 m tuyến tính trong 3 giây. Đặt thêm key `position.x` = 1 m tại 124. Tua 100 → 124 → 124 → 125 → 124. [Kiểm thử hồi quy](../../tests/test_timeline_clip_playback.mjs) yêu cầu cả ba lần về 124 đều cho **4 m** khi clip bật, và **1 m** sau khi gỡ clip rồi tua lại. Với clip chỉ phát một lần, kiểm tra thêm việc giữ tư thế cuối và tua ngược vào giữa clip.

### Chỉnh nhịp, điểm chạm và vòng lặp

- Đặt mốc chuẩn bị, chuyển động chính, tiếp xúc, hồi và dừng. Xem trước bằng pose giữ, sau đó tinh chỉnh F-Curve. Dùng `linear` cho vận tốc đều, `step` cho giữ pose, `bezier` hoặc easing cho tăng giảm tốc. Kiểm cực trị giữa các key. Với vòng quay lớn, thêm mốc trung gian để từng bước quay nhỏ hơn nửa vòng và kiểm chiều quay.
- Tăng tốc theo hệ số k dương quanh mốc A bằng `frame mới = A + (frame cũ − A) / k`. Ví dụ đoạn 40–64 nhanh gấp đôi thành 40–52. Lập bảng đích trước khi dời để tránh đè key. Kiểm chỗ nối với đoạn sau. Không đổi FPS cả dự án để sửa một động tác.
- Với tiếp xúc, đo độ lệch lớn nhất giữa điểm bám và điểm tựa **từng frame**. Nếu điểm tựa chuyển động, tính trong hệ cục bộ của điểm tựa. Chọn sai số theo kích thước và góc quay. Khi lặp, so cả tư thế và hướng vận tốc ở hai phía đường nối. Tách phần tiến của root nếu chu kỳ có di chuyển.
- Trong [clip trên timeline](../../js/animation/timeline-engine.js), thời gian theo giây là `max(0, (frame − startFrame) / fps)`. Driver nhận `frame / fps`. Mốc đầu khác 0 sẽ tạo chênh lệch. Giữ nguyên mốc timeline khi chỉ xuất một đoạn. [Three.js AnimationMixer](https://threejs.org/docs/pages/AnimationMixer.html) nhận thời gian theo giây khi gọi `setTime`.
- Khi đạt yêu cầu, xem ở tốc độ thật và tua ngược. Kiểm các kênh ngoài phạm vi cùng frame ngay trước và sau đoạn sửa. Trả lại playhead, auto-key, camera, lựa chọn và chế độ phát nếu chúng không thuộc thay đổi được yêu cầu.

### Ví dụ đã kiểm tra trong engine

Vòng lặp 3 giây, 24 fps, bắt đầu ở frame 100. Timeline phát lặp quay về đầu khi chạm 172. [Bộ xuất video](../../js/render/video-export.js) lấy `floor((endFrame − startFrame) / frameStep) + 1` mẫu.

| Cấu hình | Số hình | Thời lượng đầu ra |
|---|---:|---:|
| Xuất 100–171, bước 1, 24 fps | 72 | 3 s |
| Xuất 100–172, bước 1, 24 fps | 73 | 3,042 s, có thể lặp hình đầu |
| Xem thử 100–171, bước 2, 12 fps | 36 | 3 s |

Với động tác phát một lần, đặt tư thế kết thúc trên một frame thực sự được mã hóa. Kiểm cả điểm cuối khi clip dừng và khi lặp.

## 5. Tra cứu đủ bộ skill

Tên bên trái dùng cho `/skill` trong web. Tên bên phải là tài liệu dành cho agent ngoài.

| Thẻ | Skill | Khi cần |
|---|---|---|
| `studio-guide` | [hunger-orchestrator](../../.agents/skills/hunger-orchestrator/SKILL.md) | Copilot hướng dẫn từng thao tác. Agent ngoài điều phối nhiều giai đoạn. |
| `reference-3d` | [hunger-project-contract](../../.agents/skills/hunger-project-contract/SKILL.md) | Ảnh, bản vẽ, tỷ lệ, thông số phải giữ |
| `cad-modeling` | [hunger-parametric-cad](../../.agents/skills/hunger-parametric-cad/SKILL.md) | Hình học có kích thước, khối, mô-đun, phần lặp |
| `edit-modifiers` | [hunger-edit-modifiers](../../.agents/skills/hunger-edit-modifiers/SKILL.md) | Đỉnh, cạnh, mặt, bevel, stack |
| `sculpt-polypaint` | [hunger-sculpt-polypaint](../../.agents/skills/hunger-sculpt-polypaint/SKILL.md) | Dáng hữu cơ, remesh, màu đỉnh |
| `surface-pbr` | [hunger-surface-pbr](../../.agents/skills/hunger-surface-pbr/SKILL.md) | UV, PBR, decal, tỷ lệ texture |
| `paint-bake` | [hunger-paint-bake](../../.agents/skills/hunger-paint-bake/SKILL.md) | Lớp sơn, mặt nạ, bake bản đồ |
| `shader-graph` | [hunger-shader-graph](../../.agents/skills/hunger-shader-graph/SKILL.md) | Logic node, TSL, kiểm biên dịch |
| `character-mocap` | [hunger-character-mocap](../../.agents/skills/hunger-character-mocap/SKILL.md) | Rig, skin, IK, retarget, VRM |
| `timeline-nla` | [hunger-timeline-nla](../../.agents/skills/hunger-timeline-nla/SKILL.md) | Timing, F-Curve, Action, NLA, driver |
| `physics-rapier` | [hunger-physics-rapier](../../.agents/skills/hunger-physics-rapier/SKILL.md) | Collider, khớp, giới hạn, motor, bake mô phỏng |
| `camera-lighting` | [hunger-camera-look](../../.agents/skills/hunger-camera-look/SKILL.md) | Ống kính, phơi sáng, ánh sáng, engine video |
| `runtime-budget` | [hunger-runtime-budget-agent](../../.agents/skills/hunger-runtime-budget-agent/SKILL.md) | Chi phí cảnh, LOD, giao cắt, chẩn đoán |
| `budget-export` | [hunger-multizoom-qa-delivery](../../.agents/skills/hunger-multizoom-qa-delivery/SKILL.md) | Kiểm nhiều góc, định dạng, mở lại, bàn giao |
| Ngoài Copilot | [hunger-harness-governor](../../.agents/skills/hunger-harness-governor/SKILL.md) | Kỷ luật phát triển repo, kiểm thử và tài liệu |

## 6. Kiểm trước khi giao

- **Cảnh và ảnh** — So toàn cảnh, 3/4, mặt sau, chi tiết và điểm tiếp đất. Thêm góc bên trong nếu có không gian di chuyển. So ảnh tham chiếu ở cùng góc và tiêu cự. Kiểm ánh sáng ở đúng engine giao hàng.
- **WBS** — Lưu phiên bản mới, mở trong phiên sạch. Kiểm lại cây đối tượng, vật liệu, liên kết với node con và tư thế ở các mốc đã đo. Giữ nguồn riêng cho dữ liệu chưa xác minh khả năng lưu.
- **GLB** — Kiểm phạm vi xuất gồm các node đích. [Khronos mô tả kênh và bộ lấy mẫu](https://github.khronos.org/glTF-Tutorials/gltfTutorial/gltfTutorial_007_Animations.html) cùng [liên kết da và xương](https://github.khronos.org/glTF-Tutorials/gltfTutorial/gltfTutorial_020_Skins.html). Với NLA, driver, IK hoặc vật lý, kiểm clip kết quả và bake khi cần. Nhập lại, so thời lượng, track, tư thế, hướng và vật liệu. Kiểm riêng trên ứng dụng đích nếu cần tương thích.
- **Video** — Chạy `video.probe` khi có. Kiểm kích thước, số hình, FPS, thời lượng, âm thanh nếu yêu cầu và giải mã file đã xuất. Nếu dùng quay màn hình, ghi rõ phần giao diện và phần render. Không suy ra tốc độ thời gian thực từ video ghép khung.

### Mẫu giao việc có thể sao chép

```text
Tạo mới / chỉ kiểm tra / chỉnh bản có sẵn …
Đầu ra và thiết bị đích …
Đối tượng, phiên bản, thứ phải giữ …
Nguồn hình, kích thước, góc nhìn hoặc frame tham chiếu …
Chuyển động, FPS, khoảng frame, loop hay một lần, điểm tiếp xúc …
Làm trước một mẫu ở đoạn khó nhất. Kiểm bằng …
Báo phần đã đo, phần còn ước lượng và cách mở lại kết quả.
```

> **Ví dụ chỉnh một key.** Trên bản sao, kiểm đúng đối tượng đang chọn và nguồn điều khiển position.y. Nếu key trực tiếp ở 36 và đích 42 trống, chuyển riêng key đó sang 42. Giữ nguyên FPS, hai trục còn lại và camera. So ở 35, 36, 39, 42, 43 cùng hai key lân cận. Nếu clip hay driver ghi đè thì dừng thao tác ghi và báo nguồn.

> **Ví dụ dựng cảnh.** Dựng phòng đọc theo hai ảnh, lấy chiều cao cửa 2,1 m làm chuẩn. Hãy dựng khối phòng và một cụm kệ, kiểm lối đi từ ngang mắt, rồi đo chi phí khi nhân thành tám cụm. Chỉ hoàn thiện vân gỗ ở vùng máy đi qua. Bàn giao WBS và một ảnh 16∶9, kiểm lại bằng cách mở file mới.
