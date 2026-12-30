const http=require('http'),https=require('https'),fs=require('fs'),path=require('path'),crypto=require('crypto'),zlib=require('zlib');
const AGENTS={http:new http.Agent({keepAlive:true,maxSockets:64,keepAliveMsecs:30000}),https:new https.Agent({keepAlive:true,maxSockets:64,keepAliveMsecs:30000})};
const {spawn}=require('child_process');
const ROOT=__dirname,DATA=path.join(ROOT,'data');
fs.mkdirSync(DATA,{recursive:true});
const PORT=8098,USER='admin';
let PASS=process.env.ADMIN_PASSWORD||'change-me';
try{PASS=fs.readFileSync(path.join(DATA,'password.txt'),'utf8').trim()||PASS}catch{}
const TOKEN=crypto.createHash('sha256').update(USER+PASS).digest('hex').slice(0,32);
let SITES=JSON.parse(fs.readFileSync(path.join(ROOT,'sites.json'),'utf8')); // [{src,key,name}]
const BASE={1:'http://127.0.0.1:9988',2:'http://127.0.0.1:2333'};
const cache=new Map(),pics=new Map(),playReg=new Map(),playCache=new Map(),playInflight=new Map(),playlistCache=new Map(),playlistInflight=new Map(),segCache=new Map(),plByEp=new Map();let segCacheBytes=0;
let userdata={favorites:{},playlists:{}};
try{userdata=JSON.parse(fs.readFileSync(path.join(DATA,'userdata.json'),'utf8'))}catch{}
const saveUser=()=>fs.writeFileSync(path.join(DATA,'userdata.json'),JSON.stringify(userdata));
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
const unb64=s=>JSON.parse(Buffer.from(s,'base64url').toString());
const cleanName=n=>n.replace(/^[^\w\u4e00-\u9fff]+/,'').trim();
const imgTag=s=>'v2'+crypto.createHash('md5').update(String(s)).digest('hex').slice(0,10);
const normPic=p=>{if(!p)return null;p=String(p).trim();if(p.startsWith('//'))p='https:'+p;return /^https?:\/\//i.test(p)?p:null};
const children={},restarting=new Set();
function startChild(src){
  const dir=path.join(ROOT,'src'+src);
  const p=spawn(process.execPath,[path.join(ROOT,'runner.js'),dir],{cwd:dir,env:{...process.env,NODE_PATH:dir},stdio:['ignore','pipe','pipe']});
  children[src]=p;
  const log=fs.createWriteStream(path.join(DATA,'src'+src+'.log'),{flags:'a'});
  p.stdout.pipe(log);p.stderr.pipe(log);
  p.on('exit',c=>{console.log('src'+src+' exit',c);if(!restarting.has(src))setTimeout(()=>startChild(src),5000)});
  return p;
}
startChild(1);startChild(2);
// ---- 自动更新源：启动时+每24小时查 md5，变了才换包重启子进程，失败保留旧版 ----
const SOURCES={1:'https://raw.githubusercontent.com/Darklessing/catvod/refs/heads/main/luyett/index.js.md5',
  2:'https://raw.githubusercontent.com/woleigedouer/CatPawOpen/main/dist/index.js.md5'};
const md5File=path.join(DATA,'source-md5.json');
const fileMd5=f=>crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex');
async function waitConfig(src,timeout=90000){
  const t0=Date.now();
  while(Date.now()-t0<timeout){
    try{const r=await fetch(BASE[src]+'/config',{signal:AbortSignal.timeout(5000)});
      if(r.ok){const j=await r.json();if(j&&j.video&&Array.isArray(j.video.sites))return j.video.sites;}}catch{}
    await new Promise(r=>setTimeout(r,3000));
  }
  return null;
}
const EXCLUDE=/网盘|盘搜|搜索|音频|直播|推送|豆瓣|配置|alist|看球|TG搜|玩偶|蜗牛|观影|聚影|123社区|我的/i;
async function rescreen(){cache.clear();
  const all=[];
  for(const src of[1,2]){const sites=await waitConfig(src,30000);if(sites)for(const s of sites)all.push({src,key:(s.api||'').split('/')[2]||s.key,name:s.name});}
  if(all.length<40)return false;
  const seen=new Set(),cand=[];
  for(const s of all){const n=cleanName(s.name||'');if(!n||seen.has(n)||EXCLUDE.test(s.name))continue;seen.add(n);cand.push(s);}
  const ok=[];let i=0;
  async function worker(){while(i<cand.length){const s=cand[i++];
    try{const list=await siteList(s);if(list&&list.length)ok.push(s);}catch{}}}
  await Promise.all(Array.from({length:6},worker));
  ok.sort((a,b)=>a.src-b.src);
  if(ok.length<20){console.log('[update] rescreen only',ok.length,'keep old sites');return false;}
  SITES=ok;cache.clear();
  fs.writeFileSync(path.join(ROOT,'sites.json'),JSON.stringify(ok,null,1));
  console.log('[update] rescreen sites',ok.length);
  return true;
}
let updating=false;
async function checkUpdate(){
  if(updating)return;updating=true;
  try{
    let state={};try{state=JSON.parse(fs.readFileSync(md5File,'utf8'))}catch{}
    let changed=false;
    for(const src of[1,2]){
      const idx=path.join(ROOT,'src'+src,'index.js');
      const cur=state[src]||fileMd5(idx);
      let remote;
      try{remote=(await(await fetch(SOURCES[src],{signal:AbortSignal.timeout(20000)})).text()).trim().split(/\s+/)[0].toLowerCase();}
      catch(e){console.log('[update] src'+src,'md5 fetch fail',e.message);continue;}
      if(!/^[a-f0-9]{32}$/.test(remote)||remote===cur){state[src]=cur;continue;}
      console.log('[update] src'+src,'new md5',remote);
      const tmp=idx+'.new';
      try{
        const buf=Buffer.from(await(await fetch(SOURCES[src].replace(/\.md5$/,''),{signal:AbortSignal.timeout(120000)})).arrayBuffer());
        if(crypto.createHash('md5').update(buf).digest('hex')!==remote)throw new Error('md5 mismatch');
        fs.writeFileSync(tmp,buf);
        restarting.add(src);
        const old=children[src];if(old)old.kill('SIGTERM');
        await new Promise(r=>setTimeout(r,3000));
        fs.copyFileSync(idx,idx+'.bak');
        fs.renameSync(tmp,idx);
        startChild(src);
        const sites=await waitConfig(src);
        if(!sites)throw new Error('new pkg no config');
        restarting.delete(src);
        state[src]=remote;changed=true;state.rescreenPending=true;
        console.log('[update] src'+src,'updated, sites in pkg',sites.length);
      }catch(e){
        console.log('[update] src'+src,'update fail, rollback',e.message);
        try{fs.unlinkSync(tmp)}catch{}
        if(fs.existsSync(idx+'.bak')&&fileMd5(idx)!==cur){fs.copyFileSync(idx+'.bak',idx);}
        const p=children[src];if(p)p.kill('SIGTERM');
        await new Promise(r=>setTimeout(r,2000));
        startChild(src);restarting.delete(src);
        state[src]=cur;
      }
    }
    fs.writeFileSync(md5File,JSON.stringify(state));
    if(changed||state.rescreenPending){if(await rescreen()){delete state.rescreenPending;fs.writeFileSync(md5File,JSON.stringify(state));}}
  }catch(e){console.log('[update] error',e.message)}
  updating=false;
}
setTimeout(checkUpdate,15000);
setInterval(checkUpdate,24*3600*1000);
const spiderTimeouts={1:[],2:[]};
function noteSpiderTimeout(src){
  const now=Date.now(),arr=spiderTimeouts[src];
  arr.push(now);while(arr.length&&now-arr[0]>180000)arr.shift();
  if(arr.length>=8&&children[src]&&!restarting.has(src)){
    console.log('[watchdog] src'+src,'spider timeouts',arr.length,'restart child');
    arr.length=0;children[src].kill('SIGTERM'); // exit handler auto-restarts
  }
}
async function spider(site,act,body,timeout=30000){
  const k=site.src+site.key+act+JSON.stringify(body);
  if(act!=='play'&&cache.has(k)&&Date.now()-cache.get(k).t<600000)return cache.get(k).v;
  let r;
  try{
    r=await fetch(`${BASE[site.src]}/spider/${site.key}/3/${act}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{}),signal:AbortSignal.timeout(timeout)});
  }catch(e){if(e.name==='TimeoutError'||e.name==='AbortError')noteSpiderTimeout(site.src);throw e}
  if(!r.ok)throw new Error('spider '+r.status);
  const j=await r.json();
  if(act!=='play')cache.set(k,{t:Date.now(),v:j});
  return j;
}
const siteByLib=id=>SITES.find(s=>libId(s)===id);
const libId=s=>`lib-${s.src}-${s.key}`;
async function siteHome(s){try{return await spider(s,'home',{},10000)}catch{return{class:[],list:[]}}}
async function siteList(s){
  const h=await siteHome(s);
  if((h.list||[]).length)return h.list;
  const cls=(h.class||[])[0];
  if(!cls)return[];
  try{return (await spider(s,'category',{id:cls.type_id,page:1},10000)).list||[]}catch{return[]}
}
function vodItem(s,v){
  const id='v-'+b64({s:s.src,k:s.key,id:String(v.vod_id)});
  const pic=normPic(v.vod_pic);
  if(pic)pics.set(id,pic);
  return{Id:id,Name:v.vod_name||'',Type:'Series',IsFolder:true,ParentId:libId(s),
    ImageTags:{Primary:imgTag(pic||id),Thumb:imgTag('t'+(pic||id))},
    BackdropImageTags:[imgTag('b'+(pic||id))],PrimaryImageAspectRatio:0.66,
    Overview:v.vod_content||v.vod_remarks||'',ProductionYear:parseInt(v.vod_year)||undefined,
    UserData:{IsFavorite:!!userdata.favorites[id]}};
}
async function detail(s,vid){
  const j=await spider(s,'detail',{id:vid},25000);
  return (j.list||[])[0]||null;
}
async function detailSafe(s,vid){try{return await detail(s,vid)}catch(e){console.error('detail',s.key,vid,e.message);return null}}
function seasons(s,vid,d){
  const from=(d.vod_play_from||'').split('$$$').filter(Boolean);
  const vidFull='v-'+b64({s:s.src,k:s.key,id:vid});
  return from.map((flag,i)=>({Id:'season-'+b64({s:s.src,k:s.key,id:vid,flag}),
    Name:flag||('线路'+(i+1)),Type:'Season',IsFolder:true,ParentId:vidFull,SeriesId:vidFull,
    IndexNumber:i+1,PrimaryImageAspectRatio:0.66,
    ImageTags:{Primary:imgTag(normPic(d.vod_pic)||vidFull),Thumb:imgTag('t'+vidFull)},
    BackdropImageTags:[imgTag('b'+vidFull)]}));
}
function episodes(s,vid,d,onlyFlag){
  const from=(d.vod_play_from||'').split('$$$'),urls=(d.vod_play_url||'').split('$$$');
  const eps=[];
  from.forEach((flag,li)=>{
    if(onlyFlag&&flag!==onlyFlag)return;
    (urls[li]||'').split('#').filter(Boolean).forEach((part,ei)=>{
      const i=part.lastIndexOf('$');const name=i>0?part.slice(0,i):('第'+(ei+1)+'集');const pid=i>0?part.slice(i+1):part;
      const id='e-'+b64({s:s.src,k:s.key,id:vid,flag,pid});
      eps.push({Id:id,Name:(from.length>1?flag+' · ':'')+name,Type:'Episode',IsFolder:false,
        ParentId:'v-'+b64({s:s.src,k:s.key,id:vid}),SeriesId:'v-'+b64({s:s.src,k:s.key,id:vid}),
        AlbumId:'v-'+b64({s:s.src,k:s.key,id:vid}),IndexNumber:ei+1,ParentIndexNumber:li+1,
        SeasonId:'season-'+b64({s:s.src,k:s.key,id:vid,flag}),SeriesName:d.vod_name||'',
        ImageTags:{Primary:imgTag(normPic(d.vod_pic)||id),Thumb:imgTag('t'+id)},BackdropImageTags:[imgTag('b'+id)],
        MediaSources:[{Id:id,Name:name,Protocol:'Http',SupportsDirectPlay:true,SupportsDirectStream:true,Container:'m3u8'}],
        UserData:{IsFavorite:!!userdata.favorites[id]}});
      if(normPic(d.vod_pic))pics.set(id,normPic(d.vod_pic));
    });
  });
  return eps;
}
async function libCover(s){
  if(pics.has(libId(s)))return pics.get(libId(s));
  const lst=await siteList(s);const pic=normPic((lst.find(v=>normPic(v.vod_pic))||{}).vod_pic);
  if(pic)pics.set(libId(s),pic);
  return pic;
}
// 按 id 解析封面（重启后 pics 为空也能取）：分类取分类内首片，影片/集取详情 vod_pic
async function resolvePic(id){
  if(pics.has(id))return pics.get(id);
  let pic=null;
  try{
    if(id.startsWith('lib-')){
      const s=siteByLib(id);if(s)pic=await libCover(s);
      else if(id==='lib-favorites'||id==='lib-playlists'){
        const fid=Object.keys(userdata.favorites)[0];
        if(fid)pic=await resolvePic(fid);
      }
    }else if(id.startsWith('f-')){
      const info=unb64(id.slice(2));const s=SITES.find(x=>x.src===info.s&&x.key===info.k);
      if(s){
        try{const j=await spider(s,'category',{id:info.tid,page:1},20000);
          pic=normPic(((j.list||[]).find(v=>normPic(v.vod_pic))||{}).vod_pic);}catch{}
        if(!pic)pic=await libCover(s);
      }
    }else if(id.startsWith('v-')||id.startsWith('e-')){
      const info=unb64(id.slice(2));const s=SITES.find(x=>x.src===info.s&&x.key===info.k);
      if(s){
        for(let i=0;i<2&&!pic;i++){try{const d=await detail(s,info.id);pic=normPic(d&&d.vod_pic)}catch{}}
        if(!pic){const lst=await siteList(s);const hit=lst.find(v=>String(v.vod_id)===String(info.id));pic=normPic(hit&&hit.vod_pic)}
        if(!pic)pic=await libCover(s);
      }
    }
  }catch(e){console.error('resolvePic',id,e.message)}
  if(pic)pics.set(id,pic);
  return pic;
}
const isImageBuf=b=>b.length>100&&((b[0]===0xff&&b[1]===0xd8)||(b[0]===0x89&&b[1]===0x50)||(b[0]===0x47&&b[1]===0x49)||(b[0]===0x52&&b[1]===0x49)||(b[0]===0x42&&b[1]===0x4d));
async function fetchPic(pic){
  const UA='Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  const tries=[{Referer:new URL(pic).origin+'/'},{}, {Referer:pic}];
  let lastErr='no try';
  for(const extra of tries){
    try{
      const r=await fetch(pic,{headers:{'User-Agent':UA,Accept:'image/*',...extra},signal:AbortSignal.timeout(15000),redirect:'follow'});
      if(!r.ok){lastErr='pic '+r.status;continue}
      const buf=Buffer.from(await r.arrayBuffer());
      if(isImageBuf(buf))return{buf,ct:r.headers.get('content-type')||'image/jpeg'};
      lastErr='not image '+(r.headers.get('content-type')||'');
    }catch(e){lastErr=e.message}
  }
  throw new Error(lastErr);
}
function json(res,code,obj){const b=JSON.stringify(obj);res.writeHead(code,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(b)});res.end(b)}
function readBody(req){return new Promise(r=>{let d='';req.on('data',c=>d+=c);req.on('end',()=>{try{r(JSON.parse(d||'{}'))}catch{r({})}})})}
const authed=req=>{
  const h=req.headers['x-emby-token']||req.headers['x-mediabrowser-token']||'';
  const a=req.headers.authorization||'';
  const u=new URL(req.url,'http://x');
  return h===TOKEN||a.includes(TOKEN)||u.searchParams.get('api_key')===TOKEN;
};

async function resolvePlay(info){
  const k=JSON.stringify(info);
  const hit=playCache.get(k);
  if(hit&&Date.now()-hit.t<1200000)return hit.v;
  if(playInflight.has(k))return playInflight.get(k);
  const p=(async()=>{
    const s=SITES.find(x=>x.src===info.s&&x.key===info.k);
    if(!s)throw new Error('no site');
    const t0=Date.now();
    const j=await spider(s,'play',{flag:info.flag,id:info.pid},30000);
    if(!j.url)throw new Error('no play url');
    const v={url:j.url,headers:j.header||j.headers||{}};
    playCache.set(k,{t:Date.now(),v});
    console.log('play',info.k,info.id,info.flag,'parse',j.parse,(Date.now()-t0)+'ms',String(j.url).slice(0,120));
    return v;
  })();
  playInflight.set(k,p);
  try{return await p}finally{playInflight.delete(k)}
}
// keep-alive 流式上游请求，手动跟重定向
function upstreamGet(url,headers,range,redirects=5,gzipOk=false){
  return new Promise((resolve,reject)=>{
    let u;try{u=new URL(url)}catch(e){return reject(e)}
    const lib=u.protocol==='https:'?https:http;
    const req=lib.get(u,{agent:AGENTS[u.protocol.slice(0,-1)],headers:{'User-Agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',Accept:'*/*',...(gzipOk?{'Accept-Encoding':'gzip'}:{}),...headers,...(range?{Range:range}:{})}},res=>{
      if([301,302,303,307,308].includes(res.statusCode)&&res.headers.location&&redirects>0){
        res.resume();
        return resolve(upstreamGet(new URL(res.headers.location,u).href,headers,range,redirects-1,gzipOk));
      }
      resolve({res,finalUrl:u.href});
    });
    req.setTimeout(30000,()=>req.destroy(new Error('upstream timeout')));
    req.on('error',reject);
  });
}
const segKey=(url,headers)=>url+'|'+JSON.stringify(headers||{});
function segStore(key,buf,ct){
  if(buf.length>8*1024*1024)return;
  const old=segCache.get(key);if(old)segCacheBytes-=old.buf.length;
  segCache.set(key,{buf,ct,t:Date.now()});segCacheBytes+=buf.length;
  while(segCacheBytes>192*1024*1024&&segCache.size){const k0=segCache.keys().next().value;segCacheBytes-=segCache.get(k0).buf.length;segCache.delete(k0)}
}
const segReg=new Map(),headersReg=new Map();
function regHeaders(headers){const h=crypto.createHash('md5').update(JSON.stringify(headers||{})).digest('hex').slice(0,12);
  headersReg.set(h,headers||{});return h}
function rewritePlaylist(text,base,headers){
  // 分片改短URL /seg/<tok>/<idx>：原长URL播放列表可达800KB，手机下载+解析拖慢起播
  const tok=crypto.createHash('md5').update(base+JSON.stringify(headers||{})).digest('hex').slice(0,12);
  const hh=regHeaders(headers);
  const wrap=u=>'/proxy?u='+encodeURIComponent(new URL(u,base).href)+'&h='+hh;
  const segs=[];let idx=0;
  const out=text.split('\n').map(l=>{l=l.trim();if(!l)return l;
    if(l.startsWith('#'))return l.replace(/URI="([^"]+)"/g,(m,u)=>'URI="'+wrap(u)+'"');
    segs.push(new URL(l,base).href);return '/seg/'+tok+'/'+(idx++)}).join('\n');
  segReg.set(tok,{segs,headers:headers||{},t:Date.now()});
  if(segReg.size>500){const k0=segReg.keys().next().value;segReg.delete(k0)}
  return out;
}
function sendPlaylist(req,res,text){
  const buf=Buffer.from(text);
  if(/gzip/.test(req.headers['accept-encoding']||'')){
    const gz=zlib.gzipSync(buf);
    res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl','Content-Encoding':'gzip','Content-Length':gz.length});
    return res.end(gz);
  }
  res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl','Content-Length':buf.length});
  return res.end(buf);
}
const plDiskDir=path.join(DATA,'playlist-cache');fs.mkdirSync(plDiskDir,{recursive:true});
async function fetchPlaylist(url,headers,epKey){
  if(epKey){const eh=plByEp.get(epKey);if(eh&&Date.now()-eh.t<600000)return eh}
  const k=segKey(url,headers),hit=playlistCache.get(k);
  if(hit&&Date.now()-hit.t<600000&&epKey)plByEp.set(epKey,hit);
  if(hit&&Date.now()-hit.t<600000)return hit;
  try{const f=path.join(plDiskDir,crypto.createHash('md5').update(k).digest('hex')+'.json');
    const d=JSON.parse(fs.readFileSync(f,'utf8'));
    if(Date.now()-d.t<86400000){const v={text:rewritePlaylist(d.raw,d.base,headers),raw:d.raw,base:d.base,t:d.t};
      playlistCache.set(k,v);return v}}catch{}
  if(playlistInflight.has(k))return playlistInflight.get(k);
  const p=fetchPlaylistInner(url,headers,k).then(v=>{if(epKey)plByEp.set(epKey,v);return v});
  playlistInflight.set(k,p);
  try{return await p}finally{playlistInflight.delete(k)}
}
async function fetchPlaylistInner(url,headers,k){
  const{res,finalUrl}=await upstreamGet(url,headers,null,5,true);
  if(res.statusCode>=400){res.resume();throw new Error('upstream '+res.statusCode)}
  const chunks=[];for await(const c of res)chunks.push(c);
  let buf=Buffer.concat(chunks);
  if(/gzip/.test(res.headers['content-encoding']||''))buf=zlib.gunzipSync(buf);
  const raw=buf.toString();
  const v={text:rewritePlaylist(raw,finalUrl,headers),raw,base:finalUrl,t:Date.now()};
  playlistCache.set(k,v);
  try{fs.writeFileSync(path.join(plDiskDir,crypto.createHash('md5').update(k).digest('hex')+'.json'),
    JSON.stringify({raw,base:finalUrl,t:v.t}))}catch{}
  if(playlistCache.size>200)playlistCache.delete(playlistCache.keys().next().value);
  return v;
}
const isM3u8=(url,ct)=>/mpegurl|m3u8/i.test(ct||'')||/\.m3u8(\?|$)/i.test(url);
async function prefetchSeg(url,headers){
  const k=segKey(url,headers);
  if(segCache.has(k))return;
  try{
    const{res}=await upstreamGet(url,headers);
    if(res.statusCode!==200){res.resume();return}
    const chunks=[];let n=0;
    for await(const c of res){chunks.push(c);n+=c.length;if(n>8*1024*1024){res.destroy();return}}
    segStore(k,Buffer.concat(chunks),res.headers['content-type']||'video/mp2t');
  }catch{}
}
// 预取一集：解析地址 + m3u8 + 前2个分片，换集/起播直接命中
const prefetching=new Set();
async function prefetchEpisode(info,segN=3){
  const k=JSON.stringify(info);
  if(prefetching.has(k))return;prefetching.add(k);
  try{
    const reg=await resolvePlay(info);
    if(isM3u8(reg.url,'')){
      const pl=await fetchPlaylist(reg.url,reg.headers,k);
      const segs=pl.raw.split('\n').map(l=>l.trim()).filter(l=>l&&!l.startsWith('#')).slice(0,segN);
      if(segs.length)await prefetchSeg(new URL(segs[0],pl.base).href,reg.headers);
      for(const u of segs.slice(1))prefetchSeg(new URL(u,pl.base).href,reg.headers);
    }
  }catch(e){console.log('prefetch fail',info.k,e.message)}
  finally{setTimeout(()=>prefetching.delete(k),60000)}
}
// 详情/集列表：前3集都预取(续播常不是第1集)，第1集3分片、后2集各首分片，错开启动
function prefetchEps(eps){
  eps.slice(0,3).forEach((e,i)=>setTimeout(()=>prefetchEpisode(unb64(e.Id.slice(2)),i===0?3:1),i*700));
}
// 列表页：前3个标题提前预取首集播放列表+首分片，海报点进去已热
const titlePrefetchAt=new Map();
function prefetchTitles(s,vods){
  (vods||[]).slice(0,3).forEach((v,i)=>{
    const key=s.src+'|'+s.key+'|'+v.vod_id;
    if(Date.now()-(titlePrefetchAt.get(key)||0)<600000)return;
    titlePrefetchAt.set(key,Date.now());
    setTimeout(async()=>{try{const d=await detailSafe(s,v.vod_id);if(!d)return;
      const eps=episodes(s,v.vod_id,d);if(eps.length)prefetchEpisode(unb64(eps[0].Id.slice(2)),1)}catch{}},i*900);
  });
}
// 当前集播放时预取下两集
async function prefetchNext(info){
  try{
    const s=SITES.find(x=>x.src===info.s&&x.key===info.k);if(!s)return;
    const d=await detailSafe(s,info.id);if(!d)return;
    const eps=episodes(s,info.id,d,info.flag);
    const idx=eps.findIndex(e=>unb64(e.Id.slice(2)).pid===info.pid);
    if(idx<0)return;
    for(const e of eps.slice(idx+1,idx+3))prefetchEpisode(unb64(e.Id.slice(2)));
  }catch{}
}
async function proxyFetch(res,url,headers,range,req,epKey){
  // Rex 对分片先 HEAD 探测：只回头不下载整片，避免和正式 GET 抢带宽
  if(req&&req.method==='HEAD'){
    const hit=segCache.get(segKey(url,headers));
    if(hit){res.writeHead(200,{'Content-Type':hit.ct,'Content-Length':hit.buf.length,'Accept-Ranges':'bytes'});return res.end()}
    if(isM3u8(url,'')){res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl'});return res.end()}
    try{
      const u2=new URL(url);const lib=u2.protocol==='https:'?https:http;
      const hr=await new Promise((resolve,reject)=>{
        const r=lib.request(u2,{method:'HEAD',agent:AGENTS[u2.protocol.slice(0,-1)],headers:{'User-Agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',Accept:'*/*',...headers}},resolve);
        r.setTimeout(8000,()=>r.destroy(new Error('head timeout')));r.on('error',reject);r.end();
      });
      hr.resume();
      const out={'Content-Type':hr.headers['content-type']||'video/mp2t','Accept-Ranges':'bytes'};
      if(hr.headers['content-length'])out['Content-Length']=hr.headers['content-length'];
      res.writeHead(hr.statusCode>=400?hr.statusCode:200,out);return res.end();
    }catch(e){res.writeHead(200,{'Content-Type':'video/mp2t','Accept-Ranges':'bytes'});return res.end()}
  }
  const t0=Date.now();
  if(!range){
    const hit=segCache.get(segKey(url,headers));
    if(hit&&Date.now()-hit.t<600000){
      res.writeHead(200,{'Content-Type':hit.ct,'Content-Length':hit.buf.length,'Accept-Ranges':'bytes'});
      return res.end(hit.buf);
    }
  }
  if(isM3u8(url,'')&&!range){
    try{
      const pl=await fetchPlaylist(url,headers,epKey);
      console.log('playlist',(Date.now()-t0)+'ms',pl.text.length+'B');
      return sendPlaylist(req||{headers:{}},res,pl.text);
    }catch(e){console.log('proxy playlist fail',(Date.now()-t0)+'ms',e.message);res.writeHead(502,{'Content-Type':'text/plain'});return res.end('upstream fail')}
  }
  let up;
  try{up=await upstreamGet(url,headers,range)}
  catch(e){console.log('proxy upstream fail',(Date.now()-t0)+'ms',e.message);res.writeHead(502,{'Content-Type':'text/plain'});return res.end('upstream fail')}
  const{res:ures,finalUrl}=up;
  const ct=ures.headers['content-type']||'';
  if(ures.statusCode>=400){console.log('proxy upstream',ures.statusCode,url.slice(0,120));ures.resume();res.writeHead(ures.statusCode,{'Content-Type':'text/plain'});return res.end('upstream '+ures.statusCode)}
  if(isM3u8(finalUrl,ct)){
    const chunks=[];for await(const c of ures)chunks.push(c);
    const raw=Buffer.concat(chunks).toString();
    const text=rewritePlaylist(raw,finalUrl,headers);
    playlistCache.set(segKey(url,headers),{text,raw,base:finalUrl,t:Date.now()});
    console.log('playlist',(Date.now()-t0)+'ms',text.length+'B');
    return sendPlaylist(req||{headers:{}},res,text);
  }
  const out={'Content-Type':ct||'video/mp2t','Accept-Ranges':'bytes'};
  if(ures.headers['content-length'])out['Content-Length']=ures.headers['content-length'];
  if(ures.headers['content-range'])out['Content-Range']=ures.headers['content-range'];
  res.writeHead(ures.statusCode,out);
  // 流式转发不缓冲；无Range的完整分片顺带入缓存
  const cacheIt=!range&&ures.statusCode===200;
  const chunks=[];let n=0;
  ures.on('data',c=>{if(cacheIt&&n<=8*1024*1024){chunks.push(c);n+=c.length}if(!res.write(c))ures.pause()});
  res.on('drain',()=>ures.resume());
  ures.on('end',()=>{if(cacheIt&&n<=8*1024*1024)segStore(segKey(url,headers),Buffer.concat(chunks),ct||'video/mp2t');console.log('seg',(Date.now()-t0)+'ms',n+'B');res.end()});
  ures.on('error',()=>res.end());
  res.on('close',()=>ures.destroy());
}
const server=http.createServer(async(req,res)=>{try{req.socket.setNoDelay(true)}catch{}
  const u=new URL(req.url,'http://x');let p=u.pathname.replace(/^\/emby/,'');
  if(!p.includes('/Images/')&&p!=='/proxy'&&!p.startsWith('/stream/')&&!/^\/videos\//i.test(p))
    console.log('req',req.method,p,u.searchParams.get('ParentId')?'ParentId='+u.searchParams.get('ParentId').slice(0,30):'',u.searchParams.get('IncludeItemTypes')||'');
  try{
    if(p==='/healthz')return json(res,200,{ok:true,version:'1.0.0',sites:SITES.length});
    if(p==='/System/Info/Public')return json(res,200,{ServerName:'CatvodEmby',Version:'1.0.0',Id:'catvodemby'});
    if(p==='/Users/AuthenticateByName'&&req.method==='POST'){
      const b=await readBody(req);
      if(b.Username===USER&&(b.Pw===PASS||b.Password===PASS))
        return json(res,200,{User:{Id:'admin',Name:USER},AccessToken:TOKEN,ServerId:'catvodemby'});
      return json(res,401,{error:'bad login'});
    }
    // Rex 拉图不带 token，图片接口免鉴权（同 RexEmby 补丁经验）
    if(!authed(req)&&!p.startsWith('/proxy')&&!p.startsWith('/seg/')&&!p.startsWith('/stream')&&!/^\/videos\//i.test(p)&&!/^\/Items\/[^/]+\/Images\//.test(p))return json(res,401,{error:'unauthorized'});
    if(p==='/proxy'){
      const hp=u.searchParams.get('h')||'{}';
      const hdrs=hp.startsWith('{')?JSON.parse(hp):(headersReg.get(hp)||{});
      return await proxyFetch(res,u.searchParams.get('u'),hdrs,req.headers.range,req);
    }
    const segM=p.match(/^\/seg\/([a-f0-9]+)\/(\d+)$/);
    if(segM){
      const reg=segReg.get(segM[1]);const segUrl=reg&&reg.segs[Number(segM[2])];
      if(!segUrl)return json(res,404,{error:'seg expired'});
      return await proxyFetch(res,segUrl,reg.headers,req.headers.range,req);
    }
    if(p.startsWith('/stream/')){
      const reg=playReg.get(p.slice(8));
      if(!reg)return json(res,404,{error:'expired'});
      return await proxyFetch(res,reg.url,reg.headers,req.headers.range,req,reg.info?JSON.stringify(reg.info):null);
    }

    const vidM=p.match(/^\/videos\/([^/]+)\/stream(?:\.[a-z0-9]+)?$/i);
    if(vidM){
      const itemId=decodeURIComponent(vidM[1]);
      let info;
      try{info=unb64(itemId.slice(2))}catch{return json(res,404,{error:'bad id'})}
      if(itemId.startsWith('v-')){
        const s=SITES.find(x=>x.src===info.s&&x.key===info.k);
        const d=await detail(s,info.id);const eps=d?episodes(s,info.id,d):[];
        if(!eps.length)throw new Error('no episodes');
        info=unb64(eps[0].Id.slice(2));
      }
      prefetchNext(info);
      const reg=await resolvePlay(info);
      return await proxyFetch(res,reg.url,reg.headers,req.headers.range,req,JSON.stringify(info));
    }
    if(p==='/Users/admin'||p==='/Users/Me')
      return json(res,200,{Id:'admin',Name:USER,ServerId:'catvodemby',Policy:{IsAdministrator:true}});
    if(p==='/Users/admin/Items/Resume'||p==='/Users/admin/Items/Latest')
      return json(res,200,{Items:[],TotalRecordCount:0});
    if(p==='/Users/admin/Views'){
      const items=[];
      await Promise.all(SITES.map(s=>Promise.race([libCover(s),new Promise(r=>setTimeout(r,6000))]).catch(()=>null)));
      for(const s of SITES){
        const pic=pics.get(libId(s));
        items.push({Id:libId(s),Name:cleanName(s.name),Type:'CollectionFolder',CollectionType:'movies',IsFolder:true,
          ImageTags:{Primary:imgTag(pic||libId(s)),Thumb:imgTag('t'+libId(s))},
          BackdropImageTags:[imgTag('b'+libId(s))],PrimaryImageAspectRatio:0.66});
      }
      items.push({Id:'lib-favorites',Name:'我的收藏',Type:'CollectionFolder',CollectionType:'movies',IsFolder:true,ImageTags:{Primary:imgTag('lib-favorites'),Thumb:imgTag('tlib-favorites')},BackdropImageTags:[imgTag('blib-favorites')],PrimaryImageAspectRatio:0.66});
      items.push({Id:'lib-playlists',Name:'播放列表',Type:'CollectionFolder',CollectionType:'playlists',IsFolder:true,ImageTags:{Primary:imgTag('lib-playlists'),Thumb:imgTag('tlib-playlists')},BackdropImageTags:[imgTag('blib-playlists')],PrimaryImageAspectRatio:0.66});
      return json(res,200,{Items:items,TotalRecordCount:items.length});
    }
    const imgM=p.match(/^\/Items\/([^/]+)\/Images\/(Primary|Thumb|Backdrop)/);
    if(imgM){
      const pic=await resolvePic(decodeURIComponent(imgM[1]));
      if(!pic){console.log('img 404',imgM[1].slice(0,40));return json(res,404,{error:'no image'})}
      try{
        const{buf,ct}=await fetchPic(pic);
        console.log('img 200',imgM[1].slice(0,40),buf.length);
        res.writeHead(200,{'Content-Type':/^image\//.test(ct)?ct:'image/jpeg','Content-Length':buf.length,'Cache-Control':'public,max-age=86400'});return res.end(buf);
      }catch(e){console.log('img 502',imgM[1].slice(0,40),e.message);return json(res,502,{error:e.message})}
    }
    const favM=p.match(/^\/Users\/admin\/FavoriteItems\/([^/]+)$/);
    if(favM){
      if(req.method==='POST'){userdata.favorites[favM[1]]=true;saveUser()}
      if(req.method==='DELETE'){delete userdata.favorites[favM[1]];saveUser()}
      return json(res,200,{IsFavorite:!!userdata.favorites[favM[1]]});
    }
    if(p==='/Playlists'&&req.method==='POST'){
      const b=await readBody(req);const id='pl-'+Date.now();
      userdata.playlists[id]={name:b.Name||'歌单',items:b.Ids||[]};saveUser();
      return json(res,200,{Id:id});
    }
    const plM=p.match(/^\/Playlists\/([^/]+)(\/Items)?$/);
    if(plM){
      const pl=userdata.playlists[plM[1]];
      if(req.method==='DELETE'){delete userdata.playlists[plM[1]];saveUser();return json(res,204,{})}
      if(pl&&req.method==='POST'){const b=await readBody(req);pl.items.push(...(b.Ids||[]));saveUser();return json(res,204,{})}
      if(pl)return json(res,200,{Items:pl.items.map(id=>({Id:id,Name:'收藏',Type:'Series',IsFolder:true})),TotalRecordCount:pl.items.length});
    }
    const showsM=p.match(/^\/Shows\/([^/]+)\/(Seasons|Episodes)$/);
    if(showsM){
      const info=unb64(showsM[1].slice(2));const s=SITES.find(x=>x.src===info.s&&x.key===info.k);
      if(!s)return json(res,404,{error:'no site'});
      const d=await detailSafe(s,info.id);if(!d)return json(res,200,{Items:[],TotalRecordCount:0});
      let items;
      if(showsM[2]==='Seasons')items=seasons(s,info.id,d);
      else{
        let flag=null;const sid=u.searchParams.get('SeasonId')||u.searchParams.get('seasonId');
        if(sid&&sid.startsWith('season-')){try{flag=unb64(sid.slice(7)).flag}catch{}}
        items=episodes(s,info.id,d,flag);
      }
      if(showsM[2]==='Episodes'&&items.length)prefetchEps(items);
      return json(res,200,{Items:items,TotalRecordCount:items.length});
    }
    if(/^\/Items\/[^/]+\/Similar$/.test(p)||/^\/Users\/admin\/Items\/[^/]+\/Similar$/.test(p))
      return json(res,200,{Items:[],TotalRecordCount:0});
    const pbM=p.match(/^\/Items\/([^/]+)\/PlaybackInfo$/);
    if(pbM){
      let info=unb64(pbM[1].slice(2));
      let s=SITES.find(x=>x.src===info.s&&x.key===info.k);
      if(pbM[1].startsWith('v-')){ // 详情页直接播放：取第一集
        const d=await detail(s,info.id);const eps=d?episodes(s,info.id,d):[];
        if(!eps.length)throw new Error('no episodes');
        info=unb64(eps[0].Id.slice(2));s=SITES.find(x=>x.src===info.s&&x.key===info.k);
      }
      // 快速返回：解析最多等700ms，超时先回stream地址，解析在后台继续（inflight共享）
      prefetchEpisode(info);prefetchNext(info);
      let reg=null;
      try{reg=await Promise.race([resolvePlay(info),new Promise(r=>setTimeout(()=>r(null),700))])}catch(e){console.log('playbackinfo resolve fail',e.message)}
      const j={url:reg?reg.url:''};
      const tok=crypto.randomBytes(8).toString('hex');
      if(!reg){resolvePlay(info).then(r=>playReg.set(tok,{...r,info})).catch(()=>{})}
      if(reg)playReg.set(tok,{...reg,info});
      setTimeout(()=>playReg.delete(tok),3600000);
      return json(res,200,{MediaSources:[{Id:pbM[1],Name:'play',Protocol:'Http',Path:'/stream/'+tok,
        SupportsDirectPlay:true,SupportsDirectStream:true,DirectStreamUrl:'/videos/'+pbM[1]+'/stream',Container:/\.mp4/i.test(j.url)?'mp4':'m3u8'}],PlaySessionId:tok});
    }
    if(p==='/Users/admin/Items'||p==='/Items'){
      const parent=u.searchParams.get('ParentId'),album=u.searchParams.get('AlbumIds');
      const filters=u.searchParams.get('Filters')||'',search=u.searchParams.get('SearchTerm');
      let items=[];
      if(filters.includes('IsFavorite')||parent==='lib-favorites'){
        for(const id of Object.keys(userdata.favorites)){
          try{const info=unb64(id.slice(2));const s=SITES.find(x=>x.src===info.s&&x.key===info.k);
            const d=await detail(s,info.id);if(d)items.push(vodItem(s,{vod_id:info.id,...d}));
          }catch{}
        }
      }else if(parent==='lib-playlists'){
        items=Object.entries(userdata.playlists).map(([id,pl])=>({Id:id,Name:pl.name,Type:'Playlist',IsFolder:true}));
        items.unshift({Id:'rx-favorites',Name:'我的收藏',Type:'Playlist',IsFolder:true});
      }else if(album){
        const info=unb64(album.slice(2));const s=SITES.find(x=>x.src===info.s&&x.key===info.k);
        const d=await detailSafe(s,info.id);items=d?episodes(s,info.id,d):[];
      }else if(parent&&parent.startsWith('lib-')){
        const s=siteByLib(parent);if(!s)return json(res,404,{error:'no lib'});
        const h=await siteHome(s);
        for(const c of (h.class||[])){
          const fid='f-'+b64({s:s.src,k:s.key,tid:String(c.type_id)});
          items.push({Id:fid,Name:c.type_name,Type:'Folder',IsFolder:true,ParentId:parent,PrimaryImageAspectRatio:0.66,
            ImageTags:{Primary:imgTag(pics.get(fid)||fid),Thumb:imgTag('t'+fid)},BackdropImageTags:[imgTag('b'+fid)]});
        }
        // 分类封面后台预热（取分类内首片），不阻塞列表
        for(const it of items)resolvePic(it.Id).catch(()=>null);
        const lst=await siteList(s);
        prefetchTitles(s,lst);
        items.push(...lst.map(v=>vodItem(s,v)));
      }else if(parent&&parent.startsWith('f-')){
        const info=unb64(parent.slice(2));const s=SITES.find(x=>x.src===info.s&&x.key===info.k);
        const j=await spider(s,'category',{id:info.tid,page:1});
        prefetchTitles(s,j.list||[]);
        items=(j.list||[]).map(v=>vodItem(s,v));
      }else if(parent&&parent.startsWith('season-')){
        const info=unb64(parent.slice(7));const s=SITES.find(x=>x.src===info.s&&x.key===info.k);
        const d=await detailSafe(s,info.id);items=d?episodes(s,info.id,d,info.flag):[];
      }else if(parent&&parent.startsWith('v-')){
        const info=unb64(parent.slice(2));const s=SITES.find(x=>x.src===info.s&&x.key===info.k);
        const d=await detailSafe(s,info.id);
        const types0=u.searchParams.get('IncludeItemTypes')||'';
        items=!d?[]:(types0.includes('Season')&&!types0.includes('Episode')?seasons(s,info.id,d):episodes(s,info.id,d));
      }else if(search){
        for(const s of SITES.slice(0,20)){
          try{const j=await spider(s,'search',{wd:search,keyword:search},15000);
            items.push(...(j.list||[]).slice(0,10).map(v=>vodItem(s,v)))}catch{}
        }
      }
      if(!items.length&&!parent&&!album&&!search&&!filters){
        items=SITES.map(s=>({Id:libId(s),Name:cleanName(s.name),Type:'CollectionFolder',CollectionType:'movies',IsFolder:true,PrimaryImageAspectRatio:0.66,
          ImageTags:{Primary:imgTag(pics.get(libId(s))||libId(s)),Thumb:imgTag('t'+libId(s))},BackdropImageTags:[imgTag('b'+libId(s))]}));
      }
      const types=u.searchParams.get('IncludeItemTypes');
      if(types&&!parent&&!album&&!search&&!filters&&(types.includes('Movie')||types.includes('Series'))){
        // Rex 首页推荐排：聚合各站首页片单
        const lists=await Promise.all(SITES.map(s=>Promise.race([
          siteList(s).then(l=>l.slice(0,3).map(v=>vodItem(s,v))).catch(()=>[]),
          new Promise(r=>setTimeout(()=>r([]),8000))])));
        items=lists.flat();
      }else if(types&&!parent&&!album)items=items.filter(i=>types.split(',').includes(i.Type));
      const limit=parseInt(u.searchParams.get('Limit'))||0;
      if(limit>0)items=items.slice(0,limit);
      return json(res,200,{Items:items,TotalRecordCount:items.length});
    }
    const itemM=p.match(/^\/Users\/admin\/Items\/([^/]+)$/)||p.match(/^\/Items\/([^/]+)$/);
    if(itemM){
      const id=itemM[1];
      if(id.startsWith('lib-')||id.startsWith('f-')){const s=siteByLib(id);
        return json(res,200,{Id:id,Name:s?cleanName(s.name):id,Type:id.startsWith('f-')?'Folder':'CollectionFolder',CollectionType:'movies',IsFolder:true,PrimaryImageAspectRatio:0.66,
          ImageTags:{Primary:imgTag(pics.get(id)||id),Thumb:imgTag('t'+id)},BackdropImageTags:[imgTag('b'+id)]});}
      if(id.startsWith('v-')){const info=unb64(id.slice(2));const s=SITES.find(x=>x.src===info.s&&x.key===info.k);
        const d=await detailSafe(s,info.id);if(!d)return json(res,200,{Id:id,Name:'',Type:'Series',IsFolder:true,ChildCount:0,ImageTags:{Primary:imgTag(id)},BackdropImageTags:[imgTag('b'+id)]});
        const item=vodItem(s,{vod_id:info.id,...d});item.Overview=d.vod_content||'';
        const _eps=episodes(s,info.id,d);if(_eps.length)prefetchEps(_eps);
        item.ChildCount=_eps.length;
        item.RecursiveItemCount=item.ChildCount;
        return json(res,200,item);}
      if(id.startsWith('season-')){const info=unb64(id.slice(7));
        return json(res,200,{Id:id,Name:info.flag||'线路',Type:'Season',IsFolder:true,
          SeriesId:'v-'+b64({s:info.s,k:info.k,id:info.id}),ParentId:'v-'+b64({s:info.s,k:info.k,id:info.id})});}
      if(id.startsWith('e-')){const info=unb64(id.slice(2));
        return json(res,200,{Id:id,Name:'播放',Type:'Episode',IsFolder:false,
          SeriesId:'v-'+b64({s:info.s,k:info.k,id:info.id}),ParentId:'v-'+b64({s:info.s,k:info.k,id:info.id}),
          SeasonId:'season-'+b64({s:info.s,k:info.k,id:info.id,flag:info.flag}),
          MediaSources:[{Id:id,Protocol:'Http',SupportsDirectPlay:true,SupportsDirectStream:true,Container:'m3u8'}]});}
      return json(res,200,{Id:id,Name:id,Type:'Folder',IsFolder:true});
    }
    if(p.startsWith('/Sessions/')||p.startsWith('/Users/admin/PlayedItems'))return json(res,204,{});
    return json(res,404,{error:'not found '+p});
  }catch(e){console.error(p,e.message);return json(res,500,{error:e.message})}
});
server.keepAliveTimeout=65000;server.headersTimeout=66000;
server.listen(PORT,'0.0.0.0',()=>console.log('catvod-emby',PORT,'sites',SITES.length));
