// No hardware work. Stop at the first allocation and verify routing separately.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {WebGPUPathTracer,classifyGpuAdapterInfo} from '../js/render/webgpu-pathtracer.js';
import {PathTraceRenderManager} from '../js/render/pathtrace-render.js';

test('Intel Mac native path trace fails before allocation, Auto retains native dimensions',async t=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  t.after(()=>original?Object.defineProperty(globalThis,'navigator',original):delete globalThis.navigator);
  const nav={gpu:{},platform:'MacIntel'};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:nav});
  const tracer=Object.create(WebGPUPathTracer.prototype);
  const allocation=new Error('allocation reached');
  tracer._ensureOutput=()=>{throw allocation};
  const opts={width:3840,height:2160,samples:32,denoise:true};
  const run=o=>tracer._renderFrameScoped({},o);
  const unsafe=e=>e.kind==='unsupported' && e.stage==='adapter';
  const allowed=e=>e===allocation;
  for(const vendor of ['apple','amd','nvidia']){
    tracer.gpuInfo=classifyGpuAdapterInfo({vendor});
    await assert.rejects(run(opts),allowed);
  }
  for(const vendor of ['','intel']){
    tracer.gpuInfo=classifyGpuAdapterInfo({vendor});
    await assert.rejects(run(opts),unsafe);
    await assert.rejects(run({...opts,width:1920,height:1080}),allowed);
  }
  nav.platform='Linux';
  await assert.rejects(run(opts),allowed);
  nav.platform='MacIntel';
  const manager=new PathTraceRenderManager({});
  manager.renderWebGPU=run;
  let calls=0;
  manager.renderRust=async({width,height,samples,denoise})=>{
    calls++;
    return {width,height,samples,denoise};
  };
  await assert.rejects(manager.render({...opts,engine:'webgpu'}),unsafe);
  assert.equal(calls,0);
  assert.deepEqual(await manager.render({...opts,engine:'auto'}),{...opts,fallbackFrom:'webgpu'});
  assert.equal(calls,1);
});

import {VideoExportManager} from '../js/render/video-export.js';
import {REVISION} from 'three';
import {softbox} from '../js/render/softbox-info.js';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';

test('Video rejects unsafe and over-budget fallback before capture and releases the lock',async t=>{
  const nav=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  const create=WebGPUPathTracer.create;
  t.after(()=>{
    WebGPUPathTracer.create=create;
    if(nav)Object.defineProperty(globalThis,'navigator',nav);else delete globalThis.navigator;
  });
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{platform:'MacIntel'}});
  let disposed=0;
  const sentinel=Error('capture');
  const manager=new VideoExportManager({engineInstance:{viewportGovernor:{prepareCapture(){throw sentinel}}}});
  const opts={engine:'webgpu',width:3840,height:2160,endFrame:1};
  const trial=async(info,expect,extra={})=>{
    WebGPUPathTracer.create=async()=>info && ({gpuInfo:classifyGpuAdapterInfo(info),dispose(){disposed++}});
    await assert.rejects(manager.renderVideo({...opts,...extra}),expect);
    assert.equal(manager.isExporting,false);
  };
  await trial({vendor:'intel'},e=>e.kind==='unsupported');
  await trial({},e=>e.kind==='unsupported');
  await trial({architecture:'apple'},e=>e===sentinel);
  await trial({vendor:'intel'},e=>e===sentinel,{renderScale:.5});
  assert.equal(disposed,4);
  await trial(null,/Rust CPU resolution limit/);
  await trial(null,e=>e===sentinel,{width:1920,height:1080});
});

test('Built-in lighting cache matches installed Three revision and original payload',()=>{
  const raw=readFileSync(new URL('../js/render/softbox.bin',import.meta.url));
  assert.equal(softbox.revision,REVISION,'Rebake the softbox for this Three release');
  assert.equal(softbox.integrity,'sha256-'+createHash('sha256').update(raw).digest('base64'));
  assert.equal(gunzipSync(raw).length,softbox.bytes);
});
