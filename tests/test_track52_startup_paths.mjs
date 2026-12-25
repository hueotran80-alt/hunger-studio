// Local only. One visible, sandboxed Chrome with a temporary profile at a time.
import assert from 'node:assert/strict';
import {launchCdpBrowser} from './helpers/chrome-cdp-harness.mjs';
import {servePython,wait} from './helpers/track50-runtime.mjs';
import {restForGpu} from './helpers/track50-cooldown.mjs';
import {decodePngRgbaNode,analyzeRgbaPixels,assertViewportImageValid} from './track4/visual_assertions.mjs';

const root=process.argv[2] || 'dist';
const scenarios=process.argv.length>3 ? process.argv.slice(3) : ['background','transition','visible','edit'];
const server=await servePython(root);
try {
  for(const scenario of scenarios){
    assert.ok(['background','transition','visible','edit'].includes(scenario));
    await restForGpu();
    const b=await launchCdpBrowser({nativeGpu:true});
    try{
      await b.call('Network.enable');
      await b.call('Network.setBlockedURLs',{urls:['https://*','wss://*']});
      await b.call('Emulation.setDeviceMetricsOverride',{width:1265,height:713,deviceScaleFactor:1,mobile:false});
      let connections=0;
      b.ws.addEventListener('message',e=>{
        const msg=JSON.parse(e.data);
        if(msg.method==='Network.webSocketHandshakeResponseReceived' && msg.params.response.status===101)connections++;
      });
      const hide=()=>b.call('Target.createTarget',{url:'about:blank',background:false});
      if(scenario==='background')await hide();
      if(scenario==='transition'){
        // Force the real foreground -> background race without intercepting rAF.
        await b.call('Page.addScriptToEvaluateOnNewDocument',{source:`
          const request=navigator.gpu.requestAdapter.bind(navigator.gpu);
          const gate=new Promise(resolve=>window.releaseAdapter=resolve);
          navigator.gpu.requestAdapter=async(...args)=>{await gate;return request(...args)};
        `});
      }
      await b.navigate(server.baseUrl+'/index.html?workspace=layout&lang=vi',scenario==='visible'?1080:500);
      if(scenario==='visible'){
        const clip=await b.evalAsync(`(()=>{
          const {x,y,width:w,height:h}=engine.domElement.getBoundingClientRect();
          return {x:x+w*.35,y:y+h*.25,width:w*.3,height:h*.5,scale:1};
        })()`);
        const {data}=await b.call('Page.captureScreenshot',{format:'png',clip});
        const ms=await b.evalAsync('performance.now()');
        const {width,height,rgba}=decodePngRgbaNode(data);
        assertViewportImageValid(analyzeRgbaPixels(width,height,rgba));
        console.log('Scene pixels captured by',ms,'ms');
        assert.ok(ms<=1500,'Scene visibility by 1500 ms not verified');
      }
      if(scenario==='transition'){
        assert.ok(await b.evalAsync(`(async()=>{
          for(let i=0;i<100&&!window.__STUDIO_INTERACTIVE_MS__;i++)await new Promise(r=>setTimeout(r,40));
          return !!window.__STUDIO_INTERACTIVE_MS__ && !document.hidden && !app._advancedLoaded && !engine.lastRenderMs;
        })()`));
        await hide();
        await b.evalAsync('window.releaseAdapter()');
      }
      const hidden=['background','transition'].includes(scenario);
      const status=()=>b.evalAsync(`({
        hidden:document.hidden, advanced:!!window.app?._advancedLoaded, agent:!!window.agent,
        bridge:window.studioBridge?.ws?.readyState===1,
        fallback:window.engine?.renderer.backend.device?.adapterInfo?.isFallbackAdapter
      })`);
      const expected={hidden,advanced:true,agent:true,bridge:true,fallback:false};
      for(let i=0;i<40;i++){
        const state=await status();
        if(state.bridge && state.fallback===false)break;
        await wait(200);
      }
      assert.deepEqual(await status(),expected);
      if(hidden){
        await b.call('Page.bringToFront');

        await wait(1000);
        assert.deepEqual(await status(),{...expected,hidden:false});
        assert.ok(await b.evalAsync('engine.lastRenderMs > 0'));
      }
      assert.equal(connections,1);
      if(scenario==='edit'){
        const counts=await b.evalAsync('('+exerciseEdit.toString()+')()',15000);
        console.log(counts);
        assert.deepEqual(counts,{welds:1,faces:12168,vertices:6241,active:true});
      }
      assert.deepEqual(b.pageErrors,[]);
      console.log('PASS',scenario);
    }finally{await b.close()}
  }
}finally{await server.close()}

async function exerciseEdit(){
  const kernel=url=>String(url).includes('mesh_kernel');
  if(performance.getEntriesByType('resource').some(r=>kernel(r.name)))throw Error('Kernel fetched at startup');
  const em=app.editMode, mesh=sceneManager.getActiveObject();
  const original=mesh.geometry;
  const geometry=new THREE.PlaneGeometry(2,2,78,78);
  const mode=document.querySelector('#viewport-mode');
  const change=value=>{
    mode.value=value;
    mode.dispatchEvent(new Event('change',{bubbles:true}));
  };
  const fetchImpl=window.fetch, instantiate=WebAssembly.instantiate;
  let release,welds=0;
  const gate=new Promise(resolve=>{release=resolve});
  window.fetch=async function(url,...args){
    if(kernel(url))await gate;
    return fetchImpl.call(window,url,...args);
  };
  // Count the actual Rust export, not a network request or an internal flag.
  WebAssembly.instantiate=async(...args)=>{
    const result=await instantiate(...args);
    const exports=result.instance?.exports;
    if(!exports?.mesh_kernel_weld)return result;
    return {...result,instance:{exports:{...exports,mesh_kernel_weld(...values){
      const ok=exports.mesh_kernel_weld(...values);
      if(ok)welds++;
      return ok;
    }}}};
  };
  try{
    mesh.geometry=geometry;
    change('edit');
    if(em.isActive)throw Error('Cold edit bypassed WASM');
    change('object');
    await Promise.resolve();
    if(em.isActive || mode.value!=='object')throw Error('Failed to cancel Edit');
    change('edit');
    if(em.isActive)throw Error('Second request bypassed pending kernel');
    release();
    for(let i=0;i<100&&!em.isActive;i++)await new Promise(r=>setTimeout(r,25));
    return {welds,faces:em.faces.length,vertices:em.vertices.length,active:em.isActive};
  }finally{
    release();
    window.fetch=fetchImpl;
    WebAssembly.instantiate=instantiate;
    em.exit();
    mesh.geometry=original;
    geometry.dispose();
  }
}
