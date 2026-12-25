/**
 * Shared headless Chrome + DevTools Protocol harness for Track 3.x runtime browser/WebGPU tests.
 * Ensures zero leaked Node timers, clean socket-close rejection, guaranteed Chrome teardown,
 * and automatic temp profile removal.
 * File: tests/helpers/chrome-cdp-harness.mjs
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';

const ROOT = process.cwd();

export const STATIC_MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.wgsl': 'text/plain; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.vrm': 'model/gltf-binary',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.task': 'application/octet-stream',
});

export function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'google-chrome',
    'chromium',
    'chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c.startsWith('/')) {
      if (fs.existsSync(c)) return c;
    } else {
      try {
        return execFileSync('which', [c], { encoding: 'utf8' }).trim().split('\n')[0];
      } catch (_) {}
    }
  }
  return null;
}

export async function startStaticTestServer({ rootDir = ROOT, coopCoep = true, onRequest = null } = {}) {
  const server = http.createServer((req, res) => {
    if (typeof onRequest === 'function' && onRequest(req, res) === true) {
      return;
    }
    const rawUrl = decodeURIComponent((req.url || '/').split('?')[0]);
    const relPath = rawUrl === '/' ? 'index.html' : rawUrl.replace(/^\/+/, '');
    const fullPath = path.resolve(rootDir, relPath);
    if (!fullPath.startsWith(rootDir + path.sep) && fullPath !== rootDir) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const headers = {
      'Content-Type': STATIC_MIME_TYPES[path.extname(fullPath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    };
    if (coopCoep) {
      headers['Cross-Origin-Opener-Policy'] = 'same-origin';
      headers['Cross-Origin-Embedder-Policy'] = 'require-corp';
    }
    res.writeHead(200, headers);
    fs.createReadStream(fullPath).pipe(res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  return {
    server,
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function softwareBrowserOptions() {
  if (process.platform === 'linux') {
    return {
      webgpu: false,
      extraArgs: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader', '--ignore-gpu-blocklist'],
    };
  }
  return {
    extraArgs: ['--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'],
  };
}

export async function launchCdpBrowser({
  chromeBin = findChromeBinary(),
  prefix = 'wbs-cdp-',
  webgpu = true,
  nativeGpu = false,
  extraArgs = [],
  startupTimeoutMs = 20000,
} = {}) {
  if (!chromeBin) throw new Error('Chrome/Chromium binary not found');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const args = [
    ...(nativeGpu ? ['--no-first-run','--no-default-browser-check','--window-size=1280,820'] : [
      '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu-sandbox',
    ]),
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    ...(webgpu && !nativeGpu ? ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features'] : []),
    ...extraArgs,
    'about:blank',
  ];
  const child = spawn(chromeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  // Crashpad and updater processes can inherit these pipes on macOS.
  // Release our ends when Chrome exits, independently of those descendants.
  child.once('exit', () => {
    child.stdout.destroy();
    child.stderr.destroy();
  });
  let closed = false;
  let ws = null;
  let wsUrl = '';
  try {
    wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`Chrome CDP startup timed out after ${startupTimeoutMs}ms`)), startupTimeoutMs);
      const onData = (chunk) => {
        buf += chunk.toString();
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          child.stderr.off('data', onData);
          child.stderr.resume();
          resolve(m[1]);
        }
      };
      child.stderr.on('data', onData);
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited prematurely (${code}): ${buf.slice(-400)}`));
      });
    });

    const httpBase = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/.*/, '');
    let pageWs = null;
    for (let i = 0; i < 40; i++) {
      const resp = await fetch(`${httpBase}/json/list`);
      const targets = await resp.json();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) {
        pageWs = page.webSocketDebuggerUrl;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!pageWs) throw new Error('No page CDP target available');

    ws = new WebSocket(pageWs);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WebSocket connect timeout')), 10000);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(t); reject(e.error || new Error('WebSocket error')); }, { once: true });
    });

    let msgId = 0;
    const pending = new Map();
    const consoleErrors = [];
    const pageErrors = [];

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.method === 'Runtime.exceptionThrown') {
        const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'Page exception';
        pageErrors.push(desc);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        consoleErrors.push((msg.params.args || []).map((a) => a.value || a.description || '').join(' '));
      }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      }
    });

    const rejectAll = (reason) => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      pending.clear();
    };
    ws.addEventListener('close', () => rejectAll('CDP WebSocket closed'));
    ws.addEventListener('error', () => rejectAll('CDP WebSocket error'));

    const call = (method, params = {}, timeoutMs = 30000) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP socket is not open'));
      return new Promise((resolve, reject) => {
        const id = ++msgId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    };

    const evalAsync = async (expression, timeoutMs = 120000) => {
      const r = await call('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        timeout: timeoutMs,
      }, timeoutMs + 5000);
      if (r?.exceptionDetails) {
        const msg = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'Evaluation failed';
        throw new Error(msg);
      }
      return r?.result?.value;
    };

    return {
      child,
      ws,
      consoleErrors,
      pageErrors,
      call,
      evalAsync,
      async navigate(url, waitMs = 1000) {
        await call('Page.enable');
        await call('Runtime.enable');
        await call('Page.navigate', { url });
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      },
      async close() {
        if (closed) return;
        closed = true;
        rejectAll('Browser closing');
        try { if (ws && ws.readyState === WebSocket.OPEN) ws.close(); } catch (_) {}
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch (_) {}
          let killTimer = null;
          await Promise.race([
            new Promise((resolve) => child.once('exit', resolve)),
            new Promise((resolve) => { killTimer = setTimeout(resolve, 2000); }),
          ]);
          if (killTimer !== null) clearTimeout(killTimer);
        }
        try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
      },
    };
  } catch (err) {
    if (child.exitCode === null) try { child.kill('SIGKILL'); } catch (_) {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
    throw err;
  }
}

export function handlePrerequisiteMissing(reason, { offlineCode = 0 } = {}) {
  const strict = (
    process.env.REQUIRE_HARDWARE_GPU === '1' ||
    (process.env.REQUIRE_NO_SKIPS === '1' && !process.argv.includes('--offline'))
  );
  if (strict) {
    console.error(`BLOCKED: ${reason}`);
    process.exit(2);
  }
  console.log(`SKIP: ${reason}`);
  process.exit(offlineCode);
}

export async function probeWebGpuAdapterInPage(browser, timeoutMs = 15000) {
  return browser.evalAsync(`(async () => {
    const { WebGPUPathTracer } = await import('/js/render/webgpu-pathtracer.js');
    let t = null;
    try {
      return await Promise.race([
        WebGPUPathTracer.probeAdapter(),
        new Promise((r) => { t = setTimeout(() => r({ supported: false, isFallback: true, label: 'timeout' }), ${Number(timeoutMs)}); }),
      ]);
    } finally {
      if (t !== null) clearTimeout(t);
    }
  })()`, Number(timeoutMs) + 5000);
}
