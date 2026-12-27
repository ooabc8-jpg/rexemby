'use strict';
// 密码哈希（scrypt）：面板密码与播放账号密码落盘只存哈希，不存明文。
// 旧配置里的明文密码启动时自动迁移为哈希（verifyPassword 兼容明文仅为迁移校验）。
// 注意：Subsonic 的 t+s token 鉴权（md5(密码+salt)）需要明文密码，哈希后无法校验，
// 该方式已停用；客户端请用 p 明文/enc: 方式（Rex/Navidrome 常见客户端均支持）。
const crypto = require('node:crypto');

function isHashed(stored) { return typeof stored === 'string' && stored.startsWith('scrypt$'); }
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw ?? ''), salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  if (stored == null) return false;
  if (!isHashed(stored)) {
    const a = Buffer.from(String(pw ?? '')), b = Buffer.from(String(stored));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  try {
    const [, n, r, p, saltB64, hashB64] = stored.split('$');
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(String(pw ?? ''), Buffer.from(saltB64, 'base64'), expected.length,
      { N: Number(n) || 16384, r: Number(r) || 8, p: Number(p) || 1 });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}
module.exports = { isHashed, hashPassword, verifyPassword };
