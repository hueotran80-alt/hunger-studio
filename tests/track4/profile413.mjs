// Fixed responses through the production browser path, with no API calls.
export async function profile413(id, prompt, resolution) {
  const cp=window.aiCopilot, sm=window.sceneManager, studio=window.studio;
  const select=sm.select, apply=studio.applyProceduralPBR, fetch=window.fetch;
  const metrics={selections:0,selectMs:0,pbrMs:0,requests:[],frames:0,stalls:0,longestMs:0};
  const table = [
    "const root=studio.addGroup('WoodenTable');",
    "studio.addCube({name:'TableTop',width:2,height:.08,depth:1,y:.76,parent:root,color:0x885634});",
    "for(const x of [-.95,.95]) for(const z of [-.45,.45]) studio.addCube({name:'Leg'+x+z,x,y:.36,z,width:.1,height:.72,depth:.1,parent:root,color:0x885634});",
    resolution ? "await studio.applyProceduralPBR(root,{pattern:'wood_grain',resolution:"+resolution+"});" : '',
  ].join('\n');
  const script=id==='table'?table:"studio.getObject('Chair_A').material.color.setHex(0xdc2626);";
  let follow=false;
  cp.show();
  sm.select=function(...args){
    const start=performance.now();metrics.selections++;
    try{return select.apply(this,args)}finally{metrics.selectMs+=performance.now()-start}
  };
  studio.applyProceduralPBR=async function(...args){
    const start=performance.now();
    try{return await apply.apply(this,args)}finally{metrics.pbrMs+=performance.now()-start}
  };
  window.fetch=async function(url,init){
    if(!String(url).endsWith('/api/ai/chat'))return fetch.apply(this,arguments);
    const body=JSON.parse(init.body);
    const sys=body.messages[0].content;
    const lengths={};let current='intro';
    for(const line of sys.split('\n')){
      if(line.startsWith('=== '))current=line.slice(4,29);
      lengths[current]=(lengths[current]||0)+line.length+1;
    }
    metrics.requests.push({chars:sys.length,lengths,skills:cp.lastSkillReport.includedIds});
    const response='Done.\n```javascript\n'+(follow?"studio.getObject('WoodenTable').position.x+=1;":script)+'\n```';
    return Response.json({model:body.model,choices:[{message:{role:'assistant',content:response},finish_reason:'stop'}]});
  };
  const start=performance.now();
  let prev=start, raf=requestAnimationFrame(function tick(){
    const now=performance.now(),delta=now-prev;prev=now;
    metrics.frames++;
    if(delta>50) metrics.stalls++;
    metrics.longestMs=Math.max(metrics.longestMs,delta);
    raf=requestAnimationFrame(tick);
  });
  try{
    const r=await cp.sendPrompt(prompt);
    cancelAnimationFrame(raf);
    metrics.ms=performance.now()-start;
    if(!r.ok || !r.executed) throw Error('Offline fixture failed: '+(r.error||r.executionStatus));
    metrics.fps=1000*metrics.frames/metrics.ms;
    metrics.budget=studio.inspectSceneBudget(sm.rootContainer,{tier:'product'});
    if(id==='table'){
      const top=()=>sm.rootContainer.getObjectByName('TableTop');
      const mat=top().material;
      sm.undo();metrics.undo=!top();sm.redo();metrics.redo=top()?.material===mat;
      follow=true;
      const t=performance.now();
      const edit=await cp.sendPrompt('Move WoodenTable one metre along X.');
      metrics.edit={ok:edit.ok,ms:performance.now()-t,error:String(edit.error||'').slice(0,140),
        moved:Math.abs(top().getWorldPosition(new window.THREE.Vector3()).x-1)<.001, maps:top().material.map===mat.map};
      if(edit.ok&&edit.executed) sm.undo();
      metrics.edit.restored=Math.abs(top().getWorldPosition(new window.THREE.Vector3()).x)<.001;
    }
    return metrics;
  }finally{
    cancelAnimationFrame(raf);window.fetch=fetch;sm.select=select;studio.applyProceduralPBR=apply;
  }
}

// Browser fault injection. An interrupted response must never run a complete
// looking code block, and a previously committed edit must remain undoable.
export async function check413Recovery() {
  const {aiCopilot:cp,sceneManager:sm,fetch:original}=window;
  const tick=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  const panel=document.createElement('div');
  panel.innerHTML='<button><span>One</span></button><label for="fixture-input">Name</label><input id="fixture-input">';
  document.body.append(panel);
  try {
    await tick();
    const [button,label,input]=panel.children;
    const id=button.dataset.agentId;
    button.firstChild.textContent='Two';label.textContent='Changed';
    await tick();
    if(!id||button.dataset.agentId!==id||button.dataset.agentLabel!=='Two'||input.dataset.agentLabel!=='Changed')
      throw Error('Agent control tagging lost updates');
    const snap=()=>JSON.stringify(window.snapshot413());
    const before=snap();
    const frame=obj=>'data: '+JSON.stringify(obj)+'\r\n\r\n';
    const script="Done.\n```javascript\nstudio.getObject('Chair_A').position.x+=4;\n```";
    const first=frame({choices:[{delta:{content:script}}]});
    const end=frame({choices:[{delta:{},finish_reason:'stop'}]})+frame({choices:[],usage:{prompt_tokens:20}})+'data: [DONE]\r\n\r\n';
    let calls=0,mode='cut';
    window.fetch=async function(url){
      if(!String(url).endsWith('/api/ai/chat'))return original.apply(this,arguments);
      calls++;
      if(mode==='move') {
        const target=sm.rootContainer.getObjectByName('Chair_A');
        const agentId=target.userData.agentId;
        const content=JSON.stringify({tool:'object.transform',args:[agentId,{position:[1,0,0]}]});
        mode='cut';
        return Response.json({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]});
      }
      return new Response(first+(mode==='ok'?end:''),{headers:{'Content-Type':'text/event-stream'}});
    };
    const a=await cp.sendPrompt('Move Chair_A four metres along X.');
    if(a.ok||a.errorCode!=='E_STREAM_INCOMPLETE'||calls!==1||snap()!==before)throw Error('Missing stream guard '+a.errorCode);
    mode='ok';
    const b=await cp.sendPrompt('Move Chair_A four metres along X.');
    if(!b.ok||!b.executed||calls!==2||sm.rootContainer.getObjectByName('Chair_A').position.x!==3)throw Error('Next turn failed');
    sm.undo();
    if(snap()!==before)throw Error('Undo after recovery failed');
    await window.agent.scene.tree();
    mode='move';
    const c=await cp.sendPrompt('Move Chair_A to [1,0,0].');
    if(c.ok||!c.partialSideEffects||c.committedTxIds?.length!==1||calls!==4||
      sm.rootContainer.getObjectByName('Chair_A').position.x!==1)
      throw Error('Post-commit disconnect '+JSON.stringify([c.errorCode,c.partialSideEffects,calls,sm.rootContainer.getObjectByName('Chair_A').userData.agentId]));
    sm.undo();
    if(snap()!==before)throw Error('Undo after post-commit disconnect failed');
    return true;
  } finally {window.fetch=original;panel.remove();}
}

// Controlled three-hop exchange. Count the full wire messages on every hop,
// including observation history. Character counts are not provider tokens.
export async function profile413Tools(id,prompt) {
  const {aiCopilot:cp,sceneManager:sm,fetch:original}=window;
  const sizes=[];
  const chair=id==='chair';
  const name=chair?'Chair_A':'Cube_A';
  const before=JSON.stringify(window.snapshot413());
  await window.agent.scene.tree();
  const agentId=sm.rootContainer.getObjectByName(name).userData.agentId;
  const patch=id==='move' ? {position:[1,0,0],relative:true} : {position:[-1.3,.5,0]};
  const edit=chair ? {tool:'material.set',args:[agentId,{baseColor:'#DC2626'}]}
    : {tool:'object.transform',args:[agentId,patch]};
  const steps=[JSON.stringify({tool:'scene.info',args:[agentId]}),JSON.stringify(edit),'Done.'];
  window.fetch=async function(url,init){
    if(!String(url).endsWith('/api/ai/chat'))return original.apply(this,arguments);
    const {messages}=JSON.parse(init.body);
    const sys=messages[0].content;
    if(!sys.includes('LIVE SCENE')||!sys.includes('AGENT TOOL PROTOCOL')||!sys.includes('docs.search'))
      throw Error('missing instructions');
    if(sizes.length&&!messages.at(-1).content.includes('"ok":true'))throw Error('tool failed');
    sizes.push({system:sys.length,total:JSON.stringify(messages).length});
    const content=steps.shift();
    if(!content)throw Error('extra call');
    return Response.json({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]});
  };
  try{
    const r=await cp.sendPrompt(prompt);
    if(!r.ok||r.committedTxIds?.length!==1||sizes.length!==3)throw Error('Tool fixture failed: '+(r.error||r.executionStatus));
    const after=window.snapshot413();
    sm.undo();
    if(JSON.stringify(window.snapshot413())!==before)throw Error('Tool undo failed');
    return {sizes,after};
  } finally {window.fetch=original;}
}
