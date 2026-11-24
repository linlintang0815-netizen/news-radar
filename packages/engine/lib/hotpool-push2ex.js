'use strict';

/**
 * 东财 push2ex 抓取层（涨停池 / 炸板池 / 跌停池 / 全市场涨跌分布）。
 *
 * 数据源：`https://push2ex.eastmoney.com/getTopic*Pool`，免鉴权，实测 200。
 * 字段以 2026-11-23 实测为准（见 docs/reports/端侧热点池数据层.md）：
 *   涨停池 item：c n p zdp amount ltsz tshare hs lbc fbt lbt fund zbc hybk zttj{days,ct}
 *   炸板池 item：c m n p ztp zdp amount ltsz tshare hs fbt zbc zf zs zttj{days,ct} hybk
 *   跌停池：只回 `tc`（家数），`pool` 实测恒为空数组 —— 见报告，不编列表。
 *
 * 限速：全局 token bucket + 按 host 分桶（照 _nr-core-ref/core/sectors/sources.js）。
 *   push2ex 单发节奏 2/s，因为东财对单 IP 突发会直接 rc=102 / 连接重置；
 *   rc 非 0 一律当失败重试（102/206 是限流码，不是业务空结果）。
 *
 * 缺失一律 null：拿不到就是 null，绝不写 0 兜底。
 */

const { fetchText, feedError } = require('./http-utils.js');
const { recentDays } = require('./hotpool-dates.js');

const EM_UT = '7eea3edcaed734bea9cbfc24409ed989';
const EM_BASE = 'https://push2ex.eastmoney.com';
const EM_REFERER = 'https://quote.eastmoney.com/';
const POOL_PAGE_SIZE = 300;
/** 不传候选日时的默认回退天数（含今天）。 */
const DEFAULT_CANDIDATES = 3;

/** 分 host 限速桶（只列本模块会用到的 host）。 */
const HOST_LIMITS = {
  'push2ex.eastmoney.com': 2,
};
const RATE_PER_SEC = 2;
const RATE_BURST = 4;

/** rc 非 0 的重试间隔（毫秒）：102/206 是限流，退一下就好。 */
const RC_RETRY_DELAYS = [400, 1200, 2500];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 与线上同款「非法即 null」的数值清洗。 */
function num(v, d = null) {
  const n = Number(v);
  return v === null || v === undefined || v === '' || !Number.isFinite(n) ? d : n;
}

/** 从 URL 取 host（限速分桶用）。 */
function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * 全局限速器：全局 token bucket + 每 host 独立 bucket。
 * 一个源被限流不会拖垮其它源（直接照搬 core/sectors/sources.js:71-126 的语义）。
 */
function createRateLimiter({ maxPerSec = RATE_PER_SEC, burst = RATE_BURST, hostLimits = HOST_LIMITS } = {}) {
  const global = { tokens: burst, last: Date.now() };
  const hosts = new Map();
  const window = [];
  let total = 0;
  const byHost = new Map();

  const stateOf = (host) => {
    const limit = hostLimits[host] ?? maxPerSec;
    let s = hosts.get(host);
    if (!s) {
      s = { tokens: Math.min(burst, limit), last: Date.now(), limit };
      hosts.set(host, s);
    }
    return s;
  };
  const refill = (s, rate, cap) => {
    const now = Date.now();
    s.tokens = Math.min(cap, s.tokens + Math.max(0, (now - s.last) / 1000) * rate);
    s.last = now;
  };

  return {
    async acquire(host = '') {
      for (;;) {
        refill(global, maxPerSec, burst);
        const hs = host ? stateOf(host) : null;
        if (hs) refill(hs, hs.limit, Math.min(burst, hs.limit));
        if (global.tokens >= 1 && (!hs || hs.tokens >= 1)) {
          global.tokens -= 1;
          if (hs) hs.tokens -= 1;
          total += 1;
          const key = host || '(direct)';
          byHost.set(key, (byHost.get(key) || 0) + 1);
          window.push(Date.now());
          return;
        }
        const needGlobal = Math.max(0, 1 - global.tokens);
        const needHost = hs ? Math.max(0, 1 - hs.tokens) : 0;
        const hostRate = hs ? hs.limit : maxPerSec;
        const ms = Math.ceil(Math.max(needGlobal / maxPerSec, needHost / hostRate) * 1000) + 5;
        await sleep(Math.min(ms, 1000));
      }
    },
    stats() {
      const now = Date.now();
      while (window.length && now - window[0] > 10_000) window.shift();
      return { total, perSec: window.length / 10, byHost: Object.fromEntries(byHost) };
    },
  };
}

let sharedLimiter = null;
function defaultLimiter() {
  if (!sharedLimiter) sharedLimiter = createRateLimiter();
  return sharedLimiter;
}

/**
 * push2ex 取 JSON。rc 非 0 一律抛（102/206 是限流码，不是「今天没有」）。
 * @returns {Promise<object>} 上游原始响应
 */
async function emJson(path, date, { pagesize = POOL_PAGE_SIZE, sort = 'fbt:asc', timeoutMs = 15_000, limiter } = {}) {
  const p = new URLSearchParams({
    ut: EM_UT,
    dpt: 'wz.ztzt',
    Pageindex: '0',
    pagesize: String(pagesize),
    sort,
  });
  if (date) p.set('date', String(date));
  const url = `${EM_BASE}${path}?${p.toString()}`;
  const gate = limiter || defaultLimiter();

  let lastErr = null;
  for (let attempt = 0; attempt <= RC_RETRY_DELAYS.length; attempt += 1) {
    try {
      await gate.acquire(hostOf(url));
      const buf = await fetchText(url, { timeoutMs, headers: { Referer: EM_REFERER } });
      if (!buf) throw feedError('东财行情接口无响应，请稍后重试', `push2ex ${path} date=${date} 无响应`);
      let j;
      try {
        j = JSON.parse(buf.toString('utf8'));
      } catch {
        throw feedError('东财行情接口返回异常，请稍后重试', `push2ex ${path} 坏 JSON: ${buf.toString('utf8').slice(0, 120)}`);
      }
      const rc = num(j && j.rc);
      if (rc !== 0) {
        throw feedError('东财行情接口被限流，请稍后重试', `push2ex ${path} rc=${rc} date=${date}`);
      }
      return j;
    } catch (e) {
      lastErr = e;
      if (attempt >= RC_RETRY_DELAYS.length) break;
      await sleep(RC_RETRY_DELAYS[attempt]);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// 行 → 领域对象
// ---------------------------------------------------------------------------

/** 涨停池行。*/
function mapZtRow(x = {}) {
  const zttj = x.zttj && typeof x.zttj === 'object' ? x.zttj : {};
  return {
    code: x.c == null ? null : String(x.c),
    name: x.n ?? null,
    industry: x.hybk ?? null,
    lianban: num(x.lbc),
    firstLimitTime: num(x.fbt),
    lastLimitTime: num(x.lbt),
    sealFund: num(x.fund),
    sealRatio: num(x.hs),
    amount: num(x.amount),
    floatMarketCap: num(x.ltsz),
    totalMarketCap: num(x.tshare),
    changePct: num(x.zdp),
    price: num(x.p), // ⚠️ 单位是「分」（19260 = 19.26 元）
    brokenCount: num(x.zbc),
    days: num(zttj.days),
    consecutive: num(zttj.ct),
    source: 'limitup',
    // 以下别名与线上 core/hotpool.js 的字段名保持一致， ladder()/标签 直接用这些名字。
    fund: num(x.fund), // 封单额（元）
    floatCap: num(x.ltsz),
    turnover: num(x.hs),
    openTimes: num(x.zbc),
    stat: zttj && typeof zttj === 'object' ? `${num(zttj.days)}天${num(zttj.ct)}板` : null,
  };
}

/** 炸板池行。*/
function mapZbRow(x = {}) {
  const zttj = x.zttj && typeof x.zttj === 'object' ? x.zttj : {};
  return {
    code: x.c == null ? null : String(x.c),
    name: x.n ?? null,
    industry: x.hybk ?? null,
    brokenCount: num(x.zbc),
    changePct: num(x.zdp),
    amplitude: num(x.zs),
    firstLimitTime: num(x.fbt),
    amount: num(x.amount),
    floatMarketCap: num(x.ltsz),
    totalMarketCap: num(x.tshare),
    turnoverRate: num(x.hs),
    price: num(x.p), // 单位是「分」
    limitPrice: num(x.ztp), // 单位是「分」
    days: num(zttj.days),
    consecutive: num(zttj.ct),
    source: 'broken',
  };
}

/** 跌停池行。实测该接口不回列表，mapper 只是防御性保留（字段按涨停池同构猜测）。 */
function mapDtRow(x = {}) {
  const zttj = x.zttj && typeof x.zttj === 'object' ? x.zttj : {};
  return {
    code: x.c == null ? null : String(x.c),
    name: x.n ?? null,
    industry: x.hybk ?? null,
    changePct: num(x.zdp),
    amount: num(x.amount),
    floatMarketCap: num(x.ltsz),
    firstLimitTime: num(x.fbt),
    days: num(zttj.days),
    consecutive: num(zttj.ct),
    source: 'down',
  };
}

/**
 * 三种池的取数策略。
 *
 * ⚠️ 跌停池：2026-11-23 实测 `getTopicDTPool` 只回 `tc`（家数），`pool` 恒为 []。
 *    所以 accept 只看「data 存在」，rows 会是空数组，`listAvailable=false`。
 *    家数用 fenbu['-11'] 交叉验证（见 fetchZdfenBu）。
 */
const POOL_KINDS = {
  zt: {
    path: '/getTopicZTPool',
    label: '涨停池',
    mapper: mapZtRow,
    accept: (data) => Array.isArray(data && data.pool) && data.pool.length > 0,
  },
  zb: {
    path: '/getTopicZBPool',
    label: '炸板池',
    mapper: mapZbRow,
    // 炸板数真的为 0 的日子（极少）也算有效数据，不能当成「这天没数据」回退。
    accept: (data) => (Array.isArray(data && data.pool) && data.pool.length > 0) || num(data && data.tc) === 0,
  },
  dt: {
    path: '/getTopicDTPool',
    label: '跌停池',
    mapper: mapDtRow,
    accept: (data) => Array.isArray(data && data.pool),
  },
};

/**
 * 取一种池。按候选交易日逐个试（最近的在前），拿到就返回。
 * @returns {Promise<{ok:boolean, kind:string, date:?string, qdate:?string, tc:?number, count:number, rows:Array, listAvailable:boolean, tried:Array, errors:Object}>}
 */
async function fetchPool(kind, candidates, opts = {}) {
  const spec = POOL_KINDS[kind];
  if (!spec) throw feedError('内部配置错误：未知的池类型', `unknown pool kind: ${kind}`);
  const limiter = opts.limiter || defaultLimiter();
  const dates = Array.isArray(candidates) ? candidates : [];
  const errors = {};
  // 「接口通了但没数据」（休市/未发布）与「接口挂了」是两回事：前者不该计入 degraded。
  let sawData = false;

  for (const date of dates) {
    try {
      const j = await emJson(spec.path, date, { limiter, timeoutMs: opts.timeoutMs });
      const data = j && j.data;
      if (!data) {
        errors[date] = '上游无 data 字段';
        continue;
      }
      sawData = true;
      if (!spec.accept(data)) {
        errors[date] = `无有效数据（tc=${num(data.tc)}，pool=${Array.isArray(data.pool) ? data.pool.length : 'n/a'}）`;
        continue;
      }
      const rows = (Array.isArray(data.pool) ? data.pool : []).map(spec.mapper).filter((r) => r && r.code);
      return {
        ok: true,
        kind,
        date,
        qdate: data.qdate == null ? null : String(data.qdate),
        tc: num(data.tc),
        count: rows.length,
        rows,
        listAvailable: rows.length > 0,
        tried: dates.slice(0, dates.indexOf(date) + 1),
        errors,
        reason: 'ok',
      };
    } catch (e) {
      errors[date] = e && e.message ? e.message : String(e);
    }
  }

  // 失败要带一个 `error` 摘要：buildPool 靠 `part.error && part.reason !== 'no-data'`
  // 判定 degraded，只给 `errors` 对象判不出来（单源挂掉却显示「无降级」）。
  const error = Object.keys(errors).length ? errors[Object.keys(errors).slice(-1)[0]] : null;
  return {
    ok: false,
    kind,
    date: null,
    qdate: null,
    tc: null,
    count: 0,
    rows: [],
    listAvailable: false,
    tried: dates,
    errors,
    error,
    reason: sawData ? 'no-data' : 'error',
  };
}

/** 涨停池（候选日里最近的一天）。 */
function fetchZtPool(candidates, opts = {}) {
  return fetchPool('zt', candidates || recentDays(DEFAULT_CANDIDATES), opts);
}

/** 炸板池。 */
function fetchZbPool(candidates, opts = {}) {
  return fetchPool('zb', candidates || recentDays(DEFAULT_CANDIDATES), opts);
}

/**
 * 跌停池。**只拿家数**：实测接口不回列表，别指望 rows。
 * 返回值里 `listAvailable=false`、`count=0` 是真实情况，不是抓取失败。
 */
function fetchDtPool(candidates, opts = {}) {
  return fetchPool('dt', candidates || recentDays(DEFAULT_CANDIDATES), opts);
}

// ---------------------------------------------------------------------------
// 全市场涨跌分布
// ---------------------------------------------------------------------------

/** 23 个单键对象 → { 桶: 数量 }。桶是字符串键（'-11'..'11'）。 */
function normalizeFenbu(fenbu) {
  const out = {};
  if (!Array.isArray(fenbu)) return out;
  for (const item of fenbu) {
    if (!item || typeof item !== 'object') continue;
    for (const [k, v] of Object.entries(item)) {
      const n = Number(v);
      const bucket = Number(k);
      if (!Number.isFinite(n) || !Number.isFinite(bucket)) continue;
      out[String(bucket)] = n;
    }
  }
  return out;
}

/**
 * 全市场涨跌分布 → { up, down, flat }。
 *
 * 键位含义已用两个独立接口交叉验证过（2026-11-23 实测）：
 *   fenbu['11']  = 146 与 getTopicZTPool 的 data.tc = 146（涨停数）一致
 *   fenbu['-11'] = 3   与 getTopicDTPool 的 data.tc = 3（跌停数）一致
 * 所以 11 = 涨超 10%、10 = 涨 9~10% …… 1 = 涨 0~1%、0 = 平盘、-1 = 跌 0~1% …… -11 = 跌超 10%。
 */
function breadthFromFenbu(fenbu) {
  const empty = { up: null, down: null, flat: null };
  if (!fenbu || typeof fenbu !== 'object') return empty;
  let up = 0;
  let down = 0;
  let flat = 0;
  for (const [k, v] of Object.entries(fenbu)) {
    const bucket = Number(k);
    const n = Number(v);
    if (!Number.isFinite(n) || !Number.isFinite(bucket)) continue;
    if (bucket >= 1) up += n;
    else if (bucket <= -1) down += n;
    else flat += n;
  }
  if (up + down + flat <= 0) return empty;
  return { up, down, flat };
}

/**
 * 全市场涨跌分布。
 *
 * ⚠️ 实测 `date` 参数被忽略：传 20261120 / 20261119 都回今天（qdate=20261123）的同一份分布。
 *    所以历史日的市场宽度拿不到，只能反映「最近一个交易日定格」。日期以 qdate 为准。
 */
async function fetchZdfenBu(candidates, opts = {}) {
  const limiter = opts.limiter || defaultLimiter();
  const dates = Array.isArray(candidates) ? candidates : recentDays(DEFAULT_CANDIDATES);
  const errors = {};
  const tried = [];

  for (const date of dates) {
    tried.push(date);
    try {
      const j = await emJson('/getTopicZDFenBu', date, { limiter, pagesize: 5, timeoutMs: opts.timeoutMs });
      const data = j && j.data;
      const raw = data && data.fenbu;
      if (!Array.isArray(raw) || raw.length === 0) {
        errors[date] = 'fenbu 为空';
        continue;
      }
      const flat = normalizeFenbu(raw);
      const breadth = breadthFromFenbu(flat);
      return {
        ok: true,
        date: data.qdate == null ? date : String(data.qdate),
        qdate: data.qdate == null ? null : String(data.qdate),
        up: breadth.up,
        down: breadth.down,
        flat: breadth.flat,
        limitUp: flat['11'] ?? null,
        limitDown: flat['-11'] ?? null,
        raw,
        fenbu: flat,
        tried,
        errors,
      };
    } catch (e) {
      errors[date] = e && e.message ? e.message : String(e);
    }
  }

  const keys = Object.keys(errors);
  return {
    ok: false,
    date: null,
    qdate: null,
    up: null,
    down: null,
    flat: null,
    limitUp: null,
    limitDown: null,
    raw: null,
    fenbu: null,
    tried,
    errors,
    error: keys.length ? errors[keys[keys.length - 1]] : null,
  };
}

module.exports = {
  EM_UT,
  EM_BASE,
  POOL_PAGE_SIZE,
  HOST_LIMITS,
  RATE_PER_SEC,
  RATE_BURST,
  num,
  hostOf,
  createRateLimiter,
  defaultLimiter,
  emJson,
  mapZtRow,
  mapZbRow,
  mapDtRow,
  fetchPool,
  fetchZtPool,
  fetchZbPool,
  fetchDtPool,
  normalizeFenbu,
  breadthFromFenbu,
  fetchZdfenBu,
};
