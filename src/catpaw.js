'use strict';
// 猫源（CatPawOpen）兼容层：单文件 JS 视频源的管理、假 fastify 运行时、条目与取址数据。
//
// CatPawOpen 的单源是 ESM：export default { meta: { key, name, type }, api: async (fastify) => { ... }, check }，
// 原本跑在 CatPawPlay 的 fastify 宿主里。这里做三件事：
//   1. 管理：源码存 DATA/catpaw/<key>.mjs，添加（URL 或粘贴源码）/启停/重载/重新拉取/删除；
//   2. 运行时：动态 import() 源码（重载换 ?v= 绕开 ESM 缓存），用最小 fastify 替身承接路由
//      （post/get/head、addHook、server.db、server.inject、server.prefix/address、reply），
//      所有调用带超时与异常捕获，依赖 @catpaw/* 私有包的源标「不兼容」不加载；
//   3. 数据：把 /home /category /detail /play /search 的结果整理成视频条目
//      （class 分类 / vod 影片或剧集 / season 季 / ep 集），带缓存与 15 分钟取址缓存。
// server.js 负责把这些条目映射成 Emby 的 /Views /Items /PlaybackInfo /Videos/{id}/stream 响应。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

// 宿主随包提供（package.json 的 dependencies）的模块
const PROVIDED_DEPS = ['axios', 'cheerio', 'crypto-js'];
// Node 内置模块（源码里常见 `import https from "https"` 这种不带 node: 前缀的写法）
const BUILTIN_MODULES = new Set(['assert', 'buffer', 'child_process', 'crypto', 'dgram', 'dns', 'events', 'fs', 'http', 'http2', 'https', 'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'stream', 'string_decoder', 'timers', 'tls', 'tty', 'url', 'util', 'vm', 'worker_threads', 'zlib']);

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const HOME_TTL = 10 * 60 * 1000;
const LIST_TTL = 5 * 60 * 1000;
const DETAIL_TTL = 10 * 60 * 1000;
const PLAY_TTL = 15 * 60 * 1000;
const MAX_ITEMS = 20000;

class CatpawError extends Error {
  constructor(message, code = 'error') { super(message); this.name = 'CatpawError'; this.code = code; }
}

const sha24 = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 24);
const catId = s => 'cat-' + sha24(s);
const revOf = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
const cleanText = v => String(v ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
function normalizePic(v) {
  const s = String(v || '').trim();
  if (s.startsWith('//')) return 'https:' + s;
  return s;
}

function withTimeout(p, ms, label) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new CatpawError(label + ' 超时（' + ms + 'ms）', 'timeout')), ms);
    t.unref?.();
  });
  return Promise.race([Promise.resolve(p), timeout]).finally(() => clearTimeout(t));
}

// 扫源码里的 import 说明符，判断能不能在本宿主加载
function scanSpecifiers(text) {
  const set = new Set();
  const re = /(?:from\s*|import\s*\(\s*)["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(text))) set.add(m[1]);
  return [...set];
}
function depProblem(text) {
  const specs = scanSpecifiers(text);
  const priv = [...new Set(specs.filter(s => s.startsWith('@catpaw/')))];
  if (priv.length) return '不兼容：依赖私有包 ' + priv.join('、');
  const bare = [...new Set(specs.filter(s => !s.startsWith('.') && !s.startsWith('/') && !s.startsWith('node:') && !BUILTIN_MODULES.has(s) && !PROVIDED_DEPS.includes(s)))];
  if (bare.length) return '不兼容：缺少依赖 ' + bare.join('、');
  return '';
}
function metaFromText(text) {
  const mm = String(text || '').match(/meta\s*:\s*\{([\s\S]{0,600}?)\}/);
  const block = mm ? mm[1] : '';
  const km = block.match(/\bkey\s*:\s*["']([^"']+)["']/);
  const nm = block.match(/\bname\s*:\s*["']([^"']+)["']/);
  return { key: km ? km[1].trim() : '', name: nm ? nm[1].trim() : '' };
}
function safeKey(raw) {
  let k = String(raw || '').trim();
  if (!k) return '';
  if (!/^[A-Za-z0-9_-]{1,48}$/.test(k)) k = 'src-' + crypto.createHash('sha1').update(k).digest('hex').slice(0, 10);
  return k;
}
function keyFor(text, url) {
  const meta = metaFromText(text);
  let key = safeKey(meta.key);
  if (!key && url) {
    try {
      const base = decodeURIComponent(new URL(url).pathname.split('/').pop() || '').replace(/\.m?js$/i, '');
      key = safeKey(base);
    } catch { /* ignore */ }
  }
  if (!key) key = 'src-' + crypto.createHash('sha1').update(text).digest('hex').slice(0, 10);
  return { key, name: meta.name || '' };
}

// 影片列表项（vod_* 字段）→ 统一结构
function mapListVod(v) {
  if (!v || typeof v !== 'object') return null;
  const vid = String(v.vod_id ?? v.vodId ?? v.id ?? '').trim();
  const name = cleanText(v.vod_name ?? v.vodName ?? v.name ?? '');
  if (!vid || !name) return null;
  return {
    vodId: vid, name,
    pic: normalizePic(v.vod_pic ?? v.vodPic ?? v.pic ?? ''),
    remarks: String(v.vod_remarks ?? v.vodRemarks ?? v.remarks ?? '').trim(),
    year: String(v.vod_year ?? v.vodYear ?? v.year ?? '').trim(),
    typeName: String(v.type_name ?? v.typeName ?? '').trim(),
  };
}

// 详情里的 vod_play_from / vod_play_url：'$$$' 分线路，'#' 分集，'$' 分「集名$播放id」
function parsePlayLines(d) {
  const fromRaw = d.vod_play_from ?? d.playFrom ?? '';
  let urlRaw = d.vod_play_url ?? d.playUrl ?? d.play_url ?? '';
  if (Array.isArray(urlRaw)) {
    urlRaw = urlRaw.map(e => {
      const n = cleanText(e?.t ?? e?.name ?? '');
      const u = String(e?.u ?? e?.url ?? '').trim();
      return u ? (n ? n + '$' + u : u) : '';
    }).filter(Boolean).join('#');
  }
  const froms = String(fromRaw || '').split('$$$').map(s => s.trim());
  const urlGroups = String(urlRaw || '').split('$$$');
  let lineIdx = urlGroups.findIndex(g => String(g || '').trim());
  if (lineIdx < 0) lineIdx = 0;
  const group = String(urlGroups[lineIdx] || '');
  const flag = froms[lineIdx] || froms[0] || '默认线路';
  const eps = [];
  for (const seg of group.split('#')) {
    const s = seg.trim();
    if (!s) continue;
    const i = s.indexOf('$');
    const epName = (i >= 0 ? s.slice(0, i) : s).trim();
    const playId = (i >= 0 ? s.slice(i + 1) : s).trim();
    if (!playId) continue;
    eps.push({ name: epName || ('第' + (eps.length + 1) + '集'), playId });
  }
  return { eps, flag, lineIdx, lineCount: urlGroups.filter(g => String(g || '').trim()).length };
}

function containerOfVideoUrl(u) {
  const s = String(u || '');
  const m = s.match(/\.(m3u8|mp4|flv|webm|mkv|mov|ts|avi|m4v)(?:[?#]|$)/i);
  if (m) return m[1].toLowerCase();
  if (/m3u8|mpegurl/i.test(s)) return 'm3u8';
  return 'mp4';
}

function matchRouteParams(pattern, pathname) {
  const a = String(pattern).split('/').filter(Boolean);
  const b = String(pathname).split('/').filter(Boolean);
  if (a.length !== b.length) return null;
  const params = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(':')) {
      try { params[a[i].slice(1)] = decodeURIComponent(b[i]); } catch { params[a[i].slice(1)] = b[i]; }
    } else if (a[i] !== b[i]) return null;
  }
  return params;
}

function makeReply() {
  const r = {
    statusCode: 200, _headers: {}, _body: undefined, _sent: false,
    code(c) { r.statusCode = Number(c) || 200; return r; },
    status(c) { r.statusCode = Number(c) || 200; return r; },
    header(k, v) { r._headers[String(k).toLowerCase()] = v; return r; },
    headers(o) { if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) r.header(k, v); return r; },
    type(t) {
      const s = String(t || '');
      if (s === 'json' || /^application\/json/i.test(s)) r._headers['content-type'] = 'application/json; charset=utf-8';
      else if (s.includes('/')) r._headers['content-type'] = s;
      else r._headers['content-type'] = 'text/' + s + '; charset=utf-8';
      return r;
    },
    send(x) { r._body = x; r._sent = true; return r; },
    removeHeader(k) { delete r._headers[String(k).toLowerCase()]; return r; },
    getHeader(k) { return r._headers[String(k).toLowerCase()]; },
    redirect(url) { r.statusCode = 302; r.header('location', url); r._sent = true; return r; },
    get sent() { return r._sent; },
    raw: null,
  };
  return r;
}

function createCatpaw(opts = {}) {
  const dataDir = opts.dataDir;
  const rootDir = opts.rootDir || path.join(__dirname, '..');
  const getConfig = opts.getConfig || (() => ({}));
  const saveConfig = opts.saveConfig || (() => {});
  const safeFetch = opts.safeFetch || globalThis.fetch;
  // 整包订阅（CatPawOpen .md5）：由 src/catpaw-bundle.js 管理子进程；这里把整包站点当作特殊 key「catb-<siteKey>」
  // 接进同一套条目 / 分类 / 详情 / 取址逻辑，库 id 用 lib-catb-<siteKey> 与单源 lib-cat-<key> 区分。
  const bundle = opts.bundle || null;
  const BUNDLE_PREFIX = 'catb-';
  const isBundleKey = key => typeof key === 'string' && key.startsWith(BUNDLE_PREFIX);
  const libIdOf = key => isBundleKey(key) ? 'lib-catb-' + key.slice(BUNDLE_PREFIX.length) : 'lib-cat-' + key;
  const log = opts.log || ((...a) => console.log('[catpaw]', ...a));
  const timeoutMs = Math.max(3000, Number(opts.timeoutMs || process.env.CATPAW_TIMEOUT_MS || 25000) || 25000);
  const dir = path.join(dataDir, 'catpaw');
  const itemsFile = path.join(dir, 'items.json');
  fs.mkdirSync(dir, { recursive: true });
  ensureNodeModulesLink();

  const srcFile = key => path.join(dir, key + '.mjs');
  const dbFile = key => path.join(dir, key + '.db.json');

  function cfg() {
    const c = getConfig();
    if (!c.catpaw || typeof c.catpaw !== 'object') c.catpaw = {};
    if (!Array.isArray(c.catpaw.sources)) c.catpaw.sources = [];
    return c.catpaw;
  }
  const entryOf = key => cfg().sources.find(s => s.key === key) || null;

  // 猫源是 ESM，bare specifier（axios / cheerio / crypto-js）从 DATA/catpaw/ 向上找不到 app 的 node_modules，
  // 在 DATA/catpaw/node_modules 放一个指向 app node_modules 的软链接即可（Docker 里同样适用）。
  function ensureNodeModulesLink() {
    try {
      const link = path.join(dir, 'node_modules');
      const target = path.join(rootDir, 'node_modules');
      if (!fs.existsSync(target)) return false;
      try { fs.lstatSync(link); return true; } catch { /* not exist yet */ }
      fs.symlinkSync(target, link, 'dir');
      return true;
    } catch (e) { log('node_modules 软链接失败:', e.message); return false; }
  }

  // ---------- 视频条目存储（class 分类 / vod 影片或剧集 / season 季 / ep 集） ----------
  let items = {};
  try {
    const raw = JSON.parse(fs.readFileSync(itemsFile, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) items = raw;
  } catch { items = {}; }
  let itemsTimer = null, itemsWriting = false, itemsDirty = false;
  function writeItemsSoon() {
    if (itemsTimer) return;
    itemsTimer = setTimeout(() => { itemsTimer = null; writeItems(); }, 250);
  }
  async function writeItems() {
    if (itemsWriting) { itemsDirty = true; return; }
    itemsWriting = true;
    try {
      await fs.promises.writeFile(itemsFile + '.tmp', JSON.stringify(items), { mode: 0o644 });
      await fs.promises.rename(itemsFile + '.tmp', itemsFile);
    } catch (e) { log('保存条目失败:', e.message); }
    itemsWriting = false;
    if (itemsDirty) { itemsDirty = false; writeItemsSoon(); }
  }
  function pruneItems() {
    const ids = Object.keys(items);
    if (ids.length <= MAX_ITEMS) return;
    ids.sort((a, b) => (items[a].updatedAt || items[a].at || 0) - (items[b].updatedAt || items[b].at || 0));
    for (const id of ids.slice(0, ids.length - MAX_ITEMS)) delete items[id];
  }
  function upsertItem(id, patch) {
    const prev = items[id] || {};
    const next = { ...prev, ...patch, id, at: prev.at || Date.now(), updatedAt: Date.now() };
    items[id] = next;
    if (Object.keys(items).length > MAX_ITEMS) pruneItems();
    writeItemsSoon();
    return next;
  }

  // ---------- 运行时实例 ----------
  const instances = new Map(); // key -> inst
  const loading = new Map(); // key -> Promise<inst>
  const routeCache = new Map(); // key -> { at, value }
  const routeInflight = new Map();
  const playCache = new Map(); // recId -> { at, value }

  function createDb(key) {
    const file = dbFile(key);
    let data = {};
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) data = raw;
    } catch { data = {}; }
    let timer = null, writing = false, dirty = false;
    const flush = async () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (writing) { dirty = true; return; }
      writing = true;
      try {
        await fs.promises.writeFile(file + '.tmp', JSON.stringify(data), { mode: 0o600 });
        await fs.promises.rename(file + '.tmp', file);
      } catch (e) { log('保存 db 失败:', key, e.message); }
      writing = false;
      if (dirty) { dirty = false; flush(); }
    };
    const soon = () => { if (timer) return; timer = setTimeout(() => { timer = null; flush(); }, 500); timer.unref?.(); };
    return {
      getObjectDefault(k, d) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : d; },
      setObjectDefault(k, v) { data[k] = v; soon(); return Promise.resolve(); },
      get(k, d) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : d; },
      set(k, v) { data[k] = v; soon(); return Promise.resolve(); },
      remove(k) { delete data[k]; soon(); return Promise.resolve(); },
      async push(k, v) { if (!Array.isArray(data[k])) data[k] = []; data[k].push(v); soon(); return v; },
      flush,
    };
  }

  function findRoute(inst, method, pathname) {
    let paramHit = null;
    for (const r of inst.routes) {
      if (r.method !== method) continue;
      if (r.pattern === pathname) return { route: r, params: {} };
      if (!paramHit && r.pattern.includes(':')) {
        const p = matchRouteParams(r.pattern, pathname);
        if (p) paramHit = { route: r, params: p };
      }
    }
    return paramHit;
  }

  function wrapInjectResponse(reply, value) {
    let body, parsed;
    if (typeof value === 'string') { body = value; parsed = value; }
    else if (value === undefined) { body = ''; parsed = ''; }
    else { body = JSON.stringify(value); parsed = value; }
    return {
      statusCode: reply.statusCode, status: reply.statusCode, headers: { ...reply._headers }, body, payload: body,
      json() { if (parsed && typeof parsed === 'object') return parsed; return JSON.parse(body || 'null'); },
      get bodyAsBuffer() { return Buffer.from(body); },
    };
  }

  async function invokeRoute(inst, method, urlStr, payload, headers = {}) {
    const s = String(urlStr || '');
    const qi = s.indexOf('?');
    const pathname = qi >= 0 ? s.slice(0, qi) : s;
    const query = Object.fromEntries(new URLSearchParams(qi >= 0 ? s.slice(qi + 1) : ''));
    const hit = findRoute(inst, method, pathname);
    if (!hit) {
      if (pathname === '/init') return {};
      throw new CatpawError('猫源没有注册路由 ' + method + ' ' + pathname, 'error');
    }
    const body = payload === undefined ? {} : JSON.parse(JSON.stringify(payload));
    const req = {
      method, url: s, query, params: hit.params, headers: { ...(headers || {}) }, body, server: inst.server,
      raw: { socket: { remoteAddress: '127.0.0.1' } }, id: 'cat-req-' + (inst.reqSeq++),
      log: { info() {}, warn() {}, error() {}, debug() {} },
    };
    const reply = makeReply();
    const out = await hit.route.handler(req, reply);
    let value;
    if (reply._sent) value = reply._body;
    else if (out !== undefined && out !== reply) value = out;
    else value = reply._body !== undefined ? reply._body : '';
    if (typeof value === 'string') {
      const ct = String(reply._headers['content-type'] || '');
      if (/json/i.test(ct)) { try { value = JSON.parse(value); } catch { /* keep string */ } }
    }
    return value;
  }

  function makeInject(inst) {
    return function inject(first) {
      if (first && typeof first === 'object') {
        const method = String(first.method || 'GET').toUpperCase();
        const u = String(first.url || '/');
        return invokeRoute(inst, method, u, first.payload ?? first.body, first.headers || {})
          .then(value => wrapInjectResponse({ statusCode: 200, _headers: {} }, value));
      }
      const b = {
        _method: 'GET', _url: '/', _payload: undefined, _headers: {},
        post(u) { this._method = 'POST'; this._url = String(u); return this; },
        get(u) { this._method = 'GET'; this._url = String(u); return this; },
        put(u) { this._method = 'PUT'; this._url = String(u); return this; },
        delete(u) { this._method = 'DELETE'; this._url = String(u); return this; },
        head(u) { this._method = 'HEAD'; this._url = String(u); return this; },
        payload(p) { this._payload = p; return this; },
        body(p) { this._payload = p; return this; },
        headers(h) { if (h && typeof h === 'object') Object.assign(this._headers, h); return this; },
        cookies() { return this; },
        query() { return this; },
        end() { return invokeRoute(inst, this._method, this._url, this._payload, this._headers).then(value => wrapInjectResponse({ statusCode: 200, _headers: {} }, value)); },
        then(res, rej) { return this.end().then(res, rej); },
        catch(rej) { return this.end().catch(rej); },
        finally(f) { return this.end().finally(f); },
      };
      return b;
    };
  }

  function createInstance(key, def, rev) {
    const inst = {
      key, rev, def, meta: (def && def.meta) || {}, status: 'ok',
      initOk: false, initError: '', initErrorAt: 0, callError: '', callErrorAt: 0,
      routes: [], hooks: [], reqSeq: 0, loadedAt: Date.now(),
      db: createDb(key), server: null,
    };
    const server = {
      prefix: '',
      db: inst.db,
      address: () => ({ address: '127.0.0.1', family: 'IPv4', port: 0, url: '' }),
      log: { info() {}, warn() {}, error() {}, debug() {} },
      decorate() { return server; },
    };
    const addRoute = (method, pattern, a, b) => {
      const handler = typeof a === 'function' ? a : b;
      if (typeof handler === 'function') inst.routes.push({ method, pattern: String(pattern), handler });
    };
    for (const m of ['get', 'post', 'head', 'put', 'delete', 'patch', 'options']) {
      server[m] = (pattern, a, b) => { addRoute(m.toUpperCase(), pattern, a, b); return server; };
    }
    server.route = o => {
      if (!o) return server;
      const methods = Array.isArray(o.method) ? o.method : [o.method || 'GET'];
      for (const mm of methods) addRoute(String(mm).toUpperCase(), o.url, o.handler);
      return server;
    };
    server.addHook = (name, fn) => { if (typeof fn === 'function') inst.hooks.push([String(name), fn]); return server; };
    server.inject = makeInject(inst);
    inst.server = server;
    return inst;
  }

  function makeFailedInst(key, status, error) {
    return { key, rev: '', def: null, meta: {}, status, initOk: false, initError: '', initErrorAt: 0, callError: error || '', callErrorAt: Date.now(), routes: [], hooks: [], db: null, server: null };
  }

  async function unloadInstance(inst) {
    for (const [name, fn] of inst.hooks || []) {
      if (name === 'onClose') { try { await fn(); } catch { /* ignore */ } }
    }
    try { await inst.db?.flush(); } catch { /* ignore */ }
  }

  async function doLoad(key, force) {
    const entry = entryOf(key);
    if (!entry) throw new CatpawError('猫源不存在：' + key, 'not_found');
    const file = srcFile(key);
    let text = '';
    try { text = await fs.promises.readFile(file, 'utf8'); }
    catch {
      const inst = makeFailedInst(key, 'error', '源码文件不存在，点「更新」重新拉取或重新添加');
      instances.set(key, inst);
      return inst;
    }
    const rev = revOf(text);
    const old = instances.get(key);
    if (old && old.rev === rev && old.status !== 'error' && !force) return old;
    if (old) { await unloadInstance(old).catch(() => {}); instances.delete(key); }
    const depErr = depProblem(text);
    if (depErr) { const inst = makeFailedInst(key, 'incompatible', depErr); instances.set(key, inst); return inst; }
    ensureNodeModulesLink();
    let mod;
    try {
      mod = await import(pathToFileURL(file).href + '?v=' + rev + '&t=' + Date.now());
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 300);
      const missing = /ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)/.test(msg);
      const inst = makeFailedInst(key, missing ? 'incompatible' : 'error', (missing ? '不兼容：缺少依赖（' : '加载失败：') + msg + ')');
      instances.set(key, inst);
      return inst;
    }
    const def = mod && (mod.default || mod);
    if (!def || typeof def !== 'object' || typeof def.api !== 'function') {
      const inst = makeFailedInst(key, 'error', '不是 CatPawOpen 单源（缺少 export default { api }）');
      instances.set(key, inst);
      return inst;
    }
    const inst = createInstance(key, def, rev);
    instances.set(key, inst);
    try {
      await def.api(inst.server);
    } catch (e) {
      inst.status = 'error'; inst.callError = '注册路由失败：' + String((e && e.message) || e).slice(0, 200); inst.callErrorAt = Date.now();
      return inst;
    }
    try {
      if (inst.routes.some(r => r.method === 'POST' && r.pattern === '/init')) {
        await withTimeout(invokeRoute(inst, 'POST', '/init', {}), timeoutMs, '/init');
      }
      inst.initOk = true;
      inst.status = 'ok';
    } catch (e) {
      inst.initOk = false;
      inst.initError = 'init 失败：' + String((e && e.message) || e).slice(0, 200);
      inst.initErrorAt = Date.now();
      inst.status = 'degraded';
    }
    return inst;
  }

  function loadInstance(key, { force = false } = {}) {
    if (loading.has(key)) return loading.get(key);
    const p = doLoad(key, force).finally(() => loading.delete(key));
    loading.set(key, p);
    return p;
  }

  async function callSource(key, route, body, callOpts = {}) {
    if (isBundleKey(key)) {
      if (!bundle) throw new CatpawError('整包订阅未启用', 'error');
      const siteKey = key.slice(BUNDLE_PREFIX.length);
      const ms = Math.max(1000, Number(callOpts.timeoutMs || timeoutMs));
      try {
        const value = await withTimeout(bundle.callSite(siteKey, 3, String(route).replace(/^\//, ''), body, { timeoutMs: ms }), ms + 500, route);
        return value;
      } catch (e) {
        const msg = String((e && e.message) || e).slice(0, 300);
        log(key, route, '失败:', msg);
        throw e instanceof CatpawError ? e : new CatpawError(msg, 'error');
      }
    }
    const entry = entryOf(key);
    if (!entry) throw new CatpawError('猫源不存在：' + key, 'not_found');
    if (entry.enabled === false) throw new CatpawError('猫源已停用：' + (entry.name || key), 'disabled');
    let inst = instances.get(key);
    if (!inst || inst.status === 'unloaded' || (inst.status === 'error' && !inst.routes?.length)) inst = await loadInstance(key);
    if (!inst || inst.status === 'incompatible') throw new CatpawError((inst && inst.callError) || '不兼容的猫源', 'incompatible');
    if (!inst || inst.status === 'error') throw new CatpawError((inst && inst.callError) || '猫源加载失败', 'error');
    const ms = Math.max(1000, Number(callOpts.timeoutMs || timeoutMs));
    try {
      const value = await withTimeout(invokeRoute(inst, 'POST', route, body), ms, route);
      inst.callError = ''; inst.callErrorAt = 0;
      return value;
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 300);
      inst.callError = route + ' 失败：' + msg; inst.callErrorAt = Date.now();
      log(key, route, '失败:', msg);
      throw e instanceof CatpawError ? e : new CatpawError(msg, 'error');
    }
  }

  async function cachedValue(key, ttl, fn) {
    const hit = routeCache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    if (routeInflight.has(key)) return routeInflight.get(key);
    const p = (async () => {
      const value = await fn();
      routeCache.set(key, { at: Date.now(), value });
      if (routeCache.size > 600) routeCache.delete(routeCache.keys().next().value);
      return value;
    })();
    routeInflight.set(key, p);
    try { return await p; } finally { routeInflight.delete(key); }
  }

  function clearCachesForKey(key) {
    for (const k of [...routeCache.keys()]) if (k.split('|').includes(key)) routeCache.delete(k);
    for (const [id, v] of [...playCache.entries()]) if (v.value && v.value.key === key) playCache.delete(id);
  }
  // 整包更新 / 启停 / 移除后清掉 catb-* 的路由与取址缓存
  function clearBundleCaches() {
    for (const k of [...routeCache.keys()]) if (k.split('|').some(part => isBundleKey(part))) routeCache.delete(k);
    for (const [id, v] of [...playCache.entries()]) if (v.value && isBundleKey(v.value.key)) playCache.delete(id);
  }

  // ---------- 管理 ----------
  async function fetchSourceText(url) {
    let resp;
    try {
      resp = await safeFetch(url, {
        headers: { 'user-agent': 'RexEmby/1.0 (CatPawOpen source fetch)', accept: 'text/javascript,application/javascript,*/*;q=0.8' },
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) { throw new CatpawError('拉取源失败：' + String((e && e.message) || e).slice(0, 200), 'error'); }
    if (!resp.ok) throw new CatpawError('拉取源失败：HTTP ' + resp.status, 'error');
    const text = String((await resp.text()) || '').trim();
    if (Buffer.byteLength(text, 'utf8') > MAX_SOURCE_BYTES) throw new CatpawError('源码过大（>4MB）', 'bad_request');
    return text;
  }

  function instState(entry) {
    const inst = instances.get(entry.key);
    const status = entry.enabled === false ? 'disabled' : (inst ? inst.status : 'unloaded');
    const error = (inst && (inst.callError || inst.initError)) || '';
    return {
      key: entry.key,
      name: entry.name || (inst && inst.meta && inst.meta.name) || entry.key,
      url: entry.url || '',
      enabled: entry.enabled !== false,
      status,
      error: String(error).slice(0, 300),
      errorAt: (inst && (inst.callErrorAt || inst.initErrorAt)) || 0,
      initOk: inst ? !!inst.initOk : null,
      addedAt: entry.addedAt || 0,
      updatedAt: entry.updatedAt || 0,
      rev: entry.rev || '',
      routes: inst ? inst.routes.map(r => r.method + ' ' + r.pattern) : [],
    };
  }
  function panelState() { return cfg().sources.map(instState); }
  function enabledSources() {
    const local = cfg().sources
      .filter(s => s.enabled !== false)
      .filter(s => { const i = instances.get(s.key); return !i || i.status !== 'incompatible'; })
      .map(s => ({ key: s.key, name: s.name || (instances.get(s.key)?.meta?.name) || s.key, url: s.url || '' }));
    const bundled = bundle && typeof bundle.enabledSites === 'function' ? bundle.enabledSites() : [];
    const bundleSources = bundled.map(s => {
      const key = BUNDLE_PREFIX + s.key;
      return { key, name: s.name || s.key, url: '', bundle: true, libId: libIdOf(key) };
    });
    return [...local, ...bundleSources];
  }

  async function addSource({ url, source } = {}) {
    url = String(url || '').trim();
    let text = String(source || '').trim();
    if (!text) {
      if (!url) throw new CatpawError('请填写源地址或粘贴源码', 'bad_request');
      if (!/^https?:\/\//i.test(url)) throw new CatpawError('源地址需要 http(s):// 开头', 'bad_request');
      text = await fetchSourceText(url);
    }
    if (!text) throw new CatpawError('源码是空的', 'bad_request');
    if (Buffer.byteLength(text, 'utf8') > MAX_SOURCE_BYTES) throw new CatpawError('源码过大（>4MB）', 'bad_request');
    if (!/export\s+default|export\s*\{/.test(text)) throw new CatpawError('看起来不是 CatPawOpen 单源（没有 export default）', 'bad_request');
    const { key, name } = keyFor(text, url);
    const meta = metaFromText(text);
    const sources = cfg().sources;
    const i = sources.findIndex(s => s.key === key);
    const now = Date.now();
    const entry = i >= 0
      ? { ...sources[i], key, name: meta.name || sources[i].name || name || key, url: url || sources[i].url || '', enabled: sources[i].enabled !== false, updatedAt: now, rev: revOf(text) }
      : { key, name: meta.name || name || key, url, enabled: true, addedAt: now, updatedAt: now, rev: revOf(text) };
    await fs.promises.writeFile(srcFile(key) + '.tmp', text);
    await fs.promises.rename(srcFile(key) + '.tmp', srcFile(key));
    if (i >= 0) sources[i] = entry; else sources.push(entry);
    saveConfig();
    clearCachesForKey(key);
    const inst = await loadInstance(key, { force: true });
    return instState(entryOf(key) || entry);
  }

  async function removeSource(key) {
    const sources = cfg().sources;
    const i = sources.findIndex(s => s.key === key);
    if (i < 0) throw new CatpawError('猫源不存在：' + key, 'not_found');
    const inst = instances.get(key);
    if (inst) { await unloadInstance(inst).catch(() => {}); instances.delete(key); }
    sources.splice(i, 1);
    saveConfig();
    clearCachesForKey(key);
    for (const f of [srcFile(key), dbFile(key)]) { try { await fs.promises.unlink(f); } catch { /* ignore */ } }
    let removed = 0;
    for (const id of Object.keys(items)) if (items[id] && items[id].key === key) { delete items[id]; removed++; }
    if (removed) writeItemsSoon();
    return { ok: true, key };
  }

  async function setEnabled(key, enabled) {
    const entry = entryOf(key);
    if (!entry) throw new CatpawError('猫源不存在：' + key, 'not_found');
    entry.enabled = !!enabled; entry.updatedAt = Date.now();
    saveConfig();
    clearCachesForKey(key);
    if (!enabled) {
      const inst = instances.get(key);
      if (inst) { await unloadInstance(inst).catch(() => {}); instances.delete(key); }
      return instState(entry);
    }
    await loadInstance(key, { force: false });
    return instState(entryOf(key) || entry);
  }

  async function reloadSource(key, { refetch = false } = {}) {
    const entry = entryOf(key);
    if (!entry) throw new CatpawError('猫源不存在：' + key, 'not_found');
    if (refetch && entry.url) {
      const text = await fetchSourceText(entry.url);
      if (!/export\s+default|export\s*\{/.test(text)) throw new CatpawError('拉下来的内容不是 CatPawOpen 单源', 'bad_request');
      await fs.promises.writeFile(srcFile(key) + '.tmp', text);
      await fs.promises.rename(srcFile(key) + '.tmp', srcFile(key));
      const meta = metaFromText(text);
      entry.rev = revOf(text); entry.updatedAt = Date.now();
      if (meta.name) entry.name = meta.name;
      saveConfig();
    }
    clearCachesForKey(key);
    await loadInstance(key, { force: true });
    return instState(entryOf(key) || entry);
  }

  async function loadAll() {
    const list = cfg().sources.filter(s => s.enabled !== false);
    await Promise.allSettled(list.map(s => loadInstance(s.key).catch(e => log('加载失败', s.key, e.message))));
    return panelState();
  }

  // ---------- 猫源路由调用（整理成视频条目） ----------
  async function home(key) {
    const data = await cachedValue('home|' + key, HOME_TTL, async () => {
      const res = await callSource(key, '/home', {});
      const arr = Array.isArray(res?.class) ? res.class : (Array.isArray(res?.classes) ? res.classes : (Array.isArray(res?.categories) ? res.categories : []));
      return arr;
    });
    const out = [];
    for (const c of data || []) {
      if (!c) continue;
      const tid = String(c.type_id ?? c.typeId ?? c.id ?? '').trim();
      if (!tid) continue;
      const name = cleanText(c.type_name ?? c.typeName ?? c.name ?? tid) || tid;
      const id = catId('class|' + key + '|' + tid);
      out.push(upsertItem(id, { kind: 'class', key, typeId: tid, name, parentId: libIdOf(key) }));
    }
    return out;
  }

  async function category(key, typeId, page = 1) {
    const p = Math.max(1, Math.floor(Number(page) || 1));
    const tid = String(typeId);
    const res = await cachedValue('cat|' + key + '|' + tid + '|' + p, LIST_TTL, () => callSource(key, '/category', { id: tid, type_id: tid, categoryId: tid, page: p, filters: {} }));
    const list = Array.isArray(res?.list) ? res.list : [];
    const cid = catId('class|' + key + '|' + tid);
    const out = [];
    for (const v of list) {
      const m = mapListVod(v);
      if (!m) continue;
      const id = catId('vod|' + key + '|' + m.vodId);
      out.push(upsertItem(id, { kind: 'vod', key, vodId: m.vodId, name: m.name, pic: m.pic, remarks: m.remarks, year: m.year, typeName: m.typeName, parentId: cid }));
    }
    const limit = Number(res?.limit) > 0 ? Number(res.limit) : (list.length || 30);
    return { list: out, limit, page: p, pagecount: Number(res?.pagecount) || p, total: Number(res?.total) || 0 };
  }

  async function search(key, wd, page = 1) {
    const kw = String(wd || '').trim();
    if (!kw) return { list: [], total: 0, limit: 0 };
    const p = Math.max(1, Math.floor(Number(page) || 1));
    const res = await cachedValue('search|' + key + '|' + kw + '|' + p, LIST_TTL, () => callSource(key, '/search', { wd: kw, keyword: kw, page: p }, isBundleKey(key) ? { timeoutMs: 8000 } : {}));
    const list = Array.isArray(res?.list) ? res.list : [];
    const parentId = libIdOf(key);
    const out = [];
    for (const v of list) {
      const m = mapListVod(v);
      if (!m) continue;
      const id = catId('vod|' + key + '|' + m.vodId);
      out.push(upsertItem(id, { kind: 'vod', key, vodId: m.vodId, name: m.name, pic: m.pic, remarks: m.remarks, year: m.year, typeName: m.typeName, parentId }));
    }
    return { list: out, total: Number(res?.total) || out.length, limit: Number(res?.limit) || list.length };
  }

  function applyDetail(key, vodIdStr, d) {
    const id = catId('vod|' + key + '|' + vodIdStr);
    const prev = items[id] || {};
    const { eps, flag, lineIdx, lineCount } = parsePlayLines(d);
    let year = String(d.vod_year ?? d.vodYear ?? '').trim();
    if (!year && d.vod_pubdate) year = String(d.vod_pubdate).slice(0, 4);
    if (!year) year = prev.year || '';
    const pic = normalizePic(d.vod_pic ?? d.vodPic ?? d.pic ?? prev.pic ?? '');
    const base = {
      kind: 'vod', key, vodId: vodIdStr,
      name: cleanText(d.vod_name ?? d.vodName ?? d.name ?? '') || prev.name || vodIdStr,
      pic,
      remarks: String(d.vod_remarks ?? d.vodRemarks ?? '').trim() || prev.remarks || '',
      year,
      area: String(d.vod_area ?? d.vodArea ?? '').trim(),
      lang: String(d.vod_lang ?? d.vodLang ?? '').trim(),
      director: String(d.vod_director ?? d.vodDirector ?? '').trim(),
      actor: String(d.vod_actor ?? d.vodActor ?? '').trim(),
      typeName: String(d.type_name ?? d.typeName ?? '').trim() || prev.typeName || '',
      overview: cleanText(d.vod_content ?? d.vodContent ?? d.overview ?? d.content ?? '').slice(0, 2000),
      lineName: flag, lineIdx, lineCount,
      detailAt: Date.now(),
      episodeCount: eps.length,
      isSeries: eps.length > 1,
    };
    if (eps.length > 1) {
      const sid = catId('season|' + key + '|' + vodIdStr + '|' + lineIdx);
      const eids = [];
      for (let i = 0; i < eps.length; i++) {
        const e = eps[i];
        const eid = catId('ep|' + key + '|' + vodIdStr + '|' + lineIdx + '|' + i + '|' + e.playId);
        upsertItem(eid, {
          kind: 'ep', key, vodId: vodIdStr, seriesId: id, seasonId: sid, lineIdx, index: i + 1,
          name: cleanText(e.name) || ('第' + (i + 1) + '集'), playId: e.playId, flag, parentId: sid, pic,
        });
        eids.push(eid);
      }
      upsertItem(sid, { kind: 'season', key, vodId: vodIdStr, seriesId: id, lineIdx, index: 1, name: '第 1 季', parentId: id, episodeIds: eids, pic });
      Object.assign(base, { seasonId: sid, episodeIds: eids, playId: '', flag, episodeName: '' });
    } else if (eps.length === 1) {
      Object.assign(base, { seasonId: '', episodeIds: [], playId: eps[0].playId, flag, episodeName: eps[0].name });
    } else {
      Object.assign(base, { seasonId: '', episodeIds: [], playId: '', flag, episodeName: '' });
    }
    return upsertItem(id, base);
  }

  async function ensureDetail(key, vodIdRaw, opts = {}) {
    const vodIdStr = String(vodIdRaw);
    const id = catId('vod|' + key + '|' + vodIdStr);
    const prev = items[id];
    if (prev && prev.detailAt && Date.now() - prev.detailAt < DETAIL_TTL && !opts.force) return prev;
    const res = await callSource(key, '/detail', { id: [vodIdStr] });
    const list = Array.isArray(res?.list) ? res.list : [];
    const d = list.find(x => String(x?.vod_id ?? x?.vodId ?? x?.id ?? '') === vodIdStr) || list[0];
    if (!d || typeof d !== 'object') throw new CatpawError('详情为空（猫源没有返回这部影片）', 'error');
    return applyDetail(key, vodIdStr, d);
  }

  async function resolvePlay(recOrId) {
    let rec = typeof recOrId === 'string' ? items[recOrId] : recOrId;
    if (!rec) throw new CatpawError('条目不存在', 'not_found');
    if (rec.kind === 'vod') {
      if (!rec.detailAt || (!rec.isSeries && !rec.playId)) rec = await ensureDetail(rec.key, rec.vodId);
      if (rec.isSeries) throw new CatpawError('剧集请选择具体集数播放', 'unsupported');
      if (!rec.playId) throw new CatpawError('这部影片没有可播放的集', 'unsupported');
    } else if (rec.kind !== 'ep') {
      throw new CatpawError('该条目不能播放', 'unsupported');
    }
    const hit = playCache.get(rec.id);
    if (hit && Date.now() - hit.at < PLAY_TTL) return hit.value;
    const res = await callSource(rec.key, '/play', { id: rec.playId, flag: rec.flag || '', flags: rec.flag || '' });
    const r = res && typeof res === 'object' ? res : {};
    const urls = Array.isArray(r.urls) ? r.urls.filter(u => u && (u.url || u.playUrl || u.m3u8)) : [];
    let upstreamUrl = String(r.url || r.data || urls[0]?.url || urls[0]?.playUrl || urls[0]?.m3u8 || '').trim();
    if (upstreamUrl.startsWith('//')) upstreamUrl = 'https:' + upstreamUrl;
    if (!upstreamUrl) throw new CatpawError('猫源没有返回播放地址', 'error');
    const headers = {};
    for (const src of [urls[0]?.headers, urls[0]?.header, r.headers, r.header]) {
      if (src && typeof src === 'object') {
        for (const [k, v] of Object.entries(src)) if (v != null && v !== '') headers[k] = String(v);
      }
    }
    const parse = Number(r.parse || 0);
    const direct = /\.(m3u8|mp4|flv|webm|mkv|mov|ts)(?:[?#]|$)/i.test(upstreamUrl) || /m3u8/i.test(upstreamUrl);
    if (parse === 1 && !direct) throw new CatpawError('这条线路需要网页解析（parse=1），暂不支持播放', 'unsupported');
    const value = {
      key: rec.key, recId: rec.id, url: upstreamUrl, headers, parse,
      container: containerOfVideoUrl(upstreamUrl), name: String(urls[0]?.name || r.name || '').trim(),
      lineName: rec.flag || '', at: Date.now(),
    };
    playCache.set(rec.id, { at: Date.now(), value });
    if (playCache.size > 500) playCache.delete(playCache.keys().next().value);
    return value;
  }

  function playHeaders(recId) {
    const hit = playCache.get(recId);
    if (hit && Date.now() - hit.at < PLAY_TTL) return hit.value.headers || {};
    return null;
  }

  function seasonsOf(rec) {
    if (!rec) return [];
    if (rec.kind === 'season') return [rec];
    if (rec.kind !== 'vod' || !rec.seasonId) return [];
    const s = items[rec.seasonId];
    return s ? [s] : [];
  }
  function episodesOf(rec) {
    if (!rec) return [];
    if (rec.kind === 'ep') return [rec];
    if (rec.kind === 'season') return (rec.episodeIds || []).map(id => items[id]).filter(Boolean);
    if (rec.kind === 'vod') {
      if (rec.seasonId && items[rec.seasonId]) return (items[rec.seasonId].episodeIds || []).map(id => items[id]).filter(Boolean);
      if (rec.isSeries) return (rec.episodeIds || []).map(id => items[id]).filter(Boolean);
      return [];
    }
    return [];
  }

  async function flush() {
    if (itemsTimer) { clearTimeout(itemsTimer); itemsTimer = null; }
    await writeItems();
    for (const inst of instances.values()) { try { await inst.db?.flush(); } catch { /* ignore */ } }
  }

  return {
    dir,
    panelState, enabledSources, addSource, removeSource, setEnabled, reloadSource, loadAll,
    home, category, search, ensureDetail, resolvePlay, playHeaders,
    getItem: id => items[id] || null,
    getItems: ids => (ids || []).map(id => items[id]).filter(Boolean),
    seasonsOf, episodesOf,
    clearCachesForKey, clearBundleCaches, clearPlayCache: () => playCache.clear(), flush,
    _items: () => items,
  };
}

module.exports = { createCatpaw, CatpawError, depProblem, metaFromText, parsePlayLines, keyFor };
