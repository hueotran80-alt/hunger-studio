// Runs inside the studio page. The Dot interior uses opaque, front-sided
// meshes whose back faces Three rasterizes into point-light shadow maps.
// Compare a grid of actual GPU samples on each face to independent CPU rays.
export async function inspectPointShadows() {
  const backend = engine.renderer.backend;
  const device = backend.device;
  const lamps = sceneManager.getAllObjects().filter(o => o.isPointLight);
  const casters = [];
  const back = new THREE.MeshBasicMaterial({ side: THREE.BackSide });
  engine.scene.traverseVisible(o => {
    if (!o.isMesh || !o.castShadow) return;
    const copy = new THREE.Mesh(o.geometry, back);
    copy.matrixWorld.copy(o.matrixWorld);
    casters.push(copy);
  });
  const n = 40, size = 6 * n * n * 4;
  const module = device.createShaderModule({ code: `
    @group(0) @binding(0) var cube: texture_depth_2d_array;
    @group(0) @binding(1) var<storage,read_write> zs: array<f32>;
    @compute @workgroup_size(8,8)
    fn main(@builtin(global_invocation_id) i: vec3u) {
      let uv = vec2i((i.xy * 2u + 1u) * textureDimensions(cube) / (2u * ${n}u));
      zs[(i.z * ${n}u + i.y) * ${n}u + i.x] = textureLoad(cube, uv, i32(i.z), 0);
    }` });
  const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } });
  const dst = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const results = [];
  try {
    for (const lamp of lamps) {
      if (!lamp.castShadow || !lamp.shadow.map) throw Error('Missing shadow for ' + lamp.name);
      const tex = backend.get(lamp.shadow.map.depthTexture).texture;
      const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: tex.createView({ dimension: '2d-array', aspect: 'depth-only' }) },
        { binding: 1, resource: { buffer: dst } },
      ] });
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0,bind);
      pass.dispatchWorkgroups(n / 8, n / 8, 6);
      pass.end();
      encoder.copyBufferToBuffer(dst, 0, read, 0, size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const pixels = new Float32Array(read.getMappedRange().slice(0));
      read.unmap();

      const {near, far} = lamp.shadow.camera;
      const ray = new THREE.Raycaster(lamp.getWorldPosition(new THREE.Vector3()));
      const uv = i => 2 * (Math.floor((i + .5) * tex.width / n) + .5) / tex.width - 1;
      for (let face = 0; face < 6; face++) {
        let hits = 0, expectedHits = 0, errors = 0, edgeSamples = 0;
        function distance(u,v) {
          const dir = [[-1,-v,-u],[1,-v,u],[-u,1,v],[-u,-1,-v],[-u,-v,1],[u,-v,-1]][face];
          const len = ray.ray.direction.fromArray(dir).length();
          ray.ray.direction.normalize();
          ray.near = near * len;
          ray.far = far * len;
          const hit = ray.intersectObjects(casters, false)[0];
          return hit ? hit.distance / len : far;
        }
        for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
          const u = uv(x), v = uv(y);
          const expected = distance(u,v);
          const depth = pixels[(face*n + y)*n + x];
          const actual = near * far / (far - depth * (far - near));
          if (expected < far) expectedHits++;
          if (depth < 1) hits++;
          if (Math.abs(expected - actual) <= .002) continue;
          // Edge coverage depends on raster subpixel rounding. Accept only
          // depths produced by a real surface within 1/256 of a texel.
          const e = 2 / (tex.width * 256);
          const atEdge = [[e,0],[-e,0],[0,e],[0,-e]].some(([dx,dy]) =>
            Math.abs(distance(u+dx,v+dy) - actual) <= .002);
          if (atEdge) edgeSamples++;
          else errors++;
        }
        results.push({ lamp: lamp.name, face, samples: n*n, hits, expectedHits, errors, edgeSamples });
      }
    }
    return results;
  } finally {
    back.dispose();
    dst.destroy();
    read.destroy();
  }
}
