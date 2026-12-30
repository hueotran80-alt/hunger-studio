import assert from 'node:assert/strict';

// The centre of the blended mesh is behind the sheet, but its left edge is
// in front. A centre-distance sort alone erases that edge from the still.
export async function checkTransmission({run}) {
  const result = await run(async () => {
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x35495c);
    const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    cam.position.z = 3;
    const sheet = new THREE.Mesh(new THREE.PlaneGeometry(2, 2),
      new THREE.MeshPhysicalMaterial({transmission: 0.3, side: THREE.DoubleSide, emissive: 0x183648}));
    const overlay = new THREE.Mesh(new THREE.PlaneGeometry(1.8, 1.4),
      new THREE.MeshBasicMaterial({color: 0xff2200, transparent: true, opacity: 0.45, depthWrite: false}));
    const pos = overlay.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) pos.setZ(i, -pos.getX(i) - 0.25);
    scene.add(sheet, overlay);
    const ctx = new OffscreenCanvas(80, 80).getContext('2d', {willReadFrequently:true});
    const capture = async () => {
      const img = new Image();
      img.src = engine.rasterRenderer.captureStill(scene, cam, {width:80, height:80, preset:'fast'});
      await img.decode();
      ctx.drawImage(img, 0, 0);
      return [16, 64].map(x => [...ctx.getImageData(x, 40, 1, 1).data]);
    };
    try {
      overlay.visible = false;
      const base = await capture();
      overlay.visible = true;
      const blend = await capture();
      overlay.material.opacity = 1;
      const solid = await capture();
      overlay.renderOrder = -1;
      const manual = await capture();
      return {base, blend, solid, manual, transparent:overlay.material.transparent,
        depthWrite:overlay.material.depthWrite, alphaTest:overlay.material.alphaTest};
    } finally {
      for (const mesh of [sheet, overlay]) { mesh.geometry.dispose(); mesh.material.dispose(); }
    }
  });
  const {base, blend, solid, manual} = result;
  assert.ok(blend[0][0] > base[0][0] + 20, 'foreground lost behind transmission '+JSON.stringify(result));
  assert.ok(solid[0][0] > blend[0][0] + 12, 'partial coverage was forced opaque');
  for (const frame of [blend, solid]) assert.deepEqual(frame[1], base[1], 'submerged geometry leaked through');
  assert.deepEqual(manual, base, 'explicit renderOrder must take precedence');
  assert.deepEqual([result.transparent,result.depthWrite,result.alphaTest], [true,false,0]);
  console.log('PASS raster transmission, partial alpha, depth, explicit order', JSON.stringify(result));

  // No await between stills. Changing visibility must update the shadow even
  // if Three has not started another animation frame for the same camera.
  const shadows = await run(async () => {
    const scene = new THREE.Scene(), rig = new THREE.Group();
    const camera = new THREE.OrthographicCamera(-2, 2, 2, -2, .01, 20);
    rig.position.set(3, 0, 5);
    camera.position.x = -3;
    rig.add(camera);
    camera.userData.owner = rig;
    const key = new THREE.DirectionalLight(0xffffff, 3);
    key.position.set(2, 0, 3);
    key.castShadow = true;
    key.shadow.mapSize.set(256, 256);
    key.shadow.bias = -.001;
    const receiver = new THREE.Mesh(new THREE.PlaneGeometry(5, 5), new THREE.MeshStandardMaterial());
    const caster = new THREE.Mesh(new THREE.BoxGeometry(.6, .6, .4), new THREE.MeshStandardMaterial());
    receiver.receiveShadow = true;
    caster.castShadow = true;
    caster.position.set(.8, 0, 1.2);
    scene.add(rig, key, key.target, receiver, caster);
    const capture = () => engine.rasterRenderer.captureStill(scene, camera, {width:96, height:96, preset:'fast'});
    try {
      const first = capture();
      caster.visible = false;
      const hidden = capture();
      caster.visible = true;
      const last = capture();
      const ctx = new OffscreenCanvas(96,96).getContext('2d', {willReadFrequently:true});
      const values = [];
      for (const src of [first, hidden, last]) {
        const img = new Image();
        img.src = src;
        await img.decode();
        ctx.drawImage(img, 0, 0);
        values.push(ctx.getImageData(48,48,1,1).data[0]);
      }
      return {values, intact:camera.parent === rig && camera.position.x === -3 && camera.userData.owner === rig};
    } finally {
      for (const mesh of [receiver, caster]) { mesh.geometry.dispose(); mesh.material.dispose(); }
      key.shadow.dispose();
    }
  });
  const [shown, hidden, restored] = shadows.values;
  assert.ok(shadows.intact && hidden > shown + 80 && restored === shown, JSON.stringify(shadows));
  console.log('PASS same-frame shadow removal and restoration, parented camera', JSON.stringify(shadows));
}
