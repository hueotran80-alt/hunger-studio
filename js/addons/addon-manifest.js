import {STUDIO_VERSION} from '../core/version.js';
import {EXPORT_FORMAT_SPECS} from '../exporters/export-lifecycle.js';

export const MAX_PACKAGE = 320 * 1024;
export const MAX_RPC = 8 * 1024 * 1024;
export const SDK_VERSION = '1.0';
export const size = text => new TextEncoder().encode(text).byteLength;
export const capabilities = ['scene:read','scene:write','scene:destructive','commands:register','ui:panel','exporters:register','storage:addon'];
export function check(ok, message, code = 'E_INVALID_ARG') {
  if (!ok) throw Object.assign(new Error(message), {code});
}
export const record = x => x && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype;
const reserved = new Set(['__proto__','prototype','constructor','core','agent','mcp','cmd','addon']);
export const localId = s => typeof s === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(s) && !reserved.has(s);
export const label = (s,n=100) => typeof s === 'string' && !!s.trim() && s.length<=n && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(s);

export function jsonBytes(value, max = MAX_RPC) {
  const seen = new Set();
  let used=0;
  function visit(x, depth) {
    used+=typeof x==='string'?x.length+2:1;
    check(used<=max,'Payload is too large','E_LIMIT');
    check(depth <= 20, 'JSON nesting limit');
    if (x === null || typeof x === 'boolean' || typeof x === 'string' || Number.isFinite(x)) return;
    check((record(x) || Array.isArray(x)) && !seen.has(x), 'Expected acyclic JSON');
    check(!Array.isArray(x) || x.length<=max,'Array too large','E_LIMIT');
    seen.add(x);
    for (const key of Object.keys(x)) {
      check(!['__proto__','prototype','constructor'].includes(key), 'Reserved key');
      if(!Array.isArray(x))used+=key.length;
      visit(x[key],depth+1);
    }
    seen.delete(x);
  }
  visit(value,0);
  const bytes = size(JSON.stringify(value));
  check(bytes<=max, 'Payload is too large', 'E_LIMIT');
  return bytes;
}

function version(s) {
  const match = typeof s === 'string' && s.length<=100 &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.exec(s);
  check(match, 'Invalid SemVer');
  const pre=match[4]?.split('.');
  check(!pre?.some(x=>/^0\d+$/.test(x)), 'Invalid prerelease');
  return [...match.slice(1,4), ...(pre || [null])];
}

export function compareVersion(left,right) {
  const a=version(left), b=version(right);
  for(let i=0;i<Math.max(a.length,b.length);i++){
    const x=a[i], y=b[i];
    if(x===y)continue;
    if(x===undefined || y===null)return -1;
    if(y===undefined || x===null)return 1;
    const nx=/^\d+$/.test(x), ny=/^\d+$/.test(y);
    if(nx!==ny)return nx?-1:1;
    if(nx && x.length!==y.length)return x.length-y.length;
    return x<y?-1:1;
  }
  return 0;
}

const coreNames=new Set(Object.values(EXPORT_FORMAT_SPECS).flatMap(s=>[s.format,...s.extensions]));
const types = new Set(['application/json','text/plain','text/csv','application/octet-stream']);
export function validateExporter(spec) {
  const {format,extensions,mimeType,binary} = spec;
  check(localId(format) && label(spec.label) && Array.isArray(extensions) && extensions.length>0 && extensions.length<=4,
    'Invalid exporter');
  check(types.has(mimeType) && binary === (mimeType==='application/octet-stream'), 'Unsupported export type');
  for(const name of [format,...extensions]){
    check(typeof name==='string' && /^[a-z0-9_-]{1,48}(?:\.[a-z0-9]{1,12})?$/.test(name),'Invalid extension');
    check(!coreNames.has(name),'Reserved export format or extension','E_PERMISSION');
    check(!/(^|\.)(?:html?|svg|js|mjs|exe|bat|cmd|sh|app|url|lnk|ps1|php|com|scr|dmg|msi|jar|vbs)$/.test(name),'Unsafe file extension');
  }
  if(binary) {
    check(extensions.every(e=>e.split('.').at(-1)==='bin'),'Custom binary files must end in .bin');
  }else {
    const suffix={'application/json':'json','text/plain':'txt','text/csv':'csv'}[mimeType];
    check(extensions.every(e=>e.split('.').at(-1)===suffix),'Content type and extension disagree');
  }
}

export function validateManifest(input) {
  check(record(input), 'Expected an add-on manifest');
  jsonBytes(input,MAX_PACKAGE);
  const m=structuredClone(input);
  check(m.manifestVersion===1 && typeof m.sdkVersion==='string' && /^1\.\d+$/.test(m.sdkVersion),
    'Incompatible SDK version','E_SDK_INCOMPATIBLE');
  version(m.version);
  check(compareVersion(STUDIO_VERSION,m.minStudioVersion)>=0 &&
    (m.maxStudioVersion===undefined || compareVersion(STUDIO_VERSION,m.maxStudioVersion)<=0),
    'Incompatible Studio version','E_SDK_INCOMPATIBLE');
  check(typeof m.id==='string' && /^[a-z][a-z0-9_-]{1,31}(\.[a-z][a-z0-9_-]{1,31}){1,3}$/.test(m.id)
    && m.id.split('.').every(localId),'Invalid add-on ID');
  check(label(m.name) && label(m.author) && (m.description===undefined || label(m.description,500)), 'Invalid name, author or description');
  check(typeof m.code==='string' && m.code.trim() && size(m.code)<=256*1024,'Invalid code size');
  const p=m.permissions;
  check(Array.isArray(p) && p.every(x=>capabilities.includes(x)) && new Set(p).size===p.length,'Unknown or duplicate permission','E_PERMISSION');
  check(!p.includes('scene:destructive') || p.includes('scene:write'),'Destructive access requires write access');
  const c=m.contributes;
  check(record(c) && Object.keys(c).every(k=>['commands','panels','exporters'].includes(k)), 'Invalid contributions');
  const formats=new Set();
  for (const [kind,limit,perm] of [['commands',16,'commands:register'],['panels',4,'ui:panel'],['exporters',4,'exporters:register']]) {
    const rows=c[kind]??=[];
    check(Array.isArray(rows) && rows.length<=limit && (!rows.length || p.includes(perm)), 'Invalid contributions or missing '+perm);
    const ids=new Set();
    for(const item of rows) {
      check(record(item),'Expected a contribution');
      if(kind==='exporters') {
        validateExporter(item);
        for(const name of new Set([item.format,...item.extensions])){
          check(!formats.has(name),'Duplicate export format or alias');
          formats.add(name);
        }
        continue;
      }
      const key=kind==='commands'?'label':'title';
      check(localId(item.id) && !ids.has(item.id) && label(item[key+'En']) &&
        (item[key+'Vi']===undefined || label(item[key+'Vi'])), 'Invalid or duplicate '+kind);
      ids.add(item.id);
    }
  }
  check(c.commands.length+c.panels.length+c.exporters.length>0,'No contributions');
  return m;
}

export async function readPackage(file) {
  check(file.size<=MAX_PACKAGE, 'File exceeds 320 KiB','E_LIMIT');
  const m=validateManifest(JSON.parse(await file.text()));
  const fields=['manifestVersion','sdkVersion','id','name','version','minStudioVersion','maxStudioVersion','author','description','permissions','contributes','code'];
  return {manifest:m,warnings:Object.keys(m).filter(k=>!fields.includes(k))};
}
