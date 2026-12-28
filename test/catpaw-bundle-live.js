'use strict';
// 真机 / 联网验证（不放进 npm test）：用真实 CatPawOpen 整包 .md5 地址走完整链路：
//   订阅 .md5 → 校验 MD5 + 下载 sources 源仓（59 个视频站）→ 子进程只监 127.0.0.1
//   → Emby 里出现「猫源 · 金牌」等视频库 → 分类 → 列表 → 详情 → PlaybackInfo → /stream 代理 m3u8 → 分片
//   → SIGTERM 主服务后子进程退出无孤儿。
// 用法：CATPAW_BUNDLE_LIVE=1 node test/catpaw-bundle-live.js
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const URL_DEFAULT = 'https://raw.githubusercontent.com/woleigedouer/CatPawOpen/main/dist/index.js.md5';
const SITE_KEY = process.env.CATPAW_LIVE_SITE || 'jinpai';

function check(cond, msg) {
  if (!cond) throw new Error('CHECK FAILED: ' + msg);
  console.log('  ✓ ' + msg);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function procInfo(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const m = stat.match(/\)\s+(\S)/);
    const st = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
    const rss = st.match(/VmRSS:\s+(\d+)/);
    return { state: m ? m[1] : '?', rssMb: rss ? Math.round(Number(rss[1]) / 1024) : 0 };
  } catch { return { state: 'gone', rssMb: 0 }; }
}
async function waitGone(pid, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const st = procInfo(pid).state;
    if (st === 'gone' || st === 'Z' || st === 'X') return st;
    await sleep(150);
  }
  return procInfo(pid).state;
}

async function main() {
  const URL = process.env.CATPAW_BUNDLE_URL || URL_DEFAULT;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexemby-catb-live-'));
  const PORT = 25000 + Math.floor(Math.random() * 2000);
  const BASE = 'http://127.0.0.1:' + PORT;
  let log = '';
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, PANEL_PASSWORD: 'live-test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  const jget = async (p, headers) => {
    const r = await fetch(BASE + p, { headers, signal: AbortSignal.timeout(60000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  const jpost = async (p, body, headers) => {
    const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(headers || {}) }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(600000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  let code = 0;
  try {
    const deadline = Date.now() + 30000;
    let up = false;
    while (Date.now() < deadline) {
      try { if ((await fetch(BASE + '/healthz', { signal: AbortSignal.timeout(3000) })).status === 200) { up = true; break; } } catch { /* wait */ }
      if (child.exitCode !== null) throw new Error('server exited early:\n' + log.slice(-2000));
      await sleep(250);
    }
    if (!up) throw new Error('healthz timeout:\n' + log.slice(-2000));
    console.log('RexEmby up on', BASE);

    const pl = await jpost('/api/panel/login', { password: 'live-test' });
    check(pl.status === 200 && pl.json && pl.json.token, 'panel login');
    const PH = { 'x-panel-token': pl.json.token };

    // 1. 订阅真实整包 .md5 URL
    console.log('--- subscribe real CatPawOpen bundle ---');
    const md5Resp = await (await fetch(URL, { signal: AbortSignal.timeout(20000) })).text();
    const expectedMd5 = (md5Resp.trim().match(/[a-f0-9]{32}/i) || [''])[0].toLowerCase();
    console.log('  remote .md5 =', expectedMd5);
    const t0 = Date.now();
    const sub = await jpost('/api/panel/catpaw-bundle/subscribe', { url: URL, async: true }, PH);
    const subMs = Date.now() - t0;
    check(sub.json && sub.json.ok === true && sub.json.started === true && sub.json.bundle, 'async subscribe accepted in ' + subMs + ' ms');
    let bun = sub.json.bundle;
    let lastPhase = '';
    const pollEnd = Date.now() + 240000;
    while (Date.now() < pollEnd) {
      const sr = await jget('/api/panel/catpaw-bundle/status', PH);
      bun = sr.json && sr.json.bundle;
      if (bun && bun.phaseLabel && bun.phaseLabel !== lastPhase) { lastPhase = bun.phaseLabel; console.log('  progress:', lastPhase); }
      if (bun && !bun.busy) break;
      await sleep(1000);
    }
    check(bun && bun.busy === false, 'subscribe finished (phase=' + (bun && bun.phase) + ', label=' + (bun && bun.phaseLabel) + ')');
    check(bun.status === 'running' && bun.running === true && bun.host === '127.0.0.1' && bun.port > 0, 'child running on 127.0.0.1:' + bun.port + ' pid=' + bun.pid);
    check(bun.md5 === expectedMd5, 'MD5 verified: ' + bun.md5);
    check(bun.siteCount >= 50 && bun.loadedCount >= 50, 'real video sites discovered: ' + bun.loadedCount + ' / ' + bun.siteCount + ' (warnings ' + (bun.warnings || []).length + ')');
    const site = bun.sites.find(s => s.key === SITE_KEY);
    check(!!site && site.loaded === true, 'target site ' + SITE_KEY + ' loaded: ' + (site && site.name));
    console.log('  sites sample:', bun.sites.slice(0, 8).map(s => s.name + '(' + s.key + ')').join('、'));
    if ((bun.warnings || []).length) console.log('  warnings:', bun.warnings.slice(0, 5).join(' | '));
    const info = procInfo(bun.pid);
    console.log('  child RSS ~' + info.rssMb + ' MB (pid ' + bun.pid + ')');

    // 2. 只监听回环
    console.log('--- loopback-only check ---');
    const fcRes = await fetch('http://127.0.0.1:' + bun.port + '/full-config');
    const fc = await fcRes.json();
    check(fcRes.status === 200 && Array.isArray(fc.video && fc.video.sites) && fc.video.sites.length >= 50, '127.0.0.1:' + bun.port + '/full-config lists ' + fc.video.sites.length + ' sites');
    const lanIps = Object.values(os.networkInterfaces()).flat().filter(x => x && !x.internal && x.family === 'IPv4').map(x => x.address);
    if (lanIps.length) {
      let blocked = 0;
      for (const ip of lanIps) {
        let reached = false;
        try { const r = await fetch('http://' + ip + ':' + bun.port + '/full-config', { signal: AbortSignal.timeout(1500) }); await r.text().catch(() => {}); reached = true; } catch { /* refused: good */ }
        if (!reached) blocked++;
      }
      check(blocked === lanIps.length, 'bundle port refuses non-loopback IPs (' + lanIps.join(',') + ')');
    }
    // 清理本机 9321 弹幕端口：若在监听也必须是 127.0.0.1（检查 /proc/<pid>/net/tcp 的 listen 地址不现实，这里通过连接测试）
    for (const ip of lanIps) {
      let reached = false;
      try { const r = await fetch('http://' + ip + ':9321/', { signal: AbortSignal.timeout(1000) }); await r.text().catch(() => {}); reached = true; } catch { /* good */ }
      check(!reached, 'aux danmu port 9321 not reachable on non-loopback ' + ip);
    }

    // 2.5 配置中心反向代理（真实整包 /website 配置页面 + 配置 API，必须面板登录）
    console.log('--- config center proxy on real bundle ---');
    const UI = '/api/panel/catpaw-bundle/ui';
    const FC = '/api/panel/catpaw-bundle/full-config';
    let uiRes = await fetch(BASE + UI + '/', { redirect: 'manual' });
    check(uiRes.status === 401 || uiRes.status === 302, 'unauthenticated config center rejected (' + uiRes.status + ')');
    await uiRes.arrayBuffer();
    const cookieH = { cookie: 'panel=' + pl.json.token };
    uiRes = await fetch(BASE + UI + '/', { headers: cookieH, signal: AbortSignal.timeout(30000) });
    const uiHtml = await uiRes.text();
    check(uiRes.status === 200 && uiHtml.includes('id="app"') && uiHtml.includes('baseURL:"/api/panel/catpaw-bundle/ui"'), 'authenticated GET /ui/ serves rewritten CatPaw config HTML (' + uiHtml.length + ' bytes)');
    check(!uiHtml.includes('/website/quark/qrcode') && uiHtml.includes('/api/panel/catpaw-bundle/ui/quark/qrcode'), 'HTML /website paths rewritten to proxy prefix');
    for (const ep of ['/panel-auth/status', '/pans/list', '/sites/list', '/baseset/config', '/danmu/setting']) {
      const rr = await fetch(BASE + UI + ep, { headers: { ...PH, 'x-catpaw-panel': '1' }, signal: AbortSignal.timeout(30000) });
      const j = await rr.json();
      check(rr.status === 200 && j && j.code === 0, 'config API via proxy ' + ep + ' → 200');
    }
    uiRes = await fetch(BASE + UI + '/pans/setting', { method: 'PUT', headers: { ...PH, 'x-catpaw-panel': '1', 'content-type': 'application/json' }, body: JSON.stringify({ simplifyEpisodeNames: true }) });
    const putSet = await uiRes.json();
    check(uiRes.status === 200 && putSet.code === 0 && putSet.data.simplifyEpisodeNames === true, 'PUT config setting through proxy → saved');
    await fetch(BASE + UI + '/pans/setting', { method: 'PUT', headers: { ...PH, 'x-catpaw-panel': '1', 'content-type': 'application/json' }, body: JSON.stringify({ simplifyEpisodeNames: false }) });
    uiRes = await fetch(BASE + FC, { headers: PH });
    const fcAlias = await uiRes.json();
    check(uiRes.status === 200 && fcAlias && fcAlias.video && Array.isArray(fcAlias.video.sites), 'full-config alias via proxy → 200 (' + fcAlias.video.sites.length + ' sites)');

    // 3. Emby 全链路
    console.log('--- Emby video layer end-to-end on real site ---');
    const login = await jpost('/Users/AuthenticateByName', { Username: 'admin', Pw: 'admin' });
    check(login.status === 200 && login.json && login.json.AccessToken, 'emby login');
    const token = login.json.AccessToken;
    const uid = login.json.User.Id;
    const A = '?api_key=' + encodeURIComponent(token);
    const libId = 'lib-catb-' + SITE_KEY;
    const views = await jget('/Users/' + uid + '/Views' + A);
    const lib = views.json.Items.find(i => i.Id === libId);
    check(!!lib && lib.Name === '猫源 · ' + (site.name || SITE_KEY) && lib.CollectionType === 'movies', 'Views has ' + libId + ' (' + (lib && lib.Name) + ')');
    const root = await jget('/Users/' + uid + '/Items?ParentId=' + libId + '&api_key=' + encodeURIComponent(token));
    check(root.json.Items.length >= 2, 'library root classes = ' + root.json.Items.length + ': ' + root.json.Items.map(i => i.Name).join('、'));

    const cls = root.json.Items.find(i => /电影|电视剧|短剧/.test(i.Name)) || root.json.Items[0];
    const list = await jget('/Users/' + uid + '/Items?ParentId=' + cls.Id + '&StartIndex=0&Limit=30&api_key=' + encodeURIComponent(token));
    check(list.json.Items.length >= 1, 'category ' + cls.Name + ' list = ' + list.json.Items.length + ' items');
    let streamResult = null;
    let detailName = '';
    let playEpId = null;
    let detailType = '';
    const candidates = list.json.Items.slice().sort((x, y) => ((x.Name === '未知' ? 1 : 0) - (y.Name === '未知' ? 1 : 0))).slice(0, 6);
    for (const item of candidates) {
      const det = await jget('/Users/' + uid + '/Items/' + item.Id + A);
      if (det.status !== 200 || !det.json) continue;
      detailName = det.json.Name;
      detailType = det.json.Type;
      if (det.json.Type === 'Series') {
        const se = await jget('/Shows/' + item.Id + '/Seasons' + A);
        if (se.json.Items && se.json.Items.length) {
          const ep = await jget('/Users/' + uid + '/Items?ParentId=' + se.json.Items[0].Id + '&api_key=' + encodeURIComponent(token));
          if (ep.json.Items && ep.json.Items.length) playEpId = ep.json.Items[0].Id;
        }
      } else if (det.json.Type === 'Movie') {
        playEpId = item.Id;
      }
      if (!playEpId) continue;
      const pi = await jpost('/Items/' + playEpId + '/PlaybackInfo' + A, {});
      const ms = pi.json && pi.json.MediaSources && pi.json.MediaSources[0];
      if (!ms || !ms.Path) continue;
      const r = await fetch(ms.Path, { signal: AbortSignal.timeout(30000) });
      const txt = await r.text();
      if (r.status !== 200 || !txt.includes('#EXTM3U') && !txt.includes('ftyp')) continue;
      let contentType = r.headers.get('content-type') || '';
      let bytes = Buffer.byteLength(txt);
      let finalUrl = ms.Path;
      let variantLine = null;
      let segInfo = null;
      if (txt.includes('#EXTM3U')) {
        const lines = txt.split(/\r?\n/).map(s => s.trim()).filter(l => l && !l.startsWith('#'));
        if (lines.length) {
          variantLine = lines[0];
          const rv = await fetch(variantLine, { signal: AbortSignal.timeout(30000) });
          const vbuf = Buffer.from(await rv.arrayBuffer());
          const vtxt = vbuf.toString('utf8');
          contentType = rv.headers.get('content-type') || contentType;
          bytes = vbuf.length;
          finalUrl = variantLine;
          if (rv.status === 200 && vtxt.includes('#EXTM3U')) {
            const segs = vtxt.split(/\r?\n/).map(s => s.trim()).filter(l => l && !l.startsWith('#'));
            if (segs.length) {
              const rs = await fetch(segs[0], { signal: AbortSignal.timeout(30000) });
              const sbuf = Buffer.from(await rs.arrayBuffer());
              segInfo = { status: rs.status, contentType: rs.headers.get('content-type') || '', bytes: sbuf.length, head: sbuf.subarray(0, 8).toString('hex') };
            }
          }
        }
      }
      streamResult = { status: r.status, contentType, bytes, container: ms.Container, masterBytes: Buffer.byteLength(txt), hasVariant: !!variantLine, segInfo };
      break;
    }
    check(!!streamResult, 'detail (' + detailType + ') → PlaybackInfo → /stream: ' + JSON.stringify({ name: detailName, ...streamResult }));
    if (streamResult.segInfo) check(streamResult.segInfo.status === 200 && streamResult.segInfo.bytes > 0, 'first segment via /proxy: ' + streamResult.segInfo.bytes + ' bytes, type=' + streamResult.segInfo.contentType);

    // 4. 干净退出无孤儿
    console.log('--- SIGTERM clean shutdown ---');
    const pid = bun.pid;
    child.kill('SIGTERM');
    await new Promise(res => { if (child.exitCode !== null) return res(); child.once('exit', res); setTimeout(res, 10000); });
    const gone = await waitGone(pid, 10000);
    check(gone === 'gone' || gone === 'Z' || gone === 'X', 'bundle child exited after SIGTERM (state=' + gone + ')');
    console.log('catpaw-bundle live test passed');
  } catch (e) {
    code = 1;
    console.error(e.stack || e.message);
    console.error('--- server log tail ---\n' + log.slice(-4000));
  } finally {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(500);
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(code);
  }
}

if (process.env.CATPAW_BUNDLE_LIVE !== '1') {
  console.log('skip: set CATPAW_BUNDLE_LIVE=1 to run live CatPawOpen bundle test');
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
