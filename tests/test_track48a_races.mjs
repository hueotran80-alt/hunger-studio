import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { makeFakeWsHarness, makeFakeMicAudioHarness, makeFakeCopilot, okMintFetch } from './test_track48a_session_and_tools.mjs';
import { VoiceAudioPipeline } from '../js/ai/voice/audio-io.js';
import { GeminiLiveClient, buildGeminiLiveWsUrl } from '../js/ai/voice/gemini-live.js';
import { LiveVoiceCoordinator } from '../js/ai/voice/voice-coordinator.js';

function fixture(t, overrides = {}) {
  const ws = makeFakeWsHarness();
  const mic = makeFakeMicAudioHarness(VoiceAudioPipeline);
  const coord = new LiveVoiceCoordinator({
    copilot: makeFakeCopilot(), fetchImpl: okMintFetch(), audioFactory: mic.factory,
    clientFactory: opts => new GeminiLiveClient({...opts, wsFactory: ws.wsFactory}),
    sceneContextFn: () => 'Scene ok', ...overrides,
  });
  t.after(() => coord.dispose());
  return {coord, mic, sockets:ws.sockets};
}
const emit = (ws, msg) => ws.emit('message', {data: JSON.stringify(msg)});
async function ready(coord, sockets) {
  const p = coord.startSession();
  await delay(0);
  sockets.at(-1).openAndReady();
  assert.equal((await p).ok, true);
  return sockets.at(-1);
}

test('reject untrusted WSS, wrong path and injected query', async () => {
  const {wsBaseUrl,ephemeralToken} = await (await okMintFetch()()).json();
  for (const url of ['wss://example.invalid',wsBaseUrl+'/other',wsBaseUrl+'?key=unexpected']) {
    assert.throws(() => buildGeminiLiveWsUrl({wsBaseUrl:url,ephemeralToken}), {code:'E_UNTRUSTED_DESTINATION'});
  }
});
test('aborted mint A cannot end ready B', async t => {
  let release;
  const pending = new Promise(r => { release = r; });
  let first = true;
  const {coord,sockets} = fixture(t,{fetchImpl: async () => {
    if (first) { first = false; await pending; }
    return okMintFetch()();
  }});
  const a = coord.startSession();
  await delay(0);
  coord.endSession();
  await ready(coord,sockets);
  release();
  assert.equal((await a).aborted,true);
  assert.equal(coord.phase,'listening');
  assert.equal(sockets[0].closed,false);
});
test('end during WebSocket handshake settles start', async t => {
  const {coord,sockets} = fixture(t);
  const p = coord.startSession();
  await delay(0);
  assert.equal(sockets.length,1);
  coord.endSession();
  assert.equal((await Promise.race([p,delay(100)]) )?.aborted,true);
});
test('GoAway releases old socket and playback before resuming', async t => {
  const {coord,sockets,mic} = fixture(t);
  const ws = await ready(coord,sockets);
  emit(ws,{serverContent:{modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm',data:'AAABAA=='}}]}}});
  emit(ws,{sessionResumptionUpdate:{resumable:true,newHandle:'resume'}});
  emit(ws,{goAway:{timeLeft:'0.2s'}});
  await delay(120);
  assert.equal(sockets.length,2);
  assert.equal(ws.closed,true);
  assert.equal(mic.audioContexts[1].sources[0].stopped,true);
});
test('malformed input cannot leave microphone running behind inactive UI', async t => {
  const {coord,sockets,mic} = fixture(t);
  const ws = await ready(coord,sockets);
  ws.emit('message',{data:'bad json'});
  assert.ok(coord.isActive || (ws.closed && mic.tracks[0].stopped));
});
test('live audio racing text generation is rejected before mic', async t => {
  const {coord,mic} = fixture(t,{copilot:{...makeFakeCopilot(),isGenerating:true}});
  const p = coord.startSession();
  await delay(0);
  assert.equal(mic.getUserMediaCalls(),0);
  assert.equal((await p).code,'E_BUSY');
});

test('mute resets filter history, first unmuted frame contains no pre-mute samples', async () => {
  await import('../js/ai/voice/pcm-worklet.js');
  const dsp = globalThis.__wbsCreatePcmResamplerCore(48000);
  dsp.processBlock(new Float32Array(128).fill(1),()=>{});
  dsp.setMuted(true);
  dsp.setMuted(false);
  const frames = [];
  dsp.processBlock(new Float32Array(1024), f => frames.push(new Int16Array(f.pcm)));
  assert.equal(frames.length,1);
  assert.equal(frames[0].some(x => x !== 0),false);
});
test('silence does not keep idle session alive', async t => {
  const {coord,mic,sockets} = fixture(t,{inactivityMs:200});
  await ready(coord,sockets);
  for(let i=0;i<5;i++) {
    await delay(55);
    mic.emitFrame(new ArrayBuffer(640),0);
  }
  assert.equal(coord.getSnapshot().error?.code,'E_INACTIVITY');
});
test('tool cancellation covers queued and already buffered calls in a batch', async t => {
  let release;
  const ran=[];
  const {coord,sockets} = fixture(t,{dispatcherFactory:()=>({
    getDeclarations:()=>[],cancelAll(){},resetSession(){},cancelCallIds(){},
    async dispatchOne({id}) {
      ran.push(id);
      if(id==='slow') await new Promise(r=>{release=r;});
      return {id,name:'scene_find',response:{ok:true}};
    },
  })});
  const ws=await ready(coord,sockets);
  emit(ws,{toolCall:{functionCalls:['early','slow','late'].map(id=>({id,name:'scene_find'}))}});
  await delay(0);
  emit(ws,{toolCallCancellation:{ids:['early','late']}});
  release();
  await delay(0);
  assert.deepEqual(ran,['early','slow']);
  assert.deepEqual(ws.sent.at(-1).toolResponse.functionResponses.map(r=>r.id),['slow']);
});
test('no raw credential in setup or assistant transcript', async t => {
  const key='fixture-secret-48a';
  const {coord,sockets}=fixture(t,{copilot:makeFakeCopilot(key),sceneContextFn:()=>key});
  const ws=await ready(coord,sockets);
  emit(ws,{serverContent:{outputTranscription:{text:'auth_tokens/ephem_48a_001'}}});
  assert.ok(!JSON.stringify(ws.sent).includes(key));
  assert.ok(!coord.getSnapshot().lastAssistantTranscript.includes('ephem_48a_001'));
});
test('nested tool payload truncation never returns complete success with missing data',async()=>{
  const {serializeVoiceToolPayload}=await import('../js/ai/voice/voice-tool-dispatcher.js');
  const result=serializeVoiceToolPayload({ok:true,incomplete:false,truncated:false,data:{objects:Array(1000).fill({name:'Box',id:42})}});
  assert.equal(result.incomplete,true);
  assert.equal(result.truncated,true);
  assert.ok(result.data.objects.length>0);
  assert.equal(result.omittedCounts.objects+result.data.objects.length,1000);
});

test('Stop during playback after turnComplete does not swallow next answer', async t => {
  const {coord,sockets}=fixture(t);
  const ws=await ready(coord,sockets);
  const modelTurn={parts:[{inlineData:{mimeType:'audio/pcm',data:'AAABAA=='}}]};
  emit(ws,{serverContent:{modelTurn,turnComplete:true}});
  assert.equal(coord.phase,'speaking');
  coord.stopTurn();
  emit(ws,{serverContent:{inputTranscription:{text:'Next'}}});
  emit(ws,{serverContent:{modelTurn}});
  assert.equal(coord.stats.pcmChunksPlayed,2);
});
test('playback start failure must not strand UI in speaking state',async t=>{
  const {coord,sockets,mic}=fixture(t);
  const ws=await ready(coord,sockets);
  const ctx=mic.audioContexts[1];
  const create=ctx.createBufferSource;
  ctx.createBufferSource=()=>({...create(),start(){ throw Error('failed'); }});
  emit(ws,{serverContent:{modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm',data:'AAABAA=='}}]}}});
  assert.equal(coord.phase,'error');
  assert.ok(mic.tracks[0].stopped && ws.closed);
});
test('malformed WS metadata cannot open tools before setup',async t=>{
  const {coord,sockets}=fixture(t);
  const p=coord.startSession();
  await delay(0);
  const ws=sockets[0];
  ws.readyState=1;
  ws.emit('open');
  emit(ws,{serverContent:{outputTranscription:{text:'too early'}}});
  assert.equal(coord.getSnapshot().lastAssistantTranscript,'');
  emit(ws,{setupComplete:{}});
  assert.equal((await p).ok,true);
});

test('late permission renews one-minute token before connecting exactly once',async t=>{
  const mic = makeFakeMicAudioHarness(VoiceAudioPipeline,{deferred:true});
  let mints = 0;
  const {coord,sockets}=fixture(t,{audioFactory:mic.factory,fetchImpl:()=>okMintFetch('auth_tokens/test_'+(++mints))()});
  const clock = Date.now();
  const p=coord.startSession();
  await delay(0);
  t.mock.method(Date,'now',()=>clock+65000);
  mic.resolveDeferred();
  await delay(0);
  assert.equal(mints,2);
  assert.equal(sockets.length,1);
  assert.equal(new URL(sockets[0].url).searchParams.get('access_token'),'auth_tokens/test_2');
  sockets[0].openAndReady();
  assert.equal((await p).ok,true);
});
test('credential revocation during permission prompt stops granted track before WS',async t=>{
  const mic=makeFakeMicAudioHarness(VoiceAudioPipeline,{deferred:true});
  const copilot=makeFakeCopilot();
  const {coord,sockets}=fixture(t,{copilot,audioFactory:mic.factory});
  const p=coord.startSession();
  await delay(0);
  copilot.setKey('');
  mic.resolveDeferred();
  assert.equal((await p).code,'E_BYOK_REVOKED');
  assert.equal(mic.tracks[0].stopped,true);
  assert.equal(sockets.length,0);
});
test('blocked network output closes socket and track before stale audio can accumulate',async t=>{
  const {coord,mic,sockets}=fixture(t);
  const ws=await ready(coord,sockets);
  ws.bufferedAmount=64000;
  mic.emitFrame(new ArrayBuffer(640));
  assert.equal(coord.getSnapshot().error?.code,'E_BACKPRESSURE');
  assert.ok(ws.closed && mic.tracks[0].stopped);
});
test('stop covers delayed final transcript and tool until full interaction completes',async t=>{
  const {coord,sockets}=fixture(t);
  const ws=await ready(coord,sockets);
  const modelTurn={parts:[{inlineData:{mimeType:'audio/pcm',data:'AAABAA=='}}]};
  emit(ws,{serverContent:{modelTurn}});
  coord.stopTurn();
  emit(ws,{serverContent:{inputTranscription:{text:'Previous'}}});
  emit(ws,{toolCall:{functionCalls:[{id:'late',name:'scene_find',args:{}}]}});
  emit(ws,{serverContent:{turnComplete:true,interactionStatus:'IN_PROGRESS'}});
  emit(ws,{serverContent:{modelTurn}});
  await delay(0);
  assert.equal(coord.stats.pcmChunksPlayed,1);
  assert.equal(coord.stats.toolCallsHandled,0);
  emit(ws,{serverContent:{turnComplete:true,interactionStatus:'IDLE'}});
  emit(ws,{serverContent:{modelTurn}});
  assert.equal(coord.stats.pcmChunksPlayed,2);
});

test('mint is same-origin, header-only BYOK and redirect failures never start mic',async t=>{
  const key='fixture-key-voice';
  let request;
  const {coord,sockets,mic}=fixture(t,{copilot:makeFakeCopilot(key),fetchImpl:async(url,init)=>{
    request={url,...init};
    return {type:'opaqueredirect',status:0};
  }});
  assert.equal((await coord.startSession()).code,'E_UPSTREAM_REDIRECT');
  assert.equal(request.url,'/api/ai/realtime/session');
  assert.equal(request.mode,'same-origin');
  assert.equal(request.redirect,'manual');
  assert.equal(request.headers['X-AI-Provider-Key'],key);
  assert.ok(!request.body.includes(key));
  assert.equal(sockets.length+mic.tracks.length,0);
});
