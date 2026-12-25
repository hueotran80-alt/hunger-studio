import {execFileSync} from 'node:child_process';
import {wait} from './track50-runtime.mjs';

// Cool down outside the measured navigation. Never retry or discard a slow row.
export function cpuSpeed(){
  if(process.platform!=='darwin')return null;
  try{
    const therm=execFileSync('/usr/bin/pmset',['-g','therm'],{encoding:'utf8'});
    return Number(therm.match(/CPU_Speed_Limit\s*=\s*(\d+)/)?.[1]) || null;
  }catch{return null;}
}
export async function coolDown(){
  await wait(process.platform==='darwin'?4000:750);
  for(let i=0;(cpuSpeed()??100)<100;i++){
    if(i>=30)throw Error('Thermal limit persisted. Stop rather than force a run.');
    await wait(4000);
  }
}

// Real GPU runs are opt-in. On macOS fail closed if the host cannot be checked.
export async function restForGpu() {
  await wait(8000);
  if(process.platform!=='darwin')return;
  for(let i=0;i<24;i++){
    const pressure=Number(execFileSync('/usr/sbin/sysctl',['-n','kern.memorystatus_vm_pressure_level']));
    if(pressure!==1)throw Error('Memory pressure. Stop GPU checks.');
    const therm=execFileSync('/usr/bin/pmset',['-g','therm'],{encoding:'utf8'});
    if(cpuSpeed()===100 && !/Thermal_Level\s*=\s*[1-9]/i.test(therm))return;
    await wait(5000);
  }
  throw Error('Host still throttled. Stop GPU checks.');
}
