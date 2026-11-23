'use strict';

/**
 * 跨源去重判据 —— 移植自 _nr-core-ref/core/radar.js（2026-11-23 逐条对照，逻辑未改）。
 *
 * 单独成文件是因为它同时被两处用：
 *   · feed.js 每轮抓完拿去重；
 *   · scripts/probe-feed.cjs 需要验证「窗口锚在条目自身时间上」这个修复是否生效。
 *
 * 2026-11-16 线上修的窗口锚点 bug 就在这里：去重窗口必须锚在**条目自身时间**上，
 * 不是本轮 tick 的时刻 t0。调用方（feed.js:findDuplicate）负责把 ts 传对。
 */

/** 模糊匹配的时间窗：10 分钟。见 isSameNewsEvent 第 ⑤ 条。 */
const NEWS_DUP_WINDOW_MS = 10 * 60_000;
/** 归一化文本短于这个长度就不做模糊匹配（bigram 噪声太大）。 */
const NEWS_DUP_MIN_LEN = 8;
/** 共享 bigram 少于此数直接不算同一条。 */
const NEWS_DUP_MIN_SHARED = 6;
const NEWS_DUP_JACCARD = 0.55;
const NEWS_DUP_CONTAINED = 0.75;
/** 扫描上限：items 已按时间倒序，超过这个数还没命中就不必再扫。 */
const DEDUP_SCAN_CAP = 500;

/** 'YYYY-MM-DD HH:mm:ss' → 本地毫秒时间戳；解析不了返回 0。 */
function parseLocalTime(s) {
  if (!s) return 0;
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return 0;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

/**
 * 跨源去重用的文本归一化。
 *
 * 2026-11-16 移植 LeekBox 的做法时，这里刻意**保留数字**：
 * 旧实现 `normTitle` 把数字统一折叠成 `#`，于是「WTI原油日内跌1%」和
 * 「布伦特原油日内跌1%」、「10月规上工业原油产量」和「…天然气产量」
 * 归一化后几乎一样，被当成同一条新闻合并掉 —— 而数值恰恰是财经快讯的
 * 信息本体。新判据 `replace(/[^\p{L}\p{N}]+/gu, '')` 只去掉非字母数字，
 * 保留数字差异，这类假合并被消除（同一份 387 条真实快照上实测拆开 8 组假合并）。
 *
 * 为什么转小写 + 只留字母数字：各源对同一条新闻的标点、空格、大小写写法不同
 * （「特斯拉(TSLA.O)」vs「特斯拉」），但这些差异不承载信息。
 */
function newsNormalizedText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** 字符 bigram 集合，用于模糊相似度。 */
function newsBigrams(norm) {
  const out = new Set();
  for (let i = 0; i < norm.length - 1; i += 1) out.add(norm.slice(i, i + 2));
  return out;
}

/** 交集大小，Jaccard 与包含度都要用。 */
function intersectCount(a, b) {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter;
}

/**
 * 判断两条快讯是不是同一件事。移植自 LeekBox index.js 的 `isSameNewsEvent`，
 * 逐条语义一致（**顺序即语义，不要调换**）：
 *
 *  ① 任一归一化文本为空 → false。
 *  ② 完全相等 → true。**不受时间窗约束**。
 *  ③ minLen >= 10 且一方是另一方的前缀 → true。同样不受时间窗约束。
 *  ④ minLen < 8 → false。
 *  ⑤ 双方都有时间且相差 > 10 分钟 → false。**模糊匹配必须有时间窗**。
 *  ⑥ 共享 bigram < 6 → false。
 *  ⑦ Jaccard >= 0.55 或 包含度 >= 0.75 → true。
 *
 * @param {{nt:string, ntBigrams?:Set<string>, ts:number}} a
 * @param {{nt:string, ntBigrams?:Set<string>, ts:number}} b
 */
function isSameNewsEvent(a, b) {
  const x = a?.nt || '';
  const y = b?.nt || '';
  if (x === '' || y === '') return false;
  if (x === y) return true;
  const minLen = Math.min(x.length, y.length);
  if (minLen >= 10 && (x.startsWith(y) || y.startsWith(x))) return true;
  if (minLen < NEWS_DUP_MIN_LEN) return false;
  if (a.ts != null && b.ts != null && Math.abs(a.ts - b.ts) > NEWS_DUP_WINDOW_MS) return false;
  const g1 = a.ntBigrams || (a.ntBigrams = newsBigrams(x));
  const g2 = b.ntBigrams || (b.ntBigrams = newsBigrams(y));
  const shared = intersectCount(g1, g2);
  if (shared < NEWS_DUP_MIN_SHARED) return false;
  const union = g1.size + g2.size - shared;
  return shared / union >= NEWS_DUP_JACCARD || shared / Math.min(g1.size, g2.size) >= NEWS_DUP_CONTAINED;
}

module.exports = {
  NEWS_DUP_WINDOW_MS,
  NEWS_DUP_MIN_LEN,
  NEWS_DUP_MIN_SHARED,
  NEWS_DUP_JACCARD,
  NEWS_DUP_CONTAINED,
  DEDUP_SCAN_CAP,
  parseLocalTime,
  newsNormalizedText,
  newsBigrams,
  isSameNewsEvent,
};
