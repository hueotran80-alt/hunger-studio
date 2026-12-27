// Studio's WebGPU counterpart of Three.js BloomNode. Keep its five
// half-float levels, Gaussian weights, threshold knee and radius blend.
// The bright pass can depend on arbitrary fragment effects. After that,
// one ordered compute pass replaces the eleven separate fullscreen draws.
import {
  HalfFloatType, Node, NodeMaterial, QuadMesh, RendererUtils, RenderTarget, StorageTexture, Vector2
} from 'three/webgpu';
import {
  Fn, If, context, float, globalId, luminance, mix, nodeObject, passTexture,
  smoothstep, texture, textureStore, uniform, vec2, vec3, vec4
} from 'three/tsl';

function levelImage() {
  const t=new StorageTexture();
  t.type=HalfFloatType;
  // Each level is explicit. Implicit mips on these storage textures
  // would run an additional pyramid between every pair of dispatches.
  t.generateMipmaps=false;
  return t;
}

function kernel(target,size,color) {
  return Fn(()=>{
    const p=vec2(globalId.xy);
    If(p.x.lessThan(size.x).and(p.y.lessThan(size.y)),()=>{
      const uv=p.add(.5).div(size);
      textureStore(target,globalId.xy,vec4(color(uv),1));
    });
  })().compute([1,1,1],[8,8,1]);
}

function blur(input,output,size,radius,horizontal) {
  // Pair adjacent weights in one bilinear lookup on either side.
  const tap=i=>.39894*Math.exp(-.5*(3*i/radius)**2)*3/radius;
  const source=texture(input);
  return kernel(output,size,uv=>{
    const sample=at=>source.sample(at).level(0).rgb;
    const sum=sample(uv).mul(tap(0)).toVar();
    const step=vec2(horizontal?1:0,horizontal?0:1).div(size);
    for(let i=1;i<radius;i+=2){
      const w=tap(i), v=i+1<radius?tap(i+1):0;
      const offset=step.mul(i+v/(w+v));
      sum.addAssign(sample(uv.add(offset)).add(sample(uv.sub(offset))).mul(w+v));
    }
    return sum;
  });
}

class ComputeBloom extends Node {
  constructor(input,strength,radius,threshold){
    super('vec4');
    this.input=input;
    this.strength=uniform(strength);
    this.radius=uniform(radius);
    this.threshold=uniform(threshold);
    this.bright=new RenderTarget(1,1,{depthBuffer:false,type:HalfFloatType});
    this.bright.texture.name='Bloom bright';
    this.quad=new QuadMesh(new NodeMaterial());
    this.size=new Vector2();
    this.steps=[];
    let source=this.bright.texture;
    this.levels=[6,10,14,18,22].map(width=>{
      const size=uniform(new Vector2());
      const h=levelImage(),v=levelImage();
      const first=blur(source,h,size,width,true);
      const second=blur(h,v,size,width,false);
      this.steps.push(first,second);
      source=v;
      return {h,v,size,first,second};
    });
    // At composition time all horizontal reads are done. The only inputs
    // are the five vertical levels, so reuse the first horizontal image.
    this.output=this.levels[0].h;
    this.composite=kernel(this.output,this.levels[0].size,uv=>{
      const sum=vec3(0).toVar();
      this.levels.forEach(({v},i)=>{
        const weight=1-.2*i;
        sum.addAssign(texture(v).sample(uv).level(0).rgb.mul(mix(float(weight),float(1.2-weight),this.radius)));
      });
      return sum.mul(this.strength);
    });
    this.steps.push(this.composite);
    this.result=passTexture(this,this.output);
  }

  setup(builder){
    this.quad.material.contextNode=context(builder.getSharedContext());
    const gate=smoothstep(this.threshold,this.threshold.add(.01),luminance(this.input.rgb));
    this.quad.material.fragmentNode=this.input.mul(gate);
    this.quad.material.needsUpdate=true;
    return this.result;
  }

  setSize(width,height){
    let x=Math.max(1,width>>1),y=Math.max(1,height>>1);
    const last=this.levels[0].size.value;
    if(last.x===x && last.y===y)return;
    this.bright.setSize(x,y);
    this.composite.dispatchSize=[Math.ceil(x/8),Math.ceil(y/8),1];
    for(const {h,v,size,first,second} of this.levels){
      size.value.set(x,y);
      h.setSize(x,y);
      v.setSize(x,y);
      first.dispatchSize=second.dispatchSize=[Math.ceil(x/8),Math.ceil(y/8),1];
      x=Math.max(1,x>>1);
      y=Math.max(1,y>>1);
    }
  }

  updateBefore({renderer}){
    const dim=renderer.getDrawingBufferSize(this.size);
    this.setSize(dim.x,dim.y);
    const saved=RendererUtils.resetRendererState(renderer);
    try {
      renderer.setRenderTarget(this.bright);
      this.quad.render(renderer);
      renderer.compute(this.steps);
    } finally {
      RendererUtils.restoreRendererState(renderer,saved);
    }
  }

  dispose(){
    super.dispose();
    for(const step of this.steps)step.dispose();
    for(const {h,v} of this.levels){h.dispose();v.dispose()}
    this.quad.material.dispose();
    this.bright.dispose();
  }
}

export const computeBloom=(...args)=>nodeObject(new ComputeBloom(...args));
