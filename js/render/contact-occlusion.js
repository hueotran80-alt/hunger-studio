import { reflectPlanes } from './panel-refraction.js';
import { Vector4 } from 'three';
import { Fn, If, float, atan, positionWorld, normalWorld, uniform } from 'three/tsl';
import { solidProfile } from './raster-surfaces.js';
import { contactIrradiance } from './contact-irradiance.js';

const fields = new WeakMap();
const maxBlockers = 4;

// Fraction of the cosine-weighted hemisphere covered by a parallel disk.
function diskFactor(xz,h2,r2) {
  const d = xz.lengthSq().add(h2).sub(r2);
  const inv = d.mul(d).add(h2.mul(r2).mul(4)).max(1e-20).inverseSqrt();
  return float(1).sub(d.mul(inv)).mul(.5);
}

// Integrate the projected solid angle around a rectangular perimeter.
// Keeping the real edges matters most for nearly coplanar layers.
function rectangleFactor(xz,h2,box) {
  const x = xz.dot(box.xy), z = xz.y.mul(box.x).sub(xz.x.mul(box.y));
  const edges = (a,b,u,v) => {
    const edge = d => {
      const q = h2.add(d.mul(d)).sqrt().max(1e-8);
      return d.div(q).mul(atan(v.mul(2).mul(q), q.mul(q).add(b.mul(b)).sub(v.mul(v))));
    };
    return edge(u.add(a)).add(edge(u.sub(a)));
  };
  return edges(x,z,box.z,box.w).add(edges(z,x,box.w,box.z)).div(2*Math.PI);
}

function fieldFor(material) {
  const blockers = Array.from({length:maxBlockers}, () => ({
    disk:uniform(new Vector4(0,0,0,0)), box:uniform(new Vector4(0,0,0,0))
  }));
  const node = Fn(builder => {
    // Slots belong to one receiver material. Do not borrow another
    // material's uniform bindings just because both layouts are equal.
    builder.objectSpecific = true;
    const blocked = float(0).toVar();
    for (const {disk,box} of blockers) {
      If(disk.w.greaterThan(0), () => {
        const delta = disk.xyz.sub(positionWorld);
        const h2 = delta.y.mul(delta.y);
        const factor = float(0).toVar();
        If(box.z.greaterThan(0), () => {
          factor.assign(rectangleFactor(delta.xz,h2,box));
        }).Else(() => {
          factor.assign(diskFactor(delta.xz,h2,disk.w));
        });
        // The strongest silhouette avoids double counting nested layers.
        blocked.assign(blocked.max(delta.y.greaterThan(0).select(factor,0)));
      });
    }
    return blocked.mul(normalWorld.y.clamp()).oneMinus().clamp();
  })();
  const field = { blockers, node };
  fields.set(material,field);
  return field;
}

function footprint(o) {
  const info = solidProfile(o);
  if (!info) return;
  o.updateWorldMatrix(true,false);
  const e = o.matrixWorld.elements;
  // Restrict the approximation to horizontal surfaces and unsheared bases.
  if (Math.abs(e[1])+Math.abs(e[4])+Math.abs(e[6])+Math.abs(e[9]) > 1e-6) return;
  const sx = Math.hypot(e[0],e[2]), sz = Math.hypot(e[8],e[10]);
  if (Math.abs(e[0]*e[8]+e[2]*e[10]) > 1e-5*sx*sz) return;
  const w = info.size.x*sx, l = info.size.z*sz, height = info.size.y*Math.abs(e[5]);
  if (!(Math.min(w,l,height)>0)) return;
  const center = info.center.clone().applyMatrix4(o.matrixWorld);
  return {center, height, w, l, area: info.area*sx*sz, mesh:o, box:info.box, ux:e[0]/sx, uz:e[2]/sx};
}

// Bound both the CPU search and the shader work. A busy scene still uses
// the normal GTAO pass. Never approximate arbitrary dense/deformed meshes.
export function contactFields(objects, hooks, enableAO, scene, lights, excluded) {
  const planes = [], blockers = [], uprights = [];
  for (const o of objects) {
    const m = o.material;
    if (!m?.isMeshStandardMaterial || m.isNodeMaterial || m.aoNode ||
        !m.visible || m.transparent || m.opacity < 1 || m.transmission || m.alphaTest ||
        m.alphaMap || m.displacementMap || m.positionNode || m.clippingPlanes) continue;
    const p = footprint(o);
    if (!p) continue;
    if (Math.min(p.w,p.l)<=p.height) {
      if (p.box && Math.min(p.w,p.l)*2 <= Math.min(p.height, Math.max(p.w,p.l))) uprights.push(p);
      continue;
    }
    planes.push(p);
    if (o.castShadow && p.height*2 <= Math.min(p.l,p.w) &&
        (p.box || Math.max(p.w,p.l) <= 1.5*Math.min(p.w,p.l))) blockers.push(p);
  }
  reflectPlanes(objects,planes,uprights,hooks);
  if (!enableAO || blockers.length>64 || !blockers.length) return;
  for (const p of planes) {
    const m = p.mesh.material;
    if (excluded?.has(m)) continue;
    if (!p.mesh.receiveShadow || m.aoMap) continue;
    const top = p.center.y + p.height/2;
    const items=[];
    for (const q of blockers) {
      if (q === p || !(p.mesh.layers.mask & q.mesh.layers.mask)) continue;
      const gap = q.center.y-q.height/2-top;
      const reach = Math.hypot(p.w,p.l)*.5 + Math.hypot(q.w,q.l);
      if (gap <= 0 || gap > Math.min(q.w,q.l) || p.center.distanceToSquared(q.center) > reach*reach) continue;
      items.push(q);
      if (items.length>maxBlockers) break;
    }
    if (!items.length || items.length > maxBlockers) continue;
    const field = fields.get(m) ?? fieldFor(m);
    for (const [i,{disk,box}] of field.blockers.entries()) {
      const q = items[i];
      if (q) disk.value.set(q.center.x,q.center.y-q.height/2,q.center.z,q.area/Math.PI);
      else disk.value.set(0,0,0,0);
      if (q?.box) box.value.set(q.ux,q.uz,q.w/2,q.l/2);
      else box.value.set(0,0,0,0);
    }
    const lit = planes.length <= 64 && contactIrradiance(scene,p,items,field.node,lights);
    hooks.set(m,lit || field.node);
  }
}
