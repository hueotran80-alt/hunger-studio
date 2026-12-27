import { Color, FrontSide, Vector3, Vector4 } from 'three';
import { MeshPhysicalNodeMaterial } from 'three/webgpu';
import {
  Fn, vec2, vec3, vec4, uniform, positionWorld, positionLocal, cameraPosition, normalWorld,
  modelWorldMatrixInverse, modelWorldMatrix, cameraProjectionMatrix, cameraViewMatrix,
  cameraViewport, viewport, screenSize, viewportOpaqueMipTexture, roughness, transmission, fwidth,
  pmremTexture, materialEnvIntensity, metalness, ior, diffuseContribution, diffuseColor, refract, textureBicubicLevel, cameraWorldMatrix, mix, reflect, smoothstep
} from 'three/tsl';
import { solidProfile } from './raster-surfaces.js';

// Resolve the extents per object, even when Three reuses the compiled program
// for different meshes sharing an identical material/layout.
const low = uniform('vec3').onObjectUpdate(({object})=>solidProfile(object).bounds.min);
const high = uniform('vec3').onObjectUpdate(({object})=>solidProfile(object).bounds.max);
const cameraRay = Fn(() => cameraProjectionMatrix[3].w.equal(1).select(
  cameraWorldMatrix[2].xyz.negate(), positionWorld.sub(cameraPosition).normalize()));
const clear = new Color();
const outside = uniform(new Vector4()).onRenderUpdate(({scene,renderer}, self) => {
  const bg = scene.background;
  if (bg && !bg.isColor) return self.value.set(0,0,0,-1);
  const c = bg || renderer.getClearColor(clear);
  const a = bg ? 1 : renderer.getClearAlpha();
  return self.value.set(c.r*a,c.g*a,c.b*a,a);
});

function project(point, region) {
  const clip = cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(point,1));
  const uv = clip.xy.div(clip.w.max(1e-6)).mul(vec2(.5,-.5)).add(.5);
  const pixels = uv.mul(region.zw);
  const screen = pixels.clamp(vec2(.5),region.zw.sub(.5)).add(region.xy).div(screenSize);
  const margin = pixels.min(region.zw.sub(pixels));
  const inset = clip.w.greaterThan(0).select(margin.x.min(margin.y),0);
  // Coarser mips can cross an adjacent viewport even if the UV is inside.
  const split = region.z.lessThan(screenSize.x).or(region.w.lessThan(screenSize.y));
  const level = lod => split.select(lod.min(inset.max(1).log2().floor().sub(2).max(0)),lod);
  return {uv,screen,inset,level,split};
}

const transmitted = Fn(builder => {
  const region = builder.camera.isArrayCamera ? cameraViewport : viewport;
  const incident = cameraRay();
  const ray = refract(incident, normalWorld, ior.reciprocal());
  // Transform a *world unit* ray without normalizing it in object space.
  // Distances to the three forward planes are then in world units even
  // for a non-uniformly scaled panel.
  const d = modelWorldMatrixInverse.mul(vec4(ray,0)).xyz;
  const scale = vec3(modelWorldMatrix[0].xyz.length(), modelWorldMatrix[1].xyz.length(), modelWorldMatrix[2].xyz.length());
  // Unfold the rectangular solid across each reflecting wall. Incidence
  // angles are invariant in magnitude at parallel faces, so the first
  // transmissive plane can be found without a bounce limit or a ray loop.
  const span = high.sub(low).max(1e-8);
  const absD = d.abs();
  const cosines = absD.mul(scale).clamp();
  const discriminant = vec3(1).sub(ior.pow2().mul(cosines.pow2().oneMinus()));
  const forward = d.greaterThan(0).select(high,low);
  const dist = forward.sub(positionLocal).abs().div(absD.max(1e-8));
  const open = absD.greaterThan(1e-8);
  const times = discriminant.greaterThanEqual(0).select(open.select(dist,vec3(1e12)),vec3(1e12));
  const first = times.x.min(times.y).min(times.z);
  // A grazing ray or an interpolated normal can leave no valid exit.
  // Keep sampling at entry rather than projecting the sentinel distance.
  const hasExit = first.lessThan(1e12);
  const travel = hasExit.select(first,0);
  const k = hasExit.select(times.x.equal(first).select(discriminant.x,
    times.y.equal(first).select(discriminant.y,discriminant.z)),1);
  const path = positionLocal.sub(low).add(d.mul(travel)).div(span);
  const folded = path.mul(.5).fract().mul(2).sub(1).abs().oneMinus();
  const exit = modelWorldMatrix.mul(vec4(low.add(folded.mul(span)),1)).xyz;
  const target = project(exit,region), origin = project(positionWorld,region);
  const lod = region.z.log2().mul(roughness).mul(ior.sub(1).mul(2).clamp());
  const entry = viewportOpaqueMipTexture(origin.screen).level(origin.level(lod));
  // A clamped exit stretches the last visible texel across the glass.
  // Fade out the bicubic footprint at the boundary. Prefer the actual
  // clear color/alpha, or the local sample for a textured backdrop.
  const visible = smoothstep(0,2,target.inset.sub(target.split.select(2,0)));
  const fallback = outside.a.lessThan(0).select(entry,outside);
  // Three's bicubic lookup also reads size(level + 1).
  const maxLod = screenSize.x.max(screenSize.y).log2().floor().sub(.01).max(0);
  const sample = mix(fallback,textureBicubicLevel(viewportOpaqueMipTexture(target.screen),target.level(lod.min(maxLod))),visible);

  const hits = discriminant.lessThan(0).select(path.sub(.5).abs().sub(.5).max(0).ceil(),vec3(0));
  const count = hits.dot(vec3(1));
  let radiance = sample.rgb;
  const env = builder.environmentNode?.value;
  if (env?.isTexture && !builder.material.envMap) {
    // Multiple internal reflections broaden a rough ray. Once the spread
    // reaches a thin face, the exit pixel no longer represents that path.
    // Approximate the reflected angular variance per hit as (2*r²)²/3.
    // The fundamental of the folded path has a period of two panel widths.
    const cycles = hits.div(span.mul(scale).max(1e-8).pow2()).dot(vec3(1));
    const cos2 = times.equal(vec3(travel)).select(cosines.pow2(),vec3(0)).dot(vec3(1));
    const variance = travel.mul(roughness.pow2()).pow2().mul(4/3).mul(cycles).div(cos2.max(1e-6));
    const confidence = variance.mul(-.5*Math.PI*Math.PI).exp();
    const flip = hits.mod(2).mul(2).oneMinus();
    const out = times.equal(vec3(travel)).select(d.sign().mul(k.max(0).sqrt()).div(scale.max(1e-8)),d.mul(ior).mul(flip));
    const direction = hasExit.select(modelWorldMatrix.mul(vec4(out,0)).xyz,incident).normalize();
    const probe = pmremTexture(env,direction,roughness.mul(count.add(1).sqrt().sqrt()).clamp()).mul(materialEnvIntensity);
    radiance = mix(sample.rgb,probe,confidence.mul(visible).oneMinus().mul(sample.a));
  }

  // Integrate a cubic B-spline across the internal path boundary. The
  // footprint is symmetric and has zero support beyond two pixels.
  // MSAA only covers the silhouette, not a change in ray direction.
  const edge = positionLocal.sub(low).min(high.sub(positionLocal)).max(0);
  const spread = fwidth(positionLocal).max(1e-8);
  const dEdge = edge.div(spread);
  const tail = x => dEdge.negate().add(x).max(0).pow2().pow2();
  const overlap = tail(2).sub(tail(1).mul(4)).mul(1/24);
  const weight = hits.greaterThan(0).select(overlap,vec3(0)).dot(vec3(1)).clamp();
  radiance = mix(radiance,entry.rgb,weight);
  const coverage = mix(sample.a,entry.a,weight);

  // Exact unpolarized air/dielectric Fresnel. By reciprocity the outside
  // cosine also gives the reflectance of the opposite exit interface.
  const fresnel = cosine => {
    const g = ior.pow2().sub(1).add(cosine.pow2()).max(0).sqrt();
    const power = x => x.sub(g).div(x.add(g).max(1e-8)).pow2();
    return power(cosine).add(power(cosine.mul(ior.pow2()))).mul(.5);
  };
  const a = fresnel(incident.negate().dot(normalWorld).clamp());
  const b = fresnel(k.max(0).sqrt());
  const through = hasExit.select(a.oneMinus().mul(b.oneMinus()),0);
  // Total internal reflection preserves dielectric energy. Only the
  // conducting fraction incurs the material's reflection loss on each hit.
  const metalLoss = mix(vec3(1),diffuseColor.rgb.clamp(),metalness).max(1e-6).pow(vec3(count));
  // diffuseContribution already includes the dielectric fraction at
  // entry. Count it once more at exit, preserving the authored pane tint.
  const tint = diffuseContribution.mul(metalness.oneMinus()).mul(metalLoss);
  const alpha = coverage.oneMinus().mul(tint.dot(vec3(1/3))).oneMinus();
  return vec4(radiance.mul(tint).mul(through),alpha);
});

// One opaque floor and one upright reflector. Choose surfaces from the
// current transforms, independently of material or object names.
const reflectors = new WeakMap();
const zero = new Vector4(0,0,0,0);
const binding = key => uniform('vec4').onObjectUpdate(({object})=>reflectors.get(object)?.[key] ?? zero);
const base = binding('base'), plane = binding('plane');
const wall = binding('wall'), rect = binding('rect');

export function reflectPlanes(objects, receivers, uprights, hooks) {
  for (const o of objects) {
    if (hooks.get(o.material) !== panelLighting) continue;
    if (receivers.length + uprights.length > 64) { reflectors.delete(o); continue; }
    let floor, back;
    const origin = solidProfile(o).center.clone().applyMatrix4(o.matrixWorld);
    for (const p of receivers) {
      if (!(p.mesh.layers.mask & o.layers.mask) || !p.box || p.center.y+p.height/2 >= origin.y || p.area <= (floor?.area ?? 0)) continue;
      const x=origin.x-p.center.x,z=origin.z-p.center.z;
      if (Math.abs(x*p.ux+z*p.uz)<p.w*.5 && Math.abs(z*p.ux-x*p.uz)<p.l*.5) floor=p;
    }
    for (const p of uprights) {
      if (!(p.mesh.layers.mask & o.layers.mask) || Math.abs(p.center.y-origin.y) >= p.height*.5) continue;
      const x=origin.x-p.center.x,z=origin.z-p.center.z;
      const width=Math.max(p.w,p.l), depth=Math.min(p.w,p.l);
      const nx=p.w<p.l?p.ux:-p.uz, nz=p.w<p.l?p.uz:p.ux;
      const d=x*nx+z*nz;
      if (Math.abs(d)<=depth*.5 || Math.abs(x*nz-z*nx)>=width*.5 || width*p.height<=(back?.area??0)) continue;
      back={p,nx:nx*Math.sign(d),nz:nz*Math.sign(d),width,depth,area:width*p.height};
    }
    if (!floor && !back) {reflectors.delete(o); continue;}
    const state=reflectors.get(o) ?? {base:new Vector4(),plane:new Vector4(),wall:new Vector4(),rect:new Vector4()};
    if (floor) {
      state.base.set(floor.center.x,floor.center.y+floor.height/2,floor.center.z,1);
      state.plane.set(floor.ux,floor.uz,floor.w*.5,floor.l*.5);
    } else {state.base.copy(zero);state.plane.copy(zero)}
    if (back) {
      const {p,nx,nz,width,depth}=back;
      state.wall.set(p.center.x+nx*depth*.5,p.center.y,p.center.z+nz*depth*.5,1);
      state.rect.set(nx,nz,width*.5,p.height*.5);
    } else {state.wall.copy(zero);state.rect.copy(zero)}
    reflectors.set(o,state);
  }
}

const planarReflection = Fn(builder => {
  const region = builder.camera.isArrayCamera ? cameraViewport : viewport;
  const ray = reflect(cameraRay(),normalWorld);
  const hit = (center,normal,u,v,size) => {
    const denom = ray.dot(normal);
    const t = center.xyz.sub(positionWorld).dot(normal).div(denom.min(-1e-6));
    const point = positionWorld.add(ray.mul(t));
    const r = point.sub(center.xyz);
    const xy = vec2(r.dot(u),r.dot(v));
    const edges = size.sub(xy.abs()).div(size.max(1e-6));
    const margin = edges.x.min(edges.y);
    const valid = center.w.greaterThan(0).and(denom.lessThan(-1e-5)).and(t.greaterThan(0)).and(margin.greaterThan(0));
    return { t:valid.select(t,1e12), weight:valid.select(smoothstep(0,.1,margin),0) };
  };
  const floor = hit(base,vec3(0,1,0),vec3(plane.x,0,plane.y),vec3(plane.y.negate(),0,plane.x),plane.zw);
  const back = hit(wall,vec3(rect.x,0,rect.y),vec3(rect.y,0,rect.x.negate()),vec3(0,1,0),rect.zw);
  const dist = floor.t.min(back.t);
  const w = back.t.lessThan(floor.t).select(back.weight,floor.weight);
  const pos = positionWorld.add(ray.mul(w.greaterThan(0).select(dist,0)));
  const { uv,screen,inset,level } = project(pos,region);
  const lod = region.z.log2().mul(roughness);
  const sample = viewportOpaqueMipTexture(screen).level(level(lod));
  const border = uv.min(uv.oneMinus());
  const confidence = smoothstep(0,.05,border.x.min(border.y)).mul(inset.greaterThan(0).select(w,0)).mul(sample.a);
  return vec4(sample.rgb,confidence);
});

function panelLighting(builder) {
  // This is the transient node material Three builds for the draw. Supply
  // the same backdrop when there is no light or environment in the scene.
  const backdrop = transmitted().toVar();
  this.backdropNode = backdrop.rgb;
  this.backdropAlphaNode = transmission;
  diffuseColor.a.mulAssign(mix(1,backdrop.a,transmission));
  this.setupLightingModel = function () {
    const model = MeshPhysicalNodeMaterial.prototype.setupLightingModel.call(this);
    model.transmission = false;
    const specular = model.indirectSpecular;
    model.indirectSpecular = function (builder) {
      const light = planarReflection().toVar();
      const radiance = builder.context.radiance;
      radiance.assign(mix(radiance,light.rgb,light.a));
      specular.call(this,builder);
    };
    return model;
  };
  return MeshPhysicalNodeMaterial.prototype.setupLighting.call(this,builder);
}

const xAxis = new Vector3(), yAxis = new Vector3(), zAxis = new Vector3();

export function panelModel(o) {
  const m = o.material;
  if (!m?.isMeshPhysicalMaterial || m.isNodeMaterial || m.setupLightingModel || m.setupLighting ||
      m.backdropNode || m.backdropAlphaNode || m.side !== FrontSide || !(m.transmission>0) ||
      m.thickness !== 0 || m.userData?.thinWalled || m.userData?.thinWall || m.dispersion ||
      m.thicknessMap || m.normalMap || m.bumpMap || m.displacementMap || m.clippingPlanes ||
      m.positionNode || m.transmissionMap || Number.isFinite(m.attenuationDistance) ||
      !Number.isFinite(m.ior) || m.ior < 1 || !solidProfile(o)?.box) return;
  // A rotated child of a non-uniformly scaled parent can be a sheared
  // parallelepiped. The unfolded ray is only valid for orthogonal axes.
  o.updateWorldMatrix(true,false);
  const x = xAxis.setFromMatrixColumn(o.matrixWorld,0).normalize();
  const y = yAxis.setFromMatrixColumn(o.matrixWorld,1).normalize();
  const z = zAxis.setFromMatrixColumn(o.matrixWorld,2).normalize();
  if (Math.min(x.lengthSq(),y.lengthSq(),z.lengthSq()) > 0 &&
      Math.max(Math.abs(x.dot(y)),Math.abs(x.dot(z)),Math.abs(y.dot(z))) < 1e-5) return panelLighting;
}
