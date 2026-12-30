import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkHealth, checkMain } from '../scripts/staging_gate.mjs';
import { handleCloudBff } from '../cloudflare/cloud-bff.js';
import policy from '../assets/asset-ship-policy.json' with {type:'json'};
import { verifyPublishable } from '../assets/runtime-policy.mjs';

const sha = 'a'.repeat(40);
const release = 'hunger-motion@' + JSON.parse(fs.readFileSync('package.json')).version;
const url = new URL('https://fixture.invalid/healthz');
const h = await (await handleCloudBff(new Request(url), {
  STUDIO_ENV: 'staging', BUILD_SHA: sha, SENTRY_DSN: 'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@o0.ingest.sentry.io/1',
  SUPABASE_URL: 'https://fixture.invalid', SUPABASE_ANON_KEY: 'fixture', SUPABASE_SERVICE_KEY: 'fixture', HUNGER_ASSETS: {},
}, url)).json();
checkHealth(h, sha, release);
checkHealth({...h, environment:'production'}, sha, release, 'production');
assert.throws(()=>checkHealth(h, sha, release, 'production'));
for (const [key, value] of Object.entries({ok:false, cloud:false, r2:false, sentryConfigured:false,
  environment:'production', release:'outdated', buildSha:'b'.repeat(40)})) {
  assert.throws(() => checkHealth({...h, [key]:value}, sha, release));
}
const ci = fs.readFileSync('.github/workflows/ci.yml','utf8');
const jobs = [...ci.matchAll(/^    name: (.+)$/gm)].map(m => ({name:m[1], conclusion:'success'}));
const run = {id:123, head_sha:sha, head_branch:'main', event:'push', status:'completed', conclusion:'success'};
const mock = (overrides={}, results=jobs, head=sha) => endpoint => {
  if (endpoint === 'branches/main') return {commit:{sha:head}};
  if (endpoint === 'actions/workflows/ci.yml/runs?branch=main&event=push&head_sha='+sha) return {workflow_runs:[{...run,...overrides}]};
  assert.equal(endpoint, 'actions/runs/123/jobs?per_page=100');
  return {jobs:results, total_count:results.length};
};
checkMain(sha, mock());
for (const bad of [mock({event:'pull_request'}), mock({head_sha:'old'}), mock({conclusion:'failure'}),
  mock({}, jobs.slice(1)), mock({}, [...jobs,{conclusion:'skipped'}]), mock({}, jobs, 'old')]) {
  assert.throws(() => checkMain(sha,bad));
}
const workflow = fs.readFileSync('.github/workflows/deploy-staging.yml','utf8');
assert.doesNotMatch(workflow, /^  push:/m);
assert.match(workflow, /workflow_dispatch:[\s\S]+github.ref == 'refs\/heads\/main'[\s\S]+check_publication.mjs[\s\S]+staging_gate.mjs ci[\s\S]+npx cf deploy[\s\S]+staging_gate.mjs health/);
const hook = input => spawnSync('bash',['.githooks/pre-push'],{input,env:{...process.env,ALLOW_MAIN_PUSH:'0'}}).status;
const update = branch => 'refs/heads/x '+sha+' refs/heads/'+branch+' '+sha+'\n';
assert.equal(hook(update('topic')),0);
assert.equal(hook(update('topic')+update('main')),1);

const fixture = fs.mkdtempSync(path.join(os.tmpdir(),'release-test-'));
try {
  const copy = key => {
    fs.mkdirSync(path.dirname(path.join(fixture,key)),{recursive:true});
    fs.copyFileSync(key,path.join(fixture,key));
  };
  for (const key of ['vite.config.js','package.json','assets/runtime-policy.mjs','assets/asset-ship-policy.json',
    'assets/library/studio-catalog.json','scripts/upload_assets_to_r2.mjs', ...Object.keys(policy.runtimeSha256)]) copy(key);
  const notices = ['dockview-core','rapier','three-bvh-csg','three-mesh-bvh','usd-gltf'].map(name => 'vendor/'+name+'/LICENSE');
  for (const notice of notices) copy(notice);
  fs.symlinkSync(path.resolve('node_modules'),path.join(fixture,'node_modules'),'dir');
  const unknown = ['models/unknown.mp4','models/unknown.glb','models/Michelle.glb','vendor/mediapipe/unknown.js'];
  for (const key of unknown) fs.writeFileSync(path.join(fixture,key),'fixture');
  const staging = 'hunger-assets-staging';
  const dry = (...args) => spawnSync('npm',['run','r2:upload','--','--dry-run',...args],{
    cwd:fixture,encoding:'utf8',env:{...process.env,HUNGER_ENV:'staging',STAGING_R2_BUCKET:staging,HUNGER_R2_BUCKET:''}
  });
  const out = dry('--bucket',staging);
  assert.equal(out.status,0,out.stderr);
  assert.ok(out.stdout.includes('Bucket: '+staging+' |') && out.stdout.includes('0 uploaded'));
  for (const args of [[],['--bucket','hunger-assets'],['--bucket',staging,'--bucket','hunger-assets']]) {
    assert.match(dry(...args).stderr,/ambiguous R2 target/);
  }
  delete process.env.STUDIO_SHIP_ALL;
  delete process.env.STUDIO_R2_CDN;
  const cfg = (await import(pathToFileURL(path.join(fixture,'vite.config.js')))).default;
  const plugin = cfg.plugins.find(p=>p?.name==='ship-runtime-assets');
  await plugin.closeBundle();
  for (const notice of notices) {
    assert.deepEqual(fs.readFileSync(path.join(fixture, 'dist', notice)), fs.readFileSync(notice), notice);
  }
  for (const key of [...Object.keys(policy.runtimeSha256), ...unknown]) {
    const expected = !unknown.includes(key);
    assert.equal(fs.existsSync(path.join(fixture,'dist',key)),expected,key);
    assert.equal(out.stdout.includes('r2://'+staging+'/'+key+'\n'),expected,key);
  }
  const bot = path.join(fixture,'models/Bot_CC0.glb');
  const bytes = fs.readFileSync(bot);
  bytes[0] ^= 1;
  fs.writeFileSync(bot,bytes);
  assert.match(dry('--bucket',staging).stderr,/Runtime asset changed/);
  await assert.rejects(async()=>plugin.closeBundle(),/Runtime asset changed/);
  const pending = {...policy, publicationEvidence:{}};
  assert.throws(()=>verifyPublishable(pending),/Publication blocked/);
  pending.publicationEvidence['vendor/opensubdiv/LICENSE.txt'] = 'fixture reference';
  assert.throws(()=>verifyPublishable(pending),/shuffle_dance.mp4/);
  for (const key of Object.keys(policy.runtimeSha256)) pending.publicationEvidence[key] = 'fixture reference';
  verifyPublishable(pending);
} finally {
  fs.rmSync(fixture,{recursive:true,force:true});
}
console.log('PASS staging identity and CI, push destination, npm bucket, Vite/R2 allowlist and content integrity');
