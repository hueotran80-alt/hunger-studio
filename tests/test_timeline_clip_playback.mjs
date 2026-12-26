/**
 * Nút Play của timeline phải phát AnimationClip gắn trên vật thể (clip mocap
 * hoặc clip của file .glb import), tua được theo frame.
 * File: tests/test_timeline_clip_playback.mjs
 *
 * Chạy: node --import ./tests/three-resolve-hooks.mjs tests/test_timeline_clip_playback.mjs
 */
import * as THREE from 'three';
import { deepStrictEqual, strictEqual } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { TimelineEngine } from '../js/animation/timeline-engine.js';
import { SceneManager } from '../js/core/scene-manager.js';

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`FAIL ${name}\n     ${err.stack || err.message}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

const FPS = 30;

/** Nhân vật 3 xương + SkinnedMesh, đủ để mixer có cái để điều khiển. */
function buildRig() {
  const scene = new THREE.Group();
  scene.name = 'Scene_Collection';

  const hips = new THREE.Bone();
  hips.name = 'Hips';
  const spine = new THREE.Bone();
  spine.name = 'Spine';
  hips.add(spine);
  const arm = new THREE.Bone();
  arm.name = 'LeftArm';
  spine.add(arm);

  const mesh = new THREE.SkinnedMesh(
    new THREE.BoxGeometry(0.4, 1.6, 0.3),
    new THREE.MeshStandardMaterial(),
  );
  mesh.name = 'Body';
  mesh.add(hips);
  mesh.bind(new THREE.Skeleton([hips, spine, arm]));

  const character = new THREE.Group();
  character.name = 'Michelle';
  character.add(mesh);
  scene.add(character);

  return { scene, character, mesh, bones: { hips, spine, arm } };
}

/** Clip kiểu MocapRetargeter tạo ra: xoay tăng dần theo thời gian. */
function buildClip({ frames = 31 } = {}) {
  const times = Array.from({ length: frames }, (_, i) => i / FPS);
  const make = (amplitude) => {
    const values = [];
    for (let i = 0; i < frames; i++) {
      const q = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(1, 0, 0),
        amplitude * (i / (frames - 1)),
      );
      values.push(q.x, q.y, q.z, q.w);
    }
    return values;
  };
  const clip = new THREE.AnimationClip('Mocap_MediaPipe_Action', times[times.length - 1], [
    new THREE.QuaternionKeyframeTrack('Spine.quaternion', times, make(1.2)),
    new THREE.QuaternionKeyframeTrack('LeftArm.quaternion', times, make(2.4)),
  ]);
  return clip;
}

function keyedRoot() {
  const tl = new TimelineEngine({ fps: 24, startFrame: 100, endFrame: 196 });
  const root = new THREE.Group();
  new THREE.Scene().add(root);
  tl.insertFCurveKeyframe(root, 'position.x', 124, 1);
  const clip = new THREE.AnimationClip('Travel', 3, [
    new THREE.VectorKeyframeTrack('.position', [0, 3], [0, 0, 0, 12, 0, 0]),
  ]);
  return { tl, root, clip };
}

await test('clip vector thắng key X khi tua lặp, tua ngược và qua biên loop', () => {
  const { tl, root, clip } = keyedRoot();
  tl.attachClip(root, clip);
  const samples = [100,124,124,125,124,172,172,124.5,124.5].map(frame => {
    tl.seekToFrame(frame);
    return +root.position.x.toFixed(5);
  });
  deepStrictEqual(samples, [0,4,4,4.16667,4,0,0,4.08333,4.08333]);
  strictEqual(tl.getFCurvePoints(root,'position.x').points[0].val, 1);
  tl.detachClip(root);
  tl.seekToFrame(124);
  strictEqual(root.position.x, 1, 'detaching must expose the key again');
});

await test('xuất frame đang đứng và khôi phục playhead đều giữ pose của clip', async () => {
  const { VideoExportManager } = await import('../js/render/video-export.js');
  const { FrameSource } = await import('../js/render/frame-source.js');
  const { tl, root, clip } = keyedRoot();
  tl.attachClip(root, clip);
  tl.seekToFrame(124);
  const manager = new VideoExportManager({
    scene: root.parent, camera: new THREE.PerspectiveCamera(), timeline: tl,
  });
  // Probe the pose entering the exporter, without running a PNG encoder.
  const encode = FrameSource.prototype.encodeCanvasToPngBytes;
  FrameSource.prototype.encodeCanvasToPngBytes = async () => new Uint8Array([137, 80, 78, 71]);
  try {
    for (let i = 0; i < 2; i++) {
      const seen = [];
      const result = await manager.renderVideo({
        width: 32, height: 32, fps: 24, format: 'png-sequence', startFrame: 124, endFrame: 124,
        onBeforeFrame: e => seen.push([e.currentFrame, root.position.x]),
      });
      strictEqual(result.frameCount, 1);
      deepStrictEqual(seen, [[124, 4]]);
      deepStrictEqual([tl.currentFrame, root.position.x], [124, 4]);
    }
  } finally {
    FrameSource.prototype.encodeCanvasToPngBytes = encode;
  }
});

await test('clip một trục giữ giá trị bằng pose gốc khi play, giữ riêng các kênh khác', () => {
  const { tl, root } = keyedRoot();
  tl.insertFCurveKeyframe(root, 'position.y', 100, 9);
  root.position.x = 7;
  const held = new THREE.AnimationClip('Held', 3, [
    new THREE.NumberKeyframeTrack('.position[x]', [0,3], [7,7], THREE.InterpolateDiscrete),
  ]);
  const entry = tl.attachClip(root, held);
  deepStrictEqual(root.position.toArray(), [7,9,0], 'same as bind pose on first evaluation');
  tl.play();
  for (let i=0; i<8; i++) {
    tl.update(1/24);
    deepStrictEqual(root.position.toArray(), [7,9,0]);
  }
  tl.pause();
  strictEqual(tl.currentFrame,108);
  tl.updateFCurveKeyframe(root, 'position.x', 124, {val: 5});
  strictEqual(root.position.x,7);
  strictEqual(tl.clips.get(root.uuid).mixer,entry.mixer);
  tl.detachClip(root);
  strictEqual(root.position.x,7,'preserve the original bind pose');
  tl.seekToFrame(108);
  strictEqual(root.position.x,5);
});

await test('clip khớp xương ghi quaternion khi key trên cùng xương chạy lại', () => {
  const tl = new TimelineEngine({fps: FPS});
  const { character, bones } = buildRig();
  bones.spine.rotation.x = -0.75;
  tl.insertBoneKeyframe(character, bones.spine, 15, ['rotation']);
  strictEqual(tl.getFCurvePoints(character, 'rotation.x', 'Spine').points[0]?.val, -0.75);
  tl.attachClip(character,buildClip());
  for (const f of [15,15,14,15,15]) {
    tl.seekToFrame(f);
    assert(Math.abs(bones.spine.rotation.x - 1.2*f/FPS)<1e-5, 'wrong local rotation '+bones.spine.rotation.x);
    const world = new THREE.Quaternion().setFromRotationMatrix(bones.spine.matrixWorld);
    assert(world.angleTo(bones.spine.quaternion)<1e-3, 'world transform still shows the bone key');
  }
});

await test('clip một lượt giữ cuối, tua ngược được, khôi phục đúng sau undo', () => {
  const { tl, root, clip } = keyedRoot();
  const entry = tl.attachClip(root, clip, {loop:false});
  let finished=0;
  entry.mixer.addEventListener('finished',()=>finished++);
  const samples=[172,172,180,124,124,172].map(f=>{tl.seekToFrame(f);return root.position.x;});
  deepStrictEqual(samples,[12,12,12,4,4,12]);
  strictEqual(finished,2,'only finish when crossing the end');
  const snapshot=tl.captureTracks(root);
  tl.clearTracksUnder(root);
  tl.restoreCapturedTracks(snapshot,root);
  tl.seekToFrame(180);
  strictEqual(root.position.x,12);
});

await test('NLA → clip một trục → driver, kể cả khi chuyển nguồn tại cùng frame', () => {
  const sm = new SceneManager(new THREE.Scene());
  const root = new THREE.Group();
  root.name = 'Mover';
  sm.addObject(root, null, false, false);
  const tl = new TimelineEngine({fps:24,sceneManager:sm});
  root.position.set(1,2,3);
  tl.insertKeyframe(root,0,['position'],'linear');
  root.position.set(4,5,6);
  tl.insertKeyframe(root,72,['position'],'linear');
  assert(tl.pushActionToNLA(root,'Base')?.strip,'NLA fixture');
  const sample = () => {
    tl.seekToFrame(24);
    return root.position.toArray();
  };
  deepStrictEqual(sample(),[2,3,4]);
  root.position.x = -7; // The mixer's original value must differ from the NLA pose.
  const { action } = tl.attachClip(root,new THREE.AnimationClip('Slide',3,[
    new THREE.NumberKeyframeTrack('.position[x]',[0,3],[0,12]),
  ]));
  deepStrictEqual(sample(),[4,3,4]);
  deepStrictEqual(sample(),[4,3,4]);
  const driver = tl.addDriver({targetObject:root,targetPath:'position.x',expression:'frame + 1'});
  deepStrictEqual(sample(),[25,3,4]);
  tl.removeDriver(driver.id);
  deepStrictEqual(sample(),[4,3,4]);
  action.enabled = false;
  deepStrictEqual(sample(),[2,3,4]);
  action.enabled = true;
  deepStrictEqual(sample(),[4,3,4]);
  tl.detachClip(root);
  deepStrictEqual(sample(),[2,3,4]);
});

await test('thêm key sau khi gắn clip, đổi trọng số và thay clip không làm trôi pose gốc', () => {
  const { tl, root, clip } = keyedRoot();
  root.position.x = 2;
  const { action } = tl.attachClip(root,clip);
  tl.seekToFrame(124);
  tl.insertFCurveKeyframe(root,'position.y',124,9);
  deepStrictEqual(root.position.toArray(),[4,0,0]);
  action.setEffectiveWeight(0.5);
  for (let i=0;i<3;i++) {
    tl.evaluate(124);
    deepStrictEqual(root.position.toArray(),[3,0,0]);
  }
  action.setEffectiveWeight(0);
  tl.evaluate(124);
  deepStrictEqual(root.position.toArray(),[1,9,0]);
  tl.attachClip(root,new THREE.AnimationClip('Scale',3,[
    new THREE.NumberKeyframeTrack('.scale[x]',[0,3],[1,7]),
  ]));
  tl.seekToFrame(124);
  deepStrictEqual(root.position.toArray(),[1,9,0]);
  strictEqual(root.scale.x,3);
});

await test('gỡ driver cuối cùng vẫn trả về mẫu clip tại frame đang giữ', () => {
  const sm = new SceneManager(new THREE.Scene());
  const root = new THREE.Group();
  sm.addObject(root, null, false, false);
  const tl = new TimelineEngine({fps:24,sceneManager:sm});
  const clip = new THREE.AnimationClip('Hold',1,[
    new THREE.NumberKeyframeTrack('.position[x]',[0,1],[5,5]),
  ]);
  tl.attachClip(root,clip);
  const driver = tl.addDriver({targetObject:root,targetPath:'position.x',expression:'frame'});
  tl.seekToFrame(14);
  strictEqual(root.position.x,14);
  tl.removeDriver(driver.id);
  tl.seekToFrame(14);
  strictEqual(root.position.x,5);
});

await test('GLB thật với key xung đột khớp từng xương so với mixer độc lập', async () => {
  for (const file of ['Bot_CC0', 'Mannequin_CC0']) {
    const bytes = await readFile(new URL('../models/'+file+'.glb',import.meta.url));
    const { scene, animations } = await new GLTFLoader().parseAsync(
      bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),'');
    assert(animations.length>0, file+' must contain animation');
    for (const clip of animations) {
      const reference = clone(scene), actual = clone(scene);
      new THREE.Scene().add(reference,actual);
      const mixer = new THREE.AnimationMixer(reference);
      mixer.clipAction(clip).play();
      const tl = new TimelineEngine({fps:24,startFrame:100,endFrame:172});
      const hips = actual.getObjectByName('Hips');
      assert(hips?.isBone && clip.tracks.some(t=>t.name==='Hips.position'),file+' needs a real conflict');
      tl.attachClip(actual,clip);
      hips.position.x = 14;
      hips.rotation.z = 0.9;
      tl.insertBoneKeyframe(actual,hips,124,['position','rotation']);
      const key = tl.getFCurvePoints(actual, 'position.x', 'Hips').points[0];
      strictEqual(key?.frame, 124);
      strictEqual(key.val, 14);
      const pairs = [];
      actual.traverse(b=>{ if (b.isBone) pairs.push([b,reference.getObjectByName(b.name)]); });
      for (const f of [100,124,124,125,124,116.5,116.5,125,120,107,107,133,162,170,100]) {
        mixer.setTime((f-100)/24);
        reference.updateWorldMatrix(true,true);
        if (f === 124) assert(Math.abs(reference.getObjectByName('Hips').position.x - key.val) > 1e-4,
          file+' '+clip.name+' key should differ from clip');
        tl.seekToFrame(f);
        for (const [a,b] of pairs) {
          const expected = b.matrixWorld.elements;
          assert(a.matrixWorld.elements.every((v,i)=>Math.abs(v-expected[i])<1e-5),
            file+' '+clip.name+' '+a.name+' frame '+f);
        }
      }
    }
  }
});

await test('attachClip lưu clip và nới endFrame thực sự (20 -> >=60) cho đủ thời lượng', async () => {
  const timeline = new TimelineEngine({ fps: FPS, startFrame: 0, endFrame: 20 });
  const { character } = buildRig();
  const clip = buildClip({ frames: 61 }); // 2 s = 60 frames
  const entry = timeline.attachClip(character, clip);
  assert(entry, 'attachClip trả về null');
  assert(timeline.getAttachedClip(character) === clip, 'getAttachedClip không trả clip vừa gắn');
  assert(timeline.endFrame >= 60, `endFrame không được nới từ 20 lên >=60: ${timeline.endFrame}`);
  assert(timeline.clips.size === 1, `clips có ${timeline.clips.size} entry`);
});

await test('seekToFrame đổi pose xương theo frame (tua được)', async () => {
  const timeline = new TimelineEngine({ fps: FPS, startFrame: 0, endFrame: 60 });
  const { character, bones } = buildRig();
  timeline.attachClip(character, buildClip({ frames: 61 }));

  timeline.seekToFrame(0);
  const atStart = bones.spine.quaternion.clone();
  timeline.seekToFrame(30);
  const atMid = bones.spine.quaternion.clone();

  const delta = THREE.MathUtils.radToDeg(atStart.angleTo(atMid));
  assert(delta > 5, `xương Spine chỉ xoay ${delta.toFixed(2)}° giữa frame 0 và 30`);
});

await test('play() + update() chạy hoạt cảnh theo thời gian', async () => {
  const timeline = new TimelineEngine({ fps: FPS, startFrame: 0, endFrame: 60 });
  const { character, bones } = buildRig();
  timeline.attachClip(character, buildClip({ frames: 61 }));

  timeline.seekToFrame(0);
  const initial = bones.arm.quaternion.clone();
  timeline.play();
  for (let i = 0; i < 15; i++) timeline.update(1 / FPS); // 0,5 s
  const later = bones.arm.quaternion.clone();

  assert(timeline.currentFrame > 10, `frame không tiến: ${timeline.currentFrame}`);
  assert(initial.angleTo(later) > 0.05, 'xương LeftArm không đổi khi play');
  timeline.pause();
});

await test('scrub khi đang pause vẫn giữ đúng pose (không tự chạy)', async () => {
  const timeline = new TimelineEngine({ fps: FPS, startFrame: 0, endFrame: 60 });
  const { character, bones } = buildRig();
  timeline.attachClip(character, buildClip({ frames: 61 }));

  timeline.seekToFrame(12);
  const a = bones.spine.quaternion.clone();
  timeline.update(1 / FPS); // không playing → không được tiến frame
  const b = bones.spine.quaternion.clone();
  assert(timeline.currentFrame === 12, `frame tự chạy khi pause: ${timeline.currentFrame}`);
  assert(a.angleTo(b) < 1e-6, 'pose đổi dù timeline đang pause');
});

await test('detachClip gỡ clip và trả nhân vật về bind pose', async () => {
  const timeline = new TimelineEngine({ fps: FPS, startFrame: 0, endFrame: 60 });
  const { character, bones } = buildRig();
  timeline.attachClip(character, buildClip({ frames: 61 }));
  timeline.seekToFrame(20);
  const posed = bones.spine.quaternion.clone();
  assert(posed.angleTo(new THREE.Quaternion()) > 0.01, 'clip không tạo pose trước khi gỡ');

  assert(timeline.detachClip(character) === true, 'detachClip không trả true');
  assert(timeline.clips.size === 0, 'clips còn entry sau khi gỡ');

  const freed = bones.spine.quaternion.clone();
  timeline.seekToFrame(5);
  const afterSeek = bones.spine.quaternion.clone();
  assert(freed.angleTo(afterSeek) < 1e-6, 'mixer vẫn ghi pose sau khi gỡ clip');
  assert(freed.angleTo(new THREE.Quaternion()) < 0.01, 'không trả về bind pose sau khi gỡ clip');
});

await test('clip có track trỏ tới node không tồn tại bị từ chối', async () => {
  const timeline = new TimelineEngine({ fps: FPS, startFrame: 0, endFrame: 60 });
  const { character } = buildRig();
  const orphan = new THREE.AnimationClip('Orphan', 1, [
    new THREE.QuaternionKeyframeTrack('NoSuchBone.quaternion', [0, 1], [0, 0, 0, 1, 0, 0, 0, 1]),
  ]);
  assert(timeline.attachClip(character, orphan) === null, 'clip mồ côi vẫn được gắn');
  assert(timeline.clips.size === 0, 'clip mồ côi vẫn tạo entry');
});

await test('clip lẫn track mồ côi thì chỉ giữ track bind được', async () => {
  const timeline = new TimelineEngine({ fps: FPS, startFrame: 0, endFrame: 60 });
  const { character, bones } = buildRig();
  const mixed = new THREE.AnimationClip('Mixed', 1, [
    new THREE.QuaternionKeyframeTrack('Spine.quaternion', [0, 1], [0, 0, 0, 1, 0.3, 0, 0, 0.95]),
    new THREE.QuaternionKeyframeTrack('NoSuchBone.quaternion', [0, 1], [0, 0, 0, 1, 0.3, 0, 0, 0.95]),
  ]);
  const entry = timeline.attachClip(character, mixed);
  assert(entry, 'attachClip từ chối nhầm clip còn track dùng được');
  assert(entry.clip.tracks.length === 1, `giữ ${entry.clip.tracks.length} track thay vì 1`);
  timeline.seekToFrame(15); // 0,5 s — giữa clip (đúng biên cuối sẽ loop về đầu)
  assert(bones.spine.quaternion.angleTo(new THREE.Quaternion()) > 0.01, 'xương Spine không được điều khiển');
});

await test('clip rỗng bị từ chối, không tạo mixer', async () => {
  const timeline = new TimelineEngine({ fps: FPS, startFrame: 0, endFrame: 60 });
  const { character } = buildRig();
  const empty = new THREE.AnimationClip('Empty', 0, []);
  assert(timeline.attachClip(character, empty) === null, 'clip rỗng vẫn được gắn');
  assert(timeline.clips.size === 0, 'clip rỗng vẫn tạo entry');
});

await test('xoá vật thể thì clip cũng bị gỡ (bindEngine)', async () => {
  const timeline = new TimelineEngine({ fps: FPS, startFrame: 0, endFrame: 60 });
  const { scene, character } = buildRig();

  // SceneManager tối thiểu: chỉ cần emit objectRemoved như bản thật.
  const listeners = new Map();
  const fakeSceneManager = {
    on(evt, cb) { listeners.set(evt, cb); },
    emit(evt, payload) { listeners.get(evt)?.(payload); },
  };
  const fakeEngine = { addRenderCallback: () => () => {} };
  timeline.bindEngine(fakeEngine, fakeSceneManager);

  timeline.attachClip(character, buildClip({ frames: 61 }));
  fakeSceneManager.emit('objectRemoved', { object: character });
  assert(timeline.clips.size === 0, 'clip còn lại sau khi xoá vật thể');
});

await test('gắn clip mới đè lên nhân vật cũ thay thế sạch mixer (không chồng trộn pose cũ)', async () => {
  const timeline = new TimelineEngine({ fps: FPS, startFrame: 0, endFrame: 60 });
  const { character, bones } = buildRig();
  const makeDirClip = (name, angle) => {
    const times = [0, 2];
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), angle);
    return new THREE.AnimationClip(name, 2, [
      new THREE.QuaternionKeyframeTrack('Spine.quaternion', times, [0, 0, 0, 1, q.x, q.y, q.z, q.w]),
    ]);
  };
  timeline.attachClip(character, makeDirClip('Pos', 1.5));
  const negClip = makeDirClip('Neg', -1.5);
  timeline.attachClip(character, negClip);
  assert(timeline.clips.size === 1, `có ${timeline.clips.size} entry thay vì 1`);
  assert(timeline.getAttachedClip(character) === negClip, 'không cập nhật clip mới');
  timeline.seekToFrame(30);
  assert(bones.spine.quaternion.x < -0.3, `pose clip cũ bị rò sang clip mới: q.x=${bones.spine.quaternion.x}`);
});

await test('seekToFrame & update() an toàn với NaN, Infinity, delta âm và startFrame === endFrame', async () => {
  const timeline = new TimelineEngine({ fps: FPS, startFrame: 0, endFrame: 60 });
  const { character, bones } = buildRig();
  timeline.attachClip(character, buildClip({ frames: 61 }));
  timeline.seekToFrame(15);

  for (const bad of [-10, NaN, Infinity, -Infinity]) {
    timeline.seekToFrame(bad);
    assert(Number.isFinite(timeline.currentFrame), `currentFrame thành ${timeline.currentFrame} khi seek(${bad})`);
    assert(Number.isFinite(bones.spine.quaternion.w), `quaternion NaN khi seek(${bad})`);
  }

  timeline.play();
  for (const dt of [0, -0.5, NaN, Infinity, 50]) {
    timeline.update(dt);
    assert(
      Number.isFinite(timeline.currentFrame) && timeline.currentFrame >= timeline.startFrame && timeline.currentFrame <= timeline.endFrame,
      `update(${dt}) phá currentFrame=${timeline.currentFrame}`,
    );
  }
  timeline.pause();

  // startFrame === endFrame must not divide by zero (overflow % 0 -> NaN)
  const single = new TimelineEngine({ fps: FPS, startFrame: 10, endFrame: 10 });
  single.play();
  single.update(0.1);
  assert(single.currentFrame === 10, `startFrame==endFrame cho currentFrame=${single.currentFrame}`);
  single.pause();
});

console.log('');
if (failures.length === 0) {
  console.log(`ALL ${passed} TIMELINE CLIP PLAYBACK TESTS PASSED`);
  process.exit(0);
}
console.log(`${passed} passed, ${failures.length} failed`);
process.exit(1);
