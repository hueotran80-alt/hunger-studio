import {AddonTab,type Manager} from './addon-views';
export {mountAddonPanel} from './addon-views';
import {useEffect,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {FocusScope} from '@radix-ui/react-focus-scope';
import * as Tabs from '@radix-ui/react-tabs';
import {createStore,useStore} from 'zustand';

type Settings = {theme:string; density:string; uiScale:number; sidebarSide:string; inspectorMode:string; navigationPreset:string; quickFavorites:string[]};
interface Preferences {
  getAll():Settings;
  update(change:Partial<Settings>):void;
  onChange(fn:()=>void):()=>void;
  toggleQuickFavorite(id:string):void;
  getEffectiveKeybinding(id:string):string;
  checkKeybindingConflict(id:string,key:string):{conflictActionId:string}|null;
  setKeybinding(id:string,key:string):void;
  resetKeybinding(id:string):void;
  exportJSON():string;
  importJSON(src:string):Settings;
  reset():Settings;
}
type Common={prefs:Preferences; vi:boolean; t:(key:string,fallback:string)=>string};
type PrefProps=Common & {
  loadAddons?:()=>Promise<Manager>; tab:string; themes:string[]; densities:string[]; presets:string[];
  actions:Record<string,string>; combo:(e:KeyboardEvent)=>string;
  isReserved?:(combo:string)=>boolean; formatCombo?:(combo:string)=>string;
  navigate:(preset:string)=>void; language:(lang:string)=>void
};
type Command={id:string;category:string;shortcut:string};
type PaletteProps=Common & {favorites:boolean; search:(q:string)=>Command[];
  label:(cmd:Command)=>string; run:(cmd:Command)=>void; subscribe:(fn:()=>void)=>()=>void};
type Close=()=>void;

// One temporary root for an open surface. React never owns the workspace canvas.
function mount(view:(close:Close)=>ReactNode,onDismiss:Close){
  const host=document.createElement('div');
  document.body.append(host);
  const root=createRoot(host);
  const trigger=document.activeElement;
  let closed=false;
  function close(){
    if(closed)return;
    closed=true;
    root.unmount();
    host.remove();
    onDismiss();
    if(trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({preventScroll:true});
  }
  flushSync(()=>root.render(view(close)));
  return close;
}
function Frame({id,title,close,children}:{id:string;title:string;close:Close;children:ReactNode}){
  const ref=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLInputElement>(':scope > input[type=search]')?.focus();
    return ()=>dialog.close();
  },[]);
  return <FocusScope asChild loop trapped onMountAutoFocus={e=>e.preventDefault()} onUnmountAutoFocus={e=>e.preventDefault()}>
    <dialog id={id} className="studio-sheet" ref={ref} aria-labelledby={id+'-title'}
      onCancel={e=>{e.preventDefault();close()}}
      onClick={e=>{
        if(e.target!==e.currentTarget)return;
        const r=e.currentTarget.getBoundingClientRect();
        if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close();
      }}>
      <header><h2 id={id+'-title'}>{title}</h2><button aria-label={document.documentElement.lang === 'vi' ? 'Đóng' : 'Close'} onClick={close} className="studio-x">×</button></header>
      {children}
    </dialog>
  </FocusScope>
}
function usePreferences(prefs:Preferences){
  const [store]=useState(()=>createStore<Settings>(()=>prefs.getAll()));
  useEffect(()=>{
    const sync=()=>store.setState(prefs.getAll(),true);
    const off=prefs.onChange(sync);
    sync();
    return off;
  },[prefs,store]);
  return useStore(store);
}
function Choices({title,options,value,change}:{title:string;options:string[][];value:string;change:(id:string)=>void}){
  return <div className="studio-setting"><span>{title}</span>
    <div className="studio-choices" role="group" aria-label={title}>
      {options.map(([id,label])=><button key={id} aria-pressed={id===value} onClick={()=>change(id)}>{label}</button>)}
    </div></div>
}
function SettingsView({p,close}:{p:PrefProps;close:Close}){
  const {prefs,t}=p;
  const s=usePreferences(prefs);
  const [vi,setVi]=useState(p.vi);
  const [tab,setTab]=useState(p.tab);
  const [query,filter]=useState('');
  const [record,listen]=useState('');
  const [status,report]=useState('');
  const [reset,askReset]=useState(false);
  const file=useRef<HTMLInputElement>(null);
  useEffect(()=>{
    if(!record)return;
    function key(e:KeyboardEvent){
      e.preventDefault();e.stopImmediatePropagation();
      if(e.key==='Escape')return listen('');
      if(e.repeat||e.isComposing)return;
      const combo=p.combo(e);
      if(!combo)return;
      if(p.isReserved?.(combo)){
        report(t('prefs.shortcuts.reserved','Browser-reserved shortcut cannot be bound: ')+(p.formatCombo?p.formatCombo(combo):combo));
        listen('');
        return;
      }
      prefs.setKeybinding(record,combo);
      report('');
      listen('');
    }
    window.addEventListener('keydown',key,true);
    return ()=>window.removeEventListener('keydown',key,true);
  },[record,p,prefs]);
  function download(){
    const a=document.createElement('a');
    a.href=URL.createObjectURL(new Blob([prefs.exportJSON()],{type:'application/json'}));
    a.download='studio-preferences.json';a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),1000);
  }
  const tabs=[['appearance',t('shell.appearance','Appearance')],['navigation',t('shell.navigation','Navigation')],['shortcuts',t('shell.shortcuts','Shortcuts')]];
  if(p.loadAddons)tabs.push(['addons',t('shell.addons','Add-ons')]);
  return <Frame id="hunger-preferences-modal" title={t('prefs.title','Studio preferences')} close={close}>
    <Tabs.Root value={tab} onValueChange={v=>{listen('');setTab(v)}} className="studio-settings">
      <Tabs.List aria-label={t('shell.sections','Sections')}>
        {tabs.map(([id,label])=><Tabs.Trigger key={id} value={id} data-prefs-tab={id}>{label}</Tabs.Trigger>)}
      </Tabs.List>
      <Tabs.Content value="appearance">
        <h3>{t('shell.theme','Theme')}</h3>
        <div className="studio-themes">{p.themes.map(id=>
          <button key={id} data-theme-id={id} aria-pressed={s.theme===id} onClick={()=>prefs.update({theme:id})}>
            <span aria-hidden className="studio-sample"><i/><i/><i/></span>
            <span>{t('theme.'+id,id)}{s.theme===id&&<b aria-hidden>✓</b>}</span>
          </button>)}</div>
        <label className="studio-setting">{t('prefs.section.scale','Interface scale')}
          <span><input id="hunger-prefs-ui-scale" type="range" min=".90" max="1.35" step=".05" value={s.uiScale}
            onChange={e=>prefs.update({uiScale:e.target.valueAsNumber})}/> {Math.round(s.uiScale*100)}%</span></label>
        <Choices title={t('shell.density','Density')} value={s.density} options={p.densities.map(d=>[d,t('prefs.density.'+d,d)])} change={density=>prefs.update({density})}/>
        <Choices title={t('shell.sidebar','Sidebar')} value={s.sidebarSide} options={[['left',t('prefs.sidebar.left','Left')],['right',t('prefs.sidebar.right','Right')]]} change={sidebarSide=>prefs.update({sidebarSide})}/>
        <Choices title={t('shell.inspector','Inspector')} value={s.inspectorMode} options={[['simple',t('insp.simple','Simple')],['pro',t('insp.pro','Pro')]]} change={inspectorMode=>prefs.update({inspectorMode})}/>
        <Choices title={t('prefs.section.language','Language')} value={vi?'vi':'en'} options={[['vi','Tiếng Việt'],['en','English']]} change={lang=>{p.language(lang);setVi(lang==='vi')}}/>
      </Tabs.Content>
      <Tabs.Content value="navigation">
        <h3>{t('shell.presets','Navigation presets')}</h3>
        {p.presets.map(id=><button key={id} className="studio-persona" data-nav-preset={id} aria-pressed={id===s.navigationPreset}
          onClick={()=>{prefs.update({navigationPreset:id});p.navigate(id)}}>{t('nav.'+id+'.title',id)}<small>{t('nav.'+id+'.desc','')}</small></button>)}
      </Tabs.Content>
      <Tabs.Content value="shortcuts">
        <input type="search" aria-label={t('shell.filter','Search shortcuts')} placeholder={t('shell.search','Search actions…')} value={query} onChange={e=>filter(e.target.value)}/>
        {Object.entries(p.actions).map(([id,key])=>{
          const combo=prefs.getEffectiveKeybinding(id),label=t(key,id);
          const displayCombo=combo?(p.formatCombo?p.formatCombo(combo):combo):t('prefs.shortcuts.unbound','Unassigned');
          if(![id,label,combo,displayCombo].join(' ').toLowerCase().includes(query.toLowerCase()))return null;
          const conflict=combo?prefs.checkKeybindingConflict(id,combo):null;
          return <div className="studio-setting" key={id}><span>{label}{conflict&&<small>{t('shell.conflict','Conflict with ')+conflict.conflictActionId}</small>}</span>
            <div><button data-record-action={id} aria-pressed={record===id} onClick={()=>listen(id===record?'':id)}>{id===record?t('prefs.shortcuts.recording','Press keys…'):displayCombo}</button>
            <button data-reset-action={id} onClick={()=>prefs.resetKeybinding(id)}>{t('shell.reset','Reset')}</button></div></div>
        })}
      </Tabs.Content>
      {p.loadAddons&&<Tabs.Content value="addons"><AddonTab load={p.loadAddons} vi={vi}/></Tabs.Content>}
    </Tabs.Root>
    {status&&<div role="status">{status}</div>}
    <footer>
      <input type="file" hidden accept=".json" ref={file} onChange={async e=>{
        const f=e.target.files?.[0];e.target.value='';if(!f)return;
        try{
          const text=await f.text();if(!file.current)return;
          p.navigate(prefs.importJSON(text).navigationPreset);report(t('prefs.status.imported','Preferences imported'));
        }catch(err){report(String(err))}
      }}/>
      <button onClick={()=>file.current?.click()}>{t('shell.import','Import')}</button><button onClick={download}>{t('shell.export','Export')}</button>
      <button onClick={()=>{if(!reset)return askReset(true);p.navigate(prefs.reset().navigationPreset);askReset(false);report(t('prefs.status.reset','Defaults restored'))}}
        onBlur={()=>askReset(false)}>{reset?t('shell.confirm','Confirm?'):t('shell.resetAll','Reset all')}</button>
      <button className="studio-primary" onClick={close}>{t('prefs.footer.done','Done')}</button>
    </footer>
  </Frame>
}
export function preferences(p:PrefProps,dismiss:Close){return mount(close=><SettingsView p={p} close={close}/>,dismiss)}

function Palette({p,close}:{p:PaletteProps;close:Close}){
  const s=usePreferences(p.prefs);
  const [query,set]=useState(''),[active,select]=useState(0);
  const [,invalidate]=useState(0);
  useEffect(()=>p.subscribe(()=>invalidate(i=>i+1)),[p]);
  const list=p.search(query);
  const rows=p.favorites?s.quickFavorites.flatMap(id=>list.filter(c=>c.id===id)):list;
  const index=Math.min(active,rows.length-1);
  const cursor=useRef<HTMLButtonElement>(null);
  useEffect(()=>{cursor.current?.scrollIntoView({block:'nearest'})},[index,query]);
  const title=p.favorites?p.t('cmd.favoritesTitle','Quick favorites'):p.t('cmd.paletteTitle','Command palette');
  return <Frame id={p.favorites?'hunger-quick-favorites':'hunger-command-palette'} title={title} close={close}>
    <input type="search" aria-label={title} aria-controls="studio-results" aria-activedescendant={index>=0?'cmd-'+index:undefined}
      value={query} onChange={e=>{set(e.target.value);select(0)}} placeholder={p.t('cmd.searchPlaceholder','Type a command…')}
      onKeyDown={e=>{
        if(e.nativeEvent.isComposing||!rows.length)return;
        if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();select((index+(e.key==='ArrowDown'?1:-1)+rows.length)%rows.length)}
        if(e.key==='Enter'&&!e.repeat){e.preventDefault();p.run(rows[index])}
      }}/>
    <div id="studio-results">{!rows.length&&<p>{p.t(p.favorites&&!query?'cmd.favoritesEmpty':'cmd.empty','No matching commands')}</p>}
      {rows.map((cmd,i)=><div key={cmd.id} className="studio-command" data-active={index===i}>
        <button ref={index===i?cursor:null} id={'cmd-'+i} data-cmd-id={cmd.id} onClick={()=>p.run(cmd)}>
          <small>{p.t('shell.category.'+cmd.category,cmd.category)}</small><span>{p.label(cmd)}</span><kbd>{cmd.shortcut}</kbd></button>
        <button aria-label={p.t(s.quickFavorites.includes(cmd.id)?'cmd.unpinFavorite':'cmd.pinFavorite','Favorite')+' '+p.label(cmd)} data-fav-toggle={cmd.id} aria-pressed={s.quickFavorites.includes(cmd.id)}
          onClick={()=>p.prefs.toggleQuickFavorite(cmd.id)}>{s.quickFavorites.includes(cmd.id)?'★':'☆'}</button>
      </div>)}
    </div>
  </Frame>
}
export function palette(p:PaletteProps,dismiss:Close){return mount(close=><Palette p={p} close={close}/>,dismiss)}
export { mountInspectorDataIsland } from './inspector-island';

export { mountPanel, mountDiscard, mountBlendTransfer } from './panel-host';
