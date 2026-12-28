'use strict';
// 离线测试用「假 CatPawOpen 整包」：由 test/catpaw-bundle.js 替换 __VERSION__ / __UPSTREAM__ / __TOKEN__ 后通过本地 HTTP 提供。
// 模拟真实整包的两个行为：全局 catServerFactory + 会监听 0.0.0.0 的主服务与第二个 aux 服务（类似内置弹幕服务）。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const VERSION = '__VERSION__';
const UP = '__UPSTREAM__';
const TOKEN = '__TOKEN__';
void globalThis.catDartServerPort; // 与真实整包一致：让整包标识检查通过（运行器会提供该全局）

let mainSrv = null, auxSrv = null, auxPort = 0;
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
let panSetting = { simplifyEpisodeNames: false };

function json(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length });
  res.end(b);
}
function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => { s += c; });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
  });
}

exports.start = async function (cfg) {
  if (VERSION === 'bad') throw new Error('boom');
  // 测试用：整包目录里放了 fail-once.flag 时首次启动失败（验证保留本地缓存，下次重试不重下）
  if (fs.existsSync(path.join(__dirname, 'fail-once.flag'))) throw new Error('simulated boot failure');
  auxSrv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('aux-ok'); });
  await new Promise((resolve, reject) => { auxSrv.once('error', reject); auxSrv.listen({ port: 0, host: '0.0.0.0' }, resolve); });
  auxPort = auxSrv.address().port;

  const handler = async (req, res) => {
    const u = new URL(req.url, 'http://x');
    // ---- 模拟整包内置配置中心 /website（挂在 127.0.0.1:<port>，由 RexEmby 面板鉴权反代）----
    if (req.method === 'GET' && (u.pathname === '/website' || u.pathname === '/website/')) {
      const b = Buffer.from('<!doctype html><html><head><meta charset="utf-8"><title>CatPaw 配置中心</title></head><body><div id="app">CatPaw fake config center</div><script>const baseURL="/website";fetch("/website/pans/list");fetch("/full-config");</script></body></html>', 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': b.length });
      return res.end(b);
    }
    if (req.method === 'GET' && u.pathname === '/website/panel-auth/status') return json(res, 200, { code: 0, data: { enabled: false, source: 'default', authenticated: true } });
    if (req.method === 'GET' && u.pathname === '/website/pans/list') return json(res, 200, { code: 0, data: [{ key: 'quark', name: '夸克', enable: true }] });
    if (req.method === 'GET' && u.pathname === '/website/pans/setting') return json(res, 200, { code: 0, data: panSetting });
    if (req.method === 'PUT' && u.pathname === '/website/pans/setting') {
      const body = await readBody(req);
      panSetting = { ...panSetting, ...body };
      const b = Buffer.from(JSON.stringify({ code: 0, data: panSetting }), 'utf8');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length,
        'set-cookie': ['catpaw_panel=fake-session; Path=/; HttpOnly; SameSite=Strict', 'panel=must-not-leak; Path=/; HttpOnly'] });
      return res.end(b);
    }
    if (req.method === 'POST' && u.pathname === '/website/echo') {
      const body = await readBody(req);
      return json(res, 200, { method: req.method, body, sawPanelHeader: req.headers['x-catpaw-panel'] || '', cookie: req.headers.cookie || '', host: req.headers.host || '' });
    }
    if (req.method === 'GET' && u.pathname === '/website/go') { res.writeHead(302, { location: '/website/pans/list' }); return res.end(); }
    if (req.method === 'GET' && u.pathname === '/website/logo.png') { res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG_1X1.length }); return res.end(PNG_1X1); }
    if (req.method === 'GET' && u.pathname === '/full-config') {
      return json(res, 200, {
        video: { sites: [
          { key: 'nodejs_baseset', name: '配置', type: 3, api: '/spider/baseset/3' },
          { key: 'nodejs_demo', name: VERSION === 'v2' ? '演示整包站V2' : '演示整包站', type: 3, custom: true, localJsFile: '演示.js', api: '/spider/demo/3' },
          { key: 'nodejs_fakeinternal', name: '内部', type: 3, api: '/spider/fakeinternal/3' },
        ] },
        read: { sites: [] }, comic: { sites: [] }, music: { sites: [] }, pan: { sites: [] },
        _version: VERSION, _auxPort: auxPort, _configFlag: !!(cfg && cfg.demoFlag),
      });
    }
    const m = u.pathname.match(/^\/spider\/([^/]+)\/(\d+)\/([a-z]+)$/);
    if (!m) return json(res, 404, { error: 'not found' });
    const site = decodeURIComponent(m[1]);
    const action = m[3];
    if (site !== 'demo') return json(res, 404, { message: '站源不存在' });
    const body = req.method === 'POST' ? await readBody(req) : {};
    if (action === 'home') {
      const cls = [{ type_id: '1', type_name: '电影' }, { type_id: '2', type_name: '剧集' }];
      if (VERSION === 'v2') cls.push({ type_id: '9', type_name: '新分类V2' });
      return json(res, 200, { class: cls });
    }
    if (action === 'category') {
      const id = String(body.id || '1');
      if (id === '1') {
        return json(res, 200, { page: 1, pagecount: 1, limit: 30, total: 2, list: [
          { vod_id: 'm1', vod_name: '整包测试电影', vod_pic: UP + '/poster.png', vod_remarks: 'HD', vod_year: '2025', type_name: '电影' },
          { vod_id: 'm2', vod_name: '整包测试电影二', vod_pic: UP + '/poster.png', vod_remarks: 'HD', vod_year: '2024', type_name: '电影' },
        ] });
      }
      if (id === '2') {
        return json(res, 200, { page: 1, pagecount: 1, limit: 30, total: 1, list: [
          { vod_id: 's1', vod_name: '整包测试剧集', vod_pic: UP + '/poster.png', vod_remarks: '全2集', vod_year: '2025', type_name: '剧集' },
        ] });
      }
      return json(res, 200, { page: 1, pagecount: 1, limit: 30, total: 0, list: [] });
    }
    if (action === 'detail') {
      const id = Array.isArray(body.id) ? String(body.id[0]) : String(body.id || '');
      if (id === 's1') {
        return json(res, 200, { list: [{ vod_id: 's1', vod_name: '整包测试剧集', vod_pic: UP + '/poster.png', vod_content: '整包演示剧集简介', vod_remarks: '全2集', vod_year: '2025', vod_play_from: '演示线路', vod_play_url: '第1集$p1#第2集$p2' }] });
      }
      const name = id === 'm2' ? '整包测试电影二' : '整包测试电影';
      return json(res, 200, { list: [{ vod_id: id, vod_name: name, vod_pic: UP + '/poster.png', vod_content: '整包演示电影简介', vod_remarks: 'HD', vod_year: '2025', vod_play_from: '演示线路', vod_play_url: '正片$play-' + id }] });
    }
    if (action === 'play') {
      return json(res, 200, {
        parse: 0, url: UP + '/live/master.m3u8', data: UP + '/live/master.m3u8',
        urls: [{ name: '1080P', url: UP + '/live/master.m3u8' }],
        header: { 'X-Test-Token': TOKEN, 'User-Agent': 'FakeBundleUA' },
      });
    }
    if (action === 'search') {
      const kw = String(body.wd || '');
      const list = kw && '整包测试电影'.indexOf(kw) >= 0
        ? [{ vod_id: 'm1', vod_name: '整包测试电影', vod_pic: UP + '/poster.png', vod_remarks: 'HD', vod_year: '2025' }]
        : [];
      return json(res, 200, { page: 1, pagecount: 1, limit: 30, total: list.length, list });
    }
    return json(res, 404, { message: 'route not found' });
  };

  mainSrv = globalThis.catServerFactory(handler);
  await new Promise((resolve, reject) => {
    mainSrv.once('error', reject);
    mainSrv.listen({ port: Number(process.env.DEV_HTTP_PORT || 0), host: '0.0.0.0' }, () => resolve());
  });
};

exports.stop = async function () {
  const close = (s) => new Promise((resolve) => {
    if (!s) return resolve();
    try { s.close(() => resolve()); setTimeout(resolve, 500).unref?.(); } catch { resolve(); }
  });
  await Promise.all([close(mainSrv), close(auxSrv)]);
};
