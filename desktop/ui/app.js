(()=>{
'use strict';
const D=document,W=window,BR='http://127.0.0.1:4877',HUB='http://127.0.0.1:4400',REM='https://antigravity.google.com',UM='http://127.0.0.1:49380',TK='http://127.0.0.1:4878/',NP=()=>{};
const PRE=[['usage-monitor','Usage Monitor','yuhuan-dev/antigravity-usage-monitor'],['ponytail','Ponytail','DietrichGebert/ponytail']];
const TIL=[['og','pls','Novo Chat Gemini','Bridge DOM ativo'],['oh','hub','Antigravity Local','Sessões reais'],['or','rem','Antigravity Remoto','Sessão na nuvem'],['ot','tk','AGY Toolkit','Host ao vivo'],['ou','um','Usage Monitor','']];
const IC={
  chv:'M4.5 6.3 8 9.8l3.5-3.5',
  pls:'M8 3.2v9.6M3.2 8h9.6',
  hub:'M2.5 3h11v10h-11ZM5.5 6.5h5M5.5 9.5h3',
  rem:'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM2.8 8h10.4',
  tk:'M2.2 2.8h11.6v10.4H2.2ZM5 10.2 6.8 8.2l1.8 1.5L11 6.2',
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
  tun:'M4.2 10.8a3.8 3.8 0 0 1 0-5.4M11.8 5.4a3.8 3.8 0 0 1 0 5.4M6.2 9a1.8 1.8 0 0 1 0-2.6M9.8 6.4a1.8 1.8 0 0 1 0 2.6M8 8h.01'
};
const CAT={decision:'Decisão',cycle:'Ciclo',queue:'Fila',usage:'Usage',quota:'Cota',plugin:'Plugin',backup:'Backup',gemini:'Gemini'};
const H=(t,c,b='')=>`<${t}${c?` class="${c}"`:''}>${b}</${t}>`,E=(c,b='')=>H('div',c,b),P=(c,b='')=>H('span',c,b),B=(c,ex,b)=>`<button type="button"${c?` class="${c}"`:''}${ex}>${b}</button>`,svg=(k,c='ico')=>`<svg class="${c}" viewBox="0 0 16 16" aria-hidden="true"><path d="${IC[k]||k}"/></svg>`,dot=c=>`<span class="dot ${c}" aria-hidden="true"></span>`,btn=(cls,a,tx,ex='')=>B(`btn ${cls}`,` data-a="${a}"${ex}`,tx),dl=l=>` data-l="${X(l)}"`,ta=(a,l,ti,ic)=>B('ta',` data-a="${a}"${dl(l)} aria-label="${ti}" title="${ti}"`,svg(ic,'ico ixs')),pnl=(ti,mt,bd)=>E('panel col',E('phd btw',H('h3','pt',ti)+P('pm num',mt))+bd);
const tInv=()=>W.__TAURI__?.core?.invoke||W.__TAURI_INTERNALS__?.invoke||null,tEvt=()=>W.__TAURI__?.event?.listen||null,isT=()=>typeof tInv()==='function',now=()=>performance.now();
const S={tabs:[],act:null,sp:false,sec:null,sr:.54,dw:388,muted:false,rg:20,hc:{mode:'local',baseUrl:BR,token:'',antigravityHubUrl:HUB,antigravityRemoteUrl:REM},bs:{connected:true,connectorWarm:true,url:BR,mode:'local',publicUrl:null,tunnelHealthy:null},cycles:[],repos:[],notices:[],plugins:[],um:null,tk:null};
const U={f:'all',men:true,tgt:'',mod:null,go:false,eg:null,lf:null,dr:new Map(),rm:null,rt:0,fb:new Map(),hm:'local',busy:new Set(),ci:0,cmdItems:[],ovSeq:0,dmId:null,dmVisIdx:0,dmReq:0,dmData:null,dmBusy:false,dmErr:'',dmDiffKey:'',dmVisKey:'',cycKey:'',cmdListKey:''};
const V_CACHE=new Map(),V_INFLIGHT=new Map(),V_MAX=48,V_MAX_BYTES=24*1024*1024,V_ERR_TTL=60000;
let vCacheBytes=0,dragEndTs=0,ovSync=Promise.resolve(),ovSent=false;

const isA=Array.isArray,dQ=id=>!!$(id)?.querySelector('.dragging'),$=id=>D.getElementById(id),Q=(s,r=D)=>r.querySelectorAll(s),sa=(e,k,v)=>e?.setAttribute(k,String(v)),on=(e,ev,f,o)=>e.addEventListener(ev,f,o),X=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),cv=(k,v)=>D.documentElement.style.setProperty(k,v);
const cl=(n,a,b)=>Number.isFinite(+n)?Math.min(b,Math.max(a,Math.round(+n))):a,clf=(n,a,b)=>Number.isFinite(+n)?Math.min(b,Math.max(a,+n)):a,f1=v=>Number.isFinite(+v)?(+v).toFixed(1):'0.0',fp=v=>Number.isFinite(+v)?`${Math.round(+v)}%`:'0%',ft=ts=>{const d=ts?new Date(ts):new Date();return isNaN(d)?'--:--':d.toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'});};
const normQ=s=>String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
const fmtDur=ms=>{const n=+ms;if(!Number.isFinite(n)||n<=0)return'';if(n<1000)return`${Math.round(n)}ms`;const s=Math.round(n/1000);if(s<60)return`${s}s`;const m=Math.floor(s/60),r=s%60;return r?`${m}m ${r}s`:`${m}m`;};
const fmtTok=t=>{const n=+t;if(!Number.isFinite(n)||n<=0)return'';if(n>=1e6)return`${(n/1e6).toFixed(1)}M tok`;if(n>=1000)return`${Math.round(n/1000)}k tok`;return`${Math.round(n)} tok`;};
const fmtRg=m=>m>0?`${m} min`:'Desligado';
const safeImgUrl=u=>{
  if(typeof u!=='string')return'';
  if(/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\r\n]+$/i.test(u))return u;
  if(/^data:image\/svg\+xml;charset=utf-8,[^"'<>]+$/i.test(u))return u;
  return'';
};
const fTab=l=>S.tabs.find(x=>x.label===l),gTabs=()=>S.tabs.filter(t=>t.kind==='gemini'),tTabs=()=>S.tabs.filter(t=>t.kind!=='gemini'),errTxt=e=>String(e?.message||e||'Erro.');
const isBgHibernatable=t=>Boolean(t&&t.kind==='gemini'&&!t.hibernated&&t.label!==S.act&&!(S.sp&&t.label===S.sec)&&t.status!=='streaming'&&t.status!=='waiting_decision'&&!t.activeDecisionCard&&!t.userTypingActive);
const dTab=t=>t.hibernated?'d-slp':({waiting_decision:'d-acc',streaming:'d-info',running:'d-info',complete:'d-ok',error:'d-err',disconnected:'d-err'}[t.status]||'d-ok');
const lTab=t=>t.hibernated?'Hibernada':({waiting_decision:'Aguardando decisão',streaming:'Respondendo',complete:'Concluída',error:'Erro',disconnected:'Desconectada'}[t.status]||'Ativa');
const dCycle=s=>({waiting_decision:'d-acc',awaiting_review:'d-acc',running:'d-info',executing:'d-info',paused:'d-warn',failed:'d-err',rejected:'d-err',error:'d-err',stopped:'d-slp',cancelled:'d-slp'}[s]||'d-ok');
const fCycle=s=>({running:' run',executing:' run',paused:' pau',failed:' err',rejected:' err',error:' err',stopped:' stp',cancelled:' stp'}[s]||'');
const lCycle=s=>({waiting_decision:'Aguardando decisão',awaiting_review:'Aguardando revisão',running:'Em execução',executing:'Executando',paused:'Pausado',approved:'Aprovado',completed:'Concluído',failed:'Falhou',rejected:'Rejeitado',error:'Erro',stopped:'Parado',cancelled:'Cancelado',idle:'Ocioso'}[s]||s);
const dNot=n=>n.category==='decision'||n.severity==='decision'?'d-acc':({error:'d-err',critical:'d-err',warn:'d-warn',warning:'d-warn',ok:'d-ok',success:'d-ok'}[n.severity]||'d-info');
const isConn=()=>{const b=S.bs;return Boolean(b&&(typeof b==='string'?/^(warm|connected|online)$/i.test(b):(b.connected??b.online??b.ok)));};
const isWarm=()=>isConn()&&Boolean(typeof S.bs==='string'?/^warm$/i.test(S.bs):(S.bs.connectorWarm??S.bs.warm));
const isTunBad=()=>Boolean(S.bs&&typeof S.bs==='object'&&S.bs.tunnelHealthy===false);
const LIVE=['executing','awaiting_review','running','paused','waiting_decision'],cTi=c=>c.title||c.phase||c.id,cSt=c=>c.latestStep||c.step||(c.status==='executing'?`Rodada ${c.iteration||1}/${c.maxIterations||3}`:c.status),cPc=c=>c.progressPct!=null&&Number.isFinite(+c.progressPct)?cl(c.progressPct,0,100):(c.status==='approved'?100:Math.min(95,Math.round(((c.iteration||1)/Math.max(1,c.maxIterations||3))*100)));
const cKey=(l,c)=>`${l||'g'}::${c?.questionText||''}::${(c?.options||[]).map(o=>o.label).join('|')}`,tgs=p=>p.routedTargets?.length?p.routedTargets:[p.hasAgentHooks&&'Hooks',p.hasMcpServers&&'MCP',+p.skillCount>0&&'Skills',p.hasTopCapsule&&'Cápsula',p.hasWebPanel&&'Painel Web'].filter(Boolean);
const vKey=(c,art)=>{const idx=typeof art==='object'&&art!==null?(Number.isInteger(art.index)?art.index:0):(Number.isInteger(art)?art:0);const fn=typeof art==='object'&&art!==null?(art.fileName||''):'';return`${c.id}:${c.iteration||0}:${idx}:${fn}`;};
const inv=(c,a={})=>tInv()?tInv()(c,a):Promise.resolve(DEMO[c]?DEMO[c](a):{ok:true}),cBtns=c=>btn('bs sm','cy',c.status==='paused'?'Retomar':'Pausar',` data-c="${X(c.id)}" data-m="${c.status==='paused'?'resume':'pause'}"`)+btn('bg sm','cy','Parar',` data-c="${X(c.id)}" data-m="stop"`);
const LNC=new Set(['oh','or','og','ot','ou']),sBusy=()=>Q('[data-a]').forEach(e=>{if(LNC.has(e.dataset.a))e.disabled=U.busy.has(e.dataset.a);});
const setFb=(id,tx,k='',p=false)=>{const n=$(id);if(!n)return;clearTimeout(U.fb.get(id));n.hidden=!tx;n.textContent=tx||'';if(tx){n.className=`fb${id==='gp-msg'?' gp-fb':''}${k?` ${k}`:''}`;if(!p)U.fb.set(id,setTimeout(()=>{n.hidden=true;},4500));}};
const setDock=w=>{S.dw=cl(w,320,520);cv('--dock-width',`${S.dw}px`);sa($('dock-resizer'),'aria-valuenow',S.dw);};
const setSpUi=r=>{S.sr=clf(r,.28,.72);cv('--split-ratio',S.sr.toFixed(4));sa($('split-resizer'),'aria-valuenow',Math.round(S.sr*100));Q('#sp-pres [data-a="spr"]').forEach(b=>sa(b,'aria-pressed',Math.abs(S.sr-(+b.dataset.r||0))<.02));};
const getDr=(k,c)=>{if(!U.dr.has(k)){const sel=new Set();(c?.options||[]).forEach((o,i)=>{if(o.checked)sel.add(Number.isInteger(o.index)?o.index:i);});U.dr.set(k,{sel,txt:'',busy:false,err:''});}return U.dr.get(k);};
const getDecs=()=>{const o=[],s=new Set(),add=(l,t,r,c)=>{if(!c)return;const k=cKey(l,c);if(!s.has(k)){s.add(k);o.push({k,l,t:t||l||'Gemini',r:r||'',c});}};S.tabs.forEach(t=>add(t.label,t.title,t.boundRepo,t.activeDecisionCard));S.notices.forEach(n=>{if(n.decisionCard&&!n.resolved){const t=fTab(n.tabLabel);add(n.tabLabel||'',t?.title,n.repoName||t?.boundRepo,n.decisionCard);}});return o;};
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

const DEMO={
  open_gemini_tab:a=>oDT(`gemini-${gTabs().length+1}-${Date.now().toString(36).slice(-3)}`,'gemini',a.title||`Gemini ${gTabs().length+1}`,a.url||'https://gemini.google.com/app',{customTitle:!!a.title,boundRepo:a.boundRepo||'Agy-gemini-orchestrator'}),
  open_antigravity_tab:a=>a.mode==='remote'?oDT('agy-remote','agy-remote','Antigravity Remoto',REM):oDT('agy-hub','agy-hub','Antigravity Hub',HUB),
  open_toolkit_tab:()=>oDT('toolkit-monitor','agy-toolkit','AGY Toolkit',TK),open_usage_panel_tab:()=>oDT('usage-panel','usage-panel','Usage Monitor',UM),
  switch_tab:a=>{const t=fTab(a.label);if(t){t.hibernated=false;if(t.status==='hibernated')t.status='idle';if(S.sp&&S.sec===t.label&&S.act!==t.label)S.sec=S.act;S.act=t.label;}return rOk();},
  set_split_view:a=>{if(a.ratio!=null)setSpUi(a.ratio);if(!a.enabled){S.sp=false;return rOk();}let s=a.secondaryLabel&&fTab(a.secondaryLabel)?a.secondaryLabel:(S.sec&&S.sec!==S.act&&fTab(S.sec)?S.sec:null);if(!s&&S.act!=='toolkit-monitor'){if(!fTab('toolkit-monitor'))S.tabs.push(mkT('toolkit-monitor','agy-toolkit','AGY Toolkit',TK));s='toolkit-monitor';}s=s||S.tabs.find(x=>x.label!==S.act)?.label||null;if(s===S.act)S.act=S.tabs.find(x=>x.label!==s)?.label||S.act;if(s&&fTab(s))fTab(s).hibernated=false;S.sec=s;S.sp=!!(s&&s!==S.act);return rOk();},
  set_split_ratio:a=>(setSpUi(a.ratio),S.sr),swap_split_panes:()=>{if(S.sp&&S.act&&S.sec)[S.act,S.sec]=[S.sec,S.act];return rOk();},
  update_gemini_tab_meta:a=>{const t=fTab(a.label);if(!t)return{ok:false,error:'Não encontrada.'};if(a.boundRepo!=null)t.boundRepo=String(a.boundRepo).trim()||null;if(a.title!=null){const s=String(a.title).trim();t.customTitle=!!s;t.title=s||t.detectedTitle||(t.boundRepo?`Gemini · ${t.boundRepo}`:t.label);}if(a.url?.trim())t.url=a.url.trim();return rAll(),t;},
  reorder_tabs:a=>{const r=[...S.tabs],n=[];(a.orderedLabels||[]).forEach(l=>{const i=r.findIndex(x=>x.label===l);if(i!==-1)n.push(r.splice(i,1)[0]);});S.tabs=n.concat(r);return rAll(),S.tabs;},
  hibernate_tab:a=>{const t=fTab(a.label);if(t){t.hibernated=true;t.status='hibernated';if(S.sec===t.label){S.sec=null;S.sp=false;}}return rOk();},
  close_tab:a=>{const i=S.tabs.findIndex(x=>x.label===a.label);if(i!==-1){S.tabs.splice(i,1);if(S.sec===a.label){S.sec=null;S.sp=false;}if(S.act===a.label)S.act=S.tabs.find(x=>x.label!==S.sec)?.label||S.tabs[0]?.label||null;}return rOk();},
  set_dock_width:a=>(setDock(a.width),{ok:true}),set_notifications_muted:a=>((S.muted=!!a.muted),rDockHd(),{ok:true}),
  actuate_gemini_decision:({label,request:rq})=>{const t=fTab(label);if(t){if(rq?.mode!=='composer_prompt')t.activeDecisionCard=null;t.status='streaming';}S.notices.forEach(n=>{if(n.tabLabel===label&&n.decisionCard)n.resolved=true;});return rOk();},
  update_host_config:a=>(S.hc={...S.hc,...a},rAll(),S.hc),control_cycle:a=>{const c=S.cycles.find(x=>x.id===a.cycleId);if(c)c.status=a.action==='pause'?'paused':a.action==='resume'?'running':'stopped';return rOk();},
  list_plugins:()=>S.plugins,refresh_usage_monitor:()=>S.um,
  repair_public_tunnel:()=>{if(S.hc.mode==='remote')return Promise.reject(new Error('Reparo de Tailscale Funnel só está disponível no Modo Local.'));S.bs={...S.bs,publicUrl:S.bs.publicUrl||'https://carbon-workstation.ts.net',tunnelHealthy:true};addN({category:'system',severity:'ok',title:'Túnel MCP público restaurado',detail:'Tailscale Funnel reativado para localhost:4877.'});rAll();return'Tailscale Funnel ativo em https://carbon-workstation.ts.net';},
  set_ram_guard_minutes:a=>{const m=+a.minutes;S.rg=m===0?0:cl(m,5,240);rAll();return S.rg;},
  get_cycle_diff_details:a=>DEMO_DIFFS[a.cycleId]||{ok:true,cycleId:a.cycleId,title:a.cycleId,repoName:'',status:'idle',iteration:1,gitStatus:'',diffStat:'',diffStatShort:'',diffPreview:''},
  fetch_cycle_visual_artifact:a=>DEMO_ARTS[`${a.cycleId}:${a.index}`]||'',
  activate_project_workspace:a=>{const rn=String(a.repoName||'').trim();let t=gTabs().find(x=>(x.boundRepo||'').toLowerCase()===rn.toLowerCase()),cr=false;if(!t){cr=true;const l=`gemini-${gTabs().length+1}-${Date.now().toString(36).slice(-3)}`;t=mkT(l,'gemini',`Gemini · ${rn}`,'https://gemini.google.com/app',{boundRepo:rn});S.tabs.push(t);}t.hibernated=false;if(t.status==='hibernated')t.status='idle';S.act=t.label;if(a.splitWithToolkit){if(!fTab('toolkit-monitor'))S.tabs.push(mkT('toolkit-monitor','agy-toolkit','AGY Toolkit',TK));S.sec='toolkit-monitor';S.sp=true;}else if(S.sp&&S.sec===t.label){S.sec=S.tabs.find(x=>x.label!==t.label)?.label||null;S.sp=!!S.sec;}rAll();return{ok:true,tabLabel:t.label,repoName:rn,created:cr,splitEnabled:S.sp};}
};

function hydrateDemo(){
  const m=new URLSearchParams(location.search).get('demo')||'',ts=Date.now(),hib=m==='hibernated',GU='https://gemini.google.com/app/';
  S.rg=20;
  S.bs={connected:true,connectorWarm:true,url:BR,mode:'local',publicUrl:'https://carbon-workstation.ts.net',tunnelHealthy:m==='host'?false:true};
  S.repos=[
    {name:'Agy-gemini-orchestrator',path:'C:\\src\\Agy-gemini-orchestrator',branch:'main',dirty:true},
    {name:'Prisma',path:'C:\\src\\Prisma',branch:'hdr-144',dirty:true},
    {name:'agy-toolkit',path:'C:\\src\\agy-toolkit',branch:'main',dirty:false},
    {name:'psxrecomp',path:'C:\\src\\psxrecomp',branch:'spu2-fix',dirty:false}
  ];
  S.tabs=m==='empty'?[]:[
    ['gemini-carbon','gemini','AGY 10x — Desktop UI',GU+'c8f2a91b',{customTitle:true,boundRepo:'Agy-gemini-orchestrator',status:hib?'hibernated':'waiting_decision',hibernated:hib,activeDecisionCard:hib?null:{questionText:'Estratégia ao redimensionar sobre WebViews?',options:['Debounce 50ms','Por evento','Ao soltar'].map((label,index)=>({index,label,kind:'radio',checked:index===0})),hasFreeTextInput:true,freeTextPlaceholder:'Nota opcional...',submitLabel:'Enviar resposta'}}],
    ['gemini-prisma','gemini','Pipeline Shader HDR 144Hz',GU+'p5d9e402',{boundRepo:'Prisma',status:'streaming'}],
    ['gemini-recomp','gemini','Diagnóstico SPU2 e Walkmesh',GU+'r9a4c112',{boundRepo:'psxrecomp',hibernated:true,status:'hibernated'}],
    ['agy-hub','agy-hub','Antigravity Hub','http://127.0.0.1:64612'],
    ['toolkit-monitor','agy-toolkit','AGY Toolkit',TK]
  ].map(a=>mkT(...a));
  S.act=m==='split'?'agy-hub':(S.tabs[0]?.label||null);
  if(m==='split'){S.sp=true;S.sec='toolkit-monitor';S.sr=.50;}
  S.um=m==='no-usage'?{installed:false}:{installed:true,tokensPerSec:44.9,ttftSec:3.1,quota5hPct:20,quotaWeeklyPct:38,panelUrl:UM};
  S.tk={lsConnected:true,queueRunning:1,queuePending:1,cpuPct:31,gpuPct:14,ramPct:52,activeJobs:[{name:'cargo check desktop',kind:'Build',state:'running'},{name:'node --test bridge',kind:'Teste',state:'pending'}]};
  S.cycles=[
    {id:'c1',title:'AGY 10x Phase 4 — Unified Desktop UI',repoName:'Agy-gemini-orchestrator',repoPath:'C:\\src\\Agy-gemini-orchestrator',status:'waiting_decision',iteration:2,maxIterations:3,executorModel:'neon-high',updatedAt:new Date(ts-25000).toISOString(),latestStep:'Validação visual 1366x768',progressPct:82,diffStatShort:'3 files +248 -31',durationMs:134000,combinedTotalTokens:124600,visualArtifacts:[{index:0,fileName:'split.png',label:'Split 50:50'},{index:1,fileName:'cmd.png',label:'Paleta Ctrl+K'}]},
    {id:'c2',title:'Pipeline Shader HDR 144Hz',repoName:'Prisma',repoPath:'C:\\src\\Prisma',status:'running',iteration:1,maxIterations:3,executorModel:'neon-xhigh',updatedAt:new Date(ts-60000).toISOString(),latestStep:'Frametime P99',progressPct:46,diffStatShort:'2 files +94 -18',durationMs:48000,combinedTotalTokens:68400,visualArtifacts:[{index:0,fileName:'hdr.png',label:'Frametime HDR'}]}
  ];
  S.plugins=[
    {slug:'agy-toolkit',displayName:'AGY Toolkit',version:'2.4.0',description:'Fila e QA visual.',isCore:true,hasWebPanel:true,routedTargets:['Hooks','MCP','Painel Web']},
    {slug:'usage-monitor',displayName:'Usage Monitor',version:'1.3.2',description:'Tokens/s e cotas.',isUsageMonitor:true,hasWebPanel:true,routedTargets:['MCP','Cápsula']}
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
  if(m==='gem-pop'){U.eg='gemini-prisma';oPop();}
}

function rGemBtn(){
  const gs=gTabs(),act=gs.find(t=>t.label===S.act)||gs.find(t=>S.sp&&t.label===S.sec)||gs[0]||null;
  $('gem-grp').classList.toggle('on',gs.some(t=>t.label===S.act));sa($('gem-dd-btn'),'aria-expanded',U.go);
  $('gem-dot').className=`dot ${gs.some(t=>t.status==='waiting_decision'||t.activeDecisionCard)?'d-acc':(act?dTab(act):'d-slp')}`;
  $('gem-lbl').textContent=act?act.title:'Gemini';$('gem-cnt').textContent=String(gs.length);$('gem-cnt').hidden=!gs.length;
}
function rGemPop(){
  const gs=gTabs(),list=$('gem-list'),rl=$('repo-dl'),proj=$('gem-proj'),repos=S.repos||[];
  $('gp-cnt').textContent=`${gs.length} ativa(s)`;
  if(rl)rl.innerHTML=repos.map(r=>`<option value="${X(r.name||r)}"></option>`).join('');
  if(proj){
    proj.hidden=!repos.length;
    if(repos.length){
      const chips=repos.map(r=>{
        const nm=typeof r==='string'?r:r.name,dirty=typeof r==='object'&&r.dirty;
        return `<span class="pchip">${B('pchip-m',` data-a="pw" data-repo="${X(nm)}" title="Abrir workspace ${X(nm)}"`,(dirty?dot('d-acc'):dot('d-ok'))+P('',X(nm)))}${B('pchip-s',` data-a="pws" data-repo="${X(nm)}" aria-label="Abrir ${X(nm)} + Toolkit dividido" title="Abrir ${X(nm)} + AGY Toolkit dividido"`,svg('sp','ico ixs'))}</span>`;
      }).join('');
      proj.innerHTML=E('btw',P('sub','Workspaces em 1 clique')+P('sub','+ dividir com Toolkit'))+E('row wrap pchips',chips);
    }else proj.innerHTML='';
  }
  if(!gs.length){list.innerHTML=E('empty','Nenhuma conversa Gemini.');return;}
  list.innerHTML=gs.map(t=>{
    const l=t.label,ctr=l===S.act,dir=S.sp&&l===S.sec,bg=ctr?P('ptag ctr','Centro'):dir?P('ptag dir','Direita'):t.hibernated?P('ptag','Hibernada'):'';
    const ed=U.eg===l?`<form class="gedit col" data-ge-form="${X(l)}" novalidate><input id="ge-t" class="inp inp-sm" name="title" value="${X(t.customTitle?t.title:'')}" placeholder="${X(t.title||'Auto-nomeação')}" aria-label="Título"/><input class="inp inp-sm" name="repo" list="repo-dl" value="${X(t.boundRepo||'')}" placeholder="Repositório" aria-label="Repositório"/><input class="inp inp-sm mono" name="url" type="url" value="${X(t.url||'')}" placeholder="URL Gemini" aria-label="URL"/>${E('btw',P('sub',t.customTitle?'Título fixado':'Auto-nomeação')+E('row',btn('bg sm','gec','Cancelar')+'<button type="submit" class="btn bp sm">Salvar</button>'))}</form>`:'';
    return `<div class="grow col${ctr?' on':''}" data-drag-item="gem"${dl(l)}>${E('btw',`<div class="row" style="flex:1 1 auto"><span class="grip" data-drag-handle="gem"${dl(l)} title="Arrastar">${svg('gr','ico ixs')}</span>${B('gmain row',` data-a="gsw"${dl(l)} title="${X(t.title)}"`,dot(dTab(t))+P('gttl',X(t.title||l))+(t.boundRepo?P('ntag',X(t.boundRepo)):'')+bg)}</div>`+E('row',ta('sr',l,'Abrir na direita','sr')+ta('ge',l,'Editar','ed')+(t.hibernated?'':ta('hb',l,'Hibernar','mn'))+ta('cl',l,'Fechar','x')))}${ed}</div>`;
  }).join('');
}
function rTop(){
  rGemBtn();
  if(!dQ('tab-strip'))$('tab-strip').innerHTML=tTabs().map(t=>{
    const l=t.label,onT=l===S.act,sec=S.sp&&l===S.sec,pt=S.sp?(onT?P('ptag ctr','C'):sec?P('ptag dir','D'):''):'';
    return `<div class="tab${onT?' on':''}${sec?' sec':''}${t.hibernated?' hib':''}" role="presentation" data-drag-item="top"${dl(l)}>${B('tab-sel',` role="tab" aria-selected="${onT}" data-a="sw"${dl(l)} title="${X(t.title)}"`,dot(dTab(t))+P('tab-t',X(t.title||l))+pt)}${P('row',ta('sr',l,'Abrir na direita','sr')+ta('cl',l,'Fechar','x'))}</div>`;
  }).join('');
  sa($('b-split'),'aria-pressed',S.sp);
  $('b-swap').hidden=!S.sp;
  $('sp-pres').hidden=!S.sp;
  Q('#sp-pres [data-a="spr"]').forEach(b=>sa(b,'aria-pressed',Math.abs(S.sr-(+b.dataset.r||0))<.02));
  $('h-lbl').textContent=S.hc?.mode==='remote'?'Remoto':'Local 24/7';
  $('h-dot').className=`dot ${isConn()&&!isTunBad()?'d-ok':'d-warn'}`;
  rCap();sBusy();
}
function rCap(){
  const cap=$('usage-capsule'),um=S.um;cap.classList.remove('warn','crit');
  if(um?.installed){const q5=+um.quota5hPct||0,qw=+um.quotaWeeklyPct||0,pk=Math.max(q5,qw);if(pk>=95)cap.classList.add('crit');else if(pk>=85)cap.classList.add('warn');cap.title=`Usage Monitor (TTFT ${f1(um.ttftSec)}s)`;cap.innerHTML=[P('cc num',`${X(f1(um.tokensPerSec))} t/s`),P('cc num',`${P('ck','5h')} ${X(fp(q5))}`),P('cc num',`${P('ck','Sem')} ${X(fp(qw))}`)].join('<span class="cd"></span>');}
  else{cap.title='Instalar Usage Monitor';cap.innerHTML=`${P('cc','Usage Monitor')}<span class="cd"></span>${P('ci','Instalar')}`;}
}
function rDockHd(){
  const w=isWarm(),r=+S.tk?.queueRunning||0,p=+S.tk?.queuePending||0;
  $('mcp-p').className=`pill${w?'':' cold'}`;$('mcp-p').innerHTML=dot(w?'d-ok':'d-warn')+P('',w?'MCP quente':'MCP frio');
  $('q-c').textContent=String(r);$('q-p').className=`pill num${r>0?' q':''}`;$('q-p').title=`fila-build: ${r} rodando, ${p} fila`;
  sa($('b-mute'),'aria-pressed',S.muted);$('b-on').hidden=S.muted;$('b-off').hidden=!S.muted;
  $('tun-bar').hidden=!isTunBad();
}
function rDecs(){
  const items=getDecs(),b=$('d-cnt'),slot=$('dec-slot');b.textContent=String(items.length);b.hidden=!items.length;
  if(!(U.f==='all'||U.f==='decisions')||!items.length){slot.innerHTML='';return;}
  const ae=D.activeElement,fk=ae?.dataset?.a==='dt'?ae.dataset.k:null,s0=fk?ae.selectionStart:null,s1=fk?ae.selectionEnd:null;
  slot.innerHTML=items.map(d=>{
    const dr=getDr(d.k,d.c),c=d.c,dk=` data-k="${X(d.k)}"`,opts=(c.options||[]).map((o,i)=>{const idx=Number.isInteger(o.index)?o.index:i,onO=dr.sel.has(idx),mul=Boolean(c.multiSelect||o.kind==='checkbox');return B(`dopt${onO?' on':''}`,` role="${mul?'checkbox':'radio'}" aria-checked="${onO}" data-a="op"${dk} data-i="${idx}" data-m="${mul?1:0}"`,P(`omk${mul?' ck':o.kind==='button'?' bt':''}`)+P('',X(o.label)));}).join('');
    const ok=!dr.busy&&(dr.sel.size>0||dr.txt.trim().length>0);
    return `<article class="dcard col"${dk}${dl(d.l)}>${E('btw',P('dtag',dot('d-acc')+P('','Decisão pendente'))+P('dorg',`${X(d.t)}${d.r?` (${X(d.r)})`:''}`))}${H('p','dq',X(c.questionText||'Selecione uma opção.'))}${opts?`<div class="dopts col" role="${c.multiSelect?'group':'radiogroup'}">${opts}</div>`:''}${c.hasFreeTextInput?`<input class="inp" type="text" aria-label="Observação" placeholder="${X(c.freeTextPlaceholder||'Nota opcional...')}" value="${X(dr.txt)}" data-a="dt"${dk}/>`:''}${dr.err?H('p','fb err',X(dr.err)):''}${E('btw',btn('bp sm','sd',X(dr.busy?'Enviando...':c.submitLabel||'Enviar resposta'),`${dk}${dl(d.l)}${ok?'':' disabled'}`)+(d.l?btn('bg sm','sw','Ver aba',dl(d.l)):''))}</article>`;
  }).join('');
  if(fk){const r=slot.querySelector(`[data-a="dt"][data-k="${CSS.escape(fk)}"]`);if(r){r.focus();if(s0!=null)r.setSelectionRange(s0,s1);}}
}
function renderCycleRow(c,wb){
  const live=LIVE.includes(c.status),pct=cPc(c),d=dCycle(c.status);
  const iter=c.iteration&&c.maxIterations?`R${c.iteration}/${c.maxIterations} · ${fp(pct)}`:fp(pct);
  const parts=[c.diffStatShort,fmtDur(c.durationMs),fmtTok(c.combinedTotalTokens)].filter(Boolean);
  const meta=parts.length?E('cmeta row wrap num',parts.map(p=>P('',X(p))).join('<span class="msep" aria-hidden="true">·</span>')):'';
  const arts=isA(c.visualArtifacts)?c.visualArtifacts.slice(0,4):[];
  const vstrip=arts.length?E('vstrip row',arts.map(a=>{
    const idx=Number.isInteger(a.index)?a.index:0,k=vKey(c,a),entry=vCacheGet(k);
    if(!entry)ensureArtifact(c,a);
    const inner=entry?.url?`<img src="${X(entry.url)}" alt="${X(a.label||a.fileName||'Captura')}"/>`:P('vth-ph num',entry?.err?'!':`#${idx+1}`);
    return B('vth',` data-a="df" data-c="${X(c.id)}" data-vi="${idx}" data-vk="${X(k)}" aria-label="Ver captura ${X(a.label||a.fileName||`#${idx+1}`)}" title="${X(a.label||a.fileName||'Abrir captura')}"`,inner);
  }).join('')):'';
  const acts=wb?E('btw wrap',P('pm',X(cSt(c)))+E('row',btn('bs xs','df',svg('df','ico ixs')+'Ver Diff',` data-c="${X(c.id)}"`)+(live?cBtns(c):''))):'';
  return E('crow col',E('btw',P('cnm row',dot(d)+P('',X(c.repoName||c.id)))+P('pm num',X(iter)))+E('ndet',X(cTi(c)))+`<div class="cbar"><div class="cfill${fCycle(c.status)}" style="width:${pct}%"></div></div>`+meta+vstrip+acts);
}
function rCycles(){
  const slot=$('cyc-slot');if(!slot)return;
  const show=(U.f==='all'||U.f==='cycles')&&S.cycles.length>0;
  const list=show?S.cycles.slice(0,6):[];
  const ck=show?`${U.f}|${list.map(c=>`${c.id}|${c.status}|${c.iteration||0}|${c.maxIterations||0}|${c.progressPct??''}|${cSt(c)}|${cTi(c)}|${c.repoName||''}|${c.diffStatShort||''}|${c.durationMs||0}|${c.combinedTotalTokens||0}|${(isA(c.visualArtifacts)?c.visualArtifacts.slice(0,4):[]).map(a=>vKey(c,a)).join(',')}`).join(';')}`:`empty:${U.f}`;
  if(ck===U.cycKey)return;
  U.cycKey=ck;
  slot.innerHTML=show?list.map(c=>renderCycleRow(c,true)).join(''):'';
}
function rNotices(){
  const list=S.notices.filter(n=>{if(U.f==='all')return true;const c=String(n.category||'').toLowerCase();return U.f==='decisions'?(c==='decision'||Boolean(n.decisionCard)):U.f==='cycles'?(c==='cycle'||Boolean(n.cycleId)):['system','queue','usage','quota','plugin','mcp','backup','gemini'].includes(c);}),slot=$('not-slot');
  if(!list.length){slot.innerHTML=(U.f==='decisions'&&getDecs().length)||(U.f==='cycles'&&S.cycles.length)?'':E('empty','Nenhuma notificação.');return;}
  slot.innerHTML=list.map(n=>{const cyc=n.cycleId?S.cycles.find(x=>x.id===n.cycleId):null,acts=(cyc&&LIVE.includes(cyc.status)?cBtns(cyc):'')+(n.tabLabel&&fTab(n.tabLabel)?btn('bg sm','sw','Ver aba',dl(n.tabLabel)):'');return H('article','nrow col',E('btw',P('nsrc',dot(dNot(n))+P('',X(CAT[String(n.category||'').toLowerCase()]||'Sistema'))+(n.repoName?P('ntag',X(n.repoName)):''))+H('time','ntm num',X(ft(n.ts))))+H('p','ntitle',X(n.title))+(n.detail?H('p','ndet',X(n.detail)):'')+(acts?E('row',acts):''));}).join('');
}
function rComp(){
  const sel=$('c-tgt'),b=$('b-cs'),g=gTabs();if(!g.length){sel.innerHTML='<option value="">Nenhuma sessão Gemini</option>';sel.disabled=b.disabled=true;U.tgt='';return;}
  sel.disabled=b.disabled=false;if(!g.some(t=>t.label===U.tgt))U.tgt=(g.find(t=>t.label===S.act)||g[0]).label;
  sel.innerHTML=g.map(t=>`<option value="${X(t.label)}"${t.label===U.tgt?' selected':''}>${X(t.title||t.label)}${t.hibernated?' (hibernada)':''}</option>`).join('');
}
const hibCard=t=>`<section class="hbox col" aria-label="Aba hibernada">${E('row',svg('mn','ico ixs')+H('h2','stitle',X(t.title||t.label)))}${H('p','ssub','WebView suspensa para economizar RAM.')}${E('hmeta',`<span>Hibernada</span>${t.boundRepo?P('',X(t.boundRepo)):''}`)}${E('row',btn('bp','sw','Reativar',dl(t.label))+btn('bg','cl','Fechar',dl(t.label)))}</section>`;
const mc=(l,v)=>E('mc col',P('sub',l)+P('mv num',X(v)));
const cycList=wb=>S.cycles.length?S.cycles.slice(0,3).map(c=>renderCycleRow(c,wb)).join(''):E('empty','Nenhum ciclo.');
const jobList=tk=>tk.activeJobs?.length?tk.activeJobs.slice(0,3).map(j=>E('crow btw',P('cnm row',dot(j.state==='running'?'d-info':'d-warn')+P('mono',X(j.name)))+P('pm',X(j.kind)))).join(''):E('empty','fila-build livre.');
function paneBody(tab,side){
  if(!tab)return E('sback row',P('',`Sem aba (${side})`));if(tab.hibernated)return hibCard(tab);if(isT())return E('sback row',dot(dTab(tab))+P('',X(tab.title||tab.label)));
  const tk=S.tk||{cpuPct:0,gpuPct:0,ramPct:0,activeJobs:[]},hd=E('pbar btw',P('row',dot(dTab(tab))+P('pt',X(tab.title))+P(`ptag ${side==='Direita'?'dir':'ctr'}`,side))+P('sub mono',X((tab.url||'').replace(/^https?:\/\//,''))));
  return hd+E('pbody',tab.kind==='agy-toolkit'?pnl('Host ao vivo e fila-build','9/9 ok',E('mrow',mc('CPU',fp(tk.cpuPct))+mc('GPU',fp(tk.gpuPct))+mc('RAM',fp(tk.ramPct)))+jobList(tk)):pnl(tab.kind==='agy-hub'?'Sessões reais Antigravity':'Sessão ativa',X(tab.boundRepo||'3 sessões'),cycList(false)));
}
function rStage(){
  const st=$('stage'),tab=fTab(S.act)||null,sec=S.sp?fTab(S.sec)||null:null,dual=Boolean(S.sp&&sec&&sec.label!==tab?.label);
  st.classList.toggle('split',dual);
  if(dual){
    setSpUi(S.sr);
    st.innerHTML=E('dual',E('dpane dpane-l',paneBody(tab,'Centro'))+`<div id="split-resizer" class="sres" role="separator" aria-orientation="vertical" aria-label="Redimensionar divisão" aria-valuemin="28" aria-valuemax="72" aria-valuenow="${Math.round(S.sr*100)}" title="Arraste para redimensionar · duplo clique para 54%" tabindex="0"></div>`+E('dpane dpane-r',paneBody(sec,'Direita')));
    const sr=$('split-resizer');
    mkRes(sr,e=>{const rc=$('stage').getBoundingClientRect();return clf((e.clientX-rc.left)/Math.max(240,rc.width-4),.28,.72);},(v,f)=>{setSpUi(v);if(f)inv('set_split_ratio',{ratio:S.sr}).catch(NP);},d=>S.sr+d*.03);
    if(sr)sr.ondblclick=()=>{setSpUi(.54);inv('set_split_ratio',{ratio:.54}).catch(NP);};
    return;
  }
  if(tab?.hibernated){st.innerHTML=hibCard(tab);return;}if(isT()&&tab){st.innerHTML=E('sback row',dot(dTab(tab))+P('',X(tab.title||tab.label)));return;}
  const um=S.um,tk=S.tk||{cpuPct:0,gpuPct:0,queueRunning:0,activeJobs:[]},tiles=TIL.map(([a,ic,t,sub])=>B('tile',` data-a="${a}"`,svg(ic)+P('tt',t)+P('ts',X(a==='ou'?(um?.installed?`${f1(um.tokensPerSec)} t/s`:'Instalar'):sub)))).join('');
  st.innerHTML=E('swrap col',H('header','sctx btw',E('',E('row',dot(tab?dTab(tab):'d-ok')+H('h2','stitle',X(tab?tab.title:'Espaço AGY')))+H('p','ssub',tab?`${X(lTab(tab))}${tab.boundRepo?` em ${X(tab.boundRepo)}`:''}`:'Abra uma sessão Gemini ou painel local.'))+(tab?.url?P('pill mono',X(tab.url.replace(/^https?:\/\//,''))):''))+`<section class="lgrid" aria-label="Ações">${tiles}</section><section class="spanels" aria-label="Resumo">${pnl('Ciclos Carbon Loop',`${S.cycles.filter(c=>LIVE.includes(c.status)).length} ativo(s)`,cycList(true))}${pnl('Telemetria e fila-build',`${+tk.queueRunning||0} rodando`,E('mrow',mc('CPU',fp(tk.cpuPct))+mc('GPU',fp(tk.gpuPct))+mc('TTFT',um?.installed?`${f1(um.ttftSec)}s`:'--'))+jobList(tk))}</section>`);
  sBusy();
}
function rPlugins(){
  $('p-pre').innerHTML=PRE.map(([s,l,src])=>{const has=S.plugins.some(p=>p.slug===s||(s==='usage-monitor'&&p.isUsageMonitor));return btn('bs sm','pr',P('',X(l))+P('pm',has?'Instalado':'Instalar'),` data-s="${X(src)}"${has?' disabled':''}`);}).join('');
  $('p-lst').innerHTML=S.plugins.length?S.plugins.map(p=>{const bgs=(p.isCore?P('tbg core','Núcleo'):'')+tgs(p).map(t=>P(`tbg${t==='Cápsula'?' capb':''}`,X(t))).join(''),cf=U.rm===p.slug,ds=` data-s="${X(p.slug)}"`;return E('prow',E('col',E('row',P('pnm',X(p.displayName||p.slug))+P('sub mono',`v${X(p.version||'0.0.0')}`))+(p.description?H('p','ndet',X(p.description)):'')+E('tbadges row',bgs))+E('row',(p.hasWebPanel?btn('bs sm','po','Abrir',`${ds} data-m="${p.isUsageMonitor?1:0}"`):'')+btn('bg sm','pu','Atualizar',ds)+(p.isCore?'':btn(`bd sm${cf?' cf':''}`,'pd',cf?'Confirmar?':'Remover',ds))));}).join(''):E('empty','Nenhum plugin.');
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
  const G_ORD={Projetos:0,'Abas e Conversas':1,'Ações 10x':2};
  const push=(g,id,ic,t,s,kw,tag,run)=>items.push({g,go:G_ORD[g]??9,idx:items.length,id,ic,t,s,kw:`${t} ${s} ${kw||''}`,tag:tag||'',run});
  (S.repos||[]).forEach(r=>{
    const nm=typeof r==='string'?r:r.name,br=typeof r==='object'&&r.branch?`branch ${r.branch}`:'Workspace Gemini';
    push('Projetos',`proj:${nm}`,'fld',nm,br,`projeto repo workspace ${nm}`,r.dirty?'Alterado':'',()=>inv('activate_project_workspace',{repoName:nm,splitWithToolkit:false}));
    push('Projetos',`projs:${nm}`,'sp',`${nm} + Toolkit dividido`,'Abrir projeto + AGY Toolkit lado a lado',`projeto split toolkit dividir ${nm}`,'Split',()=>inv('activate_project_workspace',{repoName:nm,splitWithToolkit:true}));
  });
  S.tabs.forEach(t=>{
    const sub=`${lTab(t)}${t.boundRepo?` · ${t.boundRepo}`:''}`;
    push('Abas e Conversas',`tab:${t.label}`,t.kind==='gemini'?'pls':'hub',t.title||t.label,sub,`aba conversa tab ${t.boundRepo||''}`,t.hibernated?'Hibernada':'',()=>inv('switch_tab',{label:t.label}));
    if(t.label!==S.act)push('Abas e Conversas',`tabr:${t.label}`,'sr',`${t.title||t.label} na direita`,'Abrir aba no painel direito',`direita split painel ${t.boundRepo||''}`,'Direita',()=>inv('set_split_view',{enabled:true,secondaryLabel:t.label,ratio:S.sr}));
  });
  const bgGem=gTabs().filter(isBgHibernatable);
  [
    ['og','pls','Nova conversa Gemini','Abrir nova aba Gemini no workspace','gemini chat novo','',()=>inv('open_gemini_tab',{url:null,title:null,boundRepo:null})],
    ['oh','hub','Antigravity Local','Conectar às sessões locais','antigravity hub local','',()=>inv('open_antigravity_tab',{mode:'hub'})],
    ['or','rem','Antigravity Remoto','Abrir sessão remota na nuvem','antigravity remote cloud','',()=>inv('open_antigravity_tab',{mode:'remote'})],
    ['ot','tk','AGY Toolkit','Monitor ao vivo e fila-build','toolkit monitor fila','',()=>inv('open_toolkit_tab')],
    ['sp','sp','Alternar tela dividida',S.sp?'Desativar modo dividido':'Ativar modo dual-stage','split dividir tela','Ctrl+\\',()=>inv('set_split_view',{enabled:!S.sp,secondaryLabel:null,ratio:S.sr})],
    ['swp','swp','Inverter painéis','Trocar Centro e Direita na tela dividida','swap trocar inverter','Ctrl+Shift+\\',()=>S.sp?inv('swap_split_panes'):inv('set_split_view',{enabled:true,secondaryLabel:null,ratio:S.sr})],
    ['sp50','sp','Divisão 50:50','Ajustar tela dividida em 50% / 50%','ratio proporcao 50 50','50:50',()=>{setSpUi(.5);return S.sp?inv('set_split_ratio',{ratio:.5}):inv('set_split_view',{enabled:true,secondaryLabel:null,ratio:.5});}],
    ['sp65','sp','Divisão 65:35','Ajustar tela dividida em 65% / 35%','ratio proporcao 65 35','65:35',()=>{setSpUi(.65);return S.sp?inv('set_split_ratio',{ratio:.65}):inv('set_split_view',{enabled:true,secondaryLabel:null,ratio:.65});}],
    ['rt','tun','Reparar túnel MCP público','Reativar Tailscale Funnel na porta do Bridge','tunnel funnel tailscale mcp reparar',isTunBad()?'Instável':'',()=>runTunnelRepair()],
    ['hbg','mn','Hibernar conversas Gemini em segundo plano',bgGem.length?`${bgGem.length} conversa(s) ociosa(s) elegível(is)`:'Nenhuma conversa ociosa em segundo plano','hibernar ram memoria dormir','',()=>hibernateBgGemini()],
    ...[0,10,20,45].map(m=>[`rg${m}`,'mn',`Guardião de RAM: ${fmtRg(m)}`,m===0?'Desativar auto-hibernação de abas ociosas':`Auto-hibernar abas Gemini após ${m} min ociosas`,`ram guard memoria hibernacao ${m}`,S.rg===m?'Ativo':'',()=>setRamGuard(m)])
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
function rDiffModal(force=false){
  const c=S.cycles.find(x=>x.id===U.dmId),d=U.dmData;
  $('dm-t').textContent=d?.title||(c?cTi(c):'Diff do ciclo');
  const repo=d?.repoName||c?.repoName||'';
  $('dm-repo').textContent=repo;$('dm-repo').hidden=!repo;
  const st=d?.status||c?.status||'',it=d?.iteration||c?.iteration;
  $('dm-st').textContent=st?(it?`${lCycle(st)} · R${it}`:lCycle(st)):'';$('dm-st').hidden=!st;
  const stat=d?.diffStatShort||c?.diffStatShort||'';
  $('dm-stat').textContent=stat;$('dm-stat').hidden=!stat;
  rDiffVisual(force);
  const dk=`${U.dmId||''}|${U.dmReq}|${U.dmBusy?1:0}|${U.dmErr}|${d?1:0}`;
  if(!force&&dk===U.dmDiffKey)return;
  U.dmDiffKey=dk;
  const sum=$('dm-sum'),sumTxt=[d?.diffStat,d?.gitStatus].filter(Boolean).join('\n');
  sum.hidden=!sumTxt;sum.textContent=sumTxt;
  const box=$('dm-diff');
  if(U.dmBusy)box.innerHTML=E('empty','Carregando diff do ciclo...');
  else if(U.dmErr)box.innerHTML=E('empty',X(U.dmErr));
  else box.innerHTML=renderUnifiedDiff(d?.diffPreview||'');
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
  if(action==='toggle_split')return inv('set_split_view',{enabled:!S.sp,secondaryLabel:null,ratio:S.sr}).catch(e=>repErr(errTxt(e)));
  if(action==='swap_split'&&S.sp)return inv('swap_split_panes').catch(e=>repErr(errTxt(e)));
}

function rAll(){
  rTop();rDockHd();rDecs();rCycles();rNotices();rComp();
  if(!$('split-resizer')?.classList.contains('drag'))rStage();
  if(U.go&&!(U.eg&&fTab(U.eg))&&!dQ('gem-list'))rGemPop();
  if(U.mod==='plugins-modal')rPlugins();
  if(U.mod==='host-modal')rHostSt();
  if(U.mod==='cmd-modal')rCmd();
  if(U.mod==='diff-modal')rDiffModal();
}
function syncOverlay(){
  ovSync=ovSync.then(()=>{
    const want=Boolean(U.mod||U.go);
    if(want===ovSent)return;
    ovSent=want;
    return inv('set_overlay_open',{open:want}).catch(()=>{ovSent=null;});
  });
  return ovSync;
}
async function oPop(){
  if(U.go)return cPop();
  if(!U.mod&&!U.go)U.lf=D.activeElement;
  if(U.mod){$(U.mod).hidden=true;U.mod=null;}
  U.go=true;
  const seq=++U.ovSeq;
  await syncOverlay();
  if(seq!==U.ovSeq||!U.go)return;
  rGemPop();rGemBtn();
  $('gem-pop').style.left=`${Math.max(10,Math.round($('gem-grp').getBoundingClientRect().left))}px`;
  $('gem-pop-bg').hidden=false;
}
async function cPop(){
  if(!U.go)return;
  U.go=false;U.eg=null;++U.ovSeq;
  $('gem-pop-bg').hidden=true;rGemBtn();
  await syncOverlay();
  if(!U.mod&&!U.go){const f=U.lf;U.lf=null;f?.focus?.();}
}
async function oMod(id){
  if(U.mod===id){if(id==='diff-modal')rDiffModal(true);return;}
  if(!U.mod&&!U.go)U.lf=D.activeElement;
  if(U.go){U.go=false;U.eg=null;$('gem-pop-bg').hidden=true;rGemBtn();}
  if(U.mod)$(U.mod).hidden=true;
  U.mod=id;
  const seq=++U.ovSeq;
  await syncOverlay();
  if(seq!==U.ovSeq||U.mod!==id)return;
  if(id==='plugins-modal'){U.rm=null;rPlugins();$(id).hidden=false;$('p-src').focus();inv('list_plugins').then(r=>{if(isA(r)){S.plugins=r;if(U.mod===id)rPlugins();}}).catch(NP);}
  else if(id==='host-modal'){rHost();$(id).hidden=false;$('h-url').focus();}
  else if(id==='cmd-modal'){U.ci=0;U.cmdListKey='';$('cmd-q').value='';rCmd(true);$(id).hidden=false;$('cmd-q').focus();}
  else if(id==='diff-modal'){rDiffModal(true);$(id).hidden=false;$(id).querySelector('[data-x]')?.focus();}
}
async function cMod(){
  if(U.go)return cPop();
  if(!U.mod)return;
  $(U.mod).hidden=true;U.mod=null;U.rm=null;++U.ovSeq;
  clearTimeout(U.rt);
  await syncOverlay();
  if(!U.mod&&!U.go){const f=U.lf;U.lf=null;f?.focus?.();}
}
async function subDec(key,label){const act=getDecs().find(d=>d.k===key);if(!act)return;const dr=getDr(key,act.c);if(dr.busy)return;const oi=[...dr.sel].sort((a,b)=>a-b),ol=oi.map(idx=>(act.c.options||[]).find((o,i)=>(Number.isInteger(o.index)?o.index:i)===idx)?.label).filter(Boolean),ftx=dr.txt.trim();if(!oi.length&&!ftx){dr.err='Selecione opção ou escreva nota.';return rDecs();}dr.busy=true;dr.err='';rDecs();try{const r=await inv('actuate_gemini_decision',{label,request:{mode:'card_option',optionIndices:oi,optionLabels:ol,freeText:ftx,promptText:ftx||ol.join(', '),ensureMention:false,force:true}});if(r?.ok===false){dr.busy=false;dr.err=r.reason||'Falha.';rDecs();}else{U.dr.delete(key);const t=fTab(label);if(t)t.activeDecisionCard=null;S.notices.forEach(n=>{if(n.tabLabel===label&&n.decisionCard)n.resolved=true;});rDecs();}}catch(e){dr.busy=false;dr.err=errTxt(e);rDecs();}}
async function runFb(fbId,busyId,fn,okMsg){if(busyId)$(busyId).disabled=true;try{const r=await fn();if(r?.ok===false)setFb(fbId,r.error||r.reason||'Falha.','err');else if(okMsg)setFb(fbId,typeof okMsg==='function'?okMsg(r):okMsg,'ok');return r;}catch(e){setFb(fbId,errTxt(e),'err');}finally{if(busyId)$(busyId).disabled=false;}}
function mkRes(h,toV,app,stp){if(!h)return;let d=false,mv=false,raf=0,last=0,v=0;const cm=(x,f)=>{const t=now(),s=f||t-last>=50;if(s)last=t;app(x,s);};h.onpointerdown=e=>{if(e.button===0){d=true;mv=false;h.classList.add('drag');h.setPointerCapture?.(e.pointerId);e.preventDefault();}};h.onpointermove=e=>{if(d){mv=true;v=toV(e);if(!raf)raf=requestAnimationFrame(()=>{raf=0;cm(v,false);});}};h.onpointerup=h.onpointercancel=e=>{if(d){d=false;h.classList.remove('drag');h.releasePointerCapture?.(e.pointerId);if(raf){cancelAnimationFrame(raf);raf=0;}if(mv)cm(v,true);}};h.onkeydown=e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();cm(stp(e.key==='ArrowRight'?1:-1),true);}};}
function setupDrag(el,k){let st=null;const tp=k==='top',DC=['drop-before','drop-after'],clr=()=>Q('.dragging,.drop-before,.drop-after',el).forEach(n=>n.classList.remove('dragging',...DC)),end=ok=>{if(!st)return;const c=st;st=null;clr();if(!c.on)return;dragEndTs=now();if(!ok||!c.t||c.t===c.l)return;const g=(tp?tTabs():gTabs()).map(t=>t.label),o=(tp?gTabs():tTabs()).map(t=>t.label),fi=g.indexOf(c.l);if(fi===-1)return;g.splice(fi,1);const ti=g.indexOf(c.t);if(ti===-1)return;g.splice(c.a?ti+1:ti,0,c.l);inv('reorder_tabs',{orderedLabels:tp?o.concat(g):g.concat(o)}).then(r=>{if(isA(r))patch({tabs:r});}).catch(NP);};on(el,'pointerdown',e=>{if(e.button!==0||(tp&&e.target.closest('.ta'))||(!tp&&!e.target.closest('[data-drag-handle="gem"]')))return;const it=e.target.closest(`[data-drag-item="${k}"]`);if(it)st={l:it.dataset.l,it,x:e.clientX,y:e.clientY,on:false,t:null,a:false};});on(W,'pointermove',e=>{if(!st)return;if(!st.on){if(Math.hypot(e.clientX-st.x,e.clientY-st.y)<6)return;st.on=true;st.it.classList.add('dragging');}const ns=[...Q(`[data-drag-item="${k}"]`,el)];ns.forEach(n=>n.classList.remove(...DC));st.t=null;for(const n of ns){if(n.dataset.l===st.l)continue;const rc=n.getBoundingClientRect(),hit=tp?(e.clientX>=rc.left-8&&e.clientX<=rc.right+8):(e.clientY>=rc.top-6&&e.clientY<=rc.bottom+6);if(hit){st.a=tp?(e.clientX>rc.left+rc.width/2):(e.clientY>rc.top+rc.height/2);n.classList.add(DC[st.a?1:0]);st.t=n.dataset.l;break;}}});on(W,'pointerup',()=>end(true));on(W,'pointercancel',()=>end(false));}

function bindEvents(){
  Q('i[data-ic]').forEach(n=>{const k=n.dataset.ic;if(IC[k])n.outerHTML=svg(k,k==='chv'||k==='pls'||k==='stk'?'ico ixs':'ico');});
  on($('tab-strip'),'wheel',e=>{if(Math.abs(e.deltaY)>Math.abs(e.deltaX))$('tab-strip').scrollLeft+=e.deltaY;},{passive:true});
  $('c-tgt').onchange=e=>{U.tgt=e.target.value;};
  Q('.fbtn').forEach(b=>(b.onclick=()=>{U.f=b.dataset.f||'all';Q('.fbtn').forEach(x=>{x.classList.toggle('on',x===b);sa(x,'aria-selected',x===b);});rDecs();rCycles();rNotices();}));
  const addPlg=source=>{setFb('p-msg',`Instalando ${source}...`);return runFb('p-msg','b-pa',()=>inv('install_third_party_plugin',{source}),'Plugin instalado.');};
  const sw=l=>inv('switch_tab',{label:l}),sp=(e,s=null)=>inv('set_split_view',{enabled:e,secondaryLabel:s,ratio:S.sr}),plg=(c,s,m)=>runFb('p-msg',null,()=>inv(c,{slug:s}),m);
  const ACT={
    gd:oPop,
    mc:toggleCmd,
    gsw:async d=>{await cPop();return sw(d.l);},
    pw:async d=>{await cPop();return inv('activate_project_workspace',{repoName:d.repo,splitWithToolkit:false});},
    pws:async d=>{await cPop();return inv('activate_project_workspace',{repoName:d.repo,splitWithToolkit:true});},
    ge:d=>{U.eg=U.eg===d.l?null:d.l;rGemPop();if(U.eg)$('ge-t')?.focus();},
    gec:()=>{U.eg=null;rGemPop();},
    sp:()=>sp(!S.sp),
    swp:()=>inv('swap_split_panes'),
    spr:d=>{const r=clf(+d.r,.28,.72);setSpUi(r);return inv('set_split_ratio',{ratio:S.sr});},
    sr:async d=>{if(U.go)await cPop();return sp(true,d.l);},
    sw:d=>sw(d.l),hb:d=>inv('hibernate_tab',{label:d.l}),cl:d=>inv('close_tab',{label:d.l}),
    og:async()=>{if(U.go)await cPop();return inv('open_gemini_tab',{url:null,title:null,boundRepo:null});},
    oh:()=>inv('open_antigravity_tab',{mode:'hub'}),or:()=>inv('open_antigravity_tab',{mode:'remote'}),
    ot:()=>inv('open_toolkit_tab'),ou:()=>(S.um?.installed?inv('open_usage_panel_tab').then(r=>{inv('refresh_usage_monitor').catch(NP);return r;}):oMod('plugins-modal')),
    mp:()=>oMod('plugins-modal'),mh:()=>oMod('host-modal'),
    rt:()=>runTunnelRepair(),
    rg:d=>setRamGuard(parseInt(d.m,10)||0),
    df:d=>openDiffModal(d.c,d.vi!=null?parseInt(d.vi,10):0),
    dv:d=>{U.dmVisIdx=parseInt(d.vi,10)||0;rDiffVisual(true);},
    mu:async()=>{const r=await inv('set_notifications_muted',{muted:!S.muted});if(typeof r==='boolean'){S.muted=r;rDockHd();}},
    mn:()=>{U.men=!U.men;$('b-men').classList.toggle('on',U.men);sa($('b-men'),'aria-pressed',U.men);},
    hm:d=>{U.hm=d.m==='remote'?'remote':'local';syncHost();},
    cy:d=>inv('control_cycle',{cycleId:d.c,action:d.m}),
    sd:d=>subDec(d.k,d.l),pr:d=>addPlg(d.s),
    op:d=>{const a=getDecs().find(x=>x.k===d.k),i=parseInt(d.i,10);if(!a||!Number.isInteger(i))return;const dr=getDr(d.k,a.c);if(d.m==='1')dr.sel.has(i)?dr.sel.delete(i):dr.sel.add(i);else{dr.sel.clear();dr.sel.add(i);}dr.err='';rDecs();},
    po:async d=>{await cMod();await(d.m==='1'?inv('open_usage_panel_tab'):inv('open_plugin_panel_tab',{slug:d.s}));},
    pu:d=>plg('update_third_party_plugin',d.s,`Plugin ${d.s} atualizado.`),
    pd:d=>{if(U.rm!==d.s){U.rm=d.s;clearTimeout(U.rt);U.rt=setTimeout(()=>{U.rm=null;if(U.mod==='plugins-modal')rPlugins();},4000);return rPlugins();}U.rm=null;clearTimeout(U.rt);return plg('remove_third_party_plugin',d.s,`Plugin ${d.s} removido.`);}
  };
  const BUSY=new Set(['oh','or','og','ot','ou','sw','gsw','sp','swp','sr','hb','cl','cy','po','pw','pws','rt','rg']),LMSG={oh:'Iniciando Antigravity...',or:'Abrindo Remoto...',og:'Abrindo Gemini...',ot:'Abrindo Toolkit...',pw:'Abrindo workspace...',pws:'Abrindo workspace + Toolkit...'};
  on(D,'click',e=>{if(dragEndTs&&now()-dragEndTs<140){e.preventDefault();e.stopPropagation();}},true);
  on(D,'click',e=>{
    const ci=e.target.closest('[data-cmd-i]');
    if(ci){execCmd(parseInt(ci.dataset.cmdI,10));return;}
    const t=e.target.closest('[data-a],[data-x]');if(!t||t.disabled)return;if(t.dataset.x)return cMod();
    const act=t.dataset.a;if(!Object.hasOwn(ACT,act))return;
    const busy=BUSY.has(act),bk=LNC.has(act)?act:`${act}:${t.dataset.l||t.dataset.c||t.dataset.s||t.dataset.repo||t.dataset.m||''}`;if(busy&&U.busy.has(bk))return;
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
  $('c-form').onsubmit=async e=>{e.preventDefault();const text=$('master-input').value.trim(),label=U.tgt||$('c-tgt').value;if(!label)return setFb('c-msg','Abra uma sessão Gemini.','err');if(!text)return;const r=await runFb('c-msg','b-cs',()=>inv('actuate_gemini_decision',{label,request:{mode:'composer_prompt',optionIndices:[],optionLabels:[],freeText:'',promptText:text,ensureMention:U.men,force:true}}),()=>`Enviado para ${fTab(label)?.title||label}.`);if(r&&r.ok!==false)$('master-input').value='';};
  $('dec-slot').oninput=e=>{const inp=e.target.closest('[data-a="dt"]');if(!inp)return;const a=getDecs().find(x=>x.k===inp.dataset.k);if(!a)return;const dr=getDr(inp.dataset.k,a.c);dr.txt=inp.value;const b=inp.closest('.dcard')?.querySelector('[data-a="sd"]');if(b&&!dr.busy)b.disabled=!dr.sel.size&&!dr.txt.trim();};
  $('dec-slot').onkeydown=e=>{if(e.key==='Enter'){const c=e.target.closest('[data-a="dt"]')?.closest('.dcard');if(c){e.preventDefault();subDec(c.dataset.k,c.dataset.l);}}};
  $('p-form').onsubmit=async e=>{e.preventDefault();const s=$('p-src').value.trim();if(!s)return setFb('p-msg','Informe repo.','err');await addPlg(s);$('p-src').value='';};
  $('h-form').onsubmit=async e=>{e.preventDefault();const norm=(v,fb)=>{const s=String(v||'').trim();return !s?fb:(/^https?:\/\//i.test(s)?s:(/^(localhost|127\.|192\.168\.|10\.)/i.test(s)?`http://${s}`:`https://${s}`));};const r=await runFb('h-msg','b-hs',()=>inv('update_host_config',{mode:U.hm,baseUrl:norm($('h-url').value,BR),token:$('h-tok').value.trim(),antigravityHubUrl:norm($('h-hub').value,HUB),antigravityRemoteUrl:norm($('h-rem').value,REM)}),'Salvo.');if(r&&r.ok!==false){if(r.baseUrl)patch({hostConfig:r});setTimeout(cMod,250);}};
  [$('plugins-modal'),$('host-modal'),$('cmd-modal'),$('diff-modal'),$('gem-pop-bg')].forEach(m=>(m.onclick=e=>{if(e.target===m)cMod();}));
  on(D,'keydown',e=>{
    if(e.repeat)return;
    if(e.key==='Escape'&&(U.mod||U.go)){e.preventDefault();return cMod();}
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

function patch(p){
  if(!p||typeof p!=='object')return;
  for(const k of['tabs','cycles','repos','notices','plugins'])if(isA(p[k]))S[k]=p[k];
  if('activeTabLabel'in p)S.act=p.activeTabLabel;
  if('splitEnabled'in p)S.sp=!!p.splitEnabled;
  if('secondaryTabLabel'in p)S.sec=p.secondaryTabLabel;
  if(p.splitRatio!=null&&Number.isFinite(+p.splitRatio))setSpUi(p.splitRatio);
  if(p.dockWidth!=null&&Number.isFinite(+p.dockWidth))setDock(p.dockWidth);
  if(typeof p.muted==='boolean')S.muted=p.muted;
  if(p.ramGuardMinutes!=null&&Number.isFinite(+p.ramGuardMinutes))S.rg=Math.max(0,Math.min(240,Math.round(+p.ramGuardMinutes)));
  if(p.hostConfig)S.hc={...S.hc,...p.hostConfig};
  for(const[a,b]of[['bridgeStatus','bs'],['usageMonitor','um'],['toolkit','tk']])if(p[a]!==undefined)S[b]=p[a];
  rAll();
}
async function bindTauri(){
  const l=tEvt();if(!l)return;
  const up=(k,fn)=>({payload:p})=>{S[k]=p;fn();if(!isT()||!S.act)rStage();};
  await Promise.all([
    ['state-sync',({payload:p})=>patch(p)],
    ['notice',({payload:n})=>{if(!n||typeof n!=='object')return;const i=S.notices.findIndex(x=>x.id&&x.id===n.id);if(i!==-1)S.notices[i]={...S.notices[i],...n};else S.notices.unshift(n);S.notices.length=Math.min(S.notices.length,120);rDecs();rNotices();}],
    ['tabs-updated',({payload:p})=>patch(isA(p)?{tabs:p}:p)],
    ['bridge-updated',({payload:p})=>patch(p&&typeof p==='object'&&('bridgeStatus'in p||'cycles'in p||'repos'in p)?p:{bridgeStatus:p})],
    ['usage-updated',up('um',rCap)],
    ['toolkit-updated',up('tk',rDockHd)],
    ['plugins-updated',({payload:p})=>patch(isA(p)?{plugins:p}:p)],
    ['hotkey',({payload:p})=>handleHotkey(p?.action)]
  ].map(([n,f])=>l(`agy:${n}`,f)));
}
async function init(){
  if(W.__AGY_UI_TEST__){
    W.__AGY_UI_EXPORTS__={S,U,V_CACHE,V_INFLIGHT,safeImgUrl,fmtDur,fmtTok,dCycle,fCycle,lCycle,vKey,isBgHibernatable,buildCmdItems,renderUnifiedDiff,patch,vCacheGet,vCacheSet,vCacheDel,ensureArtifact,rCycles,rCmd,setCmdActive,rDiffModal,openDiffModal,oMod,cMod,oPop,cPop,runTunnelRepair,hibernateBgGemini,getCacheBytes:()=>vCacheBytes};
    return;
  }
  bindEvents();setDock(S.dw);setSpUi(S.sr);
  if(isT()){try{await bindTauri();patch(await inv('get_initial_state'));}catch(e){setFb('c-msg',errTxt(e),'err');}}
  else hydrateDemo();
}
init();
})();
