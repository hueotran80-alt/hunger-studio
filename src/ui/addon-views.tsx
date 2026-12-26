import {useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {mountPanel} from './panel-host';

type Entry={id:string; name:string; author:string;version:string;permissions:string[];status:string;error?:string;enabled:boolean};
export type Manager={
  getSnapshot:()=>Entry[];
  subscribe:(listener:()=>void)=>()=>void;
  install:(file?:File)=>Promise<string>;
  decide:(id:string,action:string)=>Promise<void>;
};
const vocabulary:Record<string,[string,string]>={
  active:['Enabled','Đang bật'],disabled:['Off','Đã tắt'],activating:['Starting…','Đang bật…'],faulted:['Stopped','Có lỗi'],
  enable:['Enable','Bật'],disable:['Disable','Tắt'],reload:['Reload','Nạp lại'],uninstall:['Uninstall','Gỡ cài đặt'],
  'scene:read':['Read scene','Đọc cảnh'],'scene:write':['Edit scene','Sửa cảnh'],
  'scene:destructive':['Delete with confirmation','Xoá có xác nhận'],'ui:panel':['Show panels','Mở bảng'],
  'exporters:register':['Export files','Xuất tệp'],'storage:addon':['Save settings','Lưu cấu hình'],
  'commands:register':['Add commands','Thêm lệnh']
};
function AddonList({manager,vi}:{manager:Manager;vi:boolean}){
  const rows=useSyncExternalStore(manager.subscribe,manager.getSnapshot);
  const input=useRef<HTMLInputElement>(null);
  const [error,report]=useState('');
  const [busy,setBusy]=useState('');
  const term=(key:string)=>vocabulary[key]?.[vi?1:0]||key;
  const run=async(key:string,task:()=>Promise<unknown>)=>{
    setBusy(key);
    report('');
    try{await task()}catch(e){report(String(e))}finally{setBusy('')}
  };
  return <div className="addon-list">
    <div className="addon-tools">
      <input hidden ref={input} type="file" accept=".wbs-addon.json,application/json" onChange={e=>{
        const f=e.target.files?.[0];e.target.value='';
        if(f)void run('install',()=>manager.install(f));
      }}/>
      <button className="studio-primary" disabled={!!busy} onClick={()=>input.current?.click()}>{vi?'Cài từ tệp…':'Install from file…'}</button>
      <button data-addon-example disabled={!!busy} onClick={()=>run('install',()=>manager.install())}>{vi?'Cài ví dụ Grid Array':'Install Grid Array example'}</button>
    </div>
    <p>{vi?'Chọn tệp .wbs-addon.json đáng tin cậy. Tiện ích đã bật tự chạy khi mở Studio.':'Choose a trusted .wbs-addon.json file. Enabled add-ons start automatically in Studio.'}</p>
    {error&&<div role="alert">{error}</div>}
    {!rows.length&&<p>{vi?'Chưa có tiện ích nào.':'No add-ons installed.'}</p>}
    {rows.map(r=>{
      const active=r.status==='active', running=active||r.status==='activating';
      return <article key={r.id} data-addon={r.id} data-status={r.status}>
        <div className="addon-heading"><strong>{r.name}</strong><span>{term(r.status)}</span></div>
        <small>{[r.author,r.version,r.id].filter(Boolean).join(' · ')}</small>
        <p>{r.permissions.map(term).join(' · ')}</p>
        {r.error&&<div role="alert">{r.error}</div>}
        <div className="addon-tools">
          {[running?'disable':'enable',...(active?['reload']:[]),...(!running&&r.enabled?['disable']:[]),'uninstall'].map(action=>
            <button key={action} data-addon-action={action} className={action==='enable'?'studio-primary':''}
              disabled={!!busy && !(busy===r.id && action==='disable' && r.status==='activating')}
              onClick={()=>run(r.id,()=>manager.decide(r.id,action))}>{term(action)}</button>)}
        </div>
      </article>
    })}
    <small>{vi?'Khởi động an toàn':'Safe startup'} · ?addons=off</small>
  </div>;
}

export function AddonTab({load,vi}:{load:()=>Promise<Manager>;vi:boolean}){
  const [manager,setManager]=useState<Manager>();
  const [error,report]=useState('');
  useEffect(()=>{
    let live=true;
    load().then(v=>{if(live)setManager(v)},e=>{if(live)report(String(e))});
    return ()=>{live=false};
  },[load]);
  if(error)return <div role="alert">{error}</div>;
  return manager?<AddonList manager={manager} vi={vi}/>:<p role="status">{vi?'Đang tải…':'Loading…'}</p>;
}

type Value=number|string|boolean;
type Field={type:string;label:string;id?:string;value:Value;min?:number;max?:number;step?:number;
  maxLength?:number;options?:{label:string;value:string}[];variant?:string;actionId?:string};
type Action=(action:string,values:Record<string,Value>)=>Promise<Field[]|undefined>;
function Panel({title,initial,action,close}:{title:string;initial:Field[];action:Action;close:()=>void}){
  const [fields,setFields]=useState(initial);
  const [busy,setBusy]=useState(false);
  const [error,report]=useState('');
  const vi=document.documentElement.lang==='vi';
  async function perform(id:string){
    if(busy)return;
    const form=formRef.current;
    if(!form?.reportValidity())return;
    setBusy(true); report('');
    try{
      const values=Object.fromEntries(fields.filter(f=>f.id && !['stat','section','divider','button'].includes(f.type)).map(f=>[f.id,f.value]));
      const next=await action(id,values);
      if(next)setFields(next);
    }catch(e){report(String(e))}finally{setBusy(false)}
  }
  const formRef=useRef<HTMLFormElement>(null);
  return <section className="studio-sheet addon-sheet" role="dialog" aria-label={title}>
    <header><h2>{title}</h2><button onClick={close} aria-label={vi?'Đóng':'Close'}>×</button></header>
    <form ref={formRef} onSubmit={e=>e.preventDefault()} aria-busy={busy}>
      {fields.map((f,i)=>{
        const key=f.type==='button'?f.actionId:f.id;
        const update=(value:Value)=>setFields(prev=>prev.map((item,j)=>i===j?{...item,value}:item));
        if(f.type==='section')return <h3 key={i}>{f.label}</h3>;
        if(f.type==='stat')return <div key={i} className="addon-field"><span>{f.label}</span><output>{f.value}</output></div>;
        if(f.type==='divider')return <hr key={i}/>;
        if(f.type==='button')return <button key={key} type="button" disabled={busy} data-addon-command={f.actionId}
          className={f.variant==='primary'?'studio-primary':''} data-variant={f.variant} onClick={()=>perform(f.actionId!)}>{f.label}</button>;
        return <label key={key} className="addon-field"><span>{f.label}</span>
          {f.type==='select'?<select value={String(f.value)} disabled={busy} onChange={e=>update(e.target.value)}>
            {f.options!.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select>:
            f.type==='toggle'?<input type="checkbox" disabled={busy} checked={Boolean(f.value)} onChange={e=>update(e.target.checked)}/>:
            <input name={f.id} type={f.type==='slider'?'range':f.type} value={String(f.value)} disabled={busy}
              min={f.min} max={f.max} step={f.step} maxLength={f.maxLength} required={f.type==='number'}
              onChange={e=>update(['number','slider'].includes(f.type)&&e.target.value!==''?e.target.valueAsNumber:e.target.value)}/>}
          {f.type==='slider'&&<output>{f.value}</output>}
        </label>
      })}
      {error&&<div role="alert">{error}</div>}
    </form>
  </section>;
}

export function mountAddonPanel(title:string,initial:Field[],action:Action,close:()=>void){
  const panel=document.createElement('div');
  panel.className='addon-overlay';
  const root=createRoot(panel);
  flushSync(()=>root.render(<Panel {...{title,initial,action,close}}/>));
  const release=mountPanel(panel,close);
  return ()=>{release();root.unmount();panel.remove()};
}
