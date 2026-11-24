'use strict';

/**
 * 板块数据落盘缓存 —— 端侧化第 ②a 阶段。
 *
 * 文件（全部在 app.getPath('userData') 下）：
 *   sector-boards.json    板块字典（A5），TTL 24h
 *   sector-members.json   板块成分股（A4），TTL 24h
 *
 * 三条铁律（与线上 core/sectors/tencent-members.js 一致）：
 *   1) 原子写：tmp + rename。写一半被杀掉也不会留下坏 JSON，旧缓存始终可用。
 *   2) 体积守卫：超过上限直接报错、**不写**（绝不写半个文件），也不把超限文件读进来。
 *      成分股另有一层「裁剪」：单板块最多 maxMembersPerSector 只，避免某个异常板块
 *      把文件撑爆。
 *   3) 失败不假空：读失败/写失败都返回 {ok:false, error}，调用方必须当作「没有缓存」，
 *      走网络；绝不能返回 {rows:[]} 让上层以为「这个市场没有板块」。
 */

const fs = require('./storage').fs;
const path = require('./storage').path;

const BOARDS_FILE = 'sector-boards.json';
const MEMBERS_FILE = 'sector-members.json';

const BOARDS_TTL_MS = 24 * 3600 * 1000;
const MEMBERS_TTL_MS = 24 * 3600 * 1000;

const VERSION = 1;
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_MEMBERS_PER_SECTOR = 2000;
const DEFAULT_MAX_SECTORS = 2000;

function nowMs() {
  return Date.now();
}

/** 原子写。返回 {ok:true, bytes} 或 {ok:false, error}。 */
function writeJsonAtomic(file, obj, { maxBytes = DEFAULT_MAX_BYTES, logger } = {}) {
  let body;
  try {
    body = JSON.stringify(obj);
  } catch (e) {
    return { ok: false, error: e, code: 'SERIALIZE_FAILED' };
  }
  const bytes = require('./storage').byteLength(body);
  if (bytes > maxBytes) {
    const err = new Error(`体积 ${bytes}B 超上限 ${maxBytes}B，拒绝写入（保留旧缓存）`);
    err.code = 'CACHE_TOO_LARGE';
    return { ok: false, error: err, code: err.code, bytes };
  }
  const tmp = `${file}.tmp-${process.pid}-${nowMs()}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, bytes };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    logger?.('warn', `写缓存 ${file} 失败：${e?.message || e}`);
    return { ok: false, error: e, code: e?.code || 'CACHE_WRITE_FAILED' };
  }
}

/**
 * 读缓存。返回 {ok:true, at, payload, bytes} 或 {ok:false, error}。
 * 体积超限视为不可用（返回 ok:false），不 JSON.parse 一个巨型文件。
 */
function readJsonCache(file, { maxBytes = DEFAULT_MAX_BYTES, logger } = {}) {
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: false, error: e, code: 'CACHE_MISSING' };
    return { ok: false, error: e, code: e?.code || 'CACHE_STAT_FAILED' };
  }
  if (st.size > maxBytes) {
    const err = new Error(`缓存 ${path.basename(file)} 体积 ${st.size}B 超上限 ${maxBytes}B，忽略`);
    err.code = 'CACHE_TOO_LARGE';
    logger?.('warn', err.message);
    return { ok: false, error: err, code: err.code, bytes: st.size };
  }
  try {
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ok: true, at: Number(payload?.at) || 0, payload, bytes: st.size };
  } catch (e) {
    logger?.('warn', `读缓存 ${file} 失败：${e?.message || e}`);
    return { ok: false, error: e, code: e?.code || 'CACHE_READ_FAILED', bytes: st.size };
  }
}

/**
 * 裁剪成分股：单板块最多 maxMembersPerSector 只，板块数最多 maxSectors。
 * 模块级函数（不依赖 this），返回 {compact, droppedSectors, droppedMembers}。
 */
function compactMembers(bySector, maxMembersPerSector, maxSectors) {
  const compact = {};
  let droppedSectors = 0;
  let droppedMembers = 0;
  let n = 0;
  for (const [sectorId, codes] of Object.entries(bySector || {})) {
    if (n >= maxSectors) { droppedSectors += 1; droppedMembers += codes.length; continue; }
    n += 1;
    const limited = codes.slice(0, maxMembersPerSector);
    droppedMembers += codes.length - limited.length;
    const obj = {};
    for (const c of limited) obj[c.code] = c.name;
    compact[sectorId] = obj;
  }
  return { compact, droppedSectors, droppedMembers };
}

function createSectorCache(options = {}) {
  const dir = options.dir || process.cwd();
  const logger = options.logger || (() => {});
  const maxBytes = Number(options.maxBytes) || DEFAULT_MAX_BYTES;
  const maxMembersPerSector = Number(options.maxMembersPerSector) || DEFAULT_MAX_MEMBERS_PER_SECTOR;
  const maxSectors = Number(options.maxSectors) || DEFAULT_MAX_SECTORS;

  const boardsPath = path.join(dir, BOARDS_FILE);
  const membersPath = path.join(dir, MEMBERS_FILE);

  return {
    dir,
    boardsPath,
    membersPath,
    BOARDS_TTL_MS,
    MEMBERS_TTL_MS,

    // ---------------- 板块字典 ----------------

    /**
     * 读字典缓存。payload 形状：{rows:[{sectorId,name,kind,level,prefix,listCode}]}
     * @returns {{ok:true, at:number, rows:object[], bytes:number}|{ok:false, error:Error, code:string}}
     */
    readBoards({ ttlMs = BOARDS_TTL_MS } = {}) {
      const r = readJsonCache(boardsPath, { maxBytes, logger });
      if (!r.ok) return r;
      const rows = Array.isArray(r.payload?.rows) ? r.payload.rows : null;
      if (!rows) {
        const err = new Error(`缓存 ${BOARDS_FILE} 缺少 rows 字段`);
        err.code = 'CACHE_BAD_SHAPE';
        return { ok: false, error: err, code: err.code, at: r.at };
      }
      if (ttlMs > 0 && nowMs() - r.at >= ttlMs) {
        const err = new Error(`缓存 ${BOARDS_FILE} 已过期（${Math.round((nowMs() - r.at) / 3600_000)}h）`);
        err.code = 'CACHE_STALE';
        return { ok: false, error: err, code: err.code, at: r.at, stale: true };
      }
      return { ok: true, at: r.at, rows, bytes: r.bytes };
    },

    /**
     * 写字典缓存。
     * @param {object[]} rows
     */
    writeBoards(rows) {
      return writeJsonAtomic(boardsPath, { version: VERSION, at: nowMs(), rows }, { maxBytes, logger });
    },

    // ---------------- 成分股 ----------------

    /**
     * 读成分股缓存。payload 形状：{rows:{sectorId:{code:name}}}
     */
    readMembers({ ttlMs = MEMBERS_TTL_MS } = {}) {
      const r = readJsonCache(membersPath, { maxBytes, logger });
      if (!r.ok) return r;
      const rows = r.payload?.rows && typeof r.payload.rows === 'object' ? r.payload.rows : null;
      if (!rows) {
        const err = new Error(`缓存 ${MEMBERS_FILE} 缺少 rows 字段`);
        err.code = 'CACHE_BAD_SHAPE';
        return { ok: false, error: err, code: err.code, at: r.at };
      }
      if (ttlMs > 0 && nowMs() - r.at >= ttlMs) {
        const err = new Error(`缓存 ${MEMBERS_FILE} 已过期（${Math.round((nowMs() - r.at) / 3600_000)}h）`);
        err.code = 'CACHE_STALE';
        return { ok: false, error: err, code: err.code, at: r.at, stale: true };
      }
      return { ok: true, at: r.at, rows, bytes: r.bytes };
    },

    /**
     * 写成分股缓存。
     * @param {Array<{sectorId:string, codes:Array<{code:string,name:string}>}>} bySectorRows
     */
    writeMembers(bySectorRows) {
      const bySector = {};
      let rows = 0;
      for (const r of bySectorRows || []) {
        bySector[r.sectorId] = r.codes;
        rows += r.codes.length;
      }
      const { compact, droppedSectors, droppedMembers } = compactMembers(bySector, maxMembersPerSector, maxSectors);
      // 文件形状：{version, at, count, rows:{sectorId:{code:name}}}
      const res = writeJsonAtomic(membersPath, { version: VERSION, at: nowMs(), count: rows, rows: compact }, { maxBytes, logger });
      return Object.assign(res, { sectors: Object.keys(compact).length, rows, droppedSectors, droppedMembers });
    },

    cacheInfo() {
      const stat = (f) => {
        try { return fs.statSync(f).size; } catch (_) { return null; }
      };
      return {
        dir,
        boardsPath,
        membersPath,
        boardsBytes: stat(boardsPath),
        membersBytes: stat(membersPath),
      };
    },
  };
}

module.exports = {
  createSectorCache,
  BOARDS_FILE,
  MEMBERS_FILE,
  BOARDS_TTL_MS,
  MEMBERS_TTL_MS,
  writeJsonAtomic,
  readJsonCache,
};
