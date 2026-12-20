import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PY = fs.existsSync(path.join(ROOT, '.venv', 'bin', 'python'))
  ? path.join(ROOT, '.venv', 'bin', 'python')
  : (process.env.PYTHON || 'python3');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}\n     ${err?.stack || err}`);
    process.exitCode = 1;
  }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

await test('1. CI & Deploy workflows preserve required jobs, wasm32 compile, Node 24 & fail-closed secrets', () => {
  const ci = read('.github/workflows/ci.yml');
  const pkg = JSON.parse(read('package.json'));
  for (const jobTitle of [
    'Python, Node, P1 Hardening & CDN Build Gate',
    'Rust WASM Kernels',
    'Build and verify the production image',
    'Headless Chromium Browser & Production Gate',
  ]) {
    assert.ok(ci.includes(jobTitle), `ci.yml missing required job title: ${jobTitle}`);
  }
  assert.ok(/wasm32-unknown-unknown/.test(ci), 'ci.yml rust-kernels must check/build wasm32-unknown-unknown');
  assert.ok(/needs:\s*\[[^\]]*rust-kernels[^\]]*\]/.test(ci), 'ci.yml browser-and-dist-gate must depend on rust-kernels');
  assert.ok(/needs:\s*\[[^\]]*docker-smoke[^\]]*\]/.test(ci), 'ci.yml browser-and-dist-gate must depend on docker-smoke');
  assert.ok(ci.includes('scripts/verify_docker_runtime.mjs'), 'ci.yml docker-smoke must run scripts/verify_docker_runtime.mjs');

  for (const wfPath of ['.github/workflows/deploy-staging.yml', '.github/workflows/release.yml']) {
    const wf = read(wfPath);
    assert.ok(/node-version:\s*"24"/.test(wf), `${wfPath} must pin node-version: "24"`);
    assert.ok(!/node-version:\s*"22"/.test(wf), `${wfPath} still uses Node 22`);
    assert.ok(wf.includes('npm run check:docs'), `${wfPath} must run npm run check:docs`);
    assert.ok(/CLOUDFLARE_API_TOKEN[\s\S]*exit 1/.test(wf), `${wfPath} must fail (exit 1) when CLOUDFLARE_API_TOKEN is missing`);
    assert.ok(wf.includes('/healthz') && wf.includes('package.json') && wf.includes('EXPECTED_RELEASE'), `${wfPath} must verify post-deploy /healthz release matches package.json version`);
  }
  const relWf = read('.github/workflows/release.yml');
  assert.ok(/GITHUB_REF_NAME/.test(relWf) && /package\.json/.test(relWf), 'release.yml must verify tag == v${pkg.version}');
});

await test('2. Clean-checkout reproducibility: zero author absolute paths and zero gitignored build inputs', () => {
  const skipDirs = new Set(['.git', 'node_modules', 'dist', '.venv', '.cloudflare', 'target', '__pycache__', 'cloud_data', '.cloud-attachments', '.freebuff', '.qoder', '.vscode', 'exports', 'agent_assets', 'plugins']);
  const allowFiles = new Set([
    'AGENTS.md',
    'AUDIT.md',
    '.agents/skills/hunger-harness-governor/SKILL.md',
    'tests/test_beta_motion_telemetry.mjs',
    'tests/test_track0_release_integrity.mjs',
  ]);
  const hits = [];
  const walk = (dir, relBase = '') => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name)) walk(path.join(dir, ent.name), rel);
      } else if (/\.(js|mjs|ts|py|sh|yml|yaml|md|json|toml|html|css)$/i.test(ent.name) && !allowFiles.has(rel)) {
        const text = fs.readFileSync(path.join(dir, ent.name), 'utf8');
        if (text.includes('/Users/trantuan')) hits.push(rel);
      }
    }
  };
  walk(ROOT);
  assert.deepEqual(hits, [], `Hardcoded author path found in: ${hits.join(', ')}`);

  const criticalInputs = [
    'index.html', 'embed.html', 'motion.html', 'vite.config.js', 'server.py', 'blend_converter.py',
    'scripts/blend_to_glb.py', 'Dockerfile', '.dockerignore', 'package.json', 'package-lock.json',
    'requirements.txt', 'LICENSE', 'THIRD_PARTY_LICENSES.md', 'PRIVACY.md', 'TERMS.md',
    'vendor/wasm/mesh_kernel.wasm', 'vendor/wasm/mocap_kernel.wasm',
    'vendor/wasm/render_kernel.wasm', 'vendor/wasm/video_kernel.wasm',
    'vendor/occt-worker/occt-wasm.wasm', 'vendor/iges-worker/opencascade.full.wasm.gz',
    'tests/fixtures/box-10mm.igs', 'tests/fixtures/vrm1_synthetic.vrm',
  ];
  for (const rel of criticalInputs) {
    assert.ok(exists(rel), `Missing critical build input: ${rel}`);
  }
  let ignoredOut = '';
  try {
    ignoredOut = execFileSync('git', ['check-ignore', ...criticalInputs], { cwd: ROOT, encoding: 'utf8' });
  } catch (e) {
    if (e.status !== 1) throw e;
  }
  assert.equal(ignoredOut.trim(), '', `Critical build inputs are gitignored:\n${ignoredOut}`);
});

await test('3. Test runner enforces non-empty Node/Cargo, full coverage, and explicit PASS/SKIP summary', () => {
  const runAll = read('tests/run_all.sh');
  assert.ok(!/SKIP:\s*node not found/i.test(runAll), 'run_all.sh must not silently SKIP when node is missing');
  assert.ok(/command -v cargo/.test(runAll) && /exit 1/.test(runAll), 'run_all.sh must check cargo presence strictly');
  assert.ok(runAll.includes('tests/test_track0_release_integrity.mjs'), 'run_all.sh must run test_track0_release_integrity.mjs');
  assert.ok(runAll.includes('ALL_SUITES') && runAll.includes('-suite.html'), 'run_all.sh must verify all *-suite.html are registered');
  assert.ok(runAll.includes('REQUIRE_NO_SKIPS') && runAll.includes('SKIPPED_GROUPS'), 'run_all.sh must summarize skipped groups and honor REQUIRE_NO_SKIPS');
});

await test('4. Track 0 removed subsystems and dead config artifacts stay eliminated', () => {
  for (const deadPath of ['js/education', 'cloud', 'hunyuan3d_engine.py', 'mocap_engine.py', 'js/ui/hunyuan3d-ui.js', 'cloud_config.example.json']) {
    assert.equal(exists(deadPath), false, `Removed artifact still exists: ${deadPath}`);
  }
  assert.equal(/STEM demo/i.test(read('PRIVACY.md')), false, 'PRIVACY.md still references removed STEM demo code');
  assert.equal(read('js/ui/cloud-panel.js').includes('cloud_config.example.json'), false, 'cloud-panel.js still references dead cloud_config.example.json');
  assert.equal(read('test_agent_server.py').includes('mocap_engine'), false, 'test_agent_server.py still stubs removed mocap_engine');
});

await test('5. Commercial license boundaries, distributed vendor notices, and catalog sizes are valid', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.devDependencies?.['@cloudflare/vite-plugin']?.startsWith('^'), false, 'RC plugin should be exact-pinned');
  assert.equal(pkg.devDependencies?.cf?.startsWith('^'), false, 'RC cf CLI should be exact-pinned');
  const lock = JSON.parse(read('package-lock.json'));
  for (const dep of Object.keys(pkg.dependencies || {})) {
    const lic = String(lock.packages?.[`node_modules/${dep}`]?.license || '');
    assert.ok(!/\bA?GPL\b/i.test(lic) || /LGPL-2\.1/i.test(lic), `Disallowed license on dependency ${dep}: ${lic}`);
  }
  for (const crate of ['mesh_kernel', 'mocap_kernel', 'render_kernel', 'video_kernel']) {
    const toml = read(`crates/${crate}/Cargo.toml`);
    const deps = toml.split('[dependencies]')[1]?.trim() || '';
    assert.equal(deps, '', `Unexpected external dependency in ${crate}/Cargo.toml: ${deps}`);
  }
  for (const vDir of ['three', 'three-vrm', 'assimpjs', 'gltf-transform', 'manifold-3d', 'mediapipe', 'meshoptimizer', 'mp4box', 'xatlas', 'opensubdiv', 'occt-worker', 'iges-worker']) {
    const files = fs.readdirSync(path.join(ROOT, 'vendor', vDir));
    assert.ok(files.some((f) => /^LICENSE/i.test(f)), `vendor/${vDir} missing LICENSE file`);
  }
  assert.ok(exists('vendor/opensubdiv/NOTICE.txt'), 'vendor/opensubdiv missing NOTICE.txt');
  assert.ok(exists('vendor/xatlas/NOTICE'), 'vendor/xatlas missing NOTICE');
  const notices = read('THIRD_PARTY_LICENSES.md');
  for (const needle of ['BSD-3-Clause', 'NOTICE.txt', 'Draco', 'fflate', 'RapidJSON', 'iges-worker']) {
    assert.ok(notices.includes(needle), `THIRD_PARTY_LICENSES.md missing ${needle}`);
  }
  const catalog = JSON.parse(read('assets/library/studio-catalog.json'));
  for (const item of (catalog.items || []).filter((it) => it.kind === 'studio')) {
    assert.equal(item.commercialSafe, true, `Studio catalog item not commercialSafe: ${item.id}`);
    const rel = String(item.url || '').replace(/^\/+/, '');
    assert.equal(item.sizeBytes, fs.statSync(path.join(ROOT, rel)).size, `Catalog sizeBytes stale for ${rel}`);
  }
});

await test('6. Dockerfile + isolated local runtime staging probe serves /healthz, blend status, MIME types, WS auth, and blocks secrets', async () => {
  const dockerfile = read('Dockerfile');
  const dockerignore = read('.dockerignore');
  assert.ok(dockerfile.includes('blend_converter.py'), 'Dockerfile must COPY blend_converter.py');
  assert.ok(dockerfile.includes('scripts/blend_to_glb.py'), 'Dockerfile must COPY scripts/blend_to_glb.py');
  assert.ok(dockerfile.includes('js/ai/ai-provider-catalog.json'), 'Dockerfile must COPY js/ai/ai-provider-catalog.json');
  assert.equal(dockerfile.includes('cloud_config.example.json'), false, 'Dockerfile must not copy deleted cloud_config.example.json');
  assert.ok(dockerignore.includes('!scripts/blend_to_glb.py'), '.dockerignore must un-ignore scripts/blend_to_glb.py');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-docker-contract-'));
  const getPort = () => new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
  let srv = null;
  try {
    for (const rel of ['server.py', 'blend_converter.py', 'package.json', 'LICENSE', 'THIRD_PARTY_LICENSES.md', 'PRIVACY.md', 'TERMS.md']) {
      fs.copyFileSync(path.join(ROOT, rel), path.join(tmpDir, rel));
    }
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'scripts/blend_to_glb.py'), path.join(tmpDir, 'scripts/blend_to_glb.py'));
    const runtime = dockerfile.slice(dockerfile.lastIndexOf('FROM ')).split(/\r?\n/);
    for (const rel of ['js/ai/ai-provider-catalog.json', 'js/agent/catalog/material-render.json']) {
      assert.ok(runtime.includes(`COPY ${rel} ./${rel}`), `Runtime stage must copy ${rel}`);
      fs.mkdirSync(path.dirname(path.join(tmpDir, rel)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), path.join(tmpDir, rel));
    }
    fs.mkdirSync(path.join(tmpDir, 'dist/assets'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'dist/models'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'dist/vendor/occt-worker'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'dist/index.html'), '<!doctype html><title>Studio</title>');
    fs.writeFileSync(path.join(tmpDir, 'dist/assets/app.js'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(tmpDir, 'dist/assets/app.css'), 'body { margin: 0; }\n');
    fs.writeFileSync(path.join(tmpDir, 'dist/models/sample.mp4'), Buffer.alloc(32));
    fs.copyFileSync(path.join(ROOT, 'models/Bot_CC0.glb'), path.join(tmpDir, 'dist/models/Bot_CC0.glb'));
    fs.copyFileSync(path.join(ROOT, 'vendor/occt-worker/occt-wasm.wasm'), path.join(tmpDir, 'dist/vendor/occt-worker/occt-wasm.wasm'));

    const httpPort = await getPort();
    const wsPort = await getPort();
    const token = 'track0-probe-token';
    srv = spawn(PY, ['server.py', '--dist', '--host', '127.0.0.1', '--port', String(httpPort), '--ws-port', String(wsPort)], {
      cwd: tmpDir,
      env: { ...process.env, STUDIO_TOKEN: token },
      stdio: 'ignore',
    });

    const base = `http://127.0.0.1:${httpPort}`;
    let healthRes;
    for (let i = 0; i < 40; i++) {
      try { healthRes = await fetch(`${base}/healthz`); if (healthRes.ok) break; } catch (_) {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(healthRes && healthRes.ok, 'Isolated runtime server failed to answer /healthz');
    const health = await healthRes.json();
    const pkg = JSON.parse(read('package.json'));
    assert.equal(health.ok, true);
    assert.equal(health.dist, true);
    assert.equal(health.cloudEnabled, false);
    assert.equal(health.release, `hunger-motion@${pkg.version}`);

    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(rootRes.headers.get('cross-origin-embedder-policy'), 'credentialless');
    assert.ok(rootRes.headers.get('content-security-policy'));

    const unauthBlend = await fetch(`${base}/api/import/blend/status`);
    assert.equal(unauthBlend.status, 401, '/api/import/blend/status must stay token-guarded when STUDIO_TOKEN is set');
    const blendRes = await fetch(`${base}/api/import/blend/status`, { headers: { 'X-Studio-Token': token } });
    assert.equal(blendRes.status, 200, '/api/import/blend/status must not return HTTP 500 in Docker layout');
    const blendJson = await blendRes.json();
    assert.equal(blendJson.success, true);
    assert.equal(typeof blendJson.available, 'boolean');

    for (const [p, mime] of [
      ['/assets/app.js', 'javascript'],
      ['/assets/app.css', 'text/css'],
      ['/vendor/occt-worker/occt-wasm.wasm', 'application/wasm'],
      ['/models/Bot_CC0.glb', 'model/gltf-binary'],
      ['/models/sample.mp4', 'video/mp4'],
    ]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `${p} returned ${r.status}`);
      assert.ok((r.headers.get('content-type') || '').includes(mime), `${p} MIME ${r.headers.get('content-type')} missing ${mime}`);
    }
    for (const blocked of ['/server.py', '/blend_converter.py', '/package.json', '/.env', '/cloudflare/worker.js']) {
      const r = await fetch(`${base}${blocked}`);
      assert.ok(r.status === 403 || r.status === 404, `Sensitive path ${blocked} exposed (${r.status})`);
    }

    await assert.rejects(() => new Promise((res, rej) => {
      const wsBad = new WebSocket(`ws://127.0.0.1:${wsPort}`);
      wsBad.onopen = () => { wsBad.close(); res(); };
      wsBad.onerror = () => rej(new Error('rejected'));
    }));
    await new Promise((res, rej) => {
      const wsOk = new WebSocket(`ws://127.0.0.1:${wsPort}/?token=${token}`, { headers: { Origin: base } });
      wsOk.onopen = () => { wsOk.close(); res(); };
      wsOk.onerror = (e) => rej(new Error(`Authorized WS failed: ${e?.message || 'err'}`));
    });
  } finally {
    try { srv?.kill('SIGKILL'); } catch (_) {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

if (!process.exitCode) {
  console.log(`\nALL ${passed}/${passed} TRACK 0 RELEASE INTEGRITY CHECKS PASSED`);
}
