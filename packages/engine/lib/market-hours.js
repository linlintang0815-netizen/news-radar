'use strict';

/**
 * 交易时段感知 —— 零依赖纯函数（CJS 版），不 require 任何东西。
 *
 * 从只读参考 `_nr-core-ref/core/market-hours.js` 逐行搬来，语义保持一致：
 *   · marketPhase()      现在处在 A 股的哪个时段
 *   · isQuoteTime()      这一刻该不该去上游拉行情
 *   · shouldFetchQuotes() 行情抓取的取数决策
 * 另外加了热点池专用的 shouldFetchPool()（池子盘后才补龙虎榜，节奏不同）。
 *
 * 为什么不做节假日表：
 *   A 股休市日由交易所每年年底另发通知，硬编码一张表就得年年维护 ——
 *   漏更一年就会「春节照拉行情」或者「交易日不拉」。所以这里只做钟表
 *   判断（时段 + 周末），「今天到底开不开市」交给数据自己回答：
 *   池子的 `poolDate` / `limitUpDate` 追不上目标日，或者龙虎榜
 *   `billboardDate` 不是今天，就是「今天没开市」的信号。跨年不用改代码。
 *
 * 时间一律用本机本地时间（桌面端就是用户所在时区，A 股用户即 Asia/Shanghai）。
 */

const MIN = 60_000;

/** 时段边界，单位：从 00:00 起算的分钟数。 */
const T = {
  preOpen: 9 * 60, //          09:00 盘前就绪
  auctionStart: 9 * 60 + 15, // 09:15 集合竞价
  auctionEnd: 9 * 60 + 25, //   09:25 竞价撮合成交价产生
  openStart: 9 * 60 + 30, //    09:30 连续竞价（上午）
  morningEnd: 11 * 60 + 30, //  11:30 上午收市
  afternoonStart: 13 * 60, //   13:00 下午开市
  closeStart: 15 * 60, //       15:00 收盘（之后 15:00–15:30 为收盘集合竞价/定盘）
  closeEnd: 15 * 60 + 30,
};

/** 休市期间的低频探测间隔：5 分钟一次，而不是交易时段的 45 秒。 */
const PROBE_INTERVAL_MS = 5 * MIN;
/** 热点池在非活跃时段的探测间隔（盘后等龙虎榜发布，5 分钟足够）。 */
const POOL_PROBE_INTERVAL_MS = 5 * MIN;

/**
 * 当前时段。
 * @param {number|Date} [now]
 * @returns {'pre'|'auction'|'open'|'lunch'|'close'|'closed'|'holiday'}
 */
function marketPhase(now = Date.now()) {
  const d = now instanceof Date ? now : new Date(now);
  const day = d.getDay();
  // 周六周日：连接口都不用碰，页面直接标「休市」。
  if (day === 0 || day === 6) return 'holiday';
  const m = d.getHours() * 60 + d.getMinutes();
  if (m >= T.auctionStart && m < T.auctionEnd) return 'auction';
  if ((m >= T.openStart && m < T.morningEnd) || (m >= T.afternoonStart && m < T.closeStart)) return 'open';
  if (m >= T.morningEnd && m < T.afternoonStart) return 'lunch';
  if (m >= T.closeStart && m < T.closeEnd) return 'close';
  // 09:00–09:15 盘前、09:25–09:30 竞价已撮合但连续竞价未开 —— 这一段
  // 数据不会动，不必拉；单独给 'pre' 只是让前端能显示「盘前」而不是「休市」。
  if (m >= T.preOpen && m < T.openStart) return 'pre';
  return 'closed';
}

const QUOTE_PHASES = new Set(['auction', 'open', 'lunch', 'close']);

/**
 * 这个时刻是否属于「交易日内的行情时段」。
 * 注意：它只代表「钟表上应该有行情」，不代表今天真的开市 ——
 * 后者要靠 pool.poolDate / billboardDate 判定。
 */
function isQuoteTime(now = Date.now()) {
  return QUOTE_PHASES.has(marketPhase(now));
}

/** 周末（周六/周日）。节假日不判 —— 没有节假日表，交给数据自己回答。 */
function isWeekend(now = Date.now()) {
  const d = now instanceof Date ? now : new Date(now);
  const day = d.getDay();
  return day === 0 || day === 6;
}

/**
 * 现在该不该拉行情。
 *
 * 取舍说明（与线上一致）：
 *  - 午休（11:30–13:00）算「可以拉」，但只做低频探测。价格在午休确实不动，
 *    可完全停掉有个风险：一旦上午最后那次请求失败或上游抽风，整个午休期间
 *    就没有任何样本能把状态纠正回来。5 分钟一次的探测成本可以忽略。
 *  - 一旦 marketStale（今天数据没更新，多半是节假日），即使时钟在交易时段
 *    也只做 5 分钟探测。
 *  - 周末直接不拉；盘前/收盘后/夜间不拉。
 *
 * @param {number|Date} [now]
 * @param {{marketStale?: boolean, quoteAgeMs?: number, probeMs?: number}} [opts]
 *   quoteAgeMs: 距离上一次成功拉到行情的毫秒数，从没拉过传 Infinity。
 * @returns {boolean}
 */
function shouldFetchQuotes(now = Date.now(), { marketStale = false, quoteAgeMs = Infinity, probeMs = PROBE_INTERVAL_MS } = {}) {
  const phase = marketPhase(now);
  if (phase === 'holiday') return false; // 周末：一次都不拉
  if (phase === 'pre' || phase === 'closed') return false; // 盘前静默 / 收盘后 / 夜里
  const age = Number.isFinite(quoteAgeMs) ? quoteAgeMs : Infinity;
  if (phase === 'lunch') return age >= probeMs; // 午休：低频探测
  if (marketStale) return age >= probeMs; // 交易时段但今天没开市：低频探测
  return true; // 集合竞价 / 连续竞价 / 收盘竞价：正常频率
}

/**
 * 现在该不该拉热点池。
 *
 * 与行情不同的地方：热点池**盘后更值钱** —— 龙虎榜收盘后才发布，
 * 所以 'close' 与 'closed' 时段都要给机会（低频探测），否则 15:00 之后
 * 面板就一直挂着白天的池子。
 *
 * @param {number|Date} [now]
 * @param {{poolAgeMs?:number, stale?:boolean, probeMs?:number}} [opts]
 *   poolAgeMs: 距上次成功拉池子的毫秒数；stale: 池子日期没追上目标日。
 */
function shouldFetchPool(now = Date.now(), { poolAgeMs = Infinity, stale = false, probeMs = POOL_PROBE_INTERVAL_MS } = {}) {
  const phase = marketPhase(now);
  if (phase === 'holiday') return false; // 周末：不拉
  if (phase === 'pre') return false; // 09:15 之前不拉
  if (phase === 'closed') {
    // 夜里：只在「当天数据还没对齐」时低频补刷（等龙虎榜）。
    if (!stale) return false;
    return Number.isFinite(poolAgeMs) && poolAgeMs >= probeMs;
  }
  if (stale) return Number.isFinite(poolAgeMs) && poolAgeMs >= probeMs;
  return true; // auction / open / lunch / close：正常频率
}

module.exports = {
  MIN,
  T,
  PROBE_INTERVAL_MS,
  POOL_PROBE_INTERVAL_MS,
  marketPhase,
  isQuoteTime,
  isWeekend,
  shouldFetchQuotes,
  shouldFetchPool,
};
