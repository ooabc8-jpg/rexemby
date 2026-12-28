'use strict';
// CatPawOpen 整包子进程运行器：由 src/catpaw-bundle.js 用 child_process.fork 拉起，只负责跑下载好的整包 index.js。
//
// 安全约束：
//   - 整包本身会监听 0.0.0.0:<随机端口>（Fastify）和 0.0.0.0:9321（内置弹幕服务）；
//   - 这里在加载整包之前把本进程的 net.Server.prototype.listen 全部强制改绑 127.0.0.1，
//     绝不把未鉴权的猫源端口暴露到局域网 / 公网；
//   - stdin/stdout/stderr 不继承主进程；IPC 只上报 listening / fatal，父进程通过 127.0.0.1 HTTP 调接口；
//   - 父进程退出（IPC disconnect）或收到 stop / SIGTERM / SIGINT 时调用整包 stop() 并退出，不留孤儿进程。
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const Module = require('node:module');

// 把任意 server.listen(...) 调用归一化成只绑定 127.0.0.1 的 options 形式
function normalizeListenArgs(args) {
  const rest = Array.from(args || []);
  let cb;
  if (rest.length && typeof rest[rest.length - 1] === 'function') cb = rest.pop();
  let opts;
  if (rest.length === 1 && rest[0] && typeof rest[0] === 'object') {
    opts = { ...rest[0] };
  } else if (typeof rest[0] === 'string' && !/^\d+$/.test(rest[0])) {
    // 整包不应该监听 Unix socket / 句柄路径
    throw new Error('catpaw bundle: unix socket / path listen is not allowed');
  } else {
    opts = {};
    if (rest[0] !== undefined) opts.port = rest[0];
    // rest[1] 原本是 host，直接丢弃，统一改成 127.0.0.1
    if (typeof rest[2] === 'number') opts.backlog = rest[2];
  }
  opts.host = '127.0.0.1';
  if (opts.port !== undefined) opts.port = Number(opts.port);
  if (!Number.isFinite(opts.port) && opts.port !== undefined) delete opts.port;
  return { opts, cb };
}

function patchListen(proto) {
  const target = proto || net.Server.prototype;
  if (target.listen && target.listen.__catpawLoopback) return;
  const orig = target.listen;
  const patched = function (...args) {
    const { opts, cb } = normalizeListenArgs(args);
    return cb ? orig.call(this, opts, cb) : orig.call(this, opts);
  };
  patched.__catpawLoopback = true;
  target.listen = patched;
}

let modRef = null;
let shuttingDown = false;

function send(msg) {
  try { if (process.send && process.connected) process.send(msg); } catch { /* parent gone */ }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  // 兜底硬退出：即使整包 stop() 卡住（例如有 keep-alive 连接），2 秒后也强制退出
  const hard = setTimeout(() => process.exit(code), 2000);
  (async () => {
    try { if (modRef && typeof modRef.stop === 'function') await modRef.stop(); } catch { /* ignore */ }
    clearTimeout(hard);
    process.exit(code);
  })();
}

function main() {
  const bundleDir = process.argv[2];
  if (!bundleDir) {
    send({ type: 'fatal', error: '缺少整包目录参数' });
    process.exit(2);
  }
  patchListen();
  globalThis.catDartServerPort = () => 0;
  globalThis.catServerFactory = (handler) => {
    const srv = http.createServer(handler);
    srv.on('listening', () => {
      let addr = null;
      try { addr = srv.address(); } catch { /* ignore */ }
      if (addr && typeof addr === 'object') {
        send({ type: 'listening', port: addr.port, host: addr.address, pid: process.pid });
      }
    });
    return srv;
  };

  process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'stop') shutdown(0);
  });
  process.on('disconnect', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  process.on('uncaughtException', (e) => {
    try { console.error('[catpaw-bundle-runner] uncaughtException:', (e && e.stack) || e); } catch { /* ignore */ }
    send({ type: 'fatal', error: 'uncaughtException: ' + String((e && e.message) || e).slice(0, 300) });
    setTimeout(() => process.exit(1), 50);
  });
  process.on('unhandledRejection', (e) => {
    try { console.error('[catpaw-bundle-runner] unhandledRejection:', (e && e.stack) || e); } catch { /* ignore */ }
  });

  (async () => {
    process.env.NODE_PATH = process.env.NODE_PATH || bundleDir;
    process.env.DEV_HTTP_PORT = process.env.DEV_HTTP_PORT || '0';
    process.env.CATPAW_CUSTOM_SPIDER_DIR = process.env.CATPAW_CUSTOM_SPIDER_DIR || path.join(bundleDir, 'custom-spiders');
    let mod;
    const indexPath = path.join(bundleDir, 'index.js');
    try {
      // CatPawOpen 默认没有传 Fastify pluginTimeout，Avvio 默认 10 秒。
      // 在 H618 等低算力 ARM 设备上加载 59+ 个插件需要 ~10-15 秒，会触发 FST_ERR_PLUGIN_TIMEOUT。
      // 仅在内存编译时注入 pluginTimeout:120000，不改动磁盘上的 index.js（保留 MD5 完整性）。
      const raw = fs.readFileSync(indexPath, 'utf8');
      if (raw.includes('serverFactory:catServerFactory,') && !raw.includes('pluginTimeout:')) {
        const patched = raw.replace('serverFactory:catServerFactory,', 'pluginTimeout:120000,serverFactory:catServerFactory,');
        const m = new Module(indexPath, module);
        m.filename = indexPath;
        m.paths = Module._nodeModulePaths(path.dirname(indexPath));
        m._compile(patched, indexPath);
        mod = m.exports;
      } else {
        mod = require(indexPath);
      }
    }
    catch (e) {
      send({ type: 'fatal', error: '加载整包失败：' + String((e && e.message) || e).slice(0, 300) });
      setTimeout(() => process.exit(1), 50);
      return;
    }
    modRef = mod;
    if (!mod || typeof mod.start !== 'function') {
      send({ type: 'fatal', error: '整包没有导出 start()，不是 CatPawOpen 整包' });
      setTimeout(() => process.exit(1), 50);
      return;
    }
    let cfg = {};
    try {
      const c = require(path.join(bundleDir, 'index.config.js'));
      cfg = (c && (c.default || c)) || {};
    } catch { cfg = {}; }
    try {
      const r = mod.start(cfg);
      if (r && typeof r.then === 'function') await r;
    } catch (e) {
      send({ type: 'fatal', error: 'start() 失败：' + String((e && e.message) || e).slice(0, 300) });
      setTimeout(() => process.exit(1), 50);
    }
  })();
}

if (require.main === module) main();

module.exports = { normalizeListenArgs, patchListen };
