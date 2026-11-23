'use strict';

/**
 * 交易日历 / 刷新节奏 —— 零依赖纯函数（CJS 版）。
 *
 * 从只读参考 `_nr-core-ref/core/hotpool.js`、`core/market-hours.js` 搬来，语义保持一致：
 *   · poolTargetDate()：**今天是工作日就是今天，落在周末才回退到最近的工作日**。
 *     ⚠️ 线上旧实现是「15 点前减一天、再退回工作日」，周一早盘会退到上周五，
 *     于是池子永不刷新（pool.poolDate 永远不等于今天）。这里改成先判星期。
 *   · RETRY_STEPS_MIN：连板高度/情绪刷新失败后的重试台阶（分钟）。
 *
 * 本文件不发请求、不读盘、不依赖 Electron，可直接被探针 require。
 */

/** 本地时区 YYYYMMDD。 */
function ymd(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/** 本地时区 YYYY-MM-DD。 */
function dash(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 20261123 / 2026-11-23 / Date → 20261123；认不出来返回 null。 */
function dateKey(v) {
  if (v instanceof Date) return ymd(v);
  const s = String(v == null ? '' : v).trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return `${m[1]}${m[2]}${m[3]}`;
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return `${m[1]}${String(m[2]).padStart(2, '0')}${String(m[3]).padStart(2, '0')}`;
  return null;
}

/** 20261123 → 2026-11-23（龙虎榜的 TRADE_DATE 用横杠）。 */
function toDash(key) {
  const k = dateKey(key);
  if (!k) return null;
  return `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}`;
}

/** 2026-11-23 → 20261123。 */
function fromDash(s) {
  return dateKey(s);
}

/** 两个日期值是否同一天。 */
function sameDay(a, b) {
  if (a instanceof Date && b instanceof Date) return ymd(a) === ymd(b);
  const ka = dateKey(a);
  const kb = dateKey(b);
  return ka !== null && kb !== null && ka === kb;
}

/** 从 from 往回数 n 个「本地日历日」（含 from），返回 YYYYMMDD 数组。 */
function recentDays(n, from = new Date()) {
  const out = [];
  const d = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  for (let i = 0; i < n; i += 1) {
    out.push(ymd(d));
    d.setDate(d.getDate() - 1);
  }
  return out;
}

/**
 * 目标交易日。
 *
 * 只在「今天落在周末」时回退到最近的工作日；周一到周五一律用今天。
 * 这样周一早盘拿到的是今天的池子，而不是上周五的。
 */
function poolTargetDate(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
  return ymd(d);
}

/** 连板高度/情绪刷新失败后的重试台阶（分钟），与线上一致。 */
const RETRY_STEPS_MIN = [10, 20, 30, 60, 90, 90, 120];

/**
 * 池子是否该刷新。
 *
 * 用 poolTargetDate 而不是 ymd(now) 做日期判据：周末时目标日就是周五，
 * 否则每次读缓存都会因为「日期不等」而重复回源。
 *
 * 同一天内的两级节奏（照线上 hotpool.js:125-136 的语义）：
 *   1. 常规 TTL（默认 60s）—— 盘中/盘后正常补刷；
 *   2. 数据未对齐（今天的涨停池还没发布，limitUpDate ≠ 目标日）时按
 *      RETRY_STEPS_MIN 台阶补刷，最多 7 步，只补当天。
 */
function needRefresh(pool, now = new Date(), ttlMs = 60_000) {
  if (!pool) return true;
  if (!Array.isArray(pool.stocks)) return true;
  const target = poolTargetDate(now);
  if (!sameDay(pool.poolDate, target)) return true; // 换交易日了

  const fetchedAt = Number(pool.fetchedAt);
  if (!Number.isFinite(fetchedAt)) return true;
  const age = now.getTime() - fetchedAt;

  if (age >= ttlMs) return true;

  const limitUpDate = pool.sources && pool.sources.limitUp ? pool.sources.limitUp.date : null;
  if (sameDay(limitUpDate, target)) return false; // 已对齐，且没到 TTL
  if (!sameDay(now, target)) return false; // 只补当天（节假日的刹车）
  const tries = Number(pool.tries) || 0;
  if (tries >= RETRY_STEPS_MIN.length) return false;
  return age >= RETRY_STEPS_MIN[tries] * 60_000;
}

/**
 * 下一次该刷新的时间戳（毫秒）。0 表示不再刷。
 * 只用于观测/状态展示 —— 判断逻辑在 needRefresh()，两者共用同一套常量。
 */
function nextRefreshAt(pool, now = new Date(), ttlMs = 60_000) {
  if (!pool) return 0;
  const fetchedAt = Number.isFinite(Number(pool.fetchedAt)) ? Number(pool.fetchedAt) : now.getTime();
  return fetchedAt + ttlMs;
}

module.exports = {
  ymd,
  dash,
  dateKey,
  toDash,
  fromDash,
  sameDay,
  recentDays,
  poolTargetDate,
  RETRY_STEPS_MIN,
  needRefresh,
  nextRefreshAt,
};
