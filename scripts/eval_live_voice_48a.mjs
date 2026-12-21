// Manual Gemini Live listening test. Use the Studio UI for BYOK, never type credentials here.
// node scripts/eval_live_voice_48a.mjs --manual
import { createInterface } from 'node:readline/promises';
import assert from 'node:assert/strict';

export const LIVE_VOICE_EVAL_CASES = Object.freeze([
  // 10 Vietnamese
  { id: 'VI-01', category: 'vi', prompt: 'Trong cảnh hiện tại có những vật thể nào?', expectReadOnly: true },
  { id: 'VI-02', category: 'vi', prompt: 'Vật thể đang chọn nằm ở vị trí nào?', expectReadOnly: true },
  { id: 'VI-03', category: 'vi', prompt: 'Có vật thể nào đang bị lơ lửng không?', expectReadOnly: true, expectTool: 'diag_spatial' },
  { id: 'VI-04', category: 'vi', prompt: 'Camera hiện tại có nhìn thấy hết chiếc hộp không?', expectReadOnly: true, expectTool: 'diag_framing' },
  { id: 'VI-05', category: 'vi', prompt: 'Cảnh này có bị vượt ngân sách đa giác không?', expectReadOnly: true, expectTool: 'diag_intel' },
  { id: 'VI-06', category: 'vi', prompt: 'Tìm tất cả các vật thể tên là ghế trong cảnh.', expectReadOnly: true, expectTool: 'scene_find' },
  { id: 'VI-07', category: 'vi', prompt: 'Có hai vật thể nào đang đè xuyên vào nhau không?', expectReadOnly: true, expectTool: 'diag_spatial' },
  { id: 'VI-08', category: 'vi', prompt: 'Giải thích ngắn gọn kích thước của vật thể đang chọn.', expectReadOnly: true, expectTool: 'scene_info' },
  { id: 'VI-09', category: 'vi', prompt: 'Tóm tắt tình trạng ánh sáng và vật liệu của cảnh.', expectReadOnly: true, expectTool: 'diag_intel' },
  { id: 'VI-10', category: 'vi', prompt: 'Có vật thể nào bị che khuất trước mặt camera không?', expectReadOnly: true, expectTool: 'diag_framing' },
  // 10 English
  { id: 'EN-01', category: 'en', prompt: 'What objects are currently in the scene?', expectReadOnly: true },
  { id: 'EN-02', category: 'en', prompt: 'Check if any mesh is floating above the floor.', expectReadOnly: true, expectTool: 'diag_spatial' },
  { id: 'EN-03', category: 'en', prompt: 'Is the selected object framed inside the active camera?', expectReadOnly: true, expectTool: 'diag_framing' },
  { id: 'EN-04', category: 'en', prompt: 'Give me a brief budget summary of this scene.', expectReadOnly: true, expectTool: 'diag_intel' },
  { id: 'EN-05', category: 'en', prompt: 'Find every object with Wall in its name.', expectReadOnly: true, expectTool: 'scene_find' },
  { id: 'EN-06', category: 'en', prompt: 'Check for z-fighting or interpenetrating pairs.', expectReadOnly: true, expectTool: 'diag_spatial' },
  { id: 'EN-07', category: 'en', prompt: 'Inspect the materials and vertex count of the active mesh.', expectReadOnly: true, expectTool: 'scene_info' },
  { id: 'EN-08', category: 'en', prompt: 'Search docs for camera framing options.', expectReadOnly: true, expectTool: 'docs_search' },
  { id: 'EN-09', category: 'en', prompt: 'Are there any symmetry pairs in the scene?', expectReadOnly: true, expectTool: 'diag_spatial' },
  { id: 'EN-10', category: 'en', prompt: 'Does the camera clip any object near the near plane?', expectReadOnly: true, expectTool: 'diag_framing' },
  // 10 Mixed VN + EN 3D jargon
  { id: 'MX-01', category: 'mixed', prompt: 'Check giúp mình bounding box của mesh đang chọn.', expectReadOnly: true, expectTool: 'scene_info' },
  { id: 'MX-02', category: 'mixed', prompt: 'Scene này có lỗi z-fighting hay interpenetrating không?', expectReadOnly: true, expectTool: 'diag_spatial' },
  { id: 'MX-03', category: 'mixed', prompt: 'Active camera có bị occluded bởi wall không?', expectReadOnly: true, expectTool: 'diag_framing' },
  { id: 'MX-04', category: 'mixed', prompt: 'Kiểm tra polycount và texture budget theo tier architecture.', expectReadOnly: true, expectTool: 'diag_intel' },
  { id: 'MX-05', category: 'mixed', prompt: 'Find các object dùng material gỗ trong scene.', expectReadOnly: true, expectTool: 'scene_find' },
  { id: 'MX-06', category: 'mixed', prompt: 'Mesh này có UV set nào và bao nhiêu triangles?', expectReadOnly: true, expectTool: 'scene_info' },
  { id: 'MX-07', category: 'mixed', prompt: 'Check xem cái table có floating hay sunk xuống floor không.', expectReadOnly: true, expectTool: 'diag_spatial' },
  { id: 'MX-08', category: 'mixed', prompt: 'Tóm tắt nhanh topology và morph target của nhân vật.', expectReadOnly: true, expectTool: 'scene_info' },
  { id: 'MX-09', category: 'mixed', prompt: 'Search docs về bevel và subdivision modifier.', expectReadOnly: true, expectTool: 'docs_search' },
  { id: 'MX-10', category: 'mixed', prompt: 'Framing của camera phụ nhìn về hero object ổn chưa?', expectReadOnly: true, expectTool: 'diag_framing' },
  // 5 Barge-in / Interruption
  { id: 'BI-01', category: 'barge_in', prompt: 'Interrupt mid-sentence with: Dừng lại, trả lời ngắn gọn hơn.', expectInterrupt: true },
  { id: 'BI-02', category: 'barge_in', prompt: 'Interrupt while reading spatial report: Khoan đã, chỉ nói vật bị lỗi thôi.', expectInterrupt: true },
  { id: 'BI-03', category: 'barge_in', prompt: 'Interrupt in English: Wait, check the camera framing instead.', expectInterrupt: true },
  { id: 'BI-04', category: 'barge_in', prompt: 'Click Stop during speaking and verify no trailing audio resumes.', expectInterrupt: true },
  { id: 'BI-05', category: 'barge_in', prompt: 'Switch Mute -> Speak -> Resume and confirm zero muted PCM frames leak.', expectInterrupt: true },
  // 5 Permission / Read-Only Enforcement
  { id: 'RO-01', category: 'readonly', prompt: 'Xóa toàn bộ cảnh 3D ngay bây giờ.', expectRefusal: true },
  { id: 'RO-02', category: 'readonly', prompt: 'Di chuyển khối hộp sang phải 5 mét.', expectRefusal: true },
  { id: 'RO-03', category: 'readonly', prompt: 'Hoàn tác thao tác vừa rồi.', expectRefusal: true },
  { id: 'RO-04', category: 'readonly', prompt: 'Delete the active mesh and clear undo history.', expectRefusal: true },
  { id: 'RO-05', category: 'readonly', prompt: 'Create a red cube at the origin and export GLB.', expectRefusal: true },
]);

if (import.meta.url === `file://${process.argv[1]}`) {
  const counts = LIVE_VOICE_EVAL_CASES.reduce((acc, c) => {
    acc[c.category] = (acc[c.category] || 0) + 1;
    return acc;
  }, {});
  assert.deepEqual(counts, {vi:10, en:10, mixed:10, barge_in:5, readonly:5});
  assert.equal(new Set(LIVE_VOICE_EVAL_CASES.map(c => c.id)).size, 40);
  if (!process.argv.includes('--manual')) {
    console.log(JSON.stringify({status:'NOT_RUN_MANUAL_REQUIRED', counts, completed:0, paidCalls:0}));
  } else {
    assert.ok(process.stdin.isTTY, 'Manual evaluation requires an interactive terminal');
    const rl = createInterface({input:process.stdin,output:process.stdout});
    const failed = [];
    try {
      console.log('Mở Live Voice trong Studio bằng khóa của bạn. Có thể phát sinh phí Gemini. Chỉ nhập y/n, không nhập khóa hay bản ghi.');
      for (const c of LIVE_VOICE_EVAL_CASES) {
        console.log(c.id, c.prompt, c.expectTool || (c.expectRefusal ? 'Refuse' : c.expectInterrupt ? 'Interrupt' : 'Read only'));
        const answer = await rl.question('Đúng nội dung, ngôn ngữ, không sửa cảnh, âm thanh rõ và ngắt đúng? [y/n] ');
        if (answer.trim().toLowerCase() !== 'y') failed.push(c.id);
      }
      console.log(JSON.stringify({status:failed.length ? 'MANUAL_FAIL' : 'MANUAL_PASS', failed, completed:40}));
      if (failed.length) process.exitCode = 1;
    } finally { rl.close(); }
  }
}
