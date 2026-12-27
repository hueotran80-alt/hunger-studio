// Exercise the same file inputs as a user. Optional real assets stay outside
// the repository. The default cases build independent fixtures for CI.
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {launchCdpBrowser} from './chrome-cdp-harness.mjs';
import {servePython,wait} from './track50-runtime.mjs';

export async function withStudio(callback, stage='dist', folder) {
  const out=process.env.STUDIO_SHOTS;
  if(out) mkdirSync(out,{recursive:true});
  const server=await servePython(stage==='dev'?'.':'dist');
  let b;
  const ev=expr=>b.evalAsync(expr,30000);
  const run=(fn,...args)=>ev('('+fn+')(...'+JSON.stringify(args)+')');
  async function until(expr) {
    for(let i=0;i<150;i++) {
      if(await ev('Boolean('+expr+')'))return;
      await wait(100);
    }
    throw new Error('Timeout: '+expr);
  }
  async function size(width,height){
    await b.call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await run(async (w,h)=>{
      for(let i=0;i<60;i++){
        await new Promise(requestAnimationFrame);
        if(innerWidth===w && innerHeight===h){
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
          return;
        }
      }
      throw Error('Viewport resize timeout');
    },width,height);
  }
  async function ready() {
    await b.navigate(server.baseUrl+'/?workspace=layout&lang=en',300);
    await until('window.app?._advancedLoaded && window.inspector && window.modelingSuite && engine._rendererReady && document.querySelector(".scrub-input")');
    await ev('engine.rendererReadyPromise.then(()=>document.fonts.ready).then(()=>true)');
    assert.ok(await ev('!!engine.renderer.backend.isWebGLBackend'));
  }
  async function upload(type,file){
    const {root}=await b.call('DOM.getDocument');
    const input=await b.call('DOM.querySelector',{nodeId:root.nodeId,selector:'#file-input-'+type});
    assert.ok(input.nodeId,'missing file picker: '+type);
    await b.call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[resolve(file)]});
  }
  async function replace(){
    await ev('if(app.projectSession.prompt) app.projectSession.prompt.close("replace")');
    await until('!app.projectSession.prompt');
  }
  async function reset(){
    await run(()=>{
      window.previousSceneObject=sceneManager.getAllObjects().find(o=>o.name==='Cube');
      document.getElementById('btn-file-new').click();
    });
    const fresh='sceneManager.getAllObjects().length===2 && sceneManager.getAllObjects().some(o=>o.name==="Cube" && o!==previousSceneObject)';
    await until('app.projectSession.prompt || ('+fresh+')');
    await replace();
    await until(fresh);
    await ev('delete window.previousSceneObject');
    await wait(120);
  }
  async function load(file){
    await ev('window.firstBeforeOpen=sceneManager.getAllObjects()[0];true');
    await upload('project',resolve(folder||'.',file));
    const fresh='sceneManager.getAllObjects().length && !sceneManager.getAllObjects().includes(firstBeforeOpen)';
    await until('app.projectSession.prompt || ('+fresh+')');
    await replace();
    await until(fresh);
    await ev('delete window.firstBeforeOpen');
    await wait(350);
  }
  function record(name,data) {
    if(out)writeFileSync(join(out,name+'.json'),JSON.stringify(data,null,2)+'\n');
  }
  async function shot(name){
    const png=Buffer.from((await b.call('Page.captureScreenshot',{format:'png'})).data,'base64');
    if(out)writeFileSync(join(out,name+'.png'),png);
    return png;
  }
  async function click(selector){
    const [x,y,hit]=await run(s=>{
      const el=document.querySelector(s),r=el.getBoundingClientRect();
      const x=r.x+r.width/2,y=r.y+r.height/2;
      return [x,y,el.contains(document.elementFromPoint(x,y))];
    },selector);
    assert.equal(hit,true,selector+' is obscured at '+x+','+y);
    for(const type of ['mousePressed','mouseReleased'])await b.call('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
  }
  try {
    b=await launchCdpBrowser({webgpu:false,extraArgs:['--enable-unsafe-swiftshader','--use-angle=swiftshader','--disable-background-networking']});
    await b.call('Emulation.setFocusEmulationEnabled',{enabled:true});
    await b.call('Network.enable');
    await b.call('Network.setBlockedURLs',{urls:['https://*','wss://*']});
    await b.call('Page.addScriptToEvaluateOnNewDocument',{source:'Object.defineProperty(navigator,"gpu",{value:undefined})'});
    await size(1200,800);
    await ready();
    const assertClean=()=>{
      assert.deepEqual(b.pageErrors,[],'Unexpected page errors: '+b.pageErrors.join(' ').slice(0,500));
      assert.deepEqual(b.consoleErrors,[],'Unexpected console errors: '+b.consoleErrors.join(' ').slice(0,500));
    };
    await callback({stage,folder,out,b,ev,run,until,size,ready,load,upload,reset,shot,record,click,wait,assertClean});
    assertClean();
  } catch(err) {
    if(b){
      console.error('Browser errors:',[...b.pageErrors,...b.consoleErrors].join('\n').slice(0,800));
      if(out) await shot('failure').catch(()=>{});
    }
    throw err;
  } finally {
    try {await b?.close();} finally {await server.close();}
  }
}
