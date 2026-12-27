import {
  DataTexture, DataUtils, EquirectangularReflectionMapping, FloatType, HalfFloatType,
  LinearFilter, RGBAFormat, Vector3, Vector4
} from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { diffuseContribution, normalWorld, positionWorld, texture, uniform, vec2 } from 'three/tsl';

// Cosine-weighted visibility of the actual sky through a horizontal gap.
// Project the upper hemisphere onto the receiver once. The image is local
// to the overhang, so camera and light motion never require another bake.
const size = 48;
const skies = new WeakMap();
const fields = new WeakMap();

function skySamples(source) {
  const { data, width, height } = source.image ?? {};
  if (source.mapping !== EquirectangularReflectionMapping || !source.isDataTexture ||
      source.format !== RGBAFormat || ![FloatType,HalfFloatType].includes(source.type) ||
      !(width>0 && height>0) || data?.length !== width*height*4) return;
  const cached = skies.get(source);
  if (cached?.version === source.version && cached.data === data && cached.width===width &&
      cached.height===height && cached.flipY===source.flipY && cached.type===source.type) return cached.sky;
  const rays = [], total = new Vector3();
  const scalar = source.type === HalfFloatType ? DataUtils.fromHalfFloat : Number;
  // Equal projected solid angles. Stratify in squared sine of zenith.
  const bands = 16, sectors = 48;
  for (let i=0;i<bands;i++) {
    const s=Math.sqrt((i+.5)/bands), c=Math.sqrt(1-s*s);
    const v=Math.acos(c)/Math.PI;
    const row=Math.floor((source.flipY?v:1-v)*height);
    for (let j=0;j<sectors;j++) {
      const u=(j+(i*.61803398875)%1)/sectors, phi=2*Math.PI*(u-.5);
      const k=4*(row*width+Math.floor(u*width));
      const rgb=new Vector3(scalar(data[k]),scalar(data[k+1]),scalar(data[k+2])).max(zero);
      total.add(rgb);
      rays.push({x:Math.cos(phi)*s/c,z:Math.sin(phi)*s/c,rgb});
    }
  }
  if (!Number.isFinite(total.lengthSq()) || Math.min(total.x,total.y,total.z)<1e-5) return;
  const sky={rays,average:total.divideScalar(rays.length)};
  skies.set(source,{version:source.version,data,width,height,flipY:source.flipY,type:source.type,sky});
  return sky;
}

const zero=new Vector3();

function bake(field,sky,aspect,gap,angle,box) {
  const signature=[sky,aspect,gap,angle,box];
  if (field.signature?.every((v,i)=>v===signature[i])) return;
  const sums=field.sums;
  sums.fill(0);
  const c=Math.cos(angle),s=Math.sin(angle);
  // Splat each projected shadow as row intervals, then prefix sum. No
  // per-pixel loop over sky directions. Alpha tracks the uniform-sky case.
  const pixel=x=>Math.max(0,Math.min(size,Math.round((x*.25+.5)*size)));
  for(const ray of sky.rays) {
    const x=-(ray.x*c-ray.z*s)*gap, z=-(ray.z*c+ray.x*s)*gap/aspect;
    const hi=pixel(z+1);
    for(let y=pixel(z-1);y<hi;y++){
      const b=((y+.5)/size-.5)*4-z;
      const h=box?1:Math.sqrt(Math.max(0,1-b*b));
      const a=4*(y*(size+1)+pixel(x-h)),e=4*(y*(size+1)+pixel(x+h));
      sums[a]+=ray.rgb.x; sums[a+1]+=ray.rgb.y; sums[a+2]+=ray.rgb.z; sums[a+3]++;
      sums[e]-=ray.rgb.x; sums[e+1]-=ray.rgb.y; sums[e+2]-=ray.rgb.z; sums[e+3]--;
    }
  }
  const dst=field.map.image.data;
  for(let j=0;j<size;j++)for(let k=0;k<4;k++){
    const scale=255/(sky.rays.length*(k===3?1:sky.average.getComponent(k)));
    let value=0;
    for(let i=0;i<size;i++){
      value+=sums[4*(j*(size+1)+i)+k];
      dst[4*(j*size+i)+k]=Math.max(0,Math.min(255,Math.round(value*scale)));
    }
  }
  field.map.needsUpdate=true;
  field.signature=signature;
}

function create(material,aoNode) {
  const map=new DataTexture(new Uint8Array(size*size*4),size,size);
  map.magFilter=map.minFilter=LinearFilter;
  const center=uniform(new Vector4()),axes=uniform(new Vector4());
  const energy=uniform(new Vector3()),albedo=uniform(new Vector3());
  const field={aoNode,map,center,axes,energy,albedo,sums:new Float32Array(4*size*(size+1))};
  field.setupLightingModel=function(){
    const model=MeshStandardNodeMaterial.prototype.setupLightingModel.call(this);
    const base=model.ambientOcclusion;
    model.ambientOcclusion=function(builder){
      const {ambientOcclusion:open,reflectedLight,irradiance,iblIrradiance}=builder.context;
      const diffuse=reflectedLight.indirectDiffuse;
      const delta=positionWorld.xz.sub(center.xy);
      const p=vec2(delta.dot(axes.xy),delta.dot(axes.zw));
      const visibility=texture(map,p.mul(.25).add(.5)).level(0);
      const outside=p.abs();
      const fade=outside.x.max(outside.y).sub(1).clamp().oneMinus();
      const h=positionWorld.y.sub(center.z).abs().mul(center.w).clamp().oneMinus();
      const influence=fade.mul(h).mul(normalWorld.y.clamp());
      // Keep analytic occlusion for the isotropic component. Correct diffuse
      // only. AO on specular and the normal direct light path stay intact.
      const correction=visibility.a.sub(visibility.rgb).mul(influence);
      // Ambient and hemisphere lights share the diffuse accumulator. A
      // rotated or muted environment must not recolor those other lights.
      const skyShare=iblIrradiance.div(iblIrradiance.add(irradiance).max(1e-8)).clamp();
      const missing=diffuse.mul(correction).mul(skyShare).toVar();
      base.call(this,builder);
      const blocked=visibility.a.min(open.oneMinus());
      // Diffuse return from receiver to underside and back. Successive
      // returns carry both albedos and two projected view factors.
      const reflectance=albedo.mul(diffuseContribution.clamp());
      const returned=energy.mul(reflectance).mul(blocked.mul(open))
        .div(reflectance.mul(blocked.pow2()).oneMinus().max(.01));
      diffuse.assign(diffuse.add(missing).max(0).add(returned.mul(diffuseContribution).mul(influence)));
    };
    return model;
  };
  fields.set(material,field);
  const dispose=()=>{
    fields.delete(material);
    map.dispose();
    material.removeEventListener('dispose',dispose);
  };
  material.addEventListener('dispose',dispose);
  return field;
}

const plain=m=>!m.map && !m.vertexColors && !m.metalnessMap && !m.envMap && !m.setupLightingModel &&
  !m.setupLighting && !m.isMeshPhysicalMaterial && m.metalness<1;

export function contactIrradiance(scene,receiver,items,aoNode,lights) {
  const m=receiver.mesh.material,rot=scene?.environmentRotation;
  const source=scene?.userData?.rawEnvironmentSource;
  if(!scene?.environment || scene.environmentNode || !source || !plain(m) || !receiver.box ||
      rot?.x || rot?.z || !lights || !Number.isFinite(scene.environmentIntensity)) return;
  const top=receiver.center.y+receiver.height/2;
  let best,score=0;
  for(const item of items){
    if(!plain(item.mesh.material))continue;
    const gap=item.center.y-item.height/2-top;
    const r2=item.area/Math.PI;
    // Largest area exchanging light across an open gap, excluding flush layers.
    const exchange=item.area*r2*gap*gap/(r2+gap*gap)**2;
    if(gap>0 && exchange>score){best=item;score=exchange}
  }
  if(!best)return;
  const sky=skySamples(source);
  if(!sky)return;
  const field=fields.get(m)??create(m,aoNode);
  const {mesh,center,w,l,height,box,ux,uz}=best;
  const gap=center.y-height/2-top;
  field.center.value.set(center.x,center.z,top,1/gap);
  field.axes.value.set(2*ux/w,2*uz/w,-2*uz/l,2*ux/l);
  const {r,g,b}=mesh.material.color;
  // Mean diffuse transmission (one minus hemispherical Schlick with F0=.04)
  // at the two extra surface interactions. Do not return specular energy.
  const diffuse=.96*20/21;
  field.albedo.value.set(r,g,b).clampScalar(0,1).multiplyScalar((1-mesh.material.metalness)*diffuse**2);
  const energy=field.energy.value.copy(sky.average).multiplyScalar(scene.environmentIntensity);
  for(const light of lights){
    if(!(light.layers.mask & mesh.layers.mask & receiver.mesh.layers.mask))continue;
    light.updateWorldMatrix(true,false);
    const e=light.matrixWorld.elements;
    const dy=e[13]-top, r=Math.hypot(e[12]-center.x,dy,e[14]-center.z);
    if(dy<=0 || !(light.intensity>0))continue;
    const range=light.distance>0?Math.max(0,1-(r/light.distance)**4)**2:1;
    // An area average stays finite as a light approaches the receiver.
    const distance=Math.sqrt(r*r+best.area/Math.PI);
    const scale=light.intensity*range*dy/(Math.PI*distance*Math.max(.01,distance**light.decay));
    energy.x+=light.color.r*scale;
    energy.y+=light.color.g*scale;
    energy.z+=light.color.b*scale;
  }
  if(!Number.isFinite(energy.lengthSq()+field.albedo.value.lengthSq()))return;
  bake(field,sky,l/w,2*gap/w,-(rot?.y??0)-Math.atan2(uz,ux),box);
  return field;
}
