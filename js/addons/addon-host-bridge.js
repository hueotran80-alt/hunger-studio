import {toast} from '../ui/notices.js';
import {getLang} from '../core/i18n.js';
import {STUDIO_VERSION} from '../core/version.js';
import {sceneAction} from './addon-scene.js';
import {check, jsonBytes, label, SDK_VERSION} from './addon-manifest.js';

// Emit the same standalone script as an asset in Vite and serve it verbatim
// in Python. Only this response may evaluate local add-on code.
const workerURL=new URL('./addon-sandbox-worker.js?no-inline',import.meta.url);
export function checkPolicy(value) {
  const directives=new Map();
  for(const directive of (value||'').split(';')){
    const [key,...parts]=directive.trim().split(/\s+/);
    if(!key)continue;
    check(!directives.has(key),'Duplicate Worker policy','E_SANDBOX');
    directives.set(key,parts.join(' '));
  }
  for(const name of ['default-src','connect-src','worker-src','object-src','base-uri','form-action']){
    check(directives.get(name)==="'none'",'Missing Worker isolation: '+name,'E_SANDBOX');
  }
  check(directives.get('script-src')==="'unsafe-eval'" && !directives.has('script-src-elem'),
    'Unexpected Worker script policy','E_SANDBOX');
}
const fail=(message,code='E_ADDON')=>Object.assign(new Error(message),{code});
const safeMessage=err=>String(err?.message||'Add-on failed').slice(0,300);

export class AddonBridge {
  constructor({app,manifest,storage,row,onFault,openPanel}){
    Object.assign(this,{app,manifest,storage,row,onFault,openPanel});
    this.life=new AbortController();
    this.seq=0;
    this.rates=[];
  }
  async start(){
    const signal=this.life.signal;
    const response=await fetch(workerURL,{cache:'no-store',redirect:'error',signal});
    check(response.ok && /javascript/.test(response.headers.get('content-type')),'Worker unavailable','E_SANDBOX');
    checkPolicy(response.headers.get('content-security-policy'));
    signal.throwIfAborted();
    const worker=this.worker=new Worker(workerURL.href,{name:'studio-addon'});
    const {port1,port2}=new MessageChannel();
    this.port=port1;
    const {id,code,permissions}=this.manifest;
    await new Promise((resolve,reject)=>{
      const stop=()=>reject(signal.reason);
      signal.addEventListener('abort',stop,{once:true});
      worker.onmessage=worker.onmessageerror=port1.onmessageerror=()=>this.fault(fail('Invalid Worker channel'));
      worker.onerror=e=>{e.preventDefault();this.fault(fail('Worker failed to start or run'))};
      port1.onmessage=({data})=>{
        if(data?.ready){
          signal.removeEventListener('abort',stop);
          resolve();
        }else this.receive(data);
      };
      worker.postMessage({code,meta:{addonId:id,language:getLang(),permissions,sdkVersion:SDK_VERSION,studioVersion:STUDIO_VERSION}},[port2]);
    });
    return this.run('activate');
  }

  run(kind,id,params,validate) {
    this.life.signal.throwIfAborted();
    check(!this.current,'Another add-on action is running','E_BUSY');
    const ctrl=new AbortController();
    const request=++this.seq;
    const scene=sceneAction(this.app.commandRegistry,this.manifest,kind,ctrl.signal);
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.fault(fail('Add-on timed out','E_TIMEOUT')),kind==='activate'?5000:20000);
      this.current={request,kind,validate,scene,ctrl,resolve,reject,timer,tail:Promise.resolve(),ended:false};
      try{this.port.postMessage({request,kind,id,params})}catch(err){this.fault(err)}
    });
  }

  async receive(msg){
    if(this.life.signal.aborted)return;
    const op=this.current;
    if(!op || !msg || msg.fatal || op.ended)return this.fault(fail('Invalid or late add-on reply'));
    try{
      if(msg.request===op.request){
        op.ended=true;
        await op.tail;
        if(this.current!==op)return;
        if(op.error)throw op.error;
        if(msg.error)throw fail(safeMessage(msg.error));
        if(op.kind!=='export' && msg.result!==undefined)jsonBytes(msg.result);
        const result=op.validate?op.validate(msg.result):msg.result;
        op.scene.commit();
        this.finish();
        op.resolve(result);
        if(op.panel)this.openPanel(op.panel).catch(err=>this.app.notify(err.message,'error'));
        return;
      }
      check(msg.action===op.request && Number.isSafeInteger(msg.id) && Array.isArray(msg.args),'Invalid add-on request');
      const now=performance.now();
      this.rates=this.rates.filter(t=>now-t<1000);
      check(this.rates.length<60,'Too many requests','E_LIMIT');
      this.rates.push(now);
      jsonBytes(msg.args);
      // Linearize writes and drain fire-and-forget requests before settling.
      op.tail=op.tail.then(async()=>{
        if(this.current!==op)return;
        try{
          if(op.error)throw op.error;
          const result=await this.rpc(op,msg.method,msg.args);
          if(this.current!==op)return;
          if(result!==undefined)jsonBytes(result);
          this.port.postMessage({reply:msg.id,result});
        }catch(err){
          if(this.current!==op)return;
          op.error=err;
          this.port.postMessage({reply:msg.id,error:{code:err.code,message:safeMessage(err)}});
        }
      }).catch(err=>this.fault(err));
    }catch(err){
      if(['E_CONFIRM_REQUIRED','E_CANCELLED','E_TX_CONFLICT','E_BUSY'].includes(err.code)){
        this.finish(err);
      }else this.fault(err);
    }
  }

  async rpc(op,method,args){
    const {permissions,id,contributes}=this.manifest;
    const granted=perm=>check(permissions.includes(perm),'Missing '+perm,'E_PERMISSION');
    const signal=op.ctrl.signal;
    switch(method){
      case 'storage':
        granted('storage:addon');
        return this.storage.kv(this.row,args[0],args[1],args[2],signal);
      case 'scene': {
        const ms=args[2]?.timeoutMs;
        const timer=Number.isInteger(ms)&&ms>0&&ms<=20000 ?
          setTimeout(()=>this.fault(fail('Scene operation timed out','E_TIMEOUT')),ms):null;
        try{return await op.scene.call(...args)}finally{clearTimeout(timer)}
      }
      case 'objects': return op.scene.objects(args[0]);
      case 'transaction': return op.scene.transaction(args[0]);
      case 'open':
        granted('ui:panel');
        check(op.kind==='command' && contributes.panels.some(p=>p.id===args[0]),'Unknown panel','E_PERMISSION');
        op.panel=args[0];
        return;
      case 'toast':
        check(label(args[0],300) && ['info','warn','error','success'].includes(args[1]),'Invalid status');
        toast(id+' · '+args[0],args[1]);
        return;
      case 'log':
        check(['info','warn','error'].includes(args[0]),'Invalid log level');
        console[args[0]]('[Add-on]',id,JSON.stringify(args.slice(1)).slice(0,500));
        return;
      default: throw fail('Unknown add-on operation','E_PERMISSION');
    }
  }

  finish(err){
    const op=this.current;
    if(!op)return;
    this.current=null;
    clearTimeout(op.timer);
    if(err){
      op.ctrl.abort(err);
      try{op.scene.rollback()}finally{op.reject(err)}
    }
  }
  fault(err){
    if(this.life.signal.aborted)return;
    this.stop(err);
    this.onFault(err);
  }
  stop(reason=fail('Add-on disabled','E_CANCELLED')){
    if(this.life.signal.aborted)return;
    const graceful=!this.current && !arguments.length && this.port;
    let resolveStop;
    const stopped=new Promise(resolve=>{resolveStop=resolve});
    this.life.abort(reason);
    try{this.finish(reason)}finally{
      const close=()=>{
        clearTimeout(timer);
        this.worker?.terminate();
        this.port?.close();
        this.port=this.worker=null;
        resolveStop();
      };
      const timer=graceful?setTimeout(close,1500):null;
      if(graceful){
        this.port.onmessage=close;
        this.port.postMessage({request:++this.seq,kind:'deactivate'});
      }else close();
    }
    return stopped;
  }
}
