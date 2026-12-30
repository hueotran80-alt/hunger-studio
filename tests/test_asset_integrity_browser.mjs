import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {withStudio} from './helpers/asset-integrity-cdp.mjs';
import {checkPaint,checkNew} from './helpers/viewport-asset-workflow.mjs';
import {checkUV} from './helpers/uv-asset-workflow.mjs';
import {checkGlb} from './helpers/glb-asset-roundtrip.mjs';
import {checkTransmission} from './helpers/transmission-overlap.mjs';
import {checkSharedTracing} from './helpers/shared-tracing.mjs';

const {values,positionals} = parseArgs({
  allowPositionals: true,
  options: {case: {type: 'string'}, fixtures: {type: 'string'}},
});
const {case: which, fixtures} = values;
const cases={glb:checkGlb,uv:checkUV,paint:checkPaint,new:checkNew,transmission:checkTransmission,tracing:checkSharedTracing};
if(positionals.length > 1 || !['dev','dist'].includes(positionals[0] ?? 'dist')) throw Error('Expected dev or dist');
if(which !== undefined && !Object.hasOwn(cases,which))throw Error('Unknown case '+which);
if(fixtures !== undefined && (!fixtures || !statSync(fixtures).isDirectory()))throw Error('Expected a fixture directory');
const work=mkdtempSync(join(tmpdir(),'studio-asset-test-'));
try{
  await withStudio(async ctx=>{
    for(const [name,check] of Object.entries(cases))if(!which || which===name)await check(ctx,work);
  },positionals[0],fixtures);
}finally{
  rmSync(work,{recursive:true,force:true});
}
