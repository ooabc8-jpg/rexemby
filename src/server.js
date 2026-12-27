'use strict';
// RexEmby 音乐版原型：Rex 模块（沙箱运行） -> Emby 音乐/有声书/播客库
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const vm = require('node:vm');
const APP_VERSION = '0.3.0';
// 更新源（manifest）默认地址：也可在面板里改
const DEFAULT_UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/shanelIlIlI/rexemby/main/update.json';
const { RexModule } = require('./runtime');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const PORT = Number(process.env.PORT || 8097);
const HOST = process.env.HOST || '0.0.0.0';
const SERVER_ID = 'rexemby-' + crypto.createHash('sha1').update(ROOT).digest('hex').slice(0, 16);
fs.mkdirSync(DATA, { recursive: true });

// ---------- 配置 ----------
const CONFIG_FILE = path.join(DATA, 'config.json');
let config = { users: [{ id: 'user-admin', name: 'admin', password: 'admin' }], modules: {} };
try { config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; } catch { /* first run */ }
function saveConfig() { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 }); }
let panelPassword = process.env.PANEL_PASSWORD || config.panelPassword;
if (!panelPassword) {
  panelPassword = crypto.randomBytes(9).toString('base64url');
  config.panelPassword = panelPassword;
  fs.writeFileSync(path.join(DATA, 'panel-password.txt'), panelPassword + '\n', { mode: 0o600 });
  console.log('[rexemby] panel password generated, saved to data/panel-password.txt');
}
saveConfig();
const TOKEN_SECRET = config.tokenSecret || (config.tokenSecret = crypto.randomBytes(32).toString('hex'), saveConfig(), config.tokenSecret);

// ---------- 模块 ----------
const MODULE_FILES = {
  'xiaen.music': 'xiaen.music.js',
  'xiaen.fanqiechangting': 'xiaen.fanqiechangting.js',
  'xiaen.ximalaya': 'xiaen.ximalaya.js',
  'xiaen.podcast': 'xiaen.podcast.js',
  'com.rex.tingyoufm': 'com.rex.tingyoufm.js',
  'forward.yuetingba': 'forward.yuetingba.js',
  'forward.missevan.audio': 'forward.missevan.audio.js',
  'com.rex.i275': 'com.rex.i275.js',
};
const modules = {};
for (const [id, file] of Object.entries(MODULE_FILES)) {
  config.modules[id] ||= { enabled: true, globalParams: {} };
  try {
    modules[id] = new RexModule(path.join(ROOT, 'modules', file), { dataDir: DATA, globalParams: config.modules[id].globalParams });
    console.log('[rexemby] module loaded', id, modules[id].metadata.version);
  } catch (e) { console.error('[rexemby] module load failed', id, e.message); }
}
saveConfig();

function moduleIcon(id) { const m = modules[id]?.metadata || {}; return m.icon || m.iconurl || ''; }
function musicEntries() {
  const mod = modules['xiaen.music'];
  return (mod?.metadata.modules || []).filter(e => e.type !== 'stream' && e.type !== 'subtitle' && !/login|logout/i.test(e.id));
}
const LIBRARIES = [
  { id: 'lib-music', name: '音乐', collectionType: 'music', moduleIds: ['xiaen.music'] },
  // 每个音乐分区独立成库，客户端首页一排一个分区
  ...musicEntries().map(e => ({ id: 'lib-entry-' + e.id, name: e.title, collectionType: 'music', moduleIds: ['xiaen.music'], entryId: e.id })),
  { id: 'lib-audiobook', name: '有声书', collectionType: 'audiobooks', moduleIds: ['xiaen.fanqiechangting', 'xiaen.ximalaya', 'com.rex.tingyoufm', 'forward.yuetingba', 'com.rex.i275', 'forward.missevan.audio'] },
  { id: 'lib-podcast', name: '播客', collectionType: 'music', moduleIds: ['xiaen.podcast'] },
];

// ---------- 条目注册表（ID 稳定，落盘） ----------
const ITEMS_FILE = path.join(DATA, 'items.json');
let registry = {};
try { registry = JSON.parse(fs.readFileSync(ITEMS_FILE, 'utf8')); } catch { registry = {}; }
let regTimer = null;
function saveRegistry() {
  clearTimeout(regTimer);
  regTimer = setTimeout(() => { try { fs.writeFileSync(ITEMS_FILE, JSON.stringify(registry)); } catch { /* ignore */ } }, 300);
}
const sha = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 24);
function registerItem(moduleId, libraryId, raw, parentId) {
  const link = String(raw.link || raw.id || '');
  const id = 'rx-' + sha(moduleId + '|' + link);
  registry[id] = { id, moduleId, libraryId, link, parentId: parentId || libraryId, raw, at: Date.now() };
  saveRegistry();
  return id;
}

// ---------- 用户数据（收藏/播放） ----------
const USERDATA_FILE = path.join(DATA, 'userdata.json');
let userData = {};
try { userData = JSON.parse(fs.readFileSync(USERDATA_FILE, 'utf8')); } catch { userData = {}; }
function saveUserData() { fs.writeFileSync(USERDATA_FILE, JSON.stringify(userData)); }
const ud = (userId, itemId) => (userData[userId] ||= {}, userData[userId][itemId] ||= {});

// ---------- 映射 ----------
const TICKS = 10000000;
const clean = v => String(v ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
function posterOf(raw) {
  const u = raw.coverUrl || raw.posterPath || raw.detailPoster || raw.backdropPath || raw.image || raw.avatar || '';
  const s = String(u || '');
  return s.startsWith('//') ? 'https:' + s : s;
}
function durationTicks(raw) {
  const d = Number(raw.duration || raw.durationSeconds || 0);
  return d > 0 ? Math.round(d * TICKS) : undefined;
}
function isSong(raw) { return raw.mediaType === 'song' || raw.mediaType === 'track'; }
function isArtist(raw) { return raw.type === 'person' || raw.mediaType === 'person' || raw.mediaType === 'artist'; }

function toEmbyItem(rec, userId, serverUrl, token) {
  const raw = rec.raw || {};
  const lib = LIBRARIES.find(l => l.id === rec.libraryId);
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
    CanDelete: false, CanDownload: false,
    UserData: {
      PlaybackPositionTicks: Number(d.position || 0),
      PlayCount: Number(d.playCount || 0),
      IsFavorite: !!d.favorite,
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
const cache = new Map();
const inflight = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  // 并发同 key 只跑一次：客户端多次 Range 探针不再重复触发慢取址
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const value = await fn();
    cache.set(key, { at: Date.now(), value });
    return value;
  })();
  inflight.set(key, p);
  try { return await p; } finally { inflight.delete(key); }
}
const withTimeout = (p, ms, label) => Promise.race([
  p, new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' timeout ' + ms + 'ms')), ms)),
]);
function enabledModule(id) {
  return config.modules[id]?.enabled !== false ? modules[id] : null;
}
// 音乐分区分组（Emby 多库 / Subsonic musicFolder 共用）
function entryGroup(entryId) {
  if (classifyEntry(entryId) === 'playlist') return 'playlist';
  if (/chart|rank|hotsongs|txrow|kwrow|kgrow|mgrow|qsrow|adrow|ytrow|recrow/i.test(entryId)) return 'charts';
  if (/album|ampick|blrow|blhot|blcomp|blnew|blorig|blcover|blperf|blvocal|bllive|blmv|blcomm/i.test(entryId)) return 'platform';
  return 'genre';
}
const MUSIC_FOLDERS = [
  { id: 1, name: '全部音乐', group: null },
  ...musicEntries().map((e, i) => ({ id: i + 2, name: e.title, entryId: e.id })),
];
// 库根目录：每个模块入口做成一个文件夹条目
function libraryRootItems(lib, userId) {
  const items = [];
  for (const moduleId of lib.moduleIds) {
    const mod = enabledModule(moduleId);
    if (!mod) continue;
    for (const entry of mod.metadata.modules || []) {
      if (entry.type === 'stream' || entry.type === 'subtitle' || /login|logout/i.test(entry.id)) continue;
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
async function entryItems(rec, userId, serverUrl, token, page = 1) {
  const mod = enabledModule(rec.moduleId);
  if (!mod) return [];
  const list = await cached(`entry:${rec.moduleId}:${rec.entryId}:${page}`, 5 * 60 * 1000,
    () => mod.callEntry(rec.entryId, { page }));
  if (!Array.isArray(list)) return [];
  rec.childCount = list.length; saveRegistry();
  return list.filter(x => x && (x.link || x.id)).map(raw => {
    const id = registerItem(rec.moduleId, rec.libraryId, raw, rec.id);
    return toEmbyItem(registry[id], userId, serverUrl, token);
  });
}
async function detailItems(rec, userId, serverUrl, token) {
  const mod = enabledModule(rec.moduleId);
  if (!mod) return [];
  const detail = await cached(`detail:${rec.moduleId}:${rec.link}`, 10 * 60 * 1000, () => mod.loadDetail(rec.link));
  if (!detail || typeof detail !== 'object') return [];
  const children = detail.tracks || detail.episodeItems || detail.childItems || [];
  rec.childCount = children.length; saveRegistry();
  return children.filter(x => x && (x.link || x.id)).map((raw, i) => {
    const merged = { ...raw, episode: raw.episode || raw.episodeNumber || i + 1, coverUrl: raw.coverUrl || raw.posterPath || detail.coverUrl || detail.posterPath || '' };
    const id = registerItem(rec.moduleId, rec.libraryId, merged, rec.id);
    if (detail.tracks || detail.episodeItems) registry[id].kind = 'track';
    registry[id].parentTitle = detail.title || rec.raw?.title || '';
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
      }), 15000, 'loadResource');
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
const MIME = { flac: 'audio/flac', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/opus', wav: 'audio/wav', ape: 'audio/ape', mgg: 'audio/ogg', mp4: 'audio/mp4' };
// 统一流代理：上游响应头一到就转发，Range 透传，content-type 按实际容器修正，客户端断开即停上游
async function streamResource(req, res, rec) {
  const t0 = Date.now();
  let resolved;
  try { resolved = await resolveResource(rec); }
  catch (e) { return sendJson(res, 502, { error: 'resolve failed: ' + e.message }); }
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
    upstream = await withTimeout(fetch(playUrl, { headers, redirect: 'follow', signal: ac.signal }), 10000, 'upstream headers');
  } catch (e) {
    console.error('[stream] upstream failed', rec.id, e.message, (Date.now() - t0) + 'ms');
    if (!res.headersSent && !res.destroyed) return sendJson(res, 502, { error: 'upstream fetch failed' });
    return res.end();
  }
  const container = containerOf(playUrl);
  const out = {};
  for (const k of ['content-length', 'content-range', 'accept-ranges']) { const v = upstream.headers.get(k); if (v) out[k] = v; }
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
        if (!res.write(Buffer.from(value))) await new Promise(r => res.once('drain', r));
      }
    } catch { /* client gone */ }
  }
  return res.end();
}

function resumeItems(userId, serverUrl, token, parentId) {
  const out = [];
  for (const [itemId, d] of Object.entries(userData[userId] || {})) {
    const rec = registry[itemId];
    if (!rec || rec.entryId) continue;
    if (parentId && rec.libraryId !== parentId) continue;
    if (Number(d.position || 0) > 0) out.push({ rec, at: d.lastPlayed || 0 });
  }
  return out.sort((a, b) => b.at - a.at).map(x => toEmbyItem(x.rec, userId, serverUrl, token));
}
function latestItems(userId, serverUrl, token, parentId, limit) {
  const libs = parentId ? LIBRARIES.filter(l => l.id === parentId) : LIBRARIES;
  const recent = Object.values(registry)
    .filter(r => r.at && !r.entryId && libs.some(l => l.id === r.libraryId))
    .sort((a, b) => b.at - a.at).slice(0, limit)
    .map(r => toEmbyItem(r, userId, serverUrl, token));
  if (recent.length) return recent;
  // 无历史时用各库入口（Playlist）填充，避免返回库本身
  return libs.flatMap(l => libraryRootItems(l, userId)).slice(0, limit);
}
const placeholderSvg = name => `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#2a2a35"/><text x="300" y="320" font-size="42" fill="#ccc" text-anchor="middle" font-family="sans-serif">${String(name || 'RexEmby').replace(/[<>&"]/g, '')}</text></svg>`;

// ---------- HTTP ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try { resolve(JSON.parse(text)); } catch { resolve(Object.fromEntries(new URLSearchParams(text))); }
    });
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
  if (sign(userId) !== token) return null;
  return config.users.find(u => u.id === userId) || null;
}
function publicUser(u) {
  return { Id: u.id, Name: u.name, ServerId: SERVER_ID, HasPassword: true, Policy: { IsAdministrator: u.name === 'admin', EnableMediaPlayback: true } };
}

const startedAt = Date.now();
const reqLog = []; const resolveLog = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const t0 = Date.now();
  res.on('finish', () => {
    const q = new URLSearchParams(url.search);
    for (const k of [...q.keys()]) if (/^(api_key|token|password|pw|p|t|s)$/i.test(k)) q.delete(k);
    const qs = q.toString();
    const line = { at: Date.now(), method: req.method, path: url.pathname + (qs ? '?' + qs : ''), status: res.statusCode, ms: Date.now() - t0, ua: String(req.headers['user-agent'] || '').slice(0, 60) };
    reqLog.push(line); if (reqLog.length > 200) reqLog.shift();
    console.log('[req]', line.method, line.path, line.status, line.ms + 'ms', line.ua);
  });
  const pathname = url.pathname.replace(/^\/emby(?=\/)/, '');
  const serverUrl = (req.headers['x-forwarded-proto'] || 'http') + '://' + req.headers.host;
  try {
    // 面板
    if (pathname === '/panel' || pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(panelHtml());
    }
    if (pathname.startsWith('/api/panel/')) return panelApi(req, res, url, pathname);
    if (pathname.startsWith('/rest/')) return subsonicApi(req, res, url, pathname);
    if (pathname === '/login' || pathname === '/logout' || pathname === '/status' || pathname === '/ping' || (pathname.startsWith('/api/') && !pathname.startsWith('/api/panel/'))) return absApi(req, res, url, pathname);

    if (pathname === '/System/Info/Public') {
      return sendJson(res, 200, { Id: SERVER_ID, ServerName: 'RexEmby', Version: APP_VERSION, ProductName: 'RexEmby', OperatingSystem: 'Linux', LocalAddress: serverUrl });
    }
    if (pathname === '/System/Ping') { res.writeHead(200); return res.end('RexEmby'); }
    if (pathname === '/Users/AuthenticateByName' && req.method === 'POST') {
      const body = await readBody(req);
      const user = config.users.find(u => u.name === body.Username && u.password === (body.Pw ?? body.Password ?? ''));
      if (!user) return sendJson(res, 401, { error: 'invalid username or password' });
      return sendJson(res, 200, { User: publicUser(user), AccessToken: sign(user.id), ServerId: SERVER_ID, SessionInfo: { Id: 'sess-' + user.id, UserId: user.id, ServerId: SERVER_ID } });
    }
    if (pathname === '/Users/Public') return sendJson(res, 200, config.users.map(publicUser));

    const user = authUser(req, url);
    if (!user && /^\/Items\/[^/]+\/Images\//.test(pathname)) {
      // 图片端点允许无 token（不少客户端加载封面不带鉴权头）
      const id = pathname.split('/')[2];
      const rec = registry[id];
      const libI = LIBRARIES.find(l => l.id === id);
      const poster = libI ? moduleIcon(libI.moduleIds[0]) : (rec ? (posterOf(rec.raw || {}) || moduleIcon(rec.moduleId)) : '');
      if (poster) { res.writeHead(302, { location: poster }); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' });
      return res.end(placeholderSvg(rec?.raw?.title || 'RexEmby'));
    }
    if (!user) return sendJson(res, 401, { error: 'unauthorized' });
    const token = sign(user.id);
    let m;

    if (pathname === '/System/Info') return sendJson(res, 200, { Id: SERVER_ID, ServerName: 'RexEmby', Version: APP_VERSION, ProductName: 'RexEmby', OperatingSystem: 'Linux', LocalAddress: serverUrl, HasPendingRestart: false });
    if ((m = pathname.match(/^\/Users\/([^/]+)$/))) return sendJson(res, 200, publicUser(user));
    if ((m = pathname.match(/^\/Users\/[^/]+\/Views$/)) || pathname === '/Library/MediaFolders' || pathname === '/Library/VirtualFolders') {
      const items = LIBRARIES.map(lib => {
        const icon = moduleIcon(lib.moduleIds[0]);
        registry[lib.id] = { id: lib.id, libraryId: lib.id, raw: { title: lib.name, coverUrl: icon } };
        return {
          Name: lib.name, ServerId: SERVER_ID, Id: lib.id, Type: 'CollectionFolder',
          IsFolder: true, CollectionType: lib.collectionType,
          ChildCount: libraryRootItems(lib, user.id).length,
          ImageTags: { Primary: sha(icon || lib.id).slice(0, 12) },
          UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false },
        };
      });
      saveRegistry();
      return sendJson(res, 200, pathname === '/Library/VirtualFolders' ? items.map(i => ({ Name: i.Name, CollectionType: i.CollectionType, ItemId: i.Id })) : { Items: items, TotalRecordCount: items.length });
    }

    if (/^(?:\/Users\/[^/]+)?\/Items\/Resume$/.test(pathname)) {
      const items = resumeItems(user.id, serverUrl, token, url.searchParams.get('ParentId') || '');
      const limit = Number(url.searchParams.get('Limit') || 50);
      return sendJson(res, 200, { Items: items.slice(0, limit), TotalRecordCount: items.length });
    }
    if (/^(?:\/Users\/[^/]+)?\/Items\/Latest$/.test(pathname)) {
      const limit = Number(url.searchParams.get('Limit') || 20);
      const items = latestItems(user.id, serverUrl, token, url.searchParams.get('ParentId') || '', limit);
      return sendJson(res, 200, items);
    }
    if (pathname === '/Shows/NextUp' || /^\/Users\/[^/]+\/Items\/NextUp$/.test(pathname)) {
      return sendJson(res, 200, { Items: [], TotalRecordCount: 0 });
    }
    if ((m = pathname.match(/^\/Playlists\/([^/]+)\/Items$/))) {
      const rec = registry[m[1]];
      if (!rec) return sendJson(res, 200, { Items: [], TotalRecordCount: 0 });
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
      const lib = LIBRARIES.find(l => l.id === parentId);
      const ids = (url.searchParams.get('Ids') || '').split(',').filter(Boolean);
      if (ids.length) {
        items = ids.map(id => registry[id] ? toEmbyItem(registry[id], user.id, serverUrl, token) : null).filter(Boolean);
        return sendJson(res, 200, { Items: items, TotalRecordCount: items.length, StartIndex: 0 });
      }
      if (searchTerm) {
        const libs = lib ? [lib] : LIBRARIES;
        for (const l of libs) items.push(...await searchItems(l, searchTerm, user.id, serverUrl, token));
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
      } else if (!parentId) {
        items = LIBRARIES.map(l => ({ Name: l.name, Id: l.id, Type: 'CollectionFolder', IsFolder: true, CollectionType: l.collectionType, ServerId: SERVER_ID, ImageTags: {}, UserData: {} }));
      }
      if (includeTypes.length && !searchTerm) items = items.filter(i => includeTypes.includes(i.Type) || i.Type === 'CollectionFolder');
      if (url.searchParams.get('Filters')?.includes('IsFavorite')) items = items.filter(i => i.UserData?.IsFavorite);
      return sendJson(res, 200, { Items: items.slice(start, start + limit), TotalRecordCount: items.length, StartIndex: start });
    }

    if ((m = pathname.match(/^(?:\/Users\/[^/]+)?\/Items\/([^/]+)$/)) && req.method === 'GET') {
      const lib2 = LIBRARIES.find(l => l.id === m[1]);
      if (lib2) {
        const icon = moduleIcon(lib2.moduleIds[0]);
        return sendJson(res, 200, { Name: lib2.name, ServerId: SERVER_ID, Id: lib2.id, Type: 'CollectionFolder', IsFolder: true, CollectionType: lib2.collectionType, ChildCount: libraryRootItems(lib2, user.id).length, ImageTags: { Primary: sha(icon || lib2.id).slice(0, 12) }, UserData: {} });
      }
      const rec = registry[m[1]];
      if (!rec) return sendJson(res, 404, { error: 'item not found' });
      return sendJson(res, 200, toEmbyItem(rec, user.id, serverUrl, token));
    }

    if ((m = pathname.match(/^\/Items\/([^/]+)\/PlaybackInfo$/))) {
      const rec = registry[m[1]];
      if (!rec) return sendJson(res, 404, { error: 'item not found' });
      let resolved = null;
      try { resolved = await resolveResource(rec); } catch (e) { console.error('[playbackinfo]', e.message); }
      return sendJson(res, 200, { MediaSources: [mediaSource(rec, serverUrl, token, resolved)], PlaySessionId: crypto.randomUUID() });
    }

    if ((m = pathname.match(/^\/Audio\/([^/]+)\/stream(?:\.[a-z0-9]+)?$/i))) {
      const rec = registry[m[1]];
      if (!rec) return sendJson(res, 404, { error: 'item not found' });
      return streamResource(req, res, rec);
    }

    if (pathname === '/Search/Hints') {
      const term = url.searchParams.get('SearchTerm') || '';
      const hints = [];
      for (const lib of LIBRARIES) {
        for (const item of await searchItems(lib, term, user.id, serverUrl, token)) {
          hints.push({ ItemId: item.Id, Id: item.Id, Name: item.Name, Type: item.Type, MediaType: 'Audio', ProductionYear: item.ProductionYear });
        }
      }
      return sendJson(res, 200, { SearchHints: hints.slice(0, 50), TotalRecordCount: hints.length });
    }

    if ((m = pathname.match(/^\/Users\/[^/]+\/FavoriteItems\/([^/]+)$/))) {
      const d = ud(user.id, m[1]);
      d.favorite = req.method === 'POST';
      saveUserData();
      const rec = registry[m[1]];
      return sendJson(res, 200, rec ? toEmbyItem(rec, user.id, serverUrl, token).UserData : {});
    }
    if ((m = pathname.match(/^\/Users\/[^/]+\/PlayedItems\/([^/]+)$/))) {
      const d = ud(user.id, m[1]);
      d.played = req.method === 'POST';
      saveUserData();
      return sendJson(res, 200, {});
    }
    if (pathname.startsWith('/Sessions/Playing')) {
      const body = await readBody(req).catch(() => ({}));
      const itemId = body.ItemId || url.searchParams.get('ItemId');
      if (itemId) {
        const d = ud(user.id, itemId);
        if (body.PositionTicks != null) d.position = Number(body.PositionTicks);
        if (pathname.endsWith('/Stopped')) { d.playCount = (d.playCount || 0) + 1; d.lastPlayed = Date.now(); }
        saveUserData();
      }
      res.writeHead(204); return res.end();
    }
    if (pathname === '/Sessions/Capabilities' || pathname === '/Sessions/Capabilities/Full') { res.writeHead(204); return res.end(); }
    if (pathname === '/Artists' || pathname === '/Artists/AlbumArtists' || pathname === '/MusicGenres' || pathname === '/Genres') {
      return sendJson(res, 200, { Items: [], TotalRecordCount: 0 });
    }
    if ((m = pathname.match(/^\/Items\/([^/]+)\/Images\//))) {
      const rec = registry[m[1]];
      const lib3 = LIBRARIES.find(l => l.id === m[1]);
      const poster = lib3 ? moduleIcon(lib3.moduleIds[0]) : (rec ? (posterOf(rec.raw || {}) || moduleIcon(rec.moduleId)) : '');
      if (poster) { res.writeHead(302, { location: poster }); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' });
      return res.end(placeholderSvg(rec?.raw?.title || 'RexEmby'));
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

// ---------- OpenSubsonic (/rest/*) ----------
function subAuth(url) {
  const u = url.searchParams.get('u') || '';
  const user = config.users.find(x => x.name === u);
  if (!user) return null;
  const p = url.searchParams.get('p') || '';
  if (p) {
    const plain = p.startsWith('enc:') ? Buffer.from(p.slice(4), 'hex').toString('utf8') : p;
    return plain === user.password ? user : null;
  }
  const t = url.searchParams.get('t') || '', s = url.searchParams.get('s') || '';
  if (t && s && crypto.createHash('md5').update(user.password + s).digest('hex') === t) return user;
  return null;
}
function subJson(res, obj, code = 200) {
  return sendJson(res, code, { 'subsonic-response': { status: obj.error ? 'failed' : 'ok', version: '1.16.1', type: 'RexEmby', serverVersion: APP_VERSION, openSubsonic: true, ...obj } });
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
    artist, artistId: artistIdOf(artist), coverArt: coverArtId(rec),
    duration: Number(raw.duration || raw.durationSeconds || 0) || undefined,
    bitRate: rec.container === 'flac' ? 1000 : 320, suffix: rec.container || 'mp3', contentType: MIME[rec.container] || 'audio/mpeg',
    path: clean(raw.title || rec.id), type: 'music', playCount: Number(d.playCount || 0),
    starred: d.favorite ? new Date(d.favoriteAt || Date.now()).toISOString() : undefined,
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
  return {
    id: rec.id, name: clean(raw.title || raw.name) || '未命名', title: clean(raw.title || raw.name) || '未命名',
    artist, artistId: artistIdOf(artist), coverArt: coverArtId(rec),
    songCount: songs ? songs.length : (rec.childCount ?? 0),
    duration: songs ? songs.reduce((a, x) => a + (x.duration || 0), 0) : 0,
    created: new Date(rec.at || Date.now()).toISOString(),
    year: Number(String(raw.year || '').match(/\d{4}/)?.[0]) || undefined,
    genre: clean(raw.genreTitle) || undefined, playCount: Number(d.playCount || 0),
    starred: d.favorite ? new Date(d.favoriteAt || Date.now()).toISOString() : undefined,
    ...(songs ? { song: songs } : {}),
  };
}
async function subAlbums(userId, limit = 30, group = null) {
  const lib = LIBRARIES[0];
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
  if (/login|logout/i.test(entryId)) return 'hidden';
  if (/artist/i.test(entryId)) return 'artist';
  return 'genre';
}
let coverWarmRunning = false;
async function prewarmEntryCovers() {
  if (coverWarmRunning) return;
  coverWarmRunning = true;
  try {
    const lib = LIBRARIES[0];
    const entries = libraryRootItems(lib, '').filter(e => classifyEntry(registry[e.Id]?.entryId || '') !== 'hidden');
    const queue = entries.filter(e => { const r = registry[e.Id]; return !r.raw?.coverUrl || r.raw.coverUrl === moduleIcon(r.moduleId); })
      .sort((a, b) => (/^(featuredPlaylists|playlists|blRow|spChartRow|spThisIsRow|amPickRow)$/.test(registry[a.Id]?.entryId || '') ? 0 : 1) - (/^(featuredPlaylists|playlists|blRow|spChartRow|spThisIsRow|amPickRow)$/.test(registry[b.Id]?.entryId || '') ? 0 : 1));
    let i = 0;
    const worker = async () => {
      while (i < queue.length) {
        const e = queue[i++];
        const rec = registry[e.Id];
        try {
          const items = await entryItems(rec, '', '', '');
          const first = items.find(it => posterOf(registry[it.Id]?.raw || {}));
          if (first) { rec.raw.coverUrl = posterOf(registry[first.Id].raw); rec.childCount = items.length; saveRegistry(); }
        } catch { /* ignore */ }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    console.log('[rexemby] entry covers prewarmed', queue.length);
  } finally { coverWarmRunning = false; }
}

async function subsonicApi(req, res, url, pathname) {
  const method = pathname.replace(/^\/rest\//, '').replace(/\.view$/, '');
  const user = subAuth(url);
  if (!user) return subErr(res, 40, 'Wrong username or password');
  const q = url.searchParams;
  try {
    switch (method) {
      case 'ping': return subJson(res, {});
      case 'getLicense': return subJson(res, { license: { valid: true, email: '', licenseExpires: '2099-01-01T00:00:00.000Z' } });
      case 'getOpenSubsonicExtensions': return subJson(res, { openSubsonicExtensions: [] });
      case 'getMusicFolders': return subJson(res, { musicFolders: { musicFolder: MUSIC_FOLDERS.map(f => ({ id: f.id, name: f.name })) } });
      case 'getScanStatus': return subJson(res, { scanStatus: { scanning: false, count: Object.keys(registry).length } });
      case 'getUser': return subJson(res, { user: { username: user.name, adminRole: user.name === 'admin', settingsRole: true, downloadRole: true, uploadRole: false, playlistRole: true, coverArtRole: true, commentRole: false, podcastRole: true, streamRole: true, jukeboxRole: false, shareRole: false, videoConversionRole: false, folder: [1] } });
      case 'getNowPlaying': return subJson(res, { nowPlaying: { entry: [] } });
      case 'getInternetRadioStations': return subJson(res, { internetRadioStations: { internetRadioStation: [] } });
      case 'getGenres': {
        const lib = LIBRARIES[0];
        const seenG = new Set();
        const genre = libraryRootItems(lib, user.id)
          .filter(e => classifyEntry(registry[e.Id]?.entryId || '') === 'genre' && !seenG.has(e.Name) && seenG.add(e.Name))
          .map(e => ({ value: e.Name, songCount: registry[e.Id]?.childCount ?? 0, albumCount: registry[e.Id]?.childCount ?? 0 }));
        return subJson(res, { genres: { genre } });
      }
      case 'getAlbumList2': case 'getAlbumList': {
        const type = q.get('type') || 'newest';
        const size = Math.min(Number(q.get('size') || 20), 100);
        let albums;
        if (type === 'starred') {
          albums = Object.entries(userData[user.id] || {}).filter(([, d]) => d.favorite && registry[Object.keys(userData[user.id]).find(k => userData[user.id][k] === d)])
            .map(([id]) => registry[id]).filter(r => r && !r.entryId && r.moduleId === 'xiaen.music').map(r => subAlbum(r, user.id));
        } else if (type === 'byGenre' && q.get('genre')) {
          const lib = LIBRARIES[0];
          const entry = libraryRootItems(lib, user.id).find(e => e.Name === q.get('genre'));
          albums = [];
          if (entry) {
            const items = await entryItems(registry[entry.Id], user.id, '', '');
            albums = items.filter(it => it.Type !== 'Audio').map(it => subAlbum(registry[it.Id], user.id));
            if (!albums.length) albums = items.slice(0, size).map(it => subAlbum(registry[it.Id], user.id));
          }
          if (!albums.length) albums = (await subAlbums(user.id, 60)).filter(a => (a.genre || '').includes(q.get('genre')));
        } else {
          const folder = MUSIC_FOLDERS.find(f => String(f.id) === q.get('musicFolderId'));
          if (folder?.entryId) {
            const lib = LIBRARIES[0];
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
        return subJson(res, { albumList2: { album: albums.slice(0, size) } });
      }
      case 'getRandomSongs': {
        const size = Math.min(Number(q.get('size') || 50), 100);
        const songs = shuffle(await subSongsFromAlbums(user.id, 8, 120)).slice(0, size);
        return subJson(res, { randomSongs: { song: songs } });
      }
      case 'getArtists': case 'getIndexes': {
        const albums = await subAlbums(user.id, 120);
        const map = new Map();
        for (const a of albums) {
          if (!map.has(a.artistId)) map.set(a.artistId, { id: a.artistId, name: a.artist, albumCount: 0, coverArt: a.coverArt });
          map.get(a.artistId).albumCount++;
        }
        try {
          for (const song of await subSongsFromAlbums(user.id, 10, 150)) {
            if (!song.artist || song.artist === '未知歌手') continue;
            if (!map.has(song.artistId)) map.set(song.artistId, { id: song.artistId, name: song.artist, albumCount: 0, coverArt: song.coverArt });
            map.get(song.artistId).albumCount++;
          }
        } catch { /* ignore */ }
        const artists = [...map.values()].filter(a => a.name !== '群星').sort((a, b) => a.name.localeCompare(b.name, 'zh'));
        const indexMap = new Map();
        for (const a of artists) {
          const k = /^[A-Za-z]/.test(a.name) ? a.name[0].toUpperCase() : '#';
          if (!indexMap.has(k)) indexMap.set(k, []);
          indexMap.get(k).push(a);
        }
        const index = [...indexMap.entries()].map(([name, artist]) => ({ name, artist }));
        return subJson(res, method === 'getArtists' ? { artists: { ignoredArticles: '', index } } : { indexes: { ignoredArticles: '', index } });
      }
      case 'getArtist': {
        const id = q.get('id') || '';
        const albums = (await subAlbums(user.id, 160)).filter(a => a.artistId === id);
        if (!albums.length) return subErr(res, 70, 'Artist not found');
        return subJson(res, { artist: { id, name: albums[0].artist, albumCount: albums.length, coverArt: albums[0].coverArt, album: albums } });
      }
      case 'getArtistInfo2': return subJson(res, { artistInfo2: { biography: '', similarArtist: [] } });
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
        const lib = LIBRARIES[0];
        prewarmEntryCovers();
        const playlist = libraryRootItems(lib, user.id)
          .filter(e => classifyEntry(registry[e.Id]?.entryId || '') === 'playlist')
          .map(e => ({
          id: e.Id, name: e.Name, owner: user.name, public: true,
          songCount: registry[e.Id]?.childCount ?? 0, duration: 0,
          created: new Date().toISOString(), changed: new Date().toISOString(), coverArt: coverArtId(registry[e.Id]),
        }));
        return subJson(res, { playlists: { playlist } });
      }
      case 'getPlaylist': {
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
        const lib = LIBRARIES[0];
        const items = await searchItems(lib, query, user.id, '', '');
        const song = [], album = [], artistMap = new Map();
        for (const it of items) {
          const rec = registry[it.Id];
          if (it.Type === 'Audio') song.push(subSong(rec, user.id));
          else if (it.Type === 'MusicArtist') artistMap.set(it.Id, { id: it.Id, name: it.Name, albumCount: 0, coverArt: it.Id });
          else album.push(subAlbum(rec, user.id));
          const s = subSong(rec, user.id);
          if (s.artist && s.artist !== '未知歌手') artistMap.set(s.artistId, { id: s.artistId, name: s.artist, albumCount: 0, coverArt: it.Id });
        }
        const result = { artist: [...artistMap.values()].slice(0, Number(q.get('artistCount') || 20)), album: album.slice(0, Number(q.get('albumCount') || 20)), song: song.slice(0, Number(q.get('songCount') || 20)) };
        return subJson(res, method === 'search3' ? { searchResult3: result } : { searchResult2: result });
      }
      case 'getStarred2': case 'getStarred': {
        const song = [], album = [];
        for (const [id, d] of Object.entries(userData[user.id] || {})) {
          if (!d.favorite || !registry[id]) continue;
          const rec = registry[id];
          if (rec.kind === 'track' || isSong(rec.raw || {})) song.push(subSong(rec, user.id));
          else album.push(subAlbum(rec, user.id));
        }
        const r = { artist: [], album, song };
        return subJson(res, method === 'getStarred2' ? { starred2: r } : { starred: r });
      }
      case 'star': case 'unstar': {
        for (const key of ['id', 'albumId', 'artistId']) {
          for (const id of q.getAll(key)) {
            const d = ud(user.id, id);
            d.favorite = method === 'star';
            if (d.favorite) d.favoriteAt = Date.now();
          }
        }
        saveUserData();
        return subJson(res, {});
      }
      case 'setRating': return subJson(res, {});
      case 'scrobble': {
        const id = q.get('id') || '';
        if (id && q.get('submission') !== 'false') {
          const d = ud(user.id, id);
          d.playCount = (d.playCount || 0) + 1; d.lastPlayed = Date.now();
          saveUserData();
        }
        return subJson(res, {});
      }
      case 'getTopSongs': case 'getSimilarSongs2': case 'getSimilarSongs': {
        const songs = shuffle(await subSongsFromAlbums(user.id, 4, 40)).slice(0, Number(q.get('count') || 20));
        return subJson(res, method === 'getTopSongs' ? { topSongs: { song: songs } } : { similarSongs2: { song: songs } });
      }
      case 'getCoverArt': {
        const id = (q.get('id') || '').split('~')[0];
        const rec = registry[id];
        let poster = rec ? posterOf(rec.raw || {}) : '';
        if (rec?.entryId && (!poster || poster === moduleIcon(rec.moduleId))) {
          try {
            const items = await entryItems(rec, user.id, '', '');
            const first = items.find(it => posterOf(registry[it.Id]?.raw || {}));
            if (first) { poster = posterOf(registry[first.Id].raw); rec.raw.coverUrl = poster; saveRegistry(); }
          } catch { /* ignore */ }
        }
        if (!poster && rec) poster = moduleIcon(rec.moduleId);
        if (poster) { res.writeHead(302, { location: poster }); return res.end(); }
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' });
        return res.end(placeholderSvg(rec?.raw?.title || 'RexEmby'));
      }
      case 'stream': case 'download': {
        const rec = registry[q.get('id') || ''];
        if (!rec) return subErr(res, 70, 'Song not found');
        return streamResource(req, res, rec);
      }
      case 'getLyricsBySongId': return subJson(res, { lyricsList: { structuredLyrics: [] } });
      case 'getPlayQueue': return subJson(res, { playQueue: { entry: [] } });
      case 'savePlayQueue': return subJson(res, {});
      default: return subErr(res, 0, 'method not implemented: ' + method);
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
function absUser(user) {
  const mediaProgress = [];
  for (const [itemId, d] of Object.entries(userData[user.id] || {})) {
    if (d.absProgress) mediaProgress.push({ id: 'prog-' + itemId, userId: user.id, libraryItemId: itemId, episodeId: d.absProgress.episodeId || null, duration: d.absProgress.duration || 0, progress: d.absProgress.progress || 0, currentTime: d.absProgress.currentTime || 0, isFinished: !!d.absProgress.isFinished, hideFromContinueListening: false, lastUpdate: d.absProgress.lastUpdate || Date.now(), startedAt: d.absProgress.startedAt || Date.now(), finishedAt: d.absProgress.isFinished ? (d.absProgress.lastUpdate || Date.now()) : null });
  }
  return {
    id: user.id, username: user.name, email: null, type: user.name === 'admin' ? 'root' : 'user',
    token: sign(user.id), isActive: true, isLocked: false, lastSeen: Date.now(), createdAt: Date.now(),
    permissions: { download: true, update: true, delete: false, upload: false, accessAllLibraries: true, accessAllTags: true, accessExplicitContent: true },
    librariesAccessible: ABS_LIBS.map(l => l.id), itemTagsAccessible: [], mediaProgress,
    seriesHideFromContinueListening: [], bookmarks: [], hasOpenIDLink: false,
  };
}
const absServerSettings = { id: SERVER_ID, scannerFindCovers: false, scannerCoverProvider: 'google', scannerParseSubtitle: false, scannerPreferMatchedMetadata: false, scannerDisableWatcher: false, storeCoverWithItem: false, storeMetadataWithItem: false, metadataFileFormat: 'json', rateLimitLoginRequests: 10, rateLimitLoginWindow: 600000, backupSchedule: false, backupsToKeep: 2, maxBackupSize: 1, loggerDailyLogsToKeep: 7, loggerScannerLogsToKeep: 7, homeBookshelfView: 0, bookshelfView: 0, sortingIgnorePrefix: false, sortingPrefixes: ['the', 'a'], chromecastEnabled: false, dateFormat: 'MM/dd/yyyy', timeFormat: 'HH:mm', language: 'zh-cn', logLevel: 2, version: '2.19.5', buildNumber: 1 };
function absLibrary(l) {
  return { id: l.id, name: l.name, folders: [{ id: l.id + '-folder', fullPath: '/' + l.id, libraryId: l.id, addedAt: Date.now() }], displayOrder: ABS_LIBS.indexOf(l) + 1, icon: l.mediaType === 'book' ? 'audiobookshelf' : 'podcast', mediaType: l.mediaType, provider: 'google', settings: { coverAspectRatio: l.mediaType === 'book' ? 0 : 1, disableWatcher: false, skipMatchingMediaWithAsin: false, skipMatchingMediaWithIsbn: false, autoScanCronExpression: null, audiobooksOnly: false, hideSingleBookSeries: false, onlyShowLaterBooksInContinueSeries: false, metadataPrecedence: ['folderStructure', 'audioMetatags', 'nfoFile', 'txtFiles', 'opfFile', 'absMetadata'] }, createdAt: Date.now(), lastUpdate: Date.now() };
}
function durationSec(raw) {
  const d = Number(raw.duration || raw.durationSeconds || 0);
  if (d > 0) return d > 100000 ? d / 1000 : d;
  const t = String(raw.durationText || raw.interval || '');
  const parts = t.split(':').map(Number);
  if (parts.length >= 2 && parts.every(n => !isNaN(n))) return parts.reduce((a, n) => a * 60 + n, 0);
  return 0;
}
function absAuthor(raw) {
  const peoples = Array.isArray(raw.peoples) ? raw.peoples : [];
  return clean(peoples.map(p => p.title || p.name).filter(Boolean).join(', ') || raw.author || raw.singer || raw.artist || '');
}
async function absCollect(absLib, maxEntries = 6) {
  return cached(`abs-collect:${absLib.id}`, 5 * 60 * 1000, async () => {
    const lib = LIBRARIES.find(l => l.id === absLib.libId);
    const all = libraryRootItems(lib, '');
    const perModule = {};
    const entries = all.filter(e => { const mid = registry[e.Id]?.moduleId; perModule[mid] = (perModule[mid] || 0) + 1; return perModule[mid] <= 2; });
    const out = [], seen = new Set();
    for (const e of entries) {
      const entryRec = registry[e.Id];
      const mod = enabledModule(entryRec.moduleId);
      if (!mod) continue;
      try {
        const list = await cached(`entry:${entryRec.moduleId}:${entryRec.entryId}:1`, 5 * 60 * 1000, () => mod.callEntry(entryRec.entryId, { page: 1 }));
        for (const raw of Array.isArray(list) ? list : []) {
          if (!raw || !(raw.link || raw.id)) continue;
          const id = registerItem(entryRec.moduleId, lib.id, raw, entryRec.id);
          if (seen.has(id)) continue;
          seen.add(id); out.push(registry[id]);
        }
      } catch (err) { console.error('[abs] collect', entryRec.entryId, err.message); }
    }
    return out;
  });
}
async function absChapters(rec) {
  const items = await detailItems(rec, '', '', '');
  return items.map(it => registry[it.Id]).filter(Boolean);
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
  const lib = LIBRARIES.find(l => l.id === absLib.libId);
  const genres = new Set();
  for (const e of libraryRootItems(lib, '')) genres.add(e.Name);
  for (const mid of lib.moduleIds) { const t = modules[mid]?.metadata?.title; if (t) genres.add(clean(t.replace(/^xn·/, ''))); }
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
function absItem(rec, absLib, userId, expanded, chapters) {
  const raw = rec.raw || {};
  const poster = posterOf(raw) || moduleIcon(rec.moduleId);
  const item = {
    id: rec.id, ino: rec.id, libraryId: absLib.id, folderId: absLib.id + '-folder',
    path: '/' + absLib.id + '/' + rec.id, relPath: rec.id, isFile: false,
    mtimeMs: rec.at || Date.now(), ctimeMs: rec.at || Date.now(), birthtimeMs: rec.at || Date.now(),
    addedAt: rec.at || Date.now(), updatedAt: rec.at || Date.now(), isMissing: false, isInvalid: false,
    mediaType: absLib.mediaType, media: null, numFiles: chapters ? chapters.length : 0, size: 0,
    userMediaProgress: null, userMediaProgressId: null,
  };
  const prog = userData[userId]?.[rec.id]?.absProgress;
  if (prog) { item.userMediaProgress = { id: 'prog-' + rec.id, userId, libraryItemId: rec.id, episodeId: prog.episodeId || null, duration: prog.duration || 0, progress: prog.progress || 0, currentTime: prog.currentTime || 0, isFinished: !!prog.isFinished, hideFromContinueListening: false, lastUpdate: prog.lastUpdate || Date.now(), startedAt: prog.startedAt || Date.now(), finishedAt: null }; item.userMediaProgressId = item.userMediaProgress.id; }
  if (absLib.mediaType === 'podcast') {
    const episodes = (chapters || []).map((ch, i) => absEpisode(rec, ch, i));
    item.media = {
      id: 'med-' + rec.id, libraryItemId: rec.id, metadata: absMetadata(rec, absLib),
      coverPath: poster ? '/api/items/' + rec.id + '/cover' : null, tags: [], numEpisodes: episodes.length,
      autoDownloadEpisodes: false, autoDownloadSchedule: null, lastEpisodeCheck: Date.now(), maxEpisodesToKeep: 0, maxNewEpisodesToDownload: 3,
      ...(expanded ? { episodes } : {}),
    };
    item.recentEpisode = episodes[0] || null;
  } else {
    const chs = (chapters || []).map((ch, i) => ({ id: i, start: 0, end: durationSec(ch.raw || {}), title: clean(ch.raw?.title) || ('第' + (i + 1) + '章') }));
    let acc = 0; for (const c of chs) { c.start = acc; acc += (c.end || 0); c.end = acc; }
    item.media = {
      id: 'med-' + rec.id, libraryItemId: rec.id, metadata: absMetadata(rec, absLib),
      coverPath: poster ? '/api/items/' + rec.id + '/cover' : null, tags: [],
      duration: acc || durationSec(raw), size: 0, tracks: null, audioFiles: null, chapters: expanded ? chs : null,
      numTracks: chapters ? chapters.length : 0, numAudioFiles: chapters ? chapters.length : 0, numChapters: chapters ? chapters.length : 0,
      ebookFile: null, supplementaryFiles: null,
    };
    if (expanded && chapters) {
      item.media.audioFiles = chapters.map((ch, i) => absAudioFile(ch, i));
      item.media.tracks = chapters.map((ch, i) => absTrack(rec, ch, i));
    }
  }
  return item;
}
function absAudioFile(ch, i) {
  const dur = durationSec(ch.raw || {});
  return { index: i + 1, ino: ch.id, metadata: { filename: (clean(ch.raw?.title) || ('track' + (i + 1))) + '.mp3', ext: '.mp3', path: '/' + ch.id, relPath: ch.id, size: 0, mtimeMs: Date.now(), ctimeMs: Date.now(), birthtimeMs: Date.now() }, addedAt: Date.now(), updatedAt: Date.now(), trackNumFromMeta: i + 1, discNumFromMeta: 1, trackNumFromFilename: i + 1, discNumFromFilename: 1, manuallyVerified: false, exclude: false, error: null, format: 'MP3', duration: dur, bitRate: 128000, language: null, codec: 'mp3', timeBase: '1/1000', channels: 2, channelLayout: 'stereo', chapters: [], embeddedCoverArt: null, metaTags: {}, mimeType: 'audio/mpeg' };
}
function absTrack(rec, ch, i, token) {
  const dur = durationSec(ch.raw || {});
  return { index: i + 1, startOffset: 0, duration: dur, title: clean(ch.raw?.title) || ('第' + (i + 1) + '章'), contentUrl: '/api/items/' + rec.id + '/file/' + ch.id + (token ? '?token=' + encodeURIComponent(token) : ''), mimeType: 'audio/mpeg', codec: 'mp3', metadata: { filename: 'track' + (i + 1) + '.mp3', ext: '.mp3', path: '/' + ch.id, relPath: ch.id, size: 0, mtimeMs: Date.now(), ctimeMs: Date.now(), birthtimeMs: Date.now() } };
}
function absEpisode(rec, ch, i) {
  const raw = ch.raw || {};
  return { id: ch.id, libraryItemId: rec.id, index: i + 1, season: null, episode: String(i + 1), episodeType: 'full', title: clean(raw.title) || ('第' + (i + 1) + '集'), subtitle: null, description: clean(raw.description || raw.overview) || null, pubDate: null, publishedAt: null, duration: durationSec(raw), size: 0, audioFile: absAudioFile(ch, i), chapters: [], addedAt: ch.at || Date.now(), updatedAt: ch.at || Date.now() };
}
async function proxyStream(req, res, rec) { return streamResource(req, res, rec); }
function absSaveProgress(userId, itemId, episodeId, body) {
  const d = ud(userId, itemId);
  const prev = d.absProgress || {};
  const currentTime = Number(body.currentTime ?? prev.currentTime ?? 0);
  const duration = Number(body.duration ?? prev.duration ?? 0);
  d.absProgress = {
    episodeId: episodeId || body.episodeId || prev.episodeId || null,
    currentTime, duration,
    progress: duration > 0 ? Math.min(1, currentTime / duration) : Number(body.progress ?? prev.progress ?? 0),
    isFinished: body.isFinished != null ? !!body.isFinished : !!prev.isFinished,
    lastUpdate: Date.now(), startedAt: prev.startedAt || Date.now(),
  };
  d.position = Math.round(currentTime * TICKS);
  d.lastPlayed = Date.now();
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
    const user = config.users.find(u => u.name === body.username && u.password === (body.password ?? ''));
    if (!user) return sendJson(res, 401, 'Invalid username or password');
    return sendJson(res, 200, { user: absUser(user), userDefaultLibraryId: ABS_LIBS[0].id, serverSettings: absServerSettings, ereaderDevices: [], Source: 'local' });
  }
  if (pathname === '/logout') return sendJson(res, 200, { ok: true });
  // 封面/文件允许 ?token=（absAuth 已支持）
  const user = absAuth(req, url);
  if (!user) return sendJson(res, 401, 'Unauthorized');
  const token = sign(user.id);
  const q = url.searchParams;

  if (pathname === '/api/authorize' && req.method === 'POST') return sendJson(res, 200, { user: absUser(user), userDefaultLibraryId: ABS_LIBS[0].id, serverSettings: absServerSettings, ereaderDevices: [] });
  if (pathname === '/api/me') return sendJson(res, 200, absUser(user));
  if (pathname === '/api/me/listening-stats') return sendJson(res, 200, { totalTime: 0, items: {}, days: {}, dayOfWeek: {}, today: 0 });
  if (pathname === '/api/me/listening-sessions') return sendJson(res, 200, { total: 0, numPages: 0, page: 0, itemsPerPage: 10, sessions: [] });
  if (pathname === '/api/libraries') return sendJson(res, 200, { libraries: ABS_LIBS.map(absLibrary) });
  if (pathname === '/api/collections') return sendJson(res, 200, { collections: [] });
  if (pathname === '/api/playlists') return sendJson(res, 200, { playlists: [] });
  if (pathname === '/api/authors') return sendJson(res, 200, { authors: [] });
  if (pathname === '/api/series') return sendJson(res, 200, { series: [] });
  if (pathname === '/api/users') return sendJson(res, 200, { users: [absUser(user)] });

  if ((m = pathname.match(/^\/api\/libraries\/([^/]+)$/))) {
    const absLib = ABS_LIBS.find(l => l.id === m[1]);
    if (!absLib) return sendJson(res, 404, 'Library not found');
    const lib = absLibrary(absLib);
    if (q.get('include') === 'filterdata') lib.filterData = absFilterData(absLib);
    return sendJson(res, 200, { library: lib });
  }
  if ((m = pathname.match(/^\/api\/libraries\/([^/]+)\/filterdata$/))) {
    const absLib = ABS_LIBS.find(l => l.id === m[1]);
    if (!absLib) return sendJson(res, 404, 'Library not found');
    return sendJson(res, 200, absFilterData(absLib));
  }
  if ((m = pathname.match(/^\/api\/libraries\/([^/]+)\/items$/))) {
    const absLib = ABS_LIBS.find(l => l.id === m[1]);
    if (!absLib) return sendJson(res, 404, 'Library not found');
    let recs = await absCollect(absLib);
    const filter = q.get('filter') || '';
    if (filter.startsWith('genres.')) {
      let g = decodeURIComponent(filter.slice(7));
      try { const dec = Buffer.from(g, 'base64').toString('utf8'); if (dec && !dec.includes('\ufffd')) g = dec; } catch { /* plain */ }
      recs = recs.filter(r => absGenresOf(r).includes(g));
    }
    const limit = Number(q.get('limit') || 0);
    const page = Number(q.get('page') || 0);
    let results = recs.map(r => absItem(r, absLib, user.id, false, null));
    const total = results.length;
    if (limit > 0) results = results.slice(page * limit, page * limit + limit);
    return sendJson(res, 200, { results, total, limit: limit || total, page, sortBy: q.get('sort') || 'addedAt', sortDesc: q.get('desc') === '1', filterBy: q.get('filter') || null, mediaType: absLib.mediaType, minified: q.get('minified') === '1', collapseseries: q.get('collapseseries') === '1', include: q.get('include') || null, offset: page * (limit || total) });
  }
  if ((m = pathname.match(/^\/api\/libraries\/([^/]+)\/personalized$/))) {
    const absLib = ABS_LIBS.find(l => l.id === m[1]);
    if (!absLib) return sendJson(res, 404, 'Library not found');
    const recs = await absCollect(absLib);
    const shelfType = absLib.mediaType;
    const shelves = [];
    const continueEntities = Object.entries(userData[user.id] || {})
      .filter(([id, d]) => d.absProgress && !d.absProgress.isFinished && registry[id]?.libraryId === absLib.libId)
      .map(([id]) => absItem(registry[id], absLib, user.id, false, null));
    if (continueEntities.length) shelves.push({ id: 'continue-listening', label: '继续收听', labelStringKey: 'LabelContinueListening', type: shelfType, entities: continueEntities, total: continueEntities.length });
    // 按模块拆行，给首页分类感
    const lib = LIBRARIES.find(l => l.id === absLib.libId);
    for (const mid of lib.moduleIds) {
      const modRecs = recs.filter(r => r.moduleId === mid);
      if (!modRecs.length) continue;
      const name = clean((modules[mid]?.metadata?.title || mid).replace(/^xn·/, ''));
      const entities = modRecs.slice(0, 20).map(r => absItem(r, absLib, user.id, false, null));
      shelves.push({ id: 'module-' + mid, label: name, labelStringKey: null, type: shelfType, entities, total: modRecs.length });
    }
    const entities = recs.slice(0, 20).map(r => absItem(r, absLib, user.id, false, null));
    shelves.push({ id: 'recently-added', label: '最近添加', labelStringKey: 'LabelRecentlyAdded', type: shelfType, entities, total: entities.length });
    shelves.push({ id: 'discover', label: '发现', labelStringKey: 'LabelDiscover', type: shelfType, entities: shuffle(entities).slice(0, 10), total: Math.min(10, entities.length) });
    return sendJson(res, 200, shelves);
  }
  if ((m = pathname.match(/^\/api\/libraries\/([^/]+)\/search$/))) {
    const absLib = ABS_LIBS.find(l => l.id === m[1]);
    if (!absLib) return sendJson(res, 404, 'Library not found');
    const term = q.get('q') || '';
    const lib = LIBRARIES.find(l => l.id === absLib.libId);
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
    const poster = rec ? (posterOf(rec.raw || {}) || moduleIcon(rec.moduleId)) : '';
    if (poster) { res.writeHead(302, { location: poster }); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' });
    return res.end(placeholderSvg(rec?.raw?.title || 'RexEmby'));
  }
  if ((m = pathname.match(/^\/api\/items\/([^/]+)\/file\/([^/]+)$/))) {
    const ch = registry[m[2]];
    if (!ch) return sendJson(res, 404, 'File not found');
    return proxyStream(req, res, ch);
  }
  if ((m = pathname.match(/^\/api\/items\/([^/]+)\/play(?:\/([^/]+))?$/)) && req.method === 'POST') {
    const rec = registry[m[1]];
    if (!rec) return sendJson(res, 404, 'Item not found');
    const absLib = ABS_LIBS.find(l => l.libId === rec.libraryId) || ABS_LIBS[0];
    const body = await readBody(req).catch(() => ({}));
    const chapters = await absChapters(rec);
    let tracks, episodeId = m[2] || null, displayTitle = clean(rec.raw?.title);
    if (episodeId) {
      const idx = chapters.findIndex(c => c.id === episodeId);
      const ch = chapters[idx] || chapters[0];
      if (!ch) return sendJson(res, 404, 'Episode not found');
      episodeId = ch.id;
      tracks = [absTrack(rec, ch, Math.max(idx, 0), token)];
      displayTitle = clean(ch.raw?.title) || displayTitle;
    } else {
      tracks = chapters.map((ch, i) => absTrack(rec, ch, i, token));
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
      startedAt: Date.now(), updatedAt: Date.now(), audioTracks: tracks,
      libraryItem: absItem(rec, absLib, user.id, true, chapters),
    };
    absSessions.set(session.id, session);
    return sendJson(res, 200, session);
  }
  if ((m = pathname.match(/^\/api\/items\/([^/]+)$/)) && req.method === 'GET') {
    const rec = registry[m[1]];
    if (!rec) return sendJson(res, 404, 'Item not found');
    const absLib = ABS_LIBS.find(l => l.libId === rec.libraryId) || ABS_LIBS[0];
    const chapters = await absChapters(rec);
    return sendJson(res, 200, absItem(rec, absLib, user.id, true, chapters));
  }
  if ((m = pathname.match(/^\/api\/session\/([^/]+)\/(sync|close)$/)) && req.method === 'POST') {
    const session = absSessions.get(m[1]);
    const body = await readBody(req).catch(() => ({}));
    if (session) {
      session.currentTime = Number(body.currentTime ?? session.currentTime);
      session.timeListening = Number(body.timeListened ?? session.timeListening ?? 0);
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
  if ((m = pathname.match(/^\/api\/me\/progress\/([^/]+)(?:\/([^/]+))?$/))) {
    const itemId = m[1], episodeId = m[2] || null;
    if (req.method === 'GET') {
      const p = userData[user.id]?.[itemId]?.absProgress;
      if (!p) return sendJson(res, 404, 'Progress not found');
      return sendJson(res, 200, { id: 'prog-' + itemId, userId: user.id, libraryItemId: itemId, episodeId: p.episodeId || null, duration: p.duration || 0, progress: p.progress || 0, currentTime: p.currentTime || 0, isFinished: !!p.isFinished, hideFromContinueListening: false, lastUpdate: p.lastUpdate || Date.now(), startedAt: p.startedAt || Date.now(), finishedAt: null });
    }
    if (req.method === 'DELETE') { const d = ud(user.id, itemId); delete d.absProgress; saveUserData(); return sendJson(res, 200, { ok: true }); }
    const body = await readBody(req).catch(() => ({}));
    const p = absSaveProgress(user.id, itemId, episodeId, body);
    return sendJson(res, 200, { id: 'prog-' + itemId, userId: user.id, libraryItemId: itemId, episodeId: p.episodeId, duration: p.duration, progress: p.progress, currentTime: p.currentTime, isFinished: p.isFinished, hideFromContinueListening: false, lastUpdate: p.lastUpdate, startedAt: p.startedAt, finishedAt: null });
  }
  return sendJson(res, 404, 'not implemented: ' + pathname);
}

// ---------- 面板 ----------

// ---------- 在线更新 ----------
// 下载 https tar.gz，只允许 src/、modules/ 下的 .js 文件，防路径穿越
async function downloadUpdate(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { throw new Error('URL 无效'); }
  if (u.protocol !== 'https:') throw new Error('只允许 https 更新包');
  const resp = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(60000) });
  if (!resp.ok) throw new Error('下载失败 HTTP ' + resp.status);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > 20 * 1024 * 1024) throw new Error('更新包过大（>20MB）');
  let tar;
  try { tar = zlib.gunzipSync(buf); } catch { throw new Error('不是有效的 tar.gz'); }
  const files = [];
  for (let off = 0; off + 512 <= tar.length;) {
    const header = tar.subarray(off, off + 512);
    if (header.every(b => b === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const fullName = (prefix ? prefix + '/' : '') + name;
    const size = parseInt(header.subarray(124, 136).toString('utf8').trim() || '0', 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    off += 512;
    const data = tar.subarray(off, off + size);
    off += Math.ceil(size / 512) * 512;
    if (type !== '0' && type !== '\0') continue; // 只收普通文件，拒绝链接等
    const clean = fullName.replace(/^\.\//, '');
    if (!/^(src|modules)\/[A-Za-z0-9._-]+\.js$/.test(clean)) throw new Error('更新包含不允许的文件: ' + fullName);
    if (clean.includes('..')) throw new Error('路径不合法: ' + fullName);
    files.push({ name: clean, data: Buffer.from(data) });
  }
  if (!files.length) throw new Error('更新包里没有可更新文件');
  // 语法校验，坏包不落地
  for (const f of files) {
    try { new vm.Script(f.data.toString('utf8'), { filename: f.name }); }
    catch (e) { throw new Error(f.name + ' 语法错误: ' + e.message); }
  }
  return files;
}
function cmpVersion(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map(x => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
function validUpdateUrl(urlStr, { manifest = false } = {}) {
  let u;
  try { u = new URL(urlStr); } catch { throw new Error('URL 无效'); }
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(manifest && loopback && u.protocol === 'http:')) {
    throw new Error(manifest ? '更新源只允许 https 地址' : '只允许 https 更新包');
  }
  return u;
}
async function checkForUpdate(manifestUrl) {
  const u = validUpdateUrl(manifestUrl, { manifest: true });
  const resp = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(20000), headers: { 'cache-control': 'no-cache' } });
  if (!resp.ok) throw new Error('拉取更新清单失败 HTTP ' + resp.status);
  let m;
  try { m = await resp.json(); } catch { throw new Error('更新清单不是有效的 JSON'); }
  if (!m || !m.version || !m.url) throw new Error('更新清单缺少 version / url 字段');
  validUpdateUrl(String(m.url));
  const latestVersion = String(m.version).replace(/^v/i, '');
  return {
    ok: true, currentVersion: APP_VERSION, latestVersion,
    hasUpdate: cmpVersion(latestVersion, APP_VERSION) > 0,
    url: String(m.url), notes: String(m.notes || ''), manifestUrl: String(manifestUrl),
  };
}
function panelAuthed(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/panel=([^;]+)/);
  const v = (req.headers['x-panel-token'] || (m && m[1]) || '');
  return v === crypto.createHmac('sha256', TOKEN_SECRET).update('panel').digest('hex').slice(0, 32);
}
async function panelApi(req, res, url, pathname) {
  if (pathname === '/api/panel/login' && req.method === 'POST') {
    const body = await readBody(req);
    if (String(body.password||'').trim() !== panelPassword) return sendJson(res, 401, { error: 'bad password' });
    const v = crypto.createHmac('sha256', TOKEN_SECRET).update('panel').digest('hex').slice(0, 32);
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `panel=${v}; Path=/; HttpOnly; SameSite=Lax` });
    return res.end(JSON.stringify({ ok: true, token: v }));
  }
  if (!panelAuthed(req)) return sendJson(res, 401, { error: 'unauthorized' });
  if (pathname === '/api/panel/state') {
    const base = (req.headers['x-forwarded-proto'] || 'http') + '://' + req.headers.host;
    return sendJson(res, 200, {
      overview: {
        version: APP_VERSION, startedAt, uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        moduleCount: Object.keys(modules).length,
        enabledModules: Object.keys(modules).filter(id => config.modules[id]?.enabled !== false).length,
        libraryCount: LIBRARIES.length, itemCount: Object.keys(registry).length,
        cacheCount: cache.size, userCount: config.users.length,
        updateManifestUrl: config.updateManifestUrl || DEFAULT_UPDATE_MANIFEST_URL,
        interfaces: [
          { name: 'Emby', url: base, desc: '音乐 / 有声书 / 播客库' },
          { name: 'Navidrome Subsonic', url: base, desc: 'Rex 音乐原生界面' },
          { name: 'Audiobookshelf', url: base, desc: '有声书 / 播客原生界面' },
          { name: '管理台', url: base + '/panel', desc: '本页面' },
        ],
      },
      logs: reqLog.slice(-100).reverse(),
      resolveLog: resolveLog.slice().reverse(),
      users: config.users.map(u => ({ id: u.id, name: u.name })),
      modules: Object.entries(modules).map(([id, mod]) => ({
        id, title: mod.metadata.title, version: mod.metadata.version, icon: moduleIcon(id), contentType: mod.metadata.contentType || '',
        enabled: config.modules[id]?.enabled !== false,
        globalParams: (mod.metadata.globalParams || []).map(p => ({
          name: p.name, title: p.title, type: p.type, description: p.description || '',
          enumOptions: p.enumOptions || null,
          sensitive: /cookie|token|password|secret/i.test(p.name),
          hasValue: !!(config.modules[id]?.globalParams?.[p.name]),
          value: /cookie|token|password|secret/i.test(p.name) ? '' : (config.modules[id]?.globalParams?.[p.name] ?? p.value ?? ''),
        })),
      })),
    });
  }
  if (pathname === '/api/panel/module' && req.method === 'POST') {
    const body = await readBody(req);
    const cfg = config.modules[body.id];
    if (!cfg || !modules[body.id]) return sendJson(res, 404, { error: 'module not found' });
    if (typeof body.enabled === 'boolean') cfg.enabled = body.enabled;
    if (body.globalParams) {
      for (const [k, v] of Object.entries(body.globalParams)) {
        if (v === '' && /cookie|token|password|secret/i.test(k)) continue; // 空=不改敏感项
        cfg.globalParams[k] = v;
      }
      modules[body.id].setGlobalParams(cfg.globalParams);
      cache.clear();
    }
    saveConfig();
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/panel/password' && req.method === 'POST') {
    const body = await readBody(req);
    if (String(body.current||'').trim() !== panelPassword) return sendJson(res, 401, { error: 'current password wrong' });
    if (!body.next || String(body.next).length < 4) return sendJson(res, 400, { error: 'new password too short' });
    panelPassword = String(body.next);
    config.panelPassword = panelPassword;
    fs.writeFileSync(path.join(DATA, 'panel-password.txt'), panelPassword + '\n', { mode: 0o600 });
    saveConfig();
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/panel/update-source' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const url = String(body.url || '').trim();
      if (url) validUpdateUrl(url, { manifest: true });
      config.updateManifestUrl = url || DEFAULT_UPDATE_MANIFEST_URL;
      saveConfig();
      return sendJson(res, 200, { ok: true, updateManifestUrl: config.updateManifestUrl });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
  }
  if (pathname === '/api/panel/check-update' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const given = String(body.manifestUrl || body.url || '').trim();
      if (given) { validUpdateUrl(given, { manifest: true }); config.updateManifestUrl = given; saveConfig(); }
      const manifestUrl = config.updateManifestUrl || DEFAULT_UPDATE_MANIFEST_URL;
      return sendJson(res, 200, await checkForUpdate(manifestUrl));
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
  }
  if (pathname === '/api/panel/update' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const files = await downloadUpdate(String(body.url || ''));
      // 备份当前 server.js
      const bakDir = path.join(DATA, 'backups');
      fs.mkdirSync(bakDir, { recursive: true });
      const bak = path.join(bakDir, 'server-' + new Date().toISOString().replace(/[:.]/g, '-') + '.js');
      fs.copyFileSync(path.join(ROOT, 'src', 'server.js'), bak);
      for (const f of files) {
        const dest = path.join(ROOT, f.name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest + '.tmp', f.data);
        fs.renameSync(dest + '.tmp', dest);
      }
      console.log('[rexemby] online update applied:', files.map(f => f.name).join(', '), 'backup:', bak);
      sendJson(res, 200, { ok: true, updated: files.map(f => f.name), restarting: true });
      setTimeout(() => process.exit(0), 600); // 容器 --restart unless-stopped 自动拉起新代码
      return;
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }
  if (pathname === '/api/panel/user' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.name || !body.password) return sendJson(res, 400, { error: 'name/password required' });
    const exist = config.users.find(u => u.name === body.name);
    if (exist) exist.password = body.password;
    else config.users.push({ id: 'user-' + sha(body.name).slice(0, 8), name: body.name, password: body.password });
    saveConfig();
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 404, { error: 'not found' });
}
function panelHtml() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RexEmby 管理台</title><style>
:root{--bg:#0a0a12;--panel:rgba(255,255,255,.045);--panel2:rgba(255,255,255,.07);--line:rgba(255,255,255,.09);--txt:#f2f2f8;--mut:#9a9ab0;--acc1:#7c5cff;--acc2:#3b82f6;--grad:linear-gradient(135deg,#7c5cff,#3b82f6);--ok:#34d399;--bad:#fb7185;--r:18px}
*{box-sizing:border-box}html,body{margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:var(--bg);color:var(--txt);min-height:100vh}
body::before{content:"";position:fixed;inset:0;background:radial-gradient(900px 500px at 85% -10%,rgba(124,92,255,.28),transparent 60%),radial-gradient(700px 500px at -10% 110%,rgba(59,130,246,.22),transparent 60%),radial-gradient(500px 300px at 50% 120%,rgba(236,72,153,.10),transparent 60%);pointer-events:none;z-index:0}
#app{position:relative;z-index:1}
.layout{display:flex;min-height:100vh}
aside{width:232px;flex:0 0 232px;position:sticky;top:0;height:100vh;padding:22px 16px;display:flex;flex-direction:column;gap:6px;background:rgba(13,13,24,.72);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border-right:1px solid var(--line)}
.logo{display:flex;align-items:center;gap:12px;padding:4px 8px 20px}
.logo .mark{width:44px;height:44px;border-radius:14px;background:var(--grad);display:flex;align-items:center;justify-content:center;box-shadow:0 8px 24px rgba(124,92,255,.45);flex:0 0 44px}
.logo b{font-size:19px;letter-spacing:.3px;display:block;line-height:1.15}
.logo span{font-size:12px;color:var(--mut)}
.navbtn{display:flex;align-items:center;gap:12px;width:100%;text-align:left;background:none;border:0;color:var(--mut);font-size:15px;padding:12px 14px;border-radius:13px;cursor:pointer;transition:.18s}
.navbtn svg{flex:0 0 20px}
.navbtn:hover{background:var(--panel2);color:var(--txt)}
.navbtn.on{background:linear-gradient(135deg,rgba(124,92,255,.32),rgba(59,130,246,.32));color:#fff;box-shadow:inset 0 0 0 1px rgba(255,255,255,.12),0 6px 18px rgba(124,92,255,.25)}
.sidefoot{margin-top:auto;padding:12px;border-radius:14px;background:var(--panel);border:1px solid var(--line);font-size:12px;color:var(--mut);line-height:1.7}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--ok);box-shadow:0 0 10px var(--ok);margin-right:6px;animation:pulse 2s infinite}
@keyframes pulse{50%{opacity:.45}}
.content{flex:1;min-width:0}
.topbar{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:14px;padding:16px 30px;background:rgba(10,10,18,.62);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border-bottom:1px solid var(--line)}
.topbar h2{margin:0;font-size:21px}
.topbar .sub{color:var(--mut);font-size:13px}
.topbar .sp{flex:1}
.pill{display:inline-flex;align-items:center;gap:7px;padding:7px 14px;border-radius:999px;background:var(--panel);border:1px solid var(--line);font-size:13px;color:var(--mut)}
.pill b{color:var(--txt)}
.refresh{background:var(--grad);color:#fff;border:0;border-radius:999px;padding:9px 18px;font-size:14px;cursor:pointer;box-shadow:0 6px 18px rgba(124,92,255,.4);transition:.18s}
.refresh:hover{transform:translateY(-1px);box-shadow:0 10px 24px rgba(124,92,255,.5)}
main{max-width:1180px;margin:0 auto;padding:26px 30px 60px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(168px,1fr));gap:16px;margin-bottom:20px}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:20px;backdrop-filter:blur(12px);transition:.18s}
.stat:hover{transform:translateY(-2px);background:var(--panel2);box-shadow:0 14px 34px rgba(0,0,0,.35)}
.stat .ic{width:42px;height:42px;border-radius:13px;display:flex;align-items:center;justify-content:center;margin-bottom:14px;color:#fff}
.stat b{font-size:27px;display:block;line-height:1.1;font-variant-numeric:tabular-nums}
.stat span{color:var(--mut);font-size:13px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:22px;margin:0 0 20px;backdrop-filter:blur(12px);box-shadow:0 10px 30px rgba(0,0,0,.22)}
.card h3{margin:0 0 6px;font-size:17px;display:flex;align-items:center;gap:10px}
.card h3 .bar{width:4px;height:18px;border-radius:4px;background:var(--grad)}
.card .hint{color:var(--mut);font-size:13px;margin:0 0 14px}
table{width:100%;border-collapse:collapse;font-size:14px}
th{text-align:left;color:var(--mut);font-weight:500;font-size:12px;letter-spacing:.6px;padding:10px 12px;border-bottom:1px solid var(--line)}
td{padding:12px;border-bottom:1px solid rgba(255,255,255,.05);word-break:break-all;vertical-align:middle}
tr:last-child td{border-bottom:0}
tbody tr{transition:.15s}tbody tr:hover{background:rgba(255,255,255,.035)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;color:#c4b5fd}
.ok{color:var(--ok)}.bad{color:var(--bad)}
.badge{display:inline-block;background:rgba(124,92,255,.18);border:1px solid rgba(124,92,255,.35);color:#c4b5fd;border-radius:999px;padding:2px 11px;font-size:12px;margin-right:6px}
.badge.gray{background:var(--panel2);border-color:var(--line);color:var(--mut)}
.badge.green{background:rgba(52,211,153,.14);border-color:rgba(52,211,153,.35);color:var(--ok)}
.badge.red{background:rgba(251,113,133,.12);border-color:rgba(251,113,133,.35);color:var(--bad)}
.mods{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:16px}
.mod{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:20px;backdrop-filter:blur(12px);transition:.18s;display:flex;flex-direction:column}
.mod:hover{transform:translateY(-2px);background:var(--panel2);box-shadow:0 16px 38px rgba(0,0,0,.35)}
.modhead{display:flex;align-items:center;gap:14px;margin-bottom:12px}
.modicon{width:54px;height:54px;border-radius:16px;flex:0 0 54px;object-fit:cover;background:var(--grad);display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:700;color:#fff;box-shadow:0 8px 20px rgba(0,0,0,.35)}
.modhead .tt{min-width:0;flex:1}
.modhead .tt b{font-size:16px;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.modhead .tt span{color:var(--mut);font-size:12px}
.switch{position:relative;width:50px;height:28px;flex:0 0 50px;cursor:pointer}
.switch input{opacity:0;width:0;height:0;position:absolute}
.switch i{position:absolute;inset:0;border-radius:999px;background:rgba(255,255,255,.14);transition:.2s}
.switch i::after{content:"";position:absolute;width:22px;height:22px;border-radius:50%;background:#fff;top:3px;left:3px;transition:.2s;box-shadow:0 2px 8px rgba(0,0,0,.4)}
.switch input:checked+i{background:var(--grad);box-shadow:0 4px 14px rgba(124,92,255,.45)}
.switch input:checked+i::after{left:25px}
details{margin-top:6px}
summary{cursor:pointer;color:#a5b4fc;font-size:13.5px;padding:6px 0;list-style:none}
summary::-webkit-details-marker{display:none}
summary::before{content:"▸ ";transition:.2s}
details[open] summary::before{content:"▾ "}
label.fl{display:block;font-size:13px;color:var(--mut);margin:12px 0 6px}
input[type=text],input[type=password],select{width:100%;background:rgba(0,0,0,.32);color:var(--txt);border:1px solid var(--line);border-radius:12px;padding:11px 14px;font-size:14px;outline:none;transition:.18s}
input:focus,select:focus{border-color:var(--acc1);box-shadow:0 0 0 3px rgba(124,92,255,.25)}
small.d{color:var(--mut);font-size:12px;display:block;margin-top:5px;line-height:1.6}
button.act{background:var(--grad);color:#fff;border:0;border-radius:12px;padding:11px 24px;font-size:14.5px;cursor:pointer;margin-top:16px;box-shadow:0 8px 20px rgba(124,92,255,.38);transition:.18s}
button.act:hover{transform:translateY(-1px);box-shadow:0 12px 26px rgba(124,92,255,.5)}
.two{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.users{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:8px}
.userchip{display:flex;align-items:center;gap:9px;background:var(--panel2);border:1px solid var(--line);border-radius:999px;padding:6px 16px 6px 7px;font-size:14px}
.userchip .av{width:28px;height:28px;border-radius:50%;background:var(--grad);display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;color:#fff}
.loginwrap{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
.logincard{width:100%;max-width:400px;background:rgba(20,20,34,.78);border:1px solid var(--line);border-radius:26px;padding:38px 34px;backdrop-filter:blur(20px);box-shadow:0 30px 70px rgba(0,0,0,.5);text-align:center}
.logincard .mark{width:72px;height:72px;border-radius:22px;background:var(--grad);margin:0 auto 18px;display:flex;align-items:center;justify-content:center;box-shadow:0 16px 38px rgba(124,92,255,.5)}
.logincard h1{margin:0 0 6px;font-size:24px}
.logincard p{color:var(--mut);font-size:13.5px;margin:0 0 24px}
.logincard input{text-align:center;font-size:16px;padding:14px}
.logincard button{width:100%;padding:14px;font-size:16px;border-radius:14px}
.empty{color:var(--mut);font-size:14px;padding:26px 0;text-align:center;line-height:1.8}
.copy{cursor:pointer}.copy:hover{color:#fff}
@media(max-width:820px){
  .layout{flex-direction:column}
  aside{width:100%;flex:none;height:auto;position:sticky;top:0;z-index:6;flex-direction:row;align-items:center;padding:12px 14px;overflow-x:auto;gap:4px}
  .logo{padding:0 10px 0 0}.logo .mark{width:38px;height:38px;flex-basis:38px;border-radius:12px}
  .logo div:last-child{display:none}
  .navbtn{width:auto;padding:9px 13px;font-size:14px;white-space:nowrap}
  .navbtn svg{display:none}
  .sidefoot{display:none}
  .topbar{padding:14px 18px}.topbar .sub{display:none}
  main{padding:18px 16px 50px}
  .two{grid-template-columns:1fr}
  .mods{grid-template-columns:1fr}
  table{font-size:13px}td,th{padding:9px 8px}
}
</style></head><body>
<div id="app"><div class="loginwrap"><p style="color:var(--mut)">加载中…</p></div></div>
<script>
let S=null,tab='overview',UPD=null,UPDERR='';
async function api(p,m,b){const t=localStorage.getItem('panelToken')||'';const r=await fetch(p,{method:m||'GET',headers:{'content-type':'application/json','x-panel-token':t},body:b?JSON.stringify(b):undefined});if(r.status===401)throw 401;return r.json()}
const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');
const fmtUp=s=>s<3600?Math.floor(s/60)+' 分钟':s<86400?(s/3600).toFixed(1)+' 小时':(s/86400).toFixed(1)+' 天';
const ICONS={
overview:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="7" height="9" rx="2"/><rect x="14" y="3" width="7" height="5" rx="2"/><rect x="14" y="12" width="7" height="9" rx="2"/><rect x="3" y="16" width="7" height="5" rx="2"/></svg>',
modules:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2l9 5-9 5-9-5 9-5z"/><path d="M3 12l9 5 9-5"/><path d="M3 17l9 5 9-5"/></svg>',
users:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/></svg>',
logs:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1" fill="currentColor"/><circle cx="4" cy="12" r="1" fill="currentColor"/><circle cx="4" cy="18" r="1" fill="currentColor"/></svg>',
diag:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>',
update:'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg>'};
const TABS=[['overview','概览','服务状态与接口地址'],['modules','模块管理','启停模块与填写参数'],['users','账号','面板密码与播放账号'],['logs','日志','最近 100 条请求'],['diag','播放诊断','取址耗时与成功率'],['update','在线更新','检查新版本，一键升级']];
const PLAY='<svg width="46%" height="46%" viewBox="0 0 24 24" fill="#fff"><path d="M8 5.5v13l11-6.5z"/></svg>';
const GRADS=['linear-gradient(135deg,#7c5cff,#3b82f6)','linear-gradient(135deg,#ec4899,#8b5cf6)','linear-gradient(135deg,#06b6d4,#3b82f6)','linear-gradient(135deg,#f59e0b,#ef4444)','linear-gradient(135deg,#10b981,#06b6d4)','linear-gradient(135deg,#8b5cf6,#ec4899)'];
function stat(ic,grad,val,label){return '<div class="stat"><div class="ic" style="background:'+grad+'">'+ic+'</div><b>'+val+'</b><span>'+label+'</span></div>'}
function modIcon(m,i){
  const letter=esc((m.title||'?').replace(/^xn·/,'').slice(0,1));
  if(m.icon)return '<img class="modicon" src="'+esc(m.icon)+'" onerror="this.outerHTML=\\'<div class=modicon style=&quot;background:'+GRADS[i%6]+'&quot;>'+letter+'</div>\\'">';
  return '<div class="modicon" style="background:'+GRADS[i%6]+'">'+letter+'</div>';
}
async function render(){
  try{S=await api('/api/panel/state')}catch(e){
    document.getElementById('app').innerHTML='<div class="loginwrap"><div class="logincard"><div class="mark">'+PLAY+'</div><h1>RexEmby 管理台</h1><p>音乐 · 有声书 · 播客</p><input id="pw" type="password" placeholder="面板密码" onkeydown="if(event.key===\\'Enter\\')login()"><button class="act" onclick="login()">登 录</button></div></div>';
    const pw=document.getElementById('pw');if(pw)pw.focus();return}
  const o=S.overview,cur=TABS.find(t=>t[0]===tab);
  let h='<div class="layout"><aside>'
    +'<div class="logo"><div class="mark">'+PLAY+'</div><div><b>RexEmby</b><span>音乐 · 有声书 · 播客</span></div></div>'
    +TABS.map(t=>'<button class="navbtn'+(tab===t[0]?' on':'')+'" onclick="tab=\\''+t[0]+'\\';render()">'+ICONS[t[0]]+t[1]+'</button>').join('')
    +'<div class="sidefoot"><span class="dot"></span>服务运行中<br>版本 v'+esc(o.version||'?')+' · 已运行 '+fmtUp(o.uptimeSec)+'</div></aside>';
  h+='<div class="content"><div class="topbar"><div><h2>'+cur[1]+'</h2></div><span class="sub">'+cur[2]+'</span><div class="sp"></div>'
    +'<span class="pill"><span class="dot"></span><b>运行中</b> '+fmtUp(o.uptimeSec)+'</span>'
    +'<button class="refresh" onclick="render()">刷新</button></div><main>';
  if(tab==='overview'){
    h+='<div class="stats">'
      +stat(ICONS.modules,GRADS[0],o.enabledModules+' / '+o.moduleCount,'启用模块')
      +stat(ICONS.overview,GRADS[1],o.libraryCount,'媒体库')
      +stat(ICONS.logs,GRADS[2],o.itemCount,'已注册条目')
      +stat(ICONS.diag,GRADS[4],o.cacheCount,'缓存条目')
      +stat(ICONS.users,GRADS[3],o.userCount,'播放账号')
      +stat(ICONS.update,GRADS[5],'v'+esc(o.version||'?'),'当前版本')+'</div>';
    h+='<div class="card"><h3><span class="bar"></span>服务接口</h3><p class="hint">在 Rex 里添加资源库时填下面的地址（点地址可复制），账号在「账号」页管理。</p>'
      +'<table><thead><tr><th>协议</th><th>地址</th><th>说明</th></tr></thead><tbody>'
      +o.interfaces.map(i=>'<tr><td><b>'+esc(i.name)+'</b></td><td class="mono copy" title="点击复制" onclick="navigator.clipboard&&navigator.clipboard.writeText(\\''+esc(i.url)+'\\');this.style.color=\\'#34d399\\'">'+esc(i.url)+'</td><td style="color:var(--mut)">'+esc(i.desc)+'</td></tr>').join('')
      +'</tbody></table></div>';
    h+='<div class="card"><h3><span class="bar"></span>模块状态</h3><p class="hint">共 '+S.modules.length+' 个模块，启停与参数在「模块管理」里改。</p><div class="mods">'
      +S.modules.map((m,i)=>'<div class="mod"><div class="modhead">'+modIcon(m,i)+'<div class="tt"><b>'+esc(m.title)+'</b><span>'+esc(m.id)+'</span></div></div>'
        +'<div><span class="badge">v'+esc(m.version)+'</span><span class="badge gray">'+esc(m.contentType||'video')+'</span>'
        +(m.enabled?'<span class="badge green">启用中</span>':'<span class="badge red">已停用</span>')+'</div></div>').join('')
      +'</div></div>';
  }
  if(tab==='modules'){
    h+='<div class="mods">'+S.modules.map((mod,i)=>{
      let c='<div class="mod"><div class="modhead">'+modIcon(mod,i)+'<div class="tt"><b>'+esc(mod.title)+'</b><span>'+esc(mod.id)+' · v'+esc(mod.version)+'</span></div>'
        +'<label class="switch" title="启用 / 停用"><input type="checkbox" id="en-'+mod.id+'"'+(mod.enabled?' checked':'')+'><i></i></label></div>';
      c+='<div><span class="badge">'+esc(mod.contentType||'video')+'</span>'+(mod.enabled?'<span class="badge green">启用中</span>':'<span class="badge red">已停用</span>')+'</div>';
      if(mod.globalParams.length){
        c+='<details><summary>模块参数（'+mod.globalParams.length+' 项）</summary>';
        for(const p of mod.globalParams){
          c+='<label class="fl">'+esc(p.title)+' <span class="mono">'+esc(p.name)+'</span>'+(p.hasValue&&p.sensitive?' · 已设置，留空不改':'')+'</label>';
          if(p.enumOptions)c+='<select id="gp-'+mod.id+'-'+p.name+'">'+p.enumOptions.map(o=>'<option value="'+esc(o.value)+'"'+(o.value===p.value?' selected':'')+'>'+esc(o.title)+'</option>').join('')+'</select>';
          else c+='<input id="gp-'+mod.id+'-'+p.name+'" type="'+(p.sensitive?'password':'text')+'" value="'+esc(p.value||'')+'" placeholder="'+(p.sensitive&&p.hasValue?'••••••（已设置）':'')+'">';
          if(p.description)c+='<small class="d">'+esc(p.description)+'</small>';
        }
        c+='</details>';
      }
      c+='<div style="flex:1"></div><button class="act" onclick="saveModule(\\''+mod.id+'\\')">保存</button></div>';
      return c;
    }).join('')+'</div>';
  }
  if(tab==='users'){
    h+='<div class="two"><div class="card"><h3><span class="bar"></span>面板密码</h3><p class="hint">登录本管理台用的密码。</p>'
      +'<label class="fl">当前面板密码</label><input id="pc" type="password">'
      +'<label class="fl">新面板密码</label><input id="pn" type="password">'
      +'<button class="act" onclick="savePanelPw()">修改面板密码</button></div>'
      +'<div class="card"><h3><span class="bar"></span>播放账号</h3><p class="hint">Emby / Subsonic / Audiobookshelf 共用同一套账号。</p>'
      +'<div class="users">'+S.users.map(u=>'<span class="userchip"><span class="av">'+esc(u.name.slice(0,1).toUpperCase())+'</span>'+esc(u.name)+'</span>').join('')+'</div>'
      +'<label class="fl">用户名</label><input id="un" type="text">'
      +'<label class="fl">密码（新建或改密）</label><input id="up" type="password">'
      +'<button class="act" onclick="saveUser()">保存账号</button></div></div>';
  }
  if(tab==='logs'){
    h+='<div class="card"><h3><span class="bar"></span>最近请求</h3><p class="hint">客户端和播放器的接口调用记录，敏感参数已过滤。</p>'
      +(S.logs.length?'<table><thead><tr><th>时间</th><th>请求</th><th>状态</th><th>耗时</th></tr></thead><tbody>'
      +S.logs.map(l=>'<tr><td style="color:var(--mut);white-space:nowrap">'+new Date(l.at).toLocaleTimeString()+'</td><td class="mono">'+esc(l.method+' '+l.path)+'</td><td><span class="badge '+(l.status<400?'green':'red')+'">'+l.status+'</span></td><td style="white-space:nowrap">'+l.ms+' ms</td></tr>').join('')
      +'</tbody></table>':'<div class="empty">暂无请求记录</div>')+'</div>';
  }
  if(tab==='diag'){
    const rl=S.resolveLog||[];
    const ok=rl.filter(x=>x.ok),avg=ok.length?Math.round(ok.reduce((a,x)=>a+x.ms,0)/ok.length):0;
    h+='<div class="stats">'
      +stat(ICONS.diag,GRADS[0],rl.length,'最近取址次数')
      +stat(ICONS.update,GRADS[4],avg+' ms','成功平均耗时')
      +stat(ICONS.overview,GRADS[1],rl.length?(Math.round(ok.length/rl.length*100)+'%'):'—','取址成功率')
      +stat(ICONS.logs,GRADS[3],rl.length-ok.length,'失败次数')+'</div>';
    h+='<div class="card"><h3><span class="bar"></span>取址记录</h3><p class="hint">取址结果缓存 15 分钟，打开专辑会预热前几首，命中缓存时出声最快。</p>'
      +(rl.length?'<table><thead><tr><th>时间</th><th>曲目</th><th>模块</th><th>容器</th><th>耗时</th><th>结果</th></tr></thead><tbody>'
      +rl.map(x=>'<tr><td style="color:var(--mut);white-space:nowrap">'+new Date(x.at).toLocaleTimeString()+'</td><td>'+esc(x.title)+'</td><td class="mono">'+esc(x.moduleId)+'</td><td>'+esc(x.container)+'</td><td style="white-space:nowrap">'+x.ms+' ms</td><td><span class="badge '+(x.ok?'green':'red')+'">'+(x.ok?'成功':'失败')+'</span></td></tr>').join('')
      +'</tbody></table>':'<div class="empty">暂无记录<br>播放一首歌后这里会显示取址耗时</div>')+'</div>';
  }
  if(tab==='update'){
    h+='<div class="card" style="max-width:640px"><h3><span class="bar"></span>在线更新</h3>'
      +'<p class="hint">当前版本 <span class="badge">v'+esc(o.version||'?')+'</span></p>'
      +'<button class="act" style="font-size:17px;padding:15px 34px" onclick="checkUpdate()">检查更新</button>';
    if(UPDERR)h+='<p style="color:var(--bad);margin:16px 0 0">'+esc(UPDERR)+'</p>';
    if(UPD){
      if(UPD.hasUpdate){
        h+='<div style="margin-top:20px;padding:18px;border:1px solid var(--line);border-radius:14px;background:var(--panel2)">'
          +'<p style="margin:0 0 6px;font-size:17px"><b>发现新版本 v'+esc(UPD.latestVersion)+'</b></p>'
          +(UPD.notes?'<p class="hint" style="white-space:pre-wrap;margin:0 0 14px">'+esc(UPD.notes)+'</p>':'')
          +'<button class="act" style="font-size:16px;padding:13px 30px" onclick="doUpdateUrl(UPD.url)">立即更新到 v'+esc(UPD.latestVersion)+'</button></div>';
      }else{
        h+='<p style="color:var(--ok);margin:16px 0 0">已是最新版本（v'+esc(UPD.latestVersion)+'）</p>';
      }
    }
    h+='<label class="fl" style="margin-top:24px">更新源地址（update.json 清单）</label>'
      +'<input id="manifesturl" type="text" value="'+esc(o.updateManifestUrl||'')+'" placeholder="https://raw.githubusercontent.com/shanelIlIlI/rexemby/main/update.json">'
      +'<button class="act" onclick="saveUpdateSource()">保存更新源</button>'
      +'<small class="d">项目放上 GitHub 后，地址已填好；检查更新会拉这份清单比对版本。</small>'
      +'<details style="margin-top:18px"><summary>高级选项：手动填更新包地址</summary>'
      +'<label class="fl">更新包地址（https 的 tar.gz，内含 src/、modules/）</label>'
      +'<input id="updurl" type="text" placeholder="https://.../rexemby-update.tgz">'
      +'<button class="act" onclick="doUpdate()">下载并更新</button></details>'
      +'<small class="d" style="margin-top:14px">更新会自动备份旧版 server.js 到 data/backups，完成后服务自动重启，约十几秒恢复。不要关页面，等提示。</small></div>';
  }
  document.getElementById('app').innerHTML=h+'</main></div></div>';
}
async function login(){try{const r=await api('/api/panel/login','POST',{password:document.getElementById('pw').value.trim()});if(r.token)localStorage.setItem('panelToken',r.token);render()}catch(e){alert('登录失败：密码不对')}}
async function savePanelPw(){try{await api('/api/panel/password','POST',{current:document.getElementById('pc').value,next:document.getElementById('pn').value});alert('面板密码已修改')}catch(e){alert('修改失败：当前密码不对或新密码太短')}}
async function saveUser(){await api('/api/panel/user','POST',{name:document.getElementById('un').value,password:document.getElementById('up').value});alert('已保存');render()}
async function saveModule(id){const mod=S.modules.find(m=>m.id===id);const gp={};
  for(const p of mod.globalParams){const el=document.getElementById('gp-'+id+'-'+p.name);gp[p.name]=el?el.value:(p.value||'')}
  await api('/api/panel/module','POST',{id,enabled:document.getElementById('en-'+id).checked,globalParams:gp});alert('已保存');render()}
async function checkUpdate(){UPD=null;UPDERR='';const el=document.getElementById('manifesturl');try{const r=await api('/api/panel/check-update','POST',{manifestUrl:el?el.value.trim():''});if(r.error)UPDERR='检查失败：'+r.error;else UPD=r}catch(e){UPDERR='检查失败：连不上更新源'}render()}
async function saveUpdateSource(){const el=document.getElementById('manifesturl');try{const r=await api('/api/panel/update-source','POST',{url:el?el.value.trim():''});if(r.error)return alert('保存失败：'+r.error);alert('更新源已保存')}catch(e){alert('保存失败')}}
async function doUpdateUrl(url){if(!url)return alert('没有更新包地址');if(!confirm('确定更新？服务会重启十几秒'))return;try{const r=await api('/api/panel/update','POST',{url});if(r.error)return alert('更新失败：'+r.error);alert('已更新 '+r.updated.join('、')+'，服务重启中，十几秒后刷新页面')}catch(e){alert('更新请求失败，服务可能已在重启，稍等刷新')}}
async function doUpdate(){const url=document.getElementById('updurl').value.trim();if(!url)return alert('填更新包地址');doUpdateUrl(url)}
render();
</script></body></html>`;
}

server.listen(PORT, HOST, () => { console.log(`[rexemby] listening http://${HOST}:${PORT} panel at /panel`); setTimeout(() => prewarmEntryCovers(), 3000); });
