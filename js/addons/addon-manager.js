import {AddonBridge} from './addon-host-bridge.js';
import {attach} from './addon-contributions.js';
import {check,readPackage,validateManifest} from './addon-manifest.js';
import {openStorage} from './addon-storage.js';
import {toast} from '../ui/notices.js';
import {getLang} from '../core/i18n.js';
import {requestDecision} from '../ui/decision.js';

const sample=new URL('../../addons/examples/grid-array-auditor.wbs-addon.json?no-inline',import.meta.url);
export const MAX_ACTIVE_ADDONS=4;
export function safeMode(search=location.search){
  const query=new URLSearchParams(search);
  return query.get('addons')==='off'||query.get('safemode')==='1';
}

export class AddonManager {
  constructor(app,storage){
    this.app=app;
    this.storage=storage;
    this.rows=new Map();
    this.sessions=new Map();
    this.listeners=new Set();
    this.queues=new Map();
    this.snapshot=[];
  }
  subscribe=fn=>{this.listeners.add(fn); return ()=>this.listeners.delete(fn)};
  getSnapshot=()=>this.snapshot;
  update(){
    this.snapshot=[...this.rows.values()].map(({id,manifest,error,enabled})=>({
      id,name:manifest.name,author:manifest.author,version:manifest.version,permissions:[...manifest.permissions],
      status:this.sessions.get(id)?.status || (error?'faulted':'disabled'),error,enabled,
    }));
    for(const fn of this.listeners)fn();
  }

  // Serialize durable changes for each ID. Revocation itself never waits for I/O.
  persist(id,fn){
    const row=this.rows.get(id);
    const queued=this.queues.get(id) || Promise.resolve();
    const result=queued.catch(()=>{}).then(async()=>{
      const saved=await this.storage.save(id,row?.token,fn);
      if(saved)this.rows.set(id,saved);
      else this.rows.delete(id);
      this.update();
    });
    this.queues.set(id,result);
    const clear=()=>{if(this.queues.get(id)===result)this.queues.delete(id)};
    result.then(clear,clear);
    return result;
  }
  async install(file){
    if(!file){
      const response=await fetch(sample);
      check(response.ok,'Sample not available');
      file=await response.blob();
    }
    const {manifest,warnings}=await readPackage(file);
    const {id}=manifest;
    check(!this.rows.has(id) && !this.queues.has(id),'Uninstall the existing package first','E_DUPLICATE');
    check(this.rows.size<64,'Too many packages','E_LIMIT');
    await this.persist(id,()=>({id,token:crypto.randomUUID(),manifest,enabled:false,error:'',values:{}}));
    if(warnings.length)toast('Unknown fields · '+warnings.join(', ').slice(0,150),'warning');
    return id;
  }
  release(id,reason){
    const session=this.sessions.get(id);
    if(!session)return;
    this.sessions.delete(id);
    clearTimeout(session.timer);
    const stopped=reason?session.bridge.stop(reason):session.bridge.stop();
    for(const dispose of session.disposers.reverse()){
      try{dispose()}catch(err){console.error('Add-on cleanup',err)}
    }
    session.disposers.length=0;
    this.update();
    return stopped;
  }
  async fault(session,err){
    const {id}=session.manifest;
    if(this.sessions.get(id)!==session)return;
    this.release(id,err);
    const error=String(err?.message||'Add-on failed').slice(0,300);
    toast(id+' · '+error,'error');
    await this.persist(id,row=>({...row,enabled:false,error}));
  }
  async enable(id){
    const row=this.rows.get(id);
    check(row && !this.queues.has(id),'Add-on is unavailable','E_BUSY');
    check(!this.sessions.has(id) && this.sessions.size<MAX_ACTIVE_ADDONS,'Up to four active add-ons','E_LIMIT');
    const manifest=validateManifest(row.manifest);
    check(id===manifest.id,'Invalid package identity');
    const session={manifest,disposers:[],panelId:0,status:'activating'};
    const bridge=session.bridge=new AddonBridge({
      manifest,row,storage:this.storage,app:this.app,
      onFault:err=>this.fault(session,err).catch(e=>toast(e.message,'error')),
      openPanel:key=>this.app.commandRegistry.openPanel('addon.'+id+'.'+key),
    });
    this.sessions.set(id,session);
    this.update();
    try{
      const reg=this.app.commandRegistry;
      if(manifest.permissions.some(p=>p.startsWith('scene:'))){
        if(!reg?.agent && this.app.currentWorkspace!=='motion'){
          await this.app._ensureAdvancedSubsystems?.();
          bridge.life.signal.throwIfAborted();
        }
        check(reg?.agent && reg.txManager && reg.getTool('scene.tree')?.public && reg.getTool('object.create')?.public,
          'Scene tools unavailable. Reopen Studio.','E_NOT_READY');
      }
      session.timer=setTimeout(()=>bridge.fault(Object.assign(new Error('Activation timed out'),{code:'E_TIMEOUT'})),5000);
      const handlers=await bridge.start();
      clearTimeout(session.timer);
      bridge.life.signal.throwIfAborted();
      attach(this.app,session,handlers);
      if(!row.enabled || row.error)await this.persist(id,r=>({...r,enabled:true,error:''}));
      bridge.life.signal.throwIfAborted();
      session.status='active';
      this.update();
    }catch(err){
      await this.fault(session,err);
      await this.queues.get(id);
      throw err;
    }
  }
  async disable(id){
    await Promise.all([this.release(id),this.persist(id,r=>({...r,enabled:false,error:''}))]);
  }
  async uninstall(id){
    await Promise.all([this.release(id),this.persist(id,()=>null)]);
  }
  async reload(id){
    await this.disable(id);
    await this.enable(id);
  }
  async hydrate(){
    if(this.hydrated || safeMode() || this.app.currentWorkspace==='motion')return;
    this.hydrated=true;
    for(const row of [...this.rows.values()]){
      if(!row.enabled || row.error || row!==this.rows.get(row.id) || this.sessions.has(row.id) || this.queues.has(row.id))continue;
      try{await this.enable(row.id)}
      catch(err){if(err.code!=='E_CANCELLED')toast(err.message,'error')}
    }
  }
  async decide(id,action){
    const row=this.rows.get(id);
    check(row && ['enable','disable','reload','uninstall'].includes(action),'Invalid action');
    if(action==='reload')check(this.sessions.get(id)?.status==='active','Add-on is not active');
    if(action==='enable'||action==='uninstall'){
      const vi=getLang()==='vi';
      const question=action==='enable'?
        (vi?'Chỉ bật mã bạn tin cậy. Tự chạy lại khi mở Studio.':'Trust this code and run it automatically on startup?')+
          '\n'+row.manifest.permissions.join(', '):
        vi?'Gỡ tiện ích và xoá dữ liệu của nó?':'Remove this add-on and its data?';
      if(!await requestDecision(row.manifest.name+' · '+id+'\n'+question,{danger:true}))return;
      check(row===this.rows.get(id),'Package changed. Review it again.','E_STALE');
    }
    return this[action](id);
  }
}

export async function createAddonManager(app){
  const storage=await openStorage();
  const manager=new AddonManager(app,storage);
  for(const row of await storage.list()){
    try{
      row.manifest=validateManifest(row.manifest);
      check(row.id===row.manifest.id,'Invalid package identity');
    }catch(err){
      row.enabled=false;
      row.error=err.message;
      row.manifest={id:row.id,name:row.id,permissions:[]};
    }
    manager.rows.set(row.id,row);
  }
  manager.update();
  return manager;
}
