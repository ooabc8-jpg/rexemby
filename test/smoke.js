'use strict';
// 轻量冒烟测试：隔离 data 起服务，查 /healthz 与 Emby/Subsonic/ABS 基础接口
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 18000 + Math.floor(Math.random() * 2000);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexemby-smoke-'));
const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, PANEL_PASSWORD: 'smoke-test' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
child.stdout.on('data', d => { log += d; });
child.stderr.on('data', d => { log += d; });

async function get(p, opts) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { signal: AbortSignal.timeout(10000), ...opts });
  return r;
}
async function main() {
  const deadline = Date.now() + 30000;
  let health = null;
  while (Date.now() < deadline) {
    try {
      const r = await get('/healthz');
      if (r.ok) { health = await r.json(); break; }
    } catch { /* 还没起来 */ }
    if (child.exitCode !== null) throw new Error('server exited early:\n' + log.slice(-2000));
    await new Promise(r => setTimeout(r, 500));
  }
  if (!health?.ok) throw new Error('healthz not ok:\n' + log.slice(-2000));
  console.log('healthz ok, version', health.version);

  const checks = [
    ['Emby /System/Info/Public', '/System/Info/Public'],
    ['Subsonic ping', '/rest/ping.view?u=admin&p=admin&f=json'],
    ['ABS /status', '/status'],
    ['panel', '/panel'],
  ];
  for (const [name, p] of checks) {
    const r = await get(p);
    if (r.status !== 200) throw new Error(`${name} -> HTTP ${r.status}`);
    await r.arrayBuffer();
    console.log(name, '200');
  }
  // SSRF 单元检查：内网/元数据地址必须被拦
  const { isPrivateIp } = require('../src/ssrf');
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fe80::1', 'fd00::1']) {
    if (!isPrivateIp(ip)) throw new Error('ssrf should block ' + ip);
  }
  if (isPrivateIp('8.8.8.8')) throw new Error('ssrf should allow 8.8.8.8');
  console.log('ssrf checks ok');
  console.log('smoke test passed');
}
main()
  .then(() => { child.kill('SIGTERM'); fs.rmSync(dataDir, { recursive: true, force: true }); process.exit(0); })
  .catch(e => { console.error(e.message); child.kill('SIGKILL'); fs.rmSync(dataDir, { recursive: true, force: true }); process.exit(1); });
