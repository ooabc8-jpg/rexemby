'use strict';
// 内存缓存核心（从 server.js 拆出）：条目 Map + 分类统计 + 过期清理。
// cached() 的取址预加载命中统计仍在 server.js，这里只管通用部分。
function createCache() {
  const cache = new Map();
  const inflight = new Map();
  const cacheStats = { hits: 0, misses: 0, byCat: {} };
  function pruneCache() { const now = Date.now(); for (const [k, v] of cache) if (v.exp && v.exp < now) cache.delete(k); }
  function cacheCat(key) {
    if (key.startsWith('res:')) return 'resource';
    if (key.startsWith('detail:')) return 'detail';
    if (key.startsWith('search:')) return 'search';
    if (key.startsWith('cover:')) return 'cover';
    return 'list';
  }
  function cacheStat(key, hit) {
    const c = cacheCat(key);
    cacheStats.byCat[c] ||= { hits: 0, misses: 0 };
    if (hit) { cacheStats.hits++; cacheStats.byCat[c].hits++; } else { cacheStats.misses++; cacheStats.byCat[c].misses++; }
  }
  return { cache, inflight, cacheStats, pruneCache, cacheCat, cacheStat };
}
module.exports = { createCache };
