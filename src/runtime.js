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

// ---------- TVBox Python 爬虫源兼容 ----------
// py 源在子进程里跑（python3 + 内置 shim 提供 base.spider / requests 兜底），
// 映射成 Rex audiobook 模块：分类->入口、vod->书、vod_play_url->章节、
// playerContent->loadResource。子进程隔离：py 崩了/卡住只杀子进程，不拖垮服务。
// 注意：这是运行用户自己导入的 py 源（等同 TVBox 里装源），不是沙箱；
// 只导入自己信任的源。Docker 镜像已带 python3+requests+bs4，老部署需重建镜像。
const { spawn } = require('node:child_process');
const PY_BIN = process.env.PYTHON_BIN || 'python3';
const PY_SHIM = `
import sys, os, json, types, traceback, urllib.request, urllib.parse, urllib.error, http.cookiejar
def _resp(url, status, headers, body):
    class R:
        pass
    r = R(); r.url = url; r.status_code = status; r.headers = headers or {}
    r.content = body if isinstance(body, bytes) else str(body or '').encode()
    r.encoding = 'utf-8'
    try: r.text = r.content.decode('utf-8', 'replace')
    except Exception: r.text = ''
    r.json = lambda: json.loads(r.text)
    r.raise_for_status = lambda: (_ for _ in ()).throw(Exception('HTTP ' + str(status))) if status >= 400 else None
    r.close = lambda: None
    return r
def _fetch(url, method='GET', headers=None, data=None, params=None, json_data=None, cookies=None, timeout=20, **kw):
    if params: url = url + ('&' if '?' in url else '?') + urllib.parse.urlencode(params)
    body = None; hdrs = dict(headers or {})
    if json_data is not None:
        body = json.dumps(json_data).encode(); hdrs.setdefault('Content-Type', 'application/json')
    elif data is not None:
        body = urllib.parse.urlencode(data).encode() if isinstance(data, dict) else (data.encode() if isinstance(data, str) else data)
        if isinstance(data, dict): hdrs.setdefault('Content-Type', 'application/x-www-form-urlencoded')
    if cookies:
        hdrs.setdefault('Cookie', '; '.join(str(k) + '=' + str(v) for k, v in cookies.items()) if isinstance(cookies, dict) else str(cookies))
    hdrs.setdefault('User-Agent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15')
    req = urllib.request.Request(url, data=body, headers=hdrs, method=str(method).upper())
    try:
        with urllib.request.urlopen(req, timeout=timeout or 20) as resp:
            return _resp(resp.geturl(), resp.status, dict(resp.headers), resp.read())
    except urllib.error.HTTPError as e:
        return _resp(url, e.code, dict(e.headers or {}), e.read())
class _Session:
    def __init__(self): self.headers = {}; self.cookies = {}
    def request(self, method, url, **kw):
        h = dict(self.headers); h.update(kw.pop('headers', None) or {})
        return _fetch(url, method=method, headers=h, **kw)
    def get(self, url, **kw): return self.request('GET', url, **kw)
    def post(self, url, **kw): return self.request('POST', url, **kw)
    def head(self, url, **kw): return self.request('HEAD', url, **kw)
    def close(self): pass
try:
    import requests  # noqa
except Exception:
    requests = types.ModuleType('requests')
    requests.get = lambda url, **kw: _fetch(url, 'GET', **kw)
    requests.post = lambda url, **kw: _fetch(url, 'POST', **kw)
    requests.head = lambda url, **kw: _fetch(url, 'HEAD', **kw)
    requests.request = lambda method, url, **kw: _fetch(url, method, **kw)
    requests.Session = _Session
    exc = types.ModuleType('requests.exceptions')
    class RequestException(Exception): pass
    exc.RequestException = RequestException
    requests.exceptions = exc
    sys.modules['requests'] = requests
    sys.modules['requests.exceptions'] = exc
class _BaseSpider:
    def __init__(self): self.extend = ''
    def getName(self): return ''
    def init(self, extend=''): self.extend = extend
    def fetch(self, url, headers=None, cookies=None, timeout=20, **kw):
        return _fetch(url, headers=headers, cookies=cookies, timeout=timeout, **kw)
    def getProxyUrl(self): return ''
    def log(self, *a): pass
    def destroy(self): pass
_base = types.ModuleType('base'); _spider_mod = types.ModuleType('base.spider')
_spider_mod.Spider = _BaseSpider; _base.spider = _spider_mod
sys.modules.setdefault('base', _base); sys.modules['base.spider'] = _spider_mod
def main():
    req = json.loads(sys.stdin.read() or '{}')
    out = {'ok': False}
    try:
        path = req['file']
        src = open(path, encoding='utf-8', errors='replace').read()
        compile(src, path, 'exec')  # 语法检查，坏源在这里就报
        if req.get('method') == 'syntax':
            out = {'ok': True, 'result': {'python': sys.version.split()[0]}}
            print(json.dumps(out, ensure_ascii=False)); return
        mod = types.ModuleType('rexemby_py_spider')
        mod.__file__ = path
        exec(compile(src, path, 'exec'), mod.__dict__)
        cls = getattr(mod, 'Spider', None)
        if cls is None: raise Exception('py 源里没有 Spider 类，不是 TVBox 爬虫源')
        sp = cls()
        if callable(getattr(sp, 'init', None)):
            try: sp.init(req.get('extend') or '')
            except TypeError: sp.init()
        method = req.get('method'); args = req.get('args') or []
        if method == 'probe':
            name = ''
            try: name = str(sp.getName() or '')
            except Exception: pass
            result = {'name': name, 'python': sys.version.split()[0],
                      'methods': [m for m in ('homeContent','categoryContent','detailContent','playerContent','searchContent') if callable(getattr(sp, m, None))]}
        else:
            fn = getattr(sp, method, None)
            if not callable(fn): raise Exception('py 源没有 ' + str(method) + ' 方法')
            result = fn(*args)
        out = {'ok': True, 'result': result}
    except BaseException as e:
        out = {'ok': False, 'error': type(e).__name__ + ': ' + str(e)[:500]}
    sys.stdout.write(json.dumps(out, ensure_ascii=False, default=str))
main()
`;
function pyCall(file, method, args = [], extend = '', timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(PY_BIN, ['-c', PY_SHIM], { stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { return reject(new Error('启动 python3 失败: ' + e.message)); }
    let out = '', err = '', done = false;
    const timer = setTimeout(() => { if (!done) { done = true; try { child.kill('SIGKILL'); } catch {} reject(new Error('py 源超时 ' + Math.round(timeoutMs / 1000) + ' 秒（' + method + '）')); } }, timeoutMs);
    child.stdout.on('data', d => { out += d; if (out.length > 32 * 1024 * 1024) { try { child.kill('SIGKILL'); } catch {} } });
    child.stderr.on('data', d => { err = (err + d).slice(-2000); });
    child.on('error', e => { if (!done) { done = true; clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? '服务器没装 python3（老部署需用新 Dockerfile 重建镜像）' : 'python3 启动失败: ' + e.message)); } });
    child.on('close', code => {
      if (done) return; done = true; clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(out.trim().split('\n').pop()); } catch { /* below */ }
      if (!parsed) return reject(new Error('py 源无有效返回' + (err ? '：' + err.trim().split('\n').pop().slice(0, 300) : '（退出码 ' + code + '）')));
      if (!parsed.ok) return reject(new Error(parsed.error || 'py 源执行失败'));
      resolve(parsed.result);
    });
    child.stdin.end(JSON.stringify({ file, method, args, extend }));
  });
}
const pyLink = obj => 'py:' + Buffer.from(JSON.stringify(obj)).toString('base64url');
function pyUnlink(link) {
  const s = String(link || '');
  if (!s.startsWith('py:')) return null;
  try { return JSON.parse(Buffer.from(s.slice(3), 'base64url').toString('utf8')); } catch { return null; }
}
function pyVodToItem(v) {
  if (!v || v.vod_id == null) return null;
  return {
    id: String(v.vod_id), title: String(v.vod_name || '未命名'),
    link: pyLink({ t: 'vod', id: String(v.vod_id) }),
    coverUrl: String(v.vod_pic || ''), description: String(v.vod_remarks || v.vod_content || ''),
    author: String(v.vod_actor || v.vod_director || ''), year: String(v.vod_year || ''),
    mediaType: 'audiobook',
  };
}
class PyModule {
  constructor(file, { dataDir, globalParams = {}, title = '' } = {}) {
    this.file = file; this.isPy = true;
    this.globalParams = globalParams;
    const stem = path.basename(file).replace(/\.py$/i, '');
    this.id = 'py.' + (stem.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || crypto.createHash('sha1').update(file).digest('hex').slice(0, 8));
    this.metadata = {
      id: this.id, title: title || stem, version: '1.0.0', contentType: 'audiobook',
      description: 'TVBox Python 爬虫源（RexEmby py 兼容层）',
      modules: [{ id: 'py-home', title: '推荐', functionName: 'pyEntry', type: 'audiobook' }],
      search: { title: '搜索', functionName: 'pySearch' },
      globalParams: [{ name: 'extend', title: '源参数 extend（可选）', type: 'input', value: '', description: 'TVBox 源的 ext 参数，JSON 或字符串；不需要就留空。' }],
    };
    const moduleKey = this.id.replace(/[^A-Za-z0-9._-]/g, '_');
    this.storage = jsonStore(path.join(dataDir, 'storage', moduleKey + '.json'));
    this.logs = []; this.lastInteractions = [];
  }
  setGlobalParams(p) { this.globalParams = p || {}; }
  extend() { return String(this.globalParams?.extend || ''); }
  async _call(method, args, timeoutMs) { return pyCall(this.file, method, args, this.extend(), timeoutMs); }
  // 拉分类并生成入口（homeContent 的 class）；失败保留「推荐」入口
  async refreshEntries() {
    const home = await this._call('homeContent', [false], 45000);
    const classes = (home && Array.isArray(home.class) ? home.class : [])
      .filter(c => c && c.type_id != null && String(c.type_id) !== '');
    if (classes.length) {
      this.metadata.modules = classes.slice(0, 60).map(c => ({
        id: 'py-cat-' + Buffer.from(String(c.type_id)).toString('base64url'),
        title: String(c.type_name || c.type_id), functionName: 'pyEntry', type: 'audiobook',
        pyTid: String(c.type_id),
      }));
    }
    if (home && Array.isArray(home.list) && home.list.length)
      this.metadata.modules = [{ id: 'py-home', title: '推荐', functionName: 'pyEntry', type: 'audiobook' }, ...this.metadata.modules.filter(e => e.id !== 'py-home')];
    return { home, classes };
  }
  async callEntry(entryId, caller = {}) {
    const page = Math.max(1, Number(caller.page || 1));
    const decl = (this.metadata.modules || []).find(m => m.id === entryId);
    let result;
    if (!decl || entryId === 'py-home') {
      try { result = await this._call('homeVideoContent', [], 45000); }
      catch { result = await this._call('homeContent', [false], 45000); }
    } else {
      result = await this._call('categoryContent', [decl.pyTid, String(page), false, {}], 45000);
    }
    const list = result && Array.isArray(result.list) ? result.list : [];
    return list.map(pyVodToItem).filter(Boolean);
  }
  async search(keyword) {
    const result = await this._call('searchContent', [String(keyword || ''), false, '1'], 45000);
    const list = result && Array.isArray(result.list) ? result.list : [];
    return list.map(pyVodToItem).filter(Boolean);
  }
  async loadDetail(link) {
    const info = pyUnlink(link);
    if (!info || info.t !== 'vod') return { episodeItems: [] };
    const result = await this._call('detailContent', [[info.id]], 60000);
    const vod = result && Array.isArray(result.list) ? result.list[0] : null;
    if (!vod) return { episodeItems: [] };
    const flags = String(vod.vod_play_from || '').split('$$$');
    const groups = String(vod.vod_play_url || '').split('$$$');
    const episodeItems = [];
    groups.forEach((group, gi) => {
      const flag = flags[gi] || flags[0] || '';
      for (const part of String(group || '').split('#')) {
        const p = part.trim(); if (!p) continue;
        const idx = p.indexOf('$');
        const name = idx >= 0 ? p.slice(0, idx) : ('第' + (episodeItems.length + 1) + '集');
        const playId = idx >= 0 ? p.slice(idx + 1) : p;
        if (!playId) continue;
        episodeItems.push({ title: name || ('第' + (episodeItems.length + 1) + '集'),
          link: pyLink({ t: 'play', flag, id: playId }), episode: episodeItems.length + 1, mediaType: 'track' });
      }
    });
    return { title: String(vod.vod_name || ''), coverUrl: String(vod.vod_pic || ''),
      description: String(vod.vod_content || vod.vod_remarks || ''), episodeItems };
  }
  async loadResource(params) {
    const info = pyUnlink(params?.link);
    if (!info || info.t !== 'play') return [];
    if (/^https?:\/\//.test(info.id)) return [{ name: '播放', url: info.id }];
    const result = await this._call('playerContent', [info.flag || '', info.id, []], 45000);
    const url = String(result?.url || '');
    if (!/^https?:\/\//.test(url)) return [];
    const headers = result.header && typeof result.header === 'object' ? result.header : undefined;
    return [{ name: '播放', url, ...(headers ? { customHeaders: headers } : {}) }];
  }
  async loadSubtitle() { return []; }
  async callAction() { throw new Error('py 源没有模块操作'); }
  // 失效检测：语法/加载 -> 分类 -> 列表 -> 详情章节 -> 播放取址，逐步定位哪一环坏了
  async healthCheck() {
    const steps = [];
    const step = async (name, fn) => {
      const t0 = Date.now();
      try { const detail = await fn(); steps.push({ name, ok: true, ms: Date.now() - t0, detail: String(detail || '') }); return true; }
      catch (e) { steps.push({ name, ok: false, ms: Date.now() - t0, detail: String(e.message || e).slice(0, 300) }); return false; }
    };
    let firstVod = null, firstPlay = null; const candidates = [];
    const okSyntax = await step('语法与 python 环境', async () => {
      const r = await this._call('syntax', [], 20000); return 'python ' + (r?.python || '?');
    });
    if (!okSyntax) return this._healthResult(steps);
    const okProbe = await step('加载源（Spider/init）', async () => {
      const r = await this._call('probe', [], 30000);
      const need = ['homeContent', 'categoryContent', 'detailContent', 'playerContent'];
      const missing = need.filter(m => !(r?.methods || []).includes(m));
      if (missing.length) throw new Error('缺方法 ' + missing.join('、'));
      if (r?.name) this.metadata.title = this.metadata.title || r.name;
      return (r?.name || '已加载') + '，方法齐全';
    });
    if (!okProbe) return this._healthResult(steps);
    let classes = [];
    const okHome = await step('分类（homeContent）', async () => {
      const r = await this.refreshEntries();
      classes = r.classes || [];
      const homeCount = Array.isArray(r.home?.list) ? r.home.list.length : 0;
      if (!classes.length && !homeCount) throw new Error('没返回分类也没有推荐列表');
      if (homeCount) { firstVod = r.home.list[0]; candidates.push(...r.home.list.slice(0,3)); }
      return classes.length + ' 个分类' + (homeCount ? '，推荐 ' + homeCount + ' 条' : '');
    });
    if (!okHome) return this._healthResult(steps);
    await step('列表（categoryContent）', async () => {
      if (!classes.length) { if (firstVod) return '无分类，用推荐列表 ' + '1 条样本'; throw new Error('无分类可测'); }
      // 有些源第一个分类是「搜索」之类的伪入口，往后多试两个分类拿真样本
      let lastErr = null;
      for (const c of classes.slice(0, 3)) {
        try {
          const r = await this._call('categoryContent', [String(c.type_id), '1', false, {}], 45000);
          const list = (r && Array.isArray(r.list) ? r.list : []).filter(v => v && v.vod_id != null && !/输入关键词|搜索/.test(String(v.vod_name || '')));
          if (list.length) { firstVod = list[0]; candidates.push(...list.slice(0, 3)); return '「' + (c.type_name || '') + '」' + list.length + ' 条'; }
          lastErr = new Error('分类「' + (c.type_name || c.type_id) + '」列表为空');
        } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error('列表为空');
    });
    if (firstVod) {
      await step('详情章节（detailContent）', async () => {
        let lastErr = null;
        for (const v of (candidates.length ? candidates : [firstVod]).slice(0, 3)) {
          try {
            const d = await this.loadDetail(pyLink({ t: 'vod', id: String(v.vod_id) }));
            if (d.episodeItems?.length) { firstPlay = d.episodeItems[0]; return '样本《' + (v.vod_name || '') + '》' + d.episodeItems.length + ' 章'; }
            lastErr = new Error('样本《' + (v.vod_name || '') + '》没有章节');
          } catch (e) { lastErr = e; }
        }
        throw lastErr || new Error('没有章节');
      });
    } else steps.push({ name: '详情章节（detailContent）', ok: false, ms: 0, detail: '列表没拿到样本，跳过' });
    if (firstPlay) {
      await step('播放取址（playerContent）', async () => {
        const r = await this.loadResource({ link: firstPlay.link });
        if (!r.length || !/^https?:\/\//.test(r[0].url)) throw new Error('没取到播放地址');
        return '取到播放地址（' + (() => { try { return new URL(r[0].url).hostname; } catch { return '直链'; } })() + '）';
      });
    } else steps.push({ name: '播放取址（playerContent）', ok: false, ms: 0, detail: '没有章节样本，跳过' });
    return this._healthResult(steps);
  }
  _healthResult(steps) {
    const coreOk = steps.slice(0, 4).every(s => s.ok); // 语法/加载/分类/列表
    const allOk = steps.every(s => s.ok);
    const status = allOk ? 'ok' : coreOk ? 'degraded' : 'dead';
    const bad = steps.find(s => !s.ok);
    return { status, checkedAt: Date.now(), steps,
      summary: allOk ? '可用：分类、列表、章节、播放全通'
        : coreOk ? '部分失效：' + bad.name + ' 没通（' + bad.detail + '）'
        : '已失效：' + bad.name + ' 没通（' + bad.detail + '）' };
  }
}

module.exports = { RexModule, PyModule, httpRequest };
