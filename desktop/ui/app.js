(()=>{
'use strict';
const D=document,W=window,BR='http://127.0.0.1:4877',HUB='http://127.0.0.1:4400',REM='https://antigravity.google.com',UM='http://127.0.0.1:8787',TK='http://127.0.0.1:4878/',NP=()=>{};
const PRE=[['usage-monitor','Usage Monitor','yuhuan-dev/antigravity-usage-monitor'],['ponytail','Ponytail','DietrichGebert/ponytail']];
const TIL=[['og','pls','Novo Chat Gemini','Bridge DOM ativo'],['oh','hub','Antigravity Local','Sessões reais'],['or','rem','Antigravity Remoto','Sessão na nuvem'],['ot','tk','AGY Toolkit','Host ao vivo'],['oc','col','Google Colab','Notebook GPU/TPU'],['ou','um','Usage Monitor','']];
const IC={
  chv:'M4.5 6.3 8 9.8l3.5-3.5',
  pls:'M8 3.2v9.6M3.2 8h9.6',
  hub:'M2.5 3h11v10h-11ZM5.5 6.5h5M5.5 9.5h3',
  rem:'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM2.8 8h10.4',
  tk:'M2.2 2.8h11.6v10.4H2.2ZM5 10.2 6.8 8.2l1.8 1.5L11 6.2',
  col:'M5.2 5.4a2.6 2.6 0 1 0 0 5.2c1.4 0 2.2-1.2 2.8-2.6.6-1.4 1.4-2.6 2.8-2.6a2.6 2.6 0 1 1 0 5.2c-1.4 0-2.2-1.2-2.8-2.6-.6-1.4-1.4-2.6-2.8-2.6Z',
  drv:'M6 2.6h4l3.8 6.8-1.9 3.4H4.1L2.2 9.4 6 2.6ZM4.1 12.8l2-3.4h7.7M6 2.6l3.9 6.8',
  dl:'M8 2.6v7.8M5.2 7.8 8 10.6l2.8-2.8M3 13h10',
  ul:'M8 10.4V2.6M5.2 5.2 8 2.4l2.8 2.8M3 13h10',
  up:'M8 12.4V3.6M4.8 6.8 8 3.6l3.2 3.2',
  fl:'M4 2.4h5.2l2.8 2.8v8.4H4ZM9.2 2.4v2.8H12',
  sp:'M2.2 2.8h11.6v10.4H2.2ZM8.4 3v10',
  swp:'M3 5.5h10M10.5 3 13 5.5 10.5 8M13 10.5H3M5.5 8 3 10.5 5.5 13',
  plg:'M6.2 2.8h3.6V5a1.8 1.8 0 1 1 0 3.2v5H6.2V11a1.8 1.8 0 1 0 0-3.2v-5Z',
  stk:'M2.5 5.2 8 2.5l5.5 2.7L8 8 2.5 5.2ZM2.5 8.5 8 11.2l5.5-2.7M2.5 11.5 8 14.2l5.5-2.7',
  bon:'M4.2 6.8a3.8 3.8 0 1 1 7.6 0c0 2.6.8 3.7 1.5 4.2H2.7c.7-.5 1.5-1.6 1.5-4.2ZM6.5 12.8a1.5 1.5 0 0 0 3 0',
  bof:'M2.2 2.2 13.8 13.8M6.1 3.5a3.8 3.8 0 0 1 5.7 3.3c0 1.4.3 2.4.6 3.1M4.2 6.8c0 2.6-.8 3.7-1.5 4.2h7.9M6.5 12.8a1.5 1.5 0 0 0 3 0',
  x:'M4 4l8 8M12 4l-8 8',
  um:'M3 12.5V8.5M8 12.5V4.5M13 12.5V6.5',
  mn:'M12.2 9.8A4.8 4.8 0 0 1 6.2 3.8a5 5 0 1 0 6 6Z',
  ed:'M11.3 2.7 13.3 4.7 5.5 12.5H3.5v-2l7.8-7.8Z',
  sr:'M2.5 3h11v10h-11ZM8.5 3v10M10.5 6.5h1.5M10.5 9.5h1.5',
  gr:'M6 4h.1M10 4h.1M6 8h.1M10 8h.1M6 12h.1M10 12h.1',
  cmd:'M7.2 3.2a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM10.3 10.3 13.2 13.2',
  fld:'M2.3 4.2h4.2l1.3 1.5h5.9v6.6H2.3Z',
  df:'M3.5 3h9v10h-9ZM6 6.2h4M6 9.5h2.8M8 5.2v2',
  tun:'M4.2 10.8a3.8 3.8 0 0 1 0-5.4M11.8 5.4a3.8 3.8 0 0 1 0 5.4M6.2 9a1.8 1.8 0 0 1 0-2.6M9.8 6.4a1.8 1.8 0 0 1 0 2.6M8 8h.01',
  nb3:'M2.5 3.2h11v9.6h-11ZM4.8 10.8l2.2-2.4 2 2 1.7-1.6 2.5 2M5.5 6h.01',
  arrU:'M8 12.5V3.5M4.5 7 8 3.5 11.5 7',
  arrD:'M8 3.5v9M4.5 9 8 12.5 11.5 9',
  pin:'M9.8 2.4 13.6 6.2 12 7.8l-1.4-.4-3 3 .4 1.8-1.2 1.2-2.2-2.2-2.2 2.2M5.8 9.2 3.6 7l1.2-1.2 1.8.4 3-3-.4-1.4'
};
const CAT=Object.assign(Object.create(null),{decision:'Decisão',cycle:'Ciclo',queue:'Fila',usage:'Usage',quota:'Cota',plugin:'Plugin',backup:'Backup',gemini:'Gemini',drive:'Drive',colab:'Colab',nb3:'NB3'});
const H=(t,c,b='')=>`<${t}${c?` class="${c}"`:''}>${b}</${t}>`,E=(c,b='')=>H('div',c,b),P=(c,b='')=>H('span',c,b),B=(c,ex,b)=>`<button type="button"${c?` class="${c}"`:''}${ex}>${b}</button>`,svg=(k,c='ico')=>`<svg class="${c}" viewBox="0 0 16 16" aria-hidden="true"><path d="${IC[k]||k}"/></svg>`,dot=c=>`<span class="dot ${c}" aria-hidden="true"></span>`,btn=(cls,a,tx,ex='')=>B(`btn ${cls}`,` data-a="${a}"${ex}`,tx),dl=l=>` data-l="${X(l)}"`,ta=(a,l,ti,ic)=>B('ta',` data-a="${a}"${dl(l)} aria-label="${ti}" title="${ti}"`,svg(ic,'ico ixs')),pnl=(ti,mt,bd)=>E('panel col',E('phd btw',H('h3','pt',ti)+P('pm num',mt))+bd);
const tInv=()=>W.__TAURI__?.core?.invoke||W.__TAURI_INTERNALS__?.invoke||null,tEvt=()=>W.__TAURI__?.event?.listen||null,isT=()=>typeof tInv()==='function',now=()=>performance.now();
const DEF_DS=()=>({connected:false,backend:'api',accountEmail:null,defaultFolder:'AGY-Colab',storageUsedBytes:null,storageLimitBytes:null,oauthConfigured:false,localDriveRoot:null,activeTransfers:[],watchedJobs:[]});
const DEF_NB3=()=>({running:false,paused:false,pauseReason:null,resumeAt:null,concurrency:4,weeklyReservePct:10,legacyDir:null,legacyActive:false,legacyLockHeld:false,legacyPendingCount:0,counts:{queued:0,running:0,validating:0,completed:0,failed:0,cancelled:0,paused:0,total:0},quota:null,activeItems:[],recentItems:[],batches:[],updatedAt:null});
const S={tabs:[],act:null,sp:false,sec:null,sr:.54,dw:388,dockTab:'central',muted:false,rg:10,hc:{mode:'local',baseUrl:BR,token:'',antigravityHubUrl:HUB,antigravityRemoteUrl:REM},bs:{connected:true,connectorWarm:true,url:BR,mode:'local',publicUrl:null,tunnelHealthy:null},ds:DEF_DS(),nb3:DEF_NB3(),cycles:[],repos:[],notices:[],plugins:[],um:null,tk:null};
const U={f:'all',men:true,tgt:'',mod:null,go:false,uo:false,umBounds:null,eg:null,repoQ:'',winMax:false,lf:null,dr:new Map(),qr:new Map(),ccBusy:new Set(),rm:null,rt:0,fb:new Map(),hm:'local',busy:new Set(),ci:0,cmdItems:[],ovSeq:0,dmId:null,dmVisIdx:0,dmReq:0,dmData:null,dmBusy:false,dmErr:'',dmDiffKey:'',dmVisKey:'',dmFilesKey:'',cycKey:'',drvKey:'',cmdListKey:'',qaKey:'',tabStripKey:'',tabStripStructKey:'',tabStripSelKey:'',gemListKey:'',gemReposKey:'',repoDlKey:'',gemHibKey:'',decKey:'',alertKey:'',notKey:'',capKey:'',compKey:'',dockHdKey:'',dockTkKey:'',stageKey:'',ovCutKey:'',forceAsyncCoalesce:false,dTab:'files',drvCfgOpen:false,drvCfgDirty:false,drvPath:'',drvPathEdited:false,drvQuery:'',drvFiles:[],drvFilesBusy:false,drvFilesErr:'',drvFilesKey:'',drvRepoKey:'',drvXferKey:'',drvJobsKey:'',drvReq:0,nb3Tab:'queue',nb3AddOpen:false,nb3SupConfirm:false,nb3SupTimer:0,nb3ListKey:'',nb3SelectKey:'',alertedKeys:new Set(),alertedNoticeKeys:new Set(),dismissedAlertBanners:new Set(),hydrated:false,lastChime:null,chimeCount:0};
let audioCtx=null;
const V_CACHE=new Map(),V_INFLIGHT=new Map(),V_MAX=48,V_MAX_BYTES=24*1024*1024,V_ERR_TTL=60000;
let vCacheBytes=0,dragEndTs=0,ovSync=Promise.resolve(),ovSent=false,ovResizeObs=null,streamResizeObs=null,clipBatchDepth=0,clipBatchDirty=false,patchRafId=0,patchTimerId=0,pendingPatch=null;

const isA=Array.isArray,dQ=id=>!!$(id)?.querySelector('.dragging'),$=id=>D.getElementById(id),Q=(s,r=D)=>r.querySelectorAll(s),sa=(e,k,v)=>e?.setAttribute(k,String(v)),on=(e,ev,f,o)=>e.addEventListener(ev,f,o),X=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),cv=(k,v)=>D.documentElement.style.setProperty(k,v);
const cl=(n,a,b)=>Number.isFinite(+n)?Math.min(b,Math.max(a,Math.round(+n))):a,clf=(n,a,b)=>Number.isFinite(+n)?Math.min(b,Math.max(a,+n)):a,f1=v=>Number.isFinite(+v)?(+v).toFixed(1):'0.0',fp=v=>Number.isFinite(+v)?`${Math.round(+v)}%`:'0%',ft=ts=>{const d=ts?new Date(ts):new Date();return isNaN(d)?'--:--':d.toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'});};
const normQ=s=>String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
const fmtDur=ms=>{const n=+ms;if(!Number.isFinite(n)||n<=0)return'';if(n<1000)return`${Math.round(n)}ms`;const s=Math.round(n/1000);if(s<60)return`${s}s`;const m=Math.floor(s/60),r=s%60;return r?`${m}m ${r}s`:`${m}m`;};
const fmtTok=t=>{const n=+t;if(!Number.isFinite(n)||n<=0)return'';if(n>=1e6)return`${(n/1e6).toFixed(1)}M tok`;if(n>=1000)return`${Math.round(n/1000)}k tok`;return`${Math.round(n)} tok`;};
const fmtBytes=b=>{if(b==null)return'';const n=+b;if(!Number.isFinite(n)||n<0)return'';if(n<1024)return`${Math.round(n)} B`;if(n<1048576)return`${(n/1024).toFixed(1)} KB`;if(n<1073741824)return`${(n/1048576).toFixed(1)} MB`;if(n<1099511627776)return`${(n/1073741824).toFixed(2)} GB`;return`${(n/1099511627776).toFixed(2)} TB`;};
const fmtRate=bps=>{const n=+bps;if(!Number.isFinite(n)||n<=0)return'';if(n>=1048576)return`${(n/1048576).toFixed(1)} MB/s`;if(n>=1024)return`${(n/1024).toFixed(0)} KB/s`;return`${Math.round(n)} B/s`;};
const fmtStorage=(used,limit)=>{if(used==null||!Number.isFinite(+used)||+used<0)return'';const u=fmtBytes(used);if(limit!=null&&Number.isFinite(+limit)&&+limit>0)return`${u} / ${fmtBytes(limit)}`;return`${u} usados`;};
const DX_MAP=Object.assign(Object.create(null),{error:'d-err',failed:'d-err',completed:'d-ok',done:'d-ok',cancelled:'d-slp',canceled:'d-slp'});
const FX_MAP=Object.assign(Object.create(null),{error:' err',failed:' err',completed:'',done:'',cancelled:' stp',canceled:' stp'});
const LW_MAP=Object.assign(Object.create(null),{watching:'Vigiando',downloading:'Baixando',downloaded:'Baixado',completed:'Baixado',error:'Erro',failed:'Erro',cancelled:'Cancelado',canceled:'Cancelado'});
const DW_MAP=Object.assign(Object.create(null),{watching:'d-info',downloading:'d-info',downloaded:'d-ok',completed:'d-ok',error:'d-err',failed:'d-err',cancelled:'d-slp',canceled:'d-slp'});
const safeColabUrl=u=>{
  if(typeof u!=='string')return'';
  const s=u.trim();
  if(!s||/[\x00-\x1f\x7f\\"'<>\s]/.test(s))return'';
  try{
    const p=new URL(s);
    if(p.protocol!=='https:')return'';
    const h=p.hostname.toLowerCase();
    if(h!=='colab.research.google.com'&&h!=='drive.google.com')return'';
    return p.href;
  }catch{return'';}
};
const fmtPaneUrl=u=>{
  const s=String(u||'').trim().replace(/^https?:\/\//i,'').replace(/\/+$/,'');
  if(!s||s.length<=18)return s;
  const i=s.indexOf('/');
  if(i>0&&i<=12){
    const room=18-i-2;
    return `${s.slice(0,i)}/…${s.slice(-room)}`;
  }
  return `${s.slice(0,10)}…${s.slice(-7)}`;
};
const isHtmlPath=p=>/\.html?([?#].*)?$/i.test(String(p||'').trim());
const isAbsOrUriPath=p=>/^(?:file:\/\/|https?:\/\/|[a-zA-Z]:[\\/]|\\\\)/i.test(String(p||'').trim());
const findRepoPath=rn=>{const k=String(rn||'').trim().toLowerCase();if(!k)return'';const hit=(S.repos||[]).find(r=>typeof r==='object'&&String(r.name||'').trim().toLowerCase()===k&&r.path);return hit?String(hit.path).trim():'';};
const resolveRepoLocalPath=(raw,repoName='',cycleRepoPath='')=>{const s=String(raw||'').trim();if(!s)return'';if(isAbsOrUriPath(s))return s;const base=String(cycleRepoPath||findRepoPath(repoName)||'').trim().replace(/[\\/]+$/,'');if(!base)return s;const rel=s.replace(/^[.][\\/]/,'').replace(/\//g,'\\');return`${base}\\${rel}`;};
const extractDiffFiles=(gitStatus,diffPreview)=>{const seen=new Set(),out=[],add=raw=>{const p=String(raw||'').trim().replace(/^"+|"+$/g,'');if(!p||p==='/dev/null')return;const key=p.replace(/\\/g,'/').toLowerCase();if(seen.has(key)||out.length>=16)return;seen.add(key);out.push(p);};String(gitStatus||'').split(/\r?\n/).forEach(ln=>{const m=ln.match(/^\s*[MADRCU?!]{1,2}\s+(.+)$/);if(!m)return;const body=m[1].trim(),ai=body.indexOf(' -> ');add(ai!==-1?body.slice(ai+4):body);});String(diffPreview||'').split(/\r?\n/).forEach(ln=>{const m=ln.match(/^diff --git a\/.+? b\/(.+)$/);if(m)add(m[1]);});return out;};
const LOCAL_PATH_RE=/(?:file:\/\/\/[^\s"'`<>)\]]+|[a-zA-Z]:[\\/][^\s"'`<>|)\]]+?\.(?:html?|png|jpe?g|webp|gif|svg|json|jsonl|tsv|csv|zip|md|txt|log|pdf|exe|bat|ps1|rs|mjs|js|css|toml)(?![A-Za-z0-9_]))/gi;
const linkifyLocalPaths=(text,repoName='')=>{const raw=String(text??'');if(!raw)return'';let out='',last=0;LOCAL_PATH_RE.lastIndex=0;let m;while((m=LOCAL_PATH_RE.exec(raw))!==null){if(m.index>0&&/[a-z0-9:/\\]/i.test(raw[m.index-1]))continue;if(m.index>last)out+=X(raw.slice(last,m.index));const rawTok=m[0],trimmed=rawTok.replace(/[.,;:!?]+$/,''),trail=rawTok.slice(trimmed.length),full=resolveRepoLocalPath(trimmed,repoName),html=isHtmlPath(full);out+=B('path-link mono',` data-a="open-path" data-path="${X(full)}"${html?' data-op-act="browser"':''} title="${X(html?'Abrir HTML no navegador padrão':'Abrir no Windows Explorer')}"`,X(trimmed))+X(trail);last=m.index+rawTok.length;}if(last<raw.length)out+=X(raw.slice(last));return out;};
const getFilteredRepos=query=>{const list=(S.repos||[]).map(r=>typeof r==='string'?{name:r,branch:'',path:'',dirty:false}:r).filter(r=>r&&r.name);const q=normQ(query);if(!q)return list;const toks=q.split(/\s+/).filter(Boolean);return list.filter(r=>{const hay=normQ(`${r.name} ${r.branch||''} ${r.path||''}`);return toks.every(tk=>hay.includes(tk));});};
async function openLocalPath(rawPath,action=null,fbId=null){const p=String(rawPath||'').trim();if(!p)return{ok:false,handled:true,error:'Caminho inválido.'};const targetFb=fbId||(U.mod==='nb3-modal'?'n3-msg':U.mod==='diff-modal'?'dm-msg':'c-msg');const act=action||(isHtmlPath(p)?'browser':null);try{const r=await inv('open_local_path',{path:p,action:act});if(r?.ok===false){const msg=r.message||r.error||'Não foi possível abrir o caminho.';setFb(targetFb,msg,'err');return{...r,ok:false,handled:true};}return r||{ok:true,path:p,action:act||'explorer'};}catch(e){const msg=errTxt(e);setFb(targetFb,msg,'err');return{ok:false,handled:true,error:msg};}}
const rWinCtrls=()=>{const b=$('b-wmax');if(!b)return;const mx=Boolean(U.winMax),lbl=mx?'Restaurar':'Maximizar';b.setAttribute('aria-label',lbl);b.title=lbl;b.innerHTML=`<svg class="wico" viewBox="0 0 10 10" aria-hidden="true"><path d="${mx?'M3 3V1.5h5.5V7H7M1.5 3H7v5.5H1.5z':'M1.5 1.5h7v7h-7z'}"/></svg>`;};
const lDriveBackend=(ds)=>{if(!ds?.connected)return'Desconectado';const b=String(ds.backend||'api').toLowerCase();if(b==='local_fs'||b==='local')return'Pasta local';if(b==='rclone')return'rclone';return'API v3';};
const isXferRunning=x=>['running','uploading','downloading','pending','in_progress','active'].includes(String(x?.status||'').toLowerCase());
const isWatchJobActive=j=>['watching','downloading'].includes(String(j?.status||'').toLowerCase());
const dXfer=s=>DX_MAP[String(s||'').toLowerCase()]||'d-info';
const fXfer=s=>{const k=String(s||'').toLowerCase();return k in FX_MAP?FX_MAP[k]:' run';};
const lWatchJob=s=>LW_MAP[String(s||'').toLowerCase()]||String(s||'Vigiando');
const dWatchJob=s=>DW_MAP[String(s||'').toLowerCase()]||'d-slp';
const tsMs=v=>{if(!v)return 0;const t=Date.parse(v);return Number.isFinite(t)?t:0;};
const sortTransfers=list=>isA(list)?list.map((x,i)=>({x,i})).sort((a,b)=>(isXferRunning(b.x)-isXferRunning(a.x))||(tsMs(b.x?.updatedAt)-tsMs(a.x?.updatedAt))||(b.i-a.i)).map(o=>o.x):[];
const sortWatchJobs=list=>isA(list)?list.map((j,i)=>({j,i})).sort((a,b)=>(isWatchJobActive(b.j)-isWatchJobActive(a.j))||(tsMs(b.j?.lastCheckedAt||b.j?.completedAt)-tsMs(a.j?.lastCheckedAt||a.j?.completedAt))||(b.i-a.i)).map(o=>o.j):[];
const renderTransferRow=x=>{
  const up=String(x.direction||'').toLowerCase()!=='download';
  const pct=x.pct!=null&&Number.isFinite(+x.pct)?cl(x.pct,0,100):(x.totalBytes>0?cl((x.transferredBytes/x.totalBytes)*100,0,100):0);
  const meta=[fp(pct),fmtRate(x.bytesPerSec),x.totalBytes>0?`${fmtBytes(x.transferredBytes||0)} / ${fmtBytes(x.totalBytes)}`:fmtBytes(x.transferredBytes||0)].filter(Boolean);
  return E('crow col',E('btw',P('cnm row',dot(dXfer(x.status))+P(`ptag ${up?'ctr':'dir'}`,up?'Enviando':'Baixando')+P('drow-t',X(x.fileName||x.drivePath||'Arquivo')))+(x.repoName?P('ntag',X(x.repoName)):''))+`<div class="cbar"><div class="cfill${fXfer(x.status)}" style="width:${pct}%"></div></div>`+E('cmeta row wrap num',meta.map(m=>P('',X(m))).join('<span class="msep" aria-hidden="true">·</span>'))+(x.error?H('p','fb err',X(x.error)):''));
};
const cleanDrivePath=p=>String(p||'').replace(/\\/g,'/').replace(/^\/+|\/+$/g,'');
const joinDrivePath=(base,name)=>{const b=cleanDrivePath(base),n=cleanDrivePath(name);return b&&n?`${b}/${n}`:(b||n);};
const parentDrivePath=p=>{const c=cleanDrivePath(p);if(!c)return'';const i=c.lastIndexOf('/');return i===-1?'':c.slice(0,i);};
const sanitizeFileName=n=>{const s=String(n||'arquivo').replace(/[\\/]+/g,'/').split('/').filter(Boolean).pop()||'arquivo';return s.replace(/\.\.+/g,'_').replace(/[\x00-\x1f<>:"|?*]/g,'_').trim()||'arquivo';};
const mergeDriveStatus=raw=>{if(!raw||typeof raw!=='object')return false;const prev=S.ds||DEF_DS(),wasConn=!!prev.connected;const clean={...raw};delete clean.ok;S.ds={...prev,...clean,activeTransfers:isA(clean.activeTransfers)?clean.activeTransfers:(isA(prev.activeTransfers)?prev.activeTransfers:[]),watchedJobs:isA(clean.watchedJobs)?clean.watchedJobs:(isA(prev.watchedJobs)?prev.watchedJobs:[])};if('storageLimitBytes'in clean&&clean.storageLimitBytes===null)S.ds.storageLimitBytes=null;if('storageUsedBytes'in clean&&clean.storageUsedBytes===null)S.ds.storageUsedBytes=null;return !wasConn&&!!S.ds.connected;};
const mergeNb3Status=raw=>{if(!raw||typeof raw!=='object')return;const src=(raw.nb3Status&&typeof raw.nb3Status==='object')?raw.nb3Status:(raw.status&&typeof raw.status==='object'&&raw.status.counts)?raw.status:raw;const clean={...src};delete clean.ok;delete clean.action;const prev=S.nb3||DEF_NB3();S.nb3={...prev,...clean,counts:{...prev.counts,...(clean.counts||{})},activeItems:isA(clean.activeItems)?clean.activeItems:prev.activeItems,recentItems:isA(clean.recentItems)?clean.recentItems:prev.recentItems,batches:isA(clean.batches)?clean.batches:prev.batches};};
const NB3_TERMINAL=new Set(['completed','failed','cancelled','canceled']);
const NB3_ST_L=Object.assign(Object.create(null),{queued:'Na fila',running:'Executando',validating:'Validando',completed:'Concluído',failed:'Falhou',cancelled:'Cancelado',canceled:'Cancelado',paused:'Pausado'});
const NB3_ST_D=Object.assign(Object.create(null),{queued:'d-slp',running:'d-info',validating:'d-info',completed:'d-ok',failed:'d-err',cancelled:'d-slp',canceled:'d-slp',paused:'d-warn'});
const lNb3St=s=>NB3_ST_L[String(s||'').toLowerCase()]||String(s||'Na fila');
const dNb3St=s=>NB3_ST_D[String(s||'').toLowerCase()]||'d-slp';
const recomputeNb3Counts=nb=>{const all=[...(nb.activeItems||[]),...(nb.recentItems||[])],c={queued:0,running:0,validating:0,completed:0,failed:0,cancelled:0,paused:0,total:all.length};all.forEach(it=>{const k=String(it.status||'queued').toLowerCase();if(k in c)c[k]+=1;});nb.counts=c;nb.updatedAt=new Date().toISOString();};
const fmtRg=m=>m>0?`${m} min`:'Desligado';
const safeImgUrl=u=>{
  if(typeof u!=='string')return'';
  if(/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\r\n]+$/i.test(u))return u;
  if(/^data:image\/svg\+xml;charset=utf-8,[^"'<>]+$/i.test(u))return u;
  return'';
};
const isGemPinned=t=>Boolean(t&&t.kind==='gemini'&&t.pinnedAsTab);
const fTab=l=>S.tabs.find(x=>x.label===l),gTabs=()=>S.tabs.filter(t=>t.kind==='gemini'),tTabs=()=>S.tabs.filter(t=>t.kind!=='gemini'||isGemPinned(t)),errTxt=e=>String(e?.message||e||'Erro.');
const isBgHibernatable=t=>Boolean(t&&t.kind==='gemini'&&!t.hibernated&&t.label!==S.act&&!(S.sp&&t.label===S.sec)&&t.status!=='streaming'&&t.status!=='waiting_decision'&&t.status!=='waiting_permission'&&!t.activeDecisionCard&&!t.pendingPermission&&!t.userTypingActive&&!['thinking','calling_tool','generating'].includes(t.liveTelemetry?.activity));
const fmtSec=ms=>`${Math.max(0,Math.round((+ms||0)/1000))}s`;
const isTelErr=t=>Boolean(t&&!t.hibernated&&(t.liveTelemetry?.activity==='error'||t.liveTelemetry?.errorBanner?.detected||t.liveTelemetry?.streamHung));
const isTelLive=t=>Boolean(t&&!t.hibernated&&['thinking','calling_tool','generating'].includes(t.liveTelemetry?.activity));
const fmtTelSub=t=>{
  if(!t||t.hibernated)return lTab(t);
  const lt=t.liveTelemetry;
  if(lt?.streamHung)return`Stream travado · ${fmtSec(lt.silentStreamMs||lt.streamingElapsedMs)}`;
  if(lt?.activity==='error'||lt?.errorBanner?.detected){
    const cat=lt?.errorBanner?.category;
    return cat==='rate_limit'?'Limite atingido':cat==='mcp_disconnected'?'MCP desconectado':cat==='auth_expired'?'Sessão expirada':'Erro na resposta';
  }
  if(lt?.activity==='thinking')return`Pensando · ${fmtSec(lt.streamingElapsedMs)}`;
  if(lt?.activity==='calling_tool'){
    const rawTool=String(lt.activeToolLabel||'').replace(/\s+/g,' ').trim();
    const isGenericTool=!rawTool||/^(?:tool|mcp|ferramenta)$/i.test(rawTool);
    const sec=fmtSec(lt.streamingElapsedMs);
    return isGenericTool?`MCP · ${sec}`:`MCP: ${rawTool.slice(0,18).trimEnd()} · ${sec}`;
  }
  if(lt?.activity==='generating')return`Gerando${+lt.charsPerSec>0?` · ${Math.round(+lt.charsPerSec)} ch/s`:''} · ${fmtSec(lt.streamingElapsedMs)}`;
  return lTab(t);
};
const hasTabPerm=t=>Boolean(t&&!t.hibernated&&(t.status==='waiting_permission'||t.pendingPermission?.promptText));
const hasTabAsk=t=>Boolean(t&&!hasTabPerm(t)&&(t.status==='waiting_question'||t.pendingQuestion?.questionText));
const dTab=t=>t.hibernated?'d-slp':hasTabPerm(t)?'d-perm':isTelErr(t)?'d-err':isTelLive(t)?'d-info':({waiting_decision:'d-acc',waiting_question:'d-acc',waiting_permission:'d-perm',streaming:'d-info',running:'d-info',complete:'d-ok',error:'d-err',disconnected:'d-err'}[t.status]||(t.pendingQuestion?'d-acc':'d-ok'));
const lTab=t=>t.hibernated?'Hibernada':hasTabPerm(t)?'Permissão necessária':({waiting_decision:'Aguardando decisão',waiting_question:'Fez uma pergunta',waiting_permission:'Permissão necessária',streaming:'Respondendo',complete:'Concluída',error:'Erro',disconnected:'Desconectada'}[t.status]||(t.pendingQuestion?'Fez uma pergunta':'Ativa'));
const dCycle=s=>({waiting_decision:'d-acc',awaiting_review:'d-acc',running:'d-info',executing:'d-info',paused:'d-warn',changes_requested:'d-warn',failed:'d-err',rejected:'d-err',error:'d-err',stopped:'d-slp',cancelled:'d-slp',planned:'d-slp',superseded:'d-slp'}[s]||'d-ok');
const fCycle=s=>({running:' run',executing:' run',paused:' pau',changes_requested:' pau',failed:' err',rejected:' err',error:' err',stopped:' stp',cancelled:' stp',superseded:' stp'}[s]||'');
const lCycle=s=>({waiting_decision:'Aguardando decisão',awaiting_review:'Aguardando revisão',running:'Em execução',executing:'Executando',paused:'Pausado',changes_requested:'Ajustes solicitados',planned:'Planejado',approved:'Aprovado',completed:'Concluído',failed:'Falhou',rejected:'Rejeitado',error:'Erro',stopped:'Parado',cancelled:'Cancelado',superseded:'Substituído',idle:'Ocioso'}[s]||s);
const dNot=n=>n.category==='decision'||n.severity==='decision'?'d-acc':({error:'d-err',critical:'d-err',warn:'d-warn',warning:'d-warn',ok:'d-ok',success:'d-ok'}[n.severity]||'d-info');
const isConn=()=>{const b=S.bs;return Boolean(b&&(typeof b==='string'?/^(warm|connected|online)$/i.test(b):(b.connected??b.online??b.ok)));};
const isWarm=()=>isConn()&&Boolean(typeof S.bs==='string'?/^warm$/i.test(S.bs):(S.bs.connectorWarm??S.bs.warm));
const isTunBad=()=>Boolean(S.bs&&typeof S.bs==='object'&&S.bs.tunnelHealthy===false);
const LIVE=['executing','awaiting_review','running','paused','waiting_decision'],cTi=c=>c.title||c.phase||c.id,cSt=c=>c.latestStep||c.step||(c.status==='executing'?`Rodada ${c.iteration||1}/${c.maxIterations||3}`:c.status);
const TERMINAL_NO_PCT=new Set(['failed','rejected','error','stopped','cancelled','superseded']);
const inferExecPct=step=>{const s=String(step||'');if(/analis|verify|qa|review|revis/i.test(s))return 80;if(/build|test|cargo|npm|check/i.test(s))return 68;if(/edit|write|patch|impl|creat|modif/i.test(s))return 48;return 25;};
const cPc=c=>{
  if(!c)return 0;
  const st=String(c.status||'').toLowerCase();
  if(TERMINAL_NO_PCT.has(st))return null;
  if(st==='approved'||st==='completed')return 100;
  if(c.progressPct!=null&&Number.isFinite(+c.progressPct))return cl(c.progressPct,0,100);
  if(st==='awaiting_review')return 90;
  if(st==='changes_requested')return 60;
  if(st==='paused')return 50;
  if(st==='planned')return 10;
  if(st==='executing'||st==='running'||st==='waiting_decision')return inferExecPct(c.latestStep||c.step);
  return 0;
};
const cStageMeta=c=>{
  const st=String(c?.status||'').toLowerCase(),pct=cPc(c);
  const custom=c?.stageLabel?String(c.stageLabel).trim():'';
  if(TERMINAL_NO_PCT.has(st))return custom||lCycle(st);
  if(st==='approved'||st==='completed')return custom||'Aprovado';
  if(st==='paused')return custom||'Pausado';
  const lbl=custom||({awaiting_review:'Revisão',executing:'Executando',running:'Executando',waiting_decision:'Decisão',changes_requested:'Ajustes',planned:'Planejado'}[st]||lCycle(st));
  return pct!=null?`${lbl} ${fp(pct)}`:lbl;
};
const getVisibleCycles=list=>{
  if(!isA(list))return[];
  const ordered=[...list].filter(c=>c&&c.status!=='superseded').sort((a,b)=>(tsMs(b.updatedAt)-tsMs(a.updatedAt)));
  const seenRepos=new Set(),out=[];
  for(const c of ordered){
    const rk=String(c.repoName||c.repoPath||'').trim().toLowerCase();
    const activeRun=c.status==='executing'&&Boolean(c.antigravityRunning);
    if(rk&&seenRepos.has(rk)&&!activeRun)continue;
    if(rk)seenRepos.add(rk);
    out.push(c);
  }
  return out;
};
const CONTINUE_STATES=new Set(['awaiting_review','paused','changes_requested','failed','stopped','planned']);
const canContinueCycle=c=>Boolean(c&&c.status!=='approved'&&c.status!=='superseded'&&(c.linkedTabHibernated||CONTINUE_STATES.has(c.status)||(c.status==='executing'&&!c.antigravityRunning)));
const cycleContinueLabel=c=>{const wakeOnly=c.status==='executing'&&c.antigravityRunning&&c.linkedTabHibernated;if(U.ccBusy.has(c.id))return wakeOnly?'Acordando...':'Continuando...';return wakeOnly?'Acordar':'Continuar';};
const isRawCycleNoise=s=>/^(antigravity session finished|result:\s*success)$/i.test(String(s||'').trim());
const cSubHtml=c=>{if(c.status==='awaiting_review'){const extra=c.latestStep&&!isRawCycleNoise(c.latestStep)?` ${P('csub-dim',`· ${X(c.latestStep)}`)}`:'';return P('pm',`Aguardando revisão Gemini${extra}`);}return P('pm',X(cSt(c)));};
const cKey=(l,c)=>`${l||'g'}::${c?.questionText||''}::${(c?.options||[]).map(o=>o.label).join('|')}`,tgs=p=>p.routedTargets?.length?p.routedTargets:[p.hasAgentHooks&&'Hooks',p.hasMcpServers&&'MCP',+p.skillCount>0&&'Skills',p.hasTopCapsule&&'Cápsula',p.hasWebPanel&&'Painel Web'].filter(Boolean);
const vKey=(c,art)=>{const idx=typeof art==='object'&&art!==null?(Number.isInteger(art.index)?art.index:0):(Number.isInteger(art)?art:0);const fn=typeof art==='object'&&art!==null?(art.fileName||''):'';return`${c.id}:${c.iteration||0}:${idx}:${fn}`;};
const inv=(c,a={})=>tInv()?tInv()(c,a):Promise.resolve(DEMO[c]?DEMO[c](a):{ok:true});
const cBtns=c=>(canContinueCycle(c)?btn('bp xs','cc',X(cycleContinueLabel(c)),` data-c="${X(c.id)}"${U.ccBusy.has(c.id)?' disabled':''}`):'')+(c.status==='executing'&&c.antigravityRunning?btn('bs xs','cy','Pausar',` data-c="${X(c.id)}" data-m="pause"`):'')+(LIVE.includes(c.status)?btn('bg xs','cy','Parar',` data-c="${X(c.id)}" data-m="stop"`):'');
const LNC=new Set(['oh','or','og','ot','ou','oc','ocr']),sBusy=()=>Q('[data-a]').forEach(e=>{if(LNC.has(e.dataset.a))e.disabled=U.busy.has(e.dataset.a);});
const setFb=(id,tx,k='',p=false)=>{const n=$(id);if(!n)return;clearTimeout(U.fb.get(id));n.hidden=!tx;n.textContent=tx||'';if(tx){n.className=`fb${id==='gp-msg'?' gp-fb':''}${k?` ${k}`:''}`;if(!p)U.fb.set(id,setTimeout(()=>{n.hidden=true;},4500));}};
const setDock=w=>{S.dw=cl(w,320,520);cv('--dock-width',`${S.dw}px`);sa($('dock-resizer'),'aria-valuenow',S.dw);};
const setSpUi=r=>{S.sr=clf(r,.28,.72);cv('--split-ratio',S.sr.toFixed(4));sa($('split-resizer'),'aria-valuenow',Math.round(S.sr*100));Q('#sp-pres [data-a="spr"]').forEach(b=>sa(b,'aria-pressed',Math.abs(S.sr-(+b.dataset.r||0))<.02));};
const getDr=(k,c)=>{if(!U.dr.has(k)){const sel=new Set();(c?.options||[]).forEach((o,i)=>{if(o.checked)sel.add(Number.isInteger(o.index)?o.index:i);});U.dr.set(k,{sel,txt:'',busy:false,err:''});}return U.dr.get(k);};
const getDecs=()=>{const permLabels=new Set(gTabs().filter(hasTabPerm).map(t=>t.label)),o=[],s=new Set(),add=(l,t,r,c)=>{if(!c||(l&&permLabels.has(l)))return;const k=cKey(l,c);if(!s.has(k)){s.add(k);o.push({k,l,t:t||l||'Gemini',r:r||'',c});}};S.tabs.forEach(t=>add(t.label,t.title,t.boundRepo,t.activeDecisionCard));S.notices.forEach(n=>{if(n.decisionCard&&!n.resolved&&n.alertKind!=='permission_request'){const t=fTab(n.tabLabel);add(n.tabLabel||'',t?.title,n.repoName||t?.boundRepo,n.decisionCard);}});return o;};
const qKey=(l,q)=>`${l||'g'}::${q?.turnHash||q?.questionText||''}`;
const getQr=k=>{if(!U.qr.has(k))U.qr.set(k,{txt:'',busy:false,err:''});return U.qr.get(k);};
const pKey=(l,p)=>`perm::${l||'g'}::${p?.permissionHash||p?.promptText||''}`;
const getPermissions=()=>gTabs().filter(hasTabPerm).map(t=>({k:pKey(t.label,t.pendingPermission),l:t.label,t:t.title||t.label,r:t.boundRepo||'',p:t.pendingPermission||{kind:'permission_request',promptText:'O Gemini aguarda sua permissão para continuar.',actionButtons:[],source:'inline_confirmation'}}));
const getQuestions=decs=>{const cov=new Set((decs||[]).map(d=>d.l).filter(Boolean));return gTabs().filter(t=>!hasTabPerm(t)&&!t.activeDecisionCard&&!cov.has(t.label)&&t.pendingQuestion&&t.pendingQuestion.questionText).map(t=>({k:qKey(t.label,t.pendingQuestion),l:t.label,t:t.title||t.label,r:t.boundRepo||'',q:t.pendingQuestion}));};
function playAlertChime(kind='question'){
  if(S.muted)return false;
  U.chimeCount=(U.chimeCount||0)+1;
  U.lastChime={kind,ts:Date.now()};
  try{
    const Ctx=W.AudioContext||W.webkitAudioContext;
    if(!Ctx)return false;
    if(!audioCtx)audioCtx=new Ctx();
    if(audioCtx.state==='suspended')audioCtx.resume?.().catch?.(NP);
    const t0=audioCtx.currentTime||0,isPerm=kind==='permission'||kind==='permission_request';
    const notes=isPerm?[[587.33,0,.11,'triangle',.075],[880,.13,.19,'triangle',.08]]:[[523.25,0,.1,'sine',.045],[659.25,.11,.14,'sine',.045]];
    notes.forEach(([freq,delay,dur,type,vol])=>{
      const osc=audioCtx.createOscillator(),gain=audioCtx.createGain();
      osc.type=type;osc.frequency.setValueAtTime(freq,t0+delay);
      gain.gain.setValueAtTime(.0001,t0+delay);
      gain.gain.linearRampToValueAtTime(vol,t0+delay+.015);
      gain.gain.exponentialRampToValueAtTime(.0001,t0+delay+dur);
      osc.connect(gain);gain.connect(audioCtx.destination);
      osc.start(t0+delay);osc.stop(t0+delay+dur+.02);
    });
    return true;
  }catch{return false;}
}
function checkTabAlertChimes({suppress=false}={}){
  const activeKeys=new Set(),perms=getPermissions(),decs=getDecs(),qs=getQuestions(decs);
  let chimeKind=null;
  perms.forEach(x=>{activeKeys.add(x.k);if(!U.alertedKeys.has(x.k)){U.alertedKeys.add(x.k);if(!suppress)chimeKind='permission';}});
  decs.forEach(x=>{activeKeys.add(x.k);if(!U.alertedKeys.has(x.k)){U.alertedKeys.add(x.k);if(!suppress&&!chimeKind)chimeKind='decision';}});
  qs.forEach(x=>{activeKeys.add(x.k);if(!U.alertedKeys.has(x.k)){U.alertedKeys.add(x.k);if(!suppress&&!chimeKind)chimeKind='question';}});
  [...U.alertedKeys].forEach(k=>{if(!activeKeys.has(k)){U.alertedKeys.delete(k);U.dismissedAlertBanners.delete(k);}});
  if(chimeKind)playAlertChime(chimeKind);
}
const addN=n=>{S.notices.unshift({id:`n_${Date.now()}`,ts:Date.now(),category:'system',severity:'info',resolved:false,...n});S.notices.length=Math.min(S.notices.length,80);};
const repErr=dt=>{setFb('c-msg',dt,'err');addN({category:'system',severity:'error',title:'Falha',detail:dt});rNotices();};
const mkT=(l,k,ti,u,ex={})=>({label:l,kind:k,title:ti,customTitle:false,url:u,boundRepo:null,status:'idle',hibernated:false,activeDecisionCard:null,...ex});
const rOk=()=>(rAll(),{ok:true});
const oDT=(l,k,ti,u,ex)=>{let t=fTab(l);if(!t){t=mkT(l,k,ti,u,ex);S.tabs.push(t);}t.hibernated=false;if(S.sp&&S.sec===l&&S.act&&S.act!==l)S.sec=S.act;S.act=l;rAll();return{ok:true,label:l};};

function vCacheGet(k){
  const e=V_CACHE.get(k);if(!e)return null;
  if(e.err&&now()-e.ts>=V_ERR_TTL){vCacheDel(k);return null;}
  V_CACHE.delete(k);V_CACHE.set(k,e);
  return e;
}
function vCacheDel(k){
  const prev=V_CACHE.get(k);
  if(prev){vCacheBytes=Math.max(0,vCacheBytes-(prev.bytes||0));V_CACHE.delete(k);}
}
function vCacheSet(k,entry){
  vCacheDel(k);
  const bytes=entry.url?entry.url.length:0;
  const item={...entry,bytes};
  V_CACHE.set(k,item);
  vCacheBytes+=bytes;
  while(V_CACHE.size>V_MAX||(V_CACHE.size>1&&vCacheBytes>V_MAX_BYTES)){
    const oldest=V_CACHE.keys().next().value;
    if(oldest===k)break;
    vCacheDel(oldest);
  }
}
function ensureArtifact(c,art){
  if(!c||!art)return Promise.resolve('');
  const idx=Number.isInteger(art.index)?art.index:0,k=vKey(c,art);
  const hit=vCacheGet(k);
  if(hit)return Promise.resolve(hit.url||'');
  if(V_INFLIGHT.has(k))return V_INFLIGHT.get(k);
  const p=inv('fetch_cycle_visual_artifact',{cycleId:c.id,index:idx}).then(raw=>{
    const safe=safeImgUrl(raw);
    if(safe){
      vCacheSet(k,{url:safe,err:false,ts:now()});
      Q(`[data-vk="${CSS.escape(k)}"]`).forEach(el=>{el.innerHTML=`<img src="${X(safe)}" alt="${X(art.label||art.fileName||'Captura')}"/>`;});
    }else{
      vCacheSet(k,{url:'',err:true,ts:now()});
      Q(`[data-vk="${CSS.escape(k)}"]`).forEach(el=>{el.innerHTML=P('vth-ph','!');});
    }
    if(U.mod==='diff-modal'&&U.dmId===c.id)rDiffVisual();
    return safe;
  }).catch(()=>{
    vCacheSet(k,{url:'',err:true,ts:now()});
    Q(`[data-vk="${CSS.escape(k)}"]`).forEach(el=>{el.innerHTML=P('vth-ph','!');});
    if(U.mod==='diff-modal'&&U.dmId===c.id)rDiffVisual();
    return'';
  }).finally(()=>{V_INFLIGHT.delete(k);});
  V_INFLIGHT.set(k,p);
  return p;
}

const mkDemoSvg=(title,sub,accent,bars)=>{
  const rects=bars.map(([x,y,w,h,fill])=>`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="${fill}"/>`).join('');
  const s=`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270"><rect width="480" height="270" fill="#181b22"/><rect x="0" y="0" width="480" height="32" fill="#21252f"/><circle cx="18" cy="16" r="5" fill="${accent}"/><text x="32" y="20" fill="#e5e9f0" font-family="Segoe UI,sans-serif" font-size="12" font-weight="600">${title}</text><text x="342" y="20" fill="#9aa4b4" font-family="Consolas,monospace" font-size="11">${sub}</text><rect x="14" y="46" width="132" height="208" rx="6" fill="#202530" stroke="#313847"/><rect x="158" y="46" width="308" height="208" rx="6" fill="#14171d" stroke="#2c3342"/>${rects}</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(s)}`;
};
const DEMO_ARTS={
  'c1:0':mkDemoSvg('Split View 50:50 — QA 1366x768','0 defeitos','#e07842',[[26,64,108,14,'#2d3444'],[26,88,92,10,'#394256'],[26,112,108,42,'#282f3d'],[26,166,108,24,'#e07842'],[172,62,134,176,'#1f2531'],[316,62,136,176,'#1d2330'],[184,82,92,10,'#69b88a'],[328,82,104,10,'#6fa4e5']]),
  'c1:1':mkDemoSvg('Command Palette Ctrl+K — OKLCH','APCA Lc 84','#6fa4e5',[[26,64,108,14,'#2d3444'],[192,72,240,152,'#232936'],[206,86,212,24,'#181c24'],[206,120,212,24,'#3a2923'],[206,152,212,24,'#2a3140'],[206,184,212,24,'#2a3140']]),
  'c2:0':mkDemoSvg('Shader HDR 144Hz — Frametime P99','6.8ms / 0 hitches','#69b88a',[[26,64,108,14,'#2d3444'],[176,180,26,52,'#69b88a'],[212,164,26,68,'#69b88a'],[248,172,26,60,'#69b88a'],[284,158,26,74,'#69b88a'],[320,168,26,64,'#69b88a'],[356,174,26,58,'#69b88a'],[392,162,26,70,'#69b88a']])
};
const DEMO_DIFFS={
  c1:{ok:true,cycleId:'c1',title:'AGY 10x Phase 4 — Unified Desktop UI',repoName:'Agy-gemini-orchestrator',status:'waiting_decision',iteration:2,gitStatus:' M desktop/ui/index.html\n M desktop/ui/styles.css\n M desktop/ui/app.js',diffStat:'3 files changed, 248 insertions(+), 31 deletions(-)',diffStatShort:'3 files +248 -31',diffPreview:'diff --git a/desktop/ui/app.js b/desktop/ui/app.js\nindex 903fb48..f18a21c 100644\n--- a/desktop/ui/app.js\n+++ b/desktop/ui/app.js\n@@ -14,6 +14,12 @@ const S={tabs:[],act:null,sp:false,sec:null,sr:.54,dw:388,muted:false,rg:20};\n-function rAll(){rTop();rDockHd();rDecs();rNotices();rComp();}\n+function rAll(){rTop();rDockHd();rDecs();rCycles();rNotices();rComp();}\n+async function toggleCmd(){U.mod==="cmd-modal"?await cMod():await oMod("cmd-modal");}\n+async function openDiffModal(cycleId,visIdx=0){await oMod("diff-modal",{cycleId,visIdx});}\n@@ -178,4 +184,9 @@ async function bindTauri(){\n+  ["hotkey",({payload:p})=>handleHotkey(p?.action)]\n }\n diff --git a/desktop/ui/styles.css b/desktop/ui/styles.css\n--- a/desktop/ui/styles.css\n+++ b/desktop/ui/styles.css\n@@ -54,3 +54,8 @@\n+.tun-bar{padding:6px 10px 6px 14px;background:var(--wt);border-bottom-color:var(--wl)}\n+.vth{width:48px;height:30px;border-radius:4px;overflow:hidden}'},
  c2:{ok:true,cycleId:'c2',title:'Pipeline Shader HDR 144Hz',repoName:'Prisma',status:'running',iteration:1,gitStatus:' M src/shaders/tonemap.wgsl\n M src/renderer/frame_pacer.rs',diffStat:'2 files changed, 94 insertions(+), 18 deletions(-)',diffStatShort:'2 files +94 -18',diffPreview:'diff --git a/src/shaders/tonemap.wgsl b/src/shaders/tonemap.wgsl\n--- a/src/shaders/tonemap.wgsl\n+++ b/src/shaders/tonemap.wgsl\n@@ -22,5 +22,9 @@ fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {\n-  let out_rgb = pow(hdr_rgb, vec3<f32>(1.0 / 2.2));\n+  // Keep linear sRGB before Rgba8UnormSrgb swapchain + 1-LSB TPDF dither\n+  let dither = tpdf_noise(in.pos.xy, u.frame_idx) / 255.0;\n+  let out_rgb = clamp(aces_filmic(hdr_rgb) + dither, vec3<f32>(0.0), vec3<f32>(1.0));\n   return vec4<f32>(out_rgb, 1.0);\n }'}
};

const DEMO_DRIVE_TREE={
  'AGY-Colab':[
    {id:'fld-sh',name:'ShadowHearts',mimeType:'application/vnd.google-apps.folder',isFolder:true,isNotebook:false,size:null,modifiedTime:'2026-12-26T09:10:00Z'},
    {id:'1AbC_upscale4xNb01',name:'upscale_sdxl_4x.ipynb',mimeType:'application/vnd.google.colaboratory',isFolder:false,isNotebook:true,size:148200,modifiedTime:'2026-12-26T09:18:00Z',colabUrl:'https://colab.research.google.com/drive/1AbC_upscale4xNb01'},
    {id:'1XyZ_ocrBatchNb02',name:'ocr_textures_batch.ipynb',mimeType:'application/vnd.google.colaboratory',isFolder:false,isNotebook:true,size:92400,modifiedTime:'2026-12-25T22:40:00Z',colabUrl:'https://colab.research.google.com/drive/1XyZ_ocrBatchNb02'},
    {id:'1Pk_wave3In03',name:'textures_in_wave3.zip',mimeType:'application/zip',isFolder:false,isNotebook:false,size:65011712,modifiedTime:'2026-12-26T09:22:00Z'},
    {id:'1Pk_wave3Out04',name:'textures_out_4x.zip',mimeType:'application/zip',isFolder:false,isNotebook:false,size:142606336,modifiedTime:'2026-12-26T09:24:00Z'}
  ],
  'AGY-Colab/ShadowHearts':[
    {id:'1Sh_nb05',name:'sh1_ui_remaster_4x.ipynb',mimeType:'application/vnd.google.colaboratory',isFolder:false,isNotebook:true,size:112640,modifiedTime:'2026-12-26T08:50:00Z',colabUrl:'https://colab.research.google.com/drive/1Sh_nb05'},
    {id:'1Sh_out06',name:'textures_out_4x.zip',mimeType:'application/zip',isFolder:false,isNotebook:false,size:142606336,modifiedTime:'2026-12-26T09:20:00Z'}
  ]
};

const DEMO={
  open_gemini_tab:a=>oDT(`gemini-${gTabs().length+1}-${Date.now().toString(36).slice(-3)}`,'gemini',a.title||`Gemini ${gTabs().length+1}`,a.url||'https://gemini.google.com/app',{customTitle:!!a.title,boundRepo:a.boundRepo||'Agy-gemini-orchestrator'}),
  open_colab_tab:a=>{const u=a.url||'https://colab.research.google.com/';const existing=S.tabs.find(t=>t.kind==='colab'&&t.url===u);const l=existing?existing.label:`colab-${S.tabs.filter(t=>t.kind==='colab').length+1}`;let t=fTab(l);if(!t){t=mkT(l,'colab',a.title||(a.boundRepo?`Colab · ${a.boundRepo}`:'Google Colab'),u,{customTitle:!!a.title,boundRepo:a.boundRepo||null});S.tabs.push(t);}t.hibernated=false;if(a.splitRight&&S.act&&S.act!==l){S.sec=l;S.sp=true;}else{if(S.sp&&S.sec===l){S.sec=null;S.sp=false;}S.act=l;}rAll();return t;},
  open_antigravity_tab:a=>a.mode==='remote'?oDT('agy-remote','agy-remote','Antigravity Remoto',REM):oDT('agy-hub','agy-hub','Antigravity Hub',HUB),
  open_toolkit_tab:()=>oDT('toolkit-monitor','agy-toolkit','AGY Toolkit',TK),open_usage_panel_tab:()=>oDT('usage-panel','usage-panel','Usage Monitor',UM),
  open_usage_popup:({anchorRight,anchorBottom}={})=>({ok:true,installed:Boolean(S.um?.installed),panelUrl:UM,bounds:computeUsagePopupRect(W.innerWidth||1366,W.innerHeight||768,{right:anchorRight??((W.innerWidth||1366)-180),bottom:anchorBottom??36},S.um?.config)}),
  close_usage_popup:()=>({ok:true}),
  reposition_usage_popup:({anchorRight,anchorBottom}={})=>computeUsagePopupRect(W.innerWidth||1366,W.innerHeight||768,{right:anchorRight??((W.innerWidth||1366)-180),bottom:anchorBottom??36},S.um?.config),
  open_local_path:a=>{const p=String(a.path||'').trim();if(!p)return{ok:false,error:'Caminho inválido.'};const act=a.action||(isHtmlPath(p)?'browser':'explorer');addN({category:'system',severity:'info',title:act==='browser'?'Abrindo no navegador padrão':'Abrindo no Windows Explorer',detail:p});rNotices();return{ok:true,path:p,action:act};},
  window_minimize:()=>({ok:true}),
  window_toggle_maximize:()=>{U.winMax=!U.winMax;rWinCtrls();return U.winMax;},
  window_close:()=>({ok:true}),
  window_start_dragging:()=>({ok:true}),
  window_is_maximized:()=>Boolean(U.winMax),
  get_drive_status:()=>({ok:true,...S.ds}),
  configure_drive:a=>{const cfg=a.config||{};if(cfg.defaultFolder)S.ds.defaultFolder=String(cfg.defaultFolder).trim()||'AGY-Colab';if(cfg.clientId||cfg.clientJson)S.ds.oauthConfigured=true;if(cfg.localDriveRoot!==undefined){S.ds.localDriveRoot=String(cfg.localDriveRoot||'').trim()||null;if(S.ds.localDriveRoot&&!S.ds.connected){S.ds.connected=true;S.ds.backend='local_fs';}}rAll();return{ok:true,driveStatus:S.ds};},
  start_drive_oauth:()=>{S.ds={...S.ds,connected:true,backend:'api',oauthConfigured:true,accountEmail:S.ds.accountEmail||'jael.studio@gmail.com',storageUsedBytes:S.ds.storageUsedBytes??4820000000,storageLimitBytes:S.ds.storageLimitBytes===undefined?16106127360:S.ds.storageLimitBytes};addN({category:'drive',severity:'ok',title:'Google Drive conectado',detail:`Conta ${S.ds.accountEmail} via API v3.`});rAll();return{ok:true,authUrl:'https://accounts.google.com/o/oauth2/v2/auth',expiresInSec:300};},
  disconnect_drive:()=>{S.ds={...S.ds,connected:false,accountEmail:null,storageUsedBytes:null,storageLimitBytes:null,activeTransfers:[]};rAll();return{ok:true,driveStatus:S.ds};},
  list_drive_files:a=>{const dp=cleanDrivePath(a.drivePath||S.ds.defaultFolder||'AGY-Colab'),q=normQ(a.query||'');let items=DEMO_DRIVE_TREE[dp]||DEMO_DRIVE_TREE['AGY-Colab']||[];if(q)items=Object.values(DEMO_DRIVE_TREE).flat().filter(it=>normQ(it.name).includes(q));return{ok:true,backend:S.ds.backend||'api',drivePath:dp||'/',folderExists:true,count:items.length,items};},
  drive_upload_file:a=>{const fn=sanitizeFileName(a.localPath||'pack.zip'),dp=a.drivePath||joinDrivePath(S.ds.defaultFolder||'AGY-Colab',fn),id=`tx_${Date.now()}`;S.ds.activeTransfers=[...(S.ds.activeTransfers||[]),{transferId:id,direction:'upload',fileName:fn,repoName:a.repo||'',drivePath:dp,transferredBytes:12582912,totalBytes:12582912,pct:100,bytesPerSec:19400000,status:'completed',updatedAt:new Date().toISOString()}].slice(-6);addN({category:'drive',severity:'ok',title:`Enviado: ${fn}`,detail:`${dp} (${a.repo||'repo'})`,repoName:a.repo||null});rAll();return{ok:true,fileId:`demo_${id}`,drivePath:dp,bytes:12582912};},
  drive_download_file:a=>{const fn=sanitizeFileName(a.drivePath||a.localPath||'saida.zip'),id=`tx_${Date.now()}`;S.ds.activeTransfers=[...(S.ds.activeTransfers||[]),{transferId:id,direction:'download',fileName:fn,repoName:a.repo||'',drivePath:a.drivePath||'',transferredBytes:24117248,totalBytes:24117248,pct:100,bytesPerSec:22800000,status:'completed',updatedAt:new Date().toISOString()}].slice(-6);addN({category:'drive',severity:'ok',title:`Baixado: ${fn}`,detail:`Salvo em ${a.localPath} (${a.repo||'repo'})`,repoName:a.repo||null});rAll();return{ok:true,localPath:a.localPath,bytes:24117248};},
  manage_colab_watch_job:a=>{const act=String(a.action||'list').toLowerCase(),j=a.job||{};if(act==='watch'){const nj={id:`cw_${Date.now().toString(36)}`,repoName:j.repo||S.repos[0]?.name||'Agy-gemini-orchestrator',drivePath:j.drivePath||'AGY-Colab/out.zip',localDestPath:j.localPath||'work/colab/out.zip',notebookUrl:j.notebookUrl||null,status:'watching',lastCheckedAt:new Date().toISOString()};S.ds.watchedJobs=[nj,...(S.ds.watchedJobs||[])];addN({category:'colab',severity:'info',title:`Vigiando saída Colab`,detail:`${nj.drivePath} em ${nj.repoName}`,repoName:nj.repoName});rAll();return{ok:true,job:nj,jobs:S.ds.watchedJobs};}if(act==='cancel'){const target=(S.ds.watchedJobs||[]).find(x=>x.id===j.jobId);if(target)target.status='cancelled';rAll();return{ok:true,job:target||null,jobs:S.ds.watchedJobs};}return{ok:true,jobs:S.ds.watchedJobs||[]};},
  switch_tab:a=>{const t=fTab(a.label);if(t){t.hibernated=false;if(t.status==='hibernated')t.status='idle';if(S.sp&&S.sec===t.label&&S.act!==t.label)S.sec=S.act;S.act=t.label;}return rOk();},
  set_split_view:a=>{if(a.ratio!=null)setSpUi(a.ratio);if(!a.enabled){S.sp=false;return rOk();}let s=a.secondaryLabel&&fTab(a.secondaryLabel)?a.secondaryLabel:(S.sec&&S.sec!==S.act&&fTab(S.sec)?S.sec:null);if(!s&&S.act!=='toolkit-monitor'){if(!fTab('toolkit-monitor'))S.tabs.push(mkT('toolkit-monitor','agy-toolkit','AGY Toolkit',TK));s='toolkit-monitor';}s=s||S.tabs.find(x=>x.label!==S.act)?.label||null;if(s===S.act)S.act=S.tabs.find(x=>x.label!==s)?.label||S.act;if(s&&fTab(s))fTab(s).hibernated=false;S.sec=s;S.sp=!!(s&&s!==S.act);return rOk();},
  set_split_ratio:a=>(setSpUi(a.ratio),S.sr),swap_split_panes:()=>{if(S.sp&&S.act&&S.sec)[S.act,S.sec]=[S.sec,S.act];return rOk();},
  update_gemini_tab_meta:a=>{const t=fTab(a.label);if(!t)return{ok:false,error:'Não encontrada.'};if(a.boundRepo!=null)t.boundRepo=String(a.boundRepo).trim()||null;if(a.title!=null){const s=String(a.title).trim();t.customTitle=!!s;t.title=s||t.detectedTitle||(t.boundRepo?`Gemini · ${t.boundRepo}`:t.label);}if(a.url?.trim())t.url=a.url.trim();return rAll(),t;},
  reorder_tabs:a=>{const r=[...S.tabs],n=[];(a.orderedLabels||[]).forEach(l=>{const i=r.findIndex(x=>x.label===l);if(i!==-1)n.push(r.splice(i,1)[0]);});S.tabs=n.concat(r);return rAll(),S.tabs;},
  hibernate_tab:a=>{const t=fTab(a.label);if(t){t.hibernated=true;t.status='hibernated';if(S.sec===t.label){S.sec=null;S.sp=false;}}return rOk();},
  close_tab:a=>{const i=S.tabs.findIndex(x=>x.label===a.label);if(i!==-1){S.tabs.splice(i,1);if(S.sec===a.label){S.sec=null;S.sp=false;}if(S.act===a.label)S.act=S.tabs.find(x=>x.label!==S.sec)?.label||S.tabs[0]?.label||null;}return rOk();},
  set_dock_width:a=>(setDock(a.width),{ok:true}),
  set_dock_tab:a=>{const t=a.tab==='toolkit'?'toolkit':'central';S.dockTab=t;rDockTab();return t;},
  set_gemini_tab_pinned:a=>{const t=fTab(a.label);if(!t||t.kind!=='gemini')return{ok:false,error:'Conversa Gemini não encontrada.'};t.pinnedAsTab=Boolean(a.pinned);rAll();return t;},
  set_notifications_muted:a=>((S.muted=!!a.muted),rDockHd(),{ok:true}),
  actuate_gemini_decision:({label,request:rq})=>{const t=fTab(label);if(t){if(rq?.mode!=='composer_prompt')t.activeDecisionCard=null;else t.pendingQuestion=null;t.status='streaming';}S.notices.forEach(n=>{if(n.tabLabel===label&&n.decisionCard)n.resolved=true;});return{ok:true,verified:true,verificationSignal:'user_turn_added'};},
  gemini_quick_action:({label,action,params})=>{const t=fTab(label);if(!t)return{ok:false,errorReason:'tab_not_found',message:'Aba Gemini não encontrada.'};if(action==='toggle_auto_continue'){t.autoContinue=!t.autoContinue;rAll();return{ok:true,label:t.label,autoContinue:t.autoContinue};}t.hibernated=false;if(action==='retry_turn'){t.status='streaming';t.liveTelemetry={...(t.liveTelemetry||{}),activity:'generating',errorBanner:null,streamHung:false,streamingElapsedMs:0};rAll();return{ok:true,verified:true,action};}t.status='streaming';t.liveTelemetry={...(t.liveTelemetry||{}),activity:action==='review_now'?'calling_tool':'generating',activeToolLabel:action==='review_now'?'Agy Orchestrator':null,streamingElapsedMs:400};const msgMap={review_now:'Pedido de revisão enviado',send_repo_context:'Contexto do repositório enviado',continue_plan:'Continuação do plano enviada',send_diff:`Diff do ciclo ${params?.cycleId||''} enviado`,send_artifact:`Captura #${(params?.artifactIndex??0)+1} enviada`};addN({category:'gemini',severity:'info',title:msgMap[action]||`Ação ${action}`,detail:t.title||t.label,tabLabel:t.label,repoName:t.boundRepo||null});rAll();return{ok:true,verified:true,action};},
  spawn_handoff_gemini_tab:({sourceLabel,hibernateSource})=>{const src=fTab(sourceLabel);const repo=src?.boundRepo||null,l=`gemini-${gTabs().length+1}-${Date.now().toString(36).slice(-3)}`,ti=repo?`Gemini · ${repo} (cont.)`:`Gemini ${gTabs().length+1}`;const nt=mkT(l,'gemini',ti,'https://gemini.google.com/app',{boundRepo:repo,autoContinue:Boolean(src?.autoContinue),liveTelemetry:{activity:'generating',detectedModel:src?.liveTelemetry?.detectedModel||'2.5 Pro',turnCount:1,contextHeavy:false,streamingElapsedMs:300,charsPerSec:95}});S.tabs.push(nt);if(src&&hibernateSource){src.hibernated=true;src.status='hibernated';}S.act=nt.label;addN({category:'gemini',severity:'ok',title:'Novo chat com resumo criado',detail:`Contexto transferido${repo?` (${repo})`:''}.`,tabLabel:nt.label,repoName:repo});rAll();return{ok:true,tabLabel:nt.label,sourceLabel};},
  wake_tab:a=>{const t=fTab(a.label);if(!t)return{ok:false,error:'Aba não encontrada.'};t.hibernated=false;if(t.status==='hibernated')t.status=t.pendingQuestion?'waiting_question':'idle';S.cycles.forEach(c=>{if(c.linkedTabLabel===t.label){c.linkedTabHibernated=false;c.linkedTabStatus=t.status;}});if(a.focus===true){if(S.sp&&S.sec===t.label&&S.act&&S.act!==t.label)S.sec=S.act;S.act=t.label;}rAll();return t;},
  continue_cycle:a=>{const c=S.cycles.find(x=>x.id===a.cycleId);if(!c)return{ok:false,reason:'cycle_not_found',message:'Ciclo não encontrado.'};if(c.status==='approved')return{ok:false,reason:'already_approved',message:'Ciclo já foi aprovado.'};const t=fTab(c.linkedTabLabel)||gTabs().find(x=>(x.boundRepo||'').toLowerCase()===(c.repoName||'').toLowerCase());if(!t)return{ok:false,reason:'no_linked_gemini_tab',message:'Nenhuma aba Gemini vinculada a este ciclo.'};t.hibernated=false;if(t.status==='hibernated')t.status=t.pendingQuestion?'waiting_question':'idle';c.linkedTabLabel=t.label;c.linkedTabTitle=t.title;c.linkedTabHibernated=false;c.linkedTabStatus=t.status;let resumed=false,needsWake=false;if(c.status==='changes_requested'){c.status='executing';c.antigravityRunning=true;c.latestStep='Aplicando ajustes';resumed=true;}else if(c.status==='paused'||c.status==='failed'||c.status==='stopped'||c.status==='planned'||(c.status==='executing'&&!c.antigravityRunning)){c.status='awaiting_review';c.antigravityRunning=false;c.latestStep='Aguardando revisão Gemini';needsWake=true;}else if(c.status==='awaiting_review'){needsWake=true;}if(a.focusTab===true)S.act=t.label;rAll();return{ok:true,action:'continue',cycleId:c.id,status:c.status,resumedExecution:resumed,needsGeminiWake:needsWake,tabLabel:t.label};},
  get_nb3_status:()=>({ok:true,...(S.nb3||DEF_NB3())}),
  enqueue_nb3_item:a=>{const nb=S.nb3||DEF_NB3(),id=`nb3_${Date.now().toString(36)}`,inP=String(a.inputPath||'work/in.png').trim();const it={id,batchId:a.batchId||`batch_${Date.now().toString(36)}`,repo:a.repo||S.repos[0]?.name||'Agy-gemini-orchestrator',inputPath:inP,deliveredPath:null,destDir:a.delivery?.destDir||a.destDir||null,prompt:String(a.prompt||'Upscale 4x'),aspectRatio:a.aspectRatio||'auto',priority:Number.isFinite(+a.priority)?+a.priority:5,status:'queued',attempts:0,maxAttempts:3,lastError:null,sourceSession:a.sourceSession||null,updatedAt:new Date().toISOString()};nb.activeItems=[it,...(nb.activeItems||[])];recomputeNb3Counts(nb);S.nb3=nb;addN({category:'nb3',severity:'info',title:`NB3 enfileirado: ${sanitizeFileName(inP)}`,detail:`${it.aspectRatio} · P${it.priority}`,repoName:it.repo});rAll();return{ok:true,item:it,status:nb};},
  manage_nb3_queue:a=>{const nb=S.nb3||DEF_NB3(),act=String(a.action||'').toLowerCase();if(act==='pause'){nb.paused=true;nb.pauseReason=a.reason||'Pausa manual';}else if(act==='resume'){nb.paused=false;nb.pauseReason=null;nb.resumeAt=null;nb.running=true;}else if(act==='import_legacy'){const imp={id:`leg_${Date.now().toString(36)}`,batchId:'legacy_fila',repo:S.repos[0]?.name||'Agy-gemini-orchestrator',inputPath:'_gemini/fila_item_190.png',prompt:'Remaster 4x legado',aspectRatio:'auto',priority:5,status:'queued',attempts:0,maxAttempts:3,updatedAt:new Date().toISOString()};nb.activeItems=[...(nb.activeItems||[]),imp];nb.legacyPendingCount=Math.max(0,(nb.legacyPendingCount||1)-1);}else if(act==='supersede_legacy'){if(!a.confirm)return{ok:false,message:'Confirmação obrigatória.'};nb.legacyLockHeld=false;nb.legacyActive=false;nb.running=true;addN({category:'nb3',severity:'ok',title:'Controle do RODAR.bat assumido',detail:'Worker nativo ativo sem janela .bat.'});}else if(act==='reorder'){const list=[...(nb.activeItems||[])],idx=list.findIndex(x=>x.id===a.itemId);if(idx!==-1){const tgt=a.direction==='up'?Math.max(0,idx-1):a.direction==='down'?Math.min(list.length-1,idx+1):idx;const[mv]=list.splice(idx,1);list.splice(tgt,0,mv);nb.activeItems=list;}}else if(act==='retry'){const rIdx=(nb.recentItems||[]).findIndex(x=>x.id===a.itemId);if(rIdx!==-1){const[it]=nb.recentItems.splice(rIdx,1);it.status='queued';it.lastError=null;nb.activeItems=[it,...(nb.activeItems||[])];}else{const it=(nb.activeItems||[]).find(x=>x.id===a.itemId);if(it){it.status='queued';it.lastError=null;}}}else if(act==='cancel'||act==='remove'){const aIdx=(nb.activeItems||[]).findIndex(x=>x.id===a.itemId);if(aIdx!==-1){const[it]=nb.activeItems.splice(aIdx,1);if(act==='cancel'){it.status='cancelled';nb.recentItems=[it,...(nb.recentItems||[])];}}else if(act==='remove'){nb.recentItems=(nb.recentItems||[]).filter(x=>x.id!==a.itemId);}}recomputeNb3Counts(nb);S.nb3=nb;rAll();return{ok:true,status:nb};},
  update_host_config:a=>(S.hc={...S.hc,...a},rAll(),S.hc),control_cycle:a=>{const c=S.cycles.find(x=>x.id===a.cycleId);if(c){c.status=a.action==='pause'?'paused':a.action==='resume'?'running':'stopped';if(a.action==='pause'||a.action==='stop')c.antigravityRunning=false;}return rOk();},
  list_plugins:()=>S.plugins,refresh_usage_monitor:()=>S.um,
  repair_public_tunnel:()=>{if(S.hc.mode==='remote')return Promise.reject(new Error('Reparo de Tailscale Funnel só está disponível no Modo Local.'));S.bs={...S.bs,publicUrl:S.bs.publicUrl||'https://carbon-workstation.ts.net',tunnelHealthy:true};addN({category:'system',severity:'ok',title:'Túnel MCP público restaurado',detail:'Tailscale Funnel reativado para localhost:4877.'});rAll();return'Tailscale Funnel ativo em https://carbon-workstation.ts.net';},
  set_ram_guard_minutes:a=>{const m=+a.minutes;S.rg=m===0?0:cl(m,5,240);rAll();return S.rg;},
  get_cycle_diff_details:a=>DEMO_DIFFS[a.cycleId]||{ok:true,cycleId:a.cycleId,title:a.cycleId,repoName:'',status:'idle',iteration:1,gitStatus:'',diffStat:'',diffStatShort:'',diffPreview:''},
  fetch_cycle_visual_artifact:a=>DEMO_ARTS[`${a.cycleId}:${a.index}`]||'',
  activate_project_workspace:a=>{const rn=String(a.repoName||'').trim();let t=gTabs().find(x=>(x.boundRepo||'').toLowerCase()===rn.toLowerCase()),cr=false;if(!t){cr=true;const l=`gemini-${gTabs().length+1}-${Date.now().toString(36).slice(-3)}`;t=mkT(l,'gemini',`Gemini · ${rn}`,'https://gemini.google.com/app',{boundRepo:rn});S.tabs.push(t);}t.hibernated=false;if(t.status==='hibernated')t.status='idle';S.act=t.label;if(a.splitWithToolkit){if(!fTab('toolkit-monitor'))S.tabs.push(mkT('toolkit-monitor','agy-toolkit','AGY Toolkit',TK));S.sec='toolkit-monitor';S.sp=true;}else if(S.sp&&S.sec===t.label){S.sec=S.tabs.find(x=>x.label!==t.label)?.label||null;S.sp=!!S.sec;}rAll();return{ok:true,tabLabel:t.label,repoName:rn,created:cr,splitEnabled:S.sp};}
};

function hydrateDemo(){
  const m=new URLSearchParams(location.search).get('demo')||'',ts=Date.now(),hib=m==='hibernated',GU='https://gemini.google.com/app/';
  S.rg=10;
  S.bs={connected:true,connectorWarm:true,url:BR,mode:'local',publicUrl:'https://carbon-workstation.ts.net',tunnelHealthy:m==='host'?false:true};
  S.repos=[
    {name:'Agy-gemini-orchestrator',path:'C:\\src\\Agy-gemini-orchestrator',branch:'main',dirty:true},
    {name:'Prisma',path:'C:\\src\\Prisma',branch:'hdr-144',dirty:true},
    {name:'agy-toolkit',path:'C:\\src\\agy-toolkit',branch:'main',dirty:false},
    {name:'psxrecomp',path:'C:\\src\\psxrecomp',branch:'spu2-fix',dirty:false}
  ];
  S.tabs=m==='empty'?[]:[
    ['gemini-carbon','gemini','AGY 10x — Desktop UI',GU+'c8f2a91b',{customTitle:true,boundRepo:'Agy-gemini-orchestrator',status:hib?'hibernated':(m==='split'?'idle':'waiting_decision'),hibernated:hib,autoContinue:true,liveTelemetry:{activity:'idle',detectedModel:'2.5 Pro',turnCount:12,contextHeavy:false},activeDecisionCard:(hib||m==='split')?null:{questionText:'Estratégia ao redimensionar sobre WebViews?',options:['Debounce 50ms','Por evento','Ao soltar'].map((label,index)=>({index,label,kind:'radio',checked:index===0})),hasFreeTextInput:true,freeTextPlaceholder:'Nota opcional...',submitLabel:'Enviar resposta'}}],
    ['gemini-prisma','gemini','Pipeline Shader HDR 144Hz',GU+'p5d9e402',{boundRepo:'Prisma',status:'waiting_question',autoContinue:false,liveTelemetry:{activity:'calling_tool',activeToolLabel:'Agy Orchestrator',detectedModel:'2.5 Pro',thoughtExcerpt:'Verificando métricas de frametime P99...',streamingElapsedMs:8400,charsPerSec:112,turnCount:m==='heavy'?42:18,contextHeavy:m==='heavy'},pendingQuestion:{kind:'confirmation',questionText:'Posso aplicar o patch de 4x upscale no atlas de UI?',confidence:'high',matchedRule:'confirmation_pt',turnHash:'th-demo-1',detectedAt:new Date(ts-15000).toISOString()}}],
    ['gemini-recomp','gemini','Diagnóstico SPU2 e Walkmesh',GU+'r9a4c112',{boundRepo:'psxrecomp',hibernated:true,status:'hibernated',liveTelemetry:{activity:'idle',detectedModel:'Flash',turnCount:6,contextHeavy:false}}],
    ['agy-hub','agy-hub','Antigravity Hub','http://127.0.0.1:64612'],
    ['toolkit-monitor','agy-toolkit','AGY Toolkit',TK],
    ...(m==='split'||m==='drive'?[['colab-1','colab','Colab · upscale_sdxl_4x','https://colab.research.google.com/drive/1AbC_upscale4xNb01',{customTitle:true,boundRepo:'Agy-gemini-orchestrator',status:'running'}]]:[])
  ].map(a=>mkT(...a));
  S.act=m==='split'?'agy-hub':(S.tabs[0]?.label||null);
  if(m==='split'){S.sp=true;S.sec='colab-1';S.sr=.50;}
  S.nb3={
    running:true,
    paused:m==='nb3-paused',
    pauseReason:m==='nb3-paused'?'Rate limit 429 (cota 5h)':null,
    resumeAt:m==='nb3-paused'?new Date(ts+600000).toISOString():null,
    concurrency:4,
    weeklyReservePct:10,
    legacyDir:'C:\\src\\Arte 2D para upscale\\_gemini',
    legacyActive:m==='nb3-legacy',
    legacyLockHeld:m==='nb3-legacy',
    legacyPendingCount:m==='nb3-legacy'?189:0,
    counts:{queued:2,running:1,validating:0,completed:4,failed:1,cancelled:0,paused:0,total:8},
    quota:{weeklyRemainingPct:68,fiveHourRemainingPct:82,checkedAt:new Date(ts-30000).toISOString(),resetAt:null},
    activeItems:[
      {id:'nb3-run-1',batchId:'batch-ui',repo:'Agy-gemini-orchestrator',inputPath:'work/ui/hud_frame.png',destDir:'work/ampliadas',prompt:'Upscale 4x preservando nitidez de texto',aspectRatio:'16:9',priority:10,status:'running',attempts:1,maxAttempts:3,sourceSession:{tabLabel:'gemini-prisma'}},
      {id:'nb3-q-2',batchId:'batch-ui',repo:'Agy-gemini-orchestrator',inputPath:'work/ui/crest_emblem.png',destDir:'work/ampliadas',prompt:'Upscale 4x estilo pintura',aspectRatio:'1:1',priority:5,status:'queued',attempts:0,maxAttempts:3},
      {id:'nb3-q-3',batchId:'batch-sh',repo:'psxrecomp',inputPath:'work/portraits/alice.png',destDir:'work/ampliadas',prompt:'Upscale 4x retrato',aspectRatio:'4:3',priority:3,status:'queued',attempts:0,maxAttempts:3}
    ],
    recentItems:[
      {id:'nb3-ok-1',batchId:'batch-ui',repo:'Agy-gemini-orchestrator',inputPath:'work/ui/logo_title.png',deliveredPath:'work/ampliadas/logo_title.png',prompt:'Upscale 4x logo',aspectRatio:'16:9',priority:10,status:'completed',attempts:1,maxAttempts:3},
      {id:'nb3-err-1',batchId:'batch-sh',repo:'psxrecomp',inputPath:'work/ui/atlas_02.png',prompt:'Upscale 4x atlas',aspectRatio:'1:1',priority:5,status:'failed',attempts:3,maxAttempts:3,lastError:'SHA-256 mismatch após tentativa 3'}
    ],
    batches:[
      {batchId:'batch-ui',label:'Wave 4 — UI Remaster',repo:'Agy-gemini-orchestrator',status:'running',completed:4,total:6,destDir:'work/ampliadas',manifestPath:'C:\\src\\Agy-gemini-orchestrator\\work\\ampliadas\\manifest.json',sourceSession:{tabLabel:'gemini-prisma'}},
      {batchId:'batch-sh',label:'Retratos SPU2',repo:'psxrecomp',status:'queued',completed:0,total:2,destDir:'work/ampliadas',sourceSession:{tabLabel:'gemini-recomp'}}
    ],
    updatedAt:new Date(ts).toISOString()
  };
  S.ds={
    connected:true,
    backend:'api',
    accountEmail:'jael.studio@gmail.com',
    defaultFolder:'AGY-Colab',
    storageUsedBytes:4820000000,
    storageLimitBytes:16106127360,
    oauthConfigured:true,
    localDriveRoot:null,
    activeTransfers:(m==='drive'||m==='split')?[{
      transferId:'tx-demo-1',
      direction:'upload',
      fileName:'textures_in_wave3.zip',
      repoName:'Agy-gemini-orchestrator',
      drivePath:'AGY-Colab/textures_in_wave3.zip',
      transferredBytes:41607495,
      totalBytes:65011712,
      pct:64,
      bytesPerSec:19293798,
      status:'running',
      updatedAt:new Date(ts-2000).toISOString()
    }]:[],
    watchedJobs:(m==='drive'||m==='split')?[{
      id:'cw-demo-1',
      repoName:'Agy-gemini-orchestrator',
      drivePath:'AGY-Colab/ShadowHearts/textures_out_4x.zip',
      localDestPath:'work/colab/textures_out_4x.zip',
      notebookUrl:'https://colab.research.google.com/drive/1AbC_upscale4xNb01',
      status:'watching',
      lastCheckedAt:new Date(ts-8000).toISOString()
    }]:[]
  };
  U.drvPath=S.ds.defaultFolder;
  U.drvFiles=DEMO_DRIVE_TREE['AGY-Colab'];
  S.um=m==='no-usage'?{installed:false}:{installed:true,activeSessions:2,subagentSessions:0,tokensPerSec:144.9,avgTokensPerSec:120.9,ttftSec:4.4,contextUsedPct:34.9,sessionTokens:1425119,sessionCostUsd:1.07,latestStepCostUsd:0.0981,stepCount:11,quota5hPct:14.9,quota5hRemainingPct:85.1,quotaWeeklyPct:63.5,quotaWeeklyRemainingPct:36.5,activePool:'Gemini',activeModel:'Gemini Neon (High)',quotaIsStale:false,panelUrl:UM,config:{showTopbarMultiSession:true,topbarMultiSessionMode:'show',multiSessionCapsuleStyle:'full',topbarCapsuleSlots:['tps','session_tokens','context','session_cost','gemini_quota'],quotaDisplayMode:'remaining',quotaResetTimeFormat:'relative',popoverWidthMode:'auto',popoverWidth:580}};
  S.tk={lsConnected:true,queueRunning:1,queuePending:1,cpuPct:31,gpuPct:14,ramPct:52,activeJobs:[{name:'cargo check desktop',kind:'Build',state:'running'},{name:'node --test bridge',kind:'Teste',state:'pending'}]};
  S.cycles=(m==='split'?[
    {id:'c1',title:'AGY 10x Phase 4 — Unified Desktop UI',repoName:'Agy-gemini-orchestrator',repoPath:'C:\\src\\Agy-gemini-orchestrator',status:'executing',antigravityRunning:true,iteration:2,maxIterations:3,executorModel:'neon-high',updatedAt:new Date(ts-25000).toISOString(),latestStep:'Validação visual 1366x768',progressPct:80,diffStatShort:'3 files +248 -31',durationMs:134000,combinedTotalTokens:124600,linkedTabLabel:'gemini-carbon',linkedTabTitle:'AGY 10x — Desktop UI',linkedTabStatus:'idle',linkedTabHibernated:false,linkedTabQuestion:null,visualArtifacts:[{index:0,fileName:'split.png',label:'Split 50:50'}]}
  ]:[
    {id:'c1',title:'AGY 10x Phase 4 — Unified Desktop UI',repoName:'Agy-gemini-orchestrator',repoPath:'C:\\src\\Agy-gemini-orchestrator',status:'awaiting_review',antigravityRunning:false,iteration:2,maxIterations:3,executorModel:'neon-high',updatedAt:new Date(ts-25000).toISOString(),latestStep:'Antigravity session finished',progressPct:90,diffStatShort:'3 files +248 -31',durationMs:134000,combinedTotalTokens:124600,linkedTabLabel:'gemini-recomp',linkedTabTitle:'Diagnóstico SPU2 e Walkmesh',linkedTabStatus:'hibernated',linkedTabHibernated:true,linkedTabQuestion:null,visualArtifacts:[{index:0,fileName:'split.png',label:'Split 50:50'},{index:1,fileName:'cmd.png',label:'Paleta Ctrl+K'}]},
    {id:'c2',title:'Pipeline Shader HDR 144Hz',repoName:'Prisma',repoPath:'C:\\src\\Prisma',status:'executing',antigravityRunning:true,iteration:1,maxIterations:3,executorModel:'neon-xhigh',updatedAt:new Date(ts-60000).toISOString(),latestStep:'Build & test HDR',progressPct:68,diffStatShort:'2 files +94 -18',durationMs:48000,combinedTotalTokens:68400,linkedTabLabel:'gemini-prisma',linkedTabTitle:'Pipeline Shader HDR 144Hz',linkedTabStatus:'waiting_question',linkedTabHibernated:false,linkedTabQuestion:{kind:'confirmation',questionText:'Posso aplicar o patch de 4x upscale no atlas de UI?',confidence:'high',matchedRule:'confirmation_pt',turnHash:'th-demo-1',detectedAt:new Date(ts-15000).toISOString()},visualArtifacts:[{index:0,fileName:'hdr.png',label:'Frametime HDR'}]}
  ]);
  S.plugins=[
    {slug:'agy-toolkit',displayName:'AGY Toolkit',version:'2.4.0',description:'Fila e QA visual.',isCore:true,hasWebPanel:true,routedTargets:['Hooks','MCP','Painel Web']},
    {slug:'usage-monitor',displayName:'Usage Monitor',version:'1.6.6',description:'Tokens/s e cotas.',isUsageMonitor:true,hasWebPanel:true,routedTargets:['MCP','Cápsula']}
  ];
  S.notices=[
    ['n1',30,'cycle','info','Prisma: análise de frametime','Etapa 2 de 4.','gemini-prisma','c2','Prisma'],
    ['n2',75,'queue','info','fila-build: cargo check desktop','1 rodando, 1 fila.','toolkit-monitor',null,'Agy-gemini-orchestrator'],
    ['n3',140,'system','ok','Bridge MCP 24/7 aquecido','127.0.0.1:4877',null,null,null]
  ].map(([id,s,category,severity,title,detail,tabLabel,cycleId,repoName])=>({id,ts:ts-s*1000,category,severity,title,detail,tabLabel,cycleId,repoName}));
  rAll();
  if(m==='plugins')oMod('plugins-modal');
  if(m==='host')oMod('host-modal');
  if(m==='cmd')oMod('cmd-modal');
  if(m==='diff')openDiffModal('c1',0);
  if(m==='drive')oMod('drive-modal');
  if(m==='nb3'||m==='nb3-legacy'||m==='nb3-paused')oMod('nb3-modal');
  if(m==='gem-pop'){U.eg='gemini-prisma';oPop();}
  if(m==='dock-toolkit'){S.dockTab='toolkit';rDockTab();}
  if(m==='pinned-tabs'){const g0=gTabs()[0];if(g0)g0.pinnedAsTab=true;rAll();}
}

function rGemBtn(){
  const gs=gTabs(),act=gs.find(t=>t.label===S.act)||gs.find(t=>S.sp&&t.label===S.sec)||gs[0]||null;
  const hibCount=gs.filter(t=>t.hibernated).length;
  const permCount=gs.filter(hasTabPerm).length;
  const askCount=gs.filter(hasTabAsk).length;
  const telLive=act&&isTelLive(act),telErr=act&&isTelErr(act),telSub=act&&(telLive||telErr)?fmtTelSub(act):'';
  $('gem-grp').classList.toggle('on',gs.some(t=>t.label===S.act));sa($('gem-dd-btn'),'aria-expanded',U.go);
  $('gem-dot').className=`dot ${permCount>0?'d-perm':gs.some(t=>t.status==='waiting_decision'||t.activeDecisionCard||t.status==='waiting_question'||t.pendingQuestion)?'d-acc':(act?dTab(act):'d-slp')}`;
  $('gem-lbl').textContent=act?act.title:'Gemini';$('gem-cnt').textContent=String(gs.length);$('gem-cnt').hidden=!gs.length;
  const gsEl=$('gem-sub');if(gsEl){gsEl.hidden=!telSub;gsEl.textContent=telSub;gsEl.className=`gsub num${telErr?' err':telLive?' run':''}`;}
  const mdl=act?.liveTelemetry?.detectedModel?` (${act.liveTelemetry.detectedModel})`:'';
  const alertTipParts=[];
  if(permCount>0)alertTipParts.push(`${permCount} ${permCount===1?'permissão pendente':'permissões pendentes'}`);
  if(askCount>0)alertTipParts.push(`${askCount} ${askCount===1?'pergunta pendente':'perguntas pendentes'}`);
  $('gem-dd-btn').title=`${act?act.title:'Conversas Gemini'}${mdl}${telSub?` — ${telSub}`:''}${alertTipParts.length?` — ${alertTipParts.join(' · ')}`:''}`;
  const gh=$('gem-hib');
  if(gh){
    const hk=hibCount>0?String(hibCount):'__none__';
    if(hibCount>0){
      gh.hidden=false;
      gh.title=`${hibCount} conversa(s) hibernada(s)`;
      if(hk!==U.gemHibKey||!gh.innerHTML){U.gemHibKey=hk;gh.innerHTML=svg('mn','ico ixs')+P('',String(hibCount));}
    }else{
      gh.hidden=true;
      if(hk!==U.gemHibKey||gh.innerHTML!==''){U.gemHibKey=hk;gh.innerHTML='';}
    }
  }
  const gq=$('gem-q');if(gq){
    if(permCount>0||askCount>0){
      gq.hidden=false;
      gq.textContent=permCount>0&&askCount>0?`${permCount}! · ${askCount}?`:permCount>0?`${permCount}!`:`${askCount}?`;
      gq.className=`bcnt qask num pulse${permCount>0?' perm':''}`;
      gq.title=alertTipParts.join(' · ');
    }else{
      gq.hidden=true;gq.textContent='';gq.className='bcnt qask num';gq.title='';
    }
  }
}
function rGemRepos(){
  const proj=$('gem-proj'),listEl=$('gp-repo-list'),cntEl=$('gp-repo-cnt'),clrEl=$('gp-repo-clr'),qEl=$('gp-repo-q');
  const allRepos=(S.repos||[]).map(r=>typeof r==='string'?{name:r,branch:'',path:'',dirty:false}:r).filter(r=>r&&r.name);
  if(proj)proj.hidden=!allRepos.length;
  const q=U.repoQ||'';
  if(qEl&&D.activeElement!==qEl&&qEl.value!==q)qEl.value=q;
  if(clrEl)clrEl.hidden=!q.length;
  if(!allRepos.length){
    if(listEl&&(U.gemReposKey!=='__none__'||listEl.innerHTML!=='')){U.gemReposKey='__none__';listEl.innerHTML='';}
    if(cntEl)cntEl.textContent='0';
    if(U.go)refreshOverlayCutoutsIfChanged();
    return[];
  }
  const filtered=getFilteredRepos(q);
  if(cntEl)cntEl.textContent=q.trim()?`${filtered.length}/${allRepos.length}`:String(allRepos.length);
  if(!listEl)return filtered;
  if(!filtered.length){
    if(U.gemReposKey!=='__empty__'||!listEl.innerHTML){U.gemReposKey='__empty__';listEl.innerHTML=E('empty gp-repo-empty','Nenhum repositório encontrado.');if(U.go)refreshOverlayCutoutsIfChanged();}
    return filtered;
  }
  const rk=filtered.map(r=>`${r.name}|${r.dirty?1:0}`).join('\n');
  if(rk===U.gemReposKey&&listEl.innerHTML)return filtered;
  U.gemReposKey=rk;
  listEl.innerHTML=filtered.map(r=>{
    const nm=r.name,dirty=Boolean(r.dirty);
    return `<div class="gp-repo-row" role="listitem">${B('gp-repo-main row',` data-a="pw" data-repo="${X(nm)}" title="Abrir workspace ${X(nm)}"`,(dirty?dot('d-acc'):dot('d-ok'))+P('gp-repo-nm',X(nm)))}${B('gp-repo-sp',` data-a="pws" data-repo="${X(nm)}" aria-label="Abrir ${X(nm)} + Toolkit dividido" title="Abrir ${X(nm)} + AGY Toolkit dividido"`,svg('sp','ico ixs')+P('','Dividir'))}</div>`;
  }).join('');
  if(U.go)refreshOverlayCutoutsIfChanged();
  return filtered;
}
function computeGemListKey(gs){
  if(!gs.length)return'__empty__';
  return gs.map(t=>{
    const l=t.label,lt=t.liveTelemetry||null,hasP=hasTabPerm(t),hasQ=hasTabAsk(t),telErr=isTelErr(t),telLive=isTelLive(t);
    const preTxt=hasP&&t.pendingPermission?.promptText?t.pendingPermission.promptText:(hasQ&&t.pendingQuestion?.questionText?t.pendingQuestion.questionText:(telLive&&lt?.thoughtExcerpt?lt.thoughtExcerpt:''));
    return `${l}|${l===S.act?1:0}|${S.sp&&l===S.sec?1:0}|${t.title||''}|${t.customTitle?1:0}|${t.url||''}|${t.boundRepo||''}|${dTab(t)}|${t.hibernated?1:0}|${t.pinnedAsTab?1:0}|${hasP?1:0}|${hasQ?1:0}|${lt?.detectedModel||''}|${telErr?1:0}|${telLive?1:0}|${telErr||telLive?fmtTelSub(t):''}|${lt?.streamHung?1:0}|${lt?.contextHeavy?1:0}|${lt?.turnCount||''}|${preTxt}|${U.eg===l?1:0}`;
  }).join('\n');
}
function rGemPop(){
  const gs=gTabs(),list=$('gem-list'),rl=$('repo-dl'),repos=S.repos||[];
  const hibCount=gs.filter(t=>t.hibernated).length,actCount=gs.length-hibCount;
  const permCount=gs.filter(hasTabPerm).length;
  const askCount=gs.filter(hasTabAsk).length;
  $('gp-cnt').textContent=`${actCount} ativa(s) · ${hibCount} hibernada(s)`+(permCount>0?` · ${permCount} ${permCount===1?'permissão':'permissões'}`:'')+(askCount>0?` · ${askCount} ${askCount===1?'pergunta':'perguntas'}`:'');
  if(rl){
    const dlk=repos.length?repos.map(r=>r.name||r).join('\n'):'__empty__';
    if(dlk!==U.repoDlKey||(repos.length?!rl.innerHTML:rl.innerHTML!=='')){
      U.repoDlKey=dlk;
      rl.innerHTML=repos.map(r=>`<option value="${X(r.name||r)}"></option>`).join('');
    }
  }
  rGemRepos();
  if(!gs.length){
    if(U.gemListKey!=='__empty__'||!list.innerHTML){U.gemListKey='__empty__';list.innerHTML=E('empty','Nenhuma conversa Gemini.');if(U.go)refreshOverlayCutoutsIfChanged();}
    return;
  }
  const gk=computeGemListKey(gs);
  if(gk===U.gemListKey&&list.innerHTML)return;
  U.gemListKey=gk;
  list.innerHTML=gs.map(t=>{
    const l=t.label,ctr=l===S.act,dir=S.sp&&l===S.sec,hasP=hasTabPerm(t),hasQ=hasTabAsk(t);
    const lt=t.liveTelemetry||null,telErr=isTelErr(t),telLive=isTelLive(t);
    const mdlTag=lt?.detectedModel?P('ptag mdl',X(lt.detectedModel)):'';
    const telTag=telErr?P('ptag err tel-tag',X(fmtTelSub(t))):(telLive?P('ptag dir num tel-tag',X(fmtTelSub(t))):'');
    const hvyTag=lt?.contextHeavy?B('ptag hvy',` data-a="gqa" data-qa="handoff_fresh_chat"${dl(l)} title="Conversa extensa — abrir novo chat com resumo"`,X(`${lt.turnCount||'?'} turnos · Novo chat`)):'';
    const bg=(ctr?P('ptag ctr','Centro'):dir?P('ptag dir','Direita'):'')+(t.pinnedAsTab?P('ptag ctr','Aba'):'')+(t.hibernated?P('ptag hib',svg('mn','ico ixs')+'Hibernada'):'');
    const pinBtn=B(`ta${t.pinnedAsTab?' pin-on':''}`,` data-a="gpin"${dl(l)} aria-pressed="${Boolean(t.pinnedAsTab)}" aria-label="${t.pinnedAsTab?'Recolher para menu Gemini':'Transformar em aba'}" title="${t.pinnedAsTab?'Recolher para menu Gemini':'Fixar como aba'}"`,svg('pin','ico ixs'));
    const subBgs=(t.boundRepo?P('ntag',X(t.boundRepo)):'')+(hasP?P('ptag perm','Permissão'):'')+(hasQ?P('ptag ctr','Pergunta'):'')+mdlTag+telTag+hvyTag;
    const subRow=subBgs?E('gbadges row wrap',subBgs):'';
    const preTxt=hasP&&t.pendingPermission?.promptText?t.pendingPermission.promptText:(hasQ&&t.pendingQuestion?.questionText?t.pendingQuestion.questionText:(telLive&&lt?.thoughtExcerpt?lt.thoughtExcerpt:''));
    const qPre=preTxt?E('gpre',X(preTxt)):'';
    const wakeBtn=t.hibernated?btn('bs xs','wk','Acordar',dl(l)):'';
    const retryBtn=telErr?btn('bs xs','gqa',lt?.streamHung?'Parar e Regenerar':'Regenerar',` data-qa="retry_turn"${dl(l)}`):'';
    const ed=U.eg===l?`<form class="gedit col" data-ge-form="${X(l)}" novalidate><input id="ge-t" class="inp inp-sm" name="title" value="${X(t.customTitle?t.title:'')}" placeholder="${X(t.title||'Auto-nomeação')}" aria-label="Título"/><input class="inp inp-sm" name="repo" list="repo-dl" value="${X(t.boundRepo||'')}" placeholder="Repositório" aria-label="Repositório"/><input class="inp inp-sm mono" name="url" type="url" value="${X(t.url||'')}" placeholder="URL Gemini" aria-label="URL"/>${E('btw',P('sub',t.customTitle?'Título fixado':'Auto-nomeação')+E('row',btn('bg sm','gec','Cancelar')+'<button type="submit" class="btn bp sm">Salvar</button>'))}</form>`:'';
    return `<div class="grow col${ctr?' on':''}" data-drag-item="gem"${dl(l)}>${E('btw',`<div class="row" style="flex:1 1 auto;min-width:0"><span class="grip" data-drag-handle="gem"${dl(l)} title="Arrastar">${svg('gr','ico ixs')}</span>${B('gmain row',` data-a="gsw"${dl(l)} title="${X(t.title)}"`,dot(dTab(t))+P('gttl',X(t.title||l))+bg)}</div>`+E('row',retryBtn+wakeBtn+pinBtn+ta('sr',l,'Abrir na direita','sr')+ta('ge',l,'Editar','ed')+(t.hibernated?'':ta('hb',l,'Hibernar','mn'))+ta('cl',l,'Fechar','x')))}${subRow}${qPre}${ed}</div>`;
  }).join('');
  if(U.go)refreshOverlayCutoutsIfChanged();
}
function rNb3Pill(){
  const btnEl=$('b-nb3'),dotEl=$('nb3-dot'),lblEl=$('nb3-lbl'),cntEl=$('nb3-cnt');
  if(!btnEl)return;
  const nb=S.nb3||DEF_NB3(),c=nb.counts||{};
  const run=(c.running||0)+(c.validating||0),done=c.completed||0,tot=c.total||0;
  if(dotEl)dotEl.className=`dot ${run>0?'d-info':(nb.paused||nb.legacyLockHeld)?'d-warn':nb.running?'d-ok':'d-slp'}`;
  if(nb.paused){
    if(lblEl)lblEl.textContent='NB3 ⏸';
    if(cntEl){cntEl.textContent=tot>0?`${done}/${tot}`:'';cntEl.hidden=tot<=0;}
    btnEl.title=`Fila NB3 pausada${nb.pauseReason?`: ${nb.pauseReason}`:''}`;
  }else if(nb.legacyLockHeld){
    if(lblEl)lblEl.textContent='NB3 legado';
    if(cntEl){cntEl.textContent=nb.legacyPendingCount>0?String(nb.legacyPendingCount):'';cntEl.hidden=!(nb.legacyPendingCount>0);}
    btnEl.title=`RODAR.bat ativo (${nb.legacyPendingCount||0} pendentes)`;
  }else if(tot>0){
    if(lblEl)lblEl.textContent='NB3';
    if(cntEl){cntEl.textContent=`${done}/${tot}`;cntEl.hidden=false;}
    btnEl.title=`Fila NB3: ${done}/${tot} concluídos (${run} rodando)`;
  }else{
    if(lblEl)lblEl.textContent='NB3';
    if(cntEl){cntEl.textContent='';cntEl.hidden=true;}
    btnEl.title='Fila NB3 (Nano Banana 3)';
  }
}
function computeTabStripStructKey(tt){
  return `${S.sp?1:0}|${tt.map(t=>`${t.label}|${t.title||''}|${dTab(t)}|${t.hibernated?1:0}|${isGemPinned(t)?1:0}|${hasTabPerm(t)?1:0}|${hasTabAsk(t)?1:0}`).join('\n')}`;
}
function computeTabStripSelKey(){
  return `${S.act||''}|${S.sp?(S.sec||''):''}`;
}
function setTabStripMemoKeys(structKey,selKey){
  U.tabStripStructKey=structKey;
  U.tabStripSelKey=selKey;
  U.tabStripKey=`${structKey}\u0000${selKey}`;
}
function patchTabStripSelection(strip,expectedCount){
  if(!strip)return false;
  const nodes=[...Q('.tab[data-l]',strip)];
  if(!nodes.length||(expectedCount!=null&&nodes.length!==expectedCount))return false;
  for(const n of nodes){
    const l=n.dataset.l,onT=l===S.act,sec=S.sp&&l===S.sec;
    n.classList.toggle('on',onT);
    n.classList.toggle('sec',sec);
    const selBtn=n.querySelector('.tab-sel');
    if(selBtn)sa(selBtn,'aria-selected',onT);
  }
  return true;
}
function rTop(){
  rGemBtn();
  const strip=$('tab-strip');
  if(strip&&!dQ('tab-strip')){
    const tt=tTabs();
    const structKey=computeTabStripStructKey(tt);
    const selKey=computeTabStripSelKey();
    const fullKey=`${structKey}\u0000${selKey}`;
    const nonEmptyOk=tt.length?Boolean(strip.innerHTML):strip.innerHTML==='';
    if(fullKey!==U.tabStripKey||!nonEmptyOk){
      if(!S.sp&&tt.length&&U.tabStripStructKey===structKey&&strip.innerHTML&&patchTabStripSelection(strip,tt.length)){
        setTabStripMemoKeys(structKey,selKey);
      }else{
        setTabStripMemoKeys(structKey,selKey);
        strip.innerHTML=tt.map(t=>{
          const l=t.label,onT=l===S.act,sec=S.sp&&l===S.sec,isPin=isGemPinned(t),hasP=hasTabPerm(t),hasQ=hasTabAsk(t),pt=S.sp?(onT?P('ptag ctr','C'):sec?P('ptag dir','D'):''):'',ab=hasP?P('bcnt qask perm pulse num','!'):hasQ?P('bcnt qask pulse num','?'):'';
          const unpinBtn=isPin?B('ta pin-on',` data-a="gpin"${dl(l)} aria-label="Recolher para menu Gemini" title="Recolher para Gemini"`,svg('pin','ico ixs')):'';
          return `<div class="tab${onT?' on':''}${sec?' sec':''}${t.hibernated?' hib':''}${isPin?' gem-pin':''}${hasP?' has-perm has-alert':hasQ?' has-alert':''}" role="presentation" data-drag-item="top"${dl(l)}>${B('tab-sel',` role="tab" aria-selected="${onT}" data-a="sw"${dl(l)} title="${X(`${t.title}${hasP?' — Permissão pendente':hasQ?' — Pergunta pendente':''}`)}"`,dot(dTab(t))+P('tab-t',X(t.title||l))+ab+pt)}${P('row',unpinBtn+ta('sr',l,'Abrir na direita','sr')+ta('cl',l,'Fechar','x'))}</div>`;
        }).join('');
      }
    }
  }
  sa($('b-split'),'aria-pressed',S.sp);
  $('b-swap').hidden=!S.sp;
  $('sp-pres').hidden=!S.sp;
  Q('#sp-pres [data-a="spr"]').forEach(b=>sa(b,'aria-pressed',Math.abs(S.sr-(+b.dataset.r||0))<.02));
  $('h-lbl').textContent=S.hc?.mode==='remote'?'Remoto':'Local 24/7';
  $('h-dot').className=`dot ${isConn()&&!isTunBad()?'d-ok':'d-warn'}`;
  const ds=S.ds||DEF_DS(),runX=(ds.activeTransfers||[]).filter(isXferRunning).length,actJ=(ds.watchedJobs||[]).filter(isWatchJobActive).length,dTot=runX+actJ;
  if($('drv-dot'))$('drv-dot').className=`dot ${runX>0?'d-info':ds.connected?'d-ok':'d-slp'}`;
  if($('drv-cnt')){$('drv-cnt').textContent=String(dTot);$('drv-cnt').hidden=dTot<=0;}
  if($('b-drv'))$('b-drv').title=`Google Drive e Colab (${lDriveBackend(ds)})`;
  rNb3Pill();
  rCap();rWinCtrls();sBusy();
}
const hasNum=v=>v!=null&&Number.isFinite(+v);
const fmtCapTok=v=>{const n=+v;if(!Number.isFinite(n)||n<0)return'--';if(n>=1e9)return`${(n/1e9).toFixed(2)}B`;if(n>=1e6)return`${(n/1e6).toFixed(1)}M`;if(n>=1000)return`${Math.round(n/1000)}k`;return String(Math.round(n));};
const capRingSvg=(pct,tone='')=>{
  const p=Number.isFinite(+pct)?Math.max(0,Math.min(100,+pct)):0;
  const r=4.5,c=2*Math.PI*r,off=c*(1-p/100);
  return `<svg class="cap-ring" viewBox="0 0 12 12" aria-hidden="true"><circle class="cap-ring-bg" cx="6" cy="6" r="${r}"/><circle class="cap-ring-fg${tone?` ${tone}`:''}" cx="6" cy="6" r="${r}" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}"/></svg>`;
};
function computeUsagePopupRect(vw,vh,anchorRect,config){
  const margin=12,safeW=Number.isFinite(+vw)?Math.max(360,+vw):1366,safeH=Number.isFinite(+vh)?Math.max(420,+vh):768;
  const fs=String(config?.fontScale||'md').toLowerCase();
  const scaledBase=fs==='xs'||fs==='sm'?520:fs==='lg'?564:fs==='xl'?592:540;
  const mode=String(config?.popoverWidthMode||'auto').toLowerCase(),cfgW=Number(config?.popoverWidth)||540;
  const desiredW=mode==='fixed'&&cfgW>0?Math.max(440,Math.min(720,cfgW)):scaledBase;
  const width=Math.round(Math.min(desiredW,Math.max(280,safeW-margin*2)));
  const aBottom=anchorRect&&Number.isFinite(+anchorRect.bottom)?+anchorRect.bottom:(anchorRect&&Number.isFinite(+anchorRect.top)?+anchorRect.top+(+anchorRect.height||26):36);
  const y=Math.round(Math.max(36,Math.min(aBottom+6,Math.max(36,safeH-200))));
  const maxAvailH=Math.max(240,safeH-y-margin);
  const height=Math.round(Math.max(Math.min(360,maxAvailH),Math.min(620,maxAvailH)));
  const aRight=anchorRect&&Number.isFinite(+anchorRect.right)?+anchorRect.right:(anchorRect&&Number.isFinite(+anchorRect.left)?+anchorRect.left+(+anchorRect.width||0):safeW-margin);
  const maxX=Math.max(margin,safeW-width-margin);
  const x=Math.round(Math.max(margin,Math.min(aRight-width,maxX)));
  return{x,y,width,height};
}
function rCap(){
  const cap=$('usage-capsule'),um=S.um;if(!cap)return;
  cap.classList.remove('warn','crit');
  cap.classList.toggle('open',Boolean(U.uo));
  sa(cap,'aria-expanded',Boolean(U.uo));
  if(um?.installed){
    const cfg=um.config||{};
    const showMulti=cfg.showTopbarMultiSession!==false&&cfg.topbarMultiSessionMode!=='hide';
    const slots=isA(cfg.topbarCapsuleSlots)&&cfg.topbarCapsuleSlots.length?cfg.topbarCapsuleSlots:['tps','session_tokens','context','session_cost','gemini_quota'];
    // Antigravity topbar capsule ALWAYS displays remaining % (warn <=25%, crit <=10% left);
    // quotaDisplayMode only controls the quota bars inside the popup.
    const q5Used=hasNum(um.quota5hPct)?+um.quota5hPct:null,qwUsed=hasNum(um.quotaWeeklyPct)?+um.quotaWeeklyPct:null;
    const q5Rem=hasNum(um.quota5hRemainingPct)?+um.quota5hRemainingPct:(q5Used!=null?100-q5Used:null);
    const qwRem=hasNum(um.quotaWeeklyRemainingPct)?+um.quotaWeeklyRemainingPct:(qwUsed!=null?100-qwUsed:null);
    const remNums=[q5Rem,qwRem].filter(hasNum).map(Number),minRem=remNums.length?Math.min(...remNums):100;
    if(minRem<=10)cap.classList.add('crit');else if(minRem<=25)cap.classList.add('warn');
    const qTone=minRem<=10?'crit':minRem<=25?'warn':'ok';
    const ctxPct=hasNum(um.contextUsedPct)?+um.contextUsedPct:null;
    const ctxTone=ctxPct!=null?(ctxPct>=90?'crit':ctxPct>=75?'warn':''):'';
    const poolPrefix=String(um.activePool||'Gemini').slice(0,1).toUpperCase()||'G';
    const parts=[];
    const activeN=Number(um.activeSessions)||0;
    if(showMulti&&activeN>0){
      parts.push(P('cc cap-act num',`<span class="cap-dot" aria-hidden="true"></span>${X(`${activeN} active`)}`));
    }
    for(const slot of slots){
      if(slot==='tps'){
        const tpsTxt=hasNum(um.tokensPerSec)?`${Math.round(+um.tokensPerSec)} t/s`:'-- t/s';
        parts.push(P('cc cap-tps num',X(tpsTxt)));
      }else if(slot==='session_tokens'){
        if(hasNum(um.sessionTokens)){
          parts.push(P('cc cap-tok num',X(fmtCapTok(um.sessionTokens))));
        }
      }else if(slot==='context'){
        if(ctxPct!=null){
          parts.push(P('cc num',`${capRingSvg(ctxPct,ctxTone)}${X(fp(ctxPct))}`));
        }
      }else if(slot==='session_cost'){
        if(hasNum(um.sessionCostUsd)){
          parts.push(P('cc num',X(`$${(+um.sessionCostUsd).toFixed(2)}`)));
        }
      }else if(slot==='gemini_quota'||slot==='quota'){
        const q5s=q5Rem!=null?fp(q5Rem):'--%';
        const qws=qwRem!=null?fp(qwRem):'';
        const ringPct=q5Rem??0;
        const qBody=qws?`${P('',X(`${poolPrefix}5h ${q5s}`))}${P('cap-qw',X(` · w ${qws}`))}`:P('',X(`${poolPrefix}5h ${q5s}`));
        parts.push(P('cc cap-q num',`${capRingSvg(ringPct,qTone)}${qBody}`));
      }
    }
    if(!parts.length){
      parts.push(P('cc num',X(hasNum(um.tokensPerSec)?`${f1(um.tokensPerSec)} t/s`:'Usage Monitor')));
    }
    const ttft=hasNum(um.ttftSec)?`${f1(um.ttftSec)}s`:'--';
    const rst=um.quota5hResetAt?`Reset ${ft(um.quota5hResetAt)}`:'';
    const meta=[um.activeModel||'',um.activePool?`Pool ${um.activePool}`:'',`TTFT ${ttft}`,rst,um.quotaIsStale?'cota em cache':''].filter(Boolean).join(' · ');
    const html=parts.join('<span class="cap-sep" aria-hidden="true"></span>');
    const ck=`inst|${meta}|${html}`;
    cap.title=`Usage Monitor (${meta})`;
    if(ck!==U.capKey||!cap.innerHTML){U.capKey=ck;cap.innerHTML=html;}
  }else if(um?.source==='initializing'){
    cap.title='Carregando Usage Monitor...';
    if(U.capKey!=='__init__'||!cap.innerHTML){U.capKey='__init__';cap.innerHTML=`${P('cc','Usage Monitor')}<span class="cap-sep" aria-hidden="true"></span>${P('ci','Carregando...')}`;}
  }else{
    cap.title='Instalar Usage Monitor';
    if(U.capKey!=='__install__'||!cap.innerHTML){U.capKey='__install__';cap.innerHTML=`${P('cc','Usage Monitor')}<span class="cap-sep" aria-hidden="true"></span>${P('ci','Instalar')}`;}
  }
}
function rDockCentralAlert(){
  const tc=$('dk-tab-central'),alrt=$('dk-c-alrt');
  if(!tc&&!alrt)return;
  const permItems=getPermissions(),decItems=getDecs(),qItems=getQuestions(decItems),tot=permItems.length+decItems.length+qItems.length;
  const show=S.dockTab==='toolkit'&&tot>0,hasPerm=permItems.length>0;
  if(alrt){
    alrt.hidden=!show;
    alrt.textContent=show?(hasPerm?`${tot}!`:String(tot)):'';
    alrt.className=`bcnt dk-alrt num${show?(hasPerm?' perm pulse':' qask pulse'):''}`;
  }
  if(tc){
    tc.classList.toggle('has-alert',show);
    tc.classList.toggle('has-perm',show&&hasPerm);
    if(show){
      const parts=[];
      if(permItems.length)parts.push(`${permItems.length} ${permItems.length===1?'permissão':'permissões'}`);
      if(qItems.length)parts.push(`${qItems.length} ${qItems.length===1?'pergunta':'perguntas'}`);
      if(decItems.length)parts.push(`${decItems.length} ${decItems.length===1?'decisão':'decisões'}`);
      tc.title=`Central AGY — ${parts.join(' · ')} pendente${tot===1?'':'s'}`;
    }else{
      tc.title='';
    }
  }
}
function rDockTab(){
  const isTk=S.dockTab==='toolkit';
  const tc=$('dk-tab-central'),tt=$('dk-tab-toolkit'),pc=$('dk-central-pane'),pt=$('dk-toolkit-pane');
  if(tc){tc.classList.toggle('on',!isTk);sa(tc,'aria-selected',!isTk);}
  if(tt){tt.classList.toggle('on',isTk);sa(tt,'aria-selected',isTk);}
  if(pc)pc.hidden=isTk;
  if(pt){
    pt.hidden=!isTk;
    if(isTk){
      if(isT()){
        const tkKey='tauri';
        if(tkKey!==U.dockTkKey||!pt.innerHTML){U.dockTkKey=tkKey;pt.innerHTML=E('dk-tk-back col',dot('d-info')+P('pt','AGY Toolkit')+P('sub','Host ao vivo integrado no painel lateral.'));}
      }else{
        const tk=S.tk||{cpuPct:0,gpuPct:0,ramPct:0,queueRunning:0,queuePending:0,activeJobs:[]};
        const tkKey=`demo|${tk.cpuPct}|${tk.gpuPct}|${tk.ramPct}|${tk.queueRunning}|${tk.queuePending}|${(tk.activeJobs||[]).slice(0,3).map(j=>`${j.name}:${j.state}:${j.kind}`).join(',')}`;
        if(tkKey!==U.dockTkKey||!pt.innerHTML){U.dockTkKey=tkKey;pt.innerHTML=pnl('Host ao vivo e fila-build',`${+tk.queueRunning||0} rodando · ${+tk.queuePending||0} fila`,E('mrow',mc('CPU',fp(tk.cpuPct))+mc('GPU',fp(tk.gpuPct))+mc('RAM',fp(tk.ramPct)))+jobList(tk));}
      }
    }
  }
  const otBtn=D.querySelector?.('[data-a="ot"]');
  if(otBtn)sa(otBtn,'aria-pressed',isTk);
  rDockCentralAlert();
  syncStreamScrollClip();
}
function rDockHd(){
  const w=isWarm(),r=+S.tk?.queueRunning||0,p=+S.tk?.queuePending||0,paused=Boolean(S.tk?.queuePaused),mcp=$('mcp-p'),hk=w?'warm':'cold';
  if(mcp&&(hk!==U.dockHdKey||!mcp.innerHTML)){U.dockHdKey=hk;mcp.className=`pill${w?'':' cold'}`;mcp.innerHTML=dot(w?'d-ok':'d-warn')+P('',w?'MCP quente':'MCP frio');}
  $('q-c').textContent=String(r);$('q-p').className=`pill num${paused?' cold':(r>0?' q':'')}`;$('q-p').title=`fila-build: ${r} rodando, ${p} fila${paused?' (pausada)':''}`;
  sa($('b-mute'),'aria-pressed',S.muted);$('b-on').hidden=S.muted;$('b-off').hidden=!S.muted;
  $('tun-bar').hidden=!isTunBad();
  rDockTab();
}
function ensureAlertBannerEl(){
  let el=$('alert-banner');
  if(el)return el;
  const dock=$('dock'),stream=$('live-stream');
  if(!stream||typeof D.createElement!=='function')return null;
  const parent=stream.parentNode||dock;
  if(!parent||typeof parent.insertBefore!=='function')return null;
  el=D.createElement('div');
  el.id='alert-banner';
  el.className='alert-banner col';
  el.setAttribute('role','alert');
  el.hidden=true;
  parent.insertBefore(el,stream);
  return el;
}
function rAlertBanner(){
  const el=ensureAlertBannerEl();if(!el)return;
  const perms=getPermissions(),decs=getDecs(),qs=getQuestions(decs);
  const all=[
    ...perms.map(x=>({k:x.k,l:x.l,t:x.t,kind:'permission',label:'Permissão necessária',text:x.p?.promptText||''})),
    ...qs.map(x=>({k:x.k,l:x.l,t:x.t,kind:'question',label:'Pergunta do Gemini',text:x.q?.questionText||''}))
  ];
  const offFilter=U.f!=='all'&&U.f!=='decisions';
  const showList=all.filter(x=>{
    if(U.dismissedAlertBanners.has(x.k))return false;
    const isBg=x.l!==S.act&&!(S.sp&&x.l===S.sec);
    return isBg||offFilter;
  });
  if(!showList.length){
    const wasVisible=!el.hidden||el.innerHTML!=='';
    el.hidden=true;
    if(U.alertKey!=='__empty__'||el.innerHTML!==''){U.alertKey='__empty__';el.innerHTML='';}
    if(wasVisible)syncStreamScrollClip();
    return;
  }
  const top=showList[0],isPerm=top.kind==='permission';
  const ak=`${top.kind}|${top.k}|${top.t}|${top.l}|${top.text}|${showList.length}`;
  const wasHidden=el.hidden;
  el.hidden=false;
  if(ak===U.alertKey&&el.innerHTML){if(wasHidden)syncStreamScrollClip();return;}
  U.alertKey=ak;
  el.className=`alert-banner col${isPerm?' perm':''}`;
  el.innerHTML=E('btw',P(`dtag${isPerm?' perm-tag':''}`,dot(isPerm?'d-perm':'d-acc')+P('',`${top.label} · ${X(top.t)}${showList.length>1?` (+${showList.length-1})`:''}`))+B('ta',` data-a="dab" data-k="${X(top.k)}" aria-label="Dispensar aviso" title="Dispensar aviso"`,svg('x','ico ixs')))+E('btw',P('ab-txt',X(top.text))+btn('bp xs','sw','Ir para conversa',dl(top.l)));
  syncStreamScrollClip();
}
function withStreamClipBatch(fn){
  clipBatchDepth+=1;
  try{return fn();}
  finally{
    clipBatchDepth-=1;
    if(clipBatchDepth===0&&clipBatchDirty){clipBatchDirty=false;syncStreamScrollClip();}
  }
}
const ySpan=r=>{const t=r.top??0;return[t,r.bottom??(t+r.height)];};
function syncStreamScrollClip(){
  if(clipBatchDepth>0){clipBatchDirty=true;return;}
  const stream=$('live-stream'),sr=stream?.getBoundingClientRect?.();
  if(!sr||!(sr.height>0&&sr.width>0)||typeof stream.querySelectorAll!=='function')return;
  const [srTop,srBottom]=ySpan(sr);
  const ae=D.activeElement,keepFocused=Boolean(ae&&typeof stream.contains==='function'&&stream.contains(ae));
  const nextHide=new Set(),nextPe=new Set();
  Q('.dcard,.crow,.nrow,.empty',stream).forEach(card=>{
    const rc=card.getBoundingClientRect?.();
    if(!rc||!(rc.height>0&&rc.width>0))return;
    const [rcTop,rcBottom]=ySpan(rc);
    const hasFocus=keepFocused&&(card===ae||(typeof card.contains==='function'&&card.contains(ae)));
    if(!hasFocus&&(rcTop>=srBottom-1||rcBottom<=srTop+1)){
      nextHide.add(card);
    }else if(rcBottom>srBottom+1||rcTop<srTop-1){
      Q('button,input,select,a,span,p,time,.ndet,.dpath',card).forEach(child=>{
        const er=child.getBoundingClientRect?.();
        if(!er||!(er.height>0&&er.width>0))return;
        const [erTop,erBottom]=ySpan(er);
        const childFocus=keepFocused&&(child===ae||(typeof child.contains==='function'&&child.contains(ae)));
        if(!childFocus&&(erTop>=srBottom-1||erBottom<=srTop+1))nextHide.add(child);
        else if(erBottom>srBottom+2||erTop<srTop-2)nextPe.add(child);
      });
    }
  });
  Q('.sc-hide,.sc-pe',stream).forEach(el=>{
    if(!nextHide.has(el)&&el.classList.contains('sc-hide'))el.classList.remove('sc-hide');
    if(!nextPe.has(el)&&el.classList.contains('sc-pe'))el.classList.remove('sc-pe');
  });
  nextHide.forEach(el=>{if(!el.classList.contains('sc-hide'))el.classList.add('sc-hide');});
  nextPe.forEach(el=>{if(!el.classList.contains('sc-pe'))el.classList.add('sc-pe');});
}
function rDecs(){
  const permItems=getPermissions(),items=getDecs(),qItems=getQuestions(items),tot=permItems.length+items.length+qItems.length,b=$('d-cnt'),slot=$('dec-slot');
  b.textContent=String(tot);b.hidden=!tot;
  b.className=`bcnt num${permItems.length>0?' perm pulse':''}`;
  rDockCentralAlert();
  rAlertBanner();
  if(!(U.f==='all'||U.f==='decisions')||!tot){
    if(U.decKey!=='__empty__'||slot.innerHTML!==''){U.decKey='__empty__';slot.innerHTML='';}
    syncStreamScrollClip();
    return;
  }
  const dk=`${U.f}|P:${permItems.map(pi=>`${pi.k}|${pi.l}|${pi.t}|${pi.r||''}|${pi.p?.promptText||''}|${pi.p?.source||''}|${(isA(pi.p?.actionButtons)?pi.p.actionButtons.slice(0,6):[]).join(',')}`).join(';')}|D:${items.map(d=>{const dr=getDr(d.k,d.c),c=d.c;return `${d.k}|${d.l||''}|${d.t||''}|${d.r||''}|${c.questionText||''}|${c.multiSelect?1:0}|${c.hasFreeTextInput?1:0}|${c.freeTextPlaceholder||''}|${c.submitLabel||''}|${(c.options||[]).map((o,i)=>`${Number.isInteger(o.index)?o.index:i}:${o.kind||''}:${o.label||''}`).join(',')}|${[...dr.sel].sort((a,b)=>a-b).join(',')}|${dr.txt}|${dr.busy?1:0}|${dr.err}|${dr.info}`;}).join(';')}|Q:${qItems.map(qi=>{const qr=getQr(qi.k);return `${qi.k}|${qi.l||''}|${qi.t||''}|${qi.r||''}|${qi.q?.questionText||''}|${qi.q?.kind||''}|${qr.txt}|${qr.busy?1:0}|${qr.err}|${qr.info}`;}).join(';')}`;
  if(dk===U.decKey&&slot.innerHTML)return;
  U.decKey=dk;
  const ae=D.activeElement,fa=ae?.dataset?.a,fk=fa==='dt'?ae.dataset.k:(fa==='qt'?ae.dataset.qk:null),s0=fk?ae.selectionStart:null,s1=fk?ae.selectionEnd:null;
  const permHtml=permItems.map(pi=>{
    const p=pi.p||{},btns=(Array.isArray(p.actionButtons)?p.actionButtons:[]).slice(0,6);
    const chips=btns.length?`<div class="pbtn-chips row wrap" aria-label="Ações disponíveis">${btns.map(bl=>P('pbtn-chip',X(bl))).join('')}</div>`:'';
    return `<article class="dcard pcard col" data-pk="${X(pi.k)}"${dl(pi.l)}>${E('btw',P('dtag perm-tag',dot('d-perm')+P('','Permissão necessária'))+P('dorg',`${X(pi.t)}${pi.r?` (${X(pi.r)})`:''}`))}${H('p','dq',X(p.promptText||'O Gemini aguarda sua permissão para continuar.'))}${chips}${E('btw',P('sub',X(p.source==='dialog'?'Diálogo de autorização':'Confirmação de ferramenta'))+btn('bp sm','sw','Ir para conversa',dl(pi.l)))}</article>`;
  }).join('');
  const decHtml=items.map(d=>{
    const dr=getDr(d.k,d.c),c=d.c,dk=` data-k="${X(d.k)}"`,opts=(c.options||[]).map((o,i)=>{const idx=Number.isInteger(o.index)?o.index:i,onO=dr.sel.has(idx),mul=Boolean(c.multiSelect||o.kind==='checkbox');return B(`dopt${onO?' on':''}`,` role="${mul?'checkbox':'radio'}" aria-checked="${onO}" data-a="op"${dk} data-i="${idx}" data-m="${mul?1:0}"`,P(`omk${mul?' ck':o.kind==='button'?' bt':''}`)+P('',X(o.label)));}).join('');
    const ok=!dr.busy&&(dr.sel.size>0||dr.txt.trim().length>0);
    return `<article class="dcard col"${dk}${dl(d.l)}>${E('btw',P('dtag',dot('d-acc')+P('','Decisão pendente'))+P('dorg',`${X(d.t)}${d.r?` (${X(d.r)})`:''}`))}${H('p','dq',X(c.questionText||'Selecione uma opção.'))}${opts?`<div class="dopts col" role="${c.multiSelect?'group':'radiogroup'}">${opts}</div>`:''}${c.hasFreeTextInput?`<input class="inp" type="text" aria-label="Observação" placeholder="${X(c.freeTextPlaceholder||'Nota opcional...')}" value="${X(dr.txt)}" data-a="dt"${dk}/>`:''}${dr.err?H('p','fb err',X(dr.err)):dr.info?H('p','fb ok',X(dr.info)):''}${E('btw',btn('bp sm','sd',X(dr.busy?'Enviando...':c.submitLabel||'Enviar resposta'),`${dk}${dl(d.l)}${ok?'':' disabled'}`)+(d.l?btn('bg sm','sw','Ir para conversa',dl(d.l)):''))}</article>`;
  }).join('');
  const qHtml=qItems.map(qi=>{
    const qr=getQr(qi.k),q=qi.q,qk=` data-qk="${X(qi.k)}"`,ok=!qr.busy&&qr.txt.trim().length>0;
    return `<article class="dcard qcard col"${qk}${dl(qi.l)}>${E('btw',P('dtag',dot('d-acc')+P('','Pergunta do Gemini'))+P('dorg',`${X(qi.t)}${qi.r?` (${X(qi.r)})`:''}`))}${H('p','dq',X(q.questionText))}<div class="row qreply"><label class="sr" for="qr-${X(qi.l)}">Responder ao Gemini</label><input id="qr-${X(qi.l)}" class="inp inp-sm" type="text" placeholder="Responder ao Gemini..." value="${X(qr.txt)}" data-a="qt"${qk}${dl(qi.l)}/>${btn('bp sm','qr',X(qr.busy?'Enviando...':'Responder'),`${qk}${dl(qi.l)}${ok?'':' disabled'}`)}</div>${qr.err?H('p','fb err',X(qr.err)):qr.info?H('p','fb ok',X(qr.info)):''}${E('btw',P('sub',X(q.kind||'pergunta'))+btn('bg sm','sw','Abrir aba e responder',dl(qi.l)))}</article>`;
  }).join('');
  slot.innerHTML=permHtml+decHtml+qHtml;
  if(fk){const sel=fa==='dt'?`[data-a="dt"][data-k="${CSS.escape(fk)}"]`:`[data-a="qt"][data-qk="${CSS.escape(fk)}"]`;const r=slot.querySelector(sel);if(r){r.focus();if(s0!=null)r.setSelectionRange(s0,s1);}}
  syncStreamScrollClip();
}
function renderCycleRow(c,wb){
  const live=LIVE.includes(c.status),pct=cPc(c),barW=pct==null?0:pct,d=dCycle(c.status),sheen=c.status==='executing'&&c.antigravityRunning?' live':'';
  const stageTxt=cStageMeta(c);
  const iter=c.iteration&&c.maxIterations?`R${c.iteration}/${c.maxIterations} · ${stageTxt}`:stageTxt;
  const parts=[c.diffStatShort,fmtDur(c.durationMs),fmtTok(c.combinedTotalTokens)].filter(Boolean);
  const meta=parts.length?E('cmeta row wrap num',parts.map(p=>P('',X(p))).join('<span class="msep" aria-hidden="true">·</span>')):'';
  const arts=isA(c.visualArtifacts)?c.visualArtifacts.slice(0,4):[];
  const vstrip=arts.length?E('vstrip row',arts.map(a=>{
    const idx=Number.isInteger(a.index)?a.index:0,k=vKey(c,a),entry=vCacheGet(k);
    if(!entry)ensureArtifact(c,a);
    const inner=entry?.url?`<img src="${X(entry.url)}" alt="${X(a.label||a.fileName||'Captura')}"/>`:P('vth-ph num',entry?.err?'!':`#${idx+1}`);
    return B('vth',` data-a="df" data-c="${X(c.id)}" data-vi="${idx}" data-vk="${X(k)}" aria-label="Ver captura ${X(a.label||a.fileName||`#${idx+1}`)}" title="${X(a.label||a.fileName||'Abrir captura')}"`,inner);
  }).join('')):'';
  const qText=c.linkedTabQuestion?.questionText||'';
  const hibChip=c.linkedTabHibernated?(c.linkedTabLabel?B('ctag hib',` data-a="wk"${dl(c.linkedTabLabel)} title="${X(`Acordar ${c.linkedTabTitle||c.linkedTabLabel}`)}"`,svg('mn','ico ixs')+P('','Hibernada')):P('ctag hib',svg('mn','ico ixs')+P('','Hibernada'))):'';
  const qChip=c.linkedTabQuestion?(c.linkedTabLabel?B('ctag qask',` data-a="sw"${dl(c.linkedTabLabel)} title="${X(qText||'Gemini fez uma pergunta')}"`,dot('d-acc')+P('','Pergunta')):`<span class="ctag qask" title="${X(qText||'Gemini fez uma pergunta')}">${dot('d-acc')}<span>Pergunta</span></span>`):'';
  const tabChip=!c.linkedTabHibernated&&!c.linkedTabQuestion&&c.linkedTabLabel?B('ctag',` data-a="sw"${dl(c.linkedTabLabel)} title="${X(`Abrir ${c.linkedTabTitle||c.linkedTabLabel}`)}"`,dot(c.linkedTabStatus==='streaming'?'d-info':'d-ok')+P('',X(c.linkedTabTitle||c.linkedTabLabel))):'';
  const chips=(hibChip||qChip||tabChip)?E('row wrap',hibChip+qChip+tabChip):'';
  const contBtn=canContinueCycle(c)?btn('bp xs','cc',X(cycleContinueLabel(c)),` data-c="${X(c.id)}"${U.ccBusy.has(c.id)?' disabled':''}`):'';
  const pauseBtn=c.status==='executing'&&c.antigravityRunning?btn('bs xs','cy','Pausar',` data-c="${X(c.id)}" data-m="pause"`):'';
  const stopBtn=live?btn('bg xs','cy','Parar',` data-c="${X(c.id)}" data-m="stop"`):'';
  const acts=wb?E('btw wrap',cSubHtml(c)+E('row wrap',btn('bs xs','df',svg('df','ico ixs')+'Ver Diff',` data-c="${X(c.id)}"`)+contBtn+pauseBtn+stopBtn)):'';
  return E('crow col',E('btw',P('cnm row',dot(d)+P('',X(c.repoName||c.id)))+P('pm num',X(iter)))+E('ndet',X(cTi(c)))+chips+`<div class="cbar"><div class="cfill${fCycle(c.status)}${sheen}" style="width:${barW}%"></div></div>`+meta+vstrip+acts);
}
const cycleRowKey=c=>`${c.id}|${c.status}|${c.antigravityRunning?1:0}|${c.iteration||0}|${c.maxIterations||0}|${c.progressPct??''}|${c.stageLabel||''}|${cStageMeta(c)}|${cSt(c)}|${cTi(c)}|${c.repoName||''}|${c.diffStatShort||''}|${c.durationMs||0}|${c.combinedTotalTokens||0}|${c.linkedTabLabel||''}|${c.linkedTabTitle||''}|${c.linkedTabStatus||''}|${c.linkedTabHibernated?1:0}|${c.linkedTabQuestion?.turnHash||''}|${c.linkedTabQuestion?.questionText||''}|${U.ccBusy.has(c.id)?1:0}|${(isA(c.visualArtifacts)?c.visualArtifacts.slice(0,4):[]).map(a=>vKey(c,a)).join(',')}`;
function rCycles(){
  const slot=$('cyc-slot');if(!slot)return;
  const visible=getVisibleCycles(S.cycles);
  const show=(U.f==='all'||U.f==='cycles')&&visible.length>0;
  const list=show?visible.slice(0,6):[];
  const ck=show?`${U.f}|${list.map(cycleRowKey).join(';')}`:`empty:${U.f}`;
  if(ck===U.cycKey)return;
  U.cycKey=ck;
  slot.innerHTML=show?list.map(c=>renderCycleRow(c,true)).join(''):'';
  syncStreamScrollClip();
}
function rDriveSlot(){
  const slot=$('drv-slot');if(!slot)return;
  const ds=S.ds||DEF_DS(),xfers=sortTransfers(ds.activeTransfers).slice(0,4),jobs=sortWatchJobs(ds.watchedJobs).slice(0,4);
  const show=(U.f==='all'||U.f==='system')&&(xfers.length>0||jobs.length>0);
  const dk=show?`${U.f}|X:${xfers.map(x=>`${x.transferId}|${x.direction}|${x.status}|${x.fileName}|${x.repoName}|${Math.round(+x.pct||0)}|${x.transferredBytes||0}|${x.totalBytes||0}|${x.bytesPerSec||0}|${x.error||''}`).join(';')}|J:${jobs.map(j=>`${j.id}|${j.status}|${j.drivePath}|${j.repoName}|${j.localDestPath}|${j.notebookUrl||''}|${j.error||''}`).join(';')}`:`empty:${U.f}`;
  if(dk===U.drvKey)return;
  U.drvKey=dk;
  if(!show){slot.innerHTML='';syncStreamScrollClip();return;}
  const xHtml=xfers.map(renderTransferRow).join('');
  const jHtml=jobs.map(j=>{
    const nb=safeColabUrl(j.notebookUrl),st=String(j.status||'watching').toLowerCase();
    const acts=(nb?btn('bs xs','ocu',svg('col','ico ixs')+'Colab',` data-u="${X(nb)}" data-repo="${X(j.repoName||'')}"`):'')+(st==='watching'?btn('bg xs','cjc','Cancelar',` data-j="${X(j.id)}"`):'');
    return E('crow col',E('btw',P('cnm row',dot(dWatchJob(st))+P('drow-t mono',X(j.drivePath||j.fileId||j.id)))+P('pm',X(lWatchJob(st))))+E('btw wrap',P('row',((j.repoName?P('ntag',X(j.repoName)):'')+(j.localDestPath?P('dpath mono',X(j.localDestPath)):'')))+(acts?E('row',acts):''))+(j.error?H('p','fb err',X(j.error)):''));
  }).join('');
  slot.innerHTML=xHtml+jHtml;
  syncStreamScrollClip();
}
function rNotices(){
  const list=S.notices.filter(n=>{if(U.f==='all')return true;const c=String(n.category||'').toLowerCase();return U.f==='decisions'?(c==='decision'||Boolean(n.decisionCard)):U.f==='cycles'?(c==='cycle'||Boolean(n.cycleId)):['system','queue','usage','quota','plugin','mcp','backup','gemini','drive','colab','nb3'].includes(c);}),slot=$('not-slot');
  const hasDrv=(U.f==='all'||U.f==='system')&&((S.ds?.activeTransfers?.length||0)>0||(S.ds?.watchedJobs?.length||0)>0);
  if(!list.length){
    const blank=(U.f==='decisions'&&(getDecs().length||getQuestions(getDecs()).length))||(U.f==='cycles'&&S.cycles.length)||(U.f==='system'&&hasDrv);
    const nk=blank?'__blank__':'__empty__';
    if(nk===U.notKey&&(blank?slot.innerHTML==='':Boolean(slot.innerHTML)))return;
    U.notKey=nk;
    slot.innerHTML=blank?'':E('empty','Nenhuma notificação.');
    syncStreamScrollClip();
    return;
  }
  const nk=`${U.f}|${list.map(n=>{const cyc=n.cycleId?S.cycles.find(x=>x.id===n.cycleId):null;const nPath=n.path||n.filePath||n.artifactPath||n.outputPath||'',resPath=nPath?resolveRepoLocalPath(nPath,n.repoName||''):'';return `${n.id||''}|${n.ts||''}|${n.category||''}|${n.severity||''}|${n.title||''}|${n.detail||''}|${n.repoName||''}|${resPath}|${n.resolved?1:0}|${n.retryDelivery?1:0}|${n.tabLabel||''}:${n.tabLabel&&fTab(n.tabLabel)?1:0}|${cyc?`${cyc.status}:${cyc.antigravityRunning?1:0}:${cyc.linkedTabHibernated?1:0}:${U.ccBusy.has(cyc.id)?1:0}`:''}`;}).join('\n')}`;
  if(nk===U.notKey&&slot.innerHTML)return;
  U.notKey=nk;
  slot.innerHTML=list.map(n=>{const cyc=n.cycleId?S.cycles.find(x=>x.id===n.cycleId):null,nPath=n.path||n.filePath||n.artifactPath||n.outputPath||'',resPath=nPath?resolveRepoLocalPath(nPath,n.repoName||''):'',pathBtn=resPath?btn('bg xs','open-path',isHtmlPath(resPath)?'Abrir HTML':'Abrir pasta',` data-path="${X(resPath)}"${isHtmlPath(resPath)?' data-op-act="browser"':''}`):'',retryBtn=n.retryDelivery&&!n.resolved?btn('bs xs','rdel','Reenviar',` data-n="${X(n.id)}"`):'',acts=retryBtn+pathBtn+(cyc&&LIVE.includes(cyc.status)?cBtns(cyc):'')+(n.tabLabel&&fTab(n.tabLabel)?btn('bg sm','sw','Ver aba',dl(n.tabLabel)):'');return H('article','nrow col',E('btw',P('nsrc',dot(dNot(n))+P('',X(CAT[String(n.category||'').toLowerCase()]||'Sistema'))+(n.repoName?P('ntag',X(n.repoName)):''))+H('time','ntm num',X(ft(n.ts))))+H('p','ntitle',X(n.title))+(n.detail?H('p','ndet',linkifyLocalPaths(n.detail,n.repoName||'')):'')+(acts?E('row wrap',acts):''));}).join('');
  syncStreamScrollClip();
}
const resolveQaTarget=()=>fTab(U.tgt)||gTabs().find(t=>t.label===S.act)||gTabs()[0]||null;
function rQaStrip(force=false){
  const strip=$('qa-strip');if(!strip)return;
  const t=resolveQaTarget();
  if(!t){const wasVis=!strip.hidden;strip.hidden=true;if(U.qaKey!=='__empty__'){U.qaKey='__empty__';strip.innerHTML='';}if(wasVis)syncStreamScrollClip();return;}
  const wasHidden=strip.hidden;
  strip.hidden=false;
  const k=`${t.label}|${t.autoContinue?1:0}|${t.hibernated?1:0}`;
  if(!force&&k===U.qaKey){if(wasHidden)syncStreamScrollClip();return;}
  U.qaKey=k;
  const l=dl(t.label);
  strip.innerHTML=[
    B('qabtn',` data-a="gqa" data-qa="review_now"${l} title="Pedir revisão ao Gemini agora"`,'Revisar'),
    B('qabtn',` data-a="gqa" data-qa="send_repo_context"${l} title="Enviar contexto compacto do repositório"`,'Contexto'),
    B('qabtn',` data-a="gqa" data-qa="continue_plan"${l} title="Continuar resposta ou plano"`,'Continuar'),
    B('qabtn',` data-a="gqa" data-qa="retry_turn"${l} title="Regenerar última resposta"`,'Regenerar'),
    B('qabtn',` data-a="gqa" data-qa="handoff_fresh_chat"${l} title="Abrir novo chat com resumo compactado"`,'Novo chat c/ resumo'),
    B(`qabtn tog${t.autoContinue?' on':''}`,` data-a="gqa" data-qa="toggle_auto_continue"${l} aria-pressed="${Boolean(t.autoContinue)}" title="Auto-continuar respostas truncadas"`,'Auto')
  ].join('');
  if(wasHidden)syncStreamScrollClip();
}
function rComp(){
  const sel=$('c-tgt'),b=$('b-cs'),g=gTabs();
  if(!g.length){
    sel.disabled=b.disabled=true;U.tgt='';
    if(U.compKey!=='__empty__'||!sel.innerHTML){U.compKey='__empty__';sel.innerHTML='<option value="">Nenhuma sessão Gemini</option>';}
    rQaStrip();return;
  }
  sel.disabled=b.disabled=false;if(!g.some(t=>t.label===U.tgt))U.tgt=(g.find(t=>t.label===S.act)||g[0]).label;
  const ck=`${U.tgt}|${g.map(t=>`${t.label}|${t.title||''}|${t.hibernated?1:0}`).join('\n')}`;
  if(D.activeElement!==sel&&(ck!==U.compKey||!sel.innerHTML)){
    U.compKey=ck;
    sel.innerHTML=g.map(t=>`<option value="${X(t.label)}"${t.label===U.tgt?' selected':''}>${X(t.title||t.label)}${t.hibernated?' (hibernada)':''}</option>`).join('');
  }
  rQaStrip();
}
const hibCard=t=>`<section class="hbox col" aria-label="Aba hibernada">${E('row',svg('mn','ico ixs')+H('h2','stitle',X(t.title||t.label)))}${H('p','ssub','WebView suspensa para economizar RAM.')}${E('hmeta',`<span>Hibernada</span>${t.boundRepo?P('',X(t.boundRepo)):''}`)}${E('row',btn('bp','sw','Reativar',dl(t.label))+btn('bg','cl','Fechar',dl(t.label)))}</section>`;
const mc=(l,v)=>E('mc col',P('sub',l)+P('mv num',X(v)));
const cycList=wb=>{const v=getVisibleCycles(S.cycles);return v.length?v.slice(0,3).map(c=>renderCycleRow(c,wb)).join(''):E('empty','Nenhum ciclo.');};
const jobList=tk=>tk.activeJobs?.length?tk.activeJobs.slice(0,3).map(j=>E('crow btw',P('cnm row',dot(j.state==='running'?'d-info':'d-warn')+P('mono',X(j.name)))+P('pm',X(j.kind)))).join(''):E('empty','fila-build livre.');
function paneBody(tab,side){
  if(!tab)return E('sback row',P('',`Sem aba (${side})`));if(tab.hibernated)return hibCard(tab);if(isT())return E('sback row',dot(dTab(tab))+P('',X(tab.title||tab.label)));
  const tk=S.tk||{cpuPct:0,gpuPct:0,ramPct:0,activeJobs:[]},rawUrl=String(tab.url||'').trim().replace(/^https?:\/\//i,'').replace(/\/+$/,''),shortUrl=fmtPaneUrl(tab.url),hd=E('pbar btw',P('row',dot(dTab(tab))+P('pt',X(tab.title))+P(`ptag ${side==='Direita'?'dir':'ctr'}`,side))+(shortUrl?`<span class="sub mono" title="${X(rawUrl)}">${X(shortUrl)}</span>`:''));
  if(tab.kind==='colab'){
    const ds=S.ds||DEF_DS(),jobs=sortWatchJobs(ds.watchedJobs),xfers=sortTransfers(ds.activeTransfers);
    const rows=jobs.length?jobs.slice(0,3).map(j=>E('crow btw',P('cnm row',dot(dWatchJob(j.status))+P('mono drow-t',X(j.drivePath||j.id)))+P('pm',X(lWatchJob(j.status))))).join(''):E('empty','Nenhum lote vigiado neste notebook.');
    const xRow=xfers.length?(()=>{const x=xfers[0],pct=cl(x.pct??0,0,100);return E('crow col',E('btw',P('sub',`Transferência: ${X(x.fileName||'')}`)+P('pm num',X(fp(pct))))+`<div class="cbar"><div class="cfill${fXfer(x.status)}" style="width:${pct}%"></div></div>`);})():'';
    return hd+E('pbody',pnl('Notebook Google Colab',X(lDriveBackend(ds)),E('mrow',mc('Runtime','GPU/TPU')+mc('Drive',ds.connected?'Conectado':'Off')+mc('Vigiando',String(jobs.filter(isWatchJobActive).length)))+rows+xRow));
  }
  return hd+E('pbody',tab.kind==='agy-toolkit'?pnl('Host ao vivo e fila-build','9/9 ok',E('mrow',mc('CPU',fp(tk.cpuPct))+mc('GPU',fp(tk.gpuPct))+mc('RAM',fp(tk.ramPct)))+jobList(tk)):pnl(tab.kind==='agy-hub'?'Sessões reais Antigravity':'Sessão ativa',X(tab.boundRepo||'3 sessões'),cycList(false)));
}
function rStage(){
  const st=$('stage'),tab=fTab(S.act)||null,sec=S.sp?fTab(S.sec)||null:null,dual=Boolean(S.sp&&sec&&sec.label!==tab?.label);
  const tk=S.tk||{cpuPct:0,gpuPct:0,queueRunning:0,activeJobs:[]},um=S.um;
  const tabSig=t=>t?`${t.label}|${t.kind}|${t.title||''}|${t.url||''}|${dTab(t)}|${lTab(t)}|${t.hibernated?1:0}|${t.boundRepo||''}`:'none';
  const tkSig=()=>`${tk.cpuPct}|${tk.gpuPct}|${tk.ramPct}|${tk.queueRunning}|${(tk.activeJobs||[]).slice(0,3).map(j=>`${j.name}:${j.state}:${j.kind}`).join(',')}`;
  const visCycs=getVisibleCycles(S.cycles);
  const cycSig=()=>`${visCycs.filter(c=>LIVE.includes(c.status)).length}|${visCycs.slice(0,3).map(cycleRowKey).join(';')}`;
  const ds=S.ds||DEF_DS();
  const dsSig=()=>{const jobs=sortWatchJobs(ds.watchedJobs),xfers=sortTransfers(ds.activeTransfers);return `${ds.connected?1:0}|${ds.backend}|${jobs.filter(isWatchJobActive).length}|${jobs.slice(0,3).map(j=>`${j.id}:${j.status}:${j.drivePath}`).join(',')}|${xfers.slice(0,1).map(x=>`${x.transferId}:${x.fileName||''}:${x.status}:${Math.round(+x.pct||0)}`).join(',')}`;};
  let sk='';
  if(dual){
    sk=`dual|${isT()?1:0}|${tabSig(tab)}|${tabSig(sec)}|${isT()?'':`${tkSig()}|${cycSig()}|${dsSig()}`}`;
  }else if(tab?.hibernated){
    sk=`hib|${tab.label}|${tab.title||''}|${tab.boundRepo||''}`;
  }else if(isT()&&tab){
    sk=`t|${tab.label}|${tab.title||''}|${dTab(tab)}`;
  }else{
    sk=`home|${tabSig(tab)}|${um?.installed?1:0}|${um?.source||''}|${um?.tokensPerSec??''}|${um?.ttftSec??''}|${tkSig()}|${cycSig()}`;
  }
  st.classList.toggle('split',dual);
  if(sk===U.stageKey&&st.innerHTML){
    if(dual)setSpUi(S.sr);
    return;
  }
  U.stageKey=sk;
  if(dual){
    setSpUi(S.sr);
    st.innerHTML=E('dual',E('dpane dpane-l',paneBody(tab,'Centro'))+`<div id="split-resizer" class="sres" role="separator" aria-orientation="vertical" aria-label="Redimensionar divisão" aria-valuemin="28" aria-valuemax="72" aria-valuenow="${Math.round(S.sr*100)}" title="Arraste para redimensionar · duplo clique para 54%" tabindex="0"></div>`+E('dpane dpane-r',paneBody(sec,'Direita')));
    const sr=$('split-resizer');
    mkRes(sr,e=>{const rc=$('stage').getBoundingClientRect();return clf((e.clientX-rc.left)/Math.max(240,rc.width-4),.28,.72);},(v,f)=>{setSpUi(v);if(f)inv('set_split_ratio',{ratio:S.sr}).catch(NP);},d=>S.sr+d*.03);
    if(sr)sr.ondblclick=()=>{setSpUi(.54);inv('set_split_ratio',{ratio:.54}).catch(NP);};
    return;
  }
  if(tab?.hibernated){st.innerHTML=hibCard(tab);return;}if(isT()&&tab){st.innerHTML=E('sback row',dot(dTab(tab))+P('',X(tab.title||tab.label)));return;}
  const tiles=TIL.map(([a,ic,t,sub])=>B('tile',` data-a="${a}"`,svg(ic)+P('tt',t)+P('ts',X(a==='ou'?(um?.installed?(hasNum(um.tokensPerSec)?`${f1(um.tokensPerSec)} t/s`:'-- t/s'):um?.source==='initializing'?'Carregando...':'Instalar'):sub)))).join('');
  st.innerHTML=E('swrap col',H('header','sctx btw',E('',E('row',dot(tab?dTab(tab):'d-ok')+H('h2','stitle',X(tab?tab.title:'Espaço AGY')))+H('p','ssub',tab?`${X(lTab(tab))}${tab.boundRepo?` em ${X(tab.boundRepo)}`:''}`:'Abra uma sessão Gemini ou painel local.'))+(tab?.url?P('pill mono',X(tab.url.replace(/^https?:\/\//,''))):''))+`<section class="lgrid" aria-label="Ações">${tiles}</section><section class="spanels" aria-label="Resumo">${pnl('Ciclos Carbon Loop',`${getVisibleCycles(S.cycles).filter(c=>LIVE.includes(c.status)).length} ativo(s)`,cycList(true))}${pnl('Telemetria e fila-build',`${+tk.queueRunning||0} rodando`,E('mrow',mc('CPU',fp(tk.cpuPct))+mc('GPU',fp(tk.gpuPct))+mc('TTFT',um?.installed&&hasNum(um.ttftSec)?`${f1(um.ttftSec)}s`:'--'))+jobList(tk))}</section>`);
  sBusy();
}
function rPlugins(){
  $('p-pre').innerHTML=PRE.map(([s,l,src])=>{const has=S.plugins.some(p=>p.slug===s||(s==='usage-monitor'&&p.isUsageMonitor));return btn('bs sm','pr',P('',X(l))+P('pm',has?'Instalado':'Instalar'),` data-s="${X(src)}"${has?' disabled':''}`);}).join('');
  $('p-lst').innerHTML=S.plugins.length?S.plugins.map(p=>{const bgs=(p.isCore?P('tbg core','Núcleo'):'')+tgs(p).map(t=>P(`tbg${t==='Cápsula'?' capb':''}`,X(t))).join(''),cf=U.rm===p.slug,ds=` data-s="${X(p.slug)}"`;return E('prow',E('col',E('row',P('pnm',X(p.displayName||p.slug))+P('sub mono',`v${X(p.version||'0.0.0')}`))+(p.description?H('p','ndet',X(p.description)):'')+E('tbadges row',bgs))+E('row',(p.hasWebPanel?btn('bs sm','po','Abrir',`${ds} data-m="${p.isUsageMonitor?1:0}"`):'')+btn('bg sm','pu','Atualizar',ds)+(p.isCore?'':btn(`bd sm${cf?' cf':''}`,'pd',cf?'Confirmar?':'Remover',ds))));}).join(''):E('empty','Nenhum plugin.');
  if(U.mod==='plugins-modal')refreshOverlayCutoutsIfChanged();
}
function syncHost(){
  const r=U.hm==='remote';
  $('m-loc').classList.toggle('on',!r);sa($('m-loc'),'aria-checked',!r);
  $('m-rem').classList.toggle('on',r);sa($('m-rem'),'aria-checked',r);
  $('h-tok').disabled=!r;
  $('b-rt').disabled=r;
}
function rHostSt(){
  const c=S.hc||{},b=S.bs||{},bad=isTunBad(),pub=b.publicUrl||'';
  $('hm-st').textContent=isConn()?`Bridge ativo em ${c.baseUrl||BR}`:'Bridge desconectado';
  $('ht-url').textContent=pub||'Não configurado';
  $('ht-dot').className=`dot ${bad?'d-warn':pub?'d-ok':'d-slp'}`;
  $('ht-lbl').textContent=bad?'Instável':pub?'Ativo':'Inativo';
  $('ht-pill').className=`pill${bad?' cold':pub?' ok':''}`;
  $('rg-cur').textContent=fmtRg(S.rg);
  Q('#rg-seg [data-a="rg"]').forEach(btnEl=>{
    const onRg=(+btnEl.dataset.m||0)===S.rg;
    btnEl.classList.toggle('on',onRg);sa(btnEl,'aria-checked',onRg);
  });
}
function rHost(){
  const c=S.hc||{};U.hm=c.mode==='remote'?'remote':'local';syncHost();
  $('h-url').value=c.baseUrl||BR;$('h-tok').value=c.token||'';$('h-hub').value=c.antigravityHubUrl||HUB;$('h-rem').value=c.antigravityRemoteUrl||REM;
  rHostSt();
}

function rDriveRepoSelects(force=false){
  const repos=(S.repos||[]).map(r=>typeof r==='string'?r:r.name).filter(Boolean);
  const rk=repos.join('|')||'__none__';
  if(!force&&rk===U.drvRepoKey)return;
  U.drvRepoKey=rk;
  ['d-repo','d-up-repo','d-dl-repo','d-w-repo'].forEach(id=>{
    const sel=$(id);if(!sel)return;
    const prev=sel.value;
    if(!repos.length){sel.innerHTML='<option value="">Nenhum repositório</option>';sel.disabled=true;return;}
    sel.disabled=false;
    const cur=repos.includes(prev)?prev:repos[0];
    sel.innerHTML=repos.map(nm=>`<option value="${X(nm)}"${nm===cur?' selected':''}>${X(nm)}</option>`).join('');
  });
}
function rDriveStatus(){
  const ds=S.ds||DEF_DS(),conn=!!ds.connected,runX=(ds.activeTransfers||[]).some(isXferRunning);
  if($('dm-drv-b'))$('dm-drv-b').textContent=lDriveBackend(ds);
  if($('dm-drv-dot'))$('dm-drv-dot').className=`dot ${runX?'d-info':conn?'d-ok':'d-slp'}`;
  if($('dm-drv-pill'))$('dm-drv-pill').className=`pill${conn?' ok':''}`;
  const st=fmtStorage(ds.storageUsedBytes,ds.storageLimitBytes);
  const metaParts=[];
  if(ds.accountEmail)metaParts.push(ds.accountEmail);
  else if(conn&&ds.localDriveRoot)metaParts.push(ds.localDriveRoot);
  if(st)metaParts.push(st);
  if(!metaParts.length)metaParts.push(conn?'Conectado':'Nenhuma conta conectada');
  if($('dm-drv-meta'))$('dm-drv-meta').textContent=metaParts.join(' · ');
  if($('b-ddis'))$('b-ddis').hidden=!conn;
  if($('drv-cfg'))$('drv-cfg').hidden=!U.drvCfgOpen;
  if($('b-dtcfg'))sa($('b-dtcfg'),'aria-expanded',U.drvCfgOpen);
  if(!U.drvCfgDirty){
    const fld=$('d-fld'),loc=$('d-loc'),nextFld=ds.defaultFolder||'AGY-Colab',nextLoc=ds.localDriveRoot||'';
    if(fld&&D.activeElement!==fld&&fld.value!==nextFld)fld.value=nextFld;
    if(loc&&D.activeElement!==loc&&loc.value!==nextLoc)loc.value=nextLoc;
  }
}
function rDriveTabs(){
  ['files','transfer','jobs'].forEach(t=>{
    const onT=U.dTab===t,b=$(`dt-${t}`),p=$(`d-pan-${t}`);
    if(b){b.classList.toggle('on',onT);sa(b,'aria-selected',onT);}
    if(p)p.hidden=!onT;
  });
}
function rDriveFiles(force=false){
  const box=$('d-files');if(!box)return;
  const ds=S.ds||DEF_DS(),items=isA(U.drvFiles)?U.drvFiles:[],curP=cleanDrivePath(U.drvPath);
  const fk=`${ds.connected?1:0}|${U.drvFilesBusy?1:0}|${U.drvFilesErr}|${curP}|${items.map(it=>`${it.id||''}:${it.name||''}:${it.size??''}:${it.isFolder?1:0}:${it.isNotebook?1:0}:${it.colabUrl||''}`).join(';')}`;
  if(!force&&fk===U.drvFilesKey)return;
  U.drvFilesKey=fk;
  if(!ds.connected){box.innerHTML=E('empty','Conecte o Google Drive via OAuth ou informe uma pasta local acima.');return;}
  if(U.drvFilesBusy){box.innerHTML=E('empty','Listando arquivos no Drive...');return;}
  if(U.drvFilesErr){box.innerHTML=E('empty',X(U.drvFilesErr));return;}
  if(!items.length){box.innerHTML=E('empty','Pasta vazia ou nenhum arquivo encontrado.');return;}
  box.innerHTML=items.map(it=>{
    const nm=String(it.name||''),fullP=joinDrivePath(curP,nm),sz=it.size!=null?fmtBytes(it.size):'';
    if(it.isFolder){
      return E('drow btw',E('row drow-m',svg('fld')+E('col drow-m',P('drow-t',X(nm))+P('sub','Pasta')))+E('row',btn('bs xs','dnav','Abrir',` data-p="${X(fullP)}"`)));
    }
    const nbUrl=it.isNotebook?safeColabUrl(it.colabUrl):'';
    const ic=it.isNotebook?'col':'fl';
    const subParts=[it.isNotebook?'Notebook Colab':'Arquivo',sz].filter(Boolean).join(' · ');
    const acts=(nbUrl?btn('bp xs','ocu',svg('col','ico ixs')+'Abrir no Colab',` data-u="${X(nbUrl)}"`)+btn('bs xs','ocur','Na direita',` data-u="${X(nbUrl)}"`):'')+btn('bs xs','ddl','Baixar no repo',` data-fid="${X(it.id||'')}" data-dp="${X(fullP)}" data-fn="${X(nm)}"`)+btn('bg xs','dwf','Vigiar',` data-fid="${X(it.id||'')}" data-dp="${X(fullP)}" data-fn="${X(nm)}" data-u="${X(nbUrl)}"`);
    return E('drow btw',E('row drow-m',svg(ic)+E('col drow-m',P('drow-t',X(nm))+P('sub num',X(subParts))))+E('row wrap',acts));
  }).join('');
}
function rDriveTransfers(force=false){
  const box=$('d-xfers');if(!box)return;
  const xfers=sortTransfers(S.ds?.activeTransfers);
  const xk=xfers.map(x=>`${x.transferId}|${x.direction}|${x.status}|${x.fileName}|${x.repoName}|${Math.round(+x.pct||0)}|${x.transferredBytes||0}|${x.totalBytes||0}|${x.bytesPerSec||0}|${x.error||''}`).join(';')||'__empty__';
  if(!force&&xk===U.drvXferKey)return;
  U.drvXferKey=xk;
  if(!xfers.length){box.innerHTML=E('empty','Nenhuma transferência ativa ou recente.');return;}
  box.innerHTML=E('drv-sec-hd','Transferências ativas e recentes')+xfers.map(renderTransferRow).join('');
}
function rDriveJobs(force=false){
  const box=$('d-jobs');if(!box)return;
  const jobs=sortWatchJobs(S.ds?.watchedJobs);
  const jk=jobs.map(j=>`${j.id}|${j.status}|${j.drivePath}|${j.repoName}|${j.localDestPath}|${j.notebookUrl||''}|${j.error||''}`).join(';')||'__empty__';
  if(!force&&jk===U.drvJobsKey)return;
  U.drvJobsKey=jk;
  if(!jobs.length){box.innerHTML=E('empty','Nenhum lote Colab sendo vigiado.');return;}
  box.innerHTML=jobs.map(j=>{
    const nb=safeColabUrl(j.notebookUrl),st=String(j.status||'watching').toLowerCase();
    const acts=(nb?btn('bs xs','ocu',svg('col','ico ixs')+'Abrir Colab',` data-u="${X(nb)}" data-repo="${X(j.repoName||'')}"`):'')+(st==='watching'?btn('bd xs','cjc','Cancelar',` data-j="${X(j.id)}"`):'');
    return E('drow btw',E('col drow-m',E('row',dot(dWatchJob(st))+P('drow-t mono',X(j.drivePath||j.fileId||j.id))+P('pm',X(lWatchJob(st))))+E('row wrap',(j.repoName?P('ntag',X(j.repoName)):'')+(j.localDestPath?P('dpath mono',X(j.localDestPath)):''))+(j.error?H('p','fb err',X(j.error)):''))+E('row',acts));
  }).join('');
}
function rDriveModal(force=false){
  rDriveStatus();rDriveTabs();rDriveRepoSelects(force);rDriveFiles(force);rDriveTransfers(force);rDriveJobs(force);
  if(U.mod==='drive-modal')refreshOverlayCutoutsIfChanged();
}
function rNb3Selects(force=false){
  const repos=(S.repos||[]).map(r=>typeof r==='string'?r:r.name).filter(Boolean);
  const gs=gTabs().map(t=>`${t.label}:${t.title||t.label}:${t.hibernated?1:0}`);
  const sk=`${repos.join('|')}||${gs.join('|')}`;
  if(!force&&sk===U.nb3SelectKey)return;
  U.nb3SelectKey=sk;
  const rSel=$('n3-repo');
  if(rSel){
    const prev=rSel.value;
    if(!repos.length){rSel.innerHTML='<option value="">Nenhum repositório</option>';rSel.disabled=true;}
    else{rSel.disabled=false;const cur=repos.includes(prev)?prev:repos[0];rSel.innerHTML=repos.map(nm=>`<option value="${X(nm)}"${nm===cur?' selected':''}>${X(nm)}</option>`).join('');}
  }
  const wSel=$('n3-wake');
  if(wSel){
    const prev=wSel.value,tabs=gTabs();
    wSel.innerHTML='<option value="">Nenhuma (somente inbox)</option>'+tabs.map(t=>`<option value="${X(t.label)}"${t.label===prev?' selected':''}>${X(t.title||t.label)}${t.hibernated?' (hibernada)':''}</option>`).join('');
  }
}
function rNb3Modal(force=false){
  const nb=S.nb3||DEF_NB3(),c=nb.counts||{},run=(c.running||0)+(c.validating||0);
  if($('nb3-m-st'))$('nb3-m-st').textContent=nb.paused?'Pausada':nb.legacyLockHeld?'RODAR.bat ativo':(nb.running||run>0)?'Worker ativo':'Ociosa';
  if($('nb3-m-dot'))$('nb3-m-dot').className=`dot ${nb.paused||nb.legacyLockHeld?'d-warn':(nb.running||run>0)?'d-ok':'d-slp'}`;
  if($('nb3-m-pill'))$('nb3-m-pill').className=`pill${(nb.paused||nb.legacyLockHeld)?' cold':(nb.running||run>0)?' ok':''}`;
  if($('nb3-leg-pill'))$('nb3-leg-pill').hidden=!nb.legacyLockHeld;
  if($('b-n3-sup')){$('b-n3-sup').hidden=!nb.legacyLockHeld;$('b-n3-sup').textContent=U.nb3SupConfirm?'Confirmar tomada?':'Assumir controle do .bat';$('b-n3-sup').className=`btn bd sm${U.nb3SupConfirm?' cf':''}`;}
  if($('b-n3-pr'))$('b-n3-pr').textContent=nb.paused?'Retomar fila':'Pausar fila';
  const metaParts=[`Worker ${nb.concurrency||4}x`];
  if(nb.quota){
    const q5=nb.quota.fiveHourRemainingPct,qw=nb.quota.weeklyRemainingPct;
    if(q5!=null||qw!=null)metaParts.push(`Cota 5h ${fp(q5??100)} · Semanal ${fp(qw??100)} · Reserva ${fp(nb.weeklyReservePct??10)}`);
  }
  if(nb.paused)metaParts.push(`Pausada${nb.pauseReason?` (${nb.pauseReason})`:''}${nb.resumeAt?` · Retoma ${ft(nb.resumeAt)}`:''}`);
  if(nb.legacyLockHeld)metaParts.push(`${nb.legacyPendingCount||0} pendente(s) no legado`);
  if($('nb3-m-meta'))$('nb3-m-meta').textContent=metaParts.join(' · ');
  if($('nb3-add-form'))$('nb3-add-form').hidden=!U.nb3AddOpen;
  if($('b-n3-tog'))sa($('b-n3-tog'),'aria-expanded',U.nb3AddOpen);
  ['queue','done','batches'].forEach(t=>{const onT=U.nb3Tab===t,b=$(`nt-${t}`);if(b){b.classList.toggle('on',onT);sa(b,'aria-selected',onT);}});
  rNb3Selects(force);
  if($('nb3-ft-info'))$('nb3-ft-info').textContent=`${c.queued||0} na fila · ${run} executando · ${c.completed||0} concluído(s)`+((c.failed||0)?` · ${c.failed} falha(s)`:'');
  const box=$('nb3-list');if(!box)return;
  const active=isA(nb.activeItems)?nb.activeItems:[],recent=isA(nb.recentItems)?nb.recentItems:[],batches=isA(nb.batches)?nb.batches:[];
  const actIds=new Set(active.map(i=>i.id)),recIds=new Set(recent.map(i=>i.id));
  const queueItems=[...active,...recent.filter(i=>!actIds.has(i.id))].filter(it=>!NB3_TERMINAL.has(String(it.status||'queued').toLowerCase()));
  const doneItems=[...recent,...active.filter(i=>!recIds.has(i.id))].filter(it=>NB3_TERMINAL.has(String(it.status||'').toLowerCase()));
  const bKey=b=>{const bc=b.counts||{},tot=Number.isFinite(+b.total)?+b.total:(Number.isFinite(+bc.total)?+bc.total:(isA(b.itemIds)?b.itemIds.length:0)),done=Number.isFinite(+b.completed)?+b.completed:(Number.isFinite(+bc.completed)?+bc.completed:0),dest=b.destDir||b.delivery?.destDir||'',man=b.manifestPath||b.delivery?.manifestPath||b.manifest?.path||'';return`${b.batchId||b.id||''}:${b.status}:${done}/${tot}:${dest}:${man}`;};
  const lk=`${U.nb3Tab}|Q:${queueItems.map(i=>`${i.id}:${i.status}:${i.priority}:${i.attempts}:${i.lastError||''}`).join(';')}|D:${doneItems.map(i=>`${i.id}:${i.status}:${i.attempts}:${i.deliveredPath||''}:${i.lastError||''}`).join(';')}|B:${batches.map(bKey).join(';')}`;
  if(!force&&lk===U.nb3ListKey){if(U.mod==='nb3-modal')refreshOverlayCutoutsIfChanged();return;}
  U.nb3ListKey=lk;
  if(U.nb3Tab==='batches'){
    if(!batches.length){box.innerHTML=E('empty','Nenhum lote NB3 registrado.');if(U.mod==='nb3-modal')refreshOverlayCutoutsIfChanged();return;}
    box.innerHTML=batches.map(b=>{
      const bid=b.batchId||b.id||'lote',bc=b.counts||{};
      const tot=Number.isFinite(+b.total)?+b.total:(Number.isFinite(+bc.total)?+bc.total:(isA(b.itemIds)?b.itemIds.length:0));
      const done=Number.isFinite(+b.completed)?+b.completed:(Number.isFinite(+bc.completed)?+bc.completed:0);
      const dest=b.destDir||b.delivery?.destDir||'',destFull=dest?resolveRepoLocalPath(dest,b.repo||''):'';
      const man=b.manifestPath||b.delivery?.manifestPath||b.manifest?.path||'',manFull=man?resolveRepoLocalPath(man,b.repo||''):'';
      const st=String(b.status||'queued').toLowerCase(),pct=tot>0?cl((done/tot)*100,0,100):0;
      const wake=b.sourceSession?.tabLabel||b.sourceSession?.conversationId||'';
      const destEl=dest?B('dpath path-link mono',` data-a="open-path" data-path="${X(destFull)}" data-op-act="explorer" title="Abrir pasta no Windows Explorer"`,X(dest)):'';
      const manEl=man?B('dpath path-link mono',` data-a="open-path" data-path="${X(manFull)}"${isHtmlPath(manFull)?' data-op-act="browser"':''} title="Abrir manifesto"`,X(`Manifesto: ${sanitizeFileName(man)}`)):'';
      return E('drow col',E('btw',P('cnm row',dot(dNb3St(st))+P('drow-t',X(b.label||bid)))+P('pm num',`${done}/${tot} · ${lNb3St(st)}`))+`<div class="cbar"><div class="cfill${st==='failed'?' err':st==='running'?' run':''}" style="width:${pct}%"></div></div>`+E('row wrap',(b.repo?P('ntag',X(b.repo)):'')+destEl+manEl+(wake?P('sub',`Acordar: ${X(wake)}`):'')));
    }).join('');
    return;
  }
  const items=U.nb3Tab==='done'?doneItems:queueItems;
  if(!items.length){box.innerHTML=E('empty',U.nb3Tab==='done'?'Nenhum item concluído ou com falha.':'Nenhum item na fila.');return;}
  box.innerHTML=items.map(it=>{
    const st=String(it.status||'queued').toLowerCase(),fn=sanitizeFileName(it.inputPath||it.id||'item'),err=it.lastError||it.error||'';
    const meta=[it.aspectRatio||'auto',it.priority!=null?`P${it.priority}`:'',it.attempts!=null?`Tentativa ${it.attempts}/${it.maxAttempts||3}`:''].filter(Boolean).join(' · ');
    const acts=[];
    if(st==='queued'||st==='paused'){
      acts.push(B('bs xs',` data-a="n3act" data-op="reorder" data-dir="up" data-id="${X(it.id)}" aria-label="Subir prioridade" title="Subir prioridade"`,svg('arrU','ico ixs')));
      acts.push(B('bs xs',` data-a="n3act" data-op="reorder" data-dir="down" data-id="${X(it.id)}" aria-label="Descer prioridade" title="Descer prioridade"`,svg('arrD','ico ixs')));
    }
    if(st==='failed'||st==='cancelled'||st==='canceled')acts.push(btn('bs xs','n3act','Retentar',` data-op="retry" data-id="${X(it.id)}"`));
    if(st==='queued'||st==='running'||st==='validating'||st==='paused')acts.push(btn('bg xs','n3act','Cancelar',` data-op="cancel" data-id="${X(it.id)}"`));
    if(st!=='running'&&st!=='validating')acts.push(btn('bd xs','n3act','Remover',` data-op="remove" data-id="${X(it.id)}"`));
    const inFull=it.inputPath?resolveRepoLocalPath(it.inputPath,it.repo||''):'';
    const dest=it.deliveredPath||it.destDir||'',destFull=dest?resolveRepoLocalPath(dest,it.repo||''):'',destIsHtml=isHtmlPath(destFull);
    const destAct=!it.deliveredPath&&it.destDir?'explorer':(destIsHtml?'browser':'');
    const inEl=it.inputPath?B('dpath path-link mono',` data-a="open-path" data-path="${X(inFull)}"${isHtmlPath(inFull)?' data-op-act="browser"':''} title="Abrir no Windows Explorer"`,X(it.inputPath)):'';
    const destEl=dest?B('dpath path-link mono',` data-a="open-path" data-path="${X(destFull)}"${destAct?` data-op-act="${destAct}"`:''} title="${X(destIsHtml?'Abrir HTML no navegador padrão':'Abrir saída no Windows Explorer')}"`,X(`Saída: ${dest}`)):'';
    return E('drow btw',E('col drow-m',E('row wrap',dot(dNb3St(st))+P('drow-t',X(fn))+P('pm',X(lNb3St(st)))+(it.repo?P('ntag',X(it.repo)):'')+P('sub num',X(meta)))+inEl+destEl+(err?H('p','fb err',X(err)):''))+E('row nb3-acts',acts.join('')));
  }).join('');
}
function onDriveConnectedInModal(){
  if(U.mod!=='drive-modal')return;
  U.drvCfgOpen=false;
  if(!U.drvPathEdited&&S.ds?.defaultFolder)U.drvPath=cleanDrivePath(S.ds.defaultFolder);
  rDriveModal();
  refreshDriveFiles(U.drvPath,U.drvQuery);
}
async function refreshDriveFiles(pathOverride,queryOverride){
  const ds=S.ds||DEF_DS();
  if(pathOverride!==undefined)U.drvPath=cleanDrivePath(pathOverride);
  if(queryOverride!==undefined)U.drvQuery=String(queryOverride||'').trim();
  if($('d-path'))$('d-path').value=U.drvPath;
  if($('d-q'))$('d-q').value=U.drvQuery;
  if(!ds.connected){U.drvFiles=[];U.drvFilesErr='';U.drvFilesBusy=false;if(U.mod==='drive-modal')rDriveFiles();return;}
  const reqId=++U.drvReq;
  U.drvFilesBusy=true;U.drvFilesErr='';
  if(U.mod==='drive-modal')rDriveFiles();
  try{
    const res=await inv('list_drive_files',{drivePath:U.drvPath||null,query:U.drvQuery||null});
    if(reqId!==U.drvReq)return;
    U.drvFilesBusy=false;
    if(res?.ok===false){U.drvFilesErr=res.message||res.error||'Falha ao listar arquivos.';U.drvFiles=[];}
    else{U.drvFiles=isA(res?.items)?res.items:(isA(res?.files)?res.files:[]);U.drvFilesErr='';}
    if(U.mod==='drive-modal')rDriveFiles();
  }catch(e){
    if(reqId!==U.drvReq)return;
    U.drvFilesBusy=false;U.drvFilesErr=errTxt(e);U.drvFiles=[];
    if(U.mod==='drive-modal')rDriveFiles();
  }
}
async function saveDriveConfig(silent=false){
  const rawCid=($('d-cid')?.value||'').trim(),sec=($('d-sec')?.value||'').trim(),fld=($('d-fld')?.value||'').trim()||'AGY-Colab',loc=($('d-loc')?.value||'').trim();
  const cfg={defaultFolder:fld,localDriveRoot:loc||null};
  if(rawCid){if(rawCid.startsWith('{'))cfg.clientJson=rawCid;else cfg.clientId=rawCid;}
  if(sec)cfg.clientSecret=sec;
  const r=await runFb('d-msg','b-dcfg',()=>inv('configure_drive',{config:cfg}),silent?'':'Configuração do Drive salva.');
  if(r&&r.ok!==false){
    U.drvCfgDirty=false;
    const becameConn=r.driveStatus?mergeDriveStatus(r.driveStatus):false;
    if($('d-cid'))$('d-cid').value='';
    if($('d-sec'))$('d-sec').value='';
    rTop();rDriveSlot();
    if(becameConn)onDriveConnectedInModal();
    else if(U.mod==='drive-modal')rDriveModal();
  }
  return r;
}

async function hibernateBgGemini(){
  const bgGem=gTabs().filter(isBgHibernatable);
  if(!bgGem.length){setFb('c-msg','Nenhuma conversa Gemini ociosa em segundo plano.');return{ok:true,hibernated:0};}
  const results=await Promise.allSettled(bgGem.map(t=>inv('hibernate_tab',{label:t.label})));
  const okCount=results.filter(r=>r.status==='fulfilled'&&r.value?.ok!==false).length;
  const failCount=results.length-okCount;
  if(failCount>0)setFb('c-msg',`${okCount} hibernada(s), ${failCount} falha(s).`,'err');
  else setFb('c-msg',`${okCount} conversa(s) Gemini hibernada(s).`,'ok');
  return{ok:failCount===0,hibernated:okCount,failed:failCount};
}

function buildCmdItems(rawQuery){
  const q=normQ(rawQuery),items=[];
  const G_ORD={Projetos:0,'Abas e Conversas':1,'Ações Gemini 10x':2,'Ações 10x':3};
  const push=(g,id,ic,t,s,kw,tag,run)=>items.push({g,go:G_ORD[g]??9,idx:items.length,id,ic,t,s,kw:`${t} ${s} ${kw||''}`,tag:tag||'',run});
  (S.repos||[]).forEach(r=>{
    const nm=typeof r==='string'?r:r.name,br=typeof r==='object'&&r.branch?`branch ${r.branch}`:'Workspace Gemini';
    push('Projetos',`proj:${nm}`,'fld',nm,br,`projeto repo workspace ${nm}`,r.dirty?'Alterado':'',()=>inv('activate_project_workspace',{repoName:nm,splitWithToolkit:false}));
    push('Projetos',`projs:${nm}`,'sp',`${nm} + Toolkit dividido`,'Abrir projeto + AGY Toolkit lado a lado',`projeto split toolkit dividir ${nm}`,'Split',()=>inv('activate_project_workspace',{repoName:nm,splitWithToolkit:true}));
  });
  S.tabs.forEach(t=>{
    const sub=`${isTelLive(t)||isTelErr(t)?fmtTelSub(t):lTab(t)}${t.boundRepo?` · ${t.boundRepo}`:''}`;
    push('Abas e Conversas',`tab:${t.label}`,t.kind==='gemini'?'pls':t.kind==='colab'?'col':'hub',t.title||t.label,sub,`aba conversa tab ${t.boundRepo||''}`,t.hibernated?'Hibernada':(t.liveTelemetry?.detectedModel||''),()=>inv('switch_tab',{label:t.label}));
    if(t.label!==S.act)push('Abas e Conversas',`tabr:${t.label}`,'sr',`${t.title||t.label} na direita`,'Abrir aba no painel direito',`direita split painel ${t.boundRepo||''}`,'Direita',()=>inv('set_split_view',{enabled:true,secondaryLabel:t.label,ratio:S.sr}));
    if(t.kind==='gemini'){
      const pinNext=!t.pinnedAsTab;
      push('Abas e Conversas',`pin:${t.label}`,'pin',pinNext?`Fixar "${t.title||t.label}" como aba`:`Recolher "${t.title||t.label}" para Gemini`,pinNext?'Transformar conversa Gemini em aba fixa na barra superior':'Voltar conversa para o menu suspenso Gemini',`fixar aba promover recolher desafixar gemini tab ${t.title||''} ${t.boundRepo||''}`,pinNext?'Aba':'Menu',()=>inv('set_gemini_tab_pinned',{label:t.label,pinned:pinNext}));
    }
  });
  const qaTgt=resolveQaTarget();
  [
    ['review_now','df','Pedir revisão agora','Solicitar poll_cycle e submit_review na aba Gemini ativa','revisar review poll_cycle gemini','',()=>qaTgt?runGeminiQuickAction(qaTgt.label,'review_now',{}):{ok:false,error:'Abra uma sessão Gemini.'}],
    ['send_repo_context','fld','Enviar contexto do repo','Injetar Repo Brain e status Git na conversa Gemini','contexto repo brain git snippet','',()=>qaTgt?runGeminiQuickAction(qaTgt.label,'send_repo_context',{}):{ok:false,error:'Abra uma sessão Gemini.'}],
    ['continue_plan','pls','Continuar plano','Retomar geração ou clicar Continuar gerando','continuar plano truncado','',()=>qaTgt?runGeminiQuickAction(qaTgt.label,'continue_plan',{}):{ok:false,error:'Abra uma sessão Gemini.'}],
    ['retry_turn','rt' in IC?'rt':'cmd','Regenerar resposta','Acionar Retry / Regenerate na última resposta Gemini','regenerar retry tentar novamente','',()=>qaTgt?runGeminiQuickAction(qaTgt.label,'retry_turn',{}):{ok:false,error:'Abra uma sessão Gemini.'}],
    ['handoff_fresh_chat','sp','Novo chat com resumo','Abrir nova conversa Gemini com resumo compactado','novo chat resumo handoff','',()=>qaTgt?runGeminiQuickAction(qaTgt.label,'handoff_fresh_chat',{}):{ok:false,error:'Abra uma sessão Gemini.'}],
    ['toggle_auto_continue','mn','Alternar Auto-continuar','Ativar ou desativar continuação automática nesta aba','auto continuar truncado',qaTgt?.autoContinue?'Ativo':'Inativo',()=>qaTgt?runGeminiQuickAction(qaTgt.label,'toggle_auto_continue',{}):{ok:false,error:'Abra uma sessão Gemini.'}]
  ].forEach(([id,ic,t,s,kw,tag,run])=>push('Ações Gemini 10x',`gqa:${id}`,ic,t,s,kw,tag,run));
  const bgGem=gTabs().filter(isBgHibernatable);
  [
    ['og','pls','Nova conversa Gemini','Abrir nova aba Gemini no workspace','gemini chat novo','',()=>inv('open_gemini_tab',{url:null,title:null,boundRepo:null})],
    ['oh','hub','Antigravity Local','Conectar às sessões locais','antigravity hub local','',()=>inv('open_antigravity_tab',{mode:'hub'})],
    ['or','rem','Antigravity Remoto','Abrir sessão remota na nuvem','antigravity remote cloud','',()=>inv('open_antigravity_tab',{mode:'remote'})],
    ['ot','tk','AGY Toolkit','Alternar aba Toolkit no painel lateral','toolkit monitor fila painel lateral dock','',()=>inv('set_dock_tab',{tab:S.dockTab==='toolkit'?'central':'toolkit'})],
    ['oc','col','Abrir Google Colab','Abrir notebook GPU/TPU no workspace','colab google notebook gpu tpu','',()=>inv('open_colab_tab',{url:null,title:null,boundRepo:null,splitRight:false})],
    ['ocr','sr','Abrir Colab na direita','Abrir Google Colab no painel direito dividido','colab direita split notebook','',()=>inv('open_colab_tab',{url:null,title:null,boundRepo:null,splitRight:true})],
    ['md','drv','Google Drive e lotes Colab','OAuth, arquivos no Drive, uploads e lotes vigiados','drive google colab oauth upload download lotes','',()=>oMod('drive-modal')],
    ['mn3','nb3','Fila NB3 — Nano Banana 3','Gerenciar fila nativa, prioridade, lotes e legado .bat','nb3 nano banana fila upscale lote bat','',()=>oMod('nb3-modal')],
    ['sp','sp','Alternar tela dividida',S.sp?'Desativar modo dividido':'Ativar modo dual-stage','split dividir tela','Ctrl+\\',()=>inv('set_split_view',{enabled:!S.sp,secondaryLabel:null,ratio:S.sr})],
    ['swp','swp','Inverter painéis','Trocar Centro e Direita na tela dividida','swap trocar inverter','Ctrl+Shift+\\',()=>S.sp?inv('swap_split_panes'):inv('set_split_view',{enabled:true,secondaryLabel:null,ratio:S.sr})],
    ['sp50','sp','Divisão 50:50','Ajustar tela dividida em 50% / 50%','ratio proporcao 50 50','50:50',()=>{setSpUi(.5);return S.sp?inv('set_split_ratio',{ratio:.5}):inv('set_split_view',{enabled:true,secondaryLabel:null,ratio:.5});}],
    ['sp65','sp','Divisão 65:35','Ajustar tela dividida em 65% / 35%','ratio proporcao 65 35','65:35',()=>{setSpUi(.65);return S.sp?inv('set_split_ratio',{ratio:.65}):inv('set_split_view',{enabled:true,secondaryLabel:null,ratio:.65});}],
    ['rt','tun','Reparar túnel MCP público','Reativar Tailscale Funnel na porta do Bridge','tunnel funnel tailscale mcp reparar',isTunBad()?'Instável':'',()=>runTunnelRepair()],
    ['hbg','mn','Hibernar conversas Gemini em segundo plano',bgGem.length?`${bgGem.length} conversa(s) ociosa(s) elegível(is)`:'Nenhuma conversa ociosa em segundo plano','hibernar ram memoria dormir','',()=>hibernateBgGemini()],
    ...[0,5,10,20].map(m=>[`rg${m}`,'mn',`Guardião de RAM: ${fmtRg(m)}`,m===0?'Desativar auto-hibernação de abas ociosas':`Auto-hibernar abas Gemini após ${m} min ociosas`,`ram guard memoria hibernacao ${m}`,S.rg===m?'Ativo':'',()=>setRamGuard(m)])
  ].forEach(([id,ic,t,s,kw,tag,run])=>push('Ações 10x',`act:${id}`,ic,t,s,kw,tag,run));

  if(!q)return items;
  const toks=q.split(/\s+/).filter(Boolean);
  return items.map(it=>{
    const hay=normQ(it.kw),tl=normQ(it.t);
    if(!toks.every(tk=>hay.includes(tk)))return null;
    const score=tl.startsWith(q)?0:tl.includes(q)?1:2;
    return{it,score};
  }).filter(Boolean).sort((a,b)=>a.it.go-b.it.go||a.score-b.score||a.it.idx-b.it.idx).map(x=>x.it);
}
function setCmdActive(idx,scroll=true){
  const list=$('cmd-list'),n=U.cmdItems.length;
  if(!n){U.ci=0;sa($('cmd-q'),'aria-activedescendant','');return;}
  const next=Math.max(0,Math.min(n-1,idx));
  U.ci=next;
  Q('.cmd-i.on',list).forEach(el=>{el.classList.remove('on');sa(el,'aria-selected',false);});
  const activeEl=$(`cmd-o-${next}`);
  if(activeEl){
    activeEl.classList.add('on');
    sa(activeEl,'aria-selected',true);
    sa($('cmd-q'),'aria-activedescendant',activeEl.id);
    if(scroll)activeEl.scrollIntoView?.({block:'nearest'});
  }
}
function rCmd(force=false){
  const q=$('cmd-q')?.value||'',items=buildCmdItems(q),list=$('cmd-list');
  U.cmdItems=items;
  if(U.ci>=items.length)U.ci=Math.max(0,items.length-1);
  $('cmd-cnt').textContent=`${items.length} ${items.length===1?'item':'itens'}`;
  const lk=items.length?items.map(it=>`${it.g}|${it.id}|${it.t}|${it.s}|${it.tag}`).join('\n'):'__empty__';
  if(!force&&lk===U.cmdListKey)return;
  U.cmdListKey=lk;
  if(!items.length){list.innerHTML=E('empty','Nenhum comando encontrado.');sa($('cmd-q'),'aria-activedescendant','');return;}
  let lastG='',html='';
  items.forEach((it,idx)=>{
    if(it.g!==lastG){lastG=it.g;html+=E('cmd-g',X(it.g));}
    const onC=idx===U.ci;
    html+=`<button type="button" id="cmd-o-${idx}" class="cmd-i${onC?' on':''}" role="option" aria-selected="${onC}" tabindex="-1" data-cmd-i="${idx}">${E('row cmd-l',svg(it.ic)+E('col cmd-tx',P('cmd-t',X(it.t))+P('cmd-s',X(it.s))))}${it.tag?P('kbd',X(it.tag)):''}</button>`;
  });
  list.innerHTML=html;
  const activeEl=$(`cmd-o-${U.ci}`);
  sa($('cmd-q'),'aria-activedescendant',activeEl?activeEl.id:'');
  if(force)activeEl?.scrollIntoView?.({block:'nearest'});
  if(U.mod==='cmd-modal')refreshOverlayCutoutsIfChanged();
}
async function execCmd(idx){
  const it=U.cmdItems[idx];if(!it)return;
  await cMod();
  try{
    const r=await it.run();
    if(r?.ok===false&&!r.handled)repErr(String(r.error||r.reason||'Falha ao executar comando.'));
  }catch(e){repErr(errTxt(e));}
}
function toggleCmd(){return U.mod==='cmd-modal'?cMod():oMod('cmd-modal');}

function rDiffVisual(force=false){
  const c=S.cycles.find(x=>x.id===U.dmId),vis=$('dm-vis'),arts=isA(c?.visualArtifacts)?c.visualArtifacts:[];
  if(!arts.length){vis.hidden=true;U.dmVisKey='';return;}
  vis.hidden=false;
  const sel=arts.find(a=>(Number.isInteger(a.index)?a.index:0)===U.dmVisIdx)||arts[0];
  const sIdx=Number.isInteger(sel.index)?sel.index:0;
  U.dmVisIdx=sIdx;
  const states=arts.map(a=>{
    const idx=Number.isInteger(a.index)?a.index:0,k=vKey(c,a),entry=vCacheGet(k);
    if(!entry)ensureArtifact(c,a);
    return{a,idx,k,entry};
  });
  const vk=`${c.id}|${sIdx}|${states.map(s=>`${s.idx}:${s.entry?.url?1:s.entry?.err?2:0}`).join(',')}`;
  if(!force&&vk===U.dmVisKey)return;
  U.dmVisKey=vk;
  const cur=states.find(s=>s.idx===sIdx)?.entry;
  const img=$('dm-img');
  if(cur?.url){img.src=cur.url;img.hidden=false;}else{img.removeAttribute('src');img.hidden=true;}
  $('dm-vcap').textContent=cur?.url?(sel.label||sel.fileName||`Captura #${sIdx+1}`):(cur?.err?'Captura indisponível.':'Carregando captura visual...');
  const vaEl=$('dm-vacts');
  if(vaEl){
    const rawArtP=sel.path||sel.realPath||sel.filePath||'';
    const artP=rawArtP?resolveRepoLocalPath(rawArtP,c?.repoName||'',c?.repoPath||''):'';
    if(artP){vaEl.hidden=false;vaEl.innerHTML=isHtmlPath(artP)?btn('bg xs','open-path','Abrir HTML',` data-path="${X(artP)}" data-op-act="browser" title="Abrir HTML no navegador padrão"`)+btn('bg xs','open-path','Pasta',` data-path="${X(artP)}" data-op-act="explorer" title="Mostrar no Windows Explorer"`):btn('bg xs','open-path','Pasta',` data-path="${X(artP)}" data-op-act="explorer" title="Mostrar no Windows Explorer"`);}
    else{vaEl.hidden=true;vaEl.innerHTML='';}
  }
  $('dm-thumbs').innerHTML=states.map(({a,idx,entry})=>B('dm-th',` data-a="dv" data-vi="${idx}" aria-pressed="${idx===sIdx}"`,(entry?.url?`<img src="${X(entry.url)}" alt=""/>`:'')+P('',X(a.label||a.fileName||`#${idx+1}`)))).join('');
}
function renderUnifiedDiff(text){
  const raw=String(text||'').replace(/\s+$/,'');
  if(!raw.trim())return E('empty','Sem diff registrado para este ciclo.');
  return raw.split(/\r?\n/).map(ln=>{
    const cls=ln.startsWith('@@')?'dl dl-h':(ln.startsWith('diff --git ')||ln.startsWith('+++ ')||ln.startsWith('--- '))?'dl dl-f':ln.startsWith('+')?'dl dl-a':ln.startsWith('-')?'dl dl-r':'dl';
    return `<span class="${cls}">${X(ln||' ')}</span>`;
  }).join('');
}
const resolveDiffTargetTab=c=>(c?.linkedTabLabel&&fTab(c.linkedTabLabel)?.label)||gTabs().find(t=>(t.boundRepo||'').toLowerCase()===(c?.repoName||'').toLowerCase())?.label||U.tgt||gTabs()[0]?.label||'';
function rDiffModal(force=false){
  const c=S.cycles.find(x=>x.id===U.dmId),d=U.dmData;
  $('dm-t').textContent=d?.title||(c?cTi(c):'Diff do ciclo');
  const repo=d?.repoName||c?.repoName||'';
  $('dm-repo').textContent=repo;$('dm-repo').hidden=!repo;
  const st=d?.status||c?.status||'',it=d?.iteration||c?.iteration;
  $('dm-st').textContent=st?(it?`${lCycle(st)} · R${it}`:lCycle(st)):'';$('dm-st').hidden=!st;
  const stat=d?.diffStatShort||c?.diffStatShort||'';
  $('dm-stat').textContent=stat;$('dm-stat').hidden=!stat;
  const tgtTab=resolveDiffTargetTab(c),hasVis=isA(c?.visualArtifacts)&&c.visualArtifacts.length>0;
  if($('b-dm-diff'))$('b-dm-diff').disabled=!U.dmId||!tgtTab;
  if($('b-dm-vis')){$('b-dm-vis').hidden=!hasVis;$('b-dm-vis').disabled=!U.dmId||!tgtTab||!hasVis;}
  rDiffVisual(force);
  const fBox=$('dm-files'),files=extractDiffFiles(d?.gitStatus,d?.diffPreview),fk=`${repo}|${c?.repoPath||''}|${files.join('|')}`;
  if(fBox&&(force||fk!==U.dmFilesKey)){
    U.dmFilesKey=fk;
    if(!files.length){fBox.hidden=true;fBox.innerHTML='';}
    else{
      fBox.hidden=false;
      fBox.innerHTML=P('sub','Arquivos alterados')+E('row dm-file-list',files.map(fpRaw=>{
        const full=resolveRepoLocalPath(fpRaw,repo,c?.repoPath||''),html=isHtmlPath(full);
        return B('dm-file',` data-a="open-path" data-path="${X(full)}"${html?' data-op-act="browser"':''} title="${X(html?'Abrir HTML no navegador padrão':'Mostrar no Windows Explorer')}"`,svg(html?'rem':'fl','ico ixs')+P('dm-file-nm mono',X(fpRaw))+(html?P('dm-file-tag','Navegador'):''));
      }).join(''));
    }
  }
  const dk=`${U.dmId||''}|${U.dmReq}|${U.dmBusy?1:0}|${U.dmErr}|${d?1:0}`;
  if(!force&&dk===U.dmDiffKey)return;
  U.dmDiffKey=dk;
  const sum=$('dm-sum'),sumTxt=[d?.diffStat,d?.gitStatus].filter(Boolean).join('\n');
  sum.hidden=!sumTxt;sum.textContent=sumTxt;
  const box=$('dm-diff');
  if(U.dmBusy)box.innerHTML=E('empty','Carregando diff do ciclo...');
  else if(U.dmErr)box.innerHTML=E('empty',X(U.dmErr));
  else box.innerHTML=renderUnifiedDiff(d?.diffPreview||'');
  if(U.mod==='diff-modal')refreshOverlayCutoutsIfChanged();
}
async function openDiffModal(cycleId,visIdx=0){
  U.dmId=cycleId;U.dmVisIdx=Number.isFinite(+visIdx)?+visIdx:0;U.dmData=null;U.dmErr='';U.dmBusy=true;U.dmDiffKey='';U.dmVisKey='';
  const reqId=++U.dmReq;
  await oMod('diff-modal');
  try{
    const data=await inv('get_cycle_diff_details',{cycleId});
    if(reqId!==U.dmReq)return;
    U.dmBusy=false;
    if(data?.ok===false)U.dmErr=data.message||data.error||'Falha ao obter diff.';
    else U.dmData=data;
    if(U.mod==='diff-modal')rDiffModal();
  }catch(e){
    if(reqId!==U.dmReq)return;
    U.dmBusy=false;U.dmErr=errTxt(e);
    if(U.mod==='diff-modal')rDiffModal();
  }
}

async function runTunnelRepair(){
  const fb=U.mod==='host-modal'?'h-msg':'c-msg';
  setFb(fb,'Reparando túnel MCP público...','',true);
  try{
    const msg=await inv('repair_public_tunnel');
    const txt=typeof msg==='string'&&msg.trim()?msg.trim():'Túnel MCP público restaurado.';
    setFb(fb,txt,'ok');
    if(fb!=='c-msg')setFb('c-msg',txt,'ok');
    return{ok:true,message:txt};
  }catch(e){
    const txt=errTxt(e);
    setFb(fb,txt,'err');
    if(fb!=='c-msg')setFb('c-msg',txt,'err');
    return{ok:false,handled:true,error:txt};
  }
}
async function setRamGuard(minutes){
  const m=await inv('set_ram_guard_minutes',{minutes});
  if(m!=null&&Number.isFinite(+m))S.rg=Math.max(0,Math.min(240,Math.round(+m)));
  rHostSt();
  const txt=`Guardião de RAM: ${fmtRg(S.rg)}.`;
  setFb(U.mod==='host-modal'?'h-msg':'c-msg',txt,'ok');
  return S.rg;
}
function handleHotkey(action){
  if(action==='command_palette')return toggleCmd().catch(NP);
  if(action==='close_usage_popup'&&U.uo)return closeUsagePopup().catch(NP);
  if(action==='toggle_split')return inv('set_split_view',{enabled:!S.sp,secondaryLabel:null,ratio:S.sr}).catch(e=>repErr(errTxt(e)));
  if(action==='swap_split'&&S.sp)return inv('swap_split_panes').catch(e=>repErr(errTxt(e)));
}

function rAll(){
  withStreamClipBatch(()=>{
    rTop();rDockHd();rDecs();rCycles();rDriveSlot();rNotices();rComp();
  });
  syncStreamScrollClip();
  if(!$('split-resizer')?.classList.contains('drag'))rStage();
  if(U.go&&!(U.eg&&fTab(U.eg))&&!dQ('gem-list'))rGemPop();
  if(U.mod==='plugins-modal')rPlugins();
  if(U.mod==='host-modal')rHostSt();
  if(U.mod==='drive-modal')rDriveModal();
  if(U.mod==='nb3-modal')rNb3Modal();
  if(U.mod==='cmd-modal')rCmd();
  if(U.mod==='diff-modal')rDiffModal();
}
function clampCutoutRect(r,vw,vh){
  if(!r)return null;
  const rawX=Math.round(+r.x||0),rawY=Math.round(+r.y||0);
  const rawW=Math.round(+r.width||0),rawH=Math.round(+r.height||0);
  const x1=Math.max(0,Math.min(vw,rawX)),y1=Math.max(0,Math.min(vh,rawY));
  const x2=Math.max(0,Math.min(vw,rawX+rawW)),y2=Math.max(0,Math.min(vh,rawY+rawH));
  const width=x2-x1,height=y2-y1;
  return width>0&&height>0?{x:x1,y:y1,width,height}:null;
}
function unwatchOverlayCard(){
  if(ovResizeObs){try{ovResizeObs.disconnect();}catch{}ovResizeObs=null;}
}
function watchOverlayCard(el){
  unwatchOverlayCard();
  if(!el||typeof W.ResizeObserver!=='function')return;
  try{
    ovResizeObs=new W.ResizeObserver(()=>refreshOverlayCutoutsIfChanged());
    ovResizeObs.observe(el);
  }catch{ovResizeObs=null;}
}
function liveCardRect(el,parentEl,vw,vh){
  if(!el||el.hidden||(parentEl&&parentEl.hidden))return null;
  const rc=el.getBoundingClientRect?.();
  if(!rc||!(+rc.width>0&&+rc.height>0))return null;
  return clampCutoutRect({x:rc.left??rc.x,y:rc.top??rc.y,width:rc.width,height:rc.height},vw,vh);
}
function computeOverlayCutoutRects(){
  const vw=Math.max(320,Math.round(W.innerWidth||1366));
  const vh=Math.max(240,Math.round(W.innerHeight||768));
  if(U.mod){
    const modEl=$(U.mod);
    const cardEl=modEl?.querySelector?.('.md');
    const live=liveCardRect(cardEl,modEl,vw,vh);
    if(live)return[live];
    const spec=U.mod==='cmd-modal'?{w:580,h:520,top:74}:(U.mod==='diff-modal'||U.mod==='drive-modal'||U.mod==='nb3-modal')?{w:820,h:680,top:null}:U.mod==='plugins-modal'?{w:640,h:560,top:null}:U.mod==='host-modal'?{w:612,h:560,top:null}:{w:490,h:460,top:null};
    const w=Math.min(spec.w,Math.max(280,vw-48));
    const h=Math.min(spec.h,Math.max(200,vh-(spec.top!=null?110:48)));
    const x=Math.round((vw-w)/2);
    const y=spec.top!=null?spec.top:Math.round((vh-h)/2);
    const fb=clampCutoutRect({x,y,width:w,height:h},vw,vh);
    return fb?[fb]:[];
  }
  if(U.go){
    const bg=$('gem-pop-bg'),pop=$('gem-pop');
    const live=liveCardRect(pop,bg,vw,vh);
    if(live)return[live];
    const grpRc=$('gem-grp')?.getBoundingClientRect?.();
    const w=Math.min(560,Math.max(280,vw-24));
    const h=Math.min(520,Math.max(220,vh-88));
    const bottom=grpRc&&(grpRc.bottom!=null?+grpRc.bottom:(+grpRc.top||0)+(+grpRc.height||70));
    const y=Math.max(70,Math.round((bottom||70)+4));
    const x=Math.max(10,Math.min(Math.round(+(grpRc?.left??10)),Math.max(10,vw-w-12)));
    const fb=clampCutoutRect({x,y,width:w,height:h},vw,vh);
    return fb?[fb]:[];
  }
  if(U.uo&&!S.um?.installed){
    const bg=$('usage-pop-bg'),fr=$('usage-pop-frame');
    const live=liveCardRect(fr,bg,vw,vh);
    if(live)return[live];
    const base=U.umBounds||computeUsagePopupRect(vw,vh,$('usage-capsule')?.getBoundingClientRect?.(),S.um?.config);
    const fb=clampCutoutRect(base,vw,vh);
    return fb?[fb]:[];
  }
  return[];
}
function syncOverlay(){
  ovSync=ovSync.then(()=>{
    const want=Boolean(U.mod||U.go||(U.uo&&!S.um?.installed));
    const cutoutRects=want?computeOverlayCutoutRects():[];
    const cutKey=want?JSON.stringify(cutoutRects):'';
    if(want===ovSent&&cutKey===U.ovCutKey)return;
    ovSent=want;
    U.ovCutKey=cutKey;
    return inv('set_overlay_open',{open:want,cutoutRects}).catch(()=>{ovSent=null;U.ovCutKey='';});
  });
  return ovSync;
}
function refreshOverlayCutoutsIfChanged(){
  if(!(U.mod||U.go||(U.uo&&!S.um?.installed)))return;
  const nextKey=JSON.stringify(computeOverlayCutoutRects());
  if(nextKey!==U.ovCutKey)syncOverlay().catch(NP);
}
function posUsagePopFrame(rect){
  const fr=$('usage-pop-frame');if(!fr||!rect)return;
  fr.style.left=`${rect.x}px`;
  fr.style.top=`${rect.y}px`;
  fr.style.width=`${rect.width}px`;
  fr.style.height=`${rect.height}px`;
}
function rUsagePopBody(mode,msg=''){
  const body=$('usage-pop-body');if(!body)return;
  if(mode==='loading'){
    body.innerHTML=`${H('h3','upop-t','Usage Monitor')}${H('p','sub','Conectando ao painel ao vivo...')}`;
  }else if(mode==='missing'){
    body.innerHTML=`${H('h3','upop-t','Usage Monitor não instalado')}${H('p','sub','Instale o plugin usage-monitor para visualizar velocidade, contexto e cotas no mesmo formato do Antigravity.')}${btn('bp sm','mp','Abrir Plugins')}`;
  }else if(mode==='error'){
    body.innerHTML=`${H('h3','upop-t','Falha ao abrir Usage Monitor')}${H('p','fb err',X(msg||'Erro desconhecido'))}${btn('bs sm','ou','Tentar novamente')}`;
  }else{
    body.innerHTML='';
  }
}
async function toggleUsagePopup(){
  if(U.uo)return closeUsagePopup();
  if(!U.mod&&!U.go&&!U.uo)U.lf=D.activeElement;
  if(U.go){U.go=false;U.eg=null;$('gem-pop-bg').hidden=true;rGemBtn();}
  if(U.mod){$(U.mod).hidden=true;U.mod=null;}
  const cap=$('usage-capsule'),rc=cap?.getBoundingClientRect?.()||{right:(W.innerWidth||1366)-180,bottom:36};
  const anchorRight=Number.isFinite(+rc.right)?+rc.right:(+rc.left||0)+(+rc.width||180);
  const anchorBottom=Number.isFinite(+rc.bottom)?+rc.bottom:(+rc.top||0)+(+rc.height||36);
  const localRect=computeUsagePopupRect(W.innerWidth||1366,W.innerHeight||768,{right:anchorRight,bottom:anchorBottom},S.um?.config);
  U.uo=true;U.umBounds=localRect;
  const seq=++U.ovSeq;
  posUsagePopFrame(localRect);
  rCap();
  const bg=$('usage-pop-bg');
  if(!S.um?.installed){
    rUsagePopBody('missing');
    if(bg)bg.hidden=false;
    await syncOverlay();
    watchOverlayCard($('usage-pop-frame'));
    return{ok:false,installed:false,handled:true};
  }
  try{
    const res=await inv('open_usage_popup',{anchorRight,anchorBottom});
    if(seq!==U.ovSeq||!U.uo)return res;
    if(res?.toggledOff){
      U.uo=false;U.umBounds=null;rCap();
      return res;
    }
    if(res&&res.installed===false){
      rUsagePopBody('missing');
      if(bg)bg.hidden=false;
      return{ok:false,installed:false,handled:true};
    }
    if(res?.bounds){U.umBounds=res.bounds;}
    if(bg)bg.hidden=true;
    inv('refresh_usage_monitor').catch(NP);
    return res;
  }catch(err){
    if(seq===U.ovSeq&&U.uo){rUsagePopBody('error',errTxt(err));if(bg)bg.hidden=false;}
    return{ok:false,error:errTxt(err),handled:true};
  }
}
async function closeUsagePopup(){
  if(!U.uo)return;
  unwatchOverlayCard();
  U.uo=false;U.umBounds=null;++U.ovSeq;
  const bg=$('usage-pop-bg');if(bg)bg.hidden=true;
  rCap();
  await inv('close_usage_popup').catch(NP);
  await syncOverlay();
  if(!U.mod&&!U.go&&!U.uo){const f=U.lf;U.lf=null;f?.focus?.();}
}
async function oPop(){
  if(U.go)return cPop();
  if(U.uo)await closeUsagePopup();
  if(!U.mod&&!U.go)U.lf=D.activeElement;
  if(U.mod){unwatchOverlayCard();$(U.mod).hidden=true;U.mod=null;}
  U.go=true;
  const seq=++U.ovSeq;
  await syncOverlay();
  if(seq!==U.ovSeq||!U.go)return;
  rGemPop();rGemBtn();
  const rc=$('gem-grp').getBoundingClientRect(),pop=$('gem-pop'),vw=W.innerWidth||1366,popW=Math.min(560,Math.max(280,vw-24));
  const bottom=rc.bottom!=null?rc.bottom:(rc.top||0)+(rc.height||70);
  pop.style.top=`${Math.max(70,Math.round(bottom+4))}px`;
  pop.style.left=`${Math.max(10,Math.min(Math.round(rc.left),Math.max(10,vw-popW-12)))}px`;
  $('gem-pop-bg').hidden=false;
  watchOverlayCard(pop);
  refreshOverlayCutoutsIfChanged();
}
async function cPop(){
  if(!U.go)return;
  unwatchOverlayCard();
  U.go=false;U.eg=null;++U.ovSeq;
  $('gem-pop-bg').hidden=true;rGemBtn();
  await syncOverlay();
  if(!U.mod&&!U.go){const f=U.lf;U.lf=null;f?.focus?.();}
}
async function oMod(id){
  if(U.mod===id){if(id==='diff-modal')rDiffModal(true);return;}
  if(!U.mod&&!U.go&&!U.uo)U.lf=D.activeElement;
  if(U.uo)await closeUsagePopup();
  if(U.go){unwatchOverlayCard();U.go=false;U.eg=null;$('gem-pop-bg').hidden=true;rGemBtn();}
  if(U.mod){unwatchOverlayCard();$(U.mod).hidden=true;}
  U.mod=id;
  const seq=++U.ovSeq;
  await syncOverlay();
  if(seq!==U.ovSeq||U.mod!==id)return;
  if(id==='plugins-modal'){U.rm=null;rPlugins();$(id).hidden=false;$('p-src').focus();inv('list_plugins').then(r=>{if(isA(r)){S.plugins=r;if(U.mod===id)rPlugins();}}).catch(NP);}
  else if(id==='host-modal'){rHost();$(id).hidden=false;$('h-url').focus();}
  else if(id==='cmd-modal'){U.ci=0;U.cmdListKey='';$('cmd-q').value='';rCmd(true);$(id).hidden=false;$('cmd-q').focus();}
  else if(id==='diff-modal'){rDiffModal(true);$(id).hidden=false;$(id).querySelector('[data-x]')?.focus();}
  else if(id==='drive-modal'){
    const ds=S.ds||DEF_DS(),wasConn=!!ds.connected;
    U.drvCfgDirty=false;
    if($('d-cid'))$('d-cid').value='';
    if($('d-sec'))$('d-sec').value='';
    U.drvCfgOpen=!(ds.connected||ds.oauthConfigured);
    if(!U.drvPathEdited)U.drvPath=cleanDrivePath(ds.defaultFolder||'AGY-Colab');
    if($('d-path'))$('d-path').value=U.drvPath;
    if($('d-q'))$('d-q').value=U.drvQuery||'';
    rDriveModal(true);
    $(id).hidden=false;
    const focusTgt=U.drvCfgOpen?$('d-cid'):(U.dTab==='transfer'?$('d-up-loc'):U.dTab==='jobs'?$('d-w-dp'):(ds.connected?$('d-path'):$('b-doa')));
    focusTgt?.focus();
    inv('get_drive_status').then(r=>{
      if(r&&typeof r==='object'){
        const becameConn=mergeDriveStatus(r);
        rTop();rDriveSlot();
        if(U.mod===id){
          if(!U.drvPathEdited&&S.ds.defaultFolder){U.drvPath=cleanDrivePath(S.ds.defaultFolder);if($('d-path')&&D.activeElement!==$('d-path'))$('d-path').value=U.drvPath;}
          if(becameConn||(!wasConn&&S.ds.connected))onDriveConnectedInModal();
          else rDriveModal();
        }
      }
    }).catch(NP);
    if(wasConn)refreshDriveFiles(U.drvPath,U.drvQuery);
  }
  else if(id==='nb3-modal'){
    U.nb3SupConfirm=false;clearTimeout(U.nb3SupTimer);
    rNb3Modal(true);
    $(id).hidden=false;
    (U.nb3AddOpen?$('n3-in'):$('b-n3-tog'))?.focus();
    inv('get_nb3_status').then(r=>{if(r&&typeof r==='object'){mergeNb3Status(r);rTop();if(U.mod===id)rNb3Modal();}}).catch(NP);
  }
  watchOverlayCard($(id)?.querySelector?.('.md'));
  refreshOverlayCutoutsIfChanged();
}
async function cMod(){
  if(U.uo)return closeUsagePopup();
  if(U.go)return cPop();
  if(!U.mod)return;
  unwatchOverlayCard();
  $(U.mod).hidden=true;U.mod=null;U.rm=null;U.nb3SupConfirm=false;++U.ovSeq;
  clearTimeout(U.rt);clearTimeout(U.nb3SupTimer);
  await syncOverlay();
  if(!U.mod&&!U.go){const f=U.lf;U.lf=null;f?.focus?.();}
}
async function continueCycleAct(cycleId){
  if(!cycleId||U.ccBusy.has(cycleId))return{ok:false,handled:true};
  U.ccBusy.add(cycleId);rCycles();rNotices();
  try{
    const r=await inv('continue_cycle',{cycleId,focusTab:false});
    if(r?.ok===false){
      const msg=r.message||r.error||r.reason||'Não foi possível continuar o ciclo.';
      setFb('c-msg',msg,'err');
      addN({category:'cycle',severity:'warn',title:'Não foi possível continuar ciclo',detail:msg,cycleId});
      rNotices();
      return{...r,ok:false,handled:true};
    }
    setFb('c-msg',r?.needsGeminiWake?'Aba Gemini acordada para revisão.':'Ciclo retomado.','ok');
    return r;
  }catch(e){
    const msg=errTxt(e);setFb('c-msg',msg,'err');
    return{ok:false,handled:true,error:msg};
  }finally{
    U.ccBusy.delete(cycleId);rCycles();rNotices();
  }
}
function addRetryNotice(title,detail,tabLabel,cmd,args){
  addN({category:'gemini',severity:'error',title,detail,tabLabel:tabLabel||null,retryDelivery:{cmd,args}});
  rNotices();
}
async function runGeminiQuickAction(label,action,params={},fbId='c-msg'){
  const t=fTab(label);
  if(!label||!t){const msg='Abra uma sessão Gemini.';setFb(fbId,msg,'err');return{ok:false,handled:true,error:msg};}
  try{
    const isHandoff=action==='handoff_fresh_chat';
    const cmd=isHandoff?'spawn_handoff_gemini_tab':'gemini_quick_action';
    const args=isHandoff?{sourceLabel:label,hibernateSource:true}:{label,action,params:params||{}};
    const r=await inv(cmd,args);
    if(r?.queued){
      const qMsg='Na fila para envio assim que terminar.';
      setFb(fbId,qMsg,'ok');if(fbId!=='c-msg')setFb('c-msg',qMsg,'ok');
      return{...r,ok:false,queued:true,handled:true};
    }
    if(r?.ok===false){
      const msg=r.errorReason||r.message||r.error||r.reason||'Falha ao enviar ação para o Gemini.';
      setFb(fbId,msg,'err');if(fbId!=='c-msg')setFb('c-msg',msg,'err');
      addRetryNotice('Falha na ação Gemini',msg,label,cmd,args);
      return{...r,ok:false,handled:true};
    }
    if(action==='toggle_auto_continue'){
      t.autoContinue=r?.autoContinue!==undefined?Boolean(r.autoContinue):!t.autoContinue;
      rQaStrip(true);if(U.go)rGemPop();if(U.mod==='cmd-modal')rCmd(true);
      setFb(fbId,`Auto-continuar ${t.autoContinue?'ativado':'desativado'}.`,'ok');
      return r;
    }
    const okMsg=isHandoff?'Novo chat com resumo aberto.':action==='send_diff'?'Diff enviado para o Gemini.':action==='send_artifact'?'Captura enviada para o Gemini.':'Ação entregue ao Gemini.';
    setFb(fbId,okMsg,'ok');if(fbId!=='c-msg')setFb('c-msg',okMsg,'ok');
    return r;
  }catch(e){
    const msg=errTxt(e);setFb(fbId,msg,'err');
    return{ok:false,handled:true,error:msg};
  }
}
async function subQReply(key,label){
  const qr=getQr(key);if(qr.busy)return;
  const txt=qr.txt.trim();
  if(!txt){qr.err='Escreva uma resposta.';return rDecs();}
  qr.busy=true;qr.err='';qr.info='';rDecs();
  const req={mode:'composer_prompt',optionIndices:[],optionLabels:[],freeText:'',promptText:txt,ensureMention:false,force:true};
  try{
    const r=await inv('actuate_gemini_decision',{label,request:req});
    if(r?.queued){
      qr.busy=false;qr.err='';qr.info='Na fila para envio assim que terminar.';rDecs();
      setFb('c-msg','Na fila para envio assim que terminar.','ok');
    }else if(r?.ok===false){
      const msg=r.errorReason||r.message||r.error||r.reason||'Falha ao enviar.';
      qr.busy=false;qr.err=msg;rDecs();
      addRetryNotice('Falha ao responder pergunta',msg,label,'actuate_gemini_decision',{label,request:req});
    }else{
      U.qr.delete(key);
      const t=fTab(label);
      if(t){t.pendingQuestion=null;if(t.status==='waiting_question')t.status='streaming';}
      rDecs();rTop();rCycles();if(U.go)rGemPop();
      setFb('c-msg',`Resposta enviada para ${t?.title||label}.`,'ok');
    }
  }catch(e){qr.busy=false;qr.err=errTxt(e);rDecs();}
}
async function subDec(key,label){
  const act=getDecs().find(d=>d.k===key);if(!act)return;
  const dr=getDr(key,act.c);if(dr.busy)return;
  const oi=[...dr.sel].sort((a,b)=>a-b),ol=oi.map(idx=>(act.c.options||[]).find((o,i)=>(Number.isInteger(o.index)?o.index:i)===idx)?.label).filter(Boolean),ftx=dr.txt.trim();
  if(!oi.length&&!ftx){dr.err='Selecione opção ou escreva nota.';return rDecs();}
  dr.busy=true;dr.err='';dr.info='';rDecs();
  const req={mode:'card_option',optionIndices:oi,optionLabels:ol,freeText:ftx,promptText:ftx||ol.join(', '),ensureMention:false,force:true};
  try{
    const r=await inv('actuate_gemini_decision',{label,request:req});
    if(r?.queued){
      dr.busy=false;dr.err='';dr.info='Na fila para envio assim que terminar.';rDecs();
      setFb('c-msg','Na fila para envio assim que terminar.','ok');
    }else if(r?.ok===false){
      const msg=r.errorReason||r.message||r.error||r.reason||'Falha.';
      dr.busy=false;dr.err=msg;rDecs();
      addRetryNotice('Falha ao enviar decisão',msg,label,'actuate_gemini_decision',{label,request:req});
    }else{
      U.dr.delete(key);const t=fTab(label);if(t)t.activeDecisionCard=null;
      S.notices.forEach(n=>{if(n.tabLabel===label&&n.decisionCard)n.resolved=true;});
      rDecs();
    }
  }catch(e){dr.busy=false;dr.err=errTxt(e);rDecs();}
}
async function runFb(fbId,busyId,fn,okMsg){if(busyId)$(busyId).disabled=true;try{const r=await fn();if(r?.ok===false){setFb(fbId,r.error||r.message||r.reason||'Falha.','err');return{...r,ok:false,handled:true};}if(okMsg)setFb(fbId,typeof okMsg==='function'?okMsg(r):okMsg,'ok');return r;}catch(e){const msg=errTxt(e);setFb(fbId,msg,'err');return{ok:false,handled:true,error:msg};}finally{if(busyId)$(busyId).disabled=false;}}
function mkRes(h,toV,app,stp){if(!h)return;let d=false,mv=false,raf=0,last=0,v=0;const cm=(x,f)=>{const t=now(),s=f||t-last>=50;if(s)last=t;app(x,s);};h.onpointerdown=e=>{if(e.button===0){d=true;mv=false;h.classList.add('drag');h.setPointerCapture?.(e.pointerId);e.preventDefault();}};h.onpointermove=e=>{if(d){mv=true;v=toV(e);if(!raf)raf=requestAnimationFrame(()=>{raf=0;cm(v,false);});}};h.onpointerup=h.onpointercancel=e=>{if(d){d=false;h.classList.remove('drag');h.releasePointerCapture?.(e.pointerId);if(raf){cancelAnimationFrame(raf);raf=0;}if(mv)cm(v,true);}};h.onkeydown=e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();cm(stp(e.key==='ArrowRight'?1:-1),true);}};}
function setupDrag(el,k){let st=null;const tp=k==='top',DC=['drop-before','drop-after'],clr=()=>Q('.dragging,.drop-before,.drop-after',el).forEach(n=>n.classList.remove('dragging',...DC)),end=ok=>{if(!st)return;const c=st;st=null;clr();if(!c.on)return;dragEndTs=now();if(!ok||!c.t||c.t===c.l)return;const g=(tp?tTabs():gTabs()).map(t=>t.label),gSet=new Set(g),o=S.tabs.map(t=>t.label).filter(lbl=>!gSet.has(lbl)),fi=g.indexOf(c.l);if(fi===-1)return;g.splice(fi,1);const ti=g.indexOf(c.t);if(ti===-1)return;g.splice(c.a?ti+1:ti,0,c.l);inv('reorder_tabs',{orderedLabels:tp?o.concat(g):g.concat(o)}).then(r=>{if(isA(r))patch({tabs:r});}).catch(NP);};on(el,'pointerdown',e=>{if(e.button!==0||(tp&&e.target.closest('.ta'))||(!tp&&!e.target.closest('[data-drag-handle="gem"]')))return;const it=e.target.closest(`[data-drag-item="${k}"]`);if(it)st={l:it.dataset.l,it,x:e.clientX,y:e.clientY,on:false,t:null,a:false};});on(W,'pointermove',e=>{if(!st)return;if(!st.on){if(Math.hypot(e.clientX-st.x,e.clientY-st.y)<8)return;st.on=true;st.it.classList.add('dragging');}const ns=[...Q(`[data-drag-item="${k}"]`,el)];ns.forEach(n=>n.classList.remove(...DC));st.t=null;for(const n of ns){if(n.dataset.l===st.l)continue;const rc=n.getBoundingClientRect(),hit=tp?(e.clientX>=rc.left-8&&e.clientX<=rc.right+8):(e.clientY>=rc.top-6&&e.clientY<=rc.bottom+6);if(hit){st.a=tp?(e.clientX>rc.left+rc.width/2):(e.clientY>rc.top+rc.height/2);n.classList.add(DC[st.a?1:0]);st.t=n.dataset.l;break;}}});on(W,'pointerup',()=>end(true));on(W,'pointercancel',()=>end(false));}

function bindEvents(){
  Q('i[data-ic]').forEach(n=>{const k=n.dataset.ic;if(IC[k])n.outerHTML=svg(k,k==='chv'||k==='pls'||k==='stk'?'ico ixs':'ico');});
  on($('tab-strip'),'wheel',e=>{if(Math.abs(e.deltaY)>Math.abs(e.deltaX))$('tab-strip').scrollLeft+=e.deltaY;},{passive:true});
  $('c-tgt').onchange=e=>{U.tgt=e.target.value;rQaStrip();};
  $('c-tgt').onblur=()=>{rComp();};
  Q('.fbtn').forEach(b=>(b.onclick=()=>{U.f=b.dataset.f||'all';Q('.fbtn').forEach(x=>{x.classList.toggle('on',x===b);sa(x,'aria-selected',x===b);});withStreamClipBatch(()=>{rDecs();rCycles();rDriveSlot();rNotices();});}));
  const addPlg=source=>{setFb('p-msg',`Instalando ${source}...`);return runFb('p-msg','b-pa',()=>inv('install_third_party_plugin',{source}),'Plugin instalado.');};
  const sw=l=>inv('switch_tab',{label:l}),sp=(e,s=null)=>inv('set_split_view',{enabled:e,secondaryLabel:s,ratio:S.sr}),plg=(c,s,m)=>runFb('p-msg',null,()=>inv(c,{slug:s}),m);
  const ACT={
    gd:oPop,
    mc:toggleCmd,
    gsw:async d=>{await cPop();return sw(d.l);},
    pw:async d=>{await cPop();return inv('activate_project_workspace',{repoName:d.repo,splitWithToolkit:false});},
    pws:async d=>{await cPop();return inv('activate_project_workspace',{repoName:d.repo,splitWithToolkit:true});},
    rqc:()=>{U.repoQ='';const q=$('gp-repo-q');if(q){q.value='';q.focus();}rGemRepos();},
    'open-path':d=>openLocalPath(d.path,d.opAct||null),
    wmin:()=>inv('window_minimize').catch(NP),
    wmax:()=>inv('window_toggle_maximize').then(r=>{if(typeof r==='boolean'){U.winMax=r;rWinCtrls();}else if(r&&typeof r==='object'&&typeof r.maximized==='boolean'){U.winMax=r.maximized;rWinCtrls();}return r;}).catch(NP),
    wcls:()=>inv('window_close').catch(NP),
    ge:d=>{U.eg=U.eg===d.l?null:d.l;rGemPop();if(U.eg)$('ge-t')?.focus();},
    gec:()=>{U.eg=null;rGemPop();},
    sp:()=>sp(!S.sp),
    swp:()=>inv('swap_split_panes'),
    spr:d=>{const r=clf(+d.r,.28,.72);setSpUi(r);return inv('set_split_ratio',{ratio:S.sr});},
    sr:async d=>{if(U.go)await cPop();return sp(true,d.l);},
    sw:d=>sw(d.l),hb:d=>inv('hibernate_tab',{label:d.l}),cl:d=>inv('close_tab',{label:d.l}),
    og:async()=>{if(U.go)await cPop();return inv('open_gemini_tab',{url:null,title:null,boundRepo:null});},
    oc:async()=>{if(U.mod==='drive-modal')await cMod();return inv('open_colab_tab',{url:null,title:null,boundRepo:null,splitRight:false});},
    ocr:async()=>{if(U.mod==='drive-modal')await cMod();return inv('open_colab_tab',{url:null,title:null,boundRepo:null,splitRight:true});},
    ocu:async d=>{const u=safeColabUrl(d.u);if(!u)return{ok:false,error:'URL do Colab inválida.'};if(U.mod==='drive-modal')await cMod();return inv('open_colab_tab',{url:u,title:null,boundRepo:d.repo||null,splitRight:false});},
    ocur:async d=>{const u=safeColabUrl(d.u);if(!u)return{ok:false,error:'URL do Colab inválida.'};if(U.mod==='drive-modal')await cMod();return inv('open_colab_tab',{url:u,title:null,boundRepo:d.repo||null,splitRight:true});},
    oh:()=>inv('open_antigravity_tab',{mode:'hub'}),or:()=>inv('open_antigravity_tab',{mode:'remote'}),
    dkt:d=>inv('set_dock_tab',{tab:d.t==='toolkit'?'toolkit':'central'}).then(r=>{if(r==='toolkit'||r==='central'){S.dockTab=r;rDockTab();}return r;}),
    ot:()=>{const next=S.dockTab==='toolkit'?'central':'toolkit';return inv('set_dock_tab',{tab:next}).then(r=>{if(r==='toolkit'||r==='central'){S.dockTab=r;rDockTab();}return r;});},
    gpin:d=>{const t=fTab(d.l);if(!t||t.kind!=='gemini')return;const next=!t.pinnedAsTab;return inv('set_gemini_tab_pinned',{label:d.l,pinned:next}).then(r=>{if(r&&r.label){t.pinnedAsTab=Boolean(r.pinnedAsTab);rAll();}return r;});},
    ou:()=>toggleUsagePopup(),
    mp:()=>oMod('plugins-modal'),mh:()=>oMod('host-modal'),md:()=>oMod('drive-modal'),mn3:()=>oMod('nb3-modal'),
    n3tog:()=>{U.nb3AddOpen=!U.nb3AddOpen;rNb3Modal();if(U.nb3AddOpen)$('n3-in')?.focus();},
    n3tab:d=>{U.nb3Tab=['queue','done','batches'].includes(d.t)?d.t:'queue';rNb3Modal(true);},
    n3r:()=>runFb('n3-msg','b-n3-ref',async()=>{const r=await inv('get_nb3_status');if(r&&typeof r==='object'){mergeNb3Status(r);rTop();if(U.mod==='nb3-modal')rNb3Modal();}return r;},'Fila NB3 atualizada.'),
    n3p:()=>{const act=S.nb3?.paused?'resume':'pause';return runFb('n3-msg','b-n3-pr',async()=>{const r=await inv('manage_nb3_queue',{action:act});if(r&&typeof r==='object'){mergeNb3Status(r);rTop();if(U.mod==='nb3-modal')rNb3Modal();}return r;},act==='pause'?'Fila NB3 pausada.':'Fila NB3 retomada.');},
    n3imp:()=>runFb('n3-msg','b-n3-imp',async()=>{const r=await inv('manage_nb3_queue',{action:'import_legacy'});if(r&&typeof r==='object'){mergeNb3Status(r);rTop();if(U.mod==='nb3-modal')rNb3Modal();}return r;},'Importação do legado concluída.'),
    n3sup:()=>{if(!U.nb3SupConfirm){U.nb3SupConfirm=true;clearTimeout(U.nb3SupTimer);U.nb3SupTimer=setTimeout(()=>{U.nb3SupConfirm=false;if(U.mod==='nb3-modal')rNb3Modal();},5000);return rNb3Modal();}U.nb3SupConfirm=false;clearTimeout(U.nb3SupTimer);return runFb('n3-msg','b-n3-sup',async()=>{const r=await inv('manage_nb3_queue',{action:'supersede_legacy',confirm:true});if(r&&typeof r==='object'){mergeNb3Status(r);rTop();if(U.mod==='nb3-modal')rNb3Modal();}return r;},'Worker nativo assumiu controle do .bat.');},
    n3act:d=>{const op=d.op,id=d.id;if(!op||!id)return;const payload={action:op,itemId:id,...(d.dir?{direction:d.dir}:{})};return runFb('n3-msg',null,async()=>{const r=await inv('manage_nb3_queue',payload);if(r&&typeof r==='object'){mergeNb3Status(r);rTop();if(U.mod==='nb3-modal')rNb3Modal();}return r;},op==='retry'?'Item recolocado na fila.':op==='cancel'?'Item cancelado.':op==='remove'?'Item removido.':'');},
    wk:d=>runFb(U.go?'gp-msg':'c-msg',null,async()=>{const r=await inv('wake_tab',{label:d.l,focus:false});if(r&&r.label&&!r.error){const i=S.tabs.findIndex(x=>x.label===r.label);if(i!==-1)S.tabs[i]={...S.tabs[i],...r};S.cycles.forEach(c=>{if(c.linkedTabLabel===r.label){c.linkedTabHibernated=Boolean(r.hibernated);c.linkedTabStatus=r.status;}});rAll();}return r;},'Aba Gemini acordada.'),
    cc:d=>continueCycleAct(d.c),
    qr:d=>subQReply(d.qk,d.l),
    gqa:d=>runGeminiQuickAction(d.l||resolveQaTarget()?.label||'',d.qa,{}),
    dmdiff:()=>{const c=S.cycles.find(x=>x.id===U.dmId);return runGeminiQuickAction(resolveDiffTargetTab(c),'send_diff',{cycleId:U.dmId},'dm-msg');},
    dmvis:()=>{const c=S.cycles.find(x=>x.id===U.dmId);return runGeminiQuickAction(resolveDiffTargetTab(c),'send_artifact',{cycleId:U.dmId,artifactIndex:U.dmVisIdx},'dm-msg');},
    rdel:async d=>{const n=S.notices.find(x=>x.id===d.n);if(!n?.retryDelivery)return;const r=await inv(n.retryDelivery.cmd,n.retryDelivery.args);if(r?.queued){setFb('c-msg','Na fila para envio assim que terminar.','ok');return{...r,ok:false,queued:true,handled:true};}if(r?.ok===false){const msg=r.errorReason||r.message||r.error||r.reason||'Falha ao reenviar.';setFb('c-msg',msg,'err');return{...r,ok:false,handled:true};}n.resolved=true;n.retryDelivery=null;rNotices();setFb('c-msg','Reenviado com sucesso.','ok');return r;},
    dtcfg:()=>{U.drvCfgOpen=!U.drvCfgOpen;rDriveStatus();if(U.mod==='drive-modal')refreshOverlayCutoutsIfChanged();if(U.drvCfgOpen)$('d-cid')?.focus();},
    dtab:d=>{U.dTab=['files','transfer','jobs'].includes(d.t)?d.t:'files';rDriveTabs();},
    drs:()=>runFb('d-msg','b-drs',async()=>{const r=await inv('get_drive_status');if(r&&typeof r==='object'){const becameConn=mergeDriveStatus(r);rTop();rDriveSlot();if(U.mod==='drive-modal'){if(becameConn)onDriveConnectedInModal();else{rDriveModal();if(S.ds?.connected)await refreshDriveFiles(U.drvPath,U.drvQuery);}}}return r;},'Status atualizado.'),
    doa:()=>runFb('d-msg','b-doa',async()=>{if(U.drvCfgDirty||($('d-cid')?.value||'').trim()||($('d-sec')?.value||'').trim()){const sv=await saveDriveConfig(true);if(!sv||sv.ok===false)return sv;}const r=await inv('start_drive_oauth');if(r?.ok!==false)setFb('d-msg','Autenticação aberta no navegador. Conclua o login Google.','ok');return r;}),
    ddis:()=>runFb('d-msg','b-ddis',async()=>{const r=await inv('disconnect_drive');++U.drvReq;U.drvFilesBusy=false;U.drvFilesErr='';U.drvFiles=[];U.drvFilesKey='';if(r?.driveStatus)mergeDriveStatus(r.driveStatus);rTop();rDriveSlot();if(U.mod==='drive-modal')rDriveModal(true);return r;},'Google Drive desconectado.'),
    dnav:d=>{U.drvPathEdited=true;return refreshDriveFiles(d.p||'','');},
    dup:()=>{U.drvPathEdited=true;return refreshDriveFiles(parentDrivePath(U.drvPath),U.drvQuery);},
    ddl:d=>{const repo=$('d-repo')?.value||S.repos[0]?.name||'';if(!repo){setFb('d-msg','Selecione um repositório destino.','err');return{ok:false,handled:true};}const lp=`work/drive/${sanitizeFileName(d.fn||'arquivo')}`;return runFb('d-msg',null,()=>inv('drive_download_file',{repo,localPath:lp,fileId:d.fid||null,drivePath:d.dp||null}),`Baixado em ${lp}.`);},
    dwf:d=>{U.dTab='jobs';rDriveTabs();const repo=$('d-repo')?.value||S.repos[0]?.name||'';if($('d-w-repo')&&repo)$('d-w-repo').value=repo;const useFid=Boolean(d.fid&&U.drvQuery&&!cleanDrivePath(U.drvPath));if($('d-w-dp'))$('d-w-dp').value=useFid?d.fid:(d.dp||d.fid||'');if($('d-w-loc'))$('d-w-loc').value=`work/colab/${sanitizeFileName(d.fn||'saida.zip')}`;if($('d-w-nb'))$('d-w-nb').value=safeColabUrl(d.u||'');setFb('d-msg','Lote preenchido — revise o destino e clique em Vigiar saída.');$('b-dw')?.focus();},
    cjc:d=>runFb(U.mod==='drive-modal'?'d-msg':'c-msg',null,async()=>{const r=await inv('manage_colab_watch_job',{action:'cancel',job:{jobId:d.j}});if(isA(r?.jobs)){S.ds.watchedJobs=r.jobs;rTop();rDriveSlot();if(U.mod==='drive-modal')rDriveJobs();}return r;},'Lote cancelado.'),
    rt:()=>runTunnelRepair(),
    rg:d=>setRamGuard(parseInt(d.m,10)||0),
    df:d=>openDiffModal(d.c,d.vi!=null?parseInt(d.vi,10):0),
    dv:d=>{U.dmVisIdx=parseInt(d.vi,10)||0;rDiffVisual(true);},
    dab:d=>{if(d.k)U.dismissedAlertBanners.add(d.k);rAlertBanner();},
    mu:async()=>{const r=await inv('set_notifications_muted',{muted:!S.muted});if(typeof r==='boolean'){S.muted=r;rDockHd();}},
    mn:()=>{U.men=!U.men;$('b-men').classList.toggle('on',U.men);sa($('b-men'),'aria-pressed',U.men);},
    hm:d=>{U.hm=d.m==='remote'?'remote':'local';syncHost();},
    cy:d=>inv('control_cycle',{cycleId:d.c,action:d.m}),
    sd:d=>subDec(d.k,d.l),pr:d=>addPlg(d.s),
    op:d=>{const a=getDecs().find(x=>x.k===d.k),i=parseInt(d.i,10);if(!a||!Number.isInteger(i))return;const dr=getDr(d.k,a.c);if(d.m==='1')dr.sel.has(i)?dr.sel.delete(i):dr.sel.add(i);else{dr.sel.clear();dr.sel.add(i);}dr.err='';rDecs();},
    po:async d=>{await cMod();await(d.m==='1'?toggleUsagePopup():inv('open_plugin_panel_tab',{slug:d.s}));},
    pu:d=>plg('update_third_party_plugin',d.s,`Plugin ${d.s} atualizado.`),
    pd:d=>{if(U.rm!==d.s){U.rm=d.s;clearTimeout(U.rt);U.rt=setTimeout(()=>{U.rm=null;if(U.mod==='plugins-modal')rPlugins();},4000);return rPlugins();}U.rm=null;clearTimeout(U.rt);return plg('remove_third_party_plugin',d.s,`Plugin ${d.s} removido.`);}
  };
  const BUSY=new Set(['oh','or','og','ot','dkt','gpin','oc','ocr','ocu','ocur','sw','gsw','sp','swp','sr','hb','wk','cl','cy','po','pu','pw','pws','rt','rg','doa','ddis','drs','ddl','cjc','n3r','n3p','n3imp','n3sup','dmdiff','dmvis','open-path']),LMSG={oh:'Iniciando Antigravity...',or:'Abrindo Remoto...',og:'Abrindo Gemini...',ot:'Alternando Toolkit...',oc:'Abrindo Google Colab...',ocr:'Abrindo Colab na direita...',pw:'Abrindo workspace...',pws:'Abrindo workspace + Toolkit...'};
  let pdSwLabel='',pdSwTs=0;
  on($('tab-strip'),'pointerdown',e=>{
    if(e.button!==0||e.target?.closest?.('.ta'))return;
    const btn=e.target?.closest?.('[data-a="sw"]');
    if(!btn||btn.disabled)return;
    const label=btn.dataset?.l;
    if(!label)return;
    const bk=`sw:${label}`;
    if(U.busy.has(bk))return;
    pdSwLabel=label;pdSwTs=now();
    const prevAct=S.act,optimistic=!S.sp&&prevAct!==label;
    if(optimistic){
      S.act=label;
      if(patchTabStripSelection($('tab-strip'))){
        setTabStripMemoKeys(U.tabStripStructKey,computeTabStripSelKey());
      }
      rGemBtn();
    }
    U.busy.add(bk);
    Promise.resolve().then(()=>ACT.sw({l:label})).then(r=>{
      if(r?.ok===false){
        if(optimistic&&S.act===label){S.act=prevAct;rTop();}
        if(!r.handled)repErr(String(r.error||r.reason||'Falha.'));
      }
    }).catch(err=>{
      if(optimistic&&S.act===label){S.act=prevAct;rTop();}
      repErr(errTxt(err));
    }).finally(()=>{
      U.busy.delete(bk);
    });
  });
  on(D,'click',e=>{if(dragEndTs&&now()-dragEndTs<140){e.preventDefault();e.stopPropagation();}},true);
  on(D,'click',e=>{
    const ci=e.target.closest('[data-cmd-i]');
    if(ci){execCmd(parseInt(ci.dataset.cmdI,10));return;}
    const t=e.target.closest('[data-a],[data-x]');if(!t||t.disabled)return;if(t.dataset.x)return cMod();
    const act=t.dataset.a;if(!Object.hasOwn(ACT,act))return;
    if(act==='sw'&&e.detail!==0&&pdSwLabel&&t.dataset.l===pdSwLabel&&now()-pdSwTs<600&&t.closest?.('#tab-strip')){
      pdSwLabel='';pdSwTs=0;
      return;
    }
    const busy=BUSY.has(act),bk=LNC.has(act)?act:`${act}:${t.dataset.l||t.dataset.c||t.dataset.s||t.dataset.repo||t.dataset.m||t.dataset.j||t.dataset.fid||t.dataset.dp||''}`;if(busy&&U.busy.has(bk))return;
    const msg=LMSG[act]||(act==='ou'&&S.um?.installed?'Abrindo Usage...':'');if(busy){U.busy.add(bk);t.disabled=true;if(LNC.has(act))sBusy();}if(msg)setFb('c-msg',msg,'',true);
    Promise.resolve().then(()=>ACT[act](t.dataset)).then(r=>{if(r?.ok===false&&!r.handled)return repErr(String(r.error||r.reason||'Falha.'));if(msg&&$('c-msg')?.textContent===msg)setFb('c-msg','');}).catch(err=>{if(act!=='rt')repErr(errTxt(err));}).finally(()=>{if(busy){U.busy.delete(bk);if(LNC.has(act))sBusy();else if(act==='rt'){syncHost();if(t.isConnected&&t.id!=='b-rt')t.disabled=false;}else if(t.isConnected)t.disabled=false;}});
  });
  $('cmd-q').oninput=()=>{U.ci=0;rCmd(true);};
  $('cmd-q').onkeydown=e=>{
    const n=U.cmdItems.length;
    if(e.key==='ArrowDown'){e.preventDefault();if(n)setCmdActive((U.ci+1)%n,true);}
    else if(e.key==='ArrowUp'){e.preventDefault();if(n)setCmdActive((U.ci-1+n)%n,true);}
    else if(e.key==='Home'&&!e.shiftKey&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!$('cmd-q').value){e.preventDefault();if(n)setCmdActive(0,true);}
    else if(e.key==='End'&&!e.shiftKey&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!$('cmd-q').value){e.preventDefault();if(n)setCmdActive(n-1,true);}
    else if(e.key==='Enter'){e.preventDefault();if(n)execCmd(U.ci);}
  };
  on($('cmd-list'),'mousemove',e=>{const b=e.target.closest('[data-cmd-i]');if(!b)return;const idx=parseInt(b.dataset.cmdI,10);if(idx!==U.ci)setCmdActive(idx,false);});
  on($('gem-list'),'submit',async e=>{const f=e.target.closest('[data-ge-form]');if(!f)return;e.preventDefault();const r=await runFb('gp-msg',null,()=>inv('update_gemini_tab_meta',{label:f.dataset.geForm,title:f.elements.title?.value??'',boundRepo:f.elements.repo?.value??'',url:f.elements.url?.value?.trim()||null}),'Conversa atualizada.');if(r&&r.ok!==false){U.eg=null;rGemPop();}});
  const rqEl=$('gp-repo-q');
  if(rqEl){
    rqEl.oninput=()=>{U.repoQ=rqEl.value;rGemRepos();};
    rqEl.onkeydown=async e=>{if(e.key==='Enter'){const matches=getFilteredRepos(rqEl.value);if(!matches.length||U.busy.has('repo-enter'))return;e.preventDefault();U.busy.add('repo-enter');const repoName=matches[0].name,splitWithToolkit=Boolean(e.shiftKey);try{await cPop();const r=await inv('activate_project_workspace',{repoName,splitWithToolkit});if(r?.ok===false&&!r.handled)repErr(String(r.error||r.reason||'Falha ao abrir workspace.'));}catch(err){repErr(errTxt(err));}finally{U.busy.delete('repo-enter');}}};
  }
  const tbTop=$('tb-top'),isInteractiveTop=el=>Boolean(el?.closest?.('button,input,select,a,[data-a],#win-ctrls'));
  if(tbTop){
    on(tbTop,'mousedown',e=>{if(e.button===0&&e.detail===1&&!isInteractiveTop(e.target)){e.preventDefault();inv('window_start_dragging').catch(NP);}});
    on(tbTop,'dblclick',e=>{if(!isInteractiveTop(e.target))inv('window_toggle_maximize').then(r=>{if(typeof r==='boolean'){U.winMax=r;rWinCtrls();}else if(r&&typeof r==='object'&&typeof r.maximized==='boolean'){U.winMax=r.maximized;rWinCtrls();}}).catch(NP);});
  }
  $('c-form').onsubmit=async e=>{e.preventDefault();const text=$('master-input').value.trim(),label=U.tgt||$('c-tgt').value;if(!label)return setFb('c-msg','Abra uma sessão Gemini.','err');if(!text)return;const req={mode:'composer_prompt',optionIndices:[],optionLabels:[],freeText:'',promptText:text,ensureMention:U.men,force:true};const b=$('b-cs');if(b)b.disabled=true;try{const r=await inv('actuate_gemini_decision',{label,request:req});if(r?.queued){$('master-input').value='';setFb('c-msg','Na fila para envio assim que terminar.','ok');}else if(r?.ok===false){const msg=r.errorReason||r.message||r.error||r.reason||'Falha ao enviar.';setFb('c-msg',msg,'err');addRetryNotice('Falha ao enviar mensagem',msg,label,'actuate_gemini_decision',{label,request:req});}else{$('master-input').value='';setFb('c-msg',`Enviado para ${fTab(label)?.title||label}.`,'ok');}}catch(err){const msg=errTxt(err);setFb('c-msg',msg,'err');addRetryNotice('Falha ao enviar mensagem',msg,label,'actuate_gemini_decision',{label,request:req});}finally{if(b)b.disabled=false;}};
  $('dec-slot').oninput=e=>{const dInp=e.target.closest('[data-a="dt"]');if(dInp){const a=getDecs().find(x=>x.k===dInp.dataset.k);if(!a)return;const dr=getDr(dInp.dataset.k,a.c);dr.txt=dInp.value;const b=dInp.closest('.dcard')?.querySelector('[data-a="sd"]');if(b&&!dr.busy)b.disabled=!dr.sel.size&&!dr.txt.trim();return;}const qInp=e.target.closest('[data-a="qt"]');if(qInp){const qr=getQr(qInp.dataset.qk);qr.txt=qInp.value;qr.err='';const b=qInp.closest('.qcard')?.querySelector('[data-a="qr"]');if(b&&!qr.busy)b.disabled=!qr.txt.trim();}};
  $('dec-slot').onkeydown=e=>{if(e.key==='Enter'){const dc=e.target.closest('[data-a="dt"]')?.closest('.dcard');if(dc){e.preventDefault();return subDec(dc.dataset.k,dc.dataset.l);}const qc=e.target.closest('[data-a="qt"]')?.closest('.qcard');if(qc){e.preventDefault();return subQReply(qc.dataset.qk,qc.dataset.l);}}};
  $('p-form').onsubmit=async e=>{e.preventDefault();const s=$('p-src').value.trim();if(!s)return setFb('p-msg','Informe repo.','err');await addPlg(s);$('p-src').value='';};
  $('h-form').onsubmit=async e=>{e.preventDefault();const norm=(v,fb)=>{const s=String(v||'').trim();return !s?fb:(/^https?:\/\//i.test(s)?s:(/^(localhost|127\.|192\.168\.|10\.)/i.test(s)?`http://${s}`:`https://${s}`));};const r=await runFb('h-msg','b-hs',()=>inv('update_host_config',{mode:U.hm,baseUrl:norm($('h-url').value,BR),token:$('h-tok').value.trim(),antigravityHubUrl:norm($('h-hub').value,HUB),antigravityRemoteUrl:norm($('h-rem').value,REM)}),'Salvo.');if(r&&r.ok!==false){if(r.baseUrl)patch({hostConfig:r});setTimeout(cMod,250);}};
  $('drv-cfg').oninput=()=>{U.drvCfgDirty=true;};
  $('drv-cfg').onsubmit=async e=>{e.preventDefault();await saveDriveConfig(false);};
  $('d-list-form').onsubmit=async e=>{e.preventDefault();U.drvPathEdited=true;await refreshDriveFiles($('d-path').value,$('d-q').value);};
  $('d-up-form').onsubmit=async e=>{e.preventDefault();const repo=$('d-up-repo').value,localPath=$('d-up-loc').value.trim(),drivePath=$('d-up-dp').value.trim()||null;if(!repo||!localPath)return setFb('d-msg','Informe repositório e arquivo local.','err');const r=await runFb('d-msg','b-dup',()=>inv('drive_upload_file',{repo,localPath,drivePath}),'Envio concluído.');if(r&&r.ok!==false)$('d-up-loc').value='';};
  $('d-dl-form').onsubmit=async e=>{e.preventDefault();const repo=$('d-dl-repo').value,src=$('d-dl-src').value.trim(),localPath=$('d-dl-loc').value.trim();if(!repo||!src||!localPath)return setFb('d-msg','Preencha repositório, origem no Drive e destino local.','err');const isId=!src.includes('/')&&!src.includes('.')&&/^[A-Za-z0-9_-]{18,}$/.test(src);const r=await runFb('d-msg','b-ddl',()=>inv('drive_download_file',{repo,localPath,fileId:isId?src:null,drivePath:isId?null:src}),`Baixado em ${localPath}.`);if(r&&r.ok!==false)$('d-dl-loc').value='';};
  $('d-watch-form').onsubmit=async e=>{e.preventDefault();const repo=$('d-w-repo').value,src=$('d-w-dp').value.trim(),localPath=$('d-w-loc').value.trim(),nbRaw=$('d-w-nb').value.trim(),notebookUrl=nbRaw?safeColabUrl(nbRaw):null;if(nbRaw&&!notebookUrl)return setFb('d-msg','URL do notebook deve ser colab.research.google.com ou drive.google.com.','err');if(!repo||!src||!localPath)return setFb('d-msg','Preencha repositório, caminho ou ID no Drive e destino local.','err');const isId=!src.includes('/')&&!src.includes('.')&&/^[A-Za-z0-9_-]{18,}$/.test(src);const r=await runFb('d-msg','b-dw',async()=>{const res=await inv('manage_colab_watch_job',{action:'watch',job:{repo,drivePath:isId?null:src,fileId:isId?src:null,localPath,notebookUrl,onlyNewer:true}});if(isA(res?.jobs)){S.ds.watchedJobs=res.jobs;rTop();rDriveSlot();rDriveJobs();}return res;},'Lote Colab registrado.');if(r&&r.ok!==false){$('d-w-dp').value='';$('d-w-loc').value='';$('d-w-nb').value='';}};
  $('nb3-add-form').onsubmit=async e=>{e.preventDefault();const repo=$('n3-repo').value,inputPath=$('n3-in').value.trim(),destDir=$('n3-out').value.trim(),prompt=$('n3-prompt').value.trim(),aspectRatio=$('n3-ar').value||'auto',rawPri=parseInt($('n3-pri').value,10),priority=Number.isFinite(rawPri)?cl(rawPri,0,10):5,tabLabel=$('n3-wake').value||'',conversationId=$('n3-conv').value.trim();if(!inputPath||!prompt)return setFb('n3-msg','Informe caminho de entrada e prompt.','err');const payload={repo:repo||undefined,inputPath,prompt,aspectRatio,priority,...(destDir?{delivery:{destDir,onBatchComplete:true}}:{}),...(tabLabel||conversationId?{sourceSession:{kind:tabLabel?'gemini_tab':'antigravity',...(tabLabel?{tabLabel}:{}),...(conversationId?{conversationId}:{}),wakeMode:conversationId?'resume_session':'wake_tab'}}:{})};const r=await runFb('n3-msg','b-n3-add',async()=>{const res=await inv('enqueue_nb3_item',payload);if(res?.status)mergeNb3Status(res.status);else if(res&&typeof res==='object'&&res.counts)mergeNb3Status(res);rTop();if(U.mod==='nb3-modal')rNb3Modal();return res;},'Item adicionado à fila NB3.');if(r&&r.ok!==false){$('n3-in').value='';$('n3-prompt').value='';}};
  [$('plugins-modal'),$('host-modal'),$('drive-modal'),$('nb3-modal'),$('cmd-modal'),$('diff-modal'),$('gem-pop-bg'),$('usage-pop-bg')].forEach(m=>{if(m)m.onclick=e=>{if(e.target===m)cMod();};});
  const stream=$('live-stream');
  if(stream){
    on(stream,'scroll',syncStreamScrollClip,{passive:true});
    if(streamResizeObs){try{streamResizeObs.disconnect();}catch{}streamResizeObs=null;}
    if(typeof W.ResizeObserver==='function'){
      try{streamResizeObs=new W.ResizeObserver(()=>syncStreamScrollClip());streamResizeObs.observe(stream);}catch{streamResizeObs=null;}
    }
  }
  on(W,'resize',()=>{
    syncStreamScrollClip();
    if(U.mod||U.go||(U.uo&&!S.um?.installed))syncOverlay().catch(NP);
    if(!U.uo)return;
    const rc=$('usage-capsule')?.getBoundingClientRect?.();if(!rc)return;
    const lr=computeUsagePopupRect(W.innerWidth||1366,W.innerHeight||768,rc,S.um?.config);
    U.umBounds=lr;posUsagePopFrame(lr);
    inv('reposition_usage_popup',{anchorRight:rc.right,anchorBottom:rc.bottom}).catch(NP);
  });
  on(W,'blur',()=>{if(U.go&&typeof D.hasFocus==='function'&&!D.hasFocus())cPop().catch(NP);});
  on(D,'keydown',e=>{
    if(e.repeat)return;
    if(e.key==='Escape'&&(U.mod||U.go||U.uo)){e.preventDefault();return cMod();}
    const mod=(e.ctrlKey||e.metaKey)&&!e.altKey;
    if(!mod)return;
    if(!e.shiftKey&&e.key.toLowerCase()==='k'){e.preventDefault();return toggleCmd();}
    if(e.key==='\\'||e.key==='|'||e.code==='Backslash'||e.code==='IntlBackslash'){
      e.preventDefault();
      handleHotkey(e.shiftKey?'swap_split':'toggle_split');
    }
  });
  mkRes($('dock-resizer'),e=>cl(e.clientX,320,520),(v,f)=>{setDock(v);if(f)inv('set_dock_width',{width:S.dw}).catch(NP);},d=>S.dw+d*16);
  setupDrag($('tab-strip'),'top');setupDrag($('gem-list'),'gem');
}

function clearPendingPatch(){
  if(patchRafId){cancelAnimationFrame(patchRafId);patchRafId=0;}
  if(patchTimerId){clearTimeout(patchTimerId);patchTimerId=0;}
  pendingPatch=null;
}
function mergeQueuedPatch(prev,next){
  if(!prev)return{...next};
  const out={...prev,...next};
  if(prev.hostConfig&&next.hostConfig&&typeof prev.hostConfig==='object'&&typeof next.hostConfig==='object'){
    out.hostConfig={...prev.hostConfig,...next.hostConfig};
  }
  if(prev.bridgeStatus&&next.bridgeStatus&&typeof prev.bridgeStatus==='object'&&typeof next.bridgeStatus==='object'){
    out.bridgeStatus={...prev.bridgeStatus,...next.bridgeStatus};
  }
  return out;
}
function flushPendingPatch(){
  if(!pendingPatch){clearPendingPatch();return false;}
  const p=pendingPatch;
  clearPendingPatch();
  patch(p);
  return true;
}
function queuePatch(p){
  if(!p||typeof p!=='object')return;
  if(W.__AGY_UI_TEST__&&!U.forceAsyncCoalesce){patch(p);return;}
  pendingPatch=mergeQueuedPatch(pendingPatch,p);
  if(!patchTimerId)patchTimerId=setTimeout(flushPendingPatch,D.hidden?0:16);
  if(!patchRafId&&!D.hidden&&typeof requestAnimationFrame==='function'){
    patchRafId=requestAnimationFrame(flushPendingPatch);
  }
}
function patch(p){
  clearPendingPatch();
  if(!p||typeof p!=='object')return;
  for(const k of['tabs','cycles','repos','notices','plugins'])if(isA(p[k]))S[k]=p[k];
  if('activeTabLabel'in p)S.act=p.activeTabLabel;
  if('splitEnabled'in p)S.sp=!!p.splitEnabled;
  if('secondaryTabLabel'in p)S.sec=p.secondaryTabLabel;
  if(p.splitRatio!=null&&Number.isFinite(+p.splitRatio))setSpUi(p.splitRatio);
  if(p.dockWidth!=null&&Number.isFinite(+p.dockWidth))setDock(p.dockWidth);
  if('dockTab'in p&&(p.dockTab==='toolkit'||p.dockTab==='central'))S.dockTab=p.dockTab;
  if(typeof p.muted==='boolean')S.muted=p.muted;
  if(p.ramGuardMinutes!=null&&Number.isFinite(+p.ramGuardMinutes))S.rg=Math.max(0,Math.min(240,Math.round(+p.ramGuardMinutes)));
  if(p.hostConfig)S.hc={...S.hc,...p.hostConfig};
  for(const[a,b]of[['bridgeStatus','bs'],['usageMonitor','um'],['toolkit','tk']])if(p[a]!==undefined)S[b]=p[a];
  let becameConn=false;
  if(p.driveStatus&&typeof p.driveStatus==='object')becameConn=mergeDriveStatus(p.driveStatus);
  else if(p.bridgeStatus&&typeof p.bridgeStatus==='object'&&p.bridgeStatus.driveStatus&&typeof p.bridgeStatus.driveStatus==='object')becameConn=mergeDriveStatus(p.bridgeStatus.driveStatus);
  if(p.nb3Status&&typeof p.nb3Status==='object')mergeNb3Status(p.nb3Status);
  else if(p.bridgeStatus&&typeof p.bridgeStatus==='object'&&p.bridgeStatus.nb3Status&&typeof p.bridgeStatus.nb3Status==='object')mergeNb3Status(p.bridgeStatus.nb3Status);
  if(p.usagePopupOpen===false&&U.uo){
    U.uo=false;U.umBounds=null;
    const bg=$('usage-pop-bg');if(bg)bg.hidden=true;
    syncOverlay();
  }
  rAll();
  checkTabAlertChimes({suppress:!U.hydrated});
  if(becameConn)onDriveConnectedInModal();
}
function applyTabTelemetry(p){
  if(!p||typeof p!=='object'||!p.label)return;
  const t=fTab(p.label);if(!t)return;
  const prevLt=t.liveTelemetry||null;
  if(p.liveTelemetry!==undefined)t.liveTelemetry=p.liveTelemetry;
  if(typeof p.status==='string'&&p.status)t.status=p.status;
  const nextLt=t.liveTelemetry||null;
  rGemBtn();
  const esc=CSS.escape(t.label);
  const stripDot=$('tab-strip')?.querySelector?.(`.tab[data-l="${esc}"] .dot`);
  if(stripDot){
    stripDot.className=`dot ${dTab(t)}`;
    setTabStripMemoKeys(computeTabStripStructKey(tTabs()),computeTabStripSelKey());
  }
  if(U.go&&!dQ('gem-list')&&U.eg!==t.label){
    const row=$('gem-list')?.querySelector?.(`.grow[data-l="${esc}"]`);
    if(row){
      const rDot=row.querySelector('.dot');
      if(rDot)rDot.className=`dot ${dTab(t)}`;
      const metaChanged=(prevLt?.detectedModel||'')!==(nextLt?.detectedModel||'')||Boolean(prevLt?.contextHeavy)!==Boolean(nextLt?.contextHeavy)||(prevLt?.turnCount||'')!==(nextLt?.turnCount||'')||Boolean(prevLt?.streamHung)!==Boolean(nextLt?.streamHung);
      const telErr=isTelErr(t),telLive=isTelLive(t),telEl=row.querySelector('.tel-tag'),hasRetry=Boolean(row.querySelector('[data-qa="retry_turn"]'));
      if(!metaChanged&&(telLive||telErr)&&telEl&&hasRetry===telErr){
        telEl.className=telErr?'ptag err tel-tag':'ptag dir num tel-tag';
        telEl.textContent=fmtTelSub(t);
        const preEl=row.querySelector('.gpre');
        const nextPre=hasTabPerm(t)&&t.pendingPermission?.promptText?t.pendingPermission.promptText:(hasTabAsk(t)&&t.pendingQuestion?.questionText?t.pendingQuestion.questionText:(telLive&&t.liveTelemetry?.thoughtExcerpt?t.liveTelemetry.thoughtExcerpt:''));
        if(preEl&&nextPre){preEl.textContent=nextPre;U.gemListKey=computeGemListKey(gTabs());return;}
        if(!preEl&&!nextPre){U.gemListKey=computeGemListKey(gTabs());return;}
      }
      rGemPop();
    }else{
      rGemPop();
    }
  }
}
async function bindTauri(){
  const l=tEvt();if(!l)return;
  const up=(k,fn)=>({payload:p})=>{flushPendingPatch();S[k]=p;fn();if(!isT()||!S.act)rStage();};
  await Promise.all([
    ['state-sync',({payload:p})=>queuePatch(p)],
    ['tab-telemetry',({payload:p})=>{flushPendingPatch();applyTabTelemetry(p);}],
    ['notice',({payload:n})=>{flushPendingPatch();if(!n||typeof n!=='object')return;const i=S.notices.findIndex(x=>x.id&&x.id===n.id);if(i!==-1)S.notices[i]={...S.notices[i],...n};else S.notices.unshift(n);S.notices.length=Math.min(S.notices.length,120);if(!n.resolved&&(n.alertKind==='permission_request'||n.alertKind==='question'||n.alertKind==='decision')){const tabHasLiveAlert=Boolean(n.tabLabel&&(()=>{const t=fTab(n.tabLabel);return t&&(hasTabPerm(t)||hasTabAsk(t)||Boolean(t.activeDecisionCard));})());const nk=`notice::${n.id||n.tabLabel||n.title}`;if(!tabHasLiveAlert&&!U.alertedNoticeKeys.has(nk)){U.alertedNoticeKeys.add(nk);playAlertChime(n.alertKind==='permission_request'?'permission':n.alertKind);}}rDecs();rNotices();}],
    ['tabs-updated',({payload:p})=>queuePatch(isA(p)?{tabs:p}:p)],
    ['bridge-updated',({payload:p})=>queuePatch(p&&typeof p==='object'&&('bridgeStatus'in p||'cycles'in p||'repos'in p||'nb3Status'in p)?p:{bridgeStatus:p})],
    ['drive-updated',({payload:p})=>{flushPendingPatch();if(p&&typeof p==='object'){const becameConn=mergeDriveStatus(p);rTop();rDriveSlot();if(becameConn)onDriveConnectedInModal();else if(U.mod==='drive-modal')rDriveModal();if(!isT()||!S.act)rStage();}}],
    ['nb3-updated',({payload:p})=>{flushPendingPatch();if(p&&typeof p==='object'){mergeNb3Status(p);rTop();if(U.mod==='nb3-modal')rNb3Modal();if(!isT()||!S.act)rStage();}}],
    ['usage-updated',up('um',rCap)],
    ['toolkit-updated',up('tk',rDockHd)],
    ['plugins-updated',({payload:p})=>queuePatch(isA(p)?{plugins:p}:p)],
    ['window-state',({payload:p})=>{if(p&&typeof p==='object'){U.winMax=Boolean(p.maximized);rWinCtrls();}}],
    ['hotkey',({payload:p})=>handleHotkey(p?.action)]
  ].map(([n,f])=>l(`agy:${n}`,f)));
}
async function init(){
  if(W.__AGY_UI_TEST__){
    W.__AGY_UI_EXPORTS__={S,U,V_CACHE,V_INFLIGHT,UM,safeImgUrl,safeColabUrl,fmtPaneUrl,isHtmlPath,resolveRepoLocalPath,extractDiffFiles,linkifyLocalPaths,getFilteredRepos,openLocalPath,fmtDur,fmtTok,fmtCapTok,fmtBytes,fmtRate,fmtStorage,capRingSvg,computeUsagePopupRect,computeOverlayCutoutRects,clampCutoutRect,toggleUsagePopup,closeUsagePopup,lDriveBackend,lWatchJob,dWatchJob,dXfer,fXfer,isXferRunning,isWatchJobActive,sortTransfers,sortWatchJobs,dCycle,fCycle,lCycle,cPc,cStageMeta,getVisibleCycles,canContinueCycle,cycleContinueLabel,dTab,lTab,fmtTelSub,isTelLive,isTelErr,vKey,isBgHibernatable,isGemPinned,tTabs,gTabs,getDecs,getPermissions,playAlertChime,rAlertBanner,buildCmdItems,renderUnifiedDiff,patch,flushPendingPatch,applyTabTelemetry,patchTabStripSelection,mergeDriveStatus,mergeNb3Status,vCacheGet,vCacheSet,vCacheDel,ensureArtifact,rTop,rAll,rWinCtrls,syncStreamScrollClip,rCap,rDockTab,rDockCentralAlert,rGemBtn,rGemRepos,rGemPop,rDecs,rCycles,rDriveSlot,rDriveModal,rDriveFiles,rDriveTransfers,rDriveJobs,rNb3Pill,rNb3Modal,rNotices,rComp,rQaStrip,rStage,rCmd,setCmdActive,rDiffModal,openDiffModal,continueCycleAct,subDec,subQReply,runGeminiQuickAction,resolveDiffTargetTab,oMod,cMod,oPop,cPop,bindEvents,bindTauri,runFb,runTunnelRepair,hibernateBgGemini,DEMO,hydrateDemo,getCacheBytes:()=>vCacheBytes};
    return;
  }
  bindEvents();setDock(S.dw);setSpUi(S.sr);rWinCtrls();
  if(isT()){try{await bindTauri();patch(await inv('get_initial_state'));U.hydrated=true;inv('window_is_maximized').then(r=>{if(typeof r==='boolean'){U.winMax=r;rWinCtrls();}else if(r&&typeof r==='object'&&typeof r.maximized==='boolean'){U.winMax=r.maximized;rWinCtrls();}}).catch(NP);}catch(e){setFb('c-msg',errTxt(e),'err');}}
  else{hydrateDemo();U.hydrated=true;}
}
init();
})();
