'use strict';

/**
 * 题材池落盘缓存 —— 端侧化第 ⑤ 阶段。
 *
 * 文件：`theme-pools.json`（在 app.getPath('userData') 下）
 *   { version, at, boardMembersAt, boardsAt, stats, skipped, pools, sources }
 *
 * 为什么必须落盘：扩池是对 12.4 万行板块成分股做「种子共现」全表扫描，
 * 冷启动算一次约几百毫秒；但更关键的是**它依赖板块缓存**，
 * 而板块缓存由 `sector:refresh` 维护（TTL 24h）。落盘后：
 *   · 二次启动直接命中，不重算、不重拉；
 *   · 板块缓存换新（at 变了）自动失效重算，不会拿旧板块的成员算新池子。
 *
 * 三条铁律（与 sector-cache.js / hotpool-cache.js 一致）：
 *   1) 原子写：tmp + rename，写一半被杀掉也不会留下坏 JSON；
 *   2) 失败不假空：读失败 / 坏形状一律 {ok:false}，调用方必须重算，
 *      绝不返回空池子让上层以为「这个题材没有成分股」；
 *   3) 数值缺失一律 null：池子里没有的字段就是没有，不写 0 兜底。
 *
 * 目录解析直接复用 hotpool-cache.resolveCacheDir（显式 > NR_CACHE_DIR >
 * Electron userData > null），避免同一台机器上出现两套缓存目录规则。
 */

const fs = require('./storage').fs;
const hotpoolCache = require('./hotpool-cache');
const { normalizeCode } = require('./theme-expand');

const THEME_POOL_FILE = 'theme-pools.json';
const THEME_POOL_VERSION = 1;
/** 与 sector-members.json 的 TTL 对齐（24h）：板块成员一天换一次，池子跟着一天算一次。 */
const THEME_POOL_TTL_MS = 24 * 3600 * 1000;

/** 缓存目录：显式 > NR_CACHE_DIR > Electron userData > null（不落盘）。 */
function resolveThemeCacheDir(explicit) {
  return hotpoolCache.resolveCacheDir(explicit);
}

/**
 * 把内存里的 Map 池子序列化成 JSON 友好的对象。
 * @param {{stats:object, pools:Map, sources:Map, skipped:Array, boardMembersAt:number, boardsAt:number, now?:number}} arg
 */
function buildPoolPayload({ stats, pools, sources, skipped, boardMembersAt, boardsAt, now = Date.now() }) {
  const poolObj = {};
  for (const [id, list] of pools instanceof Map ? pools : []) {
    poolObj[id] = (list || []).map((s) => ({
      name: s.name || s.code,
      code: s.code,
      origin: s.origin || 'static',
      boardId: s.boardId || null,
      boardName: s.boardName || null,
    }));
  }
  const sourceObj = {};
  for (const [id, list] of sources instanceof Map ? sources : []) {
    sourceObj[id] = (list || []).map((b) => ({
      boardId: b.boardId,
      boardName: b.boardName,
      hit: b.hit,
      size: b.size,
      purity: b.purity,
      coverage: b.coverage,
      f1: b.f1,
    }));
  }
  return {
    version: THEME_POOL_VERSION,
    at: now,
    boardMembersAt: Number(boardMembersAt) || 0,
    boardsAt: Number(boardsAt) || 0,
    stats: stats || {},
    skipped: Array.isArray(skipped) ? skipped : [],
    pools: poolObj,
    sources: sourceObj,
  };
}

/**
 * 校验并「水合」缓存 payload：对象 → Map，顺手挡掉坏形状。
 * @returns {{ok:true, pools:Map, sources:Map, stats:object, skipped:Array}|{ok:false, code:string, error:Error}}
 */
function hydratePoolPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, code: 'CACHE_BAD_SHAPE', error: new Error('theme-pools.json 不是对象') };
  }
  if (payload.version !== THEME_POOL_VERSION) {
    return { ok: false, code: 'CACHE_VERSION', error: new Error(`theme-pools.json 版本 ${payload.version} ≠ ${THEME_POOL_VERSION}`) };
  }
  if (!payload.pools || typeof payload.pools !== 'object' || !payload.sources || typeof payload.sources !== 'object') {
    return { ok: false, code: 'CACHE_BAD_SHAPE', error: new Error('theme-pools.json 缺 pools/sources') };
  }
  const pools = new Map();
  for (const [id, list] of Object.entries(payload.pools)) {
    if (!Array.isArray(list)) {
      return { ok: false, code: 'CACHE_BAD_SHAPE', error: new Error(`题材 ${id} 的池子不是数组`) };
    }
    const clean = [];
    for (const s of list) {
      const code = normalizeCode(s && s.code);
      if (!code) continue; // 坏行丢掉，不整份缓存作废
      clean.push({
        name: String(s.name || code),
        code,
        origin: s.origin === 'board' ? 'board' : 'static',
        boardId: s.boardId || null,
        boardName: s.boardName || null,
      });
    }
    pools.set(id, clean);
  }
  const sources = new Map();
  for (const [id, list] of Object.entries(payload.sources)) {
    sources.set(id, Array.isArray(list) ? list.filter((b) => b && b.boardId) : []);
  }
  return {
    ok: true,
    pools,
    sources,
    stats: payload.stats && typeof payload.stats === 'object' ? payload.stats : {},
    skipped: Array.isArray(payload.skipped) ? payload.skipped : [],
  };
}

/**
 * 读池缓存。**不抛**。
 * @returns {{ok:true, payload:object, at:number, ageMs:number, stale:boolean}|{ok:false, code:string, error:Error, at?:number}}
 */
function readThemePoolCache(file, { ttlMs = THEME_POOL_TTL_MS, now = Date.now() } = {}) {
  if (!file) return { ok: false, code: 'NO_CACHE_PATH', error: new Error('没有配置缓存目录（NR_CACHE_DIR / userData）') };
  const r = hotpoolCache.readJsonFile(file);
  if (!r.ok) return { ok: false, code: r.error === 'ENOENT' ? 'CACHE_MISSING' : 'CACHE_READ_FAILED', error: new Error(r.error) };
  const at = Number(r.value && r.value.at) || 0;
  const ageMs = at ? now - at : Infinity;
  const stale = ttlMs > 0 && ageMs >= ttlMs;
  if (stale) {
    return {
      ok: false,
      code: 'CACHE_STALE',
      error: new Error(`theme-pools.json 已过期（${Math.round(ageMs / 3600_000)}h）`),
      at,
      ageMs,
      stale: true,
    };
  }
  const h = hydratePoolPayload(r.value);
  if (!h.ok) return { ok: false, code: h.code, error: h.error, at, ageMs };
  return { ok: true, payload: r.value, pools: h.pools, sources: h.sources, stats: h.stats, skipped: h.skipped, at, ageMs, stale: false, bytes: r.bytes };
}

/**
 * 写池缓存。**不抛**：磁盘满 / 目录不可写都返回 {ok:false,error}，
 * 调用方照常用内存里的池子（只是这次启动不享受落盘加速）。
 * @returns {{ok:true, bytes:number}|{ok:false, error:Error}}
 */
function writeThemePoolCache(file, payload) {
  try {
    const ok = hotpoolCache.atomicWriteJson(file, payload);
    if (!ok) return { ok: false, error: new Error('没有配置缓存目录（NR_CACHE_DIR / userData），本次不落盘') };
    let bytes = 0;
    try { bytes = fs.statSync(file).size; } catch { /*  stat 不到就用 0，不影响主流程 */ }
    return { ok: true, bytes };
  } catch (e) {
    return { ok: false, error: e };
  }
}

/** 缓存文件状态（探针用，便于断言「二次读命中」）。 */
function themePoolCacheInfo(file) {
  return hotpoolCache.cacheFileInfo(file);
}

module.exports = {
  THEME_POOL_FILE,
  THEME_POOL_VERSION,
  THEME_POOL_TTL_MS,
  resolveThemeCacheDir,
  buildPoolPayload,
  hydratePoolPayload,
  readThemePoolCache,
  writeThemePoolCache,
  themePoolCacheInfo,
};
