import { startStaticTestServer, launchCdpBrowser } from './chrome-cdp-harness.mjs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { once } from 'node:events';
import { statSync, createReadStream, existsSync } from 'node:fs';
import path from 'node:path';

export const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function serve(rootDir, ranges=true) {
  return startStaticTestServer({rootDir, onRequest(req,res){
    if(req.url.startsWith('/api/')){
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end('{}');
      return true;
    }
    // Same seek path as server.py. The generic static fixture deliberately returns 200.
    if(!ranges || req.url.split('?')[0]!=='/models/shuffle_dance.mp4') return false;
    const file=path.join(rootDir,'models/shuffle_dance.mp4');
    const size=statSync(file).size;
    const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
    const start=Number(range?.[1]||0),end=Math.min(size-1, Number(range?.[2]||size-1));
    if(start>end){res.writeHead(416,{'Content-Range':'bytes */'+size});res.end();return true;}
    res.writeHead(range?206:200,{'Content-Type':'video/mp4','Accept-Ranges':'bytes','Content-Length':end-start+1,
      ...(range?{'Content-Range':'bytes '+start+'-'+end+'/'+size}:{})});
    createReadStream(file,{start,end}).pipe(res);
    return true;
  }});
}

export async function browser(localWs=false){
  // Retry only a CDP handshake before navigation. Never retry a measured run.
  for(let attempt=0;;attempt++){
    const b=await launchCdpBrowser();
    try{
      await b.call('Network.enable');
    }catch(err){
      await b.close();
      if(attempt || !err.message.includes('Network.enable timed out'))throw err;
      console.warn('CDP Network.enable timed out before navigation, restarting Chrome');
      continue;
    }
    await b.call('Network.setBlockedURLs',{urls:['https://*',...(localWs?[]:['ws://*']),'wss://*']});
    await b.call('Emulation.setDeviceMetricsOverride',{width:1280,height:720,deviceScaleFactor:1,mobile:false});
    return b;
  }
}

async function port() {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const {port} = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

// Run the actual HTTP & WebSocket services without inheriting provider keys.
export async function servePython(rootDir) {
  const http = await port();
  let ws = await port();
  while (ws === http) ws = await port();
  const baseUrl = 'http://127.0.0.1:' + http;
  const python = existsSync('.venv/bin/python') ? '.venv/bin/python' : 'python3';
  const child = spawn(python, [
    'server.py', '--dir', path.resolve(rootDir), '--host', '127.0.0.1',
    '--port', String(http), '--ws-port', String(ws),
  ], {
    stdio: 'ignore',
    env: {PATH: process.env.PATH, LANG: 'en_US.UTF-8',
      HOME: path.resolve('bench_out/track5'), PYTHONDONTWRITEBYTECODE: '1'},
  });
  await once(child, 'spawn');
  async function close() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  for (let i=0; i<100; i++) {
    if (child.exitCode !== null) throw Error('server exited ' + child.exitCode);
    try {
      const res = await fetch(baseUrl+'/api/status', {signal: AbortSignal.timeout(1000)});
      if ((await res.json()).wsPort === ws) return {baseUrl,close};
    } catch { /* not ready yet */ }
    await wait(100);
  }
  await close();
  throw Error('server timeout');
}
