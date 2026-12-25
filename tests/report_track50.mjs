// Pairs (same workspace, same iteration) are the unit of analysis, never frames.
import {readFileSync} from 'node:fs';
import {assertViewportImageValid} from './track4/visual_assertions.mjs';
import assert from 'node:assert/strict';
const raw=readFileSync(process.argv[2],'utf8').trim();
const rows=raw.startsWith('[') ? JSON.parse(raw) : raw.split('\n').map(s=>JSON.parse(s));
const sort=a=>a.sort((x,y)=>x-y);
function median(a){
  const b=sort(a.slice()),k=b.length>>1;
  return (b[k]+b[(b.length-1)>>1])/2;
}
const round=x=>Number(x.toFixed(2));
let seed=50413;
function bootstrap(d,pairs){
  const strata=new Map();
  pairs.forEach(([a],i)=>{
    const key=a.delay??0;
    if(!strata.has(key))strata.set(key,[]);
    strata.get(key).push(d[i]);
  });
  const draw=group=>{seed=(Math.imul(1664525,seed)+1013904223)>>>0;return group[Math.floor(seed*group.length/4294967296)];};
  const groups=[...strata.values()];
  const medians=sort(Array.from({length:10000},()=>median(groups.flatMap(g=>g.map(()=>draw(g))))));
  return [medians[249],medians[9749]].map(round);
}
function stats(a){
  const b=sort(a.slice());
  return [median(b),b[Math.ceil(.90*b.length)-1],b.at(-1)].map(round);
}
function compare(pairs,k){
    const [a,b]=[0,1].map(i=>pairs.map(p=>p[i][k])),d=b.map((n,i)=>round(n-a[i]));
    console.log(k,stats(a).join('/'),'->',stats(b).join('/'),round(median(d)),bootstrap(d,pairs),[d.filter(x=>x<0).length,d.filter(x=>x===0).length,d.filter(x=>x>0).length].join('/'));
}
if(rows.length && rows.every(r=>Array.isArray(r.series))){
  const p95=a=>sort(a.slice())[Math.ceil(a.length*.95)-1];
  const pairs=[...new Set(rows.map(r=>r.i))].map(id=>{
    const group=rows.filter(r=>r.i===id);
    assert.deepEqual(group.map(r=>r.version).sort(),['current','reference']);
    return ['reference','current'].map(v=>{
      const {series}=group.find(r=>r.version===v);
      assert.equal(series.length,2);
      const stats={};
      for(const key of ['intervals','submit','completion']){
        const samples=series.flatMap(s=>s[key]);
        assert.equal(samples.length,120);
        stats[key+'P95']=p95(samples);
      }
      stats.drain=series[0].drain+series[1].drain;
      stats.recovery=Math.max(...series.map(s=>s.recovery));
      stats.shadows=series[0].shadows+series[1].shadows;
      return stats;
    });
  });
  console.log('Orbit', pairs.length,'pairs x 120 frames. median/p90/max reference -> current | paired median [95% bootstrap] | wins ties losses');
  for(const key of Object.keys(pairs[0][0]))compare(pairs,key);
  process.exit(0);
}
assert.ok(rows.length && rows.every(r=>['layout','motion'].includes(r.workspace)), 'No results or unknown workspace');
if(rows[0].frames){
  for(const r of rows){
    assert.equal(r.cpuComposite,false,'Missing viewport risk');
    assert.ok(r.viewport && Number.isInteger(r.pairs),'Startup data requires a visible viewport and a declared sample count');
    assertViewportImageValid(r.viewport,r.workspace);
  }
  assert.equal(new Set(rows.map(r=>[r.nativeGpu,r.vendor,r.adapterType,r.browser].join('|'))).size,1,'Mixed GPU or browser');
  if(rows[0].nativeGpu){
    assert.ok(rows.every(r=>r.fallback===false && r.build && r.vendor && r.adapterType && Number.isFinite(r.pointer)));
    for(const version of ['reference','current'])
      assert.equal(new Set(rows.filter(r=>r.version===version).map(r=>r.build)).size,1,'Mixed builds');
  }
  assert.equal(new Set(rows.map(r=>r.warm)).size,1,'Mixed browser states');
  assert.equal(new Set(rows.map(r=>r.backend)).size,1,'Mixed backends');
  const ids=new Set(rows.map(r=>r.pair));
  const count=rows[0].layoutOnly?2:4;
  assert.equal(ids.size,rows[0].pairs,'Truncated benchmark');
  assert.ok(rows.every(r=>r.pairs===rows[0].pairs && r.layoutOnly===rows[0].layoutOnly &&
    (!r.layoutOnly||r.workspace==='layout')),'Mixed sample plans');
  assert.equal(rows.length,count*ids.size,'Incomplete startup samples');
  for(let i=0;i<ids.size;i++){
    const group=rows.filter(r=>r.pair===i);
    assert.equal(group.length,count);
    assert.equal(new Set(group.map(r=>r.workspace+r.version)).size,count);
  }
}
for(const workspace of ['layout','motion']){
  const subset=rows.filter(x=>x.workspace===workspace);
  if(!subset.length)continue;
  const pairs=[...new Set(subset.map(x=>x.pair))].map(id=>{
    const group=subset.filter(x=>x.pair===id);
    assert.equal(group.length,2);
    assert.equal(group[0].delay,group[1].delay);
    assert.equal(group[0].slowdown,group[1].slowdown);
    assert.deepEqual(group.map(r=>r.version).sort(),['current','reference']);
    return ['reference','current'].map(version=>group.find(x=>x.version===version));
  });
  if(subset[0].frames){
    assert.ok(subset.every(r=>r.frames.length===60 && r.backend===subset[0].backend &&
      r.p95===[...r.frames].sort((a,b)=>a-b)[56]));
    for(const r of subset){
      r.earlyWall=r.frames.reduce((a,b)=>a+b,0);
      if(r.intervals){
        assert.equal(r.intervals.length,60);
        assert.equal(r.callback95,[...r.intervals].sort((a,b)=>a-b)[56]);
        r.worst=Math.max(...r.intervals);
        if(r.longFrames){
          r.longestLoaf=Math.max(0,...r.longFrames.map(f=>f[1]));
          r.attributedScript=r.longFrames.flatMap(f=>f[2]).reduce((n,s)=>n+s[2],0);
        }
        r.afterInput=r.open-r.input;
        r.submitToDone=r.gpu-r.draw;
        r.engineToLighting=r.phases.lightingStart-r.phases.engine;
        r.compile=r.phases.compileEnd-r.phases.compileStart;
        r.actualDelay=r.pressedAt-r.nav;
        r.beforeSubmit=+(r.pressedAt+r.pointer<r.draw);
        r.frameWait=r.pointer-r.open;
      }
    }
    console.log(workspace,pairs.length,'startup pairs. median/p90/max reference -> current | paired median [95% bootstrap] | wins ties losses');
    for(const k of ['js','nav','actualDelay','adapter','engineToLighting','compile','input','afterInput','open','press','click','target','pointer','frameWait','p95','callback95','worst','longestLoaf','attributedScript','firstFrame','earlyWall','draw','gpu','submitToDone']){
      if(subset.every(r=>Number.isFinite(r[k])))compare(pairs,k);
      else if(k==='pointer'){
        const matched=pairs.filter(group=>group.every(r=>Number.isFinite(r.pointer)));
        console.log('pointer coverage',matched.length,'/',pairs.length,'pairs, no imputation');
        if(matched.length)compare(matched,k);
      }else console.log(k,'not available in all rows');
    }
    for(const delay of new Set(subset.map(r=>r.delay))){
      const group=pairs.filter(([a])=>a.delay===delay);
      const ab=group.filter(([a,b])=>subset.indexOf(a)<subset.indexOf(b)).length;
      if(group.every(pair=>pair.every(r=>Number.isFinite(r.pointer)))){
        console.log('Event Timing at',delay,'ms');
        compare(group,'pointer');
        compare(group,'actualDelay');
      }
      const deltas=['p95','pointer','open','gpu'].map(key=>{
        const changes=group.map(([a,b])=>b[key]-a[key]);
        return key+'='+(changes.every(Number.isFinite)?round(median(changes)):'n/a');
      });
      console.log('delay',delay,'AB/BA',ab,group.length-ab,'paired medians',...deltas);
    }
    for (const version of ['reference','current']){
      const list=subset.filter(r=>r.version===version && Number.isFinite(r.pointer) && r.intervals);
      if(list.length)console.log(version,'pointer end before first submission',list.filter(r=>r.beforeSubmit).length,'/',list.length);
    }
    continue;
  }
  for(const r of subset){
    assert.ok(r.ordered.length===60 || r.ordered.length===300);
    r.wall=r.ordered.reduce((a,b)=>a+b,0);
    r.slow=r.ordered.filter(n=>n>34).length;
    r.earlyWall=r.earlyFrames.reduce((a,b)=>a+b,0);
    r.off=+(Math.abs(r.videoTime-2)>.00001 || r.seeking);
  }
  console.log(workspace,pairs.length,'pairs. median/p90/max reference -> current | paired median [95% bootstrap] | wins ties losses');
  for(const k of ['pressDelay','openMs','pointerMs','eventMs','press','fromTarget','click','scheduled','interactive','nav','firstDraw','firstGpu','earlyP95','earlyWall','p95','wall','drainMs','gpuP95','gpuGapP95','restore','slow','renders','cpuLimit','cpuEnd','heapMB']){
    if(!subset.every(r=>Number.isFinite(r[k])))continue;
    compare(pairs,k);
  }
  if(workspace==='motion')console.log('off target',...[0,1].map(i=>pairs.filter(p=>p[i].off).length));
}
