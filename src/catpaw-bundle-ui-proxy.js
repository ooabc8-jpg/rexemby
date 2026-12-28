'use strict';
// CatPawOpen 整包「配置中心」反向代理（挂在 RexEmby 面板登录之后）：
//
//   /api/panel/catpaw-bundle/ui/...      → 127.0.0.1:<整包随机端口>/website/...
//   /api/panel/catpaw-bundle/full-config → 127.0.0.1:<整包随机端口>/full-config
//     （整包配置页前端有一处 Ut.default.get("/full-config")，所以单独留一个同前缀的只读别名）
//
// 设计要点：
//   - 鉴权由调用方（src/server.js 的 panelApi）在同一入口用 panelAuthed(req) 校验后再调用本模块，
//     本模块不自行放行任何请求；
//   - 上游只连调用方传入的 bundleState.port 的 127.0.0.1，绝不接受请求里带的 URL（零 SSRF 面）；
//   - 整包未配置 / 未运行 / 已停用一律返回 503 + 友好提示（浏览器要 HTML 就给 HTML，API 要 JSON 就给 JSON）；
//   - 请求体与普通响应流式转发（备份导出/恢复这类大响应/大上传不整包进内存）；只对 text/html 与 application/json
//     做前缀重写：整包 /website 前端把接口写成根绝对路径（baseURL:"/website"、"/website/quark/qrcode"、
//     window.open("/website/backup")、new URL("/website/pan123/...", location.origin) 等）以及 "/full-config"；
//   - 转发原始 Host / Origin / Referer / sec-fetch-* / X-CatPaw-Panel，让整包自带的同源 CSRF 校验照常生效；
//   - 请求头不把 RexEmby 的 panel Cookie / x-panel-token 带给整包；
//   - 响应 Set-Cookie 丢弃名为 panel 的 Cookie（绝不覆盖 RexEmby 面板会话），其余 Cookie 的 Path 收窄到代理前缀；
//   - Location 重定向头里的 /website 或 http://127.0.0.1:<port>/website 也重写到代理前缀；
//   - 30 秒上游空闲超时，超时返回 504，连不上返回 502。
const http = require('node:http');
const path = require('node:path');

const UI_PREFIX = '/api/panel/catpaw-bundle/ui';
const UI_FULL_CONFIG = '/api/panel/catpaw-bundle/full-config';
const UPSTREAM_HOST = '127.0.0.1';
const UPSTREAM_TIMEOUT_MS = 30000;
const MAX_REWRITE_BYTES = 8 * 1024 * 1024;
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const STRIP_REQ_HEADERS = new Set([
  ...HOP_BY_HOP, 'host', 'cookie', 'accept-encoding', 'content-length', 'x-panel-token', 'x-emby-token',
]);

function isCatpawUiProxyPath(pathname) {
  return pathname === UI_PREFIX || pathname.startsWith(UI_PREFIX + '/') || pathname === UI_FULL_CONFIG;
}

// 代理前缀 → 整包实际路径；任何试图用 .. / 反斜杠 / %2e 跳出 /website 的路径都返回 null
function mapTargetPath(pathname) {
  if (pathname === UI_FULL_CONFIG) return '/full-config';
  if (pathname === UI_PREFIX) return '/website';
  if (!pathname.startsWith(UI_PREFIX + '/')) return null;
  const rest = pathname.slice(UI_PREFIX.length);
  if (!rest || rest.includes('\\') || rest.includes('\0')) return null;
  let decoded = rest;
  try { decoded = decodeURIComponent(rest); } catch { return null; }
  if (decoded.includes('\\') || decoded.includes('\0')) return null;
  // 用解码后的路径检查目录穿越（%2e%2e 之类），实际转发保留原编码（中文文件名等）
  const norm = path.posix.normalize('/website' + decoded);
  if (norm !== '/website' && !norm.startsWith('/website/')) return null;
  return '/website' + rest;
}

function rewriteUiHtml(html) {
  return String(html)
    .split('/website').join(UI_PREFIX)
    .replace(/(["'`])\/full-config\1/g, (m, q) => q + UI_FULL_CONFIG + q);
}

// 把 JSON 里指向本机整包端口 / 当前主机 /website 的绝对地址改到代理前缀，其它内容原样保留
function rewriteJsonText(text, { origin, port }) {
  if (!text.includes('/website')) return text;
  let out = text;
  if (port) out = out.split(`http://127.0.0.1:${port}/website`).join(origin + UI_PREFIX);
  out = out.split(`${origin}/website`).join(origin + UI_PREFIX);
  return out;
}

function rewriteLocation(loc, { port }) {
  const s = String(loc || '');
  if (!s) return s;
  if (s === '/website' || s.startsWith('/website/') || s.startsWith('/website?')) return UI_PREFIX + s.slice('/website'.length);
  try {
    const u = new URL(s);
    const localHost = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
    if (localHost && String(u.port) === String(port) && (u.pathname === '/website' || u.pathname.startsWith('/website/'))) {
      return UI_PREFIX + u.pathname.slice('/website'.length) + u.search + u.hash;
    }
  } catch { /* 相对地址，原样返回 */ }
  return s;
}

function rewriteSetCookie(cookie) {
  const s = String(cookie || '');
  const m = /^\s*([^=;\s]+)=/.exec(s);
  if (!m) return null;
  // 绝不把可能覆盖 / 冒充 RexEmby 面板会话的 Cookie 转发给浏览器
  if (m[1] === 'panel' || m[1] === 'panelToken') return null;
  let out = s.replace(/;\s*domain=[^;]*/gi, '');
  if (/;\s*path=[^;]*/i.test(out)) out = out.replace(/;\s*path=[^;]*/i, '; Path=' + UI_PREFIX);
  else out += '; Path=' + UI_PREFIX;
  return out;
}

function transformResponseHeaders(upHeaders, { port }) {
  const out = {};
  for (const [k, v] of Object.entries(upHeaders)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) continue;
    if (lk === 'set-cookie') continue;
    if (lk === 'location') { out.location = rewriteLocation(v, { port }); continue; }
    out[lk] = v;
  }
  const sc = upHeaders['set-cookie'];
  if (sc) {
    const arr = (Array.isArray(sc) ? sc : [sc]).map(rewriteSetCookie).filter(Boolean);
    if (arr.length) out['set-cookie'] = arr;
  }
  return out;
}

function buildUpstreamHeaders(req) {
  const out = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    const lk = k.toLowerCase();
    if (STRIP_REQ_HEADERS.has(lk) || lk.startsWith('proxy-')) continue;
    out[lk] = v;
  }
  if (req.headers.host) out.host = req.headers.host;
  out['accept-encoding'] = 'identity';
  // 只把整包自己的 Cookie（如 catpaw_panel）带过去，RexEmby 的 panel 会话 Cookie 不带
  const cookies = String(req.headers.cookie || '').split(';').map(s => s.trim()).filter(Boolean)
    .filter(c => !/^panel=/i.test(c));
  if (cookies.length) out.cookie = cookies.join('; ');
  if (req.headers['content-length'] !== undefined) out['content-length'] = req.headers['content-length'];
  return out;
}

function wantsHtml(req) {
  return /text\/html/i.test(String(req.headers.accept || ''));
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sendFriendlyError(req, res, code, title, message) {
  if (res.headersSent) { try { res.destroy(); } catch { /* ignore */ } return; }
  const line = title + '：' + message;
  if (wantsHtml(req)) {
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>`
      + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#F2F2F7;color:#1C1C1E;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}'
      + '.box{max-width:420px;margin:20px;padding:28px 26px;background:#fff;border-radius:20px;box-shadow:0 1px 2px rgba(0,0,0,.06);text-align:center}'
      + 'h1{margin:0 0 10px;font-size:19px}p{margin:0 0 8px;color:#8E8E93;font-size:14px;line-height:1.7}'
      + 'a{display:inline-block;margin-top:14px;background:#007AFF;color:#fff;text-decoration:none;border-radius:12px;padding:10px 22px;font-size:14.5px}</style></head>'
      + `<body><div class="box"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p>请回到 RexEmby 面板「媒体库 → 猫源视频（CatPawOpen）→ 整包订阅」，订阅并启用整包后再打开配置中心。</p><a href="/panel">返回面板</a></div></body></html>`;
    const buf = Buffer.from(html, 'utf8');
    res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': buf.length, 'x-content-type-options': 'nosniff' });
    return res.end(buf);
  }
  const body = JSON.stringify({ ok: false, error: code === 503 ? 'catpaw_bundle_not_running' : 'catpaw_config_proxy_error', message: line });
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function unavailableReason(state) {
  if (!state.configured) return '还没有订阅猫源整包。';
  if (state.status === 'disabled') return '猫源整包已停用（总开关关闭）。';
  if (state.status === 'error') return '猫源整包启动异常' + (state.lastError ? '：' + String(state.lastError).slice(0, 200) : '。');
  if (state.status === 'updating' || state.status === 'starting') return '猫源整包正在更新 / 启动，稍等几秒再试。';
  return '猫源整包当前没有运行。';
}

function proxyCatpawBundleUi(req, res, url, pathname, opts = {}) {
  const state = opts.bundleState || {};
  if (!ALLOWED_METHODS.has(req.method)) {
    return sendFriendlyError(req, res, 405, '请求方法不支持', String(req.method || '') + ' 不能用于配置中心代理');
  }
  const targetPath = mapTargetPath(pathname);
  if (!targetPath) return sendFriendlyError(req, res, 400, '路径无效', '配置中心代理路径不合法');
  if (!state.running || !(Number(state.port) > 0)) {
    return sendFriendlyError(req, res, 503, '配置中心暂不可用', unavailableReason(state));
  }
  const port = Number(state.port);
  const host = String(req.headers.host || '127.0.0.1');
  const proto = String(req.headers['x-forwarded-proto'] || (req.socket && req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim() || 'http';
  const origin = proto + '://' + host;
  const headers = buildUpstreamHeaders(req);
  let upstreamReq;
  try {
    upstreamReq = http.request({
      host: UPSTREAM_HOST, port, method: req.method,
      path: targetPath + (url.search || ''), headers,
      // 不复用长连接：整包停用/更新时会关子进程，残留 keep-alive socket 会拖慢子进程退出
      agent: false,
    });
  } catch (e) {
    return sendFriendlyError(req, res, 502, '配置中心不可用', '无法连接猫源整包：' + String((e && e.message) || e).slice(0, 120));
  }
  let done = false;
  upstreamReq.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
    const err = new Error('upstream timeout');
    err.code = 'ETIMEDOUT';
    upstreamReq.destroy(err);
  });
  upstreamReq.on('response', (upRes) => {
    const status = upRes.statusCode || 502;
    const outHeaders = transformResponseHeaders(upRes.headers, { port });
    const ctype = String(upRes.headers['content-type'] || '');
    const isHtml = /^text\/html\b/i.test(ctype);
    const isJson = /^application\/json\b/i.test(ctype);
    const canRewrite = (isHtml || isJson) && !(req.method === 'HEAD') && !upRes.headers['content-encoding']
      && Number(upRes.headers['content-length'] || 0) <= MAX_REWRITE_BYTES;
    if (!canRewrite) {
      res.writeHead(status, outHeaders);
      upRes.pipe(res);
      upRes.on('end', () => { done = true; });
      upRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
      return;
    }
    // HTML / JSON：缓冲后重写 /website 与 /full-config 前缀；超过上限就退化为流式透传
    let chunks = [];
    let total = 0;
    let passthrough = false;
    upRes.on('data', (c) => {
      if (passthrough) return;
      total += c.length;
      if (total > MAX_REWRITE_BYTES) {
        passthrough = true;
        delete outHeaders['content-length'];
        res.writeHead(status, outHeaders);
        for (const ch of chunks) res.write(ch);
        chunks = null;
        res.write(c);
        upRes.pipe(res);
        return;
      }
      chunks.push(c);
    });
    upRes.on('end', () => {
      done = true;
      if (passthrough) return;
      const text = Buffer.concat(chunks, total).toString('utf8');
      const rewritten = isHtml ? rewriteUiHtml(text) : rewriteJsonText(text, { origin, port });
      const buf = Buffer.from(rewritten, 'utf8');
      delete outHeaders['content-length'];
      delete outHeaders.etag;
      outHeaders['content-length'] = buf.length;
      res.writeHead(status, outHeaders);
      res.end(buf);
    });
    upRes.on('error', () => { if (!passthrough) { try { res.destroy(); } catch { /* ignore */ } } });
  });
  upstreamReq.on('error', (e) => {
    if (done) return;
    if (res.headersSent) { try { res.destroy(); } catch { /* ignore */ } return; }
    const code = e && e.code === 'ETIMEDOUT' ? 504 : 502;
    const msg = e && e.code === 'ETIMEDOUT'
      ? `猫源整包配置中心 ${Math.round(UPSTREAM_TIMEOUT_MS / 1000)} 秒没有响应`
      : '连不上猫源整包配置中心（整包进程可能刚退出或正在更新）：' + String((e && e.message) || e).slice(0, 160);
    sendFriendlyError(req, res, code, code === 504 ? '配置中心响应超时' : '配置中心不可用', msg);
  });
  res.on('close', () => {
    if (!res.writableEnded) { try { upstreamReq.destroy(); } catch { /* ignore */ } }
  });
  req.on('aborted', () => { try { upstreamReq.destroy(); } catch { /* ignore */ } });
  const hasBody = req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined;
  if (hasBody) req.pipe(upstreamReq); else upstreamReq.end();
}

module.exports = {
  UI_PREFIX, UI_FULL_CONFIG, UPSTREAM_HOST, UPSTREAM_TIMEOUT_MS,
  isCatpawUiProxyPath, mapTargetPath, rewriteUiHtml, rewriteJsonText, rewriteLocation, rewriteSetCookie,
  transformResponseHeaders, buildUpstreamHeaders, proxyCatpawBundleUi,
};
