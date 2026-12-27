import {
  CubeDepthTexture, LessEqualCompare, PCFShadowMap, PointLight, RenderTarget, WebGPUCoordinateSystem,
} from 'three';
import { PointShadowState } from './point-shadow-state.js';
import {
  CubeRenderTarget, Fn, NodeMaterial, PointLightNode, PointShadowNode, QuadMesh,
  RendererUtils, cubeTexture, dFdx, dFdy, float, positionGeometry, reference, renderGroup, vec3, vec4,
} from 'three/tsl';

// Some devices store distinct depths but sample the wrong layer after a
// fast clear. Exercise the same cube comparison sampler used for PCF. Run once
// on first use, outside the scene pass, with just one pixel of async readback.
async function checkCubeDepth(renderer) {
  const cube = new CubeRenderTarget(32);
  const depth = new CubeDepthTexture(32);
  depth.compareFunction = LessEqualCompare;
  cube.depthTexture = depth;
  const target = new RenderTarget(1, 1, { depthBuffer: false });
  const material = new NodeMaterial();
  const saved = RendererUtils.resetRendererState(renderer);
  const clear = renderer.getClearDepth();
  const reverse = renderer.reversedDepthBuffer;
  try {
    let read;
    try {
      const x = renderer.coordinateSystem === WebGPUCoordinateSystem ? -1 : 1;
      const axes = [[x,0,0],[-x,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
      let score = float(0);
      for (let i = 0; i < 6; i++) {
        const z = (i + 1) / 8;
        renderer.setRenderTarget(cube, i);
        renderer.setClearDepth(reverse ? 1 - z : z);
        renderer.clear();
        const compare = ref => cubeTexture(depth, vec3(...axes[i])).compare(float(ref));
        score = score.add(compare(z - 1/32).sub(compare(z + 1/32)));
      }
      material.fragmentNode = vec4(score.div(6), 0, 0, 1);
      material.toneMapped = false;
      renderer.setRenderTarget(target);
      new QuadMesh(material).render(renderer);
      read = renderer.readRenderTargetPixelsAsync(target, 0, 0, 1, 1);
    } finally {
      renderer.setClearDepth(reverse ? 1 - clear : clear);
      RendererUtils.restoreRendererState(renderer, saved);
    }
    return (await read)[0] === 255;
  } finally {
    material.dispose();
    target.dispose();
    cube.dispose();
  }
}

const devices = new WeakMap();

function needsResolve(renderer) {
  const device = renderer.backend.device || renderer.backend.gl;
  if (!devices.has(device)) {
    // Protect the first frame too, including one-shot PNG exports.
    devices.set(device, true);
    queueMicrotask(() => checkCubeDepth(renderer).then(
      ok => devices.set(device, !ok),
      err => console.warn('[Point shadow] Keeping depth resolve after failed sampler check.', err),
    ));
  }
  return devices.get(device);
}

// Sample a rotated, symmetric footprint in the receiver plane. Recompute
// depth from the dominant axis at each tap, including across cube seams.
function receiverPCF(p, u, v, reverse, {depthTexture, shadow, dp, distance}) {
  const radius = reference('radius','float',shadow).setGroup(renderGroup).max(0);
  const near = reference('near','float',shadow.camera).setGroup(renderGroup);
  const far = reference('far','float',shadow.camera).setGroup(renderGroup);
  const size = reference('mapSize','vec2',shadow).setGroup(renderGroup);
  const b = near.mul(far).div(far.sub(near)).mul(reverse ? 1 : -1);
  const inverse = q => q.x.abs().max(q.y.abs()).max(q.z.abs()).max(1e-6).reciprocal();
  const inv = inverse(p);
  // Radius 0 is a single compare. Above one pixel, preserve the artist's
  // extra radius in shadow-map units so a grazing angle can't multiply it.
  const extra = radius.sub(1).max(0).div(inv.mul(size.x));
  const step = a => a.mul(radius.min(1).add(extra.div(a.length().max(1e-6))));
  const dx = step(u), dy = step(v);
  const center = cubeTexture(depthTexture,p).compare(dp);
  // A second comparison two receiver pixels towards the light isolates
  // nearby blockers. Keep those contacts tight on both sides of the edge.
  const pixel = u.length().max(v.length());
  const fraction = pixel.mul(2).mul(radius.min(1)).div(distance.max(1e-6)).min(.5);
  const bias = b.mul(inv).mul(fraction).div(fraction.oneMinus());
  const contact = cubeTexture(depthTexture,p).compare(dp.add(bias)).sub(center).clamp();
  const depth = dp.add(bias.mul(center));
  const sample = q => cubeTexture(depthTexture, q).compare(depth.add(b.mul(inverse(q).sub(inv))));
  const pair = offset => sample(p.add(offset)).add(sample(p.sub(offset)));
  const filtered = center.mul(2)
    .add(pair(dx.add(dy.mul(.5)))).add(pair(dy.sub(dx.mul(.5)))).mul(1/6);
  return contact.mix(filtered,center);
}

class StudioPointShadow extends PointShadowNode {
  state = new PointShadowState();
  forgetCube = () => {
    this.prepared?.target.removeEventListener('dispose', this.forgetCube);
    this.prepared = null;
  };

  setupShadowFilter(builder, inputs) {
    const { renderer } = builder;
    if (renderer.shadowMap.type !== PCFShadowMap || renderer.logarithmicDepthBuffer || inputs.shadow.filterNode)
      return super.setupShadowFilter(builder, inputs);
    return Fn(() => {
      // Derivatives have to run before Three's per-fragment near/far branch.
      const p = inputs.shadowCoord.xyz;
      const u = dFdx(p).toVar(), v = dFdy(p).toVar();
      const filterFn = args => receiverPCF(p,u,v,renderer.reversedDepthBuffer,args);
      return super.setupShadowFilter(builder, {...inputs,filterFn});
    })();
  }

  // Multiple exports/edits can run inside one RAF. The base class skips
  // those by camera + frameId even when the light or a caster has moved.
  updateBefore(frame) {
    const { shadow } = this, { renderer, scene } = frame;
    if (frame.renderer._precompilationState != null || !(shadow.needsUpdate || shadow.autoUpdate)) return;
    if (this.state.reusable(frame, this.light, this.shadowMap)) return;
    const saved = RendererUtils.saveRendererAndSceneState(renderer, scene);
    const world = scene.matrixWorldAutoUpdate, layers = shadow.camera.layers.mask;
    try {
      super.updateShadow(frame);
      shadow.needsUpdate = false;
    } catch (error) {
      this.state.invalidate();
      // Three normally restores these after renderShadow returns. A thrown
      // user draw callback also needs to leave the editor camera usable.
      shadow.camera.layers.mask = layers;
      scene.matrixWorldAutoUpdate = world;
      RendererUtils.restoreRendererAndSceneState(renderer, scene, saved);
      throw error;
    }
  }

  renderShadow(frame) {
    const { renderer, scene } = frame;
    if (renderer.backend.isWebGLBackend) {
      // On ANGLE/Metal the first +X depth layer can remain zero when the
      // other layers are allocated after its first draw. Initialize the
      // entire cube before any depth test, once per allocation. Resolving
      // far depth afterwards cannot recover fragments already rejected.
      const target = this.shadowMap, { width } = this.shadow.mapSize;
      target.setSize(width, width);
      const prev = this.prepared;
      if (prev?.target !== target || prev.depth !== target.depthTexture || prev.backend !== renderer.backend) {
        this.forgetCube();
        for (let face = 0; face < 6; face++) {
          renderer.setRenderTarget(target, face);
          renderer.clear(false, true, false);
        }
        this.prepared = { target, depth: target.depthTexture, backend: renderer.backend };
        target.addEventListener('dispose', this.forgetCube);
      }
    }
    const resolve = needsResolve(renderer);
    if (resolve && !this.resolveQuad) {
      const material = new NodeMaterial();
      material.name = 'Point shadow depth resolve';
      material.colorWrite = false;
      material.fragmentNode = vec4(0);
      material.depthNode = float(renderer.reversedDepthBuffer ? 0 : 1);
      this.resolveQuad = new QuadMesh(material);
      this.resolveQuad.castShadow = true;
    }
    const name = scene.name;
    try {
      if (renderer.backend.isWebGPUBackend) {
        return this.renderFaces(renderer, scene, resolve ? this.resolveQuad : null);
      }
      super.renderShadow(frame);
    } finally {
      scene.name = name;
    }
    if (!resolve) return;

    // Explicit fragment depth forces all six layers to be materialized,
    // including empty faces. The far plane passes only on clear depth, writes
    // that same value and never changes color, bias, PCF or caster geometry.
    const saved = renderer.autoClear;
    renderer.autoClear = false;
    try {
      for (let face = 0; face < 6; face++) {
        renderer.setRenderTarget(this.shadowMap, face);
        this.resolveQuad.render(renderer);
      }
    } finally {
      renderer.autoClear = saved;
    }
  }

  renderFaces(renderer, scene, quad) {
    // Keep Three's coordinate system, six camera/frustum updates and clear
    // colors. Fold its explicit clear into each WebGPU render pass load op.
    const faces = {
      coordinateSystem: renderer.coordinateSystem, autoClear: true,
      getClearColor: c => renderer.getClearColor(c), getClearAlpha: () => renderer.getClearAlpha(),
      setClearColor: (c,a) => renderer.setClearColor(c,a),
      setRenderTarget: (t,f) => renderer.setRenderTarget(t,f),
      clear() {},
      render: (s,c) => renderer.render(s,c),
    };
    const saved = renderer.autoClear;
    if (quad) {
      // Retain explicit fragment depth even when the far plane coincides
      // with clear depth. Vertex depth alone fails on some Metal devices.
      quad.material.allowOverride = false;
      quad.material.vertexNode ??= vec4(positionGeometry.xy, 0, 1);
      quad.layers.enableAll();
      quad.frustumCulled = false;
      quad.renderOrder = Infinity;
      scene.children.push(quad);
    }
    renderer.autoClear = true;
    try {
      super.renderShadow({renderer:faces, scene});
    } finally {
      renderer.autoClear = saved;
      const index = quad ? scene.children.indexOf(quad) : -1;
      if (index >= 0) scene.children.splice(index,1);
    }
  }

  dispose() {
    this.forgetCube();
    this.state.dispose();
    this.resolveQuad?.material.dispose();
    this.resolveQuad = null;
    super.dispose();
  }
}

class StudioPointLight extends PointLightNode {
  setupShadowNode() { return new StudioPointShadow(this.light); }
}

export function registerPointShadows() {
  PointLight.registerNode(StudioPointLight);
}
