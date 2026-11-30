'use strict';

/**
 * 引擎实例的集中装配：桌面版 main.js 里手工接的依赖，在这里按移动端方式接一遍。
 * 所有抓取都在 JS 层（RN 原生 fetch），渲染层只显示结果。
 *
 * 注意：这里只 import 移动端用得到的 lib 子模块，不走包入口 index.js——
 * 入口会把 ai-context（依赖 Node 的 crypto）一起拉进来，RN 里没有 crypto。
 */

import feedLib from 'news-radar-engine/lib/feed';
import quotesLib from 'news-radar-engine/lib/quotes';
import codetableLib from 'news-radar-engine/lib/codetable';
import sectorCacheLib from 'news-radar-engine/lib/sector-cache';
import themeRankLib from 'news-radar-engine/lib/theme-rank';
import factories from 'news-radar-engine/lib/factories';
import { CACHE_DIR, seedCodetables } from './storage';
import createCachedThemeRanker from './theme-ranking';

let feed = null;
let sector = null;
let hotpool = null;
let themeRanker = null;
const feedSubscribers = new Set();

// 题材排行的板块锚定数据来自已经抓好的板块引擎状态。
// 与桌面 main.js 的 sectorBoardIndex / boardPctFromSector / findBoardByName 保持同口径。
const THEME_BOARD_EXCLUDED_KINDS = new Set(['style', 'area']);
let boardIndexCache = null;
let boardIndexCacheKey = '';

function sectorBoardIndex() {
  const st = sector && sector.state ? sector.state : null;
  const key = st ? `${st.lastPollAt || 0}:${Array.isArray(st.tabs) ? st.tabs.length : 0}` : 'none';
  if (boardIndexCache && boardIndexCacheKey === key) return boardIndexCache;
  const index = new Map();
  const tabs = st && Array.isArray(st.tabs) ? st.tabs : [];
  for (const tab of tabs) {
    if (!tab || !Array.isArray(tab.rows) || THEME_BOARD_EXCLUDED_KINDS.has(tab.key)) continue;
    for (const r of tab.rows) {
      if (!r || r.sectorId == null) continue;
      const id = String(r.sectorId);
      if (index.has(id)) continue;
      const pct = Number(r.changePct);
      index.set(id, {
        sectorId: id,
        name: String(r.name || ''),
        kind: String(r.kind || tab.key || ''),
        changePct: Number.isFinite(pct) ? pct : null,
      });
    }
  }
  const ranks = st && st.ranks instanceof Map ? st.ranks : null;
  if (ranks) {
    for (const [kind, entry] of ranks) {
      if (THEME_BOARD_EXCLUDED_KINDS.has(kind) || !entry || !Array.isArray(entry.rows)) continue;
      for (const item of entry.rows) {
        const row = item && item.row ? item.row : item;
        if (!row) continue;
        const id = String(row.bd_code || row.sectorId || '');
        if (!id || index.has(id)) continue;
        const pct = Number(row.bd_zdf);
        index.set(id, {
          sectorId: id,
          name: String(row.bd_name || ''),
          kind: String((item && item.kind) || kind),
          changePct: Number.isFinite(pct) ? pct : null,
        });
      }
    }
  }
  boardIndexCache = index;
  boardIndexCacheKey = key;
  return index;
}

function boardMemberCount(sectorId) {
  const st = sector && sector.state ? sector.state : null;
  const members = st && st.members instanceof Map ? st.members : null;
  const list = members ? members.get(String(sectorId)) : null;
  return Array.isArray(list) ? list.length : null;
}

function boardPctOf(boardId) {
  if (boardId == null || boardId === '') return null;
  const hit = sectorBoardIndex().get(String(boardId));
  if (!hit) return null;
  return Number.isFinite(hit.changePct) ? hit.changePct : null;
}

function findBoardByName(name) {
  const key = String(name == null ? '' : name).trim();
  if (!key) return null;
  let affix = null;
  for (const r of sectorBoardIndex().values()) {
    const bn = String(r.name || '').trim();
    if (!bn) continue;
    if (bn === key) {
      return {
        boardId: r.sectorId,
        boardName: bn,
        kind: r.kind || null,
        match: 'exact',
        changePct: boardPctOf(r.sectorId),
        constituentCount: boardMemberCount(r.sectorId),
      };
    }
    if (!affix && (bn.includes(key) || key.includes(bn))) affix = r;
  }
  if (affix) {
    return {
      boardId: affix.sectorId,
      boardName: String(affix.name || ''),
      kind: affix.kind || null,
      match: 'affix',
      changePct: boardPctOf(affix.sectorId),
      constituentCount: boardMemberCount(affix.sectorId),
    };
  }
  return null;
}

export function getFeed(onPoll) {
  if (!feed) {
    feed = feedLib.createFeed({
      cacheDir: CACHE_DIR,
      logger: mobileLogger('feed'),
      // 后台轮询完成后通知 UI 重新取快照，避免首屏一直停留在缓存/空列表。
      onPoll: (result) => {
        feedSubscribers.forEach((cb) => {
          try { cb(result); } catch { /* 单个订阅者异常不影响其它订阅者 */ }
        });
      },
    });
  }
  if (typeof onPoll === 'function') feedSubscribers.add(onPoll);
  return feed;
}

export function offFeedPoll(cb) {
  feedSubscribers.delete(cb);
}

export function getSector() {
  if (!sector) {
    sector = factories.createSector({
      cacheDir: CACHE_DIR,
      logger: mobileLogger('sector'),
      cache: mobileSectorCache(),
    });
  }
  return sector;
}

export function getHotpool() {
  if (!hotpool) {
    hotpool = factories.createHotpool({ cacheDir: CACHE_DIR, logger: mobileLogger('hotpool') });
  }
  return hotpool;
}

/** 题材排行：需要板块缓存（members/boards），调用前先确保板块页已 poll 过。 */
export function getThemeRanker() {
  if (!themeRanker) {
    const bundled = require('news-radar-engine/resources/theme-cache/theme-ranking.json');
    const real = themeRankLib.createThemeRanker({
      cacheDir: CACHE_DIR,
      logger: mobileLogger('theme'),
      boardPctOf,
      findBoardByName,
    });
    themeRanker = createCachedThemeRanker(real, bundled);
  }
  return themeRanker;
}

export function fetchQuotes(entries, timeoutMs = 8000) {
  return quotesLib.fetchQuotes(entries, { timeoutMs });
}

export function searchCodes(query, limit = 20) {
  seedCodetables(); // 5.5 MB 代码表只在第一次搜索时解析，不占启动时间
  return codetableLib.search(query, limit);
}

/**
 * 随包字典是静态快照，不能用 24h TTL 判过期：APK 拿不到 A5 token，
 * 一旦过期整个板块页/题材页就又空了。成分股与字典变化很慢，端侧按
 * 「有缓存就用，报价新鲜度由行情时间自己判断」处理。
 */
function mobileSectorCache() {
  const base = sectorCacheLib.createSectorCache({ dir: CACHE_DIR, logger: () => {} });
  return {
    ...base,
    readBoards: (opts = {}) => base.readBoards({ ...opts, ttlMs: 0 }),
    readMembers: (opts = {}) => base.readMembers({ ...opts, ttlMs: 0 }),
  };
}

function mobileLogger(tag) {
  return (level, msg) => {
    if (__DEV__) {
      // eslint-disable-next-line no-console
      console.log(`[${tag}/${level}] ${msg}`);
    }
  };
}
