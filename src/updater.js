'use strict';
// 在线更新（从 server.js 拆出，学 FWEmby/FAKEMBY 的思路）：
// 下载 https tar.gz（可选 SHA256 校验，Release 附 SHA256SUMS）
// -> 只允许 src/、modules/ 下 .js，语法校验
// -> 更新前把将被覆盖的文件备份到 data/backups/update-<时间>/，只留 3 份
// -> 写 data/update-pending.json 后由调用方退出重启；
//    supervisor（src/supervisor.js）重启后轮询 /healthz，
//    新版起不来/版本不对就自动回滚备份并再重启。
// 没有 supervisor 时（旧容器命令 node src/server.js），server 启动早期
// 也会检查 pending：版本与目标不一致就回滚并退出靠容器 restart 拉起旧版。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const vm = require('node:vm');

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
async function downloadUpdate(urlStr, expectedSha256 = '') {
  const u = validUpdateUrl(urlStr);
  const resp = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(60000) });
  if (!resp.ok) throw new Error('下载失败 HTTP ' + resp.status);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > 20 * 1024 * 1024) throw new Error('更新包过大（>20MB）');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const want = String(expectedSha256 || '').trim().toLowerCase();
  if (want && want !== sha256) throw new Error('更新包 SHA256 校验失败，已拒绝');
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
  for (const f of files) {
    try { new vm.Script(f.data.toString('utf8'), { filename: f.name }); }
    catch (e) { throw new Error(f.name + ' 语法错误: ' + e.message); }
  }
  return { files, sha256 };
}
async function checkForUpdate(manifestUrl, currentVersion) {
  const u = validUpdateUrl(manifestUrl, { manifest: true });
  const resp = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(20000), headers: { 'cache-control': 'no-cache' } });
  if (!resp.ok) throw new Error('拉取更新清单失败 HTTP ' + resp.status);
  let m;
  try { m = await resp.json(); } catch { throw new Error('更新清单不是有效的 JSON'); }
  if (!m || !m.version || !m.url) throw new Error('更新清单缺少 version / url 字段');
  validUpdateUrl(String(m.url));
  const latestVersion = String(m.version).replace(/^v/i, '');
  return {
    ok: true, currentVersion, latestVersion,
    hasUpdate: cmpVersion(latestVersion, currentVersion) > 0,
    url: String(m.url), notes: String(m.notes || ''), manifestUrl: String(manifestUrl),
    sha256: /^[a-f0-9]{64}$/i.test(String(m.sha256 || '')) ? String(m.sha256).toLowerCase() : '',
  };
}
function pendingFile(dataDir) { return path.join(dataDir, 'update-pending.json'); }
function readPending(dataDir) {
  try { return JSON.parse(fs.readFileSync(pendingFile(dataDir), 'utf8')); } catch { return null; }
}
function clearPending(dataDir) { try { fs.unlinkSync(pendingFile(dataDir)); } catch { /* ignore */ } }
// 应用更新：先备份将被覆盖的现有文件（留 3 份），再逐个原子替换，最后写 pending
function applyUpdate(root, dataDir, files, targetVersion = '') {
  const bakRoot = path.join(dataDir, 'backups');
  fs.mkdirSync(bakRoot, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bakDir = path.join(bakRoot, 'update-' + stamp);
  fs.mkdirSync(bakDir, { recursive: true });
  const backed = [];
  for (const f of files) {
    const src = path.join(root, f.name);
    if (fs.existsSync(src)) {
      const dest = path.join(bakDir, f.name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      backed.push(f.name);
    }
  }
  fs.writeFileSync(path.join(bakDir, 'manifest.json'),
    JSON.stringify({ at: Date.now(), targetVersion, files: files.map(f => f.name), backed }, null, 2));
  // 只留最近 3 份更新备份
  const olds = fs.readdirSync(bakRoot).filter(n => n.startsWith('update-')).sort();
  while (olds.length > 3) fs.rmSync(path.join(bakRoot, olds.shift()), { recursive: true, force: true });
  for (const f of files) {
    const dest = path.join(root, f.name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest + '.tmp', f.data);
    fs.renameSync(dest + '.tmp', dest);
  }
  fs.writeFileSync(pendingFile(dataDir),
    JSON.stringify({ at: Date.now(), targetVersion, backupDir: bakDir, files: files.map(f => f.name) }, null, 2));
  return { backupDir: bakDir, updated: files.map(f => f.name) };
}
// 回滚 pending 指向的备份；备份里没有的文件（更新新增的）直接删掉
function rollbackPending(root, dataDir) {
  const pending = readPending(dataDir);
  if (!pending || !pending.backupDir) return false;
  for (const name of pending.files || []) {
    const bak = path.join(pending.backupDir, name);
    const dest = path.join(root, name);
    if (fs.existsSync(bak)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(bak, dest + '.tmp');
      fs.renameSync(dest + '.tmp', dest);
    } else {
      try { fs.unlinkSync(dest); } catch { /* ignore */ }
    }
  }
  clearPending(dataDir);
  return true;
}
module.exports = { cmpVersion, validUpdateUrl, downloadUpdate, checkForUpdate, applyUpdate, rollbackPending, readPending, clearPending };
