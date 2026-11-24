'use strict';

/**
 * 落盘缓存的共用件（原子写 / 读 JSON / 缓存目录解析）。
 *
 * 为什么单独一个文件：
 *   热点池、龙虎榜、情绪温度计三个模块都要「原子写 + 缓存命中」这一套，
 *   复制三遍必然出现「一个模块写了 tmp+rename、另一个直接 writeFileSync」的分裂。
 *   这里只放机制，不放任何业务字段。
 *
 * 缓存目录优先级（照 src/main/feed.js 的既有做法，探针里不落盘/落临时目录）：
 *   1. 显式传入的 cacheDir（接线时 main.js 传 app.getPath('userData')）；
 *   2. 环境变量 NR_CACHE_DIR（scripts/probe-*.cjs 用，指向临时目录）；
 *   3. Electron 的 app.getPath('userData')（在 Electron 主进程里直接 import 时）；
 *   4. 都没有 → null，表示**不落盘**（探针默认路径）。
 */

const fs = require('./storage').fs;
const path = require('./storage').path;

const NR_CACHE_DIR_ENV = 'NR_CACHE_DIR';

/**
 * 解析缓存目录。返回 null 表示不落盘（内存态）。
 * @param {string|null} [explicit]
 * @returns {string|null}
 */
function resolveCacheDir(explicit) {
  if (typeof explicit === 'string' && explicit) return explicit;
  const fromEnv = process.env[NR_CACHE_DIR_ENV];
  if (fromEnv) return fromEnv;
  try {
    // 惰性 require：探针里没有 Electron 的 app 对象，不能顶层 require。
    // eslint-disable-next-line global-require
    const electron = require('electron');
    const app = electron && electron.app;
    if (app && typeof app.getPath === 'function') return app.getPath('userData');
  } catch {
    /* 非 Electron 主进程（探针 / 单测）：静默落到 null */
  }
  return null;
}

function ensureDir(dir) {
  if (dir) fs.mkdirSync(dir, { recursive: true });
}

/**
 * 原子写 JSON：先写 `<file>.<pid>.<ts>.tmp` 再 rename。
 * 写一半被杀掉只会留下 .tmp，不会留下一个坏 JSON 让下次启动读崩。
 *
 * @returns {boolean} 是否真的写了（cacheDir 为 null 时返回 false）
 */
function atomicWriteJson(file, value) {
  if (!file) return false;
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const body = `${JSON.stringify(value, null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* 清理失败不影响主流程 */
    }
    throw e;
  }
}

/**
 * 读 JSON。**不抛**：文件不存在 / 坏 JSON 都返回 { ok:false }，
 * 由调用方决定是回源还是返回 null —— 绝不把坏缓存当成有效数据。
 */
function readJsonFile(file) {
  if (!file) return { ok: false, error: 'no-cache-path' };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { ok: false, error: e.code || e.message };
  }
  try {
    return { ok: true, value: JSON.parse(raw), bytes: require('./storage').byteLength(raw, 'utf8') };
  } catch (e) {
    return { ok: false, error: `bad-json: ${e.message}` };
  }
}

/** 缓存文件当前状态（探针用，便于断言「二次读命中」）。 */
function cacheFileInfo(file) {
  if (!file) return { path: null, exists: false, bytes: 0, at: null, ageMs: null };
  try {
    const st = fs.statSync(file);
    return { path: file, exists: true, bytes: st.size, at: st.mtimeMs, ageMs: Date.now() - st.mtimeMs };
  } catch (e) {
    return { path: file, exists: false, bytes: 0, at: null, ageMs: null, error: e.code || e.message };
  }
}

module.exports = {
  NR_CACHE_DIR_ENV,
  resolveCacheDir,
  ensureDir,
  atomicWriteJson,
  readJsonFile,
  cacheFileInfo,
};
