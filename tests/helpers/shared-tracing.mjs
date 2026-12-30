import assert from 'node:assert/strict';

// Exercise the shipped worker and WASM, including the one-worker Auto path.
// A direct render is the reference. A blank frame must not pass by matching it.
export async function checkSharedTracing({b, run, ev}) {
  const cores = await ev('navigator.hardwareConcurrency');
  await b.call('Emulation.setHardwareConcurrencyOverride', {hardwareConcurrency:1});
  try {
    const result = await run(async () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 100);
      camera.position.z = 4;
      camera.updateMatrixWorld();
      const data = new Uint8Array([255, 8, 1, 255, 4, 12, 244, 255]);
      const map = new THREE.DataTexture(data, 2, 1);
      map.needsUpdate = true;
      const material = new THREE.MeshStandardMaterial({map});
      const geometry = new THREE.PlaneGeometry(1.35, 1.35);
      for (const x of [-0.78, 0.78]) {
        const mesh = new THREE.Mesh(geometry, material);
        mesh.position.x = x;
        scene.add(mesh);
      }
      const light = new THREE.DirectionalLight(0xffffff, 3);
      light.position.z = 2;
      scene.add(light);
      scene.updateMatrixWorld(true);
      const tracer = new app.pathTraceRender.constructor({
        engine:{scene, camera, renderer:engine.renderer}, sceneManager:{rootContainer:scene},
      });
      const render = threads => tracer.render({camera, engine:'auto', width:32, height:32,
        samples:4, threads, denoise:false, tonemap:'agx'});
      const rgba = r => r.canvas.getContext('2d').getImageData(0, 0, 32, 32).data;
      const post = Worker.prototype.postMessage;
      const phases = [];
      try {
        const reference = rgba(await render(1));
        Worker.prototype.postMessage = function (msg, ...args) {
          if (msg?.type === 'init' && msg.wasm) phases.push(msg.packed ? 'early' : 'init');
          const pixels = msg?.type === 'load' && msg.packed?.textures?.data;
          const vertices = msg?.packed?.tlas?.blasList[0]?.pos;
          const ready = pixels?.byteLength === 8 && vertices?.byteLength > 0;
          const response = post.call(this, msg, ...args);
          if (ready) phases.push(!pixels.byteLength && !vertices.byteLength ? 'transfer' : 'copy');
          return response;
        };
        const frame = await render(0);
        const image = rgba(frame);
        const red = [0, 0], blue = [0, 0];
        for (let i = 0; i < image.length; i += 4) {
          const half = (i / 4) % 32 < 16 ? 0 : 1;
          if (image[i] > 120 && image[i] > 2 * image[i+2]) red[half]++;
          if (image[i+2] > 120 && image[i+2] > 2 * image[i]) blue[half]++;
        }
        return {phases, red, blue, engine:frame.engine, threads:frame.threadsUsed,
          unique:frame.uniqueTriangleCount, effective:frame.triangleCount,
          source:[data.byteLength, geometry.attributes.position.count],
          maxDiff:image.reduce((d, x, i) => Math.max(d, Math.abs(x-reference[i])), 0)};
      } finally {
        Worker.prototype.postMessage = post;
        tracer.dispose();
        geometry.dispose();
        material.dispose();
        map.dispose();
      }
    });
    assert.deepEqual(result.phases, ['init', 'transfer']);
    assert.deepEqual([result.engine, result.threads, result.unique, result.effective], ['rust', 1, 2, 4]);
    assert.deepEqual(result.source, [8, 4]);
    assert.ok([...result.red, ...result.blue].every(n => n > 8), JSON.stringify(result));
    assert.ok(result.maxDiff <= 1, JSON.stringify(result));
    console.log('PASS shared geometry, real Auto worker and source ownership', JSON.stringify(result));
  } finally {
    await b.call('Emulation.setHardwareConcurrencyOverride', {hardwareConcurrency:cores});
  }
}
