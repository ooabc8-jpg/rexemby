const http=require('http'),path=require('path');
const dir=process.argv[2];
process.chdir(dir);
global.catServerFactory=h=>http.createServer(h);
global.catDartServerPort=()=>0;global.messageToDart=()=>null;
const cfg=require(path.join(dir,'index.config.js'));const c=cfg.default||cfg;
if(dir.includes('src2')){c.customSpiders.dir=path.join(dir,'custom-spiders');c.customSpiders.urls=[];}
const pkg=require(path.join(dir,'index.js'));
Promise.resolve(pkg.start(c)).catch(e=>console.error('ERR',e.message));
