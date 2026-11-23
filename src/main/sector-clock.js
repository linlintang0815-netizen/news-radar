'use strict';

/**
 * 交易时段判定（移植自 _nr-core-ref/core/sectors/market-hours.js）。
 *
 * 只影响 ranker 的 marketStale 入参：
 *   · 盘中（quote）→ speed 参与 heat
 *   · 非盘中/收盘后 → speed 整列 null，heat 权重在其余维重归一化
 *
 * 不做节假日判断（公开源没有权威节假日表），只按周一~周五的时段判定。
 */

const T = {
  preOpen: 9 * 60, // 09:00
  auctionStart: 9 * 60 + 15, // 09:15
  auctionEnd: 9 * 60 + 25, // 09:25
  open: 9 * 60 + 30, // 09:30
  lunchStart: 11 * 60 + 30, // 11:30
  lunchEnd: 13 * 60, // 13:00
  close: 15 * 60, // 15:00
  closeEnd: 15 * 60 + 30, // 15:30
};

function minutesOf(now) {
  return now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
}

/** @returns {'pre'|'auction'|'open'|'lunch'|'close'|'closed'} */
function marketPhase(now = new Date()) {
  const m = minutesOf(now);
  const dow = now.getDay();
  if (dow === 0 || dow === 6) return 'closed';
  if (m < T.preOpen) return 'closed';
  if (m < T.auctionStart) return 'pre';
  if (m < T.auctionEnd) return 'auction';
  if (m < T.open) return 'pre';
  if (m < T.lunchStart) return 'open';
  if (m < T.lunchEnd) return 'lunch';
  if (m < T.close) return 'open';
  if (m < T.closeEnd) return 'close';
  return 'closed';
}

/** 是否处于连续竞价时段（speed 有意义）。 */
function isQuoteTime(now = new Date()) {
  const p = marketPhase(now);
  return p === 'open';
}

/** 是否该拉取行情（集合竞价 + 连续竞价 + 收盘后半小时）。 */
function shouldFetchQuotes(now = new Date()) {
  const p = marketPhase(now);
  return p === 'auction' || p === 'open' || p === 'close';
}

/** ranker 的 marketStale：非连续竞价时为 true（speed 不可信）。 */
function marketStale(now = new Date()) {
  return !isQuoteTime(now);
}

module.exports = { T, marketPhase, isQuoteTime, shouldFetchQuotes, marketStale, minutesOf };
