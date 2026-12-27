'use strict';
// Rex 模块沙箱运行时：node:vm 隔离执行模块代码，宿主提供 Widget API。
// 注意：node:vm 不是强安全边界（原型阶段），不要把不可信模块与敏感数据放在同一进程长期运行；
// 后续可改为子进程/worker 隔离。沙箱内不暴露 require/process/fs。
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const interactionStore = new AsyncLocalStorage();

const MAX_BODY = 32 * 1024 * 1024;

function jsonStore(file) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = {}; }
  let timer = null, writing = false, dirty = false;
  const save = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (writing) { dirty = true; return; }
      writing = true;
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file + '.tmp', JSON.stringify(data));
        await fs.promises.rename(file + '.tmp', file);
      } catch (e) { console.error('[store] save failed', file, e.message); }
      writing = false;
      if (dirty) { dirty = false; save(); }
    }, 1000);
    timer.unref?.();
  };
  return {
    get: k => (Object.hasOwn(data, k) ? data[k] : null),
    set: (k, v) => { if (v !== undefined) { data[k] = JSON.parse(JSON.stringify(v)); save(); } },
    remove: k => { delete data[k]; save(); },
    clear: () => { data = {}; save(); },
    keys: () => Object.keys(data),
  };
}

// Spotify 嵌入页：open.spotify.com 在部分家庭网络被拦（DNS 污染/SNI 重置，
// 单次连接约 10 秒才失败，模块重试 3 次一行要等 30 秒+，客户端一直转圈）。
// 运行时改走 embed.spotify.com 同路径（内容一致），单次 6 秒封顶，
// 失败主机 5 分钟熔断快速失败，模块的重试不再反复等死连接。
const hostFailUntil = new Map();
function spotifyEmbedCandidates(url) {
  if (!/(^|\.)spotify\.com$/.test(url.hostname) || !url.pathname.startsWith('/embed/')) return null;
  const embed = new URL(url); embed.hostname = 'embed.spotify.com';
  const open = new URL(url); open.hostname = 'open.spotify.com';
  return [embed, open];
}

async function httpRequest(opts) {
  const method = String(opts.method || 'GET').toUpperCase();
  const url = new URL(opts.url);
  if (!/^https?:$/.test(url.protocol)) throw new Error('only http(s)');
  const headers = { ...(opts.headers || {}) };
  let body;
  const pairs = new URLSearchParams();
  if (opts.params && typeof opts.params === 'object') {
    for (const [k, v] of Object.entries(opts.params)) if (v != null) pairs.append(k, String(v));
  }
  const bodyMethod = ['POST', 'PUT', 'PATCH'].includes(method);
  if (bodyMethod && opts.data == null && [...pairs].length) {
    body = pairs.toString();
    headers['content-type'] ||= 'application/x-www-form-urlencoded; charset=utf-8';
  } else {
    for (const [k, v] of pairs) url.searchParams.append(k, v);
    if (bodyMethod && opts.data != null) {
      body = typeof opts.data === 'string' ? opts.data : JSON.stringify(opts.data);
      headers['content-type'] ||= 'application/json';
    }
  }
  let timeoutMs = Math.min(Number(opts.timeout) > 0 ? Number(opts.timeout) * (Number(opts.timeout) < 1000 ? 1000 : 1) : 30000, 120000);
  const spCandidates = spotifyEmbedCandidates(url);
  if (spCandidates) {
    timeoutMs = Math.min(timeoutMs, 6000);
    // 面板粘贴的 Spotify Cookie（sp_dc）：拉嵌入页时带上
    const ck = String(opts._spCookie || '').trim();
    if (ck && !headers.cookie && !headers.Cookie) {
      headers.cookie = /(^|;\s*)sp_dc=/.test(ck) ? ck : 'sp_dc=' + ck.replace(/^sp_dc=/, '');
    }
  }
  const candidates = spCandidates || [url];
  let res = null, lastErr = null;
  // 带 sp_dc 拉失败时再无 Cookie 试一遍（Cookie 失效不该拖垮公开分区）
  const headerSets = (spCandidates && headers.cookie)
    ? [headers, Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'cookie'))]
    : [headers];
  outer: for (let hi = 0; hi < headerSets.length; hi++) { const hdrs = headerSets[hi];
   for (const cand of candidates) {
    if (spCandidates && (hostFailUntil.get(cand.hostname) || 0) > Date.now()) continue;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      res = await fetch(cand, {
        method, headers: hdrs, body,
        redirect: opts.allow_redirects === false ? 'manual' : 'follow',
        signal: ctrl.signal,
      });
      break outer;
    } catch (e) {
      lastErr = e;
      if (spCandidates) {
        if (hi === headerSets.length - 1) hostFailUntil.set(cand.hostname, Date.now() + 5 * 60 * 1000);
        console.error('[spotify-embed]', cand.hostname, 'fetch failed:', e.cause?.code || e.name || e.message);
      }
    } finally { clearTimeout(timer); }
   }
  }
  if (!res) throw lastErr || new Error('spotify embed: all hosts in cooldown');
  let buf = Buffer.from(await res.arrayBuffer());
  if (url.hostname === 'music.163.com' && url.pathname.includes('/discovery/recommend/songs')) {
    let code = null, count = 0;
    try { const j = JSON.parse(buf.toString('utf8')); code = j.code; count = Array.isArray(j.recommend) ? j.recommend.length : 0; } catch { /* 非 JSON */ }
    console.log('[wy-recommend]', res.status, 'code=' + code, 'count=' + count);
    if (code !== 200 || !count) {
      try {
        const alt = new URL(url); alt.hostname = 'interface.music.163.com';
        const r2 = await fetch(alt, { method, headers: { ...headers, 'User-Agent': headers['User-Agent'] || headers['user-agent'] || 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15' }, body, signal: AbortSignal.timeout(8000) });
        const buf2 = Buffer.from(await r2.arrayBuffer());
        let code2 = null, count2 = 0;
        try { const j2 = JSON.parse(buf2.toString('utf8')); code2 = j2.code; count2 = Array.isArray(j2.recommend) ? j2.recommend.length : 0; } catch { /* 非 JSON */ }
        console.log('[wy-recommend] interface retry', r2.status, 'code=' + code2, 'count=' + count2);
        if (count2) { res = r2; buf = buf2; }
      } catch (e) { console.error('[wy-recommend] interface retry failed:', e.cause?.code || e.name || e.message); }
    }
  }
  if (buf.length > MAX_BODY) throw new Error('response too large');
  let data;
  if (opts.base64Data) data = buf.toString('base64');
  else {
    const text = buf.toString('utf8');
    data = text;
    if (opts.decodable !== false) {
      try { const p = JSON.parse(text); if (p !== null && typeof p === 'object') data = p; } catch { /* keep text */ }
    }
  }
  const respHeaders = {};
  res.headers.forEach((v, k) => { respHeaders[k.toLowerCase()] = v; });
  // Rex 语义：非 2xx 抛错
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`HTTP ${res.status}: ${res.statusText || ''}`.trim());
    err.statusCode = res.status; err.data = data; err.headers = respHeaders;
    throw err;
  }
  return { data, statusCode: res.status, headers: respHeaders };
}

class RexModule {
  constructor(file, { dataDir, globalParams = {}, source = null, storageKey = null } = {}) {
    this.file = file;
    // 授权加密包模式：解密服务下发的源码只进内存沙箱，不落盘、不回显、不打日志。
    // REXENC 是 Rex 官方源码保护格式（加密模块只能在 Rex 内使用），这里明确拒绝，
    // 不做破解式解密；作者授权的包走其解密服务下发（同短剧 FAKEMBY 模式）。
    const src = source != null ? String(source) : fs.readFileSync(file, 'utf8');
    if (/^\s*(?:\/\/\s*)?REXENC\b/i.test(src)) throw new Error('REXENC 加密模块只能在 Rex 内使用，RexEmby 不解密；请用作者授权的解密服务包或明文版');
    this.source = src;
    this._storageKey = storageKey;
    this.globalParams = globalParams;
    this.logs = [];
    this.lastInteractions = [];
    this._dataDir = dataDir;
    this._load();
  }

  _load() {
    const moduleKey = String(this._storageKey || path.basename(this.file).replace(/\.js$/, '')).replace(/[^A-Za-z0-9._-]/g, '_');
    const storage = jsonStore(path.join(this._dataDir, 'storage', moduleKey + '.json'));
    this.storage = storage;
    const shared = jsonStore(path.join(this._dataDir, 'shared-cache.json'));
    const logs = this.logs;
    const log = level => (...args) => {
      if (logs.length < 200) logs.push({ level, msg: args.map(a => { try { return typeof a === 'string' ? a : JSON.stringify(a); } catch { return '[obj]'; } }).join(' ').slice(0, 500) });
    };
    const self = this;
    const withSpCookie = options => ({ ...(options || {}), _spCookie: self.globalParams?.sp_cookie || '' });
    const Widget = {
      http: {
        get: (url, options = {}) => httpRequest({ ...withSpCookie(options), url, method: 'GET' }),
        post: (url, data, options = {}) => httpRequest({ ...withSpCookie(options), url, data, method: 'POST' }),
        put: (url, data, options = {}) => httpRequest({ ...withSpCookie(options), url, data, method: 'PUT' }),
        delete: (url, options = {}) => httpRequest({ ...withSpCookie(options), url, method: 'DELETE' }),
        request: options => httpRequest(withSpCookie(options)),
      },
      storage: {
        get: k => storage.get(String(k)),
        set: (k, v) => storage.set(String(k), v),
        remove: k => storage.remove(String(k)),
        clear: () => storage.clear(),
        keys: () => storage.keys(),
      },
      sharedCache: {
        get: (ns, k) => shared.get(JSON.stringify(String(ns)) + ':' + String(k)),
        set: (ns, k, v) => shared.set(JSON.stringify(String(ns)) + ':' + String(k), v),
        remove: (ns, k) => shared.remove(JSON.stringify(String(ns)) + ':' + String(k)),
        keys: ns => shared.keys().filter(x => x.startsWith(JSON.stringify(String(ns)) + ':')).map(x => x.slice(JSON.stringify(String(ns)).length + 1)),
      },
      tmdb: { get: async () => { throw new Error('tmdb not supported in RexEmby'); } },
      html: { load: () => { throw new Error('Widget.html (cheerio) not supported in RexEmby prototype'); } },
      i18n: v => v,
      alert: async (opts) => { const a = interactionStore.getStore(); if (a) a.push({ type: 'alert', ...(typeof opts === 'object' ? opts : { message: String(opts ?? '') }) }); return null; },
      openWebView: async (opts) => { const a = interactionStore.getStore(); if (a) a.push({ type: 'openWebView', ...(typeof opts === 'object' ? opts : { url: String(opts ?? '') }) }); return null; },
      input: async (opts) => { const a = interactionStore.getStore(); if (a) a.push({ type: 'input', ...(typeof opts === 'object' ? opts : { title: String(opts ?? '') }) }); return null; },
      callSync: () => null,
      callAsync: async () => { throw new Error('unsupported host method'); },
    };
    const sandbox = {
      Widget,
      console: { log: log('info'), info: log('info'), debug: log('debug'), warn: log('warn'), error: log('error') },
      setTimeout, clearTimeout, setInterval, clearInterval,
      URL, URLSearchParams, TextEncoder, TextDecoder,
      atob: s => Buffer.from(s, 'base64').toString('binary'),
      btoa: s => Buffer.from(s, 'binary').toString('base64'),
      crypto: crypto.webcrypto,
      fetch: undefined,
    };
    sandbox.globalThis = sandbox;
    this.ctx = vm.createContext(sandbox, { name: moduleKey });
    new vm.Script(this.source, { filename: this.file }).runInContext(this.ctx, { timeout: 10000 });
    this.source = null; // 加载完即释放源码引用，内存里不留明文副本
    this.metadata = this.ctx.WidgetMetadata;
    if (!this.metadata || !this.metadata.id) throw new Error('module missing WidgetMetadata.id: ' + this.file);
    this.id = this.metadata.id;
  }

  setGlobalParams(p) { this.globalParams = p || {}; }

  // 组装参数：globalParams（面板配置覆盖默认值）+ 入口 params 默认值 + 调用方参数
  assembleParams(declaration, caller = {}) {
    const values = { ...caller };
    for (const p of this.metadata.globalParams || []) {
      if (Object.hasOwn(this.globalParams, p.name) && this.globalParams[p.name] !== '') values[p.name] = this.globalParams[p.name];
      else if (!Object.hasOwn(values, p.name) && p.value !== undefined) values[p.name] = p.value;
    }
    for (const p of declaration?.params || []) {
      if (!Object.hasOwn(values, p.name)) {
        if (p.type === 'page') values[p.name] = 1;
        else if (p.type === 'offset') values[p.name] = 0;
        else if (p.value !== undefined) values[p.name] = p.value;
      }
    }
    return values;
  }

  async call(functionName, argument, timeoutMs = 60000) {
    const fn = this.ctx[functionName];
    if (typeof fn !== 'function') throw new Error(`module ${this.id} has no function ${functionName}`);
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`call ${functionName} timeout ${timeoutMs}ms`)), timeoutMs); });
    const interactions = [];
    try { return await interactionStore.run(interactions, () => Promise.race([Promise.resolve().then(() => fn(argument)), timeout])); }
    finally { clearTimeout(timer); this.lastInteractions = interactions; }
  }

  async callEntry(entryId, caller = {}) {
    const decl = (this.metadata.modules || []).find(m => m.id === entryId);
    if (!decl) throw new Error(`entry ${entryId} not found in ${this.id}`);
    return this.call(decl.functionName, this.assembleParams(decl, caller));
  }

  async callAction(functionName, caller = {}) {
    return this.call(functionName, this.assembleParams(null, caller), 60000);
  }

  async search(keyword, caller = {}) {
    const decl = this.metadata.search;
    if (!decl) return [];
    return this.call(decl.functionName, this.assembleParams(decl, { keyword, ...caller }));
  }

  async loadDetail(link) { return this.call('loadDetail', link); }

  async loadSubtitle(params) {
    // 歌词入口（type:subtitle）：模块没实现就返回空，不报错
    if (typeof this.ctx.loadSubtitle !== 'function') return [];
    return this.call('loadSubtitle', this.assembleParams(null, params || {}), 30000);
  }

  async loadResource(params) {
    // Rex 宿主按 type:stream 入口调用 loadResource，参数为条目上下文（字符串字段）
    return this.call('loadResource', params);
  }
}

module.exports = { RexModule, httpRequest };
