export function recordBoot(delay, keepOpen = false) {
  window.delay=delay;
  // Wall-clock phase boundaries in the test page only. Each hook detaches
  // on first use and returns the original promise. Includes scheduling waits.
  const phases=window.bootPhases={};
  const mark=k=>{phases[k]=Math.round(performance.now())};
  function observe(name,ready){
    Object.defineProperty(window,name,{configurable:true,set(value){
      Object.defineProperty(window,name,{configurable:true,writable:true,enumerable:true,value});
      if(value)ready(value);
    }});
  }
  function timed(obj,key,stage){
    const original=obj?.[key];
    if(typeof original!=='function')return;
    obj[key]=function(...args){
      obj[key]=original;
      mark(stage+'Start');
      const result=original.apply(this,args);
      Promise.resolve(result).then(()=>mark(stage+'End'),()=>mark(stage+'Failed'));
      return result;
    };
  }
  observe('engine',e=>{
    mark('engine');
    timed(e.renderer,'compileAsync','compile');
    e.rendererReadyPromise.then(()=>mark('ready'));
    // Same submission boundary even on versions without the loading overlay.
    const off=e.onAfterRender(()=>{
      if(!e._rendererReady)return;
      off();
      window.firstDraw=Math.round(performance.now());
      e.renderer.backend?.device?.queue?.onSubmittedWorkDone().then(()=>{
        window.firstGpu=Math.round(performance.now());
      });
    });
  });
  observe('environmentStudio',e=>timed(e,'onRendererReady','lighting'));
  window.longFrames=[];
  if(PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')){
    new PerformanceObserver(list=>{
      for(const f of list.getEntries())longFrames.push([Math.round(f.startTime),Math.round(f.duration),
        f.scripts.filter(s=>s.duration>12).map(s=>[s.invoker,s.sourceFunctionName,Math.round(s.duration)])]);
    }).observe({type:'long-animation-frame',buffered:true});
  }
  // Event Timing omits fast interactions. Match first-input to the same
  // trusted pointerdown, never substitute click or count the event twice.
  if (PerformanceObserver.supportedEntryTypes.includes('first-input')) {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) {
        if (e.name === 'pointerdown' && Math.abs(e.startTime-window.pressAt)<1) window.pointerMs ??= e.duration;
      }
    }).observe({type:'first-input',buffered:true});
  }
  window.tasks = [];
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()){
      if(entry.name==='pointerdown' && Math.abs(entry.startTime-window.pressAt)<1)window.pointerMs=entry.duration;
      if(entry.name==='click' && Math.abs(entry.startTime-window.clickAt)<1)window.eventMs=entry.duration;
    }
  }).observe({type:'event',durationThreshold:16,buffered:true});
  new PerformanceObserver(list => tasks.push(...list.getEntries().map(e => [e.startTime,e.duration])))
    .observe({type:'longtask', buffered:true});
  Object.defineProperty(window, '__STUDIO_INTERACTIVE_MS__', {
    get() { return window.boot?.[0]; },
    set(value) {
      const start = performance.now();
      window.boot = [value, start];
      const button = document.querySelector('#menu-file > .menu-btn');
      const box = button.getBoundingClientRect();
      button.addEventListener('pointerdown', e => {
        if (!e.isTrusted) return;
        window.pressAt=e.timeStamp;
        window.pressDelay = performance.now() - e.timeStamp;
        const open = new MutationObserver(() => {
          if (!button.parentElement.classList.contains('open')) return;
          open.disconnect();
          window.openMs = performance.now() - e.timeStamp;
          requestAnimationFrame(() => requestAnimationFrame(() => {
            if (document.querySelector('#menu-file.open .menu-dropdown')?.getClientRects().length) {
              window.press = performance.now() - e.timeStamp;
              window.fromTarget = performance.now() - start - delay;
            }
          }));
        });
        open.observe(button.parentElement, {attributes:true,attributeFilter:['class']});
      }, {capture:true, once:true});
      button.addEventListener('click', e => {
        if (!e.isTrusted) return;
        window.clickAt=e.timeStamp;
        window.inputDelay = performance.now() - e.timeStamp;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (!document.querySelector('#menu-file.open .menu-dropdown')?.getClientRects().length) return;
          window.first = performance.now() - e.timeStamp;
          window.scheduled = performance.now() - start - delay;
          if (!keepOpen) requestAnimationFrame(()=>button.click());
        }));
      }, {once:true});
      // Getting the button rect can force layout. Count this work against
      // the scheduled delay instead of giving a heavier page extra time.
      window.sendPoint(JSON.stringify({x:box.x+box.width/2, y:box.y+box.height/2, elapsed:performance.now()-start}));
      window.early = [];
      window.callbacks = [];
      requestAnimationFrame(function tick(t) {
        if (early.length < 61) { early.push(t); callbacks.push(performance.now()); }
        if (app._advancedLoaded && !window.full) window.full = Math.round(performance.now()-start);
        if (early.length < 61 || (!window.full && app.currentWorkspace !== 'motion')) requestAnimationFrame(tick);
      });
    },
  });
}

export async function bindFirstInput(b, delay, keepOpen = false) {
  const connection = { handshake: 0 };
  await b.call('Runtime.enable');
  await b.call('Runtime.addBinding',{name:'sendPoint'});
  b.ws.addEventListener('message', async e=>{
    const m=JSON.parse(e.data);
    if(m.method==='Network.webSocketHandshakeResponseReceived')connection.handshake=m.params.response.status;
    if (m.method!=='Runtime.bindingCalled' || m.params.name!=='sendPoint') return;
    const {elapsed,...point}=JSON.parse(m.params.payload);
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,delay-elapsed)));
    for(const type of ['mousePressed','mouseReleased']) {
      await b.call('Input.dispatchMouseEvent',{...point,type,button:'left',clickCount:1});
    }
  });
  await b.call('Page.addScriptToEvaluateOnNewDocument', {
    source: '(' + recordBoot + ')(' + delay + ',' + keepOpen + ')',
  });
  return connection;
}
