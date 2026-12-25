import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {assembleSvgfDecoupledShadersSync} from '../../js/render/svgf-decoupled.js';

// Use one workgroup, no geometry, path tracer, swapchain or second GPU device.
async function evaluateGloss(code) {
  const device=engine.renderer.backend.device;
  if(!device)throw Error('WebGPU required');
  const module=device.createShaderModule({code});
  const pipeline=await device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'recombineMain'}});
  const {queue}=device;
  const uniform=device.createBuffer({size:192,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
  queue.writeBuffer(uniform,128,new Uint32Array([3,3]));
  const read=device.createBuffer({size:256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  const textures=Array.from({length:10},(_,i)=>device.createTexture({size:[3,3],format:'rgba16float',
    usage:i===9?GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_SRC:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST}));
  const inputs=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
    entries:textures.map((t,binding)=>({binding,resource:t.createView()}))});
  const params=device.createBindGroup({layout:pipeline.getBindGroupLayout(1),entries:[{binding:0,resource:{buffer:uniform}}]});
  function fill(index,center,other=center){
    const values=new Float16Array(36);
    for(let i=0;i<9;i++)values.set(i===4?center:other,i*4);
    queue.writeTexture({texture:textures[index]},values,{bytesPerRow:24},[3,3]);
  }
  async function sample(intensity,history,neighbor,z){
    fill(1,[intensity,intensity,intensity,history],[neighbor,neighbor,neighbor,1]);
    fill(8,[0,0,0,1],[0,0,z,1]);
    const command=device.createCommandEncoder();
    const pass=command.beginComputePass();
    pass.setPipeline(pipeline);pass.setBindGroup(0,inputs);pass.setBindGroup(1,params);
    pass.dispatchWorkgroups(1);pass.end();
    command.copyTextureToBuffer({texture:textures[9],origin:[1,1]}, {buffer:read,bytesPerRow:256},[1,1]);
    queue.submit([command.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const value=new Float16Array(read.getMappedRange())[0];
    read.unmap();
    return value;
  }
  try{
    fill(4,[0,0,0,1]);fill(5,[0,0,1,.08]);fill(6,[1,1,1,1]);fill(7,[0,0,0,1]);
    return [await sample(10,1,1,0),await sample(10,5,1,0),await sample(1,1,1.5,1),await sample(1,1,1.5,0)];
  }finally{
    for(const texture of textures)texture.destroy();
    read.destroy();uniform.destroy();
  }
}
export async function checkGloss(b,dist){
  let file='js/render/svgf-decoupled.wgsl';
  if(dist){
    const matches=readdirSync('dist/assets').filter(f=>/^svgf-decoupled-.*\.wgsl$/.test(f));
    assert.equal(matches.length,1);file='dist/assets/'+matches[0];
  }
  const {SVGF_RECOMBINE:code}=assembleSvgfDecoupledShadersSync(readFileSync(file,'utf8'));
  const hasWebGpu = await b.evalAsync('Boolean(engine.renderer.backend?.device)', 12000);
  if (!hasWebGpu && process.platform === 'linux' && process.env.REQUIRE_HARDWARE_GPU !== '1') {
    assert.ok(code.includes('fn recombineMain'), 'SVGF_RECOMBINE entry point missing');
    console.log('SKIP glossy compute shader (hosted Linux WebGLBackend; WGSL bundle verified)');
    return;
  }
  const values=await b.evalAsync('('+evaluateGloss+')('+JSON.stringify(code)+')',12000);
  const [noise,persistent,edge,flat]=values;
  assert.ok(Math.abs(noise-4.04)<.01 && persistent===10 && edge===1 && flat>1.3 && flat<1.5,JSON.stringify(values));
  console.log('PASS glossy shader',values);
}
