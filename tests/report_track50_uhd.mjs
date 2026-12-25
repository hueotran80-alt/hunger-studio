// Measure the native 16:9 fixture at fixed pixel coordinates. These are
// diagnostics, not an image quality score or a substitute for viewing the PNG.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {decodePngRgbaNode} from './track4/visual_assertions.mjs';

const files=process.argv.slice(2);
assert.ok(files.length,'provide original PNG files');
for(const file of files){
  const bytes=readFileSync(file);
  const {rgba,width,height}=decodePngRgbaNode(bytes);
  assert.deepEqual([width,height],[3840,2160]);
  console.log(file,createHash('sha256').update(bytes).digest('hex'));
  const round=x=>Number(x.toFixed(4));
  function luma(x,y){
    const i=(y*width+x)*4;
    return .2126*rgba[i]+.7152*rgba[i+1]+.0722*rgba[i+2];
  }
  function patch(x0,y0,w,h){
    let sum=0,sq=0,high=0,outliers=0;
    for(let y=y0;y<y0+h;y++)for(let x=x0;x<x0+w;x++){
      const v=luma(x,y);
      const residual=v-(luma(x-1,y)+luma(x+1,y)+luma(x,y-1)+luma(x,y+1))/4;
      sum+=v;sq+=v*v;high+=residual**2;
      if(residual>64) outliers++;
    }
    const n=w*h;
    return {mean:round(sum/n),contrast:round(Math.sqrt(sq/n-(sum/n)**2)),
      highFrequencyRms:round(Math.sqrt(high/n)),brightSpikes:outliers};
  }
  // Fit a straight line through subpixel crossings of the left wall.
  // Re-estimate the halfway level on each scanline to accommodate lighting.
  function edge(){
    const positions=[];
    for(let y=360;y<780;y++){
      const dark=luma(438,y),light=luma(518,y);
      assert.ok(light-dark>30,'wall fixture moved');
      const threshold=(dark+light)/2;
      for(let x=439;x<=518;x++){
        const a=luma(x-1,y),b=luma(x,y);
        if(b>=threshold){ positions.push(x-1+(threshold-a)/(b-a));break }
      }
    }
    const n=positions.length,center=(n-1)/2;
    assert.equal(n,420);
    const mean=positions.reduce((a,b)=>a+b)/n;
    const slope=positions.reduce((s,x,i)=>s+(x-mean)*(i-center),0)/(n*(n*n-1)/12);
    const rmse=Math.sqrt(positions.reduce((s,x,i)=>s+(x-mean-slope*(i-center))**2,0)/n);
    return {rmsePx:round(rmse),reversalsOverQuarterPixel:positions.filter((v,i)=>i&&v<positions[i-1]-.25).length};
  }
  console.log('wall',edge());
  console.log('glass center',patch(2550,870,135,250));
  console.log('glass rim and highlight',patch(2180,565,640,420));
  console.log('metal',patch(950,650,640,420));
  console.log('rods',patch(2150,500,610,70));
}
