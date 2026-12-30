// Angel Live 直播 Emby 服务（独立端口 8099，与影视 8098 分离）
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto'),zlib=require('zlib');
const {Readable}=require('stream');
const {spawn}=require('child_process'),os=require('os');
const live=require('./live');
const ROOT=__dirname,DATA=path.join(ROOT,'data');
fs.mkdirSync(DATA,{recursive:true});
const PORT=8099,USER='admin';
let PASS=process.env.ADMIN_PASSWORD||'change-me';
try{PASS=fs.readFileSync(path.join(DATA,'password.txt'),'utf8').trim()||PASS}catch{}
const TOKEN=crypto.createHash('sha256').update(USER+PASS+'live').digest('hex').slice(0,32);
const pics=new Map(),playReg=new Map(),cache=new Map();
let userdata={favorites:{},playlists:{}};
try{userdata=JSON.parse(fs.readFileSync(path.join(DATA,'userdata.json'),'utf8'))}catch{}
const saveUser=()=>fs.writeFileSync(path.join(DATA,'userdata.json'),JSON.stringify(userdata));
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
const unb64=s=>JSON.parse(Buffer.from(s,'base64url').toString());
const imgTag=s=>'lv2'+crypto.createHash('md5').update(String(s)).digest('hex').slice(0,10);
const normPic=p=>{if(!p)return null;p=String(p).trim();if(p.startsWith('//'))p='https:'+p;return /^https?:\/\//i.test(p)?p:null};
live.init();

const inflight=new Map();
async function cached(key,ttl,fn){
  const hit=cache.get(key);
  if(hit&&Date.now()-hit.t<(hit.err?30000:ttl)){if(hit.err)throw hit.err;return hit.v}
  if(inflight.has(key))return inflight.get(key);
  const p=(async()=>{try{const v=await fn();cache.set(key,{t:Date.now(),v});return v}
    catch(e){cache.set(key,{t:Date.now(),err:e});throw e}finally{inflight.delete(key)}})();
  inflight.set(key,p);return p;
}
const pluginOf=id=>{const e=live.get(id);if(!e)throw new Error('plugin not loaded '+id);return e.plugin};
const catsOf=id=>cached('cats'+id,600000,()=>pluginOf(id).getCategories({}));
async function roomsOf(id,leaf,parentId){
  // 抖音 leaf.parentId 是 partition_type(游戏=1/娱乐=4)，不能传父分类id(竞技=2/单机=3会空)；其他平台 leaf.parentId 即父分类id，虎牙为空回退父分类id
  const eff=String((leaf&&leaf.parentId)||parentId||'');
  return cached('rooms'+id+leaf.id+eff,180000,
    ()=>pluginOf(id).getRooms({id:String(leaf.id),parentId:eff,page:1,category:leaf}));
}
const pad4=i=>String(i).padStart(4,'0');
function popularity(r){
  const s=String(r.liveWatchedCount??'').replace(/,/g,'').trim();
  const m=s.match(/^([\d.]+)\s*(万|w|亿)?$/i);
  if(!m)return null;
  let n=parseFloat(m[1]);
  if(m[2]==='万'||/^w$/i.test(m[2]||''))n*=10000;
  if(m[2]==='亿')n*=100000000;
  return isNaN(n)?null:n;
}
function roomsToItems(pid,rooms,rankBase=0){
  const list=(rooms||[]).map((r,i)=>({r,i,pop:popularity(r)}));
  if(list.some(x=>x.pop!==null))list.sort((a,b)=>((b.pop??-1)-(a.pop??-1))||a.i-b.i);
  return list.map((x,rank)=>roomItem(pid,x.r,rankBase+rank));
}
function roomItem(pid,r,rank){
  const cover=normPic(r.roomCover)||normPic(r.userHeadImg);
  const info={p:pid,roomId:String(r.roomId),userId:r.userId?String(r.userId):'',cover,
    title:r.roomTitle||r.userName||'',user:r.userName||''};
  const id='lr-'+b64(info);
  if(cover)pics.set(id,cover);
  const name=(r.userName?r.userName+' · ':'')+(r.roomTitle||'');
  return{Id:id,Name:name,SortName:rank!==undefined?pad4(rank)+' '+name:name,Type:'Movie',IsFolder:false,
    ParentId:'lib-live-'+pid,Overview:(r.liveWatchedCount?('人气 '+r.liveWatchedCount+' · '):'')+(r.roomTitle||''),
    ImageTags:{Primary:imgTag(cover||id),Thumb:imgTag('t'+(cover||id))},
    BackdropImageTags:[imgTag('b'+(cover||id))],PrimaryImageAspectRatio:1.78,
    MediaType:'Video',LocationType:'FileSystem',CanDelete:false,CanDownload:false,
    MediaSources:[{Id:id,Name:'直播',Protocol:'Http',SupportsDirectPlay:true,SupportsDirectStream:true,Container:'m3u8'}],
    UserData:{IsFavorite:!!userdata.favorites[id]}};
}
function catFolder(pid,cat,parentId,isLeaf,rank){
  const info={p:pid,leaf:isLeaf?cat:null,catId:String(cat.id),parentId:String(parentId||''),
    title:cat.title,icon:normPic(cat.icon)};
  const id='lc-'+b64(info);
  if(info.icon)pics.set(id,info.icon);
  return{Id:id,Name:cat.title,SortName:rank!==undefined?pad4(rank)+' '+cat.title:cat.title,Type:'Folder',IsFolder:true,ParentId:parentId&&isLeaf?'lc-'+b64({p:pid,leaf:null,catId:String(parentId),parentId:'',title:'',icon:null}):'lib-live-'+pid,
    PrimaryImageAspectRatio:1.78,
    ImageTags:{Primary:imgTag(info.icon||id),Thumb:imgTag('t'+id)},BackdropImageTags:[imgTag('b'+id)]};
}
async function libItems(pid){
  const cats=await catsOf(pid);
  const items=cats.map((c,i)=>catFolder(pid,c,'',false,i));
  // 首页附热门房间：第一个叶子分类的房间（排在大分类文件夹之后，按人气降序）
  try{
    const first=cats.find(c=>(c.subList||[]).length)||cats[0];
    const leaf=(first.subList||[])[0]||first;
    const rooms=await roomsOf(pid,leaf,first.id);
    items.push(...roomsToItems(pid,(rooms||[]).slice(0,60),1000));
    const cover=normPic((rooms||[]).find(r=>normPic(r.roomCover))?.roomCover);
    if(cover)pics.set('lib-live-'+pid,cover);
  }catch(e){console.error('live home rooms',pid,e.message)}
  // 分类封面后台预热
  (async()=>{for(const c of cats){await resolvePic(catFolder(pid,c,'',false).Id).catch(()=>null);await new Promise(r=>setTimeout(r,400))}})();
  return items;
}
async function catItems(info){
  const cats=await catsOf(info.p);
  if(!info.leaf){
    const cat=cats.find(c=>String(c.id)===info.catId);
    if(!cat)return[];
    const leaves=cat.subList||[];
    if(leaves.length>1){const folders=leaves.map((l,i)=>catFolder(info.p,l,cat.id,true,i));
      (async()=>{for(const f of folders){await resolvePic(f.Id).catch(()=>null);await new Promise(r=>setTimeout(r,250))}})();
      return folders}
    const leaf=leaves[0]||cat;
    const rooms=await roomsOf(info.p,leaf,cat.id);
    return roomsToItems(info.p,rooms);
  }
  const rooms=await roomsOf(info.p,info.leaf,info.parentId);
  return roomsToItems(info.p,rooms);
}
let picActive=0;const picQueue=[];
function leafCover(info){
  return new Promise(resolve=>{
    const run=async()=>{picActive++;
      try{const rooms=await roomsOf(info.p,info.leaf,info.parentId);
        resolve(normPic((rooms||[]).find(r=>normPic(r.roomCover))?.roomCover)||null)}
      catch{resolve(null)}
      finally{picActive--;const nxt=picQueue.shift();if(nxt)nxt()}};
    if(picActive<2)run();else picQueue.push(run);
  });
}
async function resolvePic(id){
  if(pics.has(id))return pics.get(id);
  let pic=null;
  try{
    if(id.startsWith('lib-live-')){
      const pid=id.slice(9);
      const cats=await catsOf(pid);
      const first=cats.find(c=>(c.subList||[]).length)||cats[0];
      const leaf=(first.subList||[])[0]||first;
      const rooms=await roomsOf(pid,leaf,first.id);
      pic=normPic((rooms||[]).find(r=>normPic(r.roomCover))?.roomCover);
    }else if(id.startsWith('lc-')){
      const info=unb64(id.slice(3));
      pic=info.icon;
      if(!pic&&info.leaf){
        // 叶子分类用自己第一间房的封面；并发限2串行排队防平台限流(抖音几十个叶子)
        pic=await leafCover(info);
        if(!pic)pic=pics.get('lib-live-'+info.p)||null;
      }else if(!pic){
        const items=await catItems(info);
        const room=items.find(i=>i.Id.startsWith('lr-'));
        if(room)pic=await resolvePic(room.Id);
        else if(items[0])pic=await resolvePic(items[0].Id);
      }
    }else if(id.startsWith('lr-')){
      pic=unb64(id.slice(3)).cover;
    }else if(id==='lib-favorites'||id==='lib-playlists'){
      const fid=Object.keys(userdata.favorites)[0];
      if(fid)pic=await resolvePic(fid);
    }
  }catch(e){console.error('resolvePic',id.slice(0,30),e.message)}
  if(pic)pics.set(id,pic);
  return pic;
}
const isImageBuf=b=>b.length>100&&((b[0]===0xff&&b[1]===0xd8)||(b[0]===0x89&&b[1]===0x50)||(b[0]===0x47&&b[1]===0x49)||(b[0]===0x52&&b[1]===0x49)||(b[0]===0x42&&b[1]===0x4d));
async function fetchPic(pic){
  const UA='Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  for(const extra of[{Referer:new URL(pic).origin+'/'},{}]){
    try{
      const r=await fetch(pic,{headers:{'User-Agent':UA,Accept:'image/*',...extra},signal:AbortSignal.timeout(15000)});
      if(!r.ok)continue;
      const buf=Buffer.from(await r.arrayBuffer());
      if(isImageBuf(buf))return{buf,ct:r.headers.get('content-type')||'image/jpeg'};
    }catch{}
  }
  throw new Error('pic fail');
}
function json(res,code,obj){const b=JSON.stringify(obj);res.writeHead(code,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(b)});res.end(b)}
function readBody(req){return new Promise(r=>{let d='';req.on('data',c=>d+=c);req.on('end',()=>{try{r(JSON.parse(d||'{}'))}catch{r({})}})})}
const authed=req=>{
  const h=req.headers['x-emby-token']||req.headers['x-mediabrowser-token']||'';
  const a=req.headers.authorization||'';
  const u=new URL(req.url,'http://x');
  return h===TOKEN||a.includes(TOKEN)||u.searchParams.get('api_key')===TOKEN;
};
async function proxyFetch(req,res,url,headers){
  const r=await fetch(url,{headers,signal:AbortSignal.timeout(30000),redirect:'follow'});
  const ct=r.headers.get('content-type')||'';
  if(/mpegurl/i.test(ct)||/\.m3u8(\?|$)/i.test(url)){
    let text=await r.text();const base=new URL(r.url);
    const wrap=u=>'/proxy?u='+encodeURIComponent(new URL(u,base).href)+'&h='+encodeURIComponent(JSON.stringify(headers));
    text=text.split('\n').map(l=>{l=l.trim();if(!l)return l;
      if(l.startsWith('#'))return l.replace(/URI="([^"]+)"/g,(m,u)=>'URI="'+wrap(u)+'"');
      return wrap(l)}).join('\n');
    res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl'});return res.end(text);
  }
  res.writeHead(r.status,{'Content-Type':ct||'video/x-flv','Accept-Ranges':'none'});
  if(!r.body)return res.end();
  const stream=Readable.fromWeb(r.body);
  req.on('close',()=>stream.destroy());
  stream.on('error',()=>{try{res.end()}catch{}});
  stream.pipe(res);
}

// FLV -> HLS 转封装（Rex/AVPlayer 不播 FLV 直播流）
const hlsJobs=new Map();
async function ensureRegUrl(reg){
  if(!reg.url&&reg.lazy){
    const q=await reg.lazy();reg.url=q.url;reg.headers={...(q.headers||{})};
    if(q.userAgent&&!Object.keys(reg.headers).some(k=>k.toLowerCase()==='user-agent'))reg.headers['User-Agent']=q.userAgent;
  }
  return reg;
}
async function hlsDir(tok,reg){
  let job=hlsJobs.get(tok);
  if(job){job.last=Date.now();
    const t1=Date.now();
    while(!fs.existsSync(path.join(job.dir,'index.m3u8'))){if(job.proc.exitCode!==null)throw new Error('ffmpeg exit');if(Date.now()-t1>20000)throw new Error('hls timeout');await new Promise(r=>setTimeout(r,100))}
    return job.dir}
  await ensureRegUrl(reg);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'livehls-'));
  const hdr=Object.entries(reg.headers||{}).map(([k,v])=>k+': '+v).join('\r\n');
  const args=['-hide_banner','-loglevel','error'];
  if(hdr)args.push('-headers',hdr+'\r\n');
  args.push('-i',reg.url,'-map','0:v','-map','0:a?','-c','copy','-bsf:a','aac_adtstoasc','-f','hls','-hls_time','1','-hls_init_time','0.5','-hls_list_size','6',
    '-hls_flags','delete_segments+independent_segments',
    '-hls_segment_filename',path.join(dir,'seg%05d.ts'),path.join(dir,'index.m3u8'));
  const proc=spawn('ffmpeg',args,{stdio:['ignore','ignore','pipe']});
  let err='';proc.stderr.on('data',d=>{err=(err+d).slice(-500)});
  job={dir,proc,last:Date.now()};
  hlsJobs.set(tok,job);
  proc.on('exit',()=>{console.log('hls exit',tok,err.slice(-200));hlsJobs.delete(tok);
    setTimeout(()=>fs.rm(dir,{recursive:true,force:true},()=>{}),30000)});
  const t0=Date.now();
  while(!fs.existsSync(path.join(dir,'index.m3u8'))){
    if(proc.exitCode!==null)throw new Error('ffmpeg exit: '+err.slice(-200));
    if(Date.now()-t0>20000)throw new Error('hls timeout');
    await new Promise(r=>setTimeout(r,100));
  }
  return dir;
}
setInterval(()=>{const now=Date.now();
  for(const [tok,job] of hlsJobs)if(now-job.last>90000){try{job.proc.kill('SIGKILL')}catch{}}
},30000);
// 详情页预热：提前取播放地址+启动转封装，点播放时直接复用
const prewarmAt=new Map();
async function buildReg(info){
  const plugin=pluginOf(info.p);
  let pb;try{pb=await plugin.getPlayback({roomId:info.roomId,userId:info.userId||null})}
  catch(e){await new Promise(r=>setTimeout(r,1200));pb=await plugin.getPlayback({roomId:info.roomId,userId:info.userId||null})}
  const qs=[];
  for(const line of pb||[])for(const q of (line.qualitys||[])){
    const lazy=!q.url&&q.requestContext&&typeof plugin.refreshPlayback==='function'
      ?()=>plugin.refreshPlayback({roomId:info.roomId,quality:q}):null;
    if(q.url||lazy)qs.push({q,lazy});
  }
  if(!qs.length)throw new Error('no play url');
  // 原生m3u8优先；FLV选<=4000码率档(原画分片太大手机缓冲慢)，无则最低档
  const m3=qs.filter(x=>/m3u8/i.test(x.q.liveCodeType||x.q.url||''));
  let pick;
  if(m3.length)pick=m3[0];
  else{const capped=qs.filter(x=>Number(x.q.qn||0)>0&&Number(x.q.qn)<=4000)
      .sort((a,b)=>Number(b.q.qn)-Number(a.q.qn));
    pick=capped[0]||qs.slice().sort((a,b)=>(Number(a.q.qn)||99999)-(Number(b.q.qn)||99999))[0]}
  const {q,lazy}=pick;
  const headers={...(q.headers||{})};
  if(q.userAgent&&!Object.keys(headers).some(k=>k.toLowerCase()==='user-agent'))headers['User-Agent']=q.userAgent;
  const tok=crypto.randomBytes(8).toString('hex');
  playReg.set(tok,{url:q.url||null,headers,lazy,qn:q.qn});
  setTimeout(()=>playReg.delete(tok),3600000);
  if(q.url&&!/\.m3u8(\?|$)/i.test(q.url))hlsDir(tok,playReg.get(tok)).catch(()=>{});
  return tok;
}
function prewarm(info,itemId){
  const now=Date.now();
  if(now-(prewarmAt.get(itemId)||0)<60000)return;
  prewarmAt.set(itemId,now);
  buildReg(info).then(tok=>{playReg.set('item:'+itemId,tok);playReg.set('itemAt:'+itemId,now);
    console.log('prewarm',info.p,'qn',playReg.get(tok)?.qn)}).catch(e=>console.log('prewarm fail',info.p,e.message));
}
const server=http.createServer(async(req,res)=>{try{req.socket.setNoDelay(true)}catch{}
  const u=new URL(req.url,'http://x');let p=u.pathname.replace(/^\/emby/,'');
  if(!p.includes('/Images/'))console.log('req',req.method,p.slice(0,80),u.searchParams.get('ParentId')?'ParentId='+u.searchParams.get('ParentId').slice(0,40):'',u.searchParams.get('IncludeItemTypes')||'');
  try{
    if(p==='/healthz')return json(res,200,{ok:true,version:'1.0.0',
      platforms:live.PLATFORMS.map(x=>({id:x.id,name:x.name,version:live.get(x.id)?.version||null}))});
    if(p==='/System/Info/Public')return json(res,200,{ServerName:'LiveEmby',Version:'1.0.0',Id:'liveemby'});
    if(p==='/Users/AuthenticateByName'&&req.method==='POST'){
      const b=await readBody(req);
      if(b.Username===USER&&(b.Pw===PASS||b.Password===PASS))
        return json(res,200,{User:{Id:'admin',Name:USER},AccessToken:TOKEN,ServerId:'liveemby'});
      return json(res,401,{error:'bad login'});
    }
    if(!authed(req)&&!p.startsWith('/proxy')&&!p.startsWith('/stream')&&!p.startsWith('/videos/')&&!p.startsWith('/hls/')&&!/^\/Items\/[^/]+\/Images\//.test(p))
      return json(res,401,{error:'unauthorized'});
    if(p==='/proxy')return await proxyFetch(req,res,u.searchParams.get('u'),JSON.parse(u.searchParams.get('h')||'{}'));

    const hlsM=p.match(/^\/hls\/([a-f0-9]+)\/([\w.-]+)$/);
    if(hlsM){
      const reg=playReg.get(hlsM[1]);
      if(!reg)return json(res,404,{error:'expired'});
      const dir=await hlsDir(hlsM[1],reg);
      const file=path.join(dir,path.basename(hlsM[2]));
      if(!fs.existsSync(file))return json(res,404,{error:'no seg'});
      const ct=file.endsWith('.m3u8')?'application/vnd.apple.mpegurl':'video/mp2t';
      const t0=Date.now(),sz=fs.statSync(file).size;
      res.on('finish',()=>console.log('hls-seg',path.basename(file),sz+'B',(Date.now()-t0)+'ms'));
      res.writeHead(200,{'Content-Type':ct,'Content-Length':sz,'Cache-Control':'no-cache'});
      return fs.createReadStream(file).pipe(res);
    }
    if(p.startsWith('/stream/')){
      const reg=playReg.get(p.slice(8));
      if(!reg)return json(res,404,{error:'expired'});
      if(!reg.url&&reg.lazy){
        const q=await reg.lazy();
        reg.url=q.url;reg.headers={...(q.headers||{})};
        if(q.userAgent&&!Object.keys(reg.headers).some(k=>k.toLowerCase()==='user-agent'))reg.headers['User-Agent']=q.userAgent;
      }
      return await proxyFetch(req,res,reg.url,reg.headers);
    }
    const vidM=p.match(/^\/videos\/([^/]+)\/stream/);
    if(vidM){
      const msId=u.searchParams.get('MediaSourceId')||playReg.get('item:'+decodeURIComponent(vidM[1]));
      let reg=msId?playReg.get(msId):null;
      if(!reg){
        const info=unb64(decodeURIComponent(vidM[1]).slice(3));
        const pb=await pluginOf(info.p).getPlayback({roomId:info.roomId,userId:info.userId||null});
        const qs=(pb||[]).flatMap(l=>l.qualitys||[]).filter(q=>q.url);
        qs.sort((a,b)=>(/m3u8/i.test(a.liveCodeType||a.url)?0:1)-(/m3u8/i.test(b.liveCodeType||b.url)?0:1));
        if(!qs.length)throw new Error('no play url');
        const q=qs[0];const headers={...(q.headers||{})};
        if(q.userAgent&&!Object.keys(headers).some(k=>k.toLowerCase()==='user-agent'))headers['User-Agent']=q.userAgent;
        reg={url:q.url,headers};
      }
      if(!reg.url&&reg.lazy){
        const q=await reg.lazy();reg.url=q.url;reg.headers={...(q.headers||{})};
        if(q.userAgent&&!Object.keys(reg.headers).some(k=>k.toLowerCase()==='user-agent'))reg.headers['User-Agent']=q.userAgent;
      }
      if(reg.url&&!/\.m3u8(\?|$)/i.test(reg.url)&&!/mpegurl/i.test(reg.url)){
        // FLV 直播流 Rex 不播：转封装 HLS
        let tok=msId&&playReg.get(msId)===reg?msId:null;
        if(!tok){tok=crypto.randomBytes(8).toString('hex');playReg.set(tok,reg);setTimeout(()=>playReg.delete(tok),3600000)}
        const dir=await hlsDir(tok,reg);
        let text=fs.readFileSync(path.join(dir,'index.m3u8'),'utf8');
        text=text.split('\n').map(l=>l.trim()&&!l.startsWith('#')?'/hls/'+tok+'/'+l.trim():l).join('\n');
        if(/gzip/.test(req.headers['accept-encoding']||'')){const gz=zlib.gzipSync(text);
          res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl','Content-Encoding':'gzip','Content-Length':gz.length,'Cache-Control':'no-cache'});
          return res.end(gz)}
        res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl','Cache-Control':'no-cache'});
        return res.end(text);
      }
      return await proxyFetch(req,res,reg.url,reg.headers);
    }
    if(p==='/Users/admin'||p==='/Users/Me')
      return json(res,200,{Id:'admin',Name:USER,ServerId:'liveemby',Policy:{IsAdministrator:true}});
    if(p==='/Users/admin/Items/Resume')return json(res,200,{Items:[],TotalRecordCount:0});
    if(p==='/Users/admin/Items/Latest'){
      const parent=u.searchParams.get('ParentId');let items=[];
      if(parent&&parent.startsWith('lib-live-'))items=(await libItems(parent.slice(9))).filter(i=>i.Type==='Movie');
      const limit=parseInt(u.searchParams.get('Limit'))||0;if(limit>0)items=items.slice(0,limit);
      return json(res,200,{Items:items,TotalRecordCount:items.length});
    }
    if(/^\/Items\/[^/]+\/Similar$/.test(p)||/^\/Users\/admin\/Items\/[^/]+\/Similar$/.test(p))
      return json(res,200,{Items:[],TotalRecordCount:0});
    const showsM=p.match(/^\/Shows\/([^/]+)\/(Seasons|Episodes)$/);
    if(showsM&&showsM[1].startsWith('lr-')){
      const info=unb64(showsM[1].slice(3));
      const room=roomItem(info.p,{roomId:info.roomId,userId:info.userId,roomCover:info.cover,roomTitle:info.title,userName:info.user});
      const items=showsM[2]==='Seasons'
        ?[{Id:'season-live',Name:'直播',Type:'Season',IsFolder:true,SeriesId:showsM[1],ParentId:showsM[1],ChildCount:1}]
        :[{...room,Type:'Episode',SeriesId:showsM[1],ParentId:showsM[1],SeasonId:'season-live'}];
      return json(res,200,{Items:items,TotalRecordCount:items.length});
    }
    if(p==='/Users/admin/Views'){
      const items=[];
      live.PLATFORMS.forEach((pf,i)=>{
        resolvePic('lib-live-'+pf.id).catch(()=>null);
        const pic=pics.get('lib-live-'+pf.id);
        items.push({Id:'lib-live-'+pf.id,Name:pf.name,SortName:pad4(i)+' '+pf.name,Type:'CollectionFolder',CollectionType:'movies',IsFolder:true,
          ImageTags:{Primary:imgTag(pic||pf.id),Thumb:imgTag('t'+pf.id)},
          BackdropImageTags:[imgTag('b'+pf.id)],PrimaryImageAspectRatio:1.78});
      });
      items.push({Id:'lib-favorites',Name:'我的收藏',SortName:'9000 我的收藏',Type:'CollectionFolder',CollectionType:'movies',IsFolder:true,
        ImageTags:{Primary:imgTag('lib-favorites'),Thumb:imgTag('tlib-favorites')},BackdropImageTags:[imgTag('blib-favorites')],PrimaryImageAspectRatio:1.78});
      items.push({Id:'lib-playlists',Name:'播放列表',SortName:'9001 播放列表',Type:'CollectionFolder',CollectionType:'playlists',IsFolder:true,
        ImageTags:{Primary:imgTag('lib-playlists'),Thumb:imgTag('tlib-playlists')},BackdropImageTags:[imgTag('blib-playlists')],PrimaryImageAspectRatio:1.78});
      return json(res,200,{Items:items,TotalRecordCount:items.length});
    }
    const imgM=p.match(/^\/Items\/([^/]+)\/Images\/(Primary|Thumb|Backdrop)/);
    if(imgM){
      const pic=await resolvePic(decodeURIComponent(imgM[1]));
      if(!pic)return json(res,404,{error:'no image'});
      const{buf,ct}=await fetchPic(pic);
      res.writeHead(200,{'Content-Type':/^image\//.test(ct)?ct:'image/jpeg','Content-Length':buf.length,'Cache-Control':'public,max-age=3600'});
      return res.end(buf);
    }
    const favM=p.match(/^\/Users\/admin\/FavoriteItems\/([^/]+)$/);
    if(favM){
      if(req.method==='POST'){userdata.favorites[favM[1]]=true;saveUser()}
      if(req.method==='DELETE'){delete userdata.favorites[favM[1]];saveUser()}
      return json(res,200,{IsFavorite:!!userdata.favorites[favM[1]]});
    }
    if(p==='/Playlists'&&req.method==='POST'){
      const b=await readBody(req);const id='pl-'+Date.now();
      userdata.playlists[id]={name:b.Name||'列表',items:b.Ids||[]};saveUser();
      return json(res,200,{Id:id});
    }
    const plM=p.match(/^\/Playlists\/([^/]+)(\/Items)?$/);
    if(plM){
      const pl=userdata.playlists[plM[1]];
      if(req.method==='DELETE'){delete userdata.playlists[plM[1]];saveUser();return json(res,204,{})}
      if(pl&&req.method==='POST'){const b=await readBody(req);pl.items.push(...(b.Ids||[]));saveUser();return json(res,204,{})}
      if(pl)return json(res,200,{Items:pl.items.map(id=>({Id:id,Name:'收藏',Type:'Movie',IsFolder:false})),TotalRecordCount:pl.items.length});
    }
    const pbM=p.match(/^\/Items\/([^/]+)\/PlaybackInfo$/);
    if(pbM){
      const t0=Date.now();
      const info=unb64(pbM[1].slice(3));
      let tok=playReg.get('item:'+pbM[1]);
      const fresh=tok&&playReg.get(tok)&&Date.now()-(playReg.get('itemAt:'+pbM[1])||0)<120000;
      if(!fresh){tok=await buildReg(info);playReg.set('item:'+pbM[1],tok);playReg.set('itemAt:'+pbM[1],Date.now())}
      console.log('playbackinfo',info.p,(Date.now()-t0)+'ms','qn',playReg.get(tok)?.qn,fresh?'prewarm-hit':'cold');
      return json(res,200,{MediaSources:[{Id:pbM[1],Name:'直播',Protocol:'Http',Path:'/stream/'+tok,
        SupportsDirectPlay:true,SupportsDirectStream:true,DirectStreamUrl:'/videos/'+pbM[1]+'/stream',Container:'m3u8'}],PlaySessionId:tok});
    }
    if(p==='/Users/admin/Items'||p==='/Items'){
      const parent=u.searchParams.get('ParentId');
      const filters=u.searchParams.get('Filters')||'',search=u.searchParams.get('SearchTerm');
      let items=[];
      if(filters.includes('IsFavorite')||parent==='lib-favorites'){
        items=Object.keys(userdata.favorites).filter(id=>id.startsWith('lr-')).map(id=>{
          const info=unb64(id.slice(3));
          return roomItem(info.p,{roomId:info.roomId,userId:info.userId,roomCover:info.cover,roomTitle:info.title,userName:info.user});
        });
      }else if(parent==='lib-playlists'){
        items=Object.entries(userdata.playlists).map(([id,pl])=>({Id:id,Name:pl.name,Type:'Playlist',IsFolder:true}));
        items.unshift({Id:'rx-favorites',Name:'我的收藏',Type:'Playlist',IsFolder:true});
      }else if(parent&&parent.startsWith('lib-live-')){
        items=await libItems(parent.slice(9));
      }else if(parent&&parent.startsWith('lc-')){
        items=await catItems(unb64(parent.slice(3)));
      }else if(search){
        for(const pf of live.PLATFORMS){
          try{
            const plugin=pluginOf(pf.id);
            if(typeof plugin.search!=='function')continue;
            const rooms=await plugin.search({keyword:search,page:1});
            items.push(...(rooms||[]).slice(0,15).map(r=>roomItem(pf.id,r)));
          }catch(e){console.error('search',pf.id,e.message)}
        }
      }
      const types=u.searchParams.get('IncludeItemTypes');
      if(types&&!parent&&!search&&!filters&&(types.includes('Movie')||types.includes('Series'))){
        const lists=await Promise.all(live.PLATFORMS.slice(0,6).map(pf=>Promise.race([
          libItems(pf.id).then(l=>l.filter(i=>i.Type==='Movie').slice(0,3)).catch(()=>[]),
          new Promise(r=>setTimeout(()=>r([]),8000))])));
        items=lists.flat();
      }else if(types&&!parent)items=items.filter(i=>types.split(',').includes(i.Type));
      const limit=parseInt(u.searchParams.get('Limit'))||0;
      if(limit>0)items=items.slice(0,limit);
      // 房间列表页提前预热前2间，点进去不用等取址
      if(parent&&(parent.startsWith('lc-')||parent.startsWith('lib-live-')))
        items.filter(i=>i.Id.startsWith('lr-')).slice(0,2)
          .forEach((it,i)=>setTimeout(()=>{try{prewarm(unb64(it.Id.slice(3)),it.Id)}catch{}},i*1200));
      return json(res,200,{Items:items,TotalRecordCount:items.length});
    }
    const itemM=p.match(/^\/Users\/admin\/Items\/([^/]+)$/)||p.match(/^\/Items\/([^/]+)$/);
    if(itemM){
      const id=itemM[1];
      if(id.startsWith('lib-live-')){
        const pf=live.PLATFORMS.find(x=>x.id===id.slice(9));
        return json(res,200,{Id:id,Name:pf?pf.name:id,Type:'CollectionFolder',CollectionType:'movies',IsFolder:true,PrimaryImageAspectRatio:1.78,
          ImageTags:{Primary:imgTag(pics.get(id)||id),Thumb:imgTag('t'+id)},BackdropImageTags:[imgTag('b'+id)]});
      }
      if(id.startsWith('lc-')){
        const info=unb64(id.slice(3));
        return json(res,200,{Id:id,Name:info.title||'分类',Type:'Folder',IsFolder:true,PrimaryImageAspectRatio:1.78,
          ImageTags:{Primary:imgTag(pics.get(id)||info.icon||id),Thumb:imgTag('t'+id)},BackdropImageTags:[imgTag('b'+id)]});
      }
      if(id.startsWith('lr-')){
        const info=unb64(id.slice(3));
        prewarm(info,id);
        return json(res,200,roomItem(info.p,{roomId:info.roomId,userId:info.userId,roomCover:info.cover,roomTitle:info.title,userName:info.user}));
      }
      return json(res,200,{Id:id,Name:id,Type:'Folder',IsFolder:true});
    }
    if(p.startsWith('/Sessions/')||p.startsWith('/Users/admin/PlayedItems'))return json(res,204,{});
    return json(res,404,{error:'not found '+p});
  }catch(e){console.error(p,e.message);return json(res,500,{error:e.message})}
});
server.keepAliveTimeout=65000;server.headersTimeout=66000;
server.listen(PORT,'0.0.0.0',()=>console.log('live-emby',PORT));
