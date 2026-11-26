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
import factories from 'news-radar-engine/lib/factories';
import { CACHE_DIR, seedCodetables } from './storage';

let feed = null;
let sector = null;
let hotpool = null;
const feedSubscribers = new Set();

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
    sector = factories.createSector({ cacheDir: CACHE_DIR, logger: mobileLogger('sector') });
  }
  return sector;
}

export function getHotpool() {
  if (!hotpool) {
    hotpool = factories.createHotpool({ cacheDir: CACHE_DIR, logger: mobileLogger('hotpool') });
  }
  return hotpool;
}

export function fetchQuotes(entries, timeoutMs = 8000) {
  return quotesLib.fetchQuotes(entries, { timeoutMs });
}

export function searchCodes(query, limit = 20) {
  seedCodetables(); // 5.5 MB 代码表只在第一次搜索时解析，不占启动时间
  return codetableLib.search(query, limit);
}

function mobileLogger(tag) {
  return (level, msg) => {
    if (__DEV__) {
      // eslint-disable-next-line no-console
      console.log(`[${tag}/${level}] ${msg}`);
    }
  };
}
