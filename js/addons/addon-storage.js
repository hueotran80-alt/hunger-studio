import {check,jsonBytes} from './addon-manifest.js';

const hint='hunger_addons_enabled_v1';
export async function openStorage() {
  const db=await new Promise((resolve,reject)=>{
    const req=indexedDB.open('hunger_addons_db_v1',1);
    req.onupgradeneeded=()=>req.result.createObjectStore('addons',{keyPath:'id'});
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
  db.onversionchange=()=>db.close();
  function access(id,mode,fn,signal) {
    return new Promise((resolve,reject)=>{
      signal?.throwIfAborted();
      const tx=db.transaction('addons',mode);
      const store=tx.objectStore('addons');
      const req=id?store.get(id):store.getAll();
      const abort=()=>{try{tx.abort()}catch{}};
      signal?.addEventListener('abort',abort,{once:true});
      let value,err;
      req.onsuccess=()=>{
        try{
          signal?.throwIfAborted();
          value=fn(req.result,store);
        }catch(e){err=e;abort()}
      };
      tx.onabort=tx.oncomplete=e=>{
        signal?.removeEventListener('abort',abort);
        if(e.type==='abort')reject(err || signal?.reason || tx.error);
        else resolve(value);
      };
    });
  }
  const list=()=>access(null,'readonly',rows=>rows);
  async function save(id,token,change) {
    const result=await access(id,'readwrite',(row,store)=>{
      check(row?.token===token, 'Add-on changed in another tab. Reload Studio.', 'E_STALE');
      const next=change(row);
      if(next)store.put(next);
      else store.delete(id);
      return next;
    });
    // Only an optimization. Trust enabled state and code exclusively from IndexedDB.
    try {
      if((await list()).some(row=>row.enabled)) localStorage.setItem(hint,'1');
      else localStorage.removeItem(hint);
    } catch { /* Storage privacy settings may require manual activation on reload. */ }
    return result;
  }
  function kv({id,token},method,key,value,signal) {
    check(['get','set','remove','clear'].includes(method),'Unknown storage operation');
    if(method!=='clear')check(typeof key==='string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(key) &&
      !['__proto__','constructor','prototype'].includes(key),'Invalid storage key');
    return access(id,method==='get'?'readonly':'readwrite',(row,store)=>{
      check(row && row.token===token,'Add-on has been removed','E_STALE');
      if(method==='get')return Object.hasOwn(row.values,key)?row.values[key]:undefined;
      if(method==='set')row.values[key]=value;
      if(method==='remove')delete row.values[key];
      if(method==='clear')row.values={};
      jsonBytes(row.values,1024*1024);
      store.put(row);
    },signal);
  }
  return {list,save,kv,close:()=>db.close()};
}
