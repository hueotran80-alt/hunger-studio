import { bindFirstInput } from './helpers/track50-boot.mjs';
// Run after a production build, with no other test/build running.
// Each sample uses a fresh browser profile and the default two-object scene.
import { serve, browser, servePython } from './helpers/track50-runtime.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

function cpuLimit() {
  if (process.platform !== 'darwin') return null;
  try {
    const status = execFileSync('/usr/bin/pmset', ['-g', 'therm'], {encoding:'utf8'});
    return Number(status.match(/CPU_Speed_Limit\s*=\s*(\d+)/)?.[1]) || null;
  } catch { return null; }
}

// node tests/bench_track50.mjs LABEL [absolute-reference-dist] [--steady]
const steady = process.argv.includes('--steady');
const [label = 'current', reference] = process.argv.slice(2).filter(arg => arg !== '--steady');
assert.match(label, /^[a-zA-Z0-9_-]+$/);
const directory = 'bench_out/track5';
mkdirSync(directory, { recursive: true });
const slowdown = Number(process.env.TRACK50_CPU_RATE || 1);
assert.ok(Number.isFinite(slowdown) && slowdown>=1);
const ranges = process.env.TRACK50_RANGES !== '0';
const pairs = Number(process.env.TRACK50_PAIRS || (steady ? 3 : 5));
assert.ok(Number.isInteger(pairs) && pairs > 0);

async function measure(steady) {
  for (let i = 0; !window.boot && i < 200; i++) await new Promise(r => setTimeout(r, 100));
  if (!window.boot) throw new Error('Missing interactive marker');
  const [interactive, nav] = window.boot;
  await new Promise(r => setTimeout(r, steady ? 3500 : 1200));
  for (let i=0; i<200 && (early.length<61 || !window.first || (!window.full && app.currentWorkspace!=='motion')); i++) {
    await new Promise(resolve => setTimeout(resolve,50));
  }
  if (!window.first || early.length!==61) throw Error('Missing trusted click or early frames');
  for (let i=0;i<200 && (!window.firstDraw || (engine.renderer.backend?.device?.queue && !window.firstGpu));i++) {
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  const earlyFrames = early.slice(1).map((t,i)=>t-early[i]);
  const navigation=performance.getEntriesByType('navigation')[0];
  const resources=performance.getEntriesByType('resource');
  const js = performance.getEntriesByType('resource')
    .filter(r => /\.m?js(\?|$)/.test(r.name))
    .reduce((n, r) => n + r.decodedBodySize, 0);
  let mutations = 0, counterWrites = 0;
  const counter = document.getElementById('timeline-current-frame');
  const observer = new MutationObserver(records => {
    mutations += records.length;
    for (const record of records) if (record.target === counter) counterWrites++;
  });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  if (!engine._rendererReady || !window.press) throw Error('No renderer or trusted menu press');
  const video = window.mocapUI?.videoElement;
  const seekable = video?.seekable.length ? video.seekable.end(0) : 0;
  const frames = [];
  const initial = engine.renderer.info.render.calls;
  const queue = engine.renderer.backend?.device?.queue;
  const gpuWaits = [], completed = [], fences = [];
  let renders = 0;
  let prev = await new Promise(requestAnimationFrame);
  const begin = performance.now();
  const remove = engine.onAfterRender(() => {
    renders++;
    const t = performance.now();
    if(queue) fences.push(queue.onSubmittedWorkDone().then(() => {
      gpuWaits.push(performance.now()-t);
      completed.push(performance.now()-begin);
    }));
  });
  const samples = steady ? 300 : 60;
  for (let i = 1; i <= samples; i++) {
    engine.camera.position.applyAxisAngle(new THREE.Vector3(0, 1, 0), .01);
    engine.controls.update();
    timelineEngine.seek(1 + ((i - 1) % 60));
    // Hold each pose until the engine has submitted it. Count skipped
    // rAF slots in the duration; an idle rAF is not a rendered pose.
    let t;
    do { t = await new Promise(requestAnimationFrame); } while (renders<i);
    if (renders!==i || timelineEngine.currentFrame!==1+((i-1)%60)) throw Error('Unexpected render or pose');
    frames.push(t - prev);
    prev = t;
  }
  observer.disconnect();
  remove();
  // A final fence is not proof that earlier JS callbacks have all run.
  await Promise.all(fences);
  const drainMs = Math.round(performance.now()-begin);
  const gpuP95 = queue ? Math.round([...gpuWaits].sort((a,b)=>a-b)[samples*.95-1]) : null;
  const gaps = completed.map((t,i)=>t-(completed[i-1]||0));
  const gpuGapP95 = queue ? Math.round(gaps.sort((a,b)=>a-b)[samples*.95-1]) : null;
  const ordered = frames.map(t=>+t.toFixed(1));
  // The media element can clear seeking before dispatching seeked. Record
  // that intermediate state as well as the actual settled target.
  const timeAtRelease = video?.currentTime;
  const pendingAtRelease = window.mocapUI?._pendingTimelineTime;
  const busy = () => video?.seeking || window.mocapUI?._pendingTimelineTime != null;
  const released = performance.now();
  while (busy() && performance.now()-released < 2000) await new Promise(r=>setTimeout(r,10));
  const settleMs=Math.round(performance.now()-released);
  frames.sort((a, b) => a - b);
  return {
    // rAF timestamps denote the frame boundary and may predate the marker
    // in a busy frame. This signed offset is not a time-to-paint duration.
    ordered, renders, initial, drainMs, gpuP95, gpuGapP95, completed, seekable, timeAtRelease, pendingAtRelease, settleMs, videoTime: video?.currentTime, seeking: !!busy(),
    phases:{...bootPhases,htmlFirst:Math.round(navigation.responseStart),htmlEnd:Math.round(navigation.responseEnd),
      dom:Math.round(navigation.domInteractive),largestScripts:resources.filter(r=>r.name.includes('.js')&&r.startTime<firstDraw)
        .sort((a,b)=>b.duration-a.duration).slice(0,4).map(r=>[new URL(r.name).pathname.split('/').at(-1),Math.round(r.startTime),Math.round(r.duration)])},
    firstDraw:window.firstDraw,firstGpu:window.firstGpu,
    prefiltered: !!engine.environmentStudio?._activeBaseEnvMap?.isPMREMTexture && !engine.environmentStudio?.pmremGenerator,
    delay,pressAt:Math.round(pressAt),pointerMs:window.pointerMs??null,
    longFrames:longFrames.filter(([t,d])=>t+d>nav && t<early.at(-1)),
    press:Math.round(press), openMs:Math.round(openMs), pressDelay:Math.round(pressDelay), fromTarget:Math.round(fromTarget),
    firstRafOffset: Math.round(early[0]-nav),
    earlyP95: +[...earlyFrames].sort((a,b)=>a-b)[56].toFixed(1),
    earlyFrames: earlyFrames.map(t=>+t.toFixed(1)),
    longTasks: tasks.filter(([t,d])=>t+d>nav && t<early.at(-1)).map(a=>a[1]),
    eventMs: window.eventMs ?? null, inputDelay: Math.round(inputDelay), click: Math.round(first), scheduled: Math.round(scheduled),
    advanced: window.full || null,
    interactive, nav: Math.round(nav), js, mutations, counterWrites,
    p95: +frames[samples * 0.95 - 1].toFixed(1), median: +frames[samples / 2 - 1].toFixed(1),
    objects: sceneManager.objects.size,
  };
}

// Optional second argument is a separately built reference dist directory.
// Reverse order on alternate iterations to balance machine load and cache effects.
const rows = [];
const real=process.env.TRACK50_BACKEND==='python';
const start=real?servePython:serve;
const builds = { current: await start(process.env.CANDIDATE_DIST || process.cwd() + '/dist',ranges) };
try {
  if (reference) builds.reference = await start(reference,ranges);
  for (let i = 0; i < pairs; i++) {
    for (const workspace of ['layout', 'motion']) {
      const order = Object.entries(builds);
      if (i % 2) order.reverse();
      for (const [version, server] of order) {
        const delay=process.env.TRACK50_VARY_INPUT==='1'?[80,200,350,600,200,200][i%6]:200;
        const limit = cpuLimit();
        const b = await browser(real);
        try {
          if(slowdown>1)await b.call('Emulation.setCPUThrottlingRate',{rate:slowdown});
          const connection=await bindFirstInput(b,delay);
          await b.navigate(server.baseUrl + '/index.html?lang=vi&workspace=' + workspace, 1200);
          const row = await b.evalAsync('(' + measure + ')(' + steady + ')', 55000);
          const point=await b.evalAsync(`(()=>{const r=engine.domElement.getBoundingClientRect();window.oldpos=engine.camera.position.clone();return {x:r.x+r.width*.3,y:r.y+r.height*.62}})()`);
          const left=await b.evalAsync('engine.controls.mouseButtons.MIDDLE!==THREE.MOUSE.ROTATE');
          const mouse=(type,x,buttons)=>b.call('Input.dispatchMouseEvent',{type,x,y:point.y,button:left?'left':'middle',buttons:left&&buttons?1:buttons,clickCount:1});
          await mouse('mousePressed',point.x,4);
          const mouseStart=await b.evalAsync("performance.now()");
          for(let k=1;k<=20;k++){
            await mouse('mouseMoved',point.x+k*6,4);
            await b.evalAsync("new Promise(r=>requestAnimationFrame(()=>r(true)))");
          }
          row.mouse=await b.evalAsync(`({distance:oldpos.distanceTo(engine.camera.position),fast:engine.viewportGovernor.isNavigating,dpr:engine.renderer.getPixelRatio(),duration:performance.now()-${mouseStart}})`);
          await b.evalAsync(`(()=>{
            const t=performance.now();
            const off=engine.onAfterRender(()=>{
              if(engine.viewportGovernor.isNavigating || engine.renderer.getPixelRatio()!==engine._getViewportPixelRatio())return;
              off();
              Promise.resolve(engine.renderer.backend?.device?.queue?.onSubmittedWorkDone()).then(()=>window.restored=performance.now()-t);
            });
            return true;
          })()`);
          await mouse('mouseReleased',point.x+120,0);
          row.restore=await b.evalAsync(`(async()=>{const t=performance.now();while(!window.restored&&performance.now()-t<8000)await new Promise(requestAnimationFrame);return window.restored||null})()`,10000);
          assert.ok(row.mouse.fast&&row.mouse.distance>.1&&row.restore>0,JSON.stringify([row.mouse,row.restore]));
          row.handshake=connection.handshake;
          if(real)assert.equal(row.handshake,101);
          assert.equal(row.objects, 2);
          assert.equal(row.renders, steady ? 300 : 60);
          assert.ok(row.firstDraw>0);
          if(row.gpuP95!=null){
            assert.equal(row.completed.length,row.renders);
            assert.ok(row.firstGpu>=row.firstDraw);
          }
          assert.deepEqual(b.pageErrors, []);
          if(workspace==='layout') assert.ok(row.advanced);
          assert.equal(await b.evalAsync('app.currentWorkspace'), workspace);
          assert.ok(row.js && row.interactive > 0 && row.p95 > 0 && row.click > 0);
          assert.ok(row.counterWrites > 0, 'timeline frame counter must update');
          if(version==='current') assert.ok(row.counterWrites <= (steady ? 300 : 60), 'duplicate timeline writes');
          await b.call('HeapProfiler.collectGarbage');
          row.heapMB = Math.round((await b.call('Runtime.getHeapUsage')).usedSize / 1048576);
          row.workspace = workspace;
          row.version = version;
          row.slowdown = slowdown;
          row.cpuLimit = limit;
          row.pair = i;
          row.cpuEnd = cpuLimit();
          if(workspace==='motion' && ranges) {
            assert.ok(row.seekable >= 2);
            if(version==='current') assert.ok(!row.seeking && Math.abs(row.videoTime-2)<0.0001, JSON.stringify(row));
          }
          rows.push(row);
          writeFileSync(directory + '/' + label + '.json', JSON.stringify(rows,null,2));
          console.log(JSON.stringify({...row,longFrames:undefined,earlyFrames:undefined,ordered:undefined,completed:undefined}));
        } finally {
          await b.close();
          // Optional cool-down on fanless machines, outside measured time.
          const pause = Number(process.env.TRACK50_PAUSE_MS);
          if (pause > 0) await new Promise(resolve => setTimeout(resolve,pause));
        }
      }
    }
  }
  writeFileSync(directory + '/' + label + '.json', JSON.stringify(rows, null, 2));
} finally {
  await Promise.all(Object.values(builds).map(server => server.close()));
}
