'use strict';
// 管理面板 HTML（从 server.js 拆出，纯静态模板，数据走 /api/panel/state）
let _panelHtmlCache = null;
function panelHtml() { if (_panelHtmlCache) return _panelHtmlCache; const html = panelHtmlBuild(); _panelHtmlCache = html; return html; }
function panelHtmlBuild() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RexEmby 管理台</title><style>
:root{--bg:#F2F2F7;--panel:#FFFFFF;--panel2:#F2F2F7;--line:#E5E5EA;--txt:#1C1C1E;--mut:#8E8E93;--acc1:#007AFF;--acc2:#007AFF;--grad:#007AFF;--ok:#34C759;--bad:#FF3B30;--r:18px}
*{box-sizing:border-box}html,body{margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:var(--bg);color:var(--txt);min-height:100vh;-webkit-tap-highlight-color:transparent}
button{touch-action:manipulation}
@keyframes pagein{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
main.pagein{animation:pagein .24s cubic-bezier(.32,.72,.24,1)}
@media(prefers-reduced-motion:reduce){main.pagein{animation:none}.navbtn,.navbtn svg{transition:none}}
#app{position:relative;z-index:1}
.layout{display:flex;min-height:100vh}
aside{width:232px;flex:0 0 232px;position:sticky;top:0;height:100vh;padding:22px 16px;display:flex;flex-direction:column;gap:6px;background:rgba(255,255,255,.85);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border-right:1px solid var(--line)}
.logo{display:flex;align-items:center;gap:12px;padding:4px 8px 20px}
.logo .mark{width:44px;height:44px;border-radius:14px;background:var(--grad);display:flex;align-items:center;justify-content:center;box-shadow:none;flex:0 0 44px}
.logo b{font-size:19px;letter-spacing:.3px;display:block;line-height:1.15}
.logo span{font-size:12px;color:var(--mut)}
.navbtn{display:flex;align-items:center;gap:12px;width:100%;text-align:left;background:none;border:0;color:var(--mut);font-size:15px;padding:12px 14px;border-radius:13px;cursor:pointer;transition:background .22s,color .22s,transform .15s}
.navbtn:active{transform:scale(.96)}
.navbtn svg{flex:0 0 20px;transition:transform .22s cubic-bezier(.32,.72,.24,1)}
.navbtn.on svg{transform:scale(1.08)}
.navbtn:hover{background:var(--panel2);color:var(--txt)}
.morenav{display:none}
.navbtn{position:relative}.reddot{position:absolute;top:8px;right:12px;width:9px;height:9px;border-radius:50%;background:#f43f5e;box-shadow:0 0 0 2px #fff;z-index:1}.inlinedot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#f43f5e;margin-left:7px;vertical-align:2px}
.navbtn.on{background:#EEEEF5;color:#007AFF}
.sidefoot{margin-top:auto;padding:12px;border-radius:14px;background:var(--panel);border:1px solid var(--line);font-size:12px;color:var(--mut);line-height:1.7}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--ok);box-shadow:0 0 10px var(--ok);margin-right:6px;animation:pulse 2s infinite}
@keyframes pulse{50%{opacity:.45}}
.content{flex:1;min-width:0}
.topbar{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:14px;padding:16px 30px;background:rgba(245,246,250,.82);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border-bottom:1px solid var(--line)}
.topbar h2{margin:0;font-size:21px}
.topbar .sub{color:var(--mut);font-size:13px}
.topbar .sp{flex:1}
.pill{display:inline-flex;align-items:center;gap:7px;padding:7px 14px;border-radius:999px;background:var(--panel);border:1px solid var(--line);font-size:13px;color:var(--mut)}
.pill b{color:var(--txt)}
.refresh{background:var(--grad);color:#fff;border:0;border-radius:999px;padding:9px 18px;font-size:14px;cursor:pointer;box-shadow:none;transition:.18s}
.refresh:hover{transform:translateY(-1px);box-shadow:none}
main{max-width:1180px;margin:0 auto;padding:26px 30px 60px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(168px,1fr));gap:16px;margin-bottom:20px}
.stats3{grid-template-columns:repeat(3,1fr)}
.stat{background:var(--panel);border:0;border-radius:16px;padding:20px;transition:.18s}
.stat{box-shadow:0 1px 2px rgba(0,0,0,.04)}
.stat .ic{width:42px;height:42px;border-radius:13px;display:flex;align-items:center;justify-content:center;margin-bottom:14px;color:#fff}
.stat b{font-size:27px;display:block;line-height:1.1;font-variant-numeric:tabular-nums}
.stat span{color:var(--mut);font-size:13px}
.card{background:var(--panel);border:0;border-radius:18px;padding:22px;margin:0 0 20px;box-shadow:0 1px 2px rgba(0,0,0,.04)}
.card h3{margin:0 0 6px;font-size:17px;display:flex;align-items:center;gap:10px}
.card h3 .bar{display:none}
.card .hint{color:var(--mut);font-size:13px;margin:0 0 14px}
table{width:100%;border-collapse:collapse;font-size:14px}
th{text-align:left;color:var(--mut);font-weight:500;font-size:12px;letter-spacing:.6px;padding:10px 12px;border-bottom:1px solid var(--line)}
td{padding:12px;border-bottom:1px solid #eef0f6;word-break:break-all;vertical-align:middle}
tr:last-child td{border-bottom:0}
tbody tr{transition:.15s}tbody tr:hover{background:#F2F2F7}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;color:#007AFF}
.ok{color:var(--ok)}.bad{color:var(--bad)}
.badge{display:inline-block;margin-bottom:5px;background:rgba(0,122,255,.18);border:1px solid rgba(0,122,255,.35);color:#007AFF;border-radius:999px;padding:2px 11px;font-size:12px;margin-right:6px}
.badge.gray{background:var(--panel2);border-color:var(--line);color:var(--mut)}
.badge.green{background:rgba(52,211,153,.14);border-color:rgba(52,211,153,.35);color:var(--ok)}
.badge.red{background:rgba(251,113,133,.12);border-color:rgba(251,113,133,.35);color:var(--bad)}
.mods{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
.mod{background:var(--panel);border:0;border-radius:16px;padding:14px;min-width:0;transition:.18s;display:flex;flex-direction:column}
.mod{box-shadow:0 1px 2px rgba(0,0,0,.04)}
.modhead{display:flex;flex-direction:column;align-items:center;gap:9px;margin-bottom:10px}
.badges{display:flex;flex-wrap:nowrap;gap:4px;align-items:center;justify-content:center;max-width:100%;overflow:hidden}
.badges .badge{margin:0;white-space:nowrap;font-size:10px;padding:1px 5px;flex:0 0 auto}
img.modicon{object-fit:contain;background:#fff}
.modicon{width:46px;height:46px;border-radius:14px;flex:0 0 46px;object-fit:cover;background:var(--grad);display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:700;color:#fff;box-shadow:0 6px 16px rgba(28,30,60,.15)}
.modhead .tt{min-width:0;width:100%;text-align:center}
.modhead .tt b{font-size:14.5px;display:inline-flex;align-items:center;gap:4px;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.modhead .tt b.rename{cursor:pointer}.modhead .tt b.rename:hover{color:#007AFF}.modhead .tt b .pen{color:var(--mut);font-size:11px;font-weight:400;flex:none}
.modhead .tt span{color:var(--mut);font-size:11px;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.switch{position:relative;display:inline-block;width:51px;height:31px;flex:none;cursor:pointer}
.switch input{opacity:0;width:0;height:0;position:absolute}
.switch i{position:absolute;inset:0;border-radius:999px;background:#E5E5EA;transition:.2s}
.switch i::after{content:"";position:absolute;width:27px;height:27px;border-radius:50%;background:#fff;top:2px;left:2px;transition:.2s;box-shadow:0 2px 6px rgba(0,0,0,.18)}
.switch input:checked+i{background:#34C759}
.switch input:checked+i::after{left:22px}
.ptoggle{display:block;width:100%;text-align:left;background:none;border:0;cursor:pointer;color:#007AFF;font-size:13.5px;padding:8px 0;font-family:inherit}
.pbody{display:none}
.pbody.open{display:block}
.pyhead{display:flex;align-items:center;gap:6px;width:100%;text-align:left;background:none;border:0;cursor:pointer;color:inherit;font-size:13px;padding:8px 0 2px;font-family:inherit}
.pyhead .pychev{margin-left:auto;flex:none;width:22px;height:22px;border-radius:50%;background:#EAF3FF;color:#007AFF;display:inline-flex;align-items:center;justify-content:center;font-size:12px;line-height:1}
label.fl{display:block;font-size:13px;color:var(--mut);margin:12px 0 6px}
textarea{width:100%;background:#F2F2F7;color:var(--txt);border:0;border-radius:12px;padding:11px 14px;font-size:13px;font-family:ui-monospace,Menlo,monospace;outline:none}input[type=text],input[type=password],select{width:100%;background:#F2F2F7;color:var(--txt);border:0;border-radius:12px;padding:11px 14px;font-size:14px;outline:none;transition:.18s}
input:focus,select:focus{border-color:var(--acc1);box-shadow:0 0 0 3px rgba(0,122,255,.18)}
small.d{color:var(--mut);font-size:12px;display:none;margin-top:5px;line-height:1.6}small.d.open{display:block}.qbtn{display:inline-flex;align-items:center;justify-content:center;width:17px;height:17px;border-radius:50%;border:1px solid var(--line);background:#EAF3FF;color:#007AFF;font-size:11px;line-height:1;cursor:pointer;padding:0;margin-left:5px;vertical-align:1px;font-family:inherit}
button.act{background:var(--grad);color:#fff;border:0;border-radius:12px;padding:11px 24px;font-size:14.5px;cursor:pointer;margin-top:16px;box-shadow:none;transition:.18s}
button.act:hover{transform:translateY(-1px);box-shadow:none}
.two{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.users{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:8px}
.userchip{display:flex;align-items:center;gap:9px;background:var(--panel2);border:1px solid var(--line);border-radius:999px;padding:6px 16px 6px 7px;font-size:14px;cursor:pointer;color:inherit;font-family:inherit}
.userchip.sel{border-color:var(--acc1);box-shadow:0 0 0 2px rgba(109,92,255,.25);font-weight:700}
.useradd{width:40px;height:40px;border-radius:50%;border:1.5px dashed var(--acc1);background:rgba(0,122,255,.08);color:#007AFF;font-size:22px;line-height:1;cursor:pointer;font-family:inherit;display:flex;align-items:center;justify-content:center;transition:.15s}
.useradd:hover{background:rgba(0,122,255,.18)}
button.danger{background:rgba(255,59,48,.08);color:var(--bad);border:0;border-radius:10px;padding:7px 16px;font-size:13px;cursor:pointer;font-family:inherit}
button.ghost{background:#EAF3FF;color:#007AFF;border:0;border-radius:12px;padding:11px 22px;font-size:14px;cursor:pointer;font-family:inherit;margin-top:16px;margin-right:10px}
.entrypick{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:8px;max-height:320px;overflow:auto;padding:4px}
.entrypick label{display:flex;gap:8px;align-items:center;background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:9px 12px;font-size:13px;cursor:pointer}
.kv{display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px solid #eef0f6;font-size:14px}.kv span{color:var(--mut)}
.btnrow{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:16px}.btnrow button{margin:0}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}.grid2 label.fl{margin-top:4px}
input[type=number],input[type=file]{width:100%;background:#F2F2F7;color:var(--txt);border:0;border-radius:12px;padding:11px 14px;font-size:14px;outline:none;font-family:inherit;box-sizing:border-box}
.subsec{margin-top:20px;padding-top:16px;border-top:1px solid #eef0f6}.subsec .st{font-size:14px;font-weight:600;margin-bottom:2px}
.bkrow{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:11px 0;border-bottom:1px solid #eef0f6}
.bkrow .meta{min-width:0;flex:1}.bkrow .meta b{display:block;font-size:13.5px;word-break:break-all}.bkrow .meta small{color:var(--mut);font-size:12px}
.bkbtns{display:flex;gap:8px;flex:none}.bkbtns button{margin:0;padding:7px 14px;font-size:13px;border-radius:10px}
.switchrow{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.switchrow .lab{font-size:14px;font-weight:600}.switchrow .mut{color:var(--mut);font-size:13px;margin-left:auto}
.swline{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.bdrow{padding:10px 0;border-bottom:1px solid #eef0f6}.bdrow .lab{color:var(--mut);font-size:13px;margin-bottom:4px}.bdrow .val{font-size:15px;line-height:1.7;word-break:break-all}.bdrow .val.mono{font-family:ui-monospace,Menlo,monospace;font-size:13.5px}
button.bdcheck{background:#007AFF;color:#fff;border:0;border-radius:12px;padding:12px 26px;font-size:15px;font-weight:600;cursor:pointer;margin-top:16px;box-shadow:none;font-family:inherit}button.bdcheck:disabled{opacity:.55;cursor:default}
details.bdadv{margin-top:18px}details.bdadv summary{cursor:pointer;color:var(--mut);font-size:14px;padding:6px 0;list-style:none}details.bdadv summary::-webkit-details-marker{display:none}details.bdadv summary::before{content:'▸ '}details.bdadv[open] summary::before{content:'▾ '}
.userchip .av{width:28px;height:28px;border-radius:50%;background:var(--grad);display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;color:#fff}
.loginwrap{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
.logincard{width:100%;max-width:400px;background:#fff;border:1px solid var(--line);border-radius:26px;padding:38px 34px;box-shadow:0 24px 60px rgba(28,30,60,.14);text-align:center}
.logincard .mark{width:72px;height:72px;border-radius:22px;background:var(--grad);margin:0 auto 18px;display:flex;align-items:center;justify-content:center;box-shadow:none}
.logincard h1{margin:0 0 6px;font-size:24px}
.logincard p{color:var(--mut);font-size:13.5px;margin:0 0 24px}
.logincard input{text-align:center;font-size:16px;padding:14px}
.logincard button{width:100%;padding:14px;font-size:16px;border-radius:14px}
.empty{color:var(--mut);font-size:14px;padding:26px 0;text-align:center;line-height:1.8}
.copy{cursor:pointer}.copy:hover{color:#007AFF}
@media(max-width:820px){
  .layout{flex-direction:column}
  aside{position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom));top:auto;width:auto;height:auto;z-index:40;display:grid;grid-template-columns:repeat(5,1fr);align-items:stretch;padding:7px;overflow:hidden;gap:2px;background:rgba(255,255,255,.92);backdrop-filter:blur(20px) saturate(1.4);-webkit-backdrop-filter:blur(20px) saturate(1.4);border:1px solid rgba(228,230,240,.9);border-radius:24px;box-shadow:0 18px 44px rgba(28,30,60,.20)}
  .logo{display:none}
  .navbtn{width:100%;min-width:0;flex-direction:column;align-items:center;justify-content:center;gap:2px;padding:7px 1px 6px;font-size:10px;line-height:1.15;white-space:nowrap;border-radius:17px;text-align:center}
  .navbtn svg{display:block;width:20px;height:20px;flex:0 0 20px}
  .navbtn.on{background:var(--grad);color:#fff;box-shadow:0 8px 18px rgba(0,122,255,.42)}
  .navbtn[data-tab=diag],.navbtn[data-tab=update],.navbtn[data-tab=logs]{display:none}
  .morenav{display:flex}
  .reddot{top:3px;right:calc(50% - 17px)}
  .sidefoot{display:none}
  main{padding-bottom:112px}
  .topbar{padding:14px 18px}.topbar .sub{display:none}
  main{padding:18px 16px 112px}
  .two{grid-template-columns:1fr}
  .mods{grid-template-columns:1fr;gap:10px}.mod{padding:12px 14px;border-radius:14px}.modicon{width:44px;height:44px;flex-basis:44px;border-radius:12px;font-size:19px}.modhead{flex-direction:row;align-items:center;gap:12px;margin-bottom:6px}.modhead .tt{flex:1;width:auto;text-align:left}.modhead .tt b{font-size:15px}.modhead .tt span{font-size:11.5px}.badge{font-size:10.5px;padding:1px 7px;margin-right:4px}.switch{width:52px;height:22px}.switch i::after{width:16px;height:16px}.switch input:checked+i::after{left:33px}button.act{padding:9px 14px;font-size:13px}
  .stats3{gap:10px}.stats3 .stat{padding:13px 10px;border-radius:14px}.stats3 .stat .ic{width:32px;height:32px;border-radius:10px;margin-bottom:9px}.stats3 .stat .ic svg{width:16px;height:16px}.stats3 .stat b{font-size:19px}.stats3 .stat span{font-size:11.5px}
  table{font-size:13px}td,th{padding:9px 8px}
}
.plats{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
.plat{background:var(--panel2);border:1px solid var(--line);border-radius:16px;padding:18px 8px 14px;text-align:center;cursor:pointer;font-family:inherit;color:var(--txt);transition:.18s;width:100%}
.plat:hover{transform:translateY(-2px);box-shadow:0 10px 24px rgba(28,30,60,.12);border-color:rgba(0,122,255,.4)}
.plat img{width:56px;height:56px;border-radius:15px;object-fit:cover;display:block;margin:0 auto 10px;box-shadow:0 6px 16px rgba(28,30,60,.18)}
.plat .pletter{width:56px;height:56px;border-radius:15px;display:flex;align-items:center;justify-content:center;margin:0 auto 10px;font-size:24px;font-weight:700;color:#fff;background:var(--grad)}
.plat b{display:block;font-size:14.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.plat span{display:block;color:var(--mut);font-size:12px;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.plat span.loggedin{color:#0a9d6c;font-weight:600;display:flex;align-items:center;justify-content:center;gap:5px}.plat span.loggedin i{width:7px;height:7px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.18);flex:0 0 7px}
.platcard{max-width:420px;text-align:left;max-height:92vh;overflow:auto}
.platcard .phead{text-align:center}
.platcard .phead img{width:64px;height:64px;border-radius:17px;object-fit:cover;box-shadow:0 8px 20px rgba(28,30,60,.2)}
.platcard .phead h3{margin:10px 0 2px}
@media(max-width:820px){.plats{gap:9px}.plat{padding:14px 4px 11px;border-radius:14px}.plat img,.plat .pletter{width:48px;height:48px;border-radius:13px}.plat b{font-size:13px}.plat span{font-size:11px}}
.qrmask{position:fixed;inset:0;background:rgba(20,22,40,.55);z-index:50;display:flex;align-items:center;justify-content:center;padding:20px}.qrcard{background:#fff;border-radius:20px;padding:26px;text-align:center;max-width:340px;width:100%;box-shadow:0 24px 60px rgba(0,0,0,.3)}.qrcard h3{margin:0 0 6px;font-size:18px}.qrcard p{color:var(--mut);font-size:14px;margin:8px 0;line-height:1.6}#qrimg svg{width:240px;height:240px;max-width:100%}.morecard{text-align:left}.moreitem{width:100%;margin:10px 0 0;display:flex;align-items:center;gap:12px;justify-content:flex-start;text-align:left}.moreitem svg{width:22px;height:22px;flex:0 0 22px}.moreitem b{font-size:15px;white-space:nowrap}.moreitem span{color:var(--mut);font-size:12px;margin-left:auto;text-align:right}.morepage{display:flex;flex-direction:column;gap:12px}.morepage .moreitem{margin:0;padding:18px;background:var(--panel);border:1px solid var(--line);border-radius:var(--r);box-shadow:0 4px 18px rgba(28,30,60,.05);color:var(--txt);cursor:pointer;font-family:inherit}.morepage .moreitem .mic{width:44px;height:44px;flex:0 0 44px;border-radius:13px;background:linear-gradient(135deg,rgba(0,122,255,.14),rgba(59,130,246,.14));color:#007AFF;display:flex;align-items:center;justify-content:center}.morepage .moreitem .mic svg{width:22px;height:22px}.morepage .moreitem b{font-size:16px}.morepage .moreitem span{margin-left:0;text-align:left;display:block;margin-top:2px}.morepage .moreitem .mtx{flex:1;min-width:0}.morepage .moreitem .chev{color:var(--mut);font-size:20px;margin-left:auto}

.mtitle{display:none}.seclabel{font-size:13px;color:var(--mut);margin:20px 0 7px 16px;font-weight:500}
.svcrows{display:none}.chevbtn{display:none}.cardsub{display:none}
.rowic{width:30px;height:30px;flex:0 0 30px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;color:#fff}
.rowic svg{width:17px;height:17px;display:block}
.group{background:var(--panel);border-radius:18px;overflow:hidden;box-shadow:0 1px 2px rgba(0,0,0,.04);margin:0 0 14px}
.group>.card,.group>.xcard{border-radius:0;box-shadow:none;margin:0;position:relative}
.group>.irow{padding:12px 16px;position:relative}
.group>.card+.card::before,.group>.card+.irow::before,.group>.irow+.card::before,.group>.irow+.irow::before{content:"";position:absolute;top:0;left:58px;right:0;border-top:.5px solid var(--line);z-index:1;pointer-events:none}
.group>.irow+.irow{border-top:0}
.xcard>h3 .htx{flex:1;min-width:0;display:flex;flex-direction:column}
.xcard>h3 .hval{color:var(--mut);font-size:13px;font-weight:400;margin-left:auto;white-space:nowrap;flex:none}
.xcard>h3::after{content:"›";margin-left:8px;color:#C7C7CC;font-size:20px;font-weight:400;flex:none;line-height:1}
.xcard.open>h3::after{content:"⌄"}
.pycap{display:inline-flex;flex:none;align-items:center;font-size:11px;font-weight:600;border-radius:999px;padding:2px 8px;white-space:nowrap}
.pycap.ok{background:rgba(52,199,89,.14);color:#248A3D}.pycap.deg{background:rgba(255,149,0,.16);color:#B25E00}.pycap.bad{background:rgba(255,59,48,.12);color:#D70015}.pycap.none{background:#F2F2F7;color:var(--mut)}
.alertrow{display:flex;align-items:center;gap:12px;background:#FFF8E6;border-radius:16px;padding:14px 16px;margin:0 0 16px;cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,.04)}
.alertrow .atx{flex:1;min-width:0}.alertrow b{display:block;font-size:15px}.alertrow span{color:var(--mut);font-size:13px}.alertrow .chev{color:#C7C7CC;font-size:20px;flex:none}
.allmods{display:flex;align-items:center;min-height:52px;padding:12px 16px;background:var(--panel);border-radius:16px;cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,.04);font-size:15px}
.allmods span{color:var(--mut);font-size:13px;margin-left:8px}.allmods .chev{margin-left:auto;color:#C7C7CC;font-size:20px}
.irow{display:flex;align-items:center;gap:12px;min-height:52px;padding:12px 0}
.irow+.irow{border-top:.5px solid var(--line)}
.irow .itx{flex:1;min-width:0}.irow b{display:block;font-size:15px;font-weight:500}.irow small{color:var(--mut);font-size:13px}
.userrows{display:flex;flex-direction:column}
.userrow{display:flex;align-items:center;gap:12px;min-height:52px;padding:10px 0;cursor:pointer}
.userrow+.userrow{border-top:.5px solid var(--line);margin-left:0;padding-left:0}
.userrow .av{width:40px;height:40px;flex:0 0 40px;border-radius:50%;background:#007AFF;display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:700;color:#fff}
.userrow .utx{flex:1;min-width:0}.userrow b{display:block;font-size:15px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.userrow small{color:var(--mut);font-size:13px;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.userrow .chev{color:#C7C7CC;font-size:20px;flex:none}
.usertags{display:flex;flex-wrap:wrap;align-items:center;gap:4px 5px;margin-top:3px;min-width:0}
.utag{display:inline-flex;align-items:center;font-size:11.5px;line-height:1.45;font-weight:500;padding:1px 7px;border-radius:999px;background:#F2F2F7;color:#3C3C43;white-space:nowrap;flex:none}
.utag.mus{background:rgba(255,59,48,.10);color:#D70015}.utag.audio{background:rgba(255,149,0,.14);color:#B25E00}.utag.video{background:rgba(88,86,214,.12);color:#3634A3}
.unote{font-size:12px;color:var(--mut);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;max-width:100%}
.scopechips{display:flex;gap:6px;flex-wrap:wrap;margin:2px 0 4px}
.scopechip{position:relative;display:inline-flex;align-items:center;gap:3px;padding:7px 10px;border-radius:999px;background:#F2F2F7;border:1.5px solid transparent;font-size:13px;color:var(--mut);cursor:pointer;user-select:none;-webkit-user-select:none;white-space:nowrap;transition:background .15s,border-color .15s,color .15s;flex:none}
.scopechip.on{background:rgba(0,122,255,.10);border-color:#007AFF;color:#007AFF;font-weight:600}
.scopechip input{position:absolute;opacity:0;width:0;height:0;margin:0;pointer-events:none}
.defcap{flex:none;font-size:11px;font-weight:600;background:rgba(255,149,0,.16);color:#B25E00;border-radius:999px;padding:2px 8px;white-space:nowrap}
.addrow{display:block;width:100%;text-align:left;background:none;border:0;border-top:.5px solid var(--line);color:#007AFF;font-size:15px;padding:14px 0;cursor:pointer;font-family:inherit}
.morepage{gap:0;background:var(--panel);border-radius:18px;overflow:hidden;box-shadow:0 1px 2px rgba(0,0,0,.04)}
.morepage .moreitem{border:0;border-radius:0;box-shadow:none;padding:12px 16px;min-height:52px;background:var(--panel)}
.morepage .moreitem{position:relative}
.morepage .moreitem+.moreitem::before{content:"";position:absolute;top:0;left:64px;right:0;border-top:.5px solid var(--line);pointer-events:none}
.morepage .moreitem .mic{width:36px;height:36px;flex:0 0 36px;border-radius:9px;color:#fff}
.morepage .moreitem:nth-child(1) .mic{background:#34C759}.morepage .moreitem:nth-child(2) .mic{background:#007AFF}.morepage .moreitem:nth-child(3) .mic{background:#8E8E93}
.morepage .moreitem .chev{color:#C7C7CC}
@media(max-width:820px){
  .topbar{display:none}
  main{padding:14px 16px 112px}
  .mtitle{display:flex;align-items:center;gap:12px;margin:8px 2px 18px}
  .mtitle h1{margin:0;font-size:30px;font-weight:700;letter-spacing:-.4px;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .runpill{flex:none;display:inline-flex;align-items:center;gap:6px;background:#fff;border-radius:999px;padding:7px 12px;font-size:13px;color:var(--mut);box-shadow:0 1px 2px rgba(0,0,0,.04);white-space:nowrap}
  .runpill i{width:8px;height:8px;border-radius:50%;background:#34C759;flex:none}
  aside{border:0;background:rgba(255,255,255,.82);box-shadow:0 10px 34px rgba(0,0,0,.14)}
  .navbtn.on{background:#EEEEF5;color:#007AFF;box-shadow:none}
  .card{border-radius:18px;padding:18px 16px;margin-bottom:16px}
  .stats3{grid-template-columns:1fr 1fr;gap:12px}
  .stats3 .stat{padding:16px;border-radius:16px}
  .stats3 .stat .ic{width:36px;height:36px;border-radius:10px;margin-bottom:10px}
  .stats3 .stat b{font-size:22px}.stats3 .stat span{font-size:13px}
  .svctable{display:none}
  .svcrows{display:block}
  .svcrow{display:flex;align-items:center;gap:12px;min-height:52px;padding:12px 0;cursor:pointer}
  .svcrow+.svcrow{border-top:.5px solid var(--line)}
  .svcrow .stx{flex:1;min-width:0}.svcrow b{display:block;font-size:15px;font-weight:500}
  .svcrow small{color:var(--mut);font-size:13px;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .svcrow .cp{color:#007AFF;flex:none;font-size:17px}
  /* modules: one white list card */
  .mods{background:#fff;border-radius:18px;overflow:hidden;gap:0;box-shadow:0 1px 2px rgba(0,0,0,.04)}
  .mod{border-radius:0;box-shadow:none;padding:0;position:relative}
  .mod+.mod::before{content:"";position:absolute;top:0;left:64px;right:0;border-top:.5px solid var(--line)}
  .modhead{flex-direction:row;align-items:center;gap:12px;margin:0;min-height:52px;padding:10px 16px}
  .modicon{width:40px;height:40px;flex:0 0 40px;border-radius:10px;font-size:17px;box-shadow:none}
  .modhead .tt{flex:1;width:auto;text-align:left;min-width:0}
  .modhead .tt b{font-size:15px;font-weight:500}
  .modhead .tt span{font-size:13px}
  .chevbtn{display:flex;flex:none;width:28px;height:40px;align-items:center;justify-content:center;background:none;border:0;color:#C7C7CC;font-size:20px;cursor:pointer;font-family:inherit;padding:0}
  .mods .ptoggle{display:none}
  .mod>.pbody{padding:2px 16px 16px 64px}
  .mod>.pbody .pbody{padding:0}
  .pyhead{white-space:nowrap}
  .switch{width:51px;height:31px}
  .switch i::after{width:27px;height:27px;top:2px;left:2px}
  .switch input:checked+i::after{left:22px}
  /* expandable cards */
  .xcard{padding:0;overflow:hidden}
  .xcard>h3{min-height:54px;margin:0;padding:10px 16px;cursor:pointer;font-size:15px;font-weight:500;align-items:center;gap:12px}
  .xcard>h3::after{content:"›";margin-left:8px;color:#C7C7CC;font-size:20px;font-weight:400;flex:none;line-height:1}
  .xcard.open>h3::after{content:"⌄"}
  .cardsub{display:block;color:var(--mut);font-size:12.5px;font-weight:400;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .xcard:not(.open)>*:not(h3){display:none!important}
  .xcard.open{padding-bottom:16px}
  .xcard.open>*:not(h3){margin-left:16px;margin-right:16px}
  .xcard.open>.plats{margin-left:16px;margin-right:16px}
  .xcard.open>.btnrow,.xcard.open>button{margin-left:16px}
  .plats{grid-template-columns:repeat(3,1fr)}
  /* users */
  .two{gap:0}
  .userform{display:none}
  .usercard.formopen .userform{display:block}
  .secform{display:none}
  .seccard.open .secform{display:block}
  table{display:block;overflow-x:auto}
}
.catrow{display:flex;gap:10px;flex-wrap:wrap;align-items:center;justify-content:space-between;padding:12px 0;border-bottom:1px solid #eef0f6}
.catrow:last-child{border-bottom:0}
.catrow .catmeta{min-width:0;flex:1 1 150px}
.catrow .catmeta b{display:block;font-size:14px;word-break:break-word}
.catrow .catmeta small{display:block;color:var(--mut);font-size:12px;line-height:1.5;word-break:break-all}
.catrow .catmeta small.err{color:var(--bad)}
.catbtns{display:flex;gap:6px;flex-wrap:wrap;align-items:center;flex:0 1 auto}
.catbtns button{margin:0;padding:7px 12px;font-size:12.5px;border-radius:10px;white-space:nowrap}
.catbtns .ghost{margin:0}
.catbsites{margin-top:10px;border-top:.5px solid var(--line);padding-top:8px}
.catbsites>summary{cursor:pointer;color:#007AFF;font-size:13.5px;padding:4px 0;list-style:none;font-weight:500}
.catbsites>summary::-webkit-details-marker{display:none}
.catbsites>summary::after{content:" ▾";color:#C7C7CC;font-size:12px}
.catbsites[open]>summary::after{content:" ▴"}
.catbsites .catrow{padding:8px 0}
.catbstat{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin:8px 0 4px}
.catbstat>div{background:#F7F7FA;border-radius:12px;padding:9px 11px;min-width:0}
.catbstat small{display:block;color:var(--mut);font-size:11.5px;margin-bottom:2px}
.catbstat b{display:block;font-size:13px;font-weight:600;word-break:break-all}
.catbwarn{color:#B25E00;font-size:12.5px;margin:6px 0 0;line-height:1.5;word-break:break-word}
.catberr{color:var(--bad);font-size:12.5px;margin:6px 0 0;line-height:1.5;word-break:break-word}
.catbcfg .hint{margin:4px 0 0}
.catbcfgrow{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:12px}
.catbopen{padding:11px 24px;border-radius:12px;font-size:14.5px;display:inline-flex;align-items:center;justify-content:center;text-decoration:none;white-space:nowrap;font-family:inherit}
a.catbopen{background:var(--grad);color:#fff;cursor:pointer;transition:.18s}a.catbopen:hover{transform:translateY(-1px)}
.catbopen.off{background:#E5E5EA;color:var(--mut);cursor:not-allowed}
.catbcfgnote{color:var(--mut);font-size:12px;line-height:1.5}
.catbcfgoff{color:#B25E00;font-size:12.5px;line-height:1.5;word-break:break-word}
.catbprog{margin:12px 0 0;padding:10px 12px;background:#F7F7FA;border-radius:12px}
.catbprog[hidden]{display:none}
.catbproghead{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px;line-height:1.4;margin-bottom:7px}
.catbproghead b{font-weight:600;font-size:12.5px;flex:1;min-width:0;word-break:break-word}
.catbproghead span{color:var(--mut);font-size:11.5px;flex:none;font-variant-numeric:tabular-nums}
.catbprogtrack{height:4px;border-radius:999px;background:#E5E5EA;overflow:hidden;position:relative}
.catbprogtrack i{display:block;height:100%;width:0;border-radius:999px;background:#007AFF;transition:width .3s ease}
.catbprogtrack.indet i{width:35%!important;position:absolute;top:0;left:-35%;transition:none;animation:catbslide 1.1s infinite ease-in-out}
@keyframes catbslide{0%{left:-35%}100%{left:100%}}
@media(prefers-reduced-motion:reduce){.catbprogtrack.indet i{animation:none;left:32%}}
@media(max-width:820px){.catbcfgrow{gap:10px}.catbopen{padding:9px 14px;font-size:13.5px}.catbcfgnote{flex:1 1 100%}}
</style></head><body>
<div id="app"><div class="loginwrap"><p style="color:var(--mut)">加载中…</p></div></div>
<script>setTimeout(function(){var a=document.getElementById('app');if(a&&a.textContent.indexOf('加载中')>=0){a.innerHTML='<div class="loginwrap"><div class="logincard"><h1>RexEmby 管理台</h1><p>加载超时，服务可能没响应或页面脚本出错。</p><button class="act" onclick="location.reload()">重新加载</button></div></div>'}},10000);</script>
<script>
let S=null,tab='overview',UPD=null,UPDERR='',updAutoChecked=false,EDITUID='';const PYOPEN={},SCROLLY={};
function hasUpd(){return !!((UPD&&UPD.hasUpdate)||(S&&S.overview&&S.overview.update&&S.overview.update.hasUpdate))}
const lsGet=()=>{try{return localStorage.getItem('panelToken')||''}catch(e){return ''}};
const lsSet=v=>{try{localStorage.setItem('panelToken',v)}catch(e){}};
async function api(p,m,b,timeoutMs){
  const ms=timeoutMs||30000;let ctrl=null,timer=null;
  try{ctrl=new AbortController();timer=setTimeout(()=>ctrl.abort(),ms)}catch(e){}
  try{
    const r=await fetch(p,{method:m||'GET',headers:{'content-type':'application/json','x-panel-token':lsGet()},body:b?JSON.stringify(b):undefined,signal:ctrl?ctrl.signal:undefined});
    if(timer)clearTimeout(timer);
    if(r.status===401)throw 401;
    return await r.json();
  }catch(e){
    if(timer)clearTimeout(timer);
    if(e===401)throw e;
    if(e&&e.name==='AbortError')throw new Error('请求超时（'+Math.round(ms/1000)+' 秒），服务可能没响应');
    throw new Error('连不上服务：'+(e&&e.message?e.message:e));
  }
}
function showLoadError(msg){
  document.getElementById('app').innerHTML='<div class="loginwrap"><div class="logincard"><div class="mark">'+PLAY+'</div><h1>RexEmby 管理台</h1><p>加载失败：'+esc(msg)+'</p><button class="act" onclick="render()">重试</button><button class="ghost" style="width:100%;margin:12px 0 0" onclick="lsSet(String());render()">重新登录</button></div></div>';
}
const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');
const ctLabel=t=>({music:'音乐',audiobook:'有声书',video:'视频',podcast:'播客'}[t]||t||'视频');
const fmtUp=s=>s<3600?Math.floor(s/60)+' 分钟':s<86400?(s/3600).toFixed(1)+' 小时':(s/86400).toFixed(1)+' 天';
const ICONS={
overview:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="7" height="9" rx="2"/><rect x="14" y="3" width="7" height="5" rx="2"/><rect x="14" y="12" width="7" height="9" rx="2"/><rect x="3" y="16" width="7" height="5" rx="2"/></svg>',
modules:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2l9 5-9 5-9-5 9-5z"/><path d="M3 12l9 5 9-5"/><path d="M3 17l9 5 9-5"/></svg>',
users:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/></svg>',
logs:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1" fill="currentColor"/><circle cx="4" cy="12" r="1" fill="currentColor"/><circle cx="4" cy="18" r="1" fill="currentColor"/></svg>',
diag:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>',
library:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
update:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg>'};
const TABS=[['overview','概览','服务状态与接口地址'],['modules','模块管理','启停模块、参数与账号登录'],['library','媒体库','组合建库、缓存与预加载'],['users','账号','面板密码与播放账号'],['diag','播放诊断','取址耗时与成功率'],['update','在线更新','检查新版本，一键升级'],['logs','日志','最近 100 条请求']];
const PLAY='<svg width="46%" height="46%" viewBox="0 0 24 24" fill="#fff"><path d="M8 5.5v13l11-6.5z"/></svg>';
const GRADS=['linear-gradient(135deg,#007AFF,#3b82f6)','linear-gradient(135deg,#ec4899,#8b5cf6)','linear-gradient(135deg,#06b6d4,#3b82f6)','linear-gradient(135deg,#f59e0b,#ef4444)','linear-gradient(135deg,#10b981,#06b6d4)','linear-gradient(135deg,#8b5cf6,#ec4899)'];
function stat(ic,grad,val,label){return '<div class="stat"><div class="ic" style="background:'+grad+'">'+ic+'</div><b>'+val+'</b><span>'+label+'</span></div>'}
function modIcon(m,i){
  const letter=esc((m.title||'?').replace(/^xn·/,'').slice(0,1));
  if(m.icon)return '<img class="modicon" referrerpolicy="no-referrer" src="'+esc(m.icon)+'" onerror="this.outerHTML=\\'<div class=modicon style=&quot;background:'+GRADS[i%6]+'&quot;>'+letter+'</div>\\'">';
  return '<div class="modicon" style="background:'+GRADS[i%6]+'">'+letter+'</div>';
}
const PLATS=[
{key:'wy',name:'网易云音乐',hint:'扫码 · 可短信',mid:'xiaen.music',login:'login-wy',logout:'logout-wy',cookie:'wy_cookie',icon:'https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/16/5e/ec/165eecfd-abd0-e2dc-c234-a995c42d1bbc/appIconNew-0-0-1x_U007epad-0-1-0-85-220.png/256x256bb.jpg'},
{key:'qq',name:'QQ 音乐',hint:'扫码登录',mid:'xiaen.music',login:'login-tx',logout:'logout-tx',cookie:'tx_cookie',icon:'https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/9c/36/a3/9c36a3bf-36f8-beac-3ff4-eb0352093abd/AppIcon-0-0-1x_U007epad-0-1-0-sRGB-85-220.png/256x256bb.jpg'},
{key:'kg',name:'酷狗音乐',hint:'扫码登录',mid:'xiaen.music',login:'login-kg',logout:'logout-kg',cookie:'kg_cookie',icon:'https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/88/4c/c7/884cc736-acb8-a199-f111-814f8f41e209/AppIcon-0-0-1x_U007epad-0-1-85-220.png/256x256bb.jpg'},
{key:'mg',name:'咪咕音乐',hint:'扫码登录',mid:'xiaen.music',login:'login-mg',logout:'logout-mg',cookie:'mg_cookie',icon:'https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/0d/19/a0/0d19a041-d0a0-1cac-26ed-c7935d433c5f/app_default_icon-0-1x_U007epad-0-1-0-sRGB-85-220-0.png/256x256bb.jpg'},
{key:'bili',name:'哔哩哔哩',hint:'扫码登录',mid:'xiaen.music',login:'login-bili',logout:'logout-bili',cookie:'bl_cookie',icon:'https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/30/58/c2/3058c2ea-4962-90f6-fa61-c78e2f68d61b/AppIcon-0-0-1x_U007epad-0-1-0-sRGB-85-220.png/256x256bb.jpg'},
{key:'kw',name:'酷我音乐',hint:'短信登录',mid:'xiaen.music',login:'login-kw',logout:'logout-kw',cookie:'kw_cookie',icon:'https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/29/8a/f3/298af334-baba-9c28-96e6-4c4ba5ed3e5e/AppIcon-1x_U007emarketing-0-7-0-0-sRGB-85-220-0.png/256x256bb.jpg'},
{key:'qs',name:'汽水音乐',hint:'模块登录页',mid:'xiaen.music',login:'login-qs',logout:'logout-qs',cookie:'qs_cookie',icon:'https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/ba/70/a4/ba70a4b4-79a5-13f5-f14d-0a66e15f0b44/AppIcon-0-0-1x_U007epad-0-1-0-85-220.png/256x256bb.jpg'},
{key:'yt',name:'YouTube Music',hint:'模块登录页',mid:'xiaen.music',login:'login-yt',logout:'logout-yt',cookie:'',icon:'https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/94/06/7f/94067f8a-66ba-d58a-607b-9a7deb1e5532/logo_youtube_music_2024_q4_color-0-0-1x_U007emarketing-0-0-0-7-0-0-0-85-220.png/256x256bb.jpg'},
{key:'sp',name:'Spotify',hint:'粘贴 Cookie',mid:'xiaen.music',login:'',logout:'logout-sp',cookie:'sp_cookie',icon:'https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/b6/7e/e9/b67ee97c-2d08-5e8d-b010-730e05436421/AppIcon-0-0-1x_U007epad-0-1-0-0-85-220.png/256x256bb.jpg'},
{key:'xm',name:'喜马拉雅',hint:'粘贴 Cookie',mid:'xiaen.ximalaya',login:'',logout:'',cookie:'xm_cookie',icon:'https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/b4/02/68/b40268df-ab7d-8a16-b13a-b1d356c3f067/AppIcon-0-0-1x_U007emarketing-0-8-0-sRGB-85-220.png/256x256bb.jpg'}];
function loginMod(mid){return (((S.login||{}).modules||[]).find(m=>m.moduleId===mid))||null}
function platLoggedIn(p){const lm=loginMod(p.mid);return !!(lm&&lm.platforms&&lm.platforms[p.key])}
function platStatus(p){return platLoggedIn(p)?'<span class="loggedin"><i></i>已登录</span>':'<span>'+esc(p.hint)+'</span>'}
function platVisible(p){const lm=loginMod(p.mid);if(!lm)return false;return (lm.actions||[]).some(a=>a.id===p.login||a.id===p.logout)||(lm.cookieParams||[]).some(c=>c.name===p.cookie)}
function platIcon(p){return p.icon?'<img referrerpolicy="no-referrer" src="'+esc(p.icon)+'" alt="'+esc(p.name)+'" onerror="this.outerHTML=&quot;<div class=pletter>'+esc(p.name.slice(0,1))+'</div>&quot;">':'<div class="pletter">'+esc(p.name.slice(0,1))+'</div>'}
function cookieFieldHtml(mid,p){
  return '<label class="fl">粘贴 Cookie 登录 <span class="mono">'+esc(p.name)+'</span>'+(p.hasValue?' · 已设置，留空不改':'')+(p.description?' <button type="button" class="qbtn" aria-expanded="false" title="说明" onclick="toggleDesc(this)">?</button>':'')+'</label>'
    +'<input id="gp-'+mid+'-'+p.name+'" type="password" value="" placeholder="'+(p.hasValue?'••••••（已设置）':'粘贴 Cookie')+'">'
    +(p.description?'<small class="d">'+esc(p.description)+'</small>':'')
    +'<button type="button" class="act" style="width:100%" onclick="saveLoginCookies(\\''+mid+'\\');closePlat()">保存 Cookie</button>'
    +(p.hasValue?'<button type="button" class="danger" style="width:100%;margin-top:10px;padding:10px" onclick="closePlat();clearLoginParam(\\''+mid+'\\',\\''+p.name+'\\')">清除已保存的 Cookie</button>':'');
}
function closePlat(){const el=document.getElementById('platmask');if(el)el.remove()}
function openPlat(key){
  closePlat();
  const p=PLATS.find(x=>x.key===key);const lm=p&&loginMod(p.mid);if(!p||!lm)return;
  const acts=lm.actions||[];const login=acts.find(a=>a.id===p.login);const logout=acts.find(a=>a.id===p.logout);
  const param=(lm.cookieParams||[]).find(c=>c.name===p.cookie);
  let body='<div class="phead">'+platIcon(p)+'<h3>'+esc(p.name)+'</h3><p>'+(platLoggedIn(p)?'已登录 · ':'')+esc(p.hint)+'</p></div>';
  if(login)body+='<button type="button" class="act" style="width:100%" onclick="closePlat();runAction(\\''+p.mid+'\\',\\''+login.id+'\\')">'+esc(login.title)+'</button>';
  if(param)body+=cookieFieldHtml(p.mid,param);
  if(!login&&!param)body+='<p style="text-align:center">暂无可用登录方式</p>';
  if(logout)body+='<button type="button" class="ghost" style="width:100%;margin-right:0" onclick="closePlat();runAction(\\''+p.mid+'\\',\\''+logout.id+'\\')">'+esc(logout.title)+'</button>';
  body+='<button type="button" class="ghost" style="width:100%;margin-right:0" onclick="closePlat()">关闭</button>';
  const mask=document.createElement('div');mask.id='platmask';mask.className='qrmask';
  mask.innerHTML='<div class="qrcard platcard">'+body+'</div>';
  mask.onclick=function(e){if(e.target===mask)closePlat()};
  document.body.appendChild(mask);
}
function openModuleLogin(mid){
  closePlat();
  const lm=loginMod(mid);if(!lm)return;
  const mod=S.modules.find(m=>m.id===mid)||{};
  const p={name:lm.title.replace(/^xn·/,''),hint:'账号登录',icon:mod.icon||''};
  let body='<div class="phead">'+platIcon(p)+'<h3>'+esc(p.name)+'</h3><p>账号登录</p></div>';
  body+=(lm.actions||[]).map(a=>'<button type="button" class="'+(/logout|退出/.test(a.id+a.title)?'ghost':'act')+'" style="width:100%;margin-right:0" onclick="closePlat();runAction(\\''+mid+'\\',\\''+a.id+'\\')">'+esc(a.title)+'</button>').join('');
  body+=(lm.cookieParams||[]).map(c=>cookieFieldHtml(mid,c)).join('');
  body+='<button type="button" class="ghost" style="width:100%;margin-right:0" onclick="closePlat()">关闭</button>';
  const mask=document.createElement('div');mask.id='platmask';mask.className='qrmask';
  mask.innerHTML='<div class="qrcard platcard">'+body+'</div>';
  mask.onclick=function(e){if(e.target===mask)closePlat()};
  document.body.appendChild(mask);
}
function rowIcon(bg,svg){return '<span class="rowic" style="background:'+bg+'">'+svg+'</span>'}
const RI={
  pkg:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/></svg>',
  upd:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg>',
  cache:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/></svg>',
  bolt:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"/></svg>',
  dl:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/></svg>',
  bk:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  pl:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  combo:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M17.5 14v7M14 17.5h7"/></svg>',
  user:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/></svg>',
  imp:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><rect x="3" y="17" width="18" height="4" rx="1"/></svg>',
  py:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 9l-4 3 4 3"/><path d="M16 9l4 3-4 3"/><path d="M14 5l-4 14"/></svg>',
  chk:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 12l2 2 4-4"/><circle cx="12" cy="12" r="9"/></svg>'
};
function loginSectionHtml(){
  const L=S.login||{},ov=S.overview||{},lmods=L.modules||[];
  const plats=PLATS.filter(platVisible);
  const others=lmods.filter(m=>m.moduleId!=='xiaen.music'&&m.moduleId!=='xiaen.ximalaya');
  let h='<div class="card xcard"><h3 onclick="toggleCardHead(this)">'+rowIcon('#007AFF',RI.user)+'<span class="htx"><span>账号登录</span><span class="cardsub">各平台扫码 / Cookie 登录</span></span></h3>'
    +'<p class="hint">点平台图标打开登录界面。网易云 / QQ / 酷狗 / 咪咕 / 哔哩哔哩扫码走本地 CK 登录服务，成功后凭据自动写回；酷我 / 汽水 / YouTube 走模块登录页；Spotify / 喜马拉雅粘贴 Cookie。登录后 VIP / 歌单可用。</p>';
  if(!plats.length&&!others.length)h+='<div class="empty">暂无需要登录的模块</div>';
  else{
    h+='<div class="plats">'
      +plats.map(p=>'<button type="button" class="plat" onclick="openPlat(\\''+p.key+'\\')">'+platIcon(p)+'<b>'+esc(p.name)+'</b>'+platStatus(p)+'</button>').join('')
      +others.map(lm=>{const mod=S.modules.find(m=>m.id===lm.moduleId)||{};const p={name:lm.title.replace(/^xn·/,''),icon:mod.icon||''};
        return '<button type="button" class="plat" onclick="openModuleLogin(\\''+lm.moduleId+'\\')">'+platIcon(p)+'<b>'+esc(p.name)+'</b>'+(lm.loggedIn?'<span class="loggedin"><i></i>已登录</span>':'<span>账号登录</span>')+'</button>'}).join('')
      +'</div>';
  }
  const music=loginMod('xiaen.music');
  if(music&&(music.actions||[]).some(a=>a.id==='sync-login-state'))
    h+='<button type="button" class="act" style="width:100%" onclick="runAction(\\'xiaen.music\\',\\'sync-login-state\\')">同步登录状态</button>';
  h+='<button type="button" class="ptoggle" aria-expanded="false" onclick="toggleParams(this)">▸ CK 登录服务配置'+(ov.ckLoginKeySet?'（Key 已设置）':'（Key 未设置）')+'</button><div class="pbody">'
    +'<p class="hint">扫码取码走本地 CK 登录服务（与 RexEmby 同机，默认 3900 端口）。没填 Key 或连不上时扫码会提示，也可粘贴 Cookie 登录。</p>'
    +'<label class="fl">CK 登录服务地址</label><input id="ckloginurl" type="text" value="'+esc(ov.ckLoginUrl||'http://127.0.0.1:3900')+'" placeholder="http://127.0.0.1:3900">'
    +'<label class="fl">CK 登录服务 Key'+(ov.ckLoginKeySet?' · 已设置，留空不改':' · 未设置')+'</label><input id="ckloginkey" type="password" value="" placeholder="'+(ov.ckLoginKeySet?'••••••（已设置）':'填 CK 服务的访问 Key')+'">'
    +'<button type="button" class="act" onclick="saveCkLogin()">保存 CK 登录配置</button></div></div>';
  return h;
}
function openMore(){goTab('more')}
const stateKey=s=>{try{return JSON.stringify(s,(k,v)=>k==='uptimeSec'?0:v)}catch(e){return ''}};
// 导航切换：先用已加载数据立即换页（不等接口），再后台刷新数据，有变化才无动画重绘并保持滚动位置
function goTab(t){
  if(t===tab){window.scrollTo({top:0,behavior:'smooth'});return}
  SCROLLY[tab]=window.scrollY||0;
  tab=t;
  if(!S){render();return}
  paint(true);
  window.scrollTo(0,SCROLLY[t]||0);
  const before=stateKey(S);
  api('/api/panel/state','GET',null,10000).then(ns=>{
    if(tab!==t||!ns||!ns.overview)return;
    const changed=stateKey(ns)!==before;
    S=ns;
    if(!changed)return;
    const ae=document.activeElement;
    if(ae&&/INPUT|TEXTAREA|SELECT/.test(ae.tagName))return;
    if(document.getElementById('qrmask'))return;
    const y=window.scrollY||0;
    paint(false);
    window.scrollTo(0,y);
  }).catch(()=>{});
}
function morePageHtml(){
  const items=TABS.filter(t=>['diag','update','logs'].includes(t[0]));
  return '<div class="morepage">'+items.map(t=>'<button type="button" class="moreitem" onclick="goTab(\\''+t[0]+'\\')"><span class="mic">'+ICONS[t[0]]+'</span><span class="mtx"><b>'+t[1]+(t[0]==='update'&&hasUpd()?'<i class="inlinedot"></i>':'')+'</b><span>'+(t[0]==='update'&&hasUpd()?'有新版本 v'+esc((UPD&&UPD.latestVersion)||S.overview.update.latestVersion||'')+'，点开更新':t[2])+'</span></span><span class="chev">›</span></button>').join('')+'</div>';
}
async function render(){
  try{S=await api('/api/panel/state','GET',null,10000)}catch(e){
    if(e!==401){showLoadError(e&&e.message?e.message:String(e));return}
    document.getElementById('app').innerHTML='<div class="loginwrap"><div class="logincard"><div class="mark">'+PLAY+'</div><h1>RexEmby 管理台</h1><p>音乐 · 有声书 · 播客</p><input id="pw" type="password" placeholder="面板密码" onkeydown="if(event.key===\\'Enter\\')login()"><button class="act" onclick="login()">登 录</button></div></div>';
    const pw=document.getElementById('pw');if(pw)pw.focus();return}
  paint(false);
  if(S&&S.catpawBundle&&S.catpawBundle.busy&&!catbPollTimer){catbWasBusy=true;catbPollTimer=setTimeout(pollCatBundle,1200)}
}
function paint(anim){
  try{
  if(!S||!S.overview||!Array.isArray(S.modules))throw new Error('服务返回的数据不完整');
  const o=S.overview,cur=TABS.find(t=>t[0]===tab)||['more','更多','播放诊断、在线更新与日志'];
  let h='<div class="layout"><aside>'
    +'<div class="logo"><div><b>RexEmby</b><span>音乐 · 有声书 · 播客</span></div></div>'
    +TABS.map(t=>'<button class="navbtn'+(tab===t[0]?' on':'')+'" data-tab="'+t[0]+'" onclick="goTab(\\''+t[0]+'\\')">'+ICONS[t[0]]+t[1]+(t[0]==='update'&&hasUpd()?'<i class="reddot"></i>':'')+'</button>').join('')
    +'<button class="navbtn morenav'+(['more','diag','update','logs'].includes(tab)?' on':'')+'" onclick="openMore()"><svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>更多'+(hasUpd()?'<i class="reddot"></i>':'')+'</button>'
    +'<div class="sidefoot"><span class="dot"></span>服务运行中<br>版本 v'+esc(o.version||'?')+' · 已运行 '+fmtUp(o.uptimeSec)+'</div></aside>';
  h+='<div class="content"><div class="topbar"><div><h2>'+cur[1]+'</h2></div><span class="sub">'+cur[2]+'</span><div class="sp"></div>'
    +'<span class="pill"><span class="dot"></span><b>运行中</b> '+fmtUp(o.uptimeSec)+'</span>'
    +'<button class="refresh" onclick="render()">刷新</button></div><main'+(anim?' class="pagein"':'')+'>'
    +'<div class="mtitle"><h1>'+cur[1]+'</h1><span class="runpill"><i></i>运行中 · '+fmtUp(o.uptimeSec)+'</span></div>';
  if(tab==='more'){
    h+=morePageHtml();
  }else if(tab==='overview'){
    if(o.security&&o.security.defaultAdmin)h+='<div class="alertrow" onclick="goTab(\\'users\\')"><span style="font-size:20px">⚠️</span><div class="atx"><b>默认账号未改密码</b><span>播放账号还是 admin/admin，点这里去改</span></div><span class="chev">›</span></div>';
    h+='<div class="stats stats3">'
      +stat(ICONS.modules,GRADS[0],o.enabledModules+' / '+o.moduleCount,'启用模块')
      +stat(ICONS.overview,GRADS[1],o.libraryCount,'媒体库')
      +stat(ICONS.logs,GRADS[2],o.itemCount,'已注册条目')
      +stat(ICONS.diag,GRADS[4],o.cacheCount,'缓存条目')
      +stat(ICONS.users,GRADS[3],o.userCount,'播放账号')
      +stat(ICONS.update,GRADS[5],'v'+esc(o.version||'?'),'当前版本')+'</div>';
    h+='<div class="card"><h3><span class="bar"></span>服务接口</h3><p class="hint">在 Rex 里添加资源库时填下面的地址（点地址可复制），账号在「账号」页管理。</p>'
      +'<div class="svcrows">'+o.interfaces.map(i=>'<div class="svcrow" title="点击复制" onclick="navigator.clipboard&&navigator.clipboard.writeText(\\''+esc(i.url)+'\\')"><div class="stx"><b>'+esc(i.name)+'</b><small>'+esc(i.url)+' · '+esc(i.desc)+'</small></div><span class="cp">⧉</span></div>').join('')+'</div>'
      +'<table class="svctable"><thead><tr><th>协议</th><th>地址</th><th>说明</th></tr></thead><tbody>'
      +o.interfaces.map(i=>'<tr><td><b>'+esc(i.name)+'</b></td><td class="mono copy" title="点击复制" onclick="navigator.clipboard&&navigator.clipboard.writeText(\\''+esc(i.url)+'\\');this.style.color=\\'#34d399\\'">'+esc(i.url)+'</td><td style="color:var(--mut)">'+esc(i.desc)+'</td></tr>').join('')
      +'</tbody></table></div>';
    h+='<div class="seclabel">模块</div><div class="allmods" onclick="goTab(\\'modules\\')">查看全部模块<span>'+o.enabledModules+' / '+o.moduleCount+' 已启用</span><span class="chev">›</span></div>';
  }
  if(tab==='modules'){
    const pyOn=!S.overview||S.overview.pySourcesEnabled!==false;
    h+='<div class="seclabel">全部模块</div><div class="mods">'+S.modules.map((mod,i)=>{
      const hh=mod.py?(mod.health||null):null;
      const cap=!mod.py?'':!hh?'<span class="pycap none">未检测</span>':hh.status==='ok'?'<span class="pycap ok">● 可用</span>':hh.status==='degraded'?'<span class="pycap deg">● 部分失效</span>':'<span class="pycap bad">● 已失效</span>';
      const expandable=mod.globalParams.length>0||(mod.actions||[]).length>0||mod.py||mod.custom;
      const detailOpen=!!PYOPEN[mod.id];
      let c='<div class="mod"><div class="modhead">'+modIcon(mod,i)+'<div class="tt"><b class="rename" title="点一下改名" onclick="renameModule(\\''+mod.id+'\\')">'+esc(mod.title)+' <span class="pen">✎</span>'+cap+'</b><span>v'+esc(mod.version)+(mod.globalParams.length?' · '+mod.globalParams.length+' 项参数':'')+'</span></div>'
        +(expandable?'<button type="button" class="chevbtn" aria-expanded="'+detailOpen+'" title="展开 / 收回详情" onclick="toggleDetail(this)">'+(detailOpen?'⌄':'›')+'</button>':'')
        +'<label class="switch" title="启用 / 停用"><input type="checkbox" id="en-'+mod.id+'"'+(mod.enabled?' checked':'')+' onchange="saveModule(\\\''+mod.id+'\\\',true)"><i></i></label></div>';
      if(expandable){
        c+='<button type="button" class="ptoggle" aria-expanded="'+detailOpen+'" onclick="toggleParams(this)">'+(detailOpen?'▾ ':'▸ ')+(mod.globalParams.length?'模块参数（'+mod.globalParams.length+' 项）':'详情')+'</button><div class="pbody'+(detailOpen?' open':'')+'">';
        if(mod.py){
          const badge=!hh?'<span style="color:#8E8E93">● 未检测</span>':hh.status==='ok'?'<span style="color:#248A3D">● 可用</span>':hh.status==='degraded'?'<span style="color:#B25E00">● 部分失效</span>':'<span style="color:#D70015">● 已失效</span>';
          const pyOpen=!!PYOPEN[mod.id];
          c+='<div style="font-size:13px;line-height:1.7"><button type="button" class="pyhead" aria-expanded="'+pyOpen+'" title="点一下展开 / 收回检测详情" onclick="togglePy(this,\\''+mod.id+'\\')"><b>py 源检测</b>'+badge+'<span class="pychev">'+(pyOpen?'▾':'▸')+'</span></button><div class="pbody'+(pyOpen?' open':'')+'">'
            +(hh?'<span style="color:var(--mut)">'+new Date(hh.checkedAt).toLocaleString()+'</span><br><span style="color:var(--mut)">'+esc(hh.summary||'')+'</span>':'<span style="color:var(--mut)">导入时自动测，也可手动测</span>')
            +((hh&&hh.steps&&hh.steps.length)?'<br>'+hh.steps.map(st=>'<span style="color:'+(st.ok?'#248A3D':'#D70015')+'">'+(st.ok?'✓':'✗')+'</span> '+esc(st.name)+'<span style="color:var(--mut)"> '+esc(st.detail||'')+'</span>').join('<br>'):'')
            +'<br><button type="button" class="ghost" style="margin-top:8px" onclick="checkPy(\\''+mod.id+'\\')">重新检测</button></div></div>';
        }
        for(const p of mod.globalParams){
          c+='<label class="fl">'+esc(p.title)+' <span class="mono">'+esc(p.name)+'</span>'+(p.hasValue&&p.sensitive?' · 已设置，留空不改':'')+(p.description?' <button type="button" class="qbtn" aria-expanded="false" title="说明" onclick="toggleDesc(this)">?</button>':'')+'</label>';
          if(p.enumOptions)c+='<select id="gp-'+mod.id+'-'+p.name+'">'+p.enumOptions.map(o=>'<option value="'+esc(o.value)+'"'+(o.value===p.value?' selected':'')+'>'+esc(o.title)+'</option>').join('')+'</select>';
          else c+='<input id="gp-'+mod.id+'-'+p.name+'" type="'+(p.sensitive?'password':'text')+'" value="'+esc(p.value||'')+'" placeholder="'+(p.sensitive&&p.hasValue?'••••••（已设置）':'')+'">';
          if(p.description)c+='<small class="d">'+esc(p.description)+'</small>';
        }
        if((mod.actions||[]).length){c+='<label class="fl" style="margin-top:14px">模块操作</label>'+mod.actions.map(a=>'<button type="button" class="act" style="width:100%;margin-top:8px;background:#EAF3FF;color:#007AFF;box-shadow:none" onclick="runAction(\\''+mod.id+'\\',\\''+a.id+'\\')">'+esc(a.title)+'</button>').join('');}
        if(((S.login||{}).modules||[]).some(m=>m.moduleId===mod.id))c+='<p class="hint" style="margin:10px 0 0">本模块的账号登录 / Cookie 在下方「账号登录」区统一管理。</p>';
        c+='<button class="act" style="width:100%;margin-top:14px" onclick="saveModule(\\''+mod.id+'\\')">保存</button>'
          +(mod.custom?'<button class="danger" style="width:100%;margin-top:10px;padding:10px" onclick="delModule(\\''+mod.id+'\\')">删除导入模块</button>':'')
          +'</div>';
      }
      c+='</div>';
      return c;
    }).join('')+'</div>';
    h+='<div class="seclabel">管理与高级</div><div class="group">';
    h+=loginSectionHtml();
    h+='<div class="card xcard"><h3 onclick="toggleCardHead(this)">'+rowIcon('#5856D6',RI.imp)+'<span class="htx"><span>导入自备模块 / py 源</span><span class="cardsub">粘贴或选 .js / .py 文件</span></span></h3><p class="hint">粘贴 Forward / Rex 模块源码，或 TVBox Python 爬虫源（.py）。py 源导入后自动做失效检测：分类、列表、章节、播放逐项测，卡片上显示可用 / 部分失效 / 已失效，之后每天自动复测。只导入自己信任的源。</p>'
      +'<label class="fl">选文件（.js / .py）</label><input id="impfile" type="file" accept=".js,.py" onchange="loadImportFile()">'
      +'<label class="fl">文件名（可选，py 源填 xxx.py）</label><input id="impname" type="text" placeholder="my-module.js 或 听书源.py">'
      +'<label class="fl">模块源码</label><textarea id="impsrc" rows="8" placeholder="粘贴模块源码…"></textarea>'
      +'<div class="btnrow"><button class="act" onclick="importModule()">导入模块</button><button class="ghost" onclick="checkAllPy()">检测全部 py 源</button></div></div>';
    h+='<div class="irow">'+rowIcon('#FF9500',RI.py)+'<div class="itx"><b>py 源总开关</b><small>'+(pyOn?'已开启，TVBox Python 源可运行':'已关闭，不运行 python')+'</small></div><label class="switch" title="py 源总开关"><input type="checkbox" id="py-toggle"'+(pyOn?' checked':'')+' onchange="togglePySources(this)"><i></i></label></div>'
      +'<div class="irow">'+rowIcon('#34C759',RI.chk)+'<div class="itx"><b>检测全部 py 源</b><small>分类、列表、章节、播放逐项测</small></div><button type="button" class="ghost" style="margin:0;padding:8px 14px" onclick="checkAllPy()">检测</button></div></div>';
  }
  if(tab==='library'){
    const c=S.cache||{cats:{}},cats=c.cats||{};
    const catName={list:'列表缓存',detail:'详情缓存',search:'搜索缓存',cover:'封面缓存',resource:'取址缓存'};
    const fmtB=b=>b>1048576?(b/1048576).toFixed(1)+' MB':b>1024?(b/1024).toFixed(1)+' KB':b+' B';
    const mu=S.moduleUpdate||{};
    const bd=S.bundle||{};
    const bdMods=bd.modules||[];
    const bdTime=bd.lastCheckAt?(()=>{const d=new Date(bd.lastCheckAt);return (d.getMonth()+1)+'/'+d.getDate()+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0')})():'未检查';
    h+='<div class="seclabel">模块包与更新</div><div class="group">'
      +'<div class="card xcard"><h3 onclick="toggleCardHead(this)">'+rowIcon('#007AFF',RI.pkg)+'<span class="htx"><span>模块包</span><span class="cardsub">'+esc(bd.version||'未接入')+(bdMods.length?' · '+bdMods.length+' 个模块':'')+'</span></span></h3><p class="hint">'
      +(bdMods.length?bdMods.length+' 个模块的加密包，安装即用、自动更新，更新失败保留旧版。':'作者模块的加密包，自动更新，更新失败保留旧版。在下方「高级」里填包地址和授权码接入，服务端只在内存运行，明文不落盘。')
      +'</p>'
      +'<div class="bdrow"><div class="lab">模块包版本</div><div class="val">'+esc(bd.version||'未接入')+'</div></div>'
      +'<div class="bdrow"><div class="lab">包 md5</div><div class="val mono">'+esc(bd.md5||'—')+'</div></div>'
      +'<div class="bdrow"><div class="lab">已加载模块</div><div class="val">'+(bdMods.map(m=>esc(m.title)+' '+esc(m.version)).join('、')||'无')+'</div></div>'
      +'<div class="bdrow"><div class="lab">上次检查</div><div class="val">'+esc(bdTime)+'</div></div>'
      +(bd.lastError?'<p style="color:var(--bad);font-size:13px;margin:12px 0 0">上次更新失败，保留旧版：'+esc(bd.lastError)+'</p>':'')
      +'<button class="bdcheck" id="bdcheckbtn" onclick="checkBundle()"'+(bd.checking?' disabled':'')+'>'+(bd.checking?'检查中…':'检查模块包更新')+'</button>'
      +'<details class="bdadv"'+(bd.configured?'':' open')+'><summary>高级：包地址与授权码配置</summary>'
      +'<label class="fl">bundle.md5 地址</label><input id="bdmd5" type="text" value="'+esc(bd.md5Url||'')+'" placeholder="https://…/bundle.md5">'
      +'<label class="fl">bundle.enc 地址</label><input id="bdenc" type="text" value="'+esc(bd.encUrl||'')+'" placeholder="https://…/bundle.enc">'
      +'<label class="fl">解密服务地址</label><input id="bddec" type="text" value="'+esc(bd.decryptUrl||'')+'" placeholder="https://…（POST /decrypt）">'
      +'<label class="fl">授权码</label><input id="bdtoken" type="password" autocomplete="off" placeholder="'+(bd.tokenSet?'已设置，留空不改':'填作者给的授权码')+'">'
      +'<p class="hint" style="margin:6px 0 0">授权码保存后不回显；地址留空则用环境变量或 data/bundle-defaults.json 里的默认。</p>'
      +'<button class="act" onclick="saveBundle()">保存配置</button></details></div>'
      +'<div class="card xcard"><h3 onclick="toggleCardHead(this)">'+rowIcon('#34C759',RI.upd)+'<span class="htx"><span>模块更新（hub）</span><span class="cardsub">上次 '+(mu.lastCheck?new Date(mu.lastCheck).toLocaleString():'未检查')+'</span></span></h3><p class="hint">从你的 hub 拉取模块更新，版本有新则更新并重载，失败保留旧版。</p>'
      +'<div class="kv"><span>已加载模块</span><b>'+S.modules.map(m=>esc(m.title)+' '+esc(m.version)).join('、')+'</b></div>'
      +'<div class="kv"><span>上次检查</span><b>'+(mu.lastCheck?new Date(mu.lastCheck).toLocaleString():'未检查')+'</b></div>'
      +((mu.results||[]).length?mu.results.map(r=>'<div class="kv"><span>'+esc(r.id)+' '+esc(r.current)+(r.latest?' → '+esc(r.latest):'')+'</span><b>'+esc(r.status)+'</b></div>').join(''):'')
      +'<button class="act" onclick="checkModuleUpdate()">检查模块更新</button></div></div>';
    const pl=S.preload||{};
    const dl=S.downloads||{};
    const bk=S.backup||{};
    h+='<div class="seclabel">缓存与备份</div><div class="group">'
      +'<div class="card xcard"><h3 onclick="toggleCardHead(this)">'+rowIcon('#AF52DE',RI.cache)+'<span class="htx"><span>数据缓存</span><span class="cardsub">'+c.count+' 条 · '+fmtB(c.bytes||0)+'</span></span></h3><p class="hint">列表 5 分钟、详情 10 分钟、搜索 5 分钟、取址 15 分钟；播放解析命中缓存时出声最快。</p>'
      +'<div class="kv"><span>缓存条目</span><b>'+c.count+'</b></div>'
      +'<div class="kv"><span>占用空间（估算）</span><b>'+fmtB(c.bytes||0)+'</b></div>'
      +'<div class="kv"><span>命中 / 未命中</span><b>'+c.hits+' / '+c.misses+'</b></div>'
      +Object.keys(catName).map(k=>'<div class="kv"><span>'+catName[k]+'</span><b>'+(cats[k]?.count||0)+' 条 · '+fmtB(cats[k]?.bytes||0)+' · 命中 '+(cats[k]?.hits||0)+'</b></div>').join('')
      +'<button class="ghost" onclick="cacheRefresh()">刷新全部库</button><button class="danger" style="padding:11px 22px;border-radius:12px;margin-top:16px" onclick="cacheClear()">一键清理缓存</button></div>'
      +'<div class="card xcard"><h3 onclick="toggleCardHead(this)">'+rowIcon('#FF9500',RI.bolt)+'<span class="htx"><span>下一首 / 下一集预加载</span><span class="cardsub">'+(pl.enabled?'已开启':'已关闭')+' · 触发 '+(pl.triggered||0)+' 次</span></span></h3><p class="hint">当前开始播放即后台预解析下一首/下一集取址（只 1 个），连播切歌秒开。</p>'
      +'<div class="swline"><label class="switch"><input type="checkbox" id="preloadsw"'+(pl.enabled?' checked':'')+' onchange="setPreload(this.checked)"><i></i></label>'
      +'<span>已触发 '+(pl.triggered||0)+' 次 · 命中 '+(pl.hits||0)+' 次</span></div>'
      +((pl.last||[]).length?'<div style="margin-top:14px">'+pl.last.map(r=>'<div class="kv"><span>'+esc(r.from)+' → '+esc(r.next)+'</span><b>'+(r.ok===null?'预加载中':r.ok?'已就绪':'失败')+'</b></div>').join('')+'</div>':'<p class="hint" style="margin-top:14px">还没有预加载记录，播放一首后这里会显示。</p>')
      +'</div>'
      +'<div class="card xcard"><h3 onclick="toggleCardHead(this)">'+rowIcon('#32ADE6',RI.dl)+'<span class="htx"><span>下载缓存</span><span class="cardsub">'+(dl.count||0)+' 个文件 · 上限 '+(dl.maxMB||2048)+' MB</span></span></h3><p class="hint">播放过的歌曲/章节后台下载到服务器本地，再播直接走本地文件，出声快、不重复拉上游。HLS 不缓存，超上限按最久未播自动清理。</p>'
      +'<div class="swline"><label class="switch"><input type="checkbox" id="dlsw"'+(dl.enabled?' checked':'')+' onchange="saveDownloads()"><i></i></label>'
      +'<span>'+(dl.count||0)+' 个文件 · '+fmtB(dl.bytes||0)+(dl.downloading?' · 下载中 '+dl.downloading:'')+'</span></div>'
      +'<label class="fl">缓存上限（MB）</label><input id="dlmax" type="number" min="64" step="64" value="'+esc(dl.maxMB||2048)+'">'
      +'<button class="act" onclick="saveDownloads()">保存</button><button class="danger" style="padding:11px 22px;border-radius:12px;margin-left:10px" onclick="clearDownloads()">清空下载缓存</button>'
      +((dl.recent||[]).length?'<div style="margin-top:14px">'+dl.recent.map(x=>'<div class="kv"><span>'+esc(x.title||x.id)+'</span><b>'+fmtB(x.size||0)+'</b></div>').join('')+'</div>':'')
      +'</div>'
      +'<div class="card xcard"><h3 onclick="toggleCardHead(this)">'+rowIcon('#5856D6',RI.bk)+'<span class="htx"><span>定时备份</span><span class="cardsub">上次 '+(bk.lastAt?new Date(bk.lastAt).toLocaleString():'未备份')+'</span></span><label class="switch" onclick="event.stopPropagation()"><input type="checkbox" id="bksw"'+(bk.enabled!==false?' checked':'')+' onchange="saveBackup()"><i></i></label></h3><p class="hint">自动备份配置、账号、收藏、进度、歌单、统计与模块登录状态。备份含凭据，只存服务器本地，别外传。</p>'
      +'<div class="switchrow"><span class="lab">自动备份</span><span class="mut">上次 '+(bk.lastAt?new Date(bk.lastAt).toLocaleString():'未备份')+'</span></div>'
      +(bk.lastError?'<p style="color:var(--bad);font-size:13px;margin:10px 0 0">上次备份失败：'+esc(bk.lastError)+'</p>':'')
      +'<div class="grid2"><div><label class="fl">间隔（小时）</label><input id="bkhours" type="number" min="1" max="720" value="'+esc(bk.intervalHours||24)+'"></div>'
      +'<div><label class="fl">保留份数</label><input id="bkkeep" type="number" min="1" max="30" value="'+esc(bk.keep||7)+'"></div></div>'
      +'<div class="btnrow"><button class="act" onclick="saveBackup()">保存</button><button class="ghost" onclick="createBackupNow()">立即备份</button></div>'
      +'<div class="subsec"><div class="st">从备份文件恢复</div><p class="hint" style="margin:4px 0 10px">恢复后服务会重启。</p>'
      +'<input id="bkrestorefile" type="file" accept=".gz,application/gzip">'
      +'<div class="btnrow"><button class="ghost" onclick="restoreBackupFile()">上传恢复</button></div></div>'
      +'<div class="subsec"><div class="st">已有备份</div>'
      +((bk.files||[]).length?bk.files.map(f=>'<div class="bkrow"><div class="meta"><b>'+esc(f.name)+'</b><small>'+new Date(f.at).toLocaleString()+' · '+fmtB(f.size||0)+'</small></div><div class="bkbtns"><button class="ghost" data-name="'+esc(f.name)+'" onclick="backupDownload(this.dataset.name)">下载</button><button class="ghost" data-name="'+esc(f.name)+'" onclick="backupRestore(this.dataset.name)">恢复</button><button class="danger" data-name="'+esc(f.name)+'" onclick="backupDelete(this.dataset.name)">删除</button></div></div>').join(''):'<p class="hint" style="margin:8px 0 0">还没有备份。</p>')
      +'</div></div></div>';
    h+='<div class="seclabel">歌单</div><div class="group">'
      +'<div class="card xcard"><h3 onclick="toggleCardHead(this)">'+rowIcon('#FF2D55',RI.pl)+'<span class="htx"><span>歌单导入 / 导出</span><span class="cardsub">'+((S.playlists||[]).length)+' 个歌单</span></span></h3><p class="hint">导出 JSON 或 M3U 都带条目信息，换一台 RexEmby 导入即可恢复歌单。导入时可以自己起歌单名字，留空就用文件里的名字；同名歌单会合并去重。</p>'
      +(((S.playlists||[]).length)?S.playlists.map(pl=>'<div class="kv"><span><b style="color:var(--txt)">'+esc(pl.name)+'</b> · '+esc(pl.owner)+'</span><b>'+pl.count+' 首</b></div>').join(''):'<p class="hint">还没有用户歌单，在 Rex 里建「我喜欢」或播放列表后这里会显示。</p>')
      +'<div class="btnrow"><button class="act" data-format="json" onclick="exportPlaylists(this.dataset.format)">导出 JSON</button><button class="ghost" data-format="m3u" onclick="exportPlaylists(this.dataset.format)">导出 M3U</button></div>'
      +'<div class="subsec"><div class="st">导入歌单</div>'
      +'<label class="fl">歌单名字（选填）</label><input id="plname" type="text" maxlength="80" placeholder="自己起个名字，留空用文件里的名字">'
      +'<label class="fl">歌单文件（JSON / M3U）</label><input id="plfile" type="file" accept=".json,.m3u,.m3u8,application/json,audio/x-mpegurl">'
      +'<label class="fl">或粘贴导出内容</label><textarea id="pltext" rows="5" placeholder="粘贴 JSON 或 M3U…"></textarea>'
      +'<div class="btnrow"><button class="act" onclick="importPlaylists()">导入歌单</button></div></div></div></div>';
    const cb=S.catpawBundle||{};
    const cbST={running:['ok','● 运行中'],updating:['deg','● 更新中'],checking:['deg','● 检查中'],disabled:['none','● 已停用'],stopped:['none','● 已停止'],error:['bad','● 异常'],unconfigured:['none','● 未订阅']};
    const cbS=cbST[cb.status]||cbST.unconfigured;
    const cbErrCached=!!cb.configured&&cb.status==='error'&&!!cb.hasLocalBundle;
    const cbProg=catbProgressInfo(cb);
    const cbSubLabel=cb.configured?(cbErrCached?'重新订阅':'订阅 / 更新'):'订阅';
    const cbSubCls=cbErrCached?'ghost':'act';
    h+='<div class="seclabel">猫源视频（CatPawOpen）</div><div class="group">'
      +'<div class="card xcard'+(cb.configured?'':' open')+'"><h3 onclick="toggleCardHead(this)">'+rowIcon('#5856D6',RI.pkg)+'<span class="htx"><span>整包订阅（.md5 / index.js）</span><span class="cardsub">'+(cb.configured?(esc(cb.md5Short||'')+' · '+(cb.loadedCount||0)+' / '+(cb.siteCount||0)+' 站'):'粘贴 index.js.md5 整包链接，自动校验 MD5 并更新')+'</span></span><span class="pycap '+cbS[0]+'">'+cbS[1]+'</span></h3>'
      +'<p class="hint">直接贴整包订阅链接：支持 …/dist/index.js.md5 或 …/dist/index.js。自动下载并校验 MD5、拉取 sources 源清单（逐个校验 revision），整包跑在独立子进程、只监听 127.0.0.1，每 6 小时自动比对更新；站点在 Emby 里各是一个「猫源 · 名称」视频库。</p>'
      +'<label class="fl">整包订阅链接（.md5 或 index.js）</label><input id="catburl" type="text" placeholder="https://raw.githubusercontent.com/woleigedouer/CatPawOpen/main/dist/index.js.md5" value="'+esc(cb.url||'')+'">'
      +'<div class="btnrow"><button class="'+cbSubCls+'" id="catbsubbtn" onclick="subscribeCatBundle()">'+cbSubLabel+'</button>'
      +(cbErrCached?'<button class="act" onclick="restartCatBundle()">重试启动（不重下）</button>':'')
      +(cb.configured?'<button class="ghost" onclick="checkCatBundle()">检查更新</button>'+(cbErrCached?'':'<button class="ghost" onclick="restartCatBundle()">重启</button>')+'<button class="danger" onclick="removeCatBundle()">移除</button>':'')+'</div>'
      +(cb.lastError?'<p class="catberr">'+esc(cb.lastError)+'</p>':'')
      +'<div class="catbprog" id="catbprog"'+(cb.busy?'':' hidden')+'><div class="catbproghead"><b id="catbproglabel">'+esc(cbProg.label)+'</b><span id="catbprogpct">'+esc(cbProg.right)+'</span></div><div class="catbprogtrack'+(cb.busy&&cbProg.indet?' indet':'')+'" id="catbprogtrack"><i id="catbprogfill" style="width:'+(cb.busy&&cbProg.pct!==null?cbProg.pct+'%':'0')+'"></i></div></div>';
    const catbCfgOff=cb.running?'':(!cb.configured?'先订阅并启用整包，才能打开配置中心':cb.status==='disabled'?'整包已停用：先在下方打开「启用整包」开关':cb.status==='error'?'整包异常：先看错误提示或点「重启」':(cb.status==='updating'||cb.status==='starting')?'整包正在更新 / 启动，稍等几秒再试':cb.status==='stopped'?'整包已停止：点「重启」或打开启用开关':'整包未运行');
    h+='<div class="subsec catbcfg"><div class="st">配置中心</div><p class="hint">网盘扫码 / Cookie（夸克、UC、115、阿里、百度、迅雷等）、TG、弹幕、站源参数；通过面板登录保护访问，不额外暴露端口。</p>'
      +'<div class="catbcfgrow">'
      +(cb.running?'<a class="catbopen" href="/api/panel/catpaw-bundle/ui/'+(lsGet()?'?t='+encodeURIComponent(lsGet()):'')+'" target="_blank" rel="noopener">打开配置中心</a><small class="catbcfgnote">新标签页打开 · 受面板登录保护</small>':'<span class="catbopen off" aria-disabled="true">打开配置中心</span><small class="catbcfgoff">'+esc(catbCfgOff)+'</small>')
      +'</div></div>';
    if(cb.configured){
      h+='<div class="subsec"><div class="st">整包状态</div>'
        +'<div class="irow"><div class="itx"><b>启用整包</b><small>关闭会停止子进程并隐藏全部整包视频库；未订阅时完全不启动</small></div><label class="switch"><input type="checkbox"'+(cb.enabled?' checked':'')+' onchange="toggleCatBundle(this.checked)"><i></i></label></div>'
        +'<div class="catbstat">'
        +'<div><small>运行状态</small><b>'+cbS[1].replace('● ','')+(cb.port?' · 127.0.0.1:'+cb.port:'')+'</b></div>'
        +'<div><small>MD5</small><b class="mono">'+esc(cb.md5Short||'—')+'</b></div>'
        +'<div><small>视频站点</small><b>'+(cb.loadedCount||0)+' / '+(cb.siteCount||0)+' 已启用加载</b></div>'
        +'<div><small>上次检查</small><b>'+(cb.lastCheckAt?new Date(cb.lastCheckAt).toLocaleString():'—')+'</b></div>'
        +'<div><small>上次更新</small><b>'+(cb.lastUpdateAt?new Date(cb.lastUpdateAt).toLocaleString():'—')+'</b></div>'
        +'<div><small>自动检查</small><b>每 '+(cb.updateIntervalHours||6)+' 小时</b></div>'
        +'</div>'
        +((cb.warnings||[]).length?'<p class="catbwarn">源下载告警（'+cb.warnings.length+'）：'+esc(cb.warnings.slice(0,3).join('；'))+'</p>':'')
        +((cb.hasLocalBundle&&cb.status==='error')?'<p class="hint" style="margin:6px 0 0">本机已保存验证通过的整包文件（MD5 '+esc(cb.md5Short||'—')+'），点「重试启动（不重下）」直接从本地启动，不会重新下载。</p>':'')
        +'</div>';
      if((cb.sites||[]).length){
        h+='<details class="catbsites"><summary>站点列表（'+cb.sites.length+' 个，可单独启停）</summary>'+cb.sites.map(function(site){
          const on=site.loaded&&site.enabled;
          const cap=site.loaded?(site.enabled?'ok':'none'):'bad';
          const txt=site.loaded?(site.enabled?'● 启用':'● 停用'):'● 未加载';
          return '<div class="catrow"><div class="catmeta"><b>'+esc(site.name||site.key)+' <span class="pycap '+cap+'">'+txt+'</span></b><small>'+esc(site.key)+(site.filename?' · '+esc(site.filename):'')+'</small></div><div class="catbtns"><label class="switch" title="启用 / 停用该站"><input type="checkbox" data-k="'+esc(site.key)+'"'+(on?' checked':'')+' onchange="toggleCatBundleSite(this.dataset.k,this.checked)"><i></i></label></div></div>';
        }).join('')+'</details>';
      }
    }
    h+='</div>'
      +'<div class="card xcard"><h3 onclick="toggleCardHead(this)">'+rowIcon('#FF2D55',RI.pkg)+'<span class="htx"><span>猫源视频（单源）</span><span class="cardsub">'+((S.catpaw||[]).filter(c=>c.enabled).length)+' / '+((S.catpaw||[]).length)+' 已启用 · Emby 视频库</span></span></h3>'
      +'<p class="hint">添加 CatPawOpen 单文件 JS 源（原始地址或粘贴源码）。启用的猫源会在 Emby 里显示为「猫源 · 名称」视频库：库 → 分类 → 影片/剧集 → 选集 → 播放（m3u8 由服务端代理改写）。依赖 @catpaw/* 私有包的网盘源暂不支持。</p>'
      +'<label class="fl">源地址（raw JS 链接）</label><input id="caturl" type="text" placeholder="https://raw.githubusercontent.com/.../金牌.js">'
      +'<label class="fl">或粘贴源码（填了地址可不填）</label><textarea id="catsrc" rows="4" placeholder="粘贴 CatPawOpen 单源 JS 源码…"></textarea>'
      +'<button class="act" onclick="addCatSource()">＋ 添加猫源</button>'
      +((S.catpaw||[]).length?'<div class="subsec"><div class="st">已添加的猫源</div>'+S.catpaw.map(catRowHtml).join('')+'</div>':'<div class="empty">还没有添加猫源</div>')
      +'</div></div>';
    h+='<div class="seclabel">组合建库</div><div class="group">'
      +'<div class="card xcard"><h3 onclick="toggleCardHead(this)">'+rowIcon('#007AFF',RI.combo)+'<span class="htx"><span>组合建库</span><span class="cardsub">多选入口拼一个库</span></span></h3><p class="hint">像 Rex 模块一样自由组合：多选模块入口（可跨模块），起名创建，组合库会在 Emby / Subsonic / Audiobookshelf 里作为独立库出现。</p>'
      +'<label class="fl">库名</label><input id="comboname" type="text" placeholder="例如：我的精选">'
      +'<label class="fl">选择入口</label><div class="entrypick">'
      +(S.entries||[]).map((e,i)=>'<label><input type="checkbox" class="comboentry" value="'+i+'"><span>'+esc(e.moduleTitle.replace(/^xn·/,''))+' · '+esc(e.title)+'</span></label>').join('')
      +'</div><button class="act" onclick="createCombo()">＋ 新建组合库</button>'
      +((S.combos||[]).length?'<div style="margin-top:18px">'+S.combos.map(cb=>'<div class="kv"><span><b style="color:var(--txt)">'+esc(cb.name)+'</b> · '+(cb.entries||[]).length+' 个入口</span><button class="danger" onclick="delCombo(\\''+cb.id+'\\')">删除</button></div>').join('')+'</div>':'')
      +'</div></div>';
  }
  if(tab==='users'){
    const defAdmin=!!(o.security&&o.security.defaultAdmin);
    const tagsHtml=u=>{const sc=u.scopes||{music:true,audiobook:true,video:true};let t=SCOPES.filter(([k])=>sc[k]!==false).map(([k,l,c])=>'<span class="utag '+c+'">'+l+'</span>').join('');if(u.note)t+='<span class="unote">· '+esc(u.note)+'</span>';return '<div class="usertags">'+t+'</div>'};
    h+='<div class="two"><div class="card usercard"><h3><span class="bar"></span>播放账号</h3><p class="hint">Emby / Subsonic / Audiobookshelf 共用同一套账号。点一行展开改密、改分类。</p>'
      +'<div class="userrows">'+S.users.map(u=>'<div class="userrow" data-id="'+esc(u.id)+'" data-name="'+esc(u.name)+'" data-note="'+esc(u.note||'')+'" data-scopes="'+SCOPES.filter(([k])=>(u.scopes||{})[k]!==false).map(([k])=>k).join(',')+'" onclick="pickUser(this)"><span class="av">'+esc(u.name.slice(0,1).toUpperCase())+'</span><div class="utx"><b>'+esc(u.name)+'</b>'+tagsHtml(u)+'</div>'+((defAdmin&&u.name==='admin')?'<span class="defcap">默认密码</span>':'')+'<button type="button" class="danger userdel" style="display:none" onclick="event.stopPropagation();delUser(\\''+esc(u.id)+'\\',\\''+esc(u.name)+'\\')">删除</button><span class="chev">›</span></div>').join('')+'</div>'
      +'<button type="button" class="addrow" onclick="newUser()">＋ 新建播放账号</button>'
      +'<div class="userform"><label class="fl">用户名（点上方账号后可改名）</label><input id="un" type="text" autocomplete="off">'
      +'<label class="fl">密码（新建必填；改名/不改密可留空）</label><input id="up" type="password" autocomplete="new-password" placeholder="留空 = 不改密码">'
      +'<label class="fl">内容分类（这个账号能看到哪些库）</label><div class="scopechips" id="uscopes">'+SCOPES.map(([k,l])=>'<span class="scopechip on" data-k="'+k+'" role="checkbox" aria-checked="true" tabindex="0" onclick="toggleChip(this,event)" onkeydown="if(event.keyCode===32||event.keyCode===13){event.preventDefault();toggleChip(this,event)}"><input type="checkbox" checked tabindex="-1"><span>'+l+'</span></span>').join('')+'</div>'
      +'<label class="fl">备注（可选）</label><input id="unote" type="text" maxlength="60" autocomplete="off" placeholder="如：客厅看剧 / Rex 听歌">'
      +'<div style="display:flex;gap:10px;flex-wrap:wrap"><button class="act" onclick="saveUser()">保存账号</button><button type="button" class="ghost" onclick="newUser()">添加账号</button></div></div></div>'
      +'<div class="card seccard"><h3><span class="bar"></span>管理台安全</h3>'
      +'<div class="irow" style="cursor:pointer" onclick="toggleSec(this)"><div class="itx"><b>修改面板密码</b><small>登录本管理台用的密码</small></div><span class="chev" style="color:#C7C7CC;font-size:20px">›</span></div>'
      +'<div class="secform"><label class="fl">当前面板密码</label><input id="pc" type="password">'
      +'<label class="fl">新面板密码</label><input id="pn" type="password">'
      +'<button class="act" onclick="savePanelPw()">修改面板密码</button></div>'
      +'<div class="irow"><div class="itx"><b>登录保护</b><small>10 次失败后暂时锁定</small></div><span style="color:#248A3D;font-size:13px;font-weight:600">已开启</span></div>'
      +'</div></div>';
  }
  if(tab==='logs'){
    h+='<div class="card"><h3><span class="bar"></span>最近请求</h3><p class="hint">客户端和播放器的接口调用记录，敏感参数已过滤。</p>'
      +(S.logs.length?'<table><thead><tr><th>时间</th><th>请求</th><th>状态</th><th>耗时</th></tr></thead><tbody>'
      +S.logs.map(l=>'<tr><td style="color:var(--mut);white-space:nowrap">'+new Date(l.at).toLocaleTimeString()+'</td><td class="mono">'+esc(l.method+' '+l.path)+'</td><td><span class="badge '+(l.status<400?'green':'red')+'">'+l.status+'</span></td><td style="white-space:nowrap">'+l.ms+' ms</td></tr>').join('')
      +'</tbody></table>':'<div class="empty">暂无请求记录</div>')+'</div>';
  }
  if(tab==='diag'){
    const rl=S.resolveLog||[];
    const ok=rl.filter(x=>x.ok),avg=ok.length?Math.round(ok.reduce((a,x)=>a+x.ms,0)/ok.length):0;
    h+='<div class="stats">'
      +stat(ICONS.diag,GRADS[0],rl.length,'最近取址次数')
      +stat(ICONS.update,GRADS[4],avg+' ms','成功平均耗时')
      +stat(ICONS.overview,GRADS[1],rl.length?(Math.round(ok.length/rl.length*100)+'%'):'—','取址成功率')
      +stat(ICONS.logs,GRADS[3],rl.length-ok.length,'失败次数')+'</div>';

    const ps=S.playStats||{},fmtSec=v=>{v=Math.round(v||0);return v>=3600?(v/3600).toFixed(1)+' 小时':v>=60?Math.round(v/60)+' 分钟':v+' 秒'};
    h+='<div class="stats">'
      +stat(ICONS.diag,GRADS[0],ps.totalPlays||0,'总播放次数')
      +stat(ICONS.update,GRADS[4],fmtSec(ps.totalSeconds),'总收听时长')
      +stat(ICONS.overview,GRADS[1],(ps.today&&ps.today.plays)||0,'今日播放')
      +stat(ICONS.logs,GRADS[3],fmtSec(ps.today&&ps.today.seconds),'今日时长')+'</div>';
    h+='<div class="card"><h3><span class="bar"></span>播放统计</h3><p class="hint">Emby / Subsonic / Audiobookshelf 的播放上报统一统计。</p>'
      +(((ps.top||[]).length)?'<table><thead><tr><th>最常听</th><th>次数</th><th>时长</th><th>最近</th></tr></thead><tbody>'
        +ps.top.map(x=>'<tr><td>'+esc(x.title||x.id)+(x.artist?'<br><small style="color:var(--mut)">'+esc(x.artist)+'</small>':'')+'</td><td>'+x.plays+'</td><td style="white-space:nowrap">'+fmtSec(x.seconds)+'</td><td style="white-space:nowrap;color:var(--mut)">'+(x.lastAt?new Date(x.lastAt).toLocaleString():'')+'</td></tr>').join('')
        +'</tbody></table>':'<div class="empty">暂无播放统计，播放一首后这里会显示</div>')
      +(((ps.days||[]).length)?'<div style="margin-top:14px">'+ps.days.map(d=>'<div class="kv"><span>'+esc(d.day)+'</span><b>'+d.plays+' 次 · '+fmtSec(d.seconds)+'</b></div>').join('')+'</div>':'')
      +'</div>';
    h+='<div class="card"><h3><span class="bar"></span>断点续播</h3><p class="hint">进度存在服务端，Emby、Navidrome、Audiobookshelf 换设备接着听，取最新一次。</p>'
      +(((S.resume||[]).length)?S.resume.map(x=>'<div class="kv"><span>'+esc(x.title)+'</span><b>'+fmtSec(x.seconds)+(x.duration?' / '+fmtSec(x.duration):'')+'</b></div>').join(''):'<div class="empty">暂无续播进度</div>')
      +'</div>';
    h+='<div class="card"><h3><span class="bar"></span>取址记录</h3><p class="hint">取址结果缓存 15 分钟，打开专辑会预热前几首，命中缓存时出声最快。</p>'
      +(rl.length?'<table><thead><tr><th>时间</th><th>曲目</th><th>模块</th><th>容器</th><th>耗时</th><th>结果</th></tr></thead><tbody>'
      +rl.map(x=>'<tr><td style="color:var(--mut);white-space:nowrap">'+new Date(x.at).toLocaleTimeString()+'</td><td>'+esc(x.title)+'</td><td class="mono">'+esc(x.moduleId)+'</td><td>'+esc(x.container)+'</td><td style="white-space:nowrap">'+x.ms+' ms</td><td><span class="badge '+(x.ok?'green':'red')+'">'+(x.ok?'成功':'失败')+'</span></td></tr>').join('')
      +'</tbody></table>':'<div class="empty">暂无记录<br>播放一首歌后这里会显示取址耗时</div>')+'</div>';
  }
  if(tab==='update'){
    const updChannel=o.updateChannel==='beta'?'beta':'stable';
    const segBtn=(ch,label)=>'<button type="button" onclick="setUpdateChannel(\\''+ch+'\\')" style="flex:1;padding:10px 0;border:0;border-radius:10px;font-size:15px;cursor:pointer;'+(updChannel===ch?'background:var(--panel);color:var(--txt);font-weight:600;box-shadow:0 1px 4px rgba(0,0,0,.12)':'background:transparent;color:var(--mut)')+'">'+label+'</button>';
    h+='<div class="card" style="max-width:640px"><h3><span class="bar"></span>在线更新</h3>'
      +'<p class="hint">当前版本 <span class="badge">v'+esc(o.version||'?')+'</span></p>'
      +'<div style="display:flex;gap:4px;background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:4px;max-width:360px;margin:0 0 10px">'+segBtn('stable','正式版')+segBtn('beta','测试版')+'</div>'
      +'<p class="hint">'+(updChannel==='beta'?'测试版：新版先到这里，作者测好才推正式版；可能不稳定。':'正式版：测好的版本才推送，推荐日常使用。')+'</p>'
      +'<button class="act" style="font-size:17px;padding:15px 34px" onclick="checkUpdate()">检查更新</button>';
    if(UPDERR)h+='<p style="color:var(--bad);margin:16px 0 0">'+esc(UPDERR)+'</p>';
    const updInfo=(UPD&&(!UPD.channel||UPD.channel===updChannel)?UPD:null)||(o.update&&o.update.hasUpdate&&(!o.update.channel||o.update.channel===updChannel)?{hasUpdate:true,latestVersion:o.update.latestVersion,notes:o.update.notes,url:o.update.url,sha256:o.update.sha256}:null);
    if(updInfo){
      if(updInfo.hasUpdate){
        h+='<div style="margin-top:20px;padding:18px;border:1px solid var(--line);border-radius:14px;background:var(--panel2)">'
          +'<p style="margin:0 0 6px;font-size:17px"><b>发现新版本 v'+esc(updInfo.latestVersion)+'</b></p>'
          +(updInfo.notes?'<p class="hint" style="white-space:pre-wrap;margin:0 0 14px">'+esc(updInfo.notes)+'</p>':'')
          +'<button class="act" style="font-size:16px;padding:13px 30px" onclick="doUpdateUrl(\\''+esc(updInfo.url)+'\\',\\''+esc(updInfo.sha256||'')+'\\',\\''+esc(updInfo.latestVersion||'')+'\\')">立即更新到 v'+esc(updInfo.latestVersion)+'</button></div>';
      }else{
        h+='<p style="color:var(--ok);margin:16px 0 0">已是最新版本（v'+esc(updInfo.latestVersion)+'）</p>';
      }
    }
    h+='</div>';
  }
  document.getElementById('app').innerHTML=h+'</main></div></div>';
  if(!updAutoChecked){updAutoChecked=true;api('/api/panel/check-update','POST',{},25000).then(r=>{if(r&&!r.error){UPD=r;if(r.hasUpdate)render()}}).catch(()=>{})}
  }catch(e){showLoadError('页面渲染出错：'+(e&&e.message?e.message:e))}
}
async function login(){try{const r=await api('/api/panel/login','POST',{password:document.getElementById('pw').value.trim()},10000);if(r.token)lsSet(r.token);render()}catch(e){alert(e===401?'登录失败：密码不对':'登录失败：'+(e&&e.message?e.message:e))}}
async function savePanelPw(){const next=document.getElementById('pn').value;if(!next||next.length<4)return alert('新面板密码至少 4 位');try{const r=await api('/api/panel/password','POST',{current:document.getElementById('pc').value,next});if(r.error)return alert('修改失败：'+r.error);alert('面板密码已修改')}catch(e){alert(e===401?'修改失败：当前面板密码不对':'修改失败：'+(e.message||e))}}
function toggleParams(btn){const mod=btn.closest('.mod');const body=mod?mod.querySelector(':scope>.pbody'):btn.nextElementSibling;const open=body.classList.toggle('open');btn.setAttribute('aria-expanded',open);btn.textContent=(open?'▾ ':'▸ ')+btn.textContent.slice(2);const ch=mod&&mod.querySelector('.chevbtn');if(ch){ch.textContent=open?'⌄':'›';ch.setAttribute('aria-expanded',open)}}
function toggleDetail(btn){const mod=btn.closest('.mod');const body=mod&&mod.querySelector(':scope>.pbody');if(!body)return;const open=body.classList.toggle('open');btn.textContent=open?'⌄':'›';btn.setAttribute('aria-expanded',open);const pt=mod.querySelector('.ptoggle');if(pt){pt.setAttribute('aria-expanded',open);pt.textContent=(open?'▾ ':'▸ ')+pt.textContent.slice(2)}}
function toggleCardHead(el){el.closest('.card').classList.toggle('open')}
function toggleSec(el){el.closest('.card').classList.toggle('open')}
function togglePy(btn,id){const body=btn.nextElementSibling;const open=body.classList.toggle('open');PYOPEN[id]=open;btn.setAttribute('aria-expanded',open);const ch=btn.querySelector('.pychev');if(ch)ch.textContent=open?'▾':'▸'}
function toggleDesc(btn){const lab=btn.closest('label');const d=lab&&lab.nextElementSibling&&lab.nextElementSibling.nextElementSibling;if(d&&d.classList.contains('d'))btn.setAttribute('aria-expanded',d.classList.toggle('open'))}
const SCOPES=[['music','🎵 音乐','mus'],['audiobook','🎧 听书','audio'],['video','🎬 影视（猫源）','video']];
function toggleChip(el,ev){if(ev)ev.preventDefault();el.classList.toggle('on');const on=el.classList.contains('on');el.setAttribute('aria-checked',on?'true':'false');const i=el.querySelector('input');if(i)i.checked=on}
function setScopeChips(sc){const m={music:true,audiobook:true,video:true};if(sc&&typeof sc==='object')for(const k in m)if(typeof sc[k]==='boolean')m[k]=sc[k];document.querySelectorAll('#uscopes .scopechip').forEach(el=>{const on=m[el.dataset.k]!==false;el.classList.toggle('on',on);el.setAttribute('aria-checked',on?'true':'false');const i=el.querySelector('input');if(i)i.checked=on})}
function readScopes(){const o={};document.querySelectorAll('#uscopes .scopechip').forEach(el=>{o[el.dataset.k]=el.classList.contains('on')});return o}
function newUser(){EDITUID='';document.querySelectorAll('.userrow').forEach(c=>c.classList.remove('sel'));document.querySelectorAll('.userdel').forEach(b=>b.style.display='none');const card=document.querySelector('.usercard');if(card)card.classList.add('formopen');document.getElementById('un').value='';document.getElementById('up').value='';document.getElementById('unote').value='';setScopeChips({music:true,audiobook:true,video:true});document.getElementById('un').focus()}
function pickUser(el){EDITUID=el.dataset.id||'';document.querySelectorAll('.userrow').forEach(c=>c.classList.remove('sel'));document.querySelectorAll('.userdel').forEach(b=>b.style.display='none');el.classList.add('sel');const d=el.querySelector('.userdel');if(d)d.style.display='';const card=document.querySelector('.usercard');if(card)card.classList.add('formopen');document.getElementById('un').value=el.dataset.name;document.getElementById('up').value='';document.getElementById('unote').value=el.dataset.note||'';const on=(el.dataset.scopes||'').split(',');setScopeChips({music:on.includes('music'),audiobook:on.includes('audiobook'),video:on.includes('video')});document.getElementById('un').focus()}
async function saveUser(){const name=document.getElementById('un').value.trim();const password=document.getElementById('up').value;const note=document.getElementById('unote').value.trim().slice(0,60);const scopes=readScopes();if(!name)return alert('先填用户名');if(!scopes.music&&!scopes.audiobook&&!scopes.video)return alert('至少保留一个内容分类');if(!EDITUID&&!password)return alert('新建账号要填密码（改已有账号请先点上方那一行）');try{const r=await api('/api/panel/user','POST',{id:EDITUID||undefined,name,password,note,scopes});if(r.error)return alert('保存失败：'+r.error);EDITUID='';alert(r.renamed?'已改名，密码'+(password?'已更新':'未改'):r.created?'账号已新建':'已保存');render()}catch(e){alert('保存失败：'+(e===401?'登录已过期，重新登录面板':e.message||e))}}
async function renameModule(id){const mod=S.modules.find(m=>m.id===id);if(!mod)return;const name=prompt('给模块改个名字（留空恢复原名：'+(mod.originalTitle||mod.title)+'）',mod.title);if(name===null)return;try{const r=await api('/api/panel/module','POST',{id,title:name.trim()});if(r.error)return alert('改名失败：'+r.error);render()}catch(e){alert('改名失败：'+e.message)}}
async function saveModule(id,silent){const mod=S.modules.find(m=>m.id===id);const gp={};
  for(const p of mod.globalParams){const el=document.getElementById('gp-'+id+'-'+p.name);gp[p.name]=el?el.value:(p.value||'')}
  await api('/api/panel/module','POST',{id,enabled:document.getElementById('en-'+id).checked,globalParams:gp});if(!silent)alert('已保存');render()}
async function saveLoginCookies(mid){const lm=(((S.login||{}).modules||[]).find(m=>m.moduleId===mid))||{};const gp={};for(const p of lm.cookieParams||[]){const el=document.getElementById('gp-'+mid+'-'+p.name);gp[p.name]=el?el.value:''}try{const r=await api('/api/panel/module','POST',{id:mid,globalParams:gp});if(r.error)return alert('保存失败：'+r.error);alert('已保存');render()}catch(e){alert('保存失败：'+e.message)}}
async function clearLoginParam(mid,name){if(!confirm('清除已保存的 '+name+'？清除后该平台恢复未登录。'))return;try{const r=await api('/api/panel/module','POST',{id:mid,clearParams:[name]});if(r.error)return alert('清除失败：'+r.error);alert('已清除');render()}catch(e){alert('清除失败：'+e.message)}}
async function saveCkLogin(){try{const r=await api('/api/panel/ck-login','POST',{url:document.getElementById('ckloginurl').value.trim(),key:document.getElementById('ckloginkey').value.trim()});if(r.error)return alert('保存失败：'+r.error);document.getElementById('ckloginkey').value='';alert('已保存，再点扫码登录试试')}catch(e){alert('保存失败：'+e.message)}}
async function runAction(id,actionId){const mod=S.modules.find(m=>m.id===id);const pool=(mod&&mod.actions||[]).concat((((S.login||{}).modules||[]).find(m=>m.moduleId===id)||{}).actions||[]);const act=pool.find(a=>a.id===actionId);if(act&&act.qrLogin)return openQrLogin(id,act.qrLogin,act.title);try{const r=await api('/api/panel/module/action','POST',{id,actionId});if(r.error)return alert('执行失败：'+r.error);if(r.openUrl)window.open(r.openUrl,'_blank');alert((r.message||'已执行')+(r.note?'\\n\\n'+r.note:''));render()}catch(e){alert('执行失败：'+e.message)}}
let qrTimer=null;
function closeQr(){if(qrTimer)clearInterval(qrTimer);qrTimer=null;const el=document.getElementById('qrmask');if(el)el.remove()}
async function openQrLogin(id,platform,title){closeQr();const mask=document.createElement('div');mask.id='qrmask';mask.className='qrmask';
let sms='';
if(platform==='wy')sms='<div style="margin-top:16px;border-top:1px solid var(--border);padding-top:14px"><p style="margin:0 0 8px">扫码被风控时可用短信验证码登录</p><input id="smsphone" type="tel" placeholder="手机号" style="width:100%;margin-bottom:8px"><div style="display:flex;gap:8px"><input id="smscode" type="text" placeholder="验证码" style="flex:1"><button class="ghost" onclick="sendSmsCode()">发送验证码</button></div><button class="act" style="width:100%;margin-top:10px" onclick="smsLogin(\\\''+id+'\\\')">短信登录</button><p id="smsmsg" style="margin:8px 0 0"></p></div>';
mask.innerHTML='<div class="qrcard"><h3>'+esc(title||'扫码登录')+'</h3><p id="qrmsg">正在取二维码…</p><div id="qrimg"></div>'+sms+'<button class="ghost" style="width:100%;margin-top:14px" onclick="closeQr()">取消</button></div>';document.body.appendChild(mask);
const startPath='/api/panel/qr-login/start';
const statusPath='/api/panel/qr-login/status';
try{const r=await api(startPath,'POST',{id,platform});if(r.error||(!r.svg&&!r.img))throw new Error(r.error||'取二维码失败');
document.getElementById('qrimg').innerHTML=r.svg||('<img src="'+r.img+'" style="width:240px;height:240px" alt="二维码">');
document.getElementById('qrmsg').textContent=r.hint||'用对应 App 扫码登录';
qrTimer=setInterval(async()=>{try{const st=await api(statusPath,'POST',{session:r.session},10000);const msg=document.getElementById('qrmsg');if(!msg){closeQr();return}msg.textContent=st.message||'';
if(st.state==='success'){closeQr();alert(st.message||'登录成功');render()}
else if(st.state==='risk'){clearInterval(qrTimer);qrTimer=null}
else if(st.state==='expired'){clearInterval(qrTimer);qrTimer=null;msg.innerHTML=esc(st.message||'二维码已过期')+' <a href="#" onclick="openQrLogin(\\\''+id+'\\\',\\\''+platform+'\\\',\\\''+esc(title||'')+'\\\');return false">重新取码</a>'}}catch(e){}},2000);
}catch(e){const msg=document.getElementById('qrmsg');if(msg)msg.textContent='取二维码失败：'+e.message}}
async function sendSmsCode(){const phone=document.getElementById('smsphone').value.trim();const m=document.getElementById('smsmsg');m.textContent='正在发送…';try{const r=await api('/api/panel/netease-sms/send','POST',{phone},20000);m.textContent=r.error||r.message||'已发送'}catch(e){m.textContent='发送失败：'+e.message}}
async function smsLogin(id){const phone=document.getElementById('smsphone').value.trim();const code=document.getElementById('smscode').value.trim();const m=document.getElementById('smsmsg');m.textContent='正在登录…';try{const r=await api('/api/panel/netease-sms/login','POST',{id,phone,code},20000);if(r.error){m.textContent=r.error;return}closeQr();alert(r.message||'网易云登录成功');render()}catch(e){m.textContent='登录失败：'+e.message}}
async function createCombo(){const idx=[...document.querySelectorAll('.comboentry:checked')].map(x=>S.entries[Number(x.value)]);const name=document.getElementById('comboname').value.trim();if(!name)return alert('先填库名');if(!idx.length)return alert('至少选一个入口');const r=await api('/api/panel/combo','POST',{name,entries:idx.map(e=>({moduleId:e.moduleId,entryId:e.entryId}))});alert(r.error?'创建失败：'+r.error:'组合库已创建');render()}
async function delCombo(id){if(!confirm('删除这个组合库？'))return;await api('/api/panel/combo/delete','POST',{id});render()}
const CATST={ok:['ok','● 可用'],degraded:['deg','● init 异常'],error:['bad','● 加载失败'],incompatible:['none','● 不兼容'],disabled:['none','● 已停用'],unloaded:['none','● 未加载']};
function catRowHtml(c){
  const st=CATST[c.status]||CATST.unloaded;
  const k=esc(c.key);
  return '<div class="catrow"><div class="catmeta"><b>'+esc(c.name||c.key)+' <span class="pycap '+st[0]+'">'+st[1]+'</span></b>'
    +'<small>'+esc(c.key)+(c.url?' · '+esc(c.url):' · 本地源码')+'</small>'
    +(c.error?'<small class="err">'+esc(c.error)+'</small>':'')
    +'</div><div class="catbtns">'
    +'<label class="switch" title="启用 / 停用"><input type="checkbox" data-k="'+k+'"'+(c.enabled?' checked':'')+' onchange="toggleCatSource(this.dataset.k,this.checked)"><i></i></label>'
    +(c.url?'<button type="button" class="ghost" data-k="'+k+'" onclick="reloadCatSource(this.dataset.k,true)">更新</button>':'')
    +'<button type="button" class="ghost" data-k="'+k+'" onclick="reloadCatSource(this.dataset.k,false)">重试</button>'
    +'<button type="button" class="danger" data-k="'+k+'" onclick="delCatSource(this.dataset.k)">删除</button>'
    +'</div></div>';
}
async function addCatSource(){
  const url=document.getElementById('caturl').value.trim(),source=document.getElementById('catsrc').value.trim();
  if(!url&&!source)return alert('先填源地址或粘贴源码');
  try{const r=await api('/api/panel/catpaw/add','POST',{url,source},90000);if(r.error)alert('添加失败：'+r.error);else alert('已添加：'+((r.source&&(r.source.name||r.source.key))||''));}catch(e){alert('添加失败：'+e.message)}
  render();
}
async function toggleCatSource(key,enabled){try{const r=await api('/api/panel/catpaw/toggle','POST',{key,enabled},60000);if(r.error)alert('切换失败：'+r.error)}catch(e){alert('切换失败：'+e.message)}render()}
async function reloadCatSource(key,refetch){try{const r=await api('/api/panel/catpaw/reload','POST',{key,refetch:!!refetch},60000);alert(r.error?'失败：'+r.error:'已重新加载')}catch(e){alert('失败：'+e.message)}render()}
async function delCatSource(key){if(!confirm('删除猫源 '+key+'？'))return;try{const r=await api('/api/panel/catpaw/delete','POST',{key});if(r.error)alert('删除失败：'+r.error)}catch(e){alert('删除失败：'+e.message)}render()}
let catbPollTimer=null,catbWasBusy=false,catbPollKind='',catbBeforeMd5='';
function catbProgressInfo(b){
  const p=b&&b.progress;let pct=null;
  if(p&&Number(p.total)>0)pct=Math.max(0,Math.min(100,Math.round(Number(p.current||0)/Number(p.total)*100)));
  let right='';if(pct!==null)right=pct+'%';else if(p&&p.unit==='bytes'&&Number(p.current)>0)right=(Number(p.current)/1048576).toFixed(1)+' MB';
  return {label:(b&&b.phaseLabel)||'处理中…',pct:pct,right:right,indet:pct===null};
}
function updateCatbProgDom(b){
  const box=document.getElementById('catbprog');if(!box)return;
  if(!b||!b.busy){box.hidden=true;return}
  box.hidden=false;
  const info=catbProgressInfo(b);
  const lb=document.getElementById('catbproglabel');if(lb)lb.textContent=info.label;
  const pc=document.getElementById('catbprogpct');if(pc)pc.textContent=info.right;
  const tr=document.getElementById('catbprogtrack');if(tr)tr.classList.toggle('indet',info.indet);
  const fl=document.getElementById('catbprogfill');if(fl)fl.style.width=info.indet?'35%':info.pct+'%';
}
function stopCatbPoll(){if(catbPollTimer){clearTimeout(catbPollTimer);catbPollTimer=null}}
function startCatbPoll(kind){catbWasBusy=true;catbPollKind=kind||'';if(!catbPollTimer)catbPollTimer=setTimeout(pollCatBundle,400)}
async function pollCatBundle(){
  catbPollTimer=null;
  let b=null;try{const r=await api('/api/panel/catpaw-bundle/status','GET',null,8000);b=r&&r.bundle}catch(e){if(e===401){catbWasBusy=false;return}}
  if(!b){catbPollTimer=setTimeout(pollCatBundle,2000);return}
  if(S)S.catpawBundle=b;
  updateCatbProgDom(b);
  if(b.busy){catbPollTimer=setTimeout(pollCatBundle,1500);return}
  const kind=catbPollKind;catbPollKind='';catbWasBusy=false;
  const y=window.scrollY||0;
  try{S=await api('/api/panel/state','GET',null,10000);paint(false);window.scrollTo(0,y)}catch(e){}
  if(kind==='subscribe'&&b.status==='error')alert('订阅失败：'+(b.lastError||'未知错误'));
  else if(kind==='check'){
    if(b.checkError)alert((b.status==='running'?'检查更新失败（旧版继续运行）：':'检查更新失败：')+b.checkError);
    else if(catbBeforeMd5&&b.md5Short&&b.md5Short!==catbBeforeMd5)alert('已更新到新版：MD5 '+b.md5Short+'，加载 '+(b.loadedCount||0)+' 个站');
    else alert('已是最新版本（MD5 '+(b.md5Short||'')+'）');
  }
  catbBeforeMd5='';
}
async function subscribeCatBundle(){
  const url=document.getElementById('catburl').value.trim();if(!url)return alert('先填整包订阅链接（…/index.js.md5）');
  const btn=document.getElementById('catbsubbtn');const orig=btn?btn.textContent:'';
  if(btn){btn.disabled=true;btn.textContent='正在开始…'}
  try{
    const r=await api('/api/panel/catpaw-bundle/subscribe','POST',{url,async:true},15000);
    if(btn){btn.disabled=false;btn.textContent=orig}
    if(r.ok===false){alert('订阅失败：'+r.error);return}
    if(r.bundle){if(S)S.catpawBundle=r.bundle;updateCatbProgDom(r.bundle)}
    startCatbPoll('subscribe');
  }catch(e){if(btn){btn.disabled=false;btn.textContent=orig}alert('订阅失败：'+e.message)}
}
async function checkCatBundle(){
  catbBeforeMd5=(S&&S.catpawBundle&&S.catpawBundle.md5Short)||'';
  try{
    const r=await api('/api/panel/catpaw-bundle/check-update','POST',{async:true},15000);
    if(r.ok===false){if(r.skipped)alert('跳过：'+r.skipped);else alert('检查更新失败（旧版继续运行）：'+r.error);return}
    if(r.bundle){if(S)S.catpawBundle=r.bundle;updateCatbProgDom(r.bundle)}
    startCatbPoll('check');
  }catch(e){alert('检查更新失败：'+e.message)}
}
async function restartCatBundle(){
  const btn=event&&event.target;if(btn)btn.disabled=true;
  const p=api('/api/panel/catpaw-bundle/restart','POST',{},120000);
  startCatbPoll('');
  try{const r=await p;if(r.ok===false)alert('重启失败：'+r.error);else alert('整包已重启')}catch(e){alert('重启失败：'+e.message)}
  stopCatbPoll();catbWasBusy=false;catbPollKind='';
  render();
}
async function removeCatBundle(){if(!confirm('移除整包订阅并停止进程？下载的文件会删除。'))return;try{const r=await api('/api/panel/catpaw-bundle/remove','POST',{});if(r.ok===false)alert('移除失败：'+r.error)}catch(e){alert('移除失败：'+e.message)}render()}
async function toggleCatBundle(enabled){try{const r=await api('/api/panel/catpaw-bundle/toggle','POST',{enabled},120000);if(r.ok===false)alert('切换失败：'+r.error)}catch(e){alert('切换失败：'+e.message)}render()}
async function toggleCatBundleSite(key,enabled){try{const r=await api('/api/panel/catpaw-bundle/site','POST',{key,enabled},30000);if(r.ok===false)alert('切换失败：'+r.error)}catch(e){alert('切换失败：'+e.message)}render()}
async function cacheClear(){if(!confirm('清理全部缓存？'))return;await api('/api/panel/cache/clear','POST',{});render()}
async function cacheRefresh(){await api('/api/panel/cache/refresh','POST',{});alert('已开始刷新全部库');render()}
async function setPreload(enabled){await api('/api/panel/preload','POST',{enabled});render()}
async function saveBundle(){try{const r=await api('/api/panel/bundle','POST',{md5Url:document.getElementById('bdmd5').value.trim(),encUrl:document.getElementById('bdenc').value.trim(),decryptUrl:document.getElementById('bddec').value.trim(),token:document.getElementById('bdtoken').value.trim()},30000);alert(r.error?'保存失败：'+r.error:'已保存配置');render()}catch(e){alert('保存失败：'+e.message)}}
async function checkBundle(){const btn=document.getElementById('bdcheckbtn');if(btn){btn.disabled=true;btn.textContent='检查中…'}try{const r=await api('/api/panel/bundle','POST',{check:true},90000);alert(r.error?'模块包更新失败，保留旧版：'+r.error:r.skipped==='not-configured'?'还没填包地址，在「高级」里填 bundle.md5、解密服务地址和授权码':r.skipped==='checking'?'正在检查中':r.upToDate?'已是最新版本':'模块包已更新到 '+(r.version||'新版'))}catch(e){alert('检查失败：'+e.message)}render()}
async function checkModuleUpdate(){const r=await api('/api/panel/modules/check-update','POST',{});alert(r.error?'检查失败：'+r.error:'检查完成');render()}
async function loadImportFile(){const f=document.getElementById('impfile').files[0];if(!f)return;document.getElementById('impname').value=f.name;document.getElementById('impsrc').value=await f.text()}
async function importModule(){const btn=event&&event.target;if(btn){btn.disabled=true;btn.textContent='导入并检测中…'}try{const r=await api('/api/panel/module/import','POST',{filename:document.getElementById('impname').value,source:document.getElementById('impsrc').value},240000);if(r.id&&r.health)PYOPEN[r.id]=true;alert(r.error?'导入失败：'+r.error:'已导入 '+r.title+(r.health?'\\n检测结果：'+r.health.summary:''))}catch(e){alert('导入失败：'+e.message)}render()}
async function checkPy(id){PYOPEN[id]=true;try{const r=await api('/api/panel/module/health','POST',{id},240000);alert(r.error?'检测失败：'+r.error:'检测结果：'+r.health.summary)}catch(e){alert('检测失败：'+e.message)}render()}
async function checkAllPy(){try{const r=await api('/api/panel/module/health','POST',{all:true},600000);alert(r.error?'检测失败：'+r.error:'全部 py 源检测完成，看模块卡片状态')}catch(e){alert('检测失败：'+e.message)}render()}
async function delModule(id){if(!confirm('删除这个导入模块？'))return;const r=await api('/api/panel/module/delete','POST',{id});alert(r.error?'删除失败：'+r.error:'已删除');render()}
async function delUser(id,name){if(!confirm('删除账号 '+name+'？'))return;const r=await api('/api/panel/user/delete','POST',{id,name});alert(r.error?'删除失败：'+r.error:'已删除');render()}

async function apiDownload(path,body,filename){
  const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json','x-panel-token':lsGet()},body:JSON.stringify(body||{})});
  if(!r.ok)throw new Error('下载失败 HTTP '+r.status);
  const blob=await r.blob();const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=filename;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
}
async function saveDownloads(){const r=await api('/api/panel/downloads','POST',{enabled:document.getElementById('dlsw').checked,maxMB:Number(document.getElementById('dlmax').value||2048)});alert(r.error?'保存失败：'+r.error:'已保存');render()}
async function clearDownloads(){if(!confirm('清空全部下载缓存？'))return;await api('/api/panel/downloads','POST',{clear:true});render()}
async function saveBackup(){const r=await api('/api/panel/backup','POST',{enabled:document.getElementById('bksw').checked,intervalHours:Number(document.getElementById('bkhours').value||24),keep:Number(document.getElementById('bkkeep').value||7)});alert(r.error?'保存失败：'+r.error:'已保存');render()}
async function createBackupNow(){const r=await api('/api/panel/backup','POST',{create:true},120000);alert(r.error?'备份失败：'+r.error:'备份完成');render()}
async function backupDownload(name){try{await apiDownload('/api/panel/backup/download',{name},name)}catch(e){alert(e.message)}}
async function backupDelete(name){if(!confirm('删除这份备份？'))return;await api('/api/panel/backup','POST',{delete:name});render()}
async function backupRestore(name){if(!confirm('用这份备份恢复？当前数据会先自动备份，恢复后服务重启。'))return;const r=await api('/api/panel/backup/restore','POST',{name,restart:true},120000);alert(r.error?'恢复失败：'+r.error:'恢复完成，服务重启中，稍等刷新')}
async function restoreBackupFile(){
  const f=document.getElementById('bkrestorefile').files[0];if(!f)return alert('先选备份文件');
  if(!confirm('用这个文件恢复？当前数据会先自动备份，恢复后服务重启。'))return;
  const buf=new Uint8Array(await f.arrayBuffer());let bin='';for(let i=0;i<buf.length;i+=32768)bin+=String.fromCharCode.apply(null,buf.subarray(i,i+32768));
  const r=await api('/api/panel/backup/restore','POST',{dataBase64:btoa(bin),restart:true},120000);
  alert(r.error?'恢复失败：'+r.error:'恢复完成，服务重启中，稍等刷新');
}
async function exportPlaylists(format){try{await apiDownload('/api/panel/playlists/export',{format},'rexemby-playlists.'+format)}catch(e){alert(e.message)}}
async function importPlaylists(){
  let text=document.getElementById('pltext').value.trim();
  const f=document.getElementById('plfile').files[0];
  if(f)text=await f.text();
  if(!text)return alert('先选文件或粘贴内容');
  const name=document.getElementById('plname').value.trim();
  const r=await api('/api/panel/playlists/import','POST',{text,name},60000);
  alert(r.error?'导入失败：'+r.error:'导入完成：'+((r.names&&r.names.length)?r.names.join('、')+'，':'')+'新增 '+r.songs+' 首');render();
}
async function setUpdateChannel(ch){UPD=null;UPDERR='';try{const r=await api('/api/panel/update-channel','POST',{channel:ch},25000);if(r.error&&!r.ok)UPDERR='切换失败：'+r.error;else if(r.update)UPD=r.update;else if(r.error)UPDERR='检查失败：'+r.error}catch(e){UPDERR='切换失败：连不上服务'}render(true)}
async function checkUpdate(){UPD=null;UPDERR='';try{const r=await api('/api/panel/check-update','POST',{});if(r.error)UPDERR='检查失败：'+r.error;else UPD=r}catch(e){UPDERR='检查失败：连不上更新源'}render()}
async function doUpdateUrl(url,sha256,version){if(!url)return alert('没有更新包地址');if(!confirm('确定更新？服务会重启十几秒，失败会自动回滚'))return;try{const r=await api('/api/panel/update','POST',{url,sha256,version});if(r.error)return alert('更新失败：'+r.error);alert('已更新 '+r.updated.join('、')+'，服务重启中，十几秒后刷新页面')}catch(e){alert('更新请求失败，服务可能已在重启，稍等刷新')}}
async function togglePySources(el){try{const r=await api('/api/panel/py-toggle','POST',{enabled:el.checked});if(r.error)alert(r.error)}catch(e){alert('切换失败')}render()}
render();
</script></body></html>`;
}

module.exports = { panelHtml };
