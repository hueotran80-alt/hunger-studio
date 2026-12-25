import assert from 'node:assert/strict';
import {wait} from './track50-runtime.mjs';

export async function preferences({ev,click,check}){
  await ev("app.notify('Check modal');true");
  await check('modal toast hit',`(()=>{
    const b=q('dialog:modal .studio-toast button'),r=b?.getBoundingClientRect();
    return !!r && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===b;
  })()`);
  await click('.studio-toast button');
  await check('modal toast dismissed',"!q('.studio-toast') && !!q('dialog:modal')");
  await ev(`(()=>{
    const range=q('#hunger-prefs-ui-scale');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(range,'1.15');
    range.dispatchEvent(new Event('input',{bubbles:true}));
    return true;
  })()`);
  await check('scale',"document.documentElement.style.getPropertyValue('--ui-scale')==='1.15'");
  for(const [i,k] of ['density','sidebarSide','inspectorMode'].entries()){
    const original=await ev("app.userPreferences.get('"+k+"')");
    const target=await ev(`(()=>{
      const b=document.querySelectorAll('.studio-choices')[${i}].querySelector('[aria-pressed=false]');
      b.id='test-${k}';return b.id;
    })()`);
    await click('#'+target);
    const node=i?'document.body':'document.documentElement';
    await check(k,`${node}.dataset.${k}!==${JSON.stringify(original)} && ${node}.dataset.${k}===app.userPreferences.get('${k}')`);
  }
  // Intercept only the download destination. Read the actual blob and import
  // those same bytes through the file input in this temporary browser profile.
  await ev(`(()=>{
    const orig=HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click=function(){
      HTMLAnchorElement.prototype.click=orig;
      window.downloaded=fetch(this.href).then(r=>r.blob());
    };
    return true;
  })()`);
  const footer='#hunger-preferences-modal footer button';
  await click(footer+':nth-of-type(2)');
  await check('export',"(async()=>!!(await window.downloaded)?.size)()");
  await click(footer+':nth-of-type(3)');
  await check('first reset requires confirmation',"app.userPreferences.get('uiScale')===1.15");
  await click(footer+':nth-of-type(3)');
  await check('reset applied',"app.userPreferences.get('uiScale')===1");
  await ev(`(async()=>{
    const dt=new DataTransfer();
    dt.items.add(new File([await downloaded],'prefs.json'));
    const input=q('#hunger-preferences-modal input[type=file]');
    input.files=dt.files;
    input.dispatchEvent(new Event('change',{bubbles:true}));
    return true;
  })()`);
  for(let i=0;i<50 && !await ev("app.userPreferences.get('uiScale')===1.15");i++)await wait(30);
  await check('import',"app.userPreferences.get('uiScale')===1.15");
  for(let i=0;i<2;i++)await click(footer+':nth-of-type(3)');
}

export async function feedback({b,ev,click,check,mode}){
  await ev("(async()=>{(await app._ensureFeedbackDialog()).open();return true})()");
  await check('keyboard outline',`['.fb-select','.fb-textarea'].every(sel=>{
    const el=q(sel);el.focus();const css=getComputedStyle(el);
    return document.activeElement===el && css.outlineStyle==='solid' && parseFloat(css.outlineWidth)>=2;
  })`);
  for(const theme of ['studio-graphite','daylight-studio','blender-classic','obsidian-high-contrast']){
    await ev("document.documentElement.dataset.theme='"+theme+"'");
    for(const selector of ['#fb-submit','#fb-close']){
      const pos=await ev(`(()=>{const r=q('${selector}').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await b.call('Input.dispatchMouseEvent',{type:'mouseMoved',...pos});
      await wait(100);
      const ratio=await ev(`(()=>{
        const el=q('${selector}');
        if(!el.matches(':hover'))return 0;
        const c=getComputedStyle(el);
        function luminance(rgb){
          const v=rgb.match(/[0-9.]+/g).map(Number);
          if(v.length!==3)throw Error('Expected opaque RGB '+rgb);
          const [r,g,b]=v.map(n=>n/255).map(x=>x<=0.04045?x/12.92:((x+.055)/1.055)**2.4);
          return .2126*r+.7152*g+.0722*b;
        }
        const f=luminance(c.color),bg=luminance(c.backgroundColor);
        return (Math.max(f,bg)+.05)/(Math.min(f,bg)+.05);
      })()`);
      console.log(theme,selector,ratio);
      assert.ok(ratio>=4.5,theme+selector);
    }
  }
  await click('#fb-close');
  await ev("document.documentElement.dataset.theme='studio-graphite'");
  if(mode!=='dev')return;
  await ev(`(async()=>{
    const {requestDecision}=await import('/js/ui/decision.js');
    window.answer='pending';
    requestDecision('Decision',{initial:'   ',danger:true}).then(v=>window.answer=v);
    return true;
  })()`);
  await click('#studio-decision .studio-primary');
  await ev("q('#studio-decision input').value='ok';q('#studio-decision form').requestSubmit();true");
  await check('trusted action consumed',"window.answer==='pending' && !!q('#studio-decision')");
  await click('#studio-decision .studio-primary');
  await check('trusted confirmation',"window.answer==='ok'");
}
