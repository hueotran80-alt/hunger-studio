// Run the same checks on the clean page first, then serve one faulty response at a time.
export const extraMutants=[
  ['modal host','js/ui/notices.js','if (viewport.parentNode !== host) host.append(viewport);',
    'if (viewport.parentNode !== document.body) document.body.append(viewport);',async()=>{
      const dialog=document.createElement('dialog');
      document.body.append(dialog);
      dialog.showModal();
      app.notify('Modal notice');
      const close=document.querySelector('.studio-toast button');
      const r=close.getBoundingClientRect();
      const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===close;
      close.click();dialog.close();dialog.remove();
      return hit;
    }],
  ['decision trust','js/ui/decision.js','if (danger && !approved) return;','',async()=>{
    const {requestDecision}=await import('/js/ui/decision.js');
    const value=requestDecision('Danger',{danger:true});
    const modal=document.querySelector('#studio-decision');
    modal.querySelector('.studio-primary').click();
    modal.querySelector('button').click();
    return await value===null;
  }],
  ['share singleton','js/app.js','this.shareDialog ??= new ShareDialog','this.shareDialog = new ShareDialog',async()=>{
    const [a,b]=await Promise.all([app._ensureShareDialog(),app._ensureShareDialog()]);
    return !!a && a===b;
  }],
  ['video singleton','js/app.js','this.videoRenderManager ??= new VideoRenderManager','this.videoRenderManager = new VideoRenderManager',async()=>{
    const [a,b]=await Promise.all([app._ensureVideoRenderManager(),app._ensureVideoRenderManager()]);
    return !!a && a===b;
  }],
  ['feedback focus','js/ui/feedback-dialog.js','outline: 2px solid var(--accent-primary);','outline: none;',async()=>{
    const feedback=await app._ensureFeedbackDialog();
    feedback.open();
    const message=document.querySelector('#fb-message');
    await new Promise(requestAnimationFrame);
    message.focus();
    if(document.activeElement!==message || !message.matches(':focus'))throw Error('Focus blocked by '+document.activeElement.outerHTML.slice(0,120));
    const focused=getComputedStyle(message).outlineStyle==='solid' && parseFloat(getComputedStyle(message).outlineWidth)>=2;
    feedback.close();
    return focused;
  }],
  ['motion invalidation','js/ui/mocap-ui.js','    this._sourceEpoch++;','',async()=>{
    const ui=app.mocapUI;
    const old=ui._trackInBrowser;
    let finish;
    ui._trackInBrowser=()=>new Promise(r=>finish=r);
    try{
      const operation=ui.runTracking();
      document.querySelector('#btn-mocap-cancel').click();
      finish({frameCount:1,fps:30,duration:1});
      const accepted=await operation;
      return !accepted && !ui.mocapData;
    }finally{ui._trackInBrowser=old}
  }],
];
