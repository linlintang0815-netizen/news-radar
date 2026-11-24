'use strict';

/**
 * 热点池（涨停 / 炸板 / 跌停 / 涨跌分布 / 同花顺热榜 / 连板梯队）—— 端侧抓取层。
 *
 * 数据源全部直连公开接口，不经过任何自建服务器：
 *   1. 东财 push2ex 涨停池   push2ex.eastmoney.com/getTopicZTPool   当日，盘中实时
 *   2. 东财 push2ex 炸板池   push2ex.eastmoney.com/getTopicZBPool   当日
 *   3. 东财 push2ex 跌停池   push2ex.eastmoney.com/getTopicDTPool   当日（**只回家数**）
 *   4. 东财 push2ex 涨跌分布 push2ex.eastmoney.com/getTopicZDFenBu  当日定格
 *   5. 同花顺人气榜         dq.10jqka.com.cn                      当日，小时级
 *
 * 与线上 core/hotpool.js 的差异（都是刻意的）：
 *   · 龙虎榜拆到 billboard.js（收盘后才发布，独立 TTL / 独立回退节奏）。
 *   · 多了炸板池、跌停池、涨跌分布三个源，用于情绪温度计与交叉验证。
 *   · 缓存落在 Electron userData（由 hotpool-cache.js 解析），不再用 DSH home。
 *
 * ⚠️ 缺失一律 null：某一路取不到就只让那一路缺失（`counts` 对应项为 null），
 *    绝不写 0 冒充「今天没有涨停」。全部源都挂时 buildPool **不抛错**，而是返回
 *    一个 `ok:false` + `degraded:true` + `errors` 非空的池子（诚实的全 null，
 *    不是假空）；getPool 只在 buildPool 真的抛异常时才回落陈旧缓存并置 `stale:true`。
 */

const { join } = require('./storage').path;

const { resolveCacheDir, readJsonFile, atomicWriteJson } = require('./hotpool-cache.js');
const {
  poolTargetDate,
  recentDays,
  needRefresh,
  sameDay,
} = require('./hotpool-dates.js');
const {
  fetchZtPool,
  fetchZbPool,
  fetchDtPool,
  fetchZdfenBu,
  defaultLimiter,
} = require('./hotpool-push2ex.js');
const { fetchThsHot } = require('./hotpool-ths.js');
const { fetchQuotes } = require('./quotes.js');
const { marketOf } = require('./theme-expand.js');

/** 常规缓存 TTL：60 秒（盘中够用，又不至于把上游打死）。 */
const DEFAULT_CACHE_TTL_MS = 60_000;
/** 历史快照保留多少个交易日。 */
const HISTORY_KEEP = 20;
/** 实时行情：腾讯单批 ≤ 40 个代码；1 req/s 限速沿用 buildPool 注入的 limiter。 */
const QUOTE_BATCH = 40;
const QUOTE_GATE = 'https://qt.gtimg.cn/q=';

/**
 * 泛概念黑名单：这些「概念」几乎每只票都挂，作为题材没有区分度。
 * 与线上 core/hotpool.js:33-39 完全一致。
 */
const GENERIC_CONCEPTS = new Set([
  '同花顺漂亮100', '同花顺出海50', '科创次新股', '注册制次新股', '融资融券', '深股通', '沪股通',
  '标准普尔', 'MSCI中国', '富时罗素', '机构重仓', '基金重仓', 'QFII重仓', '社保重仓', '券商重仓',
  '预盈预增', '预亏预减', '专精特新', '百元股', '低价股', '次新股', '创业板综', '昨日涨停',
  '昨日连板', '转债标的', 'AH股', 'B股', 'GDR', '中字头', '国企改革', '央企改革', '高送转',
  '年报预增', '中报预增', '季报预增', '股权转让', '并购重组', '举牌', '增持回购',
]);

// ---------------------------------------------------------------------------
// 合并 / 标签（与线上 core/hotpool.js:278-372 同语义）
// ---------------------------------------------------------------------------

/**
 * 把各源按代码合并成一只票一条记录，sources 标出它上过哪些榜。
 * @param {{limitup?:Array, billboard?:Array, hot?:Array}} parts
 */
function mergeParts({ limitup = [], billboard = [], hot = [] } = {}) {
  const byCode = new Map();
  const touch = (code, name) => {
    const k = String(code);
    let s = byCode.get(k);
    if (!s) {
      s = { code: k, name: String(name || ''), sources: [], industry: '', concepts: [] };
      byCode.set(k, s);
    }
    if (!s.name && name) s.name = String(name);
    return s;
  };
  const mark = (s, tag) => {
    if (!s.sources.includes(tag)) s.sources.push(tag);
  };

  for (const x of limitup || []) {
    if (!x || !x.code) continue;
    const s = touch(x.code, x.name);
    mark(s, 'limitup');
    s.industry = s.industry || x.industry;
    s.lianban = x.lianban;
    s.fund = x.fund;
    s.limitUpAmount = x.amount;
    s.turnover = x.turnover;
    s.floatCap = x.floatCap;
    s.firstLimitTime = x.firstLimitTime;
    s.openTimes = x.openTimes;
    s.stat = x.stat;
    s.changePct = s.changePct ?? 10;
  }
  for (const x of billboard || []) {
    if (!x || !x.code) continue;
    const s = touch(x.code, x.name);
    mark(s, 'billboard');
    s.netBuy = x.netBuy;
    s.billboardBuy = x.buyAmt;
    s.billboardSell = x.sellAmt;
    s.explanation = x.explanation;
    if (s.changePct == null) s.changePct = x.changePct;
  }
  for (const x of hot || []) {
    if (!x || !x.code) continue;
    const s = touch(x.code, x.name);
    mark(s, 'hot');
    s.hotOrder = x.hotOrder;
    s.hotRate = x.hotRate;
    s.popularityTag = x.popularityTag;
    s.summary = x.summary;
    if (s.changePct == null) s.changePct = x.changePct;
    for (const c of (x.concepts || [])) if (!s.concepts.includes(c)) s.concepts.push(c);
  }

  const stocks = [...byCode.values()].filter((s) => s.name);
  // 上榜次数多的排前面，其次按热榜排名
  stocks.sort((a, b) => b.sources.length - a.sources.length || (a.hotOrder || 9999) - (b.hotOrder || 9999));
  return stocks;
}

/**
 * 把一只票的榜单事实压成人能读的短标签（「5板」「热榜#1」「龙虎净买1.42亿」）。
 * 与线上 core/hotpool.js:338-350 同语义。
 */
function stockTags(s) {
  const tags = [];
  if (s.sources.includes('limitup')) {
    tags.push(s.lianban > 1 ? `${s.lianban}板` : '涨停');
    if (s.stat && s.stat !== `${s.lianban}天${s.lianban}板`) tags.push(s.stat);
  }
  if (s.sources.includes('hot') && s.hotOrder) tags.push(`热榜#${s.hotOrder}`);
  if (s.sources.includes('billboard')) {
    const n = Number(s.netBuy) || 0;
    tags.push(`龙虎${n >= 0 ? '净买' : '净卖'}${Math.abs(n / 1e8).toFixed(2)}亿`);
  }
  return tags;
}

/** code → 榜单元信息。 */
function hotMetaMap(stocks) {
  const m = new Map();
  for (const s of stocks || []) {
    m.set(String(s.code), {
      code: String(s.code),
      name: s.name,
      lists: (s.sources || []).slice(),
      tags: stockTags(s),
      lianban: s.lianban || 0,
      hotOrder: s.hotOrder || 0,
      netBuy: s.netBuy ?? null,
      industry: s.industry || '',
      concepts: (s.concepts || []).slice(0, 4),
      summary: s.summary || '',
      days: s.days || 1,
      isNew: s.isNew === true,
    });
  }
  return m;
}

/**
 * 连板梯队：把热点池里的涨停股按连板数分层，高的在前。
 * 不引入新数据源 —— 连板数、首封时间、封单额都已经在涨停池里。
 * 同层内按首封时间升序（封得早 = 强度大），并列时按封单额降序。
 *
 * 与线上 core/hotpool.js:492-517 同语义。
 */
function buildLadder(pool, { minLianban = 1 } = {}) {
  const all = pool && Array.isArray(pool.stocks) ? pool.stocks : [];
  const stocks = all.filter((s) => Number(s.lianban) >= minLianban);
  const byTier = new Map();
  for (const s of stocks) {
    const n = Number(s.lianban) || 1;
    if (!byTier.has(n)) byTier.set(n, []);
    byTier.get(n).push(s);
  }
  const sealAt = (s) => Number(s.firstLimitTime) || 999999;
  const tiers = [...byTier.keys()]
    .sort((a, b) => b - a)
    .map((n) => {
      const list = byTier.get(n).sort(
        (a, b) => sealAt(a) - sealAt(b) || (Number(b.fund) || 0) - (Number(a.fund) || 0),
      );
      return { lianban: n, count: list.length, stocks: list };
    });
  return {
    date: (pool && pool.poolDate) || null,
    limitUpDate: (pool && pool.limitUpDate) || null,
    minLianban,
    total: stocks.length,
    tiers,
    maxBoard: tiers.length ? tiers[0].lianban : null,
  };
}

// ---------------------------------------------------------------------------
// 落盘
// ---------------------------------------------------------------------------

function poolPath(cacheDir) {
  return join(cacheDir, '.newsradar-hotpool.json');
}

function historyPath(cacheDir) {
  return join(cacheDir, '.newsradar-hotpool-history.json');
}

/** 读池子缓存。不抛。 */
function readPool(cacheDir) {
  const dir = resolveCacheDir(cacheDir);
  if (!dir) return { ok: false, pool: null, error: 'no-cache-dir' };
  const r = readJsonFile(poolPath(dir));
  if (!r.ok) return { ok: false, pool: null, error: r.error };
  const pool = r.value;
  if (!pool || typeof pool !== 'object' || !Array.isArray(pool.stocks)) {
    return { ok: false, pool: null, error: 'bad-shape' };
  }
  return { ok: true, pool, file: poolPath(dir), bytes: r.bytes };
}

/** 原子写池子。 */
function savePool(cacheDir, pool) {
  const dir = resolveCacheDir(cacheDir);
  if (!dir) return { ok: false, error: 'no-cache-dir' };
  return atomicWriteJson(poolPath(dir), pool);
}

function loadHistory(cacheDir) {
  const dir = resolveCacheDir(cacheDir);
  if (!dir) return { days: {} };
  const r = readJsonFile(historyPath(dir));
  if (!r.ok || !r.value || typeof r.value !== 'object' || !r.value.days || typeof r.value.days !== 'object') {
    return { days: {} };
  }
  return { at: r.value.at ?? null, days: r.value.days };
}

/**
 * 「每天做一次」的落点：把当日池子记进历史，并给每只票算出
 *   days   连续在榜天数（含今天）
 *   isNew  今天是不是连续在榜的第 1 天
 *
 * ⚠️ 护栏（线上事故）：`limitUpDate` 与 `poolDate` 未对齐时不记历史。
 *    否则历史日的股票会被记到今天的键上，之后当天真池子到来时旧 days 被沿用
 *    （已记过的 code 不再重算），连续在榜天数就多算了一天。
 *
 * 与线上 core/hotpool.js:574-618 同语义。
 */
function recordHistory(cacheDir, pool, { keep = HISTORY_KEEP } = {}) {
  const dir = resolveCacheDir(cacheDir);
  const hist = loadHistory(cacheDir);
  const date = pool.poolDate || null;
  const limitUpDate = (pool.sources && pool.sources.limitUp && pool.sources.limitUp.date) || pool.limitUpDate || null;

  if (!dir || !date) return { date, prevDate: '', newCount: 0, total: 0, kept: Object.keys(hist.days).length, saved: false, skipped: true, reason: 'no-cache-or-date' };
  if (!sameDay(limitUpDate, date)) {
    return { date, prevDate: '', newCount: 0, total: 0, kept: Object.keys(hist.days).length, saved: false, skipped: true, reason: 'date-mismatch' };
  }

  const dates = Object.keys(hist.days).sort();
  const prevDate = dates.filter((d) => d < date).pop() || '';
  const prevDays = prevDate && hist.days[prevDate] ? hist.days[prevDate].days || {} : {};

  const today = hist.days[date];
  const days = today && today.days ? { ...today.days } : {};
  const codes = (pool.stocks || []).map((s) => String(s.code));
  for (const code of codes) {
    if (days[code]) continue; // 当天已记过：沿用，避免重复刷新把天数刷高
    days[code] = prevDays[code] ? prevDays[code] + 1 : 1;
  }

  let newCount = 0;
  for (const s of pool.stocks || []) {
    s.days = days[String(s.code)] || 1;
    s.isNew = s.days === 1;
    if (s.isNew) newCount += 1;
  }

  hist.days[date] = { at: Date.now(), count: codes.length, codes, days };
  const all = Object.keys(hist.days).sort();
  for (const d of all.slice(0, Math.max(0, all.length - keep))) delete hist.days[d];

  const saved = atomicWriteJson(historyPath(dir), { at: Date.now(), days: hist.days }).ok;
  return { date, prevDate, newCount, total: codes.length, kept: Object.keys(hist.days).length, saved, skipped: false };
}

// ---------------------------------------------------------------------------
// 取数
// ---------------------------------------------------------------------------

/** 失败时的占位 part（rows 空、tc null），保证下游能安全取字段。 */
function failedPart(key, err) {
  return {
    ok: false,
    key,
    rows: [],
    tc: null,
    count: 0,
    date: null,
    qdate: null,
    error: err ? (err.message || String(err)) : 'fetch failed',
  };
}

/**
 * 用实时行情覆盖列表里的涨幅。
 *
 * 为什么必须做：龙虎榜是上一交易日收盘后才发布的，它的 changePct 是昨天的涨跌幅；
 * 同花顺热榜的涨跌幅也可能滞后。合并进热点池后，UI 的「涨幅」列会把昨天的数值
 * 当成今天的显示。腾讯行情是实时口径，统一以它为准。
 *
 * 拿不到报价的票按仓库铁律「缺失一律 null」处理：昨榜数值直接抹掉；只有本身
 * 来自涨停池（东财当日数据）的票才保留原涨幅，绝不拿上一交易日的数冒充今天。
 *
 * @returns {Promise<{ok:boolean, skipped:boolean, updated:number, missing:string[], quoteAt:?string, errors:string[]}>}
 */
async function applyLiveQuotes(stocks, opts = {}) {
  const list = (Array.isArray(stocks) ? stocks : []).filter((s) => s && s.code);
  if (!list.length) return { ok: false, skipped: true, updated: 0, missing: [], quoteAt: null, errors: [] };

  const limiter = opts.limiter || defaultLimiter();
  const logger = opts.logger || (() => {});
  const timeoutMs = Number.isFinite(opts.quoteTimeoutMs) ? opts.quoteTimeoutMs : 5000;
  const entries = list.map((s) => ({
    key: String(s.code),
    code: String(s.code),
    market: marketOf(s.code),
    type: '股',
    name: s.name,
  }));

  const byKey = new Map();
  const errors = [];
  const batches = Math.ceil(entries.length / QUOTE_BATCH);
  for (let i = 0; i < entries.length; i += QUOTE_BATCH) {
    const batch = entries.slice(i, i + QUOTE_BATCH);
    try {
      await limiter.acquire(QUOTE_GATE);
      const r = await fetchQuotes(batch, { timeoutMs });
      for (const q of r.quotes || []) if (q && q.key) byKey.set(String(q.key), q);
      if (r.error) errors.push(r.error);
      for (const e of r.errors || []) if (e && !errors.includes(e)) errors.push(e);
    } catch (e) {
      const msg = `行情批次 ${i / QUOTE_BATCH + 1}/${batches} 异常：${e && e.message ? e.message : e}`;
      logger('warn', msg);
      errors.push(msg);
    }
  }

  let quoteAt = null;
  const missing = [];
  for (const s of list) {
    const code = String(s.code);
    const q = byKey.get(code);
    if (!q) {
      missing.push(code);
      if (!s.sources || !s.sources.includes('limitup')) s.changePct = null;
      s.quoteAt = null;
      continue;
    }
    const pct = Number(q.changePct);
    s.changePct = Number.isFinite(pct) ? pct : null;
    const price = Number(q.price);
    s.price = Number.isFinite(price) ? price : null;
    const change = Number(q.change);
    s.change = Number.isFinite(change) ? change : null;
    s.quoteAt = q.time || null;
    if (q.time && (!quoteAt || q.time > quoteAt)) quoteAt = q.time;
  }
  if (errors.length) logger('warn', `[hotpool] 实时行情覆盖失败：${errors.join('；')}`);
  return { ok: byKey.size > 0, skipped: false, updated: byKey.size, missing, quoteAt, errors };
}

/**
 * 抓一遍全部源并合成池子。
 *
 * @param {{cacheDir?:string, now?:Date, limiter?:object, logger?:Function,
 *          thsEnabled?:boolean, billboard?:{ok:boolean,date:?string,rows:Array},
 *          cacheTtlMs?:number, tries?:number}} [opts]
 * @returns {Promise<object>} pool
 */
async function buildPool(opts = {}) {
  const now = opts.now || new Date();
  const cacheDir = resolveCacheDir(opts.cacheDir);
  const limiter = opts.limiter || defaultLimiter();
  const logger = opts.logger || (() => {});
  const thsEnabled = opts.thsEnabled !== false;
  const candidates = recentDays(8, now);

  const tasks = [
    fetchZtPool(candidates, { limiter }),
    fetchZbPool(candidates, { limiter }),
    fetchDtPool(candidates, { limiter }),
    fetchZdfenBu(candidates, { limiter }),
    thsEnabled
      ? fetchThsHot({ limiter, logger })
      : Promise.resolve({ ok: false, skipped: true, rows: [], count: 0, error: null }),
  ];
  // 单源失败只让该源缺失（allSettled 收口），不拖垮整个池子。
  const settled = await Promise.allSettled(tasks);
  const [limitupRaw, brokenRaw, downRaw, fenbuRaw, thsRaw] = settled.map((s, i) => {
    const keys = ['limitup', 'broken', 'limitDown', 'fenbu', 'thsHot'];
    if (s.status === 'fulfilled' && s.value) return s.value;
    const err = s.reason instanceof Error ? s.reason : new Error(String(s.reason));
    return failedPart(keys[i], err);
  });

  // 龙虎榜由调用方注入（它有自己的 TTL 与回退节奏，见 billboard.js）。
  const billboard = opts.billboard && typeof opts.billboard === 'object' ? opts.billboard : { ok: false, date: null, rows: [] };
  const billboardRows = Array.isArray(billboard.rows) ? billboard.rows : [];

  const errors = {};
  const failed = {};
  for (const [key, part] of [
    ['limitup', limitupRaw],
    ['broken', brokenRaw],
    ['limitDown', downRaw],
    ['fenbu', fenbuRaw],
    ['thsHot', thsRaw],
  ]) {
    // 「接口通了但没数据」（休市/未发布）不算失败，不进 errors —— 否则休市日永远降级。
    if (part && !part.ok && part.error && part.reason !== 'no-data') {
      errors[key] = part.error;
      failed[key] = true;
    }
  }

  const stocks = mergeParts({
    limitup: limitupRaw.rows || [],
    billboard: billboardRows,
    hot: thsRaw.rows || [],
  });

  // 龙虎榜涨幅是上一交易日的，必须用今天的行情覆盖，否则 UI 会把昨榜涨跌显示成今天的。
  const quote = opts.liveQuotes === false
    ? { ok: false, skipped: true, updated: 0, missing: [], quoteAt: null, errors: [] }
    : await applyLiveQuotes(stocks, { limiter, logger, quoteTimeoutMs: opts.quoteTimeoutMs });

  const poolDate = poolTargetDate(now);
  // 只要有一路真出了数据就算可用；全挂时 ok:false（上层据此决定不刷新 UI）。
  const anyData = [limitupRaw, brokenRaw, downRaw, thsRaw].some((p) => p && p.ok === true) || billboardRows.length > 0;
  const pool = {
    v: 1,
    ok: anyData,
    poolDate,
    limitUpDate: limitupRaw.date || null,
    billboardDate: billboard.date || null,
    qdate: limitupRaw.qdate || fenbuRaw.qdate || null,
    // 实时行情覆盖结果：quoteAt 是上游报价时间，不是本进程抓取时间。
    quote: {
      ok: quote.ok,
      skipped: quote.skipped,
      quoteAt: quote.quoteAt,
      updated: quote.updated,
      missing: quote.missing,
      errors: quote.errors,
    },
    fetchedAt: now.getTime(),
    refreshMs: Number.isFinite(opts.cacheTtlMs) ? opts.cacheTtlMs : DEFAULT_CACHE_TTL_MS,
    tries: Number.isFinite(opts.tries) ? opts.tries : 0,
    counts: {
      limitUp: failed.limitup ? null : (limitupRaw.tc ?? limitupRaw.count ?? null),
      broken: failed.broken ? null : (brokenRaw.tc ?? null),
      limitDown: failed.limitDown ? null : (downRaw.tc ?? null),
      thsHot: failed.thsHot ? null : thsRaw.count,
      // 龙虎榜「ok 且有 0 条」是真实的 0，只有「没拿到」才是 null。
      billboard: billboard.ok === true ? billboardRows.length : null,
      merged: stocks.length,
    },
    // 市场宽度（fenbu）：up/down/flat 与「家数口径」的涨停/跌停，用于情绪温度计。
    breadth: {
      up: fenbuRaw.up ?? null,
      down: fenbuRaw.down ?? null,
      flat: fenbuRaw.flat ?? null,
      limitUp: fenbuRaw.limitUp ?? null,
      limitDown: fenbuRaw.limitDown ?? null,
    },
    errors,
    degraded: Object.keys(errors).length > 0,
    stocks,
    broken: brokenRaw.rows || [],
    limitDownRows: downRaw.rows || [],
    sources: {
      limitUp: {
        ok: limitupRaw.ok,
        date: limitupRaw.date || null,
        qdate: limitupRaw.qdate || null,
        tc: limitupRaw.tc ?? null,
        count: limitupRaw.count ?? 0,
        listAvailable: limitupRaw.listAvailable === true,
        tried: limitupRaw.tried || [],
        errors: limitupRaw.errors || {},
        reason: limitupRaw.reason || null,
      },
      broken: {
        ok: brokenRaw.ok,
        date: brokenRaw.date || null,
        qdate: brokenRaw.qdate || null,
        tc: brokenRaw.tc ?? null,
        count: brokenRaw.count ?? 0,
        tried: brokenRaw.tried || [],
        errors: brokenRaw.errors || {},
        reason: brokenRaw.reason || null,
      },
      limitDown: {
        ok: downRaw.ok,
        date: downRaw.date || null,
        qdate: downRaw.qdate || null,
        tc: downRaw.tc ?? null,
        count: downRaw.count ?? 0,
        // ⚠️ 实测 pool 恒为空：列表不可得，只有家数。下游别指望 limitDownRows。
        listAvailable: downRaw.listAvailable === true,
        tried: downRaw.tried || [],
        errors: downRaw.errors || {},
        reason: downRaw.reason || null,
      },
      fenbu: {
        ok: fenbuRaw.ok,
        date: fenbuRaw.date || null,
        qdate: fenbuRaw.qdate || null,
        up: fenbuRaw.up ?? null,
        down: fenbuRaw.down ?? null,
        flat: fenbuRaw.flat ?? null,
        limitUp: fenbuRaw.limitUp ?? null,
        limitDown: fenbuRaw.limitDown ?? null,
        errors: fenbuRaw.errors || {},
      },
      thsHot: {
        ok: thsRaw.ok === true,
        skipped: thsRaw.skipped === true,
        count: thsRaw.count ?? 0,
        tokenStatus: thsRaw.tokenStatus || null,
        error: thsRaw.error || null,
      },
      billboard: { ok: billboard.ok === true, date: billboard.date || null, count: billboardRows.length },
    },
    // 交叉验证：分布直方图的 11 / -11 桶应当与池子家数一致。
    // 任一为 null（源缺失）时结果也是 null —— 不猜。
    checks: {
      fenbuLimitUpMatchesPool: fenbuRaw.limitUp == null || limitupRaw.tc == null ? null : fenbuRaw.limitUp === limitupRaw.tc,
      fenbuLimitDownMatchesPool: fenbuRaw.limitDown == null || downRaw.tc == null ? null : fenbuRaw.limitDown === downRaw.tc,
    },
  };

  pool.ladder = buildLadder(pool, { minLianban: 1 });
  // 注意：不挂 `pool.meta`。线上 core/hotpool.js 没有 meta，而 Map 一旦
  // JSON.stringify 就变成 `{}` —— 挂上去只会让缓存文件里多一个误导性的空对象。
  // 接线要 code→标签查表就用导出的 hotMetaMap(stocks)（进程内 Map）。

  savePool(cacheDir, pool);
  const hist = recordHistory(cacheDir, pool);
  logger(
    `[hotpool] 涨停 ${pool.counts.limitUp ?? '取不到'}(${pool.limitUpDate || '无'}) / 炸板 ${pool.counts.broken ?? '取不到'} / 跌停 ${pool.counts.limitDown ?? '取不到'} / 热榜 ${pool.counts.thsHot ?? '取不到'} / 宽度 ${pool.breadth.up ?? '?'}↑ ${pool.breadth.down ?? '?'}↓ → 合并 ${stocks.length} 只，最高 ${pool.ladder.maxBoard ?? '无'} 板${pool.degraded ? `（降级：${Object.keys(errors).join('、')}）` : ''}；行情 ${quote.quoteAt || '取不到'}(${quote.updated}/${stocks.length})；历史 ${hist.skipped ? `跳过(${hist.reason})` : `已记 ${hist.newCount} 只新`}`,
  );

  return pool;
}

/**
 * 读池子（带缓存）。
 *
 * @returns {Promise<{ok:boolean, pool:?object, fromCache:boolean, stale:boolean, errors:Object, at:string}>}
 */
async function getPool(opts = {}) {
  const now = opts.now || new Date();
  const cacheDir = resolveCacheDir(opts.cacheDir);
  const ttl = Number.isFinite(opts.cacheTtlMs) ? opts.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const force = opts.force === true;

  const cached = readPool(cacheDir);
  if (!force && cached.ok && cached.pool && !needRefresh(cached.pool, now, ttl)) {
    return { ok: true, pool: cached.pool, fromCache: true, stale: false, errors: {}, at: now.toISOString() };
  }

  const tries = cached.ok && cached.pool && needRefresh(cached.pool, now, ttl) ? (Number(cached.pool.tries) || 0) + 1 : 0;
  try {
    const pool = await buildPool({ ...opts, cacheDir, now, tries });
    return { ok: true, pool, fromCache: false, stale: false, errors: pool.errors || {}, at: now.toISOString() };
  } catch (e) {
    // 抓不到就回落到陈旧缓存，并明确标 stale —— 不把失败伪装成「今天没数据」。
    if (cached.ok && cached.pool) {
      return { ok: true, pool: cached.pool, fromCache: true, stale: true, errors: { pool: e.message }, at: now.toISOString() };
    }
    return { ok: false, pool: null, fromCache: false, stale: false, errors: { pool: e.message }, at: now.toISOString() };
  }
}

module.exports = {
  DEFAULT_CACHE_TTL_MS,
  HISTORY_KEEP,
  GENERIC_CONCEPTS,
  mergeParts,
  stockTags,
  hotMetaMap,
  buildLadder,
  poolPath,
  historyPath,
  readPool,
  savePool,
  loadHistory,
  recordHistory,
  applyLiveQuotes,
  buildPool,
  getPool,
};
