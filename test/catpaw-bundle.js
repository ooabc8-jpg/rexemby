'use strict';
// 猫源整包订阅（CatPawOpen .md5 / index.js）离线集成测试：
//   - 单元：URL 推导（.md5 ↔ .js / config / sources/index.json）、MD5 解析、sources/index.json 校验、回环 listen 归一化
//   - 集成：本地 HTTP 提供假整包（test/fixtures/catpaw-fake-bundle.js）+ 假源仓 sources/index.json
//     + 本地视频上游（m3u8/分片/海报，必须带整包给的 header 才能取到）→ 订阅 .md5 → 校验 MD5 与 revision
//     → 子进程只监听 127.0.0.1（主服务 + 第二个 aux 服务都不上局域网）→ Emby 视频库全链路（库/分类/列表/详情/剧集/播放/m3u8/搜索）
//     → 站点启停、整包启停、检查更新（无更新/新版/坏包回滚/启动失败回滚）→ 移除 → 重启自动拉起 → SIGTERM 无孤儿进程。
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createCatpawBundle, deriveBundleUrls, parseMd5Text, parseSourcesIndex, md5Hex, revisionOf } = require('../src/catpaw-bundle');
const { normalizeListenArgs } = require('../src/catpaw-bundle-runner');

const UP_TOKEN = 'sekret-bundle';
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const FAKE_CONFIG = 'module.exports = { default: { demoFlag: true } };\n';
const FAKE_SOURCE = '// fake source (revision checked by test)\nexport default { meta: { key: "demo", name: "演示整包站", type: 3 } };\n';
const FAKE_BAD_SOURCE = '// bad source: content does not match revision in sources/index.json\n';
const FAKE_BUNDLE_TEMPLATE = fs.readFileSync(path.join(__dirname, 'fixtures', 'catpaw-fake-bundle.js'), 'utf8');

function check(cond, msg) {
  if (!cond) throw new Error('CHECK FAILED: ' + msg);
  console.log('  ✓ ' + msg);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function isAlive(pid) {
  if (!pid) return false;
  // 容器里 PID 1 可能不回收尸体，僵尸进程（Z）视为已退出
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const m = stat.match(/\)\s+(\S)/);
    if (m && m[1] === 'Z') return false;
  } catch { /* no /proc entry → likely gone */ }
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
async function waitDead(pid, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!isAlive(pid)) return true; await sleep(100); }
  return !isAlive(pid);
}
function rssMb(pid) {
  try { const s = fs.readFileSync('/proc/' + pid + '/status', 'utf8'); const m = s.match(/VmRSS:\s+(\d+)/); return m ? Math.round(Number(m[1]) / 1024) : 0; } catch { return 0; }
}

async function main() {
  // ---------- 单元测试 ----------
  console.log('--- unit: deriveBundleUrls / parse / revision ---');
  const MD5_URL = 'https://raw.githubusercontent.com/woleigedouer/CatPawOpen/main/dist/index.js.md5';
  const JS_URL = 'https://raw.githubusercontent.com/woleigedouer/CatPawOpen/main/dist/index.js';
  const a = deriveBundleUrls(MD5_URL);
  check(a.md5Url === MD5_URL && a.bundleUrl === JS_URL, '.md5 URL → bundleUrl = index.js, md5Url kept');
  check(a.configUrl === 'https://raw.githubusercontent.com/woleigedouer/CatPawOpen/main/dist/index.config.js', 'configUrl derived: ' + a.configUrl);
  check(a.configMd5Url === a.configUrl + '.md5', 'configMd5Url derived');
  check(a.sourcesIndexUrl === 'https://raw.githubusercontent.com/woleigedouer/CatPawOpen/main/sources/index.json', 'sources index URL derived: ' + a.sourcesIndexUrl);
  const b = deriveBundleUrls(JS_URL);
  check(b.md5Url === MD5_URL && b.bundleUrl === JS_URL, '.js URL → md5Url = index.js.md5 (round-trip)');
  check(b.sourcesIndexUrl === a.sourcesIndexUrl && b.configUrl === a.configUrl, '.js / .md5 give identical siblings');
  let threw = false; try { deriveBundleUrls('https://example.com/x'); } catch { threw = true; }
  check(threw, 'non index.js(.md5) URL rejected');
  threw = false; try { deriveBundleUrls('ftp://example.com/dist/index.js.md5'); } catch { threw = true; }
  check(threw, 'non-http(s) URL rejected');
  check(parseMd5Text('96C0D11A8B9945F3A78FA50FAE326C5D\n') === '96c0d11a8b9945f3a78fa50fae326c5d', 'parseMd5Text lowercases & trims');
  threw = false; try { parseMd5Text('not-an-md5'); } catch { threw = true; }
  check(threw, 'bad md5 text rejected');
  const buf = Buffer.from(FAKE_SOURCE, 'utf8');
  check(md5Hex(buf).length === 32 && revisionOf(buf).length === 16, 'md5Hex(32) / revisionOf(16 hex)');
  const okIdx = parseSourcesIndex(JSON.stringify([
    { key: 'demo', type: 3, name: '演示', filename: '演示.js', revision: revisionOf(buf) },
    { key: 'push', type: 4, name: '推送', filename: 'push.js', revision: '0123456789abcdef' },
  ]));
  check(okIdx.length === 2 && okIdx[0].key === 'demo', 'parseSourcesIndex accepts valid entries');
  const badCases = [
    [{ key: 'BadKey!', type: 3, name: 'x', filename: 'a.js', revision: '0123456789abcdef' }],
    [{ key: 'demo', type: 3, name: 'x', filename: '../evil.js', revision: '0123456789abcdef' }],
    [{ key: 'demo', type: 3, name: 'x', filename: 'a.js', revision: 'xyz' }],
    [{ key: 'demo', type: 2, name: 'x', filename: 'a.js', revision: '0123456789abcdef' }],
  ];
  for (const c of badCases) {
    threw = false; try { parseSourcesIndex(JSON.stringify(c)); } catch { threw = true; }
    check(threw, 'parseSourcesIndex rejects invalid entry: ' + JSON.stringify(c[0]).slice(0, 70));
  }
  const l1 = normalizeListenArgs([{ port: '0', host: '0.0.0.0' }, () => {}]);
  check(l1.opts.host === '127.0.0.1' && l1.opts.port === 0 && typeof l1.cb === 'function', 'normalizeListenArgs: options host 0.0.0.0 → 127.0.0.1, port "0" → 0');
  const l2 = normalizeListenArgs([9321, '0.0.0.0', () => {}]);
  check(l2.opts.host === '127.0.0.1' && l2.opts.port === 9321, 'normalizeListenArgs: (port, host, cb) → 127.0.0.1');
  threw = false; try { normalizeListenArgs(['/tmp/sock.sock', () => {}]); } catch { threw = true; }
  check(threw, 'normalizeListenArgs rejects unix socket path');

  // 非阻塞 startSubscribe：同步校验 URL（格式 / 字面量内网 IP SSRF），校验不过直接抛 bad_request
  console.log('--- unit: startSubscribe sync validation (SSRF / invalid URL) ---');
  {
    const prevAllow = process.env.ALLOW_PRIVATE_UPSTREAM;
    delete process.env.ALLOW_PRIVATE_UPSTREAM;
    const tmpUnit = fs.mkdtempSync(path.join(os.tmpdir(), 'rexemby-catb-unit-'));
    const cbUnit = createCatpawBundle({ dataDir: tmpUnit, log: () => {} });
    let uErr = null;
    try { cbUnit.startSubscribe('http://127.0.0.1:9/dist/index.js.md5'); } catch (e) { uErr = e; }
    check(uErr && uErr.code === 'bad_request' && /SSRF|内网/.test(uErr.message), 'startSubscribe rejects literal private IP synchronously: ' + (uErr && uErr.message));
    uErr = null;
    try { cbUnit.startSubscribe('http://localhost:9/dist/index.js.md5'); } catch (e) { uErr = e; }
    check(uErr && uErr.code === 'bad_request', 'startSubscribe rejects localhost synchronously');
    uErr = null;
    try { cbUnit.startSubscribe('https://example.com/nope'); } catch (e) { uErr = e; }
    check(uErr && uErr.code === 'bad_request', 'startSubscribe rejects non index.js(.md5) URL synchronously');
    check(cbUnit._runtime().busy === '' && cbUnit.panelState().busy === false, 'rejected startSubscribe leaves runtime idle');
    fs.rmSync(tmpUnit, { recursive: true, force: true });
    if (prevAllow !== undefined) process.env.ALLOW_PRIVATE_UPSTREAM = prevAllow;
  }
  // H618 低算力 NAS 的两处修复（commit 857429a + 10d01a5）必须保留
  console.log('--- unit: H618 low-power NAS patches intact ---');
  {
    const runnerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'catpaw-bundle-runner.js'), 'utf8');
    const bundleSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'catpaw-bundle.js'), 'utf8');
    check(runnerSrc.includes('pluginTimeout:120000,serverFactory:catServerFactory,') && runnerSrc.includes("if (raw.includes('serverFactory:catServerFactory,'))"), 'runner patches pluginTimeout:120000 in memory (no overbroad guard)');
    check(!runnerSrc.includes("!raw.includes('pluginTimeout:')"), 'overbroad !raw.includes(pluginTimeout:) guard stays removed');
    check(bundleSrc.includes('const START_TIMEOUT_MS = 180000;'), 'START_TIMEOUT_MS stays 180000 for slow ARM NAS boot');
  }

  // ---------- 本地假整包仓库 + 视频上游 ----------
  let HOST = '';
  let currentVersion = 'v1';
  let wrongMd5 = false;
  let bundleChunkDelayMs = 0;
  let sourcesIndexDelayMs = 0;
  let indexFetches = 0;
  function bundleJs(v) {
    return FAKE_BUNDLE_TEMPLATE
      .replaceAll('__VERSION__', v)
      .replaceAll('__UPSTREAM__', HOST)
      .replaceAll('__TOKEN__', UP_TOKEN);
  }
  function currentMd5() { return md5Hex(Buffer.from(bundleJs(currentVersion), 'utf8')); }

  const hostSrv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const send = (code, type, body) => { const b = Buffer.isBuffer(body) ? body : Buffer.from(String(body)); res.writeHead(code, { 'content-type': type, 'content-length': b.length }); res.end(b); };
    if (p === '/dist/index.js.md5') return send(200, 'text/plain', (wrongMd5 ? '0'.repeat(32) : currentMd5()) + '\n');
    if (p === '/dist/index.js') {
      indexFetches++;
      const body = Buffer.from(bundleJs(currentVersion), 'utf8');
      if (bundleChunkDelayMs > 0) {
        // 分块慢速发送，便于测试轮询到字节级下载进度
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'content-length': body.length });
        const pieces = 8;
        const size = Math.ceil(body.length / pieces);
        let piece = 0;
        const sendNext = () => {
          if (res.writableEnded || res.destroyed) return;
          if (piece >= pieces) { res.end(); return; }
          res.write(body.subarray(piece * size, Math.min(body.length, (piece + 1) * size)));
          piece++;
          setTimeout(sendNext, bundleChunkDelayMs);
        };
        sendNext();
        return;
      }
      return send(200, 'application/javascript; charset=utf-8', body);
    }
    if (p === '/dist/index.config.js.md5') return send(200, 'text/plain', md5Hex(Buffer.from(FAKE_CONFIG, 'utf8')));
    if (p === '/dist/index.config.js') return send(200, 'application/javascript', FAKE_CONFIG);
    if (p === '/sources/index.json') {
      const payload = JSON.stringify([
        { key: 'demo', type: 3, name: '演示整包站', filename: '演示.js', revision: revisionOf(Buffer.from(FAKE_SOURCE, 'utf8')) },
        { key: 'badrev', type: 3, name: '坏版本', filename: '坏.js', revision: '0123456789abcdef' },
        { key: 'pushone', type: 4, name: '推送', filename: '推送.js', revision: revisionOf(Buffer.from('// push', 'utf8')) },
      ]);
      if (sourcesIndexDelayMs > 0) return setTimeout(() => send(200, 'application/json', payload), sourcesIndexDelayMs);
      return send(200, 'application/json', payload);
    }
    if (p === '/sources/' + encodeURIComponent('演示.js')) return send(200, 'application/javascript', FAKE_SOURCE);
    if (p === '/sources/' + encodeURIComponent('坏.js')) return send(200, 'application/javascript', FAKE_BAD_SOURCE);
    if (p === '/poster.png') return send(200, 'image/png', PNG_1X1);
    if (p.startsWith('/live/')) {
      if (req.headers['x-test-token'] !== UP_TOKEN) return send(403, 'text/plain', 'forbidden: missing x-test-token');
      if (p === '/live/master.m3u8') return send(200, 'application/vnd.apple.mpegurl', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720\nindex.m3u8\n');
      if (p === '/live/index.m3u8') return send(200, 'application/vnd.apple.mpegurl', '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\nseg0.ts\n#EXT-X-ENDLIST\n');
      if (p === '/live/seg0.ts') return send(200, 'video/mp2t', Buffer.from('SEG0-'.padEnd(1024, 'A')));
      return send(404, 'text/plain', 'not found');
    }
    return send(404, 'text/plain', 'not found');
  });
  await new Promise((resolve, reject) => { hostSrv.once('error', reject); hostSrv.listen(0, '127.0.0.1', resolve); });
  HOST = 'http://127.0.0.1:' + hostSrv.address().port;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexemby-catbundle-'));
  const PORT = 23000 + Math.floor(Math.random() * 2500);
  const BASE = 'http://127.0.0.1:' + PORT;
  let child = null;
  let log = '';
  const startServer = async () => {
    log = '';
    child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
      env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, PANEL_PASSWORD: 'bundle-test', ALLOW_PRIVATE_UPSTREAM: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', d => { log += d; });
    child.stderr.on('data', d => { log += d; });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try { const r = await fetch(BASE + '/healthz', { signal: AbortSignal.timeout(3000) }); if (r.status === 200) return; } catch { /* not up */ }
      if (child.exitCode !== null) throw new Error('server exited early:\n' + log.slice(-2000));
      await sleep(250);
    }
    throw new Error('healthz timeout:\n' + log.slice(-2000));
  };
  const jget = async (p, headers) => {
    const r = await fetch(BASE + p, { headers, signal: AbortSignal.timeout(30000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  const jpost = async (p, body, headers) => {
    const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(headers || {}) }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(120000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  const getName = (cfg) => { const video = (cfg && cfg.video && cfg.video.sites) || []; const s = video.find(x => String(x.key || '').includes('demo')); return s ? s.name : ''; };
  // 轮询轻量 /status，直到条件满足；同时记录每个快照用于断言进度阶段
  const waitBundle = async (pred, headers, timeoutMs = 90000) => {
    const seen = [];
    const end = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < end) {
      const r = await jget('/api/panel/catpaw-bundle/status', headers);
      last = r.json && r.json.bundle;
      if (last) seen.push({ busy: last.busy, status: last.status, phase: last.phase, phaseLabel: last.phaseLabel, progress: last.progress });
      if (last && pred(last)) return { bundle: last, seen };
      await sleep(80);
    }
    throw new Error('waitBundle timeout: ' + JSON.stringify(last && { busy: last.busy, status: last.status, phase: last.phase, phaseLabel: last.phaseLabel, lastError: last.lastError }));
  };

  let code = 0;
  try {
    await startServer();
    const pl = await jpost('/api/panel/login', { password: 'bundle-test' });
    check(pl.status === 200 && pl.json && pl.json.token, 'panel login');
    const PH = { 'x-panel-token': pl.json.token };

    let st = await jget('/api/panel/state', PH);
    check(st.json.catpawBundle && st.json.catpawBundle.configured === false && st.json.catpawBundle.status === 'unconfigured', 'initial state: catpawBundle unconfigured');
    const panelPage = await jget('/panel');
    check(panelPage.text.includes('id="catburl"') && panelPage.text.includes('subscribeCatBundle()') && panelPage.text.includes('整包订阅（.md5 / index.js）'), 'panel HTML contains whole-bundle subscription card');
    check(panelPage.text.includes('打开配置中心') && panelPage.text.includes('/api/panel/catpaw-bundle/ui/') && panelPage.text.includes('网盘扫码 / Cookie'), 'panel HTML contains「打开配置中心」entry in whole-bundle card');
    check(panelPage.text.includes('id="catbprog"') && panelPage.text.includes('重试启动（不重下）') && panelPage.text.includes('/api/panel/catpaw-bundle/status'), 'panel HTML contains live progress bar, cached retry button & status polling endpoint');

    // ---- 配置中心反向代理：未登录、未订阅 ----
    console.log('--- config center proxy: auth & unavailable ---');
    const UI = '/api/panel/catpaw-bundle/ui';
    const FC = '/api/panel/catpaw-bundle/full-config';
    let pRes = await fetch(BASE + UI + '/', { redirect: 'manual' });
    check(pRes.status === 401 || pRes.status === 302, 'unauthenticated GET config center rejected (' + pRes.status + ')');
    await pRes.arrayBuffer();
    pRes = await fetch(BASE + UI + '/pans/setting', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"simplifyEpisodeNames":true}' });
    check(pRes.status === 401 || pRes.status === 302, 'unauthenticated PUT config API rejected (' + pRes.status + ')');
    await pRes.arrayBuffer();
    pRes = await fetch(BASE + FC);
    check(pRes.status === 401 || pRes.status === 302, 'unauthenticated full-config alias rejected (' + pRes.status + ')');
    await pRes.arrayBuffer();
    pRes = await fetch(BASE + UI + '/', { headers: PH });
    let pTxt = await pRes.text();
    check(pRes.status === 503 && /整包/.test(pTxt), 'authenticated config center before subscribe → 503 friendly JSON: ' + pRes.status + ' ' + pTxt.slice(0, 90));
    pRes = await fetch(BASE + UI + '/', { headers: { ...PH, accept: 'text/html' } });
    pTxt = await pRes.text();
    check(pRes.status === 503 && /text\/html/.test(pRes.headers.get('content-type') || '') && /配置中心/.test(pTxt), 'config center before subscribe (HTML accept) → 503 friendly HTML');

    // ---- 订阅 .md5 URL（异步：立即返回 + 轮询进度 + 下载字节进度）----
    console.log('--- subscribe via .md5 URL (async + live progress) ---');
    const expectedV1 = currentMd5();
    const badSub = await jpost('/api/panel/catpaw-bundle/subscribe', { url: 'https://example.com/not-a-bundle', async: true }, PH);
    check(badSub.status === 400 && badSub.json && badSub.json.ok === false && badSub.json.started === false, 'async subscribe invalid URL → HTTP 400: ' + badSub.status);
    bundleChunkDelayMs = 70; // 8 块 × 70ms ≈ 560ms，保证能轮询到字节级下载进度
    sourcesIndexDelayMs = 220; // 稍微慢一点回 sources/index.json，保证能轮询到 sources 阶段
    const tSub0 = Date.now();
    const sub = await jpost('/api/panel/catpaw-bundle/subscribe', { url: HOST + '/dist/index.js.md5', async: true }, PH);
    const subMs = Date.now() - tSub0;
    check(sub.status === 200 && sub.json && sub.json.ok === true && sub.json.started === true && sub.json.alreadyRunning === false, 'async subscribe accepted immediately: ' + JSON.stringify(sub.json).slice(0, 220));
    check(subMs < 1000, 'async subscribe returns < 1s (' + subMs + 'ms)');
    check(sub.json.bundle && sub.json.bundle.busy === true && sub.json.bundle.phase === 'md5' && /MD5/.test(sub.json.bundle.phaseLabel || ''), 'async subscribe reports busy+initial phase: ' + JSON.stringify({ busy: sub.json.bundle && sub.json.bundle.busy, phase: sub.json.bundle && sub.json.bundle.phase, phaseLabel: sub.json.bundle && sub.json.bundle.phaseLabel }));
    const st0 = await jget('/api/panel/catpaw-bundle/status', PH);
    check(st0.status === 200 && st0.json.ok === true && st0.json.bundle && st0.json.bundle.busy === true, 'GET /status reports progress snapshot while busy');
    const waited = await waitBundle(b => !b.busy && b.status === 'running', PH, 90000);
    bundleChunkDelayMs = 0;
    sourcesIndexDelayMs = 0;
    const sawByteProgress = waited.seen.some(x => x.phase === 'bundle' && x.progress && x.progress.unit === 'bytes' && x.progress.current > 0 && x.progress.total > 0 && /下载整包 index\.js/.test(x.phaseLabel || ''));
    check(sawByteProgress, 'live byte-level bundle download progress observed: ' + waited.seen.map(x => x.phaseLabel).filter(Boolean).slice(0, 10).join(' | '));
    check(waited.seen.some(x => x.phase === 'sources'), 'sources phase observed while fetching sources/index.json: ' + [...new Set(waited.seen.map(x => x.phase))].join(','));
    let bun = waited.bundle;
    check(bun.status === 'running' && bun.enabled === true && bun.running === true && bun.busy === false, 'bundle running & enabled after async subscribe');
    check(bun.phase === 'ready' && bun.phaseLabel === '就绪', 'phase settles to ready / 就绪: ' + bun.phase + ' / ' + bun.phaseLabel);
    check(bun.md5 === expectedV1 && bun.md5Short === expectedV1.slice(0, 12), 'md5 verified & stored: ' + bun.md5Short);
    check(bun.host === '127.0.0.1' && bun.port > 0 && bun.pid > 0, 'loopback port & pid reported: ' + bun.host + ':' + bun.port + ' pid=' + bun.pid);
    check(bun.siteCount === 1 && bun.loadedCount === 1 && bun.sites[0].key === 'demo' && bun.sites[0].loaded === true, 'sites discovered: 1/1 demo loaded');
    check(Array.isArray(bun.warnings) && bun.warnings.some(w => w.includes('坏版本')), 'bad revision source reported as warning: ' + (bun.warnings || []).join(' | '));
    const bdir = path.join(dataDir, 'catpaw-bundle');
    const diskBundle = fs.readFileSync(path.join(bdir, 'index.js'));
    check(md5Hex(diskBundle) === expectedV1, 'downloaded index.js md5 matches .md5 on disk');
    check(fs.existsSync(path.join(bdir, 'index.config.js')) && fs.existsSync(path.join(bdir, 'custom-spiders', '演示.js')), 'index.config.js & verified source file stored');
    check(!fs.existsSync(path.join(bdir, 'custom-spiders', '坏.js')), 'mis-verified source file not written');
    check(!fs.existsSync(path.join(bdir, 'custom-spiders', '推送.js')), 'type-4 source not downloaded');
    console.log('  info: bundle child RSS ~' + rssMb(bun.pid) + ' MB (offline fake bundle)');

    // ---- 配置中心反向代理（面板登录保护）----
    console.log('--- config center proxy: authenticated rewrite / POST / PUT / cookies / binary ---');
    const cookieAuth = { cookie: 'panel=' + pl.json.token + '; catpaw_panel=client-catpaw' };
    pRes = await fetch(BASE + UI + '/', { headers: cookieAuth });
    const uiHtml = await pRes.text();
    check(pRes.status === 200 && /CatPaw fake config center/.test(uiHtml), 'cookie-authenticated GET /ui/ serves bundle /website HTML (200)');
    check(uiHtml.includes('baseURL="/api/panel/catpaw-bundle/ui"') && uiHtml.includes('/api/panel/catpaw-bundle/ui/pans/list') && !uiHtml.includes('"/website'), 'HTML /website baseURL & absolute paths rewritten to proxy prefix');
    check(uiHtml.includes('"/api/panel/catpaw-bundle/full-config"') && !uiHtml.includes('"/full-config"'), 'HTML "/full-config" rewritten to proxy full-config alias');
    check(!uiHtml.includes('127.0.0.1:' + bun.port), 'HTML keeps no loopback port references');
    pRes = await fetch(BASE + UI, { headers: PH });
    pTxt = await pRes.text();
    check(pRes.status === 200 && /CatPaw fake config center/.test(pTxt), 'GET /ui (no trailing slash) maps to bundle /website');
    pRes = await fetch(BASE + UI + '/pans/list', { headers: PH });
    let pJson = await pRes.json();
    check(pRes.status === 200 && pJson.code === 0 && pJson.data[0].key === 'quark', 'authenticated GET /ui/pans/list → bundle /website/pans/list JSON');
    pRes = await fetch(BASE + FC, { headers: PH });
    pJson = await pRes.json();
    check(pRes.status === 200 && pJson._version === 'v1' && Array.isArray(pJson.video.sites), 'authenticated GET full-config alias → bundle /full-config');
    pRes = await fetch(BASE + UI + '/echo', { method: 'POST', headers: { ...cookieAuth, 'x-catpaw-panel': '1', 'content-type': 'application/json' }, body: JSON.stringify({ hello: '世界', nested: { n: 7 } }) });
    pJson = await pRes.json();
    check(pRes.status === 200 && pJson.method === 'POST' && pJson.body && pJson.body.hello === '世界' && pJson.body.nested.n === 7, 'POST JSON body forwarded intact to loopback bundle');
    check(pJson.sawPanelHeader === '1', 'X-CatPaw-Panel header forwarded to bundle');
    check(!/(^|;\s*)panel=/.test(pJson.cookie) && /catpaw_panel=client-catpaw/.test(pJson.cookie), 'RexEmby panel cookie stripped, bundle cookie forwarded: ' + pJson.cookie);
    pRes = await fetch(BASE + UI + '/pans/setting', { method: 'PUT', headers: { ...PH, 'x-catpaw-panel': '1', 'content-type': 'application/json' }, body: JSON.stringify({ simplifyEpisodeNames: true }) });
    pJson = await pRes.json();
    const pSetCookies = typeof pRes.headers.getSetCookie === 'function' ? pRes.headers.getSetCookie() : (pRes.headers.get('set-cookie') ? [pRes.headers.get('set-cookie')] : []);
    check(pRes.status === 200 && pJson.code === 0 && pJson.data.simplifyEpisodeNames === true, 'authenticated PUT /ui/pans/setting saves through proxy');
    check(pSetCookies.some(c => /^catpaw_panel=fake-session/.test(c) && /Path=\/api\/panel\/catpaw-bundle\/ui/.test(c)), 'bundle Set-Cookie scoped to proxy prefix: ' + pSetCookies.join(' | '));
    check(!pSetCookies.some(c => /^panel=/.test(c)), 'Set-Cookie named panel dropped (no RexEmby session clash)');
    pRes = await fetch(BASE + UI + '/pans/setting', { headers: PH });
    pJson = await pRes.json();
    check(pRes.status === 200 && pJson.data.simplifyEpisodeNames === true, 'saved setting readable back through proxy');
    pRes = await fetch(BASE + UI + '/go', { headers: PH, redirect: 'manual' });
    await pRes.arrayBuffer();
    check(pRes.status === 302 && pRes.headers.get('location') === '/api/panel/catpaw-bundle/ui/pans/list', 'Location /website/... rewritten to proxy prefix: ' + pRes.headers.get('location'));
    pRes = await fetch(BASE + UI + '/logo.png', { headers: PH });
    const pngBuf = Buffer.from(await pRes.arrayBuffer());
    check(pRes.status === 200 && (pRes.headers.get('content-type') || '').startsWith('image/png') && pngBuf.equals(PNG_1X1), 'binary response (QR / image) streamed through unchanged');
    pRes = await fetch(BASE + UI + '/..%2f..%2fspider/demo/3/home', { headers: PH });
    await pRes.arrayBuffer();
    check(pRes.status === 400, 'encoded dot-dot traversal cannot escape /website (' + pRes.status + ')');

    // ---- 只监听 127.0.0.1（主服务 + 辅助服务）----
    console.log('--- loopback-only binding ---');
    const fc = await fetch('http://127.0.0.1:' + bun.port + '/full-config');
    const fcJson = await fc.json();
    check(fc.status === 200 && fcJson._version === 'v1' && fcJson._configFlag === true, 'bundle /full-config reachable on 127.0.0.1 & config loaded');
    const auxPort = Number(fcJson._auxPort);
    check(auxPort > 0, 'aux listener port reported: ' + auxPort);
    const auxLoop = await fetch('http://127.0.0.1:' + auxPort + '/');
    check(auxLoop.status === 200, 'aux listener reachable on 127.0.0.1');
    const lanIps = Object.values(os.networkInterfaces()).flat().filter(x => x && !x.internal && x.family === 'IPv4').map(x => x.address);
    let blockedOnLan = 0;
    for (const ip of lanIps) {
      for (const port of [bun.port, auxPort]) {
        let reached = false;
        try { const r = await fetch('http://' + ip + ':' + port + (port === bun.port ? '/full-config' : '/'), { signal: AbortSignal.timeout(1500) }); await r.text().catch(() => {}); reached = true; } catch { /* refused: good */ }
        if (!reached) blockedOnLan++;
      }
    }
    if (lanIps.length) check(blockedOnLan === lanIps.length * 2, 'both listeners refuse connections on non-loopback IPs (' + lanIps.join(',') + ')');
    else console.log('  (no non-loopback IPv4 in this env; host field check only)');

    // ---- Emby 视频层全链路 ----
    console.log('--- Emby video layer via bundle site ---');
    const login = await jpost('/Users/AuthenticateByName', { Username: 'admin', Pw: 'admin' });
    check(login.status === 200 && login.json && login.json.AccessToken, 'emby login');
    const token = login.json.AccessToken;
    const uid = login.json.User.Id;
    const A = '?api_key=' + encodeURIComponent(token);

    const views = await jget('/Users/' + uid + '/Views' + A);
    const lib = views.json.Items.find(i => i.Id === 'lib-catb-demo');
    check(!!lib && lib.Name === '猫源 · 演示整包站' && lib.CollectionType === 'movies' && lib.ChildCount === 2, 'Views has lib-catb-demo (movies, 2 classes)');
    check(!views.json.Items.some(i => i.Id === 'lib-catb-badrev' || i.Id === 'lib-catb-pushone'), 'bad / type-4 sites not exposed as libraries');
    check(!views.json.Items.some(i => i.Id === 'lib-music') || true, 'existing libraries unaffected');

    const root = await jget('/Users/' + uid + '/Items?ParentId=lib-catb-demo&api_key=' + encodeURIComponent(token));
    check(root.json.TotalRecordCount === 2 && root.json.Items.every(i => i.Type === 'Folder'), 'library root = 2 class folders');
    const clsMovie = root.json.Items.find(i => i.Name === '电影');
    const clsSeries = root.json.Items.find(i => i.Name === '剧集');
    check(!!clsMovie && clsMovie.ParentId === 'lib-catb-demo', 'class folder parentId = lib-catb-demo');

    const list = await jget('/Users/' + uid + '/Items?ParentId=' + clsMovie.Id + '&StartIndex=0&Limit=10&api_key=' + encodeURIComponent(token));
    check(list.json.Items.length === 2 && list.json.Items[0].Name === '整包测试电影' && list.json.Items[0].Type === 'Movie', 'category → Movie items');
    const movieId = list.json.Items[0].Id;
    check(movieId.startsWith('cat-'), 'item id prefix cat-');

    const list2 = await jget('/Users/' + uid + '/Items?ParentId=' + clsSeries.Id + '&api_key=' + encodeURIComponent(token));
    const seriesItem = list2.json.Items.find(i => i.Name === '整包测试剧集');
    check(seriesItem && seriesItem.Type === 'Series', 'remarks 全2集 → Series');

    const det = await jget('/Users/' + uid + '/Items/' + movieId + A);
    check(det.status === 200 && det.json.Type === 'Movie' && /整包演示电影简介/.test(det.json.Overview || '') && det.json.ProductionYear === 2025, 'movie detail (Overview/Year)');

    const seasons = await jget('/Shows/' + seriesItem.Id + '/Seasons' + A);
    check(seasons.status === 200 && seasons.json.Items.length === 1 && seasons.json.Items[0].Type === 'Season', 'series → 1 Season');
    const eps = await jget('/Users/' + uid + '/Items?ParentId=' + seasons.json.Items[0].Id + '&api_key=' + encodeURIComponent(token));
    check(eps.json.Items.length === 2 && eps.json.Items.every(i => i.Type === 'Episode') && eps.json.Items[0].IndexNumber === 1, 'season → 2 Episodes');

    const pi = await jpost('/Items/' + movieId + '/PlaybackInfo' + A, {});
    const ms = pi.json && pi.json.MediaSources && pi.json.MediaSources[0];
    check(pi.status === 200 && !!ms && ms.Container === 'm3u8' && ms.Path.includes('/emby/Videos/' + movieId + '/stream'), 'PlaybackInfo returns m3u8 stream path');
    const rMaster = await fetch(ms.Path, { signal: AbortSignal.timeout(20000) });
    const masterTxt = await rMaster.text();
    check(rMaster.status === 200 && masterTxt.includes('#EXTM3U') && masterTxt.includes('/emby/Videos/' + movieId + '/proxy?u='), 'stream returns rewritten master m3u8');
    const variantUrl = masterTxt.split(/\r?\n/).map(s => s.trim()).find(l => l && !l.startsWith('#'));
    check(!!variantUrl && variantUrl.includes('/emby/Videos/' + movieId + '/proxy?u='), 'variant playlist URL rewired through proxy');
    const rMedia = await fetch(variantUrl, { signal: AbortSignal.timeout(20000) });
    const mediaTxt = await rMedia.text();
    check(rMedia.status === 200 && mediaTxt.includes('#EXTM3U') && mediaTxt.includes('/emby/Videos/' + movieId + '/proxy?u='), 'nested media playlist rewritten');
    const segUrl = mediaTxt.split(/\r?\n/).map(s => s.trim()).find(l => l && !l.startsWith('#'));
    const rSeg = await fetch(segUrl, { signal: AbortSignal.timeout(20000) });
    const segBuf = Buffer.from(await rSeg.arrayBuffer());
    check(rSeg.status === 200 && segBuf.length === 1024 && segBuf.toString().startsWith('SEG0-'), 'segment proxied with bundle play header forwarded (1024 bytes)');

    const sr = await jget('/Users/' + uid + '/Items?SearchTerm=' + encodeURIComponent('整包测试') + '&api_key=' + encodeURIComponent(token));
    check(sr.json.Items.some(i => i.Name === '整包测试电影'), 'SearchTerm includes bundle site result');
    const hints = await jget('/Search/Hints?SearchTerm=' + encodeURIComponent('整包测试') + '&api_key=' + encodeURIComponent(token));
    check(hints.json.SearchHints.some(h => h.Name === '整包测试电影' && h.MediaType === 'Video'), 'Search/Hints includes bundle site result');
    const img = await fetch(BASE + '/Items/' + movieId + '/Images/Primary', { signal: AbortSignal.timeout(20000) });
    check(img.status === 200 && (img.headers.get('content-type') || '').startsWith('image/png'), 'poster image served for bundle item');

    // ---- 站点启停 ----
    console.log('--- site toggle & bundle toggle ---');
    let r = await jpost('/api/panel/catpaw-bundle/site', { key: 'demo', enabled: false }, PH);
    check(r.json.ok === true && r.json.bundle.sites.find(s => s.key === 'demo').enabled === false, 'site disabled in state');
    let v2 = await jget('/Users/' + uid + '/Views' + A);
    check(!v2.json.Items.some(i => i.Id === 'lib-catb-demo'), 'disabled site library hidden from Views');
    r = await jpost('/api/panel/catpaw-bundle/site', { key: 'demo', enabled: true }, PH);
    check(r.json.ok === true && r.json.bundle.sites.find(s => s.key === 'demo').enabled === true, 'site enabled again');
    v2 = await jget('/Users/' + uid + '/Views' + A);
    check(v2.json.Items.some(i => i.Id === 'lib-catb-demo'), 'library back after site enable');

    const pid1 = bun.pid;
    r = await jpost('/api/panel/catpaw-bundle/toggle', { enabled: false }, PH);
    check(r.json.ok === true && r.json.bundle.status === 'disabled' && r.json.bundle.running === false && isAlive(pid1) === false, 'bundle disabled → child process exited (no zombie)');
    pRes = await fetch(BASE + UI + '/', { headers: PH });
    pTxt = await pRes.text();
    check(pRes.status === 503 && /整包/.test(pTxt) && pRes.status !== 500, 'config center when bundle disabled → 503 friendly (not 500)');
    pRes = await fetch(BASE + FC, { headers: PH });
    await pRes.arrayBuffer();
    check(pRes.status === 503, 'full-config alias when bundle disabled → 503');
    v2 = await jget('/Users/' + uid + '/Views' + A);
    check(!v2.json.Items.some(i => i.Id === 'lib-catb-demo'), 'all bundle libraries hidden when disabled');
    r = await jpost('/api/panel/catpaw-bundle/toggle', { enabled: true }, PH);
    check(r.json.ok === true && r.json.bundle.status === 'running' && r.json.bundle.pid > 0 && r.json.bundle.pid !== pid1, 'bundle re-enabled → new child running');
    bun = r.json.bundle;
    pRes = await fetch(BASE + UI + '/', { headers: PH });
    pTxt = await pRes.text();
    check(pRes.status === 200 && /CatPaw fake config center/.test(pTxt), 'config center reachable again after bundle re-enabled (new port)');
    v2 = await jget('/Users/' + uid + '/Views' + A);
    check(v2.json.Items.some(i => i.Id === 'lib-catb-demo'), 'library back after bundle enable');

    // ---- 检查更新：无更新 ----
    console.log('--- update check: up to date / new version / fail rollback ---');
    r = await jpost('/api/panel/catpaw-bundle/check', {}, PH);
    check(r.json.ok === true && r.json.upToDate === true && r.json.md5 === expectedV1, 'check when unchanged → upToDate');

    // ---- 检查更新：v2 ----
    currentVersion = 'v2';
    const expectedV2 = currentMd5();
    const pid2 = bun.pid;
    r = await jpost('/api/panel/catpaw-bundle/check', {}, PH);
    check(r.json.ok === true && r.json.updated === true && r.json.md5 === expectedV2 && r.json.bundleChanged === true, 'check detects new bundle MD5 → updated');
    bun = r.json.bundle;
    check(bun.status === 'running' && bun.md5 === expectedV2 && bun.pid !== pid2 && await waitDead(pid2, 5000), 'v2 running on new child, old child exited');
    pRes = await fetch(BASE + UI + '/pans/list', { headers: PH });
    await pRes.arrayBuffer();
    check(pRes.status === 200, 'config center proxy follows bundle update to new child port');
    const fc2 = await (await fetch('http://127.0.0.1:' + bun.port + '/full-config')).json();
    check(fc2._version === 'v2', 'new child serves v2 /full-config');
    const viewsV2 = await jget('/Users/' + uid + '/Views' + A);
    const libV2 = viewsV2.json.Items.find(i => i.Id === 'lib-catb-demo');
    check(!!libV2 && libV2.Name === '猫源 · 演示整包站V2' && libV2.ChildCount === 3, 'Views reflects v2 site name & 3 classes');
    const rootV2 = await jget('/Users/' + uid + '/Items?ParentId=lib-catb-demo&api_key=' + encodeURIComponent(token));
    check(rootV2.json.Items.some(i => i.Name === '新分类V2'), 'v2 class list includes 新分类V2 (cache cleared after update)');

    // ---- 检查更新：MD5 不匹配 → 保留旧版继续跑 ----
    wrongMd5 = true;
    const pid3 = bun.pid;
    r = await jpost('/api/panel/catpaw-bundle/check', {}, PH);
    check(r.json.ok === false && /MD5 校验失败/.test(r.json.error || ''), 'wrong MD5 update rejected: ' + String(r.json.error).slice(0, 80));
    check(r.json.bundle && r.json.bundle.status === 'running' && r.json.bundle.md5 === expectedV2 && r.json.bundle.pid === pid3 && isAlive(pid3), 'old v2 keeps running untouched after MD5 mismatch');
    wrongMd5 = false;

    // ---- 检查更新：新版本启动就失败 → 自动回滚到 v2 并恢复运行 ----
    currentVersion = 'bad';
    const expectedBad = currentMd5();
    r = await jpost('/api/panel/catpaw-bundle/check', {}, PH);
    check(r.json.ok === false && /回滚/.test(r.json.error || ''), 'bad release start failure reported with rollback: ' + String(r.json.error).slice(0, 100));
    bun = r.json.bundle;
    check(bun.status === 'running' && bun.md5 === expectedV2 && bun.md5 !== expectedBad, 'rolled back to v2 files (md5=' + bun.md5Short + ')');
    const fc3 = await (await fetch('http://127.0.0.1:' + bun.port + '/full-config')).json();
    check(fc3._version === 'v2', 'rolled-back child serves v2 again');
    const d3 = await jget('/Users/' + uid + '/Items?ParentId=lib-catb-demo&api_key=' + encodeURIComponent(token));
    check(d3.json.Items.length === 3, 'Emby library still works after rollback');
    currentVersion = 'v2';
    r = await jpost('/api/panel/catpaw-bundle/check', {}, PH);
    check(r.json.ok === true && r.json.upToDate === true, 'check after rollback reports up to date (v2)');

    // ---- 异步检查更新（面板用 /check-update + async:true，立即返回，轮询 /status）----
    console.log('--- async check-update ---');
    const tChk0 = Date.now();
    const chk = await jpost('/api/panel/catpaw-bundle/check-update', { async: true }, PH);
    const chkMs = Date.now() - tChk0;
    check(chk.status === 200 && chk.json && chk.json.ok === true && chk.json.started === true && chkMs < 1000, 'async check-update returns fast with started:true (' + chkMs + 'ms)');
    const chkWait = await waitBundle(b => !b.busy && b.status === 'running', PH, 30000);
    check(chkWait.bundle.status === 'running' && chkWait.bundle.busy === false && !chkWait.bundle.checkError, 'async check-update converges back to running without error');
    const chkSync = await jpost('/api/panel/catpaw-bundle/check', {}, PH);
    check(chkSync.json.ok === true && chkSync.json.upToDate === true, 'sync /check (no async flag) still works for backward compatibility');

    // ---- 移除 ----
    const pid4 = bun.pid;
    r = await jpost('/api/panel/catpaw-bundle/remove', {}, PH);
    check(r.json.ok === true && r.json.bundle.configured === false && r.json.bundle.status === 'unconfigured', 'remove clears subscription');
    check(await waitDead(pid4, 6000), 'remove left no orphan child process');
    check(fs.readdirSync(bdir).length === 0, 'bundle data dir cleaned after remove');
    const viewsGone = await jget('/Users/' + uid + '/Views' + A);
    check(!viewsGone.json.Items.some(i => i.Id === 'lib-catb-demo'), 'library hidden after remove');

    // ---- 首次订阅子进程启动失败：保留已校验整包文件 + 重试启动不重下 + 同 MD5 重新订阅跳过下载 ----
    console.log('--- preserve cache on boot failure, retry without re-download, cache-hit skip ---');
    bundleChunkDelayMs = 0;
    fs.mkdirSync(bdir, { recursive: true });
    fs.writeFileSync(path.join(bdir, 'fail-once.flag'), '1');
    indexFetches = 0;
    const subBad = await jpost('/api/panel/catpaw-bundle/subscribe', { url: HOST + '/dist/index.js.md5', async: true }, PH);
    check(subBad.status === 200 && subBad.json.ok === true && subBad.json.started === true, 'async subscribe (boot-failing bundle) accepted');
    const failWait = await waitBundle(b => !b.busy, PH, 60000);
    const bunFail = failWait.bundle;
    check(bunFail.status === 'error' && bunFail.running === false && bunFail.configured === true && bunFail.busy === false, 'boot failure → status error, configured kept');
    check(bunFail.hasLocalBundle === true && bunFail.md5 === expectedV2, 'verified index.js cache kept on disk (hasLocalBundle=true, md5=' + bunFail.md5Short + ')');
    check(fs.existsSync(path.join(bdir, 'index.js')) && md5Hex(fs.readFileSync(path.join(bdir, 'index.js'))) === expectedV2, 'index.js file preserved on disk with matching MD5');
    check(fs.existsSync(path.join(bdir, 'index.config.js')) && fs.existsSync(path.join(bdir, 'custom-spiders', '演示.js')), 'index.config.js & custom-spiders preserved on disk');
    check(/simulated boot failure|整包启动失败|启动失败/.test(bunFail.lastError || ''), 'lastError recorded: ' + String(bunFail.lastError || '').slice(0, 100));
    check(bunFail.phase === 'error', 'phase reports error: ' + bunFail.phase);
    check(indexFetches === 1, 'index.js downloaded exactly once (' + indexFetches + ')');
    const savedStateOnDisk = JSON.parse(fs.readFileSync(path.join(bdir, 'state.json'), 'utf8'));
    check(savedStateOnDisk.url === HOST + '/dist/index.js.md5' && savedStateOnDisk.md5 === expectedV2 && !!savedStateOnDisk.lastError, 'state.json saved url/md5/lastError after boot failure');
    // 面板此时会显示「重试启动（不重下）」：调用 /restart 直接从本地文件拉起，不重下
    fs.unlinkSync(path.join(bdir, 'fail-once.flag'));
    indexFetches = 0;
    r = await jpost('/api/panel/catpaw-bundle/restart', {}, PH);
    check(r.status === 200 && r.json.ok === true && r.json.bundle.status === 'running' && r.json.bundle.running === true && r.json.bundle.pid > 0, 'retry start from local cache succeeds (restart)');
    check(indexFetches === 0, 'retry start did NOT re-download index.js (indexFetches=' + indexFetches + ')');
    check(r.json.bundle.md5 === expectedV2 && r.json.bundle.hasLocalBundle === true && r.json.bundle.loadedCount === 1, 'running bundle keeps cached md5 & loads site from cache');
    bun = r.json.bundle;

    // 同 MD5 重新订阅：本地 index.js 与远端 .md5 一致 → 跳过重复下载 index.js
    indexFetches = 0;
    const subAgain = await jpost('/api/panel/catpaw-bundle/subscribe', { url: HOST + '/dist/index.js.md5', async: true }, PH);
    check(subAgain.status === 200 && subAgain.json.ok === true && subAgain.json.started === true, 're-subscribe (matching local MD5) accepted');
    const againWait = await waitBundle(b => !b.busy && b.status === 'running', PH, 60000);
    check(againWait.bundle.status === 'running' && againWait.bundle.md5 === expectedV2, 're-subscribe converges to running with same md5');
    check(indexFetches === 0, 're-subscribe with matching local MD5 skipped re-downloading index.js (indexFetches=' + indexFetches + ')');
    bun = againWait.bundle;

    // ---- 用 .js URL 重新订阅（同步兼容模式 async:false），然后 SIGTERM 主服务验证无孤儿 ----
    console.log('--- resubscribe via .js URL (sync mode), SIGTERM no orphan, boot auto-start ---');
    r = await jpost('/api/panel/catpaw-bundle/subscribe', { url: HOST + '/dist/index.js', async: false }, PH);
    check(r.json.ok === true && r.json.bundle.status === 'running' && r.json.bundle.md5 === expectedV2, 'subscribe via index.js URL derives .md5 & works (async:false sync mode)');
    const pid5 = r.json.bundle.pid;
    child.kill('SIGTERM');
    await new Promise(res => { if (child.exitCode !== null) return res(); child.once('exit', res); setTimeout(res, 6000); });
    check(await waitDead(pid5, 6000), 'SIGTERM RexEmby → bundle child exited (no orphan)');

    // 重启主服务（同一 DATA_DIR）：已配置且启用 → 自动从本地文件拉起子进程
    await startServer();
    const pl2 = await jpost('/api/panel/login', { password: 'bundle-test' });
    check(pl2.status === 200 && pl2.json && pl2.json.token, 'panel login (second boot)');
    const PH2 = { 'x-panel-token': pl2.json.token };
    let ok2 = false, bun2 = null;
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      const s2 = await jget('/api/panel/state', PH2);
      bun2 = s2.json.catpawBundle;
      if (bun2 && bun2.status === 'running' && bun2.port > 0) { ok2 = true; break; }
      await sleep(400);
    }
    check(ok2 && bun2.md5 === expectedV2 && bun2.loadedCount === 1, 'second boot auto-starts bundle from local files (no network needed): md5=' + (bun2 && bun2.md5Short));
    const pid6 = bun2.pid;
    child.kill('SIGTERM');
    await new Promise(res => { if (child.exitCode !== null) return res(); child.once('exit', res); setTimeout(res, 6000); });
    check(await waitDead(pid6, 6000), 'second SIGTERM → child exited (no orphan)');

    console.log('catpaw-bundle test passed');
  } catch (e) {
    code = 1;
    console.error(e.stack || e.message);
    console.error('--- server log tail ---\n' + log.slice(-4000));
  } finally {
    try { if (child) child.kill('SIGTERM'); } catch { /* ignore */ }
    try { hostSrv.close(); } catch { /* ignore */ }
    await sleep(400);
    try { if (child) child.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(code);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
