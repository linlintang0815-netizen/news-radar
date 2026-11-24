'use strict';

/**
 * 龙虎榜买卖席位明细（东财 datacenter）。
 *
 * 为什么单独一个模块：
 *   billboard.js 抓的是「个股汇总」（净买额 / 上榜原因），回答不了「谁在买」。
 *   席位明细在另外两张报表里，必须按 TRADE_DATE 批量抓一次再按 TRADE_ID 归并，
 *   不能对 90 多只股票逐只发请求（那会把 datacenter 打爆）。
 *
 * 数据源（实测 2026-11-23）：
 *   RPT_BILLBOARD_DAILYDETAILSBUY   filter=(TRADE_DATE='2026-11-23')  460 行 / 92 个 TRADE_ID
 *   RPT_BILLBOARD_DAILYDETAILSSELL  同上                              460 行 / 92 个 TRADE_ID
 *   ⚠️ TRADE_DATE 必须是 YYYY-MM-DD；单只过滤要用数字 TRADE_ID=100449706，
 *      加引号会回「参数预处理错误」。这里统一用日期批量抓，避开这个坑。
 *
 * 铁律：拿不到就是空数组 / ok:false，绝不编席位；旧缓存只在日期一致时复用。
 */

const { join } = require('./storage').path;

const { resolveCacheDir, readJsonFile, atomicWriteJson } = require('./hotpool-cache.js');
const { num, createRateLimiter, EM_UT } = require('./hotpool-push2ex.js');

const HOST = 'datacenter-web.eastmoney.com';
const PATH = '/api/data/v1/get';
const REFERER = 'https://data.eastmoney.com/';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const REPORTS = {
  buy: 'RPT_BILLBOARD_DAILYDETAILSBUY',
  sell: 'RPT_BILLBOARD_DAILYDETAILSSELL',
};
const PAGE_SIZE = 5000;
const MAX_PAGES = 20;
const SEATS_PER_SIDE = 10;

let sharedLimiter = null;
function defaultLimiter() {
  if (!sharedLimiter) {
    sharedLimiter = createRateLimiter({
      maxPerSec: 4,
      burst: 8,
      hostLimits: { [HOST]: 4 },
    });
  }
  return sharedLimiter;
}

function dashDate(dateKey) {
  const compact = String(dateKey == null ? '' : dateKey).replace(/\D/g, '').slice(0, 8);
  if (compact.length !== 8) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
}

/** 日期 + 分页参数。TRADE_DATE 必须带引号，且单引号要手动编码成 %27。 */
function seatUrl(side, dateKey, page) {
  const dash = dashDate(dateKey);
  if (!dash) return null;
  const params = [
    `reportName=${REPORTS[side]}`,
    'columns=ALL',
    `filter=${encodeURIComponent(`(TRADE_DATE='${dash}')`).replace(/'/g, '%27')}`,
    `pageNumber=${page}`,
    `pageSize=${PAGE_SIZE}`,
    `sortColumns=${side === 'buy' ? 'BUY' : 'SELL'}`,
    'sortTypes=-1',
    'source=WEB',
    'client=WEB',
    `ut=${EM_UT}`,
  ];
  return `https://${HOST}${PATH}?${params.join('&')}`;
}

/** 分组键：优先 numeric TRADE_ID；缺失则退回 代码|日期，绝不按「第一家席位」猜。 */
function seatKey(code, tradeId, dateKey) {
  const id = tradeId == null ? '' : String(tradeId).trim();
  if (id && id !== '0') return id;
  return `${String(code == null ? '' : code).trim()}|${String(dateKey == null ? '' : dateKey).trim()}`;
}

function mapSeat(x = {}, dateKey) {
  const dept = x.OPERATEDEPT_NAME == null ? null : String(x.OPERATEDEPT_NAME).trim();
  if (!dept) return null;
  return {
    dept,
    deptCode: x.OPERATEDEPT_CODE == null ? null : String(x.OPERATEDEPT_CODE).trim(),
    buy: num(x.BUY),
    sell: num(x.SELL),
    net: num(x.NET),
    buyRatio: num(x.TOTAL_BUYRIO),
    sellRatio: num(x.TOTAL_SELLRIO),
    win3d: num(x.RISE_PROBABILITY_3DAY),
    times3d: num(x.TOTAL_BUYER_SALESTIMES_3DAY),
    code: x.SECURITY_CODE == null ? null : String(x.SECURITY_CODE).trim(),
    explanation: x.EXPLANATION == null ? null : String(x.EXPLANATION),
    key: seatKey(x.SECURITY_CODE, x.TRADE_ID, dateKey),
  };
}

async function fetchOnePage(side, dateKey, page, opts) {
  const url = seatUrl(side, dateKey, page);
  if (!url) throw new Error('bad-date');
  await opts.limiter.acquire(HOST);
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', Referer: REFERER },
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (!j || j.success !== true) {
    throw new Error(`success=${j ? j.success : 'n/a'} message=${(j && j.message) || 'n/a'}`);
  }
  const result = j.result || {};
  if (!Array.isArray(result.data)) throw new Error('rows-not-array');
  return result;
}

/** 抓一个交易日的买/卖两侧明细，按 TRADE_ID 归并。单侧失败不影响另一侧。 */
async function fetchSeatBoards(dateKey, opts) {
  const out = { ok: true, date: String(dateKey), buy: {}, sell: {}, errors: {}, error: null };
  for (const side of ['buy', 'sell']) {
    try {
      let page = 1;
      let pages = 1;
      const rows = [];
      while (page <= pages && page <= MAX_PAGES) {
        const result = await fetchOnePage(side, dateKey, page, opts);
        rows.push(...result.data);
        const p = Number(result.pages);
        pages = Number.isFinite(p) && p > 0 ? p : 1;
        page += 1;
      }
      if (page > MAX_PAGES && pages > MAX_PAGES) {
        out.errors[side] = `分页超过上限 ${MAX_PAGES}`;
      }
      const grouped = {};
      for (const raw of rows) {
        const seat = mapSeat(raw, dateKey);
        if (!seat || !seat.key) continue;
        if (!grouped[seat.key]) grouped[seat.key] = [];
        if (grouped[seat.key].length < SEATS_PER_SIDE) grouped[seat.key].push(seat);
      }
      out[side] = grouped;
    } catch (e) {
      out.ok = false;
      out.errors[side] = e && e.message ? e.message : String(e);
      out.error = out.errors[side];
    }
  }
  return out;
}

function seatsPath(cacheDir) {
  const dir = resolveCacheDir(cacheDir);
  return dir ? join(dir, '.newsradar-billboard-seats.json') : null;
}

function readSeats(cacheDir) {
  const file = seatsPath(cacheDir);
  if (!file) return { ok: false, value: null, error: 'no-cache-dir' };
  const r = readJsonFile(file);
  if (!r.ok) return { ok: false, value: null, error: r.error };
  const v = r.value;
  if (!v || typeof v !== 'object' || !v.buy || !v.sell) return { ok: false, value: null, error: 'bad-shape' };
  return { ok: true, value: v, file };
}

function saveSeats(cacheDir, value) {
  const file = seatsPath(cacheDir);
  if (!file) return { ok: false, error: 'no-cache-dir' };
  return atomicWriteJson(file, value);
}

/**
 * 读席位明细（带按交易日的缓存）。
 * 只有当汇总行引用的每个 TRADE_ID 都同时在 buy/sell 里出现才算缓存完整。
 */
async function getSeatBoards(opts = {}) {
  const dateKey = String(opts.date == null ? '' : opts.date).replace(/\D/g, '').slice(0, 8);
  const rows = Array.isArray(opts.rows) ? opts.rows : [];
  const limiter = opts.limiter || defaultLimiter();
  const timeoutMs = Number(opts.timeoutMs) || 20_000;
  const now = opts.now || new Date();
  const cached = readSeats(opts.cacheDir);
  const want = new Set(
    rows.map((r) => seatKey(r && r.code, r && r.tradeId, dateKey)).filter((k) => k && k !== '|'),
  );
  const cv = cached.ok ? cached.value : null;
  const complete =
    Boolean(cv) &&
    String(cv.date || '') === dateKey &&
    want.size > 0 &&
    [...want].every((k) => Array.isArray(cv.buy[k]) && Array.isArray(cv.sell[k]));
  if (complete && opts.force !== true) {
    return {
      ok: true, date: dateKey, buy: cv.buy, sell: cv.sell,
      fromCache: true, stale: false, error: null,
    };
  }

  const res = await fetchSeatBoards(dateKey, { limiter, timeoutMs });
  if (res.ok) {
    saveSeats(opts.cacheDir, {
      v: 1,
      date: dateKey,
      fetchedAt: now.getTime(),
      buy: res.buy,
      sell: res.sell,
      count: Object.keys(res.buy).length,
    });
    return {
      ok: true, date: dateKey, buy: res.buy, sell: res.sell,
      fromCache: false, stale: false, error: null,
    };
  }
  // 抓失败 → 日期一致的旧缓存可以回退，但必须标 stale，不能装作新数据。
  if (cv && String(cv.date || '') === dateKey) {
    return {
      ok: true, date: dateKey, buy: cv.buy, sell: cv.sell,
      fromCache: true, stale: true, error: res.error,
    };
  }
  return {
    ok: false, date: dateKey, buy: {}, sell: {},
    fromCache: false, stale: false, error: res.error,
  };
}

/** 把明细接到汇总行上。拿不到就留空数组，由 UI 显示「—」。 */
function attachSeats(rows, boards, dateKey) {
  const buy = (boards && boards.buy) || {};
  const sell = (boards && boards.sell) || {};
  for (const row of rows) {
    const key = seatKey(row && row.code, row && row.tradeId, dateKey);
    row.buySeats = Array.isArray(buy[key]) ? buy[key] : [];
    row.sellSeats = Array.isArray(sell[key]) ? sell[key] : [];
  }
  return rows;
}

module.exports = {
  HOST,
  REPORTS,
  seatUrl,
  seatKey,
  mapSeat,
  fetchSeatBoards,
  getSeatBoards,
  attachSeats,
  defaultLimiter,
};
