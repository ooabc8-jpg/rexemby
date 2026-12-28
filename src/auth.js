'use strict';
// 密码哈希（scrypt）：面板密码与播放账号密码落盘只存哈希，不存明文。
// 旧配置里的明文密码启动时自动迁移为哈希（verifyPassword 兼容明文仅为迁移校验）。
// Subsonic 的 t+s token 鉴权（md5(密码+salt)）需要明文密码：另存一份
// AES-256-GCM 加密的密码（密钥由服务端 tokenSecret 派生，只在本机 config 里），
// 校验 t+s 时内存解密，不落明文。Rex 实际就用 t+s，停用会导致整排加载失败。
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
function secretKey(serverSecret) {
  return crypto.createHash('sha256').update('rexemby-subsonic:' + String(serverSecret || '')).digest();
}
function encryptSecret(pw, serverSecret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secretKey(serverSecret), iv);
  const enc = Buffer.concat([cipher.update(String(pw ?? ''), 'utf8'), cipher.final()]);
  return 'enc1$' + iv.toString('base64') + '$' + cipher.getAuthTag().toString('base64') + '$' + enc.toString('base64');
}
function decryptSecret(stored, serverSecret) {
  try {
    const [, ivB64, tagB64, encB64] = String(stored || '').split('$');
    const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey(serverSecret), Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(encB64, 'base64')), decipher.final()]).toString('utf8');
  } catch { return null; }
}
function verifySubsonicToken(t, salt, plainPw) {
  if (!t || salt == null || plainPw == null) return false;
  const expected = crypto.createHash('md5').update(String(plainPw) + String(salt)).digest('hex');
  const a = Buffer.from(String(t).toLowerCase()), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
module.exports = { isHashed, hashPassword, verifyPassword, encryptSecret, decryptSecret, verifySubsonicToken };
