// Angel Live 直播插件宿主：下载/更新插件 zip，Node vm 运行，模拟 Host 接口
const fs=require('fs'),path=require('path'),crypto=require('crypto'),vm=require('vm'),zlib=require('zlib');
const ROOT=__dirname,DATA=path.join(ROOT,'data','live-plugins');
fs.mkdirSync(DATA,{recursive:true});
const PLATFORMS=[
 {id:'huya',name:'虎牙直播'},
 {id:'douyu',name:'斗鱼直播'},
 {id:'douyin',name:'抖音直播'},
 {id:'yy',name:'YY直播'},
 {id:'qie',name:'企鹅体育'},
 {id:'cc',name:'网易CC'},
 {id:'huajiao',name:'花椒直播'},
 {id:'inke',name:'映客直播'},
 {id:'hongguo',name:'红果短剧'},
 {id:'17live',name:'17LIVE'},
 {id:'chzzk',name:'CHZZK'},
 {id:'soop',name:'SOOP'},
 {id:'twitcasting',name:'TwitCasting'},
];
const UA='Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const loaded=new Map(); // id -> {plugin,version,manifest}
const metaFile=path.join(DATA,'meta.json');
let meta={}; try{meta=JSON.parse(fs.readFileSync(metaFile,'utf8'))}catch{}
const saveMeta=()=>fs.writeFileSync(metaFile,JSON.stringify(meta,null,1));

// ---- zip 解压（store/deflate）----
function unzip(buf){
  const files={};let eocd=-1;
  for(let i=buf.length-22;i>=Math.max(0,buf.length-65557);i--){if(buf.readUInt32LE(i)===0x06054b50){eocd=i;break}}
  if(eocd<0)throw new Error('bad zip');
  const count=buf.readUInt16LE(eocd+10);let off=buf.readUInt32LE(eocd+16);
  for(let n=0;n<count;n++){
    if(buf.readUInt32LE(off)!==0x02014b50)break;
    const method=buf.readUInt16LE(off+10),csize=buf.readUInt32LE(off+20);
    const nlen=buf.readUInt16LE(off+28),elen=buf.readUInt16LE(off+30),clen=buf.readUInt16LE(off+32);
    const lho=buf.readUInt32LE(off+42);
    const name=buf.toString('utf8',off+46,off+46+nlen);
    const lnlen=buf.readUInt16LE(lho+26),lelen=buf.readUInt16LE(lho+28);
    const start=lho+30+lnlen+lelen;
    const comp=buf.subarray(start,start+csize);
    if(!name.endsWith('/'))files[name]=method===8?zlib.inflateRawSync(comp):Buffer.from(comp);
    off+=46+nlen+elen+clen;
  }
  return files;
}

// ---- Host 模拟 ----
function makeHost(pluginId,dir){
  const cookieJar=new Map(); // host -> Map(name->value) 匿名会话 cookie（如抖音 ttwid）
  return {
    capabilities:{credentialExposure:false,loginTransaction:false},
    session:{getCookieHeader(){return ''}},
    crypto:{
      md5:s=>crypto.createHash('md5').update(String(s)).digest('hex'),
      sha1:s=>crypto.createHash('sha1').update(String(s)).digest('hex'),
      sha256:s=>crypto.createHash('sha256').update(String(s)).digest('hex'),
      base64Encode:s=>Buffer.from(String(s)).toString('base64'),
      base64Decode:s=>Buffer.from(String(s),'base64').toString('utf8'),
    },
    makeError:(code,message,context)=>{const e=new Error('LP_PLUGIN_ERROR:'+JSON.stringify({code,message,context:context||{}}));e.code=code;return e},
    raise:(code,message,context)=>{const e=new Error('LP_PLUGIN_ERROR:'+JSON.stringify({code,message,context:context||{}}));e.code=code;throw e},
    runtime:{loadBuiltinScript(name){
      const f=path.join(dir,path.basename(name));
      if(fs.existsSync(f)&&currentCtx)vm.runInContext(fs.readFileSync(f,'utf8'),currentCtx,{filename:name});
    }},
    ws:{open:opts=>wsOpen(opts)},
    http:{async request(rawOpts){
      const opts=rawOpts&&rawOpts.request?rawOpts.request:rawOpts; // 抖音 envelope 包装
      const url=opts.url,method=(opts.method||'GET').toUpperCase();
      const headers={...(opts.headers||{})};
      const host=new URL(url).hostname;
      const jar=cookieJar.get(host);
      const hasCookie=Object.keys(headers).some(k=>k.toLowerCase()==='cookie');
      if(jar&&jar.size&&!hasCookie)headers.Cookie=[...jar].map(([k,v])=>k+'='+v).join('; ');
      let body;
      if(method!=='GET'&&method!=='HEAD'){
        if(opts.bodyBase64)body=Buffer.from(opts.bodyBase64,'base64');
        else if(opts.body!==undefined&&opts.body!==null&&opts.body!=='')body=typeof opts.body==='string'?opts.body:JSON.stringify(opts.body);
      }
      const timeout=(opts.timeout||opts.timeoutMs&&opts.timeoutMs/1000||20)*1000;
      const r=await fetch(url,{method,headers,body,redirect:'follow',signal:AbortSignal.timeout(timeout)});
      const setCookies=typeof r.headers.getSetCookie==='function'?r.headers.getSetCookie():[];
      if(setCookies.length){
        const m=cookieJar.get(host)||new Map();
        for(const sc of setCookies){const pair=sc.split(';')[0];const i=pair.indexOf('=');if(i>0)m.set(pair.slice(0,i).trim(),pair.slice(i+1).trim())}
        cookieJar.set(host,m);
      }
      const buf=Buffer.from(await r.arrayBuffer());
      const respHeaders={};r.headers.forEach((v,k)=>{respHeaders[k]=v});
      if(setCookies.length)respHeaders['set-cookie']=setCookies.join(', ');
      return{status:r.status,statusCode:r.status,url:r.url,headers:respHeaders,
        bodyText:buf.toString('utf8'),bodyBase64:buf.toString('base64')};
    }},
  };
}
let currentCtx=null;

// ---- WebSocket 客户端（YY 取流用）：手写最小实现，支持自定义头/二进制帧 ----
const tls=require('tls'),net=require('net');
function wsOpen(opts){
  return new Promise((resolve,reject)=>{
    const u=new URL(opts.url);
    const secure=u.protocol==='wss:';
    const port=Number(u.port)||(secure?443:80);
    const key=crypto.randomBytes(16).toString('base64');
    const sock=secure?tls.connect(port,u.hostname,{servername:u.hostname}):net.connect(port,u.hostname);
    let handler=null;const queue=[];let opened=false;let buf=Buffer.alloc(0);let frags=[];
    const emit=ev=>{if(handler)handler(ev);else queue.push(ev)};
    const session={
      onMessage(cb){handler=cb;while(queue.length)cb(queue.shift())},
      send(data){
        let payload;
        if(typeof data==='string')payload=Buffer.from(data);
        else if(data&&data.bytesBase64)payload=Buffer.from(data.bytesBase64,'base64');
        else if(data&&data.base64)payload=Buffer.from(data.base64,'base64');
        else if(data instanceof ArrayBuffer)payload=Buffer.from(data);
        else if(ArrayBuffer.isView(data))payload=Buffer.from(data.buffer,data.byteOffset,data.byteLength);
        else payload=Buffer.from(String(data));
        sendFrame(typeof data==='string'?1:2,payload);
      },
      close(){try{sendFrame(8,Buffer.alloc(0));sock.end()}catch{}},
    };
    function sendFrame(op,payload){
      const mask=crypto.randomBytes(4);const len=payload.length;
      let head;
      if(len<126){head=Buffer.alloc(2);head[1]=0x80|len}
      else if(len<65536){head=Buffer.alloc(4);head[1]=0x80|126;head.writeUInt16BE(len,2)}
      else{head=Buffer.alloc(10);head[1]=0x80|127;head.writeBigUInt64BE(BigInt(len),2)}
      head[0]=0x80|op;
      const masked=Buffer.from(payload);
      for(let i=0;i<masked.length;i++)masked[i]^=mask[i%4];
      sock.write(Buffer.concat([head,mask,masked]));
    }
    const to=setTimeout(()=>{if(!opened){sock.destroy();reject(new Error('ws timeout'))}},opts.timeoutMs||30000);
    sock.on('error',e=>{clearTimeout(to);emit({type:'error',message:e.message});if(!opened)reject(e)});
    sock.on('close',()=>emit({type:'closed',reason:''}));
    sock.on(secure?'secureConnect':'connect',()=>{
      const lines=[`GET ${u.pathname}${u.search} HTTP/1.1`,`Host: ${u.host}`,'Upgrade: websocket','Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,'Sec-WebSocket-Version: 13'];
      for(const[k,v]of Object.entries(opts.headers||{}))lines.push(`${k}: ${v}`);
      sock.write(lines.join('\r\n')+'\r\n\r\n');
    });
    sock.on('data',chunk=>{
      buf=Buffer.concat([buf,chunk]);
      if(!opened){
        const idx=buf.indexOf('\r\n\r\n');
        if(idx<0)return;
        const head=buf.toString('utf8',0,idx);
        if(!/^HTTP\/1\.1 101/.test(head)){clearTimeout(to);sock.destroy();return reject(new Error('ws upgrade '+head.split('\r\n')[0]))}
        opened=true;clearTimeout(to);
        buf=buf.subarray(idx+4);
        emit({type:'open'});resolve(session);
      }
      while(true){
        if(buf.length<2)return;
        const fin=buf[0]&0x80,op=buf[0]&0x0f,masked=buf[1]&0x80;
        let len=buf[1]&0x7f,off=2;
        if(len===126){if(buf.length<4)return;len=buf.readUInt16BE(2);off=4}
        else if(len===127){if(buf.length<10)return;len=Number(buf.readBigUInt64BE(2));off=10}
        let maskKey=null;
        if(masked){if(buf.length<off+4)return;maskKey=buf.subarray(off,off+4);off+=4}
        if(buf.length<off+len)return;
        let payload=Buffer.from(buf.subarray(off,off+len));
        if(maskKey)for(let i=0;i<payload.length;i++)payload[i]^=maskKey[i%4];
        buf=buf.subarray(off+len);
        if(op===9){sendFrame(10,payload);continue}
        if(op===8){emit({type:'closed',reason:payload.toString('utf8',2)});sock.end();continue}
        if(op===0||op===1||op===2){
          frags.push({op,payload});
          if(!fin)continue;
          const full=Buffer.concat(frags.map(f=>f.payload));const fop=frags[0].op;frags=[];
          if(fop===1)emit({type:'text',text:full.toString('utf8'),data:full.toString('utf8')});
          else emit({type:'binary',bytesBase64:full.toString('base64'),base64:full.toString('base64')});
        }
      }
    });
  });
}

// ---- 插件加载 ----
function loadPlugin(id){
  const dir=path.join(DATA,id);
  const manifest=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'));
  const sandbox={console,setTimeout,clearTimeout,setInterval,clearInterval,URL,URLSearchParams,
    TextEncoder,TextDecoder,atob:s=>Buffer.from(s,'base64').toString('binary'),
    btoa:s=>Buffer.from(s,'binary').toString('base64')};
  sandbox.globalThis=sandbox;sandbox.self=sandbox;sandbox.window=sandbox;
  sandbox.Host=makeHost(id,dir);
  const ctx=vm.createContext(sandbox);
  currentCtx=ctx;
  try{
    for(const pre of manifest.preloadScripts||[]){
      const f=path.join(dir,pre);
      if(fs.existsSync(f))vm.runInContext(fs.readFileSync(f,'utf8'),ctx,{filename:pre});
    }
    vm.runInContext(fs.readFileSync(path.join(dir,manifest.entry||'index.js'),'utf8'),ctx,{filename:'index.js'});
  }finally{currentCtx=null}
  if(!sandbox.LiveParsePlugin)throw new Error(id+' no LiveParsePlugin');
  loaded.set(id,{plugin:sandbox.LiveParsePlugin,version:manifest.version,manifest});
  console.log('live plugin loaded',id,manifest.version);
  return loaded.get(id);
}

// ---- 自动拉最新插件 ----
async function fetchJSON(url,opts){
  const r=await fetch(url,{headers:{'User-Agent':UA,'Content-Type':'application/json'},signal:AbortSignal.timeout(30000),...opts});
  if(!r.ok)throw new Error(url+' '+r.status);
  return r.json();
}
async function updatePlugins(force){
  const ids=PLATFORMS.map(p=>p.id);
  const src=await fetchJSON('https://plugins.xcliu.me/api/sources',{method:'POST',body:JSON.stringify({pluginIds:ids})});
  const list=await fetchJSON(src.sourceURL);
  for(const p of list.plugins){
    const cur=meta[p.pluginId];
    const dir=path.join(DATA,p.pluginId);
    if(!force&&cur&&cur.version===p.version&&fs.existsSync(path.join(dir,'index.js'))){
      if(!loaded.has(p.pluginId))try{loadPlugin(p.pluginId)}catch(e){console.error('live load',p.pluginId,e.message)}
      continue;
    }
    try{
      const r=await fetch(p.zipURL,{headers:{'User-Agent':UA},signal:AbortSignal.timeout(60000)});
      if(!r.ok)throw new Error('zip '+r.status);
      const buf=Buffer.from(await r.arrayBuffer());
      const sha=crypto.createHash('sha256').update(buf).digest('hex');
      if(p.sha256&&sha!==p.sha256)throw new Error('sha mismatch');
      const files=unzip(buf);
      fs.rmSync(dir,{recursive:true,force:true});fs.mkdirSync(dir,{recursive:true});
      for(const[name,data]of Object.entries(files)){
        const dest=path.join(dir,name);
        if(!dest.startsWith(dir))continue;
        fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,data);
      }
      meta[p.pluginId]={version:p.version,name:p.platformName,updatedAt:Date.now()};saveMeta();
      loadPlugin(p.pluginId);
      console.log('live plugin updated',p.pluginId,p.version);
    }catch(e){console.error('live update',p.pluginId,e.message);
      if(!loaded.has(p.pluginId)&&fs.existsSync(path.join(dir,'index.js')))
        try{loadPlugin(p.pluginId)}catch(e2){console.error('live load old',p.pluginId,e2.message)}}
  }
}
async function init(){
  // 先加载本地已有，保证启动快；后台更新
  for(const p of PLATFORMS){
    if(fs.existsSync(path.join(DATA,p.id,'index.js')))
      try{loadPlugin(p.id)}catch(e){console.error('live load',p.id,e.message)}
  }
  updatePlugins().catch(e=>console.error('live update all',e.message));
  setInterval(()=>updatePlugins().catch(e=>console.error('live update all',e.message)),6*3600*1000);
}
function get(id){return loaded.get(id)}
module.exports={PLATFORMS,init,get,updatePlugins,meta:()=>meta};
