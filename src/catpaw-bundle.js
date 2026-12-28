'use strict';
// CatPawOpen 整包订阅（MorePlay 式「整包 .md5 链接订阅」）：
//
//   1. 订阅：接受 …/dist/index.js.md5 或 …/dist/index.js，自动推导同名 index.js / index.js.md5、
//      index.config.js(.md5)，以及仓库的 sources/index.json（…/main/sources/index.json）；
//   2. 下载校验：全部走 safeFetch（SSRF 校验 + 重定向逐跳校验 + 大小上限）。index.js 必须与 .md5 一致，
//      sources/*.js 逐个校验 sha256 前 16 位 revision（与 CatPawOpen 官方源仓一致），全部写进 staging 后再切换；
//   3. 运行：整包由独立 Node 子进程（src/catpaw-bundle-runner.js）跑在 127.0.0.1 随机端口（DEV_HTTP_PORT=0），
//      子进程内强制所有 listen 只绑 127.0.0.1；所有调用走本机回环 HTTP：POST /spider/<key>/3/<action>；
//   4. 更新：每 6 小时（或面板「检查更新」）比对 .md5 与 sources/index.json 指纹，有变化就下载到 staging、
//      校验通过后停旧进程、换文件、起新进程并拉 /full-config 确认；起不来就回滚旧版继续跑；
//   5. 停止 / 禁用 / 移除 / 主进程退出时清掉子进程（子进程还监听 IPC disconnect 自杀），不留孤儿；
//      未订阅或已停用时完全不启动子进程（纯音频用户零额外内存开销）。

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const { isPrivateIp } = require('./ssrf');

const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
const MAX_MD5_BYTES = 4096;
const MAX_INDEX_BYTES = 512 * 1024;
const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
const MAX_LOOPBACK_RESPONSE = 16 * 1024 * 1024;
const SOURCE_CONCURRENCY = 4;
const START_TIMEOUT_MS = 180000;
const CALL_TIMEOUT_MS = 25000;
const UPDATE_INTERVAL_MS = 6 * 3600 * 1000;
const SWAP_NAMES = ['index.js', 'index.config.js', 'custom-spiders'];

class CatpawBundleError extends Error {
  constructor(message, code = 'error') { super(message); this.name = 'CatpawBundleError'; this.code = code; }
}

// ---------- 纯函数（导出给单元测试） ----------

// 推导整包订阅的全部地址：支持 …/dist/index.js.md5 与 …/dist/index.js 两种写法
function deriveBundleUrls(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new CatpawBundleError('请填写整包订阅链接', 'bad_request');
  let u;
  try { u = new URL(raw); } catch { throw new CatpawBundleError('订阅链接格式不对（需要 http:// 或 https:// 开头）', 'bad_request'); }
  if (!/^https?:$/.test(u.protocol)) throw new CatpawBundleError('订阅链接需要 http:// 或 https:// 开头', 'bad_request');
  const p = u.pathname;
  let md5Url, bundleUrl;
  if (/\.js\.md5$/i.test(p)) {
    const b = new URL(u.href);
    b.pathname = b.pathname.replace(/\.md5$/i, '');
    bundleUrl = b.href;
    md5Url = u.href;
  } else if (/\.js$/i.test(p)) {
    bundleUrl = u.href;
    const m = new URL(u.href);
    m.pathname = m.pathname + '.md5';
    md5Url = m.href;
  } else {
    throw new CatpawBundleError('订阅链接需要以 index.js.md5 或 index.js 结尾', 'bad_request');
  }
  const bu = new URL(bundleUrl);
  const baseName = bu.pathname.split('/').pop() || '';
  const dirPath = bu.pathname.slice(0, bu.pathname.length - baseName.length); // ends with /
  const cfgName = baseName === 'index.js' ? 'index.config.js' : baseName.replace(/\.js$/i, '.config.js');
  const cfg = new URL(bundleUrl);
  cfg.pathname = dirPath + cfgName;
  const configUrl = cfg.href;
  const cm = new URL(configUrl);
  cm.pathname = cm.pathname + '.md5';
  const configMd5Url = cm.href;
  // sources/index.json：…/dist/index.js → 同级上级目录 …/sources/index.json；其它目录 → 同目录下 sources/index.json
  const si = new URL(bundleUrl);
  si.pathname = /\/dist\/$/i.test(dirPath)
    ? dirPath.replace(/dist\/$/i, 'sources/index.json')
    : dirPath + 'sources/index.json';
  const sourcesIndexUrl = si.href;
  return { md5Url, bundleUrl, configUrl, configMd5Url, sourcesIndexUrl };
}

function md5Hex(buf) { return crypto.createHash('md5').update(buf).digest('hex'); }
function revisionOf(buf) { return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16); }
function sha1Hex(buf) { return crypto.createHash('sha1').update(buf).digest('hex'); }

function parseMd5Text(text) {
  const m = String(text || '').trim().match(/[a-f0-9]{32}/i);
  if (!m) throw new CatpawBundleError('MD5 文件格式不对（没有 32 位十六进制 MD5）', 'bad_request');
  return m[0].toLowerCase();
}

function safeSourceFilename(name) {
  return typeof name === 'string' && name === name.trim() && !/[\\/\x00-\x1f\x7f]/.test(name) &&
    !/[. ]$/.test(name) && !/[:*?"<>|]/.test(name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) &&
    /^[^.].*\.(?:js|mjs|cjs)$/i.test(name);
}

// 解析 sources/index.json（结构与 CatPawOpen 源仓一致，校验规则同整包内置 /local-js/repository）
function parseSourcesIndex(text) {
  let arr;
  try { arr = JSON.parse(String(text || '')); } catch { throw new CatpawBundleError('sources/index.json 不是合法 JSON', 'bad_request'); }
  if (!Array.isArray(arr) || arr.length > 500) throw new CatpawBundleError('sources/index.json 格式无效或条目超过 500', 'bad_request');
  const out = [];
  const keys = new Set();
  const files = new Set();
  for (const e of arr) {
    const type = e && e.type === undefined ? 3 : e && e.type;
    if (!e || typeof e.key !== 'string' || !/^[a-z0-9_-]{2,32}$/.test(e.key) || ![3, 4].includes(type)) {
      throw new CatpawBundleError('sources/index.json 条目无效（key/type）', 'bad_request');
    }
    if (typeof e.name !== 'string' || !e.name.trim() || e.name.length > 100) throw new CatpawBundleError('sources/index.json 条目名称无效', 'bad_request');
    if (!safeSourceFilename(e.filename) || !/\.js$/i.test(e.filename)) throw new CatpawBundleError('sources/index.json 文件名无效：' + String(e.filename).slice(0, 60), 'bad_request');
    if (typeof e.revision !== 'string' || !/^[a-f0-9]{16}$/.test(e.revision)) throw new CatpawBundleError('sources/index.json revision 无效', 'bad_request');
    if (keys.has(e.key)) throw new CatpawBundleError('sources/index.json 有重复 key：' + e.key, 'bad_request');
    if (files.has(e.filename.toLowerCase())) throw new CatpawBundleError('sources/index.json 有重复文件名：' + e.filename, 'bad_request');
    keys.add(e.key);
    files.add(e.filename.toLowerCase());
    out.push({ key: e.key, type, name: e.name.trim(), filename: e.filename, revision: e.revision });
  }
  return out;
}

// ---------- 工厂 ----------

function createCatpawBundle(opts = {}) {
  const dataDir = opts.dataDir;
  if (!dataDir) throw new Error('createCatpawBundle requires dataDir');
  const rootDir = opts.rootDir || path.join(__dirname, '..');
  const safeFetch = opts.safeFetch || globalThis.fetch;
  const log = opts.log || ((...a) => console.log('[catpaw-bundle]', ...a));
  const dir = path.join(dataDir, 'catpaw-bundle');
  const stateFile = path.join(dir, 'state.json');
  const runnerFile = path.join(__dirname, 'catpaw-bundle-runner.js');
  fs.mkdirSync(dir, { recursive: true });

  function defaultState() {
    return {
      url: '', enabled: true, autoUpdate: true,
      md5: '', configMd5: '', sourcesHash: '',
      md5Url: '', bundleUrl: '', configUrl: '', sourcesUrl: '',
      subscribedAt: 0, lastCheckAt: 0, lastUpdateAt: 0, lastCheckError: '', lastError: '',
      sites: [], warnings: [],
    };
  }
  function loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return {
          ...defaultState(), ...raw,
          sites: Array.isArray(raw.sites) ? raw.sites.filter(s => s && typeof s.key === 'string') : [],
          warnings: Array.isArray(raw.warnings) ? raw.warnings.map(String).slice(0, 20) : [],
        };
      }
    } catch { /* first run */ }
    return defaultState();
  }
  let state = loadState();
  const runtime = {
    child: null, port: 0, host: '', pid: 0, startedAt: 0,
    error: '', busy: '', logs: [], restarts: 0,
    phase: 'idle', phaseLabel: '', progress: null,
  };
  let opChain = Promise.resolve();
  let stopping = false;
  let pendingOps = 0;
  let pendingSubscribe = false;
  let pendingCheck = false;
  let settledHook = null;

  function setPhase(phase, phaseLabel, progress = null) {
    runtime.phase = phase;
    runtime.phaseLabel = String(phaseLabel || '').slice(0, 200);
    runtime.progress = progress || null;
  }
  function notifySettled(result) {
    if (typeof settledHook !== 'function') return;
    try { settledHook(result); } catch (e) { log('settled 回调失败:', e.message); }
  }
  function fmtMB(n) { return (Math.max(0, Number(n) || 0) / (1024 * 1024)).toFixed(1); }

  // 同步校验订阅链接（格式 + 字面量内网地址 SSRF）；DNS 解析级 SSRF 仍由 safeFetch 在后台任务里逐跳校验
  function assertSubscribeUrlSync(input) {
    const urls = deriveBundleUrls(input);
    if (process.env.ALLOW_PRIVATE_UPSTREAM !== '1') {
      for (const raw of [urls.md5Url, urls.bundleUrl, urls.configUrl, urls.configMd5Url, urls.sourcesIndexUrl]) {
        let host = '';
        try { host = new URL(raw).hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, ''); } catch { /* ignore */ }
        if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
          throw new CatpawBundleError('订阅链接指向内网地址，已拒绝（SSRF）：' + (host || raw), 'bad_request');
        }
        if (net.isIP(host) && isPrivateIp(host)) {
          throw new CatpawBundleError('订阅链接指向内网 IP，已拒绝（SSRF）：' + host, 'bad_request');
        }
      }
    }
    return urls;
  }

  function enqueue(fn) {
    const p = opChain.then(fn, fn);
    opChain = p.then(() => {}, () => {});
    return p;
  }
  function queued(label, fn) {
    pendingOps++;
    return enqueue(async () => {
      runtime.busy = label;
      try { return await fn(); }
      finally {
        runtime.busy = '';
        pendingOps = Math.max(0, pendingOps - 1);
      }
    });
  }
  async function saveState() {
    state.lastCheckError = state.lastCheckError || '';
    try {
      await fs.promises.writeFile(stateFile + '.tmp', JSON.stringify(state, null, 2), { mode: 0o600 });
      await fs.promises.rename(stateFile + '.tmp', stateFile);
    } catch (e) { log('保存 state 失败:', e.message); }
  }
  async function exists(p) { try { await fs.promises.access(p); return true; } catch { return false; } }
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // ---------- 下载（safeFetch + 大小上限 + 轻量重试 + 空闲超时 + 字节进度） ----------
  // timeoutMs 语义：空闲超时（每收到一块数据就重置），慢速但持续传输的宽带不会被中途掐断；
  // onProgress(receivedBytes, totalBytes) 约每 200ms 回调一次（结束时强制回调一次拿到 100%）。
  async function fetchBuffer(url, { maxBytes, timeoutMs = 30000, label = '下载', attempts = 2, onProgress } = {}) {
    let lastErr = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const ac = new AbortController();
      let idleTimer = null;
      const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };
      const armIdle = () => {
        clearIdle();
        idleTimer = setTimeout(() => {
          try { ac.abort(new CatpawBundleError(label + '超时（' + Math.round(timeoutMs / 1000) + ' 秒无数据）', 'timeout')); } catch { /* ignore */ }
        }, Math.max(1000, timeoutMs));
        idleTimer.unref?.();
      };
      let resp;
      try {
        armIdle();
        resp = await safeFetch(url, {
          headers: { 'user-agent': 'RexEmby/1.0 (CatPawOpen bundle subscription)', accept: '*/*' },
          signal: ac.signal,
        });
      } catch (e) {
        clearIdle();
        const aborted = e && (e.code === 'timeout' || e.name === 'AbortError' || e.name === 'TimeoutError');
        lastErr = e instanceof CatpawBundleError ? e : new CatpawBundleError(label + '失败：' + String((e && e.message) || e).slice(0, 200), aborted ? 'timeout' : 'network');
        if (attempt < attempts) { await sleep(700); continue; }
        throw lastErr;
      }
      if (!resp.ok) {
        clearIdle();
        try { await resp.body?.cancel(); } catch { /* ignore */ }
        const code = resp.status === 404 ? 'not_found' : 'network';
        lastErr = new CatpawBundleError(label + '失败：HTTP ' + resp.status, code);
        if (attempt < attempts && (resp.status === 429 || resp.status >= 500)) { await sleep(800 * attempt); continue; }
        throw lastErr;
      }
      const len = Number(resp.headers.get('content-length') || 0);
      if (len && len > maxBytes) {
        clearIdle();
        try { await resp.body?.cancel(); } catch { /* ignore */ }
        throw new CatpawBundleError(label + '过大（' + len + ' 字节，上限 ' + maxBytes + ' 字节）', 'bad_request');
      }
      const chunks = [];
      let total = 0;
      let lastProgressAt = 0;
      const emitProgress = (force) => {
        if (typeof onProgress !== 'function') return;
        const now = Date.now();
        if (!force && now - lastProgressAt < 200) return;
        lastProgressAt = now;
        try { onProgress(total, len || 0); } catch { /* ignore */ }
      };
      try {
        const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
        if (!reader) { clearIdle(); return Buffer.alloc(0); }
        emitProgress(true);
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          armIdle();
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
            throw new CatpawBundleError(label + '过大（超过上限 ' + maxBytes + ' 字节）', 'bad_request');
          }
          chunks.push(Buffer.from(value));
          emitProgress(false);
        }
        emitProgress(true);
        clearIdle();
        return Buffer.concat(chunks, total);
      } catch (e) {
        clearIdle();
        if (e instanceof CatpawBundleError) {
          if (e.code === 'bad_request') throw e;
          lastErr = e;
        } else {
          const aborted = e && (e.name === 'AbortError' || e.name === 'TimeoutError');
          lastErr = new CatpawBundleError(label + '读取失败：' + String((e && e.message) || e).slice(0, 200), aborted ? 'timeout' : 'network');
        }
        if (attempt < attempts) { await sleep(700); continue; }
        throw lastErr;
      }
    }
    throw lastErr || new CatpawBundleError(label + '失败', 'network');
  }

  async function mapLimit(list, limit, fn) {
    const out = new Array(list.length);
    let idx = 0;
    const n = Math.min(Math.max(1, limit), Math.max(1, list.length));
    const workers = Array.from({ length: n }, async () => {
      for (;;) {
        const i = idx++;
        if (i >= list.length) return;
        out[i] = await fn(list[i], i);
      }
    });
    await Promise.all(workers);
    return out;
  }

  // ---------- 回环 HTTP 调用（只连 127.0.0.1） ----------
  function loopbackRequest(port, method, pathname, body, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fin = (fn, v) => { if (!settled) { settled = true; fn(v); } };
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
      const headers = { accept: 'application/json' };
      if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = payload.length; }
      const req = http.request({ host: '127.0.0.1', port: Number(port), path: pathname, method, headers }, (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (c) => {
          total += c.length;
          if (total > MAX_LOOPBACK_RESPONSE) { req.destroy(new CatpawBundleError('整包响应过大', 'error')); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) {
            let msg = '';
            try { const j = JSON.parse(text); msg = j.message || j.error || ''; } catch { msg = text.slice(0, 120); }
            fin(reject, new CatpawBundleError(msg || ('HTTP ' + res.statusCode), res.statusCode === 404 ? 'not_found' : 'error'));
            return;
          }
          let val;
          try { val = JSON.parse(text); } catch { val = text; }
          fin(resolve, val);
        });
      });
      req.setTimeout(Math.max(500, timeoutMs), () => req.destroy(new CatpawBundleError('整包响应超时（' + timeoutMs + 'ms）', 'timeout')));
      req.on('error', (e) => fin(reject, e instanceof CatpawBundleError ? e : new CatpawBundleError('整包请求失败：' + String((e && e.message) || e).slice(0, 200), 'error')));
      if (payload) req.write(payload);
      req.end();
    });
  }
  const loopbackGet = (port, p, timeoutMs) => loopbackRequest(port, 'GET', p, undefined, timeoutMs);

  // ---------- 子进程生命周期 ----------
  async function doStopChild() {
    const c = runtime.child;
    if (!c) { runtime.port = 0; runtime.pid = 0; runtime.host = ''; return; }
    c.__expectedExit = true;
    runtime.port = 0; runtime.pid = 0; runtime.host = '';
    await new Promise((resolve) => {
      if (c.exitCode !== null || c.signalCode) return resolve();
      let done = false;
      const fin = () => { if (!done) { done = true; clearTimeout(t); resolve(); } };
      const t = setTimeout(() => {
        try { c.kill('SIGKILL'); } catch { /* ignore */ }
        setTimeout(fin, 200);
      }, 4000);
      t.unref?.();
      c.once('exit', fin);
      try {
        if (c.connected) c.send({ type: 'stop' });
        else c.kill('SIGTERM');
      } catch { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
    });
    if (runtime.child === c) runtime.child = null;
    try { c.removeAllListeners('message'); } catch { /* ignore */ }
  }

  async function waitForFullConfig(port) {
    let lastErr = null;
    for (let i = 0; i < 12; i++) {
      try {
        const cfg = await loopbackGet(port, '/full-config', 8000);
        if (cfg && typeof cfg === 'object') return cfg;
      } catch (e) { lastErr = e; }
      await sleep(400);
    }
    throw new CatpawBundleError('整包已监听但 /full-config 无响应：' + String((lastErr && lastErr.message) || '').slice(0, 200), 'error');
  }

  async function doStartChild() {
    if (stopping) throw new CatpawBundleError('服务正在退出', 'stopping');
    if (runtime.child && runtime.port > 0) return runtime.port;
    await doStopChild();
    if (!(await exists(path.join(dir, 'index.js')))) throw new CatpawBundleError('还没有下载整包文件，请先订阅', 'not_found');
    runtime.error = '';
    runtime.logs = [];
    const env = {
      ...process.env,
      NODE_PATH: dir,
      DEV_HTTP_PORT: '0',
      DB: 'rexemby-catpaw-bundle',
      DB_NAME: 'rexemby-catpaw-bundle',
      CATPAW_CUSTOM_SPIDER_DIR: path.join(dir, 'custom-spiders'),
      NODE_ENV: 'production',
    };
    const c = fork(runnerFile, [dir], { env, cwd: dir, execPath: process.execPath, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    c.__expectedExit = false;
    runtime.child = c;
    runtime.startedAt = Date.now();
    let pending = '';
    const collect = (chunk) => {
      pending += chunk.toString('utf8');
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        runtime.logs.push(line.slice(0, 400));
        if (runtime.logs.length > 80) runtime.logs.shift();
      }
    };
    if (c.stdout) c.stdout.on('data', collect);
    if (c.stderr) c.stderr.on('data', collect);

    const listening = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new CatpawBundleError('整包启动超时（' + Math.round(START_TIMEOUT_MS / 1000) + ' 秒）' + (runtime.logs.slice(-2).join(' | ') ? '：' + runtime.logs.slice(-2).join(' | ').slice(0, 200) : ''), 'timeout'));
      }, START_TIMEOUT_MS);
      timer.unref?.();
      const onMsg = (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'listening' && msg.port) {
          clearTimeout(timer);
          c.off('message', onMsg);
          const host = String(msg.host || '127.0.0.1');
          if (host !== '127.0.0.1' && host !== '::1') {
            reject(new CatpawBundleError('整包监听地址异常（应只绑 127.0.0.1）：' + host, 'security'));
            return;
          }
          runtime.port = Number(msg.port);
          runtime.host = host;
          runtime.pid = c.pid || 0;
          resolve(runtime.port);
        } else if (msg.type === 'fatal') {
          clearTimeout(timer);
          c.off('message', onMsg);
          reject(new CatpawBundleError('整包启动失败：' + String(msg.error || '').slice(0, 300), 'error'));
        }
      };
      c.on('message', onMsg);
      c.once('exit', (code, sig) => {
        clearTimeout(timer);
        reject(new CatpawBundleError('整包进程退出（code=' + code + (sig ? ', ' + sig : '') + '）' + (runtime.logs.length ? '：' + runtime.logs.slice(-2).join(' | ').slice(0, 200) : ''), 'error'));
      });
    });

    c.once('exit', (code, sig) => {
      if (runtime.child !== c) return;
      const wasRunning = runtime.port > 0;
      if (runtime.startedAt && Date.now() - runtime.startedAt > 60000) runtime.restarts = 0;
      runtime.child = null; runtime.port = 0; runtime.host = ''; runtime.pid = 0;
      if (stopping || c.__expectedExit) return;
      runtime.error = '整包进程意外退出（code=' + code + (sig ? ', ' + sig : '') + '）';
      log(runtime.error);
      if (wasRunning && state.url && state.enabled !== false) scheduleRestart();
    });

    try {
      const port = await listening;
      await waitForFullConfig(port);
      runtime.error = '';
      log('整包子进程就绪 pid=' + runtime.pid + ' 127.0.0.1:' + port);
      return port;
    } catch (e) {
      c.__expectedExit = true;
      if (runtime.child === c) { runtime.child = null; runtime.port = 0; runtime.host = ''; runtime.pid = 0; }
      try { c.kill('SIGKILL'); } catch { /* ignore */ }
      throw e;
    }
  }

  function scheduleRestart() {
    if (stopping) return;
    if (runtime.restarts >= 3) { runtime.error += '（已连续失败 3 次，不再自动重启，请在面板点「重启」）'; return; }
    runtime.restarts += 1;
    const delay = [2000, 5000, 15000][Math.min(runtime.restarts - 1, 2)];
    log('整包意外退出，' + (delay / 1000) + 's 后第 ' + runtime.restarts + ' 次尝试重启');
    const t = setTimeout(() => {
      if (stopping || !state.url || state.enabled === false) return;
      enqueue(async () => {
        if (stopping || runtime.child) return;
        runtime.busy = 'starting';
        setPhase('starting', '启动子进程（加载插件中）…', null);
        try {
          await doStartChild();
          await refreshSitesFromConfig();
          state.lastError = '';
          setPhase('ready', '就绪', null);
        } catch (e) {
          runtime.error = String((e && e.message) || e).slice(0, 400);
          state.lastError = runtime.error;
          await saveState().catch(() => {});
          log('自动重启失败:', e.message);
        }
        finally { runtime.busy = ''; }
      }).catch(() => {});
    }, delay);
    t.unref?.();
  }

  // ---------- 站点发现 ----------
  function loadedSitesFromConfig(cfg) {
    const map = new Map();
    const video = Array.isArray(cfg && cfg.video && cfg.video.sites) ? cfg.video.sites : [];
    for (const s of video) {
      if (!s || typeof s !== 'object') continue;
      // 只要下载到 custom-spiders 的内容站（内置的 baseset / 配置 / emby / alist 不算视频库）
      if (!s.localJsFile) continue;
      let key = String(s.key || '');
      if (key.startsWith('nodejs_')) key = key.slice(7);
      if (!key) continue;
      map.set(key, { key, name: String(s.name || key), localJsFile: String(s.localJsFile || ''), api: String(s.api || '') });
    }
    return map;
  }
  function mergeSites(metaList, loadedMap, oldSites) {
    const oldEnabled = new Map((oldSites || []).map(s => [s.key, s.enabled !== false]));
    const seen = new Set();
    const out = [];
    for (const m of metaList || []) {
      if (!m || typeof m.key !== 'string') continue;
      const hit = loadedMap.get(m.key);
      seen.add(m.key);
      out.push({
        key: m.key, type: m.type === 4 ? 4 : 3,
        name: (hit && hit.name) || m.name || m.key,
        filename: m.filename || (hit && hit.localJsFile) || '',
        revision: m.revision || '',
        enabled: oldEnabled.has(m.key) ? oldEnabled.get(m.key) : true,
        loaded: !!hit,
      });
    }
    for (const [k, hit] of loadedMap) {
      if (seen.has(k)) continue;
      out.push({
        key: k, type: 3, name: hit.name || k, filename: hit.localJsFile || '', revision: '',
        enabled: oldEnabled.has(k) ? oldEnabled.get(k) : true, loaded: true,
      });
    }
    return out;
  }
  async function refreshSitesFromConfig() {
    if (!(runtime.child && runtime.port > 0)) return [];
    const cfg = await loopbackGet(runtime.port, '/full-config', 15000);
    const loadedMap = loadedSitesFromConfig(cfg);
    state.sites = mergeSites(state.sites, loadedMap, state.sites);
    await saveState();
    return state.sites;
  }

  // ---------- 下载 + 校验到 staging ----------
  async function syncToStaging(urls) {
    const staging = path.join(dir, 'staging');
    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.mkdir(path.join(staging, 'custom-spiders'), { recursive: true });
    try {
      // 1. .md5
      setPhase('md5', '校验 MD5…', null);
      const md5Buf = await fetchBuffer(urls.md5Url, { maxBytes: MAX_MD5_BYTES, timeoutMs: 20000, label: '读取 MD5 文件' });
      const expectedMd5 = parseMd5Text(md5Buf.toString('utf8'));
      // 2. index.js：先看本机缓存（已有文件且 MD5 与远端 .md5 一致→不重复下载 24MB）
      let bundleBuf = null;
      let cacheHit = false;
      const localBundlePath = path.join(dir, 'index.js');
      try {
        const st = await fs.promises.stat(localBundlePath);
        if (st.isFile() && st.size > 0 && st.size <= MAX_BUNDLE_BYTES) {
          setPhase('bundle', '检查本地整包缓存…', null);
          const localBuf = await fs.promises.readFile(localBundlePath);
          if (md5Hex(localBuf) === expectedMd5) {
            bundleBuf = localBuf;
            cacheHit = true;
            log('命中本地缓存（MD5 一致），跳过重复下载 index.js');
            setPhase('bundle', '命中本地缓存，跳过重复下载', { current: localBuf.length, total: localBuf.length, unit: 'bytes' });
          }
        }
      } catch { /* 本地没有缓存文件 */ }
      if (!bundleBuf) {
        log('下载整包 index.js …');
        setPhase('bundle', '下载整包 index.js…', { current: 0, total: 0, unit: 'bytes' });
        bundleBuf = await fetchBuffer(urls.bundleUrl, {
          maxBytes: MAX_BUNDLE_BYTES, timeoutMs: 90000, label: '下载整包 index.js',
          onProgress: (received, total) => {
            const label = total > 0
              ? '下载整包 index.js（' + fmtMB(received) + ' / ' + fmtMB(total) + ' MB）'
              : '下载整包 index.js（' + fmtMB(received) + ' MB）';
            setPhase('bundle', label, { current: received, total: total || 0, unit: 'bytes' });
          },
        });
      }
      const actualMd5 = md5Hex(bundleBuf);
      if (actualMd5 !== expectedMd5) {
        throw new CatpawBundleError('MD5 校验失败：下载的 index.js 是 ' + actualMd5 + '，但 .md5 文件写的是 ' + expectedMd5, 'md5_mismatch');
      }
      if (bundleBuf.indexOf('catServerFactory') < 0 || bundleBuf.indexOf('catDartServerPort') < 0) {
        throw new CatpawBundleError('下载的文件不是 CatPawOpen 整包（缺少 catServerFactory / catDartServerPort）', 'bad_request');
      }
      if (cacheHit) {
        // 硬链接（同一文件系统，零拷贝）；失败则退回写文件
        try { await fs.promises.link(localBundlePath, path.join(staging, 'index.js')); }
        catch { await fs.promises.writeFile(path.join(staging, 'index.js'), bundleBuf, { mode: 0o644 }); }
      } else {
        await fs.promises.writeFile(path.join(staging, 'index.js'), bundleBuf, { mode: 0o644 });
      }
      // 3. index.config.js（没有时可缺省）
      let configMd5 = '';
      setPhase('config', '下载配置（index.config.js）…', null);
      try {
        const cmBuf = await fetchBuffer(urls.configMd5Url, { maxBytes: MAX_MD5_BYTES, timeoutMs: 20000, label: '读取 index.config.js.md5', attempts: 1 });
        const cExp = parseMd5Text(cmBuf.toString('utf8'));
        const cBuf = await fetchBuffer(urls.configUrl, { maxBytes: MAX_CONFIG_BYTES, timeoutMs: 30000, label: '下载 index.config.js' });
        const cAct = md5Hex(cBuf);
        if (cAct !== cExp) throw new CatpawBundleError('index.config.js MD5 校验失败：下载文件 ' + cAct + ' ≠ ' + cExp, 'md5_mismatch');
        configMd5 = cExp;
        await fs.promises.writeFile(path.join(staging, 'index.config.js'), cBuf, { mode: 0o644 });
      } catch (e) {
        if (e && e.code === 'not_found') {
          const fb = Buffer.from('module.exports = { default: {} };\n', 'utf8');
          configMd5 = md5Hex(fb);
          await fs.promises.writeFile(path.join(staging, 'index.config.js'), fb, { mode: 0o644 });
        } else throw e;
      }
      // 4. sources/index.json + 逐个 sources 文件（sha256 前 16 位 = revision）
      let sitesMeta = [];
      let sourcesHash = '';
      const warnings = [];
      let idxMissing = false;
      let idxBuf = null;
      setPhase('sources', '拉取源清单（sources/index.json）…', null);
      try {
        idxBuf = await fetchBuffer(urls.sourcesIndexUrl, { maxBytes: MAX_INDEX_BYTES, timeoutMs: 20000, label: '下载 sources/index.json' });
      } catch (e) {
        if (e && e.code === 'not_found') { idxMissing = true; warnings.push('源仓没有 sources/index.json，沿用已有本地源'); }
        else throw e;
      }
      if (idxMissing) {
        // 没有源仓清单：能带多少旧 custom-spiders 带多少
        const oldDir = path.join(dir, 'custom-spiders');
        try {
          for (const f of await fs.promises.readdir(oldDir)) {
            if (!safeSourceFilename(f)) continue;
            try { await fs.promises.copyFile(path.join(oldDir, f), path.join(staging, 'custom-spiders', f)); } catch { /* ignore */ }
          }
        } catch { /* no old dir */ }
        sitesMeta = (state.sites || []).filter(s => s && s.key && (s.type === 3 || s.type === undefined)).map(s => ({ key: s.key, type: 3, name: s.name || s.key, filename: s.filename || '', revision: s.revision || '' }));
        sourcesHash = '';
      } else {
        sourcesHash = sha1Hex(idxBuf);
        const all = parseSourcesIndex(idxBuf.toString('utf8'));
        const videoSites = all.filter(e => e.type === 3);
        const baseUrl = new URL(urls.sourcesIndexUrl);
        const srcDirPath = baseUrl.pathname.slice(0, baseUrl.pathname.lastIndexOf('/') + 1);
        let doneCount = 0;
        const totalCount = videoSites.length;
        setPhase('sources', '拉取视频源（0 / ' + totalCount + '）', totalCount ? { current: 0, total: totalCount, unit: 'count' } : null);
        await mapLimit(videoSites, SOURCE_CONCURRENCY, async (entry) => {
          const srcUrl = new URL(urls.sourcesIndexUrl);
          srcUrl.pathname = srcDirPath + encodeURIComponent(entry.filename);
          const dest = path.join(staging, 'custom-spiders', entry.filename);
          try {
            const buf = await fetchBuffer(srcUrl.href, { maxBytes: MAX_SOURCE_BYTES, timeoutMs: 30000, label: '下载源 ' + entry.filename });
            const rev = revisionOf(buf);
            if (rev !== entry.revision) throw new CatpawBundleError('源校验不一致（' + rev + ' ≠ ' + entry.revision + '）', 'md5_mismatch');
            await fs.promises.writeFile(dest, buf, { mode: 0o644 });
          } catch (e) {
            // 单源失败：有旧文件则沿用旧文件，并记告警
            let usedOld = false;
            try { await fs.promises.copyFile(path.join(dir, 'custom-spiders', entry.filename), dest); usedOld = true; } catch { /* no old file */ }
            warnings.push((entry.name || entry.key) + '：' + String((e && e.message) || e).slice(0, 120) + (usedOld ? '（沿用旧文件）' : '（跳过）'));
          } finally {
            doneCount++;
            setPhase('sources', '拉取视频源（' + doneCount + ' / ' + totalCount + '）', { current: doneCount, total: totalCount, unit: 'count' });
          }
        });
        // 列入 sitesMeta 的：staging 里实际存在的文件
        for (const e of videoSites) {
          if (await exists(path.join(staging, 'custom-spiders', e.filename))) {
            sitesMeta.push({ key: e.key, type: 3, name: e.name, filename: e.filename, revision: e.revision });
          }
        }
      }
      return { staging, md5: expectedMd5, configMd5, sourcesHash, sitesMeta, warnings };
    } catch (e) {
      await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }

  async function swapInStaging(staging) {
    const backup = path.join(dir, 'backup');
    await fs.promises.rm(backup, { recursive: true, force: true });
    await fs.promises.mkdir(backup, { recursive: true });
    const had = {};
    for (const n of SWAP_NAMES) {
      const src = path.join(dir, n);
      had[n] = await exists(src);
      if (had[n]) await fs.promises.rename(src, path.join(backup, n));
    }
    for (const n of SWAP_NAMES) {
      const src = path.join(staging, n);
      if (await exists(src)) await fs.promises.rename(src, path.join(dir, n));
    }
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
    return { backup, had };
  }
  async function rollbackSwap(swap) {
    for (const n of SWAP_NAMES) {
      await fs.promises.rm(path.join(dir, n), { recursive: true, force: true }).catch(() => {});
      if (swap.had[n]) {
        try { await fs.promises.rename(path.join(swap.backup, n), path.join(dir, n)); } catch (e) { log('回滚恢复失败', n, e.message); }
      }
    }
    await fs.promises.rm(swap.backup, { recursive: true, force: true }).catch(() => {});
  }

  // ---------- 订阅 / 更新 ----------
  async function doSubscribe(inputUrl) {
    if (stopping) throw new CatpawBundleError('服务正在退出', 'stopping');
    const urls = deriveBundleUrls(inputUrl);
    const oldState = state;
    const oldEnabledSites = oldState.sites || [];
    const hadOldFiles = await exists(path.join(dir, 'index.js'));
    const cleanUrl = String(inputUrl).trim();

    let synced;
    try {
      synced = await syncToStaging(urls);
    } catch (e) {
      // 下载/校验失败：磁盘上的旧文件完全没动，直接记录错误
      const msg = String((e && e.message) || e).slice(0, 400);
      runtime.error = msg;
      throw e instanceof CatpawBundleError ? e : new CatpawBundleError(msg, 'error');
    }
    if (stopping) {
      await fs.promises.rm(synced.staging, { recursive: true, force: true }).catch(() => {});
      const err = new CatpawBundleError('服务正在退出', 'stopping');
      runtime.error = err.message;
      throw err;
    }
    await doStopChild();
    const swap = await swapInStaging(synced.staging);
    setPhase('starting', '启动子进程（加载插件中）…', null);
    try {
      await doStartChild();
      const cfg = await loopbackGet(runtime.port, '/full-config', 15000);
      const loadedMap = loadedSitesFromConfig(cfg);
      const sites = mergeSites(synced.sitesMeta, loadedMap, oldEnabledSites);
      const sameUrl = oldState.url === cleanUrl;
      state = {
        ...defaultState(),
        url: cleanUrl,
        enabled: true,
        autoUpdate: oldState.autoUpdate !== false,
        md5: synced.md5,
        configMd5: synced.configMd5,
        sourcesHash: synced.sourcesHash,
        md5Url: urls.md5Url, bundleUrl: urls.bundleUrl, configUrl: urls.configUrl, sourcesUrl: urls.sourcesIndexUrl,
        subscribedAt: sameUrl && oldState.subscribedAt ? oldState.subscribedAt : Date.now(),
        lastCheckAt: oldState.lastCheckAt || 0,
        lastUpdateAt: Date.now(),
        lastCheckError: '',
        lastError: '',
        sites,
        warnings: synced.warnings.slice(0, 20),
      };
      await saveState();
      await fs.promises.rm(swap.backup, { recursive: true, force: true }).catch(() => {});
      runtime.error = '';
      runtime.restarts = 0;
      setPhase('ready', '就绪', null);
      const loadedCount = sites.filter(s => s.loaded).length;
      log('整包已就绪 MD5=' + state.md5.slice(0, 12) + '，视频站 ' + loadedCount + ' / ' + sites.length + '，端口 127.0.0.1:' + runtime.port);
      return panelState();
    } catch (e) {
      await doStopChild().catch(() => {});
      const msg = String((e && e.message) || e).slice(0, 400);
      runtime.error = msg;
      const err = e instanceof CatpawBundleError ? e : new CatpawBundleError(msg, 'error');
      if (hadOldFiles && oldState.url) {
        // 更新已有整包失败：完整回滚到旧文件，并尝试恢复旧版本继续跑
        await rollbackSwap(swap).catch(() => {});
        let restored = false;
        if (oldState.enabled !== false && await exists(path.join(dir, 'index.js'))) {
          try {
            await doStartChild();
            await refreshSitesFromConfig();
            restored = true;
          } catch (e2) { log('回滚后旧版也起不来:', e2.message); }
        }
        if (restored) {
          err.message = err.message + '（已回滚并恢复旧版）';
          runtime.error = '';
          state.lastError = '';
          state.lastCheckError = '';
        } else {
          state.lastError = err.message.slice(0, 400);
        }
        await saveState().catch(() => {});
        throw err;
      }
      // 首次订阅：MD5 已校验通过的 index.js / index.config.js / custom-spiders 保留在磁盘上；
      // 下次「重试启动 / 重启」直接从本地文件起，不用再下载 24MB。
      await fs.promises.rm(swap.backup, { recursive: true, force: true }).catch(() => {});
      const keptSites = (synced.sitesMeta || []).map(m => ({
        key: m.key, type: m.type === 4 ? 4 : 3, name: m.name || m.key, filename: m.filename || '',
        revision: m.revision || '', enabled: true, loaded: false,
      }));
      state = {
        ...defaultState(),
        url: cleanUrl,
        enabled: true,
        autoUpdate: oldState.autoUpdate !== false,
        md5: synced.md5,
        configMd5: synced.configMd5,
        sourcesHash: synced.sourcesHash,
        md5Url: urls.md5Url, bundleUrl: urls.bundleUrl, configUrl: urls.configUrl, sourcesUrl: urls.sourcesIndexUrl,
        subscribedAt: oldState.subscribedAt || Date.now(),
        lastCheckAt: oldState.lastCheckAt || 0,
        lastUpdateAt: Date.now(),
        lastCheckError: err.message.slice(0, 300),
        lastError: msg,
        sites: keptSites,
        warnings: synced.warnings.slice(0, 20),
      };
      await saveState().catch(() => {});
      err.message = msg + '（整包文件已保留，可直接点「重试启动」）';
      throw err;
    }
  }

  async function doCheckUpdate() {
    if (!state.url) return { skipped: 'not-configured' };
    if (state.enabled === false) return { skipped: 'disabled' };
    const urls = deriveBundleUrls(state.url);
    let remoteMd5;
    setPhase('md5', '检查更新（比对 MD5）…', null);
    try {
      const md5Buf = await fetchBuffer(urls.md5Url, { maxBytes: MAX_MD5_BYTES, timeoutMs: 20000, label: '读取 MD5 文件' });
      remoteMd5 = parseMd5Text(md5Buf.toString('utf8'));
      let remoteSourcesHash = state.sourcesHash || '';
      setPhase('sources', '检查更新（比对源清单）…', null);
      try {
        const idxBuf = await fetchBuffer(urls.sourcesIndexUrl, { maxBytes: MAX_INDEX_BYTES, timeoutMs: 20000, label: '读取 sources/index.json' });
        remoteSourcesHash = sha1Hex(idxBuf);
      } catch (e) {
        if (!(e && e.code === 'not_found')) throw e;
      }
      const bundleChanged = remoteMd5 !== state.md5;
      const sourcesChanged = remoteSourcesHash !== (state.sourcesHash || '');
      state.lastCheckAt = Date.now();
      if (!bundleChanged && !sourcesChanged) {
        state.lastCheckError = '';
        if (runtime.child && runtime.port > 0) { runtime.error = ''; state.lastError = ''; }
        await saveState();
        return { ok: true, upToDate: true, md5: state.md5, sites: state.sites.filter(s => s.loaded && s.enabled !== false).length, lastCheckAt: state.lastCheckAt };
      }
      runtime.busy = 'updating';
      log('发现整包更新（' + (bundleChanged ? 'index.js MD5 变化' : '') + (bundleChanged && sourcesChanged ? ' + ' : '') + (sourcesChanged ? '源仓清单变化' : '') + '），开始更新…');
      try {
        const bundle = await doSubscribe(state.url);
        runtime.error = '';
        return {
          ok: true, upToDate: false, updated: true, md5: state.md5,
          bundleChanged, sourcesChanged,
          sites: bundle.loadedCount, lastUpdateAt: state.lastUpdateAt,
        };
      } catch (e) {
        state.lastCheckAt = Date.now();
        state.lastCheckError = String((e && e.message) || e).slice(0, 300);
        await saveState().catch(() => {});
        log('整包更新失败（旧版继续运行）:', e.message);
        return { ok: false, error: state.lastCheckError, keptRunning: !!(runtime.child && runtime.port > 0) };
      }
    } catch (e) {
      state.lastCheckAt = Date.now();
      state.lastCheckError = String((e && e.message) || e).slice(0, 300);
      await saveState().catch(() => {});
      log('检查整包更新失败:', e.message);
      return { ok: false, error: state.lastCheckError, keptRunning: !!(runtime.child && runtime.port > 0) };
    }
  }

  // ---------- 对外接口 ----------
  function enabledSites() {
    if (stopping || state.enabled === false) return [];
    if (!(runtime.child && runtime.port > 0)) return [];
    return state.sites
      .filter(s => s.enabled !== false && s.loaded !== false)
      .map(s => ({ key: s.key, name: s.name || s.key, type: s.type || 3, filename: s.filename || '' }));
  }
  function hasSite(siteKey) {
    return state.sites.some(s => s.key === siteKey);
  }
  async function callSite(siteKey, siteType, action, payload, callOpts = {}) {
    if (!(runtime.child && runtime.port > 0)) throw new CatpawBundleError('整包未运行', 'not_running');
    const site = state.sites.find(s => s.key === siteKey);
    if (!site) throw new CatpawBundleError('整包站点不存在：' + siteKey, 'not_found');
    if (site.enabled === false) throw new CatpawBundleError('整包站点已停用：' + (site.name || siteKey), 'disabled');
    if (site.loaded === false) throw new CatpawBundleError('整包站点未加载：' + (site.name || siteKey), 'error');
    const timeoutMs = Math.max(1000, Number(callOpts.timeoutMs || CALL_TIMEOUT_MS));
    const pathname = '/spider/' + encodeURIComponent(siteKey) + '/' + (Number(siteType) || 3) + '/' + action;
    return loopbackRequest(runtime.port, 'POST', pathname, payload === undefined ? {} : payload, timeoutMs);
  }

  function currentPhase(running, busy) {
    if (busy) {
      return {
        phase: runtime.phase || 'idle',
        phaseLabel: runtime.phaseLabel || '处理中…',
        progress: runtime.progress || null,
      };
    }
    if (running) return { phase: 'ready', phaseLabel: '就绪', progress: null };
    const err = String(runtime.error || state.lastError || state.lastCheckError || '').slice(0, 140);
    if (!state.url) return err ? { phase: 'error', phaseLabel: err, progress: null } : { phase: 'idle', phaseLabel: '未订阅', progress: null };
    if (state.enabled === false) return { phase: 'idle', phaseLabel: '已停用', progress: null };
    if (err) return { phase: 'error', phaseLabel: err, progress: null };
    return { phase: 'idle', phaseLabel: '已停止', progress: null };
  }

  function panelState() {
    const sites = (state.sites || []).map(s => ({
      key: s.key, name: s.name || s.key, type: s.type || 3,
      filename: s.filename || '', revision: s.revision || '',
      enabled: s.enabled !== false, loaded: s.loaded !== false,
    }));
    const running = !!(runtime.child && runtime.port > 0);
    const busy = !!runtime.busy || pendingOps > 0;
    const ph = currentPhase(running, busy);
    const hasLocalBundle = fs.existsSync(path.join(dir, 'index.js'));
    let status;
    if (runtime.busy === 'checking') status = 'checking';
    else if (busy) status = 'updating';
    else if (!state.url) status = (runtime.error || state.lastError) ? 'error' : 'unconfigured';
    else if (state.enabled === false) status = 'disabled';
    else if (running) status = 'running';
    else if (runtime.error || state.lastError || state.lastCheckError) status = 'error';
    else status = 'stopped';
    return {
      configured: !!state.url,
      url: state.url || '',
      enabled: !!state.url && state.enabled !== false,
      autoUpdate: state.autoUpdate !== false,
      status, running, busy,
      phase: ph.phase, phaseLabel: ph.phaseLabel, progress: ph.progress,
      hasLocalBundle,
      port: running ? runtime.port : 0,
      host: running ? (runtime.host || '127.0.0.1') : '',
      pid: running ? runtime.pid : 0,
      md5: state.md5 || '', md5Short: (state.md5 || '').slice(0, 12),
      configMd5: state.configMd5 || '',
      sourcesUrl: state.sourcesUrl || '', bundleUrl: state.bundleUrl || '', md5Url: state.md5Url || '',
      sites, siteCount: sites.length,
      loadedCount: sites.filter(s => s.loaded && s.enabled).length,
      lastCheckAt: state.lastCheckAt || 0,
      lastUpdateAt: state.lastUpdateAt || 0,
      subscribedAt: state.subscribedAt || 0,
      lastError: String(runtime.error || state.lastError || state.lastCheckError || '').slice(0, 400),
      checkError: String(state.lastCheckError || '').slice(0, 300),
      warnings: (state.warnings || []).slice(0, 8),
      logs: runtime.logs.slice(-8),
      updateIntervalHours: UPDATE_INTERVAL_MS / 3600000,
    };
  }

  // 启动时调用：已配置且启用才拉起子进程；本地没有文件则按保存的 URL 重新订阅
  async function init() {
    return enqueue(async () => {
      if (!state.url || state.enabled === false) return panelState();
      if (!(await exists(path.join(dir, 'index.js')))) {
        runtime.busy = 'updating';
        try { await doSubscribe(state.url); }
        catch (e) {
          runtime.error = String((e && e.message) || e).slice(0, 400);
          if (!state.lastError) { state.lastError = runtime.error; await saveState().catch(() => {}); }
          log('init 重新订阅失败:', e.message);
        }
        finally { runtime.busy = ''; }
        return panelState();
      }
      runtime.busy = 'starting';
      setPhase('starting', '启动子进程（加载插件中）…', null);
      try {
        await doStartChild();
        await refreshSitesFromConfig();
        runtime.error = '';
        state.lastError = '';
        state.lastCheckError = '';
        await saveState();
        setPhase('ready', '就绪', null);
      } catch (e) {
        runtime.error = String((e && e.message) || e).slice(0, 400);
        state.lastError = runtime.error;
        await saveState().catch(() => {});
        log('init 启动失败:', e.message);
        await doStopChild().catch(() => {});
      } finally { runtime.busy = ''; }
      return panelState();
    });
  }

  async function subscribe(inputUrl) {
    try {
      const result = await queued('updating', async () => doSubscribe(inputUrl));
      notifySettled(result);
      return result;
    } catch (e) {
      notifySettled({ ok: false, error: String((e && e.message) || e).slice(0, 400) });
      throw e;
    }
  }

  // 非阻塞订阅：同步校验 URL（格式 / 字面量内网地址），立即返回，后台任务把进度写进 panelState
  function startSubscribe(inputUrl) {
    assertSubscribeUrlSync(inputUrl);
    if (stopping) throw new CatpawBundleError('服务正在退出', 'stopping');
    if (pendingSubscribe) return { started: true, alreadyRunning: true, bundle: panelState() };
    pendingSubscribe = true;
    runtime.error = '';
    setPhase('md5', '校验 MD5…', null);
    const task = queued('updating', async () => {
      try { return await doSubscribe(String(inputUrl).trim()); }
      finally { pendingSubscribe = false; }
    });
    task.then(
      (result) => { notifySettled(result); },
      (e) => {
        const msg = String((e && e.message) || e).slice(0, 400);
        if (!runtime.error) runtime.error = msg;
        log('后台订阅失败：' + msg);
        notifySettled({ ok: false, error: msg });
      }
    );
    return { started: true, alreadyRunning: false, bundle: panelState() };
  }

  async function checkUpdate() {
    try {
      const result = await queued('checking', async () => {
        if (!state.url) return { ok: false, skipped: 'not-configured', error: '还没有订阅整包' };
        if (state.enabled === false) return { ok: false, skipped: 'disabled', error: '整包已停用' };
        return doCheckUpdate();
      });
      notifySettled(result);
      return result;
    } catch (e) {
      notifySettled({ ok: false, error: String((e && e.message) || e).slice(0, 400) });
      throw e;
    }
  }

  // 非阻塞检查更新：立即返回，后台对比 + 必要时更新，进度写进 panelState
  function startCheckUpdate() {
    if (!state.url) return { ok: false, started: false, alreadyRunning: false, skipped: 'not-configured', error: '还没有订阅整包', bundle: panelState() };
    if (state.enabled === false) return { ok: false, started: false, alreadyRunning: false, skipped: 'disabled', error: '整包已停用', bundle: panelState() };
    if (pendingCheck) return { ok: true, started: true, alreadyRunning: true, bundle: panelState() };
    pendingCheck = true;
    runtime.error = '';
    setPhase('md5', '检查更新（比对 MD5）…', null);
    const task = queued('checking', async () => {
      try { return await doCheckUpdate(); }
      finally { pendingCheck = false; }
    });
    task.then(
      (result) => { notifySettled(result); },
      (e) => {
        const msg = String((e && e.message) || e).slice(0, 400);
        state.lastCheckError = msg;
        saveState().catch(() => {});
        log('后台检查更新失败：' + msg);
        notifySettled({ ok: false, error: msg });
      }
    );
    return { ok: true, started: true, alreadyRunning: false, bundle: panelState() };
  }

  async function autoCheckUpdate() {
    if (!state.url) return { skipped: 'not-configured' };
    if (state.enabled === false) return { skipped: 'disabled' };
    if (state.autoUpdate === false) return { skipped: 'auto-off' };
    return checkUpdate();
  }

  async function setEnabled(enabled) {
    return queued('', async () => {
      if (!state.url) throw new CatpawBundleError('还没有订阅整包', 'not_found');
      const on = !!enabled;
      state.enabled = on;
      await saveState();
      if (!on) {
        await doStopChild();
        runtime.error = '';
        state.lastError = '';
        await saveState();
        setPhase('idle', '已停用', null);
        return panelState();
      }
      runtime.error = '';
      runtime.restarts = 0;
      try {
        if (await exists(path.join(dir, 'index.js'))) {
          setPhase('starting', '启动子进程（加载插件中）…', null);
          await doStartChild();
          await refreshSitesFromConfig();
          state.lastError = '';
          state.lastCheckError = '';
          await saveState();
          setPhase('ready', '就绪', null);
        } else {
          return await doSubscribe(state.url);
        }
      } catch (e) {
        runtime.error = String((e && e.message) || e).slice(0, 400);
        state.lastError = runtime.error;
        await saveState().catch(() => {});
        await doStopChild().catch(() => {});
        throw e;
      }
      return panelState();
    });
  }

  async function restart() {
    return queued('starting', async () => {
      if (!state.url) throw new CatpawBundleError('还没有订阅整包', 'not_found');
      if (state.enabled === false) throw new CatpawBundleError('整包已停用，先打开开关', 'disabled');
      if (!(await exists(path.join(dir, 'index.js')))) return doSubscribe(state.url);
      runtime.error = '';
      runtime.restarts = 0;
      await doStopChild();
      setPhase('starting', '启动子进程（加载插件中）…', null);
      try {
        await doStartChild();
        await refreshSitesFromConfig();
        state.lastError = '';
        state.lastCheckError = '';
        await saveState();
        setPhase('ready', '就绪', null);
      } catch (e) {
        const msg = String((e && e.message) || e).slice(0, 400);
        runtime.error = msg;
        state.lastError = msg;
        await saveState().catch(() => {});
        await doStopChild().catch(() => {});
        throw e;
      }
      return panelState();
    });
  }

  async function setSiteEnabled(siteKey, enabled) {
    return enqueue(async () => {
      const site = state.sites.find(s => s.key === siteKey);
      if (!site) throw new CatpawBundleError('整包站点不存在：' + siteKey, 'not_found');
      site.enabled = !!enabled;
      await saveState();
      return panelState();
    });
  }

  async function remove() {
    return queued('', async () => {
      await doStopChild();
      state = defaultState();
      runtime.error = '';
      runtime.logs = [];
      runtime.restarts = 0;
      setPhase('idle', '未订阅', null);
      // 清空 data/catpaw-bundle（含 state.json、整包、源文件、default.db.json 等）
      try {
        const entries = await fs.promises.readdir(dir);
        for (const name of entries) {
          await fs.promises.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {});
        }
      } catch { /* ignore */ }
      return panelState();
    });
  }

  async function stop() {
    stopping = true;
    try { await doStopChild(); } catch { /* ignore */ }
    runtime.error = '';
  }
  function killSync() {
    const c = runtime.child;
    if (!c) return;
    try { c.__expectedExit = true; c.kill('SIGKILL'); } catch { /* ignore */ }
    runtime.child = null; runtime.port = 0; runtime.pid = 0; runtime.host = '';
  }

  return {
    dir, stateFile, panelState, enabledSites, hasSite, callSite,
    init, subscribe, startSubscribe, checkUpdate, startCheckUpdate, autoCheckUpdate, setEnabled, restart, setSiteEnabled, remove,
    stop, killSync,
    setSettledHook: (fn) => { settledHook = typeof fn === 'function' ? fn : null; },
    _state: () => state,
    _runtime: () => runtime,
  };
}

module.exports = {
  createCatpawBundle, CatpawBundleError,
  deriveBundleUrls, md5Hex, revisionOf, sha1Hex, parseMd5Text, safeSourceFilename, parseSourcesIndex,
  UPDATE_INTERVAL_MS,
};
