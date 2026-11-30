'use strict';

/**
 * React Native 存储后端。
 *
 * 引擎里的缓存是同步 fs 调用，AsyncStorage 是异步的，所以这里做一层「内存镜像」：
 *   · 启动时把所有 nr: 前缀的 AsyncStorage 项读进内存（同步读从此命中内存）
 *   · 写操作同步落内存，再异步 flush 到 AsyncStorage（不阻塞 UI）
 *   · path 用纯字符串实现，不依赖 Node 的 path 模块
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import engineStorage from 'news-radar-engine/lib/storage';

const PREFIX = 'nr:';
const memory = new Map();
const pending = new Map();
let installed = false;
let flushTimer = null;

function virtualPath(file) {
  return PREFIX + String(file).replace(/\\/g, '/').replace(/^\/+/, '');
}

function readRaw(file) {
  return memory.has(file) ? memory.get(file) : undefined;
}

function writeRaw(file, body) {
  memory.set(file, String(body));
  pending.set(virtualPath(file), String(body));
  scheduleFlush();
}

let onFlushError = null;
function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    const batch = [...pending.entries()];
    pending.clear();
    Promise.all(batch.map(([k, v]) => AsyncStorage.setItem(k, v))).catch((e) => {
      if (onFlushError) onFlushError(e);
    });
  }, 250);
}

/**
 * 代码表随包打进来，但只在第一次搜索时塞进内存镜像。
 * 5.5 MB 的 JSON 同步解析放在启动路径上会明显拖慢首屏，按需加载即可。
 */
export function seedCodetables() {
  const files = {
    'stock_sh.json': () => require('news-radar-engine/resources/codetable/stock_sh.json'),
    'stock_sz.json': () => require('news-radar-engine/resources/codetable/stock_sz.json'),
    'stock_bj.json': () => require('news-radar-engine/resources/codetable/stock_bj.json'),
    'fund_cn.json': () => require('news-radar-engine/resources/codetable/fund_cn.json'),
    'stock_hk.json': () => require('news-radar-engine/resources/codetable/stock_hk.json'),
    'stock_us.json': () => require('news-radar-engine/resources/codetable/stock_us.json'),
    'index_cn.json': () => require('news-radar-engine/resources/codetable/index_cn.json'),
    'index_global.json': () => require('news-radar-engine/resources/codetable/index_global.json'),
    'futures_sh.json': () => require('news-radar-engine/resources/codetable/futures_sh.json'),
    'cache_us_cn_aliases.json': () => require('news-radar-engine/resources/codetable/cache_us_cn_aliases.json'),
    'codes_update_status.json': () => require('news-radar-engine/resources/codetable/codes_update_status.json'),
  };
  const virtualDir = '/codetable';
  // codetable.js 用 NR_CODETABLE_DIR 或 __dirname 拼路径；RN 里 __dirname 不可靠，
  // 所以启动时显式指定虚拟目录，和这里写入内存的路径保持一致。
  if (typeof process !== 'undefined' && process.env) {
    process.env.NR_CODETABLE_DIR = virtualDir;
  }
  for (const [name, load] of Object.entries(files)) {
    const full = `${virtualDir}/${name}`;
    if (memory.has(full)) continue;
    try {
      memory.set(full, JSON.stringify(load()));
    } catch {
      /* 单个代码表缺失不影响其它表 */
    }
  }
}

/**
 * 板块字典 / 成分股随包附带一份最近快照，首次安装时写进内存镜像。
 * 无 WESK token 的 APK 靠它做「题材排行」和风格分类，避免永远空屏。
 * 已有本地缓存时不覆盖（AsyncStorage 先读进内存，这里只补空缺）。
 */
export function seedSectorCache() {
  const files = {
    [`${CACHE_DIR}/sector-boards.json`]: () => require('news-radar-engine/resources/sector-cache/sector-boards.json'),
    [`${CACHE_DIR}/sector-members.json`]: () => require('news-radar-engine/resources/sector-cache/sector-members.json'),
  };
  for (const [full, load] of Object.entries(files)) {
    if (memory.has(full)) continue;
    try {
      memory.set(full, JSON.stringify(load()));
    } catch {
      /* 单个缓存缺失不影响其它数据 */
    }
  }
}

/** 启动时调用一次。 */
export async function installStorage({ onError } = {}) {
  if (installed) return;
  onFlushError = onError || null;
  try {
    const keys = await AsyncStorage.getAllKeys();
    const ours = keys.filter((k) => k.startsWith(PREFIX));
    const values = await Promise.all(ours.map((k) => AsyncStorage.getItem(k)));
    ours.forEach((k, i) => memory.set(k.slice(PREFIX.length), values[i] || ''));
  } catch {
    /* 存储不可用就纯内存运行，不影响本次会话 */
  }
  // codetable.js 用 NR_CODETABLE_DIR 或 __dirname 拼路径；RN 里 __dirname 不可靠，
  // 所以这里只设置虚拟目录，真正加载延迟到第一次搜索（见 seedCodetables）。
  if (typeof process !== 'undefined' && process.env) {
    process.env.NR_CODETABLE_DIR = '/codetable';
  }
  seedSectorCache();

  const fs = {
    existsSync: (f) => memory.has(String(f)),
    readFileSync: (f) => {
      const v = readRaw(f);
      if (v === undefined) {
        const err = new Error(`ENOENT: ${f}`);
        err.code = 'ENOENT';
        throw err;
      }
      return v;
    },
    writeFileSync: (f, body) => writeRaw(f, body),
    renameSync: (from, to) => {
      const v = readRaw(from);
      if (v !== undefined) {
        memory.delete(from);
        writeRaw(to, v);
      }
    },
    mkdirSync: () => {},
    statSync: (f) => {
      const v = readRaw(f);
      if (v === undefined) {
        const err = new Error(`ENOENT: ${f}`);
        err.code = 'ENOENT';
        throw err;
      }
      return { size: utf8Length(v), mtimeMs: Date.now() };
    },
    unlinkSync: (f) => {
      memory.delete(String(f));
      pending.delete(virtualPath(f));
    },
  };

  const path = {
    join: (...parts) => {
      const clean = parts
        .filter((p) => typeof p === 'string' && p)
        .map((p) => p.replace(/\\/g, '/'))
        .join('/')
        .replace(/\/+/g, '/');
      return clean.startsWith('/') ? clean : `/${clean}`;
    },
    dirname: (p) => {
      const s = String(p).replace(/\\/g, '/');
      const i = s.lastIndexOf('/');
      return i <= 0 ? '/' : s.slice(0, i);
    },
    basename: (p) => String(p).replace(/\\/g, '/').split('/').filter(Boolean).pop() || '',
  };

  engineStorage.setBackend({
    fs,
    path,
    byteLength: utf8Length,
  });
  installed = true;
}

function utf8Length(value) {
  const s = String(value);
  let n = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

/** 安卓缓存目录：内存镜像里的虚拟路径，实际落在 AsyncStorage。 */
export const CACHE_DIR = '/nr-cache';
