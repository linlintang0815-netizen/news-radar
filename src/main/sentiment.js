'use strict';

/**
 * 市场情绪温度计 —— 把全市场涨跌家数 / 涨停 / 炸板 / 连板高度合成一个 0~100 的分数。
 *
 * 从只读参考 `_nr-core-ref/core/sentiment.js` 搬来：**档位、权重、映射区间一字未改**。
 *   · 涨跌比   thermoMap(up/(up+down), 0.3, 0.7)              权重 0.40
 *   · 涨停数   thermoMap(limitUp, 10, 110)                    权重 0.25
 *   · 封板率   thermoMap(limitUp/(limitUp+broken), 0.35, 0.9) 权重 0.20
 *   · 连板高度 thermoMap(maxBoard, 1, 8)                      权重 0.15
 * 缺失的维度直接不进 parts，再按剩余权重归一；四个维度全缺 → score = null（不是 0 分）。
 *
 * ⚠️ 铁律（线上踩过的坑，必须守住）：
 *   单路失败 → 走缺失归一（missing 里记一笔，分数仍算，但明确标 degraded）；
 *   **三路（fenbu / 涨停池 / 炸板池）全挂 → 抛错，且不写缓存**。
 *   绝不返回「只有 maxBoard」的降级值还当正常读数写盘 —— 那等于把缺数据伪装成完整解读。
 */

const { resolveCacheDir, readJsonFile, atomicWriteJson } = require('./hotpool-cache.js');
const { ymd } = require('./hotpool-dates.js');
const { marketPhase } = require('./market-hours.js');
const { fetchZdfenBu, fetchZtPool, fetchZbPool, defaultLimiter, num: numOrNull } = require('./hotpool-push2ex.js');

const DEFAULT_CACHE_TTL_MS = 60_000;

/** 情绪档位。min 是「分数 >= min 就落这一档」的下限，从高到低排列。与线上一致。 */
const SENTI_TIERS = [
  { min: 80, label: '沸腾', icon: '🌋', fg: '#e03131', desc: '赚钱效应极致,情绪高潮后警惕退潮' },
  { min: 60, label: '偏热', icon: '🔥', fg: '#e8681a', desc: '做多氛围偏强,短线情绪活跃' },
  { min: 40, label: '中性', icon: '😐', fg: '#d9a406', desc: '多空均衡,资金观望' },
  { min: 20, label: '低迷', icon: '🌧️', fg: '#7cb342', desc: '亏钱效应显现,谨慎追高' },
  { min: 0, label: '冰点', icon: '❄️', fg: '#0f9d6e', desc: '情绪冰点,往往孕育反转' },
];

/** 分数 → 档位。 */
function sentiTier(score) {
  return SENTI_TIERS.find((t) => score >= t.min) ?? SENTI_TIERS[SENTI_TIERS.length - 1];
}

const thermoMap = (v, lo, hi) => Math.min(100, Math.max(0, ((v - lo) / (hi - lo)) * 100));

/** 参与打分的维度（用于 missing 判定与响应里的中文标签）。 */
const SENTI_DIMS = [
  { key: 'up', label: '上涨家数' },
  { key: 'down', label: '下跌家数' },
  { key: 'limitUp', label: '涨停家数' },
  { key: 'broken', label: '炸板家数' },
  { key: 'maxBoard', label: '最高连板' },
];

/** 与 LeekBox 同款的「非法即 null」数值清洗。 */
function num(v) {
  const n = Number(v);
  return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : n;
}

/**
 * 各维度得分（0~100）与权重。缺失的维度直接不进来（不归零、不凑数）。
 */
function sentiParts(s) {
  if (s === null || s === undefined || typeof s !== 'object') return [];
  const up = num(s.up);
  const down = num(s.down);
  const limitUp = num(s.limitUp);
  const broken = num(s.broken);
  const maxBoard = num(s.maxBoard);
  const parts = [];
  if (up !== null && down !== null && up + down > 0) {
    const raw = up / (up + down);
    parts.push({ key: 'breadth', label: '涨跌比', raw, mapped: thermoMap(raw, 0.3, 0.7), weight: 0.4 });
  }
  if (limitUp !== null) {
    parts.push({ key: 'limitUp', label: '涨停家数', raw: limitUp, mapped: thermoMap(limitUp, 10, 110), weight: 0.25 });
  }
  if (limitUp !== null && broken !== null && limitUp + broken > 0) {
    const raw = limitUp / (limitUp + broken);
    parts.push({ key: 'sealRate', label: '封板率', raw, mapped: thermoMap(raw, 0.35, 0.9), weight: 0.2 });
  }
  if (maxBoard !== null && maxBoard > 0) {
    parts.push({ key: 'maxBoard', label: '最高连板', raw: maxBoard, mapped: thermoMap(maxBoard, 1, 8), weight: 0.15 });
  }
  return parts;
}

/**
 * 情绪分数 0~100；四个维度全缺时返回 null（不是 0 分）。
 * parts 按剩余权重归一后加权平均再四舍五入。
 */
function sentiScore(s) {
  const parts = sentiParts(s);
  if (parts.length === 0) return null;
  const w = parts.reduce((acc, p) => acc + p.weight, 0);
  return Math.round(parts.reduce((acc, p) => acc + p.mapped * p.weight, 0) / w);
}

/** 连板梯队 → 最高连板数；没有梯队返回 null。 */
function maxBoardFromLadder(ladder) {
  const tiers = ladder && Array.isArray(ladder.tiers) ? ladder.tiers : [];
  let max = 0;
  for (const t of tiers) {
    const n = Number(t && t.lianban) || 0;
    if (n > max) max = n;
  }
  return max > 0 ? max : null;
}

/**
 * 全市场涨跌分布 → { up, down, flat }。
 * 桶 >=1 计上涨，<=-1 计下跌，0 计平盘；全 0 返回 null。
 */
function breadthFromFenbu(fenbu) {
  const empty = { up: null, down: null, flat: null };
  if (!Array.isArray(fenbu) || fenbu.length === 0) return empty;
  let up = 0;
  let down = 0;
  let flat = 0;
  for (const item of fenbu) {
    if (!item || typeof item !== 'object') continue;
    for (const [k, v] of Object.entries(item)) {
      const n = Number(v);
      const bucket = Number(k);
      if (!Number.isFinite(n) || !Number.isFinite(bucket)) continue;
      if (bucket >= 1) up += n;
      else if (bucket <= -1) down += n;
      else flat += n;
    }
  }
  if (up + down + flat <= 0) return empty;
  return { up, down, flat };
}

// ---------------------------------------------------------------------------
// 取数
// ---------------------------------------------------------------------------

/**
 * 从已抓好的 pool 对象里取情绪输入（不额外发请求）。
 * 这是接线的推荐路径：池子刷完顺手算温度，零额外上游压力。
 */
function inputsFromPool(pool) {
  const out = { up: null, down: null, limitUp: null, broken: null, maxBoard: null };
  if (!pool || typeof pool !== 'object') return out;
  out.up = pool.breadth && num(pool.breadth.up);
  out.down = pool.breadth && num(pool.breadth.down);
  out.limitUp = numOrNull(pool.counts && pool.counts.limitUp);
  out.broken = numOrNull(pool.counts && pool.counts.broken);
  out.maxBoard = maxBoardFromLadder(pool.ladder);
  return out;
}

/**
 * 拉三个输入。单路失败只置 null（缺失归一会处理）；三路全挂则抛错。
 *
 * @param {{ladder?:object, date?:string, pool?:object, fetch?:boolean,
 *          limiter?:object, now?:Date, logger?:Function}} [opts]
 *   传了 `pool` 就直接从池子取（不发请求）；否则按 `fetch !== false` 现拉。
 * @returns {Promise<{inputs:object, errors:object, dataDate:?string, degraded:boolean}>}
 */
async function collectSentimentInputs({ ladder = null, date, pool = null, fetch = true, limiter, now = new Date(), logger = () => {} } = {}) {
  const day = date || ymd(now);
  const errors = {};
  const inputs = { up: null, down: null, limitUp: null, broken: null, maxBoard: null };
  let dataDate = null;

  if (pool && typeof pool === 'object') {
    Object.assign(inputs, inputsFromPool(pool));
    dataDate = pool.qdate || (pool.sources && pool.sources.fenbu && pool.sources.fenbu.date) || null;
    inputs.maxBoard = inputs.maxBoard === null && ladder ? maxBoardFromLadder(ladder) : inputs.maxBoard;
    return { inputs, errors, dataDate, degraded: false };
  }

  if (!fetch) {
    inputs.maxBoard = maxBoardFromLadder(ladder);
    return { inputs, errors, dataDate, degraded: false };
  }

  const lim = limiter || defaultLimiter();
  const candidates = [day];
  const [fenbuRes, ztRes, zbRes] = await Promise.allSettled([
    fetchZdfenBu(candidates, { limiter: lim }),
    fetchZtPool(candidates, { limiter: lim }),
    fetchZbPool(candidates, { limiter: lim }),
  ]);

  const okPart = (r) => r && r.status === 'fulfilled' && r.value && r.value.ok === true;

  if (okPart(fenbuRes)) {
    const v = fenbuRes.value;
    const breadth = breadthFromFenbu(v.raw);
    inputs.up = breadth.up;
    inputs.down = breadth.down;
    if (v.qdate) dataDate = String(v.qdate);
  } else {
    const why = fenbuRes.status === 'rejected'
      ? String((fenbuRes.reason && fenbuRes.reason.message) || fenbuRes.reason || 'fetch failed')
      : String((fenbuRes.value && fenbuRes.value.error) || '上游无数据');
    errors.fenbu = why;
  }

  if (okPart(ztRes)) {
    const v = ztRes.value;
    inputs.limitUp = numOrNull(v.tc);
    if (!dataDate && v.qdate) dataDate = String(v.qdate);
  } else {
    const why = ztRes.status === 'rejected'
      ? String((ztRes.reason && ztRes.reason.message) || ztRes.reason || 'fetch failed')
      : String((ztRes.value && ztRes.value.error) || '上游无数据');
    errors.limitUp = why;
  }

  if (okPart(zbRes)) {
    inputs.broken = numOrNull(zbRes.value.tc);
  } else {
    const why = zbRes.status === 'rejected'
      ? String((zbRes.reason && zbRes.reason.message) || zbRes.reason || 'fetch failed')
      : String((zbRes.value && zbRes.value.error) || '上游无数据');
    errors.broken = why;
  }

  // ⚠️ 三路全挂：明确抛错，让上层回落到陈旧缓存；**不返回降级分数、不写缓存**。
  // 注意判据是 `ok === true`：fetcher 挂掉时返回 {ok:false} 而不是抛异常，
  // 只看 status 会把「接口全挂」误判成「接口通了没数据」。
  if (!okPart(fenbuRes) && !okPart(ztRes) && !okPart(zbRes)) {
    const detail = Object.values(errors).join('; ') || '无响应';
    logger(`[sentiment] 三路输入全挂，拒绝出分：${detail}`);
    throw new Error(`情绪数据源全部不可用: ${detail}`);
  }

  inputs.maxBoard = maxBoardFromLadder(ladder);
  return { inputs, errors, dataDate, degraded: Object.keys(errors).length > 0 };
}

/**
 * 组装响应。
 */
function buildSentimentReport({
  inputs = {},
  ladder = null,
  now = new Date(),
  phase = marketPhase(now),
  errors = {},
  dataDate = null,
} = {}) {
  const merged = { up: null, down: null, limitUp: null, broken: null, maxBoard: null, ...inputs };
  if (merged.maxBoard === null && ladder) merged.maxBoard = maxBoardFromLadder(ladder);

  const parts = sentiParts(merged);
  const score = sentiScore(merged);
  const tier = score === null ? null : sentiTier(score);
  const missing = SENTI_DIMS.filter((d) => num(merged[d.key]) === null).map((d) => d.key);
  const wsum = parts.reduce((acc, p) => acc + p.weight, 0);

  // 交易时段：集合竞价 / 连续竞价 / 午休 / 收盘竞价。其余（盘前 / 收盘后 / 周末）
  // 数据已经是上一交易日的定格，必须明说，不能伪装成实时。
  const livePhase = phase === 'auction' || phase === 'open' || phase === 'lunch' || phase === 'close';
  const today = ymd(now);
  const staleByDate = Boolean(dataDate) && dataDate !== today;
  const marketStale = !livePhase || staleByDate;

  return {
    ok: true,
    score,
    tier,
    parts: parts.map((p) => ({
      ...p,
      raw: Math.round(p.raw * 1000) / 1000,
      mapped: Math.round(p.mapped * 10) / 10,
      effectiveWeight: wsum > 0 ? Number((p.weight / wsum).toFixed(4)) : 0,
    })),
    missing,
    inputs: merged,
    phase,
    dataDate,
    marketStale,
    degraded: missing.length > 0,
    errors,
    note: marketStale ? '基于收盘数据' : '',
    at: now.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 缓存
// ---------------------------------------------------------------------------

const CACHE_FILE = '.newsradar-sentiment.json';

function readSentiment(cacheDir) {
  const dir = resolveCacheDir(cacheDir);
  if (!dir) return { ok: false, value: null, error: 'no-cache-dir' };
  const r = readJsonFile(`${dir}/${CACHE_FILE}`);
  if (!r.ok) return { ok: false, value: null, error: r.error };
  if (!r.value || typeof r.value !== 'object') return { ok: false, value: null, error: 'bad-shape' };
  return { ok: true, value: r.value, file: `${dir}/${CACHE_FILE}`, bytes: r.bytes };
}

function saveSentiment(cacheDir, value) {
  const dir = resolveCacheDir(cacheDir);
  if (!dir) return { ok: false, error: 'no-cache-dir' };
  return atomicWriteJson(`${dir}/${CACHE_FILE}`, value);
}

/**
 * 读情绪温度计（带缓存）。
 *
 * @returns {Promise<{ok:boolean, report:?object, fromCache:boolean, stale:boolean, errors:Object, at:string}>}
 *   ok:false 只在「三路全挂且没有陈旧缓存」时出现 —— 那才是真的算不出情绪。
 */
async function getSentiment(opts = {}) {
  const now = opts.now || new Date();
  const cacheDir = resolveCacheDir(opts.cacheDir);
  const ttl = Number.isFinite(opts.cacheTtlMs) ? opts.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const force = opts.force === true;

  const cached = readSentiment(cacheDir);
  const cacheFresh =
    cached.ok &&
    cached.value &&
    Number.isFinite(Number(cached.value.fetchedAt)) &&
    now.getTime() - Number(cached.value.fetchedAt) < ttl;
  if (!force && cacheFresh) {
    return { ok: true, report: cached.value, fromCache: true, stale: false, errors: {}, at: now.toISOString() };
  }

  try {
    const { inputs, errors, dataDate, degraded } = await collectSentimentInputs({
      ladder: opts.ladder,
      pool: opts.pool,
      fetch: opts.fetch,
      date: opts.date,
      limiter: opts.limiter,
      now,
      logger: opts.logger,
    });
    const report = buildSentimentReport({
      inputs,
      ladder: opts.ladder,
      now,
      errors,
      dataDate,
    });
    report.fetchedAt = now.getTime();
    report.refreshMs = ttl;
    report.degraded = report.degraded || degraded;
    // ⚠️ 只有真出了分（score 非 null）才写缓存；三路全挂时 collectSentimentInputs
    //    已经抛错，根本走不到这里 —— 缓存里永远不会出现「只有 maxBoard」的降级读数。
    if (report.score !== null) saveSentiment(cacheDir, report);
    return { ok: true, report, fromCache: false, stale: false, errors: report.errors || {}, at: now.toISOString() };
  } catch (e) {
    if (cached.ok && cached.value) {
      return { ok: true, report: cached.value, fromCache: true, stale: true, errors: { sentiment: e.message }, at: now.toISOString() };
    }
    return { ok: false, report: null, fromCache: false, stale: false, errors: { sentiment: e.message }, at: now.toISOString() };
  }
}

module.exports = {
  DEFAULT_CACHE_TTL_MS,
  SENTI_TIERS,
  SENTI_DIMS,
  sentiTier,
  thermoMap,
  num,
  sentiParts,
  sentiScore,
  maxBoardFromLadder,
  breadthFromFenbu,
  inputsFromPool,
  collectSentimentInputs,
  buildSentimentReport,
  readSentiment,
  saveSentiment,
  getSentiment,
};
