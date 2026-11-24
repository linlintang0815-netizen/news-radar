'use strict';

/**
 * 龙虎榜抓取层（东财 datacenter）。
 *
 * 数据源：`https://datacenter-web.eastmoney.com/api/data/v1/get`
 *   reportName = RPT_DAILYBILLBOARD_DETAILSNEW
 *   filter     = (TRADE_DATE='2026-11-20')
 *   sortColumns= BILLBOARD_NET_AMT（⚠️ 不是 NET_BUY_AMT，写错会回
 *               {"success":false,"message":"NET_BUY_AMT排序列不存在","code":9501}）
 *
 * ⚠️ 发布时间：**收盘后才发布**。盘中/盘后早些时候查当天会得到 success:false
 *    （code 9201「返回数据为空」），这时候拿到的是上一个交易日。所以本模块
 *    永远显式返回 `billboardDate`，绝不把它当成「今天」。
 *    实测 2026-11-23 16:01 时最新已发布交易日仍是 2026-11-20。
 *
 * ⚠️ 缺失一律 null：全部候选日都失败 → 抛错；全部候选日都干净为空 → 返回
 *    { ok:true, date:null, rows:[] }（长假/休市），两者在 `reason` 里区分。
 *
 * 每行还会通过 billboard-seats.js 接上 buySeats / sellSeats（买卖前 5 席位），
 * 抓取状态在 seatStatus；拿不到就是空数组，绝不编。
 */

const { join } = require('./storage').path;

const { resolveCacheDir, readJsonFile, atomicWriteJson } = require('./hotpool-cache.js');
const { recentDays } = require('./hotpool-dates.js');
const { num, createRateLimiter, EM_UT } = require('./hotpool-push2ex.js');
const { getSeatBoards, attachSeats } = require('./billboard-seats.js');

const BB_HOST = 'datacenter-web.eastmoney.com';
const BB_PATH = '/api/data/v1/get';
const BB_REPORT = 'RPT_DAILYBILLBOARD_DETAILSNEW';
const BB_PAGE_SIZE = 500;
const BB_REFERER = 'https://data.eastmoney.com/';
const BB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** 龙虎榜单独限速（datacenter-web 比 push2ex 宽，实测 4/s 没问题）。 */
const HOST_LIMITS = { 'datacenter-web.eastmoney.com': 4 };
let sharedLimiter = null;
function defaultLimiter() {
  if (!sharedLimiter) sharedLimiter = createRateLimiter({ maxPerSec: 4, burst: 8, hostLimits: HOST_LIMITS });
  return sharedLimiter;
}

const DEFAULT_CACHE_TTL_MS = 60_000;

/** 龙虎榜 URL。`dateKey` 传 YYYYMMDD 或 YYYY-MM-DD 都行。 */
function billboardUrl(dateKey) {
  const compact = String(dateKey).replace(/\D/g, '').slice(0, 8);
  // ⚠️ TRADE_DATE 必须是 `YYYY-MM-DD`。传 20261120 会回
  //    「参数预处理错误:org.antlr.v4.runtime.InputMismatchException」。
  const dash = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
  const params = [
    `reportName=${BB_REPORT}`,
    'columns=ALL',
    // ⚠️ encodeURIComponent 不编码单引号，必须手动补 %27，否则同样会回
    //    「参数预处理错误:org.antlr.v4.runtime.InputMismatchException」。
    `filter=${encodeURIComponent(`(TRADE_DATE='${dash}')`).replace(/'/g, '%27')}`,
    'pageNumber=1',
    `pageSize=${BB_PAGE_SIZE}`,
    'sortColumns=BILLBOARD_NET_AMT',
    'sortTypes=-1',
    'source=WEB',
    'client=WEB',
    `ut=${EM_UT}`,
  ];
  return `https://${BB_HOST}${BB_PATH}?${params.join('&')}`;
}

/**
 * 取一个交易日的龙虎榜。
 * @returns {Promise<{ok:boolean, date:?string, rows:Array, count:number, reason:?string, error:?string}>}
 */
async function fetchBillboard(candidates, opts = {}) {
  const limiter = opts.limiter || defaultLimiter();
  const timeoutMs = opts.timeoutMs || 20_000;
  const dates = Array.isArray(candidates) ? candidates : [];
  const errors = {};
  let sawError = false;
  let lastErr = null;

  for (const date of dates) {
    const dateKey = String(date).replace(/\D/g, '').slice(0, 8);
    const url = billboardUrl(dateKey);
    try {
      await limiter.acquire(BB_HOST);
      const res = await fetch(url, {
        headers: { 'User-Agent': BB_UA, Accept: 'application/json, text/plain, */*', Referer: BB_REFERER },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      const data = j && j.result && j.result.data;
      // success:false / 非数组 / 空数组：这一天还没发布，继续往历史回退（干净的空）。
      if (!j || j.success !== true || !Array.isArray(data) || data.length === 0) {
        errors[dateKey] = `无数据（success=${j ? j.success : 'n/a'}，message=${(j && j.message) || 'n/a'}）`;
        continue;
      }
      const rows = data.map(mapBillboardRow).filter((r) => r && r.code && r.name);
      if (rows.length === 0) {
        errors[dateKey] = '返回行无法解析';
        continue;
      }
      return { ok: true, date: dateKey, rows, count: rows.length, reason: 'ok', tried: dates.slice(0, dates.indexOf(date) + 1), errors };
    } catch (e) {
      sawError = true;
      lastErr = e;
      errors[dateKey] = e && e.message ? e.message : String(e);
    }
  }

  // 全部候选日都失败且期间出过错 → 明确失败，绝不返回空数组冒充「今天没有龙虎榜」。
  if (sawError) {
    return {
      ok: false,
      date: null,
      rows: [],
      count: 0,
      reason: 'error',
      error: lastErr ? lastErr.message : 'fetch failed',
      tried: dates,
      errors,
    };
  }
  // 全部候选日都干净为空 —— 合法的「没有数据」（长假/休市）。
  return { ok: true, date: null, rows: [], count: 0, reason: 'no-data', tried: dates, errors };
}

/** 龙虎榜行 → 领域对象。字段名以 2026-11-23 实测为准。 */
function mapBillboardRow(x = {}) {
  const code = x.SECURITY_CODE == null ? null : String(x.SECURITY_CODE).trim();
  const name = x.SECURITY_NAME_ABBR == null ? null : String(x.SECURITY_NAME_ABBR).trim();
  if (!code || !name) return null;
  return {
    code,
    name,
    tradeDate: x.TRADE_DATE == null ? null : String(x.TRADE_DATE).slice(0, 10),
    netBuy: num(x.BILLBOARD_NET_AMT),
    buyAmt: num(x.BILLBOARD_BUY_AMT),
    sellAmt: num(x.BILLBOARD_SELL_AMT),
    sumBuyAmt: num(x.SUM_BUY_AMT),
    sumSellAmt: num(x.SUM_SELL_AMT),
    changePct: num(x.CHANGE_RATE),
    turnover: num(x.TURNOVERRATE),
    closePrice: num(x.CLOSE_PRICE),
    dealAmountRatio: num(x.DEAL_AMOUNT_RATIO),
    dealNetRatio: num(x.DEAL_NET_RATIO),
    billboardDealAmt: num(x.BILLBOARD_DEAL_AMT),
    accumAmount: num(x.ACCUM_AMOUNT),
    freeMarketCap: num(x.FREE_MARKET_CAP),
    explanation: x.EXPLANATION ?? null, // 上榜原因，如「日涨幅偏离值达到7%的前5只证券」
    explain: x.EXPLAIN ?? null, // 机构/游资概括，如「1家机构买入，成功率39.18%」
    buySeat: num(x.BUY_SEAT),
    sellSeat: num(x.SELL_SEAT),
    buyRatio: num(x.BUY_RATIO),
    sellRatio: num(x.SELL_RATIO),
    d1: num(x.D1_CLOSE_ADJCHRATE),
    d2: num(x.D2_CLOSE_ADJCHRATE),
    d5: num(x.D5_CLOSE_ADJCHRATE),
    d10: num(x.D10_CLOSE_ADJCHRATE),
    d20: num(x.D20_CLOSE_ADJCHRATE),
    d30: num(x.D30_CLOSE_ADJCHRATE),
    market: x.MARKET ?? null,
    tradeMarket: x.TRADE_MARKET ?? null,
    changeType: x.CHANGE_TYPE == null ? null : String(x.CHANGE_TYPE),
    tradeId: x.TRADE_ID == null ? null : String(x.TRADE_ID),
    source: 'billboard',
  };
}

function billboardPath(cacheDir) {
  const dir = resolveCacheDir(cacheDir);
  return dir ? join(dir, '.newsradar-billboard.json') : null;
}

/** 读龙虎榜缓存。不抛。 */
function readBillboard(cacheDir) {
  const file = billboardPath(cacheDir);
  if (!file) return { ok: false, value: null, error: 'no-cache-dir' };
  const r = readJsonFile(file);
  if (!r.ok) return { ok: false, value: null, error: r.error };
  const v = r.value;
  if (!v || typeof v !== 'object' || !Array.isArray(v.rows)) return { ok: false, value: null, error: 'bad-shape' };
  return { ok: true, value: v, file, bytes: r.bytes };
}

/** 原子写龙虎榜。 */
function saveBillboard(cacheDir, value) {
  const file = billboardPath(cacheDir);
  if (!file) return { ok: false, error: 'no-cache-dir' };
  return atomicWriteJson(file, value);
}

/**
 * 给汇总行接上买卖席位明细。席位抓取失败不能影响龙虎榜主表：
 * 行里留空数组，seatStatus 里写清楚，由 UI 显示「席位明细未取到」。
 */
async function withSeats(result, opts, rawDate) {
  if (!result) return result;
  const dateKey = String(rawDate == null ? '' : rawDate).replace(/\D/g, '').slice(0, 8);
  if (!result.ok || !dateKey || !Array.isArray(result.rows) || !result.rows.length) {
    result.seatStatus = { ok: false, reason: 'no-rows', error: null };
    return result;
  }
  try {
    const seats = await getSeatBoards({
      cacheDir: resolveCacheDir(opts.cacheDir),
      date: dateKey,
      rows: result.rows,
      limiter: opts.limiter || defaultLimiter(),
      timeoutMs: opts.timeoutMs,
      force: opts.force === true,
      now: opts.now || new Date(),
    });
    attachSeats(result.rows, seats, dateKey);
    result.seatStatus = {
      ok: Boolean(seats.ok),
      fromCache: Boolean(seats.fromCache),
      stale: Boolean(seats.stale),
      error: seats.error || null,
    };
  } catch (e) {
    result.seatStatus = { ok: false, error: e && e.message ? e.message : String(e) };
  }
  return result;
}

/**
 * 读龙虎榜（带缓存）。
 *
 * ⚠️ 缓存里存的是**上一个已发布交易日**的数据，所以返回值里永远有
 *    `billboardDate`；调用方必须把它显示出来，不能当成「今天」。
 *
 * @returns {Promise<{ok:boolean, billboardDate:?string, rows:Array, count:number,
 *                    fromCache:boolean, stale:boolean, reason:?string, error:?string, errors:Object}>}
 */
async function getBillboard(opts = {}) {
  const now = opts.now || new Date();
  const cacheDir = resolveCacheDir(opts.cacheDir);
  const ttl = Number.isFinite(opts.cacheTtlMs) ? opts.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const force = opts.force === true;

  const cached = readBillboard(cacheDir);
  const cacheFresh =
    cached.ok &&
    cached.value &&
    Number.isFinite(Number(cached.value.fetchedAt)) &&
    now.getTime() - Number(cached.value.fetchedAt) < ttl;
  if (!force && cacheFresh) {
    return withSeats({
      ok: true,
      billboardDate: cached.value.billboardDate || null,
      rows: cached.value.rows,
      count: cached.value.count ?? cached.value.rows.length,
      fromCache: true,
      stale: false,
      reason: cached.value.reason || null,
      error: null,
      errors: {},
    }, opts, cached.value.billboardDate);
  }

  const res = await fetchBillboard(recentDays(8, now), { limiter: opts.limiter, timeoutMs: opts.timeoutMs });
  if (res.ok) {
    const value = {
      v: 1,
      billboardDate: res.date, // 可能是 null（休市）—— 不编
      poolDate: res.date,
      fetchedAt: now.getTime(),
      refreshMs: ttl,
      rows: res.rows,
      count: res.rows.length,
      reason: res.reason,
    };
    saveBillboard(cacheDir, value);
    return withSeats({
      ok: true,
      billboardDate: res.date,
      rows: res.rows,
      count: res.rows.length,
      fromCache: false,
      stale: false,
      reason: res.reason,
      error: null,
      errors: {},
    }, opts, res.date);
  }

  // 抓不到 → 回落陈旧缓存并标 stale；连缓存都没有才 ok:false。
  if (cached.ok && cached.value) {
    return withSeats({
      ok: true,
      billboardDate: cached.value.billboardDate || null,
      rows: cached.value.rows,
      count: cached.value.count ?? cached.value.rows.length,
      fromCache: true,
      stale: true,
      reason: cached.value.reason || null,
      error: res.error || 'fetch failed',
      errors: { billboard: res.error || 'fetch failed' },
    }, opts, cached.value.billboardDate);
  }
  return {
    ok: false,
    billboardDate: null,
    rows: [],
    count: 0,
    fromCache: false,
    stale: false,
    reason: res.reason || 'error',
    error: res.error || 'fetch failed',
    errors: { billboard: res.error || 'fetch failed' },
  };
}

module.exports = {
  BB_HOST,
  BB_REPORT,
  BB_PAGE_SIZE,
  DEFAULT_CACHE_TTL_MS,
  billboardUrl,
  fetchBillboard,
  mapBillboardRow,
  billboardPath,
  readBillboard,
  saveBillboard,
  getBillboard,
  defaultLimiter,
};
