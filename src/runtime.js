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
  const timeoutMs = Math.min(Number(opts.timeout) > 0 ? Number(opts.timeout) * (Number(opts.timeout) < 1000 ? 1000 : 1) : 30000, 120000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, {
      method, headers, body,
      redirect: opts.allow_redirects === false ? 'manual' : 'follow',
      signal: ctrl.signal,
    });
  } finally { clearTimeout(timer); }
  const buf = Buffer.from(await res.arrayBuffer());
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
  constructor(file, { dataDir, globalParams = {} } = {}) {
    this.file = file;
    this.source = fs.readFileSync(file, 'utf8');
    this.globalParams = globalParams;
    this.logs = [];
    this.lastInteractions = [];
    this._dataDir = dataDir;
    this._load();
  }

  _load() {
    const moduleKey = path.basename(this.file).replace(/\.js$/, '');
    const storage = jsonStore(path.join(this._dataDir, 'storage', moduleKey + '.json'));
    this.storage = storage;
    const shared = jsonStore(path.join(this._dataDir, 'shared-cache.json'));
    const logs = this.logs;
    const log = level => (...args) => {
      if (logs.length < 200) logs.push({ level, msg: args.map(a => { try { return typeof a === 'string' ? a : JSON.stringify(a); } catch { return '[obj]'; } }).join(' ').slice(0, 500) });
    };
    const Widget = {
      http: {
        get: (url, options = {}) => httpRequest({ ...options, url, method: 'GET' }),
        post: (url, data, options = {}) => httpRequest({ ...options, url, data, method: 'POST' }),
        put: (url, data, options = {}) => httpRequest({ ...options, url, data, method: 'PUT' }),
        delete: (url, options = {}) => httpRequest({ ...options, url, method: 'DELETE' }),
        request: options => httpRequest(options),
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

  async loadResource(params) {
    // Rex 宿主按 type:stream 入口调用 loadResource，参数为条目上下文（字符串字段）
    return this.call('loadResource', params);
  }
}

module.exports = { RexModule, httpRequest };
