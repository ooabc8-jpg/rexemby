'use strict';
// SSRF 防护：代理封面/音频流/歌词等模块给出的 URL 前校验，
// 拦截内网/环回/链路本地（含云元数据 169.254.169.254）地址。
// 校验含 DNS 解析结果与每一跳重定向；DNS 重绑定（校验后解析变化）
// 无法靠预解析完全消除，如需更强隔离请把服务放在独立网络里。
// 自建源确实在内网时可设 ALLOW_PRIVATE_UPSTREAM=1 放行（不推荐公网部署时开）。
const dns = require('node:dns').promises;
const net = require('node:net');

function isPrivateIp(ip) {
  if (!ip) return true;
  let s = String(ip).trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (s.startsWith('::ffff:')) s = s.slice(7); // IPv4-mapped IPv6
  if (net.isIPv4(s)) {
    const [a, b] = s.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true; // 本网/私网/环回
    if (a === 169 && b === 254) return true; // 链路本地，含 169.254.169.254 元数据
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true; // 192.0.0.0/24 特殊用途
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 198 && (b === 18 || b === 19)) return true; // 基准测试网
    if (a >= 224) return true; // 组播/保留
    return false;
  }
  if (net.isIPv6(s)) {
    if (s === '::' || s === '::1') return true;
    const head = s.split(':')[0];
    const h = parseInt(head || '0', 16);
    if ((h & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
    if ((h & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
    if ((h & 0xff00) === 0xff00) return true; // 组播
    if (s.startsWith('64:ff9b:')) return true; // NAT64 嵌入地址不放行
    return false;
  }
  return true; // 解析不了的一律拦
}

const dnsCache = new Map(); // DNS校验缓存5分钟，流代理每跳不重复解析
async function assertPublicUrl(urlStr) {
  if (process.env.ALLOW_PRIVATE_UPSTREAM === '1') return new URL(urlStr);
  let u;
  try { u = new URL(urlStr); } catch { throw new Error('bad upstream url'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('upstream protocol not allowed');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('upstream host blocked (ssrf): ' + host);
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('upstream ip blocked (ssrf): ' + host);
    return u;
  }
  const cachedDns = dnsCache.get(host);
  if (cachedDns && Date.now() - cachedDns.at < 5 * 60 * 1000) return u;
  let addrs;
  try { addrs = await dns.lookup(host, { all: true, verbatim: true }); }
  catch (e) { throw new Error('upstream dns failed: ' + e.message); }
  if (!addrs.length) throw new Error('upstream dns empty: ' + host);
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new Error('upstream resolves to private ip (ssrf): ' + host);
  }
  dnsCache.set(host, { at: Date.now() });
  if (dnsCache.size > 500) dnsCache.delete(dnsCache.keys().next().value);
  return u;
}

// 带 SSRF 校验的 fetch：手动跟随重定向，每一跳都重新校验
async function safeFetch(urlStr, opts = {}, maxRedirects = 5) {
  let url = String(urlStr);
  for (let hop = 0; ; hop++) {
    await assertPublicUrl(url);
    const resp = await fetch(url, { ...opts, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(resp.status)) return resp;
    const loc = resp.headers.get('location');
    if (!loc || hop >= maxRedirects) return resp;
    try { await resp.body?.cancel(); } catch { /* ignore */ }
    url = new URL(loc, url).toString();
    if (resp.status === 303 && opts.method && opts.method !== 'GET' && opts.method !== 'HEAD') {
      opts = { ...opts, method: 'GET', body: undefined };
    }
  }
}

module.exports = { isPrivateIp, assertPublicUrl, safeFetch };
