'use strict';
// RexEmby 音乐版原型：Rex 模块（沙箱运行） -> Emby 音乐/有声书/播客库
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const vm = require('node:vm');
const APP_VERSION = '0.7.27';
// 更新源（manifest）默认地址：以后项目放 GitHub 后把「用户名」换成自己的账号即可，也可在面板里改
const DEFAULT_UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/shanelIlIlI/rexemby/main/update.json';
// 测试版通道清单：新版先只发到这里（作者自己切测试版先测），测好再同步到 update.json 推给正式版用户
const BETA_UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/shanelIlIlI/rexemby/main/update-beta.json';
const { RexModule, PyModule } = require('./runtime');
const { safeFetch } = require('./ssrf');
const { createCatpaw } = require('./catpaw');
const { createCatpawBundle } = require('./catpaw-bundle');
const catpawBundleUi = require('./catpaw-bundle-ui-proxy');
const { createCache } = require('./cache');
const updater = require('./updater');
const { panelHtml } = require('./panel');
const { isHashed, hashPassword, verifyPassword, encryptSecret, decryptSecret, verifySubsonicToken } = require('./auth');

// ---------- 播放账号内容分类权限（music / audiobook / video）与备注 ----------
// 老账号没有 scopes 字段时默认三类全开，升级不掉权限。
const SCOPE_KEYS = ['music', 'audiobook', 'video'];
const SCOPE_DEFAULT = { music: true, audiobook: true, video: true };
function normalizeNote(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60);
}
function normalizeScopes(v, base) {
  const out = { ...SCOPE_DEFAULT };
  if (base && typeof base === 'object') for (const k of SCOPE_KEYS) if (typeof base[k] === 'boolean') out[k] = base[k];
  if (v && typeof v === 'object') for (const k of SCOPE_KEYS) if (typeof v[k] === 'boolean') out[k] = v[k];
  return out;
}
function scopesValid(s) { return SCOPE_KEYS.some(k => s && s[k] !== false); }
function ensureUserDefaults(u) {
  if (!u) return u;
  u.note = normalizeNote(u.note);
  u.scopes = normalizeScopes(u.scopes, SCOPE_DEFAULT);
  return u;
}
function scopeAllows(user, key) {
  if (!user || !user.scopes) return true;
  return user.scopes[key] !== false;
}
function libraryScopeOf(lib) {
  if (!lib) return 'music';
  const id = String(lib.id || '');
  if (lib.catpaw || lib.kind === 'catpaw' || lib.collectionType === 'movies' || lib.collectionType === 'tvshows' ||
      lib.mediaType === 'movies' || lib.mediaType === 'tvshows' || id.startsWith('lib-cat-') || id.startsWith('lib-catb-')) return 'video';
  if (lib.collectionType === 'audiobooks' || id === 'lib-audiobook' || id === 'lib-podcast') return 'audiobook';
  if (Array.isArray(lib.moduleIds) && lib.moduleIds.length) {
    const cts = lib.moduleIds.map(mid => modules[mid]?.metadata?.contentType || '').filter(Boolean);
    if (cts.length && cts.every(ct => ct === 'audiobook' || ct === 'podcast')) return 'audiobook';
  }
  return 'music';
}
function userAllowsLibrary(user, lib) {
  if (!user || !user.scopes || !lib) return true;
  return user.scopes[libraryScopeOf(lib)] !== false;
}
function itemScopeOf(rec) {
  if (!rec) return '';
  const lib = allLibraries().find(l => l.id === rec.libraryId);
  if (lib) return libraryScopeOf(lib);
  if (rec.catpaw || rec.kind === 'vod' || rec.kind === 'class' || rec.kind === 'season' || rec.kind === 'ep') return 'video';
  if (rec.moduleId) {
    const ct = modules[rec.moduleId]?.metadata?.contentType;
    if (ct === 'audiobook' || ct === 'podcast') return 'audiobook';
  }
  return 'music';
}
function userAllowsRecord(user, rec) {
  if (!user || !user.scopes || !rec) return true;
  const scope = itemScopeOf(rec);
  return scope ? user.scopes[scope] !== false : true;
}

const ROOT = path.join(__dirname, '..');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const PORT = Number(process.env.PORT || 8097);
const HOST = process.env.HOST || '0.0.0.0';
const SERVER_ID = 'rexemby-' + crypto.createHash('sha1').update(ROOT).digest('hex').slice(0, 16);
fs.mkdirSync(DATA, { recursive: true });
const COVERS_DIR = path.join(DATA, 'covers');
fs.mkdirSync(COVERS_DIR, { recursive: true });
// 在线更新 pending 检查（无 supervisor 的旧部署兜底）：版本与目标不一致说明新版没跑起来，回滚后退出靠容器 restart 拉旧版
try {
  const _pending = updater.readPending(DATA);
  if (_pending && _pending.targetVersion && _pending.targetVersion !== APP_VERSION) {
    console.error('[rexemby] update pending version mismatch', _pending.targetVersion, '!=', APP_VERSION, 'rolling back');
    updater.rollbackPending(ROOT, DATA);
    process.exit(0);
  }
} catch (e) { console.error('[rexemby] update pending check failed', e.message); }

// ---------- 配置 ----------
const CONFIG_FILE = path.join(DATA, 'config.json');
let config = { users: [{ id: 'user-admin', name: 'admin', password: 'admin' }], modules: {}, comboLibraries: [], customModules: {}, moduleTitles: {}, preloadNext: true, ckLoginUrl: 'http://127.0.0.1:3900', ckLoginKey: '', moduleUpdate: { lastCheck: null, results: [] }, updateChannel: 'stable', bundle: { md5Url: '', encUrl: '', decryptUrl: '', state: {} } };
try { config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; } catch { /* first run */ }
// 异步合并落盘：同步 writeFileSync+JSON.stringify 大对象会阻塞事件循环，
// NAS 上浏览/预热时频繁触发会让 /panel、/System/Info/Public 一起超时。
function makeSaver(file, getObj, opts = {}) {
  let timer = null, writing = false, dirty = false, pendingSince = 0;
  const flush = async () => {
    timer = null;
    if (writing) { dirty = true; return; }
    writing = true; pendingSince = 0;
    try { await fs.promises.writeFile(file + '.tmp', JSON.stringify(getObj(), null, opts.pretty ? 2 : 0), { mode: opts.mode || 0o644 }); await fs.promises.rename(file + '.tmp', file); }
    catch (e) { console.error('[save] failed', file, e.message); }
    writing = false;
    if (dirty) { dirty = false; schedule(300); }
  };
  const schedule = (delay) => { clearTimeout(timer); timer = setTimeout(flush, delay); timer.unref?.(); };
  return () => {
    if (!pendingSince) pendingSince = Date.now();
    // 至少等 minDelay 合并连续写入，最多推迟 maxDelay
    const minDelay = opts.minDelay ?? 1500, maxDelay = opts.maxDelay ?? 8000;
    schedule(Math.max(0, Math.min(minDelay, maxDelay - (Date.now() - pendingSince))));
  };
}
const saveConfig = makeSaver(CONFIG_FILE, () => config, { pretty: true, mode: 0o600 });
// ---------- 猫源（CatPawOpen 单文件 JS 视频源 + 整包 .md5 订阅）----------
config.catpaw ||= { sources: [] };
const catpawBundle = createCatpawBundle({ dataDir: DATA, rootDir: ROOT, safeFetch, log: (...a) => console.log('[catpaw-bundle]', ...a) });
const catpaw = createCatpaw({ dataDir: DATA, rootDir: ROOT, safeFetch, getConfig: () => config, saveConfig, log: (...a) => console.log('[catpaw]', ...a), bundle: catpawBundle });
// 后台异步订阅 / 更新结束后清掉 catb-* 路由与取址缓存
catpawBundle.setSettledHook(() => { try { catpaw.clearBundleCaches(); } catch { /* ignore */ } });
// 面板密码只存 scrypt 哈希；旧明文配置启动时自动迁移
let panelPasswordHash = '';
if (process.env.PANEL_PASSWORD) {
  panelPasswordHash = hashPassword(process.env.PANEL_PASSWORD);
  config.panelPassword = panelPasswordHash;
} else if (config.panelPassword) {
  panelPasswordHash = isHashed(config.panelPassword) ? config.panelPassword : hashPassword(config.panelPassword);
  config.panelPassword = panelPasswordHash;
} else {
  const generated = crypto.randomBytes(9).toString('base64url');
  panelPasswordHash = hashPassword(generated);
  config.panelPassword = panelPasswordHash;
  fs.writeFileSync(path.join(DATA, 'panel-password.txt'), generated + '\n', { mode: 0o600 });
  console.log('[rexemby] panel password generated, saved to data/panel-password.txt');
}
const verifyPanelPassword = pw => verifyPassword(String(pw ?? '').trim(), panelPasswordHash);
// 播放账号密码同样只存哈希，旧明文自动迁移（同时生成 AES-256-GCM subSecret 供 Subsonic t+s 校验）
for (const u of config.users || []) {
  if (u.password && !isHashed(u.password)) { u._plainPw = u.password; u.password = hashPassword(u.password); }
  ensureUserDefaults(u);
}
function hasDefaultAdmin() {
  const admin = (config.users || []).find(u => u.name === 'admin');
  return !!admin && verifyPassword('admin', admin.password);
}
saveConfig();
const TOKEN_SECRET = config.tokenSecret || (config.tokenSecret = crypto.randomBytes(32).toString('hex'), saveConfig(), config.tokenSecret);
function setUserPassword(user, pw) { user.password = hashPassword(pw); user.subSecret = encryptSecret(pw, TOKEN_SECRET); }
for (const u of config.users || []) if (u._plainPw != null) { u.subSecret = encryptSecret(u._plainPw, TOKEN_SECRET); delete u._plainPw; }
function captureUserPassword(user, pw) {
  if (!user || pw == null) return;
  if (decryptSecret(user.subSecret, TOKEN_SECRET) !== String(pw)) { user.subSecret = encryptSecret(pw, TOKEN_SECRET); saveConfig(); }
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? '')), bb = Buffer.from(String(b ?? ''));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
// 登录失败限流：同一 IP 5 分钟内失败 10 次后拒绝（面板/Emby 登录共用，成功清零）
const loginFails = new Map();
function loginBlocked(req) {
  const ip = req.socket?.remoteAddress || '?';
  const rec = loginFails.get(ip);
  return !!(rec && rec.count >= 10 && Date.now() - rec.first < 5 * 60 * 1000);
}
function loginFailed(req) {
  const ip = req.socket?.remoteAddress || '?';
  const rec = loginFails.get(ip);
  if (!rec || Date.now() - rec.first > 5 * 60 * 1000) loginFails.set(ip, { count: 1, first: Date.now() });
  else rec.count++;
  if (loginFails.size > 1000) loginFails.clear();
}
function loginSucceeded(req) { loginFails.delete(req.socket?.remoteAddress || '?'); }


// ---------- 模块 ----------
// 夏恩自有模块（xiaen.*）不内置明文，改走加密包内存加载（见下方 bundle）；
// 这里只剩第三方明文模块。飞牛上 modules/xiaen.*.js 明文文件可删除。
const MODULE_FILES = {
  'com.rex.tingyoufm': 'com.rex.tingyoufm.js',
  'forward.yuetingba': 'forward.yuetingba.js',
  'forward.missevan.audio': 'forward.missevan.audio.js',
  'com.rex.i275': 'com.rex.i275.js',
};
const modules = {};
// 模块改名：面板点名字改，存 config.moduleTitles，全局生效（面板/媒体库/ABS 显示名）；
// 留空或改回原名即恢复。原名记在 mod._origTitle，模块更新/加密包重载后仍套用改名。
config.moduleTitles ||= {};
function applyModuleTitle(id, mod = modules[id]) {
  if (!mod) return;
  if (mod._origTitle === undefined) mod._origTitle = mod.metadata.title || id;
  const custom = String(config.moduleTitles?.[id] || '').trim();
  mod.metadata.title = custom || mod._origTitle;
}
function loadModule(id, file) {
  config.modules[id] ||= { enabled: true, globalParams: {} };
  const full = path.join(ROOT, 'modules', file);
  modules[id] = /\.py$/i.test(file)
    ? new PyModule(full, { dataDir: DATA, globalParams: config.modules[id].globalParams, title: config.pyTitles?.[id] || '' })
    : new RexModule(full, { dataDir: DATA, globalParams: config.modules[id].globalParams });
  applyModuleTitle(id);
  console.log('[rexemby] module loaded', id, modules[id].metadata.version);
  return modules[id];
}
// py 源失效检测：导入时自动测，面板可手动测，启动后+每天自动复测；
// 结果存 config.pyHealth，面板模块卡显示可用/部分失效/已失效与逐步原因。
config.pyHealth ||= {};
let pyChecking = false;
async function checkPyHealth(id) {
  const mod = modules[id];
  if (!mod?.isPy) return null;
  if (config.pySourcesEnabled === false) return { status: 'dead', summary: 'py 源总开关已关闭', checkedAt: Date.now(), steps: [] };
  const result = await mod.healthCheck();
  config.pyHealth[id] = result;
  if (result.status !== 'dead') cache.clear();
  saveConfig();
  console.log('[py-health]', id, result.status, result.summary);
  return result;
}
async function checkAllPyHealth() {
  if (pyChecking || config.pySourcesEnabled === false) return;
  const ids = Object.keys(modules).filter(id => modules[id]?.isPy && config.modules[id]?.enabled !== false);
  if (!ids.length) return;
  pyChecking = true;
  try { for (const id of ids) { try { await checkPyHealth(id); } catch (e) { console.error('[py-health]', id, e.message); } } }
  finally { pyChecking = false; }
}
for (const [id, file] of Object.entries(MODULE_FILES)) {
  try { loadModule(id, file); } catch (e) { console.error('[rexemby] module load failed', id, e.message); }
}
// 导入的自备模块（面板导入，存 config.customModules）
config.customModules ||= {};
for (const [id, file] of Object.entries(config.customModules)) {
  if (MODULE_FILES[id]) continue;
  try { loadModule(id, file); } catch (e) { console.error('[rexemby] custom module load failed', id, e.message); }
}
saveConfig();
// hub raw 链接（模块自动更新来源，只拉明文，加密/失败保留旧版）
const HUB_MODULES = {
  'com.rex.tingyoufm': '7637b8fd-e591-4064-a663-590955cd00b2',
  'forward.yuetingba': '48bcbc62-723d-4ef7-afb8-fac5f01da642',
  'forward.missevan.audio': '62706890-a039-433f-beb6-3cf4232882a5',
  'com.rex.i275': '4edc317a-e92d-4581-b59c-79270bb2f3e7',
};

// 第三方听书模块不随仓库分发：部署时自动从 hub 拉取安装，之后每 6 小时检查更新，
// 别人部署出来和作者机一致（听友FM/悦听吧/275听书/猫耳FM）。失败保留旧版，下次再试。
let hubChecking = false;
async function ensureHubModules(checkUpdates = false) {
  if (hubChecking) return [];
  hubChecking = true;
  const results = [];
  try {
    for (const [id, hubId] of Object.entries(HUB_MODULES)) {
      const file = MODULE_FILES[id];
      const cur = modules[id]?.metadata?.version || '';
      if (cur && !checkUpdates) { results.push({ id, current: cur, status: '已加载' }); continue; }
      try {
        let text = '';
        for (let attempt = 1; ; attempt++) {
          try {
            const resp = await fetch('https://rex.527278.xyz/api/modules/' + hubId + '/raw', { redirect: 'follow', signal: AbortSignal.timeout(60000) });
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            text = await resp.text();
            break;
          } catch (e) { if (attempt >= 3) throw e; await new Promise(r => setTimeout(r, 3000 * attempt)); }
        }
        if (!text.includes('WidgetMetadata')) throw new Error('不是明文模块（可能已加密），保留旧版');
        const vm2 = text.match(/version\s*:\s*["']([^"']+)["']/);
        const latest = vm2 ? vm2[1] : '';
        if (!latest) throw new Error('解析不到版本号');
        if (cur && updater.cmpVersion(latest, cur) <= 0) { results.push({ id, current: cur, latest, status: '已是最新' }); continue; }
        new vm.Script(text, { filename: file });
        fs.mkdirSync(path.join(ROOT, 'modules'), { recursive: true });
        const target = path.join(ROOT, 'modules', file);
        if (cur && fs.existsSync(target)) {
          const bakDir = path.join(DATA, 'backups', 'modules');
          fs.mkdirSync(bakDir, { recursive: true });
          fs.copyFileSync(target, path.join(bakDir, file + '.' + cur + '.bak'));
        }
        fs.writeFileSync(target + '.tmp', text);
        fs.renameSync(target + '.tmp', target);
        loadModule(id, file);
        results.push({ id, current: cur, latest, status: cur ? '已更新' : '已安装' });
        console.log('[hub] module', cur ? 'updated' : 'installed', id, latest);
      } catch (e) {
        results.push({ id, current: cur, latest: '', status: '失败保留旧版: ' + e.message });
        console.error('[hub] module pull failed', id, e.message);
      }
    }
    if (results.some(r => r.status === '已安装' || r.status === '已更新')) cache.clear();
    config.moduleUpdate = { lastCheck: Date.now(), results };
    saveConfig();
  } finally { hubChecking = false; }
  return results;
}


// ---------- 授权加密包（同短剧 FAKEMBY 模式） ----------
// 短剧版的「加密源服务端解密」不是破解 Rex 的 REXENC：模块包由作者加密，
// 作者的解密服务校验包 md5 后下发解密后的包 JSON，服务端只在沙箱内存运行，
// 明文不落盘、不回显、不打日志。REXENC（河马听书/听友听书等）是 Rex 官方
// 源码保护，官方说明加密模块只能在 Rex 内使用，RexEmby 不做破解式解密；
// 这类模块要接入，需作者提供解密服务包或明文版，填到面板「加密包」即可。
const bundleModuleIds = new Set();
let bundleChecking = false;
// 内置默认包地址（同 SHORTDRAMA_FAKEMBY 模式：无授权码，装上即用）。
// 环境变量 BUNDLE_MD5_URL / BUNDLE_ENC_URL / BUNDLE_DECRYPT_URL / BUNDLE_TOKEN
// 或 DATA/bundle-defaults.json 可覆盖；面板里填的优先。
const BUILTIN_BUNDLE = {
  md5Url: 'https://xn.yliii.kdns.fr/db9b45e71ec768b3adcdbd42f2c49e98/bundle.md5',
  encUrl: 'https://xn.yliii.kdns.fr/db9b45e71ec768b3adcdbd42f2c49e98/bundle.enc',
  decryptUrl: 'https://xn.yliii.kdns.fr/db9b45e71ec768b3adcdbd42f2c49e98',
  token: '',
};
function bundleDefaults() {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(path.join(DATA, 'bundle-defaults.json'), 'utf8')); } catch { /* no defaults file */ }
  const pick = (env, key) => String(process.env[env] || file[key] || BUILTIN_BUNDLE[key] || '').trim();
  return { md5Url: pick('BUNDLE_MD5_URL', 'md5Url'), encUrl: pick('BUNDLE_ENC_URL', 'encUrl'), decryptUrl: pick('BUNDLE_DECRYPT_URL', 'decryptUrl'), token: pick('BUNDLE_TOKEN', 'token') };
}
function bundleCfg() { config.bundle ||= { md5Url: '', encUrl: '', decryptUrl: '', token: '', state: {} }; config.bundle.state ||= {}; return config.bundle; }
// 面板统一显示 xn 域名；本机拉包内部改走解密服务本地端口，不绕公网/DNS/隧道。
const BUNDLE_DISPLAY_ORIGIN = 'https://xn.yliii.kdns.fr';
const BUNDLE_LOCAL_ORIGIN = String(process.env.BUNDLE_LOCAL_ORIGIN || 'http://127.0.0.1:18098').replace(/\/+$/, '');
function bundleDisplayUrl(value) {
  const raw = String(value || '').trim(); if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.hostname === 'xn.yliii.kdns.fr' || u.hostname === 'bundle.yliii.kdns.fr' || u.port === '18098')
      return BUNDLE_DISPLAY_ORIGIN + u.pathname + u.search;
  } catch { /* keep raw */ }
  return raw;
}
function bundleFetchUrl(value) {
  const raw = String(value || '').trim(); if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.hostname === 'xn.yliii.kdns.fr' || u.port === '18098')
      return BUNDLE_LOCAL_ORIGIN + u.pathname + u.search;
  } catch { /* keep raw */ }
  return raw;
}
// 拉包：本机有解密服务（作者飞牛，https 域名被家庭网络拦）先走本地端口，
// 连不上再走公网 https——别人部署没有本地服务，自动落到域名地址。
async function bundleFetch(value, opts = {}, timeoutMs = 30000) {
  const token = bundleUrls().token;
  const headers = { ...(opts.headers || {}), ...(token ? { authorization: 'Bearer ' + token } : {}) };
  const reqOpts = { ...opts, headers };
  const local = bundleFetchUrl(value);
  if (local && local !== value) {
    try { const r = await fetch(local, { ...reqOpts, signal: AbortSignal.timeout(Math.min(timeoutMs, 8000)) }); if (r.ok || r.status === 401 || r.status === 403) return r; } catch { /* fall through to public */ }
  }
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { const r = await fetch(value, { ...reqOpts, signal: AbortSignal.timeout(timeoutMs) }); if (r.ok || r.status === 401 || r.status === 403 || attempt === 3) return r; } catch (e) { lastErr = e; if (attempt === 3) throw e; }
    await new Promise(r => setTimeout(r, 3000 * attempt));
  }
  throw lastErr;
}
// 生效地址/授权码：面板填的优先，留空用环境变量/默认文件
function bundleUrls() {
  const b = bundleCfg(), d = bundleDefaults();
  return { md5Url: b.md5Url || d.md5Url, encUrl: b.encUrl || d.encUrl, decryptUrl: b.decryptUrl || d.decryptUrl, token: b.token || d.token, defaults: d };
}
function bundleStatus() {
  const b = bundleCfg(), u = bundleUrls();
  const loaded = [...bundleModuleIds].filter(id => modules[id]).map(id => ({ id, title: modules[id].metadata.title, version: modules[id].metadata.version }));
  return { md5Url: bundleDisplayUrl(u.md5Url), encUrl: bundleDisplayUrl(u.encUrl), decryptUrl: bundleDisplayUrl(u.decryptUrl),
    defaults: { md5Url: bundleDisplayUrl(u.defaults.md5Url), encUrl: bundleDisplayUrl(u.defaults.encUrl), decryptUrl: bundleDisplayUrl(u.defaults.decryptUrl) },
    tokenSet: !!u.token, tokenFromDefault: !b.token && !!u.defaults.token,
    usingDefault: !(b.md5Url || b.encUrl || b.decryptUrl || b.token),
    version: b.state.version || null, md5: b.state.md5 || null, updatedAt: b.state.updatedAt || null,
    lastCheckAt: b.state.lastCheckAt || null, lastError: b.state.lastError || null, checking: bundleChecking,
    configured: !!(u.md5Url && u.decryptUrl),
    modules: loaded.length ? loaded : (b.state.modules || []) };
}
async function checkBundleUpdate() {
  const b = bundleCfg(), u = bundleUrls();
  if (!u.md5Url || !u.decryptUrl) return { skipped: 'not-configured' };
  if (bundleChecking) return { skipped: 'checking' };
  bundleChecking = true; b.state.lastCheckAt = Date.now();
  try {
    const mr = await bundleFetch(u.md5Url, {}, 30000);
    if (!mr.ok) throw new Error(mr.status === 401 ? '授权码不对或没填（HTTP 401），在「媒体库 → 模块包」高级配置里填授权码' : '拉包 md5 失败 HTTP ' + mr.status);
    const remoteMd5 = (await mr.text()).trim().split(/\s+/)[0].toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(remoteMd5)) throw new Error('远端 md5 格式异常');
    // 重启后内存无模块，必须重新拉包加载
    if (remoteMd5 === b.state.md5 && bundleModuleIds.size) { saveConfig(); return { upToDate: true, md5: remoteMd5 }; }
    if (u.encUrl) {
      const er = await bundleFetch(u.encUrl, {}, 60000);
      if (!er.ok) throw new Error(er.status === 401 ? '授权码不对或没填（HTTP 401）' : '下载加密包失败 HTTP ' + er.status);
      const enc = Buffer.from(await er.arrayBuffer());
      if (crypto.createHash('md5').update(enc).digest('hex') !== remoteMd5) throw new Error('加密包 md5 校验不一致');
    }
    const dr = await bundleFetch(u.decryptUrl.replace(/\/+$/, '') + '/decrypt', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ md5: remoteMd5 }) }, 60000);
    if (!dr.ok) throw new Error(dr.status === 401 ? '授权码不对或没填（HTTP 401）' : '解密服务返回 HTTP ' + dr.status);
    const bundle = await dr.json();
    if (!bundle || !Array.isArray(bundle.modules) || !bundle.modules.length) throw new Error('解密结果格式异常（无 modules）');
    // 先全部在内存沙箱加载验证（源码不落盘），全过才切换，失败保留旧版
    const loaded = new Map();
    const bundleInfo = [];
    for (const m of bundle.modules) {
      const file = String(m.file || 'bundle-module.js').replace(/[^A-Za-z0-9._-]/g, '_');
      const source = String(m.source || '');
      if (!source.includes('WidgetMetadata')) throw new Error(file + ' 不是明文模块源码（解密服务应下发包 JSON）');
      const probeKey = file.replace(/\.js$/, '');
      // 先探 metadata.id 拿配置，再正式加载（同一 storageKey）
      const mod = new RexModule('bundle:' + file, { dataDir: DATA, globalParams: {}, source, storageKey: probeKey });
      const id = mod.metadata.id;
      bundleInfo.push({ id, title: String(config.moduleTitles?.[id] || '').trim() || mod.metadata.title, version: mod.metadata.version });
      if (MODULE_FILES[id] || config.customModules?.[id]) continue; // 已有明文/导入模块优先，包内同 id 跳过
      config.modules[id] ||= { enabled: true, globalParams: {} };
      mod.setGlobalParams(config.modules[id].globalParams);
      loaded.set(id, mod);
    }
    for (const id of [...bundleModuleIds]) if (!loaded.has(id)) { delete modules[id]; bundleModuleIds.delete(id); }
    for (const [id, mod] of loaded) {
      modules[id] = mod; bundleModuleIds.add(id); applyModuleTitle(id, mod);
      console.log('[bundle] module loaded', id, mod.metadata.version);
    }
    b.state = { md5: remoteMd5, version: bundle.version || null, modules: bundleInfo, updatedAt: Date.now(), lastCheckAt: b.state.lastCheckAt, lastError: null };
    cache.clear(); saveConfig();
    console.log('[bundle] 已更新到', b.state.version, [...loaded.keys()].join(','));
    return { updated: true, version: b.state.version, modules: [...loaded.keys()] };
  } catch (e) {
    b.state.lastError = String(e && e.message || e).slice(0, 300); saveConfig();
    console.error('[bundle] 更新失败，保留旧版:', b.state.lastError);
    return { error: b.state.lastError };
  } finally { bundleChecking = false; }
}

// 官方应用图标（App Store 官方图标）：能换官方的模块优先用官方，其余用模块自带图标
const OFFICIAL_MODULE_ICONS = {
  'xiaen.fanqiechangting': 'https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/52/b5/c9/52b5c939-bbc6-1d3b-8d9b-671b28459ea0/AppIcon-0-0-1x_U007ephone-0-6-0-85-220.png/256x256bb.jpg',
  'xiaen.ximalaya': 'https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/b4/02/68/b40268df-ab7d-8a16-b13a-b1d356c3f067/AppIcon-0-0-1x_U007emarketing-0-8-0-sRGB-85-220.png/256x256bb.jpg',
  'forward.missevan.audio': 'https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/85/d5/b8/85d5b8ea-a175-41bc-99d6-9cd2ef528c15/AppIcon-0-0-1x_U007emarketing-0-8-0-85-220.png/256x256bb.jpg',
  'xiaen.podcast': 'https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/5c/81/5a/5c815a55-9527-cd1d-447e-0ae63055a66b/podcastsCalistoga-0-0-1x_U007epad-0-1-0-85-220.png/256x256bb.jpg',
};
function moduleIcon(id) { if (OFFICIAL_MODULE_ICONS[id]) return OFFICIAL_MODULE_ICONS[id]; const m = modules[id]?.metadata || {}; return String(m.icon || m.iconurl || m.iconUrl || '').trim(); }
function musicEntries() {
  const mod = modules['xiaen.music'];
  return (mod?.metadata.modules || []).filter(e => e.type !== 'stream' && e.type !== 'subtitle');
}
// 基础库动态生成：xiaen.music 由加密包异步加载，分区库要等它进来后才有
function baseLibraries() {
  const bundleAudio = [...bundleModuleIds].filter(id => modules[id]?.metadata.contentType === 'audiobook');
  const audioIds = [...new Set(['xiaen.fanqiechangting', 'xiaen.ximalaya', 'com.rex.tingyoufm', 'forward.yuetingba', 'com.rex.i275', 'forward.missevan.audio', ...bundleAudio])];
  return [
    { id: 'lib-music', name: '音乐', collectionType: 'music', moduleIds: ['xiaen.music'] },
    // 每个音乐分区独立成库，客户端首页一排一个分区
    ...musicEntries().map(e => ({ id: 'lib-entry-' + e.id, name: e.title, collectionType: 'music', moduleIds: ['xiaen.music'], entryId: e.id })),
    { id: 'lib-audiobook', name: '有声书', collectionType: 'audiobooks', moduleIds: audioIds },
    { id: 'lib-podcast', name: '播客', collectionType: 'music', moduleIds: ['xiaen.podcast'] },
  ];
}
function contentCollectionType(ct) { return ct === 'audiobook' ? 'audiobooks' : 'music'; }
function comboCollectionType(entries) {
  const types = [...new Set(entries.map(e => modules[e.moduleId]?.metadata?.contentType || ''))];
  return types.length === 1 && types[0] === 'audiobook' ? 'audiobooks' : 'music';
}
function allLibraries() {
  const combos = (config.comboLibraries || []).map(c => ({
    id: c.id, name: c.name, collectionType: comboCollectionType(c.entries || []),
    moduleIds: [...new Set((c.entries || []).map(e => e.moduleId))], comboEntries: c.entries || [], combo: true,
  }));
  const customs = Object.keys(config.customModules || {}).filter(id => modules[id] && !MODULE_FILES[id]).map(id => ({
    id: 'lib-custom-' + id, name: modules[id].metadata.title || id,
    collectionType: contentCollectionType(modules[id].metadata.contentType), moduleIds: [id], custom: true,
  }));
  // 授权加密包模块：有声书类已并入 lib-audiobook（ABS 每平台一排），其余独立成库
  const bundleLibs = [...bundleModuleIds].filter(id => modules[id] && modules[id].metadata.contentType !== 'audiobook').map(id => ({
    id: 'lib-bundle-' + id, name: modules[id].metadata.title || id,
    collectionType: contentCollectionType(modules[id].metadata.contentType), moduleIds: [id], bundle: true,
  }));
  const base = baseLibraries();
  const baseModuleIds = new Set(base.flatMap(l => l.moduleIds));
  // 猫源视频库：每个启用的猫源（单源或整包站点）一个 movies 库（库根是源 /home 的分类）
  const catLibs = catpaw.enabledSources().map(s => ({ id: s.libId || ('lib-cat-' + s.key), name: '猫源 · ' + (s.name || s.key), collectionType: 'movies', moduleIds: [], catpaw: true, catpawKey: s.key }));
  return [...base, ...combos, ...customs, ...bundleLibs.filter(l => !baseModuleIds.has(l.moduleIds[0])), ...catLibs];
}

// ---------- 条目注册表（ID 稳定，落盘） ----------
const ITEMS_FILE = path.join(DATA, 'items.json');
let registry = {};
try { registry = JSON.parse(fs.readFileSync(ITEMS_FILE, 'utf8')); } catch { registry = {}; }
// 注册表可达数 MB：异步落盘 + 强合并，避免每次浏览都同步 stringify+写盘卡住面板
const saveRegistry = makeSaver(ITEMS_FILE, () => registry, { minDelay: 15000, maxDelay: 60000 }); // 注册表数 MB，频繁 stringify 会卡死 NAS 事件循环（点开有声书超时为空）
// 注册表封顶：超过 12 万条时淘汰最旧的非收藏/非进度/非歌单条目，避免 items.json 无限涨拖慢落盘
function pruneRegistry(limit = 120000) {
  const ids = Object.keys(registry);
  if (ids.length <= limit) return 0;
  const keep = new Set();
  for (const perUser of Object.values(userData || {})) for (const [id, d] of Object.entries(perUser || {})) if (d.favorite || Number(d.position || 0) > 0) keep.add(id);
  for (const pl of config.playlists || []) for (const id of pl.songIds || []) keep.add(String(id).split('~')[0]);
  const candidates = ids.filter(id => !keep.has(id) && !registry[id].entryId).sort((a, b) => (registry[a].at || 0) - (registry[b].at || 0));
  let remaining = ids.length;
  let removed = 0;
  for (const id of candidates) { if (remaining <= limit) break; delete registry[id]; remaining--; removed++; }
  if (removed) { saveRegistry(); console.log('[registry] pruned', removed, 'old items'); }
  return removed;
}
const sha = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 24);
function registerItem(moduleId, libraryId, raw, parentId) {
  const link = String(raw.link || raw.id || '');
  const id = 'rx-' + sha(moduleId + '|' + link);
  const prev = registry[id];
  const newParent = parentId || libraryId;
  // 同一首歌会从专辑详情、搜索、分区列表多处注册：搜索/分区给的 parent 是库或入口，
  // 不能覆盖专辑详情给的真实 parent，否则预加载找不到同专辑的下一首
  const prevParentReal = prev?.parentId && !prev.parentId.startsWith('lib-') && !prev.parentId.startsWith('rx-entry-') && !prev.parentId.startsWith('combo-');
  const newParentWeak = newParent.startsWith('lib-') || newParent.startsWith('rx-entry-') || newParent.startsWith('combo-');
  const mergedRaw = { ...(prev?.raw || {}), ...raw };
  for (const k of ['description', 'overview', 'remark']) if (typeof mergedRaw[k] === 'string' && mergedRaw[k].length > 600) mergedRaw[k] = mergedRaw[k].slice(0, 600);
  // 无封面卡片（Spotify 嵌入页当时失败/旧缓存）不能把已注册的真实封面冲成空
  for (const k of ['coverUrl', 'posterPath', 'detailPoster', 'backdropPath', 'image', 'avatar']) {
    if (!mergedRaw[k] && prev?.raw?.[k]) mergedRaw[k] = prev.raw[k];
  }
  const parentId2 = (prevParentReal && newParentWeak) ? prev.parentId : newParent;
  // 无变化不落盘：浏览/点开详情会反复注册同一批条目，每次都调度写数 MB 注册表是飞牛卡顿主因
  const unchanged = prev && prev.parentId === parentId2 && prev.libraryId === libraryId &&
    Object.keys(mergedRaw).length === Object.keys(prev.raw || {}).length &&
    Object.entries(mergedRaw).every(([k, v]) => prev.raw[k] === v);
  registry[id] = {
    ...(prev || {}), id, moduleId, libraryId, link,
    parentId: parentId2,
    raw: mergedRaw,
    at: prev?.at || Date.now(),
  };
  if (!unchanged) saveRegistry();
  return id;
}

// ---------- 用户数据（收藏/播放） ----------
const USERDATA_FILE = path.join(DATA, 'userdata.json');
let userData = {};
try { userData = JSON.parse(fs.readFileSync(USERDATA_FILE, 'utf8')); } catch { userData = {}; }
const saveUserData = makeSaver(USERDATA_FILE, () => userData);
const ud = (userId, itemId) => (userData[userId] ||= {}, userData[userId][itemId] ||= {});
// 收藏跨账号可见（见 favoriteEntries 说明）
function favoriteAtOf(itemId) {
  let at = 0;
  for (const perUser of Object.values(userData)) {
    const d = perUser?.[itemId];
    if (d?.favorite) at = Math.max(at, d.favoriteAt || 1);
  }
  return at || null;
}

// ---------- v0.7.14：下载缓存 / 定时备份 / 播放统计 / 续播同步 / 歌单导入导出 ----------
config.downloadCache = { enabled: true, maxMB: 2048, ...(config.downloadCache || {}) };
config.backup = { enabled: true, intervalHours: 24, keep: 7, lastAt: 0, lastError: '', ...(config.backup || {}) };
const DOWNLOADS_DIR = path.join(DATA, 'downloads');
const BACKUPS_DIR = path.join(DATA, 'backups', 'auto');
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true }); fs.mkdirSync(BACKUPS_DIR, { recursive: true });
const DOWNLOADS_FILE = path.join(DATA, 'downloads.json');
let downloadIndex = {};
try { downloadIndex = JSON.parse(fs.readFileSync(DOWNLOADS_FILE, 'utf8')); } catch { downloadIndex = {}; }
const saveDownloadIndex = makeSaver(DOWNLOADS_FILE, () => downloadIndex);
const downloadInflight = new Map();
function downloadCfg() { config.downloadCache = { enabled: true, maxMB: 2048, ...(config.downloadCache || {}) }; return config.downloadCache; }
function downloadInfo() {
  const items = Object.values(downloadIndex).filter(x => x && x.file);
  return { enabled: downloadCfg().enabled !== false, maxMB: Number(downloadCfg().maxMB || 2048),
    count: items.length, bytes: items.reduce((a, x) => a + Number(x.size || 0), 0),
    downloading: downloadInflight.size,
    recent: items.sort((a, b) => (b.lastAccess || b.at || 0) - (a.lastAccess || a.at || 0)).slice(0, 10)
      .map(x => ({ id: x.id, title: x.title || '', size: x.size || 0, container: x.container || '', at: x.at || 0 })) };
}
async function pruneDownloadCache() {
  const max = Math.max(64, Number(downloadCfg().maxMB || 2048)) * 1024 * 1024;
  let items = Object.values(downloadIndex).filter(x => x?.file).sort((a, b) => (a.lastAccess || a.at || 0) - (b.lastAccess || b.at || 0));
  let total = items.reduce((a, x) => a + Number(x.size || 0), 0);
  for (const x of items) {
    if (total <= max) break;
    try { await fs.promises.unlink(path.join(DOWNLOADS_DIR, path.basename(x.file))); } catch { /* gone */ }
    total -= Number(x.size || 0); delete downloadIndex[x.id];
  }
  saveDownloadIndex();
}
function cachedDownload(rec) {
  const x = downloadIndex[rec.id];
  if (!x?.file) return null;
  const file = path.join(DOWNLOADS_DIR, path.basename(x.file));
  try { const st = fs.statSync(file); if (st.isFile() && st.size > 0) return { ...x, path: file, size: st.size }; } catch { /* stale */ }
  delete downloadIndex[rec.id]; saveDownloadIndex(); return null;
}
async function serveDownloaded(req, res, rec, hit) {
  scheduleNextPreload(rec);
  hit.lastAccess = Date.now(); downloadIndex[rec.id] = { ...downloadIndex[rec.id], lastAccess: hit.lastAccess }; saveDownloadIndex();
  const range = String(req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
  let start = 0, end = hit.size - 1, status = 200;
  if (range && (range[1] || range[2])) {
    if (range[1]) start = Number(range[1]); else start = Math.max(0, hit.size - Number(range[2] || 0));
    if (range[1] && range[2]) end = Math.min(hit.size - 1, Number(range[2]));
    if (!(start >= 0 && start < hit.size && end >= start)) { res.writeHead(416, { 'content-range': 'bytes */' + hit.size }); return res.end(); }
    status = 206;
  }
  const headers = { 'content-type': MIME[hit.container] || hit.contentType || 'audio/mpeg', 'accept-ranges': 'bytes',
    'content-length': end - start + 1, 'x-rexemby-cache': 'download' };
  if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${hit.size}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(hit.path, { start, end });
  req.on('close', () => stream.destroy());
  stream.on('error', () => { if (!res.destroyed) res.destroy(); });
  stream.pipe(res);
}
function queueDownload(rec, resolved) {
  if (downloadCfg().enabled === false || !rec || rec.entryId || downloadInflight.has(rec.id) || cachedDownload(rec)) return;
  let playUrl = String(resolved?.url || '');
  if (playUrl.startsWith('//')) playUrl = 'https:' + playUrl;
  if (!/^https?:\/\//i.test(playUrl) || /mpegurl|\.m3u8(?:\?|#|$)/i.test(playUrl)) return; // HLS 不落盘
  const job = (async () => {
    const container = containerOf(playUrl);
    const file = sha(rec.moduleId + '|' + rec.link) + '.' + container;
    const dest = path.join(DOWNLOADS_DIR, file), tmp = dest + '.tmp';
    const resp = await safeFetch(playUrl, { headers: { ...(resolved.customHeaders || {}) }, signal: AbortSignal.timeout(10 * 60 * 1000) });
    if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status);
    const declared = Number(resp.headers.get('content-length') || 0);
    if (declared > 500 * 1024 * 1024) throw new Error('file too large');
    const out = fs.createWriteStream(tmp); let size = 0;
    try {
      for await (const chunk of resp.body) {
        size += chunk.length;
        if (size > 500 * 1024 * 1024) throw new Error('file too large');
        if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
      }
      await new Promise((resolve, reject) => out.end(err => err ? reject(err) : resolve()));
    } catch (e) { out.destroy(); try { await fs.promises.unlink(tmp); } catch { /* ignore */ } throw e; }
    if (!size) { try { await fs.promises.unlink(tmp); } catch { /* ignore */ } return; }
    await fs.promises.rename(tmp, dest);
    downloadIndex[rec.id] = { id: rec.id, moduleId: rec.moduleId, link: rec.link, title: clean(rec.raw?.title || rec.raw?.name),
      file, size, container, contentType: resp.headers.get('content-type') || '', at: Date.now(), lastAccess: Date.now() };
    saveDownloadIndex(); await pruneDownloadCache();
    console.log('[download-cache]', rec.id, clean(rec.raw?.title), size);
  })().catch(e => console.error('[download-cache] failed', rec.id, e.message)).finally(() => downloadInflight.delete(rec.id));
  downloadInflight.set(rec.id, job);
}

// 播放统计：聚合落盘，不存逐条事件，内存/磁盘占用都很小
const PLAY_STATS_FILE = path.join(DATA, 'play-stats.json');
let playStats = { totalPlays: 0, totalSeconds: 0, days: {}, items: {}, users: {} };
try { playStats = { ...playStats, ...JSON.parse(fs.readFileSync(PLAY_STATS_FILE, 'utf8')) }; } catch { /* first run */ }
playStats.days ||= {}; playStats.items ||= {}; playStats.users ||= {};
const savePlayStats = makeSaver(PLAY_STATS_FILE, () => playStats);
function recordPlay(userId, itemId, seconds = 0, countPlay = true) {
  itemId = String(itemId || '').split('~')[0]; if (!itemId) return;
  const sec = Math.max(0, Math.min(24 * 3600, Number(seconds || 0)));
  const day = new Date().toLocaleDateString('en-CA');
  const rec = registry[itemId];
  playStats.totalPlays += countPlay ? 1 : 0; playStats.totalSeconds += sec;
  const d = playStats.days[day] ||= { plays: 0, seconds: 0 }; d.plays += countPlay ? 1 : 0; d.seconds += sec;
  const u = playStats.users[userId || ''] ||= { plays: 0, seconds: 0, lastAt: 0 };
  u.plays += countPlay ? 1 : 0; u.seconds += sec; u.lastAt = Date.now();
  const it = playStats.items[itemId] ||= { id: itemId, plays: 0, seconds: 0, lastAt: 0 };
  it.title = clean(rec?.raw?.title || rec?.raw?.name) || it.title || itemId;
  it.artist = clean((rec?.raw?.peoples || [])[0]?.title || rec?.raw?.singer || '') || it.artist || '';
  it.moduleId = rec?.moduleId || it.moduleId || '';
  it.plays += countPlay ? 1 : 0; it.seconds += sec; it.lastAt = Date.now();
  const dayKeys = Object.keys(playStats.days).sort();
  while (dayKeys.length > 180) delete playStats.days[dayKeys.shift()];
  const itemEntries = Object.entries(playStats.items);
  if (itemEntries.length > 5000) for (const [id] of itemEntries.sort((a, b) => (a[1].lastAt || 0) - (b[1].lastAt || 0)).slice(0, itemEntries.length - 5000)) delete playStats.items[id];
  savePlayStats();
}
function playStatsInfo() {
  const today = new Date().toLocaleDateString('en-CA');
  return { totalPlays: playStats.totalPlays || 0, totalSeconds: Math.round(playStats.totalSeconds || 0),
    today: playStats.days[today] || { plays: 0, seconds: 0 },
    days: Object.entries(playStats.days).sort().slice(-14).map(([day, v]) => ({ day, ...v })),
    top: Object.values(playStats.items).sort((a, b) => (b.plays - a.plays) || (b.seconds - a.seconds)).slice(0, 20),
    recent: Object.values(playStats.items).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0)).slice(0, 20) };
}

// 断点续播统一层：Emby / Subsonic 队列 / Audiobookshelf 共用同一份进度，跨设备跨账号取最新
function latestResume(itemId) {
  let best = null;
  for (const perUser of Object.values(userData)) {
    const d = perUser?.[itemId]; if (!d) continue;
    const cand = d.resume || (Number(d.position || 0) > 0 ? { seconds: Number(d.position) / TICKS, duration: d.absProgress?.duration || 0,
      updatedAt: d.absProgress?.lastUpdate || d.lastPlayed || 0, episodeId: d.absProgress?.episodeId || null } : null);
    if (cand && (!best || (cand.updatedAt || 0) > (best.updatedAt || 0))) best = cand;
  }
  return best;
}
function saveResume(userId, itemId, seconds, duration = 0, opts = {}) {
  itemId = String(itemId || '').split('~')[0]; if (!itemId || !userId) return null;
  const sec = Math.max(0, Number(seconds || 0)), dur = Math.max(0, Number(duration || 0));
  const finished = opts.finished != null ? !!opts.finished : (dur > 0 && sec / dur >= 0.95);
  const d = ud(userId, itemId);
  d.resume = { seconds: finished ? 0 : sec, duration: dur, updatedAt: Date.now(), episodeId: opts.episodeId || d.absProgress?.episodeId || null, source: opts.source || '' };
  d.position = finished ? 0 : Math.round(sec * TICKS);
  d.lastPlayed = Date.now(); if (finished) d.played = true;
  if (registry[itemId]) d.snapshot = snapshotOf(registry[itemId]);
  const libId = registry[itemId]?.libraryId;
  if (d.absProgress || libId === 'lib-audiobook' || libId === 'lib-podcast' || opts.abs) {
    const prev = d.absProgress || {};
    d.absProgress = { episodeId: d.resume.episodeId, currentTime: d.resume.seconds, duration: dur || prev.duration || 0,
      progress: (dur || prev.duration) > 0 ? Math.min(1, d.resume.seconds / (dur || prev.duration)) : (finished ? 1 : 0),
      isFinished: finished, lastUpdate: Date.now(), startedAt: prev.startedAt || Date.now() };
    absProgressMemo = { at: 0, value: null };
  }
  saveUserData(); return d.resume;
}
function resumeList(limit = 20) {
  const ids = new Set();
  for (const perUser of Object.values(userData)) for (const [id, d] of Object.entries(perUser || {})) if (d.resume?.seconds > 0 || Number(d.position || 0) > 0) ids.add(id);
  return [...ids].map(id => ({ id, title: clean(registry[id]?.raw?.title || registry[id]?.raw?.name) || id,
      moduleId: registry[id]?.moduleId || '', ...latestResume(id) }))
    .filter(x => x.seconds > 0).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, limit);
}

// 定时备份：配置/账号/收藏进度/歌单/统计/注册表/模块 storage 打成一个 gzip JSON（0600，含凭据勿外传）
let backupRunning = false;
function backupCfg() { config.backup = { enabled: true, intervalHours: 24, keep: 7, lastAt: 0, lastError: '', ...(config.backup || {}) }; return config.backup; }
async function listBackups() {
  try {
    const out = [];
    for (const f of await fs.promises.readdir(BACKUPS_DIR)) {
      if (!/^rexemby-backup-.*\.json\.gz$/.test(f)) continue;
      const st = await fs.promises.stat(path.join(BACKUPS_DIR, f));
      out.push({ name: f, size: st.size, at: st.mtimeMs });
    }
    return out.sort((a, b) => b.at - a.at);
  } catch { return []; }
}
async function createBackup(reason = 'manual') {
  if (backupRunning) throw new Error('备份正在进行');
  backupRunning = true;
  try {
    const storage = {};
    const storageDir = path.join(DATA, 'storage');
    try {
      for (const f of await fs.promises.readdir(storageDir)) {
        if (!/^[A-Za-z0-9._-]+\.json$/.test(f)) continue;
        try { storage[f] = await fs.promises.readFile(path.join(storageDir, f), 'utf8'); } catch { /* skip */ }
      }
    } catch { /* no storage */ }
    const payload = { app: 'RexEmby', version: APP_VERSION, createdAt: Date.now(), reason,
      config, userData, registry, playStats, preloadStats, downloadIndex, storage };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `rexemby-backup-${stamp}.json.gz`;
    const dest = path.join(BACKUPS_DIR, name);
    await fs.promises.writeFile(dest + '.tmp', zlib.gzipSync(Buffer.from(JSON.stringify(payload))), { mode: 0o600 });
    await fs.promises.rename(dest + '.tmp', dest);
    const keep = Math.max(1, Math.min(30, Number(backupCfg().keep || 7)));
    for (const old of (await listBackups()).slice(keep)) { try { await fs.promises.unlink(path.join(BACKUPS_DIR, old.name)); } catch { /* ignore */ } }
    backupCfg().lastAt = Date.now(); backupCfg().lastError = ''; saveConfig();
    const st = await fs.promises.stat(dest);
    console.log('[backup] created', name, st.size, reason);
    return { name, size: st.size, at: st.mtimeMs };
  } catch (e) {
    backupCfg().lastError = String(e.message || e).slice(0, 300); saveConfig(); throw e;
  } finally { backupRunning = false; }
}
async function maybeScheduledBackup() {
  const c = backupCfg();
  if (c.enabled === false) return;
  const dueMs = Math.max(1, Number(c.intervalHours || 24)) * 3600 * 1000;
  if (Date.now() - Number(c.lastAt || 0) >= dueMs) await createBackup('scheduled').catch(e => console.error('[backup]', e.message));
}
async function restoreBackup(payload) {
  if (!payload || payload.app !== 'RexEmby' || !payload.config || !Array.isArray(payload.config.users)) throw new Error('不是 RexEmby 备份文件');
  await createBackup('before-restore').catch(() => {});
  config = { ...config, ...payload.config };
  userData = payload.userData || {}; registry = payload.registry || {};
  playStats = { totalPlays: 0, totalSeconds: 0, days: {}, items: {}, users: {}, ...(payload.playStats || {}) };
  preloadStats = { triggered: 0, hits: 0, last: [], ...(payload.preloadStats || {}) };
  downloadIndex = payload.downloadIndex || {};
  if (config.panelPassword) { panelPasswordHash = isHashed(config.panelPassword) ? config.panelPassword : hashPassword(config.panelPassword); config.panelPassword = panelPasswordHash; }
  for (const u of config.users || []) if (u.password && !isHashed(u.password)) u.password = hashPassword(u.password);
  const storageDir = path.join(DATA, 'storage'); fs.mkdirSync(storageDir, { recursive: true });
  for (const [f, text] of Object.entries(payload.storage || {})) {
    if (/^[A-Za-z0-9._-]+\.json$/.test(f) && typeof text === 'string') await fs.promises.writeFile(path.join(storageDir, f), text, { mode: 0o600 });
  }
  saveConfig(); saveUserData(); saveRegistry(); savePlayStats(); savePreloadStats(); saveDownloadIndex();
  cache.clear();
}

// 歌单导入导出：JSON 带条目快照可跨机恢复；M3U 带 REXEMBY 注释行保模块/link
function playlistExportData() {
  return { app: 'RexEmby', kind: 'playlists', version: APP_VERSION, exportedAt: Date.now(),
    playlists: (config.playlists || []).map(pl => ({ name: pl.name, owner: pl.owner || '', public: pl.public !== false,
      created: pl.created || null, songs: (pl.songIds || []).map(id => {
        const rec = ensureRec(id); const snap = rec ? snapshotOf(rec) : pl.snapshots?.[id];
        return { id, title: clean(snap?.raw?.title || snap?.raw?.name), artist: clean((snap?.raw?.peoples || [])[0]?.title || snap?.raw?.singer || ''), snapshot: snap };
      }).filter(x => x.snapshot) })) };
}
function playlistExportM3u() {
  const lines = ['#EXTM3U'];
  for (const pl of playlistExportData().playlists) {
    lines.push('#PLAYLIST:' + pl.name);
    for (const song of pl.songs) {
      const dur = parseDurationSec(song.snapshot.raw || {}) || -1;
      lines.push(`#EXTINF:${dur},${song.artist ? song.artist + ' - ' : ''}${song.title || '未命名'}`);
      lines.push('#REXEMBY:' + Buffer.from(JSON.stringify(song.snapshot)).toString('base64url'));
      lines.push('rexemby://' + song.id);
    }
  }
  return lines.join('\n') + '\n';
}
function importPlaylistsData(data, ownerName, customName) {
  const list = Array.isArray(data?.playlists) ? data.playlists : (Array.isArray(data) ? data : []);
  if (!list.length) throw new Error('文件里没有歌单');
  config.playlists ||= [];
  let playlists = 0, songs = 0; const names = [];
  const wanted = clean(customName || '').slice(0, 80);
  const items = list.slice(0, 100);
  for (let idx = 0; idx < items.length; idx++) {
    const src = items[idx];
    // 自己起的名字优先；文件里多个歌单时依次加序号，避免全合并成一个
    const name = wanted ? (items.length > 1 && idx > 0 ? wanted + ' ' + (idx + 1) : wanted)
      : (clean(src.name || '') || '导入歌单');
    names.push(name);
    let pl = config.playlists.find(x => x.name === name && x.owner === ownerName);
    if (!pl) { pl = { id: 'rx-pl-' + sha(ownerName + '|' + name + '|' + Date.now() + '|' + playlists), name, owner: ownerName, public: src.public !== false, songIds: [], snapshots: {}, created: Date.now(), changed: Date.now() }; config.playlists.push(pl); }
    pl.songIds ||= []; pl.snapshots ||= {};
    for (const song of (src.songs || []).slice(0, 5000)) {
      const snap = song.snapshot || song;
      if (!snap?.moduleId || !(snap.link || snap.raw?.link)) continue;
      const link = String(snap.link || snap.raw.link);
      const id = 'rx-' + sha(snap.moduleId + '|' + link);
      const normalized = { ...snap, link, raw: snap.raw || { title: song.title || '未命名', link } };
      registry[id] = { id, ...normalized }; pl.snapshots[id] = normalized;
      if (!pl.songIds.includes(id)) { pl.songIds.push(id); songs++; }
    }
    pl.changed = Date.now(); playlists++;
  }
  saveRegistry(); saveConfig();
  return { playlists, songs, names };
}
function parsePlaylistImport(text, fallbackName) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('导入内容为空');
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed);
  // M3U：认 #PLAYLIST 分组与 #REXEMBY 快照注释；普通 M3U 无模块信息无法播放，直接说明
  const playlists = []; let cur = null, pendingTitle = '';
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith('#PLAYLIST:')) { cur = { name: line.slice(10).trim() || fallbackName || '导入歌单', songs: [] }; playlists.push(cur); }
    else if (line.startsWith('#EXTINF:')) pendingTitle = line.slice(line.indexOf(',') + 1).trim();
    else if (line.startsWith('#REXEMBY:')) {
      if (!cur) { cur = { name: fallbackName || '导入歌单', songs: [] }; playlists.push(cur); }
      try { cur.songs.push({ title: pendingTitle, snapshot: JSON.parse(Buffer.from(line.slice(9).trim(), 'base64url').toString('utf8')) }); } catch { /* skip bad line */ }
    }
  }
  if (!playlists.some(p => p.songs.length)) throw new Error('M3U 里没有 RexEmby 条目信息，请导入本面板导出的 M3U/JSON');
  return { playlists };
}


// ---------- 映射 ----------
const TICKS = 10000000;
const clean = v => String(v ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
function posterOf(raw) {
  const u = raw.coverUrl || raw.posterPath || raw.detailPoster || raw.backdropPath || raw.image || raw.avatar || '';
  const s = String(u || '');
  return s.startsWith('//') ? 'https:' + s : s;
}
function parseDurationSec(raw) {
  let d = Number(raw?.duration || raw?.durationSeconds || raw?.durationSec || 0);
  if (!(d > 0)) {
    const t = String(raw?.durationText || raw?.interval || raw?.duration || '');
    const parts = t.split(':').map(Number);
    if (parts.length >= 2 && parts.every(n => !isNaN(n))) d = parts.reduce((a, n) => a * 60 + n, 0);
  }
  if (!(d > 0)) return 0;
  if (d > 100000) d = d / 1000; // 毫秒
  return Math.round(d);
}
function durationTicks(raw) {
  const d = parseDurationSec(raw);
  return d > 0 ? Math.round(d * TICKS) : undefined;
}
function isSong(raw) { return raw.mediaType === 'song' || raw.mediaType === 'track'; }
function isArtist(raw) { return raw.type === 'person' || raw.mediaType === 'person' || raw.mediaType === 'artist'; }

function toEmbyItem(rec, userId, serverUrl, token) {
  const raw = rec.raw || {};
  const lib = allLibraries().find(l => l.id === rec.libraryId);
  const song = isSong(raw) || rec.kind === 'track';
  const artist = isArtist(raw);
  let type;
  if (rec.entryId) type = 'Playlist';
  else if (artist) type = 'MusicArtist';
  else if (song) type = 'Audio';
  else if (raw.mediaType === 'playlist') type = 'Playlist';
  else if (lib?.id === 'lib-audiobook') type = 'AudioBook';
  else type = 'MusicAlbum';
  const peoples = Array.isArray(raw.peoples) ? raw.peoples : [];
  const artistNames = peoples.map(p => clean(p.title || p.name)).filter(Boolean);
  const poster = posterOf(raw);
  const d = userData[userId]?.[rec.id] || {};
  const item = {
    Name: clean(raw.title || raw.name) || '未命名',
    ServerId: SERVER_ID,
    Id: rec.id,
    Type: type,
    ...(song ? { MediaType: 'Audio' } : {}),
    IsFolder: !song,
    ...(song ? {} : { ChildCount: rec.childCount ?? 1, RecursiveItemCount: rec.childCount ?? 1 }),
    ParentId: rec.parentId,
    Overview: clean(raw.description || raw.overview) || undefined,
    ProductionYear: Number(String(raw.year || raw.releaseDate || '').match(/\d{4}/)?.[0]) || undefined,
    Genres: raw.genreTitle ? [clean(raw.genreTitle)] : [],
    ImageTags: { Primary: sha(poster || rec.id).slice(0, 12) },
    RunTimeTicks: durationTicks(raw),
    Artists: artistNames.length ? artistNames : undefined,
    AlbumArtist: artistNames[0],
    Album: clean(raw.albumName) || undefined,
    IndexNumber: Number(raw.episode || raw.episodeNumber || raw.index) || undefined,
    LocationType: 'FileSystem',
    CanDelete: false, CanDownload: !!song,
    UserData: {
      PlaybackPositionTicks: Math.round(Number(latestResume(rec.id)?.seconds || 0) * TICKS),
      PlayCount: Number(d.playCount || 0),
      IsFavorite: !!favoriteAtOf(rec.id),
      Played: !!d.played,
      LastPlayedDate: d.lastPlayed ? new Date(d.lastPlayed).toISOString() : undefined,
    },
  };
  if (song && serverUrl) {
    item.MediaSources = [mediaSource(rec, serverUrl, token)];
    item.Path = item.MediaSources[0].Path;
    item.Container = item.MediaSources[0].Container;
    item.MediaStreams = item.MediaSources[0].MediaStreams;
  }
  return item;
}
function containerOf(url) {
  const m = String(url || '').match(/\.(flac|mp3|m4a|aac|ogg|opus|wav|ape|mgg|mp4)(?:\?|#|$)/i);
  return m ? m[1].toLowerCase() : 'mp3';
}
function mediaSource(rec, serverUrl, token, resolved) {
  const url = serverUrl + '/emby/Audio/' + rec.id + '/stream' + (token ? '?api_key=' + encodeURIComponent(token) : '');
  const container = resolved ? containerOf(resolved.url) : (rec.container || 'mp3');
  return {
    Id: rec.id + '-src-0', ItemId: rec.id, Name: resolved?.name || '在线播放',
    Protocol: 'Http', Type: 'Default', Container: container, IsRemote: true,
    Path: url, DirectStreamUrl: url,
    SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
    IsInfiniteStream: false, RequiresOpening: false, RequiresClosing: false, RequiresLooping: false,
    RequiredHttpHeaders: {},
    MediaStreams: [{ Index: 0, Type: 'Audio', IsDefault: true, Codec: container, DisplayTitle: container.toUpperCase() }],
    DefaultAudioStreamIndex: 0,
  };
}

// ---------- 模块调用（带缓存） ----------
const { cache, inflight, cacheStats, pruneCache, cacheCat, cacheStat } = createCache();
let coverDiskStats = { count: 0, bytes: 0 }, coverStatsAt = 0, coverStatsRunning = false;
async function refreshCoverDiskStats() {
  if (coverStatsRunning) return;
  coverStatsRunning = true;
  try {
    let count = 0, bytes = 0;
    for (const f of await fs.promises.readdir(COVERS_DIR)) {
      if (f.endsWith('.tmp')) continue;
      try { const st = await fs.promises.stat(path.join(COVERS_DIR, f)); if (st.isFile()) { count++; bytes += st.size; } } catch { /* ignore */ }
    }
    coverDiskStats = { count, bytes }; coverStatsAt = Date.now();
  } catch { /* ignore */ } finally { coverStatsRunning = false; }
}
function cacheInfo() {
  // state 接口必须快速返回：封面目录统计走后台异步刷新（30s 缓存），不在请求里同步扫盘
  if (Date.now() - coverStatsAt > 30000) refreshCoverDiskStats();
  const cats = { list: { count: 0, bytes: 0 }, detail: { count: 0, bytes: 0 }, search: { count: 0, bytes: 0 }, cover: { count: coverDiskStats.count, bytes: coverDiskStats.bytes }, resource: { count: 0, bytes: 0 } };
  let bytes = coverDiskStats.bytes;
  for (const [k, v] of cache) { const b = v.bytes || 0; bytes += b; const c = cacheCat(k); cats[c].count++; cats[c].bytes += b; }
  for (const c of Object.keys(cats)) { cats[c].hits = cacheStats.byCat[c]?.hits || 0; cats[c].misses = cacheStats.byCat[c]?.misses || 0; }
  return { count: cache.size + coverDiskStats.count, bytes, hits: cacheStats.hits, misses: cacheStats.misses, cats };
}
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) {
    cacheStat(key, true);
    if (key.startsWith('res:') && preloadedIds.has(key.slice(4))) { preloadStats.hits++; preloadedIds.delete(key.slice(4)); savePreloadStats(); }
    return hit.value;
  }
  cacheStat(key, false);
  // 并发同 key 只跑一次：客户端多次 Range 探针不再重复触发慢取址
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const value = await fn();
    if (Array.isArray(value) && !value.length && !key.startsWith('res:')) return value;
    // 只估算大小，不对大列表做 JSON.stringify（同步 CPU 会卡事件循环）
    const bytes = Array.isArray(value) ? value.length * 512 : (value && typeof value === 'object' ? Object.keys(value).length * 256 : 128);
    cache.set(key, { at: Date.now(), exp: Date.now() + ttlMs, value, bytes });
    // 缓存条数封顶：浏览量大时旧条目按插入顺序淘汰，避免内存无限涨
    while (cache.size > 2000) cache.delete(cache.keys().next().value);
    return value;
  })();
  inflight.set(key, p);
  try { return await p; } finally { inflight.delete(key); }
}
const withTimeout = (p, ms, label) => Promise.race([
  p, new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' timeout ' + ms + 'ms')), ms)),
]);
function enabledModule(id) {
  if (config.modules[id]?.enabled === false) return null;
  const mod = modules[id];
  if (mod?.isPy && config.pySourcesEnabled === false) return null; // py 源总开关关：不跑 python
  return mod || null;
}
// 音乐分区分组（Emby 多库 / Subsonic musicFolder 共用）
function entryGroup(entryId) {
  if (classifyEntry(entryId) === 'playlist') return 'playlist';
  if (/chart|rank|hotsongs|txrow|kwrow|kgrow|mgrow|qsrow|adrow|ytrow|recrow/i.test(entryId)) return 'charts';
  if (/album|ampick|blrow|blhot|blcomp|blnew|blorig|blcover|blperf|blvocal|bllive|blmv|blcomm/i.test(entryId)) return 'platform';
  return 'genre';
}
function musicFolders() {
  // 动态生成：xiaen.music 由加密包异步加载，启动时算好的静态表会缺 58 个分区
  const MUSIC_FOLDERS = [
    ...musicEntries().map((e, i) => ({ id: i + 2, name: e.title, entryId: e.id })),
    { id: 1, name: '全部音乐', group: null },
  ];
  const combos = (config.comboLibraries || []).filter(c => comboCollectionType(c.entries || []) === 'music')
    .map(c => ({ id: 10000 + parseInt(sha(c.id).slice(0, 6), 16) % 80000, name: c.name, comboId: c.id }));
  const customs = Object.keys(config.customModules || {}).filter(id => modules[id]?.metadata?.contentType === 'music')
    .map(id => ({ id: 20000 + parseInt(sha(id).slice(0, 6), 16) % 70000, name: modules[id].metadata.title || id, customModuleId: id }));
  return [...MUSIC_FOLDERS, ...combos, ...customs];
}
// 库根目录：每个模块入口做成一个文件夹条目
function libraryRootItems(lib, userId) {
  const items = [];
  const pairs = lib.comboEntries
    ? lib.comboEntries.map(e => [e.moduleId, e.entryId])
    : lib.moduleIds.flatMap(mid => (enabledModule(mid)?.metadata.modules || []).map(e => [mid, e.id]));
  for (const [moduleId, entryIdWanted] of pairs) {
    const mod = enabledModule(moduleId);
    if (!mod) continue;
    for (const entry of mod.metadata.modules || []) {
      if (entry.id !== entryIdWanted) continue;
      if (entry.type === 'stream' || entry.type === 'subtitle' || /^(login|logout)-/.test(entry.id)) continue;
      if (lib.entryId && entry.id !== lib.entryId) continue;
      const id = 'rx-entry-' + sha(moduleId + '|' + entry.id);
      const icon = moduleIcon(moduleId);
      registry[id] = { ...(registry[id] || {}), id, moduleId, libraryId: lib.id, entryId: entry.id, parentId: lib.id, raw: { title: (lib.moduleIds.length > 1 ? mod.metadata.title.replace(/^xn·/, '') + ' · ' : '') + entry.title, coverUrl: (registry[id]?.raw?.coverUrl && registry[id].raw.coverUrl !== icon) ? registry[id].raw.coverUrl : icon } };
      items.push({
        Name: registry[id].raw.title, ServerId: SERVER_ID, Id: id, Type: 'Playlist',
        IsFolder: true, ParentId: lib.id, CollectionType: lib.collectionType,
        ChildCount: registry[id].childCount ?? 1, RecursiveItemCount: registry[id].childCount ?? 1,
        ImageTags: { Primary: sha(registry[id].raw.coverUrl || icon || id).slice(0, 12) },
        UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false },
      });
    }
  }
  saveRegistry();
  return items;
}
// Spotify 热门专辑兜底卡：嵌入页在飞牛网络全失败时模块返回空行，
// 先把固定名单的卡摆出来（点开详情仍现拉嵌入页，通了就有曲目）。
const SP_ALBUM_FALLBACK = [
  { title: '÷ (Deluxe)', link: 'spc:al:3T4tUhGYeRNVUGevb0wThu', mediaType: 'album', description: 'Ed Sheeran', coverUrl: 'https://image-cdn-fa.spotifycdn.com/image/ab67616d0000b273ba5db46f4b838ef6027e6f96' },
  { title: 'Midnights', link: 'spc:al:151w1FgRZfnKZA9FEcg9Z3', mediaType: 'album', description: 'Taylor Swift', coverUrl: 'https://image-cdn-ak.spotifycdn.com/image/ab67616d0000b273bb54dde68cd23e2a268ae0f5' },
  { title: 'HIT ME HARD AND SOFT', link: 'spc:al:7aJuG4TFXa2hmE4z1yxc3n', mediaType: 'album', description: 'Billie Eilish', coverUrl: 'https://image-cdn-fa.spotifycdn.com/image/ab67616d0000b27371d62ea7ea8a5be92d3c1f62' },
];
// Spotify 歌手/This Is 卡片封面补齐：嵌入页当时失败或模块旧缓存时卡片 coverUrl 为空，
    // 客户端就只剩模块图标占位。服务端按 spc: 链接现拉嵌入页解析封面
    // （coverArt/images/visualIdentity），固定名单另有兜底封面，拉不到也不占位。
const SP_COVER_FALLBACK = {
  'spc:ar:2elBjNSdBE2Y3f0j1mjrql': 'https://image-cdn-ak.spotifycdn.com/image/ab6761610000e5eb87fbbe9ed03fbb500595e720',
  'spc:ar:06HL4z0CvFAxyc27GXpf02': 'https://image-cdn-fa.spotifycdn.com/image/ab6761610000e5eb12184bdd29403de54cb9d9c7',
  'spc:ar:6eUKZXaKkcviH0Ku9w2n3V': 'https://image-cdn-fa.spotifycdn.com/image/ab6761610000e5ebd55c95ad400aed87da52daec',
  'spc:ar:0du5cEVh5yTK9QJze8zA0C': 'https://image-cdn-fa.spotifycdn.com/image/ab6761610000e5ebc7688aad1bf03986934d7e26',
  'spc:ar:4dpARuHxo51G3z768sgnrY': 'https://image-cdn-ak.spotifycdn.com/image/ab6761610000e5eb68f6e5892075d7f22615bd17',
  'spc:ar:6qqNVTkY8uBg9cP3Jd7DAH': 'https://image-cdn-fa.spotifycdn.com/image/ab6761610000e5eb4a21b4760d2ecb7b0dcdc8da',
  'spc:pl:37i9dQZF1DX5KpP2LN299J': 'https://i.scdn.co/image/ab67706f00000002fb24bccb89a4fbbd3fdf201b',
  'spc:pl:37i9dQZF1DWWxPM4nWdhyI': 'https://i.scdn.co/image/ab67706f00000002e6b2b9f345ec4f969552b15b',
  'spc:pl:37i9dQZF1DX6cg4h2PoN9y': 'https://i.scdn.co/image/ab67706f000000021e90d0ba15e76049f0d745ae',
};
const spCoverCache = new Map(); // link -> {cover, exp}
function spEntityCover(ent) {
  try {
    if (ent?.coverArt?.sources?.length) {
      const ss = ent.coverArt.sources.slice().sort((a, b) => (b.width || 0) - (a.width || 0));
      if (ss[0]?.url) return ss[0].url;
    }
    if (Array.isArray(ent?.images) && ent.images[0]?.url) return ent.images[0].url;
    const im = ent?.visualIdentity?.image;
    if (Array.isArray(im) && im.length) {
      const sorted = im.slice().sort((a, b) => (b.maxWidth || b.width || 0) - (a.maxWidth || a.width || 0));
      if (sorted[0]?.url) return sorted[0].url;
    }
  } catch { /* ignore */ }
  return '';
}
async function spCoverForLink(link) {
  const m = /^spc:(pl|ar|al):([A-Za-z0-9]+)$/.exec(String(link || ''));
  if (!m) return '';
  const hit = spCoverCache.get(link);
  if (hit && hit.exp > Date.now()) return hit.cover;
  const kind = m[1] === 'pl' ? 'playlist' : m[1] === 'ar' ? 'artist' : 'album';
  let cover = '';
  for (const host of ['embed.spotify.com', 'open.spotify.com']) {
    try {
      const r = await fetch(`https://${host}/embed/${kind}/${m[2]}`, {
        headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15' },
        signal: AbortSignal.timeout(6000), redirect: 'follow',
      });
      if (!r.ok) continue;
      const html = await r.text();
      const mm = html.match(/__NEXT_DATA__[^>]*>([\s\S]*?)<\/script>/);
      if (!mm) continue;
      const ent = JSON.parse(mm[1])?.props?.pageProps?.state?.data?.entity;
      cover = spEntityCover(ent);
      if (cover) break;
    } catch (e) { console.log('[sp-cover]', host, link, e.cause?.code || e.message); }
  }
  if (!cover) cover = SP_COVER_FALLBACK[link] || '';
  spCoverCache.set(link, { cover, exp: Date.now() + (cover ? 24 * 3600 * 1000 : 5 * 60 * 1000) });
  return cover;
}
async function enrichSpCovers(list) {
  const jobs = (Array.isArray(list) ? list : []).filter(raw => raw && /^spc:(pl|ar|al):/.test(String(raw.link || '')) && !posterOf(raw));
  await Promise.all(jobs.map(async raw => {
    const cover = await spCoverForLink(raw.link);
    if (cover) { raw.coverUrl = cover; raw.posterPath = cover; raw.detailPoster = cover; raw.backdropPath = cover; raw.avatar = cover; }
  }));
}

// Spotify 详情曲目兜底：飞牛家庭网络连不上 open/embed.spotify.com（DNS 污染/
// SNI 重置，同 workers.dev/GitHub），模块 loadDetail 拿不到嵌入页就回空，
// 卡片点开只有封面没歌。固定名单（歌手/This Is/热门专辑/榜单）改走
// iTunes 公开接口取曲目（Deezer 兜底），曲目链接用模块 ms: 身份链
// （p:'sp'，点播照旧五平台按歌名+歌手匹配全曲），不依赖 Spotify 域名。
const SP_KNOWN = {
  'spc:ar:2elBjNSdBE2Y3f0j1mjrql': { artist: '周杰伦', country: 'CN', limit: 10 },
  'spc:ar:06HL4z0CvFAxyc27GXpf02': { artist: 'Taylor Swift', limit: 10 },
  'spc:ar:6eUKZXaKkcviH0Ku9w2n3V': { artist: 'Ed Sheeran', limit: 10 },
  'spc:ar:0du5cEVh5yTK9QJze8zA0C': { artist: 'Bruno Mars', limit: 10 },
  'spc:ar:4dpARuHxo51G3z768sgnrY': { artist: 'Adele', limit: 10 },
  'spc:ar:6qqNVTkY8uBg9cP3Jd7DAH': { artist: 'Billie Eilish', limit: 10 },
  'spc:pl:37i9dQZF1DX5KpP2LN299J': { artist: 'Taylor Swift', limit: 50 },
  'spc:pl:37i9dQZF1DWWxPM4nWdhyI': { artist: 'Ed Sheeran', limit: 50 },
  'spc:pl:37i9dQZF1DX6cg4h2PoN9y': { artist: 'Billie Eilish', limit: 50 },
  'spc:al:3T4tUhGYeRNVUGevb0wThu': { artist: 'Ed Sheeran', album: '÷ (Deluxe)' },
  'spc:al:151w1FgRZfnKZA9FEcg9Z3': { artist: 'Taylor Swift', album: 'Midnights' },
  'spc:al:7aJuG4TFXa2hmE4z1yxc3n': { artist: 'Billie Eilish', album: 'HIT ME HARD AND SOFT' },
  'spc:pl:37i9dQZF1DXcBWIGoYBM5M': { chart: true },
  'spc:pl:37i9dQZEVXbMDoHDwVN2tF': { chart: true },
  'spc:pl:37i9dQZEVXbLRQDuF5jeBp': { chart: true },
  'spc:pl:37i9dQZF1DX4JAvHpjipBk': { chart: true },
};
// 固定名单静态曲目（iTunes 公开目录快照）：首点/重启后不依赖飞牛外网
// 预热，getAlbum 即时返回；后台仍刷新 iTunes/Deezer 缓存，命中新鲜缓存优先。
const SP_STATIC_TRACKS = {"spc:ar:2elBjNSdBE2Y3f0j1mjrql":[[536248195,"说了再见","周杰伦","跨时代",283,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/53/2d/dd/532dddf0-87d7-b9eb-7d8b-4eb194c84252/asset.jpg/600x600bb.jpg"],[536686969,"暗号 (Live)","周杰伦","The One 周杰伦演唱会",287,"https://is1-ssl.mzstatic.com/image/thumb/Features/v4/9b/80/a9/9b80a982-ee39-0f58-0f30-b24835fe51f9/V4HttpAssetRepositoryClient-ticket.ywyvojgp.jpg-6583450709107994272.jpg/600x600bb.jpg"],[536687032,"你怎么连话都说不清楚 (Live)","周杰伦","The One 周杰伦演唱会",246,"https://is1-ssl.mzstatic.com/image/thumb/Features/v4/9b/80/a9/9b80a982-ee39-0f58-0f30-b24835fe51f9/V4HttpAssetRepositoryClient-ticket.ywyvojgp.jpg-6583450709107994272.jpg/600x600bb.jpg"],[535754621,"你好吗","周杰伦","惊叹号",224,"https://is1-ssl.mzstatic.com/image/thumb/Music124/v4/84/c3/57/84c3574a-3032-59c9-4f0b-de8f943c94e1/asset.jpg/600x600bb.jpg"],[944321448,"听爸爸的话","周杰伦","哎呦, 不错哦",263,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/16/db/ff/16dbff09-0750-29b0-07b7-3fa44f8a556e/dj.nzqvfsza.jpg/600x600bb.jpg"],[1624591248,"屋顶","温岚 & 周杰伦","男女情歌对唱冠军全记录",321,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/87/9c/07/879c07c7-3bbb-6775-e018-4f273cd0aba2/888880614162.jpg/600x600bb.jpg"],[1601756394,"一笑而过 + 你的背包 (Live)","刘欢 & 周杰伦","中国新歌声第二季 第1期",167,"https://is1-ssl.mzstatic.com/image/thumb/Music126/v4/e7/b3/99/e7b39936-58bf-3078-4f38-0780ee5b035f/0047jGIX0ts8bA_1aakkF6EWXMe620i6QDm513.jpg/600x600bb.jpg"],[587743643,"梦想啓动","周杰伦","十二新作",205,"https://is1-ssl.mzstatic.com/image/thumb/Music124/v4/81/83/e6/8183e6c0-7137-7009-347e-326b53cb4a3b/2000x2000pix.jpg/600x600bb.jpg"],[1624001317,"花海","周杰伦","魔杰座",264,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/1b/63/9e/1b639e5b-f8ca-a6e1-8612-6396bc9ff0eb/4711448407424.jpg/600x600bb.jpg"],[536285264,"白色风车","周杰伦","依然范特西",273,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/6a/a3/8d/6aa38da9-3fc1-427c-59a7-fcd0cf21832d/JAY.jpg/600x600bb.jpg"]],"spc:ar:06HL4z0CvFAxyc27GXpf02":[[329757892,"Two Is Better Than One (feat. Taylor Swift)","BOYS LIKE GIRLS","Love Drunk (Bonus Track Version)",244,"https://is1-ssl.mzstatic.com/image/thumb/Music114/v4/c9/ee/12/c9ee12e7-8215-5d51-ce01-7be14e1a7e81/mzi.hhgorzwt.jpg/600x600bb.jpg"],[518748322,"Both of Us (feat. Taylor Swift)","B.o.B","Strange Clouds",216,"https://is1-ssl.mzstatic.com/image/thumb/Music/v4/9c/0e/34/9c0e340b-3eaa-b0a3-1628-d23dcaf36c5b/075679968951.jpg/600x600bb.jpg"],[1468058704,"You Need To Calm Down","Taylor Swift","Lover",171,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/49/3d/ab/493dab54-f920-9043-6181-80993b8116c9/19UMGIM53909.rgb.jpg/600x600bb.jpg"],[1468058173,"Lover","Taylor Swift","Lover",221,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/49/3d/ab/493dab54-f920-9043-6181-80993b8116c9/19UMGIM53909.rgb.jpg/600x600bb.jpg"],[1650841515,"Anti-Hero","Taylor Swift","Midnights (3am Edition)",201,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/59/13/5c/59135ccc-8425-415c-7f89-8aeada60088e/22UM1IM22440.rgb.jpg/600x600bb.jpg"],[1468058171,"Cruel Summer","Taylor Swift","Lover",178,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/49/3d/ab/493dab54-f920-9043-6181-80993b8116c9/19UMGIM53909.rgb.jpg/600x600bb.jpg"],[1468058706,"ME! (feat. Brendon Urie of Panic! At The Disco)","Taylor Swift","Lover",193,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/49/3d/ab/493dab54-f920-9043-6181-80993b8116c9/19UMGIM53909.rgb.jpg/600x600bb.jpg"],[1440936016,"Shake It Off","Taylor Swift","1989",219,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/89/4a/4a/894a4ab9-b0b0-9ea5-ca41-8da0b9b79453/14UMDIM03405.rgb.jpg/600x600bb.jpg"],[1370652656,"Babe (feat. Taylor Swift)","Sugarland","Bigger",215,"https://is1-ssl.mzstatic.com/image/thumb/Music124/v4/61/47/91/61479192-0df9-808c-e770-2cac803d08f1/00843930034574.rgb.jpg/600x600bb.jpg"],[1440934248,"...Ready For It?","Taylor Swift","reputation",208,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/eb/e6/06/ebe606da-e00f-82d3-47f3-b79904eed541/17UM1IM24651.rgb.jpg/600x600bb.jpg"]],"spc:ar:6eUKZXaKkcviH0Ku9w2n3V":[[858517200,"Thinking Out Loud","Ed Sheeran","x (Deluxe Edition)",282,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[1193701392,"Shape of You","Ed Sheeran","÷ (Deluxe)",234,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[448213995,"The A Team","Ed Sheeran","+ (Deluxe Version)",258,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[1193701400,"Perfect","Ed Sheeran","÷ (Deluxe)",263,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[858517166,"Don't","Ed Sheeran","x (Deluxe Edition)",220,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[858517165,"Sing","Ed Sheeran","x (Deluxe Edition)",235,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[858518134,"Thinking Out Loud","Ed Sheeran","x",282,"https://is1-ssl.mzstatic.com/image/thumb/Music2/v4/b0/75/ec/b075ec42-a102-cde1-132b-9cddbc0d3496/825646285891.jpg/600x600bb.jpg"],[448214023,"Lego House","Ed Sheeran","+ (Deluxe Version)",185,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[858517168,"Photograph","Ed Sheeran","x (Deluxe Edition)",259,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[1193701328,"Castle on the Hill","Ed Sheeran","÷ (Deluxe)",261,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"]],"spc:ar:0du5cEVh5yTK9QJze8zA0C":[[573962555,"When I Was Your Man","Bruno Mars","Unorthodox Jukebox",214,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/e0/a4/7c/e0a47c6f-005a-9f9f-ce29-8e858e2bcfcb/075679957283.jpg/600x600bb.jpg"],[938032045,"Uptown Funk (feat. Bruno Mars)","Mark Ronson","Uptown Funk (feat. Bruno Mars) - Single",271,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/96/24/d4/9624d446-3b95-af38-4b8c-d3087e6f962c/886444933049.jpg/600x600bb.jpg"],[573962551,"Locked Out of Heaven","Bruno Mars","Unorthodox Jukebox",233,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/e0/a4/7c/e0a47c6f-005a-9f9f-ce29-8e858e2bcfcb/075679957283.jpg/600x600bb.jpg"],[467980717,"It Will Rain","Bruno Mars","The Twilight Saga: Breaking Dawn, Pt. 1 (Original Motion Picture Soundtrack) [Deluxe Version]",258,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/f5/2e/83/f52e8357-9cf4-e644-c365-3c21839f85ac/mzi.staekbjw.jpg/600x600bb.jpg"],[943946671,"Uptown Funk (feat. Bruno Mars)","Mark Ronson","Uptown Special",270,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/7e/30/c5/7e30c572-aa47-5f7b-c6fd-42d50cd2c56d/886444959797.jpg/600x600bb.jpg"],[1161504024,"24K Magic","Bruno Mars","24K Magic",227,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/e3/47/a0/e347a0cc-87ce-5d05-d560-176c7d48f66e/075679904119.jpg/600x600bb.jpg"],[573962553,"Treasure","Bruno Mars","Unorthodox Jukebox",179,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/e0/a4/7c/e0a47c6f-005a-9f9f-ce29-8e858e2bcfcb/075679957283.jpg/600x600bb.jpg"],[1161504043,"That's What I Like","Bruno Mars","24K Magic",207,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/e3/47/a0/e347a0cc-87ce-5d05-d560-176c7d48f66e/075679904119.jpg/600x600bb.jpg"],[576655099,"Marry You","Bruno Mars","Doo-Wops & Hooligans",230,"https://is1-ssl.mzstatic.com/image/thumb/Music114/v4/52/b1/45/52b1452b-229e-78db-231b-7b43fa0077cc/075679956491.jpg/600x600bb.jpg"],[576655102,"Count on Me","Bruno Mars","Doo-Wops & Hooligans",197,"https://is1-ssl.mzstatic.com/image/thumb/Music114/v4/52/b1/45/52b1452b-229e-78db-231b-7b43fa0077cc/075679956491.jpg/600x600bb.jpg"]],"spc:ar:4dpARuHxo51G3z768sgnrY":[[566322365,"Skyfall","Adele","Skyfall - Single",286,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/b3/fe/cf/b3fecf76-0359-8e14-0651-4b101fc68a3f/886443673632.jpg/600x600bb.jpg"],[1590036021,"Easy On Me","Adele","30",225,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/73/6d/7c/736d7cfb-c79d-c9a9-4170-5e71d008dea1/886449666430.jpg/600x600bb.jpg"],[1544491233,"Rolling in the Deep","Adele","21",228,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/eb/ca/25/ebca2596-cd1e-b295-91a3-771c868d0a79/191404113868.png/600x600bb.jpg"],[1544494392,"Hello","Adele","25",296,"https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/08/8c/24/088c2405-2e33-801b-5c38-e967f2c01e69/191404113974.png/600x600bb.jpg"],[1544491988,"Set Fire to the Rain","Adele","21",243,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/eb/ca/25/ebca2596-cd1e-b295-91a3-771c868d0a79/191404113868.png/600x600bb.jpg"],[1544491998,"Someone Like You","Adele","21",285,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/eb/ca/25/ebca2596-cd1e-b295-91a3-771c868d0a79/191404113868.png/600x600bb.jpg"],[1545382976,"Make You Feel My Love","Adele","19",212,"https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/93/3b/dd/933bddde-bd73-0fd2-70f5-f4cf683c34f7/191404093863.png/600x600bb.jpg"],[1590036031,"Oh My God","Adele","30",225,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/73/6d/7c/736d7cfb-c79d-c9a9-4170-5e71d008dea1/886449666430.jpg/600x600bb.jpg"],[1544494407,"When We Were Young","Adele","25",291,"https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/08/8c/24/088c2405-2e33-801b-5c38-e967f2c01e69/191404113974.png/600x600bb.jpg"],[1544494722,"Water Under the Bridge","Adele","25",240,"https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/08/8c/24/088c2405-2e33-801b-5c38-e967f2c01e69/191404113974.png/600x600bb.jpg"]],"spc:ar:6qqNVTkY8uBg9cP3Jd7DAH":[[1450695739,"bad guy","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",194,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1369380479,"lovely","Billie Eilish & Khalid","lovely - Single",200,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/27/94/d4/2794d4fc-c3e2-2373-3e6c-dd82fd5aefe6/18UMGIM18200.rgb.jpg/600x600bb.jpg"],[1487502476,"everything i wanted","Billie Eilish","everything i wanted - Single",245,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/c5/6c/b1/c56cb16a-52c3-33b5-5189-6c65028001fb/19UM1IM00404.rgb.jpg/600x600bb.jpg"],[1450695872,"when the party's over","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",196,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1450695881,"bury a friend","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",193,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1440899467,"ocean eyes","Billie Eilish","dont smile at me",200,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/02/1d/30/021d3036-5503-3ed3-df00-882f2833a6ae/17UM1IM17026.rgb.jpg/600x600bb.jpg"],[1739659142,"BIRDS OF A FEATHER","Billie Eilish","HIT ME HARD AND SOFT",210,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1450695745,"you should see me in a crown","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",181,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1696819855,"What Was I Made For? (From The Motion Picture \"Barbie\")","Billie Eilish","What Was I Made For? (From The Motion Picture \"Barbie\") - Single",222,"https://is1-ssl.mzstatic.com/image/thumb/Music126/v4/7d/64/76/7d64761e-a9b3-6754-8ae1-b457338beead/23UMGIM77779.rgb.jpg/600x600bb.jpg"],[1564531202,"Happier Than Ever","Billie Eilish","Happier Than Ever",299,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/2d/f3/c9/2df3c9fd-e0eb-257c-c035-b04f05a66580/21UMGIM36691.rgb.jpg/600x600bb.jpg"]],"spc:pl:37i9dQZF1DX5KpP2LN299J":[[329757892,"Two Is Better Than One (feat. Taylor Swift)","BOYS LIKE GIRLS","Love Drunk (Bonus Track Version)",244,"https://is1-ssl.mzstatic.com/image/thumb/Music114/v4/c9/ee/12/c9ee12e7-8215-5d51-ce01-7be14e1a7e81/mzi.hhgorzwt.jpg/600x600bb.jpg"],[518748322,"Both of Us (feat. Taylor Swift)","B.o.B","Strange Clouds",216,"https://is1-ssl.mzstatic.com/image/thumb/Music/v4/9c/0e/34/9c0e340b-3eaa-b0a3-1628-d23dcaf36c5b/075679968951.jpg/600x600bb.jpg"],[1468058704,"You Need To Calm Down","Taylor Swift","Lover",171,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/49/3d/ab/493dab54-f920-9043-6181-80993b8116c9/19UMGIM53909.rgb.jpg/600x600bb.jpg"],[1468058173,"Lover","Taylor Swift","Lover",221,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/49/3d/ab/493dab54-f920-9043-6181-80993b8116c9/19UMGIM53909.rgb.jpg/600x600bb.jpg"],[1650841515,"Anti-Hero","Taylor Swift","Midnights (3am Edition)",201,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/59/13/5c/59135ccc-8425-415c-7f89-8aeada60088e/22UM1IM22440.rgb.jpg/600x600bb.jpg"],[1468058171,"Cruel Summer","Taylor Swift","Lover",178,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/49/3d/ab/493dab54-f920-9043-6181-80993b8116c9/19UMGIM53909.rgb.jpg/600x600bb.jpg"],[1468058706,"ME! (feat. Brendon Urie of Panic! At The Disco)","Taylor Swift","Lover",193,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/49/3d/ab/493dab54-f920-9043-6181-80993b8116c9/19UMGIM53909.rgb.jpg/600x600bb.jpg"],[1440936016,"Shake It Off","Taylor Swift","1989",219,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/89/4a/4a/894a4ab9-b0b0-9ea5-ca41-8da0b9b79453/14UMDIM03405.rgb.jpg/600x600bb.jpg"],[1370652656,"Babe (feat. Taylor Swift)","Sugarland","Bigger",215,"https://is1-ssl.mzstatic.com/image/thumb/Music124/v4/61/47/91/61479192-0df9-808c-e770-2cac803d08f1/00843930034574.rgb.jpg/600x600bb.jpg"],[1440934248,"...Ready For It?","Taylor Swift","reputation",208,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/eb/e6/06/ebe606da-e00f-82d3-47f3-b79904eed541/17UM1IM24651.rgb.jpg/600x600bb.jpg"],[1440920610,"Never Grow Up","Taylor Swift","Speak Now",290,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/d4/23/57/d423579f-24f7-5c82-ed10-fbfd21ceef25/10UMDIM00487.rgb.jpg/600x600bb.jpg"],[1544268298,"willow","Taylor Swift","evermore",215,"https://is1-ssl.mzstatic.com/image/thumb/Music124/v4/bd/dd/54/bddd543b-4e0f-007b-1398-5fef90b963c3/20UM1IM14847.rgb.jpg/600x600bb.jpg"],[1440934255,"Look What You Made Me Do","Taylor Swift","reputation",212,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/eb/e6/06/ebe606da-e00f-82d3-47f3-b79904eed541/17UM1IM24651.rgb.jpg/600x600bb.jpg"],[1552791427,"Love Story (Taylor’s Version)","Taylor Swift","Fearless (Taylor's Version)",236,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/c3/d0/1c/c3d01c88-73e7-187e-fd62-e1744de979a6/21UMGIM09915.rgb.jpg/600x600bb.jpg"],[1650841738,"Karma","Taylor Swift","Midnights (3am Edition)",205,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/59/13/5c/59135ccc-8425-415c-7f89-8aeada60088e/22UM1IM22440.rgb.jpg/600x600bb.jpg"],[1440935808,"Blank Space","Taylor Swift","1989",232,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/89/4a/4a/894a4ab9-b0b0-9ea5-ca41-8da0b9b79453/14UMDIM03405.rgb.jpg/600x600bb.jpg"],[1468058177,"The Archer","Taylor Swift","Lover",211,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/49/3d/ab/493dab54-f920-9043-6181-80993b8116c9/19UMGIM53909.rgb.jpg/600x600bb.jpg"],[1468058176,"The Man","Taylor Swift","Lover",190,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/49/3d/ab/493dab54-f920-9043-6181-80993b8116c9/19UMGIM53909.rgb.jpg/600x600bb.jpg"],[1440934254,"Delicate","Taylor Swift","reputation",232,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/eb/e6/06/ebe606da-e00f-82d3-47f3-b79904eed541/17UM1IM24651.rgb.jpg/600x600bb.jpg"],[1524801587,"exile (feat. Bon Iver)","Taylor Swift","folklore",286,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/ca/f3/67/caf367a5-2cf6-6b2e-a891-97dc57b19f08/20UMGIM64216.rgb.jpg/600x600bb.jpg"],[325306634,"Two Is Better Than One (feat. Taylor Swift)","BOYS LIKE GIRLS","Love Drunk",243,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/f2/50/5e/f2505efe-81f8-9e85-b5be-e8da1397d768/884977194258.jpg/600x600bb.jpg"],[1552791558,"You Belong With Me (Taylor’s Version)","Taylor Swift","Fearless (Taylor's Version)",231,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/c3/d0/1c/c3d01c88-73e7-187e-fd62-e1744de979a6/21UMGIM09915.rgb.jpg/600x600bb.jpg"],[1742057775,"Fortnight (feat. Post Malone)","Taylor Swift","THE TORTURED POETS DEPARTMENT: THE ANTHOLOGY",229,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/a4/86/59/a486593a-53c9-1c2a-5122-8f25339f7359/24UMGIM44778.rgb.jpg/600x600bb.jpg"],[1440936036,"Wildest Dreams","Taylor Swift","1989",220,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/89/4a/4a/894a4ab9-b0b0-9ea5-ca41-8da0b9b79453/14UMDIM03405.rgb.jpg/600x600bb.jpg"],[1440924808,"Love Story","Taylor Swift","Fearless",235,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/cb/6e/a7/cb6ea70a-6cb8-89a0-4da7-91e2d04a7bba/08PNDIM05386.rgb.jpg/600x600bb.jpg"],[1440935812,"Style","Taylor Swift","1989",231,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/89/4a/4a/894a4ab9-b0b0-9ea5-ca41-8da0b9b79453/14UMDIM03405.rgb.jpg/600x600bb.jpg"],[1440934252,"Don’t Blame Me","Taylor Swift","reputation",236,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/eb/e6/06/ebe606da-e00f-82d3-47f3-b79904eed541/17UM1IM24651.rgb.jpg/600x600bb.jpg"],[1524801580,"cardigan","Taylor Swift","folklore",240,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/ca/f3/67/caf367a5-2cf6-6b2e-a891-97dc57b19f08/20UMGIM64216.rgb.jpg/600x600bb.jpg"],[1440936028,"Bad Blood","Taylor Swift","1989",212,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/89/4a/4a/894a4ab9-b0b0-9ea5-ca41-8da0b9b79453/14UMDIM03405.rgb.jpg/600x600bb.jpg"],[1490369895,"Christmas Tree Farm","Taylor Swift","Christmas Tree Farm - Single",228,"https://is1-ssl.mzstatic.com/image/thumb/Music126/v4/ca/55/5a/ca555a0e-c360-26e6-437d-098b0089482a/19UM1IM09492.rgb.jpg/600x600bb.jpg"],[1650841513,"Lavender Haze","Taylor Swift","Midnights (3am Edition)",202,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/59/13/5c/59135ccc-8425-415c-7f89-8aeada60088e/22UM1IM22440.rgb.jpg/600x600bb.jpg"],[1440925035,"You Belong With Me","Taylor Swift","Fearless",231,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/cb/6e/a7/cb6ea70a-6cb8-89a0-4da7-91e2d04a7bba/08PNDIM05386.rgb.jpg/600x600bb.jpg"],[1440914010,"Our Song","Taylor Swift","Taylor Swift (Bonus Track Version)",201,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/be/e1/48/bee148d6-d16c-d8f7-0173-d6cf6d684aa1/08PNDIM00678.rgb.jpg/600x600bb.jpg"],[1440935349,"I Knew You Were Trouble","Taylor Swift","Red",220,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/25/0d/7e/250d7e42-3a2f-19ac-f865-f1e04a4a1f97/12UMDIM01007.rgb.jpg/600x600bb.jpg"],[1589139591,"All Too Well (Taylor's Version)","Taylor Swift","Red (Taylor's Version)",329,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/e1/b1/04/e1b10422-f39c-a8c7-195b-ebdb8c05489c/21UM1IM25046.rgb.jpg/600x600bb.jpg"],[1552792305,"Mr. Perfectly Fine (Taylor’s Version) [From The Vault]","Taylor Swift","Fearless (Taylor's Version)",278,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/c3/d0/1c/c3d01c88-73e7-187e-fd62-e1744de979a6/21UMGIM09915.rgb.jpg/600x600bb.jpg"],[1650841748,"Bigger Than The Whole Sky","Taylor Swift","Midnights (3am Edition)",219,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/59/13/5c/59135ccc-8425-415c-7f89-8aeada60088e/22UM1IM22440.rgb.jpg/600x600bb.jpg"],[1468058181,"Paper Rings","Taylor Swift","Lover",222,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/49/3d/ab/493dab54-f920-9043-6181-80993b8116c9/19UMGIM53909.rgb.jpg/600x600bb.jpg"],[1524801944,"august","Taylor Swift","folklore",262,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/ca/f3/67/caf367a5-2cf6-6b2e-a891-97dc57b19f08/20UMGIM64216.rgb.jpg/600x600bb.jpg"],[1838810951,"The Fate of Ophelia","Taylor Swift","The Life of a Showgirl",226,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/58/8f/a9/588fa9a2-7cc5-f02c-9ce6-c986e0dc1c15/25UM1IM19577.rgb.jpg/600x600bb.jpg"],[1718576584,"You’re Losing Me (From The Vault)","Taylor Swift","You're Losing Me (From The Vault) - Single",278,"https://is1-ssl.mzstatic.com/image/thumb/Music126/v4/d8/a2/e6/d8a2e6ad-e7e3-b28c-38b4-e699bb2921ae/23UM1IM57610.rgb.jpg/600x600bb.jpg"],[1440920614,"Enchanted","Taylor Swift","Speak Now",352,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/d4/23/57/d423579f-24f7-5c82-ed10-fbfd21ceef25/10UMDIM00487.rgb.jpg/600x600bb.jpg"],[1650841735,"Bejeweled","Taylor Swift","Midnights (3am Edition)",194,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/59/13/5c/59135ccc-8425-415c-7f89-8aeada60088e/22UM1IM22440.rgb.jpg/600x600bb.jpg"],[1524801274,"the 1","Taylor Swift","folklore",210,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/ca/f3/67/caf367a5-2cf6-6b2e-a891-97dc57b19f08/20UMGIM64216.rgb.jpg/600x600bb.jpg"],[1487757229,"Lover (Remix) [feat. Shawn Mendes]","Taylor Swift","Lover (Remix) [feat. Shawn Mendes] - Single",221,"https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/66/80/16/6680164a-5dd7-1da5-d1d0-63763fb2e4b2/19UM1IM02940.rgb.jpg/600x600bb.jpg"],[6814997425,"Patient Zero","Taylor Swift","The Life of a Showgirl: The Encore",226,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/a0/dd/fd/a0ddfd72-ee9e-f046-6466-a5dbefc696fa/26UM1IM21436.rgb.jpg/600x600bb.jpg"],[6775527443,"I Knew It, I Knew You (From \"Toy Story 5\")","Taylor Swift","I Knew It, I Knew You (From \"Toy Story 5\") - Single",178,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/34/35/6c/34356cb4-bd0b-3bac-b118-1a6d7264dc64/26UMGIM69942.rgb.jpg/600x600bb.jpg"],[1689132079,"Hits Different","Taylor Swift","Midnights (The Til Dawn Edition)",234,"https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/a6/85/b9/a685b9f8-dad3-2ed7-58b2-ab7f64304505/23UMGIM58157.rgb.jpg/600x600bb.jpg"],[1589139593,"22 (Taylor's Version)","Taylor Swift","Red (Taylor's Version)",231,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/e1/b1/04/e1b10422-f39c-a8c7-195b-ebdb8c05489c/21UM1IM25046.rgb.jpg/600x600bb.jpg"],[1440935562,"22","Taylor Swift","Red",232,"https://is1-ssl.mzstatic.com/image/thumb/Music221/v4/25/0d/7e/250d7e42-3a2f-19ac-f865-f1e04a4a1f97/12UMDIM01007.rgb.jpg/600x600bb.jpg"]],"spc:pl:37i9dQZF1DWWxPM4nWdhyI":[[858517200,"Thinking Out Loud","Ed Sheeran","x (Deluxe Edition)",282,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[1193701392,"Shape of You","Ed Sheeran","÷ (Deluxe)",234,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[448213995,"The A Team","Ed Sheeran","+ (Deluxe Version)",258,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[1193701400,"Perfect","Ed Sheeran","÷ (Deluxe)",263,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[858517166,"Don't","Ed Sheeran","x (Deluxe Edition)",220,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[858517165,"Sing","Ed Sheeran","x (Deluxe Edition)",235,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[858518134,"Thinking Out Loud","Ed Sheeran","x",282,"https://is1-ssl.mzstatic.com/image/thumb/Music2/v4/b0/75/ec/b075ec42-a102-cde1-132b-9cddbc0d3496/825646285891.jpg/600x600bb.jpg"],[448214023,"Lego House","Ed Sheeran","+ (Deluxe Version)",185,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[858517168,"Photograph","Ed Sheeran","x (Deluxe Edition)",259,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[1193701328,"Castle on the Hill","Ed Sheeran","÷ (Deluxe)",261,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[448214026,"Give Me Love","Ed Sheeran","+ (Deluxe Version)",526,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[858518129,"Photograph","Ed Sheeran","x",259,"https://is1-ssl.mzstatic.com/image/thumb/Music2/v4/b0/75/ec/b075ec42-a102-cde1-132b-9cddbc0d3496/825646285891.jpg/600x600bb.jpg"],[1581087034,"Shivers","Ed Sheeran","=",208,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/c5/d8/c6/c5d8c675-63e3-6632-33db-2401eabe574d/190296491412.jpg/600x600bb.jpg"],[448214025,"Kiss Me","Ed Sheeran","+ (Deluxe Version)",281,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[1571330212,"Bad Habits","Ed Sheeran","Bad Habits - Single",231,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/63/45/cc/6345cc98-aa83-ad6e-e3c9-1a36ff9838a4/190296614316.jpg/600x600bb.jpg"],[1464549844,"I Don't Care","Ed Sheeran & Justin Bieber","No.6 Collaborations Project",220,"https://is1-ssl.mzstatic.com/image/thumb/Music123/v4/ba/e2/2a/bae22a5e-c878-da64-0ecc-4a3584a1a139/190295411411.jpg/600x600bb.jpg"],[1193701436,"Galway Girl","Ed Sheeran","÷ (Deluxe)",171,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1318665245,"Perfect Duet (with Beyoncé)","Ed Sheeran","Perfect Duet (with Beyoncé) - Single",260,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/6f/24/35/6f2435c0-bd47-5882-8211-c4bab6661841/190295694975.jpg/600x600bb.jpg"],[1323177389,"Perfect Symphony","Ed Sheeran & Andrea Bocelli","Perfect Symphony - Single",265,"https://is1-ssl.mzstatic.com/image/thumb/Music114/v4/b1/5b/eb/b15beba6-aaae-ca18-e061-c0e2e2464a93/190295690922.jpg/600x600bb.jpg"],[448213998,"Drunk","Ed Sheeran","+ (Deluxe Version)",200,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[858518126,"Don't","Ed Sheeran","x",220,"https://is1-ssl.mzstatic.com/image/thumb/Music2/v4/b0/75/ec/b075ec42-a102-cde1-132b-9cddbc0d3496/825646285891.jpg/600x600bb.jpg"],[855630929,"All of the Stars (Soundtrack Version)","Ed Sheeran","The Fault In Our Stars (Music From the Motion Picture)",235,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/cd/03/77/cd03777e-4456-002a-7e40-a5e1c5427160/075679940889.jpg/600x600bb.jpg"],[1193701511,"Supermarket Flowers","Ed Sheeran","÷ (Deluxe)",221,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1464549657,"Beautiful People (feat. Khalid)","Ed Sheeran","No.6 Collaborations Project",198,"https://is1-ssl.mzstatic.com/image/thumb/Music123/v4/ba/e2/2a/bae22a5e-c878-da64-0ecc-4a3584a1a139/190295411411.jpg/600x600bb.jpg"],[1193701329,"Dive","Ed Sheeran","÷ (Deluxe)",238,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701439,"Happier","Ed Sheeran","÷ (Deluxe)",208,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[858517121,"One","Ed Sheeran","x (Deluxe Edition)",253,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[1193701449,"How Would You Feel (Paean)","Ed Sheeran","÷ (Deluxe)",281,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[858517201,"Afire Love","Ed Sheeran","x (Deluxe Edition)",314,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[721844019,"Old School Love (feat. Ed Sheeran)","Lupe Fiasco","Old School Love (feat. Ed Sheeran) - Single",274,"https://is1-ssl.mzstatic.com/image/thumb/Music114/v4/e3/8d/f8/e38df857-6e74-2c9c-ae8e-102c04db67eb/075679947109.jpg/600x600bb.jpg"],[858517169,"Bloodstream","Ed Sheeran","x (Deluxe Edition)",300,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[1193700767,"Shape of You","Ed Sheeran","÷",234,"https://is1-ssl.mzstatic.com/image/thumb/Music111/v4/2d/1c/4f/2d1c4fd7-018c-0529-693b-c67fea53b698/190295851286.jpg/600x600bb.jpg"],[448214086,"The a Team","Ed Sheeran","+",258,"https://is1-ssl.mzstatic.com/image/thumb/Features124/v4/79/76/83/797683fd-dc59-e8a3-68be-fa4799485066/contsched.ptkgkexz.jpg/600x600bb.jpg"],[1193700769,"Perfect","Ed Sheeran","÷",263,"https://is1-ssl.mzstatic.com/image/thumb/Music111/v4/2d/1c/4f/2d1c4fd7-018c-0529-693b-c67fea53b698/190295851286.jpg/600x600bb.jpg"],[1610834871,"Bam Bam (feat. Ed Sheeran)","Camila Cabello","Familia",206,"https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/b7/e3/2f/b7e32fd7-7ca3-edf6-7df8-861bfcfd6f9a/886449526772.jpg/600x600bb.jpg"],[448214018,"Small Bump","Ed Sheeran","+ (Deluxe Version)",259,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[448214028,"Little Bird (Bonus Track)","Ed Sheeran","+ (Deluxe Version)",225,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[1581087532,"Bad Habits","Ed Sheeran","=",231,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/c5/d8/c6/c5d8c675-63e3-6632-33db-2401eabe574d/190296491412.jpg/600x600bb.jpg"],[448214024,"You Need Me, I Don't Need You","Ed Sheeran","+ (Deluxe Version)",220,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[858517170,"Tenerife Sea","Ed Sheeran","x (Deluxe Edition)",241,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[1464550166,"BLOW","Ed Sheeran, Chris Stapleton & Bruno Mars","No.6 Collaborations Project",209,"https://is1-ssl.mzstatic.com/image/thumb/Music123/v4/ba/e2/2a/bae22a5e-c878-da64-0ecc-4a3584a1a139/190295411411.jpg/600x600bb.jpg"],[858517158,"I'm a Mess","Ed Sheeran","x (Deluxe Edition)",245,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[1464549675,"South of the Border (feat. Camila Cabello & Cardi B)","Ed Sheeran","No.6 Collaborations Project",204,"https://is1-ssl.mzstatic.com/image/thumb/Music123/v4/ba/e2/2a/bae22a5e-c878-da64-0ecc-4a3584a1a139/190295411411.jpg/600x600bb.jpg"],[448214011,"Wake Me Up","Ed Sheeran","+ (Deluxe Version)",230,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[858517199,"The Man","Ed Sheeran","x (Deluxe Edition)",250,"https://is1-ssl.mzstatic.com/image/thumb/Features125/v4/a7/7b/92/a77b92fc-d331-dd1b-8772-80597dc51fd0/dj.xllwtvne.jpg/600x600bb.jpg"],[448214027,"Autumn Leaves (Bonus Track)","Ed Sheeran","+ (Deluxe Version)",201,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[448214094,"Lego House","Ed Sheeran","+",185,"https://is1-ssl.mzstatic.com/image/thumb/Features124/v4/79/76/83/797683fd-dc59-e8a3-68be-fa4799485066/contsched.ptkgkexz.jpg/600x600bb.jpg"],[448214000,"U.N.I.","Ed Sheeran","+ (Deluxe Version)",229,"https://is1-ssl.mzstatic.com/image/thumb/Features115/v4/65/fb/84/65fb8432-f539-d67d-0670-b1358d16e5af/contsched.zkbwdtfj.jpg/600x600bb.jpg"],[1545341251,"Afterglow","Ed Sheeran","Afterglow - Single",185,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/c7/de/9d/c7de9dd4-a44c-59a6-0c5f-ac5aba2daf9a/190295046828.jpg/600x600bb.jpg"],[1597450885,"Merry Christmas","Ed Sheeran & Elton John","Merry Christmas - Single",209,"https://is1-ssl.mzstatic.com/image/thumb/Music126/v4/f4/22/23/f42223bc-9636-239d-83ba-95313f0c3f8a/190296347870.jpg/600x600bb.jpg"]],"spc:pl:37i9dQZF1DX6cg4h2PoN9y":[[1450695739,"bad guy","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",194,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1369380479,"lovely","Billie Eilish & Khalid","lovely - Single",200,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/27/94/d4/2794d4fc-c3e2-2373-3e6c-dd82fd5aefe6/18UMGIM18200.rgb.jpg/600x600bb.jpg"],[1487502476,"everything i wanted","Billie Eilish","everything i wanted - Single",245,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/c5/6c/b1/c56cb16a-52c3-33b5-5189-6c65028001fb/19UM1IM00404.rgb.jpg/600x600bb.jpg"],[1450695872,"when the party's over","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",196,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1450695881,"bury a friend","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",193,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1440899467,"ocean eyes","Billie Eilish","dont smile at me",200,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/02/1d/30/021d3036-5503-3ed3-df00-882f2833a6ae/17UM1IM17026.rgb.jpg/600x600bb.jpg"],[1739659142,"BIRDS OF A FEATHER","Billie Eilish","HIT ME HARD AND SOFT",210,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1450695745,"you should see me in a crown","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",181,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1696819855,"What Was I Made For? (From The Motion Picture \"Barbie\")","Billie Eilish","What Was I Made For? (From The Motion Picture \"Barbie\") - Single",222,"https://is1-ssl.mzstatic.com/image/thumb/Music126/v4/7d/64/76/7d64761e-a9b3-6754-8ae1-b457338beead/23UMGIM77779.rgb.jpg/600x600bb.jpg"],[1564531202,"Happier Than Ever","Billie Eilish","Happier Than Ever",299,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/2d/f3/c9/2df3c9fd-e0eb-257c-c035-b04f05a66580/21UMGIM36691.rgb.jpg/600x600bb.jpg"],[1498647654,"No Time To Die","Billie Eilish","No Time To Die - Single",242,"https://is1-ssl.mzstatic.com/image/thumb/Music124/v4/05/68/41/0568414d-c25e-2ffe-2577-960fcc09308f/20UMGIM09330.rgb.jpg/600x600bb.jpg"],[1539499186,"Therefore I Am","Billie Eilish","Therefore I Am - Single",174,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/1b/5b/e5/1b5be5d1-1dbf-0188-3685-58b10290bc28/20UMGIM99589.rgb.jpg/600x600bb.jpg"],[1450695867,"all the good girls go to hell","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",169,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1450695895,"i love you","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",292,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1689239800,"What Was I Made For?","Billie Eilish","Barbie The Album",222,"https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/c0/54/97/c05497aa-c19f-bf4f-de29-71edf30fbefb/075679688767.jpg/600x600bb.jpg"],[1450695871,"wish you were gay","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",222,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1564531181,"Therefore I Am","Billie Eilish","Happier Than Ever",174,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/2d/f3/c9/2df3c9fd-e0eb-257c-c035-b04f05a66580/21UMGIM36691.rgb.jpg/600x600bb.jpg"],[1472563571,"bad guy","Billie Eilish & Justin Bieber","bad guy - Single",195,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/18/fd/ea/18fdeacc-c1fa-bfa4-50fa-1711382a6dc5/19UMGIM61861.rgb.jpg/600x600bb.jpg"],[1362274278,"bitches broken hearts","Billie Eilish","bitches broken hearts - Single",176,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/3d/0c/61/3d0c6148-afbd-0b78-218f-14001fb6ea57/18UMGIM16412.rgb.jpg/600x600bb.jpg"],[1440899127,"idontwannabeyouanymore","Billie Eilish","dont smile at me",204,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/02/1d/30/021d3036-5503-3ed3-df00-882f2833a6ae/17UM1IM17026.rgb.jpg/600x600bb.jpg"],[1450695877,"my strange addiction","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",180,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1440899447,"bellyache","Billie Eilish","dont smile at me",179,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/02/1d/30/021d3036-5503-3ed3-df00-882f2833a6ae/17UM1IM17026.rgb.jpg/600x600bb.jpg"],[1564531177,"NDA","Billie Eilish","Happier Than Ever",196,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/2d/f3/c9/2df3c9fd-e0eb-257c-c035-b04f05a66580/21UMGIM36691.rgb.jpg/600x600bb.jpg"],[1442107933,"come out and play","Billie Eilish","come out and play - Single",210,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/35/d8/0e/35d80e0e-f805-b243-7faa-a1fa26e91454/18UMGIM74940.rgb.jpg/600x600bb.jpg"],[1564531176,"Your Power","Billie Eilish","Happier Than Ever",246,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/2d/f3/c9/2df3c9fd-e0eb-257c-c035-b04f05a66580/21UMGIM36691.rgb.jpg/600x600bb.jpg"],[1440899117,"COPYCAT","Billie Eilish","dont smile at me",193,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/02/1d/30/021d3036-5503-3ed3-df00-882f2833a6ae/17UM1IM17026.rgb.jpg/600x600bb.jpg"],[1564530954,"Lost Cause","Billie Eilish","Happier Than Ever",212,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/2d/f3/c9/2df3c9fd-e0eb-257c-c035-b04f05a66580/21UMGIM36691.rgb.jpg/600x600bb.jpg"],[1525322443,"my future","Billie Eilish","my future - Single",208,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/95/2c/d0/952cd06e-20c3-ff4a-c1ff-cac71a50428e/20UMGIM51645.rgb.jpg/600x600bb.jpg"],[1739659144,"WILDFLOWER","Billie Eilish","HIT ME HARD AND SOFT",261,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1739659140,"LUNCH","Billie Eilish","HIT ME HARD AND SOFT",180,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1564530943,"my future","Billie Eilish","Happier Than Ever",210,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/2d/f3/c9/2df3c9fd-e0eb-257c-c035-b04f05a66580/21UMGIM36691.rgb.jpg/600x600bb.jpg"],[1450695884,"ilomilo","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",156,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1450695742,"xanny","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",244,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1450695888,"listen before i go","Billie Eilish","WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?",243,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/1a/37/d1/1a37d1b1-8508-54f2-f541-bf4e437dda76/19UMGIM05028.rgb.jpg/600x600bb.jpg"],[1440881181,"Bored","Billie Eilish","13 Reasons Why (A Netflix Original Series Soundtrack)",181,"https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/85/be/22/85be22e4-b915-5318-847b-cc438fa8e535/17UMGIM86543.rgb.jpg/600x600bb.jpg"],[1444890132,"Six Feet Under","Billie Eilish","Six Feet Under - Single",190,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/5b/c3/5f/5bc35f2a-4a4e-5225-0e08-720e7fb41ca5/16UMGIM77509.rgb.jpg/600x600bb.jpg"],[1440894525,"Ocean Eyes (Astronomyy Remix)","Billie Eilish","Ocean Eyes (The Remixes) - EP",296,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/44/cc/5d/44cc5dd2-b4f4-cf8c-140a-9d977d290cd2/00602557422078.rgb.jpg/600x600bb.jpg"],[1381916691,"lovely","Billie Eilish & Khalid","13 Reasons Why (Season 2)",202,"https://is1-ssl.mzstatic.com/image/thumb/Music126/v4/9b/8a/fb/9b8afb81-03ad-975a-a2d8-93533fb7dd67/18UMGIM26534.rgb.jpg/600x600bb.jpg"],[1440899606,"hostage","Billie Eilish","dont smile at me",229,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/02/1d/30/021d3036-5503-3ed3-df00-882f2833a6ae/17UM1IM17026.rgb.jpg/600x600bb.jpg"],[1440899130,"my boy","Billie Eilish","dont smile at me",171,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/02/1d/30/021d3036-5503-3ed3-df00-882f2833a6ae/17UM1IM17026.rgb.jpg/600x600bb.jpg"],[1448440127,"WHEN I WAS OLDER (Music Inspired by the Film \"ROMA\")","Billie Eilish","WHEN I WAS OLDER (Music Inspired by the Film \"ROMA\") - Single",271,"https://is1-ssl.mzstatic.com/image/thumb/Music114/v4/01/b4/32/01b43272-6ac7-62af-20c2-93bfed5abd64/00602577427299.rgb.jpg/600x600bb.jpg"],[1635388718,"TV","Billie Eilish","Guitar Songs - Single",281,"https://is1-ssl.mzstatic.com/image/thumb/Music112/v4/98/97/b2/9897b250-e07c-06d9-6d60-c72f74084dff/22UMGIM77990.rgb.jpg/600x600bb.jpg"],[1564530941,"Billie Bossa Nova","Billie Eilish","Happier Than Ever",197,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/2d/f3/c9/2df3c9fd-e0eb-257c-c035-b04f05a66580/21UMGIM36691.rgb.jpg/600x600bb.jpg"],[1739659141,"CHIHIRO","Billie Eilish","HIT ME HARD AND SOFT",303,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1440899134,"watch","Billie Eilish","dont smile at me",178,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/02/1d/30/021d3036-5503-3ed3-df00-882f2833a6ae/17UM1IM17026.rgb.jpg/600x600bb.jpg"],[1739659278,"BLUE","Billie Eilish","HIT ME HARD AND SOFT",343,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1760420750,"Guess featuring Billie Eilish","Charli xcx & Billie Eilish","Guess featuring Billie Eilish - Single",143,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/2c/a7/a2/2ca7a20f-13aa-81ac-9423-a09147acab76/075679636072.jpg/600x600bb.jpg"],[1564530949,"Oxytocin","Billie Eilish","Happier Than Ever",210,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/2d/f3/c9/2df3c9fd-e0eb-257c-c035-b04f05a66580/21UMGIM36691.rgb.jpg/600x600bb.jpg"],[1584261876,"Happier Than Ever (Edit)","Billie Eilish","Happier Than Ever (Edit) - Single",151,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/98/ae/d1/98aed10c-b8dc-8e27-7e88-935cf0ff5acb/21UMGIM36691.rgb.jpg/600x600bb.jpg"],[1564530710,"Happier Than Ever","Billie Eilish","Happier Than Ever",299,"https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/02/b7/6d/02b76dd3-4006-bc65-9f33-33b70a95222a/21UMGIM36684.rgb.jpg/600x600bb.jpg"]],"spc:al:3T4tUhGYeRNVUGevb0wThu":[[1193701326,"Eraser","Ed Sheeran","÷ (Deluxe)",228,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701328,"Castle on the Hill","Ed Sheeran","÷ (Deluxe)",261,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701329,"Dive","Ed Sheeran","÷ (Deluxe)",238,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701392,"Shape of You","Ed Sheeran","÷ (Deluxe)",234,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701400,"Perfect","Ed Sheeran","÷ (Deluxe)",263,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701436,"Galway Girl","Ed Sheeran","÷ (Deluxe)",171,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701439,"Happier","Ed Sheeran","÷ (Deluxe)",208,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701440,"New Man","Ed Sheeran","÷ (Deluxe)",189,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701441,"Hearts Don't Break Around Here","Ed Sheeran","÷ (Deluxe)",248,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701442,"What Do I Know?","Ed Sheeran","÷ (Deluxe)",237,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701449,"How Would You Feel (Paean)","Ed Sheeran","÷ (Deluxe)",281,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701511,"Supermarket Flowers","Ed Sheeran","÷ (Deluxe)",221,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701517,"Barcelona","Ed Sheeran","÷ (Deluxe)",191,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701519,"Bibia Be Ye Ye","Ed Sheeran","÷ (Deluxe)",177,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701520,"Nancy Mulligan","Ed Sheeran","÷ (Deluxe)",180,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"],[1193701521,"Save Myself","Ed Sheeran","÷ (Deluxe)",247,"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/15/e6/e8/15e6e8a4-4190-6a8b-86c3-ab4a51b88288/190295851286.jpg/600x600bb.jpg"]],"spc:al:151w1FgRZfnKZA9FEcg9Z3":[[1649435004,"Lavender Haze","Taylor Swift","Midnights",202,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435011,"Maroon","Taylor Swift","Midnights",218,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435022,"Anti-Hero","Taylor Swift","Midnights",201,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435236,"Snow On The Beach (feat. Lana Del Rey)","Taylor Swift","Midnights",256,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435238,"You're On Your Own, Kid","Taylor Swift","Midnights",194,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435243,"Midnight Rain","Taylor Swift","Midnights",175,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435249,"Question...?","Taylor Swift","Midnights",211,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435259,"Vigilante Shit","Taylor Swift","Midnights",165,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435261,"Bejeweled","Taylor Swift","Midnights",194,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435264,"Labyrinth","Taylor Swift","Midnights",248,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435543,"Karma","Taylor Swift","Midnights",205,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435553,"Sweet Nothing","Taylor Swift","Midnights",188,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435558,"Mastermind","Taylor Swift","Midnights",191,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"],[1649435722,"Meet me at midnight","Taylor Swift","Midnights",9,"https://is1-ssl.mzstatic.com/image/thumb/Music122/v4/67/b5/01/67b501d5-362e-797e-7dbd-942b9e273084/22UM1IM24801.rgb.jpg/600x600bb.jpg"]],"spc:al:7aJuG4TFXa2hmE4z1yxc3n":[[1739659137,"SKINNY","Billie Eilish","HIT ME HARD AND SOFT",220,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1739659140,"LUNCH","Billie Eilish","HIT ME HARD AND SOFT",180,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1739659141,"CHIHIRO","Billie Eilish","HIT ME HARD AND SOFT",303,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1739659142,"BIRDS OF A FEATHER","Billie Eilish","HIT ME HARD AND SOFT",210,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1739659144,"WILDFLOWER","Billie Eilish","HIT ME HARD AND SOFT",261,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1739659145,"THE GREATEST","Billie Eilish","HIT ME HARD AND SOFT",294,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1739659149,"L’AMOUR DE MA VIE","Billie Eilish","HIT ME HARD AND SOFT",334,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1739659150,"THE DINER","Billie Eilish","HIT ME HARD AND SOFT",186,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1739659277,"BITTERSUITE","Billie Eilish","HIT ME HARD AND SOFT",298,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1739659278,"BLUE","Billie Eilish","HIT ME HARD AND SOFT",343,"https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/92/9f/69/929f69f1-9977-3a44-d674-11f70c852d1b/24UMGIM36186.rgb.jpg/600x600bb.jpg"],[1739659279,"HIT ME HARD AND SOFT","Billie Eilish","HIT ME HARD AND SOFT",5,"https://is1-ssl.mzstatic.com/image/thumb/Video221/v4/df/d9/b4/dfd9b420-8931-1f56-9e74-6c3a9eeacaf5/dj.wlrpsjut.jpg/600x600bb.jpg"]]};
const spTrackCache = new Map();
const spNorm = v => String(v || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
function spFallbackTrack(t) {
  const dur = Math.round(Number(t.duration) || 0);
  const payload = {
    p: 'sp', id: String(t.id || ''), songmid: '', hash: '', rid: '', copyrightId: '',
    contentId: '', SQFileHash: '', HQFileHash: '', FileHash: '', albumId: '',
    name: t.name || '', singer: t.singer || '', albumName: t.album || '',
    durationSec: dur, mediaMid: '',
    interval: dur > 0 ? Math.floor(dur / 60) + ':' + String(dur % 60).padStart(2, '0') : '',
  };
  const link = 'ms:' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const cover = t.cover || '';
  return {
    id: link, type: 'url', mediaType: 'song', title: t.name || '', originalTitle: t.name || '',
    description: [t.singer, 'Spotify'].filter(Boolean).join(' · '), link,
    duration: dur, coverUrl: cover, posterPath: cover, detailPoster: cover, backdropPath: cover,
    albumName: t.album || '', peoples: t.singer ? [{ id: 'sp-' + spNorm(t.singer), title: t.singer }] : [],
    genreTitle: 'Spotify', source: '夏恩聚合音乐', musicSource: 'sp', musicSourceName: 'Spotify',
  };
}
async function spFetchJson(url) {
  const r = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15' },
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function spItunesTracks(known) {
  const country = known.country || 'US';
  if (known.chart) {
    const j = await spFetchJson('https://itunes.apple.com/us/rss/topsongs/limit=50/json');
    return (j.feed?.entry || []).map(e => spFallbackTrack({
      id: e.id?.attributes?.['im:id'], name: e['im:name']?.label, singer: e['im:artist']?.label,
      album: e['im:collection']?.['im:name']?.label,
      cover: (e['im:image'] || []).slice(-1)[0]?.label?.replace(/\/\d+x\d+bb\./, '/600x600bb.'),
    })).filter(t => t.title);
  }
  if (known.album) {
    const q = new URLSearchParams({ term: known.album + ' ' + known.artist, entity: 'album', limit: '10', country });
    const j = await spFetchJson('https://itunes.apple.com/search?' + q);
    const wantA = spNorm(known.artist), wantT = spNorm(known.album);
    const cands = (j.results || []).filter(a => spNorm(a.artistName).includes(wantA) || wantA.includes(spNorm(a.artistName)));
    cands.sort((a, b) => (spNorm(b.collectionName) === wantT) - (spNorm(a.collectionName) === wantT));
    const alb = cands[0];
    if (!alb) return [];
    const d = await spFetchJson(`https://itunes.apple.com/lookup?id=${alb.collectionId}&entity=song&country=${country}`);
    return (d.results || []).filter(x => x.wrapperType === 'track').map(x => spFallbackTrack({
      id: x.trackId, name: x.trackName, singer: x.artistName, album: x.collectionName,
      duration: (x.trackTimeMillis || 0) / 1000,
      cover: String(x.artworkUrl100 || '').replace(/\/100x100bb\./, '/600x600bb.'),
    }));
  }
  const q = new URLSearchParams({ term: known.artist, entity: 'musicArtist', limit: '5', country });
  const j = await spFetchJson('https://itunes.apple.com/search?' + q);
  const want = spNorm(known.artist);
  const art = (j.results || []).find(a => spNorm(a.artistName) === want) || (j.results || [])[0];
  if (!art) return [];
  const d = await spFetchJson(`https://itunes.apple.com/lookup?id=${art.artistId}&entity=song&limit=${known.limit || 10}&country=${country}`);
  return (d.results || []).filter(x => x.wrapperType === 'track').map(x => spFallbackTrack({
    id: x.trackId, name: x.trackName, singer: x.artistName, album: x.collectionName,
    duration: (x.trackTimeMillis || 0) / 1000,
    cover: String(x.artworkUrl100 || '').replace(/\/100x100bb\./, '/600x600bb.'),
  }));
}
async function spDeezerTracks(known) {
  const dz = t => spFallbackTrack({
    id: t.id, name: t.title, singer: t.artist?.name, album: t.album?.title,
    duration: t.duration, cover: t.album?.cover_xl || t.album?.cover_big || '',
  });
  if (known.chart) {
    const j = await spFetchJson('https://api.deezer.com/chart/0/tracks?limit=50');
    return (j.data || []).map(dz);
  }
  if (known.album) {
    const j = await spFetchJson('https://api.deezer.com/search/album?q=' + encodeURIComponent(known.artist + ' ' + known.album));
    const wantA = spNorm(known.artist), wantT = spNorm(known.album);
    const cands = (j.data || []).filter(a => spNorm(a.artist?.name).includes(wantA));
    cands.sort((a, b) => (spNorm(b.title) === wantT) - (spNorm(a.title) === wantT));
    if (!cands[0]) return [];
    const d = await spFetchJson(`https://api.deezer.com/album/${cands[0].id}/tracks`);
    const cover = cands[0].cover_xl || cands[0].cover_big || '';
    return (d.data || []).map(t => dz({ ...t, album: { title: cands[0].title, cover_xl: cover } }));
  }
  const j = await spFetchJson('https://api.deezer.com/search/artist?q=' + encodeURIComponent(known.artist));
  const want = spNorm(known.artist);
  const art = (j.data || []).find(a => spNorm(a.name) === want) || (j.data || [])[0];
  if (!art) return [];
  const d = await spFetchJson(`https://api.deezer.com/artist/${art.id}/top?limit=${known.limit || 10}`);
  return (d.data || []).map(dz);
}
const spTrackInflight = new Map();
async function spFallbackTracks(link) {
  const hit = spTrackCache.get(link);
  if (hit && hit.exp > Date.now() && hit.tracks.length) return hit.tracks.map(t => ({ ...t }));
  const stat = SP_STATIC_TRACKS[link];
  if (stat && stat.length) {
    if (!spTrackInflight.has(link)) spRefreshTracks(link).catch(() => {});
    return stat.map(a => spFallbackTrack({ id: a[0], name: a[1], singer: a[2], album: a[3], duration: a[4], cover: a[5] }));
  }
  return spRefreshTracks(link);
}
async function spRefreshTracks(link) {
  const known = SP_KNOWN[link];
  if (!known) return [];
  const hit = spTrackCache.get(link);
  if (hit && hit.exp > Date.now() && hit.tracks.length) return hit.tracks.map(t => ({ ...t }));
  if (spTrackInflight.has(link)) return (await spTrackInflight.get(link)).map(t => ({ ...t }));
  const job = (async () => {
    // iTunes 与 Deezer 并发竞速，先回来非空的胜出；串行等一家超时
    // （每家两次请求）首点能拖十几秒，客户端等不及就显示空。
    // 周杰伦要中文歌名，只等 iTunes CN，Deezer 中文目录排序差；
    // 但 iTunes 失败/空时仍落 Deezer。
    const attempts = known.country
      ? [['itunes', spItunesTracks]]
      : [['itunes', spItunesTracks], ['deezer', spDeezerTracks]];
    let tracks = [], source = '';
    // 真竞速：先回来非空的直接用，不等另一家超时
    const winner = await new Promise(resolve => {
      let pending = attempts.length;
      for (const [name, fn] of attempts) {
        fn(known).then(t => {
          if (t && t.length) resolve({ name, tracks: t });
          else if (--pending === 0) resolve(null);
        }).catch(e => {
          console.error('[sp-fallback]', name, link, e.cause?.code || e.message);
          if (--pending === 0) resolve(null);
        });
      }
    });
    if (winner) { tracks = winner.tracks; source = winner.name; }
    if (!tracks.length && known.country) {
      try { tracks = await spDeezerTracks(known); if (tracks.length) source = 'deezer'; }
      catch (e) { console.error('[sp-fallback]', 'deezer', link, e.cause?.code || e.message); }
    }
    console.log('[sp-fallback]', link, source || 'none', tracks.length);
    spTrackCache.set(link, { tracks, exp: Date.now() + (tracks.length ? 6 * 3600 * 1000 : 60 * 1000) });
    return tracks;
  })();
  spTrackInflight.set(link, job);
  try { return (await job).map(t => ({ ...t })); }
  finally { spTrackInflight.delete(link); }
}
async function entryItems(rec, userId, serverUrl, token, page = 1) {
  const mod = enabledModule(rec.moduleId);
  if (!mod) return [];
  let list = await cached(`entry:${rec.moduleId}:${rec.entryId}:${page}`, 5 * 60 * 1000,
    () => mod.callEntry(rec.entryId, { page }));
  if (rec.entryId === 'spAlbumRow' && (!Array.isArray(list) || !list.length)) list = SP_ALBUM_FALLBACK;
  if (rec.entryId === 'spChartRow' && (!Array.isArray(list) || !list.length)) list = await spFallbackTracks('spc:pl:37i9dQZF1DXcBWIGoYBM5M');
  if (!Array.isArray(list)) return [];
  // Spotify 行列表出来就后台预热兜底曲目，点开直接命中缓存不等网络
  for (const raw of list) if (raw && SP_KNOWN[raw.link]) spFallbackTracks(raw.link).catch(() => {});
  await enrichSpCovers(list);
  rec.childCount = list.length; saveRegistry();
  return list.filter(x => x && (x.link || x.id)).map((raw, i) => {
    const id = registerItem(rec.moduleId, rec.libraryId, raw, rec.id);
    // parent 被保留为真实专辑时不要用分区列表序号覆盖专辑内顺序
    if (registry[id].parentId === rec.id) registry[id].order = i;
    return toEmbyItem(registry[id], userId, serverUrl, token);
  });
}
async function detailItems(rec, userId, serverUrl, token) {
  const mod = enabledModule(rec.moduleId);
  if (!mod) return [];
  // Spotify 固定名单先走 iTunes/Deezer 兜底：飞牛拉不到嵌入页，模块
  // loadDetail 要重试十几秒才回空，串行等它首点就超时显示空（周杰伦/
  // Billie 首点为空、再点有歌就是这个）。兜底空了再落模块详情。
  let detail = null, children = [], spFallback = false;
  if (SP_KNOWN[rec.link]) {
    children = await spFallbackTracks(rec.link);
    spFallback = children.length > 0;
  }
  if (!children.length) {
    detail = await cached(`detail:${rec.moduleId}:${rec.link}`, 60 * 60 * 1000, () => mod.loadDetail(rec.link));
    children = (detail && typeof detail === 'object' && !Array.isArray(detail))
      ? (detail.tracks || detail.episodeItems || detail.childItems || []) : [];
  }
  if (!children.length) return [];
  rec.childCount = children.length; saveRegistry();
  return children.filter(x => x && (x.link || x.id)).map((raw, i) => {
    const merged = { ...raw, episode: raw.episode || raw.episodeNumber || i + 1, coverUrl: raw.coverUrl || raw.posterPath || detail?.coverUrl || detail?.posterPath || '' };
    const id = registerItem(rec.moduleId, rec.libraryId, merged, rec.id);
    registry[id].order = i;
    if (spFallback || detail?.tracks || detail?.episodeItems) registry[id].kind = 'track';
    registry[id].parentTitle = detail?.title || rec.raw?.title || '';
    return toEmbyItem(registry[id], userId, serverUrl, token);
  });
}
async function searchItems(lib, keyword, userId, serverUrl, token) {
  const out = [];
  for (const moduleId of lib.moduleIds) {
    const mod = enabledModule(moduleId);
    if (!mod || !mod.metadata.search) continue;
    try {
      const list = await cached(`search:${moduleId}:${keyword}`, 5 * 60 * 1000, () => mod.search(keyword));
      for (const raw of Array.isArray(list) ? list : []) {
        if (!raw || !(raw.link || raw.id)) continue;
        const id = registerItem(moduleId, lib.id, raw, lib.id);
        out.push(toEmbyItem(registry[id], userId, serverUrl, token));
      }
    } catch (e) { console.error('[search]', moduleId, e.message); }
  }
  return out;
}
// Spotify/苹果/YouTube 等跨平台曲目点播要五腿匹配，15 秒不够；普通歌曲保持 15 秒
function spMatchTimeoutMs(link) {
  try {
    const m = /^ms:([A-Za-z0-9_-]+)$/.exec(String(link || ''));
    if (m) {
      const info = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
      if (['sp', 'amp', 'yt'].includes(info.p)) return 45000;
    }
    if (/^spq:/.test(String(link || ''))) return 45000;
  } catch { /* ignore */ }
  return 15000;
}
async function resolveResource(rec) {
  const mod = enabledModule(rec.moduleId);
  if (!mod) throw new Error('module disabled');
  // 取址缓存 15 分钟：播放 URL 一般 10-20 分钟内有效，过期前复用免重复竞速
  return cached(`res:${rec.id}`, 15 * 60 * 1000, async () => {
    const raw = rec.raw || {};
    const t0 = Date.now();
    let list = [];
    try {
      list = await withTimeout(mod.loadResource({
        id: String(raw.id || ''), type: 'other',
        seriesName: String(rec.parentTitle || ''), episodeName: String(raw.title || ''),
        link: String(rec.link || ''), season: '1', episode: String(raw.episode || 1),
      }), spMatchTimeoutMs(rec.link), 'loadResource');
    } catch (e) { console.error('[resource]', rec.moduleId, e.message, (Date.now() - t0) + 'ms'); }
    const first = Array.isArray(list) ? list.find(x => x && x.url) : null;
    const resolved = first || (raw.videoUrl ? { name: raw.title || '播放', url: raw.videoUrl, customHeaders: raw.customHeaders } : null);
    if (!resolved) {
      resolveLog.push({ at: Date.now(), id: rec.id, title: clean(raw.title), moduleId: rec.moduleId, ms: Date.now() - t0, container: '', ok: false });
      if (resolveLog.length > 50) resolveLog.shift();
      throw new Error('no playable resource');
    }
    rec.container = containerOf(resolved.url); saveRegistry();
    resolveLog.push({ at: Date.now(), id: rec.id, title: clean(raw.title), moduleId: rec.moduleId, ms: Date.now() - t0, container: rec.container, ok: true });
    if (resolveLog.length > 50) resolveLog.shift();
    console.log('[resolve]', rec.id, clean(raw.title), (Date.now() - t0) + 'ms', rec.container);
    return resolved;
  });
}
// 预热取址：打开专辑/歌单时后台解析前几首，点播放直接命中缓存（并发 2）
const prefetchQueue = []; let prefetchRunning = 0;
function prefetchResolve(recs) {
  for (const rec of (recs || []).slice(0, 3)) {
    if (!rec || rec.entryId) continue;
    const hit = cache.get(`res:${rec.id}`);
    if ((hit && Date.now() - hit.at < 15 * 60 * 1000) || inflight.has(`res:${rec.id}`)) continue;
    if (!prefetchQueue.some(r => r.id === rec.id)) prefetchQueue.push(rec);
  }
  const pump = async () => {
    while (prefetchQueue.length && prefetchRunning < 2) {
      const rec = prefetchQueue.shift(); prefetchRunning++;
      resolveResource(rec).catch(() => {}).finally(() => { prefetchRunning--; pump(); });
    }
  };
  pump();
}
// 下一首/下一集预加载：播放开始时后台预解析下一条取址（只 1 个）
const PRELOAD_FILE = path.join(DATA, 'preload-stats.json');
let preloadStats = { triggered: 0, hits: 0, last: [] };
try { preloadStats = { ...preloadStats, ...JSON.parse(fs.readFileSync(PRELOAD_FILE, 'utf8')) }; } catch { /* first run */ }
const savePreloadStats = makeSaver(PRELOAD_FILE, () => preloadStats);
const preloadedIds = new Set();
const preloadScheduled = new Set();
function isTrackRec(r) {
  return r && !r.entryId && (r.kind === 'track' || isSong(r.raw || {}) || Number(r.raw?.episode || r.raw?.episodeNumber) > 0);
}
function pickNextTrack(rec) {
  const siblings = Object.values(registry).filter(r => r.parentId === rec.parentId && r.id !== rec.id && isTrackRec(r));
  if (!siblings.length) return null;
  const keyOf = r => (r.order !== undefined && r.order !== null) ? Number(r.order)
    : (Number(r.raw?.episode || r.raw?.episodeNumber) > 0 ? Number(r.raw.episode || r.raw.episodeNumber) : null);
  const curKey = keyOf(rec);
  if (curKey !== null) {
    const next = siblings.filter(r => keyOf(r) !== null && keyOf(r) > curKey)
      .sort((a, b) => keyOf(a) - keyOf(b))[0];
    if (next) return next;
  }
  // 没有顺序信息：按注册先后取同专辑/歌单的下一条（parent 是库时兄弟条目混杂，不猜）
  if (String(rec.parentId).startsWith('lib-')) return null;
  const ordered = [...siblings, rec].sort((a, b) => (a.at || 0) - (b.at || 0));
  const idx = ordered.findIndex(r => r.id === rec.id);
  return ordered[idx + 1] || null;
}
async function findNextTrack(rec) {
  let next = pickNextTrack(rec);
  if (next) return next;
  // registry 里没有兄弟条目（如从搜索/随机直接播、服务刚重启）：现拉所属专辑/歌单详情补齐曲目再找
  const parent = registry[rec.parentId];
  if (parent && parent.id !== rec.id) {
    try {
      if (parent.entryId) await entryItems(parent, '', '', '');
      else if (!String(parent.id).startsWith('lib-')) await detailItems(parent, '', '', '');
    } catch { /* 拉不到就放弃本次预加载 */ }
    next = pickNextTrack(registry[rec.id] || rec);
  }
  return next;
}
function scheduleNextPreload(rec) {
  if (config.preloadNext === false || !rec || rec.entryId) return;
  if (preloadScheduled.has(rec.id)) return;
  // 先占位：客户端多次 Range 探针只触发一次；找不到下一首时释放，允许下次播放重试
  preloadScheduled.add(rec.id);
  findNextTrack(rec).then(next => {
    if (!next) { preloadScheduled.delete(rec.id); return; }
    setTimeout(() => preloadScheduled.delete(rec.id), 10 * 60 * 1000);
    preloadStats.triggered++;
    const record = { at: Date.now(), from: clean(rec.raw?.title), next: clean(next.raw?.title), ok: null };
    preloadStats.last.unshift(record); preloadStats.last = preloadStats.last.slice(0, 10);
    savePreloadStats();
    console.log('[preload]', record.from, '->', record.next);
    resolveResource(next).then(() => { record.ok = true; preloadedIds.add(next.id); savePreloadStats(); }).catch(() => { record.ok = false; savePreloadStats(); });
  }).catch(() => preloadScheduled.delete(rec.id));
}
const MIME = { flac: 'audio/flac', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/opus', wav: 'audio/wav', ape: 'audio/ape', mgg: 'audio/ogg', mp4: 'audio/mp4' };
// 统一流代理：上游响应头一到就转发，Range 透传，content-type 按实际容器修正，客户端断开即停上游
async function streamResource(req, res, rec) {
  const downloaded = downloadCfg().enabled !== false ? cachedDownload(rec) : null;
  if (downloaded) return serveDownloaded(req, res, rec, downloaded);
  scheduleNextPreload(rec);
  const t0 = Date.now();
  let resolved;
  try { resolved = await resolveResource(rec); }
  catch (e) { return sendJson(res, 502, { error: 'resolve failed: ' + e.message }); }
  queueDownload(rec, resolved);
  let playUrl = String(resolved.url || '');
  if (playUrl.startsWith('//')) playUrl = 'https:' + playUrl;
  if (/^(async:)?data:[^,]*mpegurl/i.test(playUrl)) {
    const body = Buffer.from(playUrl.slice(playUrl.indexOf(',') + 1), 'base64');
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'content-length': body.length });
    return res.end(body);
  }
  const headers = { ...(resolved.customHeaders || {}), ...(req.headers.range ? { range: req.headers.range } : {}) };
  const ac = new AbortController();
  req.on('close', () => ac.abort());
  let upstream;
  try {
    upstream = await withTimeout(safeFetch(playUrl, { headers, signal: ac.signal }), 10000, 'upstream headers');
  } catch (e) {
    console.error('[stream] upstream failed', rec.id, e.message, (Date.now() - t0) + 'ms');
    if (!res.headersSent && !res.destroyed) return sendJson(res, 502, { error: 'upstream fetch failed' });
    return res.end();
  }
  const container = containerOf(playUrl);
  const out = {};
  for (const k of ['content-length', 'content-range', 'accept-ranges']) { const v = upstream.headers.get(k); if (v) out[k] = v; }
  if (upstream.headers.get('content-encoding')) delete out['content-length'];
  // 上游常把 FLAC 标 audio/mpeg，以容器为准；无扩展名时才信上游
  const upType = upstream.headers.get('content-type') || '';
  out['content-type'] = /\.(flac|mp3|m4a|aac|ogg|opus|wav|ape|mgg|mp4)(?:\?|#|$)/i.test(playUrl) ? (MIME[container] || upType || 'audio/mpeg') : (upType || MIME[container] || 'audio/mpeg');
  if (!out['accept-ranges']) out['accept-ranges'] = 'bytes';
  res.writeHead(upstream.status, out);
  console.log('[stream]', rec.id, 'range=' + (req.headers.range || '-'), 'status=' + upstream.status, 'first-byte-headers ' + (Date.now() - t0) + 'ms');
  if (upstream.body) {
    const reader = upstream.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) await new Promise(r => { res.once('drain', r); res.once('close', r); });
        if (res.destroyed || res.writableEnded) break;
      }
    } catch { /* client gone */ }
  }
  return res.end();
}

function resumeItems(userId, serverUrl, token, parentId, reqUser) {
  const ids = new Set();
  for (const perUser of Object.values(userData)) for (const id of Object.keys(perUser || {})) ids.add(id);
  const out = [];
  for (const itemId of ids) {
    const rec = registry[itemId];
    if (!rec || rec.entryId) continue;
    if (parentId && rec.libraryId !== parentId) continue;
    if (!userAllowsRecord(reqUser, rec)) continue;
    const r = latestResume(itemId);
    if (r?.seconds > 0) out.push({ rec, at: r.updatedAt || 0 });
  }
  return out.sort((a, b) => b.at - a.at).map(x => toEmbyItem(x.rec, userId, serverUrl, token));
}
function latestItems(userId, serverUrl, token, parentId, limit, reqUser) {
  const allowed = allLibraries().filter(l => userAllowsLibrary(reqUser, l));
  const libs = parentId ? allowed.filter(l => l.id === parentId) : allowed;
  const recent = Object.values(registry)
    .filter(r => r.at && !r.entryId && libs.some(l => l.id === r.libraryId))
    .sort((a, b) => b.at - a.at).slice(0, limit)
    .map(r => toEmbyItem(r, userId, serverUrl, token));
  if (recent.length) return recent;
  // 无历史时用各库入口（Playlist）填充，避免返回库本身
  return libs.flatMap(l => libraryRootItems(l, userId)).slice(0, limit);
}
const placeholderSvg = name => `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#2a2a35"/><text x="300" y="320" font-size="42" fill="#ccc" text-anchor="middle" font-family="sans-serif">${String(name || 'RexEmby').replace(/[<>&"]/g, '')}</text></svg>`;

// ---------- 封面缓存（落盘 data/covers + 长缓存头 + ETag） ----------
// 以前 getCoverArt/Images 直接 302 到上游 CDN，客户端每次进资料库都重新拉海报。
// 现在服务端下载一次存 data/covers/（按 coverArt id 哈希命名，poster 变化时文件名随之变化），
// 返回 Cache-Control: public, max-age=604800, immutable + ETag，If-None-Match 命中回 304。
const COVER_CACHE_CONTROL = 'public, max-age=604800, immutable';
const COVER_EXT_BY_TYPE = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/svg+xml': '.svg', 'image/x-icon': '.ico', 'image/vnd.microsoft.icon': '.ico', 'image/avif': '.avif', 'image/bmp': '.bmp' };
const COVER_TYPE_BY_EXT = Object.fromEntries(Object.entries(COVER_EXT_BY_TYPE).map(([t, e]) => [e, t]));
const coverInflight = new Map();
function coverFileBase(coverKey, poster) {
  return crypto.createHash('sha256').update(String(coverKey) + '|' + String(poster)).digest('hex');
}
function findCachedCover(base) {
  for (const ext of Object.keys(COVER_TYPE_BY_EXT)) {
    const file = path.join(COVERS_DIR, base + ext);
    try { const st = fs.statSync(file); if (st.isFile() && st.size > 0) return { file, ext, size: st.size }; } catch { /* miss */ }
  }
  return null;
}
function sendCoverBuffer(req, res, buf, contentType, etag) {
  const inm = String(req.headers['if-none-match'] || '');
  if (inm && inm.split(',').map(x => x.trim().replace(/^W\//, '')).includes(etag)) {
    res.writeHead(304, { 'cache-control': COVER_CACHE_CONTROL, etag });
    return res.end();
  }
  res.writeHead(200, { 'content-type': contentType, 'content-length': buf.length, 'cache-control': COVER_CACHE_CONTROL, etag });
  return res.end(req.method === 'HEAD' ? undefined : buf);
}
async function downloadCover(poster) {
  if (poster.startsWith('data:')) {
    const m = poster.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
    if (!m) throw new Error('bad data uri');
    const buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
    return { buf, contentType: m[1] || 'image/png' };
  }
  const u = new URL(poster);
  if (!/^https?:$/.test(u.protocol)) throw new Error('bad cover url');
  const r = await safeFetch(u.toString(), {
    headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15', referer: u.origin + '/', accept: 'image/*,*/*;q=0.8' },
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error('cover http ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length || buf.length > 10 * 1024 * 1024) throw new Error('cover size ' + buf.length);
  let contentType = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!COVER_EXT_BY_TYPE[contentType]) {
    // 上游 content-type 不靠谱时按文件头嗅探
    if (buf[0] === 0xff && buf[1] === 0xd8) contentType = 'image/jpeg';
    else if (buf.subarray(0, 4).toString('hex') === '89504e47') contentType = 'image/png';
    else if (buf.subarray(0, 4).toString() === 'RIFF') contentType = 'image/webp';
    else if (buf.subarray(0, 3).toString() === 'GIF') contentType = 'image/gif';
    else if (buf.subarray(0, 200).toString().includes('<svg')) contentType = 'image/svg+xml';
    else throw new Error('not image: ' + contentType);
  }
  return { buf, contentType };
}
async function serveCover(req, res, coverKey, poster, title) {
  if (!poster) {
    const svg = placeholderSvg(title || 'RexEmby');
    const etag = '"' + crypto.createHash('sha1').update(svg).digest('hex') + '"';
    return sendCoverBuffer(req, res, Buffer.from(svg), 'image/svg+xml', etag);
  }
  const base = coverFileBase(coverKey, poster);
  const hit = findCachedCover(base);
  if (hit) {
    cacheStat('cover:' + coverKey, true);
    const etag = '"' + base.slice(0, 32) + '-' + hit.size + '"';
    // 304 时不读文件
    const inm = String(req.headers['if-none-match'] || '');
    if (inm && inm.split(',').map(x => x.trim().replace(/^W\//, '')).includes(etag)) {
      res.writeHead(304, { 'cache-control': COVER_CACHE_CONTROL, etag });
      return res.end();
    }
    return sendCoverBuffer(req, res, await fs.promises.readFile(hit.file), COVER_TYPE_BY_EXT[hit.ext] || 'image/jpeg', etag);
  }
  cacheStat('cover:' + coverKey, false);
  try {
    let job = coverInflight.get(base);
    if (!job) {
      job = (async () => {
        const { buf, contentType } = await downloadCover(poster);
        const ext = COVER_EXT_BY_TYPE[contentType] || '.jpg';
        const file = path.join(COVERS_DIR, base + ext);
        await fs.promises.writeFile(file + '.tmp', buf);
        await fs.promises.rename(file + '.tmp', file);
        return { buf, contentType };
      })();
      coverInflight.set(base, job);
      job.finally(() => coverInflight.delete(base)).catch(() => {});
    }
    const { buf, contentType } = await job;
    const etag = '"' + base.slice(0, 32) + '-' + buf.length + '"';
    return sendCoverBuffer(req, res, buf, contentType, etag);
  } catch (e) {
    // 下载失败不缓存占位图（短缓存），下次进库可重试；不 302，避免客户端反复拉上游
    console.log('[cover] download failed', coverKey, e.message);
    const svg = placeholderSvg(title || 'RexEmby');
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'content-length': Buffer.byteLength(svg), 'cache-control': 'public, max-age=300' });
    return res.end(svg);
  }
}

// ---------- HTTP ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  // 大响应 gzip：几千章有声书详情 JSON 可达数 MB，不压缩客户端解析/传输超时显示空
  if (body.length > 8192 && /gzip/.test(res.req?.headers?.['accept-encoding'] || '')) {
    const gz = zlib.gzipSync(body, { level: 6 });
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-encoding': 'gzip', 'content-length': gz.length, vary: 'accept-encoding' });
    return res.end(gz);
  }
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    const chunks = []; let total = 0, tooBig = false;
    req.on('data', c => { total += c.length; if (total > 16 * 1024 * 1024) { tooBig = true; chunks.length = 0; } else if (!tooBig) chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return resolve({});
      const text = Buffer.concat(chunks).toString('utf8');
      try { resolve(JSON.parse(text)); } catch { resolve(Object.fromEntries(new URLSearchParams(text))); }
    });
    req.on('error', () => resolve({}));
  });
}
const sign = userId => userId + '.' + crypto.createHmac('sha256', TOKEN_SECRET).update(userId).digest('hex').slice(0, 32);
function authUser(req, url) {
  let token = url.searchParams.get('api_key') || req.headers['x-emby-token'] || '';
  const auth = req.headers.authorization || req.headers['x-emby-authorization'] || '';
  const m = auth.match(/Token="?([^",]+)"?/i);
  if (m) token = m[1];
  if (!token) return null;
  const userId = token.split('.')[0];
  if (!safeEqual(sign(userId), token)) return null;
  return config.users.find(u => u.id === userId) || null;
}
function publicUser(u) {
  return { Id: u.id, Name: u.name, ServerId: SERVER_ID, HasPassword: true, Policy: { IsAdministrator: u.name === 'admin', EnableMediaPlayback: true } };
}

// ---------- 猫源视频（CatPawOpen）→ Emby 映射与播放代理 ----------
const CAT_VIDEO_MIME = { m3u8: 'application/vnd.apple.mpegurl', mp4: 'video/mp4', flv: 'video/x-flv', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime', ts: 'video/mp2t', m4v: 'video/mp4', avi: 'video/x-msvideo' };
// 分类列表只有备注没有集数：备注带「30集/全30/更新至/第2季」就先标 Series，点开详情后以实际集数为准
function catLooksSeries(remarks) { return /\d+\s*集|全\s*\d+\s*集?|更新至|更新到|连载|第\s*\d+\s*[季部]|Season\s*\d+/i.test(String(remarks || '')); }
function catUserDataOf(userId, id) {
  const d = userData[userId]?.[id] || {};
  return {
    PlaybackPositionTicks: Math.round(Number(latestResume(id)?.seconds || 0) * TICKS),
    PlayCount: Number(d.playCount || 0), IsFavorite: !!favoriteAtOf(id), Played: !!d.played,
    LastPlayedDate: d.lastPlayed ? new Date(d.lastPlayed).toISOString() : undefined,
  };
}
function catItemToEmby(rec, userId, serverUrl, token) {
  if (!rec) return null;
  const base = { ServerId: SERVER_ID, Id: rec.id, UserData: catUserDataOf(userId, rec.id) };
  if (rec.kind === 'class') {
    return { ...base, Name: clean(rec.name) || rec.typeId || '分类', Type: 'Folder', IsFolder: true, ParentId: rec.parentId, CollectionType: 'movies', ImageTags: { Primary: sha(rec.id).slice(0, 12) } };
  }
  if (rec.kind === 'season') {
    const series = catpaw.getItem(rec.seriesId);
    const n = (rec.episodeIds || []).length;
    return { ...base, Name: clean(rec.name) || '第 1 季', Type: 'Season', IsFolder: true, ParentId: rec.parentId, SeriesId: rec.seriesId,
      SeriesName: series ? clean(series.name) : undefined, IndexNumber: Number(rec.index) || 1, ChildCount: n, RecursiveItemCount: n,
      ImageTags: { Primary: sha(rec.pic || rec.id).slice(0, 12) } };
  }
  if (rec.kind === 'ep') {
    const series = catpaw.getItem(rec.seriesId);
    const season = catpaw.getItem(rec.seasonId);
    return { ...base, Name: clean(rec.name) || ('第' + (rec.index || 1) + '集'), Type: 'Episode', MediaType: 'Video', IsFolder: false, ParentId: rec.parentId,
      SeriesId: rec.seriesId, SeriesName: series ? clean(series.name) : undefined, SeasonId: rec.seasonId, SeasonName: season ? clean(season.name) : '第 1 季',
      IndexNumber: Number(rec.index) || 1, ParentIndexNumber: 1,
      Overview: clean(series?.overview) || undefined, ProductionYear: Number(String(series?.year || '').match(/\d{4}/)?.[0]) || undefined,
      ImageTags: { Primary: sha(rec.pic || series?.pic || rec.id).slice(0, 12) }, LocationType: 'FileSystem', CanDelete: false, CanDownload: false };
  }
  // kind === 'vod'：多集 → Series，单集/无集 → Movie
  const isSeries = rec.detailAt ? !!rec.isSeries : catLooksSeries(rec.remarks);
  const year = Number(String(rec.year || '').match(/\d{4}/)?.[0]) || undefined;
  const people = [];
  for (const n of String(rec.director || '').split(/[\/,，、]/).map(s => s.trim()).filter(Boolean).slice(0, 3)) people.push({ Name: n, Type: 'Director' });
  for (const n of String(rec.actor || '').split(/[\/,，、]/).map(s => s.trim()).filter(Boolean).slice(0, 12)) people.push({ Name: n, Type: 'Actor' });
  const item = {
    ...base, Name: clean(rec.name) || '未命名', Type: isSeries ? 'Series' : 'Movie', MediaType: 'Video', IsFolder: isSeries,
    ParentId: rec.parentId, Overview: clean(rec.overview) || undefined, ProductionYear: year,
    Genres: rec.typeName ? [clean(rec.typeName)] : [], Taglines: rec.remarks ? [clean(rec.remarks)] : undefined,
    ...(people.length ? { People: people } : {}),
    ImageTags: { Primary: sha(rec.pic || rec.id).slice(0, 12) }, LocationType: 'FileSystem', CanDelete: false, CanDownload: false,
  };
  if (isSeries) { item.ChildCount = rec.seasonId ? (catpaw.getItem(rec.seasonId) ? 1 : 0) : 0; item.RecursiveItemCount = rec.episodeCount || undefined; }
  return item;
}
function catVideoSource(rec, serverUrl, token, resolved) {
  const streamUrl = serverUrl + '/emby/Videos/' + rec.id + '/stream?api_key=' + encodeURIComponent(token) + '&MediaSourceId=' + rec.id;
  const container = (resolved && resolved.container) || 'm3u8';
  return {
    Id: rec.id + '-src-0', ItemId: rec.id, Name: (resolved && resolved.name) || '猫源线路', Protocol: 'Http', Type: 'Default',
    Container: container, IsRemote: true, Path: streamUrl, DirectStreamUrl: streamUrl,
    SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
    IsInfiniteStream: false, RequiresOpening: false, RequiresClosing: false, RequiresLooping: false,
    RequiredHttpHeaders: {},
    MediaStreams: [
      { Index: 0, Type: 'Video', IsDefault: true, Codec: container === 'm3u8' ? 'h264' : container, DisplayTitle: container.toUpperCase() },
      { Index: 1, Type: 'Audio', IsDefault: true, Codec: 'aac', DisplayTitle: 'AAC' },
    ],
    DefaultAudioStreamIndex: 1, DefaultVideoStreamIndex: 0,
  };
}
async function catHomeClasses(key) {
  try { return await catpaw.home(key); }
  catch (e) { console.error('[catpaw] home failed', key, e.message); return []; }
}
async function catSearchItems(key, keyword, userId, serverUrl, token) {
  try {
    const r = await catpaw.search(key, keyword, 1);
    return r.list.map(rec => catItemToEmby(rec, userId, serverUrl, token)).filter(Boolean);
  } catch (e) { console.error('[catpaw] search failed', key, e.message); return []; }
}
// 限并发小工具：整包订阅后可能有几十个猫源库，全局搜索有限并发跑完
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let idx = 0;
  const n = Math.min(Math.max(1, limit), Math.max(1, list.length));
  await Promise.all(Array.from({ length: n }, async () => {
    for (;;) {
      const i = idx++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i);
    }
  }));
  return out;
}
async function catCategoryItems(classRec, ctx) {
  const { start = 0, limit = 200, userId, serverUrl, token } = ctx;
  const first = await catpaw.category(classRec.key, classRec.typeId, 1);
  const pageSize = Math.max(1, Number(first.limit) || first.list.length || 30);
  const startPage = Math.floor(start / pageSize) + 1;
  const endPage = Math.max(startPage, Math.floor((start + Math.max(1, limit) - 1) / pageSize) + 1);
  let recs = [];
  let lastLen = 0;
  for (let p = startPage; p <= endPage && p < startPage + 8; p++) {
    const r = p === 1 ? first : await catpaw.category(classRec.key, classRec.typeId, p);
    lastLen = r.list.length;
    if (!r.list.length) { lastLen = 0; break; }
    recs = recs.concat(r.list);
    if (r.list.length < pageSize) break;
  }
  const offset = start - (startPage - 1) * pageSize;
  const slice = recs.slice(offset, offset + limit);
  const hasMore = lastLen >= pageSize && recs.length >= offset + limit;
  return { items: slice.map(r => catItemToEmby(r, userId, serverUrl, token)).filter(Boolean), total: start + slice.length + (hasMore ? pageSize : 0) };
}
async function catChildrenItems(rec, ctx) {
  if (rec.kind === 'class') return (await catCategoryItems(rec, ctx)).items;
  if (rec.kind === 'season') return catpaw.episodesOf(rec).map(r => catItemToEmby(r, ctx.userId, ctx.serverUrl, ctx.token)).filter(Boolean);
  if (rec.kind === 'vod') {
    try { await catpaw.ensureDetail(rec.key, rec.vodId); }
    catch (e) { console.error('[catpaw] detail failed', rec.key, rec.vodId, e.message); }
    const cur = catpaw.getItem(rec.id) || rec;
    if (cur.isSeries) return catpaw.seasonsOf(cur).map(r => catItemToEmby(r, ctx.userId, ctx.serverUrl, ctx.token)).filter(Boolean);
    return [];
  }
  return [];
}
async function catDetailItem(rec, userId, serverUrl, token) {
  if (rec.kind === 'vod' && (!rec.detailAt || Date.now() - rec.detailAt > 10 * 60 * 1000)) {
    try { await catpaw.ensureDetail(rec.key, rec.vodId); }
    catch (e) { console.error('[catpaw] detail failed', rec.key, rec.vodId, e.message); }
    rec = catpaw.getItem(rec.id) || rec;
  }
  return catItemToEmby(rec, userId, serverUrl, token);
}
// HLS 代理：把 m3u8 里的分片 / 子清单 / 密钥 URI 都改写成走本服务 /emby/Videos/{id}/proxy
function catB64Url(s) { return Buffer.from(String(s), 'utf8').toString('base64url'); }
function catUnb64Url(s) { try { return Buffer.from(String(s || ''), 'base64url').toString('utf8'); } catch { return ''; } }
function catProxyUrlFor(recId, abs, token, serverUrl) {
  return serverUrl + '/emby/Videos/' + recId + '/proxy?u=' + catB64Url(abs) + '&r=' + encodeURIComponent(recId) + (token ? '&api_key=' + encodeURIComponent(token) : '');
}
function rewriteM3u8(text, baseUrl, makeProxy) {
  const resolve = u => { const s = String(u || '').trim(); if (!s || /^data:/i.test(s)) return s; try { return new URL(s, baseUrl).toString(); } catch { return s; } };
  const prox = u => { const abs = resolve(u); return /^data:/i.test(abs) ? abs : makeProxy(abs); };
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { out.push(''); continue; }
    if (line.startsWith('#')) {
      out.push(line.replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + prox(u) + '"').replace(/URI=([^",\s]+)/g, (m, u) => 'URI="' + prox(u) + '"'));
      continue;
    }
    out.push(prox(line));
  }
  return out.join('\n');
}
async function pipeCatBinary(req, res, upstream, upstreamUrl, firstChunk, reader) {
  const out = {};
  for (const k of ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) { const v = upstream.headers.get(k); if (v) out[k] = v; }
  const ct = String(upstream.headers.get('content-type') || '');
  const ext = (String(upstreamUrl).match(/\.(mp4|flv|webm|mkv|mov|ts|m4s|m4v|avi|m3u8)(?:[?#]|$)/i) || [])[1]?.toLowerCase() || '';
  out['content-type'] = ct || CAT_VIDEO_MIME[ext] || 'application/octet-stream';
  if (upstream.headers.get('content-encoding')) delete out['content-length'];
  if (!out['accept-ranges']) out['accept-ranges'] = 'bytes';
  res.writeHead(upstream.status, out);
  if (req.method === 'HEAD') return res.end();
  try {
    if (firstChunk && firstChunk.length) { if (!res.write(firstChunk)) await new Promise(r => { res.once('drain', r); res.once('close', r); }); }
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (res.destroyed || res.writableEnded) break;
        if (!res.write(Buffer.from(value))) await new Promise(r => { res.once('drain', r); res.once('close', r); });
      }
    }
  } catch { /* client gone */ }
  return res.end();
}
async function serveCatUpstream(req, res, recId, upstreamUrl, headers, token, serverUrl) {
  const ac = new AbortController();
  const onClose = () => { try { ac.abort(); } catch { /* ignore */ } };
  req.on('close', onClose);
  const t0 = Date.now();
  let upstream;
  try {
    upstream = await withTimeout(safeFetch(upstreamUrl, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: { ...(headers || {}), ...(req.headers.range ? { range: req.headers.range } : {}) },
      signal: ac.signal,
    }), 15000, 'catpaw upstream');
  } catch (e) {
    console.error('[catpaw] upstream failed', recId, (Date.now() - t0) + 'ms', e.message);
    if (!res.headersSent && !res.destroyed) return sendJson(res, 502, { error: 'upstream fetch failed: ' + e.message });
    return res.end();
  }
  const ct = String(upstream.headers.get('content-type') || '').toLowerCase();
  const byTypeOrUrl = /mpegurl/.test(ct) || /\.m3u8(?:$|[?#])/i.test(upstreamUrl);
  const range = req.headers.range;
  const rewriteAndSend = (text, tag) => {
    const rewritten = rewriteM3u8(text, upstreamUrl, abs => catProxyUrlFor(recId, abs, token, serverUrl));
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(rewritten) });
    console.log('[catpaw] playlist', tag, recId, text.length, '→', rewritten.length, (Date.now() - t0) + 'ms');
    return res.end(rewritten);
  };
  if (upstream.ok && req.method !== 'HEAD' && !range && upstream.body && byTypeOrUrl) {
    const text = await upstream.text().catch(() => '');
    return rewriteAndSend(text, 'm3u8');
  }
  let firstChunk = null;
  const reader = upstream.body ? upstream.body.getReader() : null;
  if (reader && upstream.ok && req.method !== 'HEAD' && !range && !byTypeOrUrl) {
    // 没扩展名也没 m3u8 content-type：看首个数据块是不是 #EXTM3U
    try {
      const r = await reader.read();
      if (!r.done && r.value) firstChunk = Buffer.from(r.value);
      const head = firstChunk ? firstChunk.subarray(0, 16).toString('utf8') : '';
      if (/^\s*#EXTM3U/.test(head)) {
        const chunks = [firstChunk]; let total = firstChunk.length;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) { total += value.length; if (total > 8 * 1024 * 1024) break; chunks.push(Buffer.from(value)); }
        }
        return rewriteAndSend(Buffer.concat(chunks).toString('utf8'), 'sniffed');
      }
    } catch { /* 读不出就按二进制透传 */ }
  }
  return pipeCatBinary(req, res, upstream, upstreamUrl, firstChunk, reader);
}

const startedAt = Date.now();
const kvTokens = new Map(); // 一次性登录回调令牌 -> {moduleId, exp}
const reqLog = []; const resolveLog = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const t0 = Date.now();
  res.on('finish', () => {
    const q = new URLSearchParams(url.search);
    for (const k of [...q.keys()]) if (/^(api_key|token|password|pw|p|t|s)$/i.test(k)) q.delete(k);
    const qs = url.pathname === '/api/module-kv' ? '' : q.toString();
    const line = { at: Date.now(), method: req.method, path: url.pathname + (qs ? '?' + qs : ''), status: res.statusCode, ms: Date.now() - t0, ua: String(req.headers['user-agent'] || '').slice(0, 60) };
    reqLog.push(line); if (reqLog.length > 200) reqLog.shift();
    console.log('[req]', line.method, line.path, line.status, line.ms + 'ms', line.ua);
  });
  const pathname = url.pathname.replace(/^\/emby(?=\/)/, '');
  const serverUrl = (req.headers['x-forwarded-proto'] || 'http') + '://' + req.headers.host;
  try {
    if (pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, version: APP_VERSION, uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        modules: Object.keys(modules).length, bundleModules: bundleModuleIds.size });
    }
    // 面板
    if (pathname === '/panel' || pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' });
      return res.end(panelHtml());
    }
    if (pathname === '/api/module-kv') return moduleKv(req, res, url);
    if (pathname.startsWith('/api/panel/')) return await panelApi(req, res, url, pathname);
    if (pathname.startsWith('/rest/')) return await subsonicApi(req, res, url, pathname);
    if (pathname === '/login' || pathname === '/logout' || pathname === '/status' || pathname === '/ping' || (pathname.startsWith('/api/') && !pathname.startsWith('/api/panel/'))) return await absApi(req, res, url, pathname);

    if (pathname === '/System/Info/Public') {
      return sendJson(res, 200, { Id: SERVER_ID, ServerName: 'RexEmby', Version: APP_VERSION, ProductName: 'RexEmby', OperatingSystem: 'Linux', LocalAddress: serverUrl });
    }
    if (pathname === '/System/Ping') { res.writeHead(200); return res.end('RexEmby'); }
    if (pathname === '/Users/AuthenticateByName' && req.method === 'POST') {
      if (loginBlocked(req)) return sendJson(res, 429, { error: 'too many failed logins, try later' });
      const body = await readBody(req);
      const user = config.users.find(u => u.name === body.Username && verifyPassword(body.Pw ?? body.Password ?? '', u.password));
      if (!user) { loginFailed(req); return sendJson(res, 401, { error: 'invalid username or password' }); }
      loginSucceeded(req); captureUserPassword(user, body.Pw ?? body.Password ?? '');
      return sendJson(res, 200, { User: publicUser(user), AccessToken: sign(user.id), ServerId: SERVER_ID, SessionInfo: { Id: 'sess-' + user.id, UserId: user.id, ServerId: SERVER_ID } });
    }
    if (pathname === '/Users/Public') return sendJson(res, 200, config.users.map(publicUser));

    const user = authUser(req, url);
    if (!user && /^\/Items\/[^/]+\/Images\//.test(pathname)) {
      // 图片端点允许无 token（不少客户端加载封面不带鉴权头）
      const id = pathname.split('/')[2];
      const catImg = catpaw.getItem(id);
      if (catImg) return serveCover(req, res, id, catImg.pic || '', catImg.name);
      const rec = registry[id];
      const libI = allLibraries().find(l => l.id === id);
      const poster = libI ? moduleIcon(libI.moduleIds[0]) : (rec ? (posterOf(rec.raw || {}) || moduleIcon(rec.moduleId)) : '');
      return serveCover(req, res, id, poster, rec?.raw?.title || libI?.name);
    }
    if (!user) return sendJson(res, 401, { error: 'unauthorized' });
    const token = sign(user.id);
    let m;

    if (pathname === '/System/Info') return sendJson(res, 200, { Id: SERVER_ID, ServerName: 'RexEmby', Version: APP_VERSION, ProductName: 'RexEmby', OperatingSystem: 'Linux', LocalAddress: serverUrl, HasPendingRestart: false });
    if ((m = pathname.match(/^\/Users\/([^/]+)$/))) return sendJson(res, 200, publicUser(user));
    if ((m = pathname.match(/^\/Users\/[^/]+\/Views$/)) || pathname === '/Library/MediaFolders' || pathname === '/Library/VirtualFolders') {
      const items = await Promise.all(allLibraries().filter(l => userAllowsLibrary(user, l)).map(async lib => {
        const icon = moduleIcon(lib.moduleIds[0]);
        const childCount = lib.catpaw ? (await catHomeClasses(lib.catpawKey)).length : libraryRootItems(lib, user.id).length;
        registry[lib.id] = { id: lib.id, libraryId: lib.id, raw: { title: lib.name, coverUrl: icon } };
        return {
          Name: lib.name, ServerId: SERVER_ID, Id: lib.id, Type: 'CollectionFolder',
          IsFolder: true, CollectionType: lib.collectionType,
          ChildCount: childCount,
          ImageTags: { Primary: sha(icon || lib.id).slice(0, 12) },
          UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false },
        };
      }));
      saveRegistry();
      return sendJson(res, 200, pathname === '/Library/VirtualFolders' ? items.map(i => ({ Name: i.Name, CollectionType: i.CollectionType, ItemId: i.Id })) : { Items: items, TotalRecordCount: items.length });
    }

    if (/^(?:\/Users\/[^/]+)?\/Items\/Resume$/.test(pathname)) {
      const items = resumeItems(user.id, serverUrl, token, url.searchParams.get('ParentId') || '', user);
      const limit = Number(url.searchParams.get('Limit') || 50);
      return sendJson(res, 200, { Items: items.slice(0, limit), TotalRecordCount: items.length });
    }
    if (/^(?:\/Users\/[^/]+)?\/Items\/Latest$/.test(pathname)) {
      const limit = Number(url.searchParams.get('Limit') || 20);
      const items = latestItems(user.id, serverUrl, token, url.searchParams.get('ParentId') || '', limit, user);
      return sendJson(res, 200, items);
    }
    if (pathname === '/Shows/NextUp' || /^\/Users\/[^/]+\/Items\/NextUp$/.test(pathname)) {
      return sendJson(res, 200, { Items: [], TotalRecordCount: 0 });
    }
    if ((m = pathname.match(/^\/Playlists\/([^/]+)\/Items$/))) {
      const rec = registry[m[1]];
      if (!rec || !userAllowsRecord(user, rec)) return sendJson(res, 200, { Items: [], TotalRecordCount: 0 });
      const items = rec.entryId ? await entryItems(rec, user.id, serverUrl, token) : await detailItems(rec, user.id, serverUrl, token);
      return sendJson(res, 200, { Items: items, TotalRecordCount: items.length });
    }

    if ((m = pathname.match(/^(?:\/Users\/[^/]+)?\/Items$/)) && req.method === 'GET') {
      const parentId = url.searchParams.get('ParentId') || '';
      const searchTerm = url.searchParams.get('SearchTerm') || '';
      const includeTypes = (url.searchParams.get('IncludeItemTypes') || '').split(',').filter(Boolean);
      const start = Number(url.searchParams.get('StartIndex') || 0);
      const limit = Number(url.searchParams.get('Limit') || 200);
      let items = [];
      const libReq = allLibraries().find(l => l.id === parentId);
      const lib = libReq && userAllowsLibrary(user, libReq) ? libReq : null;
      if (libReq && !lib) return sendJson(res, 200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
      const ids = (url.searchParams.get('Ids') || '').split(',').filter(Boolean);
      if (ids.length) {
        for (const id of ids) {
          const recI = registry[id] || catpaw.getItem(id);
          if (!recI || !userAllowsRecord(user, recI)) continue;
          items.push(registry[id] ? toEmbyItem(registry[id], user.id, serverUrl, token) : catItemToEmby(recI, user.id, serverUrl, token));
        }
        items = items.filter(Boolean);
        return sendJson(res, 200, { Items: items, TotalRecordCount: items.length, StartIndex: 0 });
      }
      if (parentId && ((registry[parentId] && !userAllowsRecord(user, registry[parentId])) ||
          ((catpaw.getItem(parentId) || parentId.startsWith('lib-cat-') || parentId.startsWith('lib-catb-')) && !scopeAllows(user, 'video')))) {
        return sendJson(res, 200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
      }
      let catPaged = false, catTotal = 0, catBranch = false;
      if (searchTerm) {
        const libs = lib ? [lib] : allLibraries().filter(l => userAllowsLibrary(user, l));
        const catLibs = libs.filter(l => l.catpaw);
        const otherLibs = libs.filter(l => !l.catpaw);
        // 猫源 / 视频结果优先（整包可能带几十个站：限并发 6 同时跑，避免串行卡几分钟）；
        // 再搜音频模块：避免音频模糊匹配结果太多把视频结果挤出分页（先拍 200 条）。
        if (catLibs.length) {
          const found = await mapLimit(catLibs, 6, l => catSearchItems(l.catpawKey, searchTerm, user.id, serverUrl, token));
          for (const r of found) items.push(...r);
        }
        for (const l of otherLibs) {
          items.push(...await searchItems(l, searchTerm, user.id, serverUrl, token));
        }
      } else if (lib && lib.catpaw) {
        catBranch = true;
        items = (await catHomeClasses(lib.catpawKey)).map(r => catItemToEmby(r, user.id, serverUrl, token)).filter(Boolean);
      } else if (lib && url.searchParams.get('Recursive') === 'true' && includeTypes.some(t => ['Audio', 'MusicAlbum', 'AudioBook'].includes(t))) {
        // 递归查询：取前几个入口的内容（避免全库拉取过慢）
        for (const entry of libraryRootItems(lib, user.id).slice(0, 3)) {
          try { items.push(...await entryItems(registry[entry.Id], user.id, serverUrl, token)); } catch { /* ignore */ }
        }
      } else if (lib) {
        items = libraryRootItems(lib, user.id);
      } else if (registry[parentId]?.entryId) {
        items = await entryItems(registry[parentId], user.id, serverUrl, token, Math.floor(start / Math.max(limit, 1)) + 1);
      } else if (registry[parentId]) {
        items = await detailItems(registry[parentId], user.id, serverUrl, token);
      } else if (catpaw.getItem(parentId)) {
        catBranch = true;
        const catRec = catpaw.getItem(parentId);
        if (catRec.kind === 'class') {
          try {
            const page = await catCategoryItems(catRec, { start, limit, userId: user.id, serverUrl, token });
            items = page.items; catPaged = true; catTotal = page.total;
          } catch (e) { console.error('[catpaw] category failed', catRec.key, e.message); }
        } else {
          try { items = await catChildrenItems(catRec, { userId: user.id, serverUrl, token }); }
          catch (e) { console.error('[catpaw] children failed', catRec.id, e.message); }
        }
      } else if (parentId.startsWith('lib-cat-') || parentId.startsWith('lib-catb-')) {
        catBranch = true; // 猫源已停用/删除，旧库 id 返回空
      } else if (!parentId) {
        items = allLibraries().filter(l => userAllowsLibrary(user, l)).map(l => ({ Name: l.name, Id: l.id, Type: 'CollectionFolder', IsFolder: true, CollectionType: l.collectionType, ServerId: SERVER_ID, ImageTags: {}, UserData: {} }));
      }
      if (includeTypes.length && !searchTerm && !catBranch) items = items.filter(i => includeTypes.includes(i.Type) || i.Type === 'CollectionFolder');
      if (url.searchParams.get('Filters')?.includes('IsFavorite')) items = items.filter(i => i.UserData?.IsFavorite);
      if (catPaged) return sendJson(res, 200, { Items: items, TotalRecordCount: catTotal, StartIndex: start });
      return sendJson(res, 200, { Items: items.slice(start, start + limit), TotalRecordCount: items.length, StartIndex: start });
    }

    if ((m = pathname.match(/^(?:\/Users\/[^/]+)?\/Items\/([^/]+)$/)) && req.method === 'GET') {
      const lib2 = allLibraries().find(l => l.id === m[1]);
      if (lib2) {
        if (!userAllowsLibrary(user, lib2)) return sendJson(res, 404, { error: 'item not found' });
        const icon = moduleIcon(lib2.moduleIds[0]);
        const childCount = lib2.catpaw ? (await catHomeClasses(lib2.catpawKey)).length : libraryRootItems(lib2, user.id).length;
        return sendJson(res, 200, { Name: lib2.name, ServerId: SERVER_ID, Id: lib2.id, Type: 'CollectionFolder', IsFolder: true, CollectionType: lib2.collectionType, ChildCount: childCount, ImageTags: { Primary: sha(icon || lib2.id).slice(0, 12) }, UserData: {} });
      }
      const catRec = catpaw.getItem(m[1]);
      if (catRec) return scopeAllows(user, 'video') ? sendJson(res, 200, await catDetailItem(catRec, user.id, serverUrl, token)) : sendJson(res, 404, { error: 'item not found' });
      const rec = registry[m[1]];
      if (!rec || !userAllowsRecord(user, rec)) return sendJson(res, 404, { error: 'item not found' });
      return sendJson(res, 200, toEmbyItem(rec, user.id, serverUrl, token));
    }

    if ((m = pathname.match(/^\/Items\/([^/]+)\/PlaybackInfo$/))) {
      const catRec = catpaw.getItem(m[1]);
      if (catRec) {
        if (!scopeAllows(user, 'video')) return sendJson(res, 404, { error: 'item not found' });
        let cur = catRec;
        if (cur.kind === 'vod') {
          if (!cur.detailAt || Date.now() - cur.detailAt > 10 * 60 * 1000) {
            try { cur = await catpaw.ensureDetail(cur.key, cur.vodId); }
            catch (e) { console.error('[catpaw] detail failed', cur.key, cur.vodId, e.message); return sendJson(res, 502, { error: '猫源详情失败：' + e.message }); }
          }
          if (cur.isSeries) return sendJson(res, 400, { error: '剧集请选择具体集数播放' });
          if (!cur.playId) return sendJson(res, 404, { error: '这部影片没有可播放的集' });
        } else if (cur.kind !== 'ep') {
          return sendJson(res, 400, { error: '该条目不能播放' });
        }
        let resolved = null;
        try { resolved = await catpaw.resolvePlay(cur); } catch (e) { console.error('[catpaw] play failed', cur.id, e.message); }
        return sendJson(res, 200, { MediaSources: [catVideoSource(cur, serverUrl, token, resolved)], PlaySessionId: crypto.randomUUID() });
      }
      const rec = registry[m[1]];
      if (!rec || !userAllowsRecord(user, rec)) return sendJson(res, 404, { error: 'item not found' });
      let resolved = null;
      try { resolved = await resolveResource(rec); } catch (e) { console.error('[playbackinfo]', e.message); }
      return sendJson(res, 200, { MediaSources: [mediaSource(rec, serverUrl, token, resolved)], PlaySessionId: crypto.randomUUID() });
    }

    if ((m = pathname.match(/^\/Audio\/([^/]+)\/stream(?:\.[a-z0-9]+)?$/i))) {
      const rec = registry[m[1]];
      if (!rec || !userAllowsRecord(user, rec)) return sendJson(res, 404, { error: 'item not found' });
      return streamResource(req, res, rec);
    }

    // ---------- 猫源视频：直链 / m3u8 播放与分片代理、剧集季与集 ----------
    if ((m = pathname.match(/^\/Videos\/([^/]+)\/(?:[^/]+\/)?stream(?:\.[a-z0-9]+)?$/i))) {
      const catRec = catpaw.getItem(m[1]);
      if (!catRec || !scopeAllows(user, 'video')) return sendJson(res, 404, { error: 'item not found' });
      let resolved;
      try { resolved = await catpaw.resolvePlay(catRec); }
      catch (e) { return sendJson(res, 502, { error: '猫源取址失败：' + e.message }); }
      return serveCatUpstream(req, res, catRec.id, resolved.url, resolved.headers, token, serverUrl);
    }
    if ((m = pathname.match(/^\/Videos\/([^/]+)\/proxy$/))) {
      const recId = m[1];
      if (!scopeAllows(user, 'video')) return sendJson(res, 404, { error: 'item not found' });
      const upstreamUrl = catUnb64Url(url.searchParams.get('u') || '');
      if (!/^https?:\/\//i.test(upstreamUrl)) return sendJson(res, 400, { error: 'bad proxy url' });
      let headers = catpaw.playHeaders(recId);
      if (!headers) {
        const catRec = catpaw.getItem(recId);
        if (catRec) { try { headers = (await catpaw.resolvePlay(catRec)).headers; } catch { headers = {}; } }
      }
      return serveCatUpstream(req, res, recId, upstreamUrl, headers || {}, token, serverUrl);
    }
    if ((m = pathname.match(/^\/(?:Users\/[^/]+\/)?Shows\/([^/]+)$/)) && req.method === 'GET') {
      const catRec = catpaw.getItem(m[1]);
      if (catRec) return scopeAllows(user, 'video') ? sendJson(res, 200, await catDetailItem(catRec, user.id, serverUrl, token)) : sendJson(res, 404, { error: 'item not found' });
    }
    if ((m = pathname.match(/^\/(?:Users\/[^/]+\/)?Shows\/([^/]+)\/(Seasons|Episodes)$/))) {
      let catRec = catpaw.getItem(m[1]);
      if (catRec) {
        if (!scopeAllows(user, 'video')) return sendJson(res, 200, { Items: [], TotalRecordCount: 0 });
        if (catRec.kind === 'vod') {
          try { await catpaw.ensureDetail(catRec.key, catRec.vodId); } catch (e) { console.error('[catpaw] detail failed', e.message); }
          catRec = catpaw.getItem(catRec.id) || catRec;
        }
        let list = [];
        if (m[2] === 'Seasons') list = catpaw.seasonsOf(catRec).map(r => catItemToEmby(r, user.id, serverUrl, token)).filter(Boolean);
        else {
          const seasonId = url.searchParams.get('seasonId') || '';
          let eps = catpaw.episodesOf(catRec);
          if (seasonId) eps = eps.filter(r => r.seasonId === seasonId);
          list = eps.map(r => catItemToEmby(r, user.id, serverUrl, token)).filter(Boolean);
        }
        return sendJson(res, 200, { Items: list, TotalRecordCount: list.length });
      }
    }

    if (pathname === '/Search/Hints') {
      const term = url.searchParams.get('SearchTerm') || '';
      const hints = [];
      const catLibs = [];
      const otherLibs = [];
      for (const lib of allLibraries()) {
        if (!userAllowsLibrary(user, lib)) continue;
        if (lib.catpaw) catLibs.push(lib); else otherLibs.push(lib);
      }
      // 视频 / 猫源结果优先，避免大量音频结果填满 50 条上限把视频挤掉
      if (catLibs.length) {
        const found = await mapLimit(catLibs, 6, l => catSearchItems(l.catpawKey, term, user.id, serverUrl, token));
        for (const item of found.flat()) {
          hints.push({ ItemId: item.Id, Id: item.Id, Name: item.Name, Type: item.Type, MediaType: 'Video', ProductionYear: item.ProductionYear });
        }
      }
      for (const lib of otherLibs) {
        for (const item of await searchItems(lib, term, user.id, serverUrl, token)) {
          hints.push({ ItemId: item.Id, Id: item.Id, Name: item.Name, Type: item.Type, MediaType: 'Audio', ProductionYear: item.ProductionYear });
        }
      }
      return sendJson(res, 200, { SearchHints: hints.slice(0, 50), TotalRecordCount: hints.length });
    }

    if ((m = pathname.match(/^\/Users\/[^/]+\/FavoriteItems\/([^/]+)$/))) {
      const rec = registry[m[1]];
      if (rec && !userAllowsRecord(user, rec)) return sendJson(res, 404, { error: 'item not found' });
      setFavorite(user.id, m[1], req.method === 'POST');
      return sendJson(res, 200, rec ? toEmbyItem(rec, user.id, serverUrl, token).UserData : {});
    }
    if ((m = pathname.match(/^\/Users\/[^/]+\/PlayedItems\/([^/]+)$/))) {
      const recP = registry[m[1]];
      if (recP && !userAllowsRecord(user, recP)) return sendJson(res, 404, { error: 'item not found' });
      const d = ud(user.id, m[1]);
      d.played = req.method === 'POST';
      if (d.played) { saveResume(user.id, m[1], 0, parseDurationSec(registry[m[1]]?.raw || {}), { finished: true, source: 'emby' }); recordPlay(user.id, m[1], 0, true); }
      saveUserData();
      return sendJson(res, 200, {});
    }
    if (pathname.startsWith('/Sessions/Playing')) {
      const body = await readBody(req).catch(() => ({}));
      const itemId = body.ItemId || url.searchParams.get('ItemId');
      if (itemId) {
        const d = ud(user.id, itemId);
        const dur = Number(body.RunTimeTicks || 0) / TICKS || parseDurationSec(registry[itemId]?.raw || {});
        const sec = body.PositionTicks != null ? Number(body.PositionTicks) / TICKS : null;
        if (sec != null) saveResume(user.id, itemId, sec, dur, { source: 'emby' });
        if (pathname.endsWith('/Stopped')) {
          d.playCount = (d.playCount || 0) + 1; d.lastPlayed = Date.now();
          recordPlay(user.id, itemId, sec || dur || 0, true);
        }
        saveUserData();
      }
      res.writeHead(204); return res.end();
    }
    if (pathname === '/Sessions/Capabilities' || pathname === '/Sessions/Capabilities/Full') { res.writeHead(204); return res.end(); }
    if ((m = pathname.match(/^\/(?:Audio|Items)\/([^/]+)\/Lyrics$/))) {
      const rec = registry[m[1]];
      if (!rec || !userAllowsRecord(user, rec)) return sendJson(res, 404, { error: 'item not found' });
      const ly = await fetchLyrics(rec);
      if (!ly.lines.length) return sendJson(res, 404, { error: 'no lyrics' });
      return sendJson(res, 200, {
        Metadata: { Artist: ly.artist, Album: ly.album, Title: ly.title, IsSynced: ly.synced },
        Lyrics: ly.lines.map(l => ({ Text: l.text, Start: l.startMs == null ? undefined : Math.round(l.startMs * 10000) })),
      });
    }
    if (pathname === '/Artists' || pathname === '/Artists/AlbumArtists') {
      const map = new Map();
      for (const rec of Object.values(registry)) {
        if (!userAllowsRecord(user, rec)) continue;
        for (const pp of rec.raw?.peoples || []) {
          const name = clean(pp.title || pp.name); if (!name || map.has(name)) continue;
          map.set(name, { Name: name, ServerId: SERVER_ID, Id: artistIdOf(name), Type: 'MusicArtist', IsFolder: true,
            ImageTags: { Primary: sha(posterOf(rec.raw || {}) || name).slice(0, 12) }, UserData: { IsFavorite: false } });
        }
      }
      const items = [...map.values()].sort((a, b) => a.Name.localeCompare(b.Name, 'zh'));
      const start = Number(url.searchParams.get('StartIndex') || 0), limit = Number(url.searchParams.get('Limit') || 200);
      return sendJson(res, 200, { Items: items.slice(start, start + limit), TotalRecordCount: items.length, StartIndex: start });
    }
    if (pathname === '/MusicGenres' || pathname === '/Genres') {
      if (!scopeAllows(user, 'music')) return sendJson(res, 200, { Items: [], TotalRecordCount: 0 });
      const lib = baseLibraries()[0];
      const items = libraryRootItems(lib, user.id)
        .filter(e => classifyEntry(registry[e.Id]?.entryId || '') === 'genre')
        .map(e => ({ Name: e.Name, ServerId: SERVER_ID, Id: e.Id, Type: 'MusicGenre', IsFolder: true,
          ImageTags: e.ImageTags, UserData: { IsFavorite: false } }));
      return sendJson(res, 200, { Items: items, TotalRecordCount: items.length });
    }
    if ((m = pathname.match(/^\/Items\/([^/]+)\/Images\//))) {
      const catImg = catpaw.getItem(m[1]);
      if (catImg) return serveCover(req, res, m[1], catImg.pic || '', catImg.name);
      const rec = registry[m[1]];
      const lib3 = allLibraries().find(l => l.id === m[1]);
      const poster = lib3 ? moduleIcon(lib3.moduleIds[0]) : (rec ? (posterOf(rec.raw || {}) || moduleIcon(rec.moduleId)) : '');
      return serveCover(req, res, m[1], poster, rec?.raw?.title || lib3?.name);
    }
    if (/^\/Items\/[^/]+\/(Similar|ThemeMedia|Ancestors|SpecialFeatures)$/.test(pathname)) {
      return sendJson(res, 200, pathname.endsWith('ThemeMedia') ? {} : []);
    }
    return sendJson(res, 404, { error: 'not implemented: ' + pathname });
  } catch (e) {
    console.error('[server]', req.method, pathname, e.message);
    if (!res.headersSent) sendJson(res, 500, { error: e.message });
  }
});

// ---------- 歌词（模块 loadSubtitle -> LRC 解析）----------
function parseLrc(text) {
  const lines = []; let offset = 0;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const off = rawLine.match(/^\[offset:([+-]?\d+)\]/i);
    if (off) { offset = Number(off[1]) || 0; continue; }
    const stamps = [...rawLine.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    const txt = rawLine.replace(/\[[^\]]*\]/g, '').trim();
    if (!txt) continue;
    if (!stamps.length) { if (!/^\[(ti|ar|al|by|re|ve):/i.test(rawLine)) lines.push({ startMs: null, text: txt }); continue; }
    for (const st of stamps) {
      const frac = st[3] ? Number(st[3].padEnd(3, '0').slice(0, 3)) : 0;
      lines.push({ startMs: Math.max(0, (Number(st[1]) * 60 + Number(st[2])) * 1000 + frac - offset), text: txt });
    }
  }
  lines.sort((a, b) => (a.startMs ?? 1e15) - (b.startMs ?? 1e15));
  return lines;
}
async function fetchLyrics(rec) {
  const raw = rec.raw || {};
  const title = clean(raw.title || raw.name), album = clean(raw.albumName) || rec.parentTitle || '';
  const artist = clean((raw.peoples || [])[0]?.title || (raw.peoples || [])[0]?.name || raw.singer || raw.artist || '');
  const empty = { title, album, artist, synced: false, lines: [] };
  if (!rec || rec.entryId) return empty;
  try {
    return await cached('lyrics:' + rec.id, 6 * 3600 * 1000, async () => {
      const mod = enabledModule(rec.moduleId);
      let tracks = [];
      if (mod && typeof mod.loadSubtitle === 'function') {
        try {
          tracks = await withTimeout(mod.loadSubtitle({
            id: String(raw.id || ''), type: 'other', seriesName: String(rec.parentTitle || ''),
            episodeName: title, link: String(rec.link || ''), season: '1', episode: String(raw.episode || 1),
          }), 20000, 'loadSubtitle');
        } catch (e) { console.error('[lyrics]', rec.moduleId, e.message); }
      }
      let track = (Array.isArray(tracks) ? tracks : []).find(t => t && (t.url || t.data));
      if (!track) {
        // 兜底：取址结果里挂的歌词轨（部分模块只在 loadResource 里带）
        try {
          const resolved = await resolveResource(rec);
          track = [...(resolved.subtitles || []), ...(resolved.externalSubtitles || []), ...(resolved.subtitleTracks || [])]
            .find(t => t && (t.url || t.data));
        } catch { /* 取址失败就无歌词 */ }
      }
      if (!track) return empty;
      let text = '';
      const u = String(track.url || '');
      if (u.startsWith('data:')) {
        const comma = u.indexOf(',');
        text = /;base64/i.test(u.slice(0, comma)) ? Buffer.from(u.slice(comma + 1), 'base64').toString('utf8') : decodeURIComponent(u.slice(comma + 1));
      } else if (/^https?:\/\//.test(u)) {
        const resp = await safeFetch(u, { headers: track.customHeaders || {}, signal: AbortSignal.timeout(10000) });
        if (!resp.ok) return empty;
        text = (await resp.text()).slice(0, 512 * 1024);
      }
      const lines = parseLrc(text);
      return { title, album, artist, synced: lines.some(l => l.startMs != null), lines };
    }).then(ly => { if (!ly.lines.length) cache.delete('lyrics:' + rec.id); return ly; });
  } catch { return empty; }
}

// ---------- OpenSubsonic (/rest/*) ----------
function subAuth(url) {
  const u = url.searchParams.get('u') || '';
  const user = config.users.find(x => x.name === u);
  if (!user) return null;
  const p = url.searchParams.get('p') || '';
  if (p) {
    const plain = p.startsWith('enc:') ? Buffer.from(p.slice(4), 'hex').toString('utf8') : p;
    return verifyPassword(plain, user.password) ? user : null;
  }
  // Subsonic t+s token 鉴权（Rex 音乐实际使用 t+s）：使用 AES-256-GCM 加密存盘的 subSecret 内存解密校验
  const t = url.searchParams.get('t') || '';
  const salt = url.searchParams.get('s') || '';
  if (t && salt) {
    const plain = decryptSecret(user.subSecret, TOKEN_SECRET);
    if (plain != null) return verifySubsonicToken(t, salt, plain) ? user : null;
    console.log('[subsonic] t+s auth but no subSecret for user', user.name, '- re-save password in panel or login via Emby once');
  }
  return null;
}
function subJson(res, obj, code = 200) {
  return sendJson(res, code, { 'subsonic-response': { status: obj.error ? 'failed' : 'ok', version: '1.16.1', type: 'navidrome', serverVersion: APP_VERSION, openSubsonic: true, ...obj } });
}
function subErr(res, code, message) { return subJson(res, { error: { code, message } }, 200); }
const artistIdOf = name => 'rx-artist-' + sha(name);
// 封面 id 带版本：真实封面就绪后 id 变化，绕开客户端按 id 缓存的旧图标
function coverArtId(rec) {
  const poster = posterOf(rec?.raw || {});
  return poster && poster !== moduleIcon(rec.moduleId) ? rec.id + '~' + sha(poster).slice(0, 8) : rec.id;
}
function subSong(rec, userId) {
  const raw = rec.raw || {};
  const peoples = Array.isArray(raw.peoples) ? raw.peoples : [];
  const artist = clean(peoples[0]?.title || peoples[0]?.name || raw.singer || raw.artist || '') || '未知歌手';
  const d = userData[userId]?.[rec.id] || {};
  return {
    id: rec.id, parent: rec.parentId, isDir: false, title: clean(raw.title || raw.name) || '未命名',
    album: clean(raw.albumName) || rec.parentTitle || '', albumId: rec.parentId,
    artist, artistId: (artist === '未知歌手' || artist === '群星') && rec.parentId && registry[rec.parentId] && !registry[rec.parentId].entryId ? rec.parentId : artistIdOf(artist), coverArt: coverArtId(rec),
    duration: parseDurationSec(raw), size: Math.round(parseDurationSec(raw) * (rec.container === 'flac' ? 1000 : 320) * 1000 / 8) || undefined, samplingRate: 44100, channelCount: 2, discNumber: 1, isVideo: false, explicitStatus: 'clean',
    bitRate: rec.container === 'flac' ? 1000 : 320, suffix: rec.container || 'mp3', contentType: MIME[rec.container] || 'audio/mpeg',
    path: clean(raw.title || rec.id), type: 'music', playCount: Number(d.playCount || 0),
    starred: favoriteAtOf(rec.id) ? new Date(favoriteAtOf(rec.id)).toISOString() : undefined,
    created: new Date(rec.at || Date.now()).toISOString(),
    year: Number(String(raw.year || '').match(/\d{4}/)?.[0]) || undefined,
    genre: clean(raw.genreTitle) || undefined, track: Number(raw.episode || raw.episodeNumber) || undefined,
  };
}
function subAlbum(rec, userId, songs) {
  const raw = rec.raw || {};
  const peoples = Array.isArray(raw.peoples) ? raw.peoples : [];
  const artist = clean(peoples[0]?.title || peoples[0]?.name || raw.singer || '') || '群星';
  const d = userData[userId]?.[rec.id] || {};
  // 歌单类卡片 artistId 指向歌单本身：Rex 点歌手名走 getArtist，
  // 服务端把歌单当 artist 返回（专辑区=同分区卡片，歌曲区=getTopSongs
  // 返回歌单曲目），得到流派页那种顶部唱片+歌曲/专辑分区布局。
  // 卡片本身点开仍是专辑页——页面类型由客户端按接口决定，专辑对象
  // 没有字段能切换，硬改会让播放/收藏/队列 id 对不上。
  const isPlaylistCard = !isSong(raw);
  const parentEntry = registry[rec.parentId];
  const genreName = clean(parentEntry?.entryId ? parentEntry.raw?.title : '') || clean(raw.genreTitle) || '';
  return {
    id: rec.id, name: clean(raw.title || raw.name) || '未命名', title: clean(raw.title || raw.name) || '未命名',
    artist, artistId: isPlaylistCard ? rec.id : artistIdOf(artist), coverArt: coverArtId(rec),
    displayArtist: artist, artists: [{ id: isPlaylistCard ? rec.id : artistIdOf(artist), name: artist }],
    albumArtists: [{ id: isPlaylistCard ? rec.id : artistIdOf(artist), name: artist }],
    genres: genreName ? [{ name: genreName }] : [], isCompilation: artist === '群星', explicitStatus: 'clean',
    songCount: songs ? songs.length : (rec.childCount ?? 0),
    duration: songs ? songs.reduce((a, x) => a + (x.duration || 0), 0) : 0,
    created: new Date(rec.at || Date.now()).toISOString(),
    year: Number(String(raw.year || '').match(/\d{4}/)?.[0]) || undefined,
    genre: genreName || undefined, parent: rec.parentId, isDir: true, playCount: Number(d.playCount || 0),
    starred: favoriteAtOf(rec.id) ? new Date(favoriteAtOf(rec.id)).toISOString() : undefined,
    ...(songs ? { song: songs } : {}),
  };
}
const FAVORITES_PLAYLIST_ID = 'rx-favorites';
// 收藏合并所有账号读取：夏恩可能用 admin 在 Emby 收藏、用「夏恩」账号在 Subsonic 看，
// 按账号隔离会导致收藏列表为空。写入仍记在当前账号，取消收藏时清掉所有账号的标记。
function favoriteEntries() {
  const byId = new Map();
  for (const perUser of Object.values(userData)) {
    for (const [id, d] of Object.entries(perUser || {})) {
      if (!d.favorite) continue;
      const prev = byId.get(id);
      if (!prev || (d.favoriteAt || 0) > (prev.favoriteAt || 0)) byId.set(id, d);
    }
  }
  return [...byId.entries()].sort((a, b) => (b[1].favoriteAt || 0) - (a[1].favoriteAt || 0));
}
function starredRecs() {
  const out = [];
  for (const [id, d] of favoriteEntries()) {
    if (!registry[id] && d.snapshot) {
      // registry 丢失（重启/更新时未落盘）时用收藏时存的快照重建条目
      registry[id] = { id, ...d.snapshot };
      saveRegistry();
    }
    if (registry[id]) out.push(registry[id]);
  }
  return out;
}
function setFavorite(userId, id, fav) {
  id = String(id || '').split('~')[0];
  if (!id) return;
  if (fav) {
    const d = ud(userId, id);
    d.favorite = true; d.favoriteAt = Date.now();
    const rec = registry[id];
    if (rec) d.snapshot = { moduleId: rec.moduleId, libraryId: rec.libraryId, link: rec.link, parentId: rec.parentId, kind: rec.kind, order: rec.order, parentTitle: rec.parentTitle, raw: rec.raw, at: rec.at };
  } else {
    for (const perUser of Object.values(userData)) {
      const d = perUser?.[id];
      if (d) { d.favorite = false; delete d.favoriteAt; }
    }
  }
  saveUserData();
}

// ---------- 用户歌单（createPlaylist/updatePlaylist，含 Rex「我喜欢」）----------
// Rex 点「收藏」可能走 setRating，也可能把歌加进「我喜欢」歌单而不是 star；
// 两条路都落到收藏，首页第三排 starred 才有内容。歌单存 config.playlists。
config.playlists ||= [];
function snapshotOf(rec) {
  return rec ? { moduleId: rec.moduleId, libraryId: rec.libraryId, link: rec.link, parentId: rec.parentId, kind: rec.kind, order: rec.order, parentTitle: rec.parentTitle, raw: rec.raw, at: rec.at } : null;
}
function ensureRec(id) {
  id = String(id || '').split('~')[0];
  if (registry[id]) return registry[id];
  for (const pl of config.playlists || []) {
    const snap = pl.snapshots?.[id];
    if (snap) { registry[id] = { id, ...snap }; saveRegistry(); return registry[id]; }
  }
  return null;
}
function isLikedPlaylist(pl) { return /我喜欢|我的收藏|favorites?|liked/i.test(pl?.name || ''); }
function playlistSongs(pl, userId) {
  const out = [];
  for (const id of pl.songIds || []) {
    const rec = ensureRec(id);
    if (rec) out.push(subSong(rec, userId));
  }
  return out;
}
function subPlaylist(pl, userId, withSongs) {
  const songs = playlistSongs(pl, userId);
  return {
    id: pl.id, name: pl.name, owner: pl.owner || '', public: pl.public !== false,
    songCount: songs.length, duration: songs.reduce((a, x) => a + (x.duration || 0), 0),
    created: new Date(pl.created || Date.now()).toISOString(),
    changed: new Date(pl.changed || pl.created || Date.now()).toISOString(),
    coverArt: songs[0]?.coverArt || pl.id,
    ...(withSongs ? { entry: songs } : {}),
  };
}
function addToPlaylist(user, pl, ids) {
  pl.songIds ||= []; pl.snapshots ||= {};
  let added = 0;
  for (const rawId of ids) {
    const id = String(rawId || '').split('~')[0];
    if (!id) continue;
    const rec = ensureRec(id);
    if (rec) pl.snapshots[id] = snapshotOf(rec);
    if (!pl.songIds.includes(id)) { pl.songIds.push(id); added++; }
    if (isLikedPlaylist(pl)) setFavorite(user.id, id, true);
  }
  pl.changed = Date.now();
  saveConfig();
  return added;
}

async function starredSongs(userId) {
  const out = [], seen = new Set();
  for (const r of starredRecs()) {
    if (r.kind === 'track' || isSong(r.raw || {})) {
      if (!seen.has(r.id)) { seen.add(r.id); out.push(subSong(r, userId)); }
    } else if (!r.entryId) {
      // 收藏的是专辑/歌单：展开其曲目进收藏歌曲列表
      try {
        const items = await detailItems(r, userId, '', '');
        for (const it of items) {
          if (it.Type === 'Audio' && !seen.has(it.Id)) { seen.add(it.Id); out.push(subSong(registry[it.Id], userId)); }
        }
      } catch { /* 展开失败跳过 */ }
    }
  }
  return out;
}
function starredAlbums(userId) {
  const seen = new Set(), out = [];
  const favAt = new Map(favoriteEntries().map(([id, d]) => [id, d.favoriteAt]));
  for (const r of starredRecs()) {
    const isTrack = r.kind === 'track' || isSong(r.raw || {});
    // 收藏歌曲时把其所属专辑/歌单也放进收藏专辑行，Rex 首页第三排「我的收藏」才有内容
    const albumRec = isTrack ? registry[r.parentId] : r;
    if (!albumRec || albumRec.entryId || String(albumRec.id).startsWith('lib-') || seen.has(albumRec.id)) continue;
    seen.add(albumRec.id);
    // 专辑本身没封面时用收藏歌曲的封面，避免收藏排空封面
    if (!posterOf(albumRec.raw || {}) && posterOf(r.raw || {})) {
      albumRec.raw = { ...(albumRec.raw || {}), coverUrl: posterOf(r.raw) };
      saveRegistry();
    }
    const a = subAlbum(albumRec, userId);
    if (!a.starred) a.starred = new Date(favAt.get(r.id) || Date.now()).toISOString();
    out.push(a);
  }
  return out;
}
async function subAlbums(userId, limit = 30, group = null) {
  const lib = baseLibraries()[0];
  let entries = libraryRootItems(lib, userId).filter(e => registry[e.Id]?.moduleId === 'xiaen.music' && !/podcast/i.test(registry[e.Id]?.entryId || ''));
  if (group) entries = entries.filter(e => entryGroup(registry[e.Id]?.entryId || '') === group);
  entries = entries.slice(0, 24);
  const out = [], seen = new Set();
  for (let i = 0; i < entries.length; i += 6) {
    const batch = await Promise.all(entries.slice(i, i + 6).map(async e => {
      try { return await entryItems(registry[e.Id], userId, '', ''); } catch { return []; }
    }));
    for (const items of batch) for (const it of items) {
      if (it.Type === 'Audio' || seen.has(it.Id)) continue;
      seen.add(it.Id); out.push(subAlbum(registry[it.Id], userId));
    }
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}
async function subSongsFromAlbums(userId, albumLimit = 6, songLimit = 50) {
  const albums = await subAlbums(userId, albumLimit);
  const songs = [];
  for (const a of albums) {
    try {
      const items = await detailItems(registry[a.id], userId, '', '');
      for (const it of items) if (it.Type === 'Audio') songs.push(subSong(registry[it.Id], userId));
    } catch { /* ignore */ }
    if (songs.length >= songLimit) break;
  }
  return songs.slice(0, songLimit);
}
const shuffle = a => a.map(x => [Math.random(), x]).sort((x, y) => x[0] - y[0]).map(x => x[1]);

// Subsonic 入口分流：全部分区（含歌单类）->流派/文件夹行浏览，歌手类->艺术家（不进列表），登录类隐藏。
// 歌单类不能进 getPlaylists：Rex 点 playlist 直接播放，无法浏览分区内容。
function classifyEntry(entryId) {
  if (/^(login|logout)-/.test(entryId)) return 'hidden';
  return 'genre';
}
let coverWarmRunning = false, coverWarmLastAt = 0;
async function prewarmEntryCovers(force = false) {
  if (coverWarmRunning) return;
  // 限流：10 分钟内不重复预热（getPlaylists 等请求不得反复触发模块调用挤占事件循环）
  if (!force && Date.now() - coverWarmLastAt < 10 * 60 * 1000) return;
  coverWarmRunning = true; coverWarmLastAt = Date.now();
  try {
    const lib = baseLibraries()[0];
    const entries = libraryRootItems(lib, '').filter(e => classifyEntry(registry[e.Id]?.entryId || '') !== 'hidden');
    const queue = entries.filter(e => { const r = registry[e.Id]; return !r.raw?.coverUrl || r.raw.coverUrl === moduleIcon(r.moduleId); })
      .sort((a, b) => (/^(featuredPlaylists|playlists|blRow|spChartRow|spThisIsRow|amPickRow)$/.test(registry[a.Id]?.entryId || '') ? 0 : 1) - (/^(featuredPlaylists|playlists|blRow|spChartRow|spThisIsRow|amPickRow)$/.test(registry[b.Id]?.entryId || '') ? 0 : 1));
    // 单并发 + 间隔：预热是后台活，不能和面板/播放抢事件循环
    for (const e of queue) {
      const rec = registry[e.Id];
      try {
        const items = await entryItems(rec, '', '', '');
        const first = items.find(it => posterOf(registry[it.Id]?.raw || {}));
        if (first) { rec.raw.coverUrl = posterOf(registry[first.Id].raw); rec.childCount = items.length; saveRegistry(); }
      } catch { /* ignore */ }
      await new Promise(r => setTimeout(r, 800));
    }
    console.log('[rexemby] entry covers prewarmed', queue.length);
  } finally { coverWarmRunning = false; }
}

// 卡片同分区兄弟卡（模块顺序）：唱片页专辑区
function siblingCards(rec) {
  return Object.values(registry)
    .filter(r => r.parentId && r.parentId === rec.parentId && r.kind !== 'track' && !isSong(r.raw || {}))
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
}
function cardArtist(rec, userId) {
  const album = siblingCards(rec).map(r => subAlbum(r, userId));
  if (!album.some(a => a.id === rec.id)) album.unshift(subAlbum(rec, userId));
  return { id: rec.id, name: clean(rec.raw?.title || rec.raw?.name) || '歌单', albumCount: album.length,
    coverArt: coverArtId(rec), artistImageUrl: posterOf(rec.raw || {}) || undefined,
    starred: favoriteAtOf(rec.id) ? new Date(favoriteAtOf(rec.id)).toISOString() : undefined, album };
}
async function cardSongs(rec, userId) {
  const items = rec.entryId ? await entryItems(rec, userId, '', '') : await detailItems(rec, userId, '', '');
  return items.filter(i => i.Type === 'Audio').map(i => subSong(registry[i.Id], userId));
}
function findCardByTitle(title) {
  const t = clean(title);
  return Object.values(registry).find(r => !r.entryId && r.kind !== 'track' && !isSong(r.raw || {}) && clean(r.raw?.title || r.raw?.name) === t) || null;
}

async function subsonicApi(req, res, url, pathname) {
  const method = pathname.replace(/^\/rest\//, '').replace(/\.view$/, '');
  const user = subAuth(url);
  if (!user) return subErr(res, 40, 'Wrong username or password');
  const q = url.searchParams;
  // 有些客户端用 POST 把参数放 body（form/json），合并进来，star/scrobble 才不丢参数
  if (req.method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    for (const [k, v] of Object.entries(body || {})) {
      if (Array.isArray(v)) v.forEach(x => q.append(k, String(x)));
      else if (v !== undefined && v !== null && !q.has(k)) q.set(k, String(v));
    }
  }
  try {
    // 内容分类权限：没有 music 权限的账号（如只看影视）Subsonic 一律给空结果，不让客户端报错
    if (!scopeAllows(user, 'music')) {
      const emptyMap = {
        getMusicFolders: { musicFolders: { musicFolder: [] } },
        getGenres: { genres: { genre: [] } },
        getAlbumList2: { albumList2: { album: [] } },
        getAlbumList: { albumList2: { album: [] } },
        getRandomSongs: { randomSongs: { song: [] } },
        getSongsByGenre: { songsByGenre: { song: [] } },
        getArtists: { artists: { ignoredArticles: '', index: [] } },
        getIndexes: { indexes: { ignoredArticles: '', index: [] } },
        search3: { searchResult3: { artist: [], album: [], song: [] } },
        search2: { searchResult2: { artist: [], album: [], song: [] } },
        getStarred2: { starred2: { artist: [], album: [], song: [] } },
        getStarred: { starred: { artist: [], album: [], song: [] } },
        getPlaylists: { playlists: { playlist: [] } },
        getTopSongs: { topSongs: { song: [] } },
        getSimilarSongs2: { similarSongs2: { song: [] } },
        getSimilarSongs: { similarSongs2: { song: [] } },
        getPlayQueue: { playQueue: { entry: [], current: null, position: 0 } },
      };
      if (Object.prototype.hasOwnProperty.call(emptyMap, method)) return subJson(res, emptyMap[method]);
      if (['getAlbum', 'getSong', 'getArtist', 'getPlaylist', 'getArtistInfo2', 'getArtistInfo', 'getAlbumInfo2', 'stream', 'download', 'getLyricsBySongId', 'getLyrics'].includes(method)) return subErr(res, 70, 'Not found');
    }
    switch (method) {
      case 'ping': return subJson(res, {});
      case 'getLicense': return subJson(res, { license: { valid: true, email: '', licenseExpires: '2099-01-01T00:00:00.000Z' } });
      case 'getOpenSubsonicExtensions': return subJson(res, { openSubsonicExtensions: [
        { name: 'formPost', versions: [1] },
        { name: 'transcodeOffset', versions: [1] },
        { name: 'songLyrics', versions: [1] },
        { name: 'indexBasedQueue', versions: [1] },
        { name: 'playbackReport', versions: [1] },
        { name: 'topSongsByArtistId', versions: [1] },
      ] });
      case 'getMusicFolders': return subJson(res, { musicFolders: { musicFolder: musicFolders().map(f => ({ id: f.id, name: f.name })) } });
      case 'getScanStatus': return subJson(res, { scanStatus: { scanning: false, count: Object.keys(registry).length } });
      case 'getUser': return subJson(res, { user: { username: user.name, email: '', adminRole: true, settingsRole: true, downloadRole: true, uploadRole: true, playlistRole: true, coverArtRole: true, commentRole: true, podcastRole: true, streamRole: true, jukeboxRole: true, shareRole: true, videoConversionRole: true, scrobblingEnabled: true, maxBitRate: 0, folder: [1] } });
      case 'getNowPlaying': return subJson(res, { nowPlaying: { entry: [] } });
      case 'getInternetRadioStations': return subJson(res, { internetRadioStations: { internetRadioStation: [] } });
      case 'getGenres': {
        const lib = baseLibraries()[0];
        const genre = libraryRootItems(lib, user.id)
          .filter(e => classifyEntry(registry[e.Id]?.entryId || '') === 'genre')
          .map(e => ({ value: e.Name, songCount: registry[e.Id]?.childCount ?? 0, albumCount: registry[e.Id]?.childCount ?? 0 }));
        return subJson(res, { genres: { genre } });
      }
      case 'getAlbumList2': case 'getAlbumList': {
        const type = q.get('type') || 'newest';
        const size = Math.min(Number(q.get('size') || 20), 100);
        let albums;
        if (type === 'frequent' || type === 'recent') {
          const ranked = Object.values(playStats.items).sort((a, b) => type === 'frequent' ? (b.plays - a.plays) : ((b.lastAt || 0) - (a.lastAt || 0)));
          const seenA = new Set(); albums = [];
          for (const it of ranked) {
            const rec = registry[it.id]; if (!rec) continue;
            const albumRec = (rec.kind === 'track' || isSong(rec.raw || {})) ? registry[rec.parentId] : rec;
            if (!albumRec || albumRec.entryId || String(albumRec.id).startsWith('lib-') || seenA.has(albumRec.id)) continue;
            seenA.add(albumRec.id); albums.push(subAlbum(albumRec, user.id));
            if (albums.length >= size) break;
          }
          if (!albums.length) albums = await subAlbums(user.id, size);
        } else if (type === 'starred') {
          albums = starredAlbums(user.id);
        } else if (type === 'byGenre' && q.get('genre')) {
          const lib = baseLibraries()[0];
          const entry = libraryRootItems(lib, user.id).find(e => e.Name === q.get('genre'));
          albums = [];
          if (entry) {
            const items = await entryItems(registry[entry.Id], user.id, '', '');
            albums = items.filter(it => it.Type !== 'Audio').map(it => subAlbum(registry[it.Id], user.id));
            if (!albums.length) albums = items.slice(0, size).map(it => subAlbum(registry[it.Id], user.id));
          }
          if (!albums.length) {
            const card = findCardByTitle(q.get('genre'));
            if (card) albums = siblingCards(card).map(r => subAlbum(r, user.id));
          }
          if (!albums.length) albums = (await subAlbums(user.id, 60)).filter(a => (a.genre || '').includes(q.get('genre')));
        } else {
          const folder = musicFolders().find(f => String(f.id) === q.get('musicFolderId'));
          if (folder?.comboId || folder?.customModuleId) {
            const lib = allLibraries().find(l => l.id === folder.comboId || l.id === 'lib-custom-' + folder.customModuleId);
            albums = [];
            if (lib) for (const entry of libraryRootItems(lib, user.id)) {
              try {
                const items = await entryItems(registry[entry.Id], user.id, '', '');
                albums.push(...items.filter(it => it.Type !== 'Audio').map(it => subAlbum(registry[it.Id], user.id)));
                if (!items.some(it => it.Type !== 'Audio')) albums.push(...items.map(it => subAlbum(registry[it.Id], user.id)));
              } catch { /* ignore */ }
            }
          } else if (folder?.entryId) {
            const lib = baseLibraries()[0];
            const entry = libraryRootItems(lib, user.id).find(e => registry[e.Id]?.entryId === folder.entryId);
            albums = [];
            if (entry) {
              const items = await entryItems(registry[entry.Id], user.id, '', '');
              albums = items.filter(it => it.Type !== 'Audio').map(it => subAlbum(registry[it.Id], user.id));
              if (!albums.length) albums = items.map(it => subAlbum(registry[it.Id], user.id));
            }
          } else {
            albums = await subAlbums(user.id, Math.max(size, 60), folder?.group || null);
          }
          if (type === 'random') albums = shuffle(albums);
          else if (type === 'alphabeticalByName') albums.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
          else if (type === 'byYear') albums = albums.filter(a => a.year && a.year >= Number(q.get('fromYear') || 0) && a.year <= Number(q.get('toYear') || 9999));
        }
        // 分区内排序按模块顺序：created 按位置递减，客户端按 newest 排也不乱
        if (type !== 'random' && type !== 'alphabeticalByName' && type !== 'starred') {
          const base = Date.now();
          albums.forEach((a, i) => { a.created = new Date(base - i * 60000).toISOString(); });
        }
        const offset = Math.max(Number(q.get('offset') || 0), 0);
        return subJson(res, { albumList2: { album: albums.slice(offset, offset + size) } });
      }
      case 'getRandomSongs': {
        const size = Math.min(Number(q.get('size') || 50), 100);
        const songs = shuffle(await subSongsFromAlbums(user.id, 8, 120)).slice(0, size);
        return subJson(res, { randomSongs: { song: songs } });
      }
      case 'getArtists': case 'getIndexes': {
        // 歌手顺序按模块：musicArtists(歌手) 在前、artistRow(艺人) 在后，去重保序
        const lib = baseLibraries()[0];
        const map = new Map();
        for (const entryId of ['musicArtists', 'artistRow']) {
          const entry = libraryRootItems(lib, user.id).find(e => registry[e.Id]?.entryId === entryId);
          if (!entry) continue;
          try {
            const items = await entryItems(registry[entry.Id], user.id, '', '');
            for (const it of items) {
              const name = clean(it.Name);
              if (!name || map.has(name)) continue;
              map.set(name, { id: it.Id, name, albumCount: 0, coverArt: coverArtId(registry[it.Id]) });
            }
          } catch { /* ignore */ }
        }
        if (!map.size) {
          for (const a of await subAlbums(user.id, 120)) {
            if (!a.artist || a.artist === '群星' || map.has(a.artist)) continue;
            map.set(a.artist, { id: artistIdOf(a.artist), name: a.artist, albumCount: 0, coverArt: a.coverArt });
          }
        }
        const artists = [...map.values()];
        const index = artists.length ? [{ name: '#', artist: artists }] : [];
        return subJson(res, method === 'getArtists' ? { artists: { ignoredArticles: '', index } } : { indexes: { ignoredArticles: '', index } });
      }
      case 'getArtist': {
        const id = q.get('id') || '';
        const rec = registry[id];
        // 歌单/专辑/genre 卡：把卡片当 artist，专辑区=同分区卡（模块顺序），
        // 歌曲区由 getTopSongs(id=卡片) 返回卡片曲目 -> 流派页那种唱片布局
        if (rec && !rec.entryId) return subJson(res, { artist: cardArtist(rec, user.id) });
        if (rec?.entryId) {
          const items = await entryItems(rec, user.id, '', '');
          const album = items.filter(i => i.Type !== 'Audio').map(i => subAlbum(registry[i.Id], user.id));
          return subJson(res, { artist: { id, name: clean(rec.raw?.title) || '分区', albumCount: album.length, coverArt: coverArtId(rec), album } });
        }
        // 真歌手 id（rx-artist-哈希）：按 peoples 署名找其卡片
        const cards = Object.values(registry).filter(r => !r.entryId && r.kind !== 'track' && !isSong(r.raw || {})
          && (r.raw?.peoples || []).some(pp => artistIdOf(clean(pp.title || pp.name)) === id));
        if (cards.length) {
          const name = clean((cards[0].raw.peoples || []).find(pp => artistIdOf(clean(pp.title || pp.name)) === id)?.title) || '歌手';
          const album = cards.sort((a, b) => (a.order ?? 999) - (b.order ?? 999)).map(r => subAlbum(r, user.id));
          return subJson(res, { artist: { id, name, albumCount: album.length, coverArt: album[0]?.coverArt, album } });
        }
        return subErr(res, 70, 'Artist not found');
      }
      case 'getSongsByGenre': {
        // 流派页歌曲区：genre=分区名时展开该分区卡片曲目，否则按 genreTitle 过滤
        const genre = q.get('genre') || '';
        const count = Math.min(Number(q.get('count') || 50), 100);
        let songs = [];
        const lib = baseLibraries()[0];
        const entry = libraryRootItems(lib, user.id).find(e => e.Name === genre);
        if (!entry) {
          const card = findCardByTitle(genre);
          if (card) songs = await cardSongs(card, user.id);
        }
        if (entry) {
          const items = await entryItems(registry[entry.Id], user.id, '', '');
          songs = items.filter(i => i.Type === 'Audio').map(i => subSong(registry[i.Id], user.id));
          for (const it of items.filter(i => i.Type !== 'Audio').slice(0, 6)) {
            if (songs.length >= count) break;
            try {
              const tracks = await detailItems(registry[it.Id], user.id, '', '');
              songs.push(...tracks.filter(t => t.Type === 'Audio').map(t => subSong(registry[t.Id], user.id)));
            } catch { /* ignore */ }
          }
        }
        if (!songs.length) songs = (await subSongsFromAlbums(user.id, 10, 150)).filter(s => (s.genre || '') === genre);
        return subJson(res, { songsByGenre: { song: songs.slice(0, count) } });
      }
      case 'getArtistInfo2': case 'getArtistInfo': {
        const rec = registry[q.get('id') || ''];
        const info = rec && !rec.entryId
          ? { biography: clean(rec.raw?.description || ''), largeImageUrl: posterOf(rec.raw || '') || undefined,
              similarArtist: siblingCards(rec).filter(r => r.id !== rec.id).slice(0, 20).map(r => ({ id: r.id, name: clean(r.raw?.title), albumCount: 0, coverArt: coverArtId(r) })) }
          : { biography: '', similarArtist: [] };
        return subJson(res, method === 'getArtistInfo2' ? { artistInfo2: info } : { artistInfo: info });
      }
      case 'getAlbumInfo2': return subJson(res, { albumInfo: { notes: '' } });
      case 'getAlbum': {
        const rec = registry[q.get('id') || ''];
        if (!rec) return subErr(res, 70, 'Album not found');
        let songs = [];
        if (rec.entryId) {
          const items = await entryItems(rec, user.id, '', '');
          songs = items.filter(i => i.Type === 'Audio').map(i => subSong(registry[i.Id], user.id));
        } else {
          const items = await detailItems(rec, user.id, '', '');
          songs = items.filter(i => i.Type === 'Audio').map(i => subSong(registry[i.Id], user.id));
        }
        prefetchResolve(songs.map(x => registry[x.id]));
        return subJson(res, { album: subAlbum(rec, user.id, songs) });
      }
      case 'getSong': {
        const rec = registry[q.get('id') || ''];
        if (!rec) return subErr(res, 70, 'Song not found');
        return subJson(res, { song: subSong(rec, user.id) });
      }
      case 'getPlaylists': {
        const lib = baseLibraries()[0];
        prewarmEntryCovers();
        const playlist = libraryRootItems(lib, user.id)
          .filter(e => classifyEntry(registry[e.Id]?.entryId || '') === 'playlist')
          .map(e => ({
          id: e.Id, name: e.Name, owner: user.name, public: true,
          songCount: registry[e.Id]?.childCount ?? 0, duration: 0,
          created: new Date().toISOString(), changed: new Date().toISOString(), coverArt: coverArtId(registry[e.Id]),
        }));
        // 我们自己的「我的收藏」不放进播放列表（收藏走首页第三排 starred）；
        // 但用户/Rex 创建的歌单（含「我喜欢」）要返回，否则 Rex 加歌后找不到歌单。
        for (const pl of config.playlists || []) playlist.push(subPlaylist(pl, user.id, false));
        return subJson(res, { playlists: { playlist } });
      }
      case 'getPlaylist': {
        if ((q.get('id') || '') === FAVORITES_PLAYLIST_ID) {
          const songs = await starredSongs(user.id);
          prefetchResolve(songs.slice(0, 3).map(x => registry[x.id]));
          return subJson(res, { playlist: { id: FAVORITES_PLAYLIST_ID, name: '我的收藏', owner: user.name, public: false, songCount: songs.length, duration: songs.reduce((a, x) => a + (x.duration || 0), 0), created: new Date().toISOString(), changed: new Date().toISOString(), coverArt: songs[0]?.coverArt || FAVORITES_PLAYLIST_ID, entry: songs } });
        }
        const userPl = (config.playlists || []).find(pl => pl.id === (q.get('id') || ''));
        if (userPl) {
          const songs = playlistSongs(userPl, user.id);
          prefetchResolve(songs.slice(0, 3).map(x => registry[x.id]));
          return subJson(res, { playlist: subPlaylist(userPl, user.id, true) });
        }
        const rec = registry[q.get('id') || ''];
        if (!rec) return subErr(res, 70, 'Playlist not found');
        let songs = [];
        if (rec.entryId) {
          const items = await entryItems(rec, user.id, '', '');
          songs = items.filter(i => i.Type === 'Audio').map(i => subSong(registry[i.Id], user.id));
          if (!songs.length) {
            // 入口里是专辑/歌单：展开前 6 个的曲目
            for (const it of items.slice(0, 6)) {
              try {
                const tracks = await detailItems(registry[it.Id], user.id, '', '');
                songs.push(...tracks.filter(t => t.Type === 'Audio').map(t => subSong(registry[t.Id], user.id)));
              } catch { /* ignore */ }
              if (songs.length >= 100) break;
            }
          }
        } else {
          const items = await detailItems(rec, user.id, '', '');
          songs = items.filter(i => i.Type === 'Audio').map(i => subSong(registry[i.Id], user.id));
        }
        prefetchResolve(songs.slice(0, 3).map(x => registry[x.id]));
        return subJson(res, { playlist: { id: rec.id, name: clean(rec.raw?.title) || '播放列表', owner: user.name, public: true, songCount: songs.length, duration: songs.reduce((a, x) => a + (x.duration || 0), 0), created: new Date().toISOString(), changed: new Date().toISOString(), coverArt: coverArtId(rec), entry: songs.slice(0, 200) } });
      }
      case 'search3': case 'search2': {
        const query = q.get('query') || '';
        const lib = baseLibraries()[0];
        const items = await searchItems(lib, query, user.id, '', '');
        const song = [], album = [], artistMap = new Map();
        for (const it of items) {
          const rec = registry[it.Id];
          if (it.Type === 'Audio') {
            song.push(subSong(rec, user.id));
            const s = subSong(rec, user.id);
            if (s.artist && s.artist !== '未知歌手' && s.artist !== '群星') artistMap.set(s.artistId, { id: s.artistId, name: s.artist, albumCount: 0, coverArt: it.Id });
          } else {
            album.push(subAlbum(rec, user.id));
            // 歌单/genre/person 卡同时给 artist 结果：点开进唱片页（歌曲+专辑分区）
            artistMap.set(it.Id, { id: it.Id, name: it.Name, albumCount: 0, coverArt: coverArtId(rec) });
          }
        }
        const result = { artist: [...artistMap.values()].slice(0, Number(q.get('artistCount') || 20)), album: album.slice(0, Number(q.get('albumCount') || 20)), song: song.slice(0, Number(q.get('songCount') || 20)) };
        return subJson(res, method === 'search3' ? { searchResult3: result } : { searchResult2: result });
      }
      case 'getStarred2': case 'getStarred': {
        const r = { artist: starredRecs().filter(x => !x.entryId && x.kind !== 'track' && !isSong(x.raw || {}))
            .map(x => ({ id: x.id, name: clean(x.raw?.title || x.raw?.name), albumCount: 0, coverArt: coverArtId(x),
              starred: favoriteAtOf(x.id) ? new Date(favoriteAtOf(x.id)).toISOString() : undefined })),
          album: starredAlbums(user.id), song: await starredSongs(user.id) };
        return subJson(res, method === 'getStarred2' ? { starred2: r } : { starred: r });
      }
      case 'star': case 'unstar': {
        for (const key of ['id', 'albumId', 'artistId']) {
          for (const id of q.getAll(key)) setFavorite(user.id, id, method === 'star');
        }
        console.log('[fav]', method, user.name, ['id', 'albumId', 'artistId'].flatMap(k => q.getAll(k)).join(','));
        return subJson(res, {});
      }
      case 'setRating': {
        // Rex 点「收藏」可能走 setRating(rating=5) 而不是 star：rating>0 即收藏，0 取消
        const id = q.get('id') || '';
        const rating = Number(q.get('rating') || 0);
        if (id) setFavorite(user.id, id, rating > 0);
        console.log('[fav] setRating', user.name, id, 'rating=' + rating);
        return subJson(res, {});
      }
      case 'createPlaylist': {
        const name = clean(q.get('name') || '') || '新建播放列表';
        const songIds = [...q.getAll('songId'), ...q.getAll('songIdToAdd')];
        let pl = (config.playlists || []).find(x => x.name === name && x.owner === user.name);
        if (!pl) {
          pl = { id: 'rx-pl-' + sha(user.name + '|' + name + '|' + Date.now()), name, owner: user.name, public: true, songIds: [], snapshots: {}, created: Date.now(), changed: Date.now() };
          config.playlists.push(pl);
        }
        const added = addToPlaylist(user, pl, songIds);
        console.log('[fav] createPlaylist', user.name, pl.id, name, 'added=' + added, songIds.join(','));
        return subJson(res, { playlist: subPlaylist(pl, user.id, true) });
      }
      case 'updatePlaylist': {
        const pl = (config.playlists || []).find(x => x.id === (q.get('playlistId') || q.get('id') || ''));
        if (!pl) { console.log('[fav] updatePlaylist not found', user.name, q.get('playlistId') || q.get('id')); return subJson(res, {}); }
        if (q.get('name')) pl.name = clean(q.get('name'));
        if (q.get('public') !== null) pl.public = q.get('public') !== 'false';
        const addIds = q.getAll('songIdToAdd');
        const added = addToPlaylist(user, pl, addIds);
        const removeIdx = q.getAll('songIdToRemove').map(Number).filter(n => Number.isInteger(n) && n >= 0).sort((a, b) => b - a);
        for (const i of removeIdx) {
          const [removed] = (pl.songIds || []).splice(i, 1);
          if (removed && isLikedPlaylist(pl)) setFavorite(user.id, removed, false);
        }
        pl.changed = Date.now(); saveConfig();
        console.log('[fav] updatePlaylist', user.name, pl.id, pl.name, 'added=' + added, addIds.join(','), 'removedIdx=' + removeIdx.join(','));
        return subJson(res, {});
      }
      case 'deletePlaylist': {
        const id = q.get('id') || q.get('playlistId') || '';
        const before = (config.playlists || []).length;
        config.playlists = (config.playlists || []).filter(x => x.id !== id);
        saveConfig();
        console.log('[fav] deletePlaylist', user.name, id, 'deleted=' + (before - config.playlists.length));
        return subJson(res, {});
      }
      case 'scrobble': {
        const id = q.get('id') || '';
        if (id && q.get('submission') !== 'false') {
          const d = ud(user.id, id);
          d.playCount = (d.playCount || 0) + 1; d.lastPlayed = Date.now();
          recordPlay(user.id, id, parseDurationSec(registry[id]?.raw || {}), true);
          saveUserData();
        }
        return subJson(res, {});
      }
      case 'getTopSongs': case 'getSimilarSongs2': case 'getSimilarSongs': {
        // artist 页歌曲区：id 是歌单卡时返回歌单曲目（顺序不打乱）
        const rec = registry[q.get('id') || ''] || (q.get('artist') ? findCardByTitle(q.get('artist')) : null);
        if (method === 'getTopSongs' && rec) {
          const songs = await cardSongs(rec, user.id);
          if (songs.length) return subJson(res, { topSongs: { song: songs.slice(0, Number(q.get('count') || 50)) } });
        }
        const songs = shuffle(await subSongsFromAlbums(user.id, 4, 40)).slice(0, Number(q.get('count') || 20));
        return subJson(res, method === 'getTopSongs' ? { topSongs: { song: songs } } : { similarSongs2: { song: songs } });
      }
      case 'getCoverArt': {
        const coverKey = q.get('id') || '';
        const id = coverKey.split('~')[0];
        const rec = registry[id];
        let poster = rec ? posterOf(rec.raw || {}) : '';
        if (rec && (!poster || poster === moduleIcon(rec.moduleId)) && /^spc:(pl|ar|al):/.test(String(rec.link || ''))) {
          poster = await spCoverForLink(rec.link);
          if (poster) { rec.raw = { ...(rec.raw || {}), coverUrl: poster, posterPath: poster }; saveRegistry(); }
        }
        if (rec?.entryId && (!poster || poster === moduleIcon(rec.moduleId))) {
          try {
            const items = await entryItems(rec, user.id, '', '');
            const first = items.find(it => posterOf(registry[it.Id]?.raw || {}));
            if (first) { poster = posterOf(registry[first.Id].raw); rec.raw.coverUrl = poster; saveRegistry(); }
          } catch { /* ignore */ }
        }
        if (!poster) {
          const pl = (config.playlists || []).find(x => x.id === id);
          const first = pl ? ensureRec((pl.songIds || [])[0]) : null;
          if (first) poster = posterOf(first.raw || {});
        }
        if (!poster && id === FAVORITES_PLAYLIST_ID) poster = moduleIcon('xiaen.music');
        if (!poster && rec) poster = moduleIcon(rec.moduleId);
        return serveCover(req, res, coverKey || id, poster, rec?.raw?.title);
      }
      case 'stream': case 'download': {
        const rec = registry[q.get('id') || ''];
        if (!rec) return subErr(res, 70, 'Song not found');
        return streamResource(req, res, rec);
      }
      case 'getLyricsBySongId': {
        const rec = registry[q.get('id') || ''];
        if (!rec) return subJson(res, { lyricsList: { structuredLyrics: [] } });
        const ly = await fetchLyrics(rec);
        if (!ly.lines.length) return subJson(res, { lyricsList: { structuredLyrics: [] } });
        return subJson(res, { lyricsList: { structuredLyrics: [{
          displayArtist: ly.artist, displayTitle: ly.title, lang: 'zh', synced: ly.synced,
          line: ly.lines.map(l => ({ ...(l.startMs == null ? {} : { start: l.startMs }), value: l.text })),
        }] } });
      }
      case 'getLyrics': {
        const wantTitle = clean(q.get('title') || ''), wantArtist = clean(q.get('artist') || '');
        const rec = Object.values(registry).find(r => !r.entryId && clean(r.raw?.title || r.raw?.name) === wantTitle
          && (!wantArtist || clean((r.raw?.peoples || [])[0]?.title || r.raw?.singer || '').includes(wantArtist)));
        if (!rec) return subJson(res, { lyrics: {} });
        const ly = await fetchLyrics(rec);
        return subJson(res, { lyrics: { artist: ly.artist, title: ly.title, value: ly.lines.map(l => l.text).join('\n') } });
      }
      case 'getPlayQueue': {
        // 跨设备/跨账号取最近保存的队列，换设备接着播
        const queues = Object.values(config.playQueues || {}).filter(x => x?.ids?.length)
          .sort((a, b) => (b.changedAt || Date.parse(b.changed || 0) || 0) - (a.changedAt || Date.parse(a.changed || 0) || 0));
        const pq = (config.playQueues || {})[user.id]?.ids?.length && queues[0] === (config.playQueues || {})[user.id]
          ? (config.playQueues || {})[user.id] : (queues[0] || {});
        const entry = (pq.ids || []).map(id => registry[String(id).split('~')[0]]).filter(Boolean).map(r => subSong(r, user.id));
        const current = pq.current || entry[0]?.id;
        const resumeSec = current ? latestResume(String(current).split('~')[0])?.seconds : null;
        return subJson(res, { playQueue: { entry, current, position: resumeSec != null ? Math.round(resumeSec * 1000) : Number(pq.position || 0), username: user.name, changed: pq.changed || new Date().toISOString(), changedBy: 'Rex' } });
      }
      case 'savePlayQueue': {
        config.playQueues ||= {};
        config.playQueues[user.id] = { ids: q.getAll('id'), current: q.get('current') || '', position: Number(q.get('position') || 0), changed: new Date().toISOString(), changedAt: Date.now() };
        if (config.playQueues[user.id].current) {
          const curId = String(config.playQueues[user.id].current).split('~')[0];
          saveResume(user.id, curId, Number(q.get('position') || 0) / 1000, parseDurationSec(registry[curId]?.raw || {}), { source: 'subsonic' });
        }
        saveConfig();
        console.log('[playqueue] save', user.name, config.playQueues[user.id].ids.length, 'current=' + config.playQueues[user.id].current);
        return subJson(res, {});
      }
      default: {
        // 未知 method 返回 ok 而不是报错，避免客户端因一个不支持的调用放弃整条收藏流程；
        // 打日志（不含 u/p/t/s 鉴权参数）方便下次看 Rex 实际调了什么
        const keys = [...new Set([...q.keys()].filter(k => !['u', 'p', 't', 's', 'v', 'c', 'f'].includes(k)))];
        console.log('[subsonic-unknown]', method, user.name, keys.map(k => k + '=' + q.getAll(k).join(',')).join(' '));
        return subJson(res, {});
      }
    }
  } catch (e) {
    console.error('[subsonic]', method, e.message);
    return subErr(res, 0, e.message);
  }
}


// ---------- Audiobookshelf (/login, /api/*) ----------
const ABS_LIBS = [
  { id: 'abs-audiobook', name: '有声书', mediaType: 'book', libId: 'lib-audiobook' },
  { id: 'abs-podcast', name: '播客', mediaType: 'podcast', libId: 'lib-podcast' },
];
function absLibs() {
  // Rex ABS 首页按库排排（自定义 shelf 不渲染）：每个平台拆独立库，首页一排一个平台
  const perModule = [];
  const audioLib = allLibraries().find(l => l.id === 'lib-audiobook');
  for (const mid of audioLib?.moduleIds || []) {
    if (!enabledModule(mid)) continue;
    perModule.push({ id: 'abs-mod-' + mid.replace(/[^A-Za-z0-9]+/g, '-'), name: clean((modules[mid]?.metadata?.title || mid).replace(/^xn·/, '')), mediaType: 'book', libId: 'lib-audiobook', moduleId: mid });
  }
  const extra = [];
  for (const c of config.comboLibraries || []) {
    if (comboCollectionType(c.entries || []) === 'audiobooks') extra.push({ id: 'abs-' + c.id, name: c.name, mediaType: 'book', libId: c.id });
  }
  for (const id of Object.keys(config.customModules || {})) {
    const ct = modules[id]?.metadata?.contentType;
    if (ct === 'audiobook' || ct === 'podcast') extra.push({ id: 'abs-lib-custom-' + id, name: modules[id].metadata.title || id, mediaType: ct === 'podcast' ? 'podcast' : 'book', libId: 'lib-custom-' + id });
  }
  return [ABS_LIBS[0], ...perModule, ABS_LIBS[1], ...extra];
}
function allowedAbsLibs(user) {
  if (!user || !user.scopes) return absLibs();
  return absLibs().filter(l => {
    const base = allLibraries().find(x => x.id === l.libId);
    return base ? userAllowsLibrary(user, base) : scopeAllows(user, 'audiobook');
  });
}
function absCanonicalLib(rec, fallback) {
  // 一本书只能属于一个库：列表在平台库里 libraryId=abs-mod-*，详情却回总库
  // abs-audiobook 时，Rex 详情页按库校验/缓存对不上，点开显示空。
  // 全接口统一用平台库作 canonical，总库列表里的书也标平台库。
  const libs = absLibs();
  if (rec?.libraryId === 'lib-podcast' || rec?.moduleId === 'xiaen.podcast') return libs.find(l => l.id === 'abs-podcast') || fallback || ABS_LIBS[1];
  const per = libs.find(l => l.moduleId && l.moduleId === rec?.moduleId);
  return per || fallback || ABS_LIBS[0];
}
const absSessions = new Map();
function absAuth(req, url) {
  let token = url.searchParams.get('token') || '';
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (m) token = m[1].trim();
  if (!token) return null;
  const userId = token.split('.')[0];
  if (sign(userId) !== token) return null;
  return config.users.find(u => u.id === userId) || null;
}
// 进度跨账号合并读取（同收藏）：夏恩可能用 admin 播、用「夏恩」账号看首页，
// 按账号隔离会让继续收听为空。写入仍记当前账号。
let absProgressMemo = { at: 0, value: null };
function absProgressEntries() {
  if (absProgressMemo.value && Date.now() - absProgressMemo.at < 3000) return absProgressMemo.value;
  const byId = new Map();
  for (const perUser of Object.values(userData)) {
    for (const [itemId, d] of Object.entries(perUser || {})) {
      if (!d.absProgress) continue;
      const prev = byId.get(itemId);
      if (!prev || (d.absProgress.lastUpdate || 0) > (prev.prog.lastUpdate || 0)) byId.set(itemId, { prog: d.absProgress, snapshot: d.snapshot || prev?.snapshot });
    }
  }
  absProgressMemo = { at: Date.now(), value: [...byId.entries()] };
  return absProgressMemo.value;
}
function absProgressOf(userId, itemId) {
  return userData[userId]?.[itemId]?.absProgress || absProgressEntries().find(([id]) => id === itemId)?.[1].prog || null;
}
function absInoOf(id) { return String(parseInt(sha(id).slice(0, 12), 16)); }
const absInoCache = new Map();
function absRecByIno(ino) {
  if (registry[ino]) return registry[ino];
  const cachedId = absInoCache.get(ino);
  if (cachedId && registry[cachedId]) return registry[cachedId];
  for (const rec of Object.values(registry)) {
    if (absInoOf(rec.id) === ino) { absInoCache.set(ino, rec.id); return rec; }
  }
  return null;
}
function absProgressObj(userId, itemId, prog, mediaType) {
  return { id: 'prog-' + itemId, userId, libraryItemId: itemId, episodeId: prog.episodeId || null, mediaItemId: itemId, mediaItemType: mediaType || 'book', duration: prog.duration || 0, progress: prog.progress || 0, currentTime: prog.currentTime || 0, isFinished: !!prog.isFinished, hideFromContinueListening: false, lastUpdate: prog.lastUpdate || Date.now(), startedAt: prog.startedAt || Date.now(), finishedAt: prog.isFinished ? (prog.lastUpdate || Date.now()) : null, ebookLocation: null, ebookProgress: null };
}
function absUser(user) {
  const mediaProgress = [];
  const libs = allowedAbsLibs(user);
  for (const [itemId, { prog }] of absProgressEntries()) {
    if (registry[itemId] && !userAllowsRecord(user, registry[itemId])) continue;
    mediaProgress.push(absProgressObj(user.id, itemId, prog, registry[itemId]?.libraryId === 'lib-podcast' ? 'podcast' : 'book'));
  }
  return {
    id: user.id, username: user.name, email: null, type: user.name === 'admin' ? 'root' : 'user',
    token: sign(user.id), isActive: true, isLocked: false, lastSeen: Date.now(), createdAt: Date.now(),
    permissions: { download: true, update: true, delete: false, upload: false, accessAllLibraries: libs.length === absLibs().length, accessAllTags: true, accessExplicitContent: true },
    librariesAccessible: libs.map(l => l.id), itemTagsAccessible: [], mediaProgress,
    seriesHideFromContinueListening: [], bookmarks: [], hasOpenIDLink: false,
  };
}
const absServerSettings = { id: SERVER_ID, scannerFindCovers: false, scannerCoverProvider: 'google', scannerParseSubtitle: false, scannerPreferMatchedMetadata: false, scannerDisableWatcher: false, storeCoverWithItem: false, storeMetadataWithItem: false, metadataFileFormat: 'json', rateLimitLoginRequests: 10, rateLimitLoginWindow: 600000, backupSchedule: false, backupsToKeep: 2, maxBackupSize: 1, loggerDailyLogsToKeep: 7, loggerScannerLogsToKeep: 7, homeBookshelfView: 0, bookshelfView: 0, sortingIgnorePrefix: false, sortingPrefixes: ['the', 'a'], chromecastEnabled: false, dateFormat: 'MM/dd/yyyy', timeFormat: 'HH:mm', language: 'zh-cn', logLevel: 2, version: '2.19.5', buildNumber: 1 };
function absLibrary(l) {
  return { id: l.id, name: l.name, folders: [{ id: l.id + '-folder', fullPath: '/' + l.id, libraryId: l.id, addedAt: Date.now() }], displayOrder: absLibs().findIndex(x => x.id === l.id) + 1, icon: l.mediaType === 'book' ? 'audiobookshelf' : 'podcast', mediaType: l.mediaType, provider: 'google', settings: { coverAspectRatio: l.mediaType === 'book' ? 0 : 1, disableWatcher: false, skipMatchingMediaWithAsin: false, skipMatchingMediaWithIsbn: false, autoScanCronExpression: null, audiobooksOnly: false, hideSingleBookSeries: false, onlyShowLaterBooksInContinueSeries: false, metadataPrecedence: ['folderStructure', 'audioMetatags', 'nfoFile', 'txtFiles', 'opfFile', 'absMetadata'] }, createdAt: Date.now(), lastUpdate: Date.now() };
}
function durationSec(raw) {
  if (!raw || typeof raw !== 'object') return 0;
  for (const k of ['durationMs', 'durationInMillis', 'durationMillis']) {
    const ms = Number(raw[k] || 0);
    if (ms > 0) return Math.round(ms / 1000);
  }
  for (const k of ['duration', 'durationSeconds', 'durationSec', 'length', 'playTime', 'timeLength', 'soundDuration', 'audioDuration', 'duration_seconds', 'sound_duration']) {
    const v = raw[k];
    const d = Number(v || 0);
    if (d > 0) return Math.round(d > 100000 ? d / 1000 : d);
    const sec = durationTextSec(v);
    if (sec > 0) return sec;
  }
  for (const k of ['durationText', 'interval', 'lengthText', 'timeText', 'duration_text']) {
    const sec = durationTextSec(raw[k]);
    if (sec > 0) return sec;
  }
  return 0;
}
function durationTextSec(v) {
  const t = String(v ?? '').trim();
  if (!t) return 0;
  const parts = t.split(':').map(Number);
  if (parts.length >= 2 && parts.every(n => !isNaN(n))) return Math.round(parts.reduce((a, n) => a * 60 + n, 0));
  const m = t.match(/(?:(\d+)\s*(?:小时|h))?\s*(?:(\d+)\s*(?:分钟|分|m))?\s*(?:(\d+)\s*(?:秒|s))?/i);
  if (m && (m[1] || m[2] || m[3])) return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  return 0;
}
// 猫耳模块 episodeItem 把剧名放 title、集名放 description，且不带时长；
// 章节标题优先集名字段，title 与父级同名时用 description（限短文本，避免简介当标题）
function absChapterTitle(rec, ch, i) {
  const raw = ch.raw || {};
  const parentTitle = clean(rec?.raw?.title || rec?.raw?.name);
  const own = clean(raw.episodeTitle || raw.chapterTitle || raw.soundstr || raw.name);
  if (own && own !== parentTitle) return own;
  const title = clean(raw.title);
  if (title && title !== parentTitle) return title;
  const desc = clean(raw.description || raw.overview);
  if (desc && desc !== parentTitle && desc.length <= 120) return desc;
  return title || ('第' + (i + 1) + '章');
}
function absAuthor(raw) {
  const peoples = Array.isArray(raw.peoples) ? raw.peoples : [];
  return clean(peoples.map(p => p.title || p.name).filter(Boolean).join(', ') || raw.author || raw.singer || raw.artist || '');
}
async function absCollect(absLib, maxEntries = 6) {
  return cached(`abs-collect:${absLib.id}`, 5 * 60 * 1000, async () => {
    const lib = allLibraries().find(l => l.id === absLib.libId);
    const all = libraryRootItems(lib, '').filter(e => (!absLib.moduleId || registry[e.Id]?.moduleId === absLib.moduleId) && !/登录|我的订阅/.test(e.Name));
    const perModule = {};
    // 单平台库多取几个分类入口（分类排/书单更全）；总库每模块前 2 入口防慢
    const perModLimit = absLib.moduleId ? 6 : 2;
    const entries = lib.comboEntries ? all : all.filter(e => { const mid = registry[e.Id]?.moduleId; perModule[mid] = (perModule[mid] || 0) + 1; return perModule[mid] <= perModLimit; });
    // 各入口并行拉取（原串行 12 个入口冷启动要十几秒，personalized 超时整行报错）
    const perEntry = await Promise.all(entries.map(async e => {
      const entryRec = registry[e.Id];
      const mod = entryRec && enabledModule(entryRec.moduleId);
      if (!mod) return [];
      try {
        let list = await cached(`entry:${entryRec.moduleId}:${entryRec.entryId}:1`, 15 * 60 * 1000, () => mod.callEntry(entryRec.entryId, { page: 1 }));
        if (!Array.isArray(list) || !list.length) { await new Promise(r => setTimeout(r, 1000)); list = await mod.callEntry(entryRec.entryId, { page: 1 }); } // 听友FM 等入口在飞牛偶发空/失败，重试一次
        const recs = [];
        for (const raw of Array.isArray(list) ? list : []) {
          if (!raw || !(raw.link || raw.id)) continue;
          recs.push(registry[registerItem(entryRec.moduleId, lib.id, raw, entryRec.id)]);
        }
        return recs;
      } catch (err) { console.error('[abs] collect', entryRec.entryId, err.message); return []; }
    }));
    // 按入口轮转交错：原按模块堆叠时首页第一页/最近添加全是第一个模块（番茄），
    // 其他平台（喜马拉雅/听友FM/悦听吧/275/猫耳）根本露不出来
    const out = [], seen = new Set();
    const maxLen = Math.max(0, ...perEntry.map(a => a.length));
    for (let i = 0; i < maxLen; i++) {
      for (const arr of perEntry) {
        const rec = arr[i];
        if (!rec || seen.has(rec.id)) continue;
        seen.add(rec.id); out.push(rec);
      }
    }
    return out;
  });
}
function absRegistryChapters(rec) {
  return Object.values(registry).filter(r => r.parentId === rec.id && r.kind === 'track')
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}
async function enrichMissevanChapters(rec, chs) {
  // 猫耳模块不返回集时长，服务端按 drama id 补拉上游目录，把 name/duration 写回章节 raw
  const m = String(rec.link || '').match(/^missevan:\/\/drama\/(\d+)$/);
  if (!m || !chs.length) return;
  if (chs.every(ch => durationSec(ch.raw || {}) > 0)) return;
  try {
    const resp = await fetch('https://www.missevan.com/dramaapi/getdrama?drama_id=' + m[1], {
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.missevan.com/' },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) return;
    const data = await resp.json();
    const rows = [];
    for (const g of ['episode', 'music', 'ft']) if (Array.isArray(data?.info?.episodes?.[g])) rows.push(...data.info.episodes[g]);
    const bySound = new Map(rows.map(r => [String(r.sound_id ?? r.id ?? ''), r]));
    let changed = false;
    for (const ch of chs) {
      const sid = String(ch.link || '').match(/^missevan:\/\/sound\/(\d+)$/)?.[1];
      const row = sid && bySound.get(sid);
      if (!row) continue;
      // 猫耳 duration 单位不一：新音频毫秒（895264=895s），老广播剧百分秒（42997=430s），短音频秒
      const rawDur = Number(row.duration || 0);
      const dur = rawDur > 100000 ? Math.round(rawDur / 1000) : rawDur > 10000 ? Math.round(rawDur / 100) : durationSec(row);
      const name = clean(row.name || row.soundstr);
      if (dur > 0 && !(durationSec(ch.raw || {}) > 0)) { ch.raw = { ...(ch.raw || {}), duration: dur }; changed = true; }
      if (name && !ch.raw?.episodeTitle) { ch.raw = { ...(ch.raw || {}), episodeTitle: name }; changed = true; }
    }
    if (changed) saveRegistry();
  } catch (err) { console.error('[abs] missevan enrich', rec.id, err.message); }
}
async function absChapters(rec) {
  // 章节缓存 30 分钟：点开详情不再每次重拉模块 loadDetail+重注册几千章（飞牛首点超时显示空）
  return cached(`abs-chapters:${rec.id}`, 30 * 60 * 1000, async () => {
    const items = await detailItems(rec, '', '', '');
    const chs = items.map(it => registry[it.Id]).filter(Boolean);
    const out = chs.length ? chs : absRegistryChapters(rec);
    if (!out.length) throw new Error('abs chapters empty'); // 空结果不入缓存，否则模块偶发失败后 30 分钟点开都是空
    if (rec.moduleId === 'forward.missevan.audio') await enrichMissevanChapters(rec, out);
    return out;
  });
}
async function absChaptersFast(rec) {
  // 悦听吧几千章 loadDetail 在飞牛要 40-60 秒，详情接口等它必超时显示空：
  // 10 秒拿不到就先回注册表里已知的章节（预热/上次点开留下的），后台继续拉并入缓存
  const known = absRegistryChapters(rec);
  try { return await withTimeout(absChapters(rec), known.length ? 3000 : 25000, 'abs chapters'); }
  catch (err) { console.error('[abs] chapters slow', rec.id, err.message, 'known', known.length); return known; }
}
const absPrewarmSeen = new Set();
function prewarmAbsChapters(recs) {
  const todo = (recs || []).filter(r => r && !absPrewarmSeen.has(r.id)).slice(0, 12);
  for (const r of todo) absPrewarmSeen.add(r.id);
  (async () => { let i = 0; const worker = async () => { while (i < todo.length) { const r = todo[i++]; try { await absChapters(r); } catch { /* 预热失败不影响浏览 */ } } }; await Promise.all([worker(), worker(), worker()]); })();
}
function absGenresOf(rec) {
  const out = [];
  const parent = registry[rec.parentId];
  if (parent?.entryId && parent.raw?.title) out.push(clean(parent.raw.title));
  const modTitle = modules[rec.moduleId]?.metadata?.title;
  if (modTitle) out.push(clean(modTitle.replace(/^xn·/, '')));
  if (rec.raw?.genreTitle) out.push(clean(rec.raw.genreTitle));
  return [...new Set(out.filter(Boolean))];
}
function absFilterData(absLib) {
  const lib = allLibraries().find(l => l.id === absLib.libId);
  const genres = new Set();
  for (const e of libraryRootItems(lib, '')) { if (absLib.moduleId && registry[e.Id]?.moduleId !== absLib.moduleId) continue; genres.add(e.Name); }
  for (const mid of lib.moduleIds) { if (absLib.moduleId && mid !== absLib.moduleId) continue; const t = modules[mid]?.metadata?.title; if (t) genres.add(clean(t.replace(/^xn·/, ''))); }
  return { authors: [], genres: [...genres], tags: [], series: [], narrators: [], languages: [], publishers: [], publishedDecades: [] };
}
function absMetadata(rec, absLib) {
  const raw = rec.raw || {};
  const author = absAuthor(raw);
  const base = {
    title: clean(raw.title || raw.name) || '未命名', titleIgnorePrefix: clean(raw.title || raw.name) || '未命名',
    subtitle: null, description: clean(raw.description || raw.overview) || null,
    publishedYear: String(raw.year || '').match(/\d{4}/)?.[0] || null,
    genres: absGenresOf(rec), tags: [], language: null, explicit: false,
  };
  if (absLib.mediaType === 'podcast') {
    return { ...base, author: author || null, feedUrl: null, imageUrl: posterOf(raw) || null, itunesPageUrl: null, itunesId: null, itunesArtistId: null, explicit: false, type: 'episodic' };
  }
  return { ...base, authors: author ? [{ id: 'aut-' + sha(author), name: author }] : [], authorName: author || null, authorNameLF: author || null, narrators: [], narratorName: null, series: [], seriesName: null, publisher: null, publishedDate: null, isbn: null, asin: null, abridged: false };
}
const absChapterDur = ch => durationSec(ch.raw || {}) || 600; // 番茄/悦听吧章节无时长，0 时长会被客户端当空书/空章过滤，给估算值
function absItem(rec, absLibIn, userId, expanded, chapters) {
  const absLib = absCanonicalLib(rec, absLibIn);
  const raw = rec.raw || {};
  const poster = posterOf(raw) || moduleIcon(rec.moduleId);
  const estSize = (chapters ? chapters.length : (rec.childCount || 1)) * 600 * 16000;
  const item = {
    id: rec.id, oldLibraryItemId: null, ino: absInoOf(rec.id), libraryId: absLib.id, folderId: absLib.id + '-folder',
    path: '/' + absLib.id + '/' + rec.id, relPath: rec.id, isFile: false,
    mtimeMs: rec.at || Date.now(), ctimeMs: rec.at || Date.now(), birthtimeMs: rec.at || Date.now(),
    addedAt: rec.at || Date.now(), updatedAt: rec.at || Date.now(), lastScan: null, scanVersion: null, isMissing: false, isInvalid: false,
    mediaType: absLib.mediaType, media: null,
    // expanded 时 libraryFiles 是真实文件清单；空数组会让严格客户端把书当无文件
    libraryFiles: (expanded && chapters) ? chapters.map((ch, i) => ({ ino: absInoOf(ch.id), metadata: absFileMeta(rec, ch, i), addedAt: ch.at || Date.now(), updatedAt: ch.at || Date.now(), fileType: 'audio' })) : [],
    numFiles: chapters ? chapters.length : (rec.childCount || 1), size: estSize,
    collapsedSeries: null, sequence: null, seriesSequence: null, rssFeed: null, episodesDownloading: [],
    userMediaProgress: null, userMediaProgressId: null,
  };
  const prog = absProgressOf(userId, rec.id);
  if (prog) { item.userMediaProgress = absProgressObj(userId, rec.id, prog, absLib.mediaType); item.userMediaProgressId = item.userMediaProgress.id; }
  if (absLib.mediaType === 'podcast') {
    const episodes = (chapters || []).map((ch, i) => absEpisode(rec, ch, i));
    item.media = {
      id: 'med-' + rec.id, libraryItemId: rec.id, metadata: absMetadata(rec, absLib),
      coverPath: poster ? '/api/items/' + rec.id + '/cover' : null, tags: [], numEpisodes: episodes.length || rec.childCount || 1,
      autoDownloadEpisodes: false, autoDownloadSchedule: null, lastEpisodeCheck: Date.now(), maxEpisodesToKeep: 0, maxNewEpisodesToDownload: 3, size: estSize,
      ...(expanded ? { episodes } : {}),
    };
    item.recentEpisode = episodes[0] || null;
  } else {
    const chs = (chapters || []).map((ch, i) => ({ id: i, start: 0, end: absChapterDur(ch), title: absChapterTitle(rec, ch, i) }));
    let acc = 0; for (const c of chs) { c.start = acc; acc += (c.end || 0); c.end = acc; }
    item.media = {
      id: 'med-' + rec.id, libraryItemId: rec.id, metadata: absMetadata(rec, absLib),
      coverPath: poster ? '/api/items/' + rec.id + '/cover' : null, tags: [],
      duration: acc || durationSec(raw) || (rec.childCount || 1) * 600, size: estSize,
      // 真实 ABS expanded 必填 missingParts，minified 必填 numMissingParts/numInvalidAudioFiles/ebookFormat；
      // 缺字段时 Rex 严格解码整页失败、点开显示空（日志里 chapters 60、200、很快，仍为空即此因）
      missingParts: [], numMissingParts: 0, numInvalidAudioFiles: 0, ebookFormat: null,
      numTracks: chapters ? chapters.length : (rec.childCount || 1), numAudioFiles: chapters ? chapters.length : (rec.childCount || 1), numChapters: chapters ? chapters.length : (rec.childCount || 1),
      ebookFile: null, supplementaryFiles: [],
      ...(expanded ? { chapters: chs } : {}),
    };
    if (expanded && chapters) {
      item.media.audioFiles = chapters.map((ch, i) => absAudioFile(rec, ch, i));
      let off = 0;
      item.media.tracks = chapters.map((ch, i) => { const t = absTrack(rec, ch, i, null, off); off += t.duration || 0; return t; });
    }
  }
  return item;
}
function absFileMeta(rec, ch, i) {
  const at = ch.at || Date.now();
  const name = absChapterTitle(rec, ch, i).replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) + '.mp3';
  return { filename: name, ext: '.mp3', path: '/' + ch.id + '/' + name, relPath: ch.id + '/' + name, size: absChapterDur(ch) * 16000, mtimeMs: at, ctimeMs: at, birthtimeMs: at, addedAt: at, updatedAt: at };
}
function absAudioFile(rec, ch, i) {
  const at = ch.at || Date.now();
  return { index: i + 1, ino: absInoOf(ch.id), metadata: absFileMeta(rec, ch, i), addedAt: at, updatedAt: at, trackNumFromMeta: i + 1, discNumFromMeta: 1, trackNumFromFilename: i + 1, discNumFromFilename: 1, manuallyVerified: false, invalid: false, exclude: false, error: null, format: 'MP3', duration: absChapterDur(ch), bitRate: 128000, language: null, codec: 'mp3', timeBase: '1/1000', channels: 2, channelLayout: 'stereo', chapters: [], embeddedCoverArt: null, metaTags: {}, mimeType: 'audio/mpeg' };
}
function absTrack(rec, ch, i, token, startOffset = 0) {
  return { index: i + 1, ino: absInoOf(ch.id), startOffset, duration: absChapterDur(ch), title: absChapterTitle(rec, ch, i), contentUrl: '/api/items/' + rec.id + '/file/' + absInoOf(ch.id) + (token ? '?token=' + encodeURIComponent(token) : ''), mimeType: 'audio/mpeg', codec: 'mp3', metadata: absFileMeta(rec, ch, i) };
}
function absEpisode(rec, ch, i) {
  const raw = ch.raw || {};
  return { id: ch.id, oldEpisodeId: null, libraryItemId: rec.id, podcastId: 'med-' + rec.id, index: i + 1, season: null, episode: String(i + 1), episodeType: 'full', title: absChapterTitle(rec, ch, i), subtitle: null, description: clean(raw.description || raw.overview) || null, pubDate: null, publishedAt: null, guid: ch.id, enclosure: null, duration: durationSec(raw) || 600, size: absChapterDur(ch) * 16000, audioFile: absAudioFile(rec, ch, i), audioTrack: absTrack(rec, ch, i, null), chapters: [], addedAt: ch.at || Date.now(), updatedAt: ch.at || Date.now() };
}
async function proxyStream(req, res, rec) { return streamResource(req, res, rec); }
function absSaveProgress(userId, itemId, episodeId, body) {
  const d = ud(userId, itemId);
  const prev = d.absProgress || {};
  const currentTime = Number(body.currentTime ?? prev.currentTime ?? 0);
  const duration = Number(body.duration ?? prev.duration ?? 0);
  saveResume(userId, itemId, currentTime, duration, { abs: true, source: 'audiobookshelf',
    episodeId: episodeId || body.episodeId || prev.episodeId || null,
    finished: body.isFinished != null ? !!body.isFinished : undefined });
  if (body.progress != null && !(duration > 0)) d.absProgress.progress = Number(body.progress || 0);
  absProgressMemo = { at: 0, value: null };
  saveUserData();
  return d.absProgress;
}

async function absApi(req, res, url, pathname) {
  const serverUrl = (req.headers['x-forwarded-proto'] || 'http') + '://' + req.headers.host;
  let m;
  if (pathname === '/status') return sendJson(res, 200, { app: 'audiobookshelf', serverVersion: '2.19.5', isInit: true, language: 'zh-cn', authMethods: ['local'], authFormData: { authLoginCustomMessage: null } });
  if (pathname === '/ping') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('OK'); }
  if (pathname === '/login' && req.method === 'POST') {
    const body = await readBody(req);
    const user = config.users.find(u => u.name === body.username && verifyPassword(body.password ?? '', u.password));
    if (!user) return sendJson(res, 401, 'Invalid username or password');
    return sendJson(res, 200, { user: absUser(user), userDefaultLibraryId: (allowedAbsLibs(user)[0] || {}).id || '', serverSettings: absServerSettings, ereaderDevices: [], Source: 'local' });
  }
  if (pathname === '/logout') return sendJson(res, 200, { ok: true });
  // 封面/文件允许 ?token=（absAuth 已支持）
  const user = absAuth(req, url);
  if (!user) return sendJson(res, 401, 'Unauthorized');
  const token = sign(user.id);
  const q = url.searchParams;

  if (pathname === '/api/authorize' && req.method === 'POST') return sendJson(res, 200, { user: absUser(user), userDefaultLibraryId: (allowedAbsLibs(user)[0] || {}).id || '', serverSettings: absServerSettings, ereaderDevices: [] });
  if (pathname === '/api/me') return sendJson(res, 200, absUser(user));
  if (pathname === '/api/me/listening-stats') {
    const info = playStatsInfo();
    const days = {}; for (const d of info.days) days[d.day] = Math.round(d.seconds || 0);
    const items = {}; for (const it of info.top) items[it.id] = Math.round(it.seconds || 0);
    return sendJson(res, 200, { totalTime: info.totalSeconds, items, days, dayOfWeek: {}, today: Math.round(info.today.seconds || 0) });
  }
  if (pathname === '/api/me/listening-sessions') return sendJson(res, 200, { total: 0, numPages: 0, page: 0, itemsPerPage: 10, sessions: [] });
  if (pathname === '/api/libraries') return sendJson(res, 200, { libraries: allowedAbsLibs(user).map(absLibrary) });
  if (pathname === '/api/collections') return sendJson(res, 200, { collections: [] });
  if (pathname === '/api/playlists') return sendJson(res, 200, { playlists: [] });
  if (pathname === '/api/authors') return sendJson(res, 200, { authors: [] });
  if (pathname === '/api/series') return sendJson(res, 200, { series: [] });
  if (pathname === '/api/users') return sendJson(res, 200, { users: [absUser(user)] });

  if ((m = pathname.match(/^\/api\/libraries\/([^/]+)$/))) {
    const absLib = allowedAbsLibs(user).find(l => l.id === m[1]);
    if (!absLib) return sendJson(res, 404, 'Library not found');
    const lib = absLibrary(absLib);
    if (/filterdata/i.test(q.get('include') || '')) { lib.filterData = absFilterData(absLib); lib.filterdata = lib.filterData; }
    return sendJson(res, 200, { library: lib });
  }
  if ((m = pathname.match(/^\/api\/libraries\/([^/]+)\/filterdata$/))) {
    const absLib = allowedAbsLibs(user).find(l => l.id === m[1]);
    if (!absLib) return sendJson(res, 404, 'Library not found');
    return sendJson(res, 200, absFilterData(absLib));
  }
  if ((m = pathname.match(/^\/api\/libraries\/([^/]+)\/items$/))) {
    const absLib = allowedAbsLibs(user).find(l => l.id === m[1]);
    if (!absLib) return sendJson(res, 404, 'Library not found');
    const filter = q.get('filter') || '';
    let recs = null;
    if (filter.startsWith('genres.')) {
      // ABS 客户端把 genre 名 base64 编码后放 filter=genres.<b64>；明文也认。
      // 只在解码结果命中已知分类/入口/模块名时才采用，避免明文中文被误解码。
      const rawG = decodeURIComponent(filter.slice(7));
      const lib0 = allLibraries().find(l => l.id === absLib.libId);
      const rootItems = libraryRootItems(lib0, '');
      const known = new Set([...rootItems.map(e => e.Name), ...lib0.moduleIds.map(mid => clean((modules[mid]?.metadata?.title || mid).replace(/^xn·/, '')))]);
      let g = rawG;
      if (!known.has(g)) {
        try { const dec = Buffer.from(rawG, 'base64url').toString('utf8'); if (known.has(dec)) g = dec; } catch { /* plain */ }
      }
      const entryItem = rootItems.find(e => e.Name === g);
      const modId = lib0.moduleIds.find(mid => clean((modules[mid]?.metadata?.title || mid).replace(/^xn·/, '')) === g);
      if (entryItem) {
        // 分类直达该入口现拉（absCollect 每模块只取前 2 入口，其他分类过滤会是空）
        const entryRec = registry[entryItem.Id];
        const mod = entryRec && enabledModule(entryRec.moduleId);
        recs = [];
        if (mod) {
          try {
            const list = await cached(`entry:${entryRec.moduleId}:${entryRec.entryId}:1`, 5 * 60 * 1000, () => mod.callEntry(entryRec.entryId, { page: 1 }));
            const seen2 = new Set();
            for (const raw of Array.isArray(list) ? list : []) {
              if (!raw || !(raw.link || raw.id)) continue;
              const id = registerItem(entryRec.moduleId, lib0.id, raw, entryRec.id);
              if (seen2.has(id)) continue;
              seen2.add(id); recs.push(registry[id]);
            }
          } catch (err) { console.error('[abs] genre collect', g, err.message); }
        }
      } else if (modId) {
        recs = (await absCollect(absLib)).filter(r => r.moduleId === modId);
      } else {
        recs = (await absCollect(absLib)).filter(r => absGenresOf(r).includes(g));
      }
    }
    if (!recs) recs = await absCollect(absLib);
    prewarmAbsChapters(recs.slice(0, 12)); // 首页露出的书后台预热章节，点开命中缓存
    const limit = Number(q.get('limit') || 0);
    const page = Number(q.get('page') || 0);
    let results = recs.map(r => absItem(r, absLib, user.id, false, null));
    const total = results.length;
    if (limit > 0) results = results.slice(page * limit, page * limit + limit);
    return sendJson(res, 200, { results, total, limit: limit || total, page, sortBy: q.get('sort') || 'addedAt', sortDesc: q.get('desc') === '1', filterBy: q.get('filter') || null, mediaType: absLib.mediaType, minified: q.get('minified') === '1', collapseseries: q.get('collapseseries') === '1', include: q.get('include') || null, offset: page * (limit || total) });
  }
  if ((m = pathname.match(/^\/api\/libraries\/([^/]+)\/personalized$/))) {
    const absLib = allowedAbsLibs(user).find(l => l.id === m[1]);
    if (!absLib) return sendJson(res, 404, 'Library not found');
    const shelfType = absLib.mediaType;
    const shelfLimit = Math.min(30, Math.max(1, Number(q.get('limit') || 10) || 10));
    const shelves = [];
    // 继续收听 shelf 恒返回（无进度 entities 为空）：省略该 shelf 时 Rex 首页该行报「暂时无法加载」
    const continueEntities = absProgressEntries()
      .filter(([id, { prog, snapshot }]) => {
        if (prog.isFinished) return false;
        if (!registry[id] && snapshot) { registry[id] = { id, ...snapshot }; saveRegistry(); }
        return registry[id]?.libraryId === absLib.libId && (!absLib.moduleId || registry[id]?.moduleId === absLib.moduleId);
      })
      .sort((a, b) => (b[1].prog.lastUpdate || 0) - (a[1].prog.lastUpdate || 0))
      .slice(0, 20)
      .map(([id]) => absItem(registry[id], absLib, user.id, false, null));
    shelves.push({ id: 'continue-listening', label: '继续收听', labelStringKey: 'LabelContinueListening', type: shelfType, entities: continueEntities, total: continueEntities.length });
    // 书单收集慢时不拖死整个 personalized：超时先回继续收听等已有 shelf，收集在后台继续并入缓存
    let recs = [];
    try { recs = await withTimeout(absCollect(absLib), 8000, 'abs personalized collect'); }
    catch (err) { console.error('[abs] personalized collect', err.message); }
    // 按模块拆行，给首页分类感
    const lib = allLibraries().find(l => l.id === absLib.libId);
    for (const mid of lib.moduleIds) {
      const modRecs = recs.filter(r => r.moduleId === mid);
      if (!modRecs.length) continue;
      const name = clean((modules[mid]?.metadata?.title || mid).replace(/^xn·/, ''));
      const entities = modRecs.slice(0, shelfLimit).map(r => absItem(r, absLib, user.id, false, null));
      shelves.push({ id: 'module-' + mid, label: name, labelStringKey: null, type: shelfType, entities, total: modRecs.length });
    }
    // 单平台库：按分类入口拆排（都市/玄幻…），分类即排
    if (absLib.moduleId) {
      const byEntry = new Map();
      for (const r of recs) {
        const parent = registry[r.parentId];
        const label = clean(parent?.raw?.title || '').replace(/^[^·]+·\s*/, '');
        if (!label) continue;
        if (!byEntry.has(label)) byEntry.set(label, []);
        byEntry.get(label).push(r);
      }
      for (const [label, entryRecs] of byEntry) {
        if (entryRecs.length < 3) continue;
        shelves.push({ id: 'genre-' + sha(absLib.moduleId + '|' + label).slice(0, 12), label, labelStringKey: null, type: shelfType, entities: entryRecs.slice(0, shelfLimit).map(r => absItem(r, absLib, user.id, false, null)), total: entryRecs.length });
      }
    }
    prewarmAbsChapters(recs.slice(0, 12));
    const entities = recs.slice(0, shelfLimit).map(r => absItem(r, absLib, user.id, false, null));
    if (entities.length) {
      shelves.push({ id: 'recently-added', label: '最近添加', labelStringKey: 'LabelRecentlyAdded', type: shelfType, entities, total: recs.length });
      shelves.push({ id: 'discover', label: '发现', labelStringKey: 'LabelDiscover', type: shelfType, entities: shuffle(recs).slice(0, shelfLimit).map(r => absItem(r, absLib, user.id, false, null)), total: recs.length });
    }
    return sendJson(res, 200, shelves);
  }
  if ((m = pathname.match(/^\/api\/libraries\/([^/]+)\/search$/))) {
    const absLib = allowedAbsLibs(user).find(l => l.id === m[1]);
    if (!absLib) return sendJson(res, 404, 'Library not found');
    const term = q.get('q') || '';
    const lib = allLibraries().find(l => l.id === absLib.libId);
    const items = await searchItems(lib, term, user.id, '', '');
    const libraryItems = items.map(it => registry[it.Id]).filter(Boolean).map(r => absItem(r, absLib, user.id, false, null));
    if (absLib.mediaType === 'podcast') return sendJson(res, 200, { podcast: libraryItems.map(li => ({ libraryItem: li, matchKey: 'title', matchText: li.media.metadata.title })), episode: [], authors: [], series: [], narrators: [], tags: [], genres: [] });
    return sendJson(res, 200, { book: libraryItems.map(li => ({ libraryItem: li, matchKey: 'title', matchText: li.media.metadata.title })), authors: [], series: [], narrators: [], tags: [], genres: [] });
  }
  if ((m = pathname.match(/^\/api\/libraries\/([^/]+)\/(recent-episodes|playlists|collections|series|authors|narrators)$/))) {
    if (m[2] === 'recent-episodes') return sendJson(res, 200, { episodes: [], total: 0, limit: 10, page: 0 });
    return sendJson(res, 200, { results: [], total: 0, [m[2]]: [] });
  }
  if ((m = pathname.match(/^\/api\/items\/([^/]+)\/cover$/))) {
    const rec = registry[m[1]];
    if (rec && !userAllowsRecord(user, rec)) return sendJson(res, 404, 'Item not found');
    const poster = rec ? (posterOf(rec.raw || {}) || moduleIcon(rec.moduleId)) : '';
    return serveCover(req, res, m[1], poster, rec?.raw?.title);
  }
  if ((m = pathname.match(/^\/api\/items\/([^/]+)\/file\/([^/]+)$/))) {
    const ch = absRecByIno(m[2]);
    if (!ch || !userAllowsRecord(user, ch)) return sendJson(res, 404, 'File not found');
    return proxyStream(req, res, ch);
  }
  if ((m = pathname.match(/^\/api\/items\/([^/]+)\/play(?:\/([^/]+))?$/)) && req.method === 'POST') {
    const rec = registry[m[1]];
    if (!rec || !userAllowsRecord(user, rec)) return sendJson(res, 404, 'Item not found');
    const absLib = absCanonicalLib(rec);
    const body = await readBody(req).catch(() => ({}));
    const chapters = await absChaptersFast(rec);
    let tracks, episodeId = m[2] || null, displayTitle = clean(rec.raw?.title);
    if (episodeId) {
      const idx = chapters.findIndex(c => c.id === episodeId);
      const ch = chapters[idx] || chapters[0];
      if (!ch) return sendJson(res, 404, 'Episode not found');
      episodeId = ch.id;
      tracks = [absTrack(rec, ch, Math.max(idx, 0), token)];
      displayTitle = clean(ch.raw?.title) || displayTitle;
    } else {
      let off = 0; tracks = chapters.map((ch, i) => { const t = absTrack(rec, ch, i, token, off); off += t.duration || 0; return t; });
    }
    if (!tracks.length) return sendJson(res, 404, 'No audio tracks');
    const duration = tracks.reduce((a, t) => a + (t.duration || 0), 0);
    const prog = userData[user.id]?.[rec.id]?.absProgress;
    const session = {
      id: 'play_' + crypto.randomUUID(), userId: user.id, libraryId: absLib.id, libraryItemId: rec.id, episodeId,
      mediaType: absLib.mediaType, mediaMetadata: absMetadata(rec, absLib),
      chapters: absItem(rec, absLib, user.id, true, chapters).media.chapters || [],
      displayTitle, displayAuthor: absAuthor(rec.raw || '') || null,
      coverPath: '/api/items/' + rec.id + '/cover', duration, playMethod: 0,
      mediaPlayer: body.mediaPlayer || 'Rex', deviceInfo: body.deviceInfo || {},
      date: new Date().toISOString().slice(0, 10), dayOfWeek: new Date().toLocaleDateString('en-US', { weekday: 'long' }),
      timeListening: 0, startTime: prog?.currentTime || 0, currentTime: prog?.currentTime || 0,
      startedAt: Date.now(), updatedAt: Date.now(), serverVersion: '2.19.5', audioTracks: tracks,
      libraryItem: absItem(rec, absLib, user.id, true, chapters),
    };
    absSessions.set(session.id, session);
    return sendJson(res, 200, session);
  }
  if ((m = pathname.match(/^\/api\/items\/([^/]+)$/)) && req.method === 'GET') {
    const rec = registry[m[1]];
    if (!rec || !userAllowsRecord(user, rec)) return sendJson(res, 404, 'Item not found');
    const absLib = absCanonicalLib(rec);
    const t0 = Date.now();
    const chapters = await absChaptersFast(rec);
    console.log('[abs-detail]', rec.id, absLib.id, 'chapters', chapters.length, (Date.now() - t0) + 'ms');
    return sendJson(res, 200, absItem(rec, absLib, user.id, true, chapters));
  }
  if ((m = pathname.match(/^\/api\/session\/([^/]+)\/(sync|close)$/)) && req.method === 'POST') {
    const session = absSessions.get(m[1]);
    const body = await readBody(req).catch(() => ({}));
    if (session) {
      session.currentTime = Number(body.currentTime ?? session.currentTime);
      const listened = Number(body.timeListened ?? session.timeListening ?? 0);
      const delta = Math.max(0, listened - Number(session.timeListening || 0));
      if (delta > 0) recordPlay(user.id, session.libraryItemId, delta, m[2] === 'close');
      session.timeListening = listened;
      session.updatedAt = Date.now();
      absSaveProgress(user.id, session.libraryItemId, session.episodeId, { currentTime: session.currentTime, duration: session.duration });
      if (m[2] === 'close') absSessions.delete(m[1]);
    }
    return sendJson(res, 200, { ok: true });
  }
  if ((m = pathname.match(/^\/api\/session\/([^/]+)$/)) && req.method === 'GET') {
    const session = absSessions.get(m[1]);
    if (!session) return sendJson(res, 404, 'Session not found');
    return sendJson(res, 200, session);
  }
  if (pathname === '/api/session/local' || pathname === '/api/session/local-all') {
    const body = await readBody(req).catch(() => ({}));
    const list = Array.isArray(body) ? body : (body.sessions || [body]);
    for (const s of list) if (s?.libraryItemId) absSaveProgress(user.id, s.libraryItemId, s.episodeId, s);
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/me/items-in-progress' && req.method === 'GET') {
    // Rex「继续收听」排拉这个接口（此前 404 整排报暂时无法加载）
    const limit = Math.min(50, Math.max(1, Number(q.get('limit') || 25) || 25));
    const libraryItems = absProgressEntries()
      .filter(([id, { prog, snapshot }]) => {
        if (prog.isFinished || !(prog.currentTime > 0)) return false;
        if (!registry[id] && snapshot) { registry[id] = { id, ...snapshot }; saveRegistry(); }
        return !!registry[id] && userAllowsRecord(user, registry[id]);
      })
      .sort((a, b) => (b[1].prog.lastUpdate || 0) - (a[1].prog.lastUpdate || 0))
      .slice(0, limit)
      .map(([id, { prog }]) => {
        const rec = registry[id];
        const lib = absLibs().find(l => l.libId === rec.libraryId && (!l.moduleId || l.moduleId === rec.moduleId)) || ABS_LIBS[0];
        return { ...absItem(rec, lib, user.id, false, null), progressLastUpdate: prog.lastUpdate || Date.now() };
      });
    return sendJson(res, 200, { libraryItems });
  }
  if (pathname === '/api/me/progress' && req.method === 'GET') {
    return sendJson(res, 200, absProgressEntries().filter(([itemId]) => !registry[itemId] || userAllowsRecord(user, registry[itemId])).map(([itemId, { prog }]) => absProgressObj(user.id, itemId, prog, registry[itemId]?.libraryId === 'lib-podcast' ? 'podcast' : 'book')));
  }
  if ((m = pathname.match(/^\/api\/me\/progress\/([^/]+)(?:\/([^/]+))?$/))) {
    const itemId = m[1], episodeId = m[2] || null;
    if (req.method === 'GET') {
      const p = userData[user.id]?.[itemId]?.absProgress;
      if (!p) return sendJson(res, 404, 'Progress not found');
      return sendJson(res, 200, absProgressObj(user.id, itemId, p, registry[itemId]?.libraryId === 'lib-podcast' ? 'podcast' : 'book'));
    }
    if (req.method === 'DELETE') { const d = ud(user.id, itemId); delete d.absProgress; saveUserData(); return sendJson(res, 200, { ok: true }); }
    const body = await readBody(req).catch(() => ({}));
    const p = absSaveProgress(user.id, itemId, episodeId, body);
    return sendJson(res, 200, absProgressObj(user.id, itemId, p, registry[itemId]?.libraryId === 'lib-podcast' ? 'podcast' : 'book'));
  }
  console.log('[abs-unknown]', req.method, pathname);
  return sendJson(res, 200, {});
}

// ---------- 面板 ----------

// ---------- 在线更新（实现见 src/updater.js + src/supervisor.js）----------
// 更新检查缓存：启动后与每小时后台查一次，面板 state 带上结果，
// 有新版本时前端在「更多」/「在线更新」上显示小红点，不用手动点检查才知道。
let updateCheckCache = { hasUpdate: false, latestVersion: null, notes: '', url: '', sha256: '', checkedAt: null, channel: 'stable' };
let updateChecking = null;
// 更新通道：stable=正式版（默认，读 update.json），beta=测试版（读 update-beta.json，先行测试）
function updateChannel() { return config.updateChannel === 'beta' ? 'beta' : 'stable'; }
function updateManifestUrl() { return updateChannel() === 'beta' ? BETA_UPDATE_MANIFEST_URL : (config.updateManifestUrl || DEFAULT_UPDATE_MANIFEST_URL); }
async function refreshUpdateCheck() {
  // 已有检查在跑就等它；若期间切了通道，等完再按新通道查一次，不拿旧通道结果充数
  if (updateChecking) { try { await updateChecking; } catch { /* 下面按当前通道重试 */ } if (updateCheckCache.channel === updateChannel() && updateCheckCache.checkedAt) return updateCheckCache; }
  const channel = updateChannel();
  const run = (async () => {
    const r = await updater.checkForUpdate(updateManifestUrl(), APP_VERSION);
    // 检查期间切了通道：结果只进缓存并标明通道，面板按通道过滤，不会误报
    updateCheckCache = { hasUpdate: !!r.hasUpdate, latestVersion: r.latestVersion, notes: r.notes || '', url: r.url, sha256: r.sha256 || '', checkedAt: Date.now(), channel };
    return { ...r, channel, checkedAt: updateCheckCache.checkedAt };
  })();
  updateChecking = run;
  try { return await run; } finally { if (updateChecking === run) updateChecking = null; }
}
// ---------- CK 登录服务扫码登录（面板内） ----------
// 网易云/QQ/酷狗/咪咕/哔哩哔哩扫码统一走夏恩本地 CK 登录服务（与 RexEmby 同机，
// 默认 http://127.0.0.1:3900）：POST /api/{p}/start 取码 -> 面板弹窗出二维码 ->
// GET /api/{p}/poll 轮询（qq 用 session 参数，其余 key），成功 Cookie 写模块
// storage 对应键（哔哩哔哩模块只读 bl_cookie 参数，写参数）。访问 key 在
// data/config.json 配置（面板「模块管理」页下方「账号登录」区填），代码默认值留空、绝不硬编码；
// key/Cookie 不进日志、不回显给面板。Spotify 无扫码。网易云短信登录保留作备选。
const CK_LOGIN_DEFAULT_URL = 'http://127.0.0.1:3900';
const QR_PLATFORMS = {
  wy: { title: '登录网易云音乐', hint: '用网易云音乐 App 扫码', cookieKey: 'ncm:loginCookie' },
  qq: { title: '登录 QQ 音乐', hint: '用 QQ App 扫码', cookieKey: 'msTxCookie', srcKey: 'msCkSrcTx' },
  kg: { title: '登录酷狗音乐', hint: '用酷狗音乐 App 扫码', cookieKey: 'msKgCookie', srcKey: 'msCkSrcKg' },
  mg: { title: '登录咪咕音乐', hint: '用咪咕音乐 App 扫码', cookieKey: 'msMgCookie', srcKey: 'msCkSrcMg' },
  bili: { title: '登录哔哩哔哩', hint: '用哔哩哔哩 App 扫码', paramKey: 'bl_cookie' },
};
const ckLoginSessions = new Map();
const WY_QR_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
async function wyQrFetch(pathname, body, cookie) {
  const headers = { Referer: 'https://music.163.com/', 'User-Agent': WY_QR_UA, 'Content-Type': 'application/x-www-form-urlencoded' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch('https://interface.music.163.com' + pathname, {
    method: 'POST', headers, body, signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 时按失败处理 */ }
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return { json, setCookies };
}
function cookieJarString(setCookies, only) {
  const jar = {};
  for (const line of setCookies || []) {
    const first = String(line).split(';')[0];
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (value && (!only || only.includes(name))) jar[name] = value;
  }
  return Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
}
function ckLoginBase() {
  const u = String(config.ckLoginUrl || '').trim().replace(/\/+$/, '');
  return u || CK_LOGIN_DEFAULT_URL;
}
function ckLoginKey() { return String(config.ckLoginKey || '').trim(); }
// 错误文案/日志脱敏：绝不带出 key（URL 查询串含 k=，故任何地方都不打印完整 URL）
function ckScrub(text) {
  let out = String(text || '');
  const k = ckLoginKey();
  if (k) out = out.split(k).join('***');
  return out.slice(0, 200);
}
function describeFetchError(e) {
  const cause = (e && e.cause) || {};
  const code = cause.code || (e && e.name === 'TimeoutError' ? 'TIMEOUT' : '') || '';
  const detail = [code, cause.message || (e && e.message) || String(e)].filter(Boolean).join(' ');
  let kind = '网络错误';
  if (/CONNECT_TIMEOUT|ETIMEDOUT|TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/.test(code)) kind = '连接超时';
  else if (/ECONNRESET|UND_ERR_SOCKET/.test(code)) kind = '连接被重置';
  else if (/ENOTFOUND|EAI_AGAIN/.test(code)) kind = 'DNS 解析失败';
  else if (/ECONNREFUSED/.test(code)) kind = '连接被拒绝';
  else if (/CERT|TLS|SSL/.test(code)) kind = 'TLS 证书/握手失败';
  return { code, kind, detail: detail.slice(0, 160) };
}
async function ckLoginFetch(platform, action, params, opts = {}) {
  const key = ckLoginKey();
  if (!key) throw new Error('还没配置 CK 登录服务 Key：请在「模块管理」页下方「账号登录」区填「CK 登录服务地址 / Key」保存后再扫码，或在「模块管理」页下方「账号登录」区粘贴 Cookie 登录');
  let url;
  try { url = new URL(ckLoginBase() + '/api/' + platform + '/' + action); }
  catch { throw new Error('CK 登录服务地址格式不对：请在「模块管理」页下方「账号登录」区检查「CK 登录服务地址」（默认 ' + CK_LOGIN_DEFAULT_URL + '），或粘贴 Cookie 登录'); }
  for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, v);
  url.searchParams.set('k', key);
  let res;
  try {
    res = await fetch(url, { method: opts.method || 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(opts.timeoutMs || 8000) });
  } catch (e) {
    const d = describeFetchError(e);
    console.log('[ck-login] CK 登录服务请求失败', platform, action, ':', ckScrub(d.detail));
    throw new Error('连不上 CK 登录服务（' + url.host + '）：' + d.kind + '。请确认 CK 服务已启动，并在「模块管理」页下方「账号登录」区检查「CK 登录服务地址 / Key」，或粘贴 Cookie 登录');
  }
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 下面统一报错 */ }
  if (res.status === 401 || res.status === 403) throw new Error('CK 登录服务拒绝访问（HTTP ' + res.status + '），Key 可能不对：请在「模块管理」页下方「账号登录」区检查「CK 登录服务 Key」，或粘贴 Cookie 登录');
  if (!res.ok) throw new Error('CK 登录服务返回异常（HTTP ' + res.status + (json && (json.error || json.message) ? '：' + ckScrub(json.error || json.message) : '') + '），请稍后再试，或粘贴 Cookie 登录');
  if (!json || typeof json !== 'object') throw new Error('CK 登录服务返回异常（非 JSON），请确认「CK 登录服务地址」填对了，或粘贴 Cookie 登录');
  return json;
}
async function qrLoginStart(moduleId, platform) {
  const conf = QR_PLATFORMS[platform];
  if (!conf) throw new Error('不支持的平台');
  const json = await ckLoginFetch(platform, 'start', {}, { method: 'POST', timeoutMs: 10000 });
  const ckSession = String(json.key || json.session || '');
  let qr = String(json.qrDataUrl || json.qr || json.img || json.dataUrl || '');
  if (!ckSession || !qr) throw new Error('CK 登录服务取码返回异常（缺 session/二维码），请稍后再试，或粘贴 Cookie 登录');
  const session = crypto.randomBytes(16).toString('hex');
  ckLoginSessions.set(session, { moduleId, platform, ckSession, exp: Date.now() + 5 * 60 * 1000 });
  for (const [k, v] of ckLoginSessions) if (v.exp < Date.now()) ckLoginSessions.delete(k);
  if (qr.startsWith('<svg')) return { session, svg: qr, title: conf.title, hint: conf.hint };
  if (!/^data:image\//.test(qr) && qr.length > 100 && /^[A-Za-z0-9+/=]+$/.test(qr)) qr = 'data:image/png;base64,' + qr;
  return { session, img: qr, title: conf.title, hint: conf.hint };
}
function qrLoginDone(session, rec, cookie, nickname) {
  ckLoginSessions.delete(session);
  const conf = QR_PLATFORMS[rec.platform];
  const mod = modules[rec.moduleId];
  if (!mod || !mod.storage) return { state: 'pending', message: '模块不存在，登录未保存' };
  if (conf.paramKey) {
    // 哔哩哔哩模块只读 globalParams.bl_cookie（无 storage 键），写参数并落盘
    const cfg = config.modules[rec.moduleId] ||= { enabled: true, globalParams: {} };
    cfg.globalParams[conf.paramKey] = cookie;
    mod.setGlobalParams(cfg.globalParams);
    saveConfig();
  } else {
    mod.storage.set(conf.cookieKey, cookie);
    if (conf.srcKey) mod.storage.set(conf.srcKey, 'qr');
  }
  cache.clear();
  console.log('[ck-login]', rec.platform, '登录成功，凭据已写入:', rec.moduleId);
  const name = String(nickname || '').trim().slice(0, 30);
  return { state: 'success', message: conf.title.replace('登录', '') + '登录成功' + (name ? '（' + name + '）' : '') };
}
async function qrLoginStatus(session) {
  const rec = ckLoginSessions.get(session);
  if (!rec || rec.exp < Date.now()) { ckLoginSessions.delete(session); return { state: 'expired', message: '二维码已过期，请重新打开' }; }
  let json;
  try {
    json = await ckLoginFetch(rec.platform, 'poll', { [rec.platform === 'qq' ? 'session' : 'key']: rec.ckSession }, { timeoutMs: 6000 });
  } catch (e) {
    return { state: 'pending', message: ckScrub(e.message || e) };
  }
  const state = String(json.state || json.status || '');
  if (state === 'waiting') return { state: 'waiting', message: QR_PLATFORMS[rec.platform].hint };
  if (state === 'scanned') return { state: 'scanned', message: '已扫码，请在手机上确认登录' };
  if (state === 'expired') { ckLoginSessions.delete(session); return { state: 'expired', message: '二维码已过期，请重新打开' }; }
  if (state === 'success') {
    // CK 各平台 cookie 形态不一（QQ 是字符串，网易可能是对象/JSON 串/裸 MUSIC_U 值），统一解包成 k=v; 串再存
    let cookie = unpackCredCookie(json.cookie ?? json.cookies ?? '');
    if (rec.platform === 'wy' && cookie && !/MUSIC_U\s*=/i.test(cookie) && /^[0-9a-fA-F]{32,}$/.test(cookie.replace(/[\s"'“”‘’]+/g, ''))) cookie = 'MUSIC_U=' + cookie.replace(/[\s"'“”‘’]+/g, '');
    if (!cookie) return { state: 'pending', message: '已确认，但没取到登录 Cookie，请重新扫码' };
    return qrLoginDone(session, rec, cookie, json.nickname);
  }
  return { state: 'pending', message: '等待确认中…' };
}
// 面板按钮/参数分区：所有模块的登录/退出/同步登录状态与 Cookie/令牌类参数
// 统一放独立「模块管理」页下方「账号登录」区（xn·Music 各平台、喜马拉雅 Cookie、导入模块同理），
// 模块参数里只留非登录项；哔哩哔哩扫码/退出是面板专属按钮（模块本身无此
// globalActions，退出=清 bl_cookie 参数）。
const LOGIN_ACTION_RE = /^(login|logout)-|^sync-login-state$/;
const QR_LOGIN_BY_ACTION = { 'login-wy': 'wy', 'login-tx': 'qq', 'login-kg': 'kg', 'login-mg': 'mg' };
function isLoginAction(a) {
  return LOGIN_ACTION_RE.test(a.id || '') || /登录|退出.*登录/.test(a.title || '') || /login|logout/i.test(a.functionName || '');
}
function isLoginParam(p) {
  return /cookie|token|password|passwd|secret|credential|session|auth|login|account|(^|_)user(name)?(_|$)/i.test(p.name || '')
    || /cookie|登录|账号|用户名|密码|令牌|凭证/i.test(p.title || '');
}
function panelActions(id, mod) {
  return (mod.metadata.globalActions || [])
    .filter(a => !isLoginAction(a))
    .map(a => ({ id: a.id, title: a.title, functionName: a.functionName, qrLogin: '' }));
}
function loginPanelActions(id, mod) {
  const acts = (mod.metadata.globalActions || [])
    .filter(a => isLoginAction(a))
    .map(a => ({ id: a.id, title: a.title, functionName: a.functionName, qrLogin: id === 'xiaen.music' ? (QR_LOGIN_BY_ACTION[a.id] || '') : '' }));
  if (id === 'xiaen.music') {
    const i = acts.findIndex(a => a.id === 'logout-mg');
    acts.splice(i >= 0 ? i + 1 : acts.length, 0,
      { id: 'login-bili', title: '登录哔哩哔哩', functionName: '', qrLogin: 'bili' },
      { id: 'logout-bili', title: '退出哔哩哔哩登录', functionName: '', qrLogin: '' },
      { id: 'logout-sp', title: '退出 Spotify 登录', functionName: '', qrLogin: '' });
  }
  return acts;
}
// 登录相关参数（*_cookie 等）移到「模块管理」页下方「账号登录」区粘贴；模块参数里不再出现，
// 保存模块参数也不会覆盖它们（服务端合并写入，空敏感项不改）。
function panelGlobalParams(id, mod, loginOnly) {
  const list = (mod.metadata.globalParams || [])
    .filter(p => isLoginParam(p) === !!loginOnly)
    .map(p => ({
      name: p.name, title: p.title, type: p.type, description: p.description || '',
      enumOptions: p.enumOptions || null,
      sensitive: /cookie|token|password|secret/i.test(p.name),
      hasValue: !!(config.modules[id]?.globalParams?.[p.name]),
      value: /cookie|token|password|secret/i.test(p.name) ? '' : (config.modules[id]?.globalParams?.[p.name] ?? p.value ?? ''),
    }));
  // Spotify 登录卡：模块无 sp_cookie 参数，面板合成一个（服务端拉嵌入页带 sp_dc）
  if (loginOnly && id === 'xiaen.music') {
    list.push({
      name: 'sp_cookie', title: 'Spotify Cookie（登录，可选）', type: 'input',
      description: '粘贴 open.spotify.com 登录 Cookie（须含 sp_dc，只粘 sp_dc 的值也可以）。Spotify 分区本身走公开数据免登录，登录不解锁个人歌单/每日推荐；填了之后服务端拉 Spotify 分区时会带上。只存本机',
      enumOptions: null, sensitive: true,
      hasValue: !!(config.modules[id]?.globalParams?.sp_cookie), value: '',
    });
  }
  return list;
}

// 账号登录状态判定：不管扫码/短信/模块登录页（凭据写模块 storage）还是
// 粘贴 Cookie（凭据在 globalParams），任一处有有效凭据即已登录。判定口径
// 与 xiaen.music 各平台 LoggedIn 一致（须含关键字段，空/垃圾值不算）；
// 只回布尔，凭据本身不进 state、不回显。
function unpackCredRaw(v, depth = 0) {
  if (v == null || depth > 4) return v == null ? '' : v;
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!t) return '';
  if (/%3[db]|%26|%7[bd]|%22/i.test(t) && !t.includes(';')) {
    try { return unpackCredRaw(decodeURIComponent(t), depth + 1); } catch { /* 原样 */ }
  }
  if (/^["'“”‘’{[]/.test(t)) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string' || (parsed && typeof parsed === 'object')) return unpackCredRaw(parsed, depth + 1);
    } catch { /* 原样 */ }
  }
  return t;
}
function unpackCredCookie(v) {
  const raw = unpackCredRaw(v);
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object') {
    for (const k of ['cookie', 'Cookie', 'value', 'data', 'loginCookie']) {
      if (typeof raw[k] === 'string' && raw[k]) return unpackCredCookie(raw[k]);
    }
    if (typeof raw.token === 'string' && raw.token && (Object.keys(raw).length === 1 || raw.token.includes('='))) return unpackCredCookie(raw.token);
    return Object.entries(raw)
      .filter(([, val]) => ['string', 'number', 'boolean'].includes(typeof val))
      .map(([k, val]) => k + '=' + val).join('; ');
  }
  return '';
}
function credCookieVal(ck, name) {
  const m = new RegExp('(?:^|[^A-Za-z0-9_-])' + name + '=([^;]*)').exec(String(ck || ''));
  if (!m) return '';
  try { return decodeURIComponent(m[1]).trim(); } catch { return m[1].trim(); }
}
function storageCred(mod, key) {
  try { return unpackCredCookie(mod?.storage?.get(key)); } catch { return ''; }
}
function normalizeWyCookie(v) {
  let ck = unpackCredCookie(v).replace(/^["'“”‘’]+/, '').replace(/["'“”‘’]+$/, '').trim();
  ck = ck.replace(/^cookie\s*:\s*/i, '').replace(/\s*[;\n]\s*/g, '; ').replace(/\bMUSIC_U\s*=\s*/i, 'MUSIC_U=');
  const i = ck.indexOf('MUSIC_U=');
  if (i > 0) ck = ck.slice(i);
  if (!ck.includes('MUSIC_U=')) {
    const hex = ck.replace(/\s+/g, '');
    if (/^[0-9a-fA-F]{32,}$/.test(hex)) return 'MUSIC_U=' + hex;
  }
  return ck;
}
function paramCred(id, name) {
  return unpackCredCookie(config.modules[id]?.globalParams?.[name]);
}
// 各平台凭据位置：storage 键（扫码/短信/登录页写回）+ Cookie 参数（粘贴）
const PLATFORM_CREDS = {
  wy: { storage: ['ncm:loginCookie', 'msWyCookie'], param: 'wy_cookie',
    ok: ck => !!credCookieVal(ck, 'MUSIC_U') || !!credCookieVal(ck, 'music_u') || /^[0-9a-fA-F]{32,}$/.test(ck.replace(/[\s"'“”‘’]+/g, '')) },
  qq: { storage: ['msTxCookie'], param: 'tx_cookie',
    ok: ck => !!credCookieVal(ck, 'uin') && !!(credCookieVal(ck, 'qm_keyst') || credCookieVal(ck, 'qqmusic_key') || credCookieVal(ck, 'musickey') || credCookieVal(ck, 'p_skey')) },
  kg: { storage: ['msKgCookie'], param: 'kg_cookie',
    ok: ck => !!credCookieVal(ck, 'token') && !!credCookieVal(ck, 'userid') },
  mg: { storage: ['msMgCookie'], param: 'mg_cookie',
    ok: ck => !!credCookieVal(ck, 'pacmtoken') },
  bili: { storage: [], param: 'bl_cookie',
    ok: ck => /(?:^|[^A-Za-z0-9_-])SESSDATA=/.test(ck) ? !!credCookieVal(ck, 'SESSDATA') : !!ck },
  kw: { storage: ['msKwCookie'], param: 'kw_cookie',
    ok: ck => !!credCookieVal(ck, 'userid') && !!(credCookieVal(ck, 'sid') || credCookieVal(ck, 'websid')) },
  qs: { storage: ['msQsCookie'], param: 'qs_cookie',
    ok: ck => !!credCookieVal(ck, 'sessionid') },
  // Spotify 模块本身走公开嵌入页、无登录参数；sp_cookie 是面板专属，
  // 服务端拉嵌入页时带 sp_dc（见 runtime）。判定须含 sp_dc 或裸长值。
  sp: { storage: [], param: 'sp_cookie',
    ok: ck => !!credCookieVal(ck, 'sp_dc') || /^[A-Za-z0-9_-]{40,}$/.test(ck.replace(/[\s"'“”‘’]+/g, '')) },
};
function ytLoggedIn(mod) {
  let t = null;
  try { t = unpackCredRaw(mod?.storage?.get('ytm:loginToken')); } catch { return false; }
  if (t && typeof t === 'object' && typeof t.accessToken !== 'string') {
    for (const k of ['value', 'token', 'data', 'loginToken']) {
      if (t[k] != null) { t = unpackCredRaw(t[k]); break; }
    }
  }
  if (typeof t === 'string') { try { t = JSON.parse(t); } catch { return false; } }
  return !!(t && typeof t === 'object' && typeof t.accessToken === 'string' && t.accessToken);
}
function platformLoginState(id, mod) {
  if (id === 'xiaen.music') {
    const out = {};
    for (const [key, def] of Object.entries(PLATFORM_CREDS)) {
      out[key] = def.storage.some(k => def.ok(storageCred(mod, k))) || def.ok(paramCred(id, def.param));
    }
    out.yt = ytLoggedIn(mod);
    return out;
  }
  if (id === 'xiaen.ximalaya') {
    return { xm: !!paramCred(id, 'xm_cookie') || !!storageCred(mod, 'xmCookieV1') };
  }
  return {};
}
// 清除粘贴 Cookie 时连带清对应 storage 凭据，标识与实际登录态一致
// （网易只清粘贴槽 msWyCookie，扫码的 ncm:loginCookie 不受影响）。
const PARAM_STORAGE_KEYS = {
  wy_cookie: ['msWyCookie', 'msCkSrcWy', 'msCkSetWy'],
  tx_cookie: ['msTxCookie', 'msCkSrcTx', 'msCkSetTx'],
  kw_cookie: ['msKwCookie', 'msCkSrcKw', 'msCkSetKw'],
  kg_cookie: ['msKgCookie', 'msCkSrcKg', 'msCkSetKg'],
  mg_cookie: ['msMgCookie', 'msCkSrcMg', 'msCkSetMg'],
  qs_cookie: ['msQsCookie', 'msCkSrcQs', 'msCkSetQs'],
  xm_cookie: ['xmCookieV1'],
};
// 退出登录后清掉粘贴的 Cookie 参数，避免参数残留让标识误报已登录
const LOGOUT_PARAM = {
  'logout-wy': 'wy_cookie', 'logout-tx': 'tx_cookie', 'logout-kw': 'kw_cookie',
  'logout-kg': 'kg_cookie', 'logout-mg': 'mg_cookie', 'logout-qs': 'qs_cookie',
};
function loginState() {
  const mods = Object.entries(modules).map(([id, mod]) => {
    const cookieParams = panelGlobalParams(id, mod, true);
    const platforms = platformLoginState(id, mod);
    return {
      moduleId: id, title: mod.metadata.title || id,
      actions: loginPanelActions(id, mod),
      cookieParams, platforms,
      loggedIn: Object.keys(platforms).length ? Object.values(platforms).some(Boolean) : cookieParams.some(c => c.hasValue),
    };
  }).filter(m => m.actions.length || m.cookieParams.length);
  const music = mods.find(m => m.moduleId === 'xiaen.music');
  return {
    moduleId: 'xiaen.music', available: !!modules['xiaen.music'],
    title: music ? music.title : '',
    actions: music ? music.actions : [],
    cookieParams: music ? music.cookieParams : [],
    modules: mods,
  };
}
// 网易云短信验证码登录（扫码被风控时的替代）：发码 -> 验证码登录，Cookie 写 ncm:loginCookie。
async function neteaseSmsSend(phone) {
  if (!/^1\d{10}$/.test(phone)) throw new Error('手机号格式不正确');
  const { json } = await wyQrFetch('/api/sms/captcha/sent', 'cellphone=' + encodeURIComponent(phone) + '&ctcode=86');
  if (json && json.code === 200) return { message: '验证码已发送' };
  throw new Error((json && (json.message || json.msg)) || ('发码失败（' + (json && json.code) + '），可能被风控，请稍后再试或粘贴 Cookie'));
}
async function neteaseSmsLogin(moduleId, phone, code) {
  if (!/^1\d{10}$/.test(phone)) throw new Error('手机号格式不正确');
  if (!/^\d{4,8}$/.test(code)) throw new Error('验证码格式不正确');
  const body = 'phone=' + encodeURIComponent(phone) + '&captcha=' + encodeURIComponent(code) + '&countrycode=86&rememberLogin=true';
  let r = await wyQrFetch('/api/login/cellphone', body);
  if (!(r.json && r.json.code === 200)) {
    const r2 = await wyQrFetch('/api/w/login/cellphone', body);
    if (r2.json && r2.json.code === 200) r = r2;
  }
  if (!(r.json && r.json.code === 200)) {
    throw new Error((r.json && (r.json.message || r.json.msg)) || ('登录失败（' + (r.json && r.json.code) + '），验证码可能不对或被风控'));
  }
  let ck = cookieJarString(r.setCookies, ['MUSIC_U', '__csrf', 'NMTID']);
  if (!/(^|;\s*)MUSIC_U=/.test(ck) && r.json.cookie) ck = String(r.json.cookie);
  if (!/(^|;\s*)MUSIC_U=/.test(ck)) throw new Error('登录成功但没取到 Cookie，请改粘贴 Cookie 登录');
  const mod = modules[moduleId];
  if (!mod || !mod.storage) throw new Error('模块不存在，登录未保存');
  mod.storage.set('ncm:loginCookie', ck);
  cache.clear();
  console.log('[netease-sms] 登录成功，凭据已写入模块 storage:', moduleId);
  return { message: '网易云登录成功' };
}

function panelAuthed(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/panel=([^;]+)/);
  const v = (req.headers['x-panel-token'] || (m && m[1]) || '');
  return safeEqual(v, crypto.createHmac('sha256', TOKEN_SECRET).update('panel').digest('hex').slice(0, 32));
}
// 登录页回调：Rex 里登录页成功后跳 rex://module-kv 把凭据写进模块 storage；
// 面板打开登录页时把 callback 换成这里（带一次性令牌），凭据直接写进服务端模块 storage。
function moduleKv(req, res, url) {
  const token = url.searchParams.get('token') || '';
  const rec = kvTokens.get(token);
  const html = (title, body) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:-apple-system,sans-serif;padding:40px 24px;text-align:center"><h2>' + title + '</h2><p style="color:#555;line-height:1.7">' + body + '</p></body>'); };
  if (!rec || rec.exp < Date.now()) { kvTokens.delete(token); return html('链接已过期', '请回 RexEmby 面板重新点登录按钮。'); }
  kvTokens.delete(token);
  const mod = modules[rec.moduleId];
  if (!mod || !mod.storage) return html('模块不存在', '请回 RexEmby 面板确认模块还在。');
  const keys = [];
  for (const [k, v] of url.searchParams) {
    if (['module', 'token', 'id'].includes(k)) continue;
    mod.storage.set(k, v); keys.push(k);
  }
  cache.clear();
  console.log('[module-kv]', rec.moduleId, '写入键:', keys.join(',') || '(无)');
  if (!keys.length) return html('没有收到凭据', '登录页没有带回凭据。请回面板点「同步登录状态」确认，或在「模块管理」页下方「账号登录」区粘贴 Cookie 登录。');
  return html('登录成功', '凭据已写入 RexEmby。可以关闭此页，回面板点「同步登录状态」确认。');
}

async function panelApi(req, res, url, pathname) {
  if (pathname === '/api/panel/login' && req.method === 'POST') {
    if (loginBlocked(req)) return sendJson(res, 429, { error: 'too many failed logins, try later' });
    const body = await readBody(req);
    if (!verifyPanelPassword(body.password)) { loginFailed(req); return sendJson(res, 401, { error: 'bad password' }); }
    loginSucceeded(req);
    const v = crypto.createHmac('sha256', TOKEN_SECRET).update('panel').digest('hex').slice(0, 32);
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `panel=${v}; Path=/; HttpOnly; SameSite=Lax` });
    return res.end(JSON.stringify({ ok: true, token: v }));
  }
  // 手机浏览器新开标签页打开配置中心时可能只带了 localStorage token 而没带 Cookie：
  // 允许用 ?t=<panelToken> 换取 HttpOnly Cookie 并 302 去掉地址栏里的令牌。
  if (req.method === 'GET' && (pathname === '/api/panel/catpaw-bundle/ui' || pathname === '/api/panel/catpaw-bundle/ui/')) {
    const qt = url.searchParams.get('t') || '';
    const expected = crypto.createHmac('sha256', TOKEN_SECRET).update('panel').digest('hex').slice(0, 32);
    if (qt && safeEqual(qt, expected)) {
      res.writeHead(302, {
        location: '/api/panel/catpaw-bundle/ui/',
        'set-cookie': `panel=${expected}; Path=/; HttpOnly; SameSite=Lax`,
        'cache-control': 'no-store',
      });
      return res.end();
    }
  }
  if (!panelAuthed(req)) return sendJson(res, 401, { error: 'unauthorized' });
  // 猫源整包配置中心反向代理（/api/panel/catpaw-bundle/ui/... 与 /api/panel/catpaw-bundle/full-config）：
  // 上面这一行已经对每个请求（GET/POST/PUT/DELETE…）校验过面板登录 Cookie / X-Panel-Token，未登录一律 401。
  if (catpawBundleUi.isCatpawUiProxyPath(pathname)) {
    catpawBundleUi.proxyCatpawBundleUi(req, res, url, pathname, { bundleState: catpawBundle.panelState() });
    return;
  }
  if (pathname === '/api/panel/state') {
    if (!updateCheckCache.checkedAt || Date.now() - updateCheckCache.checkedAt > 3600 * 1000) refreshUpdateCheck().catch(() => {});
    const base = (req.headers['x-forwarded-proto'] || 'http') + '://' + req.headers.host;
    return sendJson(res, 200, {
      overview: {
        version: APP_VERSION, startedAt, uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        moduleCount: Object.keys(modules).length,
        enabledModules: Object.keys(modules).filter(id => config.modules[id]?.enabled !== false).length,
        libraryCount: allLibraries().length, itemCount: Object.keys(registry).length,
        cacheCount: cache.size, userCount: config.users.length,
        updateManifestUrl: updateManifestUrl(),
        updateChannel: updateChannel(),
        update: updateCheckCache,
        security: { defaultAdmin: hasDefaultAdmin() },
        pySourcesEnabled: config.pySourcesEnabled !== false,
        ckLoginUrl: ckLoginBase(), ckLoginKeySet: !!ckLoginKey(),
        interfaces: [
          { name: 'Emby', url: base, desc: '音乐 / 有声书 / 播客库' },
          { name: 'Navidrome Subsonic', url: base, desc: 'Rex 音乐原生界面' },
          { name: 'Audiobookshelf', url: base, desc: '有声书 / 播客原生界面' },
          { name: '管理台', url: base + '/panel', desc: '本页面' },
        ],
      },
      entries: Object.entries(modules).flatMap(([mid, mod]) => (mod.metadata.modules || [])
        .filter(e => e.type !== 'stream' && e.type !== 'subtitle' && !/^(login|logout)-/.test(e.id))
        .map(e => ({ moduleId: mid, moduleTitle: mod.metadata.title, entryId: e.id, title: e.title, contentType: mod.metadata.contentType || '' }))),
      combos: config.comboLibraries || [],
      catpaw: catpaw.panelState(),
      catpawBundle: catpawBundle.panelState(),
      cache: cacheInfo(),
      preload: { enabled: config.preloadNext !== false, triggered: preloadStats.triggered, hits: preloadStats.hits, last: preloadStats.last },
      downloads: downloadInfo(),
      backup: { ...backupCfg(), files: await listBackups() },
      playStats: playStatsInfo(),
      resume: resumeList(20),
      playlists: (config.playlists || []).map(pl => ({ id: pl.id, name: pl.name, owner: pl.owner || '', count: (pl.songIds || []).length, changed: pl.changed || pl.created || 0 })),
      moduleUpdate: config.moduleUpdate || { lastCheck: null, results: [] },
      bundle: bundleStatus(),
      logs: reqLog.slice(-100).reverse(),
      resolveLog: resolveLog.slice().reverse(),
      users: config.users.map(u => ({ id: u.id, name: u.name, note: ensureUserDefaults(u).note, scopes: { ...ensureUserDefaults(u).scopes } })),
      login: loginState(),
      modules: Object.entries(modules).map(([id, mod]) => ({
        id, title: mod.metadata.title, originalTitle: mod._origTitle || mod.metadata.title, customTitle: config.moduleTitles?.[id] || '', version: mod.metadata.version, icon: moduleIcon(id), contentType: mod.metadata.contentType || '',
        custom: !!config.customModules?.[id], hub: !!HUB_MODULES[id], bundle: bundleModuleIds.has(id), py: !!mod.isPy, health: mod.isPy ? (config.pyHealth?.[id] || null) : null,
        actions: panelActions(id, mod),
        enabled: config.modules[id]?.enabled !== false,
        globalParams: panelGlobalParams(id, mod, false),
      })),
    });
  }
  if (pathname === '/api/panel/module' && req.method === 'POST') {
    const body = await readBody(req);
    const cfg = config.modules[body.id];
    if (!cfg || !modules[body.id]) return sendJson(res, 404, { error: 'module not found' });
    if (typeof body.enabled === 'boolean') cfg.enabled = body.enabled;
    if (typeof body.title === 'string') {
      const title = body.title.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60);
      config.moduleTitles ||= {};
      if (!title || title === (modules[body.id]._origTitle || '')) delete config.moduleTitles[body.id];
      else config.moduleTitles[body.id] = title;
      applyModuleTitle(body.id);
      cache.clear();
    }
    if (body.globalParams || body.clearParams) {
      for (const [k, v] of Object.entries(body.globalParams || {})) {
        if (v === '' && /cookie|token|password|secret/i.test(k)) continue; // 空=不改敏感项
        cfg.globalParams[k] = (k === 'wy_cookie' && typeof v === 'string') ? normalizeWyCookie(v) : v;
      }
      for (const k of body.clearParams || []) {
        cfg.globalParams[k] = ''; // 账号登录区「清除」显式清 Cookie
        for (const sk of PARAM_STORAGE_KEYS[k] || []) {
          try { modules[body.id].storage?.remove(sk); } catch { /* 忽略 */ }
        }
      }
      modules[body.id].setGlobalParams(cfg.globalParams);
      cache.clear();
    }
    saveConfig();
    return sendJson(res, 200, { ok: true, title: modules[body.id].metadata.title });
  }
  if (pathname === '/api/panel/ck-login' && req.method === 'POST') {
    const body = await readBody(req);
    const u = String(body.url || '').trim().replace(/\/+$/, '');
    if (u) {
      let parsed = null;
      try { parsed = new URL(u); } catch { /* 下面统一报错 */ }
      if (!parsed || !/^https?:$/.test(parsed.protocol)) return sendJson(res, 200, { ok: false, error: '地址格式不对，填 http:// 开头的 CK 登录服务地址（默认 ' + CK_LOGIN_DEFAULT_URL + '）' });
    }
    config.ckLoginUrl = u || CK_LOGIN_DEFAULT_URL;
    const k = String(body.key || '').trim();
    if (k) config.ckLoginKey = k; // key 留空不改，永不回显
    saveConfig();
    return sendJson(res, 200, { ok: true, ckLoginUrl: config.ckLoginUrl, ckLoginKeySet: !!ckLoginKey() });
  }
  if (pathname === '/api/panel/qr-login/start' && req.method === 'POST') {
    const body = await readBody(req);
    if (!modules[body.id]) return sendJson(res, 404, { error: 'module not found' });
    try { return sendJson(res, 200, { ok: true, ...(await qrLoginStart(body.id, String(body.platform || ''))) }); }
    catch (e) { return sendJson(res, 200, { ok: false, error: String(e.message || e).slice(0, 400) }); }
  }
  if (pathname === '/api/panel/qr-login/status' && req.method === 'POST') {
    const body = await readBody(req);
    try { return sendJson(res, 200, { ok: true, ...(await qrLoginStatus(String(body.session || ''))) }); }
    catch (e) { return sendJson(res, 200, { ok: true, state: 'pending', message: '查询失败，继续等待…（' + String(e.message || e).slice(0, 200) + '）' }); }
  }
  if (pathname === '/api/panel/netease-sms/send' && req.method === 'POST') {
    const body = await readBody(req);
    try { return sendJson(res, 200, { ok: true, ...(await neteaseSmsSend(String(body.phone || '').trim())) }); }
    catch (e) { return sendJson(res, 200, { ok: false, error: String(e.message || e).slice(0, 200) }); }
  }
  if (pathname === '/api/panel/netease-sms/login' && req.method === 'POST') {
    const body = await readBody(req);
    if (!modules[body.id]) return sendJson(res, 404, { error: 'module not found' });
    try { return sendJson(res, 200, { ok: true, ...(await neteaseSmsLogin(body.id, String(body.phone || '').trim(), String(body.code || '').trim())) }); }
    catch (e) { return sendJson(res, 200, { ok: false, error: String(e.message || e).slice(0, 200) }); }
  }
  if (pathname === '/api/panel/module/action' && req.method === 'POST') {
    const body = await readBody(req);
    const mod = modules[body.id];
    if (!mod) return sendJson(res, 404, { error: 'module not found' });
    if (body.id === 'xiaen.music' && (body.actionId === 'logout-bili' || body.actionId === 'logout-sp')) {
      const param = body.actionId === 'logout-sp' ? 'sp_cookie' : 'bl_cookie';
      const label = body.actionId === 'logout-sp' ? 'Spotify' : '哔哩哔哩';
      const cfg = config.modules[body.id] ||= { enabled: true, globalParams: {} };
      const had = !!cfg.globalParams[param];
      cfg.globalParams[param] = '';
      mod.setGlobalParams(cfg.globalParams); saveConfig(); cache.clear();
      return sendJson(res, 200, { ok: true, message: had ? '已退出' + label + '登录' : label + '未登录（无 Cookie）', openUrl: null, note: '' });
    }
    const action = (mod.metadata.globalActions || []).find(a => a.id === body.actionId);
    if (!action) return sendJson(res, 404, { error: 'action not found' });
    try {
      const result = await mod.callAction(action.functionName, {});
      if (LOGOUT_PARAM[body.actionId]) {
        const cfg = config.modules[body.id] ||= { enabled: true, globalParams: {} };
        if (cfg.globalParams[LOGOUT_PARAM[body.actionId]]) {
          cfg.globalParams[LOGOUT_PARAM[body.actionId]] = '';
          mod.setGlobalParams(cfg.globalParams); saveConfig();
        }
      }
      const interactions = mod.lastInteractions || [];
      // action 返回 globalParams（如导出收藏）时写回配置
      if (result && typeof result === 'object' && result.globalParams) {
        const cfg = config.modules[body.id] ||= { enabled: true, globalParams: {} };
        Object.assign(cfg.globalParams, result.globalParams);
        mod.setGlobalParams(cfg.globalParams); saveConfig();
      }
      cache.clear();
      const web = interactions.find(i => i.type === 'openWebView' && i.url);
      let openUrl = null, note = '';
      if (web) {
        const token = crypto.randomBytes(16).toString('hex');
        kvTokens.set(token, { moduleId: body.id, exp: Date.now() + 15 * 60 * 1000 });
        const base = (req.headers['x-forwarded-proto'] || 'http') + '://' + req.headers.host;
        const callback = base + '/api/module-kv?module=' + encodeURIComponent(body.id) + '&token=' + token;
        try {
          const u = new URL(web.url);
          if (!u.searchParams.has('callback')) u.searchParams.set('callback', callback);
          openUrl = u.toString();
        } catch { openUrl = web.url; }
        note = '已打开登录页：这类登录页只认 Rex 的回调，在面板打开可能无法把凭据写回 RexEmby；若没跳回，请在「模块管理」页下方「账号登录」区粘贴 Cookie 登录（网易云/QQ/酷狗/咪咕/哔哩哔哩请用面板扫码，网易云也可短信登录）。';
      }
      const alerts = interactions.filter(i => i.type === 'alert').map(i => i.message || i.title || '').filter(Boolean);
      const message = (result && typeof result === 'object' && result.message) || (typeof result === 'string' ? result : '') || alerts.join('\n') || '已执行';
      return sendJson(res, 200, { ok: true, message, openUrl, title: web?.title || action.title, note });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: String(e.message || e).slice(0, 200) });
    }
  }
  if (pathname === '/api/panel/password' && req.method === 'POST') {
    const body = await readBody(req);
    if (!verifyPanelPassword(body.current)) return sendJson(res, 401, { error: 'current password wrong' });
    if (!body.next || String(body.next).length < 4) return sendJson(res, 400, { error: 'new password too short' });
    panelPasswordHash = hashPassword(String(body.next));
    config.panelPassword = panelPasswordHash;
    try { fs.unlinkSync(path.join(DATA, 'panel-password.txt')); } catch { /* 已改密，初始密码文件作废 */ }
    saveConfig();
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/panel/update-channel' && req.method === 'POST') {
    const body = await readBody(req);
    const channel = body.channel === 'beta' ? 'beta' : (body.channel === 'stable' ? 'stable' : null);
    if (!channel) return sendJson(res, 400, { error: 'channel 只能是 stable 或 beta' });
    config.updateChannel = channel;
    saveConfig();
    // 切通道后旧缓存作废，立即按新通道查一次（查失败不回滚通道选择）
    updateCheckCache = { hasUpdate: false, latestVersion: null, notes: '', url: '', sha256: '', checkedAt: null, channel };
    try {
      const update = await refreshUpdateCheck();
      return sendJson(res, 200, { ok: true, channel, update });
    } catch (e) {
      return sendJson(res, 200, { ok: true, channel, update: null, error: e.message });
    }
  }
  if (pathname === '/api/panel/check-update' && req.method === 'POST') {
    try {
      return sendJson(res, 200, await refreshUpdateCheck());
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
  }
  if (pathname === '/api/panel/update' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      // 目标版本/SHA256 优先用服务端刚查到的清单结果，不信前端传参；清单没有 sha256 时才用 body 的
      const known = updateCheckCache.url === String(body.url || '') ? updateCheckCache : null;
      const { files, sha256 } = await updater.downloadUpdate(String(body.url || ''), known?.sha256 || body.sha256 || '');
      const targetVersion = known?.latestVersion || String(body.version || '').replace(/^v/i, '');
      const { backupDir, updated } = updater.applyUpdate(ROOT, DATA, files, targetVersion);
      console.log('[rexemby] online update applied:', updated.join(', '), 'sha256:', sha256, 'backup:', backupDir);
      sendJson(res, 200, { ok: true, updated, sha256, restarting: true });
      // 退出码 75 告诉 supervisor 这是更新重启（它会轮询 /healthz，失败自动回滚）；
      // 旧部署没有 supervisor 时容器 --restart unless-stopped 同样会拉起
      setTimeout(() => process.exit(75), 600);
      return;
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  if (pathname === '/api/panel/downloads' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.clear) {
      for (const x of Object.values(downloadIndex)) { try { await fs.promises.unlink(path.join(DOWNLOADS_DIR, path.basename(x.file || ''))); } catch { /* ignore */ } }
      downloadIndex = {}; saveDownloadIndex();
    } else {
      if (typeof body.enabled === 'boolean') downloadCfg().enabled = body.enabled;
      if (body.maxMB != null) downloadCfg().maxMB = Math.max(64, Math.min(102400, Number(body.maxMB) || 2048));
      saveConfig(); await pruneDownloadCache();
    }
    return sendJson(res, 200, { ok: true, downloads: downloadInfo() });
  }
  if (pathname === '/api/panel/backup' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      if (body.create) return sendJson(res, 200, { ok: true, file: await createBackup('manual'), backup: { ...backupCfg(), files: await listBackups() } });
      if (body.delete) {
        const name = path.basename(String(body.delete));
        if (!/^rexemby-backup-.*\.json\.gz$/.test(name)) return sendJson(res, 400, { error: '文件名不合法' });
        await fs.promises.unlink(path.join(BACKUPS_DIR, name));
      } else {
        if (typeof body.enabled === 'boolean') backupCfg().enabled = body.enabled;
        if (body.intervalHours != null) backupCfg().intervalHours = Math.max(1, Math.min(720, Number(body.intervalHours) || 24));
        if (body.keep != null) backupCfg().keep = Math.max(1, Math.min(30, Number(body.keep) || 7));
        saveConfig();
      }
      return sendJson(res, 200, { ok: true, backup: { ...backupCfg(), files: await listBackups() } });
    } catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/panel/backup/download' && req.method === 'POST') {
    const body = await readBody(req);
    const name = path.basename(String(body.name || ''));
    if (!/^rexemby-backup-.*\.json\.gz$/.test(name)) return sendJson(res, 400, { error: '文件名不合法' });
    try {
      const buf = await fs.promises.readFile(path.join(BACKUPS_DIR, name));
      res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': buf.length, 'content-disposition': 'attachment; filename="' + name + '"' });
      return res.end(buf);
    } catch { return sendJson(res, 404, { error: '备份不存在' }); }
  }
  if (pathname === '/api/panel/backup/restore' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      let payload;
      if (body.name) {
        const name = path.basename(String(body.name));
        if (!/^rexemby-backup-.*\.json\.gz$/.test(name)) return sendJson(res, 400, { error: '文件名不合法' });
        payload = JSON.parse(zlib.gunzipSync(await fs.promises.readFile(path.join(BACKUPS_DIR, name))).toString('utf8'));
      } else if (body.dataBase64) {
        const buf = Buffer.from(String(body.dataBase64), 'base64');
        if (buf.length > 100 * 1024 * 1024) return sendJson(res, 400, { error: '备份文件过大' });
        payload = JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
      } else return sendJson(res, 400, { error: '没有备份文件' });
      await restoreBackup(payload);
      sendJson(res, 200, { ok: true, restarting: !!body.restart });
      if (body.restart) setTimeout(() => process.exit(0), 600);
      return;
    } catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/panel/playlists/export' && req.method === 'POST') {
    const body = await readBody(req);
    const format = body.format === 'm3u' ? 'm3u' : 'json';
    const text = format === 'm3u' ? playlistExportM3u() : JSON.stringify(playlistExportData(), null, 2);
    res.writeHead(200, { 'content-type': format === 'm3u' ? 'audio/x-mpegurl; charset=utf-8' : 'application/json; charset=utf-8',
      'content-disposition': 'attachment; filename="rexemby-playlists.' + format + '"' });
    return res.end(text);
  }
  if (pathname === '/api/panel/playlists/import' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const data = parsePlaylistImport(String(body.text || ''), clean(body.name || ''));
      const owner = config.users[0]?.name || 'admin';
      return sendJson(res, 200, { ok: true, ...importPlaylistsData(data, owner, clean(body.name || '')) });
    } catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/panel/combo' && req.method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    const entries = (Array.isArray(body.entries) ? body.entries : [])
      .filter(e => e && modules[e.moduleId] && (modules[e.moduleId].metadata.modules || []).some(x => x.id === e.entryId))
      .map(e => ({ moduleId: e.moduleId, entryId: e.entryId }));
    if (!name) return sendJson(res, 400, { error: '库名不能为空' });
    if (!entries.length) return sendJson(res, 400, { error: '至少选一个入口' });
    config.comboLibraries ||= [];
    const combo = { id: 'lib-combo-' + sha(name + Date.now()).slice(0, 10), name, entries };
    config.comboLibraries.push(combo);
    saveConfig();
    return sendJson(res, 200, { ok: true, combo });
  }
  if (pathname === '/api/panel/combo/delete' && req.method === 'POST') {
    const body = await readBody(req);
    config.comboLibraries = (config.comboLibraries || []).filter(c => c.id !== body.id);
    saveConfig();
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/panel/cache/clear' && req.method === 'POST') {
    cache.clear();
    (async () => { try { for (const f of await fs.promises.readdir(COVERS_DIR)) await fs.promises.unlink(path.join(COVERS_DIR, f)).catch(() => {}); coverDiskStats = { count: 0, bytes: 0 }; coverStatsAt = Date.now(); } catch { /* ignore */ } })();
    return sendJson(res, 200, { ok: true, cache: cacheInfo() });
  }
  if (pathname === '/api/panel/cache/refresh' && req.method === 'POST') {
    for (const k of [...cache.keys()]) if (!k.startsWith('res:')) cache.delete(k);
    prewarmEntryCovers(true);
    // 后台预热各库前几个入口列表
    (async () => {
      for (const lib of allLibraries().slice(0, 8)) {
        for (const entry of libraryRootItems(lib, '').slice(0, 3)) {
          try { await entryItems(registry[entry.Id], '', '', ''); } catch { /* ignore */ }
        }
      }
    })();
    return sendJson(res, 200, { ok: true, cache: cacheInfo() });
  }
  if (pathname === '/api/panel/preload' && req.method === 'POST') {
    const body = await readBody(req);
    config.preloadNext = body.enabled !== false;
    saveConfig();
    return sendJson(res, 200, { ok: true, enabled: config.preloadNext });
  }
  if (pathname === '/api/panel/modules/check-update' && req.method === 'POST') {
    const results = [];
    for (const [id, hubId] of Object.entries(HUB_MODULES)) {
      const cur = modules[id]?.metadata?.version || '';
      const file = MODULE_FILES[id] || config.customModules?.[id];
      try {
        const resp = await fetch('https://rex.527278.xyz/api/modules/' + hubId + '/raw', { redirect: 'follow', signal: AbortSignal.timeout(30000) });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const text = await resp.text();
        if (!text.includes('WidgetMetadata')) throw new Error('不是明文模块（可能已加密），保留旧版');
        const vm2 = text.match(/version\s*:\s*["']([^"']+)["']/);
        const latest = vm2 ? vm2[1] : '';
        if (!latest) throw new Error('解析不到版本号');
        if (updater.cmpVersion(latest, cur) <= 0) { results.push({ id, current: cur, latest, status: '已是最新' }); continue; }
        new vm.Script(text, { filename: file }); // 语法校验，坏包不落地
        const bakDir = path.join(DATA, 'backups', 'modules');
        fs.mkdirSync(bakDir, { recursive: true });
        fs.copyFileSync(path.join(ROOT, 'modules', file), path.join(bakDir, file + '.' + cur + '.bak'));
        fs.writeFileSync(path.join(ROOT, 'modules', file) + '.tmp', text);
        fs.renameSync(path.join(ROOT, 'modules', file) + '.tmp', path.join(ROOT, 'modules', file));
        try { loadModule(id, file); }
        catch (e) { // 重载失败回滚
          fs.copyFileSync(path.join(bakDir, file + '.' + cur + '.bak'), path.join(ROOT, 'modules', file));
          loadModule(id, file);
          throw new Error('新版加载失败已回滚: ' + e.message);
        }
        results.push({ id, current: cur, latest, status: '已更新' });
      } catch (e) { results.push({ id, current: cur, latest: '', status: '失败保留旧版: ' + e.message }); }
    }
    cache.clear();
    config.moduleUpdate = { lastCheck: Date.now(), results };
    saveConfig();
    return sendJson(res, 200, { ok: true, moduleUpdate: config.moduleUpdate });
  }
  if (pathname === '/api/panel/bundle' && req.method === 'POST') {
    const body = await readBody(req);
    const b = bundleCfg();
    const defaults = bundleDefaults();
    for (const k of ['md5Url', 'encUrl', 'decryptUrl']) {
      if (body[k] !== undefined) {
        const v = String(body[k] || '').trim();
        if (v && !/^https?:\/\//.test(v)) return sendJson(res, 400, { error: k + ' 填 http(s):// 开头的地址' });
        b[k] = (v === defaults[k] || v === bundleDisplayUrl(defaults[k])) ? '' : v; // 与默认相同/留空 = 用环境变量/默认文件
      }
    }
    if (body.clearToken) b.token = '';
    else if (body.token !== undefined && String(body.token).trim()) {
      const t = String(body.token).trim();
      b.token = t === defaults.token ? '' : t; // 与默认相同 = 用默认；留空 = 不改已保存的授权码
    }
    saveConfig();
    const r = body.check ? await checkBundleUpdate() : { saved: true };
    return sendJson(res, 200, { ok: !r.error, ...r, bundle: bundleStatus() });
  }
  if (pathname === '/api/panel/py-toggle' && req.method === 'POST') {
    const body = await readBody(req);
    config.pySourcesEnabled = body.enabled !== false;
    saveConfig(); cache.clear();
    return sendJson(res, 200, { ok: true, pySourcesEnabled: config.pySourcesEnabled });
  }
  if (pathname === '/api/panel/module/health' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.all) { await checkAllPyHealth(); return sendJson(res, 200, { ok: true, pyHealth: config.pyHealth }); }
    if (!modules[body.id]?.isPy) return sendJson(res, 400, { error: '只有 py 源能做失效检测' });
    const health = await checkPyHealth(body.id);
    return sendJson(res, 200, { ok: true, health });
  }
  if (pathname === '/api/panel/module/import' && req.method === 'POST') {
    const body = await readBody(req);
    const source = String(body.source || '');
    if (/^\s*(?:\/\/\s*)?REXENC\b/i.test(source)) return sendJson(res, 400, { error: '这是 REXENC 加密模块，只能在 Rex 内使用；RexEmby 不解密，请用作者授权的解密服务包（媒体库页「加密包」）或明文版' });
    if (source.length > 5 * 1024 * 1024) return sendJson(res, 400, { error: '模块过大（>5MB）' });
    // TVBox Python 爬虫源：文件名 .py 或源码里有 Spider 类 + homeContent
    const rawName = String(body.filename || '').trim();
    const isPy = /\.py$/i.test(rawName) || (/class\s+Spider\b/.test(source) && /def\s+homeContent\b/.test(source) && !source.includes('WidgetMetadata'));
    if (isPy) {
      if (config.pySourcesEnabled === false) return sendJson(res, 400, { error: 'py 源总开关已关闭，先在模块管理页打开再导入' });
      if (!/class\s+Spider\b/.test(source)) return sendJson(res, 400, { error: 'py 源里没有 Spider 类，不是 TVBox 爬虫源' });
      const stem = (rawName.replace(/\.py$/i, '') || 'py-source').replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, '-');
      const filename = stem + '.py';
      const dest = path.join(ROOT, 'modules', filename);
      fs.mkdirSync(path.join(ROOT, 'modules'), { recursive: true });
      fs.writeFileSync(dest + '.tmp', source); fs.renameSync(dest + '.tmp', dest);
      const probe = new PyModule(dest, { dataDir: DATA, globalParams: {}, title: stem });
      const id = probe.id;
      config.customModules ||= {}; config.customModules[id] = filename;
      config.pyTitles ||= {}; config.pyTitles[id] = stem;
      config.modules[id] ||= { enabled: true, globalParams: {} };
      const mod = loadModule(id, filename);
      saveConfig(); cache.clear();
      // 导入即做失效检测，导入完就知道能不能用（最长约 3 分钟，面板请求已放宽超时）
      let health = null;
      try { health = await checkPyHealth(id); } catch (e) { health = { status: 'dead', summary: '检测失败：' + e.message, checkedAt: Date.now(), steps: [] }; config.pyHealth[id] = health; saveConfig(); }
      return sendJson(res, 200, { ok: true, id, title: mod.metadata.title, version: mod.metadata.version, py: true, health });
    }
    if (!source.includes('WidgetMetadata')) return sendJson(res, 400, { error: '源码里没有 WidgetMetadata，不是 Rex 模块；py 源请把文件名填成 xxx.py' });
    try { new vm.Script(source); } catch (e) { return sendJson(res, 400, { error: '语法错误: ' + e.message }); }
    let filename = String(body.filename || '').trim().replace(/[^A-Za-z0-9._-]/g, '');
    if (!filename.endsWith('.js')) filename = (filename || 'custom-module') + '.js';
    const dest = path.join(ROOT, 'modules', filename);
    fs.writeFileSync(dest + '.tmp', source);
    fs.renameSync(dest + '.tmp', dest);
    let mod;
    try {
      // 先用临时 id 加载拿到真实 metadata.id
      const probe = new RexModule(dest, { dataDir: DATA, globalParams: {} });
      const id = probe.metadata.id;
      if (MODULE_FILES[id]) { fs.unlinkSync(dest); return sendJson(res, 400, { error: '模块 id 与内置模块冲突: ' + id }); }
      config.customModules ||= {};
      config.customModules[id] = filename;
      config.modules[id] ||= { enabled: true, globalParams: {} };
      mod = loadModule(id, filename);
      saveConfig();
      cache.clear();
      return sendJson(res, 200, { ok: true, id, title: mod.metadata.title, version: mod.metadata.version });
    } catch (e) {
      try { fs.unlinkSync(dest); } catch { /* ignore */ }
      return sendJson(res, 400, { error: '模块加载失败: ' + e.message });
    }
  }
  if (pathname === '/api/panel/module/delete' && req.method === 'POST') {
    const body = await readBody(req);
    const file = config.customModules?.[body.id];
    if (!file) return sendJson(res, 400, { error: bundleModuleIds.has(body.id) ? '加密包模块由包更新管理，清空加密包配置后重启即移除' : '只能删除导入的模块' });
    delete config.customModules[body.id];
    if (config.pyHealth) delete config.pyHealth[body.id];
    if (config.pyTitles) delete config.pyTitles[body.id];
    if (config.moduleTitles) delete config.moduleTitles[body.id];
    delete modules[body.id];
    delete config.modules[body.id];
    try { fs.unlinkSync(path.join(ROOT, 'modules', file)); } catch { /* ignore */ }
    saveConfig();
    cache.clear();
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/panel/user/delete' && req.method === 'POST') {
    const body = await readBody(req);
    if (config.users.length <= 1) return sendJson(res, 400, { error: '不能删除最后一个账号' });
    const before = config.users.length;
    config.users = config.users.filter(u => u.id !== body.id && u.name !== body.name);
    if (config.users.length === before) return sendJson(res, 404, { error: '账号不存在' });
    saveConfig();
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/panel/user' && req.method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (!name) return sendJson(res, 400, { error: '用户名不能为空' });
    if (name.length > 64) return sendJson(res, 400, { error: '用户名太长' });
    const hasScopes = body.scopes && typeof body.scopes === 'object';
    // 带 id = 改已有账号（可改名，密码留空不改）；不带 id = 新建（同名则改其密码，兼容旧面板）
    if (body.id) {
      const target = config.users.find(u => u.id === body.id);
      if (!target) return sendJson(res, 404, { error: '账号不存在，刷新面板再试' });
      if (config.users.some(u => u.id !== target.id && u.name === name)) return sendJson(res, 400, { error: '这个名字已被其他账号占用' });
      ensureUserDefaults(target);
      const nextScopes = hasScopes ? normalizeScopes(body.scopes, target.scopes) : target.scopes;
      if (!scopesValid(nextScopes)) return sendJson(res, 400, { error: '至少保留一个内容分类' });
      if (Object.prototype.hasOwnProperty.call(body, 'note')) target.note = normalizeNote(body.note);
      target.scopes = nextScopes;
      const renamed = target.name !== name;
      target.name = name;
      if (body.password) setUserPassword(target, body.password);
      saveConfig();
      return sendJson(res, 200, { ok: true, renamed, id: target.id, name: target.name, note: target.note, scopes: target.scopes });
    }
    const scopes = hasScopes ? normalizeScopes(body.scopes, SCOPE_DEFAULT) : { ...SCOPE_DEFAULT };
    if (!scopesValid(scopes)) return sendJson(res, 400, { error: '至少保留一个内容分类' });
    const note = normalizeNote(body.note);
    if (!body.password) return sendJson(res, 400, { error: '新建账号要填密码（改已有账号请先点选账号行）' });
    const exist = config.users.find(u => u.name === name);
    if (exist) {
      setUserPassword(exist, body.password);
      if (hasScopes) exist.scopes = scopes;
      if (Object.prototype.hasOwnProperty.call(body, 'note')) exist.note = note;
      ensureUserDefaults(exist);
      saveConfig();
      return sendJson(res, 200, { ok: true, id: exist.id, name, note: exist.note, scopes: exist.scopes });
    }
    const id = 'user-' + sha(name + ':' + Date.now()).slice(0, 8);
    const newUser = { id, name, note, scopes }; setUserPassword(newUser, body.password);
    config.users.push(newUser);
    saveConfig();
    return sendJson(res, 200, { ok: true, created: true, id, name, note, scopes });
  }
  if (pathname === '/api/panel/catpaw/add' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const source = await catpaw.addSource({ url: body.url, source: body.source });
      return sendJson(res, 200, { ok: true, source });
    } catch (e) { return sendJson(res, 200, { ok: false, error: String(e.message || e).slice(0, 300) }); }
  }
  if (pathname === '/api/panel/catpaw/delete' && req.method === 'POST') {
    const body = await readBody(req);
    try { await catpaw.removeSource(String(body.key || '')); return sendJson(res, 200, { ok: true }); }
    catch (e) { return sendJson(res, 200, { ok: false, error: String(e.message || e).slice(0, 300) }); }
  }
  if (pathname === '/api/panel/catpaw/toggle' && req.method === 'POST') {
    const body = await readBody(req);
    try { const source = await catpaw.setEnabled(String(body.key || ''), body.enabled !== false); return sendJson(res, 200, { ok: true, source }); }
    catch (e) { return sendJson(res, 200, { ok: false, error: String(e.message || e).slice(0, 300) }); }
  }
  if (pathname === '/api/panel/catpaw/reload' && req.method === 'POST') {
    const body = await readBody(req);
    try { const source = await catpaw.reloadSource(String(body.key || ''), { refetch: !!body.refetch }); return sendJson(res, 200, { ok: true, source }); }
    catch (e) { return sendJson(res, 200, { ok: false, error: String(e.message || e).slice(0, 300) }); }
  }
  if (pathname === '/api/panel/catpaw-bundle/status' && req.method === 'GET') {
    // 轻量进度轮询：只返回整包状态（不序列化媒体库 / 资源），面板 1.5s 轮询用
    return sendJson(res, 200, { ok: true, bundle: catpawBundle.panelState() });
  }
  if (pathname === '/api/panel/catpaw-bundle/subscribe' && req.method === 'POST') {
    const body = await readBody(req);
    const url = String(body.url || '');
    // 默认异步：立即返回 started，后台下载/校验/启动；进度看 /status。传 { async: false } 时保持旧的阻塞式响应。
    if (body.async !== false) {
      try {
        const result = catpawBundle.startSubscribe(url);
        return sendJson(res, 200, { ok: true, started: result.started !== false, alreadyRunning: !!result.alreadyRunning, bundle: result.bundle || catpawBundle.panelState() });
      } catch (e) {
        const code = e && e.code === 'bad_request' ? 400 : e && e.code === 'stopping' ? 503 : 400;
        return sendJson(res, code, { ok: false, started: false, error: String((e && e.message) || e).slice(0, 400), bundle: catpawBundle.panelState() });
      }
    }
    try {
      await catpawBundle.subscribe(url);
      catpaw.clearBundleCaches();
      return sendJson(res, 200, { ok: true, bundle: catpawBundle.panelState() });
    } catch (e) {
      catpaw.clearBundleCaches();
      return sendJson(res, 200, { ok: false, error: String((e && e.message) || e).slice(0, 400), bundle: catpawBundle.panelState() });
    }
  }
  if ((pathname === '/api/panel/catpaw-bundle/check' || pathname === '/api/panel/catpaw-bundle/check-update') && req.method === 'POST') {
    const body = await readBody(req);
    if (body.async === true) {
      try {
        const result = catpawBundle.startCheckUpdate();
        return sendJson(res, 200, { ...result, ok: result.ok !== false, bundle: result.bundle || catpawBundle.panelState() });
      } catch (e) {
        return sendJson(res, 200, { ok: false, started: false, error: String((e && e.message) || e).slice(0, 400), bundle: catpawBundle.panelState() });
      }
    }
    try {
      const result = await catpawBundle.checkUpdate();
      catpaw.clearBundleCaches();
      return sendJson(res, 200, { ...result, ok: result.ok !== false, bundle: catpawBundle.panelState() });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: String((e && e.message) || e).slice(0, 400), bundle: catpawBundle.panelState() });
    }
  }
  if (pathname === '/api/panel/catpaw-bundle/toggle' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      await catpawBundle.setEnabled(body.enabled !== false);
      catpaw.clearBundleCaches();
      return sendJson(res, 200, { ok: true, bundle: catpawBundle.panelState() });
    } catch (e) {
      catpaw.clearBundleCaches();
      return sendJson(res, 200, { ok: false, error: String((e && e.message) || e).slice(0, 400), bundle: catpawBundle.panelState() });
    }
  }
  if (pathname === '/api/panel/catpaw-bundle/restart' && req.method === 'POST') {
    try {
      await catpawBundle.restart();
      catpaw.clearBundleCaches();
      return sendJson(res, 200, { ok: true, bundle: catpawBundle.panelState() });
    } catch (e) {
      catpaw.clearBundleCaches();
      return sendJson(res, 200, { ok: false, error: String((e && e.message) || e).slice(0, 400), bundle: catpawBundle.panelState() });
    }
  }
  if (pathname === '/api/panel/catpaw-bundle/remove' && req.method === 'POST') {
    try {
      await catpawBundle.remove();
      catpaw.clearBundleCaches();
      return sendJson(res, 200, { ok: true, bundle: catpawBundle.panelState() });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: String((e && e.message) || e).slice(0, 400), bundle: catpawBundle.panelState() });
    }
  }
  if (pathname === '/api/panel/catpaw-bundle/site' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      await catpawBundle.setSiteEnabled(String(body.key || ''), body.enabled !== false);
      catpaw.clearBundleCaches();
      return sendJson(res, 200, { ok: true, bundle: catpawBundle.panelState() });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: String((e && e.message) || e).slice(0, 400), bundle: catpawBundle.panelState() });
    }
  }
  return sendJson(res, 404, { error: 'not found' });
}
server.listen(PORT, HOST, () => { console.log(`[rexemby] listening http://${HOST}:${PORT} panel at /panel`); setTimeout(() => { const p = updater.readPending(DATA); if (p && (!p.targetVersion || p.targetVersion === APP_VERSION)) updater.clearPending(DATA); }, 15000).unref?.(); refreshCoverDiskStats(); setTimeout(() => prewarmEntryCovers(), 60000).unref?.();
  // 猫源：启动后加载启用的猫源（导入源码并跑 /init）；猫源本身出错不能带崩主服务
  setTimeout(() => { catpaw.loadAll().catch(() => {}); }, 800).unref?.();
  // 猫源整包订阅：已配置且启用时才从本地文件拉起子进程（不联网），未订阅时零开销；
  // 启动 60 秒后与每 6 小时后台比对 MD5 / 源仓清单，有变化自动更新（失败回滚旧版）
  setTimeout(() => { catpawBundle.init().then(() => catpaw.clearBundleCaches()).catch(e => console.error('[catpaw-bundle] init 失败', e && e.message)); }, 600).unref?.();
  setTimeout(() => { catpawBundle.autoCheckUpdate().then(r => { if (r && r.updated) catpaw.clearBundleCaches(); }).catch(() => {}); }, 60 * 1000).unref?.();
  setInterval(() => { catpawBundle.autoCheckUpdate().then(r => { if (r && r.updated) catpaw.clearBundleCaches(); }).catch(() => {}); }, 6 * 3600 * 1000).unref?.();
  // ABS 书单后台预热：冷启动首进 personalized 不等各平台入口现拉（超时整排报错）
  // 授权加密包：启动先拉（xiaen 模块靠它加载），拉完再预热 ABS 书单；每 6 小时检查
  setTimeout(async () => { await ensureHubModules().catch(() => {}); await checkBundleUpdate().catch(() => {});
    for (const l of absLibs()) { try { await absCollect(l); } catch { /* ignore */ } } }, 1000).unref?.();
  setInterval(() => { ensureHubModules(true).catch(() => {}); checkBundleUpdate().catch(() => {}); }, 6 * 3600 * 1000).unref?.();
  setTimeout(() => refreshUpdateCheck().catch(() => {}), 3000).unref?.();
  setInterval(() => refreshUpdateCheck().catch(() => {}), 3600 * 1000).unref?.();
  setTimeout(() => pruneRegistry(), 30000).unref?.();
  setInterval(() => { pruneCache(); pruneRegistry(); }, 3600 * 1000).unref?.();
  setTimeout(() => maybeScheduledBackup().catch(() => {}), 30000).unref?.();
  setInterval(() => maybeScheduledBackup().catch(() => {}), 3600 * 1000).unref?.();
  // py 源失效检测：启动 20 秒后测一遍，之后每天复测（结果看面板模块卡）
  setTimeout(() => checkAllPyHealth().catch(() => {}), 20000).unref?.();
  setInterval(() => checkAllPyHealth().catch(() => {}), 24 * 3600 * 1000).unref?.();
});
let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[rexemby] ' + sig + ', shutting down');
  catpaw.flush().catch(() => {});
  try { server.close(); } catch { /* ignore */ }
  // 先停整包子进程（正常 stop()，超时 SIGKILL），确保不留在后台占端口/内存，再退出
  await Promise.race([catpawBundle.stop().catch(() => {}), new Promise(r => setTimeout(r, 5000))]);
  process.exit(0);
});
// 主进程退出兜底：同步杀掉整包子进程，确保不留孤儿（子进程也监听 IPC disconnect 会自行退出）
process.on('exit', () => { try { catpawBundle.killSync(); } catch { /* ignore */ } });
// 猫源等第三方源码里散落的 Promise 拒绝不能把主进程带崩（只记日志）
process.on('unhandledRejection', (e) => { console.error('[unhandledRejection]', (e && e.stack) || e); });
