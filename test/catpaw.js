'use strict';
// 猫源兼容层集成测试：本地 HTTP 上游（m3u8 / 分片 / 密钥 / mp4 / 封面）+ 测试猫源（test/fixtures/catpaw-demo.mjs）
// 走完整 Emby 视频链路：面板添加 → Views → 分类 → 分类列表/分页 → 详情 → 季/集 → PlaybackInfo → m3u8 重写与代理 → 搜索/海报 → 启停/重载/删除。
// 不依赖外网。可选 CATPAW_LIVE=1：追加真实「金牌」源的联网验证（网络失败只打印，不判失败）。
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UP_TOKEN = 'sekret';
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const M3U8_MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720\nindex.m3u8\n';
const M3U8_MEDIA = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:10.0,\nseg0.ts\n#EXTINF:10.0,\nseg1.ts\n#EXT-X-ENDLIST\n';

function check(cond, msg) {
  if (!cond) throw new Error('CHECK FAILED: ' + msg);
  console.log('  ✓ ' + msg);
}

function sendWithRange(req, res, buf, type) {
  const range = req.headers.range;
  if (range) {
    const m = String(range).match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
      if (start > end || start >= buf.length) { res.writeHead(416, { 'content-range': 'bytes */' + buf.length }); return res.end(); }
      const chunk = buf.subarray(start, end + 1);
      res.writeHead(206, { 'content-type': type, 'content-length': chunk.length, 'content-range': 'bytes ' + start + '-' + end + '/' + buf.length, 'accept-ranges': 'bytes' });
      return res.end(chunk);
    }
  }
  res.writeHead(200, { 'content-type': type, 'content-length': buf.length, 'accept-ranges': 'bytes' });
  return res.end(buf);
}

function startUpstream(fixturesDir) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname;
      const noToken = p === '/demo.mjs' || p === '/demo-private.mjs' || p === '/poster.png';
      if (!noToken && req.headers['x-test-token'] !== UP_TOKEN) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        return res.end('forbidden: missing x-test-token');
      }
      if (p === '/demo.mjs') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(fs.readFileSync(path.join(fixturesDir, 'catpaw-demo.mjs'))); }
      if (p === '/demo-private.mjs') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(fs.readFileSync(path.join(fixturesDir, 'catpaw-private.mjs'))); }
      if (p === '/poster.png') { res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG_1X1.length }); return res.end(PNG_1X1); }
      if (p === '/live/master.m3u8') { res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); return res.end(M3U8_MASTER); }
      if (p === '/live/index.m3u8') { res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); return res.end(M3U8_MEDIA); }
      if (p === '/live/key.bin') { const b = Buffer.alloc(16, 7); res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': b.length }); return res.end(b); }
      if (p === '/live/seg0.ts' || p === '/live/seg1.ts') { const b = Buffer.from((p.endsWith('seg0.ts') ? 'SEG0-' : 'SEG1-').padEnd(1024, 'A')); return sendWithRange(req, res, b, 'video/mp2t'); }
      if (p === '/movie.mp4') { const b = Buffer.from('MOVIEDATA-' + 'x'.repeat(90)); return sendWithRange(req, res, b, 'video/mp4'); }
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

async function main() {
  const fixturesDir = path.join(__dirname, 'fixtures');
  const up = await startUpstream(fixturesDir);
  const UP = 'http://127.0.0.1:' + up.port;
  const PORT = 20000 + Math.floor(Math.random() * 3000);
  const BASE = 'http://127.0.0.1:' + PORT;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexemby-catpaw-'));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, PANEL_PASSWORD: 'catpaw-test',
      ALLOW_PRIVATE_UPSTREAM: '1', CATPAW_TEST_UPSTREAM: UP, CATPAW_TEST_TOKEN: UP_TOKEN, CATPAW_TIMEOUT_MS: '15000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });

  const jget = async (p, headers) => {
    const r = await fetch(BASE + p, { headers, signal: AbortSignal.timeout(30000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  const jpost = async (p, body, headers) => {
    const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(headers || {}) }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(60000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text, headers: r.headers };
  };

  let code = 0;
  try {
    const deadline = Date.now() + 30000;
    let health = null;
    while (Date.now() < deadline) {
      try { const r = await jget('/healthz'); if (r.status === 200 && r.json && r.json.ok) { health = r.json; break; } } catch { /* not up yet */ }
      if (child.exitCode !== null) throw new Error('server exited early:\n' + log.slice(-2000));
      await new Promise(r => setTimeout(r, 300));
    }
    if (!health) throw new Error('healthz not ok:\n' + log.slice(-2000));
    console.log('server up, version', health.version);

    // ---- 面板登录 & 猫源管理 ----
    const pl = await jpost('/api/panel/login', { password: 'catpaw-test' });
    check(pl.status === 200 && pl.json && pl.json.token, 'panel login');
    const PH = { 'x-panel-token': pl.json.token };

    const add1 = await jpost('/api/panel/catpaw/add', { url: UP + '/demo.mjs' }, PH);
    check(add1.json && add1.json.ok === true, 'add demo source by URL: ' + JSON.stringify(add1.json).slice(0, 200));
    check(add1.json.source.key === 'demo' && add1.json.source.name === '演示猫源' && add1.json.source.status === 'ok', 'demo source loaded & init ok');

    const addPriv = await jpost('/api/panel/catpaw/add', { url: UP + '/demo-private.mjs' }, PH);
    check(addPriv.json && addPriv.json.ok === true && addPriv.json.source.status === 'incompatible' && /@catpaw\/pan/.test(addPriv.json.source.error), 'private @catpaw/pan source marked incompatible: ' + addPriv.json.source.error);

    const brokenSrc = 'export default { meta: { key: "brokendemo", name: "坏源" }, api: async () => { throw new Error("boom"); } };';
    const addBroken = await jpost('/api/panel/catpaw/add', { source: brokenSrc }, PH);
    check(addBroken.json && addBroken.json.ok === true && addBroken.json.source.status === 'error', 'broken source status=error: ' + addBroken.json.source.error);

    const st = await jget('/api/panel/state', PH);
    check(Array.isArray(st.json.catpaw) && st.json.catpaw.length === 3, 'panel state has 3 catpaw sources');
    const demoSt = st.json.catpaw.find(x => x.key === 'demo');
    check(demoSt && demoSt.status === 'ok' && demoSt.routes.includes('POST /home') && demoSt.routes.includes('POST /play'), 'panel state demo routes listed');
    const panelPage = await jget('/panel');
    check(panelPage.text.includes('猫源视频（CatPawOpen）') && panelPage.text.includes('id="caturl"') && panelPage.text.includes('addCatSource()'), 'panel HTML contains catpaw section');

    // ---- Emby 登录 ----
    const login = await jpost('/Users/AuthenticateByName', { Username: 'admin', Pw: 'admin' });
    check(login.status === 200 && login.json && login.json.AccessToken && login.json.User && login.json.User.Id, 'emby login');
    const token = login.json.AccessToken;
    const uid = login.json.User.Id;
    const A = '?api_key=' + encodeURIComponent(token);

    // ---- 库 & 分类 ----
    const views = await jget('/Users/' + uid + '/Views' + A);
    const catLib = views.json.Items.find(i => i.Id === 'lib-cat-demo');
    check(!!catLib && catLib.Name === '猫源 · 演示猫源' && catLib.CollectionType === 'movies' && catLib.ChildCount === 2, 'Views has 猫源 · 演示猫源 (movies, 2 folders)');
    check(!views.json.Items.some(i => i.Id === 'lib-cat-privdemo'), 'incompatible source library hidden');
    check(views.json.Items.some(i => i.Id === 'lib-music') && views.json.Items.some(i => i.Id === 'lib-audiobook'), 'existing libraries unaffected');

    const root = await jget('/Users/' + uid + '/Items?ParentId=lib-cat-demo' + '&api_key=' + encodeURIComponent(token));
    check(root.json.TotalRecordCount === 2 && root.json.Items.every(i => i.Type === 'Folder' && i.IsFolder === true), 'library root = 2 class folders');
    const clsMovie = root.json.Items.find(i => i.Name === '电影');
    const clsSeries = root.json.Items.find(i => i.Name === '剧集');
    check(!!clsMovie && !!clsSeries && clsMovie.ParentId === 'lib-cat-demo', 'class folder names & parent');

    const c1 = await jget('/Users/' + uid + '/Items?ParentId=' + clsMovie.Id + '&api_key=' + encodeURIComponent(token));
    check(c1.json.Items.length === 1 && c1.json.Items[0].Name === '测试电影一' && c1.json.Items[0].Type === 'Movie', '电影 category → Movie item');
    const movieId = c1.json.Items[0].Id;
    check(movieId.startsWith('cat-'), 'catpaw item id prefix cat-');

    const c2 = await jget('/Users/' + uid + '/Items?ParentId=' + clsSeries.Id + '&StartIndex=0&Limit=10&api_key=' + encodeURIComponent(token));
    check(c2.json.Items.length === 3, '剧集 category page 1+2 combined = 3 items');
    const s1Item = c2.json.Items.find(i => i.Name === '测试剧集一');
    const s2Item = c2.json.Items.find(i => i.Name === '测试短片二');
    check(s1Item && s1Item.Type === 'Series', 'remarks 全12集 → Series heuristic');
    check(s2Item && s2Item.Type === 'Movie', 'remarks HD → Movie heuristic');
    const s1Id = s1Item.Id, s2Id = s2Item.Id;

    const c2p = await jget('/Users/' + uid + '/Items?ParentId=' + clsSeries.Id + '&StartIndex=1&Limit=1&api_key=' + encodeURIComponent(token));
    check(c2p.json.Items.length === 1 && c2p.json.Items[0].Name === '测试短片二' && c2p.json.TotalRecordCount >= 2, 'category StartIndex/Limit pagination');

    // ---- 详情 / 季 / 集 ----
    const d1 = await jget('/Users/' + uid + '/Items/' + s1Id + A);
    check(d1.status === 200 && d1.json.Type === 'Series' && d1.json.ProductionYear === 2025 && /两集演示剧集/.test(d1.json.Overview || '') && d1.json.ChildCount === 1, 'series detail (Overview/Year/ChildCount)');

    const seasons = await jget('/Shows/' + s1Id + '/Seasons' + A);
    check(seasons.status === 200 && seasons.json.Items.length === 1 && seasons.json.Items[0].Type === 'Season' && seasons.json.Items[0].SeriesId === s1Id, 'series → 1 Season ' + JSON.stringify(seasons.json).slice(0, 300));
    const seasonId = seasons.json.Items[0].Id;

    const eps = await jget('/Users/' + uid + '/Items?ParentId=' + seasonId + '&api_key=' + encodeURIComponent(token));
    check(eps.json.Items.length === 2 && eps.json.Items.every(i => i.Type === 'Episode' && i.SeriesId === s1Id) && eps.json.Items[0].IndexNumber === 1 && eps.json.Items[1].IndexNumber === 2, 'season → 2 Episodes');
    check(/第2集/.test(eps.json.Items[1].Name), 'episode names parsed: ' + eps.json.Items.map(i => i.Name).join(' / '));
    const ep1Id = eps.json.Items[0].Id;

    const eps2 = await jget('/Shows/' + s1Id + '/Episodes' + A);
    check(eps2.json.Items.length === 2, '/Shows/{id}/Episodes returns 2');

    const d2 = await jget('/Users/' + uid + '/Items/' + s2Id + A);
    check(d2.json.Type === 'Movie', 'single-episode detail flips to Movie');

    // ---- 播放：m3u8 主清单 → 子清单 → 密钥 / 分片 ----
    const pi = await jpost('/Items/' + ep1Id + '/PlaybackInfo' + A, {});
    const ms = pi.json && pi.json.MediaSources && pi.json.MediaSources[0];
    check(pi.status === 200 && !!ms && ms.Path.includes('/emby/Videos/' + ep1Id + '/stream') && ms.Container === 'm3u8', 'PlaybackInfo returns MediaSource m3u8 path');

    const rMaster = await fetch(ms.Path, { signal: AbortSignal.timeout(20000) });
    const masterTxt = await rMaster.text();
    check(rMaster.status === 200 && masterTxt.includes('#EXTM3U') && masterTxt.includes('/emby/Videos/' + ep1Id + '/proxy?u='), 'stream returns rewritten master m3u8');
    const masterLines = masterTxt.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const variantUrl = masterLines.find(l => !l.startsWith('#'));
    check(!!variantUrl && variantUrl.includes('api_key='), 'variant playlist URL rewired with api_key');

    const rMedia = await fetch(variantUrl, { signal: AbortSignal.timeout(20000) });
    const mediaTxt = await rMedia.text();
    check(rMedia.status === 200 && mediaTxt.includes('#EXTM3U') && mediaTxt.includes('/emby/Videos/' + ep1Id + '/proxy?u='), 'nested media playlist rewritten');
    const keyMatch = mediaTxt.match(/URI="([^"]+)"/);
    check(!!keyMatch && keyMatch[1].includes('/proxy?u='), 'EXT-X-KEY URI rewritten');
    const rKey = await fetch(keyMatch[1], { signal: AbortSignal.timeout(20000) });
    const keyBuf = Buffer.from(await rKey.arrayBuffer());
    check(rKey.status === 200 && keyBuf.length === 16, 'key proxied (16 bytes)');

    const segLines = mediaTxt.split(/\r?\n/).map(s => s.trim()).filter(l => l && !l.startsWith('#'));
    check(segLines.length === 2, '2 segment lines rewritten');
    const segU = new URL(segLines[0]).searchParams.get('u');
    check(Buffer.from(segU, 'base64url').toString('utf8') === UP + '/live/seg0.ts', 'segment proxy u decodes to upstream seg0.ts');
    const rSeg = await fetch(segLines[0], { signal: AbortSignal.timeout(20000) });
    const segTxt = await rSeg.text();
    check(rSeg.status === 200 && segTxt.startsWith('SEG0-') && segTxt.length === 1024, 'segment proxied with source headers forwarded');

    // ---- 播放：mp4 直链 + Range 透传 ----
    const dm = await jget('/Users/' + uid + '/Items/' + movieId + A);
    check(dm.json.Type === 'Movie' && /演示电影/.test(dm.json.Overview || ''), 'movie detail');
    const pim = await jpost('/Items/' + movieId + '/PlaybackInfo' + A, {});
    const msm = pim.json && pim.json.MediaSources && pim.json.MediaSources[0];
    check(pim.status === 200 && !!msm && msm.Container === 'mp4' && msm.Path.includes('/emby/Videos/' + movieId + '/stream'), 'movie PlaybackInfo Container=mp4');
    const rMp4 = await fetch(msm.Path, { signal: AbortSignal.timeout(20000) });
    const mp4Buf = Buffer.from(await rMp4.arrayBuffer());
    check(rMp4.status === 200 && mp4Buf.length === 100 && mp4Buf.toString().startsWith('MOVIEDATA-'), 'mp4 proxied');
    const rRange = await fetch(msm.Path, { headers: { range: 'bytes=0-3' }, signal: AbortSignal.timeout(20000) });
    const rangeBuf = Buffer.from(await rRange.arrayBuffer());
    check(rRange.status === 206 && rRange.headers.get('content-range') === 'bytes 0-3/100' && rangeBuf.toString() === 'MOVI', 'mp4 Range passthrough (206 / content-range)');

    // ---- 搜索 / 提示 / 海报 ----
    const sr = await jget('/Users/' + uid + '/Items?SearchTerm=' + encodeURIComponent('测试') + '&api_key=' + encodeURIComponent(token));
    check(sr.json.Items.some(i => i.Name === '测试电影一') && sr.json.Items.some(i => i.Name === '测试剧集一'), 'SearchTerm includes catpaw results');
    const hints = await jget('/Search/Hints?SearchTerm=' + encodeURIComponent('测试') + '&api_key=' + encodeURIComponent(token));
    check(hints.json.SearchHints.some(h => h.Name === '测试电影一' && h.MediaType === 'Video'), 'Search/Hints includes catpaw result');
    const img = await fetch(BASE + '/Items/' + s1Id + '/Images/Primary', { signal: AbortSignal.timeout(20000) });
    check(img.status === 200 && (img.headers.get('content-type') || '').startsWith('image/png'), 'poster image served: ' + img.headers.get('content-type'));

    // ---- 启停 / 重载 / 删除 ----
    const off = await jpost('/api/panel/catpaw/toggle', { key: 'demo', enabled: false }, PH);
    check(off.json.ok && off.json.source.status === 'disabled', 'toggle off');
    const views2 = await jget('/Users/' + uid + '/Views' + A);
    check(!views2.json.Items.some(i => i.Id === 'lib-cat-demo'), 'library hidden after disable');
    const on = await jpost('/api/panel/catpaw/toggle', { key: 'demo', enabled: true }, PH);
    check(on.json.ok && on.json.source.status === 'ok', 'toggle on reloads source');
    const views3 = await jget('/Users/' + uid + '/Views' + A);
    check(views3.json.Items.some(i => i.Id === 'lib-cat-demo'), 'library back after enable');

    const rl = await jpost('/api/panel/catpaw/reload', { key: 'demo', refetch: true }, PH);
    check(rl.json.ok && rl.json.source.status === 'ok', 'reload with refetch');
    // 重载后仍能取到条目（同一确定性 id）
    const d1b = await jget('/Users/' + uid + '/Items/' + s1Id + A);
    check(d1b.status === 200 && d1b.json.Type === 'Series', 'item still resolves after reload (deterministic ids)');

    for (const key of ['privdemo', 'brokendemo']) {
      const del = await jpost('/api/panel/catpaw/delete', { key }, PH);
      check(del.json.ok === true, 'delete ' + key);
    }
    const st2 = await jget('/api/panel/state', PH);
    check(st2.json.catpaw.length === 1 && st2.json.catpaw[0].key === 'demo', 'panel state after delete');

    // ---- 原有接口回归 ----
    const ping = await jget('/rest/ping.view?u=admin&p=admin&f=json');
    check(ping.status === 200 && ping.json && ping.json['subsonic-response'] && ping.json['subsonic-response'].status === 'ok', 'Subsonic ping still ok');
    const absStatus = await jget('/status');
    check(absStatus.status === 200, 'ABS /status still ok');

    // ---- 可选：真实「金牌」源联网验证 ----
    if (process.env.CATPAW_LIVE === '1') {
      try {
        const rawUrl = 'https://raw.githubusercontent.com/woleigedouer/CatPawOpen/main/sources/' + encodeURIComponent('金牌.js');
        const a = await jpost('/api/panel/catpaw/add', { url: rawUrl }, PH);
        check(a.json && a.json.ok === true, 'live: add 金牌 ' + JSON.stringify(a.json).slice(0, 200));
        const key = a.json.source.key;
        console.log('  [live] 金牌 key=' + key + ' status=' + a.json.source.status + ' error=' + (a.json.source.error || ''));
        if (a.json.source.status === 'ok') {
          const v = await jget('/Users/' + uid + '/Views' + A);
          check(v.json.Items.some(i => i.Id === 'lib-cat-' + key), 'live: 金牌 library in Views');
          const r = await jget('/Users/' + uid + '/Items?ParentId=lib-cat-' + key + '&api_key=' + encodeURIComponent(token));
          check(r.json.Items.length >= 1, 'live: 金牌 classes = ' + r.json.Items.length);
          const list = await jget('/Users/' + uid + '/Items?ParentId=' + r.json.Items[0].Id + '&StartIndex=0&Limit=10&api_key=' + encodeURIComponent(token));
          check(list.json.Items.length >= 1, 'live: 金牌 category items = ' + list.json.Items.length);
          const item = list.json.Items[0];
          const det = await jget('/Users/' + uid + '/Items/' + item.Id + A);
          check(det.status === 200 && !!det.json.Name, 'live: 金牌 detail type=' + det.json.Type);
          let playId = null;
          if (det.json.Type === 'Series') {
            const se = await jget('/Shows/' + item.Id + '/Seasons' + A);
            if (se.json.Items.length) {
              const ep = await jget('/Users/' + uid + '/Items?ParentId=' + se.json.Items[0].Id + '&api_key=' + encodeURIComponent(token));
              if (ep.json.Items.length) playId = ep.json.Items[0].Id;
            }
          } else if (det.json.Type === 'Movie') playId = item.Id;
          if (playId) {
            const pi2 = await jpost('/Items/' + playId + '/PlaybackInfo' + A, {});
            const ms2 = pi2.json && pi2.json.MediaSources && pi2.json.MediaSources[0];
            check(!!(ms2 && ms2.Path), 'live: 金牌 PlaybackInfo path container=' + (ms2 && ms2.Container));
            const sr2 = await fetch(ms2.Path, { signal: AbortSignal.timeout(25000) });
            const t2 = await sr2.text();
            check(sr2.status === 200 && t2.includes('#EXTM3U'), 'live: 金牌 m3u8 200 #EXTM3U (' + t2.length + ' bytes)');
            console.log('  [live] 金牌 m3u8 示例: ' + t2.split(/\r?\n/).slice(0, 5).join(' | ').slice(0, 200));
            const firstMedia = t2.split(/\r?\n/).map(s => s.trim()).find(l => l && !l.startsWith('#'));
            if (firstMedia) {
              const r3 = await fetch(firstMedia, { signal: AbortSignal.timeout(25000) });
              const buf3 = Buffer.from(await r3.arrayBuffer());
              console.log('  [live] 金牌 首个子清单/分片: status=' + r3.status + ' type=' + r3.headers.get('content-type') + ' bytes=' + buf3.length);
              check(r3.status === 200 || r3.status === 206, 'live: 金牌 first segment/variant proxied');
            }
          } else {
            console.log('  [live] 金牌 首条无可播选集，跳过播放验证');
          }
        }
      } catch (e) {
        console.log('  [live] 金牌 联网验证跳过/失败（不判失败）: ' + e.message);
      }
    }

    console.log('catpaw test passed');
  } catch (e) {
    code = 1;
    console.error(e.message);
    console.error('--- server log tail ---\n' + log.slice(-3000));
  } finally {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    try { up.srv.close(); } catch { /* ignore */ }
    await new Promise(r => setTimeout(r, 300));
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(code);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
