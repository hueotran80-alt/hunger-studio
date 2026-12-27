// Independent of the product's chart detection and packing. Convex clip each
// triangle against the other one, ignoring a shared vertex/edge (zero area).
import assert from 'node:assert/strict';

const side=([ax,ay],[bx,by],[x,y])=>(bx-ax)*(y-ay)-(by-ay)*(x-ax);
const area=poly=>{
  let sum=0;
  for(let i=2;i<poly.length;i++)sum+=side(poly[0],poly[i-1],poly[i]);
  return Math.abs(sum)*.5;
};
function intersection(a,b){
  const sign=Math.sign(side(...b));
  let poly=a;
  for(let i=0;i<3 && poly.length;i++){
    const test=p=>sign*side(b[i],b[(i+1)%3],p);
    const next=[];
    let prev=poly.at(-1),left=test(prev);
    for(const p of poly){
      const right=test(p);
      if((left<0)!==(right<0)){
        const t=left/(left-right);
        next.push([prev[0]+t*(p[0]-prev[0]),prev[1]+t*(p[1]-prev[1])]);
      }
      if(right>=0)next.push(p);
      prev=p;left=right;
    }
    poly=next;
  }
  return area(poly);
}

export function auditUV({uv,indices}){
  const ids=indices??Array.from({length:uv.length/2},(_,i)=>i);
  assert.ok(uv.length && uv.length%2===0 && uv.every(Number.isFinite),'missing or invalid UVs');
  assert.ok(ids.length && ids.length%3===0 && ids.every(i=>Number.isInteger(i)&&i>=0&&2*i<uv.length),'invalid UV index');
  const triangles=[],pairs=[];
  for(let i=0;i<ids.length;i+=3){
    const tri=ids.slice(i,i+3).map(v=>[uv[2*v],uv[2*v+1]]);
    for(const [j,other] of triangles.entries()){
      const overlap=intersection(tri,other);
      if(overlap>1e-7)pairs.push([j,i/3,overlap]);
    }
    triangles.push(tri);
  }
  const areas=triangles.map(area);
  return {triangles:triangles.length,pairs,smallest:Math.min(...areas),area:areas.reduce((a,b)=>a+b,0),
    min:Math.min(...uv),max:Math.max(...uv)};
}
export function requirePacked(snapshot,expected=12){
  const report=auditUV(snapshot);
  assert.equal(report.triangles,expected,'lost or extra triangles');
  assert.equal(report.pairs.length,0,'positive-area UV intersections: '+JSON.stringify(report.pairs.slice(0,4)));
  assert.ok(report.smallest>1e-8,'collapsed UV triangles');
  assert.ok(report.min>=-1e-6 && report.max<=1+1e-6 && report.area<=1.00001,'outside atlas');
  return report;
}
