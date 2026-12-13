/**
 * Pure TSL procedural noise, Voronoi, Fresnel, and Mikkelsen bump helpers shared
 * by the Three.js WebGPURenderer ShaderGraph compiler.
 * File: js/core/tsl-procedural-nodes.js
 */
import {
  Fn, Loop, Break, If, select, float, uint, vec2, vec3, vec4,
  positionView, normalView, dFdx, dFdy, dot, cross, normalize,
  mix, clamp, pow, abs, max, floor, sqrt, sign,
} from 'three/tsl';

export const TSL_PERLIN_HASH_CONST = 374761393;

const tslFade = (t) => t.mul(t).mul(t).mul(t.mul(t.mul(6.0).sub(15.0)).add(10.0));

const tslHash2i = (ix, iy, seed) => {
  const h = uint(ix).mul(uint(TSL_PERLIN_HASH_CONST))
    .bitXor(uint(iy).mul(uint(668265263)))
    .bitXor(uint(seed).mul(uint(2246822519)))
    .toVar();
  h.assign(h.bitXor(h.shiftRight(uint(13))).mul(uint(1274126177)));
  return h.bitXor(h.shiftRight(uint(16)));
};

const tslHash3i = (ix, iy, iz, seed) => {
  const h = uint(ix).mul(uint(TSL_PERLIN_HASH_CONST))
    .bitXor(uint(iy).mul(uint(668265263)))
    .bitXor(uint(iz).mul(uint(1442695041)))
    .bitXor(uint(seed).mul(uint(2246822519)))
    .toVar();
  h.assign(h.bitXor(h.shiftRight(uint(13))).mul(uint(1274126177)));
  return h.bitXor(h.shiftRight(uint(16)));
};

const tslGrad2 = (h, dx, dy) => {
  const g = h.bitAnd(uint(7));
  const sx = select(g.lessThan(uint(4)), select(g.bitAnd(uint(1)).equal(uint(0)), dx, dx.negate()),
    select(g.equal(uint(4)), dx, select(g.equal(uint(5)), dx.negate(), float(0.0))));
  const sy = select(g.lessThan(uint(4)), select(g.bitAnd(uint(2)).equal(uint(0)), dy, dy.negate()),
    select(g.equal(uint(6)), dy, select(g.equal(uint(7)), dy.negate(), float(0.0))));
  return sx.add(sy);
};

const tslGrad3 = (h, x, y, z) => {
  const g = h.bitAnd(uint(15));
  const u = select(g.lessThan(uint(8)), x, y);
  const v = select(g.lessThan(uint(4)), y, select(g.equal(uint(12)).or(g.equal(uint(14))), x, z));
  return select(g.bitAnd(uint(1)).equal(uint(0)), u, u.negate())
    .add(select(g.bitAnd(uint(2)).equal(uint(0)), v, v.negate()));
};

const tslPerlin2 = Fn(([p, seed]) => {
  const fl = floor(p);
  const ix = fl.x.toInt();
  const iy = fl.y.toInt();
  const d = p.sub(fl);
  const u = vec2(tslFade(d.x), tslFade(d.y));
  const g00 = tslGrad2(tslHash2i(ix, iy, seed), d.x, d.y);
  const g10 = tslGrad2(tslHash2i(ix.add(1), iy, seed), d.x.sub(1.0), d.y);
  const g01 = tslGrad2(tslHash2i(ix, iy.add(1), seed), d.x, d.y.sub(1.0));
  const g11 = tslGrad2(tslHash2i(ix.add(1), iy.add(1), seed), d.x.sub(1.0), d.y.sub(1.0));
  return mix(mix(g00, g10, u.x), mix(g01, g11, u.x), u.y).mul(0.5).add(0.5);
});

const tslPerlin3 = Fn(([p, seed]) => {
  const fl = floor(p);
  const ix = fl.x.toInt();
  const iy = fl.y.toInt();
  const iz = fl.z.toInt();
  const d = p.sub(fl);
  const u = vec3(tslFade(d.x), tslFade(d.y), tslFade(d.z));
  const n000 = tslGrad3(tslHash3i(ix, iy, iz, seed), d.x, d.y, d.z);
  const n100 = tslGrad3(tslHash3i(ix.add(1), iy, iz, seed), d.x.sub(1.0), d.y, d.z);
  const n010 = tslGrad3(tslHash3i(ix, iy.add(1), iz, seed), d.x, d.y.sub(1.0), d.z);
  const n110 = tslGrad3(tslHash3i(ix.add(1), iy.add(1), iz, seed), d.x.sub(1.0), d.y.sub(1.0), d.z);
  const n001 = tslGrad3(tslHash3i(ix, iy, iz.add(1), seed), d.x, d.y, d.z.sub(1.0));
  const n101 = tslGrad3(tslHash3i(ix.add(1), iy, iz.add(1), seed), d.x.sub(1.0), d.y, d.z.sub(1.0));
  const n011 = tslGrad3(tslHash3i(ix, iy.add(1), iz.add(1), seed), d.x, d.y.sub(1.0), d.z.sub(1.0));
  const n111 = tslGrad3(tslHash3i(ix.add(1), iy.add(1), iz.add(1), seed), d.x.sub(1.0), d.y.sub(1.0), d.z.sub(1.0));
  const nx00 = mix(n000, n100, u.x);
  const nx10 = mix(n010, n110, u.x);
  const nx01 = mix(n001, n101, u.x);
  const nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z).mul(0.5).add(0.5);
});

const makeFbmNoise = (perlinFn) => Fn(([coord, params]) => {
  const freq = float(params.x).toVar();
  const detail = params.y;
  const rough = clamp(params.z, 0.0, 1.0);
  const baseSeed = uint(max(0.0, floor(params.w)));
  const amp = float(1.0).toVar();
  const sum = float(0.0).toVar();
  const norm = float(0.0).toVar();
  Loop({ start: 0, end: 8, type: 'int' }, ({ i }) => {
    If(float(i).greaterThanEqual(detail), () => { Break(); });
    sum.addAssign(perlinFn(coord.mul(freq), baseSeed.add(uint(i).mul(uint(97)))).mul(amp));
    norm.addAssign(amp);
    freq.mulAssign(2.0);
    amp.mulAssign(rough);
  });
  return select(norm.greaterThan(0.0), clamp(sum.div(norm), 0.0, 1.0), float(0.5));
});

export const tslFbmNoise2D = makeFbmNoise(tslPerlin2);
export const tslFbmNoise3D = makeFbmNoise(tslPerlin3);

export const tslVoronoi2D = Fn(([coord, params]) => {
  const p = coord.mul(params.x);
  const fl = floor(p);
  const ix = fl.x.toInt();
  const iy = fl.y.toInt();
  const f = p.sub(fl);
  const rAmt = clamp(params.y, 0.0, 1.0);
  const md = float(8.0).toVar();
  const mcol = vec3(0.5).toVar();
  Loop({ start: -1, end: 2, type: 'int', name: 'oy' }, ({ oy }) => {
    Loop({ start: -1, end: 2, type: 'int', name: 'ox' }, ({ ox }) => {
      const cx = ix.add(ox);
      const cy = iy.add(oy);
      const h1 = tslHash2i(cx, cy, uint(101));
      const h2 = tslHash2i(cx, cy, uint(202));
      const o = vec2(float(h1).div(4294967295.0), float(h2).div(4294967295.0)).mul(rAmt);
      const r = vec2(float(ox), float(oy)).add(o).sub(f);
      const d = dot(r, r);
      If(d.lessThan(md), () => {
        md.assign(d);
        const h3 = tslHash2i(cx, cy, uint(303));
        mcol.assign(vec3(
          float(h1.bitAnd(uint(65535))).div(65535.0),
          float(h2.bitAnd(uint(65535))).div(65535.0),
          float(h3.bitAnd(uint(65535))).div(65535.0),
        ));
      });
    });
  });
  return vec4(clamp(sqrt(md), 0.0, 1.0), mcol);
});

export const tslVoronoi3D = Fn(([coord, params]) => {
  const p = coord.mul(params.x);
  const fl = floor(p);
  const ix = fl.x.toInt();
  const iy = fl.y.toInt();
  const iz = fl.z.toInt();
  const f = p.sub(fl);
  const rAmt = clamp(params.y, 0.0, 1.0);
  const md = float(8.0).toVar();
  const mcol = vec3(0.5).toVar();
  Loop({ start: -1, end: 2, type: 'int', name: 'oz' }, ({ oz }) => {
    Loop({ start: -1, end: 2, type: 'int', name: 'oy' }, ({ oy }) => {
      Loop({ start: -1, end: 2, type: 'int', name: 'ox' }, ({ ox }) => {
        const cx = ix.add(ox);
        const cy = iy.add(oy);
        const cz = iz.add(oz);
        const h1 = tslHash3i(cx, cy, cz, uint(101));
        const h2 = tslHash3i(cx, cy, cz, uint(202));
        const h3 = tslHash3i(cx, cy, cz, uint(303));
        const o = vec3(float(h1), float(h2), float(h3)).div(4294967295.0).mul(rAmt);
        const r = vec3(float(ox), float(oy), float(oz)).add(o).sub(f);
        const d = dot(r, r);
        If(d.lessThan(md), () => {
          md.assign(d);
          mcol.assign(vec3(
            float(h1.bitAnd(uint(65535))).div(65535.0),
            float(h2.bitAnd(uint(65535))).div(65535.0),
            float(h3.bitAnd(uint(65535))).div(65535.0),
          ));
        });
      });
    });
  });
  return vec4(clamp(sqrt(md), 0.0, 1.0), mcol);
});

export const tslFresnel = (cosTheta, ior) => {
  const c = clamp(abs(cosTheta), 0.0, 1.0);
  const f0 = pow(float(1.0).sub(ior).div(float(1.0).add(ior)), 2.0);
  return clamp(f0.add(float(1.0).sub(f0).mul(pow(float(1.0).sub(c), 5.0))), 0.0, 1.0);
};

export const tslBumpNormal = Fn(([h, strength, dist]) => {
  const dPosX = dFdx(positionView);
  const dPosY = dFdy(positionView);
  const dHdx = dFdx(h);
  const dHdy = dFdy(h);
  const r1 = cross(dPosY, normalView);
  const r2 = cross(normalView, dPosX);
  const det = dot(dPosX, r1);
  const surfGrad = sign(det).mul(r1.mul(dHdx).add(r2.mul(dHdy)));
  const pert = normalize(abs(det).mul(normalView).sub(surfGrad.mul(dist)).add(1e-6));
  return normalize(mix(normalView, pert, clamp(strength, 0.0, 1.0)));
});
