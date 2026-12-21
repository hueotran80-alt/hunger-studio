// Sort one side by its widest axis. A global maximum triangle span gives
// a conservative lower bound for lookup, including unequal triangle sizes.
function range(tris, i, axis) {
  const k = i * 9 + axis;
  return [Math.min(tris[k], tris[k+3], tris[k+6]), Math.max(tris[k], tris[k+3], tris[k+6])];
}

export function* trianglePairs(a, na, b, nb, margin, budget, check) {
  if (!na || !nb) return false;
  if (budget.trianglePairChecks >= budget.maxTrianglePairs) return null;
  let axis = 0, span = -1;
  const sorted = na * nb > 4096;
  let rows, maxWidth = 0;
  if (sorted) {
    // Index construction itself must be bounded for hostile or extremely dense inputs.
    if (nb > 32768 || na > 32768) return null;
    for (let d = 0; d < 3; d++) {
      let lo = Infinity, hi = -Infinity;
      for (let j = d; j < nb * 9; j += 3) {
        lo = Math.min(lo,b[j]);
        hi = Math.max(hi,b[j]);
      }
      if (hi-lo > span) { span = hi-lo; axis = d; }
    }
    rows = Array.from({length:nb}, (_,j) => {
      const [lo,hi] = range(b,j,axis);
      maxWidth = Math.max(maxWidth,hi-lo);
      return {lo,hi,j};
    }).sort((x,y)=>x.lo-y.lo);
  }
  for (let i = 0; i < na; i++) {
    if ((i & 255) === 255) yield;
    let first = 0, last = nb;
    const [lo,hi] = range(a,i,axis);
    if (sorted) {
      while (first < last) {
        const mid = (first+last) >>> 1;
        if (rows[mid].lo < lo-margin-maxWidth) first = mid+1;
        else last = mid;
      }
    }
    for (let k=first; k<nb; k++) {
      if (sorted && rows[k].lo > hi+margin) break;
      if (budget.trianglePairChecks >= budget.maxTrianglePairs) return null;
      if ((++budget.trianglePairChecks & 1023) === 0) yield;
      if (sorted && rows[k].hi < lo-margin) continue;
      const j = sorted ? rows[k].j : k;
      let overlaps = true;
      for (let d=0; d<3; d++) {
        const x=i*9+d, y=j*9+d;
        if (Math.max(a[x],a[x+3],a[x+6])+margin < Math.min(b[y],b[y+3],b[y+6]) ||
            Math.max(b[y],b[y+3],b[y+6])+margin < Math.min(a[x],a[x+3],a[x+6])) {
          overlaps = false;
          break;
        }
      }
      if (overlaps && check(i*9,j*9)) return true;
    }
  }
  return false;
}
