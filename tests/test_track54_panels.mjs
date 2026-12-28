// Use the real shell and dialog controllers without initializing the 3D engine.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {launchCdpBrowser,startStaticTestServer} from './helpers/chrome-cdp-harness.mjs';

const html = readFileSync('index.html','utf8').replace(/<script type="module" src="js\/app\.js[^>]*><\/script>/,'');
assert.ok(!html.includes('src="js/app.js'));
const embed = readFileSync('embed.html','utf8').replace(/<script type="module">[\s\S]*?<\/script>/,'');
assert.ok(!embed.includes('bootEmbed'));
const server = await startStaticTestServer({onRequest(req,res){
  if (req.url === '/embed-layout') {
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
    res.end(embed);
    return true;
  }
  if (req.url.startsWith('/panels?')) {
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
    res.end(html);
    return true;
  }
  return false;
}});
let b;
try {
  b = await launchCdpBrowser({webgpu:false,extraArgs:['--disable-gpu','--disable-background-networking']});
  await b.call('Network.enable');
  await b.call('Network.setBlockedURLs',{urls:['https://*','ws://*','wss://*']});
  await b.navigate(server.baseUrl + '/panels?lang=vi', 100);
  const ev = expression=>b.evalAsync(expression,8000);
  const key = async name=>{
    for (const type of ['keyDown','keyUp']) await b.call('Input.dispatchKeyEvent',{type,key:name,code:name,windowsVirtualKeyCode:name==='Escape'?27:9});
    await new Promise(r=>setTimeout(r,45));
  };
  await ev(`(async()=>{
    const {preparePanel}=await import('./js/ui/panel-host.js');
    const {FeedbackDialog}=await import('./js/ui/feedback-dialog.js');
    const {HistoryPanelUI}=await import('./js/ui/history-panel.js');
    const {hasModalOverlay}=await import('./js/core/interaction-guard.js');
    const {applyTranslations,setLang}=await import('./js/core/i18n.js');
    window.uiLang=setLang;
    window.blocked=hasModalOverlay;
    window.q=s=>document.querySelector(s);
    applyTranslations(document);
    await Promise.all(['history','feedback','cloud','video','share'].map(preparePanel));
    window.feedback=new FeedbackDialog({});
    window.hist=new HistoryPanelUI();
    window.trigger=q('#menu-file > button');
    trigger.focus();
    feedback.open();
    return true;
  })()`);
  assert.equal(await ev("blocked() && document.activeElement === q('#fb-message')"),true,'Feedback focus');
  await ev("q('#fb-message').value='draft';hist.open();true");
  assert.equal(await ev("document.querySelectorAll('dialog:modal').length"),2,'nested dialogs');
  await key('Escape');
  assert.equal(await ev("blocked() && !hist.isOpen() && !q('.fb-backdrop').hidden && q('#fb-message').value==='draft' && document.activeElement===q('#fb-message')"),true,'Escape only dismisses top dialog');
  await key('Escape');
  assert.equal(await ev("!blocked() && document.activeElement===trigger && !q('dialog.studio-host')"),true,'restore focus');
  console.log('PASS Dialog stack, Escape, input preservation and focus restoration');
  assert.equal(await ev(`(async()=>{
    const {ProjectSession}=await import('./js/ui/project-session.js');
    const sceneManager={revision:1};
    const session=new ProjectSession({sceneManager,notify:msg=>{throw Error(msg)}});
    sceneManager.revision++;
    const open=async(action)=>{
      const pending=session.confirmReplace();
      if (await session.confirmReplace()) throw Error('second prompt incorrectly allowed');
      for (let i=0;!session.prompt && i<50;i++) await new Promise(r=>setTimeout(r,5));
      if(!session.prompt?.matches('dialog:modal'))throw Error('missing confirmation');
      action(session.prompt);
      return await pending;
    };
    const cancel=await open(d=>d.querySelector('[value=cancel]').click());
    const stale=await open(d=>{sceneManager.revision++;d.querySelector('[value=replace]').click()});
    const ok=await open(d=>d.querySelector('[value=replace]').click());
    return !cancel && !stale && ok && !session.prompt && !blocked();
  })()`),true,'replacement, early cancellation and stale revision');
  console.log('PASS Dirty project guard, stale approval and cancellation');
  const colors = await ev(`(async()=>{
    const {CloudPanel}=await import('./js/ui/cloud-panel.js');
    const {ShareDialog}=await import('./js/ui/share-dialog.js');
    const {VideoRenderManager}=await import('./js/ui/video-render-dialog.js');
    const {showPanel,hidePanel}=await import('./js/ui/panel-host.js');
    const {applyTranslations}=await import('./js/core/i18n.js');
    const cloud=new CloudPanel({cloud:{isSignedIn:()=>false}});
    const share=new ShareDialog({});
    const video=new VideoRenderManager({});
    cloud._buildDom();
    share._buildDom();
    video._buildDialog();
    const surfaces=[[cloud.overlay,'.cp-panel'],[share.overlay,'.ss-panel'],[video._backdrop,'.vr-dialog']];
    const ret=[];
    for(const [panel,selector] of surfaces) {
      showPanel(panel,()=>hidePanel(panel));
      const dialog=q(selector);
      const sample=(theme)=>{
        document.documentElement.dataset.theme=theme;
        return getComputedStyle(dialog).backgroundColor;
      };
      const dark=sample('blender-classic');
      const light=sample('daylight-studio');
      uiLang('vi'); applyTranslations(panel);
      const vi=dialog.querySelector('[data-i18n]')?.textContent;
      uiLang('en');
      const en=dialog.querySelector('[data-i18n]')?.textContent;
      ret.push({selector,dark,light,vi,en});
      hidePanel(panel);
    }
    showPanel(cloud.overlay,()=>cloud.close());
    video._setStatus('Frame 2 / 10');
    cloud._showSetup({});
    uiLang('vi');
    if(video._q('#vr-status-text').textContent!=='Frame 2 / 10') throw Error('render progress lost on language change');
    if (!cloud._els.setupError.textContent.includes('ngoại tuyến') || !cloud._els.setup.textContent.includes('Đồng bộ Cloud')) throw Error('offline status language');
    cloud.close();
    uiLang('en');
    let deletes=0;
    cloud.app.cloud={isSignedIn:()=>true,deleteMyAccount:()=>deletes++};
    showPanel(cloud.overlay,()=>cloud.close());
    await cloud._deleteAccount();
    uiLang('vi');
    if(cloud._els.deleteAccount.textContent!=='Xác nhận xóa vĩnh viễn?') throw Error('lost destructive action warning '+cloud._els.deleteAccount.outerHTML+' '+cloud._els.deleteAccount.isConnected);
    cloud.close();
    showPanel(cloud.overlay,()=>cloud.close());
    if(cloud._els.deleteAccount.textContent!=='Xóa tài khoản') throw Error('stale deletion prompt');
    await cloud._deleteAccount();
    if(deletes!==0) throw Error('stale deletion confirmation');
    let signedIn = true, finishPoll;
    cloud.app.cloud = {
      isSignedIn: () => signedIn,
      getPayment: () => new Promise(resolve => { finishPoll = resolve; }),
      deleteMyAccount: async () => {
        const code = ++deletes === 1 ? 'E_AUTH_DELETE' : 'E_CLEANUP_PENDING';
        signedIn = code === 'E_AUTH_DELETE';
        throw Object.assign(new Error(code), { code });
      },
    };
    cloud.me = { user: { email: 'old-owner@example.invalid' } };
    cloud._showSignedIn();
    cloud._renderAccount();
    cloud.pendingPaymentCode = 'old-owner-order';
    const poll = cloud._pollPayment(cloud.pendingPaymentCode);
    for(const key of ['projects','payment','payments','ledger']) cloud._els[key].textContent = 'old-owner';
    cloud._els.projectName.value = 'old-owner';
    await cloud._run(() => cloud._deleteAccount());
    if (cloud._els.account.hidden || !cloud.me || cloud._els.status.textContent !== 'E_AUTH_DELETE')
      throw Error('Premature logout on Auth failure');
    await cloud._deleteAccount();
    await cloud._run(() => cloud._deleteAccount());
    if (deletes !== 2 || !cloud._els.account.hidden || cloud.me ||
        cloud.overlay.textContent.includes('old-owner') || cloud._els.projectName.value)
      throw Error('SEC10_PRIVATE_DOM');
    finishPoll({ payment: { status: 'expired' } });
    await poll;
    if (cloud._els.status.textContent !== 'E_CLEANUP_PENDING' || !cloud._els.status.classList.contains('err'))
      throw Error('SEC10_STALE_POLL');
    cloud.destroy();share.destroy();
    return ret;
  })()`);
  for(const {selector,dark,light,vi,en} of colors){
    assert.ok(vi&&en&&vi!==en,selector+' language '+JSON.stringify(colors));
    const channel=c=>parseInt(c.match(/\d+/)[0],10);
    assert.ok(channel(dark)<100 && channel(light)>190,selector+' theme '+JSON.stringify(colors));
  }
  console.log('PASS Cloud, Share and Video theme and language', colors);
  await ev(`(async()=>{
    uiLang('vi');
    const {ShadingPopoverUI}=await import('./js/ui/shading-popover.js');
    window.shading = new ShadingPopoverUI({app:{}});
    q('#btn-shading-popover').click();
    return true;
  })()`);
  for (const [width,height] of [[1280,720],[820,560],[390,660]]) {
    await b.call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await new Promise(r=>setTimeout(r,220));
    const data=await ev(`(()=>{
      const el=q('#viewport-shading-popover');
      el.scrollTop=el.scrollHeight;
      const last=[...el.querySelectorAll('input,button,select')].filter(x=>x.getClientRects().length).at(-1);
      const box=last.getBoundingClientRect();
      const rect=el.getBoundingClientRect();
      const hit=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);
      return {open:shading.isOpen && blocked(),width:rect.width,bottom:rect.bottom,hit:el.contains(hit),last:last.id};
    })()`);
    assert.ok(data.open&&data.width>0&&data.bottom<=height&&data.hit, JSON.stringify(data));
  }
  await key('Escape');
  assert.ok(await ev("!blocked() && !shading.isOpen && document.activeElement===q('#btn-shading-popover')"));
  assert.equal(await ev(`(()=>{
    const reads=[];
    shading.environmentStudio={loadHDRFile:file=>reads.push(file.name)};
    const file=new File(['fixture'],'sky.hdr');
    for(let i=0;i<2;i++){
      const files=new DataTransfer();
      files.items.add(file);
      const input=shading.inputLoadHdri;
      input.files=files.files;
      if(input.files.length!==1) throw Error('HDRI fixture missing');
      input.dispatchEvent(new Event('change'));
      if(input.files.length||input.value) return false;
    }
    return reads.join() === 'sky.hdr,sky.hdr';
  })()`),true,'HDRI file must be selectable again');
  console.log('PASS Viewport shading, bottom controls, resize, focus and repeated HDRI selection');
  const lang=await ev(`(()=>{
    const rows=[...document.querySelectorAll('.menu-btn,.workspace-tab,#menu-add .dropdown-item span:first-child')];
    const vi=rows.map(el=>el.textContent.trim());
    uiLang('en');
    const en=rows.map(el=>el.textContent.trim());
    uiLang('vi');
    const restored=rows.every((el,i)=>el.textContent.trim()===vi[i]);
    const unchanged=vi.filter((v,i)=>!v||!en[i]||v===en[i]);
    return {unchanged,restored,count:vi.length};
  })()`);
  assert.ok(lang.restored && lang.count>=50,JSON.stringify(lang));
  assert.deepEqual(lang.unchanged,['Motion','AI 3D Studio']);
  console.log('PASS Menu and workspace language comparison',lang);
  await b.navigate(server.baseUrl+'/embed-layout',100);
  for(const [width,height] of [[220,158],[281,160],[390,250]]) {
    await b.call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    const ok=await ev('('+function(){
      const q=sel=>document.querySelector(sel);
      q('#embed-loading').hidden=true;
      q('#embed-controls').hidden=false;
      q('#embed-ar').hidden=false;
      const badge=q('#embed-badge'), b=badge.getBoundingClientRect();
      const c=q('#embed-controls').getBoundingClientRect();
      badge.focus();
      return document.documentElement.lang==='en' && !/user-scalable=no/.test(q('[name=viewport]').content)
        && b.width>0 && b.left>=0 && b.top>=0 && b.bottom<=innerHeight && b.right<=innerWidth
        && c.width>0 && c.left>=0 && c.right<=innerWidth && c.bottom<=innerHeight
        && (b.right<=c.left || b.bottom<=c.top) && document.activeElement===badge
        && document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)===badge;
    }.toString()+')()');
    assert.ok(ok,'Embed badge, controls and keyboard at '+width+'px');
  }
  console.log('PASS Embed badge, zoom and playback controls at 220, 281 and 390px');
  assert.deepEqual(b.pageErrors,[]);
} finally {
  await b?.close();
  await server.close();
}
