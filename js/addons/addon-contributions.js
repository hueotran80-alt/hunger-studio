import {getLang} from '../core/i18n.js';
import {toast} from '../ui/notices.js';
import {loadShell} from '../ui/shell-loader.js';
import {check,jsonBytes,label,localId,record,size} from './addon-manifest.js';

const types=['section','stat','number','slider','toggle','select','text','color','button','divider'];
export function panelControls(schema){
  jsonBytes(schema,64*1024);
  check(record(schema) && Array.isArray(schema.controls) && schema.controls.length<=64,'Invalid add-on panel');
  const keys=new Set();
  for(const c of schema.controls){
    check(record(c) && types.includes(c.type) && (c.type==='divider' || label(c.label)),'Invalid control');
    if(c.type==='section'||c.type==='divider')continue;
    if(c.type==='stat'){
      check(typeof c.value==='string' && c.value.length<=200 || Number.isFinite(c.value),'Invalid statistic');
      continue;
    }
    const key=c.type==='button'?c.actionId:c.id;
    check(localId(key) && !keys.has(key),'Duplicate or invalid field');
    keys.add(key);
    switch(c.type){
      case 'number': case 'slider':
        check([c.min,c.max,c.value,c.step].every(Number.isFinite) && c.min<=c.value && c.value<=c.max && c.step>0,'Invalid range');
        break;
      case 'toggle':check(typeof c.value==='boolean','Invalid toggle');break;
      case 'color':check(typeof c.value==='string' && /^#[\da-f]{6}$/i.test(c.value),'Invalid color');break;
      case 'text':
        check(Number.isInteger(c.maxLength) && c.maxLength>0 && c.maxLength<=200 && typeof c.value==='string' && c.value.length<=c.maxLength,'Invalid text');
        break;
      case 'select':
        check(Array.isArray(c.options) && c.options.length<=50 && c.options.every(o=>record(o)&&label(o.label)&&label(o.value)) &&
          new Set(c.options.map(o=>o.value)).size===c.options.length && c.options.some(o=>o.value===c.value),'Invalid options');
        break;
      case 'button':check(c.variant===undefined || ['primary','secondary','danger'].includes(c.variant),'Invalid button');
    }
  }
  return schema.controls;
}

export function exportFile(spec,result) {
  const {content,filename}=result||{};
  check(spec.binary?content instanceof Uint8Array:typeof content==='string','Unsupported export result');
  const bytes=spec.binary?content.byteLength:size(content);
  check(bytes>0 && bytes<=(spec.binary?32:16)*1024*1024,'Invalid export length','E_LIMIT');
  if(spec.mimeType==='application/json')JSON.parse(content);
  const suffix='.'+spec.extensions[0];
  const raw=typeof filename==='string'?filename:'scene';
  const stem=(raw.endsWith(suffix)?raw.slice(0,-suffix.length):raw).replace(/[^a-zA-Z0-9_-]+/g,'_').slice(0,90);
  const safe=/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(stem)?'_'+stem:stem;
  return {filename:(safe||'scene')+suffix,blob:new Blob([content],{type:spec.mimeType})};
}

export function expectedHandlers({commands,panels,exporters}) {
  return [...commands.map(c=>'command:'+c.id), ...panels.map(p=>'panel:'+p.id), ...exporters.map(e=>'export:'+e.format)];
}

export function attach(app,session,handlers) {
  const {id,contributes:c}=session.manifest;
  const registry=app.commandRegistry, source='addon:'+id, prefix='addon.'+id+'.';
  const expected=expectedHandlers(c);
  check(Array.isArray(handlers) && handlers.length===expected.length && expected.every(h=>handlers.includes(h)),'Manifest and handlers disagree');
  const add=dispose=>session.disposers.push(dispose);
  const alive=()=>session.bridge.life.signal.throwIfAborted();
  for(const item of c.commands){
    add(registry.registerCommand({labelEn:item.labelEn,labelVi:item.labelVi,source,id:prefix+item.id,category:'Add-ons',shortcut:'',
      run:()=>session.bridge.run('command',item.id)}));
  }
  for(const item of c.panels){
    const open=async()=>{
      alive();
      const ticket=++session.panelId;
      const [shell,controls]=await Promise.all([loadShell(),session.bridge.run('render',item.id,{},panelControls)]);
      alive();
      if(session.panelId!==ticket)return;
      session.dismiss?.();
      const title=(getLang()==='vi' && item.titleVi)||item.titleEn;
      session.dismiss=shell.mountAddonPanel(title,controls,async(action,values)=>{
        alive();
        check(ticket===session.panelId,'Panel is closed');
        const next=await session.bridge.run('action',item.id,{action,values},schema=>
          schema===undefined?undefined:panelControls(schema));
        alive();
        if(next!==undefined && session.panelId===ticket)return next;
      },()=>close());
    };
    const close=()=>{
      ++session.panelId;
      session.dismiss?.();
      session.dismiss=null;
    };
    add(registry.registerPanel({id:prefix+item.id,label:item.titleEn,kind:'dialog',source,open,close}));
    add(close);
  }
  for(const spec of c.exporters){
    add(registry.registerExporter({...spec,source,export:async(_target,opts={})=>{
      const file=await session.bridge.run('export',spec.format,{selectionOnly:opts.selectionOnly===true},
        result=>exportFile(spec,result));
      alive();
      return file;
    }}));
    const download=async()=>{
      alive();
      const file=await registry.runExporter(spec.format);
      alive();
      app.exporter.triggerDownload(file.blob,file.filename);
    };
    const cmd=prefix+'export.'+spec.format;
    add(registry.registerCommand({id:cmd,source,labelEn:spec.label,category:'Export',run:download}));
    const menu=globalThis.document?.querySelector?.('#menu-file-export .submenu-flyout');
    if(menu){
      const button=document.createElement('button');
      button.type='button';
      button.className='dropdown-item';
      button.dataset.addonExport=spec.format;
      button.textContent=spec.label;
      button.onclick=()=>{
        button.closest('.menu-item')?.classList.remove('open');
        registry.executeCommand(cmd).catch(err=>toast(err.message,'error'));
      };
      menu.append(button);
      add(()=>button.remove());
    }
  }
}
