'use strict';
// 独立更新/守护脚本：Docker/Compose 默认以它为入口拉起 server.js。
// 在线更新时 server 应用新文件、写 data/update-pending.json 后以退出码 75 退出，
// supervisor 重启它并轮询 /healthz（最多 60 秒）：
//   版本与目标一致 -> 更新成功，清 pending；
//   起不来/版本不对 -> 自动回滚更新前备份（留 3 份，见 updater.js）并再重启旧版。
// 普通崩溃也自动拉起（退避 2 秒），SIGTERM/SIGINT 转发给子进程。
const { spawn } = require('node:child_process');
const path = require('node:path');
const { readPending, clearPending, rollbackPending } = require('./updater');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const PORT = Number(process.env.PORT || 8097);
let child = null;
let stopping = false;
let rolledBackFor = 0; // 同一次 pending 只回滚一次，防死循环

async function pollHealth(targetVersion, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (stopping) return false;
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/healthz`, { signal: AbortSignal.timeout(3000) });
      if (r.ok) {
        const j = await r.json().catch(() => ({}));
        if (!targetVersion || j.version === targetVersion) return true;
      }
    } catch { /* 还没起来 */ }
    await new Promise(r => setTimeout(r, 2000));
  }
  return false;
}

function start() {
  child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { stdio: 'inherit', env: process.env });
  const pending = readPending(DATA);
  if (pending && pending.at !== rolledBackFor) {
    pollHealth(pending.targetVersion).then(ok => {
      if (stopping) return;
      if (ok) {
        console.log('[supervisor] update ok, version', pending.targetVersion || '(unknown)');
        clearPending(DATA);
      } else {
        console.error('[supervisor] new version unhealthy, rolling back');
        rolledBackFor = pending.at;
        rollbackPending(ROOT, DATA);
        if (child && !child.killed) child.kill('SIGTERM');
        // 子进程退出处理里会再拉起（此时已是回滚后的旧代码）
      }
    }).catch(() => {});
  }
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) process.exit(code ?? 0);
    const delay = code === 75 ? 300 : 2000; // 75 = 在线更新主动重启
    console.log(`[supervisor] server exited code=${code} signal=${signal || ''}, restart in ${delay}ms`);
    setTimeout(start, delay).unref?.();
    // 保持 supervisor 自身不退出
    setTimeout(() => {}, delay + 1000);
  });
}
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    stopping = true;
    if (child) child.kill(sig); else process.exit(0);
    setTimeout(() => process.exit(0), 6000).unref?.();
  });
}
start();
