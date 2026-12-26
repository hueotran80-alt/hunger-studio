// Standalone classic worker. No module imports or host handles. All authority
// lives in the host, which treats even a well formed worker reply as untrusted.
'use strict';
self.addEventListener('message', function bootstrap(event) {
  const port=event.ports[0];
  const send=port.postMessage.bind(port);
  const {code,meta}=event.data;
  const deny=()=>{throw Object.assign(new Error('Unavailable in add-ons'),{code:'E_SANDBOX'})};
  // Also remove ambient getters from the worker's prototype chain.
  for(const name of [
    'fetch','XMLHttpRequest','WebSocket','WebSocketStream','EventSource','WebTransport',
    'Worker','SharedWorker','importScripts','indexedDB','caches','cookieStore','BroadcastChannel',
    'MessageChannel','MessagePort','navigator','location','FileReader','FileReaderSync',
    'postMessage','showDirectoryPicker','showOpenFilePicker','showSaveFilePicker',
    'reportError','SharedArrayBuffer','webkitRequestFileSystem','webkitResolveLocalFileSystemURL'
  ]){
    for(let p=self;p && p!==Object.prototype;p=Object.getPrototypeOf(p)){
      if(p===self || Object.hasOwn(p,name))Object.defineProperty(p,name,{get:deny,configurable:false});
    }
  }

  // Bound both payload and queued calls before cloning into Studio.
  const encode=new TextEncoder();
  const stringify=JSON.stringify, parse=JSON.parse, finite=Number.isFinite;
  const array=Array.isArray, proto=Object.getPrototypeOf;
  function json(value) {
    let count=0, chars=0;
    const text=stringify(value,(key,v)=>{
      chars+=key.length+(typeof v==='string'?v.length:0);
      if(++count>500000 || chars>8388608)throw Error('Payload is too large');
      if(v===null || typeof v==='string' || typeof v==='boolean' || finite(v) ||
        (typeof v==='object' && (array(v)||proto(v)===Object.prototype)))return v;
      throw Error('Expected JSON data');
    });
    if(encode.encode(text).length>8388608)throw Error('Payload is too large');
    return parse(text);
  }
  function file({filename='scene',content}) {
    if(typeof filename!=='string'||filename.length>255)throw Error('Invalid filename');
    if(typeof content==='string' && encode.encode(content).length<=16777216)return {filename,content};
    if(content instanceof Uint8Array && content.byteLength<=33554432)return {filename,content:content.slice()};
    throw Error('Invalid file data');
  }
  const handlers=new Map(), pending=new Map();
  let seq=0, action=0, installing=true, deactivate;
  function rpc(method,...args) {
    if(!action)return Promise.reject(new Error('No active add-on request'));
    if(pending.size>=60)return Promise.reject(new Error('Too many pending requests'));
    const id=++seq;
    return new Promise((resolve,reject)=>{
      pending.set(id,{resolve,reject});
      try{send({action,id,method,args:json(args)})}
      catch(err){pending.delete(id); reject(err)}
    });
  }
  const bind=kind=>(id,fn)=>{
    const key=kind+':'+id;
    if(!installing || handlers.has(key) || (kind==='panel'?
      typeof fn?.render!=='function' || typeof fn?.onAction!=='function' : typeof fn!=='function')){
      throw new Error('Invalid handler '+key);
    }
    handlers.set(key,fn);
    return ()=>handlers.delete(key);
  };
  const call=(id,args=[],opts={})=>rpc('scene',id,args,opts);
  let batch;
  function transaction(label,fn) {
    if(batch)throw Error('One transaction per action');
    // Keep the complete transaction in scope even if the handler catches its
    // rejection or returns without awaiting it.
    batch=rpc('transaction',label).then(()=>fn());
    batch.catch(()=>{});
    return batch;
  }
  const sdk=Object.freeze({
    ...meta,permissions:Object.freeze(meta.permissions),
    scene:Object.freeze({
      call,getSelection:()=>rpc('objects',true),listObjects:()=>rpc('objects',false),
      transaction,
      batch:(label,operations)=>transaction(label,async()=>{
        const result=[];
        for(const {tool,args} of operations)result.push(await call(tool,args));
        return result;
      }),
    }),
    commands:Object.freeze({handle:bind('command')}),
    panels:Object.freeze({handle:bind('panel'),open:id=>rpc('open',id)}),
    exporters:Object.freeze({handle:bind('export')}),
    storage:Object.freeze(Object.fromEntries(['get','set','remove','clear'].map(k=>[k,(...args)=>rpc('storage',k,...args)]))),
    ui:Object.freeze({toast:(message,level='info')=>rpc('toast',message,level)}),
    log:Object.freeze(Object.fromEntries(['info','warn','error'].map(k=>[k,(...args)=>rpc('log',k,...args)]))),
  });
  port.onmessage=async ({data})=>{
    if(data.reply){
      const cb=pending.get(data.reply);
      pending.delete(data.reply);
      if(data.error)cb?.reject(Object.assign(new Error(data.error.message),data.error));
      else cb?.resolve(data.result);
      return;
    }
    const {request,kind,id,params}=data;
    action=request;
    batch=null;
    try{
      let result;
      if(kind==='activate'){
        const program=new Function('"use strict";\n'+code+'\n;return {activate,deactivate:typeof deactivate==="function"?deactivate:null};')();
        deactivate=program.deactivate;
        await program.activate(sdk);
        installing=false;
        result=[...handlers.keys()];
      }else if(kind==='deactivate'){
        await deactivate?.();
      }else if(kind==='render'){
        result=await handlers.get('panel:'+id).render(params);
      }else if(kind==='action'){
        result=await handlers.get('panel:'+id).onAction(params.action,params.values);
      }else if(kind==='command'){
        result=await handlers.get('command:'+id)();
      }else if(kind==='export'){
        result=await handlers.get('export:'+id)(params);
      }else throw new Error('Unknown request');
      if(batch)await batch;
      if(kind==='export')result=file(result);
      else if(result!==undefined)result=json(result);
      send({request,result});
    }catch(err){
      send({request,error:{code:String(err?.code||'E_ADDON'),message:String(err?.message||err).slice(0,300)}});
    }finally{action=0}
  };
  self.onunhandledrejection=e=>{ e.preventDefault(); send({fatal:'Uncaught add-on promise rejection'}) };
  send({ready:true});
},{once:true});
