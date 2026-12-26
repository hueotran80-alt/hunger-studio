import {check, jsonBytes, label, record} from './addon-manifest.js';
import {requestDecision} from '../ui/decision.js';
import {getLang} from '../core/i18n.js';

// Public MCP tools include Cloud, UI, code execution and rendering. Never derive
// an add-on capability from "public" or "readOnly" alone.
const read=['scene.tree','scene.find','scene.info'];
const write=['object.create','object.transform','scene.rename'];
const destructive=['scene.delete','scene.clear'];
const allow=(ok)=>check(ok,'Operation not granted to this add-on','E_PERMISSION');

export function sceneAction(registry,manifest,kind,signal) {
  const tx=registry.txManager;
  const has=p=>manifest.permissions.includes(p);
  const interactive=kind==='command' || kind==='action';
  const canWrite=interactive && has('scene:write');
  const canDestroy=canWrite && has('scene:destructive');
  const allowedTools=new Set([
    ...(has('scene:read')?read:[]), ...(canWrite?write:[]), ...(canDestroy?destructive:[]),
  ]);
  const ctx={caller:'addon',allowedTools,allowDestructive:canDestroy,readOnly:!canWrite,signal,
    sessionToken:Symbol(),ownerToken:Symbol(),sceneEpoch:registry.sceneManager?._sceneEpoch};
  let root, name=manifest.name, calls=0;
  function active() {
    signal.throwIfAborted();
    check(registry.sceneManager?._sceneEpoch===ctx.sceneEpoch && tx===registry.txManager &&
      (!root || tx.stack[0]===root),'The scene or transaction changed','E_CANCELLED');
  }
  function rollback(){
    if(!root || tx.stack[0]!==root)return;
    while(tx.open && tx.stack[0]===root && tx.current.ownerToken===ctx.ownerToken)tx.rollback(tx.current.txId);
  }
  async function call(id,args=[],opts={}) {
    active();
    allow(allowedTools.has(id));
    const tool=registry.getTool(id);
    allow(tool?.public && tool.source==='agent' && !tool.externalSideEffect && tool.readOnly===read.includes(id));
    check(Array.isArray(args) && record(opts) && Object.keys(opts).every(k=>k==='timeoutMs'),'Invalid scene request');
    check(++calls<=120,'Too many scene calls','E_LIMIT');
    if(opts.timeoutMs!==undefined)check(Number.isInteger(opts.timeoutMs) && opts.timeoutMs>0 && opts.timeoutMs<=20000,'Invalid timeout');
    if(!tool.readOnly && !root){
      check(tx && !tx.open,'A scene edit is in progress','E_TX_CONFLICT');
      root=tx.begin(name,{...ctx,explicit:true});
    }
    const destructiveCall=destructive.includes(id);
    if(destructiveCall){
      allow(tool.destructive && (id==='scene.clear'?args.length===0:args.length===1 && typeof args[0]==='string'));
    }
    const confirmFn=async()=>{
      allow(destructiveCall);
      const target=id==='scene.delete'?registry.agent?._identityLookup?.get(args[0]):null;
      if(id==='scene.delete' && !target)return false;
      const vi=getLang()==='vi';
      const question=target ? (vi?'Xoá đối tượng ':'Delete object ')+target.name+' ('+args[0]+')?' :
        vi?'Xoá toàn bộ cảnh?':'Delete the entire scene?';
      const ok=await requestDecision(manifest.id+' · '+question,{danger:true,signal});
      active();
      return ok===true && (!target || registry.agent._identityLookup.get(args[0])===target);
    };
    const result=await registry.invokeTool(id,args,{...ctx,confirmFn,timeoutMs:opts.timeoutMs});
    active();
    if(!result?.ok)throw Object.assign(new Error(result?.error?.message || 'Scene operation failed'),{code:result?.error?.code||'E_TOOL'});
    // Agent DTOs contain optional fields (e.g. roughness on unlit materials).
    // Omit absent properties at the same JSON boundary as the external API.
    return result.data==null ? result.data : JSON.parse(JSON.stringify(result.data));
  }
  return {
    call,rollback,
    transaction(text){
      active();allow(canWrite);
      check(!root && label(text),'Start a named batch before the first edit');
      name=manifest.name+' · '+text;
    },
    async objects(selected){
      const tree=await call('scene.tree',[{includeDetails:true,depth:128}]);
      // Match Studio's object inventory. Detailed tool trees also contain
      // child geometry used to visualize controls and cameras.
      const visible=new Set(registry.sceneManager.getAllObjects().map(o=>o.uuid));
      const rows=[], stack=[...tree].reverse();
      while(stack.length){
        const {children,...item}=stack.pop();
        if(visible.has(item.uuid) && (!selected || item.selected))rows.push(item);
        if(children)for(let i=children.length-1;i>=0;i--)stack.push(children[i]);
      }
      jsonBytes(rows);
      return rows;
    },
    commit(){
      active();
      if(root){
        check(tx.current===root,'Unfinished nested edit','E_TX_CONFLICT');
        tx.commit(root.txId);
      }
    },
  };
}
