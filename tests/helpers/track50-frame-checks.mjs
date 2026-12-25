// Chromium executes real _tick, draw, HUD callback and device queue completion.
// Control only the callback timestamps and when completed promises reach the engine.
export async function scheduledFrames(holdQueue) {
  const e=window.engine, queue=e.renderer.backend?.device?.queue;
  if(!queue?.onSubmittedWorkDone)throw Error('WebGPU queue unavailable');
  const actual=queue.onSubmittedWorkDone;
  const frame=()=>new Promise(requestAnimationFrame);
  async function drain(){
    for(let i=0;i<200 && e._gpuInFlight;i++)await frame();
    if(e._gpuInFlight)throw Error('Queue did not drain');
  }
  e.stop();
  await drain();
  let draws=0,release;
  const gate=new Promise(r=>release=r);
  const off=e.onAfterRender(()=>{draws++;e.requestRender()});
  const tick=t=>{
    cancelAnimationFrame(e.animationFrameId);
    e._tick(t);
    cancelAnimationFrame(e.animationFrameId);
  };
  try{
    if(holdQueue)queue.onSubmittedWorkDone=function(){
      return Promise.all([actual.call(this),gate]);
    };
    e.start();
    let t=performance.now()+150;
    for(let i=0;i<4;i++){
      tick(t);
      t+=150;
      if(!holdQueue)await drain();
    }
    if(!holdQueue)return draws===4 && document.querySelector('#stat-fps').textContent==='7' &&
      document.querySelector('#stat-ms').textContent==='150.0ms';
    if(draws!==3 || !e._needsRender || e._gpuInFlight!==3)return false;
    release();
    await drain();
    tick(t);
    return draws===4;
  }finally{
    release();
    off();
    e.stop();
    if(holdQueue)delete queue.onSubmittedWorkDone;
    await drain();
    e.start();
  }
}
